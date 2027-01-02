use std::io::{self, Write};
use std::process::{Command, Stdio};

use anyhow::{Context, Result};
use clap::Subcommand;
use console::style;
use serde_json::Value;

use mcpfs::client::{ApiClient, ElicitationAction, ElicitationMode};
use mcpfs::config::{default_socket_path, load_config};
use mcpfs::keychain::default_token_store;
use mcpfs::socket::SocketClient;

#[derive(Subcommand)]
pub(crate) enum EventsAction {
    /// Stream real-time account & upstream webhook events from mcpfsd
    Watch {
        /// Filter by MCP server name (e.g. clankmail)
        #[arg(long)]
        server: Option<String>,
        /// Filter by topic (e.g. upstream, servers, resources, workspaces)
        #[arg(long)]
        topic: Option<String>,
        /// Filter by event type (e.g. mail.received)
        #[arg(long)]
        event: Option<String>,
        /// Shell command to invoke on each matching event (event JSON on stdin + MCPFS_EVENT_* env)
        #[arg(long)]
        exec: Option<String>,
        /// Exit cleanly after receiving the first matching event
        #[arg(long)]
        once: bool,
    },
    /// One-step event & webhook setup for a connected app/server
    Setup {
        /// Connected MCP server or connector name (e.g. github, clankmail)
        server: String,
        /// Setup mode: auto (default), sep3415, or webhook
        #[arg(long, default_value = "auto")]
        mode: String,
        /// Optional resource URI associated with a generated webhook
        #[arg(long)]
        uri: Option<String>,
        /// Optional HTTPS callback URL to also register as an outbound event subscription
        #[arg(long)]
        callback_url: Option<String>,
        /// Always generate a new webhook even if one already exists
        #[arg(long)]
        new_webhook: bool,
        /// Print machine-readable JSON (includes any one-time signing secret)
        #[arg(long)]
        json: bool,
    },
    /// Show event & webhook configuration status for a connected app/server
    Status {
        /// Connected MCP server or connector name
        server: String,
        /// Print machine-readable JSON
        #[arg(long)]
        json: bool,
    },
    /// Send a test event for a connected app/server through the live MCP event pipeline
    Test {
        /// Connected MCP server or connector name
        server: String,
        /// Print machine-readable JSON
        #[arg(long)]
        json: bool,
    },
    /// Manage signed upstream webhook ingress endpoints
    Webhooks {
        #[command(subcommand)]
        action: WebhooksAction,
    },
    /// List and answer pending upstream MCP elicitations
    Elicitations {
        #[command(subcommand)]
        action: ElicitationsAction,
    },
}

#[derive(Subcommand)]
pub(crate) enum ElicitationsAction {
    /// List currently pending upstream elicitations
    #[command(alias = "list")]
    Ls {
        /// Print machine-readable JSON
        #[arg(long)]
        json: bool,
    },
    /// Respond to a pending upstream elicitation
    Respond {
        /// Elicitation id (e.g. elicit_...)
        id: String,
        /// Action: accept, decline, or cancel
        #[arg(long, default_value = "accept")]
        action: String,
        /// Optional JSON object for form content (e.g. '{"ok":true}')
        #[arg(long)]
        content: Option<String>,
    },
}

#[derive(Subcommand)]
pub(crate) enum WebhooksAction {
    /// List registered upstream webhook endpoints
    #[command(alias = "list")]
    Ls,
    /// Create a new signed upstream webhook endpoint for an MCP server
    Create {
        /// MCP server name (e.g. clankmail)
        server: String,
        /// Optional resource URI associated with the webhook
        #[arg(long)]
        uri: Option<String>,
        /// Print machine-readable JSON (includes one-time webhookSecret)
        #[arg(long)]
        json: bool,
    },
    /// Delete a registered webhook endpoint
    #[command(alias = "delete")]
    Rm { id: String },
    /// Rotate (or set) the signing secret for an existing webhook without changing its URL
    RotateSecret {
        /// Webhook id (e.g. wh_...)
        id: String,
        /// Use this secret instead of generating a new random one
        #[arg(long)]
        secret: Option<String>,
        /// Print machine-readable JSON (includes the new one-time webhookSecret)
        #[arg(long)]
        json: bool,
    },
}

fn build_watch_query(
    server: Option<&str>,
    topic: Option<&str>,
    event: Option<&str>,
) -> String {
    let mut parts = Vec::new();
    if let Some(s) = server {
        parts.push(format!("server={}", urlencoding::encode(s)));
    }
    if let Some(t) = topic {
        parts.push(format!("topic={}", urlencoding::encode(t)));
    }
    if let Some(e) = event {
        parts.push(format!("event={}", urlencoding::encode(e)));
    }
    parts.join("&")
}

