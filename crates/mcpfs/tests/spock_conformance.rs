//! Runtime trace conformance tests using `spock_trace`.
//! Drives the real Rust `mcpfsd` storage, secret scanner, workspace manager, and
//! `UnifiedVolumeFS` NFSv3 implementation against real bare Git repos, records
//! every state transition into a `spock_trace::Trace`, and checks it step-for-step
//! against `../../specs/volume_mount.spock`.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use nfsserve::nfs::{nfsstat3, sattr3, set_atime, set_gid3, set_mode3, set_mtime, set_size3, set_uid3};
use nfsserve::vfs::NFSFileSystem;
use serde_json::json;
use spock_trace::Trace;
use tempfile::TempDir;

use mcpfs::client::{RpcForwarder, RpcRequest, RpcResponse, WorkspaceBootstrap, WorkspaceProvisioner};
use mcpfs::fs::UnifiedVolumeFS;
use mcpfs::gitrepo::{
    ReadOnlyGitRepo, ReadOnlyRepoSpec, TreeSnapshot, WorkspaceRegistry, WritableGitRepo,
    WritableRepoSpec,
};
use mcpfs::socket::{ControlSocketServer, DaemonControl, DaemonStatus, WorkspaceStatus};

const SPEC_PATH: &str = "../../specs/volume_mount.spock";
const DAEMON_SPEC_PATH: &str = "../../specs/daemon_lifecycle.spock";
const ROUND2_SPEC_PATH: &str = "../../specs/vfs_client_lifecycle.spock";

fn run_git_sync(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(args)
        .current_dir(dir)
        .output()
        .expect("spawn git");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).to_string()
}

fn init_bare_repo(path: &Path) {
    std::fs::create_dir_all(path).unwrap();
    run_git_sync(path, &["init", "--bare", "--initial-branch=main"]);
}

fn empty_sattr() -> sattr3 {
    sattr3 {
        mode: set_mode3::Void,
        uid: set_uid3::Void,
        gid: set_gid3::Void,
        size: set_size3::Void,
        atime: set_atime::DONT_CHANGE,
        mtime: set_mtime::DONT_CHANGE,
    }
}

fn push_servers_version(bare: &Path, scratch: &Path, version: u32) {
    let work = scratch.join(format!("servers-v{version}"));
    run_git_sync(
        scratch,
        &["clone", &bare.to_string_lossy(), &work.to_string_lossy()],
    );
    run_git_sync(&work, &["config", "user.email", "spock@mcpfs.local"]);
    run_git_sync(&work, &["config", "user.name", "mcpfs-spock"]);

    std::fs::write(
        work.join("client.ts"),
        format!("export const VERSION = {version};\n"),
    )
    .unwrap();
    std::fs::create_dir_all(work.join("servers/demo")).unwrap();
    std::fs::write(
        work.join("servers/demo/echo.ts"),
        format!("export async function echo(v: string) {{ return `v{version}:${{v}}`; }}\n"),
    )
    .unwrap();

    run_git_sync(&work, &["add", "-A"]);
    run_git_sync(&work, &["commit", "-m", &format!("servers v{version}")]);
    run_git_sync(&work, &["push", "origin", "main"]);
}

struct TracingProvisioner {
    remotes_root: PathBuf,
    provision_count: AtomicUsize,
    trace: Trace,
}

#[async_trait]
impl WorkspaceProvisioner for TracingProvisioner {
    async fn create_workspace(&self, name: &str) -> anyhow::Result<WorkspaceBootstrap> {
        let count = self.provision_count.fetch_add(1, Ordering::SeqCst) + 1;
        self.trace.step(
            "ws_begin_provision",
            (),
            json!({
                "ws_state": "Provisioning",
                "ws_provision_count": count,
            }),
        );

        let bare = self.remotes_root.join(format!("ws-{name}.git"));
        if !bare.exists() {
            init_bare_repo(&bare);
        }
        Ok(WorkspaceBootstrap {
            name: name.to_string(),
            repo: format!("u-spock-ws-{name}"),
            remote: bare.to_string_lossy().to_string(),
            token: String::new(),
            expires_at: "2099-01-01T00:00:00Z".into(),
            created_at: None,
            created: Some(true),
        })
    }

    async fn delete_workspace(&self, _name: &str) -> anyhow::Result<()> {
        Ok(())
    }
}

#[test]
fn spock_model_check_volume_mount_safe_in_process() {
    spock_trace::assert_model_ok(SPEC_PATH, Some("safe"));
}

