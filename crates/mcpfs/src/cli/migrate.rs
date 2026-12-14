use std::collections::BTreeMap;
use std::io::{self, IsTerminal};
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use clap::Args;

use super::daemon::{DaemonRefreshOutcome, notify_daemon_refresh};
use super::servers::collect_cf_access_headers;
use super::{mcp_auth_poll_interval, open_url_in_browser};
use mcpfs::auth_flow::{McpAuthPollConfig, McpAuthPollOutcome, poll_mcp_auth_status};
use mcpfs::client::{AddServerRequest, ApiClient, ApiHttpError, SyncMode, SyncPolicy};
use mcpfs::config::{
    CliConfig, ServerOrigin, home_dir, load_config, redact_url_credentials, resolve_server_url,
};
use mcpfs::keychain::default_token_store;
use mcpfs::migrate::{
    DiscoveredServer, DiscoveryReport, ExistingServer, discover_default, discover_from_file,
    format_candidate_rows,
};
use mcpfs::ui::CliUi;

#[derive(Args)]
pub(crate) struct MigrateArgs {
    /// Preview discovered MCP servers without adding or prompting
    #[arg(long)]
    pub dry_run: bool,
    /// Migrate all discovered remote servers without interactive selection
    #[arg(long, short = 'y')]
    pub yes: bool,
    /// Read MCP server entries from a specific config file instead of auto-discovering
    #[arg(long)]
    pub from: Option<PathBuf>,
}

#[derive(Default)]
pub(crate) struct MigrateBatchSummary {
    pub added: Vec<String>,
    pub pending_sign_in: Vec<String>,
    pub failed: Vec<String>,
    pub cancelled: bool,
}

pub(crate) fn is_interactive_tty(ui: CliUi) -> bool {
    ui.is_rich() && io::stdin().is_terminal()
}

fn discover_local_servers(
    from: Option<&Path>,
    existing: &[ExistingServer],
) -> Result<DiscoveryReport> {
    if let Some(path) = from {
        return discover_from_file(path, existing);
    }
    let home = home_dir()?;
    let cwd = std::env::current_dir().unwrap_or_else(|_| home.clone());
    Ok(discover_default(&home, &cwd, existing))
}

async fn fetch_existing_servers_best_effort() -> Vec<ExistingServer> {
    let Ok(cfg) = load_config() else {
        return Vec::new();
    };
    let Ok(client) = ApiClient::from_config(&cfg, default_token_store()) else {
        return Vec::new();
    };
    match client.list_servers().await {
        Ok(res) => res.servers.iter().map(ExistingServer::from).collect(),
        Err(_) => Vec::new(),
    }
}

fn print_candidate_table(ui: CliUi, heading: &str, candidates: &[DiscoveredServer]) {
    let rows = format_candidate_rows(candidates);
    if ui.is_rich() {
        ui.info(heading);
        for row in rows {
            ui.remark(&row);
        }
    } else {
        println!("{heading}");
        for row in rows {
            println!("  {row}");
        }
    }
}

fn print_report_summaries(ui: CliUi, report: &DiscoveryReport) {
    if let Some(summary) = report.already_connected_summary() {
        ui.remark(&summary);
    }
    if let Some(summary) = report.stdio_summary() {
        ui.remark(&summary);
    }
}

async fn run_migrate_dry_run(ui: CliUi, args: &MigrateArgs) -> Result<()> {
    let existing = fetch_existing_servers_best_effort().await;
    let report = discover_local_servers(args.from.as_deref(), &existing)?;

    if report.candidates.is_empty() {
        ui.info("No new remote MCP servers found to migrate.");
    } else {
        let noun = if report.candidates.len() == 1 {
            "server"
        } else {
            "servers"
        };
        let heading = format!(
            "Found {} remote MCP {noun} to migrate:",
            report.candidates.len()
        );
        print_candidate_table(ui, &heading, &report.candidates);
    }
    print_report_summaries(ui, &report);
    ui.outro("Dry run complete — no changes made");
    Ok(())
}

