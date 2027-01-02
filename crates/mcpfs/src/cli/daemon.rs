use std::fs::{self, OpenOptions};
use std::io::{self, BufRead, BufReader, IsTerminal};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::os::unix::io::{AsRawFd, FromRawFd};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use clap::{Args, Subcommand};
use console::style;

use mcpfs::config::{
    CliConfig, DaemonInstanceHolder, DaemonInstanceLock, DaemonLifecycleLock, DaemonRecord,
    LAUNCH_AGENT_LABEL, MountMode, daemon_instance_lock_path, daemon_log_path,
    dashboard_url_for_config, default_mount_point, default_socket_path,
    format_daemon_already_running_message, is_daemon_alive, is_pid_running_mcpfs_daemon,
    launch_agent_path, load_config, load_daemon_record, remove_daemon_record_if_pid,
    render_launch_agent_plist, save_config, servers_cache_dir, worktrees_root_dir,
};
use mcpfs::daemon::{DEFAULT_REFRESH_INTERVAL_SECS, DaemonOptions, run_daemon, unmount_volume};
use mcpfs::gitrepo::{DEFAULT_WRITE_DEBOUNCE, redact_url_credentials};
use mcpfs::keychain::{default_token_store, token_account_for_config};
use mcpfs::manual::is_path_nfs_mounted;
use mcpfs::socket::{SocketClient, is_daemon_unavailable};
use mcpfs::ui::CliUi;

#[derive(Args)]
pub(crate) struct DaemonCmdArgs {
    #[command(subcommand)]
    pub action: Option<DaemonAction>,
    #[command(flatten)]
    pub run: DaemonRunArgs,
}

#[derive(Subcommand)]
pub(crate) enum DaemonAction {
    /// Start the background mount service using your saved credentials
    Start {
        /// Directory to mount your tools at
        #[arg(long, alias = "mount")]
        mountpoint: Option<PathBuf>,
    },
    /// Unmount and stop the background service
    Stop,
    /// Restart the background mount service
    Restart {
        /// Directory to mount your tools at
        #[arg(long, alias = "mount")]
        mountpoint: Option<PathBuf>,
    },
    /// Show background service status
    Status,
    /// Show background service logs
    Logs,
    /// Run the mount service in the foreground
    Run(Box<DaemonRunArgs>),
}

#[derive(Args)]
pub(crate) struct DaemonRunArgs {
    #[arg(long, alias = "mount")]
    pub mountpoint: Option<PathBuf>,
    #[arg(long, value_name = "managed|manual")]
    pub mode: Option<MountMode>,
    #[arg(long)]
    pub socket: Option<PathBuf>,
    #[arg(long)]
    pub worker_url: Option<String>,
    #[arg(long)]
    pub user_id: Option<String>,
    #[arg(long)]
    pub cache_dir: Option<PathBuf>,
    #[arg(long)]
    pub worktrees_dir: Option<PathBuf>,
    #[arg(long, default_value_t = DEFAULT_REFRESH_INTERVAL_SECS)]
    pub refresh_secs: u64,
    #[arg(long, default_value_t = 750)]
    pub debounce_ms: u64,
    #[arg(long)]
    pub background: bool,
    #[arg(long)]
    pub foreground: bool,
    #[arg(long, hide = true)]
    pub ready_fd: Option<i32>,
    #[arg(long)]
    pub log_path: Option<PathBuf>,
}

pub(crate) enum DaemonRefreshOutcome {
    NotRunning,
    Refreshed(String),
    Failed(anyhow::Error),
}

struct SavedDaemonTarget {
    cfg: CliConfig,
    mount_point: PathBuf,
}

pub(crate) async fn cmd_daemon(args: DaemonCmdArgs) -> Result<()> {
    match args.action {
        Some(DaemonAction::Start { mountpoint }) => cmd_daemon_start(mountpoint).await,
        Some(DaemonAction::Stop) => cmd_daemon_stop().await,
        Some(DaemonAction::Restart { mountpoint }) => cmd_daemon_restart(mountpoint).await,
        Some(DaemonAction::Status) => cmd_status().await,
        Some(DaemonAction::Logs) => cmd_logs(),
        Some(DaemonAction::Run(run_args)) => cmd_daemon_run(*run_args).await,
        None => cmd_daemon_run(args.run).await,
    }
}