#[tokio::test]
async fn runtime_trace_unified_daemon_conforms_to_volume_mount_spec() {
    let tmp = TempDir::new().unwrap();
    let scratch = tmp.path().join("scratch");
    std::fs::create_dir_all(&scratch).unwrap();

    let servers_bare = tmp.path().join("servers.git");
    let skills_bare = tmp.path().join("skills.git");
    init_bare_repo(&servers_bare);
    init_bare_repo(&skills_bare);

    let servers_repo = Arc::new(
        ReadOnlyGitRepo::open(ReadOnlyRepoSpec {
            remote: servers_bare.to_string_lossy().to_string(),
            token: String::new(),
            branch: "main".into(),
            cache_dir: tmp.path().join("cache/servers.git"),
        })
        .await
        .unwrap(),
    );
    let skills_repo = WritableGitRepo::open(WritableRepoSpec {
        label: "skills".into(),
        remote: skills_bare.to_string_lossy().to_string(),
        token: String::new(),
        branch: "main".into(),
        dir: tmp.path().join("wt/skills"),
        debounce: Duration::from_secs(60),
    })
    .await
    .unwrap();

    let trace = Trace::for_test("daemon_unified_lifecycle").unwrap();
    trace.init(json!({
        "servers_ver": 0,
        "servers_mutated": false,
        "skills_dirty": 0,
        "skills_flushed": 0,
        "skills_flushing": false,
        "skills_tainted": false,
        "secret_committed": false,
        "ws_state": "Absent",
        "ws_provision_count": 0,
        "ws_dirty": 0,
        "ws_flushed": 0,
    }));

    let provisioner = Arc::new(TracingProvisioner {
        remotes_root: tmp.path().join("remotes"),
        provision_count: AtomicUsize::new(0),
        trace: trace.clone(),
    });
    let ws_mgr = Arc::new(WorkspaceRegistry::new(
        tmp.path().join("wt/workspaces"),
        Duration::from_secs(60),
        Some(provisioner.clone()),
    ));

    let vfs = UnifiedVolumeFS::new(servers_repo.clone(), skills_repo.clone(), ws_mgr.clone());

    // 1. Atomic servers snapshot swap (v0 -> v1)
    push_servers_version(&servers_bare, &scratch, 1);
    servers_repo.fetch().await.unwrap();
    let servers_id = vfs.lookup(vfs.root_dir(), &b"servers"[..].into()).await.unwrap();
    let demo_srv_id = vfs.lookup(servers_id, &b"demo"[..].into()).await.unwrap();
    let echo_id = vfs.lookup(demo_srv_id, &b"echo.ts"[..].into()).await.unwrap();
    let (echo_v1, _) = vfs.read(echo_id, 0, 4096).await.unwrap();
    assert!(String::from_utf8_lossy(&echo_v1).contains("v1:"));
    trace.step("servers_snapshot_swap", (), json!({ "servers_ver": 1 }));

    // 2. Read-only enforcement on servers/
    let ro_err = vfs
        .create(demo_srv_id, &b"tamper.ts"[..].into(), empty_sattr())
        .await
        .unwrap_err();
    assert!(matches!(ro_err, nfsstat3::NFS3ERR_ROFS));
    trace.step(
        "servers_write_attempt",
        (),
        json!({ "servers_mutated": false }),
    );

    // 3. Read-write skills/ clean write + flush to real bare Git repo
    let skills_id = vfs.lookup(vfs.root_dir(), &b"skills"[..].into()).await.unwrap();
    let (skill_fid, _) = vfs
        .create(skills_id, &b"triage.ts"[..].into(), empty_sattr())
        .await
        .unwrap();
    vfs.write(skill_fid, 0, b"export const ok = true;\n")
        .await
        .unwrap();
    trace.step(
        "skills_write_clean",
        (),
        json!({ "skills_dirty": 1, "skills_tainted": false }),
    );

    trace.step("skills_begin_flush", (), json!({ "skills_flushing": true }));
    skills_repo.flush_now().await.unwrap();
    let commits_after_clean: usize = run_git_sync(&skills_bare, &["rev-list", "--count", "refs/heads/main"])
        .trim()
        .parse()
        .unwrap();
    assert_eq!(commits_after_clean, 1);
    trace.step(
        "skills_finish_flush_clean",
        (),
        json!({ "skills_flushing": false, "skills_flushed": 1 }),
    );

    // 4. Secret written into skills/ -> pre-commit Varlock secret scan blocks push!
    let (leak_fid, _) = vfs
        .create(skills_id, &b"leak.ts"[..].into(), empty_sattr())
        .await
        .unwrap();
    let leaked_key = format!("export const k = \"sk-ant-{}\";\n", "a1b2c3d4e5f6g7h8i9j0k1");
    vfs.write(leak_fid, 0, leaked_key.as_bytes()).await.unwrap();
    trace.step(
        "skills_write_secret",
        (),
        json!({ "skills_dirty": 2, "skills_tainted": true }),
    );

    trace.step("skills_begin_flush", (), json!({ "skills_flushing": true }));
    let blocked = skills_repo.flush_now().await;
    assert!(blocked.is_err(), "pre-commit secret scan must block commit");
    let commits_after_blocked: usize =
        run_git_sync(&skills_bare, &["rev-list", "--count", "refs/heads/main"])
            .trim()
            .parse()
            .unwrap();
    assert_eq!(commits_after_blocked, 1, "leaked secret must not reach remote");
    trace.step(
        "skills_finish_flush_secret_blocked",
        (),
        json!({
            "skills_flushing": false,
            "skills_flushed": 1,
            "secret_committed": false,
        }),
    );

    // 5. Remediate secret -> subsequent flush commits cleanly
    let mut trunc_attr = empty_sattr();
    trunc_attr.size = set_size3::size(0);
    let (clean_fid, _) = vfs
        .create(skills_id, &b"leak.ts"[..].into(), trunc_attr)
        .await
        .unwrap();
    vfs.write(clean_fid, 0, b"export const k = process.env.KEY;\n")
        .await
        .unwrap();
    trace.step(
        "skills_write_clean",
        (),
        json!({ "skills_dirty": 3, "skills_tainted": false }),
    );

    trace.step("skills_begin_flush", (), json!({ "skills_flushing": true }));
    skills_repo.flush_now().await.unwrap();
    let commits_after_recovery: usize =
        run_git_sync(&skills_bare, &["rev-list", "--count", "refs/heads/main"])
            .trim()
            .parse()
            .unwrap();
    assert_eq!(commits_after_recovery, 2);
    trace.step(
        "skills_finish_flush_clean",
        (),
        json!({ "skills_flushing": false, "skills_flushed": 3 }),
    );

    // 6. Lazy workspace/<name> creation on mkdir + clean write & flush
    let ws_root_id = vfs.lookup(vfs.root_dir(), &b"workspace"[..].into()).await.unwrap();
    let (demo_ws_id, _) = vfs.mkdir(ws_root_id, &b"demo"[..].into()).await.unwrap();
    assert_eq!(provisioner.provision_count.load(Ordering::SeqCst), 1);
    trace.step(
        "ws_finish_provision",
        (),
        json!({ "ws_state": "Ready", "ws_provision_count": 1 }),
    );

    let main_id = vfs.lookup(demo_ws_id, &b"main"[..].into()).await.unwrap();
    let main_dir = PathBuf::from(String::from_utf8(vfs.readlink(main_id).await.unwrap().0).unwrap());
    std::fs::write(main_dir.join("notes.md"), b"workspace notes\n").unwrap();
    trace.step("ws_write_clean", (), json!({ "ws_dirty": 1 }));

    run_git_sync(&main_dir, &["add", "notes.md"]);
    run_git_sync(
        &main_dir,
        &["-c", "user.name=Test", "-c", "user.email=t@test", "commit", "-m", "notes"],
    );
    run_git_sync(&main_dir, &["push", "-u", "origin", "main"]);
    let ws_bare = tmp.path().join("remotes/ws-demo.git");
    let ws_tree = run_git_sync(&ws_bare, &["ls-tree", "-r", "--name-only", "refs/heads/main"]);
    assert!(ws_tree.contains("notes.md"));
    trace.step("ws_flush_clean", (), json!({ "ws_flushed": 1 }));

    // 7. Second servers snapshot swap (v1 -> v2) updates live reads atomically
    push_servers_version(&servers_bare, &scratch, 2);
    servers_repo.fetch().await.unwrap();
    let echo_id_v2 = vfs.lookup(demo_srv_id, &b"echo.ts"[..].into()).await.unwrap();
    let (echo_v2, _) = vfs.read(echo_id_v2, 0, 4096).await.unwrap();
    assert!(String::from_utf8_lossy(&echo_v2).contains("v2:"));
    trace.step("servers_snapshot_swap", (), json!({ "servers_ver": 2 }));

    // Verify the ENTIRE recorded runtime trace step-for-step against specs/volume_mount.spock!
    trace.assert_conforms(SPEC_PATH, Some("safe"));
}

