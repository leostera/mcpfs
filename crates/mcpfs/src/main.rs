use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::{self, BufRead, BufReader, IsTerminal, Write};
use std::os::unix::io::{AsRawFd, FromRawFd};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use clap::{Args, Parser, Subcommand};
use url::Url;

use mcpfs::auth_flow::{
    CallbackHandoff, LoopbackAuthListener, StdinLineReader, wait_for_auth_code,
};
use mcpfs::client::{
    AddServerRequest, ApiClient, ApiHttpError, AuthCodeCompletion, AuthCompleteResponse,
    AuthServerEntry, LoginAuth, McpAuthFlowState, SyncMode, SyncPolicy, UsernameClaimCompletion,
    WorkspaceProvisioner, fetch_cloudflared_access_token, run_cloudflared_login,
};
use mcpfs::config::{
    CliConfig, DEFAULT_SERVER_URL, DaemonRecord, ResourceKind, ServerOrigin, daemon_log_path,
    default_account_url, default_mount_point, default_socket_path, is_daemon_alive,
    launch_agent_path, load_config, load_daemon_record, remove_config, remove_daemon_record,
    render_launch_agent_plist, resolve_server_url, save_config, servers_cache_dir, validate_name,
    worktrees_root_dir,
};
use mcpfs::daemon::{DaemonOptions, run_daemon, unmount_volume};
use mcpfs::gitrepo::DEFAULT_WRITE_DEBOUNCE;
use mcpfs::keychain::{
    MemoryTokenStore, SecretToken, TokenStore, default_token_store, token_account_for_config,
};
use mcpfs::secrets_input::{
    HeaderCollectionOptions, collect_cf_access_service_token_headers, collect_server_headers,
    default_op_read, has_cf_access_headers, mcp_origin_from_url, prompt_hidden_tty,
};
use mcpfs::socket::{SocketClient, is_daemon_unavailable};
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
    /// Server URL (defaults to https://mcpfs.xyz)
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
    /// Skip installing the agent skill
    #[arg(long)]
    no_skill: bool,
}

#[derive(Args)]
struct DaemonCmdArgs {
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
}

#[derive(Args)]
struct AddCmdArgs {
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
    /// Authenticate to a Cloudflare Access-protected MCP server
    #[arg(long)]
    cf_access: bool,
    /// Skip syncing tools immediately
    #[arg(long)]
    no_sync: bool,
}

#[derive(Subcommand)]
enum Commands {
    /// Sign in with your email and mount /Volumes/mcpfs
    Setup(SetupArgs),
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
    Add(AddCmdArgs),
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
    /// Run the background mount service
    #[command(alias = "_daemon")]
    Daemon(DaemonCmdArgs),
    /// Unmount and stop the background service
    #[command(alias = "unmount", alias = "umount")]
    Stop,
    /// Manage workspaces under /Volumes/mcpfs/workspace/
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
        Commands::Setup(args) => cmd_setup(args).await,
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
        Commands::Add(args) => cmd_add(args).await,
        Commands::Rm { name } => cmd_remove(&name).await,
        Commands::Ls => cmd_list().await,
        Commands::Sync { async_mode } => cmd_sync(async_mode).await,
        Commands::Status => cmd_status().await,
        Commands::Whoami => cmd_whoami().await,
        Commands::Logout { all } => cmd_logout(all).await,
        Commands::Daemon(args) => cmd_daemon(args).await,
        Commands::Stop => cmd_stop().await,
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
    }
}

