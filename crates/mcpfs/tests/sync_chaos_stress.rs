//! Adversarial chaos & reliability stress suite for mcpfs (`UnifiedVolumeFS`,
//! `WritableGitRepo`, `ReadOnlyGitRepo`, `WorkspaceRegistry`, and `git-http-backend`).
//!
//! Every test runs strictly against isolated `TempDir` directories and an in-process
//! local Git Smart-HTTP server (never touching `/Users/Shared/mcpfs` or production).
//! Tests assert the *correct* safety/liveness invariants so real bugs fail loudly.

use std::collections::VecDeque;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use bytes::Bytes;
use http::{Request, Response, StatusCode};
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use nfsserve::nfs::{
    ftype3, nfsstat3, sattr3, set_atime, set_gid3, set_mode3, set_mtime, set_size3, set_uid3,
};
use nfsserve::vfs::NFSFileSystem;
use tempfile::TempDir;
use tokio::io::AsyncWriteExt;
use tokio::net::TcpListener;

use mcpfs::client::{WorkspaceBootstrap, WorkspaceProvisioner};
use mcpfs::fs::UnifiedVolumeFS;
use mcpfs::gitrepo::{
    ReadOnlyGitRepo, TreeSnapshot, WorkspaceRegistry, WritableGitRepo, WritableRepoSpec,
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

fn try_git_sync(dir: &Path, args: &[&str]) -> Result<String, String> {
    let out = Command::new("git")
        .args(args)
        .current_dir(dir)
        .output()
        .expect("spawn git");
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).to_string())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).to_string())
    }
}

fn init_bare_repo(path: &Path) {
    std::fs::create_dir_all(path).unwrap();
    run_git_sync(path, &["init", "--bare", "--initial-branch=main"]);
    // Allow git-http-backend to serve both upload-pack and receive-pack.
    run_git_sync(path, &["config", "http.receivepack", "true"]);
    run_git_sync(path, &["config", "http.uploadpack", "true"]);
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

fn b64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

#[derive(Debug, Clone)]
enum FaultAction {
    Status(u16),
}

#[derive(Debug)]
struct GitHttpState {
    project_root: PathBuf,
    exec_path: PathBuf,
    valid_token: Mutex<Option<String>>,
    /// Queued one-shot faults injected on `git-receive-pack` (push) or all requests.
    receive_faults: Mutex<VecDeque<FaultAction>>,
    upload_faults: Mutex<VecDeque<FaultAction>>,
    requests_seen: AtomicUsize,
}

struct LocalGitHttpServer {
    addr: SocketAddr,
    state: Arc<GitHttpState>,
    handle: tokio::task::JoinHandle<()>,
}

impl Drop for LocalGitHttpServer {
    fn drop(&mut self) {
        self.handle.abort();
    }
}

impl LocalGitHttpServer {
    async fn start(project_root: PathBuf, initial_token: Option<String>) -> Self {
        let exec_path = PathBuf::from(run_git_sync(&project_root, &["--exec-path"]).trim());
        let state = Arc::new(GitHttpState {
            project_root,
            exec_path,
            valid_token: Mutex::new(initial_token),
            receive_faults: Mutex::new(VecDeque::new()),
            upload_faults: Mutex::new(VecDeque::new()),
            requests_seen: AtomicUsize::new(0),
        });
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let state_bg = state.clone();
        let handle = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let st = state_bg.clone();
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let svc = service_fn(move |req| handle_git_http(req, st.clone()));
                    let _ = http1::Builder::new().serve_connection(io, svc).await;
                });
            }
        });
        Self {
            addr,
            state,
            handle,
        }
    }

    fn repo_url(&self, repo_name: &str) -> String {
        format!("http://{}/{}", self.addr, repo_name)
    }

    fn set_valid_token(&self, token: Option<String>) {
        *self.state.valid_token.lock().unwrap() = token;
    }

    fn push_receive_fault(&self, fault: FaultAction) {
        self.state.receive_faults.lock().unwrap().push_back(fault);
    }
}

async fn handle_git_http(
    req: Request<Incoming>,
    state: Arc<GitHttpState>,
) -> Result<Response<Full<Bytes>>, std::convert::Infallible> {
    state.requests_seen.fetch_add(1, Ordering::SeqCst);
    let method = req.method().as_str().to_string();
    let path = req.uri().path().to_string();
    let query = req.uri().query().unwrap_or("").to_string();
    let content_type = req
        .headers()
        .get(http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let auth_header = req
        .headers()
        .get(http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();

    let is_receive = path.contains("git-receive-pack") || query.contains("service=git-receive-pack");
    let is_upload = path.contains("git-upload-pack") || query.contains("service=git-upload-pack");

    // Check auth if server requires a valid token.
    if let Some(expected_tok) = state.valid_token.lock().unwrap().clone() {
        let expected_hdr = format!("Basic {}", b64_encode(format!("x:{expected_tok}").as_bytes()));
        if auth_header != expected_hdr {
            return Ok(Response::builder()
                .status(StatusCode::UNAUTHORIZED)
                .header("WWW-Authenticate", "Basic realm=\"mcpfs-test\"")
                .body(Full::new(Bytes::from_static(b"401 Unauthorized\n")))
                .unwrap());
        }
    }

    // Check queued faults.
    if is_receive
        && let Some(FaultAction::Status(code)) = state.receive_faults.lock().unwrap().pop_front()
    {
        return Ok(Response::builder()
            .status(StatusCode::from_u16(code).unwrap())
            .body(Full::new(Bytes::from(format!("injected fault {code}\n"))))
            .unwrap());
    }
    if is_upload
        && let Some(FaultAction::Status(code)) = state.upload_faults.lock().unwrap().pop_front()
    {
        return Ok(Response::builder()
            .status(StatusCode::from_u16(code).unwrap())
            .body(Full::new(Bytes::from(format!("injected fault {code}\n"))))
            .unwrap());
    }

    let body = req
        .into_body()
        .collect()
        .await
        .map(|b| b.to_bytes())
        .unwrap_or_default();

    let backend = state.exec_path.join("git-http-backend");
    let mut cmd = tokio::process::Command::new(&backend);
    cmd.env("GIT_PROJECT_ROOT", &state.project_root)
        .env("GIT_HTTP_EXPORT_ALL", "1")
        .env("PATH_INFO", &path)
        .env("QUERY_STRING", &query)
        .env("REQUEST_METHOD", &method)
        .env("CONTENT_TYPE", &content_type)
        .env("CONTENT_LENGTH", body.len().to_string())
        .env("REMOTE_USER", "mcpfs-test")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd.spawn().expect("spawn git-http-backend");
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(&body).await;
    }
    let output = child.wait_with_output().await.expect("wait git-http-backend");
    let raw = output.stdout;

    // Parse CGI headers (delimited by \r\n\r\n or \n\n).
    let (hdr_bytes, body_bytes) = if let Some(idx) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
        (&raw[..idx], &raw[idx + 4..])
    } else if let Some(idx) = raw.windows(2).position(|w| w == b"\n\n") {
        (&raw[..idx], &raw[idx + 2..])
    } else {
        (&[][..], &raw[..])
    };

    let mut status = StatusCode::OK;
    let mut builder = Response::builder();
    for line in String::from_utf8_lossy(hdr_bytes).lines() {
        if let Some((k, v)) = line.split_once(':') {
            let k_trim = k.trim();
            let v_trim = v.trim();
            if k_trim.eq_ignore_ascii_case("Status") {
                if let Some(code_str) = v_trim.split_whitespace().next()
                    && let Ok(code) = code_str.parse::<u16>()
                {
                    status = StatusCode::from_u16(code).unwrap_or(StatusCode::OK);
                }
            } else {
                builder = builder.header(k_trim, v_trim);
            }
        }
    }
    Ok(builder
        .status(status)
        .body(Full::new(Bytes::copy_from_slice(body_bytes)))
        .unwrap())
}

