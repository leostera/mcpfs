use std::collections::BTreeMap;
use std::fmt;
use std::time::Duration;

use anyhow::Result;
use console::{Term, style};
use indicatif::{MultiProgress, ProgressBar, ProgressDrawTarget, ProgressStyle};

use super::daemon::{DaemonRefreshOutcome, notify_daemon_refresh};
use mcpfs::client::{
    ApiClient, ApiHttpError, SyncMode, SyncRecord, SyncServerFailure, SyncServerOutcome,
    SyncStreamEvent,
};
use mcpfs::config::{load_config, redact_url_credentials};
use mcpfs::keychain::default_token_store;

/// Returned when a command already rendered its error output and only needs a non-zero exit code.
#[derive(Debug)]
pub(crate) struct SilentExitError;

impl fmt::Display for SilentExitError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("sync failed")
    }
}

impl std::error::Error for SilentExitError {}

const SPINNER_TICK_MS: u64 = 80;
const SPINNER_CHARS: &str = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏ ";

fn spinner_style() -> ProgressStyle {
    ProgressStyle::with_template(" {spinner:.cyan} {msg}")
        .unwrap_or_else(|_| ProgressStyle::default_spinner())
        .tick_chars(SPINNER_CHARS)
}

fn short_sync_error(raw: &str, error_code: Option<&str>) -> String {
    // API-key profiles share the auth-required wire code with OAuth profiles.
    if error_code == Some("needs_sign_in") {
        return if raw.trim().eq_ignore_ascii_case("API key required") {
            "API key required".to_string()
        } else {
            "sign-in required".to_string()
        };
    }
    if error_code == Some("cloudflare_access_required") {
        return "protected by Cloudflare Access".to_string();
    }
    if error_code == Some("upstream_timeout") {
        return "timed out".to_string();
    }
    let cleaned = raw
        .trim()
        .strip_prefix("This MCP server is ")
        .unwrap_or(raw.trim());
    let first_line = cleaned.lines().next().unwrap_or(cleaned).trim();
    if first_line.chars().count() > 110 {
        let truncated: String = first_line.chars().take(109).collect();
        format!("{truncated}…")
    } else if first_line.is_empty() {
        "sync failed".to_string()
    } else {
        first_line.to_string()
    }
}

fn format_tool_delta(added: u64, removed: u64, colored: bool) -> String {
    let mut parts: Vec<String> = Vec::new();
    if added > 0 {
        let label = format!("+{added} new");
        parts.push(if colored {
            style(label).green().to_string()
        } else {
            label
        });
    }
    if removed > 0 {
        let label = format!("-{removed} removed");
        parts.push(if colored {
            style(label).yellow().to_string()
        } else {
            label
        });
    }
    if parts.is_empty() {
        String::new()
    } else {
        format!(" ({})", parts.join(", "))
    }
}

fn format_server_outcome_line(outcome: &SyncServerOutcome, name_width: usize, colored: bool) -> String {
    let padded_name = format!("{:<width$}", outcome.server, width = name_width);
    if outcome.status == "ok" {
        let tools = outcome.tools.unwrap_or(0);
        let noun = if tools == 1 { "tool" } else { "tools" };
        let delta = format_tool_delta(
            outcome.added.unwrap_or(0),
            outcome.removed.unwrap_or(0),
            colored,
        );
        if colored {
            format!(
                "{} {} {} {}{}",
                style("✓").green().bold(),
                style(padded_name).bold(),
                style("—").dim(),
                style(format!("{tools} {noun}")).dim(),
                delta,
            )
        } else {
            format!("✓ {padded_name} — {tools} {noun}{delta}")
        }
    } else {
        let reason = short_sync_error(
            outcome.error.as_deref().unwrap_or("sync failed"),
            outcome.error_code.as_deref(),
        );
        let is_auth = outcome.status == "needs_sign_in"
            || outcome.error_code.as_deref() == Some("needs_sign_in");
        if colored {
            let icon = if is_auth {
                style("✗").yellow().bold()
            } else {
                style("✗").red().bold()
            };
            format!(
                "{} {} {} {}",
                icon,
                style(padded_name).bold(),
                style("—").dim(),
                style(reason).dim(),
            )
        } else {
            format!("✗ {padded_name} — {reason}")
        }
    }
}

