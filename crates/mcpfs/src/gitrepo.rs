use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fmt;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex, RwLock as StdRwLock};
use std::time::{Duration, SystemTime};

use anyhow::{Context, Result, bail};
use futures_like_refresher::TokenRefreshFn;
use tokio::process::Command;
use tokio::sync::{Mutex as AsyncMutex, Notify, RwLock as AsyncRwLock, RwLockReadGuard};
use url::Url;

use crate::client::{WorkspaceBootstrap, WorkspaceProvisioner};
use crate::config::{ResourceKind, validate_name};
use crate::secretscan::{SecretFinding, format_findings, scan_staged_index, scan_worktree};
use crate::sync_core::{
    DirtyFlushCoordinator, FlushCompletion, FlushOutcome, ProvisionDecision, RemoveDecision,
    SnapshotSlot, WorkspaceProvisionCoordinator,
};
use crate::workspace::{GitCredentialResponse, GitWorkspace, GitWorkspaceSpec};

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
    pub active_oids: HashSet<String>,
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
            active_oids: HashSet::new(),
        }
    }
}

#[derive(Clone)]
pub struct ReadOnlyRepoSpec {
    pub remote: String,
    pub token: String,
    pub branch: String,
    pub cache_dir: PathBuf,
}

impl fmt::Debug for ReadOnlyRepoSpec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ReadOnlyRepoSpec")
            .field("remote", &self.remote)
            .field("branch", &self.branch)
            .field("cache_dir", &self.cache_dir)
            .finish_non_exhaustive()
    }
}

#[derive(Clone)]
pub struct WritableRepoSpec {
    pub label: String,
    pub remote: String,
    pub token: String,
    pub branch: String,
    pub dir: PathBuf,
    pub debounce: Duration,
}

impl fmt::Debug for WritableRepoSpec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WritableRepoSpec")
            .field("label", &self.label)
            .field("remote", &self.remote)
            .field("branch", &self.branch)
            .field("dir", &self.dir)
            .field("debounce", &self.debounce)
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Copy)]
pub struct RemoteAuth<'a> {
    pub raw_url: &'a str,
    pub token: &'a str,
}

impl fmt::Debug for RemoteAuth<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RemoteAuth")
            .field("raw_url", &self.raw_url)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, Copy)]
pub struct TreeListing<'a> {
    pub head: &'a str,
    pub output: &'a str,
}

/// Manages a bare full clone of `u-<userSlug>-servers` (no partial-clone promisor).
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

impl fmt::Debug for ReadOnlyGitRepo {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ReadOnlyGitRepo")
            .field("cache_dir", &self.cache_dir)
            .field("raw_remote", &self.raw_remote)
            .field("branch", &self.branch)
            .finish_non_exhaustive()
    }
}

impl ReadOnlyGitRepo {
    pub async fn open(spec: ReadOnlyRepoSpec) -> Result<Self> {
        let branch = if spec.branch.is_empty() {
            "main".to_string()
        } else {
            spec.branch
        };
        let auth_remote = inject_basic_auth(RemoteAuth {
            raw_url: &spec.remote,
            token: &spec.token,
        })?;
        if let Some(parent) = spec.cache_dir.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }

        let repo = Self {
            cache_dir: spec.cache_dir,
            raw_remote: spec.remote,
            branch,
            git_lock: AsyncMutex::new(()),
            auth_remote: StdRwLock::new(auth_remote),
            on_auth_error: StdRwLock::new(None),
            snapshot: SnapshotSlot::new(TreeSnapshot::empty()),
            blob_cache: StdRwLock::new(HashMap::new()),
        };

