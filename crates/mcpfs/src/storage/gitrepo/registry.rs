use std::collections::{HashMap, HashSet};
use std::fmt;
use std::path::PathBuf;
use std::sync::{Arc, Mutex as StdMutex, RwLock as StdRwLock};
use std::time::Duration;

use anyhow::Result;
use tokio::sync::Notify;

use super::{BoxFuture, DEFAULT_WRITE_DEBOUNCE};
use crate::client::{WorkspaceBootstrap, WorkspaceProvisioner};
use crate::config::{ResourceKind, redact_url_credentials, validate_name};
use crate::sync_core::{ProvisionDecision, RemoveDecision, WorkspaceProvisionCoordinator};
use crate::workspace::{GitCredentialResponse, GitWorkspace, GitWorkspaceSpec};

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


