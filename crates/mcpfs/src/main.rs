mod cli_daemon;
mod cli_migrate;
mod cli_uninstall;
mod cli_upgrade;

use std::collections::BTreeMap;
use std::fs;
use std::io::{self, IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use clap::{Args, Parser, Subcommand};
use console::style;
use url::Url;

use cli_daemon::{
    DaemonCmdArgs, DaemonRefreshOutcome, cmd_daemon, cmd_daemon_restart, cmd_daemon_start,
    cmd_daemon_stop, cmd_logs, cmd_status, ensure_daemon_running, ensure_mountpoint_dir,
    install_launch_agent, notify_daemon_refresh, stop_running_daemon_quiet,
    uninstall_launch_agent,
};
use cli_migrate::{MigrateArgs, cmd_migrate, maybe_offer_setup_migration};
use cli_uninstall::{UninstallArgs, cmd_uninstall};
use cli_upgrade::{UpgradeArgs, cmd_upgrade};
use mcpfs::auth_flow::{
    CallbackHandoff, LoopbackAuthListener, McpAuthPollConfig, McpAuthPollOutcome, StdinLineReader,
    normalize_pasted_code, poll_mcp_auth_status, wait_for_auth_code,
};
use mcpfs::client::{
    AddServerRequest, ApiClient, ApiHttpError, AuthCodeCompletion, AuthCompleteResponse,
    AuthServerEntry, LoginAuth, SyncMode, SyncPolicy, UsernameClaimCompletion,
    WorkspaceProvisioner, fetch_cloudflared_access_token, run_cloudflared_login,
};
use mcpfs::config::{
    CliConfig, MountMode, ResourceKind, ServerOrigin, configured_default_server,
    dashboard_url_for_config, default_account_url, default_mount_point, default_socket_path,
    is_daemon_alive, load_config, load_daemon_record, redact_url_credentials, remove_config,
    resolve_server_url, save_config, validate_name,
};
use mcpfs::manual::{discover_local_tools, inspect_local_worktrees, parse_local_target};
use mcpfs::create_worker::{AuthMode, CreateWorkerInput, run_create_worker};
use mcpfs::keychain::{
    MemoryTokenStore, SecretToken, TokenStore, default_token_store, token_account_for_config,
};
use mcpfs::secrets_input::{
    HeaderCollectionOptions, collect_cf_access_service_token_headers, collect_server_headers,
    default_op_read, has_cf_access_headers, mcp_origin_from_url, prompt_hidden_tty,
};
use mcpfs::socket::SocketClient;
use mcpfs::ui::CliUi;

const BUNDLED_SKILL_MD: &str = include_str!("../skills/mcpfs/SKILL.md");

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
struct SetupArgs {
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
struct AddCmdArgs {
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
struct CreateWorkerCmdArgs {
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
enum WorkspaceAction {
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

enum SetupInput {
    InteractiveTty,
    Piped(StdinLineReader),
}

struct SetupAuthCode {
    code: String,
    handoff: Option<CallbackHandoff>,
}

struct UsernameClaimContext<'a> {
    claim_token: &'a str,
    suggested_username: &'a str,
    dev_name: &'a str,
}

impl SetupInput {
    fn open(ui: CliUi) -> Self {
        if ui.is_rich() && io::stdin().is_terminal() {
            Self::InteractiveTty
        } else {
            Self::Piped(StdinLineReader::spawn_stdin())
        }
    }

    fn stop(self) {
        match self {
            Self::InteractiveTty => {}
            Self::Piped(stdin) => stdin.stop(),
        }
    }

    async fn resolve_email(&mut self, email_flag: Option<String>) -> Result<String> {
        if let Some(e) = email_flag {
            let trimmed = e.trim().to_string();
            if !looks_like_email(&trimmed) {
                bail!("please provide a valid email address");
            }
            return Ok(trimmed);
        }
        match self {
            Self::InteractiveTty => prompt_tty_email().await,
            Self::Piped(stdin) => loop {
                let Some(line) = prompt_line(stdin, "Email: ").await? else {
                    bail!("sign-in cancelled");
                };
                let trimmed = line.trim().to_string();
                if looks_like_email(&trimmed) {
                    return Ok(trimmed);
                }
                println!("Please enter a valid email address.");
            },
        }
    }

    async fn next_username_candidate(
        &mut self,
        username_flag: &mut Option<String>,
        suggested: &str,
        used_suggested_fallback: &mut bool,
    ) -> Result<Option<String>> {
        if let Some(u) = username_flag.take().map(|s| s.trim().to_string())
            && !u.is_empty()
        {
            return Ok(Some(u));
        }
        match self {
            Self::InteractiveTty => {
                let candidate = prompt_tty_username(suggested.to_string()).await?;
                Ok(Some(candidate))
            }
            Self::Piped(stdin) => {
                let prompt = if suggested.is_empty() {
                    "Choose a username: ".to_string()
                } else {
                    format!("Choose a username [{suggested}]: ")
                };
                let Some(line) = prompt_line(stdin, &prompt).await? else {
                    if !*used_suggested_fallback && !suggested.is_empty() {
                        *used_suggested_fallback = true;
                        return Ok(Some(suggested.to_string()));
                    }
                    bail!("username required (pass --username <name> in non-interactive mode)");
                };
                let trimmed = line.trim();
                if !trimmed.is_empty() {
                    return Ok(Some(trimmed.to_string()));
                }
                if suggested.is_empty() {
                    println!("Please enter a username.");
                    return Ok(None);
                }
                Ok(Some(suggested.to_string()))
            }
        }
    }

    async fn complete_username_claim(
        &mut self,
        ui: CliUi,
        client: &ApiClient,
        username_flag: &mut Option<String>,
        ctx: UsernameClaimContext<'_>,
    ) -> Result<AuthCompleteResponse> {
        let mut used_suggested_fallback = false;
        loop {
            let Some(candidate) = self
                .next_username_candidate(
                    username_flag,
                    ctx.suggested_username,
                    &mut used_suggested_fallback,
                )
                .await?
            else {
                continue;
            };
            let req = UsernameClaimCompletion {
                claim_token: ctx.claim_token,
                username: &candidate,
                device_name: Some(ctx.dev_name),
            };
            match client.auth_complete_username(req).await {
                Ok(completed) => return Ok(completed),
                Err(err) => {
                    if let Some(http_err) = err.downcast_ref::<ApiHttpError>() {
                        if http_err.status == 409 {
                            ui.step(&format!(
                                "Username {:?} is already taken — please choose another.",
                                candidate
                            ));
                            continue;
                        }
                        if http_err.status == 400 {
                            ui.step(&format!(
                                "Invalid username: {} — please try another.",
                                http_err.message
                            ));
                            continue;
                        }
                    }
                    return Err(err);
                }
            }
        }
    }

    async fn wait_for_code(
        &mut self,
        ui: CliUi,
        client: &ApiClient,
        listener: LoopbackAuthListener,
        email: &str,
    ) -> Result<SetupAuthCode> {
        let start_res = client
            .auth_start(email, Some(listener.callback_url()), Some(listener.state()))
            .await?;

        ui.info("Check your inbox — click the sign-in link or paste the code below.");
        if matches!(self, Self::Piped(_)) {
            ui.remark(&format!(
                "Or complete in a separate command: mcpfs setup --email {email} --code <CODE>"
            ));
        }
        if let Some(dev_code) = start_res
            .dev_code
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            ui.remark(&format!("(local dev code: {dev_code})"));
        }

        print!("{}Code: ", ui.rail_prompt_prefix());
        io::stdout().flush()?;
        let timeout = Duration::from_secs(if start_res.expires_in_seconds > 0 {
            start_res.expires_in_seconds
        } else {
            600
        });

        let code_source = match self {
            Self::InteractiveTty => {
                // Spawn cancellable stdin poller ONLY for the loopback-vs-paste race
                // and stop it immediately afterward so TTY is free for cliclack/sudo.
                let mut race_stdin = StdinLineReader::spawn_stdin();
                let res = tokio::select! {
                    res = wait_for_auth_code(listener, &mut race_stdin, timeout) => res,
                    _ = tokio::signal::ctrl_c() => {
                        println!();
                        Err(anyhow::anyhow!("sign-in cancelled"))
                    }
                };
                race_stdin.stop();
                res?
            }
            Self::Piped(stdin) => tokio::select! {
                res = wait_for_auth_code(listener, stdin, timeout) => res?,
                _ = tokio::signal::ctrl_c() => {
                    println!();
                    bail!("sign-in cancelled")
                }
            },
        };
        if ui.is_rich() {
            if code_source.is_callback() {
                print!("\r\x1b[2K");
                io::stdout().flush()?;
            } else {
                println!("{}", ui.rail_prompt_prefix().trim_end());
            }
        } else if code_source.is_callback() {
            println!();
        }
        let code = code_source.code().to_string();
        let handoff = code_source.take_handoff();
        Ok(SetupAuthCode { code, handoff })
    }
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

async fn prompt_tty_email() -> Result<String> {
    tokio::task::spawn_blocking(|| {
        let raw: String = cliclack::input("Email")
            .placeholder("you@example.com")
            .validate(|input: &String| {
                if looks_like_email(input) {
                    Ok(())
                } else {
                    Err("Please enter a valid email address.")
                }
            })
            .interact()
            .map_err(|_| anyhow::anyhow!("sign-in cancelled"))?;
        Ok(raw.trim().to_string())
    })
    .await
    .context("join email prompt task")?
}

async fn prompt_tty_username(suggested: String) -> Result<String> {
    tokio::task::spawn_blocking(move || {
        let mut prompt = cliclack::input("Choose a username");
        if !suggested.is_empty() {
            prompt = prompt.default_input(&suggested);
        }
        let raw: String = prompt
            .validate(|input: &String| {
                if input.trim().is_empty() {
                    Err("Please enter a username.")
                } else {
                    Ok(())
                }
            })
            .interact()
            .map_err(|_| anyhow::anyhow!("sign-in cancelled"))?;
        Ok(raw.trim().to_string())
    })
    .await
    .context("join username prompt task")?
}

async fn finalize_setup_mount(
    ui: CliUi,
    cfg: &CliConfig,
    target_mount: &Path,
    no_launchagent: bool,
    no_migrate: bool,
    servers: &[AuthServerEntry],
) -> Result<()> {
    ensure_mountpoint_dir(target_mount)?;
    if cfg!(target_os = "macos")
        && !no_launchagent
        && let Err(err) = install_launch_agent(target_mount)
    {
        tracing::warn!("install launch agent failed: {err:#}");
    }

    let spinner = ui.spinner(&format!("Mounting {}...", target_mount.display()));
    let mount_res = ensure_daemon_running(cfg).await;
    if let Err(err) = mount_res {
        spinner.stop_error(&format!("Could not mount {}", target_mount.display()));
        ui.warning(&format!("Could not mount {}: {err:#}", target_mount.display()));
        ui.warning("Try again with: mcpfs setup --mountpoint ~/mcpfs");
        ui.outro_cancel("Setup finished without mounting");
        return Ok(());
    }

    let dashboard_url = dashboard_url_for_config(cfg);
    let server_names: Vec<&str> = servers.iter().map(AuthServerEntry::name).collect();
    if server_names.is_empty() {
        spinner.stop_success(&format!(
            "Mounted {} — run `mcpfs add <name> <url>` to connect your first tool",
            target_mount.display()
        ));
    } else {
        let noun = if server_names.len() == 1 {
            "server"
        } else {
            "servers"
        };
        spinner.stop_success(&format!(
            "Mounted {} ({} {} ready: {})",
            target_mount.display(),
            server_names.len(),
            noun,
            server_names.join(", ")
        ));
    }
    ui.remark(&format!("Dashboard: {dashboard_url}"));

    let migrated = maybe_offer_setup_migration(ui, cfg, no_migrate).await;
    if server_names.is_empty() && migrated.is_empty() {
        ui.outro("You're all set! Run `mcpfs add <name> <url>` to connect your first server.");
    } else {
        ui.outro(&format!(
            "You're all set — explore {}/servers",
            target_mount.display()
        ));
    }
    Ok(())
}

struct InstalledSkills {
    home: PathBuf,
    paths: Vec<PathBuf>,
}

impl InstalledSkills {
    fn relative_paths(&self) -> Vec<String> {
        self.paths
            .iter()
            .map(|p| format_home_relative(&self.home, p))
            .collect()
    }
}

fn persist_setup_config(
    ui: CliUi,
    cfg: &CliConfig,
    token: String,
    username: &str,
    account_url: &str,
) -> Result<()> {
    let store = default_token_store();
    store
        .save(
            &token_account_for_config(Some(cfg)),
            &SecretToken::new(token),
        )
        .context("save sign-in credentials")?;
    save_config(cfg.clone())?;
    ui.success(&format!("Signed in as {username} ({account_url})"));
    Ok(())
}

async fn complete_browser_handoff(
    handoff: Option<CallbackHandoff>,
    cfg: &CliConfig,
    token: &str,
) {
    let Some(handoff) = handoff else {
        return;
    };
    let store = Arc::new(MemoryTokenStore::new());
    let _ = store.save("setup-handoff", &SecretToken::new(token.to_string()));
    let authed_client = ApiClient::new(&cfg.worker_url, "setup-handoff", Some(store));
    let redirect_url = match authed_client {
        Ok(client) => client
            .create_web_handoff()
            .await
            .ok()
            .map(|r| r.web_login_url.trim().to_string())
            .filter(|u| !u.is_empty()),
        Err(_) => None,
    };
    match redirect_url {
        Some(url) => handoff.redirect(&url).await,
        None => handoff.finish_success_page().await,
    }
}

struct SetupAuthSession {
    cfg: CliConfig,
    username: String,
    account_url: String,
    token: String,
    target_mount: PathBuf,
    servers: Vec<AuthServerEntry>,
}

fn build_setup_session(
    auth_res: AuthCompleteResponse,
    server_origin: String,
    dev_name: String,
    mountpoint: Option<PathBuf>,
) -> Result<SetupAuthSession> {
    let AuthCompleteResponse::Authenticated {
        username,
        account_url,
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
        default_account_url(ServerOrigin(&server_origin), &username)
    } else {
        resolve_server_url(ServerOrigin(&server_origin), &account_url)
    };
    let target_mount = match mountpoint {
        Some(p) => p,
        None => default_mount_point()?,
    };
    let existing_mode = load_config().ok().map(|c| c.mode).unwrap_or_default();
    let cfg = CliConfig {
        worker_url: server_origin,
        account_url: Some(resolved_account_url.clone()),
        user_id: Some(username.clone()),
        device_id,
        device_name: resp_device_name.or(Some(dev_name)),
        mount_point: Some(target_mount.to_string_lossy().to_string()),
        mode: existing_mode,
    };
    Ok(SetupAuthSession {
        cfg,
        username,
        account_url: resolved_account_url,
        token,
        target_mount,
        servers,
    })
}

async fn try_reuse_existing_session(
    ui: CliUi,
    args: &SetupArgs,
    server_origin: &str,
) -> Result<bool> {
    if args.reauth
        || args.send_code
        || args.code.is_some()
        || args.email.is_some()
        || args.username.is_some()
    {
        return Ok(false);
    }
    let Ok(mut cfg) = load_config() else {
        return Ok(false);
    };
    if cfg.worker_url.trim_end_matches('/') != server_origin {
        return Ok(false);
    }
    let Ok(client) = ApiClient::from_config(&cfg, default_token_store()) else {
        return Ok(false);
    };
    let Ok(who) = client.whoami().await else {
        return Ok(false);
    };

    let target_mount = match &args.mountpoint {
        Some(p) => p.clone(),
        None => cfg
            .mount_point
            .as_deref()
            .map(PathBuf::from)
            .unwrap_or(default_mount_point()?),
    };
    let account_url = cfg
        .account_url
        .clone()
        .unwrap_or_else(|| default_account_url(ServerOrigin(server_origin), &who.user_id));
    cfg.user_id = Some(who.user_id.clone());
    cfg.account_url = Some(account_url.clone());
    cfg.mount_point = Some(target_mount.to_string_lossy().to_string());
    let _ = save_config(cfg.clone());

    ui.success(&format!(
        "Already signed in as {} ({})",
        who.user_id, account_url
    ));
    ui.remark("Pass `mcpfs setup --reauth` to sign in with a different account.");
    if !args.no_skill {
        install_and_report_agent_skill(ui);
    }
    if args.no_mount {
        ui.outro("Already signed in");
        return Ok(true);
    }
    let servers: Vec<AuthServerEntry> = client
        .list_servers()
        .await
        .map(|r| {
            r.servers
                .into_iter()
                .map(|s| AuthServerEntry::Named(Box::new(s)))
                .collect()
        })
        .unwrap_or_default();
    finalize_setup_mount(
        ui,
        &cfg,
        &target_mount,
        args.no_launchagent,
        args.no_migrate,
        &servers,
    )
    .await?;
    Ok(true)
}

async fn cmd_setup_send_code(
    ui: CliUi,
    server_origin: &str,
    email_arg: Option<String>,
) -> Result<()> {
    let email = email_arg
        .map(|s| s.trim().to_string())
        .filter(|s| looks_like_email(s))
        .ok_or_else(|| anyhow::anyhow!("--email <address> is required with --send-code"))?;
    let client = ApiClient::new(server_origin, "", None)?;
    let start_res = client.auth_start(&email, None, None).await?;
    let expires_mins = start_res.expires_in_seconds.max(60).div_ceil(60);
    ui.success(&format!(
        "Sign-in code sent to {email} (expires in {expires_mins}m)"
    ));
    if let Some(dev_code) = start_res
        .dev_code
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        ui.remark(&format!("(local dev code: {dev_code})"));
    }
    ui.step(&format!(
        "Next: run `mcpfs setup --email {email} --code <CODE>`"
    ));
    ui.outro("Check your inbox for the code");
    Ok(())
}

struct ResolvedSetupAuth {
    email: String,
    auth_code: SetupAuthCode,
}

async fn resolve_setup_auth_code(
    ui: CliUi,
    client: &ApiClient,
    input: &mut SetupInput,
    email_arg: Option<String>,
    code_arg: Option<String>,
) -> Result<ResolvedSetupAuth> {
    if let Some(raw_code) = code_arg {
        let email = email_arg
            .map(|s| s.trim().to_string())
            .filter(|s| looks_like_email(s))
            .ok_or_else(|| anyhow::anyhow!("--email <address> is required with --code"))?;
        let code = normalize_pasted_code(&raw_code);
        if code.is_empty() {
            bail!("--code must not be empty");
        }
        return Ok(ResolvedSetupAuth {
            email,
            auth_code: SetupAuthCode {
                code,
                handoff: None,
            },
        });
    }
    let listener = LoopbackAuthListener::bind().await?;
    let email = input.resolve_email(email_arg).await?;
    let auth_code = input.wait_for_code(ui, client, listener, &email).await?;
    Ok(ResolvedSetupAuth { email, auth_code })
}

async fn cmd_setup(mut args: SetupArgs) -> Result<()> {
    let ui = CliUi::detect();
    ui.intro("mcpfs");

    let raw_server = args
        .server
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(configured_default_server);
    let server_origin = validate_server_url(&raw_server)?;
    if try_reuse_existing_session(ui, &args, &server_origin).await? {
        return Ok(());
    }

    if args.send_code {
        return cmd_setup_send_code(ui, &server_origin, args.email.take()).await;
    }

    let client = ApiClient::new(&server_origin, "", None)?;
    let mut input = SetupInput::open(ui);
    let ResolvedSetupAuth { email, auth_code } =
        resolve_setup_auth_code(ui, &client, &mut input, args.email.take(), args.code.take())
            .await?;

    let dev_name = default_device_name(args.device_name.take());
    let mut auth_res = client
        .auth_complete_code(AuthCodeCompletion {
            email: &email,
            code: &auth_code.code,
            device_name: Some(&dev_name),
        })
        .await?;

    if let AuthCompleteResponse::NeedsUsername {
        claim_token,
        suggested_username,
        ..
    } = auth_res
    {
        auth_res = input
            .complete_username_claim(
                ui,
                &client,
                &mut args.username,
                UsernameClaimContext {
                    claim_token: &claim_token,
                    suggested_username: &suggested_username,
                    dev_name: &dev_name,
                },
            )
            .await?;
    }

    // Release stdin before spawning sudo or any child process that reads from the TTY.
    input.stop();

    let mut session = build_setup_session(auth_res, server_origin, dev_name, args.mountpoint)?;
    if let Some(requested_mode) = args.mode {
        session.cfg.mode = requested_mode;
    }
    let handoff_token = session.token.clone();
    persist_setup_config(
        ui,
        &session.cfg,
        session.token,
        &session.username,
        &session.account_url,
    )?;
    complete_browser_handoff(auth_code.handoff, &session.cfg, &handoff_token).await;
    if !args.no_skill {
        install_and_report_agent_skill(ui);
    }
    if args.no_mount {
        ui.outro("Signed in");
        return Ok(());
    }
    finalize_setup_mount(
        ui,
        &session.cfg,
        &session.target_mount,
        args.no_launchagent,
        args.no_migrate,
        &session.servers,
    )
    .await
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SkillMode {
    Print,
    Install,
}

fn format_home_relative(home: &Path, path: &Path) -> String {
    match path.strip_prefix(home) {
        Ok(rel) => format!("~/{}", rel.display()),
        Err(_) => path.display().to_string(),
    }
}

fn install_agent_skills() -> Result<InstalledSkills> {
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| anyhow::anyhow!("cannot determine HOME directory"))?;

    let mut paths = vec![home.join(".agents/skills/mcpfs/SKILL.md")];
    if home.join(".claude").is_dir() {
        paths.push(home.join(".claude/skills/mcpfs/SKILL.md"));
    }
    if home.join(".pi/agent").is_dir() {
        paths.push(home.join(".pi/agent/skills/mcpfs/SKILL.md"));
    }

    for dest in &paths {
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent)
                .with_context(|| format!("create skill directory {}", parent.display()))?;
        }
        fs::write(dest, BUNDLED_SKILL_MD)
            .with_context(|| format!("write agent skill {}", dest.display()))?;
    }
    Ok(InstalledSkills { home, paths })
}

fn install_and_report_agent_skill(ui: CliUi) {
    match install_agent_skills() {
        Ok(installed) => {
            ui.success_list("Installed agent skill", &installed.relative_paths());
        }
        Err(err) => {
            tracing::warn!("install agent skill failed: {err:#}");
        }
    }
}

fn cmd_skill(mode: SkillMode) -> Result<()> {
    match mode {
        SkillMode::Print => {
            print!("{BUNDLED_SKILL_MD}");
            Ok(())
        }
        SkillMode::Install => {
            let ui = CliUi::detect();
            ui.intro("mcpfs skill");
            let installed = install_agent_skills()?;
            ui.success_list("Installed agent skill", &installed.relative_paths());
            ui.outro("Skill ready");
            Ok(())
        }
    }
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

    let existing_mode = load_config().ok().map(|c| c.mode).unwrap_or_default();
    let cfg = CliConfig {
        worker_url: server_url,
        account_url: None,
        user_id: Some(res.user_id.clone()),
        device_id: Some(res.device_id.clone()),
        device_name: Some(res.device_name.clone()),
        mount_point: Some(target_mount.to_string_lossy().to_string()),
        mode: existing_mode,
    };

    let store = default_token_store();
    store
        .save(
            &token_account_for_config(Some(&cfg)),
            &SecretToken::new(res.token),
        )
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

struct PendingServerSignIn<'a> {
    name: &'a str,
    mcp_url: &'a str,
    sign_in_url: Option<&'a str>,
    flow_id: Option<&'a str>,
    expires_in_seconds: Option<u64>,
    open_browser: bool,
}

fn print_server_sign_in_prompt(worker_url: &str, name: &str, sign_in_url: Option<&str>) {
    match sign_in_url {
        Some(raw) => {
            let resolved = resolve_server_url(ServerOrigin(worker_url), raw);
            println!("Sign in to connect {name}: {resolved}");
        }
        None => {
            println!("Sign in required to connect {name}.");
        }
    }
}

async fn poll_mcp_auth_flow(
    ui: CliUi,
    client: &ApiClient,
    name: &str,
    mcp_url: &str,
    flow_id: &str,
    timeout: Duration,
) -> Result<()> {
    let spinner = ui.spinner("Waiting for sign-in...");
    let config = McpAuthPollConfig {
        poll_interval: mcp_auth_poll_interval(),
        timeout,
    };
    let cancel = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    match poll_mcp_auth_status(config, || client.mcp_auth_status(flow_id), cancel).await {
        McpAuthPollOutcome::Ready => {
            spinner.clear();
            Ok(())
        }
        McpAuthPollOutcome::Expired | McpAuthPollOutcome::TimedOut => {
            spinner.stop_error("Sign-in timed out");
            ui.outro_cancel(&format!("Run `mcpfs add {name} {mcp_url}` to try again"));
            bail!(
                "sign-in timed out for {name} — run `mcpfs add {name} {mcp_url}` to try again"
            );
        }
        McpAuthPollOutcome::Failed(detail) => {
            spinner.stop_error(&format!("Sign-in failed: {detail}"));
            ui.outro_cancel(&format!("{name} was not added"));
            bail!("sign-in failed for {name}: {detail}");
        }
        McpAuthPollOutcome::TerminalHttp(msg) => {
            spinner.stop_error("Sign-in expired");
            ui.outro_cancel(&format!("{name} was not added"));
            bail!("sign-in expired or failed for {name}: {msg}");
        }
        McpAuthPollOutcome::Cancelled => {
            spinner.cancel("Sign-in cancelled");
            ui.outro_cancel(&format!("{name} was not added"));
            bail!("sign-in cancelled — {name} was not added");
        }
    }
}

async fn handle_pending_server_sign_in(
    ui: CliUi,
    client: &ApiClient,
    cfg: &CliConfig,
    pending: PendingServerSignIn<'_>,
) -> Result<()> {
    let resolved_url = pending
        .sign_in_url
        .map(|raw| resolve_server_url(ServerOrigin(&cfg.worker_url), raw));
    match resolved_url.as_deref() {
        Some(url) => {
            ui.info(&format!("Sign in to connect {}: {url}", pending.name));
            if pending.open_browser {
                open_url_in_browser(url);
            }
        }
        None => {
            ui.info(&format!("Sign in required to connect {}.", pending.name));
        }
    }

    let Some(flow_id) = pending.flow_id else {
        ui.remark("Once you finish signing in, run `mcpfs sync` to load its tools.");
        ui.outro("Waiting for sign-in in browser");
        return Ok(());
    };

    let timeout = Duration::from_secs(pending.expires_in_seconds.unwrap_or(300));
    poll_mcp_auth_flow(ui, client, pending.name, pending.mcp_url, flow_id, timeout).await?;

    match notify_daemon_refresh().await {
        DaemonRefreshOutcome::Refreshed(mount_point) => {
            ui.success(&format!(
                "Added {} — {mount_point}/servers/{} ready",
                pending.name, pending.name
            ));
        }
        DaemonRefreshOutcome::NotRunning => {
            ui.success(&format!("Added {} ({})", pending.name, pending.mcp_url));
        }
        DaemonRefreshOutcome::Failed(err) => {
            ui.success(&format!("Added {} ({})", pending.name, pending.mcp_url));
            ui.warning(&format!(
                "Local mount refresh failed: {}",
                redact_url_credentials(&format!("{err:#}"))
            ));
        }
    }
    ui.outro("Server ready");
    Ok(())
}

fn print_sync_server_failures(ui: CliUi, failures: &[mcpfs::client::SyncServerFailure]) {
    for f in failures {
        let safe_err = redact_url_credentials(&f.error);
        let safe_url = redact_url_credentials(&f.url);
        ui.warning(&format!("{}: {}", f.server, safe_err));
        if f.error_code.as_deref() == Some("cloudflare_access_required") {
            ui.remark(&format!(
                "Update credentials: mcpfs add {} {} --cf-access",
                f.server, safe_url
            ));
        } else if f.error_code.as_deref() == Some("needs_sign_in") {
            ui.remark("Run `mcpfs ls` to view sign-in instructions.");
        }
    }
}

async fn print_server_added(
    ui: CliUi,
    name: &str,
    url: &str,
    has_headers: bool,
    no_sync: bool,
    failed_siblings: &[mcpfs::client::SyncServerFailure],
) {
    let auth_tag = if has_headers { " [auth]" } else { "" };
    if no_sync {
        ui.success(&format!("Added {name} ({url}){auth_tag}"));
        ui.remark("Run `mcpfs sync` when ready to fetch its tools.");
    } else {
        match notify_daemon_refresh().await {
            DaemonRefreshOutcome::Refreshed(mount_point) => {
                ui.success(&format!("Added {name} — {mount_point}/servers/{name} ready"));
            }
            DaemonRefreshOutcome::NotRunning => {
                ui.success(&format!("Added {name} ({url}){auth_tag}"));
            }
            DaemonRefreshOutcome::Failed(err) => {
                ui.success(&format!("Added {name} ({url}){auth_tag}"));
                ui.warning(&format!(
                    "Local mount refresh failed: {}",
                    redact_url_credentials(&format!("{err:#}"))
                ));
            }
        }
    }
    if !failed_siblings.is_empty() {
        print_sync_server_failures(ui, failed_siblings);
    }
    ui.outro("Done");
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CfAccessMethod {
    ServiceToken,
    CloudflaredLogin,
}

pub(crate) fn collect_cf_access_headers(
    ui: CliUi,
    name: &str,
    mcp_url: &str,
) -> Result<BTreeMap<String, String>> {
    if !io::stdin().is_terminal() || !io::stderr().is_terminal() {
        bail!(
            "Cloudflare Access authentication is required for {name} ({mcp_url}). \
             Pass --header CF-Access-Client-Id --header CF-Access-Client-Secret \
             (or --header-stdin / op://... references), or run interactively with \
             `mcpfs add {name} {mcp_url} --cf-access`."
        );
    }

    let has_cloudflared = which_in_path("cloudflared");
    let method = if has_cloudflared {
        cliclack::select("Choose how to authenticate with Cloudflare Access")
            .item(
                CfAccessMethod::ServiceToken,
                "Cloudflare Access Service Token",
                "recommended, never expires",
            )
            .item(
                CfAccessMethod::CloudflaredLogin,
                "Sign in via cloudflared",
                "opens browser session",
            )
            .interact()
            .map_err(|_| anyhow::anyhow!("authentication cancelled"))?
    } else {
        ui.info("Using Cloudflare Access Service Token (supports op://... references).");
        CfAccessMethod::ServiceToken
    };

    match method {
        CfAccessMethod::ServiceToken => {
            collect_cf_access_service_token_headers(prompt_hidden_tty, default_op_read)
        }
        CfAccessMethod::CloudflaredLogin => {
            let origin = mcp_origin_from_url(mcp_url)?;
            let token = match fetch_cloudflared_access_token(&origin) {
                Ok(tok) => tok,
                Err(_) => {
                    ui.info(&format!("Opening browser sign-in for {origin}..."));
                    run_cloudflared_login(&origin)?;
                    fetch_cloudflared_access_token(&origin)?
                }
            };
            let mut headers = BTreeMap::new();
            headers.insert("cf-access-token".to_string(), token);
            Ok(headers)
        }
    }
}

async fn submit_add_server(
    ui: CliUi,
    client: &ApiClient,
    cfg: &CliConfig,
    args: &AddCmdArgs,
    mcp_url: &str,
    headers: &mut BTreeMap<String, String>,
) -> Result<()> {
    let sync_policy = if args.no_sync {
        SyncPolicy::SkipSync
    } else {
        SyncPolicy::SyncNow
    };
    let mut retried_cf_access = false;

    let res = loop {
        let req = AddServerRequest {
            name: &args.name,
            server_url: mcp_url,
            headers,
            sync_policy,
        };
        match client.add_server(req).await {
            Ok(r) => break r,
            Err(err) => {
                if let Some(http_err) = err.downcast_ref::<ApiHttpError>() {
                    if http_err.requires_cf_access_for(mcp_url) && !retried_cf_access {
                        retried_cf_access = true;
                        ui.warning("This server is protected by Cloudflare Access.");
                        let extra = collect_cf_access_headers(ui, &args.name, mcp_url)?;
                        headers.extend(extra);
                        continue;
                    }
                    if http_err.needs_sign_in() {
                        let pending = PendingServerSignIn {
                            name: &args.name,
                            mcp_url,
                            sign_in_url: http_err.sign_in_url.as_deref(),
                            flow_id: http_err.clean_flow_id(),
                            expires_in_seconds: None,
                            open_browser: !args.no_open,
                        };
                        return handle_pending_server_sign_in(ui, client, cfg, pending).await;
                    }
                }
                ui.outro_cancel("Could not add server");
                return Err(err);
            }
        }
    };

    finish_add_server_response(ui, client, cfg, args, mcp_url, !headers.is_empty(), &res).await
}

async fn finish_add_server_response(
    ui: CliUi,
    client: &ApiClient,
    cfg: &CliConfig,
    args: &AddCmdArgs,
    mcp_url: &str,
    sent_headers: bool,
    res: &mcpfs::client::AddServerResponse,
) -> Result<()> {
    if res.needs_oauth_client() && res.clean_sign_in_url().is_none() {
        let srv_name = res
            .server
            .as_ref()
            .map(mcpfs::client::ServerRef::name)
            .unwrap_or(&args.name);
        ui.warning(&format!(
            "'{srv_name}' requires an OAuth client ID before signing in."
        ));
        ui.remark(&format!(
            "Configure its OAuth client in your dashboard at {}/mcp_servers, then retry.",
            cfg.worker_url.trim_end_matches('/')
        ));
        ui.outro("OAuth client required");
        return Ok(());
    }

    if res.needs_sign_in() {
        let pending = PendingServerSignIn {
            name: res
                .server
                .as_ref()
                .map(mcpfs::client::ServerRef::name)
                .unwrap_or(&args.name),
            mcp_url: res
                .server
                .as_ref()
                .and_then(mcpfs::client::ServerRef::url)
                .unwrap_or(mcp_url),
            sign_in_url: res.clean_sign_in_url(),
            flow_id: res.clean_flow_id(),
            expires_in_seconds: res.expires_in_seconds,
            open_browser: !args.no_open,
        };
        return handle_pending_server_sign_in(ui, client, cfg, pending).await;
    }

    let (srv_name, srv_url, has_headers) = match res
        .server
        .as_ref()
        .and_then(mcpfs::client::ServerRef::info)
    {
        Some(srv) => (srv.name.as_str(), srv.url.as_str(), srv.has_headers),
        None => (
            res.server
                .as_ref()
                .map(mcpfs::client::ServerRef::name)
                .unwrap_or(args.name.as_str()),
            mcp_url,
            sent_headers,
        ),
    };
    let failed_siblings = res
        .sync
        .as_ref()
        .map(|s| s.failed_servers.as_slice())
        .unwrap_or(&[]);
    print_server_added(ui, srv_name, srv_url, has_headers, args.no_sync, failed_siblings).await;
    Ok(())
}

async fn cmd_add_local(ui: CliUi, args: AddCmdArgs) -> Result<()> {
    if !args.headers.is_empty() || args.header_stdin || args.auth || args.cf_access {
        bail!(
            "--header, --header-stdin, --auth, and --cf-access are not supported with --local; keep local credentials in your local environment or Keychain"
        );
    }
    let transport = parse_local_target(
        args.mcp_url.as_deref(),
        &args.command,
        args.http_path.as_deref(),
        args.cwd.as_deref(),
    )?;
    let display = transport.display_url();

    let sp = ui.spinner(&format!("Discovering local tools from {display}..."));
    let tools = match discover_local_tools(&transport).await {
        Ok(tools) => {
            sp.stop_success(&format!("Discovered {} tool(s) from {display}", tools.len()));
            tools
        }
        Err(err) => {
            sp.cancel("Local tool discovery failed");
            ui.outro_cancel("Could not add local server");
            return Err(err);
        }
    };

    let cfg = load_config()?;
    let client = ApiClient::from_config(&cfg, default_token_store())?;
    let sync_policy = if args.no_sync {
        SyncPolicy::SkipSync
    } else {
        SyncPolicy::SyncNow
    };
    let sp = ui.spinner(&format!("Registering local server '{}'...", args.name));
    let res = match client
        .add_local_server(&args.name, &transport, &tools, sync_policy)
        .await
    {
        Ok(r) => {
            sp.stop_success(&format!("Registered '{}'", args.name));
            r
        }
        Err(err) => {
            sp.cancel("Registration failed");
            ui.outro_cancel("Could not add local server");
            return Err(err);
        }
    };

    if !args.no_sync
        && let DaemonRefreshOutcome::Failed(err) = notify_daemon_refresh().await
    {
        ui.warning(&format!(
            "Local mount refresh failed: {}",
            redact_url_credentials(&format!("{err:#}"))
        ));
    }

    let failed_siblings = res
        .sync
        .as_ref()
        .map(|s| s.failed_servers.as_slice())
        .unwrap_or(&[]);
    if !failed_siblings.is_empty() {
        for f in failed_siblings {
            ui.warning(&format!(
                "Other server '{}' did not sync: {}",
                f.server,
                redact_url_credentials(&f.error)
            ));
        }
    }
    ui.success(&format!(
        "Added local MCP {} ({} tool(s)) -> {}",
        args.name,
        tools.len(),
        display
    ));
    ui.outro(&format!(
        "Replicated to all devices; tool calls execute locally via {}",
        display
    ));
    Ok(())
}

async fn cmd_add(args: AddCmdArgs) -> Result<()> {
    validate_name(ResourceKind::Server, &args.name)?;
    let ui = CliUi::detect();
    ui.intro("mcpfs add");

    if args.local {
        return cmd_add_local(ui, args).await;
    }
    if !args.command.is_empty() {
        bail!(
            "pass `--local` when adding a local command MCP, e.g. `mcpfs add --local {} -- {}`",
            args.name,
            args.command.join(" ")
        );
    }
    let mcp_url = args
        .mcp_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow::anyhow!("missing <mcp_url>; pass an https:// URL or use `--local`"))?
        .to_string();
    let _ = mcp_origin_from_url(&mcp_url)?;

    let stdin = io::stdin();
    let mut headers = collect_server_headers(
        &args.headers,
        HeaderCollectionOptions {
            read_stdin: args.header_stdin,
            prompt_bearer_auth: args.auth,
        },
        stdin.lock(),
        prompt_hidden_tty,
        default_op_read,
    )?;

    if args.cf_access && !has_cf_access_headers(&headers) {
        let extra = collect_cf_access_headers(ui, &args.name, &mcp_url)?;
        headers.extend(extra);
    }

    let cfg = load_config()?;
    let client = ApiClient::from_config(&cfg, default_token_store())?;
    submit_add_server(ui, &client, &cfg, &args, &mcp_url, &mut headers).await
}

async fn cmd_remove(name: &str) -> Result<()> {
    validate_name(ResourceKind::Server, name)?;
    let ui = CliUi::detect();
    let cfg = load_config()?;
    let client = ApiClient::from_config(&cfg, default_token_store())?;
    let res = client.remove_server(name).await?;
    if !res.deleted {
        bail!("server {name:?} not found");
    }
    if let DaemonRefreshOutcome::Failed(err) = notify_daemon_refresh().await {
        ui.warning(&format!(
            "Local mount refresh failed: {}",
            redact_url_credentials(&format!("{err:#}"))
        ));
    }
    ui.success(&format!("Removed {name}"));
    Ok(())
}

async fn cmd_list() -> Result<()> {
    let cfg = load_config()?;
    let client = ApiClient::from_config(&cfg, default_token_store())?;
    let res = client.list_servers().await?;
    if res.servers.is_empty() {
        println!(
            "No servers connected yet. Run `mcpfs add <name> <url>` to connect your first tool."
        );
        return Ok(());
    }
    for srv in &res.servers {
        let tag = if srv.is_local() {
            format!(" {}", style("[local]").magenta())
        } else if srv.needs_sign_in() {
            format!(" {}", style("[sign-in required]").yellow())
        } else if srv.is_error() {
            format!(" {}", style("[error]").red())
        } else if srv.has_headers {
            format!(" {}", style("[auth]").cyan())
        } else {
            String::new()
        };
        println!(
            "{} {}{}",
            style(format!("{:<16}", srv.name)).bold(),
            style(&srv.url).dim(),
            tag
        );
        if srv.needs_sign_in()
            && let Some(raw_url) = srv.clean_sign_in_url()
        {
            let resolved = resolve_server_url(ServerOrigin(&cfg.worker_url), raw_url);
            println!("  {} {}", style("sign in:").dim(), style(resolved).cyan());
        }
        if (srv.is_error() || srv.needs_sign_in())
            && let Some(err) = srv.clean_last_error()
        {
            println!(
                "  {} {}",
                style("error:").red(),
                redact_url_credentials(err)
            );
        }
    }
    Ok(())
}

async fn cmd_sync(async_mode: bool) -> Result<()> {
    let ui = CliUi::detect();
    ui.intro("mcpfs sync");
    let cfg = load_config()?;
    let client = ApiClient::from_config(&cfg, default_token_store())?;
    let mode = if async_mode {
        SyncMode::Background
    } else {
        SyncMode::Blocking
    };
    let spinner = ui.spinner("Syncing tools...");
    let sync_res = client.sync(mode).await;
    let res = match sync_res {
        Ok(r) => r,
        Err(err) => {
            spinner.clear();
            if let Some(http_err) = err.downcast_ref::<ApiHttpError>()
                && http_err.needs_sign_in()
            {
                print_server_sign_in_prompt(
                    &cfg.worker_url,
                    "your server",
                    http_err.sign_in_url.as_deref(),
                );
                ui.outro_cancel("Sign-in required");
                return Ok(());
            }
            ui.outro_cancel("Sync failed");
            return Err(err);
        }
    };
    if let Some(op_id) = &res.operation_id
        && !op_id.is_empty()
    {
        spinner.stop_success("Sync started in the background.");
        ui.outro("Done");
        return Ok(());
    }
    let changed = res.changed.unwrap_or(false);
    let refresh = notify_daemon_refresh().await;
    finish_sync_outcome(ui, spinner, changed, refresh, &res.failed_servers)
}

fn finish_sync_outcome(
    ui: CliUi,
    spinner: mcpfs::ui::UiSpinner,
    changed: bool,
    refresh: DaemonRefreshOutcome,
    failed_servers: &[mcpfs::client::SyncServerFailure],
) -> Result<()> {
    if !failed_servers.is_empty() {
        let n = failed_servers.len();
        let summary = match &refresh {
            DaemonRefreshOutcome::Refreshed(mp) => {
                format!("Synced healthy servers in {mp}, but {n} server(s) failed.")
            }
            DaemonRefreshOutcome::NotRunning => {
                format!("Synced healthy servers, but {n} server(s) failed.")
            }
            DaemonRefreshOutcome::Failed(err) => {
                let safe = redact_url_credentials(&format!("{err:#}"));
                format!("Local mount refresh failed ({safe}) and {n} server(s) failed.")
            }
        };
        spinner.stop_error(&summary);
        print_sync_server_failures(ui, failed_servers);
        let names: Vec<&str> = failed_servers.iter().map(|f| f.server.as_str()).collect();
        ui.outro_cancel("Sync completed with errors");
        bail!("failed to sync server(s): {}", names.join(", "));
    }
    match refresh {
        DaemonRefreshOutcome::Refreshed(mp) => {
            let msg = if changed {
                format!("Synced {mp} — tools updated.")
            } else {
                format!("Synced {mp} — already up to date.")
            };
            spinner.stop_success(&msg);
            ui.outro("Done");
            Ok(())
        }
        DaemonRefreshOutcome::NotRunning => {
            let msg = if changed {
                "Tools updated."
            } else {
                "Tools are already up to date."
            };
            spinner.stop_success(msg);
            ui.outro("Done");
            Ok(())
        }
        DaemonRefreshOutcome::Failed(err) => {
            let safe = redact_url_credentials(&format!("{err:#}"));
            spinner.stop_error(&format!("Local mount refresh failed: {safe}"));
            ui.outro_cancel("Sync incomplete");
            Err(err)
        }
    }
}

async fn cmd_whoami() -> Result<()> {
    let cfg = load_config()?;
    let who = ApiClient::from_config(&cfg, default_token_store())?
        .whoami()
        .await?;
    if let Some(account_url) = &cfg.account_url {
        println!(
            "{} {} {}",
            style("account:").dim(),
            style(&who.user_id).bold(),
            style(format!("({account_url})")).dim()
        );
    } else {
        println!("{} {}", style("account:").dim(), style(&who.user_id).bold());
        println!("{}  {}", style("server:").dim(), style(&cfg.worker_url).dim());
    }
    if let Some(dev_name) = &cfg.device_name {
        println!("{}  {}", style("device:").dim(), dev_name);
    }
    Ok(())
}

async fn cmd_logout(all: bool) -> Result<()> {
    let _ = uninstall_launch_agent();
    if let Ok(rec) = load_daemon_record()
        && is_daemon_alive(&rec)
    {
        let _ = stop_running_daemon_quiet(&rec).await;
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

async fn cmd_mode(target: Option<MountMode>) -> Result<()> {
    let mut cfg = load_config().context("not signed in — run `mcpfs setup` first")?;
    let Some(next_mode) = target else {
        println!(
            "mode: {} ({})",
            style(cfg.mode.as_str()).magenta().bold(),
            match cfg.mode {
                MountMode::Managed => "daemon-managed mount with auto-sync on skills/",
                MountMode::Manual =>
                    "Git-native repo at mountpoint (no NFS; agents manage git directly)",
            }
        );
        return Ok(());
    };
    if cfg.mode == next_mode {
        println!("Already using {} mode.", style(next_mode.as_str()).bold());
        return Ok(());
    }
    cfg.mode = next_mode;
    save_config(cfg.clone())?;
    println!(
        "{} Switched mode to {}",
        style("✓").green().bold(),
        style(next_mode.as_str()).magenta().bold()
    );
    if load_daemon_record()
        .ok()
        .is_some_and(|rec| is_daemon_alive(&rec))
    {
        cmd_daemon_restart(cfg.mount_point.map(PathBuf::from)).await?;
    } else {
        println!(
            "{} Run {} to start in {} mode.",
            style("Next:").dim(),
            style("`mcpfs start`").cyan(),
            next_mode.as_str()
        );
    }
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
                    "No workspaces yet. Create one with `mcpfs workspace create <name>`."
                );
                return Ok(());
            }
            let mount_base = cfg
                .mount_point
                .as_deref()
                .map(PathBuf::from)
                .unwrap_or_else(|| {
                    default_mount_point().unwrap_or_else(|_| PathBuf::from("/Users/Shared/mcpfs"))
                });
            for ws in &res.workspaces {
                let ws_dir = mount_base.join("workspace").join(&ws.name);
                let worktrees = inspect_local_worktrees(&ws_dir).await;
                if worktrees.is_empty() {
                    println!("{:<18} {}", style(&ws.name).bold(), ws_dir.display());
                } else {
                    let branches: Vec<String> = worktrees
                        .iter()
                        .map(|wt| {
                            let mut tags = Vec::new();
                            if !wt.head_short.is_empty() {
                                tags.push(wt.head_short.clone());
                            }
                            if wt.dirty {
                                tags.push("dirty".to_string());
                            }
                            if wt.unpushed_commits > 0 {
                                tags.push(format!("{} unpushed", wt.unpushed_commits));
                            }
                            if tags.is_empty() {
                                wt.branch.clone()
                            } else {
                                format!("{} ({})", wt.branch, tags.join(", "))
                            }
                        })
                        .collect();
                    println!(
                        "{:<18} {}  {}",
                        style(&ws.name).bold(),
                        ws_dir.display(),
                        style(branches.join("  ")).dim()
                    );
                }
            }
            Ok(())
        }
        WorkspaceAction::Create { name } => {
            validate_name(ResourceKind::Workspace, &name)?;
            if let Ok(sock_path) = default_socket_path()
                && let Ok(ws) = SocketClient::new(sock_path).ensure_workspace(&name).await
            {
                println!("✓ Workspace ready: {}", ws.dir);
                return Ok(());
            }
            let cfg = load_config()?;
            let client = ApiClient::from_config(&cfg, default_token_store())?;
            let ws = client.create_workspace(&name).await?;
            if cfg.mode == MountMode::Manual {
                let mount_base = cfg
                    .mount_point
                    .as_deref()
                    .map(PathBuf::from)
                    .unwrap_or_else(|| {
                        default_mount_point()
                            .unwrap_or_else(|_| PathBuf::from("/Users/Shared/mcpfs"))
                    });
                let repo = mcpfs::workspace::GitWorkspace::open(mcpfs::workspace::GitWorkspaceSpec {
                    name: ws.name.clone(),
                    remote: ws.remote.clone(),
                    token: ws.token.clone(),
                    expires_at: ws.expires_at.clone(),
                    default_branch: "main".to_string(),
                    container_dir: mount_base.join("workspace").join(&ws.name),
                    mcpfs_bin: None,
                })
                .await?;
                println!("✓ Workspace ready: {}", repo.main_dir().display());
                return Ok(());
            }
            println!("✓ Created workspace {}", ws.name);
            Ok(())
        }
        WorkspaceAction::Rm { name, force } => {
            validate_name(ResourceKind::Workspace, &name)?;
            let cfg = load_config()?;
            let mount_base = cfg
                .mount_point
                .as_deref()
                .map(PathBuf::from)
                .unwrap_or_else(|| {
                    default_mount_point().unwrap_or_else(|_| PathBuf::from("/Users/Shared/mcpfs"))
                });
            let ws_dir = mount_base.join("workspace").join(&name);
            if !force {
                let worktrees = inspect_local_worktrees(&ws_dir).await;
                let unsafe_branches: Vec<String> = worktrees
                    .iter()
                    .filter(|wt| wt.dirty || wt.unpushed_commits > 0)
                    .map(|wt| {
                        let mut reasons = Vec::new();
                        if wt.dirty {
                            reasons.push("uncommitted changes".to_string());
                        }
                        if wt.unpushed_commits > 0 {
                            reasons.push(format!("{} unpushed commit(s)", wt.unpushed_commits));
                        }
                        format!("{} ({})", wt.branch, reasons.join(", "))
                    })
                    .collect();
                if !unsafe_branches.is_empty() {
                    bail!(
                        "refusing to remove workspace {name:?} with unsaved local work in: {}. Push or commit first, or pass --force.",
                        unsafe_branches.join("; ")
                    );
                }
            }
            let client = ApiClient::from_config(&cfg, default_token_store())?;
            client.delete_workspace(&name).await?;
            match notify_daemon_refresh().await {
                DaemonRefreshOutcome::Refreshed(_) => {}
                DaemonRefreshOutcome::NotRunning => {
                    if ws_dir.exists() {
                        let _ = fs::remove_dir_all(&ws_dir);
                    }
                }
                DaemonRefreshOutcome::Failed(err) => {
                    eprintln!("warning: local mount refresh failed: {err:#}");
                }
            }
            println!("✓ Removed workspace {name}");
            Ok(())
        }
        WorkspaceAction::Sync => match notify_daemon_refresh().await {
            DaemonRefreshOutcome::Refreshed(mp) => {
                println!("✓ Synced workspaces and fetched remote refs for {mp}");
                Ok(())
            }
            DaemonRefreshOutcome::NotRunning => {
                bail!("mcpfs daemon is not running — start it with `mcpfs start` first");
            }
            DaemonRefreshOutcome::Failed(err) => Err(err),
        },
    }
}

fn which_in_path(bin: &str) -> bool {
    std::env::var_os("PATH")
        .map(|paths| std::env::split_paths(&paths).any(|dir| dir.join(bin).is_file()))
        .unwrap_or(false)
}