async fn prompt_select_candidates(
    candidates: &[DiscoveredServer],
    prompt_title: String,
    default_select_all: bool,
) -> Result<Option<Vec<DiscoveredServer>>> {
    let rows = format_candidate_rows(candidates);
    let count = candidates.len();
    let indices = tokio::task::spawn_blocking(move || {
        let mut ms = cliclack::multiselect(prompt_title).required(false);
        for (idx, row) in rows.into_iter().enumerate() {
            ms = ms.item(idx, row, "");
        }
        if default_select_all {
            ms = ms.initial_values((0..count).collect());
        }
        ms.interact()
    })
    .await
    .context("join migration prompt task")?;

    match indices {
        Ok(selected) => Ok(Some(
            selected
                .into_iter()
                .filter_map(|i| candidates.get(i).cloned())
                .collect(),
        )),
        Err(_) => Ok(None),
    }
}

enum SingleMigrationOutcome {
    Added,
    PendingSignIn,
    Failed(String),
    Cancelled,
}

async fn poll_migrated_server_auth(
    ui: CliUi,
    client: &ApiClient,
    server: &DiscoveredServer,
    flow_id: &str,
    timeout: Duration,
) -> SingleMigrationOutcome {
    let spinner = ui.spinner(&format!("Waiting for sign-in ({})...", server.alias));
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
            ui.success(&format!("Connected {} ({})", server.alias, server.host));
            SingleMigrationOutcome::Added
        }
        McpAuthPollOutcome::Expired | McpAuthPollOutcome::TimedOut => {
            spinner.stop_error(&format!("Sign-in timed out for {}", server.alias));
            SingleMigrationOutcome::Failed("sign-in timed out".to_string())
        }
        McpAuthPollOutcome::Failed(detail) => {
            spinner.stop_error(&format!("Sign-in failed for {}: {detail}", server.alias));
            SingleMigrationOutcome::Failed(detail)
        }
        McpAuthPollOutcome::TerminalHttp(msg) => {
            spinner.stop_error(&format!("Sign-in expired for {}", server.alias));
            SingleMigrationOutcome::Failed(msg)
        }
        McpAuthPollOutcome::Cancelled => {
            spinner.cancel("Sign-in cancelled");
            SingleMigrationOutcome::Cancelled
        }
    }
}

struct MigratedSignInChallenge<'a> {
    sign_in_url: Option<&'a str>,
    flow_id: Option<&'a str>,
    expires_in_seconds: Option<u64>,
}

async fn handle_migrated_server_sign_in(
    ui: CliUi,
    client: &ApiClient,
    cfg: &CliConfig,
    server: &DiscoveredServer,
    challenge: MigratedSignInChallenge<'_>,
) -> SingleMigrationOutcome {
    let resolved_url = challenge
        .sign_in_url
        .map(|raw| resolve_server_url(ServerOrigin(&cfg.worker_url), raw));
    match resolved_url.as_deref() {
        Some(url) => {
            ui.info(&format!("Sign in to connect {}: {url}", server.alias));
            open_url_in_browser(url);
        }
        None => {
            ui.info(&format!("Sign in required to connect {}.", server.alias));
        }
    }

    let Some(flow_id) = challenge.flow_id else {
        ui.remark("Finish signing in in your browser, then run `mcpfs sync`.");
        return SingleMigrationOutcome::PendingSignIn;
    };

    let timeout = Duration::from_secs(challenge.expires_in_seconds.unwrap_or(300));
    poll_migrated_server_auth(ui, client, server, flow_id, timeout).await
}

enum AddAttemptRecovery {
    RetryWithHeaders(BTreeMap<String, String>),
    Finish(SingleMigrationOutcome),
}

async fn recover_add_server_error(
    ui: CliUi,
    client: &ApiClient,
    cfg: &CliConfig,
    server: &DiscoveredServer,
    err: anyhow::Error,
    retried_cf_access: bool,
) -> AddAttemptRecovery {
    if let Some(http_err) = err.downcast_ref::<ApiHttpError>() {
        if http_err.requires_cf_access_for(&server.url) && !retried_cf_access {
            ui.warning(&format!(
                "{} is protected by Cloudflare Access.",
                server.alias
            ));
            return match collect_cf_access_headers(ui, &server.alias, &server.url) {
                Ok(extra) => AddAttemptRecovery::RetryWithHeaders(extra),
                Err(cf_err) => {
                    let safe = redact_url_credentials(&format!("{cf_err:#}"));
                    ui.warning(&format!("Skipping {}: {safe}", server.alias));
                    AddAttemptRecovery::Finish(SingleMigrationOutcome::Failed(safe))
                }
            };
        }
        if http_err.needs_sign_in() {
            let challenge = MigratedSignInChallenge {
                sign_in_url: http_err.sign_in_url.as_deref(),
                flow_id: http_err.clean_flow_id(),
                expires_in_seconds: None,
            };
            let outcome = handle_migrated_server_sign_in(ui, client, cfg, server, challenge).await;
            return AddAttemptRecovery::Finish(outcome);
        }
    }
    let safe = redact_url_credentials(&format!("{err:#}"));
    ui.warning(&format!("Could not add {}: {safe}", server.alias));
    AddAttemptRecovery::Finish(SingleMigrationOutcome::Failed(safe))
}

