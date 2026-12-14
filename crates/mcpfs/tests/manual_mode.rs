use std::collections::{HashMap, HashSet};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use bytes::Bytes;
use http::{Request, Response, StatusCode};
use http_body_util::Full;
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use tempfile::TempDir;
use tokio::net::TcpListener;

use mcpfs::config::{CliConfig, MountMode};
use mcpfs::gitrepo::{GitFileEntry, ReadOnlyGitRepo, TreeSnapshot};
use mcpfs::manual::{
    ServersSnapshotPublisher, inspect_local_worktrees, migrate_legacy_worktrees_into_dir,
    remove_readonly_tree,
};
use mcpfs::workspace::{
    GitHomeSpec, GitWorkspace, GitWorkspaceSpec, PrePushHookOptions, PrePushRefUpdate, run_git,
    scan_pre_push_updates_with_options,
};

fn git_sync(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(dir)
        .args(args)
        .env("GIT_AUTHOR_NAME", "tester")
        .env("GIT_AUTHOR_EMAIL", "tester@example.com")
        .env("GIT_COMMITTER_NAME", "tester")
        .env("GIT_COMMITTER_EMAIL", "tester@example.com")
        .output()
        .expect("spawn git");
    assert!(
        out.status.success(),
        "git {:?} in {} failed: {}",
        args,
        dir.display(),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).to_string()
}

fn init_bare_with_seed(dir: &Path, files: &[(&str, &str)]) {
    fs::create_dir_all(dir).unwrap();
    git_sync(dir, &["init", "--bare", "-b", "main"]);

    let seed_tmp = TempDir::new().unwrap();
    git_sync(seed_tmp.path(), &["init", "-b", "main"]);
    for (rel, body) in files {
        let dest = seed_tmp.path().join(rel);
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(&dest, body).unwrap();
    }
    git_sync(seed_tmp.path(), &["add", "-A"]);
    git_sync(seed_tmp.path(), &["commit", "-m", "initial seed"]);
    git_sync(
        seed_tmp.path(),
        &["remote", "add", "origin", &dir.to_string_lossy()],
    );
    git_sync(seed_tmp.path(), &["push", "-u", "origin", "main"]);
}

fn make_servers_repo_snapshot(head: &str, files: &[(&str, &str, bool)]) -> ReadOnlyGitRepo {
    let mut map = HashMap::new();
    let mut blobs = HashMap::new();
    let mut active_oids = HashSet::new();
    let mut dirs: HashMap<String, Vec<String>> = HashMap::new();
    dirs.insert(String::new(), Vec::new());

    for (idx, (path, content, executable)) in files.iter().enumerate() {
        let oid = format!("{head:0>12}{idx:0>28}");
        let bytes = content.as_bytes().to_vec();
        map.insert(
            (*path).to_string(),
            GitFileEntry {
                path: (*path).to_string(),
                oid: oid.clone(),
                executable: *executable,
                size: bytes.len() as u64,
            },
        );
        blobs.insert(oid.clone(), bytes);
        active_oids.insert(oid);
    }

    ReadOnlyGitRepo::from_snapshot_for_test(
        TreeSnapshot {
            head: head.to_string(),
            loaded_at: SystemTime::now(),
            files: map,
            dirs,
            active_oids,
        },
        blobs,
    )
}

