use std::collections::BTreeMap;
use std::io::{self, IsTerminal};
use std::time::Duration;

use anyhow::{Result, bail};
use console::style;

use super::daemon::{DaemonRefreshOutcome, notify_daemon_refresh};
use super::{AddCmdArgs, mcp_auth_poll_interval, open_url_in_browser, which_in_path};
use mcpfs::auth_flow::{McpAuthPollConfig, McpAuthPollOutcome, poll_mcp_auth_status};
use mcpfs::client::{
    AddServerRequest, ApiClient, ApiHttpError, SyncPolicy, fetch_cloudflared_access_token,
    run_cloudflared_login,
};
use mcpfs::config::{
    CliConfig, ResourceKind, ServerOrigin, load_config, redact_url_credentials, resolve_server_url,
    validate_name,
};
use mcpfs::keychain::default_token_store;
use mcpfs::manual::{discover_local_tools, parse_local_target};
use mcpfs::secrets_input::{
    HeaderCollectionOptions, collect_cf_access_service_token_headers, collect_server_headers,
    default_op_read, has_cf_access_headers, mcp_origin_from_url, prompt_hidden_tty,
};
use mcpfs::ui::CliUi;

struct PendingServerSignIn<'a> {
    name: &'a str,
    mcp_url: &'a str,
    sign_in_url: Option<&'a str>,
    flow_id: Option<&'a str>,
    expires_in_seconds: Option<u64>,
    open_browser: bool,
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

pub(crate) async fn cmd_add(args: AddCmdArgs) -> Result<()> {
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

pub(crate) async fn cmd_remove(name: &str) -> Result<()> {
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

pub(crate) async fn cmd_list() -> Result<()> {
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


