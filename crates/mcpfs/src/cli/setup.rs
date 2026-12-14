use std::fs;
use std::io::{self, IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, bail};

use super::daemon::{ensure_daemon_running, ensure_mountpoint_dir, install_launch_agent};
use super::migrate::maybe_offer_setup_migration;
use super::{SetupArgs, default_device_name, validate_server_url};
use mcpfs::auth_flow::{
    CallbackHandoff, LoopbackAuthListener, StdinLineReader, normalize_pasted_code,
    wait_for_auth_code,
};
use mcpfs::client::{
    ApiClient, ApiHttpError, AuthCodeCompletion, AuthCompleteResponse, AuthServerEntry,
    UsernameClaimCompletion,
};
use mcpfs::config::{
    CliConfig, ServerOrigin, configured_default_server, dashboard_url_for_config,
    default_account_url, default_mount_point, load_config, resolve_server_url, save_config,
};
use mcpfs::keychain::{
    MemoryTokenStore, SecretToken, TokenStore, default_token_store, token_account_for_config,
};
use mcpfs::ui::CliUi;

const BUNDLED_SKILL_MD: &str = include_str!("../../skills/mcpfs/SKILL.md");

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

pub(crate) async fn finalize_setup_mount(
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

pub(crate) async fn cmd_setup(mut args: SetupArgs) -> Result<()> {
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
pub(crate) enum SkillMode {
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

pub(crate) fn install_and_report_agent_skill(ui: CliUi) {
    match install_agent_skills() {
        Ok(installed) => {
            ui.success_list("Installed agent skill", &installed.relative_paths());
        }
        Err(err) => {
            tracing::warn!("install agent skill failed: {err:#}");
        }
    }
}

pub(crate) fn cmd_skill(mode: SkillMode) -> Result<()> {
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


