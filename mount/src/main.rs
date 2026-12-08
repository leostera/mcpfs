use std::fs::{self, OpenOptions};
use std::io::{self, BufRead, BufReader};
use std::os::unix::io::{AsRawFd, FromRawFd};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use clap::{Parser, Subcommand};
use url::Url;

use mcpfs::client::{
    ApiClient, LoginAuth, WorkspaceProvisioner, fetch_cloudflared_access_token,
    run_cloudflared_login,
};
use mcpfs::config::{
    CliConfig, DaemonRecord, daemon_log_path, default_mount_point, default_socket_path,
    is_daemon_alive, launch_agent_path, load_config, load_daemon_record, remove_config,
    remove_daemon_record, render_launch_agent_plist, save_config, servers_cache_dir, short_sha,
    short_sha_or_dash, validate_name, worktrees_root_dir,
};
use mcpfs::daemon::{DaemonOptions, run_daemon, unmount_volume};
use mcpfs::gitrepo::DEFAULT_WRITE_DEBOUNCE;
use mcpfs::keychain::{default_token_store, token_account_for_config};
use mcpfs::secrets_input::{collect_server_headers, default_op_read, prompt_hidden_tty};
use mcpfs::socket::SocketClient;

#[derive(Parser)]
#[command(
    name = "mcpfs",
    version,
    about = "Anthropic code-mode MCP filesystem daemon (mcpfsd) & CLI powered by Cloudflare Artifacts"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Prepare /Volumes/mcpfs mountpoint and macOS LaunchAgent (dev.leostera.mcpfsd)
    Setup {
        #[arg(long)]
        mountpoint: Option<PathBuf>,
        #[arg(long)]
        no_launchagent: bool,
    },
    /// Authenticate against your mcpfs Worker, save device token in Keychain & start mcpfsd
    Login {
        worker_url: String,
        #[arg(long)]
        access: bool,
        #[arg(long, env = "MCPFS_ADMIN_TOKEN")]
        admin_token: Option<String>,
        #[arg(long)]
        device_name: Option<String>,
        #[arg(long)]
        mountpoint: Option<PathBuf>,
        #[arg(long)]
        no_mount: bool,
    },
    /// Register an upstream MCP server on the Worker and refresh /Volumes/mcpfs/servers/
    Add {
        name: String,
        mcp_url: String,
        /// Upstream header: Key=op://..., Key (hidden TTY prompt), or Key=Value (repeatable)
        #[arg(long = "header")]
        headers: Vec<String>,
        /// Read upstream headers (Key=Value lines) from stdin (keeps secrets out of argv/history)
        #[arg(long)]
        header_stdin: bool,
        /// Prompt interactively (hidden TTY) for a Bearer token
        #[arg(long)]
        auth: bool,
        /// Skip immediate Artifacts sync
        #[arg(long)]
        no_sync: bool,
    },
    /// Remove an upstream MCP server and refresh /Volumes/mcpfs/servers/
    #[command(alias = "remove")]
    Rm { name: String },
    /// List configured upstream MCP servers
    #[command(alias = "list")]
    Ls,
    /// Re-discover upstream MCP tools and sync Artifacts servers repo
    Sync {
        #[arg(long = "async")]
        async_mode: bool,
    },
    /// Show mcpfsd daemon status, mountpoint, commits & workspaces
    Status,
    /// Show current authenticated identity
    Whoami,
    /// Stop daemon, revoke session and delete device token from Keychain
    Logout {
        /// Revoke all device sessions for this account
        #[arg(long)]
        all: bool,
    },
    /// Run the persistent mcpfsd NFSv3 + Unix socket daemon
    #[command(alias = "_daemon")]
    Daemon {
        #[arg(long, alias = "mount")]
        mountpoint: Option<PathBuf>,
        #[arg(long)]
        socket: Option<PathBuf>,
        #[arg(long)]
        worker_url: Option<String>,
        #[arg(long)]
        user_id: Option<String>,
        #[arg(long)]
        cache_dir: Option<PathBuf>,
        #[arg(long)]
        worktrees_dir: Option<PathBuf>,
        #[arg(long, default_value_t = 5)]
        refresh_secs: u64,
        #[arg(long, default_value_t = 750)]
        debounce_ms: u64,
        #[arg(long)]
        background: bool,
        #[arg(long)]
        foreground: bool,
        #[arg(long, hide = true)]
        ready_fd: Option<i32>,
        #[arg(long)]
        log_path: Option<PathBuf>,
    },
    /// Flush writes, unmount volume and stop mcpfsd
    #[command(alias = "unmount", alias = "umount")]
    Stop,
    /// Pull latest Artifacts commits into the mounted volume immediately
    Refresh,
    /// Manage per-folder Artifacts workspaces under /Volumes/mcpfs/workspace/
    #[command(alias = "ws")]
    Workspace {
        #[command(subcommand)]
        action: WorkspaceAction,
    },
    /// Print mcpfsd daemon logs
    Logs,
}