fn format_failure_hint(failure: &SyncServerFailure) -> Option<String> {
    let safe_url = redact_url_credentials(&failure.url);
    if failure
        .error
        .trim()
        .eq_ignore_ascii_case("API key required")
    {
        return Some(format!(
            "Set the API key for {} in MCP servers, then run mcpfs sync",
            failure.server
        ));
    }
    if failure.error_code.as_deref() == Some("cloudflare_access_required") {
        Some(format!(
            "mcpfs add {} {} --cf-access",
            failure.server, safe_url
        ))
    } else if failure.status.as_deref() == Some("needs_sign_in")
        || failure.error_code.as_deref() == Some("needs_sign_in")
    {
        Some(format!("mcpfs add {} {}", failure.server, safe_url))
    } else {
        None
    }
}

struct LiveSyncView {
    interactive: bool,
    multi: MultiProgress,
    connect_bar: Option<ProgressBar>,
    server_bars: BTreeMap<String, ProgressBar>,
    status_bar: Option<ProgressBar>,
    name_width: usize,
    saw_stream_events: bool,
    saw_rows: bool,
}

fn is_interactive_tty() -> bool {
    if std::env::var_os("NO_COLOR").is_some() {
        return false;
    }
    let term = Term::stderr();
    term.is_term() && term.features().is_attended()
}

impl LiveSyncView {
    fn new() -> Self {
        let interactive = is_interactive_tty();
        let multi = if interactive {
            MultiProgress::new()
        } else {
            MultiProgress::with_draw_target(ProgressDrawTarget::hidden())
        };
        let connect_bar = if interactive {
            let pb = multi.add(ProgressBar::new_spinner());
            pb.set_style(spinner_style());
            pb.set_message(style("Connecting...").dim().to_string());
            pb.enable_steady_tick(Duration::from_millis(SPINNER_TICK_MS));
            Some(pb)
        } else {
            None
        };
        Self {
            interactive,
            multi,
            connect_bar,
            server_bars: BTreeMap::new(),
            status_bar: None,
            name_width: 0,
            saw_stream_events: false,
            saw_rows: false,
        }
    }

    fn write_line(&self, line: &str) {
        if self.interactive {
            self.multi.suspend(|| {
                eprintln!("{line}");
            });
        } else {
            println!("{line}");
        }
    }

    fn clear_connect_bar(&mut self) {
        if let Some(pb) = self.connect_bar.take() {
            pb.finish_and_clear();
            self.multi.remove(&pb);
        }
    }

    fn handle_event(&mut self, event: SyncStreamEvent) {
        match event {
            SyncStreamEvent::Start { servers } => {
                self.saw_stream_events = true;
                self.clear_connect_bar();
                self.name_width = servers
                    .iter()
                    .map(|s| s.name.chars().count())
                    .max()
                    .unwrap_or(0);
                if self.interactive {
                    for srv in servers {
                        let pb = self.multi.add(ProgressBar::new_spinner());
                        pb.set_style(spinner_style());
                        pb.set_message(style(&srv.name).bold().to_string());
                        pb.enable_steady_tick(Duration::from_millis(SPINNER_TICK_MS));
                        self.server_bars.insert(srv.name, pb);
                    }
                }
            }
            SyncStreamEvent::Server { outcome } => {
                self.saw_stream_events = true;
                self.saw_rows = true;
                let width = self.name_width.max(outcome.server.chars().count());
                let line = format_server_outcome_line(&outcome, width, self.interactive);
                if let Some(pb) = self.server_bars.remove(&outcome.server) {
                    pb.finish_and_clear();
                    self.multi.remove(&pb);
                }
                self.write_line(&format!(" {line}"));
            }
            SyncStreamEvent::Projecting => {
                self.saw_stream_events = true;
                self.set_status_spinner("Updating tools...");
            }
            SyncStreamEvent::Done { .. } | SyncStreamEvent::Error { .. } => {}
        }
    }

    fn set_status_spinner(&mut self, msg: &str) {
        if !self.interactive {
            return;
        }
        if let Some(pb) = &self.status_bar {
            pb.set_message(style(msg).dim().to_string());
        } else {
            let pb = self.multi.add(ProgressBar::new_spinner());
            pb.set_style(spinner_style());
            pb.set_message(style(msg).dim().to_string());
            pb.enable_steady_tick(Duration::from_millis(SPINNER_TICK_MS));
            self.status_bar = Some(pb);
        }
    }

    fn finish_status_line(&mut self, line: String) {
        self.clear_all();
        if self.interactive {
            let _ = self.multi.clear();
        }
        if self.saw_rows {
            self.write_line("");
        }
        self.write_line(&format!(" {line}"));
    }

