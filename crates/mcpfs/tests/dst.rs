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
use mcpfs::gitrepo::{ReadOnlyGitRepo, TreeSnapshot, WorkspaceRegistry, WritableGitRepo, WritableRepoSpec};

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
            .create(skills_id, &fname.as_bytes().into(), empty_sattr())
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
            let fname = format!("task-{i}.txt");
            let (fid, _) = vfs_c
                .create(ws_id, &fname.as_bytes().into(), empty_sattr())
                .await
                .unwrap();
            vfs_c.write(fid, 0, format!("ok-{i}\n").as_bytes()).await.unwrap();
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

    ws_mgr.flush_all().await;
    for name in targets {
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
        .create(skills_id, &b"deploy.ts"[..].into(), empty_sattr())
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