#[derive(Subcommand)]
enum WorkspaceAction {
    #[command(alias = "list")]
    Ls,
    Create { name: String },
    #[command(alias = "delete")]
    Rm { name: String },
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("warn")),
        )
        .with_target(false)
        .init();

    let cli = Cli::parse();
    if let Err(err) = dispatch(cli.command).await {
        eprintln!("mcpfs: {err:#}");
        std::process::exit(1);
    }
}

async fn dispatch(cmd: Commands) -> Result<()> {
    match cmd {
        Commands::Setup {
            mountpoint,
            no_launchagent,
        } => cmd_setup(mountpoint, no_launchagent),
        Commands::Login {
            worker_url,
            access,
            admin_token,
            device_name,
            mountpoint,
            no_mount,
        } => {
            cmd_login(
                &worker_url,
                access,
                admin_token,
                device_name,
                mountpoint,
                no_mount,
            )
            .await
        }
        Commands::Add {
            name,
            mcp_url,
            headers,
            header_stdin,
            auth,
            no_sync,
        } => cmd_add(&name, &mcp_url, &headers, header_stdin, auth, no_sync).await,
        Commands::Rm { name } => cmd_remove(&name).await,
        Commands::Ls => cmd_list().await,
        Commands::Sync { async_mode } => cmd_sync(async_mode).await,
        Commands::Status => cmd_status().await,
        Commands::Whoami => cmd_whoami().await,
        Commands::Logout { all } => cmd_logout(all).await,
        Commands::Daemon {
            mountpoint,
            socket,
            worker_url,
            user_id,
            cache_dir,
            worktrees_dir,
            refresh_secs,
            debounce_ms,
            background,
            foreground: _,
            ready_fd,
            log_path,
        } => {
            let target = match mountpoint {
                Some(p) => p,
                None => match load_config()
                    .ok()
                    .and_then(|c| c.mount_point.map(PathBuf::from))
                {
                    Some(p) => p,
                    None => default_mount_point()?,
                },
            };
            let opts = DaemonOptions {
                worker_url,
                user_id,
                mount_point: target,
                socket_path: socket,
                cache_dir,
                worktrees_dir,
                refresh_interval: Duration::from_secs(refresh_secs),
                debounce: Duration::from_millis(debounce_ms),
                ready_fd,
                log_path: log_path.or_else(|| daemon_log_path().ok()),
            };
            if background {
                spawn_background_daemon(&opts)
            } else {
                run_daemon(opts).await
            }
        }
        Commands::Stop => cmd_stop(),
        Commands::Refresh => cmd_refresh().await,
        Commands::Workspace { action } => cmd_workspace(action).await,
        Commands::Logs => cmd_logs(),
    }
}

fn cmd_setup(mountpoint: Option<PathBuf>, no_launchagent: bool) -> Result<()> {
    let target = match mountpoint {
        Some(p) => p,
        None => default_mount_point()?,
    };
    ensure_mountpoint_dir(&target)?;
    println!("Mountpoint ready: {}", target.display());

    if cfg!(target_os = "macos") && !no_launchagent {
        let exe = std::env::current_exe().context("resolve current executable")?;
        let log_path = daemon_log_path()?;
        if let Some(parent) = log_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let plist_path = launch_agent_path()?;
        if let Some(parent) = plist_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let plist = render_launch_agent_plist(&exe, &target, &log_path);
        fs::write(&plist_path, plist)?;
        let uid = unsafe { libc::getuid() };
        println!("LaunchAgent installed: {}", plist_path.display());
        println!(
            "  start: launchctl bootstrap gui/{uid} {}",
            plist_path.display()
        );
    }
    Ok(())
}

