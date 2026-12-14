//! End-to-end tests for Git-native workspaces (`./workspace/<name>/<branch>`).

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use nfsserve::nfs::{ftype3, nfsstat3};
use nfsserve::vfs::NFSFileSystem;
use tempfile::TempDir;

use mcpfs::client::{RpcForwarder, RpcRequest, RpcResponse, WorkspaceBootstrap, WorkspaceProvisioner};
use mcpfs::fs::UnifiedVolumeFS;
use mcpfs::gitrepo::{
    ReadOnlyGitRepo, TreeSnapshot, WorkspaceRegistry, WritableGitRepo, WritableRepoSpec, run_git,
};
use mcpfs::socket::{ControlSocketServer, DaemonControl, DaemonStatus, SocketClient, WorkspaceStatus};
use mcpfs::workspace::{
    GitCredentialRequest, GitCredentialResponse, GitWorkspace, GitWorkspaceSpec,
    parse_credential_input, parse_pre_push_stdin, scan_pre_push_updates, strip_url_credentials,
};

struct LocalBareProvisioner {
    bare_root: PathBuf,
    token: String,
}

#[async_trait]
impl WorkspaceProvisioner for LocalBareProvisioner {
    async fn create_workspace(&self, name: &str) -> anyhow::Result<WorkspaceBootstrap> {
        let bare = self.bare_root.join(format!("{name}.git"));
        std::fs::create_dir_all(&bare)?;
        run_git(Some(&bare), &["init", "--bare", "-b", "main"]).await?;
        Ok(WorkspaceBootstrap {
            name: name.to_string(),
            repo: format!("local-{name}"),
            remote: bare.to_string_lossy().to_string(),
            token: self.token.clone(),
            expires_at: String::new(),
            created_at: None,
            created: Some(true),
        })
    }

    async fn delete_workspace(&self, name: &str) -> anyhow::Result<()> {
        let bare = self.bare_root.join(format!("{name}.git"));
        let _ = std::fs::remove_dir_all(&bare);
        Ok(())
    }
}

struct DummyRpc;

#[async_trait]
impl RpcForwarder for DummyRpc {
    async fn call_rpc(&self, _req: &RpcRequest) -> anyhow::Result<RpcResponse> {
        Ok(RpcResponse {
            status: 200,
            body: b"{}".to_vec(),
        })
    }
}

struct RegistryControl {
    workspaces: Arc<WorkspaceRegistry>,
}

#[async_trait]
impl DaemonControl for RegistryControl {
    async fn status(&self) -> DaemonStatus {
        DaemonStatus {
            ok: true,
            pid: 1,
            version: Some(env!("CARGO_PKG_VERSION").to_string()),
            user_id: None,
            worker_url: "https://example.test".to_string(),
            mount_point: "/tmp/mount".to_string(),
            socket_path: "/tmp/sock".to_string(),
            mode: "managed".to_string(),
            servers_commit: String::new(),
            skills_commit: String::new(),
            workspaces: self.workspaces.names(),
            last_refresh: String::new(),
            started_at: String::new(),
        }
    }

    async fn refresh(&self) -> anyhow::Result<DaemonStatus> {
        Ok(self.status().await)
    }

    async fn ensure_workspace(&self, name: &str) -> anyhow::Result<WorkspaceStatus> {
        let ws = self.workspaces.ensure_workspace(name).await?;
        Ok(WorkspaceStatus {
            name: name.to_string(),
            dir: ws.main_dir().to_string_lossy().to_string(),
            commit: ws.commit(),
        })
    }

    async fn git_credential(&self, req: &GitCredentialRequest) -> GitCredentialResponse {
        self.workspaces.handle_git_credential(req).await
    }
}

