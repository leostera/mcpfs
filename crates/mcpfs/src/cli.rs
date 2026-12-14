pub(crate) mod account;
pub(crate) mod daemon;
pub(crate) mod events;
pub(crate) mod migrate;
pub(crate) mod servers;
pub(crate) mod setup;
pub(crate) mod sync;
pub(crate) mod uninstall;
pub(crate) mod upgrade;
pub(crate) mod workspace;

use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use clap::{Args, Parser, Subcommand};
use url::Url;

use account::{cmd_login, cmd_logout, cmd_mode, cmd_whoami};
use daemon::{
    DaemonCmdArgs, cmd_daemon, cmd_daemon_restart, cmd_daemon_start, cmd_daemon_stop, cmd_logs,
    cmd_status,
};
use events::{EventsAction, cmd_events};
use mcpfs::config::{MountMode, configured_default_server, default_socket_path};
use mcpfs::create_worker::{AuthMode, CreateWorkerInput, run_create_worker};
use migrate::{MigrateArgs, cmd_migrate};
use servers::{cmd_add, cmd_list, cmd_remove};
use setup::{SkillMode, cmd_setup, cmd_skill};
use sync::cmd_sync;
use uninstall::{UninstallArgs, cmd_uninstall};
use upgrade::{UpgradeArgs, cmd_upgrade};
use workspace::cmd_workspace;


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

#[derive(Args)]
pub(crate) struct SetupArgs {
    /// Server URL (defaults to config.json server/workerUrl, then https://mcpfs.xyz)
    #[arg(long, env = "MCPFS_SERVER")]
    server: Option<String>,
    /// Email address to sign in with
    #[arg(long)]
    email: Option<String>,
    /// Send a sign-in code to --email and exit (step 1 of non-interactive setup)
    #[arg(long, conflicts_with = "code")]
    send_code: bool,
    /// Complete sign-in with an email verification code without prompting (step 2)
    #[arg(long)]
    code: Option<String>,
    /// Username to claim for a new account
    #[arg(long)]
    username: Option<String>,
    /// Directory to mount your tools at
    #[arg(long)]
    mountpoint: Option<PathBuf>,
    /// Mount mode: "managed" (default) or "manual" (Git-native repo at mountpoint, no NFS)
    #[arg(long, value_name = "managed|manual")]
    mode: Option<MountMode>,
    /// Name for this device
    #[arg(long)]
    device_name: Option<String>,
    #[arg(long, hide = true)]
    no_launchagent: bool,
    #[arg(long, hide = true)]
    no_mount: bool,
    /// Skip installing the agent skill
    #[arg(long)]
    no_skill: bool,
    /// Skip scanning local MCP configs for servers to import
    #[arg(long)]
    no_migrate: bool,
    /// Force email sign-in even if a valid saved session already exists
    #[arg(long)]
    reauth: bool,
}

#[derive(Args)]
pub(crate) struct AddCmdArgs {
    name: String,
    /// MCP server URL, unix:// socket, or loopback URL (omit when passing `-- <command> [args...]`)
    mcp_url: Option<String>,
    /// Register a local MCP server (replicated across devices, executed directly on each machine)
    #[arg(long)]
    local: bool,
    /// HTTP endpoint path for unix:// local MCP sockets (default: /mcp)
    #[arg(long, value_name = "PATH")]
    http_path: Option<String>,
    /// Working directory for local stdio MCP commands
    #[arg(long, value_name = "DIR")]
    cwd: Option<String>,
    /// Header: Key=op://..., Key (hidden prompt), or Key=Value (repeatable)
    #[arg(long = "header")]
    headers: Vec<String>,
    /// Read headers (Key=Value lines) from stdin
    #[arg(long)]
    header_stdin: bool,
    /// Prompt interactively (hidden) for a Bearer token
    #[arg(long)]
    auth: bool,
    /// Authenticate to a Cloudflare Access-protected MCP server
    #[arg(long)]
    cf_access: bool,
    /// Skip syncing tools immediately
    #[arg(long)]
    no_sync: bool,
    /// Print the sign-in URL without automatically opening the default browser
    #[arg(long)]
    no_open: bool,
    /// Local stdio MCP command and arguments (after `--`)
    #[arg(last = true, value_name = "CMD")]
    command: Vec<String>,
}

