use std::fs;
use std::io::Write;
use std::os::unix::io::FromRawFd;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use async_trait::async_trait;
use nfsserve::tcp::{NFSTcp, NFSTcpListener};
use tokio::signal::unix::{SignalKind, signal};
use tokio::sync::Notify;

use crate::client::{ApiClient, BootstrapResponse, RpcForwarder};
use crate::config::{
    DaemonInstanceHolder, DaemonInstanceLock, DaemonRecord, MountMode, daemon_instance_lock_path,
    default_socket_path, format_daemon_already_running_message, is_daemon_alive, load_config,
    load_daemon_record, remove_daemon_record_if_pid, save_daemon_record, servers_cache_dir,
    servers_snapshots_dir, short_sha, worktrees_root_dir,
};
use crate::fs::UnifiedVolumeFS;
use crate::gitrepo::{
    DEFAULT_WRITE_DEBOUNCE, ReadOnlyGitRepo, ReadOnlyRepoSpec, WorkspaceRegistry, WritableGitRepo,
    WritableRepoSpec, redact_url_credentials,
};
use crate::keychain::{default_token_store, token_account_for_config};
use crate::manual::{
    ServersSnapshotPublisher, ensure_not_legacy_nfs_mount, migrate_legacy_worktrees_into_dir,
};
use crate::events::{EventHub, spawn_ws_event_bridge};
use crate::socket::{ControlSocketServer, DaemonControl, DaemonStatus, WorkspaceStatus};
use crate::workspace::{GitCredentialRequest, GitCredentialResponse, GitHomeSpec, GitWorkspace};

const PROACTIVE_TOKEN_REFRESH_INTERVAL: Duration = Duration::from_secs(45 * 60);
/// Default cadence for background workspace/ref polling. Manual `mcpfs sync`,
/// `mcpfs workspace sync`, and SIGHUP refresh stay immediate.
pub const DEFAULT_REFRESH_INTERVAL_SECS: u64 = 300;
const BOOTSTRAP_SYNC_INTERVAL: Duration = Duration::from_secs(30);
const REACTIVE_REFRESH_COOLDOWN: Duration = Duration::from_secs(10);
const SHUTDOWN_REFRESH_GRACE: Duration = Duration::from_secs(2);

#[derive(Debug, Clone)]
pub struct DaemonOptions {
    pub worker_url: Option<String>,
    pub user_id: Option<String>,
    pub mount_point: PathBuf,
    pub mode: MountMode,
    pub socket_path: Option<PathBuf>,
    pub cache_dir: Option<PathBuf>,
    pub worktrees_dir: Option<PathBuf>,
    pub refresh_interval: Duration,
    pub debounce: Duration,
    pub ready_fd: Option<i32>,
    pub log_path: Option<PathBuf>,
}

struct ResolvedDaemonPaths {
    abs_mount: PathBuf,
    socket_path: PathBuf,
    cache_dir: PathBuf,
    snapshots_dir: PathBuf,
    worktrees_dir: PathBuf,
}

struct DaemonInner {
    opts: DaemonOptions,
    mode: MountMode,
    abs_mount: PathBuf,
    socket_path: PathBuf,
    worker_url: String,
    api_client: Arc<ApiClient>,
    servers_repo: Arc<ReadOnlyGitRepo>,
    servers_publisher: Option<Arc<ServersSnapshotPublisher>>,
    skills_repo: Option<Arc<WritableGitRepo>>,
    home_repo: Option<Arc<GitWorkspace>>,
    workspaces: Arc<WorkspaceRegistry>,
    started_at: String,
    state: StdMutex<RefreshState>,
}

struct RefreshState {
    user_id: String,
    last_refresh_at: Instant,
    last_refresh_rfc3339: String,
    last_boot: BootstrapResponse,
}