        repo.init_clone().await?;
        if let Err(err) = repo.reload_snapshot().await {
            if is_corrupt_repo_error(&err) {
                tracing::warn!(
                    "corrupt servers cache detected during open, rebuilding: {}",
                    redact_url_credentials(&format!("{err:#}"))
                );
                {
                    let _guard = repo.git_lock.lock().await;
                    repo.rebuild_clean_clone_locked().await?;
                }
                repo.reload_snapshot().await?;
            } else {
                return Err(err);
            }
        }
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
        let next_remote = inject_basic_auth(RemoteAuth {
            raw_url: &self.raw_remote,
            token,
        })?;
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
            cleanup_stale_git_locks(&self.cache_dir).await;
            if self.try_reuse_existing_cache_locked(&auth_remote).await {
                return Ok(());
            }
            tracing::warn!(
                "rebuilding corrupt or unreadable servers cache at {}",
                self.cache_dir.display()
            );
        }

        self.rebuild_clean_clone_locked().await
    }

    async fn try_reuse_existing_cache_locked(&self, auth_remote: &str) -> bool {
        let is_bare = self
            .git_output(&["rev-parse", "--is-bare-repository"])
            .await
            .map(|b| String::from_utf8_lossy(&b).trim() == "true")
            .unwrap_or(false);
        if !is_bare {
            return false;
        }
        if self
            .git_output(&["remote", "set-url", "origin", auth_remote])
            .await
            .is_err()
        {
            return false;
        }
        // Self-heal caches created by older versions that enabled blobless promisor clones:
        // strip promisor config and force a clean refetch of all objects (or rebuild on failure).
        let had_promisor = self
            .git_output(&["config", "--get", "remote.origin.promisor"])
            .await
            .is_ok()
            || self
                .git_output(&["config", "--get", "remote.origin.partialclonefilter"])
                .await
                .is_ok();
        if had_promisor {
            tracing::info!(
                "migrating partial servers cache at {} to full clone",
                self.cache_dir.display()
            );
            let _ = self
                .git_output(&["config", "--unset-all", "remote.origin.promisor"])
                .await;
            let _ = self
                .git_output(&["config", "--unset-all", "remote.origin.partialclonefilter"])
                .await;
        }
        let fetch_res = if had_promisor {
            let refspec = format!("+refs/heads/{0}:refs/heads/{0}", self.branch);
            self.git_output(&["fetch", "--refetch", "origin", &refspec])
                .await
                .map(|_| ())
        } else {
            self.fetch_locked().await
        };
        match fetch_res {
            Ok(()) => {}
            Err(e) if is_unborn_branch_error(&e) => return true,
            Err(_) => return false,
        }
        let ref_name = format!("refs/heads/{}", self.branch);
        match self.git_output(&["rev-parse", "--verify", &ref_name]).await {
            Ok(bytes) => {
                let head = String::from_utf8_lossy(&bytes).trim().to_string();
                self.git_output(&["cat-file", "-t", &head]).await.is_ok()
            }
            Err(_) => true,
        }
    }

    async fn rebuild_clean_clone_locked(&self) -> Result<()> {
        let auth_remote = self.auth_remote.read().expect("remote lock").clone();
        if self.cache_dir.exists() {
            tokio::fs::remove_dir_all(&self.cache_dir).await?;
        }
        tokio::fs::create_dir_all(&self.cache_dir).await?;
        let init_branch = format!("--initial-branch={}", self.branch);
        run_git(
            None,
            &[
                "-c",
                "credential.helper=",
                "init",
                "--bare",
                &init_branch,
                &self.cache_dir.to_string_lossy(),
            ],
        )
        .await?;
        self.git_output(&["remote", "add", "origin", &auth_remote])
            .await?;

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
            self.handle_fetch_error(err).await?;
        }

        if let Err(err) = self.reload_snapshot().await {
            if is_corrupt_repo_error(&err) {
                tracing::warn!(
                    "corrupt servers cache detected during reload, rebuilding: {}",
                    redact_url_credentials(&format!("{err:#}"))
                );
                {
                    let _guard = self.git_lock.lock().await;
                    self.rebuild_clean_clone_locked().await?;
                }
                self.reload_snapshot().await?;
            } else {
                return Err(err);
            }
        }
        Ok(())
    }

    async fn handle_fetch_error(&self, err: anyhow::Error) -> Result<()> {
        if is_unborn_branch_error(&err) {
            return Ok(());
        }
        if is_corrupt_repo_error(&err) {
            tracing::warn!(
                "corrupt servers cache detected during fetch, rebuilding: {}",
                redact_url_credentials(&format!("{err:#}"))
            );
            let _guard = self.git_lock.lock().await;
            return self.rebuild_clean_clone_locked().await;
        }
        if !is_git_auth_error(&err) {
            return Err(err);
        }
        let Some(refresher) = self.on_auth_error.read().expect("refresher lock").clone() else {
            return Err(err);
        };
        let new_tok = refresher().await?;
        if new_tok.is_empty() {
            return Ok(());
        }
        self.update_token(&new_tok).await?;
        let _guard = self.git_lock.lock().await;
        if let Err(retry_err) = self.fetch_locked().await
            && !is_unborn_branch_error(&retry_err)
        {
            return Err(retry_err);
        }
        Ok(())
    }

    async fn fetch_locked(&self) -> Result<()> {
        let refspec = format!("+refs/heads/{0}:refs/heads/{0}", self.branch);
        self.git_output(&["fetch", "origin", &refspec]).await?;
        Ok(())
    }

    pub async fn reload_snapshot(&self) -> Result<()> {
        let _guard = self.git_lock.lock().await;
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

        let tree_out = self
            .git_output(&["-c", "core.quotepath=false", "ls-tree", "-r", "-l", &head])
            .await?;
        let snap = build_tree_snapshot(TreeListing {
            head: &head,
            output: &String::from_utf8_lossy(&tree_out),
        });
        let active_oids = snap.active_oids.clone();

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
        let first = {
            let _guard = self.git_lock.lock().await;
            self.git_output(&["cat-file", "blob", oid]).await
        };
        let data = match first {
            Ok(bytes) => bytes,
            Err(err) => self.retry_read_blob_with_refresh(oid, err).await?,
        };
        // Only cache the blob if this OID is still referenced by the current snapshot,
        // preventing a concurrent snapshot swap from having evicted OIDs re-inserted.
        let mut cache = self.blob_cache.write().expect("blob cache lock");
        if self.snapshot.load().active_oids.contains(oid) {
            cache.insert(oid.to_string(), data.clone());
        }
        Ok(data)
    }

    async fn retry_read_blob_with_refresh(&self, oid: &str, err: anyhow::Error) -> Result<Vec<u8>> {
        if !is_git_auth_error(&err) {
            return Err(err);
        }
        let Some(refresher) = self.on_auth_error.read().expect("refresher lock").clone() else {
            return Err(err);
        };
        let new_tok = refresher().await?;
        if new_tok.is_empty() {
            return Err(err);
        }
        self.update_token(&new_tok).await?;
        let _guard = self.git_lock.lock().await;
        self.git_output(&["cat-file", "blob", oid]).await
    }

    pub fn blob_cache_len(&self) -> usize {
        self.blob_cache.read().expect("blob cache lock").len()
    }

    async fn git_output(&self, args: &[&str]) -> Result<Vec<u8>> {
        let mut full = Vec::with_capacity(args.len() + 4);
        full.push("--git-dir");
        let dir_str = self.cache_dir.to_string_lossy().to_string();
        full.push(&dir_str);
        // Clear inherited global/system credential helpers (e.g. osxkeychain) so ephemeral
        // Artifacts tokens in the internal cache remote never fail with -25299 or leak into Keychain.
        full.push("-c");
        full.push("credential.helper=");
        full.extend_from_slice(args);
        // Use cwd="/" rather than cache_dir so git index-pack/rev-parse never fail with getcwd ENOENT.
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
    flush_done: Arc<Notify>,
    /// Serializes Git commands. NEVER held while invoking `on_auth_error` refresher
    /// callbacks (which may call `update_token` on this repo).
    git_lock: AsyncMutex<()>,
    /// Coordinates NFS worktree mutations (read lock, concurrent) against Git
    /// worktree-mutating commands like `git add`/`merge`/`rebase` (write lock).
    /// Lock ordering: always acquire `git_lock` BEFORE `worktree_lock.write()`.
    worktree_lock: AsyncRwLock<()>,
    /// Case-only renames `(from_sub, to_sub)` recorded by the VFS on case-insensitive
    /// filesystems (macOS APFS) so Git explicitly updates index casing on commit.
    pending_case_renames: StdMutex<Vec<(String, String)>>,
    last_commit: StdMutex<String>,
    last_findings: StdMutex<Vec<SecretFinding>>,
}

impl fmt::Debug for WritableGitRepo {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WritableGitRepo")
            .field("label", &self.label)
            .field("dir", &self.dir)
            .field("raw_remote", &self.raw_remote)
            .field("branch", &self.branch)
            .finish_non_exhaustive()
    }
}

impl WritableGitRepo {
    pub async fn open(spec: WritableRepoSpec) -> Result<Arc<Self>> {
        let branch = if spec.branch.is_empty() {
            "main".to_string()
        } else {
            spec.branch
        };
        let debounce = if spec.debounce.is_zero() {
            DEFAULT_WRITE_DEBOUNCE
        } else {
            spec.debounce
        };
        let auth_remote = inject_basic_auth(RemoteAuth {
            raw_url: &spec.remote,
            token: &spec.token,
        })?;
        tokio::fs::create_dir_all(&spec.dir)
            .await
            .with_context(|| format!("create worktree dir {}", spec.dir.display()))?;

        let repo = Arc::new(Self {
            label: spec.label,
            dir: spec.dir,
            raw_remote: spec.remote,
            branch,
            debounce,
            auth_remote: StdRwLock::new(auth_remote),
            on_auth_error: StdRwLock::new(None),
            coordinator: Arc::new(DirtyFlushCoordinator::new()),
            notify: Arc::new(Notify::new()),
            flush_done: Arc::new(Notify::new()),
            git_lock: AsyncMutex::new(()),
            worktree_lock: AsyncRwLock::new(()),
            pending_case_renames: StdMutex::new(Vec::new()),
            last_commit: StdMutex::new(String::new()),
            last_findings: StdMutex::new(Vec::new()),
        });

        let has_unpushed = repo.init_worktree().await?;
        Self::spawn_debouncer(repo.clone());
        if has_unpushed {
            repo.mark_dirty();
        }
        Ok(repo)
    }