fn make_vfs(
    skills_repo: Arc<WritableGitRepo>,
    ws_reg: Arc<WorkspaceRegistry>,
) -> UnifiedVolumeFS {
    let servers_repo = Arc::new(ReadOnlyGitRepo::from_snapshot_for_test(
        TreeSnapshot::empty(),
        Default::default(),
    ));
    UnifiedVolumeFS::new(servers_repo, skills_repo, ws_reg)
}

async fn open_local_skills(tmp: &TempDir, bare: &Path, debounce: Duration) -> Arc<WritableGitRepo> {
    WritableGitRepo::open(WritableRepoSpec {
        label: "skills".into(),
        remote: bare.to_string_lossy().to_string(),
        token: String::new(),
        branch: "main".into(),
        dir: tmp.path().join("wt/skills"),
        debounce,
    })
    .await
    .unwrap()
}

// ============================================================================
// TEST 1: P0 DATA LOSS — NFSv3 CREATE(UNCHECKED) without size truncates file!
// ============================================================================
#[tokio::test]
async fn chaos_create_unchecked_without_size_must_not_truncate_existing_file() {
    let tmp = TempDir::new().unwrap();
    let bare = tmp.path().join("skills.git");
    init_bare_repo(&bare);
    let skills = open_local_skills(&tmp, &bare, Duration::from_secs(60)).await;
    let ws_reg = Arc::new(WorkspaceRegistry::new(tmp.path().join("wt/ws"), Duration::from_secs(60), None));
    let vfs = make_vfs(skills.clone(), ws_reg);
    let skills_id = vfs.lookup(vfs.root_dir(), &b"skills"[..].into()).await.unwrap();

    // Create & write initial content.
    let (fid, _) = vfs
        .create(skills_id, &b"important.md"[..].into(), empty_sattr())
        .await
        .unwrap();
    let original = b"CRITICAL DATA THAT MUST NOT BE WIPED ON O_CREAT|O_APPEND\n";
    vfs.write(fid, 0, original).await.unwrap();

    // Simulate POSIX `open("important.md", O_CREAT | O_APPEND)` or `O_CREAT | O_RDWR`
    // (no O_TRUNC): NFSv3 client sends CREATE(UNCHECKED) with sattr3.size = Void!
    let (fid2, attr2) = vfs
        .create(skills_id, &b"important.md"[..].into(), empty_sattr())
        .await
        .unwrap();
    let (after_bytes, _) = vfs.read(fid2, 0, 4096).await.unwrap();
    assert_eq!(
        attr2.size,
        original.len() as u64,
        "BUG(P0 DATA LOSS): CREATE(UNCHECKED) with size=Void truncated existing file from {} to {} bytes!",
        original.len(),
        attr2.size
    );
    assert_eq!(after_bytes, original);
}

// ============================================================================
// TEST 2: P0 DATA LOSS — Daemon restart with unpushed local commits wipes them!
// ============================================================================
#[tokio::test]
async fn chaos_restart_with_unpushed_local_commits_must_not_lose_data() {
    let tmp = TempDir::new().unwrap();
    let remotes = tmp.path().join("remotes");
    let bare = remotes.join("skills.git");
    init_bare_repo(&bare);

    let srv = LocalGitHttpServer::start(remotes.clone(), None).await;
    let url = srv.repo_url("skills.git");
    let wt_dir = tmp.path().join("wt/skills");

    // 1. Seed initial commit v1 and push cleanly.
    let repo = WritableGitRepo::open(WritableRepoSpec {
        label: "skills".into(),
        remote: url.clone(),
        token: String::new(),
        branch: "main".into(),
        dir: wt_dir.clone(),
        debounce: Duration::from_secs(60),
    })
    .await
    .unwrap();
    std::fs::write(wt_dir.join("seed.md"), "v1\n").unwrap();
    repo.mark_dirty();
    repo.flush_now().await.unwrap();

    // 2. Remote suffers transient HTTP 500 during push of critical local edit!
    srv.push_receive_fault(FaultAction::Status(500));
    std::fs::write(wt_dir.join("offline-work.md"), "hours of work committed locally\n").unwrap();
    repo.mark_dirty();
    let flush_res = repo.flush_now().await;
    assert!(flush_res.is_err(), "expected injected HTTP 500 push failure");

    // Note: git status --porcelain is CLEAN because stage_and_commit_locked succeeded before push failed!
    let status = run_git_sync(&wt_dir, &["status", "--porcelain"]);
    assert!(status.trim().is_empty(), "worktree should be clean after local commit");
    assert!(wt_dir.join("offline-work.md").exists());
    drop(repo);

    // 3. Simulate daemon restart (LaunchAgent / mcpfs restart / reboot): re-open WritableGitRepo!
    let restarted = WritableGitRepo::open(WritableRepoSpec {
        label: "skills".into(),
        remote: url.clone(),
        token: String::new(),
        branch: "main".into(),
        dir: wt_dir.clone(),
        debounce: Duration::from_secs(60),
    })
    .await
    .unwrap();

    assert!(
        wt_dir.join("offline-work.md").exists(),
        "BUG(P0 DATA LOSS): init_worktree ran `git checkout -B main FETCH_HEAD` and OBLITERATED unpushed local commit `offline-work.md`!"
    );
    restarted.flush_now().await.unwrap();
    let pushed = run_git_sync(&bare, &["show", "refs/heads/main:offline-work.md"]);
    assert_eq!(pushed, "hours of work committed locally\n");
}