impl DaemonInner {
    async fn refresh_bootstrap(&self, force: bool) -> Result<BootstrapResponse> {
        if !force {
            let st = self.state.lock().expect("state lock");
            if st.last_refresh_at.elapsed() < REACTIVE_REFRESH_COOLDOWN {
                return Ok(st.last_boot.clone());
            }
        }

        let boot = self.api_client.bootstrap().await?;
        if let Err(e) = self.servers_repo.update_token(&boot.servers_repo.token).await {
            tracing::warn!(
                "update servers repo token failed: {}",
                redact_url_credentials(&format!("{e:#}"))
            );
        }
        if let Some(skills_repo) = &self.skills_repo
            && let Err(e) = skills_repo.update_token(&boot.skills_repo.token).await
        {
            tracing::warn!(
                "update skills repo token failed: {}",
                redact_url_credentials(&format!("{e:#}"))
            );
        }
        if let Some(home_repo) = &self.home_repo {
            let repo_boot = boot.home_repo.as_ref().unwrap_or(&boot.skills_repo);
            home_repo.update_token(&repo_boot.token, &repo_boot.expires_at);
        }
        if let Err(e) = self.workspaces.sync_from_bootstrap(&boot.workspaces).await {
            tracing::warn!(
                "sync workspaces from bootstrap failed: {}",
                redact_url_credentials(&format!("{e:#}"))
            );
        }

        {
            let mut st = self.state.lock().expect("state lock");
            if !boot.user_id.is_empty() {
                st.user_id = boot.user_id.clone();
            }
            st.last_refresh_at = Instant::now();
            st.last_refresh_rfc3339 = chrono::Utc::now().to_rfc3339();
            st.last_boot = boot.clone();
        }
        Ok(boot)
    }

    async fn refresh_bootstrap_on_auth_error(
        &self,
        expected_changed_token: impl Fn(&BootstrapResponse) -> Option<&str>,
    ) -> Result<BootstrapResponse> {
        // Force a fresh bootstrap if the cached token is identical to the one that
        // just failed auth (e.g. short-lived or revoked token within the 10s window).
        let should_force = {
            let st = self.state.lock().expect("state lock");
            st.last_refresh_at.elapsed() >= REACTIVE_REFRESH_COOLDOWN
                || expected_changed_token(&st.last_boot).is_none_or(|t| !t.is_empty())
        };
        self.refresh_bootstrap(should_force).await
    }

    async fn status_snapshot(&self) -> DaemonStatus {
        let (user_id, last_refresh) = {
            let st = self.state.lock().expect("state lock");
            (st.user_id.clone(), st.last_refresh_rfc3339.clone())
        };
        let skills_commit = if let Some(skills_repo) = &self.skills_repo {
            skills_repo.head()
        } else if let Some(home_repo) = &self.home_repo {
            home_repo.commit()
        } else {
            String::new()
        };
        DaemonStatus {
            ok: true,
            pid: std::process::id(),
            version: Some(env!("CARGO_PKG_VERSION").to_string()),
            user_id: if user_id.is_empty() {
                None
            } else {
                Some(user_id)
            },
            worker_url: self.worker_url.clone(),
            mount_point: self.abs_mount.to_string_lossy().to_string(),
            socket_path: self.socket_path.to_string_lossy().to_string(),
            mode: self.mode.as_str().to_string(),
            servers_commit: self.servers_repo.snapshot().head.clone(),
            skills_commit,
            workspaces: self.workspaces.names(),
            last_refresh,
            started_at: self.started_at.clone(),
        }
    }

    async fn publish_servers_if_manual(&self) {
        if let Some(publisher) = &self.servers_publisher
            && let Err(e) = publisher.publish(&self.servers_repo).await
        {
            tracing::warn!(
                "publish servers snapshot failed: {}",
                redact_url_credentials(&format!("{e:#}"))
            );
        }
    }

    async fn refresh_now(&self) -> Result<DaemonStatus> {
        self.refresh_bootstrap(true).await?;
        self.servers_repo
            .fetch()
            .await
            .context("fetch servers repo")?;
        self.publish_servers_if_manual().await;
        let skills_fut = async {
            if let Some(skills_repo) = &self.skills_repo
                && let Err(e) = skills_repo.pull_if_clean().await
            {
                tracing::warn!(
                    "pull skills repo failed: {}",
                    redact_url_credentials(&format!("{e:#}"))
                );
            }
        };
        let home_fut = async {
            if let Some(home_repo) = &self.home_repo
                && let Err(e) = home_repo.fetch_remote().await
            {
                tracing::warn!(
                    "fetch home repo failed: {}",
                    redact_url_credentials(&format!("{e:#}"))
                );
            }
        };
        let ws_fut = self.workspaces.pull_all();
        tokio::join!(skills_fut, home_fut, ws_fut);
        Ok(self.status_snapshot().await)
    }