    /// Acquires a shared read guard for NFS worktree I/O so concurrent NFS writes
    /// run in parallel while pausing Git index/merge/rebase worktree mutations.
    pub async fn lock_worktree_io(&self) -> RwLockReadGuard<'_, ()> {
        self.worktree_lock.read().await
    }

    /// Records a case-only rename (`Foo.md -> foo.md`) so Git updates the index
    /// casing even on case-insensitive APFS filesystems (`core.ignorecase=true`).
    pub fn record_case_only_rename(&self, from_sub: &str, to_sub: &str) {
        self.pending_case_renames
            .lock()
            .expect("case rename lock")
            .push((from_sub.to_string(), to_sub.to_string()));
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
        let next_remote = inject_basic_auth(RemoteAuth {
            raw_url: &self.raw_remote,
            token,
        })?;
        let _guard = self.git_lock.lock().await;
        *self.auth_remote.write().expect("remote lock") = next_remote.clone();
        if self.dir.join(".git").exists() && !next_remote.is_empty() {
            let _ = run_git(Some(&self.dir), &["remote", "set-url", "origin", &next_remote]).await;
        }
        Ok(())
    }

    /// Initializes or recovers the worktree. Returns `true` when unpushed local
    /// commits exist and should be pushed promptly by the debouncer.
    async fn init_worktree(&self) -> Result<bool> {
        let _guard = self.git_lock.lock().await;
        let auth_remote = self.auth_remote.read().expect("remote lock").clone();

        if !self.dir.join(".git").exists() {
            run_git(Some(&self.dir), &["init", "-b", &self.branch]).await?;
            if !auth_remote.is_empty() {
                run_git(Some(&self.dir), &["remote", "add", "origin", &auth_remote]).await?;
            }
        } else {
            let git_dir = self.dir.join(".git");
            cleanup_stale_git_locks(&git_dir).await;
            if git_dir.join("rebase-merge").exists() || git_dir.join("rebase-apply").exists() {
                tracing::warn!("aborting interrupted git rebase in {}", self.dir.display());
                let _ = run_git(Some(&self.dir), &["rebase", "--abort"]).await;
            }
            if !auth_remote.is_empty()
                && run_git(
                    Some(&self.dir),
                    &["remote", "set-url", "origin", &auth_remote],
                )
                .await
                .is_err()
            {
                let _ = run_git(Some(&self.dir), &["remote", "add", "origin", &auth_remote]).await;
            }
        }

        // Disable inherited global credential helpers (e.g. osxkeychain) on internal managed repos.
        let _ = run_git(
            Some(&self.dir),
            &["config", "--local", "--unset-all", "credential.helper"],
        )
        .await;
        let _ = run_git(
            Some(&self.dir),
            &["config", "--local", "--add", "credential.helper", ""],
        )
        .await;

        ensure_managed_git_exclude(&self.dir.join(".git")).await;

        let mut has_unpushed = false;
        if !auth_remote.is_empty() {
            match run_git(
                Some(&self.dir),
                &["-c", "credential.helper=", "fetch", "origin", &self.branch],
            )
            .await
            {
                Ok(_) => {
                    let status = run_git(Some(&self.dir), &["status", "--porcelain"])
                        .await
                        .unwrap_or_default();
                    let worktree_clean = status.iter().all(|b| b.is_ascii_whitespace());
                    let has_local_head = run_git(Some(&self.dir), &["rev-parse", "--verify", "HEAD"])
                        .await
                        .is_ok();
                    if !has_local_head {
                        if worktree_clean {
                            run_git(
                                Some(&self.dir),
                                &["checkout", "-B", &self.branch, "FETCH_HEAD"],
                            )
                            .await?;
                        }
                    } else {
                        // Only fast-forward to FETCH_HEAD when local HEAD is an ancestor of
                        // FETCH_HEAD! Never clobber unpushed local commits on daemon restart.
                        let local_is_ancestor = Command::new("git")
                            .env("GIT_TERMINAL_PROMPT", "0")
                            .current_dir(&self.dir)
                            .args(["merge-base", "--is-ancestor", "HEAD", "FETCH_HEAD"])
                            .status()
                            .await
                            .map(|s| s.success())
                            .unwrap_or(false);
                        if local_is_ancestor {
                            if worktree_clean {
                                run_git(
                                    Some(&self.dir),
                                    &["checkout", "-B", &self.branch, "FETCH_HEAD"],
                                )
                                .await?;
                            }
                        } else {
                            tracing::info!(
                                "preserving unpushed local commits in {} on startup",
                                self.label
                            );
                            has_unpushed = true;
                        }
                    }
                }
                Err(e) if is_unborn_branch_error(&e) => {
                    has_unpushed = run_git(Some(&self.dir), &["rev-parse", "--verify", "HEAD"])
                        .await
                        .is_ok();
                }
                Err(e) => return Err(e),
            }
        }

        self.refresh_head_locked().await;
        Ok(has_unpushed)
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
            const MAX_RETRY_BACKOFF: Duration = Duration::from_secs(30);
            let base_retry = repo.debounce.max(Duration::from_millis(50));
            let mut retry_backoff: Option<Duration> = None;

            loop {
                if repo.coordinator.is_closed() && !repo.coordinator.has_pending_work() {
                    break;
                }
                if let Some(delay) = retry_backoff {
                    let sleep = tokio::time::sleep(delay);
                    tokio::pin!(sleep);
                    tokio::select! {
                        () = &mut sleep => {}
                        () = repo.notify.notified() => {
                            // A new write arrived; fall through to debounce window below.
                        }
                    }
                } else {
                    repo.notify.notified().await;
                }
                if repo.coordinator.is_closed() && !repo.coordinator.has_pending_work() {
                    break;
                }
                // Wait out the write debounce window when triggered by fresh writes
                // (skip extra debounce delay when waking from a retry backoff timer
                // unless another write arrives).
                if retry_backoff.is_none() {
                    loop {
                        if repo.coordinator.is_closed() {
                            break;
                        }
                        let sleep = tokio::time::sleep(repo.debounce);
                        tokio::pin!(sleep);
                        tokio::select! {
                            () = &mut sleep => break,
                            () = repo.notify.notified() => {
                                // Debounce: reset wait window on subsequent writes.
                            }
                        }
                    }
                }
                if repo.coordinator.is_closed() && !repo.coordinator.has_pending_work() {
                    break;
                }
                match repo.flush_pending().await {
                    Ok(()) => {
                        retry_backoff = None;
                    }
                    Err(err) => {
                        tracing::warn!("auto-sync {} failed: {}", repo.label, err);
                        if !repo.last_findings().is_empty() {
                            // Secret-scan block requires user remediation; do not spin.
                            retry_backoff = None;
                        } else if !repo.coordinator.is_closed() {
                            // Transient network / 5xx / 429 error: retry with bounded backoff
                            // so commits never stay wedged forever after the outage clears.
                            retry_backoff = Some(match retry_backoff {
                                Some(prev) => prev.saturating_mul(2).min(MAX_RETRY_BACKOFF),
                                None => base_retry,
                            });
                        }
                    }
                }
                if repo.coordinator.is_closed() && !repo.coordinator.has_pending_work() {
                    break;
                }
            }
        });
    }

    async fn flush_pending(&self) -> Result<()> {
        let Some(ticket) = self.coordinator.try_begin_flush() else {
            return Ok(());
        };
        let res = self.execute_flush().await;
        let outcome = if res.is_ok() {
            FlushOutcome::Succeeded
        } else {
            FlushOutcome::Failed
        };
        let completion = self.coordinator.finish_flush(ticket, outcome);
        self.flush_done.notify_waiters();
        if completion == FlushCompletion::NewerWritesPending {
            self.notify.notify_one();
        }
        res
    }

    /// Runs the pre-commit Varlock secret scanner, commits changes, and pushes to Artifacts.
    /// If another flush is already in flight, waits on `flush_done` (never contending on
    /// `git_lock`) and drains any remaining dirty writes before returning so callers
    /// (including shutdown) have a strict durability barrier.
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
                    let outcome = if res.is_ok() {
                        FlushOutcome::Succeeded
                    } else {
                        FlushOutcome::Failed
                    };
                    let completion = self.coordinator.finish_flush(t, outcome);
                    self.flush_done.notify_waiters();
                    res?;
                    if completion == FlushCompletion::UpToDate {
                        return Ok(());
                    }
                }
                None => {
                    if forced_once && !self.coordinator.has_pending_work() {
                        return Ok(());
                    }
                    let done = self.flush_done.notified();
                    tokio::pin!(done);
                    done.as_mut().enable();
                    if !self.coordinator.is_flushing() {
                        continue;
                    }
                    done.await;
                }
            }
        }
    }

    async fn execute_flush(&self) -> Result<()> {
        let needs_push = {
            let _guard = self.git_lock.lock().await;
            let has_case_renames = !self
                .pending_case_renames
                .lock()
                .expect("case rename lock")
                .is_empty();
            let status = run_git(Some(&self.dir), &["status", "--porcelain"]).await?;
            if status.iter().all(|b| b.is_ascii_whitespace()) && !has_case_renames {
                self.last_findings.lock().expect("findings lock").clear();
                self.has_unpushed_commits_locked().await
            } else {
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

                let committed = self.stage_and_commit_locked().await?;
                committed || self.has_unpushed_commits_locked().await
            }
        };

        if !needs_push {
            return Ok(());
        }

        // First push attempt under `git_lock`. If it fails with an auth error,
        // release `git_lock` BEFORE invoking `on_auth_error` so token refreshers
        // that call `update_token()` never self-deadlock on `git_lock`.
        let first_err = {
            let _guard = self.git_lock.lock().await;
            match self.push_committed_locked().await {
                Ok(()) => return Ok(()),
                Err(err) => err,
            }
        };

        if !is_git_auth_error(&first_err) {
            return Err(first_err);
        }

        if !self.refresh_token_unlocked().await? {
            return Err(first_err);
        }

        let _guard = self.git_lock.lock().await;
        self.push_committed_locked().await
    }

    async fn stage_and_commit_locked(&self) -> Result<bool> {
        let _wt_guard = self.worktree_lock.write().await;

        let case_renames: Vec<(String, String)> = {
            let mut list = self.pending_case_renames.lock().expect("case rename lock");
            std::mem::take(&mut *list)
        };
        for (from_sub, to_sub) in &case_renames {
            let _ = run_git(
                Some(&self.dir),
                &["rm", "-r", "--cached", "--ignore-unmatch", "--", from_sub],
            )
            .await;
            let _ = run_git(
                Some(&self.dir),
                &["-c", "core.ignorecase=false", "add", "--", to_sub],
            )
            .await;
        }

        run_git(Some(&self.dir), &["add", "-A"]).await?;
        let staged_clean = Command::new("git")
            .env("GIT_TERMINAL_PROMPT", "0")
            .current_dir(&self.dir)
            .arg("-C")
            .arg(&self.dir)
            .args(["diff", "--cached", "--quiet"])
            .status()
            .await
            .map(|s| s.success())
            .unwrap_or(false);
        if staged_clean {
            return Ok(false);
        }

        // Re-scan the exact immutable Git index blobs after `git add -A` so a
        // concurrent write racing between `scan_worktree` and `git add` cannot
        // smuggle a secret or unsafe symlink into the commit.
        let dir_for_staged_scan = self.dir.clone();
        let staged_findings =
            tokio::task::spawn_blocking(move || scan_staged_index(&dir_for_staged_scan))
                .await
                .context("join staged secret scanner task")??;
        if !staged_findings.is_empty() {
            self.unstage_all_locked().await;
            let summary = format_findings(&staged_findings);
            tracing::warn!(
                "[secret-scan] REFUSED staged commit in {}: {}",
                self.label,
                summary
            );
            *self.last_findings.lock().expect("findings lock") = staged_findings;
            bail!("secret detected in {}: {}", self.label, summary);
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
        Ok(true)
    }

    async fn unstage_all_locked(&self) {
        if run_git(Some(&self.dir), &["reset", "--mixed", "--quiet"])
            .await
            .is_err()
        {
            let _ = run_git(Some(&self.dir), &["rm", "-r", "--cached", "--quiet", "."]).await;
        }
    }

    async fn has_unpushed_commits_locked(&self) -> bool {
        let auth_remote = self.auth_remote.read().expect("remote lock").clone();
        if auth_remote.is_empty() {
            return false;
        }
        let Ok(local_head) = run_git(Some(&self.dir), &["rev-parse", "--verify", "HEAD"]).await
        else {
            return false;
        };
        let remote_ref = format!("refs/remotes/origin/{}", self.branch);
        match run_git(Some(&self.dir), &["rev-parse", "--verify", &remote_ref]).await {
            Ok(remote_head) => local_head != remote_head,
            Err(_) => true,
        }
    }

    /// Invokes `on_auth_error` WITHOUT holding `self.git_lock`, then updates the
    /// remote URL under `git_lock`. Returns `Ok(true)` if a non-empty fresh token
    /// was installed.
    async fn refresh_token_unlocked(&self) -> Result<bool> {
        let Some(refresher) = self.on_auth_error.read().expect("refresher lock").clone() else {
            return Ok(false);
        };
        let new_tok = refresher().await?;
        if new_tok.is_empty() {
            return Ok(false);
        }
        self.update_token(&new_tok).await?;
        Ok(true)
    }

    async fn push_committed_locked(&self) -> Result<()> {
        let auth_remote = self.auth_remote.read().expect("remote lock").clone();
        if auth_remote.is_empty() {
            return Ok(());
        }
        let push_ref = format!("HEAD:{}", self.branch);
        const MAX_RECONCILE_ATTEMPTS: usize = 3;
        for attempt in 0..MAX_RECONCILE_ATTEMPTS {
            match run_git(
                Some(&self.dir),
                &["-c", "credential.helper=", "push", "-u", "origin", &push_ref],
            )
            .await
            {
                Ok(_) => return Ok(()),
                Err(push_err) if is_non_fast_forward_error(&push_err) => {
                    if attempt + 1 >= MAX_RECONCILE_ATTEMPTS {
                        return Err(push_err);
                    }
                    self.rebase_or_resolve_conflict_locked().await?;
                }
                Err(push_err) => return Err(push_err),
            }
        }
        Ok(())
    }

    async fn rebase_or_resolve_conflict_locked(&self) -> Result<()> {
        // Fetch latest remote branch outside worktree write lock first.
        run_git(
            Some(&self.dir),
            &["-c", "credential.helper=", "fetch", "origin", &self.branch],
        )
        .await?;

        let _wt_guard = self.worktree_lock.write().await;
        if run_git(
            Some(&self.dir),
            &[
                "-c",
                "user.name=mcpfs",
                "-c",
                "user.email=mcpfs@local",
                "rebase",
                "--autostash",
                "FETCH_HEAD",
            ],
        )
        .await
        .is_ok()
        {
            self.refresh_head_locked().await;
            return Ok(());
        }

        // Rebase hit a content or delete-vs-modify conflict. Abort cleanly so no
        // conflict markers are left behind, then perform lossless reconciliation:
        // preserve remote's canonical version and write conflicting local edits
        // to `<stem>.conflict-<short_sha>.<ext>` (or restore local file if remote
        // deleted it) so zero data is lost and sync never wedges.
        let _ = run_git(Some(&self.dir), &["rebase", "--abort"]).await;
        self.resolve_divergent_conflict_lossless_locked().await?;
        self.refresh_head_locked().await;
        Ok(())
    }

    async fn resolve_divergent_conflict_lossless_locked(&self) -> Result<()> {
        let local_head = String::from_utf8_lossy(
            &run_git(Some(&self.dir), &["rev-parse", "--verify", "HEAD"]).await?,
        )
        .trim()
        .to_string();
        let remote_head = String::from_utf8_lossy(
            &run_git(Some(&self.dir), &["rev-parse", "--verify", "FETCH_HEAD"]).await?,
        )
        .trim()
        .to_string();
        let short_local = &local_head[..local_head.len().min(7)];

        let merge_base = run_git(Some(&self.dir), &["merge-base", &remote_head, &local_head])
            .await
            .ok()
            .map(|b| String::from_utf8_lossy(&b).trim().to_string())
            .filter(|s| !s.is_empty());

        let local_changes = self
            .collect_tree_changes_locked(merge_base.as_deref(), &local_head)
            .await?;
        let remote_touched: HashSet<String> = match &merge_base {
            Some(base) => self
                .collect_touched_paths_locked(base, &remote_head)
                .await?,
            None => self.list_tree_paths_locked(&remote_head).await?,
        };

        // Snapshot all locally added/modified blobs from `local_head` before resetting.
        struct LocalBlob {
            bytes: Vec<u8>,
            executable: bool,
        }
        let mut local_blobs: HashMap<String, LocalBlob> = HashMap::new();
        for (path, is_delete) in &local_changes {
            if *is_delete {
                continue;
            }
            let spec = format!("{local_head}:{path}");
            if let Ok(bytes) = run_git(Some(&self.dir), &["show", &spec]).await {
                let executable = run_git(Some(&self.dir), &["ls-tree", &local_head, "--", path])
                    .await
                    .map(|out| String::from_utf8_lossy(&out).starts_with("100755"))
                    .unwrap_or(false);
                local_blobs.insert(path.clone(), LocalBlob { bytes, executable });
            }
        }

        // Move branch cleanly onto remote HEAD.
        run_git(Some(&self.dir), &["reset", "--hard", &remote_head]).await?;

        // Re-apply every local change losslessly on top of remote HEAD.
        for (path, is_delete) in &local_changes {
            let abs = self.dir.join(path);
            if *is_delete {
                // Only delete if remote didn't modify the file; otherwise keep remote's edits.
                if !remote_touched.contains(path) && abs.exists() {
                    let _ = tokio::fs::remove_file(&abs).await;
                }
                continue;
            }
            let Some(blob) = local_blobs.get(path) else {
                continue;
            };
            let target_abs = if abs.is_file() {
                let existing = tokio::fs::read(&abs).await.unwrap_or_default();
                if existing == blob.bytes {
                    continue;
                }
                if remote_touched.contains(path) {
                    // Both sides modified the same file differently: keep remote at `path`
                    // and preserve local edit alongside it as a conflict copy.
                    let conflict_rel = conflict_copy_path(path, short_local);
                    tracing::warn!(
                        "sync conflict on {} in {}; preserving local edit at {}",
                        path,
                        self.label,
                        conflict_rel
                    );
                    self.dir.join(conflict_rel)
                } else {
                    abs
                }
            } else {
                // Either newly added locally, or remote deleted while local modified it:
                // restore local edit directly at its original path.
                abs
            };
            if let Some(parent) = target_abs.parent() {
                tokio::fs::create_dir_all(parent).await?;
            }
            tokio::fs::write(&target_abs, &blob.bytes).await?;
            let mode = if blob.executable { 0o755 } else { 0o644 };
            let _ = tokio::fs::set_permissions(&target_abs, std::fs::Permissions::from_mode(mode))
                .await;
        }

        run_git(Some(&self.dir), &["add", "-A"]).await?;
        let staged_clean = Command::new("git")
            .env("GIT_TERMINAL_PROMPT", "0")
            .current_dir(&self.dir)
            .arg("-C")
            .arg(&self.dir)
            .args(["diff", "--cached", "--quiet"])
            .status()
            .await
            .map(|s| s.success())
            .unwrap_or(false);
        if !staged_clean {
            let msg = format!(
                "mcpfs: resolve sync conflict in {} ({})",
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
        }
        Ok(())
    }

    async fn collect_tree_changes_locked(
        &self,
        base: Option<&str>,
        target: &str,
    ) -> Result<Vec<(String, bool)>> {
        if let Some(base_sha) = base {
            let out = run_git(
                Some(&self.dir),
                &["diff", "--name-status", "--no-renames", "-z", base_sha, target],
            )
            .await?;
            let mut changes = Vec::new();
            let mut parts = out.split(|&b| b == 0).filter(|s| !s.is_empty());
            while let Some(status_bytes) = parts.next() {
                let Some(path_bytes) = parts.next() else {
                    break;
                };
                let status = String::from_utf8_lossy(status_bytes);
                let path = String::from_utf8_lossy(path_bytes).into_owned();
                changes.push((path, status.starts_with('D')));
            }
            Ok(changes)
        } else {
            let paths = self.list_tree_paths_locked(target).await?;
            Ok(paths.into_iter().map(|p| (p, false)).collect())
        }
    }

    async fn collect_touched_paths_locked(&self, base: &str, target: &str) -> Result<HashSet<String>> {
        let out = run_git(
            Some(&self.dir),
            &["diff", "--name-only", "-z", base, target],
        )
        .await?;
        Ok(out
            .split(|&b| b == 0)
            .filter(|s| !s.is_empty())
            .map(|s| String::from_utf8_lossy(s).into_owned())
            .collect())
    }

    async fn list_tree_paths_locked(&self, treeish: &str) -> Result<HashSet<String>> {
        let out = run_git(
            Some(&self.dir),
            &["ls-tree", "-r", "--name-only", "-z", treeish],
        )
        .await?;
        Ok(out
            .split(|&b| b == 0)
            .filter(|s| !s.is_empty())
            .map(|s| String::from_utf8_lossy(s).into_owned())
            .collect())
    }

    pub async fn pull_if_clean(&self) -> Result<()> {
        if self.coordinator.has_pending_work() {
            return Ok(());
        }
        let auth_remote = self.auth_remote.read().expect("remote lock").clone();
        if auth_remote.is_empty() {
            return Ok(());
        }

        let fetch_err = {
            let _guard = self.git_lock.lock().await;
            let status = run_git(Some(&self.dir), &["status", "--porcelain"]).await?;
            if !status.iter().all(|b| b.is_ascii_whitespace()) {
                return Ok(());
            }
            run_git(
                Some(&self.dir),
                &["-c", "credential.helper=", "fetch", "origin", &self.branch],
            )
            .await
            .err()
        };

        if let Some(err) = fetch_err {
            if is_unborn_branch_error(&err) {
                return Ok(());
            }
            if !is_git_auth_error(&err) && !is_git_repo_not_found_error(&err) {
                return Err(err);
            }
            // Refresh token / bootstrap WITHOUT holding `git_lock` to prevent self-deadlock.
            // If the workspace was deleted remotely, bootstrap refresh unmounts it locally
            // and the refresher returns an error without recreating it.
            if !self.refresh_token_unlocked().await? {
                return Ok(());
            }
            let _guard = self.git_lock.lock().await;
            match run_git(
                Some(&self.dir),
                &["-c", "credential.helper=", "fetch", "origin", &self.branch],
            )
            .await
            {
                Ok(_) => {}
                Err(retry_err) if is_unborn_branch_error(&retry_err) => return Ok(()),
                Err(retry_err) => return Err(retry_err),
            }
        }

        let _guard = self.git_lock.lock().await;
        let _wt_guard = self.worktree_lock.write().await;

        // Re-check dirty state AFTER network fetch completes and under worktree write lock
        // so a concurrent NFS write is never clobbered by merge/checkout.
        if self.coordinator.has_pending_work() {
            return Ok(());
        }
        let post_fetch_status = run_git(Some(&self.dir), &["status", "--porcelain"]).await?;
        if !post_fetch_status.iter().all(|b| b.is_ascii_whitespace()) {
            return Ok(());
        }

        let has_local_head = run_git(Some(&self.dir), &["rev-parse", "--verify", "HEAD"])
            .await
            .is_ok();
        if has_local_head {
            let _ = run_git(Some(&self.dir), &["merge", "--ff-only", "FETCH_HEAD"]).await;
        } else {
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
        self.notify.notify_waiters();
        let res = self.flush_now().await;
        self.notify.notify_waiters();
        res
    }

    /// Stop the background flusher immediately without attempting a final push.
    /// Used when unmounting a workspace that was deleted remotely or revoked from
    /// this session's `/access` scope.
    pub fn shutdown_without_flush(&self) {
        self.coordinator.close();
        self.notify.notify_waiters();
    }
}

type NamedTokenRefresher = Arc<dyn Fn(String) -> BoxFuture<'static, Result<String>> + Send + Sync>;

/// Coordinates Git-native workspaces exposed under `/Users/Shared/mcpfs/workspace/<name>/<branch>`.
///
/// Each workspace is a real Git repository at `<root_dir>/<name>/main/` (with sibling worktrees
/// such as `<root_dir>/<name>/feat-1/` created directly via `git worktree` / `git twig`).
pub struct WorkspaceRegistry {
    root_dir: PathBuf,
    debounce: Duration,
    provisioner: Option<Arc<dyn WorkspaceProvisioner>>,
    mcpfs_bin: Option<PathBuf>,
    coordinator: WorkspaceProvisionCoordinator<Arc<GitWorkspace>>,
    waiters: StdMutex<HashMap<String, Arc<Notify>>>,
    token_refresher: StdRwLock<Option<NamedTokenRefresher>>,
}

impl fmt::Debug for WorkspaceRegistry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WorkspaceRegistry")
            .field("root_dir", &self.root_dir)
            .field("debounce", &self.debounce)
            .field("workspaces", &self.coordinator.names())
            .finish_non_exhaustive()
    }
}