// ============================================================================
// TEST 3: P0 DEADLOCK — Expired Git token during push/pull deadlocks git_lock!
// ============================================================================
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn chaos_token_expiry_during_push_and_pull_must_not_deadlock() {
    let tmp = TempDir::new().unwrap();
    let remotes = tmp.path().join("remotes");
    let bare = remotes.join("skills.git");
    init_bare_repo(&bare);

    let srv = LocalGitHttpServer::start(remotes.clone(), Some("tok_v1".into())).await;
    let url = srv.repo_url("skills.git");
    let wt_dir = tmp.path().join("wt/skills");

    let repo = WritableGitRepo::open(WritableRepoSpec {
        label: "skills".into(),
        remote: url.clone(),
        token: "tok_v1".into(),
        branch: "main".into(),
        dir: wt_dir.clone(),
        debounce: Duration::from_secs(60),
    })
    .await
    .unwrap();

    // Wire token refresher EXACTLY as DaemonInner::wire_token_refreshers() does:
    // refresher -> refresh_bootstrap -> skills_repo.update_token(new_tok)!
    let repo_weak = Arc::downgrade(&repo);
    repo.set_token_refresher(Arc::new(move || {
        let weak = repo_weak.clone();
        Box::pin(async move {
            let r = weak.upgrade().expect("repo alive");
            // Exactly mirrors daemon.rs:85 `self.skills_repo.update_token(&boot.skills_repo.token).await`
            r.update_token("tok_v2").await?;
            Ok("tok_v2".to_string())
        })
    }));

    // Expire tok_v1 on the server -> require tok_v2!
    srv.set_valid_token(Some("tok_v2".into()));

    std::fs::write(wt_dir.join("after-expiry.md"), "must survive token expiry\n").unwrap();
    repo.mark_dirty();

    // Bound with 4s timeout so a deadlock fails immediately instead of hanging CI!
    let res = tokio::time::timeout(Duration::from_secs(4), repo.flush_now()).await;
    assert!(
        res.is_ok(),
        "BUG(P0 DEADLOCK): token expiry during push DEADLOCKED forever (retry_push_with_fresh_token holds git_lock while refresher -> refresh_bootstrap -> update_token awaits git_lock)!"
    );
    res.unwrap().expect("push should succeed after token refresh");

    // Also test pull_if_clean with token expiry!
    let peer = tmp.path().join("peer");
    let authed_v2 = format!("http://x:tok_v2@{}/skills.git", srv.addr);
    run_git_sync(tmp.path(), &["clone", &authed_v2, &peer.to_string_lossy()]);
    run_git_sync(&peer, &["config", "user.name", "peer"]);
    run_git_sync(&peer, &["config", "user.email", "peer@local"]);
    std::fs::write(peer.join("from-peer.md"), "peer\n").unwrap();
    run_git_sync(&peer, &["add", "-A"]);
    run_git_sync(&peer, &["commit", "-m", "peer"]);
    run_git_sync(&peer, &["push", "origin", "main"]);

    // Expire tok_v2 -> require tok_v3!
    let repo_weak2 = Arc::downgrade(&repo);
    repo.set_token_refresher(Arc::new(move || {
        let weak = repo_weak2.clone();
        Box::pin(async move {
            let r = weak.upgrade().expect("repo alive");
            r.update_token("tok_v3").await?;
            Ok("tok_v3".to_string())
        })
    }));
    srv.set_valid_token(Some("tok_v3".into()));

    let pull_res = tokio::time::timeout(Duration::from_secs(4), repo.pull_if_clean()).await;
    assert!(
        pull_res.is_ok(),
        "BUG(P0 DEADLOCK): token expiry during pull_if_clean DEADLOCKED forever!"
    );
    pull_res.unwrap().expect("pull should succeed after token refresh");
    assert!(wt_dir.join("from-peer.md").exists());
}