    fn wire_token_refreshers(self: &Arc<Self>) {
        let weak_srv = Arc::downgrade(self);
        self.servers_repo.set_token_refresher(Arc::new(move || {
            let weak = weak_srv.clone();
            Box::pin(async move {
                let Some(d) = weak.upgrade() else {
                    bail!("daemon stopped");
                };
                let boot = d
                    .refresh_bootstrap_on_auth_error(|b| Some(b.servers_repo.token.as_str()))
                    .await?;
                Ok(boot.servers_repo.token)
            })
        }));

        if let Some(skills_repo) = &self.skills_repo {
            let weak_sk = Arc::downgrade(self);
            skills_repo.set_token_refresher(Arc::new(move || {
                let weak = weak_sk.clone();
                Box::pin(async move {
                    let Some(d) = weak.upgrade() else {
                        bail!("daemon stopped");
                    };
                    let boot = d
                        .refresh_bootstrap_on_auth_error(|b| Some(b.skills_repo.token.as_str()))
                        .await?;
                    Ok(boot.skills_repo.token)
                })
            }));
        }

        if let Some(home_repo) = &self.home_repo {
            let weak_home = Arc::downgrade(self);
            home_repo.set_token_refresher(Arc::new(move || {
                let weak = weak_home.clone();
                Box::pin(async move {
                    let Some(d) = weak.upgrade() else {
                        bail!("daemon stopped");
                    };
                    let boot = d
                        .refresh_bootstrap_on_auth_error(|b| {
                            Some(
                                b.home_repo
                                    .as_ref()
                                    .unwrap_or(&b.skills_repo)
                                    .token
                                    .as_str(),
                            )
                        })
                        .await?;
                    Ok(boot.home_repo.unwrap_or(boot.skills_repo).token)
                })
            }));
        }

        let weak_ws = Arc::downgrade(self);
        self.workspaces.set_token_refresher(Arc::new(move |ws_name| {
            let weak = weak_ws.clone();
            Box::pin(async move {
                let Some(d) = weak.upgrade() else {
                    bail!("daemon stopped");
                };
                let ws_check = ws_name.clone();
                let boot = d
                    .refresh_bootstrap_on_auth_error(move |b| {
                        b.workspaces
                            .iter()
                            .find(|w| w.name == ws_check)
                            .map(|w| w.token.as_str())
                    })
                    .await?;
                if let Some(found) = boot.workspaces.iter().find(|w| w.name == ws_name) {
                    return Ok(found.token.clone());
                }
                // Never call `create_workspace` here: a missing workspace was deleted
                // remotely or removed from this device session's `/access` scope.
                bail!("workspace {ws_name} is no longer accessible")
            })
        }));
    }

    fn announce_ready(&self, port: u16) {
        let user_id = self.state.lock().expect("state lock").user_id.clone();
        let rec = DaemonRecord {
            pid: std::process::id(),
            port,
            mount_point: self.abs_mount.to_string_lossy().to_string(),
            socket_path: self.socket_path.to_string_lossy().to_string(),
            worker_url: self.worker_url.clone(),
            user_id: if user_id.is_empty() {
                None
            } else {
                Some(user_id)
            },
            started_at: self.started_at.clone(),
            log_path: self
                .opts
                .log_path
                .as_ref()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default(),
        };
        if let Err(e) = save_daemon_record(&rec) {
            tracing::warn!("save daemon record failed: {e}");
        }

        let head = self.servers_repo.snapshot().head.clone();
        let ready_line = format!(
            "READY mount={} port={} socket={} servers={}\n",
            self.abs_mount.display(),
            port,
            self.socket_path.display(),
            short_sha(&head),
        );
        print!("{ready_line}");
        let _ = std::io::stdout().flush();

        if let Some(fd) = self.opts.ready_fd
            && fd > 0
        {
            // SAFETY: fd is inherited from spawn_background_daemon as an open pipe writer.
            let mut pipe = unsafe { fs::File::from_raw_fd(fd) };
            let _ = pipe.write_all(ready_line.as_bytes());
            let _ = pipe.flush();
        }
    }
}