fn git_sync(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(args)
        .current_dir(dir)
        .env("GIT_AUTHOR_NAME", "Test Agent")
        .env("GIT_AUTHOR_EMAIL", "agent@example.test")
        .env("GIT_COMMITTER_NAME", "Test Agent")
        .env("GIT_COMMITTER_EMAIL", "agent@example.test")
        .output()
        .expect("spawn git");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

async fn make_vfs_with_registry(
    tmp: &TempDir,
    ws_reg: Arc<WorkspaceRegistry>,
) -> Arc<UnifiedVolumeFS> {
    let servers = Arc::new(ReadOnlyGitRepo::from_snapshot_for_test(
        TreeSnapshot::empty(),
        Default::default(),
    ));
    let skills = WritableGitRepo::open(WritableRepoSpec {
        label: "skills".to_string(),
        remote: String::new(),
        token: String::new(),
        branch: "main".to_string(),
        dir: tmp.path().join("skills"),
        debounce: Duration::from_secs(60),
    })
    .await
    .unwrap();
    Arc::new(UnifiedVolumeFS::new(servers, skills, ws_reg))
}

#[tokio::test]
async fn workspace_exposes_branch_symlinks_supports_sibling_worktrees_and_never_autocommits() {
    let tmp = TempDir::new().unwrap();
    let bare_root = tmp.path().join("bare");
    let mcpfs_bin = PathBuf::from(env!("CARGO_BIN_EXE_mcpfs"));

    let prov = Arc::new(LocalBareProvisioner {
        bare_root: bare_root.clone(),
        token: "art_v2_secret_token_should_not_be_in_config".to_string(),
    });
    let ws_reg = Arc::new(
        WorkspaceRegistry::new(tmp.path().join("workspaces"), Duration::from_millis(50), Some(prov))
            .with_mcpfs_bin(mcpfs_bin.clone()),
    );
    let vfs = make_vfs_with_registry(&tmp, ws_reg.clone()).await;

    // 1. `mkdir workspace/foo` returns NF3DIR and provisions `<root>/foo/main` as a real Git repo
    let ws_root = vfs.lookup(vfs.root_dir(), &b"workspace"[..].into()).await.unwrap();
    let (foo_id, foo_attr) = vfs.mkdir(ws_root, &b"foo"[..].into()).await.unwrap();
    assert!(matches!(foo_attr.ftype, ftype3::NF3DIR));

    // 2. `readdir workspace/foo` exposes `main` as an NF3LNK symlink to the real local checkout
    let entries = vfs.readdir(foo_id, 0, 32).await.unwrap().entries;
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].name.as_ref(), b"main");
    assert!(matches!(entries[0].attr.ftype, ftype3::NF3LNK));

    let main_id = vfs.lookup(foo_id, &b"main"[..].into()).await.unwrap();
    let main_target_bytes = vfs.readlink(main_id).await.unwrap();
    let main_dir = PathBuf::from(String::from_utf8(main_target_bytes.0).unwrap());
    assert!(main_dir.join(".git").is_dir());

    // 3. `.git/config` has ZERO embedded token, configures credential.helper + useHttpPath,
    //    and `.git/hooks/pre-push` is installed and executable.
    let git_cfg = std::fs::read_to_string(main_dir.join(".git/config")).unwrap();
    assert!(!git_cfg.contains("art_v2_secret_token"));
    assert!(git_cfg.contains("git-credential"));
    assert!(git_cfg.contains("useHttpPath = true"));
    assert!(main_dir.join(".git/hooks/pre-push").is_file());

    // 4. Agent makes a real commit & pushes cleanly to `origin/main`
    std::fs::write(main_dir.join("README.md"), "# Foo workspace\n").unwrap();
    git_sync(&main_dir, &["add", "README.md"]);
    git_sync(&main_dir, &["commit", "-m", "initial commit"]);
    git_sync(&main_dir, &["push", "-u", "origin", "main"]);

    // 5. Dirty uncommitted file is NEVER auto-committed by the daemon
    std::fs::write(main_dir.join("wip.txt"), "half-written agent scratch\n").unwrap();
    ws_reg.flush_all().await;
    let status = git_sync(&main_dir, &["status", "--porcelain"]);
    assert!(status.contains("?? wip.txt"), "dirty file must stay uncommitted: {status}");

    // 6. Parallel agent creates a sibling worktree `../feat-1` right beside `main`
    git_sync(&main_dir, &["worktree", "add", "-b", "feat-1", "../feat-1"]);

    // `readdir workspace/foo` dynamically shows BOTH `main` and `feat-1` as symlinks!
    let entries_after = vfs.readdir(foo_id, 0, 32).await.unwrap().entries;
    let mut names: Vec<String> = entries_after
        .iter()
        .map(|e| String::from_utf8_lossy(e.name.as_ref()).to_string())
        .collect();
    names.sort();
    assert_eq!(names, vec!["feat-1", "main"]);

    let feat_id = vfs.lookup(foo_id, &b"feat-1"[..].into()).await.unwrap();
    let feat_dir = PathBuf::from(String::from_utf8(vfs.readlink(feat_id).await.unwrap().0).unwrap());
    assert!(feat_dir.join(".git").is_file());

    // 7. pre-push hook BLOCKS pushing a secret from sibling worktree `feat-1`!
    std::fs::write(
        feat_dir.join("leak.env"),
        "ANTHROPIC_API_KEY=sk-ant-api03-1234567890abcdefghijklmnop\n",
    )
    .unwrap();
    git_sync(&feat_dir, &["add", "leak.env"]);
    git_sync(&feat_dir, &["commit", "-m", "oops secret"]);

    let blocked_push = Command::new("git")
        .args(["push", "-u", "origin", "feat-1"])
        .current_dir(&feat_dir)
        .output()
        .unwrap();
    assert!(
        !blocked_push.status.success(),
        "pre-push hook must block commits containing leaked secrets!"
    );
    let stderr = String::from_utf8_lossy(&blocked_push.stderr);
    assert!(
        stderr.contains("secret scan blocked push"),
        "expected clear pre-push secret scan message, got: {stderr}"
    );

    // 8. Clean branch push succeeds after removing the secret commit
    git_sync(&feat_dir, &["reset", "--hard", "HEAD~1"]);
    std::fs::write(feat_dir.join("feature.txt"), "clean changeset\n").unwrap();
    git_sync(&feat_dir, &["add", "feature.txt"]);
    git_sync(&feat_dir, &["commit", "-m", "feat: clean change"]);
    git_sync(&feat_dir, &["push", "-u", "origin", "feat-1"]);

    // 9. Background `pull_all()` (= safe `git fetch --prune`) updates `origin/feat-1` in `main`
    //    WITHOUT touching `main`'s uncommitted `wip.txt`!
    ws_reg.pull_all().await;
    let origin_feat = git_sync(&main_dir, &["rev-parse", "--verify", "origin/feat-1"]);
    assert_eq!(origin_feat.len(), 40);
    assert!(main_dir.join("wip.txt").exists());

    // 10. Non-empty workspace cannot be removed via NFS `rmdir`
    let rmdir_err = vfs.remove(ws_root, &b"foo"[..].into()).await;
    assert!(matches!(rmdir_err, Err(nfsstat3::NFS3ERR_NOTEMPTY)));
}

