use std::fs::{self, OpenOptions};
use std::io::{self, BufRead, BufReader, Write};
use std::os::unix::io::{AsRawFd, FromRawFd};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use clap::{Parser, Subcommand};
use url::Url;

use mcpfs::auth_flow::{LoopbackAuthListener, StdinLineReader, wait_for_auth_code};
use mcpfs::client::{
    ApiClient, ApiHttpError, AuthCompleteResponse, LoginAuth, WorkspaceProvisioner,
    fetch_cloudflared_access_token, run_cloudflared_login,
};
use mcpfs::config::{
    CliConfig, DEFAULT_SERVER_URL, DaemonRecord, daemon_log_path, default_mount_point,
    default_socket_path, is_daemon_alive, launch_agent_path, load_config, load_daemon_record,
    remove_config, remove_daemon_record, render_launch_agent_plist, resolve_server_url,
    save_config, servers_cache_dir, validate_name, worktrees_root_dir,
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
    about = "Mount your MCP servers, skills, and workspaces as local files"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Sign in with your email and mount /Volumes/mcpfs
    Setup {
        /// Server URL (defaults to https://mcpfs.leostera.dev)
        #[arg(long, env = "MCPFS_SERVER", default_value = DEFAULT_SERVER_URL)]
        server: String,
        /// Email address to sign in with
        #[arg(long)]
        email: Option<String>,
        /// Username to claim for a new account
        #[arg(long)]
        username: Option<String>,
        /// Directory to mount your tools at
        #[arg(long)]
        mountpoint: Option<PathBuf>,
        /// Name for this device
        #[arg(long)]
        device_name: Option<String>,
        #[arg(long, hide = true)]
        no_launchagent: bool,
        #[arg(long, hide = true)]
        no_mount: bool,
    },
    /// Sign in to a self-hosted mcpfs server
    Login {
        server_url: String,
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
    /// Connect an MCP server
    Add {
        name: String,
        mcp_url: String,
        /// Header: Key=op://..., Key (hidden prompt), or Key=Value (repeatable)
        #[arg(long = "header")]
        headers: Vec<String>,
        /// Read headers (Key=Value lines) from stdin
        #[arg(long)]
        header_stdin: bool,
        /// Prompt interactively (hidden) for a Bearer token
        #[arg(long)]
        auth: bool,
        /// Skip syncing tools immediately
        #[arg(long)]
        no_sync: bool,
    },
    /// Disconnect an MCP server
    #[command(alias = "remove")]
    Rm { name: String },
    /// List connected MCP servers
    #[command(alias = "list")]
    Ls,
    /// Refresh tool definitions from all connected MCP servers
    Sync {
        #[arg(long = "async")]
        async_mode: bool,
    },
    /// Show mount status, account, and workspaces
    Status,
    /// Show current signed-in account
    Whoami,
    /// Unmount and sign out
    Logout {
        /// Sign out all devices on this account
        #[arg(long)]
        all: bool,
    },
    /// Run the background mount service
    #[command(alias = "_daemon")]
    Daemon {
        #[arg(long, alias = "mount")]
        mountpoint: Option<PathBuf>,
        #[arg(long)]
        socket: Option<PathBuf>,
        #[arg(long)]
        worker_url: Option<String>,
        #[arg(long, hide = true)]
        api_base: Option<String>,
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
    /// Unmount and stop the background service
    #[command(alias = "unmount", alias = "umount")]
    Stop,
    /// Refresh the mounted folder immediately
    Refresh,
    /// Manage workspaces under /Volumes/mcpfs/workspace/
    #[command(alias = "ws")]
    Workspace {
        #[command(subcommand)]
        action: WorkspaceAction,
    },
    /// Show background service logs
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
            server,
            email,
            username,
            mountpoint,
            device_name,
            no_launchagent,
            no_mount,
        } => {
            cmd_setup(
                &server,
                email,
                username,
                mountpoint,
                device_name,
                no_launchagent,
                no_mount,
            )
            .await
        }
        Commands::Login {
            server_url,
            access,
            admin_token,
            device_name,
            mountpoint,
            no_mount,
        } => {
            cmd_login(
                &server_url,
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
            api_base,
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
                api_base,
                user_id,
                mount_point: target.clone(),
                socket_path: socket,
                cache_dir,
                worktrees_dir,
                refresh_interval: Duration::from_secs(refresh_secs),
                debounce: Duration::from_millis(debounce_ms),
                ready_fd,
                log_path: log_path.or_else(|| daemon_log_path().ok()),
            };
            if background {
                spawn_background_daemon(&opts)?;
                println!("✓ Mounted {}", target.display());
                Ok(())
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

fn validate_server_url(raw_url: &str) -> Result<String> {
    let trimmed = raw_url.trim().trim_end_matches('/');
    let parsed = Url::parse(trimmed).with_context(|| {
        format!("invalid server URL {trimmed:?} (must start with http:// or https://)")
    })?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        bail!("invalid server URL {trimmed:?}: scheme must be http or https");
    }
    Ok(trimmed.to_string())
}

fn default_device_name(explicit: Option<String>) -> String {
    explicit
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            Command::new("hostname")
                .output()
                .ok()
                .and_then(|o| String::from_utf8(o.stdout).ok())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "mcpfs-cli".to_string())
        })
}