impl WorkspaceRegistry {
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
            mcpfs_bin: None,
            coordinator: WorkspaceProvisionCoordinator::new(),
            waiters: StdMutex::new(HashMap::new()),
            token_refresher: StdRwLock::new(None),
        }
    }

    pub fn with_mcpfs_bin(mut self, bin: PathBuf) -> Self {
        self.mcpfs_bin = Some(bin);
        self
    }

    pub fn set_token_refresher(&self, refresher: NamedTokenRefresher) {
        *self.token_refresher.write().expect("ws refresher lock") = Some(refresher.clone());
        for entry in self.coordinator.values() {
            let r = refresher.clone();
            let ws_name = entry.name;
            entry
                .value
                .set_token_refresher(Arc::new(move || r(ws_name.clone())));
        }
    }

    pub async fn sync_from_bootstrap(&self, items: &[WorkspaceBootstrap]) -> Result<()> {
        let mut active_names: HashSet<&str> = HashSet::new();
        for ws in items {
            if validate_name(ResourceKind::Workspace, &ws.name).is_err() {
                continue;
            }
            active_names.insert(ws.name.as_str());
            match self.coordinator.begin_ensure(&ws.name) {
                ProvisionDecision::Existing(existing) => {
                    if !ws.token.is_empty() {
                        existing.update_token(&ws.token, &ws.expires_at);
                    }
                }
                ProvisionDecision::InFlight => {
                    // Never resurrect a workspace currently being removed or duplicate
                    // an in-flight provision.
                    continue;
                }
                ProvisionDecision::MustProvision(ticket) => {
                    match self.open_workspace_repo(ws).await {
                        Ok(repo) => {
                            self.coordinator.finish_success(&ws.name, ticket, repo);
                        }
                        Err(e) => {
                            self.coordinator.finish_failure(&ws.name, ticket);
                            tracing::warn!("mount workspace {} failed: {}", ws.name, e);
                        }
                    }
                    self.wake_waiters(&ws.name);
                }
            }
        }

        // Unmount workspaces that were deleted remotely or revoked from this session's
        // `/access` scope so stale mounts and tokens do not linger locally.
        for mounted in self.coordinator.names() {
            if !active_names.contains(mounted.as_str()) {
                self.unmount_local_workspace(&mounted).await;
            }
        }
        Ok(())
    }

    async fn unmount_local_workspace(&self, name: &str) {
        let existing = match self.coordinator.begin_remove(name) {
            RemoveDecision::Proceed(repo) => repo,
            RemoveDecision::InFlight => return,
        };
        if let Some(repo) = existing
            && let Err(e) = repo.remove_local_dirs().await
        {
            tracing::warn!(
                "unmount workspace dir {}: {}",
                repo.container_dir().display(),
                e
            );
        }
        self.coordinator.finish_remove(name);
        self.wake_waiters(name);
    }

    async fn open_workspace_repo(&self, ws: &WorkspaceBootstrap) -> Result<Arc<GitWorkspace>> {
        let container_dir = self.root_dir.join(&ws.name);
        let repo = GitWorkspace::open(GitWorkspaceSpec {
            name: ws.name.clone(),
            remote: ws.remote.clone(),
            token: ws.token.clone(),
            expires_at: ws.expires_at.clone(),
            default_branch: "main".to_string(),
            container_dir,
            mcpfs_bin: self.mcpfs_bin.clone(),
        })
        .await?;

        if let Some(refresher) = self.token_refresher.read().expect("ws refresher").clone() {
            let ws_name = ws.name.clone();
            repo.set_token_refresher(Arc::new(move || refresher(ws_name.clone())));
        }
        Ok(repo)
    }

    pub fn register_local(&self, name: impl Into<String>, repo: Arc<GitWorkspace>) {
        self.coordinator.insert_ready(name.into(), repo);
    }

    pub fn get(&self, name: &str) -> Option<Arc<GitWorkspace>> {
        self.coordinator.get(name)
    }

    pub fn names(&self) -> Vec<String> {
        self.coordinator.names()
    }

    /// Resolves a short-lived Git credential ONLY when `(protocol, host, path)` matches a mounted
    /// workspace. On `action == "erase"`, invalidates the cached token so the next `get` refreshes.
    pub async fn handle_git_credential(
        &self,
        req: &crate::workspace::GitCredentialRequest,
    ) -> GitCredentialResponse {
        for entry in self.coordinator.values() {
            if entry
                .value
                .matches_remote(&req.protocol, &req.host, &req.path)
            {
                if req.action == "erase" {
                    entry.value.invalidate_cached_token();
                    return GitCredentialResponse {
                        matched: true,
                        username: String::new(),
                        password: String::new(),
                    };
                }
                match entry.value.credential(false).await {
                    Ok((username, password)) => {
                        return GitCredentialResponse {
                            matched: true,
                            username,
                            password,
                        };
                    }
                    Err(err) => {
                        tracing::warn!(
                            "workspace/{} credential lookup failed: {}",
                            entry.name,
                            redact_url_credentials(&format!("{err:#}"))
                        );
                        return GitCredentialResponse::default();
                    }
                }
            }
        }
        GitCredentialResponse::default()
    }

    async fn wait_until_not_busy(&self, name: &str) {
        let notify = {
            let mut waiters = self.waiters.lock().expect("waiters lock");
            waiters
                .entry(name.to_string())
                .or_insert_with(|| Arc::new(Notify::new()))
                .clone()
        };
        let notified = notify.notified();
        tokio::pin!(notified);
        // Register in Notify's wait queue BEFORE re-checking is_busy so a
        // concurrent finish_success/finish_failure/finish_remove cannot drop our wakeup.
        notified.as_mut().enable();
        if !self.coordinator.is_busy(name) {
            return;
        }
        notified.await;
    }

    fn wake_waiters(&self, name: &str) {
        if let Some(n) = self.waiters.lock().expect("waiters lock").remove(name) {
            n.notify_waiters();
        }
    }

    /// Idempotently provisions `workspace/<name>/` via `POST /api/workspaces/:name`
    /// with single-flight coalescing across concurrent `mkdir` and `remove` calls.
    pub async fn ensure_workspace(&self, name: &str) -> Result<Arc<GitWorkspace>> {
        validate_name(ResourceKind::Workspace, name)?;

        loop {
            match self.coordinator.begin_ensure(name) {
                ProvisionDecision::Existing(repo) => return Ok(repo),
                ProvisionDecision::InFlight => {
                    self.wait_until_not_busy(name).await;
                }
                ProvisionDecision::MustProvision(ticket) => {
                    let result = self.provision_and_mount(name).await;
                    match result {
                        Ok(repo) => {
                            self.coordinator.finish_success(name, ticket, repo.clone());
                            self.wake_waiters(name);
                            return Ok(repo);
                        }
                        Err(err) => {
                            self.coordinator.finish_failure(name, ticket);
                            self.wake_waiters(name);
                            return Err(err);
                        }
                    }
                }
            }
        }
    }

    async fn provision_and_mount(&self, name: &str) -> Result<Arc<GitWorkspace>> {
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
        let container_dir = self.root_dir.join(&ws.name);
        let repo = GitWorkspace::open(GitWorkspaceSpec {
            name: ws.name.clone(),
            remote: ws.remote.clone(),
            token: ws.token.clone(),
            expires_at: ws.expires_at.clone(),
            default_branch: "main".to_string(),
            container_dir,
            mcpfs_bin: self.mcpfs_bin.clone(),
        })
        .await?;
        if let Some(refresher) = self.token_refresher.read().expect("ws refresher").clone() {
            let ws_name = ws.name.clone();
            repo.set_token_refresher(Arc::new(move || refresher(ws_name.clone())));
        }
        Ok(repo)
    }

    pub async fn remove_workspace(&self, name: &str) -> Result<()> {
        validate_name(ResourceKind::Workspace, name)?;
        let existing = loop {
            match self.coordinator.begin_remove(name) {
                RemoveDecision::Proceed(repo) => break repo,
                RemoveDecision::InFlight => {
                    self.wait_until_not_busy(name).await;
                }
            }
        };

        // Delete remotely FIRST so a transient server/network error never destroys
        // the local worktree or drops unpushed local data.
        if let Some(prov) = &self.provisioner
            && let Err(err) = prov.delete_workspace(name).await
        {
            self.coordinator.abort_remove(name, existing);
            self.wake_waiters(name);
            return Err(err);
        }

        if let Some(repo) = existing
            && let Err(e) = repo.remove_local_dirs().await
        {
            tracing::warn!(
                "remove workspace dir {}: {}",
                repo.container_dir().display(),
                e
            );
        }

        self.coordinator.finish_remove(name);
        self.wake_waiters(name);
        Ok(())
    }

    /// Safely runs `git fetch --prune origin` on all mounted workspaces without touching
    /// any working trees, index, or `HEAD`.
    pub async fn pull_all(&self) {
        for entry in self.coordinator.values() {
            if let Err(e) = entry.value.fetch_remote().await {
                tracing::warn!(
                    "fetch workspace/{} failed: {}",
                    entry.name,
                    redact_url_credentials(&format!("{e:#}"))
                );
            }
        }
    }

    /// No-op for Git-native workspaces (agents own commits and pushes explicitly).
    pub async fn flush_all(&self) {}

    /// No-op for Git-native workspaces (no background auto-commit flusher).
    pub async fn close_all(&self) {}
}

