use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use tokio::sync::{Notify, broadcast};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

use crate::client::ApiClient;
use crate::config::redact_url_credentials;

const EVENT_HUB_CAPACITY: usize = 256;
const WS_PING_INTERVAL: Duration = Duration::from_secs(30);
const WS_BACKOFF_MIN: Duration = Duration::from_secs(1);
const WS_BACKOFF_MAX: Duration = Duration::from_secs(30);

/// Local broadcast bus for real-time account and upstream webhook events.
#[derive(Debug, Clone)]
pub struct EventHub {
    tx: broadcast::Sender<String>,
}

impl Default for EventHub {
    fn default() -> Self {
        Self::new()
    }
}

impl EventHub {
    pub fn new() -> Self {
        let (tx, _) = broadcast::channel(EVENT_HUB_CAPACITY);
        Self { tx }
    }

    pub fn publish(&self, json_line: String) {
        let _ = self.tx.send(json_line);
    }

    pub fn subscribe(&self) -> broadcast::Receiver<String> {
        self.tx.subscribe()
    }
}

#[derive(Debug, Clone, Default)]
pub struct EventFilter {
    pub server: Option<String>,
    pub topic: Option<String>,
    pub event_type: Option<String>,
}

impl EventFilter {
    pub fn from_query(query: Option<&str>) -> Self {
        let mut filter = Self::default();
        let Some(raw) = query else {
            return filter;
        };
        for pair in raw.split('&') {
            let Some((k, v)) = pair.split_once('=') else {
                continue;
            };
            let Ok(val) = urlencoding::decode(v) else {
                continue;
            };
            let trimmed = val.trim();
            if trimmed.is_empty() {
                continue;
            }
            match k {
                "server" => filter.server = Some(trimmed.to_string()),
                "topic" => filter.topic = Some(trimmed.to_string()),
                "event" | "eventType" => filter.event_type = Some(trimmed.to_string()),
                _ => {}
            }
        }
        filter
    }

    pub fn matches_json_line(&self, line: &str) -> bool {
        if self.server.is_none() && self.topic.is_none() && self.event_type.is_none() {
            return true;
        }
        let Ok(val) = serde_json::from_str::<Value>(line) else {
            return false;
        };
        if let Some(expected_server) = &self.server
            && val.get("server").and_then(Value::as_str) != Some(expected_server.as_str())
        {
            return false;
        }
        if let Some(expected_topic) = &self.topic
            && val.get("topic").and_then(Value::as_str) != Some(expected_topic.as_str())
        {
            return false;
        }
        if let Some(expected_event) = &self.event_type {
            let ev_type = val
                .get("eventType")
                .and_then(Value::as_str)
                .or_else(|| val.get("type").and_then(Value::as_str));
            if ev_type != Some(expected_event.as_str()) {
                return false;
            }
        }
        true
    }
}

fn build_events_ws_url(worker_url: &str) -> String {
    let trimmed = worker_url.trim_end_matches('/');
    let ws_origin = if let Some(rest) = trimmed.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = trimmed.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        trimmed.to_string()
    };
    format!("{ws_origin}/api/events?topics=upstream,elicitations,servers,resources,workspaces")
}

fn should_forward_ws_frame(text: &str) -> bool {
    if text == "pong" || text.trim().is_empty() {
        return false;
    }
    let Ok(val) = serde_json::from_str::<Value>(text) else {
        return false;
    };
    !matches!(
        val.get("type").and_then(Value::as_str),
        Some("hello" | "pong" | "subscribed" | "error")
    )
}

async fn run_ws_session(
    api_client: &ApiClient,
    hub: &EventHub,
    stop: &Notify,
) -> anyhow::Result<()> {
    let ws_url = build_events_ws_url(api_client.worker_url());
    let mut req = ws_url.as_str().into_client_request()?;
    if let Some(tok) = api_client.current_device_token()? {
        let hdr = http::HeaderValue::from_str(&format!("Bearer {tok}"))?;
        req.headers_mut().insert(http::header::AUTHORIZATION, hdr);
    }
    let (ws_stream, _) = tokio_tungstenite::connect_async(req).await?;
    let (mut writer, mut reader) = ws_stream.split();
    let mut ping_ticker = tokio::time::interval(WS_PING_INTERVAL);
    ping_ticker.tick().await;

    loop {
        tokio::select! {
            () = stop.notified() => {
                let _ = writer.close().await;
                return Ok(());
            }
            _ = ping_ticker.tick() => {
                writer.send(Message::Text("ping".into())).await?;
            }
            next = reader.next() => {
                match next {
                    Some(Ok(Message::Text(text))) => {
                        let line = text.trim();
                        if should_forward_ws_frame(line) {
                            hub.publish(line.to_string());
                        }
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        writer.send(Message::Pong(payload)).await?;
                    }
                    Some(Ok(Message::Close(_))) | None => return Ok(()),
                    Some(Ok(_)) => {}
                    Some(Err(err)) => return Err(err.into()),
                }
            }
        }
    }
}

/// Maintains a single Hibernatable WebSocket connection to `<worker>/api/events`
/// and fans out incoming events to local subscribers on `mcpfsd.sock`.
pub fn spawn_ws_event_bridge(
    api_client: Arc<ApiClient>,
    hub: Arc<EventHub>,
    stop: Arc<Notify>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut backoff = WS_BACKOFF_MIN;
        loop {
            let started = std::time::Instant::now();
            match run_ws_session(&api_client, &hub, &stop).await {
                Ok(()) => {
                    if started.elapsed() >= Duration::from_secs(15) {
                        backoff = WS_BACKOFF_MIN;
                    }
                }
                Err(err) => {
                    tracing::warn!(
                        "events websocket disconnected: {}",
                        redact_url_credentials(&format!("{err:#}"))
                    );
                }
            }
            tokio::select! {
                () = stop.notified() => break,
                () = tokio::time::sleep(backoff) => {}
            }
            backoff = (backoff * 2).min(WS_BACKOFF_MAX);
        }
    })
}