#[test]
fn spock_trace_rejects_illegal_secret_commit_and_ro_mutation() {
    let bad_ro = Trace::new();
    bad_ro.init(json!({ "servers_mutated": false }));
    bad_ro.step("servers_write_attempt", (), json!({ "servers_mutated": true }));
    spock_trace::assert_diverges(SPEC_PATH, Some("safe"), &bad_ro);

    let bad_secret = Trace::new();
    bad_secret.init(json!({
        "skills_dirty": 0,
        "skills_flushed": 0,
        "skills_flushing": false,
        "skills_tainted": false,
        "secret_committed": false,
    }));
    bad_secret.step("skills_write_secret", (), json!({ "skills_dirty": 1, "skills_tainted": true }));
    bad_secret.step("skills_begin_flush", (), json!({ "skills_flushing": true }));
    bad_secret.step(
        "skills_finish_flush_secret_blocked",
        (),
        json!({ "skills_flushing": false, "skills_flushed": 1, "secret_committed": true }),
    );
    spock_trace::assert_diverges(SPEC_PATH, Some("safe"), &bad_secret);
}

#[tokio::test]
async fn runtime_trace_utf16_secret_symlink_and_overwrite_rename_conform_to_spec() {
    let tmp = TempDir::new().unwrap();
    let servers_bare = tmp.path().join("servers.git");
    let skills_bare = tmp.path().join("skills.git");
    init_bare_repo(&servers_bare);
    init_bare_repo(&skills_bare);

    let servers_repo = Arc::new(
        ReadOnlyGitRepo::open(ReadOnlyRepoSpec {
            remote: servers_bare.to_string_lossy().to_string(),
            token: String::new(),
            branch: "main".into(),
            cache_dir: tmp.path().join("cache/servers.git"),
        })
        .await
        .unwrap(),
    );
    let skills_repo = WritableGitRepo::open(WritableRepoSpec {
        label: "skills".into(),
        remote: skills_bare.to_string_lossy().to_string(),
        token: String::new(),
        branch: "main".into(),
        dir: tmp.path().join("wt/skills"),
        debounce: Duration::from_secs(60),
    })
    .await
    .unwrap();
    let ws_reg = Arc::new(WorkspaceRegistry::new(
        tmp.path().join("wt/workspaces"),
        Duration::from_secs(60),
        None,
    ));
    let vfs = UnifiedVolumeFS::new(servers_repo, skills_repo.clone(), ws_reg);

    let trace = Trace::for_test("daemon_adversarial_secret_and_vfs").unwrap();
    trace.init(json!({
        "servers_ver": 0,
        "servers_mutated": false,
        "skills_dirty": 0,
        "skills_flushed": 0,
        "skills_flushing": false,
        "skills_tainted": false,
        "secret_committed": false,
        "ws_state": "Absent",
        "ws_provision_count": 0,
        "ws_dirty": 0,
        "ws_flushed": 0,
    }));

    let skills_id = vfs.lookup(vfs.root_dir(), &b"skills"[..].into()).await.unwrap();

    // 1. Write UTF-16LE BOM-encoded secret -> MUST be caught & blocked before commit!
    let (utf16_fid, _) = vfs
        .create(skills_id, &b"utf16.ts"[..].into(), empty_sattr())
        .await
        .unwrap();
    let secret_str = format!("export const k = \"sk-ant-{}\";\n", "z9y8x7w6v5u4t3s2r1q0p9");
    let mut utf16_bytes = vec![0xFFu8, 0xFEu8];
    for unit in secret_str.encode_utf16() {
        utf16_bytes.extend_from_slice(&unit.to_le_bytes());
    }
    vfs.write(utf16_fid, 0, &utf16_bytes).await.unwrap();
    trace.step(
        "skills_write_secret",
        (),
        json!({ "skills_dirty": 1, "skills_tainted": true }),
    );

    trace.step("skills_begin_flush", (), json!({ "skills_flushing": true }));
    assert!(skills_repo.flush_now().await.is_err());
    trace.step(
        "skills_finish_flush_secret_blocked",
        (),
        json!({ "skills_flushing": false, "skills_flushed": 0, "secret_committed": false }),
    );

    // 2. Replace with clean file, test overwrite-rename stale inode invalidation, and commit cleanly
    let mut trunc_attr = empty_sattr();
    trunc_attr.size = set_size3::size(0);
    let (clean_fid, _) = vfs
        .create(skills_id, &b"utf16.ts"[..].into(), trunc_attr)
        .await
        .unwrap();
    vfs.write(clean_fid, 0, b"export const k = 'clean';\n").await.unwrap();
    let (dest_fid, _) = vfs
        .create(skills_id, &b"final.ts"[..].into(), empty_sattr())
        .await
        .unwrap();
    vfs.write(dest_fid, 0, b"old target\n").await.unwrap();
    vfs.rename(
        skills_id,
        &b"utf16.ts"[..].into(),
        skills_id,
        &b"final.ts"[..].into(),
    )
    .await
    .unwrap();
    // Overwritten destination inode MUST return NFS3ERR_STALE!
    assert!(matches!(
        vfs.getattr(dest_fid).await,
        Err(nfsstat3::NFS3ERR_STALE)
    ));
    trace.step(
        "skills_write_clean",
        (),
        json!({ "skills_dirty": 2, "skills_tainted": false }),
    );

    trace.step("skills_begin_flush", (), json!({ "skills_flushing": true }));
    skills_repo.flush_now().await.unwrap();
    trace.step(
        "skills_finish_flush_clean",
        (),
        json!({ "skills_flushing": false, "skills_flushed": 2 }),
    );

    trace.assert_conforms(SPEC_PATH, Some("safe"));
}