async fn migrate_one_server(
    ui: CliUi,
    client: &ApiClient,
    cfg: &CliConfig,
    server: &DiscoveredServer,
) -> SingleMigrationOutcome {
    // Always start with clean empty headers so stale plaintext secrets from old
    // mcp.json files are never copied blindly — re-authenticate cleanly instead.
    let mut headers = BTreeMap::new();
    let mut retried_cf_access = false;

    let res = loop {
        let req = AddServerRequest {
            name: &server.alias,
            server_url: &server.url,
            headers: &headers,
            sync_policy: SyncPolicy::SkipSync,
        };
        match client.add_server(req).await {
            Ok(r) => break r,
            Err(err) => {
                match recover_add_server_error(ui, client, cfg, server, err, retried_cf_access)
                    .await
                {
                    AddAttemptRecovery::RetryWithHeaders(extra) => {
                        retried_cf_access = true;
                        headers.extend(extra);
                    }
                    AddAttemptRecovery::Finish(outcome) => return outcome,
                }
            }
        }
    };

    if res.needs_sign_in() {
        let challenge = MigratedSignInChallenge {
            sign_in_url: res.clean_sign_in_url(),
            flow_id: res.clean_flow_id(),
            expires_in_seconds: res.expires_in_seconds,
        };
        return handle_migrated_server_sign_in(ui, client, cfg, server, challenge).await;
    }

    ui.success(&format!("Added {} ({})", server.alias, server.host));
    SingleMigrationOutcome::Added
}

async fn sync_after_migration(ui: CliUi, client: &ApiClient) {
    let spinner = ui.spinner("Syncing migrated servers...");
    match client.sync(SyncMode::Blocking).await {
        Ok(sync_rec) => {
            let refresh = notify_daemon_refresh().await;
            if !sync_rec.failed_servers.is_empty() {
                let n = sync_rec.failed_servers.len();
                spinner.stop_error(&format!(
                    "Synced healthy servers, but {n} server(s) failed."
                ));
                for f in &sync_rec.failed_servers {
                    ui.warning(&format!(
                        "{}: {}",
                        f.server,
                        redact_url_credentials(&f.error)
                    ));
                }
            } else {
                match refresh {
                    DaemonRefreshOutcome::Refreshed(mp) => {
                        spinner.stop_success(&format!("Synced {mp} — migrated tools ready."));
                    }
                    DaemonRefreshOutcome::NotRunning => {
                        spinner.stop_success("Synced migrated servers.");
                    }
                    DaemonRefreshOutcome::Failed(err) => {
                        let safe = redact_url_credentials(&format!("{err:#}"));
                        spinner.stop_error(&format!("Local mount refresh failed: {safe}"));
                    }
                }
            }
        }
        Err(err) => {
            let safe = redact_url_credentials(&format!("{err:#}"));
            spinner.stop_error(&format!("Sync failed: {safe}"));
            ui.remark("Run `mcpfs sync` to retry syncing your tools.");
        }
    }
}

pub(crate) async fn migrate_selected_servers(
    ui: CliUi,
    client: &ApiClient,
    cfg: &CliConfig,
    selected: &[DiscoveredServer],
) -> MigrateBatchSummary {
    let mut summary = MigrateBatchSummary::default();

    for server in selected {
        match migrate_one_server(ui, client, cfg, server).await {
            SingleMigrationOutcome::Added => summary.added.push(server.alias.clone()),
            SingleMigrationOutcome::PendingSignIn => {
                summary.pending_sign_in.push(server.alias.clone());
            }
            SingleMigrationOutcome::Failed(_reason) => {
                summary.failed.push(server.alias.clone());
            }
            SingleMigrationOutcome::Cancelled => {
                summary.cancelled = true;
                break;
            }
        }
    }

    if !summary.added.is_empty() {
        sync_after_migration(ui, client).await;
    }

    summary
}

