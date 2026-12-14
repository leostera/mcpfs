use std::collections::HashMap;
use std::fmt;
use std::path::PathBuf;
use std::sync::{Arc, RwLock as StdRwLock};

use anyhow::Result;
use tokio::sync::Mutex as AsyncMutex;

use super::TokenRefreshFn;
use super::tree::{
    ReadOnlyRepoSpec, RemoteAuth, TreeListing, TreeSnapshot, build_tree_snapshot,
    cleanup_stale_git_locks, inject_basic_auth, is_corrupt_repo_error, is_git_auth_error,
    is_unborn_branch_error, redact_url_credentials, run_git,
};
use crate::sync_core::SnapshotSlot;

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