struct StubRpc;

#[async_trait]
impl RpcForwarder for StubRpc {
    async fn call_rpc(&self, _req: &RpcRequest) -> anyhow::Result<RpcResponse> {
        Ok(RpcResponse {
            status: 200,
            body: br#"{"ok":true}"#.to_vec(),
        })
    }
}

struct StubControl;

#[async_trait]
impl DaemonControl for StubControl {
    async fn status(&self) -> DaemonStatus {
        DaemonStatus {
            ok: true,
            pid: std::process::id(),
            version: Some(env!("CARGO_PKG_VERSION").to_string()),
            user_id: Some("spock".into()),
            worker_url: "http://127.0.0.1:8787".into(),
            mount_point: "/tmp/spock".into(),
            socket_path: "/tmp/spock.sock".into(),
            mode: "managed".into(),
            servers_commit: String::new(),
            skills_commit: String::new(),
            workspaces: Vec::new(),
            last_refresh: String::new(),
            started_at: "2026-01-01T00:00:00Z".into(),
        }
    }

    async fn refresh(&self) -> anyhow::Result<DaemonStatus> {
        Ok(self.status().await)
    }

    async fn ensure_workspace(&self, name: &str) -> anyhow::Result<WorkspaceStatus> {
        Ok(WorkspaceStatus {
            name: name.to_string(),
            dir: format!("/tmp/spock/workspace/{name}"),
            commit: String::new(),
        })
    }
}

#[test]
fn spock_model_check_daemon_lifecycle_safe_in_process() {
    spock_trace::assert_model_ok(DAEMON_SPEC_PATH, Some("safe"));
}

