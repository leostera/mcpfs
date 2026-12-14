use std::io::{self, Write};
use std::process::{Command, Stdio};

use anyhow::{Context, Result};
use clap::Subcommand;
use console::style;
use serde_json::Value;

use mcpfs::client::ApiClient;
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
    /// Manage signed upstream webhook ingress endpoints
    Webhooks {
        #[command(subcommand)]
        action: WebhooksAction,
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
        EventsAction::Webhooks { action } => cmd_webhooks(action).await,
    }
}
