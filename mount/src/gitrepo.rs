use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex, RwLock as StdRwLock};
use std::time::{Duration, SystemTime};

use anyhow::{Context, Result, bail};
use futures_like_refresher::TokenRefreshFn;
use tokio::process::Command;
use tokio::sync::{Mutex as AsyncMutex, Notify};
use url::Url;

use crate::client::{WorkspaceBootstrap, WorkspaceProvisioner};
use crate::config::validate_name;
use crate::secretscan::{SecretFinding, format_findings, scan_worktree};
use crate::sync_core::{
    DirtyFlushCoordinator, FlushCompletion, ProvisionDecision, SnapshotSlot,
    WorkspaceProvisionCoordinator,
};

pub const DEFAULT_WRITE_DEBOUNCE: Duration = Duration::from_millis(750);

mod futures_like_refresher {
    use std::future::Future;
    use std::pin::Pin;
    use std::sync::Arc;

    use anyhow::Result;

    pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;
    pub type TokenRefreshFn = Arc<dyn Fn() -> BoxFuture<'static, Result<String>> + Send + Sync>;
}

pub use futures_like_refresher::BoxFuture;

#[derive(Debug, Clone)]
pub struct GitFileEntry {
    pub path: String,
    pub oid: String,
    pub executable: bool,
    pub size: u64,
}

#[derive(Debug, Clone)]
pub struct TreeSnapshot {
    pub head: String,
    pub loaded_at: SystemTime,
    pub files: HashMap<String, GitFileEntry>,
    pub dirs: HashMap<String, Vec<String>>,
}

impl TreeSnapshot {
    pub fn empty() -> Self {
        let mut dirs = HashMap::new();
        dirs.insert(String::new(), Vec::new());
        Self {
            head: String::new(),
            loaded_at: SystemTime::now(),
            files: HashMap::new(),
            dirs,
        }
    }
}

/// Manages a bare blobless (`--filter=blob:none`) clone of `u-<userSlug>-servers`.
/// Snapshots are swapped atomically via `SnapshotSlot<TreeSnapshot>` so concurrent
/// NFS readers never observe partial state.
pub struct ReadOnlyGitRepo {
    cache_dir: PathBuf,
    raw_remote: String,
    branch: String,
    git_lock: AsyncMutex<()>,
    auth_remote: StdRwLock<String>,
    on_auth_error: StdRwLock<Option<TokenRefreshFn>>,
    snapshot: SnapshotSlot<TreeSnapshot>,
    blob_cache: StdRwLock<HashMap<String, Vec<u8>>>,
}

impl ReadOnlyGitRepo {
    pub async fn open(
        remote: impl Into<String>,
        token: &str,
        branch: &str,
        cache_dir: PathBuf,
    ) -> Result<Self> {
        let branch = if branch.is_empty() { "main" } else { branch }.to_string();
        let raw_remote = remote.into();
        let auth_remote = inject_basic_auth(&raw_remote, token)?;
        if let Some(parent) = cache_dir.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }

        let repo = Self {
            cache_dir,
            raw_remote,
            branch,
            git_lock: AsyncMutex::new(()),
            auth_remote: StdRwLock::new(auth_remote),
            on_auth_error: StdRwLock::new(None),
            snapshot: SnapshotSlot::new(TreeSnapshot::empty()),
            blob_cache: StdRwLock::new(HashMap::new()),
        };