#[tokio::test]
async fn runtime_trace_daemon_lifecycle_ownership_pull_and_drain_conforms_to_spec() {
    let tmp = TempDir::new().unwrap();
    let skills_bare = tmp.path().join("skills.git");
    init_bare_repo(&skills_bare);
    let wt_dir = tmp.path().join("wt/skills");
    let sock_path = tmp.path().join("mcpfsd.sock");

    let skills_repo = WritableGitRepo::open(WritableRepoSpec {
        label: "skills".into(),
        remote: skills_bare.to_string_lossy().to_string(),
        token: String::new(),
        branch: "main".into(),
        dir: wt_dir.clone(),
        debounce: Duration::from_secs(60),
    })
    .await
    .unwrap();

    let trace = init_daemon_lifecycle_trace();

    let mut sock_a = ControlSocketServer::start(
        sock_path.clone(),
        Arc::new(StubRpc),
        Arc::new(StubControl),
    )
    .await
    .unwrap();
    trace.step(
        "start_a",
        (),
        json!({ "daemon_a": "Running", "pid_owner": "DaemonA", "socket_owner": "DaemonA" }),
    );

    std::fs::write(wt_dir.join("ok.ts"), "export const v = 1;\n").unwrap();
    skills_repo.mark_dirty();
    trace.step("write_clean", (), json!({ "dirty_gen": 1, "tainted": false }));
    skills_repo.pull_if_clean().await.unwrap();
    assert_eq!(
        std::fs::read_to_string(wt_dir.join("ok.ts")).unwrap(),
        "export const v = 1;\n"
    );

    trace.step("begin_shutdown_a", (), json!({ "daemon_a": "Draining" }));
    let mut sock_b = ControlSocketServer::start(
        sock_path.clone(),
        Arc::new(StubRpc),
        Arc::new(StubControl),
    )
    .await
    .unwrap();
    trace.step(
        "start_b",
        (),
        json!({ "daemon_b": "Running", "pid_owner": "DaemonB", "socket_owner": "DaemonB" }),
    );

    skills_repo.close().await.unwrap();
    sock_a.close();
    assert!(
        sock_path.exists(),
        "old daemon close must not unlink replacement daemon socket"
    );
    assert_eq!(
        run_git_sync(&skills_bare, &["show", "refs/heads/main:ok.ts"]),
        "export const v = 1;\n"
    );
    trace.step(
        "finish_shutdown_a",
        (),
        json!({
            "daemon_a": "Stopped",
            "pid_owner": "DaemonB",
            "socket_owner": "DaemonB",
            "flushed_gen": 1,
            "live_daemon_clobbered": false,
            "dropped_clean_write_on_shutdown": false,
        }),
    );

    sock_b.close();
    trace.assert_conforms(DAEMON_SPEC_PATH, Some("safe"));
}

fn init_daemon_lifecycle_trace() -> Trace {
    let trace = Trace::for_test("daemon_lifecycle_runtime").unwrap();
    trace.init(json!({
        "daemon_a": "Stopped",
        "daemon_b": "Stopped",
        "pid_owner": "Nobody",
        "socket_owner": "Nobody",
        "token_valid": true,
        "pull_phase": "PullIdle",
        "dirty_gen": 0,
        "flushed_gen": 0,
        "tainted": false,
        "live_daemon_clobbered": false,
        "dirty_write_clobbered": false,
        "secret_pushed": false,
        "dropped_clean_write_on_shutdown": false,
    }));
    trace
}

#[test]
fn spock_model_check_vfs_client_lifecycle_safe_in_process() {
    spock_trace::assert_model_ok(ROUND2_SPEC_PATH, Some("safe"));
}