fn run_exec_hook(cmd: &str, line: &str) -> Result<()> {
    let parsed = serde_json::from_str::<Value>(line).ok();
    let str_field = |key: &str| {
        parsed
            .as_ref()
            .and_then(|v| v.get(key))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };
    let mut child = Command::new("sh")
        .arg("-c")
        .arg(cmd)
        .env("MCPFS_EVENT_JSON", line)
        .env("MCPFS_EVENT_SERVER", str_field("server"))
        .env("MCPFS_EVENT_TOPIC", str_field("topic"))
        .env("MCPFS_EVENT_TYPE", str_field("eventType"))
        .env("MCPFS_EVENT_URI", str_field("uri"))
        .stdin(Stdio::piped())
        .spawn()
        .with_context(|| format!("spawn --exec hook {cmd:?}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(line.as_bytes());
        let _ = stdin.write_all(b"\n");
    }
    let status = child.wait().context("wait for --exec hook")?;
    if !status.success() {
        tracing::warn!("--exec hook exited with status {status}");
    }
    Ok(())
}

async fn cmd_webhooks(action: WebhooksAction) -> Result<()> {
    let cfg = load_config()?;
    let client = ApiClient::from_config(&cfg, default_token_store())?;
    match action {
        WebhooksAction::Ls => {
            let res = client.list_webhooks().await?;
            if res.webhooks.is_empty() {
                println!(
                    "No webhooks registered. Create one with `mcpfs events webhooks create <server>`."
                );
                return Ok(());
            }
            for wh in res.webhooks {
                println!(
                    "{}  {}  {}",
                    style(&wh.id).cyan(),
                    style(&wh.server).bold(),
                    style(&wh.webhook_url).dim()
                );
            }
            Ok(())
        }
        WebhooksAction::Create { server, uri, json } => {
            let created = client.create_webhook(&server, uri.as_deref()).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&created)?);
            } else {
                println!(
                    "{} Created webhook {}",
                    style("✓").green().bold(),
                    style(&created.id).cyan()
                );
                println!("  {}    {}", style("url:").dim(), created.webhook_url);
                println!("  {} {}", style("secret:").dim(), created.webhook_secret);
            }
            Ok(())
        }
        WebhooksAction::Rm { id } => {
            client.delete_webhook(&id).await?;
            println!(
                "{} Removed webhook {}",
                style("✓").green().bold(),
                style(&id).cyan()
            );
            Ok(())
        }
        WebhooksAction::RotateSecret { id, secret, json } => {
            let rotated = client.rotate_webhook_secret(&id, secret.as_deref()).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&rotated)?);
            } else {
                println!(
                    "{} Rotated secret for webhook {}",
                    style("✓").green().bold(),
                    style(&rotated.webhook.id).cyan()
                );
                println!("  {}    {}", style("url:").dim(), rotated.webhook.webhook_url);
                println!("  {} {}", style("secret:").dim(), rotated.webhook_secret);
            }
            Ok(())
        }
    }
}

async fn cmd_elicitations(action: ElicitationsAction) -> Result<()> {
    let cfg = load_config()?;
    let client = ApiClient::from_config(&cfg, default_token_store())?;
    match action {
        ElicitationsAction::Ls { json } => {
            let res = client.list_elicitations().await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&res)?);
                return Ok(());
            }
            if res.elicitations.is_empty() {
                println!("No pending elicitations.");
                return Ok(());
            }
            for item in res.elicitations {
                let mode_label = match item.mode {
                    ElicitationMode::Form => "form",
                    ElicitationMode::Url => "url",
                };
                println!(
                    "{}  {}.{} [{}]  {}",
                    style(&item.id).cyan(),
                    style(&item.server).bold(),
                    item.tool,
                    mode_label,
                    item.message
                );
            }
            Ok(())
        }
        ElicitationsAction::Respond {
            id,
            action,
            content,
        } => {
            let parsed_action = match action.trim().to_ascii_lowercase().as_str() {
                "accept" => ElicitationAction::Accept,
                "decline" => ElicitationAction::Decline,
                "cancel" => ElicitationAction::Cancel,
                other => anyhow::bail!("invalid --action {other:?}; expected accept, decline, or cancel"),
            };
            let parsed_content = match content {
                Some(raw) => Some(
                    serde_json::from_str::<Value>(&raw)
                        .with_context(|| format!("parse --content JSON {raw:?}"))?,
                ),
                None => None,
            };
            let res = client
                .respond_elicitation(&id, parsed_action, parsed_content)
                .await?;
            println!(
                "{} Answered elicitation {} ({})",
                style("✓").green().bold(),
                style(&res.id).cyan(),
                res.action
            );
            Ok(())
        }
    }
}