    fn clear_all(&mut self) {
        self.clear_connect_bar();
        for (_, pb) in std::mem::take(&mut self.server_bars) {
            pb.finish_and_clear();
            self.multi.remove(&pb);
        }
        if let Some(pb) = self.status_bar.take() {
            pb.finish_and_clear();
            self.multi.remove(&pb);
        }
    }

    fn print_fallback_rows(&mut self, res: &SyncRecord) {
        if self.saw_stream_events {
            return;
        }
        self.clear_connect_bar();
        let outcomes: Vec<SyncServerOutcome> = if !res.servers.is_empty() {
            res.servers.clone()
        } else {
            res.failed_servers
                .iter()
                .map(|f| SyncServerOutcome {
                    server: f.server.clone(),
                    url: f.url.clone(),
                    status: f.status.clone().unwrap_or_else(|| "error".to_string()),
                    tools: None,
                    added: None,
                    removed: None,
                    error: Some(f.error.clone()),
                    error_code: f.error_code.clone(),
                    duration_ms: None,
                })
                .collect()
        };
        if outcomes.is_empty() {
            return;
        }
        let width = outcomes
            .iter()
            .map(|o| o.server.chars().count())
            .max()
            .unwrap_or(0);
        for outcome in &outcomes {
            self.saw_rows = true;
            let line = format_server_outcome_line(outcome, width, self.interactive);
            self.write_line(&format!(" {line}"));
        }
    }

    fn print_failure_hints(&self, failed_servers: &[SyncServerFailure], colored: bool) {
        let hints: Vec<(&str, String)> = failed_servers
            .iter()
            .filter_map(|f| format_failure_hint(f).map(|cmd| (f.server.as_str(), cmd)))
            .collect();
        if hints.is_empty() {
            return;
        }
        let width = hints
            .iter()
            .map(|(name, _)| name.chars().count())
            .max()
            .unwrap_or(0);
        self.write_line("");
        for (name, cmd) in hints {
            let padded = format!("{name:<width$}");
            if colored {
                self.write_line(&format!("   {}  {}", style(padded).dim(), style(cmd).cyan()));
            } else {
                self.write_line(&format!("   {padded}  {cmd}"));
            }
        }
    }
}

fn summarize_ok_counts(res: &SyncRecord, colored: bool) -> Option<String> {
    if res.servers.is_empty() {
        return None;
    }
    let ok_servers = res.servers.iter().filter(|s| s.status == "ok").count();
    let total_tools: u64 = res
        .servers
        .iter()
        .filter(|s| s.status == "ok")
        .filter_map(|s| s.tools)
        .sum();
    let total_added: u64 = res
        .servers
        .iter()
        .filter(|s| s.status == "ok")
        .filter_map(|s| s.added)
        .sum();
    let total_removed: u64 = res
        .servers
        .iter()
        .filter(|s| s.status == "ok")
        .filter_map(|s| s.removed)
        .sum();
    let srv_noun = if ok_servers == 1 { "server" } else { "servers" };
    let tool_noun = if total_tools == 1 { "tool" } else { "tools" };
    let delta = format_tool_delta(total_added, total_removed, colored);
    Some(format!(
        "{ok_servers} {srv_noun}, {total_tools} {tool_noun}{delta}"
    ))
}

#[cfg(test)]
mod tests {
    use super::{format_failure_hint, short_sync_error};
    use mcpfs::client::SyncServerFailure;

    #[test]
    fn api_key_recovery_does_not_recommend_keyless_add_or_oauth() {
        let failure = SyncServerFailure {
            server: "research".into(),
            url: "https://mcp.linkup.so/mcp".into(),
            error: "API key required".into(),
            error_code: Some("needs_sign_in".into()),
            status: Some("needs_sign_in".into()),
        };
        assert_eq!(
            short_sync_error(&failure.error, failure.error_code.as_deref()),
            "API key required"
        );
        assert_eq!(
            format_failure_hint(&failure).as_deref(),
            Some("Set the API key for research in MCP servers, then run mcpfs sync")
        );
    }

    #[test]
    fn oauth_recovery_retains_the_existing_sign_in_hint() {
        let failure = SyncServerFailure {
            server: "tasks".into(),
            url: "https://mcp.linear.app/mcp".into(),
            error: "OAuth grant missing".into(),
            error_code: Some("needs_sign_in".into()),
            status: Some("needs_sign_in".into()),
        };
        assert_eq!(
            short_sync_error(&failure.error, failure.error_code.as_deref()),
            "sign-in required"
        );
        assert_eq!(
            format_failure_hint(&failure).as_deref(),
            Some("mcpfs add tasks https://mcp.linear.app/mcp")
        );
    }
}