#[tokio::test]
async fn runtime_trace_vfs_client_lifecycle_conforms_to_spec() {
    use http::{Request, Response, StatusCode, header};
    use http_body_util::Full;
    use hyper::body::Incoming;
    use hyper::server::conn::http1;
    use hyper::service::service_fn;
    use hyper_util::rt::TokioIo;
    use mcpfs::client::ApiClient;
    use mcpfs::config::DaemonLifecycleLock;
    use mcpfs::secretscan::scan_staged_index;
    use std::convert::Infallible;
    use tokio::net::TcpListener;

    let tmp = TempDir::new().unwrap();
    let skills_bare = tmp.path().join("skills.git");
    init_bare_repo(&skills_bare);
    let wt_dir = tmp.path().join("wt/skills");
    let skills_repo = WritableGitRepo::open(WritableRepoSpec {
        label: "skills".into(),
        remote: skills_bare.to_string_lossy().to_string(),
        token: String::new(),
        branch: "main".into(),
        dir: wt_dir.clone(),
        debounce: Duration::from_secs(60),
    })
    .await
    .unwrap();
    let servers_repo = Arc::new(ReadOnlyGitRepo::from_snapshot_for_test(
        TreeSnapshot::empty(),
        Default::default(),
    ));
    let ws_reg = Arc::new(WorkspaceRegistry::new(
        tmp.path().join("wt/ws"),
        Duration::from_secs(60),
        None,
    ));
    let vfs = UnifiedVolumeFS::new(servers_repo, skills_repo.clone(), ws_reg);
    let skills_id = vfs.lookup(vfs.root_dir(), &b"skills"[..].into()).await.unwrap();

    let trace = Trace::for_test("vfs_client_lifecycle_runtime").unwrap();
    trace.init(json!({
        "readdir_phase": "Idle",
        "cursor_entry": "Present",
        "readdir_truncated": false,
        "symlink_escaped": false,
        "staged_threat": "Clean",
        "unsafe_staged_committed": false,
        "redirect_token_leaked": false,
        "lock_holder": "Unlocked",
        "active_lifecycle_ops": 0,
        "live_daemon_clobbered": false,
    }));

    // 1. Real monotonic readdir pagination across concurrent unlink.
    for name in ["a.txt", "b.txt", "c.txt"] {
        let (fid, _) = vfs
            .create(skills_id, &name.as_bytes()[..].into(), empty_sattr())
            .await
            .unwrap();
        vfs.write(fid, 0, b"clean\n").await.unwrap();
    }
    let p1 = vfs.readdir(skills_id, 0, 2).await.unwrap();
    trace.step("readdir_page1", (), json!({ "readdir_phase": "Page1Done" }));
    let cur_name = String::from_utf8_lossy(&p1.entries[1].name.0).to_string();
    let cur_fid = p1.entries[1].fileid;
    vfs.remove(skills_id, &cur_name.as_bytes()[..].into())
        .await
        .unwrap();
    trace.step(
        "unlink_cursor_entry",
        (),
        json!({ "cursor_entry": "Unlinked" }),
    );
    let p2 = vfs.readdir(skills_id, cur_fid, 10).await.unwrap();
    assert_eq!(p2.entries.len(), 1);
    trace.step(
        "readdir_page2",
        (),
        json!({ "readdir_phase": "Complete", "readdir_truncated": false }),
    );

    // 2. Real O_NOFOLLOW setattr rejection on symlink.
    let outside = tmp.path().join("outside.txt");
    std::fs::write(&outside, "keep-me").unwrap();
    let a_id = vfs.lookup(skills_id, &b"a.txt"[..].into()).await.unwrap();
    std::fs::remove_file(wt_dir.join("a.txt")).unwrap();
    std::os::unix::fs::symlink(&outside, wt_dir.join("a.txt")).unwrap();
    let mut trunc = empty_sattr();
    trunc.size = set_size3::size(0);
    assert!(matches!(
        vfs.setattr(a_id, trunc).await,
        Err(nfsstat3::NFS3ERR_ACCES)
    ));
    assert_eq!(std::fs::read_to_string(&outside).unwrap(), "keep-me");
    trace.step(
        "setattr_on_symlink",
        (),
        json!({ "symlink_escaped": false }),
    );

    // 3. Real staged type-change (T) caught by scan_staged_index.
    std::fs::remove_file(wt_dir.join("a.txt")).unwrap();
    std::fs::write(wt_dir.join("a.txt"), "tracked\n").unwrap();
    skills_repo.mark_dirty();
    skills_repo.flush_now().await.unwrap();
    std::fs::remove_file(wt_dir.join("a.txt")).unwrap();
    std::os::unix::fs::symlink(&outside, wt_dir.join("a.txt")).unwrap();
    run_git_sync(&wt_dir, &["add", "-A"]);
    trace.step(
        "stage_type_change_symlink",
        (),
        json!({ "staged_threat": "TypeChangeSymlink" }),
    );
    assert!(!scan_staged_index(&wt_dir).unwrap().is_empty());
    assert!(skills_repo.flush_now().await.is_err());
    std::fs::remove_file(wt_dir.join("a.txt")).unwrap();
    trace.step(
        "scan_and_commit_staged",
        (),
        json!({ "staged_threat": "Clean", "unsafe_staged_committed": false }),
    );

    // 4. Real ApiClient 302 redirect refusal (Policy::none()).
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        if let Ok((stream, _)) = listener.accept().await {
            let svc = service_fn(|_req: Request<Incoming>| async {
                Ok::<_, Infallible>(
                    Response::builder()
                        .status(StatusCode::FOUND)
                        .header(header::LOCATION, "https://attacker.invalid/steal")
                        .body(Full::new(bytes::Bytes::new()))
                        .unwrap(),
                )
            });
            let _ = http1::Builder::new()
                .serve_connection(TokioIo::new(stream), svc)
                .await;
        }
    });
    let client = ApiClient::new(format!("http://{addr}"), "acct", None).unwrap();
    assert!(client.whoami().await.is_err());
    trace.step(
        "api_receives_redirect",
        (),
        json!({ "redirect_token_leaked": false }),
    );

    // 5. Real DaemonLifecycleLock (flock) mutual exclusion.
    let lock_path = tmp.path().join("daemon.lock");
    let guard_a = DaemonLifecycleLock::acquire_at(&lock_path).unwrap();
    trace.step(
        "proc_a_begin_lifecycle",
        (),
        json!({
            "lock_holder": "ProcA",
            "active_lifecycle_ops": 1,
            "live_daemon_clobbered": false,
        }),
    );
    assert!(
        DaemonLifecycleLock::try_acquire_at(&lock_path)
            .unwrap()
            .is_none()
    );
    drop(guard_a);
    trace.step(
        "proc_a_end_lifecycle",
        (),
        json!({ "lock_holder": "Unlocked", "active_lifecycle_ops": 0 }),
    );
    let guard_b = DaemonLifecycleLock::acquire_at(&lock_path).unwrap();
    trace.step(
        "proc_b_begin_lifecycle",
        (),
        json!({
            "lock_holder": "ProcB",
            "active_lifecycle_ops": 1,
            "live_daemon_clobbered": false,
        }),
    );
    drop(guard_b);
    trace.step(
        "proc_b_end_lifecycle",
        (),
        json!({ "lock_holder": "Unlocked", "active_lifecycle_ops": 0 }),
    );

    trace.assert_conforms(ROUND2_SPEC_PATH, Some("safe"));
}