#[tokio::test]
async fn manual_home_repo_excludes_servers_and_workspace_swaps_snapshots_atomically_and_guards_pushes()
{
    let tmp = TempDir::new().unwrap();
    let bare_home = tmp.path().join("home.git");
    init_bare_with_seed(
        &bare_home,
        &[
            ("README.md", "# mcpfs home\n"),
            ("skills/deploy/SKILL.md", "# Deploy\n"),
        ],
    );

    let mount = tmp.path().join("mount");
    let snapshots_dir = tmp.path().join("servers-snapshots");

    let home = GitWorkspace::open_home(GitHomeSpec {
        remote: bare_home.to_string_lossy().to_string(),
        token: String::new(),
        expires_at: String::new(),
        default_branch: "main".to_string(),
        root_dir: mount.clone(),
        mcpfs_bin: Some(PathBuf::from(env!("CARGO_BIN_EXE_mcpfs"))),
    })
    .await
    .expect("open manual home repo");

    // 1. Existing skills are checked out directly under <mount>/skills/.
    assert_eq!(home.main_dir(), mount.as_path());
    assert!(mount.join("skills/deploy/SKILL.md").exists());

    // 2. Publish atomic read-only servers snapshot symlink (v1 -> v2 -> v3) and verify GC.
    let publisher = ServersSnapshotPublisher::new(mount.clone(), snapshots_dir.clone());
    let srv_v1 = make_servers_repo_snapshot(
        "1111111111111111111111111111111111111111",
        &[("github/index.ts", "export const v = 1;\n", false)],
    );
    let snap1 = publisher.publish(&srv_v1).await.expect("publish v1");
    assert_eq!(
        fs::read_to_string(mount.join("servers/github/index.ts")).unwrap(),
        "export const v = 1;\n"
    );
    let file_mode = fs::metadata(mount.join("servers/github/index.ts"))
        .unwrap()
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(file_mode, 0o444, "servers files must be read-only (0444)");
    let dir_mode = fs::metadata(snap1.join("github"))
        .unwrap()
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(dir_mode, 0o555, "servers dirs must be read-only (0555)");

    let srv_v2 = make_servers_repo_snapshot(
        "2222222222222222222222222222222222222222",
        &[("github/index.ts", "export const v = 2;\n", false)],
    );
    let snap2 = publisher.publish(&srv_v2).await.expect("publish v2");
    assert!(snap1.exists(), "previous snapshot kept during swap");
    assert!(snap2.exists());

    let srv_v3 = make_servers_repo_snapshot(
        "3333333333333333333333333333333333333333",
        &[("github/index.ts", "export const v = 3;\n", false)],
    );
    let snap3 = publisher.publish(&srv_v3).await.expect("publish v3");
    assert_eq!(
        fs::read_to_string(mount.join("servers/github/index.ts")).unwrap(),
        "export const v = 3;\n"
    );
    assert!(snap3.exists(), "current snapshot exists");
    assert!(snap2.exists(), "previous snapshot kept");
    assert!(!snap1.exists(), "v1 snapshot garbage-collected");

    // 3. Create a nested workspace directory under <mount>/workspace/demo/main.
    fs::create_dir_all(mount.join("workspace/demo/main")).unwrap();
    fs::write(mount.join("workspace/demo/main/app.ts"), "export {};\n").unwrap();

    // 4. git status in <mount> must ignore both `servers` and `workspace/`!
    let status = git_sync(&mount, &["status", "--porcelain"]);
    assert!(
        status.trim().is_empty(),
        "servers and workspace/ must be excluded via .git/info/exclude; got: {status}"
    );

    // 5. User edits a file; background fetch_remote() NEVER auto-commits or touches it.
    fs::write(mount.join("AGENTS.md"), "# Agent rules\n").unwrap();
    home.fetch_remote().await.expect("background fetch");
    let status_after_fetch = git_sync(&mount, &["status", "--porcelain"]);
    assert!(
        status_after_fetch.contains("AGENTS.md"),
        "manual home repo must never auto-commit uncommitted files"
    );

    // 6. Normal commit + push works cleanly.
    git_sync(&mount, &["add", "AGENTS.md"]);
    git_sync(&mount, &["commit", "-m", "add AGENTS.md"]);
    git_sync(&mount, &["push", "origin", "main"]);

    // 7. Force-adding a reserved path under `workspace/` is blocked by the home pre-push guard!
    let prev_sha = git_sync(&mount, &["rev-parse", "HEAD"]).trim().to_string();
    git_sync(&mount, &["add", "-f", "workspace/demo/main/app.ts"]);
    git_sync(&mount, &["commit", "-m", "oops committed workspace file"]);
    let bad_sha = git_sync(&mount, &["rev-parse", "HEAD"]).trim().to_string();

    let findings = scan_pre_push_updates_with_options(
        &mount,
        "origin",
        &[PrePushRefUpdate {
            local_ref: "refs/heads/main".to_string(),
            local_sha: bad_sha.clone(),
            remote_ref: "refs/heads/main".to_string(),
            remote_sha: prev_sha.clone(),
        }],
        PrePushHookOptions {
            block_reserved_home_paths: true,
        },
    )
    .await
    .expect("scan pre-push");
    assert!(
        findings.iter().any(|f| f.rule == "reserved-home-path"),
        "home pre-push guard must block committing workspace/ paths; got {findings:?}"
    );

    // And invoking the real installed pre-push hook blocks `git push` end-to-end!
    let push_out = Command::new("git")
        .current_dir(&mount)
        .args(["push", "origin", "main"])
        .output()
        .expect("run git push");
    assert!(
        !push_out.status.success(),
        "real git push must be blocked by installed --home pre-push hook"
    );
    let stderr = String::from_utf8_lossy(&push_out.stderr);
    assert!(
        stderr.contains("reserved-home-path"),
        "expected reserved-home-path in hook stderr, got: {stderr}"
    );

    // Clean up read-only snapshots before TempDir drop.
    remove_readonly_tree(&snapshots_dir).unwrap();
}