        repo.init_clone().await?;
        repo.reload_snapshot().await?;
        Ok(repo)
    }

    pub fn from_snapshot_for_test(snapshot: TreeSnapshot, blobs: HashMap<String, Vec<u8>>) -> Self {
        Self {
            cache_dir: PathBuf::new(),
            raw_remote: String::new(),
            branch: "main".to_string(),
            git_lock: AsyncMutex::new(()),
            auth_remote: StdRwLock::new(String::new()),
            on_auth_error: StdRwLock::new(None),
            snapshot: SnapshotSlot::new(snapshot),
            blob_cache: StdRwLock::new(blobs),
        }
    }

    pub fn set_token_refresher(&self, refresher: TokenRefreshFn) {
        *self.on_auth_error.write().expect("refresher lock") = Some(refresher);
    }

    pub async fn update_token(&self, token: &str) -> Result<()> {
        let next_remote = inject_basic_auth(&self.raw_remote, token)?;
        let _guard = self.git_lock.lock().await;
        *self.auth_remote.write().expect("remote lock") = next_remote.clone();
        if self.cache_dir.join("HEAD").exists() {
            let _ = self
                .git_output(&["remote", "set-url", "origin", &next_remote])
                .await?;
        }
        Ok(())
    }

    async fn init_clone(&self) -> Result<()> {
        let _guard = self.git_lock.lock().await;
        let auth_remote = self.auth_remote.read().expect("remote lock").clone();

        if self.cache_dir.join("HEAD").exists() {
            if self
                .git_output(&["remote", "set-url", "origin", &auth_remote])
                .await
                .is_ok()
            {
                match self.fetch_locked().await {
                    Ok(()) => return Ok(()),
                    Err(e) if is_unborn_branch_error(&e) => return Ok(()),
                    Err(_) => {}
                }
            }
            tokio::fs::remove_dir_all(&self.cache_dir).await?;
        }

        tokio::fs::create_dir_all(&self.cache_dir).await?;
        let init_branch = format!("--initial-branch={}", self.branch);
        run_git(
            None,
            &[
                "init",
                "--bare",
                &init_branch,
                &self.cache_dir.to_string_lossy(),
            ],
        )
        .await?;
        self.git_output(&["remote", "add", "origin", &auth_remote])
            .await?;
        let _ = self
            .git_output(&["config", "remote.origin.promisor", "true"])
            .await;
        let _ = self
            .git_output(&["config", "remote.origin.partialclonefilter", "blob:none"])
            .await;

        if let Err(e) = self.fetch_locked().await
            && !is_unborn_branch_error(&e)
        {
            return Err(e);
        }
        Ok(())
    }

    pub async fn fetch(&self) -> Result<()> {
        let fetch_res = {
            let _guard = self.git_lock.lock().await;
            self.fetch_locked().await
        };

        if let Err(err) = fetch_res {
            if is_git_auth_error(&err) {
                let refresher = self.on_auth_error.read().expect("refresher lock").clone();
                if let Some(refresher) = refresher {
                    let new_tok = refresher().await?;
                    if !new_tok.is_empty() {
                        self.update_token(&new_tok).await?;
                        let _guard = self.git_lock.lock().await;
                        if let Err(retry_err) = self.fetch_locked().await
                            && !is_unborn_branch_error(&retry_err)
                        {
                            return Err(retry_err);
                        }
                    }
                } else {
                    return Err(err);
                }
            } else if !is_unborn_branch_error(&err) {
                return Err(err);
            }
        }

        self.reload_snapshot().await
    }

    async fn fetch_locked(&self) -> Result<()> {
        let refspec = format!("+refs/heads/{0}:refs/heads/{0}", self.branch);
        self.git_output(&["fetch", "--filter=blob:none", "origin", &refspec])
            .await?;
        Ok(())
    }

    pub async fn reload_snapshot(&self) -> Result<()> {
        let ref_name = format!("refs/heads/{}", self.branch);
        let head = match self.git_output(&["rev-parse", "--verify", &ref_name]).await {
            Ok(bytes) => String::from_utf8_lossy(&bytes).trim().to_string(),
            Err(_) => {
                // Unborn/empty repository.
                return Ok(());
            }
        };

        if self.snapshot.load().head == head {
            return Ok(());
        }

        let tree_out = self.git_output(&["ls-tree", "-r", "-l", &head]).await?;
        let snap = build_tree_snapshot(&head, &String::from_utf8_lossy(&tree_out));
        let active_oids: BTreeSet<String> = snap.files.values().map(|e| e.oid.clone()).collect();

        self.snapshot.swap(snap);
        let mut cache = self.blob_cache.write().expect("blob cache lock");
        cache.retain(|oid, _| active_oids.contains(oid));
        Ok(())
    }

    pub fn snapshot(&self) -> Arc<TreeSnapshot> {
        self.snapshot.load()
    }

    pub async fn read_blob(&self, oid: &str) -> Result<Vec<u8>> {
        if let Some(cached) = self.blob_cache.read().expect("blob cache lock").get(oid) {
            return Ok(cached.clone());
        }
        let data = self.git_output(&["cat-file", "blob", oid]).await?;
        self.blob_cache
            .write()
            .expect("blob cache lock")
            .insert(oid.to_string(), data.clone());
        Ok(data)
    }

    pub fn blob_cache_len(&self) -> usize {
        self.blob_cache.read().expect("blob cache lock").len()
    }

    async fn git_output(&self, args: &[&str]) -> Result<Vec<u8>> {
        let mut full = Vec::with_capacity(args.len() + 2);
        full.push("--git-dir");
        let dir_str = self.cache_dir.to_string_lossy().to_string();
        full.push(&dir_str);
        full.extend_from_slice(args);
        run_git(None, &full).await
    }
}