fn ensure_mountpoint_dir(target: &Path) -> Result<()> {
    if fs::create_dir_all(target).is_ok() {
        return Ok(());
    }
    if !cfg!(target_os = "macos") {
        bail!(
            "cannot create {} (use a user-writable directory or create it with sudo)",
            target.display()
        );
    }
    let uid = unsafe { libc::getuid() }.to_string();
    let gid = unsafe { libc::getgid() }.to_string();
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

async fn cmd_login(
    raw_url: &str,
    use_access: bool,
    admin_token: Option<String>,
    device_name: Option<String>,
    mountpoint: Option<PathBuf>,
    no_mount: bool,
) -> Result<()> {
    let trimmed = raw_url.trim_end_matches('/');
    let parsed = Url::parse(trimmed)
        .with_context(|| format!("invalid worker URL {trimmed:?} (must start with http:// or https://)"))?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        bail!("invalid worker URL {trimmed:?}: scheme must be http or https");
    }

    let is_local = matches!(parsed.host_str(), Some("127.0.0.1" | "localhost"));
    let auth = if use_access {
        LoginAuth::Access
    } else if let Some(tok) = admin_token.filter(|s| !s.is_empty()) {
        LoginAuth::AdminToken(tok)
    } else if !is_local && which_in_path("cloudflared") {
        LoginAuth::Access
    } else {
        LoginAuth::Local
    };

    if matches!(auth, LoginAuth::Access) && fetch_cloudflared_access_token(trimmed).is_err() {
        println!("Opening Cloudflare Access login for {trimmed}...");
        run_cloudflared_login(trimmed)?;
    }

    let dev_name = device_name.unwrap_or_else(|| {
        Command::new("hostname")
            .output()
            .ok()
            .and_then(|o| String::from_utf8(o.stdout).ok())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "mcpfs-cli".to_string())
    });

    let client = ApiClient::new(trimmed, "", None)?;
    let res = client.login(&dev_name, &auth).await?;
    if res.token.is_empty() {
        bail!("worker returned empty device token from /api/login");
    }

    let worker_url = if res.api_url.is_empty() {
        trimmed.to_string()
    } else {
        res.api_url.trim_end_matches('/').to_string()
    };
    let target_mount = match mountpoint {
        Some(p) => p,
        None => default_mount_point()?,
    };

    let cfg = CliConfig {
        worker_url,
        user_id: Some(res.user_id.clone()),
        device_id: Some(res.device_id.clone()),
        device_name: Some(res.device_name.clone()),
        mount_point: Some(target_mount.to_string_lossy().to_string()),
    };

    let store = default_token_store();
    store
        .save(&token_account_for_config(Some(&cfg)), &res.token)
        .context("save device token in Keychain")?;
    save_config(cfg.clone())?;

    println!("Logged in to {}", cfg.worker_url);
    println!("  user:    {}", res.user_id);
    println!("  device:  {} ({})", res.device_name, res.device_id);
    println!(
        "  storage: {}",
        if cfg!(target_os = "macos") {
            "macOS Keychain (dev.leostera.mcpfs)"
        } else {
            "in-memory / MCPFS_TOKEN"
        }
    );

    if no_mount {
        return Ok(());
    }

    if let Err(err) = ensure_daemon_running(&cfg).await {
        eprintln!("warning: login succeeded, but starting mcpfsd failed: {err:#}");
        eprintln!(
            "hint: run `mcpfs setup` once for /Volumes/mcpfs, or `mcpfs daemon --mountpoint ~/mcpfs`"
        );
    }
    Ok(())
}

async fn ensure_daemon_running(cfg: &CliConfig) -> Result<()> {
    let target_mount = cfg
        .mount_point
        .as_deref()
        .map(PathBuf::from)
        .unwrap_or(default_mount_point()?);

    if let Ok(existing) = load_daemon_record()
        && is_daemon_alive(&existing)
    {
        if existing.mount_point == target_mount.to_string_lossy()
            && existing.worker_url == cfg.worker_url
        {
            let sc = SocketClient::new(PathBuf::from(&existing.socket_path));
            if sc.refresh().await.is_ok() {
                println!(
                    "mcpfsd already running at {} (pid {}) — refreshed.",
                    existing.mount_point, existing.pid
                );
                return Ok(());
            }
        }
        let _ = stop_running_daemon(&existing);
    }

    let opts = DaemonOptions {
        worker_url: Some(cfg.worker_url.clone()),
        user_id: cfg.user_id.clone(),
        mount_point: target_mount,
        socket_path: Some(default_socket_path()?),
        cache_dir: Some(servers_cache_dir()?),
        worktrees_dir: Some(worktrees_root_dir()?),
        refresh_interval: Duration::from_secs(5),
        debounce: DEFAULT_WRITE_DEBOUNCE,
        ready_fd: None,
        log_path: Some(daemon_log_path()?),
    };
    spawn_background_daemon(&opts)
}