#[tokio::test]
async fn unix_socket_git_credential_pins_host_and_path() {
    let tmp = TempDir::new().unwrap();
    let ws = GitWorkspace::open(GitWorkspaceSpec {
        name: "billing".to_string(),
        remote: "https://x:should-strip@artifacts.example.test/git/mcpfs/u-alice-ws-billing.git"
            .to_string(),
        token: "art_v2_live_ephemeral_token_999999?expires=1890000000".to_string(),
        expires_at: String::new(),
        default_branch: "main".to_string(),
        container_dir: tmp.path().join("ws/billing"),
        mcpfs_bin: Some(PathBuf::from(env!("CARGO_BIN_EXE_mcpfs"))),
    })
    .await
    .unwrap();

    // Stripped remote has no embedded credentials
    assert_eq!(
        ws.clean_remote(),
        "https://artifacts.example.test/git/mcpfs/u-alice-ws-billing.git"
    );
    assert_eq!(
        strip_url_credentials("https://x:tok@example.test/repo.git").unwrap(),
        "https://example.test/repo.git"
    );

    let ws_reg = Arc::new(WorkspaceRegistry::new(
        tmp.path().join("ws"),
        Duration::from_secs(60),
        None,
    ));
    ws_reg.register_local("billing", ws);

    let sock_path = tmp.path().join("mcpfs.sock");
    let _server = ControlSocketServer::start(
        sock_path.clone(),
        Arc::new(DummyRpc),
        Arc::new(RegistryControl {
            workspaces: ws_reg,
        }),
    )
    .await
    .unwrap();

    let client = SocketClient::new(sock_path);

    // Matching host + path returns the short-lived credential (without ?expires= suffix)
    let req = parse_credential_input(
        "protocol=https\nhost=artifacts.example.test\npath=git/mcpfs/u-alice-ws-billing.git\n\n",
    );
    let ok = client.git_credential(&req).await.unwrap();
    assert!(ok.matched);
    assert_eq!(ok.username, "x");
    assert_eq!(ok.password, "art_v2_live_ephemeral_token_999999");

    // Foreign host NEVER receives a token
    let evil = client
        .git_credential(&GitCredentialRequest {
            action: "get".to_string(),
            protocol: "https".to_string(),
            host: "evil.example.test".to_string(),
            path: "git/mcpfs/u-alice-ws-billing.git".to_string(),
        })
        .await
        .unwrap();
    assert!(!evil.matched);
    assert!(evil.password.is_empty());

    // HTTP downgrade on same host + path NEVER receives an HTTPS token!
    let http_downgrade = client
        .git_credential(&GitCredentialRequest {
            action: "get".to_string(),
            protocol: "http".to_string(),
            host: "artifacts.example.test".to_string(),
            path: "git/mcpfs/u-alice-ws-billing.git".to_string(),
        })
        .await
        .unwrap();
    assert!(!http_downgrade.matched);
    assert!(http_downgrade.password.is_empty());

    // Wrong workspace path on same host NEVER receives another workspace's token
    let wrong_path = client
        .git_credential(&GitCredentialRequest {
            action: "get".to_string(),
            protocol: "https".to_string(),
            host: "artifacts.example.test".to_string(),
            path: "git/mcpfs/u-alice-ws-other.git".to_string(),
        })
        .await
        .unwrap();
    assert!(!wrong_path.matched);
}