pub async fn cmd_sync(async_mode: bool) -> Result<()> {
    let cfg = load_config()?;
    let client = ApiClient::from_config(&cfg, default_token_store())?;
    let colored = is_interactive_tty();

    if async_mode {
        let res = client.sync(SyncMode::Background).await?;
        if let Some(op_id) = &res.operation_id
            && !op_id.is_empty()
        {
            if colored {
                println!(" {} Sync started in the background.", style("✓").green().bold());
            } else {
                println!(" ✓ Sync started in the background.");
            }
            return Ok(());
        }
    }

    let mut view = LiveSyncView::new();
    let sync_res = client.sync_stream(|ev| view.handle_event(ev)).await;
    let res = match sync_res {
        Ok(r) => r,
        Err(err) => {
            view.clear_all();
            if let Some(http_err) = err.downcast_ref::<ApiHttpError>()
                && http_err.needs_sign_in()
            {
                let url = http_err
                    .sign_in_url
                    .as_deref()
                    .map(|u| format!("{}{}", cfg.worker_url.trim_end_matches('/'), u))
                    .unwrap_or_else(|| cfg.worker_url.clone());
                eprintln!("Sign-in required: {url}");
                return Ok(());
            }
            return Err(err);
        }
    };

    view.print_fallback_rows(&res);
    view.set_status_spinner("Refreshing local mount...");
    let refresh = notify_daemon_refresh().await;
    let changed = res.changed.unwrap_or(false);

    if !res.failed_servers.is_empty() {
        let n = res.failed_servers.len();
        let total = res.servers.len().max(n);
        let ok_count = total.saturating_sub(n);
        let msg = match &refresh {
            DaemonRefreshOutcome::Refreshed(mp) => {
                format!("Synced {ok_count}/{total} servers in {mp} — {n} failed")
            }
            DaemonRefreshOutcome::NotRunning => {
                format!("Synced {ok_count}/{total} servers — {n} failed")
            }
            DaemonRefreshOutcome::Failed(err) => {
                let safe = redact_url_credentials(&format!("{err:#}"));
                format!("Local mount refresh failed ({safe}); {n} server(s) failed")
            }
        };
        let line = if colored {
            format!("{} {}", style("▲").yellow().bold(), style(msg).yellow())
        } else {
            format!("▲ {msg}")
        };
        view.finish_status_line(line);
        view.print_failure_hints(&res.failed_servers, colored);
        return Err(SilentExitError.into());
    }

    match refresh {
        DaemonRefreshOutcome::Refreshed(mp) => {
            let detail = summarize_ok_counts(&res, colored).unwrap_or_else(|| {
                if changed {
                    "tools updated".to_string()
                } else {
                    "already up to date".to_string()
                }
            });
            let status_suffix = if changed && res.servers.is_empty() {
                String::new()
            } else if changed {
                " · updated".to_string()
            } else {
                " · already up to date".to_string()
            };
            let line = if colored {
                format!(
                    "{} {} {} {}{}",
                    style("✓").green().bold(),
                    style(format!("Synced {mp}")).bold(),
                    style("—").dim(),
                    detail,
                    style(status_suffix).dim(),
                )
            } else {
                format!("✓ Synced {mp} — {detail}{status_suffix}")
            };
            view.finish_status_line(line);
            Ok(())
        }
        DaemonRefreshOutcome::NotRunning => {
            let detail = summarize_ok_counts(&res, colored).unwrap_or_else(|| {
                if changed {
                    "tools updated".to_string()
                } else {
                    "already up to date".to_string()
                }
            });
            let status_suffix = if res.servers.is_empty() {
                String::new()
            } else if changed {
                " · updated".to_string()
            } else {
                " · already up to date".to_string()
            };
            let line = if colored {
                format!(
                    "{} {} {}{}",
                    style("✓").green().bold(),
                    detail,
                    style(status_suffix).dim(),
                    ""
                )
            } else {
                format!("✓ {detail}{status_suffix}")
            };
            view.finish_status_line(line);
            Ok(())
        }
        DaemonRefreshOutcome::Failed(err) => {
            let safe = redact_url_credentials(&format!("{err:#}"));
            let line = if colored {
                format!(
                    "{} {}",
                    style("✗").red().bold(),
                    style(format!("Local mount refresh failed: {safe}")).red()
                )
            } else {
                format!("✗ Local mount refresh failed: {safe}")
            };
            view.finish_status_line(line);
            Err(err)
        }
    }
}
