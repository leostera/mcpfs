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

use crate::client::{ApiClient, BootstrapResponse, RpcForwarder, WorkspaceProvisioner};
use crate::config::{
    DaemonRecord, default_socket_path, load_config, remove_daemon_record, save_daemon_record,
    servers_cache_dir, short_sha, worktrees_root_dir,
};
use crate::fs::UnifiedVolumeFS;
use crate::gitrepo::{
    DEFAULT_WRITE_DEBOUNCE, ReadOnlyGitRepo, WorkspaceManager, WritableGitRepo,
};
use crate::keychain::{default_token_store, token_account_for_config};
use crate::socket::{ControlHandler, ControlSocketServer, DaemonStatus, WorkspaceStatus};

const PROACTIVE_TOKEN_REFRESH_INTERVAL: Duration = Duration::from_secs(45 * 60);
const REACTIVE_REFRESH_COOLDOWN: Duration = Duration::from_secs(10);

#[derive(Debug, Clone)]
pub struct DaemonOptions {
    pub worker_url: Option<String>,
    pub api_base: Option<String>,
    pub user_id: Option<String>,
    pub mount_point: PathBuf,
    pub socket_path: Option<PathBuf>,
    pub cache_dir: Option<PathBuf>,
    pub worktrees_dir: Option<PathBuf>,
    pub refresh_interval: Duration,
    pub debounce: Duration,
    pub ready_fd: Option<i32>,
    pub log_path: Option<PathBuf>,
}