#[async_trait]
impl DaemonControl for DaemonInner {
    async fn status(&self) -> DaemonStatus {
        self.status_snapshot().await
    }

    async fn refresh(&self) -> Result<DaemonStatus> {
        self.refresh_now().await
    }

    async fn ensure_workspace(&self, name: &str) -> Result<WorkspaceStatus> {
        let repo = self.workspaces.ensure_workspace(name).await?;
        Ok(WorkspaceStatus {
            name: name.to_string(),
            dir: self
                .abs_mount
                .join("workspace")
                .join(name)
                .join(repo.default_branch())
                .to_string_lossy()
                .to_string(),
            commit: repo.commit(),
        })
    }

    async fn git_credential(&self, req: &GitCredentialRequest) -> GitCredentialResponse {
        if let Some(home_repo) = &self.home_repo
            && home_repo.matches_remote(&req.protocol, &req.host, &req.path)
        {
            if req.action == "erase" {
                home_repo.invalidate_cached_token();
                return GitCredentialResponse {
                    matched: true,
                    username: String::new(),
                    password: String::new(),
                };
            }
            if let Ok((username, password)) = home_repo.credential(false).await {
                return GitCredentialResponse {
                    matched: true,
                    username,
                    password,
                };
            }
            return GitCredentialResponse::default();
        }
        self.workspaces.handle_git_credential(req).await
    }
}

fn resolve_daemon_paths(opts: &DaemonOptions) -> Result<ResolvedDaemonPaths> {
    let abs_mount = if opts.mount_point.is_absolute() {
        opts.mount_point.clone()
    } else {
        std::env::current_dir()?.join(&opts.mount_point)
    };
    let socket_path = match &opts.socket_path {
        Some(p) => p.clone(),
        None => default_socket_path()?,
    };
    let cache_dir = match &opts.cache_dir {
        Some(p) => p.clone(),
        None => servers_cache_dir()?,
    };
    let snapshots_dir = match &opts.cache_dir {
        Some(p) => p
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .join("servers-snapshots"),
        None => servers_snapshots_dir()?,
    };
    let worktrees_dir = match &opts.worktrees_dir {
        Some(p) => p.clone(),
        None => worktrees_root_dir()?,
    };
    Ok(ResolvedDaemonPaths {
        abs_mount,
        socket_path,
        cache_dir,
        snapshots_dir,
        worktrees_dir,
    })
}

