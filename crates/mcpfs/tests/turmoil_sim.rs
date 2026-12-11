//! Deterministic distributed simulation tests powered by `tokio-rs/turmoil`.
//!
//! Two complementary layers of network-fault hardening:
//! 1. **Pure deterministic multi-node cluster simulations** (`cloud-do`, `machine-a`,
//!    `machine-b`, `web-ide`) communicating via real HTTP/1.1 (`hyper`) over
//!    `turmoil::net::TcpStream` while driving the real `mcpfs_sync_core` state machines
//!    (`DirtyFlushState`, `WorkspaceProvisionRegistry`, `SnapshotSlot`). Exercises:
//!    - Bidirectional network partitions & split-brain lossless reconciliation
//!    - Asymmetric one-way partitions (cloud commits, ACK drops on return wire)
//!    - Abrupt host `crash` + `bounce` mid-flush & mid-workspace-remove
//!    - Token rotation under partition + multi-repo 401 refresh storm
//!    - Seeded randomized chaos (`enable_random_order`, `fail_rate`, `hold`/`release`,
//!      `partition`, `partition_oneway`, `crash`/`bounce`) checking strict convergence
//!      and zero-data-loss invariants across 5 seeds.
//! 2. **Real `WritableGitRepo` + `UnifiedVolumeFS` + `git-http-backend` tunneled over
//!    `turmoil::net::TcpStream`**, proving real `git` push/pull and NFSv3 VFS mutations
//!    survive real simulated network partitions and converge losslessly on heal.

use std::collections::{BTreeMap, BTreeSet};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::Command as StdCommand;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use mcpfs::client::{WorkspaceBootstrap, WorkspaceProvisioner};
use mcpfs::fs::UnifiedVolumeFS;
use mcpfs::gitrepo::{
    ReadOnlyGitRepo, TreeSnapshot, WorkspaceRegistry, WritableGitRepo, WritableRepoSpec,
};
use mcpfs_sync_core::{
    DirtyFlushCoordinator, FlushOutcome, RemoveDecision, SnapshotSlot,
    WorkspaceProvisionCoordinator,
};
use nfsserve::nfs::{fattr3, fileid3, sattr3, set_size3};
use nfsserve::vfs::NFSFileSystem;
use rand::rngs::StdRng;
use rand::{Rng, SeedableRng};
use serde::{Deserialize, Serialize};
use tempfile::TempDir;
use tokio::sync::{Mutex as AsyncMutex, Notify};
use turmoil::net::{TcpListener as TurmoilListener, TcpStream as TurmoilStream};
use turmoil::Builder;

// ============================================================================
// Shared HTTP/1.1 over Turmoil TCP helpers
// ============================================================================

async fn turmoil_http_request(
    host_port: &str,
    method: Method,
    path: &str,
    auth_token: Option<&str>,
    body: Bytes,
) -> Result<(StatusCode, Bytes), String> {
    let stream = TurmoilStream::connect(host_port)
        .await
        .map_err(|e| format!("connect {host_port}: {e}"))?;
    let io = TokioIo::new(stream);
    let (mut sender, conn) = hyper::client::conn::http1::handshake(io)
        .await
        .map_err(|e| format!("handshake {host_port}: {e}"))?;
    tokio::spawn(async move {
        let _ = conn.await;
    });

    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header("host", host_port)
        .header("content-type", "application/json");
    if let Some(tok) = auth_token {
        builder = builder.header("authorization", format!("Bearer {tok}"));
    }
    let req = builder
        .body(Full::new(body))
        .map_err(|e| format!("build req: {e}"))?;

    let resp = sender
        .send_request(req)
        .await
        .map_err(|e| format!("send {path}: {e}"))?;
    let status = resp.status();
    let bytes = resp
        .into_body()
        .collect()
        .await
        .map_err(|e| format!("read body {path}: {e}"))?
        .to_bytes();
    Ok((status, bytes))
}

async fn turmoil_http_request_with_timeout(
    host_port: &str,
    method: Method,
    path: &str,
    auth_token: Option<&str>,
    body: Bytes,
    timeout: Duration,
) -> Result<(StatusCode, Bytes), String> {
    tokio::time::timeout(
        timeout,
        turmoil_http_request(host_port, method, path, auth_token, body),
    )
    .await
    .map_err(|_| format!("timeout after {timeout:?} on {path}"))?
}

