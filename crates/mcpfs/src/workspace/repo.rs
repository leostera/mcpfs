use std::fmt;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock as StdRwLock};

use anyhow::{Context, Result, bail};
use futures_core_future::BoxFuture;
use tokio::sync::Mutex as TokioMutex;
use url::Url;

use crate::gitrepo::{
    is_corrupt_repo_error, is_git_auth_error, redact_url_credentials, run_git,
};

mod futures_core_future {
    use std::future::Future;
    use std::pin::Pin;
    pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;
}

pub type WorkspaceTokenRefresher = Arc<dyn Fn() -> BoxFuture<'static, Result<String>> + Send + Sync>;

#[derive(Debug, Clone)]
pub struct GitWorkspaceSpec {
    pub name: String,
    pub remote: String,
    pub token: String,
    pub default_branch: String,
    /// Container directory (`<worktrees_dir>/workspace/<name>`) holding `<branch>/` worktrees.
    pub container_dir: PathBuf,
    /// Optional explicit path to the `mcpfs` binary used in `credential.helper` and `pre-push`.
    /// When `None`, resolves `std::env::current_exe()` or falls back to `"mcpfs"`.
    pub mcpfs_bin: Option<PathBuf>,
}

/// Real Git-native workspace rooted at `<container_dir>/<default_branch>` (default `main`),
/// allowing sibling worktrees (`<container_dir>/feat-1`, etc.) right beside it.
///
/// Never auto-commits, never writes tokens into `.git/config`, and never modifies working trees
/// during background `git fetch --prune`.
pub struct GitWorkspace {
    name: String,
    default_branch: String,
    container_dir: PathBuf,
    main_dir: PathBuf,
    clean_remote: String,
    remote_host: String,
    remote_path: String,
    mcpfs_bin: String,
    token: StdRwLock<String>,
    head_commit: StdRwLock<String>,
    git_lock: TokioMutex<()>,
    token_refresher: StdRwLock<Option<WorkspaceTokenRefresher>>,
}

impl fmt::Debug for GitWorkspace {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GitWorkspace")
            .field("name", &self.name)
            .field("container_dir", &self.container_dir)
            .field("main_dir", &self.main_dir)
            .field("clean_remote", &redact_url_credentials(&self.clean_remote))
            .finish_non_exhaustive()
    }
}

