use std::collections::HashMap;
use std::io::Cursor;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use nfsserve::nfs::{fattr3, ftype3, nfsstat3, sattr3, set_atime, set_gid3, set_mode3, set_mtime, set_size3, set_uid3};
use nfsserve::vfs::{NFSFileSystem, VFSCapabilities};
use tempfile::TempDir;

use mcpfs::client::{RpcForwarder, RpcRequest, RpcResponse, WorkspaceBootstrap, WorkspaceProvisioner};
use mcpfs::config::{
    CliConfig, DaemonLifecycleLock, DaemonRecord, ResourceKind, matches_daemon_command,
    validate_name,
};
use mcpfs::fs::UnifiedVolumeFS;
use mcpfs::gitrepo::{
    GitFileEntry, ReadOnlyGitRepo, ReadOnlyRepoSpec, TreeSnapshot, WorkspaceRegistry,
    WritableGitRepo, WritableRepoSpec, redact_url_credentials, run_git,
};
use mcpfs::keychain::{
    EnvFallbackTokenStore, MemoryTokenStore, SecretToken, TokenStore, TokenStoreError,
};
use mcpfs::secretscan::{scan_content, scan_staged_index, scan_worktree};
use mcpfs::secrets_input::{
    HeaderCollectionOptions, collect_cf_access_service_token_headers, collect_server_headers,
    mcp_origin_from_url,
};
use mcpfs::socket::{
    ControlSocketServer, DaemonControl, DaemonStatus, SocketClient, WorkspaceStatus,
    is_daemon_unavailable,
};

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

struct MockProvisioner {
    remotes_root: PathBuf,
    calls: AtomicUsize,
    created_names: Mutex<Vec<String>>,
}

#[async_trait]
impl WorkspaceProvisioner for MockProvisioner {
    async fn create_workspace(&self, name: &str) -> anyhow::Result<WorkspaceBootstrap> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        self.created_names.lock().unwrap().push(name.to_string());
        let bare = self.remotes_root.join(format!("ws-{name}.git"));
        if !bare.exists() {
            init_bare_repo(&bare);
        }
        Ok(WorkspaceBootstrap {
            name: name.to_string(),
            repo: format!("u-test-ws-{name}"),
            remote: bare.to_string_lossy().to_string(),
            token: String::new(),
            expires_at: "2099-01-01T00:00:00Z".to_string(),
            created_at: None,
            created: Some(true),
        })
    }

    async fn delete_workspace(&self, _name: &str) -> anyhow::Result<()> {
        Ok(())
    }
}

#[tokio::test]
async fn unified_vfs_ro_servers_rw_skills_and_lazy_workspace() {
    let tmp = TempDir::new().unwrap();
    let skills_bare = tmp.path().join("skills.git");
    init_bare_repo(&skills_bare);

    // Build mock read-only servers snapshot
    let mut files = HashMap::new();
    let mut blobs = HashMap::new();
    let client_src = b"export async function callMCPTool() { return {}; }\n".to_vec();
    let pkg_src = b"{\"type\":\"module\"}\n".to_vec();
    let tool_src = b"export async function echo(i: { msg: string }) { return i; }\n".to_vec();
    files.insert(
        "client.ts".to_string(),
        GitFileEntry {
            path: "client.ts".into(),
            oid: "oid-client".into(),
            executable: false,
            size: client_src.len() as u64,
        },
    );
    files.insert(
        "package.json".to_string(),
        GitFileEntry {
            path: "package.json".into(),
            oid: "oid-pkg".into(),
            executable: false,
            size: pkg_src.len() as u64,
        },
    );
    files.insert(
        "servers/demo/echo.ts".to_string(),
        GitFileEntry {
            path: "servers/demo/echo.ts".into(),
            oid: "oid-echo".into(),
            executable: false,
            size: tool_src.len() as u64,
        },
    );
    blobs.insert("oid-client".into(), client_src.clone());
    blobs.insert("oid-pkg".into(), pkg_src.clone());
    blobs.insert("oid-echo".into(), tool_src.clone());

    let mut dirs = HashMap::new();
    dirs.insert(
        String::new(),
        vec!["client.ts".into(), "package.json".into(), "servers".into()],
    );
    dirs.insert("servers".into(), vec!["demo".into()]);
    dirs.insert("servers/demo".into(), vec!["echo.ts".into()]);

    let active_oids = files.values().map(|e| e.oid.clone()).collect();
    let servers_repo = Arc::new(ReadOnlyGitRepo::from_snapshot_for_test(
        TreeSnapshot {
            head: "abc123def456".into(),
            loaded_at: std::time::SystemTime::now(),
            files,
            dirs,
            active_oids,
        },
        blobs,
    ));

    let skills_repo = WritableGitRepo::open(WritableRepoSpec {
        label: "skills".into(),
        remote: skills_bare.to_string_lossy().to_string(),
        token: String::new(),
        branch: "main".into(),
        dir: tmp.path().join("wt/skills"),
        debounce: Duration::from_millis(50),
    })
    .await
    .unwrap();

    let provisioner = Arc::new(MockProvisioner {
        remotes_root: tmp.path().join("remotes"),
        calls: AtomicUsize::new(0),
        created_names: Mutex::new(Vec::new()),
    });
    let ws_mgr = Arc::new(WorkspaceRegistry::new(
        tmp.path().join("wt/workspaces"),
        Duration::from_millis(50),
        Some(provisioner.clone()),
    ));

    let vfs = UnifiedVolumeFS::new(servers_repo, skills_repo.clone(), ws_mgr.clone());
    assert!(matches!(vfs.capabilities(), VFSCapabilities::ReadWrite));

    // 1. Root listing includes client.ts, package.json, servers, skills, workspace
    let root_entries = vfs.readdir(vfs.root_dir(), 0, 50).await.unwrap();
    let mut root_names: Vec<String> = root_entries
        .entries
        .iter()
        .map(|e| String::from_utf8_lossy(&e.name.0).to_string())
        .collect();
    root_names.sort();
    assert_eq!(
        root_names,
        vec!["client.ts", "package.json", "servers", "skills", "workspace"]
    );
    assert!(root_entries.end);

    // 2. Reading client.ts and servers/demo/echo.ts works
    let client_id = vfs.lookup(vfs.root_dir(), &b"client.ts"[..].into()).await.unwrap();
    let (data, eof) = vfs.read(client_id, 0, 4096).await.unwrap();
    assert!(eof);
    assert_eq!(data, client_src);

    let servers_id = vfs.lookup(vfs.root_dir(), &b"servers"[..].into()).await.unwrap();
    let demo_srv_id = vfs.lookup(servers_id, &b"demo"[..].into()).await.unwrap();
    let echo_id = vfs.lookup(demo_srv_id, &b"echo.ts"[..].into()).await.unwrap();
    let (echo_data, _) = vfs.read(echo_id, 0, 4096).await.unwrap();
    assert_eq!(echo_data, tool_src);

    // 3. Mutations in servers/ and root are strictly rejected with NFS3ERR_ROFS
    assert!(matches!(
        vfs.write(client_id, 0, b"nope").await,
        Err(nfsstat3::NFS3ERR_ROFS)
    ));
    assert!(matches!(
        vfs.create(demo_srv_id, &b"evil.ts"[..].into(), empty_sattr()).await,
        Err(nfsstat3::NFS3ERR_ROFS)
    ));
    assert!(matches!(
        vfs.mkdir(servers_id, &b"hacked"[..].into()).await,
        Err(nfsstat3::NFS3ERR_ROFS)
    ));
    assert!(matches!(
        vfs.remove(demo_srv_id, &b"echo.ts"[..].into()).await,
        Err(nfsstat3::NFS3ERR_ROFS)
    ));

    // 4. skills/ is read-write, hides .git, and flushes commits to bare remote
    let skills_id = vfs.lookup(vfs.root_dir(), &b"skills"[..].into()).await.unwrap();
    assert!(matches!(
        vfs.lookup(skills_id, &b".git"[..].into()).await,
        Err(nfsstat3::NFS3ERR_NOENT)
    ));
    let (triage_dir, _) = vfs.mkdir(skills_id, &b"triage"[..].into()).await.unwrap();
    let (skill_md, _) = vfs
        .create(triage_dir, &b"SKILL.md"[..].into(), empty_sattr())
        .await
        .unwrap();
    let skill_body = b"# Triage Skill\nUse servers/demo/echo.ts\n";
    let fattr: fattr3 = vfs.write(skill_md, 0, skill_body).await.unwrap();
    assert_eq!(fattr.size, skill_body.len() as u64);

    let (read_back, eof) = vfs.read(skill_md, 0, 4096).await.unwrap();
    assert!(eof);
    assert_eq!(read_back, skill_body);

    // Flush skills repo and verify commit arrived in bare remote!
    skills_repo.flush_now().await.unwrap();
    let ls_tree = Command::new("git")
        .args(["--git-dir", &skills_bare.to_string_lossy(), "ls-tree", "-r", "--name-only", "refs/heads/main"])
        .output()
        .unwrap();
    assert!(ls_tree.status.success());
    assert!(
        String::from_utf8_lossy(&ls_tree.stdout).contains("triage/SKILL.md"),
        "expected triage/SKILL.md in pushed skills bare repo"
    );

    // 5. Finder metadata probes under workspace/ MUST NOT provision repos!
    let ws_root_id = vfs.lookup(vfs.root_dir(), &b"workspace"[..].into()).await.unwrap();
    assert!(matches!(
        vfs.mkdir(ws_root_id, &b".DS_Store"[..].into()).await,
        Err(nfsstat3::NFS3ERR_ACCES)
    ));
    assert_eq!(provisioner.calls.load(Ordering::SeqCst), 0);

    // 6. mkdir /workspace/demo lazily calls POST /api/workspaces/demo and mounts its own repo
    //    as a Git-native branch symlink (`workspace/demo/main -> local git checkout`).
    let (demo_ws_id, demo_attr) = vfs.mkdir(ws_root_id, &b"demo"[..].into()).await.unwrap();
    assert!(matches!(demo_attr.ftype, ftype3::NF3DIR));
    assert_eq!(provisioner.calls.load(Ordering::SeqCst), 1);

    // Direct file creation inside workspace/<name>/ is ROFS (agents work inside <name>/<branch>).
    assert!(matches!(
        vfs.create(demo_ws_id, &b"notes.txt"[..].into(), empty_sattr()).await,
        Err(nfsstat3::NFS3ERR_ROFS)
    ));

    // Resolve `workspace/demo/main` symlink and use real Git commands directly on the native checkout.
    let main_id = vfs.lookup(demo_ws_id, &b"main"[..].into()).await.unwrap();
    let main_attr = vfs.getattr(main_id).await.unwrap();
    assert!(matches!(main_attr.ftype, ftype3::NF3LNK));
    let main_target = PathBuf::from(String::from_utf8(vfs.readlink(main_id).await.unwrap().0).unwrap());
    assert!(main_target.join(".git").is_dir());

    std::fs::write(main_target.join("notes.txt"), b"hello workspace\n").unwrap();
    std::fs::rename(main_target.join("notes.txt"), main_target.join("README.md")).unwrap();
    assert_eq!(std::fs::read(main_target.join("README.md")).unwrap(), b"hello workspace\n");

    for args in [
        &["add", "README.md"][..],
        &["-c", "user.name=Test", "-c", "user.email=t@test", "commit", "-m", "add README"][..],
        &["push", "-u", "origin", "main"][..],
    ] {
        let out = Command::new("git")
            .current_dir(&main_target)
            .args(args)
            .output()
            .unwrap();
        assert!(out.status.success(), "{:?}: {}", args, String::from_utf8_lossy(&out.stderr));
    }

    let ws_bare = tmp.path().join("remotes/ws-demo.git");
    let ws_tree = Command::new("git")
        .args(["--git-dir", &ws_bare.to_string_lossy(), "ls-tree", "-r", "--name-only", "refs/heads/main"])
        .output()
        .unwrap();
    assert!(ws_tree.status.success());
    assert!(String::from_utf8_lossy(&ws_tree.stdout).contains("README.md"));

    // 7. Readdir pagination with start_after & max_entries works deterministically
    let page1 = vfs.readdir(vfs.root_dir(), 0, 2).await.unwrap();
    assert_eq!(page1.entries.len(), 2);
    assert!(!page1.end);
    let page2 = vfs
        .readdir(vfs.root_dir(), page1.entries[1].fileid, 10)
        .await
        .unwrap();
    assert_eq!(page2.entries.len(), 3);
    assert!(page2.end);
}