async fn cmd_daemon_run(args: DaemonRunArgs) -> Result<()> {
    let saved_cfg = load_config().ok();
    let target = match args.mountpoint {
        Some(p) => p,
        None => match saved_cfg
            .as_ref()
            .and_then(|c| c.mount_point.as_deref().map(PathBuf::from))
        {
            Some(p) => p,
            None => default_mount_point()?,
        },
    };
    let mode = args
        .mode
        .or_else(|| saved_cfg.as_ref().map(|c| c.mode))
        .unwrap_or_default();
    let opts = DaemonOptions {
        worker_url: args.worker_url,
        user_id: args.user_id,
        mount_point: target.clone(),
        mode,
        socket_path: args.socket,
        cache_dir: args.cache_dir,
        worktrees_dir: args.worktrees_dir,
        refresh_interval: Duration::from_secs(args.refresh_secs),
        debounce: Duration::from_millis(args.debounce_ms),
        ready_fd: args.ready_fd,
        log_path: args.log_path.or_else(|| daemon_log_path().ok()),
    };
    if args.background {
        let sock_path = match &opts.socket_path {
            Some(p) => p.clone(),
            None => default_socket_path()?,
        };
        if let Some(holder) = detect_running_daemon_holder(&sock_path)? {
            bail!("{}", format_daemon_already_running_message(holder.as_ref()));
        }
        spawn_background_daemon(&opts)?;
        println!("✓ Mounted {}", target.display());
        Ok(())
    } else {
        run_daemon(opts).await
    }
}

fn detect_running_daemon_holder(socket_path: &Path) -> Result<Option<Option<DaemonInstanceHolder>>> {
    let lock_path = daemon_instance_lock_path(socket_path);
    if let Some(holder) = DaemonInstanceLock::probe_locked_at(&lock_path)? {
        return Ok(Some(holder));
    }
    if let Ok(rec) = load_daemon_record()
        && is_daemon_alive(&rec)
        && (rec.socket_path.is_empty() || Path::new(&rec.socket_path) == socket_path)
    {
        return Ok(Some(Some(DaemonInstanceHolder {
            pid: rec.pid,
            mount_point: if rec.mount_point.is_empty() {
                None
            } else {
                Some(rec.mount_point)
            },
        })));
    }
    Ok(None)
}

fn load_saved_daemon_config(mountpoint: Option<PathBuf>) -> Result<SavedDaemonTarget> {
    let mut cfg = load_config().context("not signed in — run `mcpfs setup` first")?;
    let account = token_account_for_config(Some(&cfg));
    default_token_store()
        .load(&account)
        .context("missing saved credentials — run `mcpfs setup` first")?;
    let target = match mountpoint {
        Some(p) => {
            cfg.mount_point = Some(p.to_string_lossy().to_string());
            save_config(cfg.clone())?;
            p
        }
        None => cfg
            .mount_point
            .as_deref()
            .map(PathBuf::from)
            .unwrap_or(default_mount_point()?),
    };
    Ok(SavedDaemonTarget {
        cfg,
        mount_point: target,
    })
}

