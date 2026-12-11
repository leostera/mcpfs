use std::fmt;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock as StdRwLock};

use anyhow::{Context, Result, bail};
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use futures_core_future::BoxFuture;
use tokio::sync::Mutex as TokioMutex;
use url::Url;

use super::git_exec::{is_corrupt_repo_error, is_git_auth_error, run_git};
use crate::config::redact_url_credentials;

mod futures_core_future {
    use std::future::Future;
    use std::pin::Pin;
    pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;
}

pub type WorkspaceTokenRefresher = Arc<dyn Fn() -> BoxFuture<'static, Result<String>> + Send + Sync>;

/// Proactive refresh margin before token expiry so `git push` never hands Git an about-to-expire token.
const CREDENTIAL_REFRESH_SKEW_SECS: i64 = 60;
const MANAGED_EXCLUDE_BEGIN: &str = "# >>> mcpfs managed excludes";
const MANAGED_EXCLUDE_END: &str = "# <<< mcpfs managed excludes";

#[derive(Debug, Clone)]
pub struct GitHomeSpec {
    pub remote: String,
    pub token: String,
    pub expires_at: String,
    pub default_branch: String,
    /// Root mount directory (e.g. `/Users/Shared/mcpfs`) initialized directly as a Git checkout.
    pub root_dir: PathBuf,
    /// Optional explicit path to the `mcpfs` binary used in `credential.helper` and `pre-push`.
    pub mcpfs_bin: Option<PathBuf>,
}

#[derive(Debug, Clone)]
pub struct GitWorkspaceSpec {
    pub name: String,
    pub remote: String,
    pub token: String,
    /// Optional RFC3339 expiration timestamp for `token`. Also parsed from `?expires=<unix_secs>`.
    pub expires_at: String,
    pub default_branch: String,
    /// Container directory (`<worktrees_dir>/workspace/<name>`) holding `<branch>/` worktrees.
    pub container_dir: PathBuf,
    /// Optional explicit path to the `mcpfs` binary used in `credential.helper` and `pre-push`.
    /// When `None`, resolves `std::env::current_exe()` or falls back to `"mcpfs"`.
    pub mcpfs_bin: Option<PathBuf>,
}

#[derive(Debug, Clone, Default)]
struct TokenState {
    token: String,
    expires_at: Option<DateTime<Utc>>,
}

