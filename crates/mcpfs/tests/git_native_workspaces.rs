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
            user_id: None,
            worker_url: "https://example.test".to_string(),
            mount_point: "/tmp/mount".to_string(),
            socket_path: "/tmp/sock".to_string(),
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
        self.workspaces
            .credential_for_remote(&req.host, &req.path)
            .await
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
            protocol: "https".to_string(),
            host: "evil.example.test".to_string(),
            path: "git/mcpfs/u-alice-ws-billing.git".to_string(),
        })
        .await
        .unwrap();
    assert!(!evil.matched);
    assert!(evil.password.is_empty());

    // Wrong workspace path on same host NEVER receives another workspace's token
    let wrong_path = client
        .git_credential(&GitCredentialRequest {
            protocol: "https".to_string(),
            host: "artifacts.example.test".to_string(),
            path: "git/mcpfs/u-alice-ws-other.git".to_string(),
        })
        .await
        .unwrap();
    assert!(!wrong_path.matched);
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