pub(crate) async fn cmd_daemon_start(mountpoint: Option<PathBuf>) -> Result<()> {
    let ui = CliUi::detect();
    ui.intro("mcpfs start");
    let _lifecycle_lock = acquire_lifecycle_lock_async().await?;
    let sock_path = default_socket_path()?;
    if let Some(holder) = detect_running_daemon_holder(&sock_path)? {
        let msg = format_daemon_already_running_message(holder.as_ref());
        ui.outro_cancel(&msg);
        bail!("{msg}");
    }
    let saved = load_saved_daemon_config(mountpoint)?;
    ensure_mountpoint_dir(&saved.mount_point)?;
    let spinner = ui.spinner(&format!("Mounting {}...", saved.mount_point.display()));
    let opts = daemon_options_for_config(&saved.cfg, saved.mount_point.clone())?;
    if let Err(err) = spawn_background_daemon(&opts) {
        spinner.stop_error(&format!("Could not mount {}", saved.mount_point.display()));
        ui.outro_cancel("Start failed");
        return Err(err);
    }
    spinner.stop_success(&format!("Mounted {}", saved.mount_point.display()));
    ui.outro("Service running");
    Ok(())
}

async fn acquire_lifecycle_lock_async() -> Result<DaemonLifecycleLock> {
    tokio::task::spawn_blocking(DaemonLifecycleLock::acquire)
        .await
        .context("join daemon lifecycle lock task")?
}

async fn stop_orphan_locked_daemon_if_any(socket_path: &Path) -> Option<String> {
    let lock_path = daemon_instance_lock_path(socket_path);
    let Ok(Some(Some(holder))) = DaemonInstanceLock::probe_locked_at(&lock_path) else {
        return None;
    };
    if !is_pid_running_mcpfs_daemon(holder.pid) {
        return None;
    }
    let synthetic = DaemonRecord {
        pid: holder.pid,
        port: 0,
        mount_point: holder.mount_point.clone().unwrap_or_default(),
        socket_path: socket_path.to_string_lossy().to_string(),
        worker_url: String::new(),
        user_id: None,
        started_at: String::new(),
        log_path: String::new(),
    };
    let _ = stop_running_daemon_quiet(&synthetic).await;
    Some(
        holder
            .mount_point
            .unwrap_or_else(|| format!("pid {}", holder.pid)),
    )
}

pub(crate) async fn cmd_daemon_stop() -> Result<()> {
    let ui = CliUi::detect();
    ui.intro("mcpfs stop");
    let _lifecycle_lock = acquire_lifecycle_lock_async().await?;
    let sock_path = default_socket_path()?;
    if let Ok(rec) = load_daemon_record() {
        stop_running_daemon_quiet(&rec).await?;
        let _ = stop_orphan_locked_daemon_if_any(&sock_path).await;
        ui.success(&format!("Unmounted {}", rec.mount_point));
        ui.outro("Stopped");
        return Ok(());
    }
    if let Some(label) = stop_orphan_locked_daemon_if_any(&sock_path).await {
        ui.success(&format!("Stopped daemon ({label})"));
        ui.outro("Stopped");
        return Ok(());
    }
    cleanup_orphan_stale_socket().await;
    ui.info("Mount service is not running.");
    ui.outro("Stopped");
    Ok(())
}

async fn cleanup_orphan_stale_socket() {
    let Ok(sock_path) = default_socket_path() else {
        return;
    };
    if !sock_path.exists() {
        return;
    }
    if SocketClient::new(sock_path.clone()).status().await.is_err() {
        let _ = fs::remove_file(&sock_path);
    }
}

pub(crate) async fn cmd_daemon_restart(mountpoint: Option<PathBuf>) -> Result<()> {
    let ui = CliUi::detect();
    ui.intro("mcpfs restart");
    let _lifecycle_lock = acquire_lifecycle_lock_async().await?;
    let saved = load_saved_daemon_config(mountpoint)?;
    let sock_path = default_socket_path()?;
    if let Ok(rec) = load_daemon_record() {
        let _ = stop_running_daemon_quiet(&rec).await;
    } else {
        cleanup_orphan_stale_socket().await;
    }
    let _ = stop_orphan_locked_daemon_if_any(&sock_path).await;
    ensure_mountpoint_dir(&saved.mount_point)?;
    let spinner = ui.spinner(&format!("Restarting {}...", saved.mount_point.display()));
    let opts = daemon_options_for_config(&saved.cfg, saved.mount_point.clone())?;
    if let Err(err) = spawn_background_daemon(&opts) {
        spinner.stop_error(&format!("Could not mount {}", saved.mount_point.display()));
        ui.outro_cancel("Restart failed");
        return Err(err);
    }
    spinner.stop_success(&format!("Mounted {}", saved.mount_point.display()));
    ui.outro("Service running");
    Ok(())
}