impl GitWorkspace {
    pub async fn open(spec: GitWorkspaceSpec) -> Result<Arc<Self>> {
        let default_branch = if spec.default_branch.trim().is_empty() {
            "main".to_string()
        } else {
            spec.default_branch.trim().to_string()
        };
        let main_dir = spec.container_dir.join(&default_branch);
        let clean_remote = strip_url_credentials(&spec.remote)?;
        let (remote_host, remote_path) = parse_remote_host_and_path(&clean_remote);
        let mcpfs_bin = resolve_mcpfs_bin_command(spec.mcpfs_bin.as_deref());

        let ws = Arc::new(Self {
            name: spec.name,
            default_branch,
            container_dir: spec.container_dir,
            main_dir,
            clean_remote,
            remote_host,
            remote_path,
            mcpfs_bin,
            token: StdRwLock::new(spec.token),
            head_commit: StdRwLock::new(String::new()),
            git_lock: TokioMutex::new(()),
            token_refresher: StdRwLock::new(None),
        });
        ws.ensure_initialized().await?;
        Ok(ws)
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn default_branch(&self) -> &str {
        &self.default_branch
    }

    /// Container directory holding `main/` and sibling worktree directories (`feat-1/`, etc.).
    pub fn container_dir(&self) -> &Path {
        &self.container_dir
    }

    /// Primary Git worktree directory (`<container_dir>/<default_branch>`, e.g. `.../main`).
    pub fn main_dir(&self) -> &Path {
        &self.main_dir
    }

    pub fn clean_remote(&self) -> &str {
        &self.clean_remote
    }

    pub fn commit(&self) -> String {
        self.head_commit.read().expect("head commit lock").clone()
    }

    pub fn set_token_refresher(&self, refresher: WorkspaceTokenRefresher) {
        *self.token_refresher.write().expect("ws refresher lock") = Some(refresher);
    }

    pub fn update_token(&self, new_token: &str) {
        if !new_token.is_empty() {
            *self.token.write().expect("ws token lock") = new_token.to_string();
        }
    }

    pub fn matches_remote(&self, host: &str, path: &str) -> bool {
        if self.remote_host.is_empty() {
            return false;
        }
        if !self.remote_host.eq_ignore_ascii_case(host.trim()) {
            return false;
        }
        let req_path = normalize_git_http_path(path);
        let my_path = normalize_git_http_path(&self.remote_path);
        !my_path.is_empty() && req_path == my_path
    }

    /// Returns `(username, password)` for Git credential helper requests matching this workspace.
    pub async fn credential(&self, force_refresh: bool) -> Result<(String, String)> {
        let current = self.token.read().expect("ws token lock").clone();
        if !force_refresh && !current.is_empty() {
            let secret = current.split("?expires=").next().unwrap_or(&current);
            return Ok(("x".to_string(), secret.to_string()));
        }
        let refresher = self.token_refresher.read().expect("ws refresher").clone();
        if let Some(refresher) = refresher {
            let fresh = refresher().await?;
            self.update_token(&fresh);
            let secret = fresh.split("?expires=").next().unwrap_or(&fresh);
            return Ok(("x".to_string(), secret.to_string()));
        }
        if current.is_empty() {
            bail!("no token available for workspace {}", self.name);
        }
        let secret = current.split("?expires=").next().unwrap_or(&current);
        Ok(("x".to_string(), secret.to_string()))
    }

    /// Lists all worktree/branch directories currently present in `<container_dir>/`
    /// (e.g. `["main", "feat-1"]`).
    pub fn list_worktree_dirs(&self) -> Vec<(String, PathBuf)> {
        let mut entries = Vec::new();
        let Ok(rd) = fs::read_dir(&self.container_dir) else {
            return entries;
        };
        for item in rd.flatten() {
            let Ok(ft) = item.file_type() else {
                continue;
            };
            if !ft.is_dir() {
                continue;
            }
            let name = item.file_name().to_string_lossy().to_string();
            if name.is_empty() || name.starts_with('.') {
                continue;
            }
            entries.push((name, item.path()));
        }
        entries.sort_by(|a, b| a.0.cmp(&b.0));
        entries
    }

    /// Returns `true` if the workspace has any user files, sibling worktrees, or uncommitted changes.
    pub async fn has_visible_content(&self) -> Result<bool> {
        let dirs = self.list_worktree_dirs();
        for (name, path) in dirs {
            if name != self.default_branch {
                return Ok(true);
            }
            let mut rd = tokio::fs::read_dir(&path)
                .await
                .with_context(|| format!("read {}", path.display()))?;
            while let Some(entry) = rd.next_entry().await? {
                if !entry.file_name().eq_ignore_ascii_case(".git") {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }

    /// Runs a safe background `git fetch --prune origin` that ONLY updates `refs/remotes/origin/*`
    /// and never touches any working tree, index, or `HEAD`.
    pub async fn fetch_remote(&self) -> Result<()> {
        if self.clean_remote.is_empty() {
            return Ok(());
        }
        let _guard = self.git_lock.lock().await;
        if let Err(err) = self.fetch_remote_locked().await {
            if is_git_auth_error(&err) {
                let refresher = self.token_refresher.read().expect("ws refresher").clone();
                if let Some(refresher) = refresher {
                    let fresh = refresher().await?;
                    self.update_token(&fresh);
                    self.fetch_remote_locked().await?;
                } else {
                    return Err(err);
                }
            } else {
                return Err(err);
            }
        }
        self.refresh_head_locked().await;
        Ok(())
    }

    async fn fetch_remote_locked(&self) -> Result<()> {
        let auth_header = self.ephemeral_auth_header();
        let mut args: Vec<String> = Vec::new();
        if let Some(hdr) = auth_header {
            args.push("-c".to_string());
            args.push(format!("http.extraHeader=Authorization: {hdr}"));
        }
        args.push("fetch".to_string());
        args.push("--prune".to_string());
        args.push("origin".to_string());
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let _ = run_git(Some(&self.main_dir), &refs).await?;
        Ok(())
    }

    async fn ensure_initialized(&self) -> Result<()> {
        let _guard = self.git_lock.lock().await;
        tokio::fs::create_dir_all(&self.container_dir)
            .await
            .with_context(|| format!("create {}", self.container_dir.display()))?;

        // Migrate legacy flat workspace `<container>/.git` -> `<container>/<default_branch>/`.
        let legacy_git = self.container_dir.join(".git");
        if tokio::fs::try_exists(&legacy_git).await.unwrap_or(false)
            && !tokio::fs::try_exists(&self.main_dir).await.unwrap_or(false)
        {
            self.migrate_legacy_flat_layout().await?;
        }

        let git_dir = self.main_dir.join(".git");
        let needs_init = if tokio::fs::try_exists(&git_dir).await.unwrap_or(false) {
            match run_git(Some(&self.main_dir), &["rev-parse", "--git-dir"]).await {
                Ok(_) => false,
                Err(err) if is_corrupt_repo_error(&err) => {
                    tracing::warn!(
                        "corrupt git repo at {}; re-initializing",
                        self.main_dir.display()
                    );
                    let _ = tokio::fs::remove_dir_all(&self.main_dir).await;
                    true
                }
                Err(_) => false,
            }
        } else {
            true
        };

        if needs_init {
            tokio::fs::create_dir_all(&self.main_dir)
                .await
                .with_context(|| format!("create {}", self.main_dir.display()))?;
            run_git(
                Some(&self.main_dir),
                &["init", "-b", &self.default_branch],
            )
            .await?;
            if !self.clean_remote.is_empty() {
                let _ = run_git(
                    Some(&self.main_dir),
                    &["remote", "add", "origin", &self.clean_remote],
                )
                .await;
            }
        } else if !self.clean_remote.is_empty() {
            let set_res = run_git(
                Some(&self.main_dir),
                &["remote", "set-url", "origin", &self.clean_remote],
            )
            .await;
            if set_res.is_err() {
                let _ = run_git(
                    Some(&self.main_dir),
                    &["remote", "add", "origin", &self.clean_remote],
                )
                .await;
            }
        }

        self.configure_local_git_settings().await?;
        self.install_pre_push_hook().await?;

        // Initial fetch & fast-forward checkout on a brand-new empty checkout only.
        if needs_init && !self.clean_remote.is_empty() {
            if let Err(err) = self.fetch_remote_locked().await {
                tracing::debug!(
                    "initial workspace fetch for {} skipped: {}",
                    self.name,
                    redact_url_credentials(&format!("{err:#}"))
                );
            } else {
                let remote_ref = format!("refs/remotes/origin/{}", self.default_branch);
                if run_git(Some(&self.main_dir), &["rev-parse", "--verify", &remote_ref])
                    .await
                    .is_ok()
                {
                    let _ = run_git(
                        Some(&self.main_dir),
                        &[
                            "checkout",
                            "-B",
                            &self.default_branch,
                            &format!("origin/{}", self.default_branch),
                        ],
                    )
                    .await;
                }
            }
        }

        self.refresh_head_locked().await;
        Ok(())
    }

    async fn migrate_legacy_flat_layout(&self) -> Result<()> {
        let staging = self
            .container_dir
            .join(format!(".mcpfs-migrate-{}", self.default_branch));
        let _ = tokio::fs::remove_dir_all(&staging).await;
        tokio::fs::create_dir_all(&staging).await?;
        let mut rd = tokio::fs::read_dir(&self.container_dir).await?;
        while let Some(entry) = rd.next_entry().await? {
            let name = entry.file_name();
            if name == staging.file_name().unwrap_or_default() {
                continue;
            }
            tokio::fs::rename(entry.path(), staging.join(&name)).await?;
        }
        tokio::fs::rename(&staging, &self.main_dir).await?;
        Ok(())
    }

    async fn configure_local_git_settings(&self) -> Result<()> {
        // Clear any inherited credential helpers for this repo and point exclusively at
        // `mcpfs git-credential` over the 0600 daemon socket. Never store tokens in .git/config.
        let _ = run_git(
            Some(&self.main_dir),
            &["config", "--local", "--unset-all", "credential.helper"],
        )
        .await;
        run_git(
            Some(&self.main_dir),
            &["config", "--local", "--add", "credential.helper", ""],
        )
        .await?;
        let helper_cmd = format!("!{} git-credential", shell_single_quote(&self.mcpfs_bin));
        run_git(
            Some(&self.main_dir),
            &[
                "config",
                "--local",
                "--add",
                "credential.helper",
                &helper_cmd,
            ],
        )
        .await?;
        run_git(
            Some(&self.main_dir),
            &["config", "--local", "credential.useHttpPath", "true"],
        )
        .await?;
        Ok(())
    }

    async fn install_pre_push_hook(&self) -> Result<()> {
        let hooks_dir = self.main_dir.join(".git").join("hooks");
        tokio::fs::create_dir_all(&hooks_dir).await?;
        let hook_path = hooks_dir.join("pre-push");
        let script = format!(
            "#!/bin/sh\n# Managed by mcpfs — blocks pushing commits that contain leaked secrets.\nexec {} git-hook pre-push \"$@\"\n",
            shell_single_quote(&self.mcpfs_bin),
        );
        tokio::fs::write(&hook_path, script.as_bytes()).await?;
        fs::set_permissions(&hook_path, fs::Permissions::from_mode(0o755))
            .with_context(|| format!("chmod 0755 {}", hook_path.display()))?;
        Ok(())
    }

    fn ephemeral_auth_header(&self) -> Option<String> {
        let token = self.token.read().expect("ws token lock").clone();
        if token.is_empty() {
            return None;
        }
        let secret = token.split("?expires=").next().unwrap_or(&token);
        if secret.is_empty() {
            return None;
        }
        Some(encode_basic_auth_header("x", secret))
    }

    async fn refresh_head_locked(&self) {
        if let Ok(out) = run_git(Some(&self.main_dir), &["rev-parse", "HEAD"]).await {
            let sha = String::from_utf8_lossy(&out).trim().to_string();
            *self.head_commit.write().expect("head commit lock") = sha;
        }
    }
}

/// Removes any embedded username/password from an HTTP(S) Git remote URL so `.git/config`
/// never stores credentials on disk. Non-URL paths (e.g. local bare repos in tests) pass through.
pub fn strip_url_credentials(raw_url: &str) -> Result<String> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
        return Ok(trimmed.to_string());
    }
    let mut parsed = Url::parse(trimmed)
        .with_context(|| format!("invalid remote url {:?}", redact_url_credentials(trimmed)))?;
    let _ = parsed.set_username("");
    let _ = parsed.set_password(None);
    Ok(parsed.to_string())
}

fn parse_remote_host_and_path(clean_remote: &str) -> (String, String) {
    let Ok(parsed) = Url::parse(clean_remote) else {
        return (String::new(), String::new());
    };
    let host = match (parsed.host_str(), parsed.port()) {
        (Some(h), Some(p)) => format!("{h}:{p}"),
        (Some(h), None) => h.to_string(),
        _ => String::new(),
    };
    (host, parsed.path().to_string())
}

fn normalize_git_http_path(path: &str) -> String {
    let trimmed = path.trim().trim_start_matches('/').trim_end_matches('/');
    trimmed.strip_suffix(".git").unwrap_or(trimmed).to_string()
}

fn resolve_mcpfs_bin_command(explicit: Option<&Path>) -> String {
    if let Some(p) = explicit {
        return p.to_string_lossy().to_string();
    }
    if let Ok(exe) = std::env::current_exe()
        && let Some(s) = exe.to_str()
    {
        return s.to_string();
    }
    "mcpfs".to_string()
}

fn shell_single_quote(raw: &str) -> String {
    if raw
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'/' | b'.' | b'-' | b'_'))
    {
        return raw.to_string();
    }
    format!("'{}'", raw.replace('\'', "'\\''"))
}

/// Encodes `Basic <base64(user:pass)>` without extra crate dependencies.
pub fn encode_basic_auth_header(username: &str, password: &str) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let raw = format!("{username}:{password}");
    let bytes = raw.as_bytes();
    let mut out = String::with_capacity(6 + bytes.len().div_ceil(3) * 4);
    out.push_str("Basic ");
    let mut i = 0;
    while i < bytes.len() {
        let b0 = bytes[i];
        let b1 = if i + 1 < bytes.len() { bytes[i + 1] } else { 0 };
        let b2 = if i + 2 < bytes.len() { bytes[i + 2] } else { 0 };
        let n = ((b0 as u32) << 16) | ((b1 as u32) << 8) | (b2 as u32);
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        if i + 1 < bytes.len() {
            out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if i + 2 < bytes.len() {
            out.push(TABLE[(n & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        i += 3;
    }
    out
}