async fn cmd_add(
    name: &str,
    mcp_url: &str,
    header_flags: &[String],
    header_stdin: bool,
    prompt_auth: bool,
    no_sync: bool,
) -> Result<()> {
    validate_name("server", name)?;
    let stdin = io::stdin();
    let headers = collect_server_headers(
        header_flags,
        header_stdin,
        prompt_auth,
        stdin.lock(),
        prompt_hidden_tty,
        default_op_read,
    )?;

    let cfg = load_config()?;
    let client = ApiClient::from_config(&cfg, default_token_store())?;
    let res = client.add_server(name, mcp_url, &headers, !no_sync).await?;

    let auth_tag = if res.server.has_headers { " [auth]" } else { "" };
    println!(
        "Registered MCP server {:?} -> {}{}",
        res.server.name, res.server.url, auth_tag
    );
    if let Some(sync) = &res.sync
        && let Some(commit) = &sync.commit
        && !commit.is_empty()
    {
        println!("  synced commit {}", short_sha(commit));
    }

    notify_daemon_refresh().await;
    Ok(())
}

async fn cmd_remove(name: &str) -> Result<()> {
    validate_name("server", name)?;
    let cfg = load_config()?;
    let client = ApiClient::from_config(&cfg, default_token_store())?;
    let res = client.remove_server(name).await?;
    println!("Removed MCP server {:?}.", name);
    if let Some(sync) = &res.sync
        && let Some(commit) = &sync.commit
        && !commit.is_empty()
    {
        println!("  synced commit {}", short_sha(commit));
    }
    notify_daemon_refresh().await;
    Ok(())
}

async fn cmd_list() -> Result<()> {
    let cfg = load_config()?;
    let client = ApiClient::from_config(&cfg, default_token_store())?;
    let res = client.list_servers().await?;
    if res.servers.is_empty() {
        println!("No MCP servers configured. Add one with: mcpfs add <name> <mcp-url>");
        return Ok(());
    }
    for srv in &res.servers {
        let auth_tag = if srv.has_headers { " [auth]" } else { "" };
        println!("{:<16} {}{}", srv.name, srv.url, auth_tag);
    }
    if let Some(sync) = &res.last_sync
        && let Some(commit) = &sync.commit
        && !commit.is_empty()
    {
        println!(
            "\nlast sync: {} ({})",
            short_sha(commit),
            sync.synced_at.as_deref().unwrap_or("")
        );
    }
    Ok(())
}

async fn cmd_sync(async_mode: bool) -> Result<()> {
    let cfg = load_config()?;
    let client = ApiClient::from_config(&cfg, default_token_store())?;
    let res = client.sync(async_mode).await?;
    if let Some(op_id) = &res.operation_id
        && !op_id.is_empty()
    {
        println!(
            "Queued async sync operation {} (configVersion={})",
            op_id,
            res.config_version.unwrap_or(0)
        );
        return Ok(());
    }
    println!(
        "Synced servers repo -> commit {} (changed={})",
        short_sha_or_dash(res.commit.as_deref().unwrap_or("")),
        res.changed.unwrap_or(false)
    );
    notify_daemon_refresh().await;
    Ok(())
}

async fn cmd_whoami() -> Result<()> {
    let cfg = load_config()?;
    let who = ApiClient::from_config(&cfg, default_token_store())?
        .whoami()
        .await?;
    println!("worker: {}", cfg.worker_url);
    println!("user:   {}", who.user_id);
    println!("mode:   {}", who.auth_mode);
    if let Some(dev_id) = &who.device_id {
        println!("device: {dev_id}");
    }
    Ok(())
}