/// Real Git-native workspace rooted at `<container_dir>/<default_branch>` (default `main`),
/// allowing sibling worktrees (`<container_dir>/feat-1`, etc.) right beside it.
///
/// Invariants:
/// - Never auto-commits or writes tokens into `.git/config`.
/// - Never cleans up `.git/index.lock` (agents may legitimately hold it during `git commit`).
/// - Background `git fetch --prune` updates `refs/remotes/origin/*` only and never touches
///   any working tree, index, or `HEAD`.
/// - Credential lookups strictly pin `(protocol, host, normalized_path)`.
pub struct GitWorkspace {
    name: String,
    default_branch: String,
    direct_root: bool,
    block_reserved_home_paths: bool,
    exclude_patterns: Vec<String>,
    container_dir: PathBuf,
    main_dir: PathBuf,
    clean_remote: String,
    remote_scheme: String,
    remote_host: String,
    remote_path: String,
    mcpfs_bin: String,
    token_state: StdRwLock<TokenState>,
    head_commit: StdRwLock<String>,
    git_lock: TokioMutex<()>,
    refresh_lock: TokioMutex<()>,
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
        Self::open_internal(spec, false, false, Vec::new()).await
    }

    /// Opens the personal `home` Git repository directly at `spec.root_dir` (no `/main`
    /// nesting), excluding `/servers` and `/workspace/` via `.git/info/exclude` and enforcing
    /// reserved-path + secret checks in the locally pinned `pre-push` hook.
    pub async fn open_home(spec: GitHomeSpec) -> Result<Arc<Self>> {
        Self::open_internal(
            GitWorkspaceSpec {
                name: "home".to_string(),
                remote: spec.remote,
                token: spec.token,
                expires_at: spec.expires_at,
                default_branch: spec.default_branch,
                container_dir: spec.root_dir,
                mcpfs_bin: spec.mcpfs_bin,
            },
            true,
            true,
            vec!["/servers".to_string(), "/workspace/".to_string()],
        )
        .await
    }

    async fn open_internal(
        spec: GitWorkspaceSpec,
        direct_root: bool,
        block_reserved_home_paths: bool,
        exclude_patterns: Vec<String>,
    ) -> Result<Arc<Self>> {
        let default_branch = if spec.default_branch.trim().is_empty() {
            "main".to_string()
        } else {
            spec.default_branch.trim().to_string()
        };
        let main_dir = if direct_root {
            spec.container_dir.clone()
        } else {
            spec.container_dir.join(&default_branch)
        };
        let clean_remote = strip_url_credentials(&spec.remote)?;
        let (remote_scheme, remote_host, remote_path) = parse_remote_parts(&clean_remote);
        let mcpfs_bin = resolve_mcpfs_bin_command(spec.mcpfs_bin.as_deref());
        let initial_expiry = parse_token_expiry(&spec.expires_at, &spec.token);

        let ws = Arc::new(Self {
            name: spec.name,
            default_branch,
            direct_root,
            block_reserved_home_paths,
            exclude_patterns,
            container_dir: spec.container_dir,
            main_dir,
            clean_remote,
            remote_scheme,
            remote_host,
            remote_path,
            mcpfs_bin,
            token_state: StdRwLock::new(TokenState {
                token: spec.token,
                expires_at: initial_expiry,
            }),
            head_commit: StdRwLock::new(String::new()),
            git_lock: TokioMutex::new(()),
            refresh_lock: TokioMutex::new(()),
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

    pub fn update_token(&self, new_token: &str, expires_at: &str) {
        if !new_token.is_empty() {
            let parsed_exp = parse_token_expiry(expires_at, new_token);
            let mut st = self.token_state.write().expect("ws token lock");
            st.token = new_token.to_string();
            st.expires_at = parsed_exp;
        }
    }

    /// Clears the cached in-memory token (called when Git runs `credential erase` after a 401),
    /// forcing the next `credential()` lookup to refresh from the server.
    pub fn invalidate_cached_token(&self) {
        let mut st = self.token_state.write().expect("ws token lock");
        st.token.clear();
        st.expires_at = None;
    }

    /// Strictly pins scheme (prevents https->http downgrade leaks), host, and normalized repo path.
    pub fn matches_remote(&self, protocol: &str, host: &str, path: &str) -> bool {
        if self.remote_host.is_empty() || self.remote_scheme.is_empty() {
            return false;
        }
        let req_proto = protocol.trim();
        if !req_proto.is_empty() && !self.remote_scheme.eq_ignore_ascii_case(req_proto) {
            return false;
        }
        // Never serve an HTTPS token when protocol is missing or downgraded to HTTP.
        if self.remote_scheme.eq_ignore_ascii_case("https")
            && !req_proto.eq_ignore_ascii_case("https")
        {
            return false;
        }
        let req_host = normalize_host_for_scheme(&self.remote_scheme, host);
        let my_host = normalize_host_for_scheme(&self.remote_scheme, &self.remote_host);
        if !my_host.eq_ignore_ascii_case(&req_host) {
            return false;
        }
        let req_path = normalize_git_http_path(path);
        let my_path = normalize_git_http_path(&self.remote_path);
        !my_path.is_empty() && req_path == my_path
    }

    /// Returns `(username, password)` for Git credential helper requests matching this workspace.
    /// Proactively refreshes when the cached token is empty or within 60s of expiration, and
    /// coalesces concurrent refreshes under `refresh_lock` to avoid thundering herds.
    pub async fn credential(&self, force_refresh: bool) -> Result<(String, String)> {
        if !force_refresh
            && let Some(secret) = self.usable_cached_secret()
        {
            return Ok(("x".to_string(), secret));
        }

        let _refresh_guard = self.refresh_lock.lock().await;
        // Double-check after acquiring lock: another concurrent task may have just refreshed.
        if !force_refresh
            && let Some(secret) = self.usable_cached_secret()
        {
            return Ok(("x".to_string(), secret));
        }

        let current = self.token_state.read().expect("ws token lock").token.clone();
        let refresher = self.token_refresher.read().expect("ws refresher").clone();
        if let Some(refresher) = refresher {
            match refresher().await {
                Ok(fresh) if !fresh.is_empty() => {
                    self.update_token(&fresh, "");
                    let secret = fresh.split("?expires=").next().unwrap_or(&fresh);
                    return Ok(("x".to_string(), secret.to_string()));
                }
                Ok(_) => {}
                Err(err) => {
                    if current.is_empty() {
                        return Err(err);
                    }
                    // Fall back to existing token only if not already expired.
                    let expired = self
                        .token_state
                        .read()
                        .expect("ws token lock")
                        .expires_at
                        .is_some_and(|exp| Utc::now() >= exp);
                    if expired {
                        return Err(err);
                    }
                }
            }
        }

        if current.is_empty() {
            bail!("no token available for workspace {}", self.name);
        }
        let secret = current.split("?expires=").next().unwrap_or(&current);
        Ok(("x".to_string(), secret.to_string()))
    }

    fn usable_cached_secret(&self) -> Option<String> {
        let st = self.token_state.read().expect("ws token lock");
        if st.token.is_empty() {
            return None;
        }
        let expiring = st.expires_at.is_some_and(|exp| {
            Utc::now() + ChronoDuration::seconds(CREDENTIAL_REFRESH_SKEW_SECS) >= exp
        });
        if expiring {
            return None;
        }
        let secret = st.token.split("?expires=").next().unwrap_or(&st.token);
        if secret.is_empty() {
            None
        } else {
            Some(secret.to_string())
        }
    }

    /// Lists all real (non-symlink) worktree/branch directories currently present in
    /// `<container_dir>/` (e.g. `["main", "feat-1"]`).
    pub fn list_worktree_dirs(&self) -> Vec<(String, PathBuf)> {
        let mut entries = Vec::new();
        let Ok(rd) = fs::read_dir(&self.container_dir) else {
            return entries;
        };
        for item in rd.flatten() {
            let path = item.path();
            // Strictly require real directory via symlink_metadata so a planted symlink
            // inside container_dir can never escape to arbitrary host directories.
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if !meta.file_type().is_dir() {
                continue;
            }
            let name = item.file_name().to_string_lossy().to_string();
            if name.is_empty() || name.starts_with('.') || name.contains('/') || name.contains('\\')
            {
                continue;
            }
            entries.push((name, path));
        }
        entries.sort_by(|a, b| a.0.cmp(&b.0));
        entries
    }

    /// Returns `true` if the workspace has any user files, sibling worktrees, or unpushed commits.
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
        // Also protect unpushed local commits even if working tree files were deleted.
        if self.main_dir.join(".git").exists()
            && let Ok(out) = run_git(
                Some(&self.main_dir),
                &["rev-list", "--branches", "--not", "--remotes", "--count"],
            )
            .await
        {
            let count: usize = String::from_utf8_lossy(&out).trim().parse().unwrap_or(0);
            if count > 0 {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Acquires the workspace git lock before tearing down local directories so an in-flight
    /// background fetch never races with `remove_dir_all`.
    pub async fn remove_local_dirs(&self) -> Result<()> {
        let _guard = self.git_lock.lock().await;
        if tokio::fs::try_exists(&self.container_dir)
            .await
            .unwrap_or(false)
        {
            tokio::fs::remove_dir_all(&self.container_dir)
                .await
                .with_context(|| format!("remove {}", self.container_dir.display()))?;
        }
        Ok(())
    }

    /// Runs a safe background `git fetch --prune origin` that ONLY updates `refs/remotes/origin/*`
    /// and never touches any working tree, index, or `HEAD`.
    pub async fn fetch_remote(&self) -> Result<()> {
        if self.clean_remote.is_empty() {
            return Ok(());
        }
        let _guard = self.git_lock.lock().await;
        if !tokio::fs::try_exists(self.main_dir.join(".git"))
            .await
            .unwrap_or(false)
        {
            return Ok(());
        }
        if let Err(err) = self.fetch_remote_locked().await {
            if is_git_auth_error(&err) {
                let refresher = self.token_refresher.read().expect("ws refresher").clone();
                if let Some(refresher) = refresher {
                    let fresh = refresher().await?;
                    self.update_token(&fresh, "");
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
        if !self.direct_root {
            let legacy_git = self.container_dir.join(".git");
            if tokio::fs::try_exists(&legacy_git).await.unwrap_or(false)
                && !tokio::fs::try_exists(&self.main_dir).await.unwrap_or(false)
            {
                self.migrate_legacy_flat_layout().await?;
            }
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
                    if self.direct_root {
                        // Never wipe the root mount dir (it holds `workspace/` and `servers`).
                        let _ = tokio::fs::remove_dir_all(&git_dir).await;
                    } else {
                        let _ = tokio::fs::remove_dir_all(&self.main_dir).await;
                    }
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
        self.sync_managed_excludes().await?;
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
        // Pin core.hooksPath locally so a user's global `~/.gitconfig` core.hooksPath
        // can NEVER silently disable the mcpfs pre-push secret scanner.
        let hooks_dir = self.main_dir.join(".git").join("hooks");
        run_git(
            Some(&self.main_dir),
            &[
                "config",
                "--local",
                "core.hooksPath",
                &hooks_dir.to_string_lossy(),
            ],
        )
        .await?;
        Ok(())
    }

    async fn sync_managed_excludes(&self) -> Result<()> {
        if self.exclude_patterns.is_empty() {
            return Ok(());
        }
        let info_dir = self.main_dir.join(".git").join("info");
        tokio::fs::create_dir_all(&info_dir).await?;
        let exclude_path = info_dir.join("exclude");
        let existing = tokio::fs::read_to_string(&exclude_path)
            .await
            .unwrap_or_default();
        let mut kept_lines: Vec<&str> = Vec::new();
        let mut in_managed = false;
        for line in existing.lines() {
            if line.trim() == MANAGED_EXCLUDE_BEGIN {
                in_managed = true;
                continue;
            }
            if line.trim() == MANAGED_EXCLUDE_END {
                in_managed = false;
                continue;
            }
            if !in_managed {
                kept_lines.push(line);
            }
        }
        let mut updated = kept_lines.join("\n");
        if !updated.is_empty() && !updated.ends_with('\n') {
            updated.push('\n');
        }
        updated.push_str(MANAGED_EXCLUDE_BEGIN);
        updated.push('\n');
        for pattern in &self.exclude_patterns {
            updated.push_str(pattern);
            updated.push('\n');
        }
        updated.push_str(MANAGED_EXCLUDE_END);
        updated.push('\n');
        tokio::fs::write(&exclude_path, updated.as_bytes()).await?;
        Ok(())
    }

    async fn install_pre_push_hook(&self) -> Result<()> {
        let hooks_dir = self.main_dir.join(".git").join("hooks");
        tokio::fs::create_dir_all(&hooks_dir).await?;
        let hook_path = hooks_dir.join("pre-push");
        let home_flag = if self.block_reserved_home_paths {
            " --home"
        } else {
            ""
        };
        let script = format!(
            "#!/bin/sh\n# Managed by mcpfs — blocks pushing commits that contain leaked secrets.\nexec {} git-hook pre-push{home_flag} \"$@\"\n",
            shell_single_quote(&self.mcpfs_bin),
        );
        tokio::fs::write(&hook_path, script.as_bytes()).await?;
        fs::set_permissions(&hook_path, fs::Permissions::from_mode(0o755))
            .with_context(|| format!("chmod 0755 {}", hook_path.display()))?;
        Ok(())
    }

    fn ephemeral_auth_header(&self) -> Option<String> {
        let token = self.token_state.read().expect("ws token lock").token.clone();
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

fn parse_remote_parts(clean_remote: &str) -> (String, String, String) {
    let Ok(parsed) = Url::parse(clean_remote) else {
        return (String::new(), String::new(), String::new());
    };
    let scheme = parsed.scheme().to_string();
    let host = match (parsed.host_str(), parsed.port()) {
        (Some(h), Some(p)) => format!("{h}:{p}"),
        (Some(h), None) => h.to_string(),
        _ => String::new(),
    };
    (scheme, host, parsed.path().to_string())
}

fn parse_token_expiry(expires_at: &str, token: &str) -> Option<DateTime<Utc>> {
    let trimmed = expires_at.trim();
    if !trimmed.is_empty()
        && let Ok(dt) = DateTime::parse_from_rfc3339(trimmed)
    {
        return Some(dt.with_timezone(&Utc));
    }
    if let Some((_, raw_exp)) = token.split_once("?expires=") {
        let digits = raw_exp.split('&').next().unwrap_or(raw_exp).trim();
        if let Ok(ts) = digits.parse::<i64>() {
            return DateTime::<Utc>::from_timestamp(ts, 0);
        }
    }
    None
}

fn normalize_host_for_scheme(scheme: &str, raw_host: &str) -> String {
    let trimmed = raw_host.trim();
    if scheme.eq_ignore_ascii_case("https") {
        trimmed.strip_suffix(":443").unwrap_or(trimmed).to_string()
    } else if scheme.eq_ignore_ascii_case("http") {
        trimmed.strip_suffix(":80").unwrap_or(trimmed).to_string()
    } else {
        trimmed.to_string()
    }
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

pub fn shell_single_quote(raw: &str) -> String {
    if !raw.is_empty()
        && raw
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