pub use crate::config::redact_url_credentials;

fn conflict_copy_path(rel_path: &str, short_sha: &str) -> String {
    let (dir, base) = match rel_path.rsplit_once('/') {
        Some((d, b)) => (Some(d), b),
        None => (None, rel_path),
    };
    let conflict_name = match base.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() => format!("{stem}.conflict-{short_sha}.{ext}"),
        _ => format!("{base}.conflict-{short_sha}"),
    };
    match dir {
        Some(d) => format!("{d}/{conflict_name}"),
        None => conflict_name,
    }
}

async fn ensure_managed_git_exclude(git_dir: &Path) {
    const MARKER_START: &str = "# BEGIN mcpfs managed excludes";
    const MARKER_END: &str = "# END mcpfs managed excludes";
    const MANAGED_BLOCK: &str = "# BEGIN mcpfs managed excludes\n.DS_Store\n._*\n*.swp\n*.swo\n*~\n# END mcpfs managed excludes\n";

    let info_dir = git_dir.join("info");
    if tokio::fs::create_dir_all(&info_dir).await.is_err() {
        return;
    }
    let exclude_path = info_dir.join("exclude");
    let existing = tokio::fs::read_to_string(&exclude_path)
        .await
        .unwrap_or_default();
    if existing.contains(MARKER_START) && existing.contains(MARKER_END) {
        return;
    }
    let mut updated = existing;
    if !updated.is_empty() && !updated.ends_with('\n') {
        updated.push('\n');
    }
    updated.push_str(MANAGED_BLOCK);
    let _ = tokio::fs::write(&exclude_path, updated).await;
}