async fn bootstrap_daemon_inner(
    opts: &DaemonOptions,
    paths: &ResolvedDaemonPaths,
) -> Result<Arc<DaemonInner>> {
    let loaded_cfg = load_config().ok();
    let worker_url = opts
        .worker_url
        .clone()
        .or_else(|| loaded_cfg.as_ref().map(|c| c.worker_url.clone()))
        .ok_or_else(|| anyhow::anyhow!("not signed in — run `mcpfs setup` first"))?;
    let account = opts
        .user_id
        .clone()
        .unwrap_or_else(|| token_account_for_config(loaded_cfg.as_ref()));

    let token_store = default_token_store();
    let api_client = Arc::new(ApiClient::new(worker_url.clone(), account, Some(token_store))?);
    let boot = api_client
        .bootstrap()
        .await
        .with_context(|| format!("could not connect to {worker_url}"))?;

    let servers_repo = Arc::new(
        ReadOnlyGitRepo::open(ReadOnlyRepoSpec {
            remote: boot.servers_repo.remote.clone(),
            token: boot.servers_repo.token.clone(),
            branch: "main".to_string(),
            cache_dir: paths.cache_dir.clone(),
        })
        .await
        .context("initialize servers repo")?,
    );

    let (servers_publisher, skills_repo, home_repo, workspaces_root) = match opts.mode {
        MountMode::Managed => {
            let skills = WritableGitRepo::open(WritableRepoSpec {
                label: "skills".to_string(),
                remote: boot.skills_repo.remote.clone(),
                token: boot.skills_repo.token.clone(),
                branch: "main".to_string(),
                dir: paths.worktrees_dir.join("skills"),
                debounce: opts.debounce,
            })
            .await
            .context("initialize skills repo")?;
            (None, Some(skills), None, paths.worktrees_dir.join("workspaces"))
        }
        MountMode::Manual => {
            ensure_not_legacy_nfs_mount(&paths.abs_mount)?;
            let target_ws_dir = paths.abs_mount.join("workspace");
            let migrated = migrate_legacy_worktrees_into_dir(
                &paths.worktrees_dir.join("workspaces"),
                &target_ws_dir,
            )
            .await?;
            if !migrated.is_empty() {
                tracing::info!("migrated legacy workspaces into {}: {:?}", target_ws_dir.display(), migrated);
            }
            let home_boot = boot.home_repo.as_ref().unwrap_or(&boot.skills_repo);
            let home = GitWorkspace::open_home(GitHomeSpec {
                remote: home_boot.remote.clone(),
                token: home_boot.token.clone(),
                expires_at: home_boot.expires_at.clone(),
                default_branch: "main".to_string(),
                root_dir: paths.abs_mount.clone(),
                mcpfs_bin: None,
            })
            .await
            .context("initialize manual home git repo")?;
            let publisher = Arc::new(ServersSnapshotPublisher::new(
                paths.abs_mount.clone(),
                paths.snapshots_dir.clone(),
            ));
            publisher
                .publish(&servers_repo)
                .await
                .context("publish read-only servers snapshot")?;
            (Some(publisher), None, Some(home), target_ws_dir)
        }
    };

    let workspaces = Arc::new(WorkspaceRegistry::new(
        workspaces_root,
        opts.debounce,
        Some(api_client.clone()),
    ));
    workspaces.sync_from_bootstrap(&boot.workspaces).await?;

    let now_rfc3339 = chrono::Utc::now().to_rfc3339();
    let daemon = Arc::new(DaemonInner {
        opts: opts.clone(),
        mode: opts.mode,
        abs_mount: paths.abs_mount.clone(),
        socket_path: paths.socket_path.clone(),
        worker_url,
        api_client,
        servers_repo,
        servers_publisher,
        skills_repo,
        home_repo,
        workspaces,
        started_at: now_rfc3339.clone(),
        state: StdMutex::new(RefreshState {
            user_id: boot.user_id.clone(),
            last_refresh_at: Instant::now(),
            last_refresh_rfc3339: now_rfc3339,
            last_boot: boot,
        }),
    });
    daemon.wire_token_refreshers();
    Ok(daemon)
}