/// Manages a read-write working tree backed by an Artifacts Git repository
/// (`skills/` or `workspace/<name>/`), with debounced, secret-scanned auto-commit & push.
pub struct WritableGitRepo {
    label: String,
    dir: PathBuf,
    raw_remote: String,
    branch: String,
    debounce: Duration,
    auth_remote: StdRwLock<String>,
    on_auth_error: StdRwLock<Option<TokenRefreshFn>>,
    coordinator: Arc<DirtyFlushCoordinator>,
    notify: Arc<Notify>,
    git_lock: AsyncMutex<()>,
    last_commit: StdMutex<String>,
    last_findings: StdMutex<Vec<SecretFinding>>,
}

impl WritableGitRepo {
    pub async fn open(
        label: impl Into<String>,
        remote: impl Into<String>,
        token: &str,
        branch: &str,
        dir: PathBuf,
        debounce: Duration,
    ) -> Result<Arc<Self>> {
        let branch = if branch.is_empty() { "main" } else { branch }.to_string();
        let debounce = if debounce.is_zero() {
            DEFAULT_WRITE_DEBOUNCE
        } else {
            debounce
        };
        let raw_remote = remote.into();
        let auth_remote = inject_basic_auth(&raw_remote, token)?;
        tokio::fs::create_dir_all(&dir)
            .await
            .with_context(|| format!("create worktree dir {}", dir.display()))?;

        let repo = Arc::new(Self {
            label: label.into(),
            dir,
            raw_remote,
            branch,
            debounce,
            auth_remote: StdRwLock::new(auth_remote),
            on_auth_error: StdRwLock::new(None),
            coordinator: Arc::new(DirtyFlushCoordinator::new()),
            notify: Arc::new(Notify::new()),
            git_lock: AsyncMutex::new(()),
            last_commit: StdMutex::new(String::new()),
            last_findings: StdMutex::new(Vec::new()),
        });

        repo.init_worktree().await?;
        Self::spawn_debouncer(repo.clone());
        Ok(repo)
    }