#[tokio::test]
async fn redteam_expired_token_and_erase_trigger_refresh() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let tmp = TempDir::new().unwrap();
    let refresh_calls = Arc::new(AtomicUsize::new(0));
    let rc = refresh_calls.clone();

    // Start with an already-expired token (?expires=1000 in 1970)
    let ws = GitWorkspace::open(GitWorkspaceSpec {
        name: "ops".to_string(),
        remote: "https://artifacts.example.test/git/mcpfs/u-alice-ws-ops.git".to_string(),
        token: "art_v2_expired_token_000000?expires=1000".to_string(),
        expires_at: String::new(),
        default_branch: "main".to_string(),
        container_dir: tmp.path().join("ws/ops"),
        mcpfs_bin: Some(PathBuf::from(env!("CARGO_BIN_EXE_mcpfs"))),
    })
    .await
    .unwrap();

    ws.set_token_refresher(Arc::new(move || {
        let rc = rc.clone();
        Box::pin(async move {
            let n = rc.fetch_add(1, Ordering::SeqCst) + 1;
            Ok(format!("art_v2_fresh_token_{n}?expires=4102444800"))
        })
    }));

    // 1. Expired token triggers proactive refresh on first `credential(false)`
    let (u1, p1) = ws.credential(false).await.unwrap();
    assert_eq!(u1, "x");
    assert_eq!(p1, "art_v2_fresh_token_1");
    assert_eq!(refresh_calls.load(Ordering::SeqCst), 1);

    // 2. Subsequent call serves cached fresh token (no extra refresh)
    let (_, p2) = ws.credential(false).await.unwrap();
    assert_eq!(p2, "art_v2_fresh_token_1");
    assert_eq!(refresh_calls.load(Ordering::SeqCst), 1);

    // 3. `erase` invalidates cached token -> next `get` refreshes to token #2!
    let ws_reg = Arc::new(WorkspaceRegistry::new(
        tmp.path().join("ws"),
        Duration::from_secs(60),
        None,
    ));
    ws_reg.register_local("ops", ws);

    let erase_resp = ws_reg
        .handle_git_credential(&GitCredentialRequest {
            action: "erase".to_string(),
            protocol: "https".to_string(),
            host: "artifacts.example.test".to_string(),
            path: "git/mcpfs/u-alice-ws-ops.git".to_string(),
        })
        .await;
    assert!(erase_resp.matched);

    let after_erase = ws_reg
        .handle_git_credential(&GitCredentialRequest {
            action: "get".to_string(),
            protocol: "https".to_string(),
            host: "artifacts.example.test".to_string(),
            path: "git/mcpfs/u-alice-ws-ops.git".to_string(),
        })
        .await;
    assert!(after_erase.matched);
    assert_eq!(after_erase.password, "art_v2_fresh_token_2");
    assert_eq!(refresh_calls.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn redteam_pre_push_blocks_symlink_escape_and_large_padded_secret() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_sync(&repo, &["init", "-b", "main"]);

    // Attack A: Commit a symlink escaping outside the repo (`../../etc/passwd`)
    std::os::unix::fs::symlink("/etc/passwd", repo.join("escape_abs")).unwrap();
    git_sync(&repo, &["add", "escape_abs"]);
    git_sync(&repo, &["commit", "-m", "add absolute symlink"]);
    let sha_abs = git_sync(&repo, &["rev-parse", "HEAD"]);
    let updates_abs = parse_pre_push_stdin(&format!(
        "refs/heads/main {sha_abs} refs/heads/main 0000000000000000000000000000000000000000\n"
    ));
    let findings_abs = scan_pre_push_updates(&repo, "origin", &updates_abs)
        .await
        .unwrap();
    assert!(
        findings_abs.iter().any(|f| f.rule == "symlink-escape"),
        "expected symlink-escape finding for /etc/passwd, got: {findings_abs:?}"
    );

    // Attack B: Relative symlink escaping above repo root (`../outside`)
    std::fs::remove_file(repo.join("escape_abs")).unwrap();
    std::fs::create_dir_all(repo.join("sub")).unwrap();
    std::os::unix::fs::symlink("../../outside", repo.join("sub/escape_rel")).unwrap();
    git_sync(&repo, &["add", "-A"]);
    git_sync(&repo, &["commit", "-m", "add relative escaping symlink"]);
    let sha_rel = git_sync(&repo, &["rev-parse", "HEAD"]);
    let updates_rel = parse_pre_push_stdin(&format!(
        "refs/heads/main {sha_rel} refs/heads/main {sha_abs}\n"
    ));
    let findings_rel = scan_pre_push_updates(&repo, "origin", &updates_rel)
        .await
        .unwrap();
    assert!(
        findings_rel.iter().any(|f| f.rule == "symlink-escape"),
        "expected symlink-escape finding for ../../outside, got: {findings_rel:?}"
    );

    // Attack C: Large >1 MiB padded file smuggling a secret past naive chunk/size limits
    std::fs::remove_file(repo.join("sub/escape_rel")).unwrap();
    let mut padded = vec![b' '; 1024 * 1024 + 17];
    padded.extend_from_slice(b"\nANTHROPIC_API_KEY=sk-ant-api03-paddedsecret1234567890abcdef\n");
    std::fs::write(repo.join("huge.txt"), &padded).unwrap();
    git_sync(&repo, &["add", "-A"]);
    git_sync(&repo, &["commit", "-m", "add large padded secret"]);
    let sha_big = git_sync(&repo, &["rev-parse", "HEAD"]);
    let updates_big = parse_pre_push_stdin(&format!(
        "refs/heads/main {sha_big} refs/heads/main {sha_rel}\n"
    ));
    let findings_big = scan_pre_push_updates(&repo, "origin", &updates_big)
        .await
        .unwrap();
    assert!(
        !findings_big.is_empty(),
        "large padded blob secret MUST be caught by chunked scanner!"
    );
}