#[tokio::test]
async fn secret_scanner_blocks_leaked_commits_and_recovers_after_cleanup() {
    let tmp = TempDir::new().unwrap();
    let bare = tmp.path().join("skills.git");
    init_bare_repo(&bare);

    let repo = WritableGitRepo::open(WritableRepoSpec {
        label: "skills".into(),
        remote: bare.to_string_lossy().to_string(),
        token: String::new(),
        branch: "main".into(),
        dir: tmp.path().join("wt"),
        debounce: Duration::from_secs(60),
    })
    .await
    .unwrap();

    // Write a file with a leaked GitHub PAT + Anthropic key + mcpfs device token
    let leaked_path = repo.dir().join("leaky.ts");
    let fake_gh = format!("ghp_{}", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8");
    let fake_sk = format!("sk-ant-{}", "1234567890abcdefghijklmno");
    let fake_mcpfs = format!("mcpfs_dev_dXNlcg.{}", "abcdefghijklmnopqrstuvwxyz012345");
    std::fs::write(
        &leaked_path,
        format!("const a = \"{fake_gh}\";\nconst b = \"{fake_sk}\";\nconst c = \"{fake_mcpfs}\";\n"),
    )
    .unwrap();

    let flush_err = repo.flush_now().await.unwrap_err();
    assert!(flush_err.to_string().contains("secret detected"));
    assert_eq!(repo.last_findings().len(), 3);
    // Ensure preview never exposes the raw secret!
    for f in repo.last_findings() {
        assert!(!f.preview.contains(&fake_gh));
        assert!(!f.preview.contains(&fake_sk));
        assert!(!f.preview.contains(&fake_mcpfs));
    }
    // Verify NOTHING was pushed to the bare remote
    let rev = Command::new("git")
        .args(["--git-dir", &bare.to_string_lossy(), "rev-parse", "--verify", "refs/heads/main"])
        .output()
        .unwrap();
    assert!(!rev.status.success(), "leaked secret must never be committed or pushed");

    // Clean the file and verify flush now succeeds
    std::fs::write(&leaked_path, "export const safe = true;\n").unwrap();
    repo.flush_now().await.unwrap();
    assert!(repo.last_findings().is_empty());
    let rev_ok = Command::new("git")
        .args(["--git-dir", &bare.to_string_lossy(), "rev-parse", "--verify", "refs/heads/main"])
        .output()
        .unwrap();
    assert!(rev_ok.status.success());
}

#[test]
fn secret_scanner_patterns_cover_all_required_types_and_skip_binary() {
    let jwt = format!(
        "Bearer eyJ{}.eyJ{}.sig{}",
        "abcdefghijk", "lmnopqrstuv", "wxyz0123456"
    );
    let samples = [
        ("ghp", format!("token=ghp_{}", "a".repeat(36)), "github-token"),
        ("pat", format!("token=github_pat_{}", "b".repeat(24)), "github-pat"),
        ("sk", format!("key=sk-proj-{}", "c".repeat(24)), "openai-anthropic-key"),
        ("aws", format!("aws=AKIA{}", "1234567890ABCDEF"), "aws-access-key"),
        ("slack", format!("slack=xoxb-{}", "123456-abcdef"), "slack-token"),
        ("linear", format!("lin=lin_api_{}", "d".repeat(24)), "linear-api-key"),
        ("pem", "-----BEGIN OPENSSH PRIVATE KEY-----".to_string(), "private-key-block"),
        ("jwt", jwt, "bearer-jwt"),
        ("mcpfs", format!("tok=mcpfs_dev_YWJj.{}", "e".repeat(24)), "mcpfs-device-token"),
    ];

    for (label, content, expected_rule) in samples {
        let findings = scan_content("test.ts", content.as_bytes());
        assert!(
            findings.iter().any(|f| f.rule == expected_rule),
            "sample {label} failed to trigger {expected_rule}: got {findings:?}"
        );
    }

    // Binary content with NUL byte must be skipped
    let mut bin = b"sk-ant-1234567890abcdefghijklmnop".to_vec();
    bin.insert(0, 0u8);
    assert!(scan_content("blob.bin", &bin).is_empty());

    // Clean worktree check
    let tmp = TempDir::new().unwrap();
    std::fs::write(tmp.path().join("clean.ts"), "export const x = 42;\n").unwrap();
    assert!(scan_worktree(tmp.path()).unwrap().is_empty());
}

struct MockRpc;

#[async_trait]
impl RpcForwarder for MockRpc {
    async fn call_rpc(&self, req: &RpcRequest) -> anyhow::Result<RpcResponse> {
        let resp = serde_json::json!({
            "ok": true,
            "server": req.server,
            "tool": req.tool,
            "arguments": req.arguments,
        });
        Ok(RpcResponse {
            status: 200,
            body: serde_json::to_vec(&resp)?,
        })
    }
}

struct MockControl {
    refreshes: AtomicUsize,
}

#[async_trait]
impl DaemonControl for MockControl {
    async fn status(&self) -> DaemonStatus {
        DaemonStatus {
            ok: true,
            pid: 4242,
            version: Some(env!("CARGO_PKG_VERSION").to_string()),
            user_id: Some("usr_test".into()),
            worker_url: "https://mcpfs.example.com".into(),
            mount_point: "/Users/Shared/mcpfs".into(),
            socket_path: "/tmp/test.sock".into(),
            mode: "managed".into(),
            servers_commit: "111122223333".into(),
            skills_commit: "444455556666".into(),
            workspaces: vec!["demo".into()],
            last_refresh: "2026-01-01T00:00:00Z".into(),
            started_at: "2026-01-01T00:00:00Z".into(),
        }
    }

    async fn refresh(&self) -> anyhow::Result<DaemonStatus> {
        self.refreshes.fetch_add(1, Ordering::SeqCst);
        Ok(self.status().await)
    }

    async fn ensure_workspace(&self, name: &str) -> anyhow::Result<WorkspaceStatus> {
        Ok(WorkspaceStatus {
            name: name.to_string(),
            dir: format!("/Users/Shared/mcpfs/workspace/{name}"),
            commit: String::new(),
        })
    }
}

#[tokio::test]
async fn unix_socket_enforces_0600_and_serves_rpc_and_control() {
    let tmp = TempDir::new().unwrap();
    let sock_path = tmp.path().join("mcpfsd.sock");
    let control = Arc::new(MockControl {
        refreshes: AtomicUsize::new(0),
    });

    let mut srv = ControlSocketServer::start(
        sock_path.clone(),
        Arc::new(MockRpc),
        control.clone(),
    )
    .await
    .unwrap();

    // Verify 0600 mode
    let mode = std::fs::metadata(&sock_path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o600);

    let client = SocketClient::new(sock_path.clone());

    // GET /status
    let st = client.status().await.unwrap();
    assert!(st.ok);
    assert_eq!(st.pid, 4242);
    assert_eq!(st.workspaces, vec!["demo"]);

    // POST /refresh
    let st2 = client.refresh().await.unwrap();
    assert!(st2.ok);
    assert_eq!(control.refreshes.load(Ordering::SeqCst), 1);

    // POST /workspaces/alpha
    let ws = client.ensure_workspace("alpha").await.unwrap();
    assert_eq!(ws.name, "alpha");
    assert_eq!(ws.dir, "/Users/Shared/mcpfs/workspace/alpha");

    // POST /rpc
    let rpc_resp = client
        .call_rpc(&RpcRequest {
            server: "demo".into(),
            tool: "add".into(),
            arguments: Some(serde_json::json!({ "a": 19, "b": 23 })),
            timeout_ms: None,
        })
        .await
        .unwrap();
    assert_eq!(rpc_resp.status, 200);
    let parsed: serde_json::Value = serde_json::from_slice(&rpc_resp.body).unwrap();
    assert_eq!(parsed["server"], "demo");
    assert_eq!(parsed["tool"], "add");
    assert_eq!(parsed["arguments"]["a"], 19);

    // Invalid RPC missing tool returns 400
    let bad_resp = client
        .call_rpc(&RpcRequest {
            server: "demo".into(),
            tool: String::new(),
            arguments: None,
            timeout_ms: None,
        })
        .await
        .unwrap();
    assert_eq!(bad_resp.status, 400);

    srv.close();
    assert!(!sock_path.exists());
}

#[test]
fn token_store_and_zero_plaintext_config() {
    let mem = Arc::new(MemoryTokenStore::new());
    let store = EnvFallbackTokenStore::with_env_var("MCPFS_TEST_NONEXISTENT_TOKEN_VAR", mem.clone());

    assert!(matches!(store.load("usr_1"), Err(TokenStoreError::NotFound)));
    store
        .save("usr_1", &SecretToken::new("mcpfs_dev_abc.secret123"))
        .unwrap();
    assert_eq!(store.load("usr_1").unwrap(), "mcpfs_dev_abc.secret123");
    store.delete("usr_1").unwrap();
    assert!(matches!(store.load("usr_1"), Err(TokenStoreError::NotFound)));

    // CliConfig JSON never holds a token or apiBase field
    let cfg = CliConfig {
        worker_url: "https://mcpfs.example.com".into(),
        account_url: Some("https://mcpfs.example.com/u/usr_1".into()),
        user_id: Some("usr_1".into()),
        device_id: Some("dev_1".into()),
        device_name: Some("macbook".into()),
        mount_point: Some("/Users/Shared/mcpfs".into()),
        mode: mcpfs::config::MountMode::Managed,
    };
    let json = serde_json::to_string(&cfg).unwrap();
    assert!(!json.contains("token"));
    assert!(!json.contains("apiBase"));
}

#[test]
fn secrets_input_supports_stdin_hidden_prompt_and_op_refs() {
    let stdin_data = Cursor::new("# comment\nX-Api-Key=op://Dev/Service/key\nX-Plain: hello\n");
    let flags = vec![
        "Authorization=Bearer op://Dev/Linear/token".to_string(),
        "X-Prompted".to_string(),
    ];

    let headers = collect_server_headers(
        &flags,
        HeaderCollectionOptions {
            read_stdin: true,
            prompt_bearer_auth: false,
        },
        stdin_data,
        |prompt| {
            assert!(prompt.contains("X-Prompted"));
            Ok("hidden-secret-value".to_string())
        },
        |reference| match reference {
            "op://Dev/Service/key" => Ok("resolved-svc-key".to_string()),
            "op://Dev/Linear/token" => Ok("resolved-linear-tok".to_string()),
            other => anyhow::bail!("unexpected op ref {other}"),
        },
    )
    .unwrap();

    assert_eq!(headers.get("X-Api-Key").map(String::as_str), Some("resolved-svc-key"));
    assert_eq!(headers.get("X-Plain").map(String::as_str), Some("hello"));
    assert_eq!(
        headers.get("Authorization").map(String::as_str),
        Some("Bearer resolved-linear-tok")
    );
    assert_eq!(
        headers.get("X-Prompted").map(String::as_str),
        Some("hidden-secret-value")
    );

    // Cloudflare Access Service Token helper resolves op:// references and extracts origin cleanly
    let cf_headers = collect_cf_access_service_token_headers(
        |prompt| {
            if prompt.contains("Client-Id") {
                Ok("op://Dev/CFAccess/id".to_string())
            } else {
                Ok("op://Dev/CFAccess/secret".to_string())
            }
        },
        |reference| match reference {
            "op://Dev/CFAccess/id" => Ok("cf-id-123".to_string()),
            "op://Dev/CFAccess/secret" => Ok("cf-secret-456".to_string()),
            other => anyhow::bail!("unexpected op ref {other}"),
        },
    )
    .unwrap();
    assert_eq!(
        cf_headers.get("CF-Access-Client-Id").map(String::as_str),
        Some("cf-id-123")
    );
    assert_eq!(
        cf_headers
            .get("CF-Access-Client-Secret")
            .map(String::as_str),
        Some("cf-secret-456")
    );
    assert_eq!(
        mcp_origin_from_url("https://internal.example.com:8443/mcp/v1").unwrap(),
        "https://internal.example.com:8443"
    );
}

#[test]
fn resolve_op_references_supports_spaces_in_vault_item_and_field_names() {
    use mcpfs::secrets_input::resolve_op_references;

    // Bare whole-value reference with spaces in vault, item, section, and field names.
    let bare = resolve_op_references(
        "  op://My Private Vault/Spock Cloud/Service Token/CF-Access-Client-Id  ",
        |r| {
            assert_eq!(
                r,
                "op://My Private Vault/Spock Cloud/Service Token/CF-Access-Client-Id"
            );
            Ok("id-with-spaces".to_string())
        },
    )
    .unwrap();
    assert_eq!(bare, "  id-with-spaces  ");

    // Quoted references inside Authorization and composite header values.
    let quoted_double = resolve_op_references(
        r#"Bearer "op://Private/Spock Cloud/API Token""#,
        |r| {
            assert_eq!(r, "op://Private/Spock Cloud/API Token");
            Ok("tok-123".to_string())
        },
    )
    .unwrap();
    assert_eq!(quoted_double, "Bearer tok-123");

    let quoted_single = resolve_op_references(
        "Bearer 'op://Private/Spock Cloud/API Token'",
        |r| {
            assert_eq!(r, "op://Private/Spock Cloud/API Token");
            Ok("tok-456".to_string())
        },
    )
    .unwrap();
    assert_eq!(quoted_single, "Bearer tok-456");

    // Unquoted scheme-prefixed single reference with spaces.
    let bearer_bare = resolve_op_references(
        "Bearer op://Private/Spock Cloud/API Token",
        |r| {
            assert_eq!(r, "op://Private/Spock Cloud/API Token");
            Ok("tok-789".to_string())
        },
    )
    .unwrap();
    assert_eq!(bearer_bare, "Bearer tok-789");

    // Multiple quoted references in one header value.
    let multi = resolve_op_references(
        r#"user="op://Private/Spock Cloud/Client Id"; secret='op://Private/Spock Cloud/Client Secret'"#,
        |r| match r {
            "op://Private/Spock Cloud/Client Id" => Ok("u1".to_string()),
            "op://Private/Spock Cloud/Client Secret" => Ok("s1".to_string()),
            other => anyhow::bail!("unexpected op ref {other}"),
        },
    )
    .unwrap();
    assert_eq!(multi, "user=u1; secret=s1");

    // Cloudflare Access Service Token prompt end-to-end with spaces in 1Password item names.
    let cf_headers = collect_cf_access_service_token_headers(
        |prompt| {
            if prompt.contains("Client-Id") {
                Ok("op://Private/Spock Cloud/CF-Access-Client-Id".to_string())
            } else {
                Ok("op://Private/Spock Cloud/CF-Access-Client-Secret".to_string())
            }
        },
        |reference| match reference {
            "op://Private/Spock Cloud/CF-Access-Client-Id" => Ok("cf-id-space".to_string()),
            "op://Private/Spock Cloud/CF-Access-Client-Secret" => {
                Ok("cf-secret-space".to_string())
            }
            other => anyhow::bail!("unexpected op ref {other}"),
        },
    )
    .unwrap();
    assert_eq!(
        cf_headers.get("CF-Access-Client-Id").map(String::as_str),
        Some("cf-id-space")
    );
    assert_eq!(
        cf_headers
            .get("CF-Access-Client-Secret")
            .map(String::as_str),
        Some("cf-secret-space")
    );
}

#[tokio::test]
async fn read_only_git_repo_evicts_stale_blobs_on_fetch() {
    let tmp = TempDir::new().unwrap();
    let bare = tmp.path().join("origin.git");
    let work = tmp.path().join("work");
    let cache = tmp.path().join("cache.git");

    init_bare_repo(&bare);
    run_git_sync(tmp.path(), &["clone", &bare.to_string_lossy(), &work.to_string_lossy()]);
    run_git_sync(&work, &["config", "user.email", "test@example.com"]);
    run_git_sync(&work, &["config", "user.name", "test"]);

    std::fs::write(work.join("client.ts"), "v1\n").unwrap();
    run_git_sync(&work, &["add", "."]);
    run_git_sync(&work, &["commit", "-m", "v1"]);
    run_git_sync(&work, &["push", "origin", "main"]);

    let repo = ReadOnlyGitRepo::open(ReadOnlyRepoSpec {
        remote: bare.to_string_lossy().to_string(),
        token: String::new(),
        branch: "main".into(),
        cache_dir: cache,
    })
    .await
    .unwrap();
    let oid1 = repo.snapshot().files["client.ts"].oid.clone();
    assert_eq!(repo.read_blob(&oid1).await.unwrap(), b"v1\n");
    assert_eq!(repo.blob_cache_len(), 1);

    std::fs::write(work.join("client.ts"), "v2\n").unwrap();
    run_git_sync(&work, &["add", "."]);
    run_git_sync(&work, &["commit", "-m", "v2"]);
    run_git_sync(&work, &["push", "origin", "main"]);

    repo.fetch().await.unwrap();
    assert_eq!(repo.blob_cache_len(), 0, "stale v1 blob must be evicted on reload");
    // Reading stale v1 oid after swap returns bytes if object exists in git odb,
    // but MUST NOT re-insert the evicted stale oid back into blob_cache!
    let _ = repo.read_blob(&oid1).await;
    assert_eq!(
        repo.blob_cache_len(),
        0,
        "evicted stale oid must never be re-inserted into blob_cache"
    );
    let oid2 = repo.snapshot().files["client.ts"].oid.clone();
    assert_ne!(oid1, oid2);
    assert_eq!(repo.read_blob(&oid2).await.unwrap(), b"v2\n");
    assert_eq!(repo.blob_cache_len(), 1);
}

#[tokio::test]
async fn pull_if_clean_never_clobbers_local_uncommitted_writes_and_close_stops_debouncer() {
    let tmp = TempDir::new().unwrap();
    let bare = tmp.path().join("skills.git");
    let other_clone = tmp.path().join("other");
    init_bare_repo(&bare);

    // Seed remote v1 commit
    run_git_sync(tmp.path(), &["clone", &bare.to_string_lossy(), &other_clone.to_string_lossy()]);
    run_git_sync(&other_clone, &["config", "user.email", "test@example.com"]);
    run_git_sync(&other_clone, &["config", "user.name", "test"]);
    std::fs::write(other_clone.join("skill.ts"), "export const v = 1;\n").unwrap();
    run_git_sync(&other_clone, &["add", "-A"]);
    run_git_sync(&other_clone, &["commit", "-m", "v1"]);
    run_git_sync(&other_clone, &["push", "origin", "main"]);

    let repo = WritableGitRepo::open(WritableRepoSpec {
        label: "skills".into(),
        remote: bare.to_string_lossy().to_string(),
        token: String::new(),
        branch: "main".into(),
        dir: tmp.path().join("wt/skills"),
        debounce: Duration::from_secs(60),
    })
    .await
    .unwrap();

    // Advance remote with a conflicting v2 commit
    std::fs::write(other_clone.join("skill.ts"), "export const v = 2;\n").unwrap();
    run_git_sync(&other_clone, &["add", "-A"]);
    run_git_sync(&other_clone, &["commit", "-m", "v2"]);
    run_git_sync(&other_clone, &["push", "origin", "main"]);

    // Local agent edits skill.ts without calling mark_dirty yet (simulating mid-write)
    std::fs::write(repo.dir().join("skill.ts"), "export const v = 999;\n").unwrap();
    repo.pull_if_clean().await.unwrap();

    // Local edits MUST still be intact!
    let content = std::fs::read_to_string(repo.dir().join("skill.ts")).unwrap();
    assert_eq!(content, "export const v = 999;\n");

    // Flushing against a conflicting remote commit reconciles losslessly without
    // leaving `.git/rebase-merge` or conflict markers behind: remote's `v = 2` stays
    // at `skill.ts` and local's `v = 999` is preserved beside it as `skill.conflict-*.ts`.
    repo.flush_now().await.unwrap();
    assert!(
        !repo.dir().join(".git/rebase-merge").exists(),
        "failed rebase must be aborted cleanly"
    );
    let canonical = std::fs::read_to_string(repo.dir().join("skill.ts")).unwrap();
    assert_eq!(canonical, "export const v = 2;\n");
    let conflict_copy = std::fs::read_dir(repo.dir())
        .unwrap()
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().to_string())
        .find(|n| n.starts_with("skill.conflict-") && n.ends_with(".ts"))
        .expect("conflicting local edit must be preserved in skill.conflict-*.ts");
    assert_eq!(
        std::fs::read_to_string(repo.dir().join(&conflict_copy)).unwrap(),
        "export const v = 999;\n"
    );
    assert_eq!(
        run_git_sync(&bare, &["show", &format!("refs/heads/main:{conflict_copy}")]),
        "export const v = 999;\n"
    );

    // Closing must allow Arc<WritableGitRepo> to drop cleanly (debouncer exited!)
    repo.close().await.unwrap();
    let weak = Arc::downgrade(&repo);
    drop(repo);
    for _ in 0..20 {
        tokio::task::yield_now().await;
        if weak.strong_count() == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(
        weak.strong_count(),
        0,
        "debouncer task must exit cleanly on close() without leaking Arc<WritableGitRepo>"
    );
}

#[test]
fn validate_name_and_daemon_pid_safety() {
    for bad in ["", ".", "..", "../etc/passwd", "a/b", "-lead", ".DS_Store"] {
        assert!(validate_name(ResourceKind::Workspace, bad).is_err(), "{bad:?} should fail");
    }
    for good in ["demo", "team-a", "prod_1.0"] {
        assert!(validate_name(ResourceKind::Workspace, good).is_ok(), "{good:?} should pass");
    }

    let rec = DaemonRecord {
        pid: 12345,
        port: 2049,
        mount_point: "/Users/Shared/mcpfs".into(),
        socket_path: "/Users/leo/.config/mcpfs/mcpfsd.sock".into(),
        worker_url: "https://mcpfs.example.com".into(),
        user_id: None,
        started_at: String::new(),
        log_path: String::new(),
    };
    assert!(!matches_daemon_command("/Applications/Safari.app/Safari", &rec));
    assert!(!matches_daemon_command("/usr/local/bin/mcpfs daemon --mountpoint /tmp/other", &rec));
    assert!(!matches_daemon_command(
        "/usr/local/bin/mcpfs daemon --foreground --mountpoint /Users/Shared/mcpfs-2",
        &rec
    ));
    assert!(matches_daemon_command(
        "/usr/local/bin/mcpfs daemon --foreground --mountpoint /Users/Shared/mcpfs",
        &rec
    ));
    assert!(matches_daemon_command(
        "/usr/local/bin/mcpfs daemon --foreground --mountpoint=/Users/Shared/mcpfs",
        &rec
    ));
}

#[tokio::test]
async fn bug_hunt_regressions_vfs_symlinks_inodes_utf16_staged_scan_and_socket_smuggling() {
    // 1. UTF-16LE (BOM & BOM-less) and UTF-16BE secrets must never bypass scan_content
    let secret = format!("const tok = \"ghp_{}\";\n", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8");
    let mut utf16le_bom = vec![0xFFu8, 0xFEu8];
    let mut utf16le_raw = Vec::new();
    let mut utf16be_bom = vec![0xFEu8, 0xFFu8];
    for u in secret.encode_utf16() {
        utf16le_bom.extend_from_slice(&u.to_le_bytes());
        utf16le_raw.extend_from_slice(&u.to_le_bytes());
        utf16be_bom.extend_from_slice(&u.to_be_bytes());
    }
    assert!(!scan_content("a.ts", &utf16le_bom).is_empty());
    assert!(!scan_content("b.ts", &utf16le_raw).is_empty());
    assert!(!scan_content("c.ts", &utf16be_bom).is_empty());

    // 2. Staged index scan catches TOCTOU secrets & unsafe symlinks directly in the Git index
    let tmp = TempDir::new().unwrap();
    let repo_dir = tmp.path().join("staged_repo");
    std::fs::create_dir_all(&repo_dir).unwrap();
    run_git_sync(&repo_dir, &["init", "-b", "main"]);
    let staged_secret = format!("export const k = \"lin_api_{}\";\n", "z".repeat(24));
    std::fs::write(repo_dir.join("secret.ts"), &staged_secret).unwrap();
    std::os::unix::fs::symlink("/etc/passwd", repo_dir.join("escape")).unwrap();
    run_git_sync(&repo_dir, &["add", "-A"]);
    // Even if the worktree file is overwritten to clean bytes after `git add -A`,
    // scan_staged_index inspects the exact staged index blobs and still blocks!
    std::fs::write(repo_dir.join("secret.ts"), "export const k = 'clean';\n").unwrap();
    let staged_findings = scan_staged_index(&repo_dir).unwrap();
    assert!(staged_findings.iter().any(|f| f.rule == "linear-api-key"));
    assert!(staged_findings.iter().any(|f| f.rule == "unsafe-symlink"));

    // 3. VFS blocks symlink escapes, invalidates removed inodes, and handles partial writes + truncate
    let skills_bare = tmp.path().join("skills.git");
    init_bare_repo(&skills_bare);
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
    std::os::unix::fs::symlink("/etc/passwd", skills_repo.dir().join("evil_link")).unwrap();
    let servers_repo = Arc::new(ReadOnlyGitRepo::from_snapshot_for_test(
        TreeSnapshot::empty(),
        HashMap::new(),
    ));
    let ws_reg = Arc::new(WorkspaceRegistry::new(
        tmp.path().join("wt/ws"),
        Duration::from_secs(60),
        None,
    ));
    let vfs = UnifiedVolumeFS::new(servers_repo, skills_repo.clone(), ws_reg);
    let skills_id = vfs.lookup(vfs.root_dir(), &b"skills"[..].into()).await.unwrap();

    // Symlink lookup/read inside skills/ must be rejected with NFS3ERR_ACCES
    assert!(matches!(
        vfs.lookup(skills_id, &b"evil_link"[..].into()).await,
        Err(nfsstat3::NFS3ERR_ACCES)
    ));
    // Flush must also refuse committing the unsafe symlink
    assert!(skills_repo.flush_now().await.is_err());
    std::fs::remove_file(skills_repo.dir().join("evil_link")).unwrap();

    // Remove invalidates inode so stale handles return NFS3ERR_STALE
    let (fid, _) = vfs
        .create(skills_id, &b"temp.txt"[..].into(), empty_sattr())
        .await
        .unwrap();
    vfs.write(fid, 0, b"abcdef").await.unwrap();
    vfs.write(fid, 2, b"ZZ").await.unwrap();
    let (mid, _) = vfs.read(fid, 0, 64).await.unwrap();
    assert_eq!(mid, b"abZZef");
    let mut trunc = empty_sattr();
    trunc.size = set_size3::size(4);
    vfs.setattr(fid, trunc).await.unwrap();
    let (short, _) = vfs.read(fid, 0, 64).await.unwrap();
    assert_eq!(short, b"abZZ");
    vfs.remove(skills_id, &b"temp.txt"[..].into()).await.unwrap();
    assert!(matches!(
        vfs.getattr(fid).await,
        Err(nfsstat3::NFS3ERR_STALE)
    ));

    // 4. Unix socket rejects Content-Length + Transfer-Encoding smuggling
    let sock_path = tmp.path().join("smuggle.sock");
    let control = Arc::new(MockControl {
        refreshes: AtomicUsize::new(0),
    });
    let mut srv = ControlSocketServer::start(sock_path.clone(), Arc::new(MockRpc), control)
        .await
        .unwrap();
    let mut stream = tokio::net::UnixStream::connect(&sock_path).await.unwrap();
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    stream
        .write_all(
            b"POST /rpc HTTP/1.1\r\nHost: mcpfsd\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n",
        )
        .await
        .unwrap();
    let mut resp = Vec::new();
    let _ = stream.read_to_end(&mut resp).await;
    let resp_text = String::from_utf8_lossy(&resp);
    assert!(
        resp.is_empty() || resp_text.starts_with("HTTP/1.1 400"),
        "smuggled request must be rejected with 400 or dropped without executing RPC, got: {resp_text:?}"
    );
    assert!(
        !resp_text.contains("\"ok\":true"),
        "smuggled request must never execute RPC"
    );
    srv.close();
}

#[tokio::test]
async fn git_error_redacts_url_credentials_and_tokens() {
    let sample = "git --git-dir /tmp/r remote set-url origin https://x:art_v2_x_secret999@artifacts.example.com/repo.git failed: 'https://x:art_v2_x_secret999@artifacts.example.com/repo.git'";
    let clean = redact_url_credentials(sample);
    assert!(
        !clean.contains("art_v2_x_"),
        "redacted string must never contain art_v2_x_ token: {clean}"
    );
    assert!(
        clean.contains("https://***@artifacts.example.com/repo.git"),
        "redacted string should preserve host/path: {clean}"
    );
    assert_eq!(
        redact_url_credentials("https://mcpfs.xyz/api/sync"),
        "https://mcpfs.xyz/api/sync"
    );
    assert_eq!(
        redact_url_credentials("token art_v2_x_rawleak and mcpfs_dev_abc.def"),
        "token [REDACTED] and [REDACTED]"
    );

    // Real failing git command must NEVER leak credentials in its anyhow error.
    let tmp = TempDir::new().unwrap();
    let err = run_git(
        Some(tmp.path()),
        &[
            "remote",
            "set-url",
            "origin",
            "https://x:art_v2_x_live_secret_token@artifacts.cloudflare.com/org/repo.git",
        ],
    )
    .await
    .expect_err("setting remote outside a git repo must fail");
    let msg = format!("{err:#}");
    assert!(
        !msg.contains("art_v2_x_"),
        "run_git error leaked secret token: {msg}"
    );
    assert!(
        msg.contains("https://***@artifacts.cloudflare.com/org/repo.git"),
        "run_git error should keep redacted URL for debugging: {msg}"
    );
}

struct FailingRefreshControl;

#[async_trait]
impl DaemonControl for FailingRefreshControl {
    async fn status(&self) -> DaemonStatus {
        DaemonStatus {
            ok: true,
            pid: 99,
            version: Some(env!("CARGO_PKG_VERSION").to_string()),
            user_id: Some("leo".into()),
            worker_url: "https://mcpfs.xyz".into(),
            mount_point: "/Users/Shared/mcpfs".into(),
            socket_path: "/tmp/fail.sock".into(),
            mode: "managed".into(),
            servers_commit: "abc".into(),
            skills_commit: "def".into(),
            workspaces: vec![],
            last_refresh: "now".into(),
            started_at: "now".into(),
        }
    }

    async fn refresh(&self) -> anyhow::Result<DaemonStatus> {
        anyhow::bail!(
            "fetch servers repo: git remote set-url origin https://x:art_v2_x_leaked@r2.example.com/repo.git failed"
        )
    }

    async fn ensure_workspace(&self, name: &str) -> anyhow::Result<WorkspaceStatus> {
        Ok(WorkspaceStatus {
            name: name.to_string(),
            dir: format!("/Users/Shared/mcpfs/workspace/{name}"),
            commit: String::new(),
        })
    }
}

#[tokio::test]
async fn socket_refresh_surfaces_redacted_error_on_failure() {
    let tmp = TempDir::new().unwrap();
    let sock_path = tmp.path().join("fail-refresh.sock");
    let mut srv = ControlSocketServer::start(
        sock_path.clone(),
        Arc::new(MockRpc),
        Arc::new(FailingRefreshControl),
    )
    .await
    .unwrap();

    let err = SocketClient::new(sock_path.clone())
        .refresh()
        .await
        .expect_err("failing daemon refresh must return error");
    assert!(
        !is_daemon_unavailable(&err),
        "HTTP 502 from live daemon must NOT be treated as daemon unavailable"
    );
    let msg = format!("{err:#}");
    assert!(
        msg.contains("fetch servers repo"),
        "refresh error should preserve failure context: {msg}"
    );
    assert!(
        !msg.contains("art_v2_x_"),
        "socket error response must redact credentials: {msg}"
    );
    srv.close();

    // Missing socket MUST be classified as daemon unavailable.
    let missing_err = SocketClient::new(tmp.path().join("missing.sock"))
        .refresh()
        .await
        .expect_err("missing socket must fail");
    assert!(is_daemon_unavailable(&missing_err));
}

#[tokio::test]
async fn gitrepo_utf8_paths_and_extended_credential_redaction() {
    let tmp = TempDir::new().unwrap();
    let bare = tmp.path().join("servers.git");
    init_bare_repo(&bare);

    let work = tmp.path().join("work");
    run_git_sync(
        tmp.path(),
        &["clone", &bare.to_string_lossy(), &work.to_string_lossy()],
    );
    run_git_sync(&work, &["config", "user.email", "t@local"]);
    run_git_sync(&work, &["config", "user.name", "t"]);
    std::fs::create_dir_all(work.join("servers/demo")).unwrap();
    std::fs::write(work.join("servers/demo/café.ts"), "export const ok = 1;\n").unwrap();
    run_git_sync(&work, &["add", "-A"]);
    run_git_sync(&work, &["commit", "-m", "utf8 filename"]);
    run_git_sync(&work, &["push", "origin", "main"]);

    let repo = ReadOnlyGitRepo::open(ReadOnlyRepoSpec {
        remote: bare.to_string_lossy().to_string(),
        token: String::new(),
        branch: "main".into(),
        cache_dir: tmp.path().join("cache/servers.git"),
    })
    .await
    .unwrap();
    let snap = repo.snapshot();
    assert!(
        snap.files.contains_key("servers/demo/café.ts"),
        "expected unquoted UTF-8 path in snapshot, got keys: {:?}",
        snap.files.keys().collect::<Vec<_>>()
    );

    // Also verify build_tree_snapshot decodes C-style octal escapes when quotepath is enabled.
    let quoted = "100644 blob deadbeef1234567890deadbeef1234567890dead     21\t\"servers/demo/caf\\303\\251.ts\"\n";
    let parsed = mcpfs::gitrepo::build_tree_snapshot(mcpfs::gitrepo::TreeListing {
        head: "deadbeef",
        output: quoted,
    });
    assert!(parsed.files.contains_key("servers/demo/café.ts"));

    let redacted = redact_url_credentials(
        "Authorization: Bearer super_secret_jwt_12345 Basic dXNlcjpwYXNz https://x:art_v2_abc1234567890xyz@git.example.com/r.git",
    );
    assert!(!redacted.contains("super_secret_jwt_12345"), "{redacted}");
    assert!(!redacted.contains("dXNlcjpwYXNz"), "{redacted}");
    assert!(!redacted.contains("art_v2_abc1234567890xyz"), "{redacted}");
}

#[tokio::test]
async fn socket_inode_ownership_and_vfs_edge_cases() {
    let tmp = TempDir::new().unwrap();
    let sock_path = tmp.path().join("daemon.sock");

    // 1. Replacement ControlSocketServer inode is never unlinked by old server close().
    let mut old_srv = ControlSocketServer::start(
        sock_path.clone(),
        Arc::new(MockRpc),
        Arc::new(MockControl {
            refreshes: AtomicUsize::new(0),
        }),
    )
    .await
    .unwrap();
    let mut new_srv = ControlSocketServer::start(
        sock_path.clone(),
        Arc::new(MockRpc),
        Arc::new(MockControl {
            refreshes: AtomicUsize::new(0),
        }),
    )
    .await
    .unwrap();
    old_srv.close();
    assert!(sock_path.exists());
    let status = SocketClient::new(sock_path.clone()).status().await.unwrap();
    assert!(status.ok);
    new_srv.close();
    assert!(!sock_path.exists());

    // 2. Non-existent workspace rmdir returns NFS3ERR_NOENT, and UTF-16 odd-byte BOM + art_v2_ are caught.
    let skills_bare = tmp.path().join("skills.git");
    init_bare_repo(&skills_bare);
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
    let servers_repo = Arc::new(ReadOnlyGitRepo::from_snapshot_for_test(
        TreeSnapshot::empty(),
        Default::default(),
    ));
    let ws_reg = Arc::new(WorkspaceRegistry::new(
        tmp.path().join("wt/ws"),
        Duration::from_secs(60),
        None,
    ));
    let vfs = UnifiedVolumeFS::new(servers_repo, skills_repo, ws_reg);
    let ws_root = vfs.lookup(vfs.root_dir(), &b"workspace"[..].into()).await.unwrap();
    let err = vfs
        .remove(ws_root, &b"does-not-exist"[..].into())
        .await
        .unwrap_err();
    assert!(matches!(err, nfsstat3::NFS3ERR_NOENT));

    // UTF-16LE with BOM + odd trailing byte must still catch embedded secrets!
    let secret_str = format!("const k = \"sk-ant-{}\";", "0123456789abcdefghijkl");
    let mut utf16_odd = vec![0xFFu8, 0xFEu8];
    for u in secret_str.encode_utf16() {
        utf16_odd.extend_from_slice(&u.to_le_bytes());
    }
    utf16_odd.push(0x00); // stray odd trailing byte
    let findings = scan_content("odd-utf16.ts", &utf16_odd);
    assert!(
        findings.iter().any(|f| f.rule == "openai-anthropic-key"),
        "UTF-16LE with odd trailing byte bypassed secret scan: {findings:?}"
    );

    // Artifacts token rule detection
    let art_findings = scan_content("tok.ts", b"const t = \"art_v2_abcdef0123456789xyz\";\n");
    assert!(
        art_findings.iter().any(|f| f.rule == "artifacts-token"),
        "expected art_v2_ token detection, got {art_findings:?}"
    );
}

#[tokio::test]
async fn round2_vfs_readdir_pagination_setattr_nofollow_and_hidden_git() {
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
    let vfs = UnifiedVolumeFS::new(servers_repo, skills_repo, ws_reg);
    let skills_id = vfs.lookup(vfs.root_dir(), &b"skills"[..].into()).await.unwrap();

    // 1. Create 4 files so readdir pagination requires multiple pages.
    let mut created_ids = Vec::new();
    for name in ["a.txt", "b.txt", "c.txt", "d.txt"] {
        let (fid, _) = vfs
            .create(skills_id, &name.as_bytes()[..].into(), empty_sattr())
            .await
            .unwrap();
        vfs.write(fid, 0, b"payload-1234567890").await.unwrap();
        created_ids.push(fid);
    }

    // Page 1 returns 2 entries; unlink the cursor entry (entries[1]) before page 2!
    let p1 = vfs.readdir(skills_id, 0, 2).await.unwrap();
    assert_eq!(p1.entries.len(), 2);
    assert!(!p1.end);
    let cursor_name = String::from_utf8_lossy(&p1.entries[1].name.0).to_string();
    let cursor_fid = p1.entries[1].fileid;
    vfs.remove(skills_id, &cursor_name.as_bytes()[..].into())
        .await
        .unwrap();

    // Monotonic fileid pagination MUST still yield the remaining 2 entries (zero truncation!).
    let p2 = vfs.readdir(skills_id, cursor_fid, 10).await.unwrap();
    assert!(p2.end);
    let p2_names: Vec<String> = p2
        .entries
        .iter()
        .map(|e| String::from_utf8_lossy(&e.name.0).to_string())
        .collect();
    assert_eq!(p2_names, vec!["c.txt", "d.txt"]);

    // Rename the cursor entry of a new page to "z.txt" (lexicographically last) and "0.txt" (first):
    // monotonic fileid pagination must NEVER skip remaining entries or infinite-loop!
    let r1 = vfs.readdir(skills_id, 0, 1).await.unwrap();
    let r1_name = String::from_utf8_lossy(&r1.entries[0].name.0).to_string();
    let r1_fid = r1.entries[0].fileid;
    vfs.rename(
        skills_id,
        &r1_name.as_bytes()[..].into(),
        skills_id,
        &b"z.txt"[..].into(),
    )
    .await
    .unwrap();
    let r2 = vfs.readdir(skills_id, r1_fid, 10).await.unwrap();
    assert!(r2.end);
    let r2_names: Vec<String> = r2
        .entries
        .iter()
        .map(|e| String::from_utf8_lossy(&e.name.0).to_string())
        .collect();
    assert_eq!(r2_names, vec!["c.txt", "d.txt"]);

    // 2. setattr: directory truncate returns NFS3ERR_ISDIR; mode clamps setuid bits; symlink escapes fail!
    let (sub_id, _) = vfs.mkdir(skills_id, &b"sub"[..].into()).await.unwrap();
    let mut dir_trunc = empty_sattr();
    dir_trunc.size = set_size3::size(0);
    assert!(matches!(
        vfs.setattr(sub_id, dir_trunc).await,
        Err(nfsstat3::NFS3ERR_ISDIR)
    ));

    let c_id = vfs.lookup(skills_id, &b"c.txt"[..].into()).await.unwrap();
    let mut suid_attr = empty_sattr();
    suid_attr.mode = set_mode3::mode(0o4755);
    suid_attr.size = set_size3::size(7);
    let after = vfs.setattr(c_id, suid_attr).await.unwrap();
    assert_eq!(after.size, 7);
    assert_eq!(after.mode & 0o7000, 0, "setuid/setgid bits must be stripped");

    // External symlink & nested .git must be hidden from readdir and rejected by setattr.
    let outside = tmp.path().join("outside-secret.txt");
    std::fs::write(&outside, "untouched-outside").unwrap();
    std::os::unix::fs::symlink(&outside, wt_dir.join("sub/escape.lnk")).unwrap();
    std::fs::create_dir_all(wt_dir.join("sub/.git")).unwrap();
    let sub_entries = vfs.readdir(sub_id, 0, 50).await.unwrap();
    assert!(
        sub_entries.entries.is_empty(),
        "nested .git and symlinks must be hidden from readdir: {:?}",
        sub_entries.entries
    );

    // Swap c.txt for a symlink on disk while c_id is cached; setattr MUST refuse without truncating outside!
    std::fs::remove_file(wt_dir.join("c.txt")).unwrap();
    std::os::unix::fs::symlink(&outside, wt_dir.join("c.txt")).unwrap();
    let mut trunc_zero = empty_sattr();
    trunc_zero.size = set_size3::size(0);
    assert!(matches!(
        vfs.setattr(c_id, trunc_zero).await,
        Err(nfsstat3::NFS3ERR_ACCES)
    ));
    assert_eq!(
        std::fs::read_to_string(&outside).unwrap(),
        "untouched-outside",
        "setattr must never follow symlinks to truncate outside files"
    );

    // 3. create() must NOT silently resurrect a concurrently deleted parent directory.
    let (temp_dir_id, _) = vfs.mkdir(skills_id, &b"ephemeral"[..].into()).await.unwrap();
    std::fs::remove_dir(wt_dir.join("ephemeral")).unwrap();
    assert!(matches!(
        vfs.create(temp_dir_id, &b"ghost.txt"[..].into(), empty_sattr())
            .await,
        Err(nfsstat3::NFS3ERR_NOENT)
    ));
    assert!(!wt_dir.join("ephemeral").exists());
}

#[tokio::test]
async fn round2_secretscan_bypasses_and_large_streaming() {
    let tmp = TempDir::new().unwrap();
    let ghp = format!("{}{}", "ghp_", "0123456789abcdefghijklmnopqrstuvwxyz");

    // 1. Odd-length BOM-less UTF-16LE and UTF-16BE must not bypass scanning.
    let raw_secret = format!("token = \"{ghp}\"\n");
    let mut bomless_le = Vec::new();
    for u in raw_secret.encode_utf16() {
        bomless_le.extend_from_slice(&u.to_le_bytes());
    }
    bomless_le.push(b'\n'); // odd trailing byte
    assert!(
        scan_content("bomless-le.txt", &bomless_le)
            .iter()
            .any(|f| f.rule == "github-token"),
        "odd-length BOM-less UTF-16LE bypassed secret scanner"
    );

    let mut bomless_be = Vec::new();
    for u in raw_secret.encode_utf16() {
        bomless_be.extend_from_slice(&u.to_be_bytes());
    }
    bomless_be.push(b'\n');
    assert!(
        scan_content("bomless-be.txt", &bomless_be)
            .iter()
            .any(|f| f.rule == "github-token"),
        "odd-length BOM-less UTF-16BE bypassed secret scanner"
    );

    // 2. Hyphen-terminated base64url tokens must not bypass trailing word-boundary check.
    let trailing_dash_art = "const t = \"art_v2_0123456789abcde-\";";
    assert!(
        scan_content("dash.ts", trailing_dash_art.as_bytes())
            .iter()
            .any(|f| f.rule == "artifacts-token")
    );
    let trailing_dash_dev = "const d = \"mcpfs_dev_abc.0123456789abcde-\";";
    assert!(
        scan_content("dash.ts", trailing_dash_dev.as_bytes())
            .iter()
            .any(|f| f.rule == "mcpfs-device-token")
    );

    // 3. JSON-escaped secrets (\n, \t, \u00XX) must be detected.
    let json_nl = format!("{{\"note\":\"hello\\n{ghp}\"}}");
    assert!(
        scan_content("payload.json", json_nl.as_bytes())
            .iter()
            .any(|f| f.rule == "github-token"),
        "JSON \\n-prefixed secret bypassed scanner"
    );
    let json_unicode = format!("{{\"k\":\"\\u0067{}\"}}", &ghp[1..]);
    assert!(
        scan_content("unicode.json", json_unicode.as_bytes())
            .iter()
            .any(|f| f.rule == "github-token"),
        "JSON \\u0067-escaped secret bypassed scanner"
    );

    // 4. Staged type-change (T: tracked regular file replaced with unsafe symlink) must be blocked!
    let bare = tmp.path().join("skills.git");
    init_bare_repo(&bare);
    let wt = tmp.path().join("wt");
    let repo = WritableGitRepo::open(WritableRepoSpec {
        label: "skills".into(),
        remote: bare.to_string_lossy().to_string(),
        token: String::new(),
        branch: "main".into(),
        dir: wt.clone(),
        debounce: Duration::from_secs(60),
    })
    .await
    .unwrap();
    std::fs::write(wt.join("tracked.md"), "safe initial content\n").unwrap();
    repo.mark_dirty();
    repo.flush_now().await.unwrap();

    // Replace tracked.md with a symlink escaping the repo.
    std::fs::remove_file(wt.join("tracked.md")).unwrap();
    std::os::unix::fs::symlink("/etc/hosts", wt.join("tracked.md")).unwrap();
    run_git(Some(&wt), &["add", "-A"]).await.unwrap();
    let staged_findings = scan_staged_index(&wt).unwrap();
    assert!(
        staged_findings.iter().any(|f| f.rule == "unsafe-symlink"),
        "scan_staged_index missed type-change (T) to unsafe symlink: {staged_findings:?}"
    );

    // WritableGitRepo::flush_now must refuse and recover after remediation.
    repo.mark_dirty();
    assert!(repo.flush_now().await.is_err());
    std::fs::remove_file(wt.join("tracked.md")).unwrap();
    std::fs::write(wt.join("tracked.md"), "remediated clean content\n").unwrap();
    repo.mark_dirty();
    repo.flush_now().await.unwrap();
    assert!(repo.last_findings().is_empty());

    // 5. Large file (> 4 MiB) with a secret near EOF must be detected via streaming scan.
    let mut big = vec![b'a'; 4 * 1024 * 1024 + 8192];
    big.extend_from_slice(format!("\n{ghp}\n").as_bytes());
    std::fs::write(wt.join("big.log"), &big).unwrap();
    let big_findings = mcpfs::secretscan::scan_worktree(&wt).unwrap();
    assert!(
        big_findings.iter().any(|f| f.rule == "github-token"),
        "streaming scan missed secret past 4 MiB boundary: {big_findings:?}"
    );
}

#[test]
fn round2_daemon_lifecycle_lock_spaces_cmdline_and_log_redaction() {
    let tmp = TempDir::new().unwrap();
    let lock_path = tmp.path().join("daemon.lock");

    // 1. Advisory flock mutual exclusion & 0600 permissions.
    let guard = DaemonLifecycleLock::acquire_at(&lock_path).unwrap();
    let mode = std::fs::metadata(&lock_path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o600);
    assert!(
        DaemonLifecycleLock::try_acquire_at(&lock_path)
            .unwrap()
            .is_none(),
        "second concurrent lock attempt must fail while lock is held"
    );
    drop(guard);
    assert!(
        DaemonLifecycleLock::try_acquire_at(&lock_path)
            .unwrap()
            .is_some(),
        "lock must become available immediately after drop"
    );

    // 2. matches_daemon_command with spaces in binary path AND mountpoint, vs collisions/recycled PIDs.
    let spaced_rec = DaemonRecord {
        pid: 4242,
        port: 12345,
        mount_point: "/Users/Jane Doe/mcpfs".into(),
        socket_path: "/tmp/mcpfsd.sock".into(),
        worker_url: "https://mcpfs.example.com".into(),
        user_id: None,
        started_at: String::new(),
        log_path: String::new(),
    };
    assert!(matches_daemon_command(
        "/Users/Jane Doe/bin/mcpfs daemon --foreground --mountpoint /Users/Jane Doe/mcpfs --refresh-secs 5",
        &spaced_rec
    ));
    assert!(matches_daemon_command(
        "/usr/local/bin/mcpfs daemon --foreground --mountpoint=/Users/Jane Doe/mcpfs",
        &spaced_rec
    ));
    let prefix_rec = DaemonRecord {
        mount_point: "/Users/Jane".into(),
        ..spaced_rec.clone()
    };
    assert!(
        !matches_daemon_command(
            "/usr/local/bin/mcpfs daemon --foreground --mountpoint /Users/Jane Doe/mcpfs --refresh-secs 5",
            &prefix_rec
        ),
        "prefix path must not match longer spaced mountpoint"
    );
    assert!(
        !matches_daemon_command(
            "grep mcpfs daemon --mountpoint /Users/Jane Doe/mcpfs",
            &spaced_rec
        ),
        "recycled PID running grep must not match daemon"
    );
    assert!(
        !matches_daemon_command(
            "/usr/bin/python3 /tmp/mcpfs daemon --mountpoint /Users/Jane Doe/mcpfs",
            &spaced_rec
        ),
        "recycled PID running python3 with mcpfs arg must not match daemon"
    );

    // 3. Extended credential redaction for daemon logs & errors.
    let raw = "err Cf-Access-Jwt-Assertion: eyJsecret.jwt.tok url=https://x:pass@h.test/a?token=tok123&access_token=acc456&claim_token=clm789 Bearer b999 art_v2_secret1234567890";
    let safe = redact_url_credentials(raw);
    for leaked in [
        "eyJsecret.jwt.tok",
        "pass",
        "tok123",
        "acc456",
        "clm789",
        "b999",
        "art_v2_secret1234567890",
    ] {
        assert!(
            !safe.contains(leaked),
            "credential {leaked:?} leaked after redaction: {safe}"
        );
    }
}

#[tokio::test]
async fn round3_corrupt_cache_repo_and_interrupted_rebase_recovery() {
    let tmp = TempDir::new().unwrap();
    let remote = tmp.path().join("servers-remote.git");
    init_bare_repo(&remote);
    let seed_wt = tmp.path().join("seed-v1");
    assert!(
        Command::new("git")
            .args(["clone", &remote.to_string_lossy(), &seed_wt.to_string_lossy()])
            .status()
            .unwrap()
            .success()
    );
    let _ = Command::new("git")
        .current_dir(&seed_wt)
        .args(["config", "user.email", "t@local"])
        .status();
    let _ = Command::new("git")
        .current_dir(&seed_wt)
        .args(["config", "user.name", "t"])
        .status();
    std::fs::write(seed_wt.join("client.ts"), "export const V = 1;\n").unwrap();
    assert!(
        Command::new("git")
            .current_dir(&seed_wt)
            .args(["add", "-A"])
            .status()
            .unwrap()
            .success()
    );
    assert!(
        Command::new("git")
            .current_dir(&seed_wt)
            .args(["commit", "-m", "v1"])
            .status()
            .unwrap()
            .success()
    );
    assert!(
        Command::new("git")
            .current_dir(&seed_wt)
            .args(["push", "origin", "HEAD:main"])
            .status()
            .unwrap()
            .success()
    );

    // 1. Partial/corrupt cache dir WITH existing origin config and NO HEAD file must rebuild cleanly!
    let cache1 = tmp.path().join("cache-no-head.git");
    std::fs::create_dir_all(&cache1).unwrap();
    std::fs::write(
        cache1.join("config"),
        "[core]\n\tbare = true\n[remote \"origin\"]\n\turl = https://broken.invalid/repo.git\n",
    )
    .unwrap();
    let repo1 = ReadOnlyGitRepo::open(ReadOnlyRepoSpec {
        remote: remote.to_string_lossy().to_string(),
        token: String::new(),
        branch: "main".into(),
        cache_dir: cache1.clone(),
    })
    .await
    .unwrap();
    assert!(repo1.snapshot().files.contains_key("client.ts"));

    // 2. Corrupt refs/heads/main + stale HEAD.lock during open must self-heal!
    let cache2 = tmp.path().join("cache-bad-ref.git");
    let _seed = ReadOnlyGitRepo::open(ReadOnlyRepoSpec {
        remote: remote.to_string_lossy().to_string(),
        token: String::new(),
        branch: "main".into(),
        cache_dir: cache2.clone(),
    })
    .await
    .unwrap();
    std::fs::write(cache2.join("refs/heads/main"), "not-a-valid-sha\n").unwrap();
    std::fs::write(cache2.join("HEAD.lock"), "stale").unwrap();
    let repo2 = ReadOnlyGitRepo::open(ReadOnlyRepoSpec {
        remote: remote.to_string_lossy().to_string(),
        token: String::new(),
        branch: "main".into(),
        cache_dir: cache2.clone(),
    })
    .await
    .unwrap();
    assert!(repo2.snapshot().files.contains_key("client.ts"));

    // 3. Runtime cache corruption between fetches: fetch() MUST detect corruption, rebuild, and load v2!
    let work = tmp.path().join("push-v2");
    let clone_ok = Command::new("git")
        .args(["clone", &remote.to_string_lossy(), &work.to_string_lossy()])
        .status()
        .unwrap();
    assert!(clone_ok.success());
    let _ = Command::new("git")
        .current_dir(&work)
        .args(["config", "user.email", "t@local"])
        .status();
    let _ = Command::new("git")
        .current_dir(&work)
        .args(["config", "user.name", "t"])
        .status();
    std::fs::write(work.join("client.ts"), "export const V = 2;\n").unwrap();
    assert!(
        Command::new("git")
            .current_dir(&work)
            .args(["add", "-A"])
            .status()
            .unwrap()
            .success()
    );
    assert!(
        Command::new("git")
            .current_dir(&work)
            .args(["commit", "-m", "v2"])
            .status()
            .unwrap()
            .success()
    );
    assert!(
        Command::new("git")
            .current_dir(&work)
            .args(["push", "origin", "main"])
            .status()
            .unwrap()
            .success()
    );

    // Corrupt live cache2's HEAD and config so git fetch fails with "not a git repository".
    std::fs::write(cache2.join("HEAD"), "corrupted-head-bytes\n").unwrap();
    std::fs::write(cache2.join("config"), "<<<invalid git config>>>").unwrap();
    repo2.fetch().await.unwrap();
    let entry = repo2.snapshot().files.get("client.ts").unwrap().clone();
    let blob = repo2.read_blob(&entry.oid).await.unwrap();
    assert_eq!(blob, b"export const V = 2;\n");

    // 4. WritableGitRepo recovers cleanly when a prior crash left `.git/rebase-merge`.
    let skills_bare = tmp.path().join("skills-rebase.git");
    init_bare_repo(&skills_bare);
    let wt = tmp.path().join("wt-rebase");
    let w1 = WritableGitRepo::open(WritableRepoSpec {
        label: "skills".into(),
        remote: skills_bare.to_string_lossy().to_string(),
        token: String::new(),
        branch: "main".into(),
        dir: wt.clone(),
        debounce: Duration::from_secs(60),
    })
    .await
    .unwrap();
    std::fs::write(wt.join("a.txt"), "v1\n").unwrap();
    w1.mark_dirty();
    w1.close().await.unwrap();

    // Simulate leftover rebase-merge directory.
    std::fs::create_dir_all(wt.join(".git/rebase-merge")).unwrap();
    let w2 = WritableGitRepo::open(WritableRepoSpec {
        label: "skills".into(),
        remote: skills_bare.to_string_lossy().to_string(),
        token: String::new(),
        branch: "main".into(),
        dir: wt.clone(),
        debounce: Duration::from_secs(60),
    })
    .await
    .unwrap();
    std::fs::write(wt.join("b.txt"), "after-rebase-recovery\n").unwrap();
    w2.mark_dirty();
    w2.close().await.unwrap();
    let out = run_git(Some(&skills_bare), &["show", "refs/heads/main:b.txt"])
        .await
        .unwrap();
    assert_eq!(out, b"after-rebase-recovery\n");
}

#[test]
fn round3_cloudflared_origin_validation_and_missing_binary_handling() {
    use mcpfs::client::{
        CloudflaredBinary, fetch_cloudflared_access_token_with_bin, run_cloudflared_login_with_bin,
    };
    use mcpfs::secrets_input::mcp_origin_from_url;

    // 1. Strict scheme validation & credential redaction in mcp_origin_from_url.
    assert_eq!(
        mcp_origin_from_url("https://mcp.example.com:8443/v1/mcp?token=secret").unwrap(),
        "https://mcp.example.com:8443"
    );
    assert!(mcp_origin_from_url("ftp://evil.example/mcp").is_err());
    assert!(mcp_origin_from_url("file:///etc/passwd").is_err());
    assert!(mcp_origin_from_url("javascript:alert(1)").is_err());
    let bad_cred_err = mcp_origin_from_url("ftp://user:supersecret@evil.example/mcp")
        .unwrap_err()
        .to_string();
    assert!(
        !bad_cred_err.contains("supersecret"),
        "origin validation error leaked password: {bad_cred_err}"
    );

    // 2. Rejects flag-like or non-http origins before invoking cloudflared.
    assert!(
        fetch_cloudflared_access_token_with_bin(CloudflaredBinary("cloudflared"), "--evil-flag")
            .is_err()
    );
    assert!(
        run_cloudflared_login_with_bin(CloudflaredBinary("cloudflared"), "ftp://bad.example")
            .is_err()
    );

    // 3. Missing cloudflared binary yields actionable guidance.
    let missing_err = fetch_cloudflared_access_token_with_bin(
        CloudflaredBinary("/nonexistent/cloudflared-missing-bin"),
        "https://app.example.com/mcp",
    )
    .unwrap_err()
    .to_string();
    assert!(
        missing_err.contains("not found in PATH") && missing_err.contains("Service Token"),
        "expected actionable missing-binary error, got: {missing_err}"
    );
    let missing_login_err = run_cloudflared_login_with_bin(
        CloudflaredBinary("/nonexistent/cloudflared-missing-bin"),
        "https://app.example.com/mcp",
    )
    .unwrap_err()
    .to_string();
    assert!(missing_login_err.contains("not found in PATH"));

    // 4. Subprocess failure redacts stderr tokens; empty stdout fails cleanly; valid stdout succeeds.
    let tmp = TempDir::new().unwrap();
    let fail_script = tmp.path().join("cf-fail.sh");
    std::fs::write(
        &fail_script,
        "#!/bin/sh\necho 'failed auth Bearer secret_cf_tok_123456' >&2\nexit 1\n",
    )
    .unwrap();
    std::fs::set_permissions(&fail_script, std::fs::Permissions::from_mode(0o755)).unwrap();
    let err_msg = fetch_cloudflared_access_token_with_bin(
        CloudflaredBinary(fail_script.to_str().unwrap()),
        "https://app.example.com",
    )
    .unwrap_err()
    .to_string();
    assert!(
        !err_msg.contains("secret_cf_tok_123456"),
        "cloudflared stderr token leaked: {err_msg}"
    );

    let empty_script = tmp.path().join("cf-empty.sh");
    std::fs::write(&empty_script, "#!/bin/sh\nprintf '   \\n'\n").unwrap();
    std::fs::set_permissions(&empty_script, std::fs::Permissions::from_mode(0o755)).unwrap();
    assert!(
        fetch_cloudflared_access_token_with_bin(
            CloudflaredBinary(empty_script.to_str().unwrap()),
            "https://app.example.com"
        )
        .is_err()
    );

    let ok_script = tmp.path().join("cf-ok.sh");
    std::fs::write(&ok_script, "#!/bin/sh\necho 'eyJvalid.cf.jwt'\n").unwrap();
    std::fs::set_permissions(&ok_script, std::fs::Permissions::from_mode(0o755)).unwrap();
    let tok = fetch_cloudflared_access_token_with_bin(
        CloudflaredBinary(ok_script.to_str().unwrap()),
        "https://app.example.com/path",
    )
    .unwrap();
    assert_eq!(tok, "eyJvalid.cf.jwt");
}

#[tokio::test]
async fn single_instance_daemon_lock_refuses_duplicate_and_instructs_how_to_stop() {
    use mcpfs::config::{
        DaemonInstanceLock, daemon_instance_lock_path, format_daemon_already_running_message,
    };
    use mcpfs::daemon::{DaemonOptions, run_daemon};

    let tmp = tempfile::tempdir().unwrap();
    let sock = tmp.path().join("mcpfsd.sock");
    let mount = tmp.path().join("mnt");
    std::fs::create_dir_all(&mount).unwrap();

    let lock_path = daemon_instance_lock_path(&sock);
    assert_eq!(lock_path, tmp.path().join("mcpfsd.instance.lock"));
    assert!(DaemonInstanceLock::probe_locked_at(&lock_path).unwrap().is_none());

    // First daemon acquires the singleton runtime lock.
    let guard = DaemonInstanceLock::try_acquire_at(&lock_path, &mount)
        .unwrap()
        .expect("first lock must succeed");

    // Second acquire fails with holder metadata (PID + mountpoint) and clear stop instructions.
    let holder = DaemonInstanceLock::try_acquire_at(&lock_path, &mount)
        .unwrap()
        .expect_err("second lock must be rejected while first is held");
    let holder = holder.expect("holder metadata must be recorded");
    assert_eq!(holder.pid, std::process::id());
    assert_eq!(
        holder.mount_point.as_deref(),
        Some(mount.to_string_lossy().as_ref())
    );
    let msg = format_daemon_already_running_message(Some(&holder));
    assert!(msg.contains("already running"), "msg={msg}");
    assert!(msg.contains("mcpfs stop"), "msg={msg}");
    assert!(msg.contains("mcpfs restart"), "msg={msg}");
    assert!(msg.contains(&format!("kill {}", holder.pid)), "msg={msg}");

    // `run_daemon` itself MUST refuse immediately with stop instructions before touching network/NFS!
    let err = run_daemon(DaemonOptions {
        worker_url: Some("http://127.0.0.1:1".to_string()),
        user_id: Some("alice".to_string()),
        mount_point: mount.clone(),
        mode: mcpfs::config::MountMode::Managed,
        socket_path: Some(sock.clone()),
        cache_dir: Some(tmp.path().join("cache")),
        worktrees_dir: Some(tmp.path().join("worktrees")),
        refresh_interval: Duration::from_secs(5),
        debounce: Duration::from_millis(50),
        ready_fd: None,
        log_path: None,
    })
    .await
    .expect_err("second run_daemon must refuse while lock is held");
    let err_str = err.to_string();
    assert!(err_str.contains("already running"), "err={err_str}");
    assert!(err_str.contains("mcpfs stop"), "err={err_str}");
    assert!(err_str.contains(&format!("kill {}", holder.pid)), "err={err_str}");

    // Once the first daemon exits (Drop), the lock is cleanly available again.
    drop(guard);
    assert!(DaemonInstanceLock::probe_locked_at(&lock_path).unwrap().is_none());
    let _reacquired = DaemonInstanceLock::try_acquire_at(&lock_path, &mount)
        .unwrap()
        .expect("lock must be re-acquirable after drop");
}

#[test]
fn cli_config_accepts_server_alias_in_config_json() {
    let raw = r#"{"server":"https://mcpfs.lostera.me.cloudflare.dev"}"#;
    let parsed: mcpfs::config::CliConfig = serde_json::from_str(raw).expect("parse server alias");
    assert_eq!(parsed.worker_url, "https://mcpfs.lostera.me.cloudflare.dev");
}

#[test]
fn launch_agent_plist_sets_working_directory_to_root() {
    let plist = mcpfs::config::render_launch_agent_plist(
        std::path::Path::new("/usr/local/bin/mcpfs"),
        std::path::Path::new("/Users/Shared/mcpfs"),
        std::path::Path::new("/tmp/mcpfsd.log"),
    );
    assert!(
        plist.contains("<key>WorkingDirectory</key>
  <string>/</string>"),
        "plist missing WorkingDirectory=/: {plist}"
    );
}

#[tokio::test]
async fn readonly_servers_cache_avoids_promisor_self_heals_partial_config_and_handles_missing_cwd() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let remote_bare = tmp.path().join("remote.git");
    let seed = tmp.path().join("seed");
    let cache = tmp.path().join("servers.git");

    // Seed a real local bare remote with one commit.
    let status = std::process::Command::new("git")
        .args(["init", "--bare", "-b", "main"])
        .arg(&remote_bare)
        .status()
        .expect("git init bare");
    assert!(status.success());

    let status = std::process::Command::new("git")
        .args(["clone"])
        .arg(&remote_bare)
        .arg(&seed)
        .status()
        .expect("git clone");
    assert!(status.success());
    std::fs::write(seed.join("index.ts"), "export const ok = true;
").unwrap();
    for args in [
        vec!["config", "user.name", "test"],
        vec!["config", "user.email", "test@local"],
        vec!["add", "."],
        vec!["commit", "-m", "initial"],
        vec!["push", "origin", "HEAD:main"],
    ] {
        let st = std::process::Command::new("git")
            .current_dir(&seed)
            .args(&args)
            .status()
            .expect("git seed step");
        assert!(st.success(), "git {args:?} failed");
    }

    let remote_url = format!("file://{}", remote_bare.display());
    let ro = mcpfs::gitrepo::ReadOnlyGitRepo::open(mcpfs::gitrepo::ReadOnlyRepoSpec {
        remote: remote_url.clone(),
        token: String::new(),
        branch: "main".to_string(),
        cache_dir: cache.clone(),
    })
    .await
    .expect("open readonly repo");

    // 1) Fresh servers.git must NOT enable promisor/partialclonefilter.
    let cfg_text = std::fs::read_to_string(cache.join("config")).expect("read cache config");
    assert!(!cfg_text.contains("promisor"), "unexpected promisor in {cfg_text}");
    assert!(
        !cfg_text.contains("partialclonefilter"),
        "unexpected partialclonefilter in {cfg_text}"
    );
    let snap = ro.snapshot();
    assert!(snap.files.contains_key("index.ts"));
    drop(ro);

    // 2) Inject stale promisor keys simulating a pre-fix mac_studio cache; reopen must self-heal.
    for args in [
        ["--git-dir", cache.to_str().unwrap(), "config", "remote.origin.promisor", "true"],
        [
            "--git-dir",
            cache.to_str().unwrap(),
            "config",
            "remote.origin.partialclonefilter",
            "blob:none",
        ],
    ] {
        let st = std::process::Command::new("git")
            .args(args)
            .status()
            .expect("inject promisor");
        assert!(st.success());
    }

    let healed = mcpfs::gitrepo::ReadOnlyGitRepo::open(mcpfs::gitrepo::ReadOnlyRepoSpec {
        remote: remote_url,
        token: String::new(),
        branch: "main".to_string(),
        cache_dir: cache.clone(),
    })
    .await
    .expect("reopen should self-heal promisor cache");
    let healed_cfg = std::fs::read_to_string(cache.join("config")).expect("read healed config");
    assert!(!healed_cfg.contains("promisor"), "promisor still set: {healed_cfg}");
    assert!(
        !healed_cfg.contains("partialclonefilter"),
        "partialclonefilter still set: {healed_cfg}"
    );
    let entry = healed.snapshot().files.get("index.ts").cloned().expect("index.ts present");
    let blob = healed.read_blob(&entry.oid).await.expect("read blob");
    assert_eq!(blob, b"export const ok = true;
");

    // 3) run_git with a deleted/missing dir falls back safely to "/" instead of ENOENT.
    let missing = tmp.path().join("deleted-cwd");
    let out = mcpfs::workspace::run_git(Some(&missing), &["--version"])
        .await
        .expect("run_git with missing cwd should fall back to /");
    assert!(String::from_utf8_lossy(&out).contains("git version"));
}

#[tokio::test]
async fn socket_events_streams_and_filters_upstream_events() {
    let tmp = TempDir::new().unwrap();
    let sock_path = tmp.path().join("events.sock");
    let hub = Arc::new(mcpfs::events::EventHub::new());
    let server = ControlSocketServer::start_with_events(
        sock_path.clone(),
        Arc::new(MockRpc),
        Arc::new(MockControl {
            refreshes: AtomicUsize::new(0),
        }),
        hub.clone(),
    )
    .await
    .expect("start socket server with events");

    let client = SocketClient::new(sock_path);
    let hub_pub = hub.clone();
    let pub_task = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(50)).await;
        // Should be filtered out (different server).
        hub_pub.publish(
            serde_json::json!({
                "type": "upstream.event",
                "topic": "upstream",
                "server": "github",
                "eventType": "push",
                "ts": "2026-04-20T00:00:00Z"
            })
            .to_string(),
        );
        // Should match server=clankmail&event=mail.received.
        hub_pub.publish(
            serde_json::json!({
                "type": "upstream.event",
                "topic": "upstream",
                "server": "clankmail",
                "eventType": "mail.received",
                "uri": "clankmail://mailbox/leo@clank.im",
                "ts": "2026-04-20T00:00:01Z"
            })
            .to_string(),
        );
    });

    let mut seen = Vec::new();
    client
        .watch_events("server=clankmail&event=mail.received", |line| {
            seen.push(line.to_string());
            Ok(false)
        })
        .await
        .expect("watch_events");
    pub_task.await.unwrap();
    drop(server);

    assert_eq!(seen.len(), 1);
    let parsed: serde_json::Value = serde_json::from_str(&seen[0]).unwrap();
    assert_eq!(parsed["server"], "clankmail");
    assert_eq!(parsed["eventType"], "mail.received");
    assert_eq!(parsed["uri"], "clankmail://mailbox/leo@clank.im");
}