    pub fn label(&self) -> &str {
        &self.label
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn head(&self) -> String {
        self.last_commit.lock().expect("commit lock").clone()
    }

    pub fn last_findings(&self) -> Vec<SecretFinding> {
        self.last_findings.lock().expect("findings lock").clone()
    }

    pub fn set_token_refresher(&self, refresher: TokenRefreshFn) {
        *self.on_auth_error.write().expect("refresher lock") = Some(refresher);
    }

    pub async fn update_token(&self, token: &str) -> Result<()> {
        let next_remote = inject_basic_auth(&self.raw_remote, token)?;
        let _guard = self.git_lock.lock().await;
        *self.auth_remote.write().expect("remote lock") = next_remote.clone();
        if self.dir.join(".git").exists() && !next_remote.is_empty() {
            let _ = run_git(Some(&self.dir), &["remote", "set-url", "origin", &next_remote]).await;
        }
        Ok(())
    }

    async fn init_worktree(&self) -> Result<()> {
        let _guard = self.git_lock.lock().await;
        let auth_remote = self.auth_remote.read().expect("remote lock").clone();

        if !self.dir.join(".git").exists() {
            run_git(Some(&self.dir), &["init", "-b", &self.branch]).await?;
            if !auth_remote.is_empty() {
                run_git(Some(&self.dir), &["remote", "add", "origin", &auth_remote]).await?;
            }
        } else if !auth_remote.is_empty()
            && run_git(Some(&self.dir), &["remote", "set-url", "origin", &auth_remote])
                .await
                .is_err()
        {
            let _ = run_git(Some(&self.dir), &["remote", "add", "origin", &auth_remote]).await;
        }

        if !auth_remote.is_empty() {
            match run_git(Some(&self.dir), &["fetch", "origin", &self.branch]).await {
                Ok(_) => {
                    let status = run_git(Some(&self.dir), &["status", "--porcelain"])
                        .await
                        .unwrap_or_default();
                    if status.iter().all(|b| b.is_ascii_whitespace()) {
                        run_git(
                            Some(&self.dir),
                            &["checkout", "-B", &self.branch, "FETCH_HEAD"],
                        )
                        .await?;
                    }
                }
                Err(e) if is_unborn_branch_error(&e) => {}
                Err(e) => return Err(e),
            }
        }

        self.refresh_head_locked().await;
        Ok(())
    }

    async fn refresh_head_locked(&self) {
        if let Ok(out) = run_git(Some(&self.dir), &["rev-parse", "--verify", "HEAD"]).await {
            *self.last_commit.lock().expect("commit lock") =
                String::from_utf8_lossy(&out).trim().to_string();
        }
    }

    /// Marks the working tree dirty and resets the debounce timer.
    pub fn mark_dirty(&self) {
        if self.coordinator.mark_dirty().is_some() {
            self.notify.notify_one();
        }
    }

    fn spawn_debouncer(repo: Arc<Self>) {
        tokio::spawn(async move {
            loop {
                repo.notify.notified().await;
                loop {
                    let sleep = tokio::time::sleep(repo.debounce);
                    tokio::pin!(sleep);
                    tokio::select! {
                        () = &mut sleep => break,
                        () = repo.notify.notified() => {
                            // Debounce: reset wait window on subsequent writes.
                        }
                    }
                }
                if let Err(err) = repo.flush_pending().await {
                    tracing::warn!("auto-sync {} failed: {}", repo.label, err);
                }
            }
        });
    }

    async fn flush_pending(&self) -> Result<()> {
        let Some(ticket) = self.coordinator.try_begin_flush() else {
            return Ok(());
        };
        let res = self.execute_flush().await;
        let completion = self.coordinator.finish_flush(ticket, res.is_ok());
        if res.is_ok() && completion == FlushCompletion::NeedsAnotherFlush {
            self.notify.notify_one();
        }
        res
    }

    /// Runs the pre-commit Varlock secret scanner, commits changes, and pushes to Artifacts.
    /// If another flush is already in flight, waits for it to complete and drains any
    /// remaining dirty writes before returning so callers (including shutdown) have a
    /// strict durability barrier.
    pub async fn flush_now(&self) -> Result<()> {
        let mut forced_once = false;
        loop {
            let ticket = if !forced_once {
                self.coordinator.try_begin_flush_forced()
            } else {
                self.coordinator.try_begin_flush()
            };
            match ticket {
                Some(t) => {
                    forced_once = true;
                    let res = self.execute_flush().await;
                    let completion = self.coordinator.finish_flush(t, res.is_ok());
                    res?;
                    if completion == FlushCompletion::UpToDate {
                        return Ok(());
                    }
                }
                None => {
                    if forced_once && !self.coordinator.has_pending_work() {
                        return Ok(());
                    }
                    // Wait for the active flush holding git_lock to complete, then re-check.
                    let _ = self.git_lock.lock().await;
                    tokio::task::yield_now().await;
                }
            }
        }
    }

    async fn execute_flush(&self) -> Result<()> {
        let _guard = self.git_lock.lock().await;
        let status = run_git(Some(&self.dir), &["status", "--porcelain"]).await?;
        if status.iter().all(|b| b.is_ascii_whitespace()) {
            self.last_findings.lock().expect("findings lock").clear();
            return Ok(());
        }

        let dir_for_scan = self.dir.clone();
        let findings = tokio::task::spawn_blocking(move || scan_worktree(&dir_for_scan))
            .await
            .context("join secret scanner task")??;
        if !findings.is_empty() {
            let summary = format_findings(&findings);
            tracing::warn!(
                "[secret-scan] REFUSED commit in {}: {}",
                self.label,
                summary
            );
            *self.last_findings.lock().expect("findings lock") = findings;
            bail!("secret detected in {}: {}", self.label, summary);
        }
        self.last_findings.lock().expect("findings lock").clear();

        run_git(Some(&self.dir), &["add", "-A"]).await?;
        // Check if anything is actually staged.
        let staged_clean = Command::new("git")
            .arg("-C")
            .arg(&self.dir)
            .args(["diff", "--cached", "--quiet"])
            .status()
            .await
            .map(|s| s.success())
            .unwrap_or(false);
        if staged_clean {
            return Ok(());
        }

        let msg = format!(
            "mcpfs: sync {} ({})",
            self.label,
            chrono::Utc::now().to_rfc3339()
        );
        run_git(
            Some(&self.dir),
            &[
                "-c",
                "user.name=mcpfs",
                "-c",
                "user.email=mcpfs@local",
                "commit",
                "-m",
                &msg,
            ],
        )
        .await?;
        self.refresh_head_locked().await;

        let auth_remote = self.auth_remote.read().expect("remote lock").clone();
        if auth_remote.is_empty() {
            return Ok(());
        }

        let push_ref = format!("HEAD:{}", self.branch);
        if let Err(push_err) = run_git(Some(&self.dir), &["push", "-u", "origin", &push_ref]).await
        {
            if is_git_auth_error(&push_err) {
                let refresher = self.on_auth_error.read().expect("refresher lock").clone();
                if let Some(refresher) = refresher {
                    let new_tok = refresher().await?;
                    if !new_tok.is_empty() {
                        let next_remote = inject_basic_auth(&self.raw_remote, &new_tok)?;
                        *self.auth_remote.write().expect("remote lock") = next_remote.clone();
                        let _ = run_git(
                            Some(&self.dir),
                            &["remote", "set-url", "origin", &next_remote],
                        )
                        .await;
                        run_git(Some(&self.dir), &["push", "-u", "origin", &push_ref]).await?;
                        return Ok(());
                    }
                }
                return Err(push_err);
            }
            if is_non_fast_forward_error(&push_err) {
                run_git(
                    Some(&self.dir),
                    &[
                        "-c",
                        "user.name=mcpfs",
                        "-c",
                        "user.email=mcpfs@local",
                        "pull",
                        "--rebase",
                        "--autostash",
                        "origin",
                        &self.branch,
                    ],
                )
                .await?;
                self.refresh_head_locked().await;
                run_git(Some(&self.dir), &["push", "-u", "origin", &push_ref]).await?;
                return Ok(());
            }
            return Err(push_err);
        }

        Ok(())
    }

    pub async fn pull_if_clean(&self) -> Result<()> {
        if self.coordinator.has_pending_work() {
            return Ok(());
        }
        let auth_remote = self.auth_remote.read().expect("remote lock").clone();
        if auth_remote.is_empty() {
            return Ok(());
        }
        let _guard = self.git_lock.lock().await;
        let status = run_git(Some(&self.dir), &["status", "--porcelain"]).await?;
        if !status.iter().all(|b| b.is_ascii_whitespace()) {
            return Ok(());
        }

        if let Err(err) = run_git(Some(&self.dir), &["fetch", "origin", &self.branch]).await {
            if is_unborn_branch_error(&err) {
                return Ok(());
            }
            if is_git_auth_error(&err) {
                let refresher = self.on_auth_error.read().expect("refresher lock").clone();
                if let Some(refresher) = refresher {
                    let new_tok = refresher().await?;
                    if !new_tok.is_empty() {
                        let next_remote = inject_basic_auth(&self.raw_remote, &new_tok)?;
                        *self.auth_remote.write().expect("remote lock") = next_remote.clone();
                        let _ = run_git(
                            Some(&self.dir),
                            &["remote", "set-url", "origin", &next_remote],
                        )
                        .await;
                        run_git(Some(&self.dir), &["fetch", "origin", &self.branch]).await?;
                    }
                } else {
                    return Err(err);
                }
            } else {
                return Err(err);
            }
        }

        if run_git(Some(&self.dir), &["merge", "--ff-only", "FETCH_HEAD"])
            .await
            .is_err()
        {
            let _ = run_git(
                Some(&self.dir),
                &["checkout", "-B", &self.branch, "FETCH_HEAD"],
            )
            .await;
        }
        self.refresh_head_locked().await;
        Ok(())
    }

    pub async fn close(&self) -> Result<()> {
        self.coordinator.close();
        self.flush_now().await
    }
}

type NamedTokenRefresher = Arc<dyn Fn(String) -> BoxFuture<'static, Result<String>> + Send + Sync>;

/// Manages per-folder Artifacts repos mounted under `/Volumes/mcpfs/workspace/<name>/`.
pub struct WorkspaceManager {
    root_dir: PathBuf,
    debounce: Duration,
    provisioner: Option<Arc<dyn WorkspaceProvisioner>>,
    coordinator: WorkspaceProvisionCoordinator<Arc<WritableGitRepo>>,
    waiters: StdMutex<HashMap<String, Arc<Notify>>>,
    token_refresher: StdRwLock<Option<NamedTokenRefresher>>,
}

impl WorkspaceManager {
    pub fn new(
        root_dir: PathBuf,
        debounce: Duration,
        provisioner: Option<Arc<dyn WorkspaceProvisioner>>,
    ) -> Self {
        let debounce = if debounce.is_zero() {
            DEFAULT_WRITE_DEBOUNCE
        } else {
            debounce
        };
        Self {
            root_dir,
            debounce,
            provisioner,
            coordinator: WorkspaceProvisionCoordinator::new(),
            waiters: StdMutex::new(HashMap::new()),
            token_refresher: StdRwLock::new(None),
        }
    }