fn print_kv(label: &str, value: impl std::fmt::Display) {
    println!("{} {}", style(format!("{label:<11}")).dim(), value);
}

fn print_account_lines(user: &str, account_url: Option<&str>, worker_url: &str) {
    if let Some(url) = account_url {
        print_kv(
            "account:",
            format!("{} {}", style(user).bold(), style(format!("({url})")).dim()),
        );
    } else {
        print_kv("account:", style(user).bold());
        print_kv("server:", style(worker_url).dim());
    }
}

pub(crate) fn is_daemon_version_current(st: &mcpfs::socket::DaemonStatus) -> bool {
    st.version.as_deref() == Some(env!("CARGO_PKG_VERSION"))
}

pub(crate) async fn cmd_status() -> Result<()> {
    let cfg = load_config().ok();
    let sock_path = default_socket_path()?;
    if let Ok(st) = SocketClient::new(sock_path).status().await {
        print_kv("status:", style("mounted").green().bold());
        if !is_daemon_version_current(&st) {
            let running = st
                .version
                .as_deref()
                .map(|v| format!("v{v}"))
                .unwrap_or_else(|| "older version".to_string());
            print_kv(
                "daemon:",
                style(format!(
                    "{running} (CLI is v{} — run `mcpfs daemon restart`)",
                    env!("CARGO_PKG_VERSION")
                ))
                .yellow(),
            );
        }
        let user = st
            .user_id
            .as_deref()
            .or_else(|| cfg.as_ref().and_then(|c| c.user_id.as_deref()))
            .unwrap_or("-");
        print_account_lines(
            user,
            cfg.as_ref().and_then(|c| c.account_url.as_deref()),
            &st.worker_url,
        );
        if let Some(cfg_ref) = &cfg {
            print_kv("dashboard:", style(dashboard_url_for_config(cfg_ref)).cyan());
        }
        let mode_label = if st.mode == "manual" {
            "manual (Git-native)"
        } else {
            "managed"
        };
        print_kv("mode:", style(mode_label).magenta());
        print_kv("mount:", style(&st.mount_point).yellow());
        if st.workspaces.is_empty() {
            print_kv("workspaces:", style("(none)").dim());
        } else {
            print_kv("workspaces:", st.workspaces.join(", "));
        }
        return Ok(());
    }

    if let Ok(rec) = load_daemon_record()
        && is_daemon_alive(&rec)
    {
        print_kv("status:", style("starting").yellow().bold());
        print_kv("mount:", style(&rec.mount_point).yellow());
        return Ok(());
    }

    match cfg {
        Some(cfg) => {
            print_kv("status:", style("not mounted").yellow().bold());
            let user = cfg.user_id.as_deref().unwrap_or("-");
            print_account_lines(user, cfg.account_url.as_deref(), &cfg.worker_url);
            print_kv("dashboard:", style(dashboard_url_for_config(&cfg)).cyan());
            print_kv("mode:", style(cfg.mode.as_str()).magenta());
            print_kv(
                "mount:",
                style(cfg.mount_point.as_deref().unwrap_or("(default)")).yellow(),
            );
            println!(
                "{} {} {}",
                style("Run").dim(),
                style("`mcpfs start`").cyan(),
                style("to mount your folder.").dim(),
            );
        }
        None => {
            print_kv("status:", style("not set up").dim());
            println!(
                "{} {} {}",
                style("Run").dim(),
                style("`mcpfs setup`").cyan(),
                style("to sign in and mount your tools.").dim(),
            );
        }
    }
    Ok(())
}

pub(crate) fn cmd_logs() -> Result<()> {
    let path = daemon_log_path()?;
    let text = fs::read_to_string(&path)
        .with_context(|| format!("read service log {}", path.display()))?;
    print!("{}", redact_url_credentials(&text));
    Ok(())
}