#[derive(Args)]
pub(crate) struct CreateWorkerCmdArgs {
    /// Target directory to scaffold into (defaults to mcpfs-worker)
    dir: Option<PathBuf>,
    /// Cloudflare Worker name (defaults to directory name)
    #[arg(long)]
    name: Option<String>,
    /// Authentication mode: "access" (Cloudflare Access SSO) or "public" (Email OTP)
    #[arg(long, value_name = "access|public")]
    auth: Option<String>,
    /// Custom domain for your Worker (e.g. mcpfs.example.com)
    #[arg(long)]
    domain: Option<String>,
    /// Sender email address for passwordless sign-in emails (--auth public)
    #[arg(long)]
    from_email: Option<String>,
    /// Cloudflare Access team domain, e.g. myteam.cloudflareaccess.com (--auth access)
    #[arg(long)]
    access_team: Option<String>,
    /// Cloudflare Access application AUD tag (--auth access)
    #[arg(long)]
    access_aud: Option<String>,
    /// Skip interactive prompts and use flags/defaults
    #[arg(long)]
    non_interactive: bool,
    /// Allow writing into a non-empty directory
    #[arg(long)]
    force: bool,
}

#[derive(Subcommand)]
enum Commands {
    /// Sign in with your email and mount /Users/Shared/mcpfs
    Setup(SetupArgs),
    /// Scaffold a self-hosted mcpfs server
    #[command(
        long_about = "Scaffold a ready-to-deploy self-hosted Cloudflare Worker project for mcpfs"
    )]
    CreateWorker(CreateWorkerCmdArgs),
    /// Sign in to a self-hosted mcpfs server
    Login {
        /// Server URL (defaults to config.json server/workerUrl, then https://mcpfs.xyz)
        #[arg(env = "MCPFS_SERVER")]
        server_url: Option<String>,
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
    Add(AddCmdArgs),
    /// Discover and migrate existing MCP servers from local editor configs
    Migrate(MigrateArgs),
    /// Disconnect an MCP server
    #[command(alias = "remove")]
    Rm { name: String },
    /// List connected MCP servers
    #[command(alias = "list")]
    Ls,
    /// Sync connected MCP servers and update the mounted folder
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
    /// Unmount and remove local service, config, cache, credentials, and skills
    Uninstall(UninstallArgs),
    /// Upgrade the mcpfs CLI to the latest release
    Upgrade(UpgradeArgs),
    /// Manage the background mount service (start, stop, restart, status, logs)
    #[command(alias = "_daemon")]
    Daemon(Box<DaemonCmdArgs>),
    /// Start the background mount service using your saved credentials
    Start {
        /// Directory to mount your tools at
        #[arg(long, alias = "mount")]
        mountpoint: Option<PathBuf>,
    },
    /// Unmount and stop the background service
    #[command(alias = "unmount", alias = "umount")]
    Stop,
    /// Restart the background mount service
    Restart {
        /// Directory to mount your tools at
        #[arg(long, alias = "mount")]
        mountpoint: Option<PathBuf>,
    },
    /// Show or switch mount mode ("managed" or "manual")
    Mode {
        /// Target mode: "managed" or "manual" (omit to show current mode)
        #[arg(value_name = "managed|manual")]
        mode: Option<MountMode>,
    },
    /// Manage workspaces under /Users/Shared/mcpfs/workspace/
    #[command(alias = "ws")]
    Workspace {
        #[command(subcommand)]
        action: WorkspaceAction,
    },
    /// Watch real-time events and manage signed upstream webhooks
    Events {
        #[command(subcommand)]
        action: EventsAction,
    },
    /// Print or install the bundled agent skill
    Skill {
        /// Install SKILL.md into local agent skill directories
        #[arg(long)]
        install: bool,
    },
    /// Show background service logs
    Logs,
    /// Git credential helper invoked by workspace repositories
    #[command(hide = true)]
    GitCredential {
        /// Git credential action: get, store, or erase
        action: String,
        /// Optional override for the daemon Unix socket path
        #[arg(long, env = "MCPFS_SOCKET")]
        socket: Option<PathBuf>,
    },
    /// Git hook runner invoked by workspace and home repositories
    #[command(hide = true)]
    GitHook {
        /// Hook name (currently: pre-push)
        hook: String,
        /// Enforce home-repo guardrails (blocks committing reserved servers/ and workspace/ paths)
        #[arg(long)]
        home: bool,
        /// Remote name passed by Git
        #[arg(default_value = "origin")]
        remote_name: String,
        /// Remote URL passed by Git
        #[arg(default_value = "")]
        _remote_url: String,
    },
}

#[derive(Subcommand)]
pub(crate) enum WorkspaceAction {
    /// List workspaces and their local Git branches/worktrees
    #[command(alias = "list")]
    Ls,
    /// Create a new Git-native workspace under ./workspace/<name>/main
    Create { name: String },
    /// Remove a workspace (guards against uncommitted edits or unpushed commits unless --force)
    #[command(alias = "delete")]
    Rm {
        name: String,
        /// Remove even if local worktrees have uncommitted changes or unpushed commits
        #[arg(long, short = 'f')]
        force: bool,
    },
    /// Fetch remote refs and sync workspaces with the server
    Sync,
}

