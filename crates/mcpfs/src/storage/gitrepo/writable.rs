use std::collections::{HashMap, HashSet};
use std::fmt;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex, RwLock as StdRwLock};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use tokio::process::Command;
use tokio::sync::{Mutex as AsyncMutex, Notify, RwLock as AsyncRwLock, RwLockReadGuard};

use super::{DEFAULT_WRITE_DEBOUNCE, TokenRefreshFn};
use super::tree::{
    RemoteAuth, WritableRepoSpec, cleanup_stale_git_locks, conflict_copy_path,
    ensure_managed_git_exclude, inject_basic_auth, is_git_auth_error, is_git_repo_not_found_error,
    is_non_fast_forward_error, is_unborn_branch_error, run_git,
};
use crate::secretscan::{SecretFinding, format_findings, scan_staged_index, scan_worktree};
use crate::sync_core::{DirtyFlushCoordinator, FlushCompletion, FlushOutcome};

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