    pub fn set_token_refresher(&self, refresher: NamedTokenRefresher) {
        *self.token_refresher.write().expect("ws refresher lock") = Some(refresher.clone());
        for (name, repo) in self.coordinator.values() {
            let r = refresher.clone();
            repo.set_token_refresher(Arc::new(move || r(name.clone())));
        }
    }

    pub async fn sync_from_bootstrap(&self, items: &[WorkspaceBootstrap]) -> Result<()> {
        for ws in items {
            if validate_name("workspace", &ws.name).is_err() {
                continue;
            }
            if let Some(existing) = self.coordinator.get(&ws.name) {
                if !ws.token.is_empty()
                    && let Err(e) = existing.update_token(&ws.token).await
                {
                    tracing::warn!("update workspace {} token failed: {}", ws.name, e);
                }
                continue;
            }
            if let Err(e) = self.mount_workspace_repo(ws).await {
                tracing::warn!("mount workspace {} failed: {}", ws.name, e);
            }
        }
        Ok(())
    }

    async fn mount_workspace_repo(&self, ws: &WorkspaceBootstrap) -> Result<Arc<WritableGitRepo>> {
        let dir = self.root_dir.join(&ws.name);
        let repo = WritableGitRepo::open(
            format!("workspace/{}", ws.name),
            ws.remote.clone(),
            &ws.token,
            "main",
            dir,
            self.debounce,
        )
        .await?;

        if let Some(refresher) = self.token_refresher.read().expect("ws refresher").clone() {
            let ws_name = ws.name.clone();
            repo.set_token_refresher(Arc::new(move || refresher(ws_name.clone())));
        }
        self.coordinator.insert_ready(ws.name.clone(), repo.clone());
        Ok(repo)
    }