fn looks_like_email(s: &str) -> bool {
    let trimmed = s.trim();
    let Some((local, domain)) = trimmed.split_once('@') else {
        return false;
    };
    !local.is_empty() && !domain.is_empty() && !domain.contains('@')
}

async fn prompt_line(stdin: &mut StdinLineReader, prompt: &str) -> Result<Option<String>> {
    print!("{prompt}");
    io::stdout().flush()?;
    tokio::select! {
        res = stdin.next_line() => res,
        _ = tokio::signal::ctrl_c() => {
            println!();
            bail!("sign-in cancelled")
        }
    }
}

async fn cmd_setup(
    raw_server: &str,
    email_flag: Option<String>,
    mut username_flag: Option<String>,
    mountpoint: Option<PathBuf>,
    device_name: Option<String>,
    no_launchagent: bool,
    no_mount: bool,
) -> Result<()> {
    let server_origin = validate_server_url(raw_server)?;
    let listener = LoopbackAuthListener::bind().await?;
    let mut stdin = StdinLineReader::spawn_stdin();

    let email = match email_flag {
        Some(e) => {
            let trimmed = e.trim().to_string();
            if !looks_like_email(&trimmed) {
                bail!("please provide a valid email address");
            }
            trimmed
        }
        None => loop {
            let Some(line) = prompt_line(&mut stdin, "Email: ").await? else {
                bail!("sign-in cancelled");
            };
            let trimmed = line.trim().to_string();
            if looks_like_email(&trimmed) {
                break trimmed;
            }
            println!("Please enter a valid email address.");
        },
    };

    let client = ApiClient::new(&server_origin, "", None)?;
    let start_res = client
        .auth_start(&email, Some(listener.callback_url()), Some(listener.state()))
        .await?;

    println!("Check your inbox — click the sign-in link or paste the code below.");
    if let Some(dev_code) = start_res
        .dev_code
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        println!("  (local dev code: {dev_code})");
    }

    print!("Code: ");
    io::stdout().flush()?;
    let timeout = Duration::from_secs(if start_res.expires_in_seconds > 0 {
        start_res.expires_in_seconds
    } else {
        600
    });

    let code_source = tokio::select! {
        res = wait_for_auth_code(listener, &mut stdin, timeout) => res?,
        _ = tokio::signal::ctrl_c() => {
            println!();
            bail!("sign-in cancelled")
        }
    };
    if code_source.is_callback() {
        println!();
    }

    let dev_name = default_device_name(device_name);
    let mut auth_res = client
        .auth_complete_code(&email, code_source.code(), Some(&dev_name))
        .await?;

    if let AuthCompleteResponse::NeedsUsername {
        claim_token,
        suggested_username,
        ..
    } = auth_res
    {
        loop {
            let candidate = if let Some(u) = username_flag.take().map(|s| s.trim().to_string())
                && !u.is_empty()
            {
                u
            } else {
                let prompt = if suggested_username.is_empty() {
                    "Choose a username: ".to_string()
                } else {
                    format!("Choose a username [{suggested_username}]: ")
                };
                let Some(line) = prompt_line(&mut stdin, &prompt).await? else {
                    bail!("username required (pass --username <name> in non-interactive mode)");
                };
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    if suggested_username.is_empty() {
                        println!("Please enter a username.");
                        continue;
                    }
                    suggested_username.clone()
                } else {
                    trimmed.to_string()
                }
            };

            match client
                .auth_complete_username(&claim_token, &candidate, Some(&dev_name))
                .await
            {
                Ok(completed) => {
                    auth_res = completed;
                    break;
                }
                Err(err) => {
                    if let Some(http_err) = err.downcast_ref::<ApiHttpError>() {
                        match http_err.status {
                            409 => {
                                println!(
                                    "Username {:?} is already taken — please choose another.",
                                    candidate
                                );
                                continue;
                            }
                            400 => {
                                println!(
                                    "Invalid username: {} — please try another.",
                                    http_err.message
                                );
                                continue;
                            }
                            _ => return Err(err),
                        }
                    }
                    return Err(err);
                }
            }
        }
    }

    let AuthCompleteResponse::Authenticated {
        username,
        account_url,
        api_base,
        token,
        device_id,
        device_name: resp_device_name,
        servers,
        ..
    } = auth_res
    else {
        bail!("unexpected response while completing sign-in");
    };

    if token.is_empty() {
        bail!("sign-in response was missing credentials");
    }

    let resolved_account_url = if account_url.trim().is_empty() {
        format!("{server_origin}/u/{username}")
    } else {
        resolve_server_url(&server_origin, &account_url)
    };
    let resolved_api_base = if api_base.trim().is_empty() {
        format!("{server_origin}/u/{username}/api")
    } else {
        resolve_server_url(&server_origin, &api_base)
    };
    let target_mount = match mountpoint {
        Some(p) => p,
        None => default_mount_point()?,
    };

    let cfg = CliConfig {
        worker_url: server_origin,
        api_base: Some(resolved_api_base),
        account_url: Some(resolved_account_url.clone()),
        user_id: Some(username.clone()),
        device_id,
        device_name: resp_device_name.or(Some(dev_name)),
        mount_point: Some(target_mount.to_string_lossy().to_string()),
    };

    let store = default_token_store();
    store
        .save(&token_account_for_config(Some(&cfg)), &token)
        .context("save sign-in credentials")?;
    save_config(cfg.clone())?;

    println!("✓ Signed in as {} ({})", username, resolved_account_url);

    if no_mount {
        return Ok(());
    }

    ensure_mountpoint_dir(&target_mount)?;
    if cfg!(target_os = "macos")
        && !no_launchagent
        && let Err(err) = install_launch_agent(&target_mount)
    {
        tracing::warn!("install launch agent failed: {err:#}");
    }

    if let Err(err) = ensure_daemon_running(&cfg).await {
        eprintln!("Could not mount {}: {err:#}", target_mount.display());
        eprintln!("Try again with: mcpfs setup --mountpoint ~/mcpfs");
        return Ok(());
    }

    let server_names: Vec<&str> = servers.iter().map(|s| s.name()).collect();
    if server_names.is_empty() {
        println!(
            "✓ Mounted {} — run `mcpfs add <name> <url>` to connect your first tool",
            target_mount.display()
        );
    } else {
        let noun = if server_names.len() == 1 {
            "server"
        } else {
            "servers"
        };
        println!(
            "✓ Mounted {} ({} {} ready: {})",
            target_mount.display(),
            server_names.len(),
            noun,
            server_names.join(", ")
        );
    }

    Ok(())
}