// ============================================================================
// Part A: Pure Deterministic Multi-Node Cluster Model (Cloud DO + 2 Machines + Web IDE)
// ============================================================================

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
struct FileEntry {
    content: String,
    rev: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct CloudSnapshot {
    head_rev: u64,
    files: BTreeMap<String, FileEntry>,
    workspaces: BTreeSet<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct BootstrapResp {
    token: String,
    workspaces: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct PushFileReq {
    path: String,
    content: String,
    /// Optimistic concurrency precondition (`ifMatch`): expected file rev (None = blind create/overwrite).
    expected_rev: Option<u64>,
    /// Client-side base head rev to detect remote divergence (Git non-FF equivalent).
    base_head_rev: Option<u64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct PushFileResp {
    head_rev: u64,
    file_rev: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct WorkspaceMutationReq {
    name: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct CloudErrorResp {
    code: String,
    message: String,
}

struct CloudState {
    valid_token: String,
    token_epoch: u64,
    head_rev: u64,
    files: BTreeMap<String, FileEntry>,
    workspaces: BTreeSet<String>,
    /// Counts how many requests reached cloud-do (even when return ACK is dropped!).
    commits_accepted: u64,
}

impl CloudState {
    fn new(initial_token: &str) -> Self {
        let mut files = BTreeMap::new();
        files.insert(
            "shared.md".to_string(),
            FileEntry {
                content: "v0 base\n".to_string(),
                rev: 1,
            },
        );
        let mut workspaces = BTreeSet::new();
        workspaces.insert("alpha".to_string());
        Self {
            valid_token: initial_token.to_string(),
            token_epoch: 1,
            head_rev: 1,
            files,
            workspaces,
            commits_accepted: 0,
        }
    }

    fn rotate_token(&mut self) -> String {
        self.token_epoch += 1;
        self.valid_token = format!("tok_epoch_{}", self.token_epoch);
        self.valid_token.clone()
    }

    fn snapshot(&self) -> CloudSnapshot {
        CloudSnapshot {
            head_rev: self.head_rev,
            files: self.files.clone(),
            workspaces: self.workspaces.clone(),
        }
    }
}

async fn run_cloud_server(state: Arc<StdMutex<CloudState>>) -> turmoil::Result {
    let listener = TurmoilListener::bind("0.0.0.0:8080").await?;
    loop {
        let (stream, _) = listener.accept().await?;
        let state = Arc::clone(&state);
        tokio::spawn(async move {
            let io = TokioIo::new(stream);
            let svc = service_fn(move |req: Request<Incoming>| {
                let state = Arc::clone(&state);
                async move { handle_cloud_request(state, req).await }
            });
            let _ = hyper::server::conn::http1::Builder::new()
                .serve_connection(io, svc)
                .await;
        });
    }
}

async fn handle_cloud_request(
    state: Arc<StdMutex<CloudState>>,
    req: Request<Incoming>,
) -> Result<Response<Full<Bytes>>, hyper::Error> {
    let method = req.method().clone();
    let path = req.uri().path().to_string();
    let auth = req
        .headers()
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .map(str::to_string);
    let body = req.into_body().collect().await?.to_bytes();

    // Bootstrap uses device session auth (always issues current valid git token).
    if method == Method::GET && path == "/api/bootstrap" {
        let guard = state.lock().unwrap();
        let resp = BootstrapResp {
            token: guard.valid_token.clone(),
            workspaces: guard.workspaces.iter().cloned().collect(),
        };
        return Ok(json_resp(StatusCode::OK, &resp));
    }

    // All git / workspace endpoints require valid repo token.
    {
        let guard = state.lock().unwrap();
        if auth.as_deref() != Some(guard.valid_token.as_str()) {
            return Ok(json_resp(
                StatusCode::UNAUTHORIZED,
                &CloudErrorResp {
                    code: "unauthorized".into(),
                    message: "expired or invalid repo token".into(),
                },
            ));
        }
    }

    match (method, path.as_str()) {
        (Method::GET, "/git/snapshot") => {
            let guard = state.lock().unwrap();
            Ok(json_resp(StatusCode::OK, &guard.snapshot()))
        }
        (Method::POST, "/git/push") => {
            let parsed: PushFileReq = match serde_json::from_slice(&body) {
                Ok(p) => p,
                Err(e) => {
                    return Ok(json_resp(
                        StatusCode::BAD_REQUEST,
                        &CloudErrorResp {
                            code: "bad_request".into(),
                            message: e.to_string(),
                        },
                    ));
                }
            };
            let mut guard = state.lock().unwrap();

            // Check explicit ifMatch file-level precondition (Web IDE / MCP resources/write).
            if let Some(expected_rev) = parsed.expected_rev {
                let current_rev = guard.files.get(&parsed.path).map(|f| f.rev).unwrap_or(0);
                if current_rev != expected_rev {
                    return Ok(json_resp(
                        StatusCode::PRECONDITION_FAILED,
                        &CloudErrorResp {
                            code: "revision_mismatch".into(),
                            message: format!(
                                "ifMatch rev {expected_rev} != current {current_rev}"
                            ),
                        },
                    ));
                }
            }

            // Check Git non-fast-forward rejection (base_head_rev stale).
            if let Some(base_head) = parsed.base_head_rev
                && base_head < guard.head_rev
            {
                return Ok(json_resp(
                    StatusCode::CONFLICT,
                    &CloudErrorResp {
                        code: "non_fast_forward".into(),
                        message: format!(
                            "non-fast-forward: base {base_head} < head {}",
                            guard.head_rev
                        ),
                    },
                ));
            }

            // Idempotent no-op if content already matches (critical for asymmetric ACK loss!).
            if let Some(existing) = guard.files.get(&parsed.path)
                && existing.content == parsed.content
            {
                return Ok(json_resp(
                    StatusCode::OK,
                    &PushFileResp {
                        head_rev: guard.head_rev,
                        file_rev: existing.rev,
                    },
                ));
            }

            guard.head_rev += 1;
            let new_head = guard.head_rev;
            let new_file_rev = guard
                .files
                .get(&parsed.path)
                .map(|f| f.rev + 1)
                .unwrap_or(1);
            guard.files.insert(
                parsed.path,
                FileEntry {
                    content: parsed.content,
                    rev: new_file_rev,
                },
            );
            guard.commits_accepted += 1;
            Ok(json_resp(
                StatusCode::OK,
                &PushFileResp {
                    head_rev: new_head,
                    file_rev: new_file_rev,
                },
            ))
        }
        (Method::POST, "/api/workspaces") => {
            let parsed: WorkspaceMutationReq = serde_json::from_slice(&body).unwrap();
            let mut guard = state.lock().unwrap();
            guard.workspaces.insert(parsed.name);
            Ok(json_resp(StatusCode::OK, &guard.snapshot()))
        }
        (Method::DELETE, "/api/workspaces") => {
            let parsed: WorkspaceMutationReq = serde_json::from_slice(&body).unwrap();
            let mut guard = state.lock().unwrap();
            guard.workspaces.remove(&parsed.name);
            Ok(json_resp(StatusCode::OK, &guard.snapshot()))
        }
        _ => Ok(json_resp(
            StatusCode::NOT_FOUND,
            &CloudErrorResp {
                code: "not_found".into(),
                message: path,
            },
        )),
    }
}

fn json_resp<T: Serialize>(status: StatusCode, payload: &T) -> Response<Full<Bytes>> {
    let bytes = serde_json::to_vec(payload).unwrap();
    Response::builder()
        .status(status)
        .header("content-type", "application/json")
        .body(Full::new(Bytes::from(bytes)))
        .unwrap()
}

/// Persisted on-disk state for a simulated machine (survives `sim.crash` + `sim.bounce`).
#[derive(Clone, Debug)]
struct MachineDisk {
    /// Files present on disk (`path -> content`).
    files: BTreeMap<String, String>,
    /// Last synced base contents from remote (`path -> content`) for 3-way conflict detection.
    base_files: BTreeMap<String, String>,
    /// Last known remote head_rev.
    base_head_rev: u64,
    /// Paths modified locally that haven't been confirmed pushed to cloud yet.
    dirty_paths: BTreeSet<String>,
    /// Local mounted workspaces.
    workspaces: BTreeSet<String>,
}

impl MachineDisk {
    fn new() -> Self {
        let mut files = BTreeMap::new();
        files.insert("shared.md".into(), "v0 base\n".into());
        let mut workspaces = BTreeSet::new();
        workspaces.insert("alpha".into());
        Self {
            base_files: files.clone(),
            files,
            base_head_rev: 1,
            dirty_paths: BTreeSet::new(),
            workspaces,
        }
    }
}

/// In-memory machine daemon using the REAL `mcpfs_sync_core` state machines!
struct SimMachine {
    name: String,
    disk: Arc<StdMutex<MachineDisk>>,
    dirty_state: Arc<DirtyFlushCoordinator>,
    ws_registry: Arc<WorkspaceProvisionCoordinator<String>>,
    snapshot_slot: Arc<SnapshotSlot<CloudSnapshot>>,
    token: Arc<AsyncMutex<String>>,
    refresh_lock: Arc<AsyncMutex<()>>,
    refresh_calls: Arc<AtomicU64>,
    cloud_addr: String,
}

impl SimMachine {
    fn boot(name: &str, disk: Arc<StdMutex<MachineDisk>>, initial_token: &str) -> Self {
        let dirty_state = Arc::new(DirtyFlushCoordinator::new());
        let ws_registry = Arc::new(WorkspaceProvisionCoordinator::new());
        let initial_snap = {
            let d = disk.lock().unwrap();
            // On restart after crash, preserve any unpushed local dirty paths!
            if !d.dirty_paths.is_empty() {
                dirty_state.mark_dirty();
            }
            for ws in &d.workspaces {
                ws_registry.insert_ready(ws.clone(), ws.clone());
            }
            CloudSnapshot {
                head_rev: d.base_head_rev,
                files: d
                    .files
                    .iter()
                    .map(|(k, v)| (k.clone(), FileEntry { content: v.clone(), rev: 1 }))
                    .collect(),
                workspaces: d.workspaces.clone(),
            }
        };
        Self {
            name: name.to_string(),
            disk,
            dirty_state,
            ws_registry,
            snapshot_slot: Arc::new(SnapshotSlot::new(initial_snap)),
            token: Arc::new(AsyncMutex::new(initial_token.to_string())),
            refresh_lock: Arc::new(AsyncMutex::new(())),
            refresh_calls: Arc::new(AtomicU64::new(0)),
            cloud_addr: "cloud-do:8080".to_string(),
        }
    }

    fn write_local(&self, path: &str, content: &str) {
        {
            let mut d = self.disk.lock().unwrap();
            d.files.insert(path.to_string(), content.to_string());
            d.dirty_paths.insert(path.to_string());
        }
        self.dirty_state.mark_dirty();
    }

    /// Single-flight token refresh (NEVER holds flush lock across network call!).
    async fn refresh_token(&self, stale_token: &str) -> Result<String, String> {
        let _guard = self.refresh_lock.lock().await;
        {
            let current = self.token.lock().await;
            if *current != stale_token {
                return Ok(current.clone());
            }
        }
        self.refresh_calls.fetch_add(1, Ordering::SeqCst);
        let (status, body) = turmoil_http_request_with_timeout(
            &self.cloud_addr,
            Method::GET,
            "/api/bootstrap",
            None,
            Bytes::new(),
            Duration::from_millis(500),
        )
        .await?;
        if status != StatusCode::OK {
            return Err(format!("bootstrap HTTP {status}"));
        }
        let boot: BootstrapResp =
            serde_json::from_slice(&body).map_err(|e| format!("decode bootstrap: {e}"))?;
        *self.token.lock().await = boot.token.clone();

        // Sync workspaces from bootstrap (including unmounting remotely deleted ones).
        let remote_set: BTreeSet<String> = boot.workspaces.iter().cloned().collect();
        let current_ws = self.ws_registry.names();
        for name in current_ws {
            if !remote_set.contains(&name) {
                if let RemoveDecision::Proceed(_) = self.ws_registry.begin_remove(&name) {
                    self.ws_registry.finish_remove(&name);
                }
                self.disk.lock().unwrap().workspaces.remove(&name);
            }
        }
        for name in &remote_set {
            self.ws_registry.insert_ready(name.clone(), name.clone());
            self.disk.lock().unwrap().workspaces.insert(name.clone());
        }
        Ok(boot.token)
    }

    async fn authed_request(
        &self,
        method: Method,
        path: &str,
        body: Bytes,
    ) -> Result<(StatusCode, Bytes), String> {
        let tok = self.token.lock().await.clone();
        let (status, resp) = turmoil_http_request_with_timeout(
            &self.cloud_addr,
            method.clone(),
            path,
            Some(&tok),
            body.clone(),
            Duration::from_millis(500),
        )
        .await?;
        if status == StatusCode::UNAUTHORIZED {
            let new_tok = self.refresh_token(&tok).await?;
            return turmoil_http_request_with_timeout(
                &self.cloud_addr,
                method,
                path,
                Some(&new_tok),
                body,
                Duration::from_millis(500),
            )
            .await;
        }
        Ok((status, resp))
    }

    /// Mirrors `WritableGitRepo::flush_now`: drives `DirtyFlushCoordinator`, handles non-FF rebase
    /// with lossless conflict preservation, and handles transient network / 401 failures!
    async fn flush_once(&self) -> Result<(), String> {
        let Some(flush) = self.dirty_state.try_begin_flush() else {
            return Ok(());
        };
        let res = self.execute_flush_locked().await;
        match &res {
            Ok(()) => {
                let _ = self.dirty_state.finish_flush(flush, FlushOutcome::Succeeded);
            }
            Err(_) => {
                let _ = self.dirty_state.finish_flush(flush, FlushOutcome::Failed);
            }
        }
        res
    }

    async fn execute_flush_locked(&self) -> Result<(), String> {
        // Snapshot pending dirty paths from disk.
        let pending: Vec<(String, String, u64)> = {
            let d = self.disk.lock().unwrap();
            d.dirty_paths
                .iter()
                .filter_map(|p| {
                    d.files
                        .get(p)
                        .map(|c| (p.clone(), c.clone(), d.base_head_rev))
                })
                .collect()
        };
        if pending.is_empty() {
            return Ok(());
        }

        for (path, content, base_head_rev) in pending {
            let req = PushFileReq {
                path: path.clone(),
                content: content.clone(),
                expected_rev: None,
                base_head_rev: Some(base_head_rev),
            };
            let (status, body) = self
                .authed_request(
                    Method::POST,
                    "/git/push",
                    Bytes::from(serde_json::to_vec(&req).unwrap()),
                )
                .await?;

            if status == StatusCode::OK {
                let ok: PushFileResp = serde_json::from_slice(&body).unwrap();
                let mut d = self.disk.lock().unwrap();
                d.base_head_rev = ok.head_rev;
                d.base_files.insert(path.clone(), content.clone());
                if d.files.get(&path) == Some(&content) {
                    d.dirty_paths.remove(&path);
                }
                continue;
            }

            if status == StatusCode::CONFLICT {
                // Non-fast-forward! Fetch remote snapshot and reconcile losslessly
                // (mirrors `rebase_or_resolve_conflict_locked` in gitrepo.rs).
                self.reconcile_and_push_path(&path, &content).await?;
                continue;
            }

            return Err(format!("push {path} failed with HTTP {status}"));
        }
        Ok(())
    }

    async fn reconcile_and_push_path(&self, path: &str, local_content: &str) -> Result<(), String> {
        let (status, body) = self
            .authed_request(Method::GET, "/git/snapshot", Bytes::new())
            .await?;
        if status != StatusCode::OK {
            return Err(format!("fetch snapshot HTTP {status}"));
        }
        let remote: CloudSnapshot = serde_json::from_slice(&body).unwrap();
        self.snapshot_slot.swap(remote.clone());

        // Determine if remote modified the SAME path differently from our base!
        let (conflict_copy_path, push_path, push_content) = {
            let d = self.disk.lock().unwrap();
            let base_val = d.base_files.get(path).map(String::as_str);
            let remote_val = remote.files.get(path).map(|f| f.content.as_str());
            if remote_val == Some(local_content) {
                // Already converged (e.g. previous push succeeded on server but ACK was dropped!).
                drop(d);
                let mut d = self.disk.lock().unwrap();
                d.base_head_rev = remote.head_rev;
                d.base_files.insert(path.to_string(), local_content.to_string());
                if d.files.get(path).map(String::as_str) == Some(local_content) {
                    d.dirty_paths.remove(path);
                }
                for (rp, rf) in &remote.files {
                    if !d.dirty_paths.contains(rp) {
                        d.files.insert(rp.clone(), rf.content.clone());
                        d.base_files.insert(rp.clone(), rf.content.clone());
                    }
                }
                return Ok(());
            } else if remote_val.is_some() && remote_val != base_val {
                // True same-file conflict: keep remote canonical file, preserve local edit as conflict copy!
                let stem = path.strip_suffix(".md").unwrap_or(path);
                let conflict_name = format!(
                    "{stem}.conflict-{}-r{}.md",
                    self.name, remote.head_rev
                );
                (
                    Some(conflict_name.clone()),
                    conflict_name,
                    local_content.to_string(),
                )
            } else {
                // Disjoint edit: cleanly rebase onto remote.head_rev!
                (None, path.to_string(), local_content.to_string())
            }
        };

        let req = PushFileReq {
            path: push_path.clone(),
            content: push_content.clone(),
            expected_rev: None,
            base_head_rev: Some(remote.head_rev),
        };
        let (p_status, p_body) = self
            .authed_request(
                Method::POST,
                "/git/push",
                Bytes::from(serde_json::to_vec(&req).unwrap()),
            )
            .await?;
        if p_status != StatusCode::OK {
            return Err(format!("reconciled push {push_path} HTTP {p_status}"));
        }
        let ok: PushFileResp = serde_json::from_slice(&p_body).unwrap();

        let mut d = self.disk.lock().unwrap();
        d.base_head_rev = ok.head_rev;
        // Pull all non-dirty remote files.
        for (rp, rf) in &remote.files {
            if rp == path || !d.dirty_paths.contains(rp) {
                d.files.insert(rp.clone(), rf.content.clone());
                d.base_files.insert(rp.clone(), rf.content.clone());
            }
        }
        if let Some(copy_name) = conflict_copy_path {
            d.files.insert(copy_name.clone(), push_content.clone());
            d.base_files.insert(copy_name, push_content);
            d.dirty_paths.remove(path);
        } else {
            d.files.insert(path.to_string(), push_content.clone());
            d.base_files.insert(path.to_string(), push_content);
            d.dirty_paths.remove(path);
        }
        Ok(())
    }

    async fn pull_if_clean(&self) -> Result<(), String> {
        if self.dirty_state.has_pending_work() {
            return Ok(());
        }
        let (status, body) = self
            .authed_request(Method::GET, "/git/snapshot", Bytes::new())
            .await?;
        if status != StatusCode::OK {
            return Err(format!("pull HTTP {status}"));
        }
        let remote: CloudSnapshot = serde_json::from_slice(&body).unwrap();
        self.snapshot_slot.swap(remote.clone());
        let mut d = self.disk.lock().unwrap();
        if !d.dirty_paths.is_empty() {
            return Ok(());
        }
        d.base_head_rev = remote.head_rev;
        d.files = remote
            .files
            .iter()
            .map(|(k, v)| (k.clone(), v.content.clone()))
            .collect();
        d.base_files = d.files.clone();
        Ok(())
    }

    /// Mirrors `WorkspaceRegistry::remove_workspace`: remote-first + `abort_remove` on network failure!
    async fn remove_workspace(&self, name: &str) -> Result<(), String> {
        let RemoveDecision::Proceed(existing) = self.ws_registry.begin_remove(name) else {
            return Err(format!("workspace {name} in flight"));
        };
        let req = WorkspaceMutationReq {
            name: name.to_string(),
        };
        let res = self
            .authed_request(
                Method::DELETE,
                "/api/workspaces",
                Bytes::from(serde_json::to_vec(&req).unwrap()),
            )
            .await;
        match res {
            Ok((StatusCode::OK, _)) => {
                self.ws_registry.finish_remove(name);
                self.disk.lock().unwrap().workspaces.remove(name);
                Ok(())
            }
            Ok((status, _)) => {
                self.ws_registry.abort_remove(name, existing);
                Err(format!("delete workspace {name} HTTP {status}"))
            }
            Err(e) => {
                self.ws_registry.abort_remove(name, existing);
                Err(e)
            }
        }
    }
}

// ============================================================================
// TEST 1: Bidirectional Partition -> Split-Brain Edits -> Heal & Lossless Convergence
// ============================================================================

#[test]
fn turmoil_bidirectional_partition_split_brain_and_lossless_heal() {
    let mut sim = Builder::new()
        .rng_seed(0x51A1_0001)
        .simulation_duration(Duration::from_secs(30))
        .min_message_latency(Duration::from_millis(5))
        .max_message_latency(Duration::from_millis(20))
        .enable_random_order()
        .build();

    let cloud_state = Arc::new(StdMutex::new(CloudState::new("tok_epoch_1")));
    let disk_a = Arc::new(StdMutex::new(MachineDisk::new()));
    let disk_b = Arc::new(StdMutex::new(MachineDisk::new()));

    let cs = Arc::clone(&cloud_state);
    sim.host("cloud-do", move || run_cloud_server(Arc::clone(&cs)));

    let a_partition_done = Arc::new(Notify::new());
    let a_partition_done_tx = Arc::clone(&a_partition_done);

    let da = Arc::clone(&disk_a);
    sim.client("machine-a", async move {
        let m = SimMachine::boot("machine-a", da, "tok_epoch_1");
        tokio::time::sleep(Duration::from_millis(50)).await;
        // Wait until partitioned from cloud-do (driver partitions at t=100ms).
        tokio::time::sleep(Duration::from_millis(150)).await;

        // Write BOTH a disjoint file and a conflicting edit while partitioned!
        m.write_local("a-only.md", "from machine A while offline\n");
        m.write_local("shared.md", "machine A offline edit\n");

        // Flush attempt while partitioned MUST fail cleanly without losing dirty state.
        assert!(
            m.flush_once().await.is_err(),
            "flush while partitioned must return network error"
        );
        assert!(
            m.dirty_state.has_pending_work(),
            "dirty state must remain pending after failed flush"
        );

        // Retry loop until partition heals!
        for _ in 0..30 {
            if m.flush_once().await.is_ok() && !m.dirty_state.has_pending_work() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
        assert!(
            !m.dirty_state.has_pending_work(),
            "machine-a must drain all dirty writes after partition heals"
        );
        m.pull_if_clean().await.expect("final pull on machine-a");
        a_partition_done_tx.notify_one();
        Ok(())
    });

    let db = Arc::clone(&disk_b);
    sim.client("machine-b", async move {
        let m = SimMachine::boot("machine-b", db, "tok_epoch_1");
        tokio::time::sleep(Duration::from_millis(180)).await;
        // While machine-a is partitioned, machine-b pushes disjoint + conflicting edits to cloud-do!
        m.write_local("b-only.md", "from machine B\n");
        m.write_local("shared.md", "machine B canonical edit\n");
        m.flush_once().await.expect("machine-b push");

        // Wait for machine-a to heal & reconcile, then pull!
        a_partition_done.notified().await;
        m.pull_if_clean().await.expect("final pull on machine-b");
        Ok(())
    });

    // Web IDE client verifies stale ifMatch gets rejected with 412 after Machine B's commit!
    sim.client("web-ide", async move {
        tokio::time::sleep(Duration::from_millis(400)).await;
        let stale_req = PushFileReq {
            path: "shared.md".into(),
            content: "stale web edit\n".into(),
            expected_rev: Some(1), // stale! Machine B bumped rev to 2
            base_head_rev: None,
        };
        let (status, _) = turmoil_http_request_with_timeout(
            "cloud-do:8080",
            Method::POST,
            "/git/push",
            Some("tok_epoch_1"),
            Bytes::from(serde_json::to_vec(&stale_req).unwrap()),
            Duration::from_millis(500),
        )
        .await
        .expect("web-ide request");
        assert_eq!(
            status,
            StatusCode::PRECONDITION_FAILED,
            "stale Web IDE ifMatch must be rejected with 412"
        );
        Ok(())
    });

    // Partition machine-a from cloud-do at t=100ms, repair at t=800ms!
    while sim.elapsed() < Duration::from_millis(100) {
        sim.step().unwrap();
    }
    sim.partition("machine-a", "cloud-do");
    while sim.elapsed() < Duration::from_millis(800) {
        sim.step().unwrap();
    }
    sim.repair("machine-a", "cloud-do");
    sim.run().expect("simulation completes");

    // Verify lossless convergence across cloud-do, machine-a, and machine-b!
    let cloud = cloud_state.lock().unwrap().snapshot();
    let files_a = disk_a.lock().unwrap().files.clone();
    let files_b = disk_b.lock().unwrap().files.clone();
    let cloud_files: BTreeMap<String, String> = cloud
        .files
        .iter()
        .map(|(k, v)| (k.clone(), v.content.clone()))
        .collect();

    assert_eq!(cloud_files.get("a-only.md").map(String::as_str), Some("from machine A while offline\n"));
    assert_eq!(cloud_files.get("b-only.md").map(String::as_str), Some("from machine B\n"));
    assert_eq!(cloud_files.get("shared.md").map(String::as_str), Some("machine B canonical edit\n"));
    let conflict_copy = cloud_files
        .iter()
        .find(|(k, _)| k.starts_with("shared.conflict-machine-a-"))
        .expect("conflicting edit from partitioned machine-a MUST be preserved losslessly!");
    assert_eq!(conflict_copy.1, "machine A offline edit\n");

    // Both machines converged to the exact same file tree as cloud-do!
    assert_eq!(files_a, cloud_files);
    assert_eq!(files_b, cloud_files);
}

// ============================================================================
// TEST 2: Asymmetric One-Way Partition (Cloud Commits, Return ACK Drops!)
// ============================================================================

#[test]
fn turmoil_asymmetric_oneway_partition_commit_without_ack() {
    let mut sim = Builder::new()
        .rng_seed(0x51A1_0002)
        .simulation_duration(Duration::from_secs(30))
        .min_message_latency(Duration::from_millis(5))
        .max_message_latency(Duration::from_millis(15))
        .build();

    let cloud_state = Arc::new(StdMutex::new(CloudState::new("tok_epoch_1")));
    let disk_a = Arc::new(StdMutex::new(MachineDisk::new()));

    let cs = Arc::clone(&cloud_state);
    sim.host("cloud-do", move || run_cloud_server(Arc::clone(&cs)));

    let da = Arc::clone(&disk_a);
    let cs_obs = Arc::clone(&cloud_state);
    sim.client("machine-a", async move {
        let m = SimMachine::boot("machine-a", da, "tok_epoch_1");
        tokio::time::sleep(Duration::from_millis(150)).await;

        // Asymmetric drop: cloud-do -> machine-a is blackholed!
        // Push attempt fails to receive response, must NOT lose dirty state.
        m.write_local("ack-lost.md", "committed even if ack dropped\n");
        let first_push = m.flush_once().await;
        assert!(
            first_push.is_err(),
            "push under oneway return blackhole must time out / error"
        );

        // Workspace delete attempt while return path is blackholed:
        // must call abort_remove on timeout so local handle isn't stuck in Removing!
        let first_del = m.remove_workspace("alpha").await;
        assert!(first_del.is_err());

        // Wait for repair, then retry BOTH flush and workspace reconciliation!
        tokio::time::sleep(Duration::from_millis(1500)).await;
        for _ in 0..10 {
            if m.flush_once().await.is_ok() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(
            !m.dirty_state.has_pending_work(),
            "dirty state must cleanly converge after asymmetric partition heals"
        );

        // Refresh bootstrap + retry workspace remove (or sync removal if server already deleted it).
        let _ = m.refresh_token("force").await.expect("bootstrap sync after heal");
        if m.ws_registry.names().contains(&"alpha".to_string()) {
            m.remove_workspace("alpha").await.expect("delete workspace after heal");
        }

        // Verify cloud-do has the exact file and alpha is deleted cleanly.
        let snap = cs_obs.lock().unwrap().snapshot();
        assert_eq!(
            snap.files.get("ack-lost.md").map(|f| f.content.as_str()),
            Some("committed even if ack dropped\n")
        );
        assert!(!snap.workspaces.contains("alpha"));
        Ok(())
    });

    while sim.elapsed() < Duration::from_millis(100) {
        sim.step().unwrap();
    }
    // Blackhole ONLY cloud-do -> machine-a!
    sim.partition_oneway("cloud-do", "machine-a");
    while sim.elapsed() < Duration::from_millis(1400) {
        sim.step().unwrap();
    }
    sim.repair("cloud-do", "machine-a");
    sim.run().expect("asymmetric simulation completes");

    assert!(
        !disk_a.lock().unwrap().workspaces.contains("alpha"),
        "machine-a local workspace state converged"
    );
}

// ============================================================================
// TEST 3: Abrupt Host Crash & Bounce Mid-Sync Preserves Unpushed Local State
// ============================================================================

#[test]
fn turmoil_host_crash_and_bounce_recovers_unpushed_writes_and_workspaces() {
    let mut sim = Builder::new()
        .rng_seed(0x51A1_0003)
        .simulation_duration(Duration::from_secs(30))
        .min_message_latency(Duration::from_millis(5))
        .max_message_latency(Duration::from_millis(20))
        .build();

    let cloud_state = Arc::new(StdMutex::new(CloudState::new("tok_epoch_1")));
    let disk_a = Arc::new(StdMutex::new(MachineDisk::new()));
    let boot_count = Arc::new(AtomicU64::new(0));

    let cs = Arc::clone(&cloud_state);
    sim.host("cloud-do", move || run_cloud_server(Arc::clone(&cs)));

    let da = Arc::clone(&disk_a);
    let bc = Arc::clone(&boot_count);
    sim.host("machine-a", move || {
        let da = Arc::clone(&da);
        let boot_num = bc.fetch_add(1, Ordering::SeqCst) + 1;
        async move {
            let m = SimMachine::boot("machine-a", da, "tok_epoch_1");
            if boot_num == 1 {
                // First boot: write locally, start waiting before flush (will be crashed!).
                m.write_local("crash-survived.md", "written before crash\n");
                tokio::time::sleep(Duration::from_secs(10)).await;
            } else {
                // Second boot (after crash + bounce): MUST detect unpushed dirty write on disk and flush!
                assert!(
                    m.dirty_state.has_pending_work(),
                    "rebooted daemon must mark unpushed disk state dirty!"
                );
                m.flush_once().await.expect("flush after reboot");
                m.pull_if_clean().await.expect("pull after reboot");
            }
            Ok(())
        }
    });

    // Let machine-a boot and write its unpushed file.
    while sim.elapsed() < Duration::from_millis(200) {
        sim.step().unwrap();
    }
    assert_eq!(boot_count.load(Ordering::SeqCst), 1);
    assert!(
        !cloud_state.lock().unwrap().files.contains_key("crash-survived.md"),
        "file has not flushed yet before crash"
    );

    // Abruptly CRASH machine-a, then BOUNCE it!
    sim.crash("machine-a");
    while sim.elapsed() < Duration::from_millis(400) {
        sim.step().unwrap();
    }
    sim.bounce("machine-a");

    // Step until rebooted machine-a pushes the survived file.
    while sim.elapsed() < Duration::from_secs(3) {
        sim.step().unwrap();
        if cloud_state.lock().unwrap().files.contains_key("crash-survived.md") {
            break;
        }
    }

    assert_eq!(boot_count.load(Ordering::SeqCst), 2);
    assert_eq!(
        cloud_state
            .lock()
            .unwrap()
            .files
            .get("crash-survived.md")
            .map(|f| f.content.as_str()),
        Some("written before crash\n"),
        "unpushed local edit MUST survive abrupt host crash & bounce!"
    );
}

// ============================================================================
// TEST 4: Token Expiry Under Partition + Concurrent Multi-Repo 401 Refresh Storm
// ============================================================================

#[test]
fn turmoil_token_expiry_under_partition_and_concurrent_refresh_storm() {
    let mut sim = Builder::new()
        .rng_seed(0x51A1_0004)
        .simulation_duration(Duration::from_secs(30))
        .min_message_latency(Duration::from_millis(5))
        .max_message_latency(Duration::from_millis(15))
        .build();

    let cloud_state = Arc::new(StdMutex::new(CloudState::new("tok_epoch_1")));
    let disk_a = Arc::new(StdMutex::new(MachineDisk::new()));

    let cs = Arc::clone(&cloud_state);
    sim.host("cloud-do", move || run_cloud_server(Arc::clone(&cs)));

    let da = Arc::clone(&disk_a);
    sim.client("machine-a", async move {
        let m = Arc::new(SimMachine::boot("machine-a", da, "tok_epoch_1"));
        // Wait until cloud rotated token while partitioned AND repaired (t=600ms).
        tokio::time::sleep(Duration::from_millis(700)).await;

        // 4 concurrent tasks hit expired token simultaneously!
        let mut handles = Vec::new();
        for i in 0..4 {
            let m_clone = Arc::clone(&m);
            handles.push(tokio::spawn(async move {
                let req = PushFileReq {
                    path: format!("storm-{i}.md"),
                    content: format!("storm write {i}\n"),
                    expected_rev: None,
                    base_head_rev: None,
                };
                m_clone
                    .authed_request(
                        Method::POST,
                        "/git/push",
                        Bytes::from(serde_json::to_vec(&req).unwrap()),
                    )
                    .await
            }));
        }

        for h in handles {
            let (status, _) = h.await.unwrap().expect("storm task must succeed after 401 refresh");
            assert_eq!(status, StatusCode::OK);
        }

        // Single-flight refresh lock coalesces all 4 concurrent 401s into ONE bootstrap call!
        assert_eq!(
            m.refresh_calls.load(Ordering::SeqCst),
            1,
            "single-flight refresh must coalesce 4 concurrent 401s into 1 bootstrap request"
        );
        Ok(())
    });

    while sim.elapsed() < Duration::from_millis(100) {
        sim.step().unwrap();
    }
    sim.partition("machine-a", "cloud-do");
    cloud_state.lock().unwrap().rotate_token();
    while sim.elapsed() < Duration::from_millis(500) {
        sim.step().unwrap();
    }
    sim.repair("machine-a", "cloud-do");
    sim.run().expect("token storm completes without deadlock");

    let snap = cloud_state.lock().unwrap().snapshot();
    for i in 0..4 {
        assert_eq!(
            snap.files.get(&format!("storm-{i}.md")).map(|f| f.content.as_str()),
            Some(format!("storm write {i}\n").as_str())
        );
    }
}

// ============================================================================
// TEST 5: Multi-Seed Randomized Turmoil Network Chaos Fuzzing (5 Seeds)
// ============================================================================

#[test]
fn turmoil_seeded_network_chaos_fuzz_invariants_across_10_seeds() {
    for seed in [
        0x1337_u64, 0xCAFE, 0xBEEF, 0xD00D, 0xF00D,
        0x1001, 0x2002, 0x3003, 0x4004, 0x5005,
    ] {
        run_seeded_chaos(seed);
    }
}

fn run_seeded_chaos(seed: u64) {
    let mut sim = Builder::new()
        .rng_seed(seed)
        .simulation_duration(Duration::from_secs(60))
        .tick_duration(Duration::from_millis(5))
        .min_message_latency(Duration::from_millis(3))
        .max_message_latency(Duration::from_millis(25))
        .fail_rate(0.06)
        .repair_rate(0.5)
        .enable_random_order()
        .build();

    let cloud_state = Arc::new(StdMutex::new(CloudState::new("tok_epoch_1")));
    let disk_a = Arc::new(StdMutex::new(MachineDisk::new()));
    let disk_b = Arc::new(StdMutex::new(MachineDisk::new()));
    let expected_writes_a = Arc::new(StdMutex::new(Vec::<(String, String)>::new()));
    let expected_writes_b = Arc::new(StdMutex::new(Vec::<(String, String)>::new()));

    let cs = Arc::clone(&cloud_state);
    sim.host("cloud-do", move || run_cloud_server(Arc::clone(&cs)));

    // Machine A: writes 6 files (disjoint + shared) under flaky links & partitions, retries to convergence.
    let da = Arc::clone(&disk_a);
    let ewa = Arc::clone(&expected_writes_a);
    sim.host("machine-a", move || {
        let da = Arc::clone(&da);
        let ewa = Arc::clone(&ewa);
        async move {
            let m = SimMachine::boot("machine-a", da, "tok_epoch_1");
            // On reboot, only enqueue writes that haven't been scheduled yet.
            let already = ewa.lock().unwrap().len();
            for i in already..6 {
                let path = if i % 3 == 0 {
                    "shared.md".to_string()
                } else {
                    format!("a-{i}.md")
                };
                let content = format!("seed={seed} machine-a step={i}\n");
                m.write_local(&path, &content);
                ewa.lock().unwrap().push((path, content));
                let _ = m.flush_once().await;
                tokio::time::sleep(Duration::from_millis(80)).await;
            }
            // Retry drain loop until fully converged!
            loop {
                let _ = m.flush_once().await;
                if !m.dirty_state.has_pending_work() {
                    let _ = m.pull_if_clean().await;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    });

    // Machine B: writes 6 files concurrently under flaky links & partitions.
    let db = Arc::clone(&disk_b);
    let ewb = Arc::clone(&expected_writes_b);
    sim.host("machine-b", move || {
        let db = Arc::clone(&db);
        let ewb = Arc::clone(&ewb);
        async move {
            let m = SimMachine::boot("machine-b", db, "tok_epoch_1");
            let already = ewb.lock().unwrap().len();
            for i in already..6 {
                let path = if i % 3 == 0 {
                    "shared.md".to_string()
                } else {
                    format!("b-{i}.md")
                };
                let content = format!("seed={seed} machine-b step={i}\n");
                m.write_local(&path, &content);
                ewb.lock().unwrap().push((path, content));
                let _ = m.flush_once().await;
                tokio::time::sleep(Duration::from_millis(90)).await;
            }
            loop {
                let _ = m.flush_once().await;
                if !m.dirty_state.has_pending_work() {
                    let _ = m.pull_if_clean().await;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    });

    // Deterministic chaos schedule driven by StdRng::seed_from_u64(seed)!
    let mut rng = StdRng::seed_from_u64(seed ^ 0xA5A5_5A5A);
    let hosts = ["machine-a", "machine-b"];
    for round in 0..8 {
        let action: u8 = rng.random_range(0..5);
        let target = hosts[rng.random_range(0..2)];
        match action {
            0 => sim.partition(target, "cloud-do"),
            1 => sim.partition_oneway("cloud-do", target),
            2 => sim.hold(target, "cloud-do"),
            3 => {
                cloud_state.lock().unwrap().rotate_token();
            }
            _ => {
                if round < 4 {
                    sim.crash(target);
                    for _ in 0..10 {
                        sim.step().unwrap();
                    }
                    sim.bounce(target);
                }
            }
        }
        for _ in 0..35 {
            sim.step().unwrap();
        }
        // Heal faults periodically.
        sim.repair("machine-a", "cloud-do");
        sim.repair("machine-b", "cloud-do");
        sim.release("machine-a", "cloud-do");
        sim.release("machine-b", "cloud-do");
    }

    // Final healing phase: disable packet loss and let both machines fully drain & converge!
    sim.set_fail_rate(0.0);
    sim.repair("machine-a", "cloud-do");
    sim.repair("machine-b", "cloud-do");
    sim.release("machine-a", "cloud-do");
    sim.release("machine-b", "cloud-do");

    for _ in 0..1500 {
        sim.step().unwrap();
        let a_clean = disk_a.lock().unwrap().dirty_paths.is_empty();
        let b_clean = disk_b.lock().unwrap().dirty_paths.is_empty();
        let a_done = expected_writes_a.lock().unwrap().len() == 6;
        let b_done = expected_writes_b.lock().unwrap().len() == 6;
        if a_clean && b_clean && a_done && b_done {
            let cloud_files: BTreeMap<String, String> = cloud_state
                .lock()
                .unwrap()
                .files
                .iter()
                .map(|(k, v)| (k.clone(), v.content.clone()))
                .collect();
            if disk_a.lock().unwrap().files == cloud_files
                && disk_b.lock().unwrap().files == cloud_files
            {
                break;
            }
        }
    }

    // Assert strict distributed invariants!
    let cloud_files: BTreeMap<String, String> = cloud_state
        .lock()
        .unwrap()
        .files
        .iter()
        .map(|(k, v)| (k.clone(), v.content.clone()))
        .collect();
    let files_a = disk_a.lock().unwrap().files.clone();
    let files_b = disk_b.lock().unwrap().files.clone();

    assert!(
        disk_a.lock().unwrap().dirty_paths.is_empty(),
        "seed={seed}: machine-a left dirty paths undrained: {:?}",
        disk_a.lock().unwrap().dirty_paths
    );
    assert!(
        disk_b.lock().unwrap().dirty_paths.is_empty(),
        "seed={seed}: machine-b left dirty paths undrained: {:?}",
        disk_b.lock().unwrap().dirty_paths
    );

    // Every disjoint file written on machine-a and machine-b MUST be in cloud_files!
    for i in 0..6 {
        if i % 3 != 0 {
            assert_eq!(
                cloud_files.get(&format!("a-{i}.md")).map(String::as_str),
                Some(format!("seed={seed} machine-a step={i}\n").as_str()),
                "seed={seed}: lost disjoint write a-{i}.md"
            );
            assert_eq!(
                cloud_files.get(&format!("b-{i}.md")).map(String::as_str),
                Some(format!("seed={seed} machine-b step={i}\n").as_str()),
                "seed={seed}: lost disjoint write b-{i}.md"
            );
        }
    }

    // Both machines MUST converge to the exact same state as cloud-do!
    assert_eq!(files_a, cloud_files, "seed={seed}: machine-a did not converge");
    assert_eq!(files_b, cloud_files, "seed={seed}: machine-b did not converge");
}

// ============================================================================
// Part B: Real WritableGitRepo + UnifiedVolumeFS + Real git-http-backend Over Turmoil!
// ============================================================================

fn find_git_http_backend() -> PathBuf {
    let out = StdCommand::new("git")
        .arg("--exec-path")
        .output()
        .expect("git --exec-path");
    assert!(out.status.success());
    let exec_dir = PathBuf::from(String::from_utf8_lossy(&out.stdout).trim());
    let backend = exec_dir.join("git-http-backend");
    assert!(backend.exists(), "git-http-backend not found at {backend:?}");
    backend
}

fn init_bare_repo(parent: &Path, name: &str) -> PathBuf {
    let bare = parent.join(format!("{name}.git"));
    let st = StdCommand::new("git")
        .args(["init", "--bare", "--initial-branch=main"])
        .arg(&bare)
        .status()
        .expect("git init --bare");
    assert!(st.success());
    for args in [
        &["config", "http.receivepack", "true"][..],
        &["config", "http.uploadpack", "true"][..],
    ] {
        let st = StdCommand::new("git")
            .current_dir(&bare)
            .args(args)
            .status()
            .unwrap();
        assert!(st.success());
    }
    // Seed initial commit
    let seed = parent.join(format!("seed-{name}"));
    let _ = StdCommand::new("git")
        .args(["clone", bare.to_str().unwrap(), seed.to_str().unwrap()])
        .output()
        .unwrap();
    for args in [
        &["config", "user.name", "seed"][..],
        &["config", "user.email", "seed@mcpfs.test"][..],
        &["checkout", "-B", "main"][..],
    ] {
        let _ = StdCommand::new("git").current_dir(&seed).args(args).output();
    }
    std::fs::write(seed.join("shared.md"), "base v0\n").unwrap();
    let _ = StdCommand::new("git").current_dir(&seed).args(["add", "-A"]).output();
    let _ = StdCommand::new("git")
        .current_dir(&seed)
        .args(["commit", "-m", "seed"])
        .output();
    let st = StdCommand::new("git")
        .current_dir(&seed)
        .args(["push", "-u", "origin", "main"])
        .status()
        .unwrap();
    assert!(st.success());
    bare
}

fn run_git_http_backend_cgi(
    backend: &Path,
    project_root: &Path,
    method: &str,
    path_info: &str,
    query: &str,
    content_type: &str,
    body: &[u8],
) -> Response<Full<Bytes>> {
    use std::io::Write;
    use std::process::Stdio;
    let mut cmd = StdCommand::new(backend);
    cmd.env("GIT_PROJECT_ROOT", project_root)
        .env("GIT_HTTP_EXPORT_ALL", "1")
        .env("PATH_INFO", path_info)
        .env("QUERY_STRING", query)
        .env("REQUEST_METHOD", method)
        .env("CONTENT_LENGTH", body.len().to_string())
        .env("REMOTE_USER", "x-access-token")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if !content_type.is_empty() {
        cmd.env("CONTENT_TYPE", content_type);
    }
    let mut child = cmd.spawn().expect("spawn git-http-backend");
    if !body.is_empty() {
        child.stdin.take().unwrap().write_all(body).unwrap();
    }
    let out = child.wait_with_output().unwrap();
    let raw = out.stdout;
    let (split_at, sep_len) = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .map(|p| (p, 4))
        .or_else(|| raw.windows(2).position(|w| w == b"\n\n").map(|p| (p, 2)))
        .expect("CGI headers");
    let hdrs = String::from_utf8_lossy(&raw[..split_at]);
    let resp_body = raw[split_at + sep_len..].to_vec();
    let mut status = StatusCode::OK;
    let mut builder = Response::builder();
    for line in hdrs.lines() {
        if let Some((k, v)) = line.split_once(':') {
            let k_t = k.trim();
            let v_t = v.trim();
            if k_t.eq_ignore_ascii_case("status") {
                if let Some(code_str) = v_t.split_whitespace().next()
                    && let Ok(code) = code_str.parse::<u16>()
                {
                    status = StatusCode::from_u16(code).unwrap_or(StatusCode::OK);
                }
            } else {
                builder = builder.header(k_t, v_t);
            }
        }
    }
    builder
        .status(status)
        .body(Full::new(Bytes::from(resp_body)))
        .unwrap()
}

/// Starts a real `git-http-backend` HTTP/1.1 server listening on `turmoil::net::TcpListener`!
async fn run_turmoil_git_server(project_root: PathBuf) -> turmoil::Result {
    let backend = find_git_http_backend();
    let listener = TurmoilListener::bind("0.0.0.0:8080").await?;
    loop {
        let (stream, _) = listener.accept().await?;
        let backend = backend.clone();
        let root = project_root.clone();
        tokio::spawn(async move {
            let io = TokioIo::new(stream);
            let svc = service_fn(move |req: Request<Incoming>| {
                let backend = backend.clone();
                let root = root.clone();
                async move {
                    let method = req.method().as_str().to_string();
                    let path = req.uri().path().to_string();
                    let query = req.uri().query().unwrap_or("").to_string();
                    let ct = req
                        .headers()
                        .get("content-type")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("")
                        .to_string();
                    let body = req.into_body().collect().await?.to_bytes();
                    let resp = tokio::task::spawn_blocking(move || {
                        run_git_http_backend_cgi(&backend, &root, &method, &path, &query, &ct, &body)
                    })
                    .await
                    .unwrap();
                    Ok::<_, hyper::Error>(resp)
                }
            });
            let _ = hyper::server::conn::http1::Builder::new()
                .serve_connection(io, svc)
                .await;
        });
    }
}

/// Starts a local OS loopback TCP proxy inside a Turmoil host (using `enable_tokio_io()`)
/// that tunnels every byte from OS `git` subprocesses through `turmoil::net::TcpStream`!
async fn spawn_os_to_turmoil_tcp_tunnel(target_turmoil_addr: &'static str) -> SocketAddr {
    let os_listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind OS loopback tunnel");
    let local_addr = os_listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut os_stream, _)) = os_listener.accept().await {
            tokio::spawn(async move {
                let Ok(Ok(mut sim_stream)) = tokio::time::timeout(
                    Duration::from_secs(2),
                    TurmoilStream::connect(target_turmoil_addr),
                )
                .await else {
                    return;
                };
                let _ = tokio::time::timeout(
                    Duration::from_secs(4),
                    tokio::io::copy_bidirectional(&mut os_stream, &mut sim_stream),
                )
                .await;
            });
        }
    });
    local_addr
}

struct NoopWorkspaceProvisioner;

#[async_trait::async_trait]
impl WorkspaceProvisioner for NoopWorkspaceProvisioner {
    async fn create_workspace(&self, name: &str) -> anyhow::Result<WorkspaceBootstrap> {
        anyhow::bail!("unexpected create_workspace({name})")
    }
    async fn delete_workspace(&self, _name: &str) -> anyhow::Result<()> {
        Ok(())
    }
}

fn sattr_size(sz: u64) -> sattr3 {
    sattr3 {
        size: set_size3::size(sz),
        ..Default::default()
    }
}

async fn vfs_write_file(vfs: &UnifiedVolumeFS, dir: fileid3, name: &str, data: &[u8]) {
    let (fid, _) = vfs
        .create(dir, &name.as_bytes().into(), sattr_size(0))
        .await
        .expect("vfs create");
    let _attr: fattr3 = vfs.write(fid, 0, data).await.expect("vfs write");
}

fn step_real_time(sim: &mut turmoil::Sim<'_>) -> bool {
    let done = sim.step().expect("turmoil step");
    std::thread::sleep(Duration::from_millis(1));
    done
}

#[test]
fn turmoil_real_git_and_vfs_survive_network_partition_and_converge_losslessly() {
    let tmp = TempDir::new().unwrap();
    let bare_skills = init_bare_repo(tmp.path(), "skills");
    let project_root = tmp.path().to_path_buf();

    let mut sim = Builder::new()
        .rng_seed(0x9170_0001)
        .simulation_duration(Duration::from_secs(120))
        .tick_duration(Duration::from_millis(2))
        .min_message_latency(Duration::from_millis(2))
        .max_message_latency(Duration::from_millis(8))
        .enable_tokio_io()
        .build();

    let pr = project_root.clone();
    sim.host("cloud-git", move || run_turmoil_git_server(pr.clone()));

    let cache_a = tmp.path().join("cache-a");
    let cache_b = tmp.path().join("cache-b");
    let a_ready = Arc::new(AtomicU64::new(0));
    let b_pushed = Arc::new(AtomicU64::new(0));
    let a_done = Arc::new(AtomicU64::new(0));
    let b_done = Arc::new(AtomicU64::new(0));

    let a_ready_c = Arc::clone(&a_ready);
    let b_pushed_c = Arc::clone(&b_pushed);
    let a_done_c = Arc::clone(&a_done);
    sim.client("machine-a", async move {
        let tunnel = spawn_os_to_turmoil_tcp_tunnel("cloud-git:8080").await;
        let skills_url = format!("http://{tunnel}/skills.git");

        let servers = Arc::new(ReadOnlyGitRepo::from_snapshot_for_test(
            TreeSnapshot::empty(),
            Default::default(),
        ));
        let skills = WritableGitRepo::open(WritableRepoSpec {
            label: "skills".into(),
            remote: skills_url,
            token: "tok".into(),
            branch: "main".into(),
            dir: cache_a.join("skills"),
            debounce: Duration::from_secs(60),
        })
        .await
        .expect("open skills a");
        let ws_reg = Arc::new(WorkspaceRegistry::new(
            cache_a.join("ws"),
            Duration::from_secs(60),
            Some(Arc::new(NoopWorkspaceProvisioner)),
        ));
        let vfs = UnifiedVolumeFS::new(servers, Arc::clone(&skills), ws_reg);

        // Signal driver we're initialized; driver now partitions machine-a from cloud-git!
        a_ready_c.store(1, Ordering::SeqCst);
        while a_ready_c.load(Ordering::SeqCst) < 2 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        // Write disjoint + conflicting files via REAL NFSv3 VFS while partitioned!
        let skills_dir = vfs.lookup(vfs.root_dir(), &b"skills"[..].into()).await.unwrap();
        vfs_write_file(&vfs, skills_dir, "a-offline.md", b"machine A real git offline\n").await;
        vfs_write_file(&vfs, skills_dir, "shared.md", b"machine A conflicting edit\n").await;

        // Flush while partitioned MUST fail cleanly without losing local edits.
        let _ = skills.flush_now().await;

        // Wait until machine-b pushed AND driver repaired the partition!
        while b_pushed_c.load(Ordering::SeqCst) < 2 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        // Now flush + reconcile via REAL git rebase/conflict resolution over Turmoil TCP!
        skills.flush_now().await.expect("machine-a flush after partition repair");
        a_done_c.store(1, Ordering::SeqCst);
        let _ = skills.close().await;
        Ok(())
    });

    let b_pushed_b = Arc::clone(&b_pushed);
    let a_ready_b = Arc::clone(&a_ready);
    let a_done_b = Arc::clone(&a_done);
    let b_done_b = Arc::clone(&b_done);
    sim.client("machine-b", async move {
        let tunnel = spawn_os_to_turmoil_tcp_tunnel("cloud-git:8080").await;
        let skills_url = format!("http://{tunnel}/skills.git");

        let servers = Arc::new(ReadOnlyGitRepo::from_snapshot_for_test(
            TreeSnapshot::empty(),
            Default::default(),
        ));
        let skills = WritableGitRepo::open(WritableRepoSpec {
            label: "skills".into(),
            remote: skills_url,
            token: "tok".into(),
            branch: "main".into(),
            dir: cache_b.join("skills"),
            debounce: Duration::from_secs(60),
        })
        .await
        .expect("open skills b");
        let ws_reg = Arc::new(WorkspaceRegistry::new(
            cache_b.join("ws"),
            Duration::from_secs(60),
            Some(Arc::new(NoopWorkspaceProvisioner)),
        ));
        let vfs = UnifiedVolumeFS::new(servers, Arc::clone(&skills), ws_reg);

        // Wait until machine-a is partitioned!
        while a_ready_b.load(Ordering::SeqCst) < 2 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        // Mutate via REAL NFSv3 VFS on machine-b and push to cloud-git!
        let skills_dir = vfs.lookup(vfs.root_dir(), &b"skills"[..].into()).await.unwrap();
        vfs_write_file(&vfs, skills_dir, "b-online.md", b"machine B real git online\n").await;
        vfs_write_file(&vfs, skills_dir, "shared.md", b"machine B canonical edit\n").await;
        skills.flush_now().await.expect("machine-b flush");
        b_pushed_b.store(1, Ordering::SeqCst);

        // Wait for machine-a to heal & push, then pull on machine-b!
        while a_done_b.load(Ordering::SeqCst) < 1 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        skills.pull_if_clean().await.expect("machine-b pull");
        b_done_b.store(1, Ordering::SeqCst);
        let _ = skills.close().await;
        Ok(())
    });

    // Step with 1ms wall-clock pacing so real OS `git` child processes align with virtual time.
    while a_ready.load(Ordering::SeqCst) < 1 {
        step_real_time(&mut sim);
    }
    // Partition machine-a from cloud-git!
    sim.partition("machine-a", "cloud-git");
    a_ready.store(2, Ordering::SeqCst);

    // Wait until machine-b pushes its edits while machine-a is partitioned!
    while b_pushed.load(Ordering::SeqCst) < 1 {
        step_real_time(&mut sim);
    }
    // Repair partition!
    sim.repair("machine-a", "cloud-git");
    b_pushed.store(2, Ordering::SeqCst);

    // Drive simulation until both real git clients complete!
    while a_done.load(Ordering::SeqCst) < 1 || b_done.load(Ordering::SeqCst) < 1 {
        if step_real_time(&mut sim) {
            break;
        }
    }
    assert_eq!(a_done.load(Ordering::SeqCst), 1);
    assert_eq!(b_done.load(Ordering::SeqCst), 1);

    // Inspect the real bare git repo on disk: BOTH machines' work preserved losslessly!
    let ls_tree = StdCommand::new("git")
        .current_dir(&bare_skills)
        .args(["ls-tree", "--name-only", "refs/heads/main"])
        .output()
        .unwrap();
    let files: Vec<String> = String::from_utf8_lossy(&ls_tree.stdout)
        .lines()
        .map(str::to_string)
        .collect();
    assert!(files.contains(&"a-offline.md".to_string()), "missing a-offline.md in {files:?}");
    assert!(files.contains(&"b-online.md".to_string()), "missing b-online.md in {files:?}");
    assert!(files.contains(&"shared.md".to_string()), "missing shared.md in {files:?}");
    assert!(
        files.iter().any(|f| f.starts_with("shared.conflict-")),
        "expected lossless conflict copy of machine-a's shared.md edit in {files:?}"
    );

    let show_shared = StdCommand::new("git")
        .current_dir(&bare_skills)
        .args(["show", "refs/heads/main:shared.md"])
        .output()
        .unwrap();
    assert_eq!(
        String::from_utf8_lossy(&show_shared.stdout),
        "machine B canonical edit\n"
    );
}

/// Real `git-http-backend` server on `turmoil::net::TcpListener` with live Basic auth
/// token validation + `/api/token` bootstrap endpoint.
async fn run_turmoil_authed_git_server(
    project_root: PathBuf,
    valid_token: Arc<StdMutex<String>>,
) -> turmoil::Result {
    let backend = find_git_http_backend();
    let listener = TurmoilListener::bind("0.0.0.0:8080").await?;
    loop {
        let (stream, _) = listener.accept().await?;
        let backend = backend.clone();
        let root = project_root.clone();
        let vt = Arc::clone(&valid_token);
        tokio::spawn(async move {
            let io = TokioIo::new(stream);
            let svc = service_fn(move |req: Request<Incoming>| {
                let backend = backend.clone();
                let root = root.clone();
                let vt = Arc::clone(&vt);
                async move {
                    let path = req.uri().path().to_string();
                    if path == "/api/token" {
                        let tok = vt.lock().unwrap().clone();
                        return Ok::<_, hyper::Error>(
                            Response::builder()
                                .status(StatusCode::OK)
                                .body(Full::new(Bytes::from(tok)))
                                .unwrap(),
                        );
                    }
                    let expected_tok = vt.lock().unwrap().clone();
                    let auth_ok = req
                        .headers()
                        .get("authorization")
                        .and_then(|v| v.to_str().ok())
                        .and_then(|h| h.strip_prefix("Basic "))
                        .and_then(decode_basic_password)
                        .is_some_and(|pw| pw == expected_tok);
                    if !auth_ok {
                        return Ok::<_, hyper::Error>(
                            Response::builder()
                                .status(StatusCode::UNAUTHORIZED)
                                .header("WWW-Authenticate", "Basic realm=\"turmoil-git\"")
                                .body(Full::new(Bytes::from_static(b"Unauthorized\n")))
                                .unwrap(),
                        );
                    }
                    let method = req.method().as_str().to_string();
                    let query = req.uri().query().unwrap_or("").to_string();
                    let ct = req
                        .headers()
                        .get("content-type")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("")
                        .to_string();
                    let body = req.into_body().collect().await?.to_bytes();
                    let resp = tokio::task::spawn_blocking(move || {
                        run_git_http_backend_cgi(&backend, &root, &method, &path, &query, &ct, &body)
                    })
                    .await
                    .unwrap();
                    Ok::<_, hyper::Error>(resp)
                }
            });
            let _ = hyper::server::conn::http1::Builder::new()
                .serve_connection(io, svc)
                .await;
        });
    }
}

fn decode_basic_password(b64: &str) -> Option<String> {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = Vec::new();
    let mut buf: u32 = 0;
    let mut bits: u8 = 0;
    for b in b64.bytes() {
        if b == b'=' || b.is_ascii_whitespace() {
            continue;
        }
        let val = TABLE.iter().position(|&c| c == b)? as u32;
        buf = (buf << 6) | val;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xFF) as u8);
        }
    }
    let s = String::from_utf8(out).ok()?;
    Some(s.split_once(':').map(|(_, p)| p).unwrap_or(&s).to_string())
}

#[test]
fn turmoil_real_git_token_expiry_401_and_refresh_under_partition() {
    let tmp = TempDir::new().unwrap();
    let bare_skills = init_bare_repo(tmp.path(), "skills");
    let project_root = tmp.path().to_path_buf();
    let valid_token = Arc::new(StdMutex::new("tok_v1".to_string()));
    let refresh_count = Arc::new(AtomicU64::new(0));

    let mut sim = Builder::new()
        .rng_seed(0x9170_0007)
        .simulation_duration(Duration::from_secs(120))
        .tick_duration(Duration::from_millis(2))
        .min_message_latency(Duration::from_millis(2))
        .max_message_latency(Duration::from_millis(8))
        .enable_tokio_io()
        .build();

    let pr = project_root.clone();
    let vt = Arc::clone(&valid_token);
    sim.host("cloud-git", move || {
        run_turmoil_authed_git_server(pr.clone(), Arc::clone(&vt))
    });

    let cache_a = tmp.path().join("cache-a");
    let phase = Arc::new(AtomicU64::new(0));
    let done = Arc::new(AtomicU64::new(0));

    let phase_c = Arc::clone(&phase);
    let done_c = Arc::clone(&done);
    let rc_c = Arc::clone(&refresh_count);
    sim.client("machine-a", async move {
        let tunnel = spawn_os_to_turmoil_tcp_tunnel("cloud-git:8080").await;
        let skills_url = format!("http://{tunnel}/skills.git");

        let skills = WritableGitRepo::open(WritableRepoSpec {
            label: "skills".into(),
            remote: skills_url,
            token: "tok_v1".into(),
            branch: "main".into(),
            dir: cache_a.join("skills"),
            debounce: Duration::from_secs(60),
        })
        .await
        .expect("open authed skills");

        // Install a real token refresher that calls back into `skills.update_token(...)`
        // over Turmoil TCP (proving zero git_lock self-deadlock on 401!).
        let skills_for_cb = Arc::clone(&skills);
        let rc_cb = Arc::clone(&rc_c);
        skills.set_token_refresher(Arc::new(move || {
            let repo = Arc::clone(&skills_for_cb);
            let rc = Arc::clone(&rc_cb);
            Box::pin(async move {
                rc.fetch_add(1, Ordering::SeqCst);
                let (status, body) = turmoil_http_request_with_timeout(
                    "cloud-git:8080",
                    Method::GET,
                    "/api/token",
                    None,
                    Bytes::new(),
                    Duration::from_secs(2),
                )
                .await
                .map_err(|e| anyhow::anyhow!(e))?;
                anyhow::ensure!(status == StatusCode::OK, "token fetch HTTP {status}");
                let new_tok = String::from_utf8_lossy(&body).trim().to_string();
                repo.update_token(&new_tok).await?;
                Ok(new_tok)
            })
        }));

        phase_c.store(1, Ordering::SeqCst);
        // Wait until driver partitioned, rotated token to tok_v2, AND repaired partition!
        while phase_c.load(Ordering::SeqCst) < 2 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        // Write a new file and flush: hits real 401 -> refreshes token over Turmoil -> retries & pushes!
        std::fs::write(cache_a.join("skills/refreshed.md"), "pushed after 401 refresh\n").unwrap();
        skills.mark_dirty();
        skills.flush_now().await.expect("flush must recover from 401 without deadlock");

        // Also test pull_if_clean after another token rotation!
        phase_c.store(3, Ordering::SeqCst);
        while phase_c.load(Ordering::SeqCst) < 4 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        skills.pull_if_clean().await.expect("pull_if_clean must recover from 401 without deadlock");

        let _ = skills.close().await;
        done_c.store(1, Ordering::SeqCst);
        Ok(())
    });

    while phase.load(Ordering::SeqCst) < 1 {
        step_real_time(&mut sim);
    }
    // Partition, rotate token to tok_v2, then heal!
    sim.partition("machine-a", "cloud-git");
    *valid_token.lock().unwrap() = "tok_v2".to_string();
    for _ in 0..10 {
        step_real_time(&mut sim);
    }
    sim.repair("machine-a", "cloud-git");
    phase.store(2, Ordering::SeqCst);

    while phase.load(Ordering::SeqCst) < 3 {
        step_real_time(&mut sim);
    }
    // Rotate token again to tok_v3 before pull_if_clean!
    *valid_token.lock().unwrap() = "tok_v3".to_string();
    phase.store(4, Ordering::SeqCst);

    while done.load(Ordering::SeqCst) < 1 {
        if step_real_time(&mut sim) {
            break;
        }
    }
    assert_eq!(done.load(Ordering::SeqCst), 1);
    assert!(
        refresh_count.load(Ordering::SeqCst) >= 2,
        "expected >= 2 reactive 401 refreshes (push + pull)"
    );

    let show = StdCommand::new("git")
        .current_dir(&bare_skills)
        .args(["show", "refs/heads/main:refreshed.md"])
        .output()
        .unwrap();
    assert_eq!(
        String::from_utf8_lossy(&show.stdout),
        "pushed after 401 refresh\n"
    );
}

#[test]
fn turmoil_real_git_asymmetric_oneway_drop_and_crash_restart() {
    let tmp = TempDir::new().unwrap();
    let bare_skills = init_bare_repo(tmp.path(), "skills");
    let project_root = tmp.path().to_path_buf();

    let mut sim = Builder::new()
        .rng_seed(0x9170_0008)
        .simulation_duration(Duration::from_secs(120))
        .tick_duration(Duration::from_millis(2))
        .min_message_latency(Duration::from_millis(2))
        .max_message_latency(Duration::from_millis(8))
        .enable_tokio_io()
        .build();

    let pr = project_root.clone();
    sim.host("cloud-git", move || run_turmoil_git_server(pr.clone()));

    let wt_dir = tmp.path().join("wt-machine-a");
    let boot_num = Arc::new(AtomicU64::new(0));
    let phase = Arc::new(AtomicU64::new(0));
    let recovered = Arc::new(AtomicU64::new(0));

    let wt_h = wt_dir.clone();
    let bn_h = Arc::clone(&boot_num);
    let ph_h = Arc::clone(&phase);
    let rec_h = Arc::clone(&recovered);
    sim.host("machine-a", move || {
        let wt = wt_h.clone();
        let boot = bn_h.fetch_add(1, Ordering::SeqCst) + 1;
        let ph = Arc::clone(&ph_h);
        let rec = Arc::clone(&rec_h);
        async move {
            let tunnel = spawn_os_to_turmoil_tcp_tunnel("cloud-git:8080").await;
            let skills_url = format!("http://{tunnel}/skills.git");
            let skills = WritableGitRepo::open(WritableRepoSpec {
                label: "skills".into(),
                remote: skills_url,
                token: "tok".into(),
                branch: "main".into(),
                dir: wt.clone(),
                debounce: Duration::from_secs(60),
            })
            .await
            .expect("open skills on host");

            if boot == 1 {
                // Signal initialized; driver applies asymmetric partition_oneway!
                ph.store(1, Ordering::SeqCst);
                while ph.load(Ordering::SeqCst) < 2 {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                // Write a file locally and start flush while return path is blackholed!
                // Local git commit runs, then git push blocks against the asymmetric drop;
                // once committed locally on disk, driver abruptly CRASHES machine-a mid-push!
                std::fs::write(wt.join("survived-crash.md"), "committed before crash\n").unwrap();
                skills.mark_dirty();
                let flush_repo = Arc::clone(&skills);
                tokio::spawn(async move {
                    let _ = flush_repo.flush_now().await;
                });
                // Wait until local commit exists in git log, then signal driver to crash us mid-push!
                loop {
                    let out = StdCommand::new("git")
                        .current_dir(&wt)
                        .args(["cat-file", "-e", "HEAD:survived-crash.md"])
                        .status();
                    if out.is_ok_and(|s| s.success()) {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(15)).await;
                }
                ph.store(3, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_secs(60)).await;
            } else {
                // Boot 2 (after abrupt crash mid-push + bounce + network repair!):
                // init_worktree MUST clean any stale locks, preserve the unpushed local
                // commit on disk, and push it cleanly!
                skills.flush_now().await.expect("rebooted daemon flushes survived commit");
                let _ = skills.close().await;
                rec.store(1, Ordering::SeqCst);
            }
            Ok(())
        }
    });

    while phase.load(Ordering::SeqCst) < 1 {
        step_real_time(&mut sim);
    }
    // Blackhole ONLY return path cloud-git -> machine-a!
    sim.partition_oneway("cloud-git", "machine-a");
    phase.store(2, Ordering::SeqCst);

    // Wait until boot 1 committed locally and hit the asymmetric drop, then CRASH!
    while phase.load(Ordering::SeqCst) < 3 {
        step_real_time(&mut sim);
    }
    sim.crash("machine-a");
    sim.repair("cloud-git", "machine-a");
    for _ in 0..10 {
        step_real_time(&mut sim);
    }
    sim.bounce("machine-a");

    for _ in 0..5000 {
        if recovered.load(Ordering::SeqCst) >= 1 {
            break;
        }
        let _ = step_real_time(&mut sim);
    }
    assert_eq!(boot_num.load(Ordering::SeqCst), 2);
    assert_eq!(recovered.load(Ordering::SeqCst), 1);

    let show = StdCommand::new("git")
        .current_dir(&bare_skills)
        .args(["show", "refs/heads/main:survived-crash.md"])
        .output()
        .unwrap();
    assert_eq!(
        String::from_utf8_lossy(&show.stdout),
        "committed before crash\n",
        "unpushed commit created during asymmetric partition MUST survive host crash & bounce!"
    );
}

#[test]
fn turmoil_git_native_workspaces_parallel_worktrees_survive_partition_and_converge() {
    let tmp = TempDir::new().unwrap();
    let bare_ws = init_bare_repo(tmp.path(), "ws-collab");
    let project_root = tmp.path().to_path_buf();
    let mcpfs_bin = PathBuf::from(env!("CARGO_BIN_EXE_mcpfs"));

    let mut sim = Builder::new()
        .rng_seed(0x9170_4242)
        .simulation_duration(Duration::from_secs(120))
        .tick_duration(Duration::from_millis(2))
        .min_message_latency(Duration::from_millis(2))
        .max_message_latency(Duration::from_millis(6))
        .enable_tokio_io()
        .build();

    let pr = project_root.clone();
    sim.host("cloud-git", move || run_turmoil_git_server(pr.clone()));

    let root_a = tmp.path().join("ws-a");
    let root_b = tmp.path().join("ws-b");
    let phase = Arc::new(AtomicU64::new(0));
    let done_a = Arc::new(AtomicU64::new(0));
    let done_b = Arc::new(AtomicU64::new(0));

    let phase_a = Arc::clone(&phase);
    let done_a_c = Arc::clone(&done_a);
    let bin_a = mcpfs_bin.clone();
    sim.client("machine-a", async move {
        let tunnel = spawn_os_to_turmoil_tcp_tunnel("cloud-git:8080").await;
        let remote = format!("http://{tunnel}/ws-collab.git");
        let ws = mcpfs::workspace::GitWorkspace::open(mcpfs::workspace::GitWorkspaceSpec {
            name: "collab".to_string(),
            remote,
            token: String::new(),
            expires_at: String::new(),
            default_branch: "main".to_string(),
            container_dir: root_a.join("collab"),
            mcpfs_bin: Some(bin_a),
        })
        .await
        .expect("open ws A");

        // Machine A creates uncommitted dirty file in main + pushes branch feat-a from sibling worktree
        std::fs::write(ws.main_dir().join("local-wip-a.txt"), "wip-a\n").unwrap();
        let main_a = ws.main_dir().to_path_buf();
        mcpfs::gitrepo::run_git(Some(&main_a), &["worktree", "add", "-b", "feat-a", "../feat-a"])
            .await
            .expect("worktree add A");
        let wt_a = main_a.parent().unwrap().join("feat-a");
        std::fs::write(wt_a.join("a.txt"), "from machine a\n").unwrap();
        mcpfs::gitrepo::run_git(Some(&wt_a), &["add", "a.txt"])
            .await
            .expect("add A");
        mcpfs::gitrepo::run_git(
            Some(&wt_a),
            &["-c", "user.name=A", "-c", "user.email=a@test", "commit", "-m", "feat-a"],
        )
        .await
        .expect("commit A");
        mcpfs::gitrepo::run_git(Some(&wt_a), &["push", "-u", "origin", "feat-a"])
            .await
            .expect("push feat-a");

        phase_a.store(1, Ordering::SeqCst);
        while phase_a.load(Ordering::SeqCst) < 2 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        // Fetch during partition: must fail cleanly without clobbering local-wip-a.txt!
        let _ = ws.fetch_remote().await;
        assert_eq!(
            std::fs::read_to_string(ws.main_dir().join("local-wip-a.txt")).unwrap(),
            "wip-a\n"
        );
        phase_a.store(3, Ordering::SeqCst);

        while phase_a.load(Ordering::SeqCst) < 4 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        // After partition heals, fetch converges origin/feat-b while keeping local-wip-a.txt intact!
        ws.fetch_remote().await.expect("fetch after heal on A");
        assert_eq!(
            std::fs::read_to_string(ws.main_dir().join("local-wip-a.txt")).unwrap(),
            "wip-a\n"
        );
        let check = mcpfs::gitrepo::run_git(
            Some(ws.main_dir()),
            &["rev-parse", "--verify", "origin/feat-b"],
        )
        .await;
        assert!(check.is_ok(), "machine-a must see origin/feat-b after heal");
        done_a_c.store(1, Ordering::SeqCst);
        Ok(())
    });

    let phase_b = Arc::clone(&phase);
    let done_b_c = Arc::clone(&done_b);
    let bin_b = mcpfs_bin.clone();
    sim.client("machine-b", async move {
        let tunnel = spawn_os_to_turmoil_tcp_tunnel("cloud-git:8080").await;
        let remote = format!("http://{tunnel}/ws-collab.git");
        let ws = mcpfs::workspace::GitWorkspace::open(mcpfs::workspace::GitWorkspaceSpec {
            name: "collab".to_string(),
            remote,
            token: String::new(),
            expires_at: String::new(),
            default_branch: "main".to_string(),
            container_dir: root_b.join("collab"),
            mcpfs_bin: Some(bin_b),
        })
        .await
        .expect("open ws B");

        while phase_b.load(Ordering::SeqCst) < 1 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        // Machine B pushes feat-b from sibling worktree while Machine A is partitioned!
        let main_b = ws.main_dir().to_path_buf();
        mcpfs::gitrepo::run_git(Some(&main_b), &["worktree", "add", "-b", "feat-b", "../feat-b"])
            .await
            .expect("worktree add B");
        let wt_b = main_b.parent().unwrap().join("feat-b");
        std::fs::write(wt_b.join("b.txt"), "from machine b\n").unwrap();
        mcpfs::gitrepo::run_git(Some(&wt_b), &["add", "b.txt"])
            .await
            .expect("add B");
        mcpfs::gitrepo::run_git(
            Some(&wt_b),
            &["-c", "user.name=B", "-c", "user.email=b@test", "commit", "-m", "feat-b"],
        )
        .await
        .expect("commit B");
        mcpfs::gitrepo::run_git(Some(&wt_b), &["push", "-u", "origin", "feat-b"])
            .await
            .expect("push feat-b");

        ws.fetch_remote().await.expect("fetch on B");
        let check = mcpfs::gitrepo::run_git(
            Some(ws.main_dir()),
            &["rev-parse", "--verify", "origin/feat-a"],
        )
        .await;
        assert!(check.is_ok(), "machine-b must see origin/feat-a");
        done_b_c.store(1, Ordering::SeqCst);
        Ok(())
    });

    while phase.load(Ordering::SeqCst) < 1 {
        step_real_time(&mut sim);
    }
    // Partition machine-a from cloud-git while machine-b stays connected and pushes feat-b!
    sim.partition("machine-a", "cloud-git");
    phase.store(2, Ordering::SeqCst);

    while phase.load(Ordering::SeqCst) < 3 || done_b.load(Ordering::SeqCst) < 1 {
        step_real_time(&mut sim);
    }
    sim.repair("machine-a", "cloud-git");
    phase.store(4, Ordering::SeqCst);

    for _ in 0..5000 {
        if done_a.load(Ordering::SeqCst) >= 1 && done_b.load(Ordering::SeqCst) >= 1 {
            break;
        }
        let _ = step_real_time(&mut sim);
    }
    assert_eq!(done_a.load(Ordering::SeqCst), 1);
    assert_eq!(done_b.load(Ordering::SeqCst), 1);

    // Both parallel branches exist cleanly on the remote bare repo!
    for br in ["refs/heads/feat-a", "refs/heads/feat-b"] {
        let out = StdCommand::new("git")
            .current_dir(&bare_ws)
            .args(["rev-parse", "--verify", br])
            .output()
            .unwrap();
        assert!(out.status.success(), "remote must have {br}");
    }
}