    pub fn register_local(&self, name: impl Into<String>, repo: Arc<WritableGitRepo>) {
        self.coordinator.insert_ready(name.into(), repo);
    }

    pub fn get(&self, name: &str) -> Option<Arc<WritableGitRepo>> {
        self.coordinator.get(name)
    }

    pub fn names(&self) -> Vec<String> {
        self.coordinator.names()
    }

    /// Idempotently provisions `workspace/<name>/` via `POST /api/workspaces/:name`
    /// with single-flight coalescing across concurrent `mkdir` calls.
    pub async fn ensure_workspace(&self, name: &str) -> Result<Arc<WritableGitRepo>> {
        validate_name("workspace", name)?;

        loop {
            match self.coordinator.begin_ensure(name) {
                ProvisionDecision::Existing(repo) => return Ok(repo),
                ProvisionDecision::InFlight => {
                    let notify = {
                        let mut waiters = self.waiters.lock().expect("waiters lock");
                        waiters
                            .entry(name.to_string())
                            .or_insert_with(|| Arc::new(Notify::new()))
                            .clone()
                    };
                    notify.notified().await;
                }
                ProvisionDecision::MustProvision => {
                    let result = self.provision_and_mount(name).await;
                    let notify = self.waiters.lock().expect("waiters lock").remove(name);
                    match result {
                        Ok(repo) => {
                            self.coordinator.finish_success(name, repo.clone());
                            if let Some(n) = notify {
                                n.notify_waiters();
                            }
                            return Ok(repo);
                        }
                        Err(err) => {
                            self.coordinator.finish_failure(name);
                            if let Some(n) = notify {
                                n.notify_waiters();
                            }
                            return Err(err);
                        }
                    }
                }
            }
        }
    }