// ============================================================================
// TEST 4: P1 STUCK SYNC — Transient 500/429 push failure wedges push & pull forever!
// ============================================================================
#[tokio::test]
async fn chaos_transient_push_failure_must_retry_and_not_wedge_sync() {
    let tmp = TempDir::new().unwrap();
    let remotes = tmp.path().join("remotes");
    let bare = remotes.join("skills.git");
    init_bare_repo(&bare);

    let srv = LocalGitHttpServer::start(remotes.clone(), None).await;
    let url = srv.repo_url("skills.git");
    let wt_dir = tmp.path().join("wt/skills");

    let repo = WritableGitRepo::open(WritableRepoSpec {
        label: "skills".into(),
        remote: url.clone(),
        token: String::new(),
        branch: "main".into(),
        dir: wt_dir.clone(),
        debounce: Duration::from_millis(50),
    })
    .await
    .unwrap();

    // Seed initial commit.
    std::fs::write(wt_dir.join("seed.md"), "seed\n").unwrap();
    repo.mark_dirty();
    repo.flush_now().await.unwrap();

    // Inject ONE transient 503/500 on push (server recovers immediately after!).
    srv.push_receive_fault(FaultAction::Status(500));

    // Write via normal path (debounced, NO explicit flush_now from user).
    std::fs::write(wt_dir.join("transient.md"), "should eventually push\n").unwrap();
    repo.mark_dirty();

    // Wait for initial debounced attempt to fail, then simulate background
    // poll ticks (`pull_if_clean`) until the retry timer succeeds (bounded at 5s).
    let mut remote_has_file = false;
    for _ in 0..50 {
        let _ = repo.pull_if_clean().await;
        if try_git_sync(&bare, &["show", "refs/heads/main:transient.md"]).is_ok() {
            remote_has_file = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(
        remote_has_file,
        "BUG(P1 STUCK SYNC): after a single transient HTTP 500 push failure, the debouncer returned UnflushedFailure and stopped retrying forever (and pull_if_clean refused to run because has_pending_work() stayed true)!"
    );
}

// ============================================================================
// TEST 5: P1 STUCK SYNC — Same-file conflict permanently wedges ENTIRE repo!
// ============================================================================
#[tokio::test]
async fn chaos_concurrent_same_file_edit_conflict_must_not_permanently_wedge_repo() {
    let tmp = TempDir::new().unwrap();
    let bare = tmp.path().join("skills.git");
    init_bare_repo(&bare);

    let wt_a = tmp.path().join("wt-a");
    let wt_b = tmp.path().join("wt-b");
    let repo_a = WritableGitRepo::open(WritableRepoSpec {
        label: "skills-a".into(),
        remote: bare.to_string_lossy().to_string(),
        token: String::new(),
        branch: "main".into(),
        dir: wt_a.clone(),
        debounce: Duration::from_secs(60),
    })
    .await
    .unwrap();

    // Seed shared.md on Machine A and push.
    std::fs::write(wt_a.join("shared.md"), "line 1\n").unwrap();
    repo_a.mark_dirty();
    repo_a.flush_now().await.unwrap();

    // Open Machine B (gets shared.md).
    let repo_b = WritableGitRepo::open(WritableRepoSpec {
        label: "skills-b".into(),
        remote: bare.to_string_lossy().to_string(),
        token: String::new(),
        branch: "main".into(),
        dir: wt_b.clone(),
        debounce: Duration::from_secs(60),
    })
    .await
    .unwrap();

    // Both machines concurrently edit shared.md differently!
    std::fs::write(wt_b.join("shared.md"), "edited by machine B\n").unwrap();
    repo_b.mark_dirty();
    repo_b.flush_now().await.unwrap();

    std::fs::write(wt_a.join("shared.md"), "edited by machine A\n").unwrap();
    repo_a.mark_dirty();
    let conflict_res = repo_a.flush_now().await;
    eprintln!("Machine A conflict flush result: {conflict_res:?}");

    // Now Machine A edits a completely unrelated clean file, AND Machine B pushes another file.
    std::fs::write(wt_b.join("unrelated-b.md"), "from B\n").unwrap();
    repo_b.mark_dirty();
    repo_b.flush_now().await.unwrap();

    std::fs::write(wt_a.join("unrelated-a.md"), "from A\n").unwrap();
    repo_a.mark_dirty();
    let second_flush = repo_a.flush_now().await;
    let _ = repo_a.pull_if_clean().await;

    assert!(
        second_flush.is_ok()
            && try_git_sync(&bare, &["show", "refs/heads/main:unrelated-a.md"]).is_ok(),
        "BUG(P1 PERMANENTLY WEDGED SYNC): a single same-file conflict wedged ALL future commits & pulls on Machine A forever! second_flush={second_flush:?}, unrelated-b visible locally={}",
        wt_a.join("unrelated-b.md").exists()
    );
}

// ============================================================================
// TEST 6: P0 SECURITY / CORRUPTION — Case-insensitive `.GIT` escape on macOS!
// ============================================================================
#[tokio::test]
async fn chaos_case_insensitive_dotgit_escape_on_macos() {
    let tmp = TempDir::new().unwrap();
    let bare = tmp.path().join("skills.git");
    init_bare_repo(&bare);
    let wt_dir = tmp.path().join("wt/skills");
    let skills = WritableGitRepo::open(WritableRepoSpec {
        label: "skills".into(),
        remote: "https://artifacts.example.test/u-alice-skills.git".into(),
        token: "art_v2_SUPER_SECRET_WRITE_TOKEN_123456".into(),
        branch: "main".into(),
        dir: wt_dir.clone(),
        debounce: Duration::from_secs(60),
    })
    .await;
    // Note: open() fails to fetch fake HTTPS URL, so create locally and set remote url to simulate real worktree.
    drop(skills);
    let skills = WritableGitRepo::open(WritableRepoSpec {
        label: "skills".into(),
        remote: bare.to_string_lossy().to_string(),
        token: String::new(),
        branch: "main".into(),
        dir: tmp.path().join("wt/skills2"),
        debounce: Duration::from_secs(60),
    })
    .await
    .unwrap();
    // Put a realistic token in .git/config just like production `remote add origin https://x:art_v2_...@...`
    run_git_sync(
        skills.dir(),
        &[
            "config",
            "remote.origin.url",
            "https://x:art_v2_SUPER_SECRET_WRITE_TOKEN_123456@artifacts.example/u-alice-skills.git",
        ],
    );

    let ws_reg = Arc::new(WorkspaceRegistry::new(tmp.path().join("wt/ws"), Duration::from_secs(60), None));
    let vfs = make_vfs(skills.clone(), ws_reg);
    let skills_id = vfs.lookup(vfs.root_dir(), &b"skills"[..].into()).await.unwrap();

    // Lowercase `.git` is hidden.
    assert!(matches!(
        vfs.lookup(skills_id, &b".git"[..].into()).await,
        Err(nfsstat3::NFS3ERR_NOENT)
    ));

    // Check if the underlying OS filesystem is case-insensitive (macOS APFS default).
    let is_case_insensitive = skills.dir().join(".GIT").exists();
    if is_case_insensitive {
        let dot_git_upper = vfs.lookup(skills_id, &b".GIT"[..].into()).await;
        assert!(
            matches!(dot_git_upper, Err(nfsstat3::NFS3ERR_NOENT)),
            "BUG(P0 SECURITY + CORRUPTION): `skills/.GIT` bypassed is_hidden_git_path on case-insensitive APFS! lookup={dot_git_upper:?}"
        );
    }
}

// ============================================================================
// TEST 7: P1 — Case-only rename (`Foo.md -> foo.md`) ignored by Git on macOS!
// ============================================================================
#[tokio::test]
async fn chaos_case_only_rename_syncs_to_remote_and_preserves_inode() {
    let tmp = TempDir::new().unwrap();
    let bare = tmp.path().join("skills.git");
    init_bare_repo(&bare);
    let skills = open_local_skills(&tmp, &bare, Duration::from_secs(60)).await;
    let ws_reg = Arc::new(WorkspaceRegistry::new(tmp.path().join("wt/ws"), Duration::from_secs(60), None));
    let vfs = make_vfs(skills.clone(), ws_reg);
    let skills_id = vfs.lookup(vfs.root_dir(), &b"skills"[..].into()).await.unwrap();

    let (fid, _) = vfs
        .create(skills_id, &b"Foo.md"[..].into(), empty_sattr())
        .await
        .unwrap();
    vfs.write(fid, 0, b"# Hello\n").await.unwrap();
    skills.flush_now().await.unwrap();

    // Perform case-only rename Foo.md -> foo.md.
    vfs.rename(
        skills_id,
        &b"Foo.md"[..].into(),
        skills_id,
        &b"foo.md"[..].into(),
    )
    .await
    .unwrap();
    skills.flush_now().await.unwrap();

    let remote_tree = run_git_sync(&bare, &["ls-tree", "--name-only", "refs/heads/main"]);
    let entries: Vec<&str> = remote_tree.lines().collect();
    assert_eq!(
        entries,
        vec!["foo.md"],
        "BUG(P1 SILENT RENAME LOSS): case-only rename `Foo.md -> foo.md` was IGNORED by Git (core.ignorecase=true on macOS)! remote tree still has: {entries:?}"
    );
}

// ============================================================================
// TEST 8: P1 — Cross-workspace rename returns NFS3ERR_ROFS instead of XDEV!
// ============================================================================
#[tokio::test]
async fn chaos_cross_workspace_rename_returns_xdev_not_rofs() {
    let tmp = TempDir::new().unwrap();
    let bare = tmp.path().join("skills.git");
    init_bare_repo(&bare);
    let skills = open_local_skills(&tmp, &bare, Duration::from_secs(60)).await;
    let ws_reg = Arc::new(WorkspaceRegistry::new(tmp.path().join("wt/ws"), Duration::from_secs(60), None));
    let vfs = make_vfs(skills.clone(), ws_reg);

    let ws_root = vfs.lookup(vfs.root_dir(), &b"workspace"[..].into()).await.unwrap();
    let (alpha_id, _) = vfs.mkdir(ws_root, &b"alpha"[..].into()).await.unwrap();
    let (beta_id, _) = vfs.mkdir(ws_root, &b"beta"[..].into()).await.unwrap();
    let (fid, _) = vfs
        .create(alpha_id, &b"doc.md"[..].into(), empty_sattr())
        .await
        .unwrap();
    vfs.write(fid, 0, b"move me\n").await.unwrap();

    let err = vfs
        .rename(alpha_id, &b"doc.md"[..].into(), beta_id, &b"doc.md"[..].into())
        .await
        .unwrap_err();
    assert_eq!(
        err as u32,
        nfsstat3::NFS3ERR_XDEV as u32,
        "BUG(P1 UX/COMPAT): cross-workspace rename returned {err:?} instead of NFS3ERR_XDEV — POSIX `mv` fails with 'Read-only file system' instead of falling back to copy+unlink!"
    );
}

// ============================================================================
// TEST 9: P0 DATA LOSS — `rmdir` nukes non-empty workspace + failed remote delete wipes local!
// ============================================================================
struct FailingDeleteProvisioner {
    remotes_root: PathBuf,
}

#[async_trait]
impl WorkspaceProvisioner for FailingDeleteProvisioner {
    async fn create_workspace(&self, name: &str) -> anyhow::Result<WorkspaceBootstrap> {
        let bare = self.remotes_root.join(format!("ws-{name}.git"));
        if !bare.exists() {
            init_bare_repo(&bare);
        }
        Ok(WorkspaceBootstrap {
            name: name.to_string(),
            repo: format!("u-test-ws-{name}"),
            remote: bare.to_string_lossy().to_string(),
            token: String::new(),
            expires_at: "2099-01-01T00:00:00Z".into(),
            created_at: None,
            created: Some(true),
        })
    }

    async fn delete_workspace(&self, name: &str) -> anyhow::Result<()> {
        anyhow::bail!("HTTP 500: failed to delete workspace {name} on server")
    }
}

#[tokio::test]
async fn chaos_rmdir_nonempty_workspace_must_fail_with_notempty_and_failed_delete_preserves_local() {
    let tmp = TempDir::new().unwrap();
    let bare = tmp.path().join("skills.git");
    init_bare_repo(&bare);
    let skills = open_local_skills(&tmp, &bare, Duration::from_secs(60)).await;
    let prov = Arc::new(FailingDeleteProvisioner {
        remotes_root: tmp.path().join("remotes"),
    });
    let ws_reg = Arc::new(WorkspaceRegistry::new(
        tmp.path().join("wt/ws"),
        Duration::from_secs(60),
        Some(prov),
    ));
    let vfs = make_vfs(skills, ws_reg.clone());

    let ws_root = vfs.lookup(vfs.root_dir(), &b"workspace"[..].into()).await.unwrap();
    let (proj_id, _) = vfs.mkdir(ws_root, &b"proj"[..].into()).await.unwrap();
    let (fid, _) = vfs
        .create(proj_id, &b"precious.txt"[..].into(), empty_sattr())
        .await
        .unwrap();
    vfs.write(fid, 0, b"do not destroy on rmdir\n").await.unwrap();

    // (a) Calling NFS remove (rmdir) on a NON-EMPTY workspace directory MUST return NFS3ERR_NOTEMPTY!
    let rmdir_res = vfs.remove(ws_root, &b"proj"[..].into()).await;
    let dir_still_on_disk = tmp.path().join("wt/ws/proj/precious.txt").exists();
    assert!(
        matches!(rmdir_res, Err(nfsstat3::NFS3ERR_NOTEMPTY)) && dir_still_on_disk,
        "BUG(P0 DATA LOSS): rmdir on non-empty workspace returned {rmdir_res:?} and local precious.txt exists={dir_still_on_disk} (remove_workspace ran remove_dir_all BEFORE checking emptiness AND BEFORE remote delete_workspace succeeded)!"
    );
}

// ============================================================================
// TEST 10: P1 STALE ACCESS — sync_from_bootstrap never unmounts deleted/revoked workspaces!
// ============================================================================
#[tokio::test]
async fn chaos_bootstrap_sync_must_unmount_remotely_deleted_or_scope_revoked_workspace() {
    let tmp = TempDir::new().unwrap();
    let bare_a = tmp.path().join("ws-alpha.git");
    let bare_b = tmp.path().join("ws-beta.git");
    init_bare_repo(&bare_a);
    init_bare_repo(&bare_b);

    let ws_reg = Arc::new(WorkspaceRegistry::new(
        tmp.path().join("wt/ws"),
        Duration::from_secs(60),
        None,
    ));

    let boot1 = vec![
        WorkspaceBootstrap {
            name: "alpha".into(),
            repo: "u-test-ws-alpha".into(),
            remote: bare_a.to_string_lossy().to_string(),
            token: String::new(),
            expires_at: "2099-01-01T00:00:00Z".into(),
            created_at: None,
            created: None,
        },
        WorkspaceBootstrap {
            name: "beta".into(),
            repo: "u-test-ws-beta".into(),
            remote: bare_b.to_string_lossy().to_string(),
            token: String::new(),
            expires_at: "2099-01-01T00:00:00Z".into(),
            created_at: None,
            created: None,
        },
    ];
    ws_reg.sync_from_bootstrap(&boot1).await.unwrap();
    assert_eq!(ws_reg.names(), vec!["alpha", "beta"]);

    // Remote deletes `beta` OR `/access` removes `beta` from allowedWorkspaces!
    let boot2 = vec![boot1[0].clone()];
    ws_reg.sync_from_bootstrap(&boot2).await.unwrap();

    assert!(
        ws_reg.get("beta").is_none(),
        "BUG(P1 STALE MOUNT / SCOPE BYPASS): sync_from_bootstrap never unmounted `beta` after it disappeared from bootstrap! mounted={:?}",
        ws_reg.names()
    );
}

// ============================================================================
// TEST 11: P1 CRASH RECOVERY — Stale `.git/refs/heads/main.lock` wedges repo forever!
// ============================================================================
#[tokio::test]
async fn chaos_crash_leaving_stale_ref_lock_must_recover_on_restart() {
    let tmp = TempDir::new().unwrap();
    let bare = tmp.path().join("skills.git");
    init_bare_repo(&bare);
    let wt_dir = tmp.path().join("wt/skills");

    let repo = WritableGitRepo::open(WritableRepoSpec {
        label: "skills".into(),
        remote: bare.to_string_lossy().to_string(),
        token: String::new(),
        branch: "main".into(),
        dir: wt_dir.clone(),
        debounce: Duration::from_secs(60),
    })
    .await
    .unwrap();
    std::fs::write(wt_dir.join("v1.md"), "v1\n").unwrap();
    repo.mark_dirty();
    repo.flush_now().await.unwrap();
    drop(repo);

    // Simulate SIGKILL during git commit / git fetch leaving `refs/heads/main.lock` and `packed-refs.lock`!
    std::fs::create_dir_all(wt_dir.join(".git/refs/heads")).unwrap();
    std::fs::write(wt_dir.join(".git/refs/heads/main.lock"), "stale ref lock").unwrap();
    std::fs::write(wt_dir.join(".git/packed-refs.lock"), "stale packed-refs lock").unwrap();

    let reopened = WritableGitRepo::open(WritableRepoSpec {
        label: "skills".into(),
        remote: bare.to_string_lossy().to_string(),
        token: String::new(),
        branch: "main".into(),
        dir: wt_dir.clone(),
        debounce: Duration::from_secs(60),
    })
    .await;

    assert!(
        reopened.is_ok(),
        "BUG(P1 CRASH WEDGED): stale `.git/refs/heads/main.lock` prevented WritableGitRepo::open from recovering: {:?}",
        reopened.err()
    );
    let reopened = reopened.unwrap();
    std::fs::write(wt_dir.join("v2.md"), "v2\n").unwrap();
    reopened.mark_dirty();
    let flush_res = reopened.flush_now().await;
    assert!(
        flush_res.is_ok(),
        "BUG(P1 CRASH WEDGED): stale `.git/refs/heads/main.lock` blocked all future commits: {:?}",
        flush_res.err()
    );
}

// ============================================================================
// TEST 12: P2 VALIDATION MISMATCH — Rust accepts uppercase / >32-char workspace names!
// ============================================================================
#[tokio::test]
async fn chaos_workspace_name_validation_matches_server_rules() {
    let tmp = TempDir::new().unwrap();
    let bare = tmp.path().join("skills.git");
    init_bare_repo(&bare);
    let skills = open_local_skills(&tmp, &bare, Duration::from_secs(60)).await;
    let ws_reg = Arc::new(WorkspaceRegistry::new(tmp.path().join("wt/ws"), Duration::from_secs(60), None));
    let vfs = make_vfs(skills, ws_reg);
    let ws_root = vfs.lookup(vfs.root_dir(), &b"workspace"[..].into()).await.unwrap();

    // Server requires `^[a-z0-9][a-z0-9._-]{0,31}$` (lowercase, max 32 chars).
    let upper_res = vfs.mkdir(ws_root, &b"MyUpperWorkspace"[..].into()).await;
    let long_name = "a".repeat(40);
    let long_res = vfs.mkdir(ws_root, &long_name.as_bytes()[..].into()).await;

    assert!(
        upper_res.is_err() && long_res.is_err(),
        "BUG(P2 VALIDATION MISMATCH): Rust accepted workspace names that server rejects with 400! upper={upper_res:?}, long={long_res:?}"
    );
}

// ============================================================================
// TEST 13: P1/P2 — Rapid burst writes, editor atomic saves, junk files, edge filenames, binaries
// ============================================================================
#[tokio::test]
async fn chaos_rapid_burst_writes_atomic_save_special_chars_and_junk_files() {
    let tmp = TempDir::new().unwrap();
    let bare = tmp.path().join("skills.git");
    init_bare_repo(&bare);
    let skills = open_local_skills(&tmp, &bare, Duration::from_millis(25)).await;
    let ws_reg = Arc::new(WorkspaceRegistry::new(tmp.path().join("wt/ws"), Duration::from_millis(25), None));
    let vfs = Arc::new(make_vfs(skills.clone(), ws_reg));
    let skills_id = vfs.lookup(vfs.root_dir(), &b"skills"[..].into()).await.unwrap();

    // Ensure test doesn't silently rely on the host user's personal ~/.gitignore!
    run_git_sync(skills.dir(), &["config", "core.excludesFile", "/dev/null"]);

    // 1. Special filenames, zero-byte, binary, nested dirs, empty dirs.
    let (nested_dir, _) = vfs.mkdir(skills_id, &b"nested dir"[..].into()).await.unwrap();
    let (_empty_dir, _) = vfs.mkdir(nested_dir, &b"empty-sub"[..].into()).await.unwrap();

    let special_files: Vec<(&str, Vec<u8>)> = vec![
        ("zero.bin", vec![]),
        ("binary.dat", vec![0x00, 0xFF, 0x00, 0x13, 0x37, 0x00, 0xAB]),
        ("hello world (copy).md", b"spaces and parens\n".to_vec()),
        ("café-🚀.md", "unicode + emoji\n".as_bytes().to_vec()),
        ("-leading-dash.md", b"dash filename\n".to_vec()),
        ("quote\"file'.md", b"quotes\n".to_vec()),
        (".DS_Store", vec![0x00, 0x00, 0x00, 0x01, b'B', b'u', b'd', b'1']),
        ("._hello.md", vec![0x00, 0x05, 0x16, 0x07]),
        (".notes.md.swp", b"vim swap file\n".to_vec()),
    ];

    for (name, bytes) in &special_files {
        let (fid, _) = vfs
            .create(nested_dir, &name.as_bytes()[..].into(), empty_sattr())
            .await
            .unwrap_or_else(|e| panic!("create {name} failed: {e:?}"));
        if !bytes.is_empty() {
            vfs.write(fid, 0, bytes).await.unwrap();
        }
    }

    // 2. Concurrent editor atomic-save storm (write tmp -> rename over target) across 6 tasks
    //    while 25ms debounced flushes are actively committing & pushing!
    let mut handles = Vec::new();
    for worker in 0..6usize {
        let vfs_c = vfs.clone();
        handles.push(tokio::spawn(async move {
            let target = format!("doc-{worker}.md");
            for iter in 0..20u32 {
                let tmp_name = format!(".doc-{worker}.md.tmp.{iter}");
                let body = format!("worker={worker} iter={iter}\n");
                let (fid, _) = vfs_c
                    .create(skills_id, &tmp_name.as_bytes()[..].into(), empty_sattr())
                    .await
                    .unwrap();
                vfs_c.write(fid, 0, body.as_bytes()).await.unwrap();
                vfs_c
                    .rename(
                        skills_id,
                        &tmp_name.as_bytes()[..].into(),
                        skills_id,
                        &target.as_bytes()[..].into(),
                    )
                    .await
                    .unwrap();
                if iter % 5 == 0 {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            }
        }));
    }
    for h in handles {
        h.await.unwrap();
    }

    skills.close().await.unwrap();

    // Verify all 6 final doc files made it to the bare repo cleanly.
    for worker in 0..6usize {
        let pushed = run_git_sync(&bare, &["show", &format!("refs/heads/main:doc-{worker}.md")]);
        assert_eq!(pushed, format!("worker={worker} iter=19\n"));
    }

    // Verify special filenames & binary file survived roundtrip.
    let pushed_bin = Command::new("git")
        .args(["show", "refs/heads/main:nested dir/binary.dat"])
        .current_dir(&bare)
        .output()
        .unwrap()
        .stdout;
    assert_eq!(pushed_bin, vec![0x00, 0xFF, 0x00, 0x13, 0x37, 0x00, 0xAB]);
    assert_eq!(
        run_git_sync(&bare, &["show", "refs/heads/main:nested dir/-leading-dash.md"]),
        "dash filename\n"
    );

    // Check whether macOS/editor junk files polluted the Git repo!
    let all_pushed = run_git_sync(&bare, &["ls-tree", "-r", "--name-only", "refs/heads/main"]);
    let junk_found: Vec<&str> = all_pushed
        .lines()
        .filter(|p| p.ends_with(".DS_Store") || p.contains("/._") || p.ends_with(".swp"))
        .collect();
    assert!(
        junk_found.is_empty(),
        "BUG(P2 REPO POLLUTION): macOS/editor junk files were auto-committed & pushed to Git: {junk_found:?}"
    );
}

// ============================================================================
// TEST 14a: P2 — Case-insensitive duplicate inodes on macOS APFS
// ============================================================================
#[tokio::test]
async fn chaos_case_insensitive_lookup_duplicate_inode() {
    let tmp = TempDir::new().unwrap();
    let bare = tmp.path().join("skills.git");
    init_bare_repo(&bare);
    let skills = open_local_skills(&tmp, &bare, Duration::from_secs(60)).await;
    let ws_reg = Arc::new(WorkspaceRegistry::new(tmp.path().join("wt/ws"), Duration::from_secs(60), None));
    let vfs = make_vfs(skills.clone(), ws_reg);
    let skills_id = vfs.lookup(vfs.root_dir(), &b"skills"[..].into()).await.unwrap();

    let (fid_lower, _) = vfs
        .create(skills_id, &b"item.md"[..].into(), empty_sattr())
        .await
        .unwrap();
    vfs.write(fid_lower, 0, b"hello\n").await.unwrap();
    skills.flush_now().await.unwrap();

    if skills.dir().join("ITEM.MD").exists() {
        let fid_upper = vfs.lookup(skills_id, &b"ITEM.MD"[..].into()).await;
        if let Ok(fid_u) = fid_upper {
            assert_eq!(
                fid_u, fid_lower,
                "BUG(P2 INODE ALIASING): lookup(\"ITEM.MD\") allocated a SECOND distinct fileid ({fid_u} != {fid_lower}) for the same APFS file `item.md`!"
            );
        }
    }
}

// ============================================================================
// TEST 14b: P2 — Remote type-change (file -> dir) mutates existing fileid ftype
// ============================================================================
#[tokio::test]
async fn chaos_remote_type_change_file_to_dir_inode_consistency() {
    let tmp = TempDir::new().unwrap();
    let bare = tmp.path().join("skills.git");
    init_bare_repo(&bare);
    let skills = open_local_skills(&tmp, &bare, Duration::from_secs(60)).await;
    let ws_reg = Arc::new(WorkspaceRegistry::new(tmp.path().join("wt/ws"), Duration::from_secs(60), None));
    let vfs = make_vfs(skills.clone(), ws_reg);
    let skills_id = vfs.lookup(vfs.root_dir(), &b"skills"[..].into()).await.unwrap();

    let (fid_lower, _) = vfs
        .create(skills_id, &b"item.md"[..].into(), empty_sattr())
        .await
        .unwrap();
    vfs.write(fid_lower, 0, b"hello\n").await.unwrap();
    skills.flush_now().await.unwrap();

    // Peer replaces file `item.md` with directory `item.md/child.txt`!
    let peer = tmp.path().join("peer");
    run_git_sync(tmp.path(), &["clone", &bare.to_string_lossy(), &peer.to_string_lossy()]);
    run_git_sync(&peer, &["config", "user.name", "peer"]);
    run_git_sync(&peer, &["config", "user.email", "peer@local"]);
    std::fs::remove_file(peer.join("item.md")).unwrap();
    std::fs::create_dir(peer.join("item.md")).unwrap();
    std::fs::write(peer.join("item.md/child.txt"), "nested\n").unwrap();
    run_git_sync(&peer, &["add", "-A"]);
    run_git_sync(&peer, &["commit", "-m", "file -> dir"]);
    run_git_sync(&peer, &["push", "origin", "main"]);

    skills.pull_if_clean().await.unwrap();
    let new_attr = vfs.getattr(fid_lower).await;
    // If fid_lower still resolves to a DIR, NFSv3 clients get vnode type mismatch!
    assert!(
        !matches!(new_attr, Ok(a) if matches!(a.ftype, ftype3::NF3DIR)),
        "BUG(P2 STALE FILEID TYPE CHANGE): after remote replaced file `item.md` with a directory, old fileid {fid_lower} changed ftype from NF3REG to NF3DIR instead of returning NFS3ERR_STALE!"
    );
}

// ============================================================================
// TEST 15: Multi-machine A <-> Remote <-> B (disjoint edits, delete-vs-modify, read-only boundaries)
// ============================================================================
#[tokio::test]
async fn chaos_multi_machine_disjoint_sync_and_read_only_boundaries() {
    let tmp = TempDir::new().unwrap();
    let bare = tmp.path().join("skills.git");
    init_bare_repo(&bare);

    let wt_a = tmp.path().join("wt-a");
    let wt_b = tmp.path().join("wt-b");
    let repo_a = WritableGitRepo::open(WritableRepoSpec {
        label: "a".into(),
        remote: bare.to_string_lossy().to_string(),
        token: String::new(),
        branch: "main".into(),
        dir: wt_a.clone(),
        debounce: Duration::from_secs(60),
    })
    .await
    .unwrap();
    std::fs::write(wt_a.join("base.md"), "base\n").unwrap();
    repo_a.mark_dirty();
    repo_a.flush_now().await.unwrap();

    let repo_b = WritableGitRepo::open(WritableRepoSpec {
        label: "b".into(),
        remote: bare.to_string_lossy().to_string(),
        token: String::new(),
        branch: "main".into(),
        dir: wt_b.clone(),
        debounce: Duration::from_secs(60),
    })
    .await
    .unwrap();

    // Concurrent edits to DIFFERENT files on A and B -> both flush -> must rebase & converge cleanly!
    std::fs::write(wt_a.join("from-a.md"), "A\n").unwrap();
    repo_a.mark_dirty();
    std::fs::write(wt_b.join("from-b.md"), "B\n").unwrap();
    repo_b.mark_dirty();

    repo_a.flush_now().await.unwrap();
    repo_b.flush_now().await.unwrap();
    repo_a.pull_if_clean().await.unwrap();

    assert_eq!(std::fs::read_to_string(wt_a.join("from-b.md")).unwrap(), "B\n");
    assert_eq!(std::fs::read_to_string(wt_b.join("from-a.md")).unwrap(), "A\n");

    // Verify read-only boundaries & protected top-level dirs.
    let ws_reg = Arc::new(WorkspaceRegistry::new(tmp.path().join("wt/ws"), Duration::from_secs(60), None));
    let vfs = make_vfs(repo_a.clone(), ws_reg);
    let root = vfs.root_dir();
    let servers_id = vfs.lookup(root, &b"servers"[..].into()).await.unwrap();
    let skills_id = vfs.lookup(root, &b"skills"[..].into()).await.unwrap();
    let ws_id = vfs.lookup(root, &b"workspace"[..].into()).await.unwrap();

    assert!(matches!(
        vfs.create(servers_id, &b"evil.ts"[..].into(), empty_sattr()).await,
        Err(nfsstat3::NFS3ERR_ROFS)
    ));
    assert!(matches!(
        vfs.mkdir(servers_id, &b"sub"[..].into()).await,
        Err(nfsstat3::NFS3ERR_ROFS)
    ));
    assert!(matches!(
        vfs.remove(root, &b"skills"[..].into()).await,
        Err(nfsstat3::NFS3ERR_ACCES)
    ));
    assert!(matches!(
        vfs.remove(root, &b"workspace"[..].into()).await,
        Err(nfsstat3::NFS3ERR_ROFS)
    ));
    assert!(matches!(
        vfs.remove(root, &b"servers"[..].into()).await,
        Err(nfsstat3::NFS3ERR_ROFS)
    ));
    assert!(matches!(
        vfs.create(ws_id, &b"file-at-ws-root.txt"[..].into(), empty_sattr()).await,
        Err(nfsstat3::NFS3ERR_ACCES)
    ));
    // Symlink creation is not supported via NFS.
    assert!(matches!(
        vfs.symlink(skills_id, &b"lnk"[..].into(), &b"/etc/passwd"[..].into(), &empty_sattr()).await,
        Err(nfsstat3::NFS3ERR_NOTSUPP)
    ));

    // Delete-vs-modify across Machine A and Machine B:
    // Machine A modifies base.md while Machine B deletes base.md.
    std::fs::remove_file(wt_b.join("base.md")).unwrap();
    repo_b.mark_dirty();
    repo_b.flush_now().await.unwrap();

    std::fs::write(wt_a.join("base.md"), "modified locally while deleted remotely\n").unwrap();
    repo_a.mark_dirty();
    let del_mod_res = repo_a.flush_now().await;
    assert!(
        del_mod_res.is_ok(),
        "BUG(P1 DELETE-VS-MODIFY WEDGE): modifying a file locally while deleted on Machine B/Web caused rebase conflict and wedged Machine A! err={del_mod_res:?}"
    );
}

// ============================================================================
// TEST 16: Secret scanner recovery + symlink defense + client/server rule parity
// ============================================================================
#[tokio::test]
async fn chaos_secret_scanner_recovery_symlinks_and_rule_parity() {
    let tmp = TempDir::new().unwrap();
    let bare = tmp.path().join("skills.git");
    init_bare_repo(&bare);
    let skills = open_local_skills(&tmp, &bare, Duration::from_secs(60)).await;
    let ws_reg = Arc::new(WorkspaceRegistry::new(tmp.path().join("wt/ws"), Duration::from_secs(60), None));
    let vfs = make_vfs(skills.clone(), ws_reg);
    let skills_id = vfs.lookup(vfs.root_dir(), &b"skills"[..].into()).await.unwrap();

    // 1. Write secret + clean sibling -> rejected (neither pushed).
    let (bad_fid, _) = vfs
        .create(skills_id, &b"bad.ts"[..].into(), empty_sattr())
        .await
        .unwrap();
    vfs.write(bad_fid, 0, b"const k = \"AKIA1234567890ABCDEF\";\n")
        .await
        .unwrap();
    let (clean_fid, _) = vfs
        .create(skills_id, &b"clean.ts"[..].into(), empty_sattr())
        .await
        .unwrap();
    vfs.write(clean_fid, 0, b"export const ok = 1;\n")
        .await
        .unwrap();

    assert!(skills.flush_now().await.is_err());
    assert!(try_git_sync(&bare, &["show", "refs/heads/main:bad.ts"]).is_err());

    // 2. Delete bad.ts -> clean.ts MUST recover and push cleanly!
    vfs.remove(skills_id, &b"bad.ts"[..].into()).await.unwrap();
    skills.flush_now().await.unwrap();
    assert_eq!(
        run_git_sync(&bare, &["show", "refs/heads/main:clean.ts"]),
        "export const ok = 1;\n"
    );

    // 3. Direct worktree symlink escape (e.g. created by a script or pulled from malicious repo):
    //    VFS blocks read, and secret scanner blocks commit.
    std::os::unix::fs::symlink("/etc/passwd", skills.dir().join("escape.link")).unwrap();
    assert!(matches!(
        vfs.lookup(skills_id, &b"escape.link"[..].into()).await,
        Err(nfsstat3::NFS3ERR_ACCES)
    ));
    skills.mark_dirty();
    assert!(skills.flush_now().await.is_err(), "unsafe symlink must be rejected by scanner");
    std::fs::remove_file(skills.dir().join("escape.link")).unwrap();

    // 4. Client vs Server secret rule parity check:
    //    Server blocks `AIza...` (Google API key) and `API_KEY=...` env assignments.
    //    Check if Rust client blocks them too (otherwise client pushes secrets that server blocks!).
    let (gkey_fid, _) = vfs
        .create(skills_id, &b"google.env"[..].into(), empty_sattr())
        .await
        .unwrap();
    let google_key = format!("API_KEY=supersecretvalue1234567890\nGOOGLE=AIza{}\n", "A".repeat(35));
    vfs.write(gkey_fid, 0, google_key.as_bytes()).await.unwrap();
    let gkey_res = skills.flush_now().await;
    assert!(
        gkey_res.is_err(),
        "BUG(P2 SECRET SCAN PARITY): Rust client pushed Google API key (`AIza...`) & `API_KEY=...` that the server secret scanner blocks!"
    );
}