#[tokio::test]
async fn redteam_planted_container_symlink_and_unpushed_rmdir_and_legacy_migration() {
    let tmp = TempDir::new().unwrap();
    let bare_root = tmp.path().join("bare");
    let mcpfs_bin = PathBuf::from(env!("CARGO_BIN_EXE_mcpfs"));

    // 1. Seed a legacy flat workspace `<ws_root>/legacy/.git` and verify clean migration to `legacy/main/.git`
    let ws_root_dir = tmp.path().join("workspaces");
    let legacy_dir = ws_root_dir.join("legacy");
    std::fs::create_dir_all(&legacy_dir).unwrap();
    git_sync(&legacy_dir, &["init", "-b", "main"]);
    std::fs::write(legacy_dir.join("notes.md"), "migrated safely\n").unwrap();
    git_sync(&legacy_dir, &["add", "notes.md"]);
    git_sync(&legacy_dir, &["commit", "-m", "legacy commit"]);

    let migrated = GitWorkspace::open(GitWorkspaceSpec {
        name: "legacy".to_string(),
        remote: String::new(),
        token: String::new(),
        expires_at: String::new(),
        default_branch: "main".to_string(),
        container_dir: legacy_dir.clone(),
        mcpfs_bin: Some(mcpfs_bin.clone()),
    })
    .await
    .unwrap();
    assert!(migrated.main_dir().join(".git").is_dir());
    assert_eq!(
        std::fs::read_to_string(migrated.main_dir().join("notes.md")).unwrap(),
        "migrated safely\n"
    );

    // 2. Plant an attacker symlink `<container>/evil -> /etc` inside a workspace container
    let prov = Arc::new(LocalBareProvisioner {
        bare_root,
        token: String::new(),
    });
    let ws_reg = Arc::new(
        WorkspaceRegistry::new(ws_root_dir, Duration::from_secs(60), Some(prov))
            .with_mcpfs_bin(mcpfs_bin),
    );
    let vfs = make_vfs_with_registry(&tmp, ws_reg.clone()).await;
    let ws_root = vfs.lookup(vfs.root_dir(), &b"workspace"[..].into()).await.unwrap();
    let (guard_id, _) = vfs.mkdir(ws_root, &b"guard"[..].into()).await.unwrap();
    let ws = ws_reg.get("guard").unwrap();
    std::os::unix::fs::symlink("/etc", ws.container_dir().join("evil")).unwrap();

    // NFS readdir AND lookup MUST NOT expose the planted symlink!
    let entries = vfs.readdir(guard_id, 0, 32).await.unwrap().entries;
    assert!(
        entries.iter().all(|e| e.name.as_ref() != b"evil"),
        "planted symlink must not appear in readdir"
    );
    let evil_lookup = vfs.lookup(guard_id, &b"evil"[..].into()).await;
    assert!(matches!(evil_lookup, Err(nfsstat3::NFS3ERR_NOENT)));

    // 3. Commit a file, then delete the working file so `main/` has no files — unpushed commit
    //    MUST STILL block `rmdir`!
    std::fs::write(ws.main_dir().join("secret-work.txt"), "important\n").unwrap();
    git_sync(ws.main_dir(), &["add", "secret-work.txt"]);
    git_sync(ws.main_dir(), &["commit", "-m", "unpushed commit"]);
    std::fs::remove_file(ws.main_dir().join("secret-work.txt")).unwrap();
    let rmdir_unpushed = vfs.remove(ws_root, &b"guard"[..].into()).await;
    assert!(
        matches!(rmdir_unpushed, Err(nfsstat3::NFS3ERR_NOTEMPTY)),
        "rmdir MUST refuse to delete workspace with unpushed commits, got {rmdir_unpushed:?}"
    );
}