fn install_launch_agent(target: &Path) -> Result<()> {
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

fn ensure_mountpoint_dir(target: &Path) -> Result<()> {
    if fs::create_dir_all(target).is_ok() {
        return Ok(());
    }
    if !cfg!(target_os = "macos") {
        bail!(
            "cannot create {} (use a user-writable directory or pass --mountpoint ~/mcpfs)",
            target.display()
        );
    }
    // SAFETY: getuid/getgid are always-safe POSIX syscalls with no pointer arguments.
    let uid = unsafe { libc::getuid() }.to_string();
    // SAFETY: getgid is an always-safe POSIX syscall with no pointer arguments.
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
    let trimmed = validate_server_url(raw_url)?;
    let parsed = Url::parse(&trimmed)?;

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

    if matches!(auth, LoginAuth::Access) && fetch_cloudflared_access_token(&trimmed).is_err() {
        println!("Opening browser sign-in for {trimmed}...");
        run_cloudflared_login(&trimmed)?;
    }

    let dev_name = default_device_name(device_name);

    let client = ApiClient::new(&trimmed, "", None)?;
    let res = client.login(&dev_name, &auth).await?;
    if res.token.is_empty() {
        bail!("sign-in response was missing credentials");
    }

    let server_url = if res.api_url.is_empty() {
        trimmed
    } else {
        res.api_url.trim_end_matches('/').to_string()
    };
    let target_mount = match mountpoint {
        Some(p) => p,
        None => default_mount_point()?,
    };

    let cfg = CliConfig {
        worker_url: server_url,
        api_base: None,
        account_url: None,
        user_id: Some(res.user_id.clone()),
        device_id: Some(res.device_id.clone()),
        device_name: Some(res.device_name.clone()),
        mount_point: Some(target_mount.to_string_lossy().to_string()),
    };

    let store = default_token_store();
    store
        .save(&token_account_for_config(Some(&cfg)), &res.token)
        .context("save sign-in credentials")?;
    save_config(cfg.clone())?;

    println!("✓ Signed in as {} ({})", res.user_id, cfg.worker_url);

    if no_mount {
        return Ok(());
    }

    if let Err(err) = ensure_daemon_running(&cfg).await {
        eprintln!("Could not mount {}: {err:#}", target_mount.display());
        eprintln!("Run `mcpfs setup` or pass `--mountpoint ~/mcpfs`.");
        return Ok(());
    }
    println!("✓ Mounted {}", target_mount.display());
    Ok(())
}

async fn ensure_daemon_running(cfg: &CliConfig) -> Result<()> {
    let target_mount = cfg
        .mount_point
        .as_deref()
        .map(PathBuf::from)
        .unwrap_or(default_mount_point()?);
    let desired_api_base = cfg.effective_api_base();

    if let Ok(existing) = load_daemon_record()
        && is_daemon_alive(&existing)
    {
        if existing.mount_point == target_mount.to_string_lossy()
            && existing.worker_url == cfg.worker_url
            && existing.user_id == cfg.user_id
            && existing.api_base.as_deref() == Some(desired_api_base.as_str())
        {
            let sc = SocketClient::new(PathBuf::from(&existing.socket_path));
            if sc.refresh().await.is_ok() {
                return Ok(());
            }
        }
        let _ = stop_running_daemon_quiet(&existing);
    }

    let opts = DaemonOptions {
        worker_url: Some(cfg.worker_url.clone()),
        api_base: Some(desired_api_base),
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
    println!("✓ Added {} ({}){}", res.server.name, res.server.url, auth_tag);
    if no_sync {
        println!("  Run `mcpfs sync` when ready to fetch its tools.");
    } else if let Some(mount_point) = notify_daemon_refresh().await {
        println!("  Ready at {mount_point}/servers/{}/", res.server.name);
    }
    Ok(())
}

async fn cmd_remove(name: &str) -> Result<()> {
    validate_name("server", name)?;
    let cfg = load_config()?;
    let client = ApiClient::from_config(&cfg, default_token_store())?;
    let _ = client.remove_server(name).await?;
    let _ = notify_daemon_refresh().await;
    println!("✓ Removed {name}");
    Ok(())
}

async fn cmd_list() -> Result<()> {
    let cfg = load_config()?;
    let client = ApiClient::from_config(&cfg, default_token_store())?;
    let res = client.list_servers().await?;
    if res.servers.is_empty() {
        println!("No servers connected yet. Run `mcpfs add <name> <url>` to connect your first tool.");
        return Ok(());
    }
    for srv in &res.servers {
        let auth_tag = if srv.has_headers { " [auth]" } else { "" };
        println!("{:<16} {}{}", srv.name, srv.url, auth_tag);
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
        println!("Sync started in the background.");
        return Ok(());
    }
    let _ = notify_daemon_refresh().await;
    if res.changed.unwrap_or(false) {
        println!("✓ Tools updated.");
    } else {
        println!("✓ Tools are already up to date.");
    }
    Ok(())
}

async fn cmd_whoami() -> Result<()> {
    let cfg = load_config()?;
    let who = ApiClient::from_config(&cfg, default_token_store())?
        .whoami()
        .await?;
    if let Some(account_url) = &cfg.account_url {
        println!("account: {} ({})", who.user_id, account_url);
    } else {
        println!("account: {}", who.user_id);
        println!("server:  {}", cfg.worker_url);
    }
    if let Some(dev_name) = &cfg.device_name {
        println!("device:  {dev_name}");
    }
    Ok(())
}

async fn cmd_status() -> Result<()> {
    let cfg = load_config().ok();
    let sock_path = default_socket_path()?;
    if let Ok(st) = SocketClient::new(sock_path).status().await {
        println!("status:     mounted");
        let user = st
            .user_id
            .as_deref()
            .or_else(|| cfg.as_ref().and_then(|c| c.user_id.as_deref()))
            .unwrap_or("-");
        if let Some(account_url) = cfg.as_ref().and_then(|c| c.account_url.as_deref()) {
            println!("account:    {user} ({account_url})");
        } else {
            println!("account:    {user}");
            println!("server:     {}", st.worker_url);
        }
        println!("mount:      {}", st.mount_point);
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
        println!("status:     starting");
        println!("mount:      {}", rec.mount_point);
        return Ok(());
    }

    match cfg {
        Some(cfg) => {
            println!("status:     not mounted");
            let user = cfg.user_id.as_deref().unwrap_or("-");
            if let Some(account_url) = &cfg.account_url {
                println!("account:    {user} ({account_url})");
            } else {
                println!("account:    {user}");
                println!("server:     {}", cfg.worker_url);
            }
            println!(
                "mount:      {}",
                cfg.mount_point.as_deref().unwrap_or("(default)")
            );
            println!("Run `mcpfs setup` to mount your folder.");
        }
        None => {
            println!("status:     not set up");
            println!("Run `mcpfs setup` to sign in and mount your tools.");
        }
    }
    Ok(())
}

async fn cmd_logout(all: bool) -> Result<()> {
    if let Ok(rec) = load_daemon_record()
        && is_daemon_alive(&rec)
    {
        let _ = stop_running_daemon_quiet(&rec);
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
            eprintln!("warning: could not clear saved credentials: {e}");
        }
    }
    remove_config()?;
    println!("✓ Signed out.");
    Ok(())
}

fn cmd_stop() -> Result<()> {
    let Ok(rec) = load_daemon_record() else {
        println!("Not mounted.");
        return Ok(());
    };
    stop_running_daemon_quiet(&rec)?;
    println!("✓ Unmounted {}", rec.mount_point);
    Ok(())
}

fn stop_running_daemon_quiet(rec: &DaemonRecord) -> Result<()> {
    if is_daemon_alive(rec) {
        // SAFETY: rec.pid was just verified by is_daemon_alive to be our mcpfs daemon process.
        unsafe {
            libc::kill(rec.pid as libc::pid_t, libc::SIGTERM);
        }
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline && is_daemon_alive(rec) {
            std::thread::sleep(Duration::from_millis(50));
        }
        if is_daemon_alive(rec) {
            // SAFETY: rec.pid is still verified as our mcpfs daemon process after SIGTERM grace period.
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
    Ok(())
}

async fn cmd_refresh() -> Result<()> {
    let sock_path = default_socket_path()?;
    let st = SocketClient::new(sock_path)
        .refresh()
        .await
        .context("refresh failed — is mcpfs mounted? Run `mcpfs setup` to start")?;
    println!("✓ Refreshed {}", st.mount_point);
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
            let mount_base = cfg
                .mount_point
                .as_deref()
                .map(PathBuf::from)
                .unwrap_or_else(|| {
                    default_mount_point().unwrap_or_else(|_| PathBuf::from("/Volumes/mcpfs"))
                });
            for ws in &res.workspaces {
                println!(
                    "{:<18} {}",
                    ws.name,
                    mount_base.join("workspace").join(&ws.name).display()
                );
            }
            Ok(())
        }
        WorkspaceAction::Create { name } => {
            validate_name("workspace", &name)?;
            if let Ok(sock_path) = default_socket_path()
                && let Ok(ws) = SocketClient::new(sock_path).ensure_workspace(&name).await
            {
                println!("✓ Workspace ready: {}", ws.dir);
                return Ok(());
            }
            let cfg = load_config()?;
            let client = ApiClient::from_config(&cfg, default_token_store())?;
            let ws = client.create_workspace(&name).await?;
            println!("✓ Created workspace {}", ws.name);
            Ok(())
        }
        WorkspaceAction::Rm { name } => {
            validate_name("workspace", &name)?;
            let cfg = load_config()?;
            let client = ApiClient::from_config(&cfg, default_token_store())?;
            client.delete_workspace(&name).await?;
            let _ = notify_daemon_refresh().await;
            println!("✓ Removed workspace {name}");
            Ok(())
        }
    }
}

fn cmd_logs() -> Result<()> {
    let path = daemon_log_path()?;
    let text = fs::read_to_string(&path)
        .with_context(|| format!("read service log {}", path.display()))?;
    print!("{text}");
    Ok(())
}

async fn notify_daemon_refresh() -> Option<String> {
    if let Ok(sock_path) = default_socket_path()
        && let Ok(st) = SocketClient::new(sock_path).refresh().await
    {
        return Some(st.mount_point);
    }
    None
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
    if let Some(base) = &opts.api_base {
        args.push("--api-base".to_string());
        args.push(base.clone());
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
        .with_context(|| format!("open log {}", log_path.display()))?;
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
    cmd.args(&args)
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
    lines[start..].join("\n")
}

fn which_in_path(bin: &str) -> bool {
    std::env::var_os("PATH")
        .map(|paths| std::env::split_paths(&paths).any(|dir| dir.join(bin).is_file()))
        .unwrap_or(false)
}