pub async fn run_daemon(mut opts: DaemonOptions) -> Result<()> {
    if opts.debounce.is_zero() {
        opts.debounce = DEFAULT_WRITE_DEBOUNCE;
    }
    let paths = resolve_daemon_paths(&opts)?;
    // Enforce a strict single-instance daemon per socket path before touching
    // worktrees, binding NFS, mounting, or modifying daemon.json.
    let instance_lock_path = daemon_instance_lock_path(&paths.socket_path);
    let _instance_lock =
        match DaemonInstanceLock::try_acquire_at(&instance_lock_path, &paths.abs_mount)? {
            Ok(lock) => lock,
            Err(holder) => {
                let fallback = holder.or_else(|| {
                    load_daemon_record()
                        .ok()
                        .filter(is_daemon_alive)
                        .map(|r| DaemonInstanceHolder {
                            pid: r.pid,
                            mount_point: if r.mount_point.is_empty() {
                                None
                            } else {
                                Some(r.mount_point)
                            },
                        })
                });
                bail!(
                    "{}",
                    format_daemon_already_running_message(fallback.as_ref())
                );
            }
        };
    // Detach from the caller's shell working directory so git subprocesses
    // never fail if that directory is later removed (e.g. a temp dir or worktree).
    let _ = std::env::set_current_dir("/");
    let daemon = bootstrap_daemon_inner(&opts, &paths).await?;

    let events = Arc::new(EventHub::new());

    if opts.mode == MountMode::Manual {
        let mut sock_server = ControlSocketServer::start_with_events(
            paths.socket_path.clone(),
            daemon.api_client.clone() as Arc<dyn RpcForwarder>,
            daemon.clone() as Arc<dyn DaemonControl>,
            events.clone(),
        )
        .await?;

        daemon.announce_ready(0);

        let stop_refresh = Arc::new(Notify::new());
        let mut refresh_handle =
            spawn_refresh_loop(daemon.clone(), opts.refresh_interval, stop_refresh.clone());
        let events_handle = spawn_ws_event_bridge(
            daemon.api_client.clone(),
            events.clone(),
            stop_refresh.clone(),
        );

        wait_for_manual_shutdown(&paths.abs_mount).await;

        stop_refresh.notify_waiters();
        events_handle.abort();
        if tokio::time::timeout(SHUTDOWN_REFRESH_GRACE, &mut refresh_handle)
            .await
            .is_err()
        {
            refresh_handle.abort();
        }
        daemon.workspaces.close_all().await;
        sock_server.close();
        remove_daemon_record_if_pid(std::process::id());
        return Ok(());
    }

    let skills_repo = daemon
        .skills_repo
        .clone()
        .context("skills repo unavailable in managed mode")?;
    let vfs = UnifiedVolumeFS::new(
        daemon.servers_repo.clone(),
        skills_repo.clone(),
        daemon.workspaces.clone(),
    );
    let nfs_listener = NFSTcpListener::bind("127.0.0.1:0", vfs)
        .await
        .context("bind local mount listener")?;
    let port = nfs_listener.get_listen_port();

    let mut nfs_task = tokio::spawn(async move { nfs_listener.handle_forever().await });

    if let Err(err) = mount_loopback_nfs(port, &paths.abs_mount) {
        nfs_task.abort();
        return Err(err);
    }

    let mut sock_server = match ControlSocketServer::start_with_events(
        paths.socket_path.clone(),
        daemon.api_client.clone() as Arc<dyn RpcForwarder>,
        daemon.clone() as Arc<dyn DaemonControl>,
        events.clone(),
    )
    .await
    {
        Ok(s) => s,
        Err(err) => {
            unmount_volume(&paths.abs_mount);
            nfs_task.abort();
            return Err(err);
        }
    };

    daemon.announce_ready(port);

    let stop_refresh = Arc::new(Notify::new());
    let mut refresh_handle =
        spawn_refresh_loop(daemon.clone(), opts.refresh_interval, stop_refresh.clone());
    let events_handle = spawn_ws_event_bridge(
        daemon.api_client.clone(),
        events.clone(),
        stop_refresh.clone(),
    );

    let nfs_still_running = wait_for_shutdown(&paths.abs_mount, &mut nfs_task).await;

    stop_refresh.notify_waiters();
    events_handle.abort();
    if tokio::time::timeout(SHUTDOWN_REFRESH_GRACE, &mut refresh_handle)
        .await
        .is_err()
    {
        refresh_handle.abort();
    }

    // Unmount before killing the NFS listener so kernel dirty writebacks flush cleanly.
    unmount_volume(&paths.abs_mount);
    if nfs_still_running {
        nfs_task.abort();
    }

    if let Err(e) = skills_repo.close().await {
        tracing::warn!(
            "flush skills on shutdown failed: {}",
            redact_url_credentials(&format!("{e:#}"))
        );
    }
    daemon.workspaces.close_all().await;
    sock_server.close();
    remove_daemon_record_if_pid(std::process::id());
    Ok(())
}