#[tokio::test]
async fn redteam_concurrent_fetch_worktree_and_credential_storm() {
    let tmp = TempDir::new().unwrap();
    let bare_root = tmp.path().join("bare");
    let mcpfs_bin = PathBuf::from(env!("CARGO_BIN_EXE_mcpfs"));
    let prov = Arc::new(LocalBareProvisioner {
        bare_root,
        token: "art_v2_storm_token_1234567890".to_string(),
    });
    let ws_reg = Arc::new(
        WorkspaceRegistry::new(tmp.path().join("ws"), Duration::from_secs(60), Some(prov))
            .with_mcpfs_bin(mcpfs_bin),
    );
    let ws = ws_reg.ensure_workspace("storm").await.unwrap();

    // Seed initial commit on main & push
    std::fs::write(ws.main_dir().join("seed.txt"), "seed\n").unwrap();
    git_sync(ws.main_dir(), &["add", "seed.txt"]);
    git_sync(ws.main_dir(), &["commit", "-m", "seed"]);
    git_sync(ws.main_dir(), &["push", "-u", "origin", "main"]);

    // Leave uncommitted dirty file in main
    std::fs::write(ws.main_dir().join("dirty.txt"), "do not touch\n").unwrap();

    // Run 12 concurrent background fetches while simultaneously creating a sibling worktree
    // and committing inside it!
    let mut handles = Vec::new();
    for _ in 0..12 {
        let r = ws_reg.clone();
        handles.push(tokio::spawn(async move {
            r.pull_all().await;
        }));
    }

    let main_dir = ws.main_dir().to_path_buf();
    let wt_task = tokio::task::spawn_blocking(move || {
        git_sync(&main_dir, &["worktree", "add", "-b", "agent-1", "../agent-1"]);
        let wt_dir = main_dir.parent().unwrap().join("agent-1");
        std::fs::write(wt_dir.join("a1.txt"), "agent 1 work\n").unwrap();
        git_sync(&wt_dir, &["add", "a1.txt"]);
        git_sync(&wt_dir, &["commit", "-m", "agent 1 commit"]);
        git_sync(&wt_dir, &["push", "-u", "origin", "agent-1"]);
    });

    wt_task.await.unwrap();
    for h in handles {
        h.await.unwrap();
    }

    // Dirty file in main must be completely untouched, and agent-1 pushed cleanly!
    assert_eq!(
        std::fs::read_to_string(ws.main_dir().join("dirty.txt")).unwrap(),
        "do not touch\n"
    );
    ws_reg.pull_all().await;
    let origin_a1 = git_sync(ws.main_dir(), &["rev-parse", "--verify", "origin/agent-1"]);
    assert_eq!(origin_a1.len(), 40);
}

#[tokio::test]
async fn pre_push_scanner_unit_catches_new_branch_and_allows_deletes() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_sync(&repo, &["init", "-b", "main"]);
    std::fs::write(repo.join("secret.txt"), "ghp_1234567890abcdef1234567890abcdef1234\n").unwrap();
    git_sync(&repo, &["add", "secret.txt"]);
    git_sync(&repo, &["commit", "-m", "add secret"]);
    let head = git_sync(&repo, &["rev-parse", "HEAD"]);

    let updates = parse_pre_push_stdin(&format!(
        "refs/heads/main {head} refs/heads/main 0000000000000000000000000000000000000000\n"
    ));
    let findings = scan_pre_push_updates(&repo, "origin", &updates).await.unwrap();
    assert!(!findings.is_empty());

    let delete_updates = parse_pre_push_stdin(&format!(
        "(delete) 0000000000000000000000000000000000000000 refs/heads/old {head}\n"
    ));
    let del_findings = scan_pre_push_updates(&repo, "origin", &delete_updates)
        .await
        .unwrap();
    assert!(del_findings.is_empty());
}