    async fn provision_and_mount(&self, name: &str) -> Result<Arc<WritableGitRepo>> {
        let ws = if let Some(prov) = &self.provisioner {
            let mut ws = prov.create_workspace(name).await?;
            if ws.name.is_empty() {
                ws.name = name.to_string();
            }
            ws
        } else {
            WorkspaceBootstrap {
                name: name.to_string(),
                repo: format!("local-ws-{name}"),
                remote: String::new(),
                token: String::new(),
                expires_at: String::new(),
                created_at: None,
                created: Some(true),
            }
        };
        let dir = self.root_dir.join(&ws.name);
        let repo = WritableGitRepo::open(
            format!("workspace/{}", ws.name),
            ws.remote.clone(),
            &ws.token,
            "main",
            dir,
            self.debounce,
        )
        .await?;
        if let Some(refresher) = self.token_refresher.read().expect("ws refresher").clone() {
            let ws_name = ws.name.clone();
            repo.set_token_refresher(Arc::new(move || refresher(ws_name.clone())));
        }
        Ok(repo)
    }

    pub async fn remove_workspace(&self, name: &str) -> Result<()> {
        validate_name("workspace", name)?;
        if let Some(repo) = self.coordinator.remove(name) {
            let _ = repo.close().await;
            if let Err(e) = tokio::fs::remove_dir_all(repo.dir()).await {
                tracing::warn!("remove workspace dir {}: {}", repo.dir().display(), e);
            }
        }
        if let Some(prov) = &self.provisioner {
            prov.delete_workspace(name).await?;
        }
        Ok(())
    }

    pub async fn pull_all(&self) {
        for (name, repo) in self.coordinator.values() {
            if let Err(e) = repo.pull_if_clean().await {
                tracing::warn!("pull workspace/{name} failed: {e}");
            }
        }
    }

    pub async fn flush_all(&self) {
        for (name, repo) in self.coordinator.values() {
            if let Err(e) = repo.flush_now().await {
                tracing::warn!("flush workspace/{name} failed: {e}");
            }
        }
    }