pub(crate) fn install_launch_agent(target: &Path) -> Result<()> {
    let exe = std::env::current_exe().context("resolve current executable")?;
    let log_path = daemon_log_path()?;
    if let Some(parent) = log_path.parent() {
        fs::create_dir_all(parent)?;
    }
    let plist_path = launch_agent_path()?;
    if let Some(parent) = plist_path.parent() {
        fs::create_dir_all(parent)?;
    }
    let plist = render_launch_agent_plist(&exe, target, &log_path);
    fs::write(&plist_path, plist)?;
    Ok(())
}

pub(crate) fn uninstall_launch_agent() -> Result<bool> {
    if !cfg!(target_os = "macos") {
        return Ok(false);
    }
    // SAFETY: getuid is an always-safe POSIX syscall with no pointer arguments.
    let uid = unsafe { libc::getuid() };
    let target = format!("gui/{uid}/{LAUNCH_AGENT_LABEL}");
    let booted_out = Command::new("launchctl")
        .args(["bootout", &target])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success());

    let plist_path = launch_agent_path()?;
    let removed_plist = match fs::remove_file(&plist_path) {
        Ok(()) => true,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => false,
        Err(err) => {
            return Err(err).with_context(|| format!("remove {}", plist_path.display()));
        }
    };
    Ok(booted_out || removed_plist)
}

pub(crate) fn ensure_mountpoint_dir(target: &Path) -> Result<()> {
    if fs::create_dir_all(target).is_ok() {
        if target.starts_with("/Users/Shared") {
            let _ = fs::set_permissions(target, fs::Permissions::from_mode(0o700));
        }
        return Ok(());
    }
    if !cfg!(target_os = "macos") {
        bail!(
            "cannot create {} (use a user-writable directory or pass --mountpoint ~/.mcpfs)",
            target.display()
        );
    }
    // SAFETY: getuid/getgid are always-safe POSIX syscalls with no pointer arguments.
    let uid = unsafe { libc::getuid() }.to_string();
    // SAFETY: getgid is an always-safe POSIX syscall with no pointer arguments.
    let gid = unsafe { libc::getgid() }.to_string();
    if !io::stdin().is_terminal() {
        let status = Command::new("sudo")
            .args(["-n", "install", "-d", "-o", &uid, "-g", &gid, "-m", "755"])
            .arg(target)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        if status.is_ok_and(|s| s.success()) {
            return Ok(());
        }
        bail!(
            "cannot create {} without administrator privileges in non-interactive mode — pass --mountpoint ~/mcpfs or run: sudo install -d -o {uid} -g {gid} -m 755 {}",
            target.display(),
            target.display()
        );
    }
    println!(
        "Creating {} (requires administrator privileges once)...",
        target.display()
    );
    let status = Command::new("sudo")
        .args(["install", "-d", "-o", &uid, "-g", &gid, "-m", "755"])
        .arg(target)
        .status()
        .context("run sudo install")?;
    if !status.success() {
        bail!(
            "failed to create {} — run manually: sudo install -d -o {uid} -g {gid} {}",
            target.display(),
            target.display()
        );
    }
    Ok(())
}

fn daemon_options_for_config(cfg: &CliConfig, target_mount: PathBuf) -> Result<DaemonOptions> {
    Ok(DaemonOptions {
        worker_url: Some(cfg.worker_url.clone()),
        user_id: cfg.user_id.clone(),
        mount_point: target_mount,
        mode: cfg.mode,
        socket_path: Some(default_socket_path()?),
        cache_dir: Some(servers_cache_dir()?),
        worktrees_dir: Some(worktrees_root_dir()?),
        refresh_interval: Duration::from_secs(DEFAULT_REFRESH_INTERVAL_SECS),
        debounce: DEFAULT_WRITE_DEBOUNCE,
        ready_fd: None,
        log_path: Some(daemon_log_path()?),
    })
}