pub(crate) async fn cmd_events(action: EventsAction) -> Result<()> {
    match action {
        EventsAction::Watch {
            server,
            topic,
            event,
            exec,
            once,
        } => {
            let socket_path = default_socket_path()?;
            let client = SocketClient::new(socket_path);
            let query = build_watch_query(server.as_deref(), topic.as_deref(), event.as_deref());
            client
                .watch_events(&query, |line| {
                    let mut out = io::stdout().lock();
                    writeln!(out, "{line}")?;
                    out.flush()?;
                    if let Some(cmd) = exec.as_deref() {
                        run_exec_hook(cmd, line)?;
                    }
                    Ok(!once)
                })
                .await
        }
        EventsAction::Setup {
            server,
            mode,
            uri,
            callback_url,
            new_webhook,
            json,
        } => {
            let cfg = load_config()?;
            let client = ApiClient::from_config(&cfg, default_token_store())?;
            let res = client
                .setup_server_events(
                    &server,
                    Some(&mode),
                    uri.as_deref(),
                    callback_url.as_deref(),
                    new_webhook,
                )
                .await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&res)?);
                return Ok(());
            }
            println!(
                "{} Configured events for {} ({})",
                style("✓").green().bold(),
                style(&res.server).bold(),
                style(&res.mode).cyan()
            );
            for sub in &res.upstream_subscriptions {
                println!(
                    "  {} {} [{}] {}",
                    style("mcp:").dim(),
                    sub.event_name,
                    sub.status,
                    style(&sub.callback_url).dim()
                );
            }
            if let Some(wh) = &res.webhook {
                println!("  {} {}", style("url:").dim(), wh.webhook_url);
                println!(
                    "  {} {} ({})",
                    style("header:").dim(),
                    res.webhook_hint.signature_header,
                    res.webhook_hint.signature_format
                );
            }
            if let Some(secret) = &res.webhook_secret {
                println!(
                    "  {} {} {}",
                    style("secret:").dim(),
                    secret,
                    style("(shown once)").yellow()
                );
            }
            if let Some(sub) = &res.event_subscription {
                println!(
                    "  {} {} -> {}",
                    style("forward:").dim(),
                    sub.id,
                    sub.callback_url
                );
                if let Some(secret) = &sub.secret {
                    println!(
                        "  {} {} {}",
                        style("forward secret:").dim(),
                        secret,
                        style("(shown once)").yellow()
                    );
                }
            }
            println!(
                "  {} {}",
                style("watch:").dim(),
                res.mcp_subscribe.cli_watch_command
            );
            Ok(())
        }
        EventsAction::Status { server, json } => {
            let cfg = load_config()?;
            let client = ApiClient::from_config(&cfg, default_token_store())?;
            let res = client.get_server_events(&server).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&res)?);
                return Ok(());
            }
            println!(
                "{} [{}] mode={} upstream={} webhooks={} outbound={} recent={}",
                style(&res.server).bold(),
                res.server_status,
                style(&res.mode).cyan(),
                res.upstream_subscriptions.len(),
                res.webhooks.len(),
                res.event_subscriptions.len(),
                res.recent_events.len()
            );
            for wh in &res.webhooks {
                println!("  {} {}", style("webhook:").dim(), wh.webhook_url);
            }
            for sub in &res.upstream_subscriptions {
                println!(
                    "  {} {} [{}]",
                    style("upstream:").dim(),
                    sub.event_name,
                    sub.status
                );
            }
            Ok(())
        }
        EventsAction::Test { server, json } => {
            let cfg = load_config()?;
            let client = ApiClient::from_config(&cfg, default_token_store())?;
            let res = client.test_server_events(&server).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&res)?);
                return Ok(());
            }
            println!(
                "{} Sent test event #{} ({}) for {}",
                style("✓").green().bold(),
                res.seq,
                style(&res.event_type).cyan(),
                style(&res.server).bold()
            );
            Ok(())
        }
        EventsAction::Webhooks { action } => cmd_webhooks(action).await,
        EventsAction::Elicitations { action } => cmd_elicitations(action).await,
    }
}
