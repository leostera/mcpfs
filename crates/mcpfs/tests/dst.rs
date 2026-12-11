//! Deterministic Simulation Tests (DST) using `tokio::time::pause()` and seeded PRNGs.
//! Tests debounce coalescing, concurrent workspace creation races, and secret-scan
//! rejection + recovery deterministically without real wall-clock sleeps.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use nfsserve::nfs::{sattr3, set_atime, set_gid3, set_mode3, set_mtime, set_size3, set_uid3};
use nfsserve::vfs::NFSFileSystem;
use rand::rngs::StdRng;
use rand::{Rng, SeedableRng};
use tempfile::TempDir;

use mcpfs::client::{WorkspaceBootstrap, WorkspaceProvisioner};
use mcpfs::fs::UnifiedVolumeFS;
use mcpfs::gitrepo::{
    ReadOnlyGitRepo, ReadOnlyRepoSpec, TreeSnapshot, WorkspaceRegistry, WritableGitRepo,
    WritableRepoSpec,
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

fn trunc_sattr() -> sattr3 {
    let mut attr = empty_sattr();
    attr.size = set_size3::size(0);
    attr
}

struct DelayedMockProvisioner {
    remotes_root: PathBuf,
    delay: Duration,
    calls_by_name: std::sync::Mutex<BTreeMap<String, usize>>,
    total_calls: AtomicUsize,
}

#[async_trait]
impl WorkspaceProvisioner for DelayedMockProvisioner {
    async fn create_workspace(&self, name: &str) -> anyhow::Result<WorkspaceBootstrap> {
        self.total_calls.fetch_add(1, Ordering::SeqCst);
        *self
            .calls_by_name
            .lock()
            .unwrap()
            .entry(name.to_string())
            .or_insert(0) += 1;

        // Virtual sleep under tokio::time::pause() exposes race windows deterministically!
        tokio::time::sleep(self.delay).await;

        let bare = self.remotes_root.join(format!("ws-{name}.git"));
        if !bare.exists() {
            init_bare_repo(&bare);
        }
        Ok(WorkspaceBootstrap {
            name: name.to_string(),
            repo: format!("u-dst-ws-{name}"),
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

#[tokio::test(start_paused = true)]
async fn dst_debounced_writes_coalesce_and_persist_final_state() {
    let tmp = TempDir::new().unwrap();
    let skills_bare = tmp.path().join("skills.git");
    init_bare_repo(&skills_bare);

    let debounce = Duration::from_secs(2);
    let skills_repo = WritableGitRepo::open(WritableRepoSpec {
        label: "skills".into(),
        remote: skills_bare.to_string_lossy().to_string(),
        token: String::new(),
        branch: "main".into(),
        dir: tmp.path().join("wt/skills"),
        debounce,
    })
    .await
    .unwrap();

    let servers_repo = Arc::new(ReadOnlyGitRepo::from_snapshot_for_test(
        TreeSnapshot::empty(),
        Default::default(),
    ));
    let ws_mgr = Arc::new(WorkspaceRegistry::new(
        tmp.path().join("wt/ws"),
        debounce,
        None,
    ));
    let vfs = UnifiedVolumeFS::new(servers_repo, skills_repo.clone(), ws_mgr);

    let skills_id = vfs.lookup(vfs.root_dir(), &b"skills"[..].into()).await.unwrap();
    let mut rng = StdRng::seed_from_u64(0x5eed_cafe_1234);
    let mut expected: BTreeMap<String, String> = BTreeMap::new();

    // Perform 24 bursty writes across 6 files with randomized virtual delays < debounce (200..700ms).
    for step in 0..24u32 {
        let slot = rng.random_range(0..6u32);
        let fname = format!("skill-{slot}.ts");
        let body = format!("// step {step}\nexport const v = {step};\n");
        let (fid, _) = vfs
            .create(skills_id, &fname.as_bytes().into(), trunc_sattr())
            .await
            .unwrap();
        vfs.write(fid, 0, body.as_bytes()).await.unwrap();
        expected.insert(fname, body);

        let gap_ms = rng.random_range(100..600u64);
        tokio::time::advance(Duration::from_millis(gap_ms)).await;
        tokio::task::yield_now().await;
    }

    // Advance virtual clock past debounce window and wait for background flush task to finish.
    tokio::time::advance(debounce + Duration::from_secs(1)).await;
    for _ in 0..20 {
        tokio::task::yield_now().await;
        if !skills_repo.head().is_empty() {
            break;
        }
        tokio::time::advance(Duration::from_millis(100)).await;
    }
    // Guarantee flush completion even if git subprocess took a few real ms on OS threadpool.
    skills_repo.flush_now().await.unwrap();

    // Verify commit coalescing: far fewer commits than the 24 writes!
    let commit_count_str = run_git_sync(&skills_bare, &["rev-list", "--count", "refs/heads/main"]);
    let commit_count: usize = commit_count_str.trim().parse().unwrap();
    assert!(
        (1..=4).contains(&commit_count),
        "expected debounced coalescing into 1..=4 commits, got {commit_count}"
    );

    // Verify every single file matches its final expected bytes in the pushed bare repo!
    for (fname, expected_body) in expected {
        let actual = run_git_sync(&skills_bare, &["show", &format!("refs/heads/main:{fname}")]);
        assert_eq!(actual, expected_body, "mismatch for {fname}");
    }
}

#[tokio::test(start_paused = true)]
async fn dst_concurrent_workspace_mkdir_storm_provisions_once_per_name() {
    let tmp = TempDir::new().unwrap();
    let skills_bare = tmp.path().join("skills.git");
    init_bare_repo(&skills_bare);

    let provisioner = Arc::new(DelayedMockProvisioner {
        remotes_root: tmp.path().join("remotes"),
        delay: Duration::from_millis(500),
        calls_by_name: std::sync::Mutex::new(BTreeMap::new()),
        total_calls: AtomicUsize::new(0),
    });

    let servers_repo = Arc::new(ReadOnlyGitRepo::from_snapshot_for_test(
        TreeSnapshot::empty(),
        Default::default(),
    ));
    let skills_repo = WritableGitRepo::open(WritableRepoSpec {
        label: "skills".into(),
        remote: skills_bare.to_string_lossy().to_string(),
        token: String::new(),
        branch: "main".into(),
        dir: tmp.path().join("wt/skills"),
        debounce: Duration::from_secs(1),
    })
    .await
    .unwrap();
    let ws_mgr = Arc::new(WorkspaceRegistry::new(
        tmp.path().join("wt/ws"),
        Duration::from_secs(1),
        Some(provisioner.clone()),
    ));

    let vfs = Arc::new(UnifiedVolumeFS::new(servers_repo, skills_repo, ws_mgr.clone()));
    let ws_root = vfs.lookup(vfs.root_dir(), &b"workspace"[..].into()).await.unwrap();

    let mut rng = StdRng::seed_from_u64(0xdead_beef_4242);
    let targets = ["alpha", "beta", "gamma", "delta"];
    let mut handles = Vec::new();

    // Spawn 24 racing tasks across 4 workspace names with seeded virtual jitter.
    for i in 0..24usize {
        let vfs_c = vfs.clone();
        let name = targets[i % targets.len()].to_string();
        let jitter_ms = rng.random_range(0..150u64);
        handles.push(tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(jitter_ms)).await;
            let (ws_id, _) = vfs_c.mkdir(ws_root, &name.as_bytes().into()).await.unwrap();
            let main_id = vfs_c.lookup(ws_id, &b"main"[..].into()).await.unwrap();
            let main_dir =
                PathBuf::from(String::from_utf8(vfs_c.readlink(main_id).await.unwrap().0).unwrap());
            let fname = format!("task-{i}.txt");
            tokio::fs::write(main_dir.join(fname), format!("ok-{i}\n"))
                .await
                .unwrap();
        }));
    }

    // Drive virtual clock so all delayed provisioners complete deterministically.
    for _ in 0..20 {
        tokio::time::advance(Duration::from_millis(100)).await;
        tokio::task::yield_now().await;
    }

    for h in handles {
        h.await.unwrap();
    }

    // Single-flight invariant: EXACTLY 1 provision call per unique workspace!
    assert_eq!(provisioner.total_calls.load(Ordering::SeqCst), targets.len());
    {
        let per_name = provisioner.calls_by_name.lock().unwrap();
        for name in targets {
            assert_eq!(
                per_name.get(name).copied(),
                Some(1),
                "workspace {name} provisioned != 1"
            );
        }
    }

    // Workspaces are Git-native (never auto-committed); verify all 6 files exist cleanly on disk
    // and push cleanly with real git commands.
    for name in targets {
        let ws = ws_mgr.get(name).unwrap();
        let main_dir = ws.main_dir();
        run_git_sync(main_dir, &["add", "-A"]);
        run_git_sync(
            main_dir,
            &["-c", "user.name=Test", "-c", "user.email=t@test", "commit", "-m", "storm"],
        );
        run_git_sync(main_dir, &["push", "-u", "origin", "main"]);
        let bare = tmp.path().join(format!("remotes/ws-{name}.git"));
        let files = run_git_sync(&bare, &["ls-tree", "-r", "--name-only", "refs/heads/main"]);
        let count = files.lines().count();
        assert_eq!(count, 6, "workspace {name} should hold all 6 task files");
    }
}

#[tokio::test(start_paused = true)]
async fn dst_secret_leak_blocks_auto_commit_until_remediated() {
    let tmp = TempDir::new().unwrap();
    let skills_bare = tmp.path().join("skills.git");
    init_bare_repo(&skills_bare);

    let debounce = Duration::from_secs(1);
    let skills_repo = WritableGitRepo::open(WritableRepoSpec {
        label: "skills".into(),
        remote: skills_bare.to_string_lossy().to_string(),
        token: String::new(),
        branch: "main".into(),
        dir: tmp.path().join("wt/skills"),
        debounce,
    })
    .await
    .unwrap();
    let servers_repo = Arc::new(ReadOnlyGitRepo::from_snapshot_for_test(
        TreeSnapshot::empty(),
        Default::default(),
    ));
    let ws_mgr = Arc::new(WorkspaceRegistry::new(
        tmp.path().join("wt/ws"),
        debounce,
        None,
    ));
    let vfs = UnifiedVolumeFS::new(servers_repo, skills_repo.clone(), ws_mgr);
    let skills_id = vfs.lookup(vfs.root_dir(), &b"skills"[..].into()).await.unwrap();

    // Agent accidentally writes an AWS key & Linear API key into a skill script.
    let (fid, _) = vfs
        .create(skills_id, &b"deploy.ts"[..].into(), empty_sattr())
        .await
        .unwrap();
    let bad = format!(
        "const aws = \"AKIA1234567890ABCDEF\";\nconst lin = \"lin_api_{}\";\n",
        "z".repeat(24)
    );
    vfs.write(fid, 0, bad.as_bytes()).await.unwrap();

    // Explicit flush simulates debouncer firing — must refuse commit!
    assert!(skills_repo.flush_now().await.is_err());
    assert_eq!(skills_repo.last_findings().len(), 2);
    assert!(skills_repo.head().is_empty());

    // Agent fixes the script to read from env instead of hardcoding secrets.
    let (fid2, _) = vfs
        .create(skills_id, &b"deploy.ts"[..].into(), trunc_sattr())
        .await
        .unwrap();
    vfs.write(fid2, 0, b"export const key = process.env.LINEAR_KEY;\n")
        .await
        .unwrap();

    skills_repo.flush_now().await.unwrap();
    assert!(skills_repo.last_findings().is_empty());
    assert!(!skills_repo.head().is_empty());
    let pushed = run_git_sync(&skills_bare, &["show", "refs/heads/main:deploy.ts"]);
    assert!(pushed.contains("process.env.LINEAR_KEY"));
}

struct FlakyOnceProvisioner {
    remotes_root: PathBuf,
    delay: Duration,
    attempts_by_name: std::sync::Mutex<BTreeMap<String, usize>>,
}

#[async_trait]
impl WorkspaceProvisioner for FlakyOnceProvisioner {
    async fn create_workspace(&self, name: &str) -> anyhow::Result<WorkspaceBootstrap> {
        let attempt = {
            let mut map = self.attempts_by_name.lock().unwrap();
            let entry = map.entry(name.to_string()).or_insert(0);
            *entry += 1;
            *entry
        };
        tokio::time::sleep(self.delay).await;
        if attempt == 1 {
            anyhow::bail!("transient upstream error for {name}");
        }
        let bare = self.remotes_root.join(format!("ws-{name}.git"));
        if !bare.exists() {
            init_bare_repo(&bare);
        }
        Ok(WorkspaceBootstrap {
            name: name.to_string(),
            repo: format!("u-dst-ws-{name}"),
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

#[tokio::test(start_paused = true)]
async fn dst_workspace_provision_transient_failure_and_retry_storm() {
    let tmp = TempDir::new().unwrap();
    let skills_bare = tmp.path().join("skills.git");
    init_bare_repo(&skills_bare);

    let provisioner = Arc::new(FlakyOnceProvisioner {
        remotes_root: tmp.path().join("remotes"),
        delay: Duration::from_millis(200),
        attempts_by_name: std::sync::Mutex::new(BTreeMap::new()),
    });
    let servers_repo = Arc::new(ReadOnlyGitRepo::from_snapshot_for_test(
        TreeSnapshot::empty(),
        Default::default(),
    ));
    let skills_repo = WritableGitRepo::open(WritableRepoSpec {
        label: "skills".into(),
        remote: skills_bare.to_string_lossy().to_string(),
        token: String::new(),
        branch: "main".into(),
        dir: tmp.path().join("wt/skills"),
        debounce: Duration::from_secs(1),
    })
    .await
    .unwrap();
    let ws_reg = Arc::new(WorkspaceRegistry::new(
        tmp.path().join("wt/ws"),
        Duration::from_secs(1),
        Some(provisioner.clone()),
    ));
    let vfs = Arc::new(UnifiedVolumeFS::new(servers_repo, skills_repo, ws_reg.clone()));
    let ws_root = vfs.lookup(vfs.root_dir(), &b"workspace"[..].into()).await.unwrap();

    // 12 concurrent tasks race on 2 workspaces; first attempt fails, retries must wake cleanly with zero deadlocks.
    let targets = ["phoenix", "nebula"];
    let mut handles = Vec::new();
    for i in 0..12usize {
        let vfs_c = vfs.clone();
        let name = targets[i % targets.len()].to_string();
        handles.push(tokio::spawn(async move {
            loop {
                match vfs_c.mkdir(ws_root, &name.as_bytes().into()).await {
                    Ok((ws_id, _)) => {
                        let main_id = vfs_c.lookup(ws_id, &b"main"[..].into()).await.unwrap();
                        let main_dir = PathBuf::from(
                            String::from_utf8(vfs_c.readlink(main_id).await.unwrap().0).unwrap(),
                        );
                        let fname = format!("item-{i}.txt");
                        tokio::fs::write(main_dir.join(fname), format!("ok-{i}\n"))
                            .await
                            .unwrap();
                        break;
                    }
                    Err(_) => {
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                }
            }
        }));
    }

    for _ in 0..40 {
        tokio::time::advance(Duration::from_millis(100)).await;
        tokio::task::yield_now().await;
    }
    for h in handles {
        h.await.unwrap();
    }

    let attempts = provisioner.attempts_by_name.lock().unwrap().clone();
    for name in targets {
        assert_eq!(
            attempts.get(name).copied(),
            Some(2),
            "expected exactly 1 failed + 1 succeeded attempt for {name}"
        );
        let ws = ws_reg.get(name).unwrap();
        let main_dir = ws.main_dir();
        run_git_sync(main_dir, &["add", "-A"]);
        run_git_sync(
            main_dir,
            &["-c", "user.name=Test", "-c", "user.email=t@test", "commit", "-m", "retry"],
        );
        run_git_sync(main_dir, &["push", "-u", "origin", "main"]);
        let bare = tmp.path().join(format!("remotes/ws-{name}.git"));
        let files = run_git_sync(&bare, &["ls-tree", "-r", "--name-only", "refs/heads/main"]);
        assert_eq!(files.lines().count(), 6);
    }
    ws_reg.close_all().await;
}

#[tokio::test(start_paused = true)]
async fn dst_interleaved_snapshot_swaps_partial_writes_and_shutdown_drain() {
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
        debounce: Duration::from_secs(5),
    })
    .await
    .unwrap();
    let ws_reg = Arc::new(WorkspaceRegistry::new(
        tmp.path().join("wt/ws"),
        Duration::from_secs(5),
        None,
    ));
    let vfs = UnifiedVolumeFS::new(servers_repo.clone(), skills_repo.clone(), ws_reg);
    let skills_id = vfs.lookup(vfs.root_dir(), &b"skills"[..].into()).await.unwrap();

    let (fid, _) = vfs
        .create(skills_id, &b"counter.txt"[..].into(), empty_sattr())
        .await
        .unwrap();
    vfs.write(fid, 0, b"hello world 0000\n").await.unwrap();

    // Interleave 3 server snapshot swaps with partial mid-file writes, truncates, and forced flushes.
    for ver in 1..=3u32 {
        let work = scratch.join(format!("srv-v{ver}"));
        run_git_sync(
            &scratch,
            &["clone", &servers_bare.to_string_lossy(), &work.to_string_lossy()],
        );
        run_git_sync(&work, &["config", "user.email", "dst@mcpfs.local"]);
        run_git_sync(&work, &["config", "user.name", "mcpfs-dst"]);
        std::fs::write(work.join("client.ts"), format!("export const V = {ver};\n")).unwrap();
        run_git_sync(&work, &["add", "-A"]);
        run_git_sync(&work, &["commit", "-m", &format!("v{ver}")]);
        run_git_sync(&work, &["push", "origin", "main"]);

        servers_repo.fetch().await.unwrap();
        let client_id = vfs.lookup(vfs.root_dir(), &b"client.ts"[..].into()).await.unwrap();
        let (bytes, _) = vfs.read(client_id, 0, 1024).await.unwrap();
        assert_eq!(String::from_utf8_lossy(&bytes), format!("export const V = {ver};\n"));

        // Partial overwrite in the middle of skills/counter.txt
        vfs.write(fid, 12, format!("{ver:04}").as_bytes()).await.unwrap();
        if ver == 2 {
            skills_repo.flush_now().await.unwrap();
        }
        tokio::time::advance(Duration::from_millis(400)).await;
    }

    // Truncate via setattr and drain cleanly on shutdown close().
    let mut trunc_attr = empty_sattr();
    trunc_attr.size = set_size3::size(16);
    vfs.setattr(fid, trunc_attr).await.unwrap();
    skills_repo.close().await.unwrap();

    let pushed = run_git_sync(&skills_bare, &["show", "refs/heads/main:counter.txt"]);
    assert_eq!(pushed, "hello world 0003");
}

#[tokio::test(start_paused = true)]
async fn dst_concurrent_workspace_ensure_and_remove_never_resurrect_or_race() {
    let tmp = TempDir::new().unwrap();
    let provisioner = Arc::new(DelayedMockProvisioner {
        remotes_root: tmp.path().join("remotes"),
        delay: Duration::from_millis(250),
        calls_by_name: std::sync::Mutex::new(BTreeMap::new()),
        total_calls: AtomicUsize::new(0),
    });
    let ws_reg = Arc::new(WorkspaceRegistry::new(
        tmp.path().join("wt/ws"),
        Duration::from_secs(1),
        Some(provisioner.clone()),
    ));

    // Spawn concurrent ensure + remove on the SAME workspace "demo":
    // remove MUST wait for the in-flight provision to complete, then delete it cleanly
    // so "demo" is absent (zero zombie resurrection, zero concurrent directory race).
    let r1 = ws_reg.clone();
    let ensure_task = tokio::spawn(async move { r1.ensure_workspace("demo").await.unwrap() });
    tokio::task::yield_now().await;

    let r2 = ws_reg.clone();
    let remove_task = tokio::spawn(async move { r2.remove_workspace("demo").await.unwrap() });

    for _ in 0..20 {
        tokio::time::advance(Duration::from_millis(50)).await;
        tokio::task::yield_now().await;
    }

    ensure_task.await.unwrap();
    remove_task.await.unwrap();

    // After remove completes, workspace must be cleanly gone (not resurrected!)
    assert!(
        ws_reg.get("demo").is_none(),
        "removed workspace must not be resurrected by racing in-flight provision"
    );
    assert_eq!(provisioner.total_calls.load(Ordering::SeqCst), 1);

    // Subsequent ensure cleanly re-provisions a fresh workspace.
    let r3 = ws_reg.clone();
    let reprov = tokio::spawn(async move { r3.ensure_workspace("demo").await.unwrap() });
    for _ in 0..15 {
        tokio::time::advance(Duration::from_millis(50)).await;
        tokio::task::yield_now().await;
    }
    let repo = reprov.await.unwrap();
    assert!(ws_reg.get("demo").is_some());
    assert!(repo.main_dir().exists());
    assert_eq!(provisioner.total_calls.load(Ordering::SeqCst), 2);
}

struct DelayedDeleteProvisioner {
    remotes_root: PathBuf,
    delete_delay: Duration,
}

#[async_trait]
impl WorkspaceProvisioner for DelayedDeleteProvisioner {
    async fn create_workspace(&self, name: &str) -> anyhow::Result<WorkspaceBootstrap> {
        let bare = self.remotes_root.join(format!("ws-{name}.git"));
        if !bare.exists() {
            init_bare_repo(&bare);
        }
        Ok(WorkspaceBootstrap {
            name: name.to_string(),
            repo: format!("u-dst-ws-{name}"),
            remote: bare.to_string_lossy().to_string(),
            token: String::new(),
            expires_at: "2099-01-01T00:00:00Z".into(),
            created_at: None,
            created: Some(true),
        })
    }

    async fn delete_workspace(&self, _name: &str) -> anyhow::Result<()> {
        tokio::time::sleep(self.delete_delay).await;
        Ok(())
    }
}

#[tokio::test(start_paused = true)]
async fn dst_bootstrap_sync_vs_concurrent_workspace_remove_never_resurrects() {
    let tmp = TempDir::new().unwrap();
    let remotes_root = tmp.path().join("remotes");
    let demo_bare = remotes_root.join("ws-demo.git");
    init_bare_repo(&demo_bare);

    let provisioner = Arc::new(DelayedDeleteProvisioner {
        remotes_root,
        delete_delay: Duration::from_millis(300),
    });
    let ws_reg = Arc::new(WorkspaceRegistry::new(
        tmp.path().join("wt/ws"),
        Duration::from_secs(1),
        Some(provisioner),
    ));

    let stale_bootstrap = vec![WorkspaceBootstrap {
        name: "demo".into(),
        repo: "u-dst-ws-demo".into(),
        remote: demo_bare.to_string_lossy().to_string(),
        token: String::new(),
        expires_at: "2099-01-01T00:00:00Z".into(),
        created_at: None,
        created: Some(false),
    }];

    // Initial bootstrap mounts "demo".
    ws_reg.sync_from_bootstrap(&stale_bootstrap).await.unwrap();
    assert!(ws_reg.get("demo").is_some());

    // Start removing "demo" (holds `removing` across a 300ms virtual sleep).
    let reg_rm = ws_reg.clone();
    let remove_task = tokio::spawn(async move { reg_rm.remove_workspace("demo").await.unwrap() });
    tokio::task::yield_now().await;

    // While removal is in flight, a stale bootstrap snapshot arrives still listing "demo".
    ws_reg.sync_from_bootstrap(&stale_bootstrap).await.unwrap();
    assert!(
        ws_reg.get("demo").is_none(),
        "stale bootstrap must never resurrect a workspace while removal is in flight"
    );

    for _ in 0..10 {
        tokio::time::advance(Duration::from_millis(50)).await;
        tokio::task::yield_now().await;
    }
    remove_task.await.unwrap();
    assert!(ws_reg.get("demo").is_none());
}

#[tokio::test(start_paused = true)]
async fn dst_background_pull_never_clobbers_dirty_writes_and_recovers_stale_lock() {
    let tmp = TempDir::new().unwrap();
    let skills_bare = tmp.path().join("skills.git");
    init_bare_repo(&skills_bare);
    let wt_dir = tmp.path().join("wt/skills");

    let repo = WritableGitRepo::open(WritableRepoSpec {
        label: "skills".into(),
        remote: skills_bare.to_string_lossy().to_string(),
        token: String::new(),
        branch: "main".into(),
        dir: wt_dir.clone(),
        debounce: Duration::from_secs(10),
    })
    .await
    .unwrap();

    // Commit an initial file and push it.
    std::fs::write(wt_dir.join("note.txt"), "v1\n").unwrap();
    repo.mark_dirty();
    repo.flush_now().await.unwrap();

    // Another machine pushes v2 to the remote.
    let peer = tmp.path().join("peer");
    run_git_sync(
        tmp.path(),
        &[
            "clone",
            &skills_bare.to_string_lossy(),
            &peer.to_string_lossy(),
        ],
    );
    run_git_sync(&peer, &["config", "user.email", "peer@local"]);
    run_git_sync(&peer, &["config", "user.name", "peer"]);
    std::fs::write(peer.join("remote.txt"), "from-peer\n").unwrap();
    run_git_sync(&peer, &["add", "-A"]);
    run_git_sync(&peer, &["commit", "-m", "peer update"]);
    run_git_sync(&peer, &["push", "origin", "main"]);

    // Local dirty write arrives before pull_if_clean: pull MUST preserve local edits.
    std::fs::write(wt_dir.join("note.txt"), "local-unflushed\n").unwrap();
    repo.mark_dirty();
    repo.pull_if_clean().await.unwrap();
    assert_eq!(
        std::fs::read_to_string(wt_dir.join("note.txt")).unwrap(),
        "local-unflushed\n"
    );

    // Flush merges/rebases cleanly with remote peer commit and pushes both files.
    repo.close().await.unwrap();
    assert_eq!(
        run_git_sync(&skills_bare, &["show", "refs/heads/main:note.txt"]),
        "local-unflushed\n"
    );
    assert_eq!(
        run_git_sync(&skills_bare, &["show", "refs/heads/main:remote.txt"]),
        "from-peer\n"
    );

    // Simulate a prior SIGKILL leaving a stale `.git/index.lock`; reopen must recover cleanly.
    std::fs::write(wt_dir.join(".git/index.lock"), "stale lock").unwrap();
    let reopened = WritableGitRepo::open(WritableRepoSpec {
        label: "skills".into(),
        remote: skills_bare.to_string_lossy().to_string(),
        token: String::new(),
        branch: "main".into(),
        dir: wt_dir.clone(),
        debounce: Duration::from_secs(10),
    })
    .await
    .unwrap();
    assert!(!wt_dir.join(".git/index.lock").exists());
    std::fs::write(wt_dir.join("after-crash.txt"), "recovered\n").unwrap();
    reopened.mark_dirty();
    reopened.close().await.unwrap();
    assert_eq!(
        run_git_sync(&skills_bare, &["show", "refs/heads/main:after-crash.txt"]),
        "recovered\n"
    );
}

#[tokio::test(start_paused = true)]
async fn dst_concurrent_vfs_truncate_rename_unlink_readdir_and_flush() {
    let tmp = TempDir::new().unwrap();
    let skills_bare = tmp.path().join("skills.git");
    init_bare_repo(&skills_bare);

    let servers_repo = Arc::new(ReadOnlyGitRepo::from_snapshot_for_test(
        TreeSnapshot::empty(),
        Default::default(),
    ));
    let skills_repo = WritableGitRepo::open(WritableRepoSpec {
        label: "skills".into(),
        remote: skills_bare.to_string_lossy().to_string(),
        token: String::new(),
        branch: "main".into(),
        dir: tmp.path().join("wt/skills"),
        debounce: Duration::from_millis(500),
    })
    .await
    .unwrap();
    let ws_reg = Arc::new(WorkspaceRegistry::new(
        tmp.path().join("wt/ws"),
        Duration::from_millis(500),
        None,
    ));
    let vfs = Arc::new(UnifiedVolumeFS::new(
        servers_repo,
        skills_repo.clone(),
        ws_reg,
    ));
    let skills_id = vfs.lookup(vfs.root_dir(), &b"skills"[..].into()).await.unwrap();

    // Seed files f0..f5 and interleave writes, truncates, overwrite-renames, unlinks,
    // paginated readdir sweeps, and debounced flushes under deterministic paused time.
    let mut fids = Vec::new();
    for i in 0..6u32 {
        let name = format!("f{i}.txt");
        let (fid, _) = vfs
            .create(skills_id, &name.as_bytes()[..].into(), empty_sattr())
            .await
            .unwrap();
        vfs.write(fid, 0, format!("initial-content-{i}\n").as_bytes())
            .await
            .unwrap();
        fids.push(fid);
    }

    // Start a paginated readdir sweep (page size 2) while mutating the directory mid-sweep.
    let page1 = vfs.readdir(skills_id, 0, 2).await.unwrap();
    assert_eq!(page1.entries.len(), 2);
    let cursor1 = page1.entries[1].fileid;

    // Concurrently unlink f1 (the cursor!), overwrite-rename f2 -> f3, truncate f4, and advance debounce.
    vfs.remove(skills_id, &b"f1.txt"[..].into()).await.unwrap();
    vfs.rename(
        skills_id,
        &b"f2.txt"[..].into(),
        skills_id,
        &b"f3.txt"[..].into(),
    )
    .await
    .unwrap();
    // Evicted overwritten handle f3 (fids[3]) MUST now return NFS3ERR_STALE.
    assert!(matches!(
        vfs.getattr(fids[3]).await,
        Err(nfsserve::nfs::nfsstat3::NFS3ERR_STALE)
    ));
    let mut trunc = empty_sattr();
    trunc.size = set_size3::size(7);
    vfs.setattr(fids[4], trunc).await.unwrap();
    vfs.write(fids[5], 0, b"final-f5\n").await.unwrap();
    let mut trunc_f5 = empty_sattr();
    trunc_f5.size = set_size3::size(9);
    vfs.setattr(fids[5], trunc_f5).await.unwrap();

    // Resume readdir from cursor1 — MUST still visit f3 (formerly f2), f4, f5 cleanly with no loop!
    let mut visited = Vec::new();
    let mut cookie = cursor1;
    for _ in 0..10 {
        let pg = vfs.readdir(skills_id, cookie, 2).await.unwrap();
        for e in &pg.entries {
            visited.push(String::from_utf8_lossy(&e.name.0).to_string());
            cookie = e.fileid;
        }
        if pg.end {
            break;
        }
    }
    assert!(visited.contains(&"f3.txt".to_string()), "missed f3.txt: {visited:?}");
    assert!(visited.contains(&"f4.txt".to_string()), "missed f4.txt: {visited:?}");
    assert!(visited.contains(&"f5.txt".to_string()), "missed f5.txt: {visited:?}");

    tokio::time::advance(Duration::from_secs(1)).await;
    tokio::task::yield_now().await;
    skills_repo.close().await.unwrap();

    // Verify bare remote has the exact post-truncate, post-rename, post-unlink tree!
    assert_eq!(
        run_git_sync(&skills_bare, &["show", "refs/heads/main:f3.txt"]),
        "initial-content-2\n"
    );
    assert_eq!(
        run_git_sync(&skills_bare, &["show", "refs/heads/main:f4.txt"]),
        "initial"
    );
    assert_eq!(
        run_git_sync(&skills_bare, &["show", "refs/heads/main:f5.txt"]),
        "final-f5\n"
    );
    let tree = run_git_sync(&skills_bare, &["ls-tree", "--name-only", "refs/heads/main"]);
    assert!(!tree.contains("f1.txt"), "unlinked f1.txt still in tree: {tree}");
    assert!(!tree.contains("f2.txt"), "renamed f2.txt still in tree: {tree}");
}

#[tokio::test(start_paused = true)]
async fn dst_oauth_polling_transient_5xx_terminal_failed_timeout_and_cancel_mid_request() {
    use mcpfs::auth_flow::{McpAuthPollConfig, McpAuthPollOutcome, poll_mcp_auth_status};
    use mcpfs::client::{ApiHttpError, McpAuthFlowState, McpAuthStatusResponse};

    // 1. Transient 502 + 503 + 429 -> Pending -> Ready
    let attempts = Arc::new(AtomicUsize::new(0));
    let attempts_c = attempts.clone();
    let cfg = McpAuthPollConfig {
        poll_interval: Duration::from_millis(200),
        timeout: Duration::from_secs(10),
    };
    let outcome = poll_mcp_auth_status(
        cfg,
        move || {
            let n = attempts_c.fetch_add(1, Ordering::SeqCst);
            async move {
                match n {
                    0 => Err(anyhow::Error::new(ApiHttpError {
                        status: 502,
                        message: "bad gateway".into(),
                        code: None,
                        sign_in_url: None,
                        flow_id: None,
                        error_url: None,
                    })),
                    1 => Err(anyhow::Error::new(ApiHttpError {
                        status: 429,
                        message: "rate limited".into(),
                        code: None,
                        sign_in_url: None,
                        flow_id: None,
                        error_url: None,
                    })),
                    2 => Ok(McpAuthStatusResponse {
                        flow_state: McpAuthFlowState::Pending,
                        server: None,
                        tools_count: None,
                        error: None,
                        message: None,
                    }),
                    _ => Ok(McpAuthStatusResponse {
                        flow_state: McpAuthFlowState::Ready,
                        server: None,
                        tools_count: Some(4),
                        error: None,
                        message: None,
                    }),
                }
            }
        },
        std::future::pending::<()>(),
    )
    .await;
    assert_eq!(outcome, McpAuthPollOutcome::Ready);
    assert_eq!(attempts.load(Ordering::SeqCst), 4);

    // 2. Terminal Failed returns immediately without sleeping until timeout.
    let failed_out = poll_mcp_auth_status(
        cfg,
        || async {
            Ok(McpAuthStatusResponse {
                flow_state: McpAuthFlowState::Failed,
                server: None,
                tools_count: None,
                error: Some("access_denied".into()),
                message: None,
            })
        },
        std::future::pending::<()>(),
    )
    .await;
    assert_eq!(
        failed_out,
        McpAuthPollOutcome::Failed("access_denied".to_string())
    );

    // 3. Terminal 410 Gone aborts polling immediately.
    let gone_out = poll_mcp_auth_status(
        cfg,
        || async {
            Err(anyhow::Error::new(ApiHttpError {
                status: 410,
                message: "flow expired".into(),
                code: None,
                sign_in_url: None,
                flow_id: None,
                error_url: None,
            }))
        },
        std::future::pending::<()>(),
    )
    .await;
    assert_eq!(
        gone_out,
        McpAuthPollOutcome::TerminalHttp("flow expired".to_string())
    );

    // 4. Stalled HTTP poll call (60s) is interrupted immediately by timeout (500ms)!
    let start = tokio::time::Instant::now();
    let timed_out = poll_mcp_auth_status(
        McpAuthPollConfig {
            poll_interval: Duration::from_millis(100),
            timeout: Duration::from_millis(500),
        },
        || async {
            tokio::time::sleep(Duration::from_secs(60)).await;
            Ok(McpAuthStatusResponse {
                flow_state: McpAuthFlowState::Pending,
                server: None,
                tools_count: None,
                error: None,
                message: None,
            })
        },
        std::future::pending::<()>(),
    )
    .await;
    assert_eq!(timed_out, McpAuthPollOutcome::TimedOut);
    assert_eq!(start.elapsed(), Duration::from_millis(500));

    // 5. Stalled HTTP poll call (60s) is interrupted immediately by Ctrl+C cancel (100ms)!
    let start_cancel = tokio::time::Instant::now();
    let cancelled = poll_mcp_auth_status(
        cfg,
        || async {
            tokio::time::sleep(Duration::from_secs(60)).await;
            Ok(McpAuthStatusResponse {
                flow_state: McpAuthFlowState::Pending,
                server: None,
                tools_count: None,
                error: None,
                message: None,
            })
        },
        tokio::time::sleep(Duration::from_millis(100)),
    )
    .await;
    assert_eq!(cancelled, McpAuthPollOutcome::Cancelled);
    assert_eq!(start_cancel.elapsed(), Duration::from_millis(100));
}

#[tokio::test(start_paused = true)]
async fn dst_concurrent_nfs_readdir_create_remove_rename_stress() {
    let tmp = TempDir::new().unwrap();
    let skills_bare = tmp.path().join("skills.git");
    init_bare_repo(&skills_bare);

    let servers_repo = Arc::new(ReadOnlyGitRepo::from_snapshot_for_test(
        TreeSnapshot::empty(),
        Default::default(),
    ));
    let wt_dir = tmp.path().join("wt/skills");
    let skills_repo = WritableGitRepo::open(WritableRepoSpec {
        label: "skills".into(),
        remote: skills_bare.to_string_lossy().to_string(),
        token: String::new(),
        branch: "main".into(),
        dir: wt_dir.clone(),
        debounce: Duration::from_millis(250),
    })
    .await
    .unwrap();
    let ws_reg = Arc::new(WorkspaceRegistry::new(
        tmp.path().join("wt/ws"),
        Duration::from_millis(250),
        None,
    ));
    let vfs = Arc::new(UnifiedVolumeFS::new(
        servers_repo,
        skills_repo.clone(),
        ws_reg,
    ));
    let skills_id = vfs.lookup(vfs.root_dir(), &b"skills"[..].into()).await.unwrap();

    // Seed baseline files.
    for i in 0..8u32 {
        let name = format!("seed-{i}.txt");
        let (fid, _) = vfs
            .create(skills_id, &name.as_bytes()[..].into(), empty_sattr())
            .await
            .unwrap();
        vfs.write(fid, 0, format!("seed-{i}\n").as_bytes())
            .await
            .unwrap();
    }

    // Mutator task: interleaved creates, writes, truncates, renames, and unlinks.
    let vfs_mut = vfs.clone();
    let mutator = tokio::spawn(async move {
        for round in 0..12u32 {
            let tmp_name = format!("dyn-{round}.tmp");
            let final_name = format!("dyn-{round}.txt");
            let (fid, _) = vfs_mut
                .create(skills_id, &tmp_name.as_bytes()[..].into(), empty_sattr())
                .await
                .unwrap();
            vfs_mut
                .write(fid, 0, format!("round-{round}-payload\n").as_bytes())
                .await
                .unwrap();
            tokio::task::yield_now().await;
            vfs_mut
                .rename(
                    skills_id,
                    &tmp_name.as_bytes()[..].into(),
                    skills_id,
                    &final_name.as_bytes()[..].into(),
                )
                .await
                .unwrap();
            if round >= 3 {
                let old_name = format!("dyn-{}.txt", round - 3);
                let _ = vfs_mut
                    .remove(skills_id, &old_name.as_bytes()[..].into())
                    .await;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    });

    // Concurrent readdir sweeper: page size 2 across live mutations MUST always terminate
    // cleanly with strictly increasing fileids (zero duplicates, zero infinite loops).
    let vfs_rd = vfs.clone();
    let sweeper = tokio::spawn(async move {
        for _ in 0..15 {
            let mut cookie = 0u64;
            let mut seen_ids = std::collections::HashSet::new();
            let mut finished = false;
            for _ in 0..40 {
                let pg = vfs_rd.readdir(skills_id, cookie, 2).await.unwrap();
                for e in &pg.entries {
                    assert!(e.fileid > cookie, "readdir fileid must strictly advance");
                    assert!(seen_ids.insert(e.fileid), "duplicate fileid in single readdir sweep");
                    cookie = e.fileid;
                }
                if pg.end {
                    finished = true;
                    break;
                }
                tokio::task::yield_now().await;
            }
            assert!(finished, "readdir sweep did not terminate under concurrent mutations");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    });

    for _ in 0..30 {
        tokio::time::advance(Duration::from_millis(50)).await;
        tokio::task::yield_now().await;
    }
    mutator.await.unwrap();
    sweeper.await.unwrap();

    skills_repo.close().await.unwrap();
    let pushed_tree = run_git_sync(&skills_bare, &["ls-tree", "--name-only", "refs/heads/main"]);
    for surviving in ["seed-0.txt", "dyn-9.txt", "dyn-10.txt", "dyn-11.txt"] {
        assert!(
            pushed_tree.contains(surviving),
            "expected {surviving} in pushed tree:\n{pushed_tree}"
        );
    }
    assert!(
        !pushed_tree.contains("dyn-0.txt"),
        "deleted dyn-0.txt should not remain in pushed tree:\n{pushed_tree}"
    );
}