pub async fn run() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("warn")),
        )
        .with_target(false)
        .init();

    let cli = Cli::parse();
    if let Err(err) = dispatch(cli.command).await {
        if err.downcast_ref::<sync::SilentExitError>().is_none() {
            eprintln!("mcpfs: {err:#}");
        }
        std::process::exit(1);
    }
}

async fn dispatch(cmd: Commands) -> Result<()> {
    match cmd {
        Commands::Setup(args) => cmd_setup(args).await,
        Commands::CreateWorker(args) => {
            let auth_mode = args.auth.as_deref().map(AuthMode::parse).transpose()?;
            run_create_worker(CreateWorkerInput {
                dir: args.dir,
                name: args.name,
                auth_mode,
                domain: args.domain,
                from_email: args.from_email,
                access_team: args.access_team,
                access_aud: args.access_aud,
                non_interactive: args.non_interactive,
                force: args.force,
            })
            .await?;
            Ok(())
        }
        Commands::Login {
            server_url,
            access,
            admin_token,
            device_name,
            mountpoint,
            no_mount,
        } => {
            let resolved_url = server_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(configured_default_server);
            cmd_login(
                &resolved_url,
                access,
                admin_token,
                device_name,
                mountpoint,
                no_mount,
            )
            .await
        }
        Commands::Add(args) => cmd_add(args).await,
        Commands::Migrate(args) => cmd_migrate(args).await,
        Commands::Rm { name } => cmd_remove(&name).await,
        Commands::Ls => cmd_list().await,
        Commands::Sync { async_mode } => cmd_sync(async_mode).await,
        Commands::Status => cmd_status().await,
        Commands::Whoami => cmd_whoami().await,
        Commands::Logout { all } => cmd_logout(all).await,
        Commands::Uninstall(args) => cmd_uninstall(args).await,
        Commands::Upgrade(args) => cmd_upgrade(args).await,
        Commands::Daemon(args) => cmd_daemon(*args).await,
        Commands::Start { mountpoint } => cmd_daemon_start(mountpoint).await,
        Commands::Stop => cmd_daemon_stop().await,
        Commands::Restart { mountpoint } => cmd_daemon_restart(mountpoint).await,
        Commands::Mode { mode } => cmd_mode(mode).await,
        Commands::Workspace { action } => cmd_workspace(action).await,
        Commands::Events { action } => cmd_events(action).await,
        Commands::Skill { install } => {
            let mode = if install {
                SkillMode::Install
            } else {
                SkillMode::Print
            };
            cmd_skill(mode)
        }
        Commands::Logs => cmd_logs(),
        Commands::GitCredential { action, socket } => {
            let socket_path = match socket {
                Some(p) => p,
                None => default_socket_path()?,
            };
            mcpfs::workspace::run_git_credential_helper(&action, &socket_path).await
        }
        Commands::GitHook {
            hook,
            home,
            remote_name,
            _remote_url,
        } => {
            if hook != "pre-push" {
                bail!("unsupported git hook: {hook}");
            }
            let cwd = std::env::current_dir().context("resolve current directory")?;
            mcpfs::workspace::run_pre_push_hook_with_options(
                &cwd,
                &remote_name,
                mcpfs::workspace::PrePushHookOptions {
                    block_reserved_home_paths: home,
                },
            )
            .await
        }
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

pub(crate) fn default_device_name(explicit: Option<String>) -> String {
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


pub(crate) fn open_url_in_browser(url: &str) {
    if std::env::var_os("MCPFS_NO_BROWSER").is_some()
        || std::env::var_os("SSH_CONNECTION").is_some()
        || std::env::var_os("SSH_TTY").is_some()
    {
        return;
    }
    if cfg!(target_os = "macos") {
        let _ = Command::new("open")
            .arg(url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
    } else if cfg!(target_os = "linux")
        && (std::env::var_os("DISPLAY").is_some() || std::env::var_os("WAYLAND_DISPLAY").is_some())
    {
        let _ = Command::new("xdg-open")
            .arg(url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
    }
}

pub(crate) fn mcp_auth_poll_interval() -> Duration {
    std::env::var("MCPFS_AUTH_POLL_MS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .filter(|&ms| ms >= 10)
        .map(Duration::from_millis)
        .unwrap_or_else(|| Duration::from_millis(1500))
}


pub(crate) fn which_in_path(bin: &str) -> bool {
    std::env::var_os("PATH")
        .map(|paths| std::env::split_paths(&paths).any(|dir| dir.join(bin).is_file()))
        .unwrap_or(false)
}