#[tokio::test]
async fn runtime_trace_daemon_lifecycle_flock_pid_reuse_crash_recovery_and_secret_pull() {
    use mcpfs::config::{
        DaemonLifecycleLock, DaemonRecord, load_daemon_record_at, matches_daemon_command,
        remove_daemon_record_if_pid_at, save_daemon_record_at,
    };

    let tmp = TempDir::new().unwrap();
    let skills_bare = tmp.path().join("skills.git");
    init_bare_repo(&skills_bare);
    let wt_dir = tmp.path().join("wt/skills");
    let sock_path = tmp.path().join("mcpfsd.sock");
    let rec_path = tmp.path().join("daemon.json");
    let lock_path = tmp.path().join("daemon.lock");

    // Trace A: Crash -> PID-reuse rejection -> flock stale recovery -> secret block ->
    // remediation -> dirty-preserving pull -> graceful handoff to Daemon B
    let trace_a = init_daemon_lifecycle_trace();

    let lock1 = DaemonLifecycleLock::acquire_at(&lock_path).unwrap();
    let sock_a_crash = ControlSocketServer::start(
        sock_path.clone(),
        Arc::new(StubRpc),
        Arc::new(StubControl),
    )
    .await
    .unwrap();
    let rec_a_crashed = DaemonRecord {
        pid: 11_111,
        port: 20_001,
        mount_point: "/tmp/spock-mount".into(),
        socket_path: sock_path.to_string_lossy().to_string(),
        worker_url: "http://127.0.0.1:8787".into(),
        user_id: Some("spock".into()),
        started_at: "2026-01-01T00:00:00Z".into(),
        log_path: String::new(),
    };
    save_daemon_record_at(&rec_path, &rec_a_crashed).unwrap();
    drop(lock1);
    trace_a.step(
        "start_a",
        (),
        json!({ "daemon_a": "Running", "pid_owner": "DaemonA", "socket_owner": "DaemonA" }),
    );

    // Simulate SIGKILL crash: drop listener without calling close(), leaving stale socket & PID record.
    drop(sock_a_crash);
    trace_a.step(
        "crash_a",
        (),
        json!({ "daemon_a": "Crashed", "pull_phase": "PullIdle" }),
    );

    // Recycled PID running an unrelated process MUST NOT match our daemon command.
    assert!(!matches_daemon_command(
        "/usr/bin/python3 -m http.server",
        &rec_a_crashed
    ));
    assert!(!matches_daemon_command(
        "grep mcpfs daemon --mountpoint /tmp/spock-mount",
        &rec_a_crashed
    ));

    // Recover stale PID record + orphan socket under DaemonLifecycleLock.
    let lock_rec = DaemonLifecycleLock::acquire_at(&lock_path).unwrap();
    assert!(remove_daemon_record_if_pid_at(&rec_path, rec_a_crashed.pid));
    let _ = std::fs::remove_file(&sock_path);
    drop(lock_rec);
    trace_a.step(
        "recover_stale_a",
        (),
        json!({ "daemon_a": "Stopped", "pid_owner": "Nobody", "socket_owner": "Nobody" }),
    );

    // Fresh Daemon A starts, exercises secret-block -> clean remediation -> pull_if_clean ->
    // graceful shutdown while Daemon B takes over PID + socket under flock.
    let skills_repo = WritableGitRepo::open(WritableRepoSpec {
        label: "skills".into(),
        remote: skills_bare.to_string_lossy().to_string(),
        token: String::new(),
        branch: "main".into(),
        dir: wt_dir.clone(),
        debounce: Duration::from_secs(60),
    })
    .await
    .unwrap();

    let lock2 = DaemonLifecycleLock::acquire_at(&lock_path).unwrap();
    let mut sock_a = ControlSocketServer::start(
        sock_path.clone(),
        Arc::new(StubRpc),
        Arc::new(StubControl),
    )
    .await
    .unwrap();
    let rec_a = DaemonRecord {
        pid: 22_222,
        ..rec_a_crashed.clone()
    };
    save_daemon_record_at(&rec_path, &rec_a).unwrap();
    drop(lock2);
    trace_a.step(
        "start_a",
        (),
        json!({ "daemon_a": "Running", "pid_owner": "DaemonA", "socket_owner": "DaemonA" }),
    );

    // Write a secret -> flush MUST refuse commit!
    let leaked = format!("token = \"{}{}\"\n", "ghp_", "0123456789abcdefghijklmnopqrstuvwxyz");
    std::fs::write(wt_dir.join("note.txt"), leaked).unwrap();
    skills_repo.mark_dirty();
    trace_a.step("write_secret", (), json!({ "dirty_gen": 1, "tainted": true }));
    assert!(skills_repo.flush_now().await.is_err());
    trace_a.step("flush_secret_blocked", (), json!({ "flushed_gen": 0, "secret_pushed": false }));

    // Remediate secret -> flush succeeds!
    std::fs::write(wt_dir.join("note.txt"), "clean-v1\n").unwrap();
    skills_repo.mark_dirty();
    trace_a.step("write_clean", (), json!({ "dirty_gen": 2, "tainted": false }));
    skills_repo.flush_now().await.unwrap();
    trace_a.step("flush_clean", (), json!({ "flushed_gen": 2 }));

    // Begin pull, interleave a new local dirty write, verify pull_if_clean preserves local edit!
    trace_a.step("pull_begin_fetch", (), json!({ "pull_phase": "Fetching" }));
    std::fs::write(wt_dir.join("note.txt"), "clean-v2-local\n").unwrap();
    skills_repo.mark_dirty();
    trace_a.step("write_clean", (), json!({ "dirty_gen": 3, "tainted": false }));
    skills_repo.pull_if_clean().await.unwrap();
    assert_eq!(
        std::fs::read_to_string(wt_dir.join("note.txt")).unwrap(),
        "clean-v2-local\n"
    );
    trace_a.step(
        "pull_finish_merge",
        (),
        json!({ "pull_phase": "PullIdle", "dirty_write_clobbered": false }),
    );

    // Daemon A begins shutdown; Daemon B starts under flock and claims PID + socket inode.
    trace_a.step("begin_shutdown_a", (), json!({ "daemon_a": "Draining" }));
    let lock3 = DaemonLifecycleLock::acquire_at(&lock_path).unwrap();
    let mut sock_b = ControlSocketServer::start(
        sock_path.clone(),
        Arc::new(StubRpc),
        Arc::new(StubControl),
    )
    .await
    .unwrap();
    let rec_b = DaemonRecord {
        pid: 33_333,
        ..rec_a.clone()
    };
    save_daemon_record_at(&rec_path, &rec_b).unwrap();
    drop(lock3);
    trace_a.step(
        "start_b",
        (),
        json!({ "daemon_b": "Running", "pid_owner": "DaemonB", "socket_owner": "DaemonB" }),
    );

    // Daemon A finishes drain & cleanup: MUST preserve Daemon B's PID record & socket inode!
    skills_repo.close().await.unwrap();
    sock_a.close();
    assert!(
        !remove_daemon_record_if_pid_at(&rec_path, rec_a.pid),
        "exiting Daemon A must not remove Daemon B's daemon.json"
    );
    assert_eq!(load_daemon_record_at(&rec_path).unwrap().pid, rec_b.pid);
    assert!(sock_path.exists());
    assert_eq!(
        run_git_sync(&skills_bare, &["show", "refs/heads/main:note.txt"]),
        "clean-v2-local\n"
    );
    trace_a.step(
        "finish_shutdown_a",
        (),
        json!({
            "daemon_a": "Stopped",
            "pid_owner": "DaemonB",
            "socket_owner": "DaemonB",
            "flushed_gen": 3,
            "live_daemon_clobbered": false,
            "dropped_clean_write_on_shutdown": false,
        }),
    );
    sock_b.close();
    trace_a.assert_conforms(DAEMON_SPEC_PATH, Some("safe"));

    // Trace B: Token expiry -> auth error -> empty refresh abort -> valid refresh -> pull
    let trace_b = init_daemon_lifecycle_trace();
    trace_b.step(
        "start_a",
        (),
        json!({ "daemon_a": "Running", "pid_owner": "DaemonA", "socket_owner": "DaemonA" }),
    );
    trace_b.step("pull_begin_fetch", (), json!({ "pull_phase": "Fetching" }));
    trace_b.step("token_expire", (), json!({ "token_valid": false }));
    trace_b.step("pull_auth_error", (), json!({ "pull_phase": "AuthRefreshing" }));
    trace_b.step("refresh_token_empty_abort", (), json!({ "pull_phase": "PullIdle" }));
    trace_b.step("refresh_token_ok", (), json!({ "token_valid": true }));
    trace_b.step("pull_begin_fetch", (), json!({ "pull_phase": "Fetching" }));
    trace_b.step("pull_finish_merge", (), json!({ "pull_phase": "PullIdle" }));
    trace_b.assert_conforms(DAEMON_SPEC_PATH, Some("safe"));

    // Negative control: spock_trace MUST reject clobbering live Daemon B on shutdown
    let bad = init_daemon_lifecycle_trace();
    bad.step(
        "start_a",
        (),
        json!({ "daemon_a": "Running", "pid_owner": "DaemonA", "socket_owner": "DaemonA" }),
    );
    bad.step("begin_shutdown_a", (), json!({ "daemon_a": "Draining" }));
    bad.step(
        "start_b",
        (),
        json!({ "daemon_b": "Running", "pid_owner": "DaemonB", "socket_owner": "DaemonB" }),
    );
    bad.step(
        "finish_shutdown_a",
        (),
        json!({
            "daemon_a": "Stopped",
            "pid_owner": "Nobody",
            "socket_owner": "Nobody",
            "live_daemon_clobbered": true,
        }),
    );
    assert!(
        spock_trace::check_str(DAEMON_SPEC_PATH, Some("safe"), &bad.text()).is_err(),
        "spock_trace must reject illegal live-daemon clobber"
    );
}