#[tokio::test]
async fn legacy_worktree_migration_repairs_sibling_worktrees_and_preserves_dirty_and_unpushed_work() {
    let tmp = TempDir::new().unwrap();
    let bare_ws = tmp.path().join("ws-demo.git");
    init_bare_with_seed(&bare_ws, &[("README.md", "hello\n")]);

    let legacy_root = tmp.path().join("legacy-workspaces");
    let ws = GitWorkspace::open(GitWorkspaceSpec {
        name: "demo".to_string(),
        remote: bare_ws.to_string_lossy().to_string(),
        token: String::new(),
        expires_at: String::new(),
        default_branch: "main".to_string(),
        container_dir: legacy_root.join("demo"),
        mcpfs_bin: Some(PathBuf::from(env!("CARGO_BIN_EXE_mcpfs"))),
    })
    .await
    .expect("open legacy workspace");

    // Create a sibling worktree `feat-1`, add an unpushed commit + uncommitted edit.
    let feat_dir = legacy_root.join("demo").join("feat-1");
    git_sync(
        ws.main_dir(),
        &[
            "worktree",
            "add",
            "-b",
            "feat-1",
            &feat_dir.to_string_lossy(),
        ],
    );
    fs::write(feat_dir.join("feature.txt"), "v1\n").unwrap();
    git_sync(&feat_dir, &["add", "feature.txt"]);
    git_sync(&feat_dir, &["commit", "-m", "unpushed feature commit"]);
    fs::write(feat_dir.join("wip.txt"), "uncommitted draft\n").unwrap();

    // Migrate into manual-mode mount `<mount>/workspace/`.
    let target_root = tmp.path().join("mount/workspace");
    let migrated = migrate_legacy_worktrees_into_dir(&legacy_root, &target_root)
        .await
        .expect("migrate legacy worktrees");
    assert_eq!(migrated, vec!["demo".to_string()]);

    let moved_main = target_root.join("demo/main");
    let moved_feat = target_root.join("demo/feat-1");
    assert!(moved_main.exists());
    assert!(moved_feat.exists());
    assert_eq!(
        fs::read_to_string(moved_feat.join("wip.txt")).unwrap(),
        "uncommitted draft\n"
    );

    // Git commands in both worktrees must work after `git worktree repair`.
    let wt_list = git_sync(&moved_main, &["worktree", "list"]);
    assert!(wt_list.contains("feat-1"));

    // inspect_local_worktrees must report dirty + unpushed commit on feat-1!
    let info = inspect_local_worktrees(&target_root.join("demo")).await;
    assert_eq!(info.len(), 2);
    let feat_info = info.iter().find(|i| i.branch == "feat-1").expect("feat-1 info");
    assert!(feat_info.dirty, "expected dirty=true on feat-1");
    assert!(
        feat_info.unpushed_commits >= 1,
        "expected unpushed_commits >= 1 on feat-1, got {}",
        feat_info.unpushed_commits
    );

    // Agent resolves a rebase onto updated main and pushes natively!
    fs::write(moved_main.join("other.txt"), "from main\n").unwrap();
    git_sync(&moved_main, &["add", "other.txt"]);
    git_sync(&moved_main, &["commit", "-m", "main progress"]);
    git_sync(&moved_main, &["push", "origin", "main"]);

    fs::remove_file(moved_feat.join("wip.txt")).unwrap();
    run_git(
        Some(&moved_feat),
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "rebase",
            "main",
        ],
    )
    .await
    .expect("rebase feat-1 onto main");
    run_git(Some(&moved_feat), &["push", "-u", "origin", "feat-1"])
        .await
        .expect("push feat-1");

    let info_after = inspect_local_worktrees(&target_root.join("demo")).await;
    let feat_clean = info_after
        .iter()
        .find(|i| i.branch == "feat-1")
        .expect("feat-1 after push");
    assert!(!feat_clean.dirty);
    assert_eq!(feat_clean.unpushed_commits, 0);
}