pub(crate) async fn ensure_daemon_running(cfg: &CliConfig) -> Result<()> {
    let _lifecycle_lock = acquire_lifecycle_lock_async().await?;
    let target_mount = cfg
        .mount_point
        .as_deref()
        .map(PathBuf::from)
        .unwrap_or(default_mount_point()?);

    if let Ok(existing) = load_daemon_record() {
        if is_daemon_alive(&existing) {
            if existing.mount_point == target_mount.to_string_lossy()
                && existing.worker_url == cfg.worker_url
                && existing.user_id == cfg.user_id
            {
                let sc = SocketClient::new(PathBuf::from(&existing.socket_path));
                if let Ok(st) = sc.refresh().await
                    && (st.mode.is_empty() || st.mode == cfg.mode.as_str())
                    && is_daemon_version_current(&st)
                {
                    return Ok(());
                }
            }
            let _ = stop_running_daemon_quiet(&existing).await;
        } else {
            // Stale daemon record left by a crashed/killed daemon: clean up stale
            // mount, socket, and PID record before spawning a replacement.
            let _ = stop_running_daemon_quiet(&existing).await;
        }
    } else {
        cleanup_orphan_stale_socket().await;
    }

    let opts = daemon_options_for_config(cfg, target_mount)?;
    if let Some(sock) = &opts.socket_path {
        let _ = stop_orphan_locked_daemon_if_any(sock).await;
    }
    spawn_background_daemon(&opts)
}