async fn cmd_status() -> Result<()> {
    let sock_path = default_socket_path()?;
    if let Ok(st) = SocketClient::new(sock_path).status().await {
        println!("daemon:     running (pid {})", st.pid);
        println!("worker:     {}", st.worker_url);
        println!("user:       {}", st.user_id.as_deref().unwrap_or("-"));
        println!("mountpoint: {}", st.mount_point);
        println!("socket:     {}", st.socket_path);
        println!("servers:    {}", short_sha_or_dash(&st.servers_commit));
        println!("skills:     {}", short_sha_or_dash(&st.skills_commit));
        if st.workspaces.is_empty() {
            println!("workspaces: (none)");
        } else {
            println!("workspaces: {}", st.workspaces.join(", "));
        }
        return Ok(());
    }

    if let Ok(rec) = load_daemon_record()
        && is_daemon_alive(&rec)
    {
        println!("daemon:     running (pid {}, socket unreachable)", rec.pid);
        println!("mountpoint: {}", rec.mount_point);
        println!("socket:     {}", rec.socket_path);
        return Ok(());
    }

    match load_config() {
        Ok(cfg) => {
            println!("daemon:     stopped");
            println!("worker:     {}", cfg.worker_url);
            println!("user:       {}", cfg.user_id.as_deref().unwrap_or("-"));
            println!(
                "mountpoint: {}",
                cfg.mount_point.as_deref().unwrap_or("(default)")
            );
        }
        Err(_) => {
            println!("daemon:     stopped");
            println!("login:      not logged in (run: mcpfs login <worker-url>)");
        }
    }
    Ok(())
}

async fn cmd_logout(all: bool) -> Result<()> {
    if let Ok(rec) = load_daemon_record()
        && is_daemon_alive(&rec)
    {
        let _ = stop_running_daemon(&rec);
    }

    let store = default_token_store();
    if let Ok(cfg) = load_config() {
        if let Ok(client) = ApiClient::from_config(&cfg, store.clone()) {
            if all {
                let _ = client.revoke_all_sessions().await;
            } else if let Some(dev_id) = &cfg.device_id {
                let _ = client.revoke_session(dev_id).await;
            }
        }
        if let Err(e) = store.delete(&token_account_for_config(Some(&cfg))) {
            eprintln!("warning: delete Keychain token: {e}");
        }
    }
    remove_config()?;
    println!("Logged out.");
    Ok(())
}

fn cmd_stop() -> Result<()> {
    let Ok(rec) = load_daemon_record() else {
        println!("mcpfsd is not running.");
        return Ok(());
    };
    stop_running_daemon(&rec)
}

fn stop_running_daemon(rec: &DaemonRecord) -> Result<()> {
    if is_daemon_alive(rec) {
        unsafe {
            libc::kill(rec.pid as libc::pid_t, libc::SIGTERM);
        }
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline && is_daemon_alive(rec) {
            std::thread::sleep(Duration::from_millis(50));
        }
        if is_daemon_alive(rec) {
            unsafe {
                libc::kill(rec.pid as libc::pid_t, libc::SIGKILL);
            }
        }
    }
    if !rec.mount_point.is_empty() {
        unmount_volume(Path::new(&rec.mount_point));
    }
    if !rec.socket_path.is_empty() {
        let _ = fs::remove_file(&rec.socket_path);
    }
    remove_daemon_record();
    println!("Stopped mcpfsd ({})", rec.mount_point);
    Ok(())
}

async fn cmd_refresh() -> Result<()> {
    let sock_path = default_socket_path()?;
    let st = SocketClient::new(sock_path)
        .refresh()
        .await
        .context("refresh failed (is mcpfsd running?)")?;
    println!(
        "Refreshed {} (servers={}, skills={})",
        st.mount_point,
        short_sha_or_dash(&st.servers_commit),
        short_sha_or_dash(&st.skills_commit)
    );
    Ok(())
}