#[test]
fn cli_config_roundtrips_mount_mode_with_backwards_compatible_default() {
    // Legacy config.json without "mode" must deserialize cleanly as MountMode::Managed!
    let legacy_json = r#"{"workerUrl":"https://mcpfs.xyz","userId":"leo"}"#;
    let parsed: CliConfig = serde_json::from_str(legacy_json).unwrap();
    assert_eq!(parsed.mode, MountMode::Managed);

    // Managed mode omits "mode" for clean backwards compatibility.
    let reserialized = serde_json::to_string(&parsed).unwrap();
    assert!(!reserialized.contains("mode"));

    // Manual mode serializes explicitly as "mode":"manual".
    let mut manual_cfg = parsed.clone();
    manual_cfg.mode = MountMode::Manual;
    let manual_json = serde_json::to_string(&manual_cfg).unwrap();
    assert!(manual_json.contains(r#""mode":"manual""#));
    let roundtrip: CliConfig = serde_json::from_str(&manual_json).unwrap();
    assert_eq!(roundtrip.mode, MountMode::Manual);
}

#[tokio::test]
async fn cli_mode_and_workspace_create_ls_rm_guard_end_to_end() {
    let tmp = TempDir::new().unwrap();
    let xdg = tmp.path().join("xdg");
    let mount = tmp.path().join("mount");
    let sock = tmp.path().join("nonexistent.sock");
    let bare_root = tmp.path().join("bare-repos");
    fs::create_dir_all(&bare_root).unwrap();

    // Minimal mock mcpfs API server supporting GET/POST/DELETE /api/workspaces*.
    let workspaces: Arc<Mutex<Vec<(String, String)>>> = Arc::new(Mutex::new(Vec::new()));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base_url = format!("http://{addr}");

    let ws_state = workspaces.clone();
    let bare_root_srv = bare_root.clone();
    let server_task = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            let ws_state = ws_state.clone();
            let bare_root_srv = bare_root_srv.clone();
            tokio::spawn(async move {
                let io = TokioIo::new(stream);
                let _ = http1::Builder::new()
                    .serve_connection(
                        io,
                        service_fn(move |req: Request<Incoming>| {
                            let ws_state = ws_state.clone();
                            let bare_root_srv = bare_root_srv.clone();
                            async move {
                                let method = req.method().as_str().to_string();
                                let path = req.uri().path().to_string();
                                let (status, body) = if method == "GET" && path == "/api/workspaces" {
                                    let list = ws_state.lock().unwrap().clone();
                                    let items: Vec<_> = list
                                        .iter()
                                        .map(|(name, remote)| {
                                            serde_json::json!({
                                                "name": name,
                                                "repo": format!("u-leo-ws-{name}"),
                                                "remote": remote,
                                                "token": "",
                                                "expiresAt": "",
                                            })
                                        })
                                        .collect();
                                    (
                                        StatusCode::OK,
                                        serde_json::json!({ "workspaces": items }).to_string(),
                                    )
                                } else if method == "POST" && path.starts_with("/api/workspaces/") {
                                    let name = path.trim_start_matches("/api/workspaces/").to_string();
                                    let bare_dir = bare_root_srv.join(format!("{name}.git"));
                                    if !bare_dir.exists() {
                                        init_bare_with_seed(&bare_dir, &[("README.md", "seed\n")]);
                                    }
                                    let remote = bare_dir.to_string_lossy().to_string();
                                    {
                                        let mut guard = ws_state.lock().unwrap();
                                        if !guard.iter().any(|(n, _)| n == &name) {
                                            guard.push((name.clone(), remote.clone()));
                                        }
                                    }
                                    (
                                        StatusCode::CREATED,
                                        serde_json::json!({
                                            "name": name,
                                            "repo": format!("u-leo-ws-{name}"),
                                            "remote": remote,
                                            "token": "",
                                            "expiresAt": "",
                                        })
                                        .to_string(),
                                    )
                                } else if method == "DELETE" && path.starts_with("/api/workspaces/") {
                                    let name = path.trim_start_matches("/api/workspaces/").to_string();
                                    ws_state.lock().unwrap().retain(|(n, _)| n != &name);
                                    (StatusCode::OK, r#"{"deleted":true}"#.to_string())
                                } else {
                                    (StatusCode::NOT_FOUND, r#"{"error":"not found"}"#.to_string())
                                };
                                Ok::<_, std::convert::Infallible>(
                                    Response::builder()
                                        .status(status)
                                        .header("content-type", "application/json")
                                        .body(Full::new(Bytes::from(body)))
                                        .unwrap(),
                                )
                            }
                        }),
                    )
                    .await;
            });
        }
    });

    // Save initial managed config.
    let cfg_dir = xdg.join("mcpfs");
    fs::create_dir_all(&cfg_dir).unwrap();
    let cfg = CliConfig {
        worker_url: base_url.clone(),
        account_url: Some(base_url.clone()),
        user_id: Some("leo".to_string()),
        device_id: Some("dev_1".to_string()),
        device_name: Some("test-mac".to_string()),
        mount_point: Some(mount.to_string_lossy().to_string()),
        mode: MountMode::Managed,
    };
    fs::write(
        cfg_dir.join("config.json"),
        serde_json::to_string_pretty(&cfg).unwrap(),
    )
    .unwrap();

    let run_cli = |args: &[&str]| {
        let xdg = xdg.clone();
        let sock = sock.clone();
        let args: Vec<String> = args.iter().map(|s| (*s).to_string()).collect();
        async move {
            tokio::process::Command::new(env!("CARGO_BIN_EXE_mcpfs"))
                .args(&args)
                .env("XDG_CONFIG_HOME", &xdg)
                .env("MCPFS_TOKEN", "mcpfs_tok_test_manual_cli")
                .env("MCPFS_SOCKET", &sock)
                .output()
                .await
                .expect("spawn mcpfs")
        }
    };

    // 1. `mcpfs mode` reports managed, then `mcpfs mode manual` switches config to manual.
    let out = run_cli(&["mode"]).await;
    assert!(out.status.success(), "mode failed: {}", String::from_utf8_lossy(&out.stderr));
    assert!(String::from_utf8_lossy(&out.stdout).contains("managed"));

    let out = run_cli(&["mode", "manual"]).await;
    assert!(out.status.success(), "mode manual failed: {}", String::from_utf8_lossy(&out.stderr));
    let updated_cfg: CliConfig =
        serde_json::from_str(&fs::read_to_string(cfg_dir.join("config.json")).unwrap()).unwrap();
    assert_eq!(updated_cfg.mode, MountMode::Manual);

    // 2. `mcpfs workspace create demo` provisions remote + checks out <mount>/workspace/demo/main!
    let out = run_cli(&["workspace", "create", "demo"]).await;
    assert!(
        out.status.success(),
        "workspace create failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let main_dir = mount.join("workspace/demo/main");
    assert!(main_dir.join(".git").exists(), "expected real git repo at {}", main_dir.display());
    assert_eq!(fs::read_to_string(main_dir.join("README.md")).unwrap(), "seed\n");

    // 3. Make an unpushed commit + dirty file, then verify `workspace ls` reports both and `workspace rm` refuses!
    fs::write(main_dir.join("committed.txt"), "local commit\n").unwrap();
    git_sync(&main_dir, &["add", "committed.txt"]);
    git_sync(&main_dir, &["commit", "-m", "local unpushed commit"]);
    fs::write(main_dir.join("dirty.txt"), "wip\n").unwrap();

    let out = run_cli(&["workspace", "ls"]).await;
    assert!(out.status.success(), "workspace ls failed: {}", String::from_utf8_lossy(&out.stderr));
    let ls_stdout = String::from_utf8_lossy(&out.stdout);
    assert!(ls_stdout.contains("demo"), "expected demo in ls: {ls_stdout}");
    assert!(ls_stdout.contains("dirty"), "expected dirty in ls: {ls_stdout}");
    assert!(ls_stdout.contains("1 unpushed"), "expected 1 unpushed in ls: {ls_stdout}");

    let out = run_cli(&["workspace", "rm", "demo"]).await;
    assert!(!out.status.success(), "workspace rm must refuse with dirty/unpushed work");
    let rm_stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        rm_stderr.contains("unsaved local work") && rm_stderr.contains("--force"),
        "expected unsaved work refusal, got: {rm_stderr}"
    );
    assert!(main_dir.exists(), "refused workspace rm must preserve local files");

    // 4. `mcpfs workspace rm demo --force` deletes remotely and removes local directory cleanly!
    let out = run_cli(&["workspace", "rm", "demo", "--force"]).await;
    assert!(
        out.status.success(),
        "workspace rm --force failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(!mount.join("workspace/demo").exists());

    server_task.abort();
}