/// Delay before the next background refresh tick.
///
/// Ticks are spaced by `interval` plus additive jitter in `[0, interval/4)` so
/// daemons on the same host do not sync in lockstep. A zero interval disables
/// background polling and returns `None`; callers must keep manual refresh paths
/// (`refresh_now`, SIGHUP, socket refresh) independent of this cadence.
fn next_refresh_delay(interval: Duration, entropy: u64) -> Option<Duration> {
    if interval.is_zero() {
        return None;
    }
    let base_ms = u64::try_from(interval.as_millis()).unwrap_or(u64::MAX);
    let max_jitter_ms = base_ms / 4;
    let jitter_ms = if max_jitter_ms == 0 {
        0
    } else {
        entropy % max_jitter_ms
    };
    Some(Duration::from_millis(base_ms.saturating_add(jitter_ms)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_refresh_interval_is_throttled() {
        assert!(
            DEFAULT_REFRESH_INTERVAL_SECS >= 60,
            "background workspace refresh default must be throttled, got {DEFAULT_REFRESH_INTERVAL_SECS}s"
        );
    }

    #[test]
    fn next_refresh_delay_disables_polling_on_zero_interval() {
        assert_eq!(next_refresh_delay(Duration::ZERO, 0), None);
        assert_eq!(next_refresh_delay(Duration::ZERO, u64::MAX), None);
    }

    #[test]
    fn next_refresh_delay_keeps_base_interval_and_bounds_jitter() {
        let base = Duration::from_secs(300);
        assert_eq!(next_refresh_delay(base, 0), Some(base));
        let max = Duration::from_millis(300_000 + 75_000);
        for entropy in [1u64, 37, 74_999, 75_000, 123_456, u64::MAX] {
            let delay = next_refresh_delay(base, entropy).expect("enabled polling");
            assert!(delay >= base, "delay {delay:?} must not be shorter than base");
            assert!(delay < max, "delay {delay:?} must stay below base + base/4");
        }
        // Sub-4ms intervals cannot be jittered without rounding to zero.
        assert_eq!(
            next_refresh_delay(Duration::from_millis(3), 123),
            Some(Duration::from_millis(3))
        );
    }
}

fn refresh_jitter_entropy() -> u64 {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    nanos ^ ((std::process::id() as u64) << 32)
}

fn spawn_refresh_loop(
    daemon: Arc<DaemonInner>,
    interval: Duration,
    stop: Arc<Notify>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut sighup = signal(SignalKind::hangup()).ok();
        let mut token_ticker = tokio::time::interval(PROACTIVE_TOKEN_REFRESH_INTERVAL);
        token_ticker.tick().await;

        let mut bootstrap_ticker = if !interval.is_zero() {
            let mut t = tokio::time::interval(BOOTSTRAP_SYNC_INTERVAL.max(interval));
            // Never burst-catch-up after sleep/suspend; run one sync and re-arm.
            t.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            t.tick().await;
            Some(t)
        } else {
            None
        };

        let poll_enabled = !interval.is_zero();
        let mut poll_sleep = Box::pin(tokio::time::sleep(
            next_refresh_delay(interval, refresh_jitter_entropy())
                .unwrap_or(Duration::from_secs(3600)),
        ));

        loop {
            tokio::select! {
                () = stop.notified() => break,
                _ = token_ticker.tick() => {
                    if let Err(e) = daemon.refresh_bootstrap(true).await {
                        tracing::warn!(
                            "proactive token refresh failed: {}",
                            redact_url_credentials(&format!("{e:#}"))
                        );
                    }
                }
                _ = async {
                    match &mut bootstrap_ticker {
                        Some(t) => t.tick().await,
                        None => std::future::pending().await,
                    }
                } => {
                    if let Err(e) = daemon.refresh_bootstrap(true).await {
                        tracing::warn!(
                            "periodic bootstrap workspace/scope sync failed: {}",
                            redact_url_credentials(&format!("{e:#}"))
                        );
                    }
                }
                _ = async {
                    if poll_enabled {
                        poll_sleep.as_mut().await;
                    } else {
                        std::future::pending::<()>().await;
                    }
                } => {
                    if let Err(e) = daemon.servers_repo.fetch().await {
                        tracing::warn!(
                            "background servers fetch failed: {}",
                            redact_url_credentials(&format!("{e:#}"))
                        );
                    } else {
                        daemon.publish_servers_if_manual().await;
                    }
                    if let Some(skills_repo) = &daemon.skills_repo
                        && let Err(e) = skills_repo.pull_if_clean().await
                    {
                        tracing::warn!(
                            "background skills pull failed: {}",
                            redact_url_credentials(&format!("{e:#}"))
                        );
                    }
                    if let Some(home_repo) = &daemon.home_repo
                        && let Err(e) = home_repo.fetch_remote().await
                    {
                        tracing::warn!(
                            "background home fetch failed: {}",
                            redact_url_credentials(&format!("{e:#}"))
                        );
                    }
                    daemon.workspaces.pull_all().await;
                    if let Some(delay) = next_refresh_delay(interval, refresh_jitter_entropy()) {
                        poll_sleep
                            .as_mut()
                            .reset(tokio::time::Instant::now() + delay);
                    }
                }
                _ = async {
                    match &mut sighup {
                        Some(s) => s.recv().await,
                        None => std::future::pending().await,
                    }
                } => {
                    match daemon.refresh_now().await {
                        Ok(st) => {
                            println!(
                                "REFRESHED servers={} skills={}",
                                short_sha(&st.servers_commit),
                                short_sha(&st.skills_commit)
                            );
                        }
                        Err(e) => tracing::warn!(
                            "SIGHUP refresh failed: {}",
                            redact_url_credentials(&format!("{e:#}"))
                        ),
                    }
                }
            }
        }
    })
}