async fn cmd_workspace(action: WorkspaceAction) -> Result<()> {
    match action {
        WorkspaceAction::Ls => {
            let cfg = load_config()?;
            let client = ApiClient::from_config(&cfg, default_token_store())?;
            let res = client.list_workspaces().await?;
            if res.workspaces.is_empty() {
                println!(
                    "No workspaces yet. Create one with `mkdir /Volumes/mcpfs/workspace/<name>` or `mcpfs workspace create <name>`."
                );
                return Ok(());
            }
            for ws in &res.workspaces {
                println!("{:<18} {}", ws.name, ws.repo);
            }
            Ok(())
        }
        WorkspaceAction::Create { name } => {
            validate_name("workspace", &name)?;
            if let Ok(sock_path) = default_socket_path()
                && let Ok(ws) = SocketClient::new(sock_path).ensure_workspace(&name).await
            {
                println!("Workspace ready: {}", ws.dir);
                return Ok(());
            }
            let cfg = load_config()?;
            let client = ApiClient::from_config(&cfg, default_token_store())?;
            let ws = client.create_workspace(&name).await?;
            println!("Provisioned workspace {:?} ({})", ws.name, ws.repo);
            Ok(())
        }
        WorkspaceAction::Rm { name } => {
            validate_name("workspace", &name)?;
            let cfg = load_config()?;
            let client = ApiClient::from_config(&cfg, default_token_store())?;
            client.delete_workspace(&name).await?;
            println!("Deleted workspace {:?}.", name);
            notify_daemon_refresh().await;
            Ok(())
        }
    }
}

fn cmd_logs() -> Result<()> {
    let path = daemon_log_path()?;
    let text = fs::read_to_string(&path)
        .with_context(|| format!("read daemon log {}", path.display()))?;
    print!("{text}");
    Ok(())
}

async fn notify_daemon_refresh() {
    if let Ok(sock_path) = default_socket_path()
        && let Ok(st) = SocketClient::new(sock_path).refresh().await
    {
        println!(
            "  refreshed {} (servers={})",
            st.mount_point,
            short_sha_or_dash(&st.servers_commit)
        );
    }
}

fn build_daemon_args(opts: &DaemonOptions, ready_fd: i32) -> Vec<String> {
    let mut args = vec![
        "daemon".to_string(),
        "--foreground".to_string(),
        "--mountpoint".to_string(),
        opts.mount_point.to_string_lossy().to_string(),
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
    }
    let log_file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .with_context(|| format!("open daemon log {}", log_path.display()))?;
    let log_err = log_file.try_clone()?;

    // Create a pipe so the child can signal READY synchronously without blind sleeps.
    let mut fds = [0i32; 2];
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        bail!("failed to create ready pipe");
    }
    let read_fd = fds[0];
    let write_fd = fds[1];
    // Mark read end CLOEXEC so child doesn't inherit it; clear CLOEXEC on write end.
    unsafe {
        libc::fcntl(read_fd, libc::F_SETFD, libc::FD_CLOEXEC);
        libc::fcntl(write_fd, libc::F_SETFD, 0);
    }

    let exe = std::env::current_exe().context("resolve current executable")?;
    let mut opts_with_log = opts.clone();
    opts_with_log.log_path = Some(log_path.clone());
    let args = build_daemon_args(&opts_with_log, write_fd);

    let mut cmd = Command::new(&exe);
    cmd.args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::from(log_file))
        .stderr(Stdio::from(log_err));

    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }

    let mut child = cmd.spawn().context("spawn mcpfsd daemon")?;
    // Close write end in parent so EOF triggers immediately if child exits early.
    unsafe {
        libc::close(write_fd);
    }

    let reader_file = unsafe { fs::File::from_raw_fd(read_fd) };
    let _ = reader_file.as_raw_fd();
    let mut reader = BufReader::new(reader_file);
    let mut line = String::new();
    let n = reader.read_line(&mut line).unwrap_or(0);
    if n == 0 || !line.starts_with("READY ") {
        let _ = child.try_wait();
        let tail = read_last_lines(&log_path, 20);
        bail!("mcpfsd exited before becoming ready:\n{tail}");
    }

    println!("Mounted mcpfs at {}", opts.mount_point.display());
    if let Some(sock) = &opts.socket_path {
        println!("  socket: {}", sock.display());
    }
    println!("  try:    ls {}", opts.mount_point.display());
    Ok(())
}

fn read_last_lines(path: &Path, count: usize) -> String {
    let Ok(text) = fs::read_to_string(path) else {
        return String::new();
    };
    let lines: Vec<&str> = text.lines().collect();
    let start = lines.len().saturating_sub(count);
    lines[start..].join("\n")
}

fn which_in_path(bin: &str) -> bool {
    std::env::var_os("PATH")
        .map(|paths| std::env::split_paths(&paths).any(|dir| dir.join(bin).is_file()))
        .unwrap_or(false)
}