struct DaemonInner {
    opts: DaemonOptions,
    abs_mount: PathBuf,
    socket_path: PathBuf,
    worker_url: String,
    api_base: String,
    api_client: Arc<ApiClient>,
    servers_repo: Arc<ReadOnlyGitRepo>,
    skills_repo: Arc<WritableGitRepo>,
    workspaces: Arc<WorkspaceManager>,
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
            tracing::warn!("update servers repo token failed: {e}");
        }
        if let Err(e) = self.skills_repo.update_token(&boot.skills_repo.token).await {
            tracing::warn!("update skills repo token failed: {e}");
        }
        if let Err(e) = self.workspaces.sync_from_bootstrap(&boot.workspaces).await {
            tracing::warn!("sync workspaces from bootstrap failed: {e}");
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

    async fn status_snapshot(&self) -> DaemonStatus {
        let (user_id, last_refresh) = {
            let st = self.state.lock().expect("state lock");
            (st.user_id.clone(), st.last_refresh_rfc3339.clone())
        };
        DaemonStatus {
            ok: true,
            pid: std::process::id(),
            user_id: if user_id.is_empty() {
                None
            } else {
                Some(user_id)
            },
            worker_url: self.worker_url.clone(),
            mount_point: self.abs_mount.to_string_lossy().to_string(),
            socket_path: self.socket_path.to_string_lossy().to_string(),
            servers_commit: self.servers_repo.snapshot().head.clone(),
            skills_commit: self.skills_repo.head(),
            workspaces: self.workspaces.names(),
            last_refresh,
            started_at: self.started_at.clone(),
        }
    }

    async fn refresh_now(&self) -> Result<DaemonStatus> {
        self.refresh_bootstrap(true).await?;
        self.servers_repo
            .fetch()
            .await
            .context("fetch servers repo")?;
        if let Err(e) = self.skills_repo.pull_if_clean().await {
            tracing::warn!("pull skills repo failed: {e}");
        }
        self.workspaces.pull_all().await;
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
                let boot = d.refresh_bootstrap(false).await?;
                Ok(boot.servers_repo.token)
            })
        }));

        let weak_sk = Arc::downgrade(self);
        self.skills_repo.set_token_refresher(Arc::new(move || {
            let weak = weak_sk.clone();
            Box::pin(async move {
                let Some(d) = weak.upgrade() else {
                    bail!("daemon stopped");
                };
                let boot = d.refresh_bootstrap(false).await?;
                Ok(boot.skills_repo.token)
            })
        }));

        let weak_ws = Arc::downgrade(self);
        self.workspaces.set_token_refresher(Arc::new(move |ws_name| {
            let weak = weak_ws.clone();
            Box::pin(async move {
                let Some(d) = weak.upgrade() else {
                    bail!("daemon stopped");
                };
                let boot = d.refresh_bootstrap(false).await?;
                if let Some(found) = boot.workspaces.iter().find(|w| w.name == ws_name) {
                    return Ok(found.token.clone());
                }
                let fresh = d.api_client.create_workspace(&ws_name).await?;
                Ok(fresh.token)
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
            api_base: Some(self.api_base.clone()),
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
impl ControlHandler for DaemonInner {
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
                .to_string_lossy()
                .to_string(),
            commit: repo.head(),
        })
    }
}

pub async fn run_daemon(mut opts: DaemonOptions) -> Result<()> {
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
    let worktrees_dir = match &opts.worktrees_dir {
        Some(p) => p.clone(),
        None => worktrees_root_dir()?,
    };
    if opts.debounce.is_zero() {
        opts.debounce = DEFAULT_WRITE_DEBOUNCE;
    }

    let loaded_cfg = load_config().ok();
    let worker_url = opts
        .worker_url
        .clone()
        .or_else(|| loaded_cfg.as_ref().map(|c| c.worker_url.clone()))
        .ok_or_else(|| anyhow::anyhow!("not signed in — run `mcpfs setup` first"))?;
    let resolved_api_base = opts.api_base.clone().or_else(|| {
        let cfg = loaded_cfg.as_ref()?;
        let same_origin = opts
            .worker_url
            .as_deref()
            .map(|u| u.trim_end_matches('/') == cfg.worker_url.trim_end_matches('/'))
            .unwrap_or(true);
        if same_origin {
            Some(cfg.effective_api_base())
        } else {
            None
        }
    });
    let account = opts
        .user_id
        .clone()
        .unwrap_or_else(|| token_account_for_config(loaded_cfg.as_ref()));

    let token_store = default_token_store();
    let api_client = Arc::new(match resolved_api_base {
        Some(base) => ApiClient::with_api_base(worker_url.clone(), base, account, Some(token_store))?,
        None => ApiClient::new(worker_url.clone(), account, Some(token_store))?,
    });
    let api_base = api_client.api_base().to_string();
    let boot = api_client
        .bootstrap()
        .await
        .with_context(|| format!("could not connect to {worker_url}"))?;

    let servers_repo = Arc::new(
        ReadOnlyGitRepo::open(
            boot.servers_repo.remote.clone(),
            &boot.servers_repo.token,
            "main",
            cache_dir,
        )
        .await
        .context("initialize servers repo")?,
    );

    let skills_dir = worktrees_dir.join("skills");
    let skills_repo = WritableGitRepo::open(
        "skills",
        boot.skills_repo.remote.clone(),
        &boot.skills_repo.token,
        "main",
        skills_dir,
        opts.debounce,
    )
    .await
    .context("initialize skills repo")?;

    let ws_mgr = Arc::new(WorkspaceManager::new(
        worktrees_dir.join("workspaces"),
        opts.debounce,
        Some(api_client.clone()),
    ));
    ws_mgr.sync_from_bootstrap(&boot.workspaces).await?;

    let now_rfc3339 = chrono::Utc::now().to_rfc3339();
    let daemon = Arc::new(DaemonInner {
        opts: opts.clone(),
        abs_mount: abs_mount.clone(),
        socket_path: socket_path.clone(),
        worker_url,
        api_base,
        api_client: api_client.clone(),
        servers_repo: servers_repo.clone(),
        skills_repo: skills_repo.clone(),
        workspaces: ws_mgr.clone(),
        started_at: now_rfc3339.clone(),
        state: StdMutex::new(RefreshState {
            user_id: boot.user_id.clone(),
            last_refresh_at: Instant::now(),
            last_refresh_rfc3339: now_rfc3339,
            last_boot: boot,
        }),
    });
    daemon.wire_token_refreshers();

    let vfs = UnifiedVolumeFS::new(servers_repo.clone(), skills_repo.clone(), ws_mgr.clone());
    let nfs_listener = NFSTcpListener::bind("127.0.0.1:0", vfs)
        .await
        .context("bind local mount listener")?;
    let port = nfs_listener.get_listen_port();

    let nfs_task = tokio::spawn(async move { nfs_listener.handle_forever().await });

    if let Err(err) = mount_loopback_nfs(port, &abs_mount) {
        nfs_task.abort();
        return Err(err);
    }

    let mut sock_server = match ControlSocketServer::start(
        socket_path.clone(),
        api_client.clone() as Arc<dyn RpcForwarder>,
        daemon.clone() as Arc<dyn ControlHandler>,
    )
    .await
    {
        Ok(s) => s,
        Err(err) => {
            unmount_volume(&abs_mount);
            nfs_task.abort();
            return Err(err);
        }
    };

    daemon.announce_ready(port);

    let stop_refresh = Arc::new(Notify::new());
    let refresh_handle = spawn_refresh_loop(daemon.clone(), opts.refresh_interval, stop_refresh.clone());

    wait_for_shutdown(&abs_mount, nfs_task).await;

    stop_refresh.notify_waiters();
    refresh_handle.abort();

    if let Err(e) = skills_repo.close().await {
        tracing::warn!("flush skills on shutdown failed: {e}");
    }
    ws_mgr.close_all().await;
    sock_server.close();
    unmount_volume(&abs_mount);
    remove_daemon_record();
    Ok(())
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

        let mut poll_ticker = if !interval.is_zero() {
            let mut t = tokio::time::interval(interval);
            t.tick().await;
            Some(t)
        } else {
            None
        };

        loop {
            tokio::select! {
                () = stop.notified() => break,
                _ = token_ticker.tick() => {
                    if let Err(e) = daemon.refresh_bootstrap(true).await {
                        tracing::warn!("proactive token refresh failed: {e}");
                    }
                }
                _ = async {
                    match &mut poll_ticker {
                        Some(t) => t.tick().await,
                        None => std::future::pending().await,
                    }
                } => {
                    if let Err(e) = daemon.servers_repo.fetch().await {
                        tracing::warn!("background servers fetch failed: {e}");
                    }
                    if let Err(e) = daemon.skills_repo.pull_if_clean().await {
                        tracing::warn!("background skills pull failed: {e}");
                    }
                    daemon.workspaces.pull_all().await;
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
                        Err(e) => tracing::warn!("SIGHUP refresh failed: {e}"),
                    }
                }
            }
        }
    })
}

async fn wait_for_shutdown(
    abs_mount: &Path,
    mut nfs_task: tokio::task::JoinHandle<std::io::Result<()>>,
) {
    let mut sigterm = signal(SignalKind::terminate()).ok();
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {
            tracing::info!("received SIGINT, flushing and unmounting {}", abs_mount.display());
        }
        _ = async {
            match &mut sigterm {
                Some(s) => s.recv().await,
                None => std::future::pending().await,
            }
        } => {
            tracing::info!("received SIGTERM, flushing and unmounting {}", abs_mount.display());
        }
        res = &mut nfs_task => {
            tracing::warn!("NFS server exited unexpectedly: {:?}", res);
            return;
        }
    }
    nfs_task.abort();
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