    pub async fn close_all(&self) {
        for (name, repo) in self.coordinator.values() {
            if let Err(e) = repo.close().await {
                tracing::warn!("close workspace/{name} failed: {e}");
            }
        }
    }
}

pub fn inject_basic_auth(raw_url: &str, token: &str) -> Result<String> {
    if raw_url.is_empty() || token.is_empty() {
        return Ok(raw_url.to_string());
    }
    let secret = token.split("?expires=").next().unwrap_or(token);
    let mut u = Url::parse(raw_url).with_context(|| format!("invalid remote url {raw_url:?}"))?;
    u.set_username("x")
        .map_err(|()| anyhow::anyhow!("cannot set basic auth username on {raw_url:?}"))?;
    u.set_password(Some(secret))
        .map_err(|()| anyhow::anyhow!("cannot set basic auth password on {raw_url:?}"))?;
    Ok(u.to_string())
}

pub async fn run_git(dir: Option<&Path>, args: &[&str]) -> Result<Vec<u8>> {
    let mut cmd = Command::new("git");
    cmd.args(args).env("GIT_TERMINAL_PROMPT", "0");
    if let Some(d) = dir {
        cmd.current_dir(d);
    }
    let out = cmd
        .output()
        .await
        .with_context(|| format!("spawn git {}", args.join(" ")))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        bail!("git {} failed: {}", args.join(" "), stderr.trim());
    }
    Ok(out.stdout)
}

pub fn is_git_auth_error(err: &anyhow::Error) -> bool {
    let msg = err.to_string().to_ascii_lowercase();
    msg.contains("401")
        || msg.contains("403")
        || msg.contains("authentication failed")
        || msg.contains("could not read username")
        || msg.contains("unauthorized")
}

pub fn is_unborn_branch_error(err: &anyhow::Error) -> bool {
    let msg = err.to_string().to_ascii_lowercase();
    msg.contains("couldn't find remote ref")
        || msg.contains("does not match any")
        || msg.contains("not a valid object name")
}

pub fn is_non_fast_forward_error(err: &anyhow::Error) -> bool {
    let msg = err.to_string().to_ascii_lowercase();
    msg.contains("non-fast-forward") || msg.contains("fetch first") || msg.contains("rejected")
}

pub fn build_tree_snapshot(head: &str, tree_out: &str) -> TreeSnapshot {
    let mut files = HashMap::new();
    let mut dir_sets: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    dir_sets.insert(String::new(), BTreeSet::new());

    for line in tree_out.lines() {
        if let Some(entry) = parse_tree_line(line) {
            register_ancestors(&mut dir_sets, &entry.path);
            files.insert(entry.path.clone(), entry);
        }
    }

    let dirs = dir_sets
        .into_iter()
        .map(|(k, set)| (k, set.into_iter().collect()))
        .collect();

    TreeSnapshot {
        head: head.to_string(),
        loaded_at: SystemTime::now(),
        files,
        dirs,
    }
}

fn parse_tree_line(line: &str) -> Option<GitFileEntry> {
    let (meta, raw_path) = line.split_once('\t')?;
    let fields: Vec<&str> = meta.split_whitespace().collect();
    if fields.len() < 4 || fields[1] != "blob" {
        return None;
    }
    let size = fields[3].parse::<u64>().unwrap_or(0);
    Some(GitFileEntry {
        path: unquote_git_path(raw_path),
        oid: fields[2].to_string(),
        executable: fields[0] == "100755",
        size,
    })
}

fn register_ancestors(dir_sets: &mut BTreeMap<String, BTreeSet<String>>, rel_path: &str) {
    let mut cur = rel_path;
    loop {
        let (parent, base) = match cur.rsplit_once('/') {
            Some((p, b)) => (p, b),
            None => ("", cur),
        };
        dir_sets
            .entry(parent.to_string())
            .or_default()
            .insert(base.to_string());
        if parent.is_empty() {
            break;
        }
        cur = parent;
    }
}

fn unquote_git_path(raw: &str) -> String {
    if raw.len() >= 2 && raw.starts_with('"') && raw.ends_with('"') {
        serde_json::from_str::<String>(raw).unwrap_or_else(|_| raw.to_string())
    } else {
        raw.to_string()
    }
}