async fn wait_for_manual_shutdown(abs_mount: &Path) {
    let mut sigterm = signal(SignalKind::terminate()).ok();
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {
            tracing::info!("received SIGINT, stopping manual-mode daemon for {}", abs_mount.display());
        }
        _ = async {
            match &mut sigterm {
                Some(s) => s.recv().await,
                None => std::future::pending().await,
            }
        } => {
            tracing::info!("received SIGTERM, stopping manual-mode daemon for {}", abs_mount.display());
        }
    }
}

/// Returns `true` if `nfs_task` is still running and should be aborted after unmount.
async fn wait_for_shutdown(
    abs_mount: &Path,
    nfs_task: &mut tokio::task::JoinHandle<std::io::Result<()>>,
) -> bool {
    let mut sigterm = signal(SignalKind::terminate()).ok();
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {
            tracing::info!("received SIGINT, flushing and unmounting {}", abs_mount.display());
            true
        }
        _ = async {
            match &mut sigterm {
                Some(s) => s.recv().await,
                None => std::future::pending().await,
            }
        } => {
            tracing::info!("received SIGTERM, flushing and unmounting {}", abs_mount.display());
            true
        }
        res = nfs_task => {
            tracing::warn!("NFS server exited unexpectedly: {:?}", res);
            false
        }
    }
}

pub fn mount_loopback_nfs(port: u16, mount_point: &Path) -> Result<()> {
    if let Err(e) = fs::create_dir_all(mount_point) {
        if cfg!(target_os = "macos") && mount_point.starts_with("/Volumes") {
            bail!(
                "cannot create {}: {e} — run `mcpfs setup` once or pass --mountpoint ~/mcpfs",
                mount_point.display()
            );
        }
        return Err(e).with_context(|| format!("create mountpoint {}", mount_point.display()));
    }

    let opts = format!(
        "nolocks,vers=3,tcp,rsize=65536,wsize=65536,noac,port={port},mountport={port},soft,timeo=10"
    );

    let out = if cfg!(target_os = "macos") {
        Command::new("/sbin/mount_nfs")
            .args(["-o", &opts, "127.0.0.1:/"])
            .arg(mount_point)
            .output()
            .context("execute /sbin/mount_nfs")?
    } else {
        Command::new("mount")
            .args(["-t", "nfs", "-o", &opts, "127.0.0.1:/"])
            .arg(mount_point)
            .output()
            .context("execute mount -t nfs")?
    };

    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        let stdout = String::from_utf8_lossy(&out.stdout);
        bail!(
            "mount_nfs failed for {}: {} {}",
            mount_point.display(),
            stdout.trim(),
            stderr.trim()
        );
    }
    Ok(())
}

pub fn unmount_volume(mount_point: &Path) {
    let umount_bin = if cfg!(target_os = "macos") {
        "/sbin/umount"
    } else {
        "umount"
    };
    let ok = Command::new(umount_bin)
        .arg(mount_point)
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    if !ok {
        let _ = Command::new(umount_bin).arg("-f").arg(mount_point).status();
    }
}