pub(crate) async fn cmd_migrate(args: MigrateArgs) -> Result<()> {
    let ui = CliUi::detect();
    ui.intro("mcpfs migrate");

    if args.dry_run {
        return run_migrate_dry_run(ui, &args).await;
    }

    let cfg = load_config()?;
    let client = ApiClient::from_config(&cfg, default_token_store())?;
    let existing: Vec<ExistingServer> = client
        .list_servers()
        .await?
        .servers
        .iter()
        .map(ExistingServer::from)
        .collect();

    let report = discover_local_servers(args.from.as_deref(), &existing)?;
    print_report_summaries(ui, &report);

    if report.candidates.is_empty() {
        ui.info("No new remote MCP servers found to migrate.");
        ui.outro("Nothing to migrate");
        return Ok(());
    }

    let selected = if args.yes {
        report.candidates.clone()
    } else if is_interactive_tty(ui) {
        let prompt = "Select MCP servers to migrate & re-authenticate (Space to toggle, Enter to confirm)".to_string();
        match prompt_select_candidates(&report.candidates, prompt, true).await? {
            Some(chosen) if !chosen.is_empty() => chosen,
            Some(_) => {
                ui.outro("No servers selected");
                return Ok(());
            }
            None => {
                ui.outro_cancel("Migration cancelled");
                return Ok(());
            }
        }
    } else {
        let noun = if report.candidates.len() == 1 {
            "server"
        } else {
            "servers"
        };
        let heading = format!(
            "Found {} remote MCP {noun} to migrate:",
            report.candidates.len()
        );
        print_candidate_table(ui, &heading, &report.candidates);
        bail!(
            "run `mcpfs migrate --yes` to migrate non-interactively, or `mcpfs migrate --dry-run` to preview"
        );
    };

    let summary = migrate_selected_servers(ui, &client, &cfg, &selected).await;
    if summary.cancelled {
        ui.outro_cancel("Migration stopped");
        return Ok(());
    }
    if summary.added.is_empty() && summary.pending_sign_in.is_empty() && !summary.failed.is_empty()
    {
        ui.outro_cancel("No servers were migrated");
        bail!("failed to migrate selected MCP servers");
    }

    let outro_msg = match (summary.added.len(), summary.pending_sign_in.len()) {
        (0, p) => format!("Waiting for browser sign-in on {p} server(s)"),
        (1, 0) => "Migrated 1 server".to_string(),
        (n, 0) => format!("Migrated {n} servers"),
        (n, p) => format!("Migrated {n} server(s); {p} pending browser sign-in"),
    };
    ui.outro(&outro_msg);
    Ok(())
}

/// Interactive post-mount migration prompt during `mcpfs setup`.
/// Returns the names of any newly added servers.
pub(crate) async fn maybe_offer_setup_migration(
    ui: CliUi,
    cfg: &CliConfig,
    no_migrate: bool,
) -> Vec<String> {
    if no_migrate || !is_interactive_tty(ui) {
        return Vec::new();
    }

    let Ok(client) = ApiClient::from_config(cfg, default_token_store()) else {
        return Vec::new();
    };
    let existing: Vec<ExistingServer> = client
        .list_servers()
        .await
        .map(|r| r.servers.iter().map(ExistingServer::from).collect())
        .unwrap_or_default();

    let Ok(report) = discover_local_servers(None, &existing) else {
        return Vec::new();
    };
    if report.candidates.is_empty() {
        return Vec::new();
    }

    let noun = if report.candidates.len() == 1 {
        "server"
    } else {
        "servers"
    };
    ui.info(&format!(
        "Found {} remote MCP {noun} in your local editor configs.",
        report.candidates.len()
    ));
    if let Some(stdio_summary) = report.stdio_summary() {
        ui.remark(&stdio_summary);
    }

    let prompt = "Import & re-authenticate existing MCP servers? (Space to select, Enter to continue)".to_string();
    let Ok(Some(selected)) = prompt_select_candidates(&report.candidates, prompt, false).await
    else {
        return Vec::new();
    };
    if selected.is_empty() {
        return Vec::new();
    }

    let summary = migrate_selected_servers(ui, &client, cfg, &selected).await;
    summary.added
}