async fn cleanup_stale_git_locks(git_dir: &Path) {
    for rel in [
        "index.lock",
        "HEAD.lock",
        "config.lock",
        "shallow.lock",
        "packed-refs.lock",
    ] {
        let lock_path = git_dir.join(rel);
        if tokio::fs::try_exists(&lock_path).await.unwrap_or(false) {
            tracing::warn!("removing stale git lockfile {}", lock_path.display());
            let _ = tokio::fs::remove_file(&lock_path).await;
        }
    }
    // Recursively clean any stale ref lockfiles under `.git/refs/` (e.g. `refs/heads/main.lock`).
    let refs_dir = git_dir.join("refs");
    let mut stack = vec![refs_dir];
    while let Some(dir) = stack.pop() {
        let Ok(mut rd) = tokio::fs::read_dir(&dir).await else {
            continue;
        };
        while let Ok(Some(entry)) = rd.next_entry().await {
            let path = entry.path();
            let Ok(ft) = entry.file_type().await else {
                continue;
            };
            if ft.is_dir() {
                stack.push(path);
            } else if ft.is_file()
                && path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.ends_with(".lock"))
            {
                tracing::warn!("removing stale git ref lockfile {}", path.display());
                let _ = tokio::fs::remove_file(&path).await;
            }
        }
    }
}