#[tokio::test]
async fn round2_global_hooks_path_cannot_bypass_pre_push_secret_scan() {
    let tmp = TempDir::new().unwrap();
    let bare = tmp.path().join("bare.git");
    std::fs::create_dir_all(&bare).unwrap();
    git_sync(&bare, &["init", "--bare", "-b", "main"]);

    let ws = GitWorkspace::open(GitWorkspaceSpec {
        name: "hooks-guard".to_string(),
        remote: bare.to_string_lossy().to_string(),
        token: String::new(),
        expires_at: String::new(),
        default_branch: "main".to_string(),
        container_dir: tmp.path().join("ws/hooks-guard"),
        mcpfs_bin: Some(PathBuf::from(env!("CARGO_BIN_EXE_mcpfs"))),
    })
    .await
    .unwrap();

    // Simulate a user whose global ~/.gitconfig sets core.hooksPath to an empty directory.
    let fake_global_hooks = tmp.path().join("global-hooks");
    std::fs::create_dir_all(&fake_global_hooks).unwrap();
    let fake_gitconfig = tmp.path().join("global.gitconfig");
    std::fs::write(
        &fake_gitconfig,
        format!("[core]\n\thooksPath = {}\n", fake_global_hooks.display()),
    )
    .unwrap();

    std::fs::write(
        ws.main_dir().join("leak.env"),
        "ANTHROPIC_API_KEY=sk-ant-api03-globalhookspathbypass1234567890\n",
    )
    .unwrap();
    git_sync(ws.main_dir(), &["add", "leak.env"]);
    git_sync(ws.main_dir(), &["commit", "-m", "leak"]);

    let push = Command::new("git")
        .args(["push", "-u", "origin", "main"])
        .current_dir(ws.main_dir())
        .env("GIT_CONFIG_GLOBAL", &fake_gitconfig)
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .unwrap();
    assert!(
        !push.status.success(),
        "global core.hooksPath MUST NOT bypass mcpfs pre-push secret scan!"
    );
    let stderr = String::from_utf8_lossy(&push.stderr);
    assert!(
        stderr.contains("secret scan blocked push"),
        "expected secret scan error, got: {stderr}"
    );
}

#[tokio::test]
async fn round2_pre_push_blocks_secret_in_commit_msg_annotated_tag_and_large_utf16le() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_sync(&repo, &["init", "-b", "main"]);

    // 1. Secret smuggled in commit message (clean file body!)
    std::fs::write(repo.join("clean.txt"), "nothing sensitive here\n").unwrap();
    git_sync(&repo, &["add", "clean.txt"]);
    git_sync(
        &repo,
        &[
            "commit",
            "-m",
            "debug with ANTHROPIC_API_KEY=sk-ant-api03-commitmsgsecret1234567890abcdef",
        ],
    );
    let sha_msg = git_sync(&repo, &["rev-parse", "HEAD"]);
    let upd_msg = parse_pre_push_stdin(&format!(
        "refs/heads/main {sha_msg} refs/heads/main 0000000000000000000000000000000000000000\n"
    ));
    let findings_msg = scan_pre_push_updates(&repo, "origin", &upd_msg).await.unwrap();
    assert!(
        findings_msg.iter().any(|f| f.file.starts_with("commit:")),
        "secret in commit message MUST be blocked: {findings_msg:?}"
    );

    // 2. Secret smuggled in annotated tag message
    std::fs::write(repo.join("clean2.txt"), "still clean\n").unwrap();
    git_sync(&repo, &["add", "clean2.txt"]);
    git_sync(&repo, &["commit", "-m", "clean commit"]);
    let sha_clean = git_sync(&repo, &["rev-parse", "HEAD"]);
    git_sync(
        &repo,
        &[
            "tag",
            "-a",
            "v1.0.0",
            "-m",
            "release key ghp_1234567890abcdef1234567890abcdef1234",
        ],
    );
    let tag_oid = git_sync(&repo, &["rev-parse", "refs/tags/v1.0.0"]);
    let upd_tag = parse_pre_push_stdin(&format!(
        "refs/tags/v1.0.0 {tag_oid} refs/tags/v1.0.0 {sha_clean}\n"
    ));
    let findings_tag = scan_pre_push_updates(&repo, "origin", &upd_tag).await.unwrap();
    assert!(
        findings_tag.iter().any(|f| f.file.starts_with("tag:")),
        "secret in annotated tag MUST be blocked: {findings_tag:?}"
    );

    // 3. Large (>1 MiB) UTF-16LE file with secret past chunk boundary
    let mut utf16: Vec<u8> = vec![0xFF, 0xFE]; // UTF-16LE BOM
    let pad = "a".repeat(600_000);
    let secret_line = "\nANTHROPIC_API_KEY=sk-ant-api03-largeutf16secret1234567890abcdef\n";
    for ch in pad.encode_utf16().chain(secret_line.encode_utf16()) {
        utf16.extend_from_slice(&ch.to_le_bytes());
    }
    std::fs::write(repo.join("huge-utf16.env"), &utf16).unwrap();
    git_sync(&repo, &["add", "huge-utf16.env"]);
    git_sync(&repo, &["commit", "-m", "add large utf16"]);
    let sha_u16 = git_sync(&repo, &["rev-parse", "HEAD"]);
    let upd_u16 = parse_pre_push_stdin(&format!(
        "refs/heads/main {sha_u16} refs/heads/main {sha_clean}\n"
    ));
    let findings_u16 = scan_pre_push_updates(&repo, "origin", &upd_u16).await.unwrap();
    assert!(
        !findings_u16.is_empty(),
        "large UTF-16LE secret MUST be caught by streaming scanner!"
    );

    // 4. Force-push where remote_sha is unknown locally + backslash escaping symlink
    std::fs::remove_file(repo.join("huge-utf16.env")).unwrap();
    std::os::unix::fs::symlink("..\\..\\outside", repo.join("win_escape")).unwrap();
    git_sync(&repo, &["add", "-A"]);
    git_sync(&repo, &["commit", "-m", "add win backslash escape"]);
    let sha_win = git_sync(&repo, &["rev-parse", "HEAD"]);
    let unknown_remote = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef";
    let upd_force = parse_pre_push_stdin(&format!(
        "refs/heads/main {sha_win} refs/heads/main {unknown_remote}\n"
    ));
    let findings_force = scan_pre_push_updates(&repo, "origin", &upd_force)
        .await
        .unwrap();
    assert!(
        findings_force.iter().any(|f| f.rule == "symlink-escape"),
        "force-push with unknown remote_sha + backslash escape MUST be caught: {findings_force:?}"
    );
}