pub(crate) async fn stop_running_daemon_quiet(rec: &DaemonRecord) -> Result<()> {
    if is_daemon_alive(rec) {
        // SAFETY: rec.pid was just verified by is_daemon_alive to be our mcpfs daemon process.
        unsafe {
            libc::kill(rec.pid as libc::pid_t, libc::SIGTERM);
        }
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline && is_daemon_alive(rec) {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        if is_daemon_alive(rec) {
            // SAFETY: rec.pid is still verified as our mcpfs daemon process after SIGTERM grace period.
            unsafe {
                libc::kill(rec.pid as libc::pid_t, libc::SIGKILL);
            }
            let kill_deadline = Instant::now() + Duration::from_secs(1);
            while Instant::now() < kill_deadline && is_daemon_alive(rec) {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        }
    }
    let replaced_by_live = load_daemon_record()
        .ok()
        .is_some_and(|cur| cur.pid != rec.pid && is_daemon_alive(&cur));
    if !replaced_by_live {
        if !rec.mount_point.is_empty() && is_path_nfs_mounted(Path::new(&rec.mount_point)) {
            unmount_volume(Path::new(&rec.mount_point));
        }
        if !rec.socket_path.is_empty() {
            let live_other_socket = SocketClient::new(PathBuf::from(&rec.socket_path))
                .status()
                .await
                .is_ok_and(|st| st.pid != rec.pid);
            if !live_other_socket {
                let _ = fs::remove_file(&rec.socket_path);
            }
        }
    }
    remove_daemon_record_if_pid(rec.pid);
    Ok(())
}

pub(crate) async fn notify_daemon_refresh() -> DaemonRefreshOutcome {
    let Ok(sock_path) = default_socket_path() else {
        return DaemonRefreshOutcome::NotRunning;
    };
    if !sock_path.exists() {
        return DaemonRefreshOutcome::NotRunning;
    }
    match SocketClient::new(sock_path).refresh().await {
        Ok(st) => DaemonRefreshOutcome::Refreshed(st.mount_point),
        Err(err) if is_daemon_unavailable(&err) => DaemonRefreshOutcome::NotRunning,
        Err(err) => DaemonRefreshOutcome::Failed(err),
    }
}

fn build_daemon_args(opts: &DaemonOptions, ready_fd: i32) -> Vec<String> {
    let mut args = vec![
        "daemon".to_string(),
        "--foreground".to_string(),
        "--mountpoint".to_string(),
        opts.mount_point.to_string_lossy().to_string(),
        "--mode".to_string(),
        opts.mode.as_str().to_string(),
        "--refresh-secs".to_string(),
        opts.refresh_interval.as_secs().to_string(),
        "--debounce-ms".to_string(),
        opts.debounce.as_millis().to_string(),
        "--ready-fd".to_string(),
        ready_fd.to_string(),
    ];
    if let Some(url) = &opts.worker_url {
        args.push("--worker-url".to_string());
        args.push(url.clone());
    }
    if let Some(uid) = &opts.user_id {
        args.push("--user-id".to_string());
        args.push(uid.clone());
    }
    if let Some(sock) = &opts.socket_path {
        args.push("--socket".to_string());
        args.push(sock.to_string_lossy().to_string());
    }
    if let Some(cache) = &opts.cache_dir {
        args.push("--cache-dir".to_string());
        args.push(cache.to_string_lossy().to_string());
    }
    if let Some(wt) = &opts.worktrees_dir {
        args.push("--worktrees-dir".to_string());
        args.push(wt.to_string_lossy().to_string());
    }
    if let Some(log) = &opts.log_path {
        args.push("--log-path".to_string());
        args.push(log.to_string_lossy().to_string());
    }
    args
}

fn spawn_background_daemon(opts: &DaemonOptions) -> Result<()> {
    let log_path = match &opts.log_path {
        Some(p) => p.clone(),
        None => daemon_log_path()?,
    };
    if let Some(parent) = log_path.parent() {
        fs::create_dir_all(parent)?;
        let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
    }
    let log_file = OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .open(&log_path)
        .with_context(|| format!("open log {}", log_path.display()))?;
    let _ = fs::set_permissions(&log_path, fs::Permissions::from_mode(0o600));
    let log_err = log_file.try_clone()?;

    // Create a pipe so the child can signal READY synchronously without blind sleeps.
    let mut fds = [0i32; 2];
    // SAFETY: fds is a valid 2-element i32 array passed to POSIX pipe(2).
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        bail!("failed to create ready pipe");
    }
    let read_fd = fds[0];
    let write_fd = fds[1];
    // SAFETY: read_fd and write_fd were just returned by a successful pipe(2) call.
    unsafe {
        libc::fcntl(read_fd, libc::F_SETFD, libc::FD_CLOEXEC);
        libc::fcntl(write_fd, libc::F_SETFD, 0);
    }

    let exe = std::env::current_exe().context("resolve current executable")?;
    let mut opts_with_log = opts.clone();
    opts_with_log.log_path = Some(log_path.clone());
    let args = build_daemon_args(&opts_with_log, write_fd);

    let mut cmd = Command::new(&exe);
    cmd.current_dir("/")
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::from(log_file))
        .stderr(Stdio::from(log_err));

    // SAFETY: setsid(2) is async-signal-safe and detaches the child daemon from the controlling TTY.
    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }

    let mut child = cmd.spawn().context("start background mount service")?;
    // SAFETY: write_fd is owned by the parent and no longer needed after spawn.
    unsafe {
        libc::close(write_fd);
    }

    // SAFETY: read_fd is a valid, exclusively owned pipe file descriptor transferred into File.
    let reader_file = unsafe { fs::File::from_raw_fd(read_fd) };
    let _ = reader_file.as_raw_fd();
    let mut reader = BufReader::new(reader_file);
    let mut line = String::new();
    let n = reader.read_line(&mut line).unwrap_or(0);
    if n == 0 || !line.starts_with("READY ") {
        let _ = child.try_wait();
        let tail = read_last_lines(&log_path, 20);
        bail!("background mount service exited before becoming ready:\n{tail}");
    }

    Ok(())
}

fn read_last_lines(path: &Path, count: usize) -> String {
    let Ok(text) = fs::read_to_string(path) else {
        return String::new();
    };
    let lines: Vec<&str> = text.lines().collect();
    let start = lines.len().saturating_sub(count);
    redact_url_credentials(&lines[start..].join("\n"))
}