pub fn inject_basic_auth(auth: RemoteAuth<'_>) -> Result<String> {
    if auth.raw_url.is_empty() || auth.token.is_empty() {
        return Ok(auth.raw_url.to_string());
    }
    let secret = auth.token.split("?expires=").next().unwrap_or(auth.token);
    let safe_raw = redact_url_credentials(auth.raw_url);
    let mut u =
        Url::parse(auth.raw_url).with_context(|| format!("invalid remote url {safe_raw:?}"))?;
    u.set_username("x")
        .map_err(|()| anyhow::anyhow!("cannot set basic auth username on {safe_raw:?}"))?;
    u.set_password(Some(secret))
        .map_err(|()| anyhow::anyhow!("cannot set basic auth password on {safe_raw:?}"))?;
    Ok(u.to_string())
}

pub use crate::workspace::git_exec::{
    is_corrupt_repo_error, is_git_auth_error, is_git_repo_not_found_error, run_git,
};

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

pub fn build_tree_snapshot(listing: TreeListing<'_>) -> TreeSnapshot {
    let mut files = HashMap::new();
    let mut dir_sets: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    dir_sets.insert(String::new(), BTreeSet::new());

    for line in listing.output.lines() {
        if let Some(entry) = parse_tree_line(line) {
            register_ancestors(&mut dir_sets, &entry.path);
            files.insert(entry.path.clone(), entry);
        }
    }

    let dirs = dir_sets
        .into_iter()
        .map(|(k, set)| (k, set.into_iter().collect()))
        .collect();
    let active_oids = files.values().map(|e| e.oid.clone()).collect();

    TreeSnapshot {
        head: listing.head.to_string(),
        loaded_at: SystemTime::now(),
        files,
        dirs,
        active_oids,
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
    if !(raw.len() >= 2 && raw.starts_with('"') && raw.ends_with('"')) {
        return raw.to_string();
    }
    let inner = &raw[1..raw.len() - 1];
    let bytes = inner.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'\\' || i + 1 >= bytes.len() {
            decoded.push(bytes[i]);
            i += 1;
            continue;
        }
        let next = bytes[i + 1];
        if (b'0'..=b'3').contains(&next) && i + 3 < bytes.len() {
            let d1 = bytes[i + 2];
            let d2 = bytes[i + 3];
            if (b'0'..=b'7').contains(&d1) && (b'0'..=b'7').contains(&d2) {
                let val = ((next - b'0') << 6) | ((d1 - b'0') << 3) | (d2 - b'0');
                decoded.push(val);
                i += 4;
                continue;
            }
        }
        let unescaped = match next {
            b'a' => 0x07,
            b'b' => 0x08,
            b'f' => 0x0C,
            b'n' => b'\n',
            b'r' => b'\r',
            b't' => b'\t',
            b'v' => 0x0B,
            b'\\' => b'\\',
            b'"' => b'"',
            other => other,
        };
        decoded.push(unescaped);
        i += 2;
    }
    String::from_utf8(decoded).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
}