async fn cmd_daemon(args: DaemonCmdArgs) -> Result<()> {
    let target = match args.mountpoint {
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
        worker_url: args.worker_url,
        user_id: args.user_id,
        mount_point: target.clone(),
        socket_path: args.socket,
        cache_dir: args.cache_dir,
        worktrees_dir: args.worktrees_dir,
        refresh_interval: Duration::from_secs(args.refresh_secs),
        debounce: Duration::from_millis(args.debounce_ms),
        ready_fd: args.ready_fd,
        log_path: args.log_path.or_else(|| daemon_log_path().ok()),
    };
    if args.background {
        spawn_background_daemon(&opts)?;
        println!("✓ Mounted {}", target.display());
        Ok(())
    } else {
        run_daemon(opts).await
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
        loop {
            let Some(candidate) = self
                .next_username_candidate(username_flag, ctx.suggested_username)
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

    let server_names: Vec<&str> = servers.iter().map(AuthServerEntry::name).collect();
    if server_names.is_empty() {
        spinner.stop_success(&format!(
            "Mounted {} — run `mcpfs add <name> <url>` to connect your first tool",
            target_mount.display()
        ));
        ui.outro("You're all set! Run `mcpfs add <name> <url>` to connect your first server.");
        return Ok(());
    }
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
    ui.outro(&format!(
        "You're all set — explore {}/servers",
        target_mount.display()
    ));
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
    let cfg = CliConfig {
        worker_url: server_origin,
        account_url: Some(resolved_account_url.clone()),
        user_id: Some(username.clone()),
        device_id,
        device_name: resp_device_name.or(Some(dev_name)),
        mount_point: Some(target_mount.to_string_lossy().to_string()),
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

async fn cmd_setup(mut args: SetupArgs) -> Result<()> {
    let ui = CliUi::detect();
    ui.intro("mcpfs");

    let server_origin = validate_server_url(&args.server)?;
    let listener = LoopbackAuthListener::bind().await?;
    let mut input = SetupInput::open(ui);
    let email = input.resolve_email(args.email.take()).await?;

    let client = ApiClient::new(&server_origin, "", None)?;
    let auth_code = input.wait_for_code(ui, &client, listener, &email).await?;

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

    let session = build_setup_session(auth_res, server_origin, dev_name, args.mountpoint)?;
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
        account_url: None,
        user_id: Some(res.user_id.clone()),
        device_id: Some(res.device_id.clone()),
        device_name: Some(res.device_name.clone()),
        mount_point: Some(target_mount.to_string_lossy().to_string()),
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
            && existing.user_id == cfg.user_id
        {
            let sc = SocketClient::new(PathBuf::from(&existing.socket_path));
            if sc.refresh().await.is_ok() {
                return Ok(());
            }
        }
        let _ = stop_running_daemon_quiet(&existing).await;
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

fn open_url_in_browser(url: &str) {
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

fn mcp_auth_poll_interval() -> Duration {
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
    let poll_interval = mcp_auth_poll_interval();
    let deadline = tokio::time::sleep(timeout);
    tokio::pin!(deadline);

    loop {
        match client.mcp_auth_status(flow_id).await {
            Ok(status) => match status.flow_state {
                McpAuthFlowState::Ready => {
                    spinner.clear();
                    return Ok(());
                }
                McpAuthFlowState::Pending => {}
                McpAuthFlowState::Expired => {
                    spinner.stop_error("Sign-in timed out");
                    ui.outro_cancel(&format!(
                        "Run `mcpfs add {name} {mcp_url}` to try again"
                    ));
                    bail!(
                        "sign-in timed out for {name} — run `mcpfs add {name} {mcp_url}` to try again"
                    );
                }
                McpAuthFlowState::Failed => {
                    let detail = status.error_detail().unwrap_or("authorization failed");
                    spinner.stop_error(&format!("Sign-in failed: {detail}"));
                    ui.outro_cancel(&format!("{name} was not added"));
                    bail!("sign-in failed for {name}: {detail}");
                }
            },
            Err(err) => {
                if let Some(http_err) = err.downcast_ref::<ApiHttpError>()
                    && matches!(http_err.status, 400 | 401 | 403 | 404 | 410)
                {
                    spinner.stop_error("Sign-in expired");
                    ui.outro_cancel(&format!("{name} was not added"));
                    bail!(
                        "sign-in expired or failed for {name}: {}",
                        http_err.message
                    );
                }
                tracing::debug!("transient error polling auth status for {name}: {err:#}");
            }
        }

        tokio::select! {
            () = &mut deadline => {
                spinner.stop_error("Sign-in timed out");
                ui.outro_cancel(&format!("Run `mcpfs add {name} {mcp_url}` to try again"));
                bail!(
                    "sign-in timed out for {name} — run `mcpfs add {name} {mcp_url}` to try again"
                );
            }
            _ = tokio::signal::ctrl_c() => {
                spinner.cancel("Sign-in cancelled");
                ui.outro_cancel(&format!("{name} was not added"));
                bail!("sign-in cancelled — {name} was not added");
            }
            () = tokio::time::sleep(poll_interval) => {}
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
            open_url_in_browser(url);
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
            ui.warning(&format!("Local mount refresh failed: {err:#}"));
        }
    }
    ui.outro("Server ready");
    Ok(())
}

async fn print_server_added(ui: CliUi, name: &str, url: &str, has_headers: bool, no_sync: bool) {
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
                ui.warning(&format!("Local mount refresh failed: {err:#}"));
            }
        }
    }
    ui.outro("Done");
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CfAccessMethod {
    ServiceToken,
    CloudflaredLogin,
}

fn collect_cf_access_headers(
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
            server_url: &args.mcp_url,
            headers,
            sync_policy,
        };
        match client.add_server(req).await {
            Ok(r) => break r,
            Err(err) => {
                if let Some(http_err) = err.downcast_ref::<ApiHttpError>() {
                    if http_err.requires_cf_access() && !retried_cf_access {
                        retried_cf_access = true;
                        ui.warning("This server is protected by Cloudflare Access.");
                        let extra = collect_cf_access_headers(ui, &args.name, &args.mcp_url)?;
                        headers.extend(extra);
                        continue;
                    }
                    if http_err.needs_sign_in() {
                        let pending = PendingServerSignIn {
                            name: &args.name,
                            mcp_url: &args.mcp_url,
                            sign_in_url: http_err.sign_in_url.as_deref(),
                            flow_id: http_err.clean_flow_id(),
                            expires_in_seconds: None,
                        };
                        return handle_pending_server_sign_in(ui, client, cfg, pending).await;
                    }
                }
                ui.outro_cancel("Could not add server");
                return Err(err);
            }
        }
    };

    if res.needs_sign_in() {
        let pending = PendingServerSignIn {
            name: res
                .server
                .as_ref()
                .map(|s| s.name.as_str())
                .unwrap_or(&args.name),
            mcp_url: res
                .server
                .as_ref()
                .map(|s| s.url.as_str())
                .unwrap_or(&args.mcp_url),
            sign_in_url: res.clean_sign_in_url(),
            flow_id: res.clean_flow_id(),
            expires_in_seconds: res.expires_in_seconds,
        };
        return handle_pending_server_sign_in(ui, client, cfg, pending).await;
    }

    let (srv_name, srv_url, has_headers) = match &res.server {
        Some(srv) => (srv.name.as_str(), srv.url.as_str(), srv.has_headers),
        None => (args.name.as_str(), args.mcp_url.as_str(), !headers.is_empty()),
    };
    print_server_added(ui, srv_name, srv_url, has_headers, args.no_sync).await;
    Ok(())
}

async fn cmd_add(args: AddCmdArgs) -> Result<()> {
    validate_name(ResourceKind::Server, &args.name)?;
    let ui = CliUi::detect();
    ui.intro("mcpfs add");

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
        let extra = collect_cf_access_headers(ui, &args.name, &args.mcp_url)?;
        headers.extend(extra);
    }

    let cfg = load_config()?;
    let client = ApiClient::from_config(&cfg, default_token_store())?;
    submit_add_server(ui, &client, &cfg, &args, &mut headers).await
}

async fn cmd_remove(name: &str) -> Result<()> {
    validate_name(ResourceKind::Server, name)?;
    let ui = CliUi::detect();
    let cfg = load_config()?;
    let client = ApiClient::from_config(&cfg, default_token_store())?;
    let _ = client.remove_server(name).await?;
    if let DaemonRefreshOutcome::Failed(err) = notify_daemon_refresh().await {
        ui.warning(&format!("Local mount refresh failed: {err:#}"));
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
        let tag = if srv.needs_sign_in() {
            " [sign-in required]"
        } else if srv.has_headers {
            " [auth]"
        } else {
            ""
        };
        println!("{:<16} {}{}", srv.name, srv.url, tag);
        if srv.needs_sign_in()
            && let Some(raw_url) = srv.clean_sign_in_url()
        {
            let resolved = resolve_server_url(ServerOrigin(&cfg.worker_url), raw_url);
            println!("  sign in: {resolved}");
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
    match notify_daemon_refresh().await {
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
            spinner.stop_error(&format!("Local mount refresh failed: {err:#}"));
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

async fn cmd_stop() -> Result<()> {
    let Ok(rec) = load_daemon_record() else {
        println!("Not mounted.");
        return Ok(());
    };
    stop_running_daemon_quiet(&rec).await?;
    println!("✓ Unmounted {}", rec.mount_point);
    Ok(())
}

async fn stop_running_daemon_quiet(rec: &DaemonRecord) -> Result<()> {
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
            println!("✓ Created workspace {}", ws.name);
            Ok(())
        }
        WorkspaceAction::Rm { name } => {
            validate_name(ResourceKind::Workspace, &name)?;
            let cfg = load_config()?;
            let client = ApiClient::from_config(&cfg, default_token_store())?;
            client.delete_workspace(&name).await?;
            if let DaemonRefreshOutcome::Failed(err) = notify_daemon_refresh().await {
                eprintln!("warning: local mount refresh failed: {err:#}");
            }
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

enum DaemonRefreshOutcome {
    NotRunning,
    Refreshed(String),
    Failed(anyhow::Error),
}

async fn notify_daemon_refresh() -> DaemonRefreshOutcome {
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
    lines[start..].join("\n")
}

fn which_in_path(bin: &str) -> bool {
    std::env::var_os("PATH")
        .map(|paths| std::env::split_paths(&paths).any(|dir| dir.join(bin).is_file()))
        .unwrap_or(false)
}