#[tokio::test]
async fn round2_credential_refresh_coalesces_herd_and_normalizes_default_port() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let tmp = TempDir::new().unwrap();
    let refresh_calls = Arc::new(AtomicUsize::new(0));
    let rc = refresh_calls.clone();

    let ws = GitWorkspace::open(GitWorkspaceSpec {
        name: "herd".to_string(),
        remote: "https://artifacts.example.test/git/mcpfs/u-alice-ws-herd.git".to_string(),
        token: "art_v2_expired_000?expires=1000".to_string(),
        expires_at: String::new(),
        default_branch: "main".to_string(),
        container_dir: tmp.path().join("ws/herd"),
        mcpfs_bin: Some(PathBuf::from(env!("CARGO_BIN_EXE_mcpfs"))),
    })
    .await
    .unwrap();

    ws.set_token_refresher(Arc::new(move || {
        let rc = rc.clone();
        Box::pin(async move {
            tokio::time::sleep(Duration::from_millis(40)).await;
            let n = rc.fetch_add(1, Ordering::SeqCst) + 1;
            Ok(format!("art_v2_coalesced_{n}?expires=4102444800"))
        })
    }));

    // 16 concurrent credential calls on expired token MUST coalesce into 1 refresh!
    let mut handles = Vec::new();
    for _ in 0..16 {
        let w = ws.clone();
        handles.push(tokio::spawn(async move { w.credential(false).await.unwrap() }));
    }
    for h in handles {
        let (u, p) = h.await.unwrap();
        assert_eq!(u, "x");
        assert_eq!(p, "art_v2_coalesced_1");
    }
    assert_eq!(
        refresh_calls.load(Ordering::SeqCst),
        1,
        "16 concurrent refreshes must coalesce into 1 HTTP call"
    );

    // Explicit default port :443 + uppercase host matches; non-default :8443 & http:// reject!
    assert!(ws.matches_remote(
        "HTTPS",
        "ARTIFACTS.EXAMPLE.TEST:443",
        "/git/mcpfs/u-alice-ws-herd.git"
    ));
    assert!(!ws.matches_remote(
        "https",
        "artifacts.example.test:8443",
        "/git/mcpfs/u-alice-ws-herd.git"
    ));
    assert!(!ws.matches_remote(
        "http",
        "artifacts.example.test:80",
        "/git/mcpfs/u-alice-ws-herd.git"
    ));
}
