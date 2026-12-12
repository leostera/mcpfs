use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::Request as HyperRequest;
use hyper_util::rt::TokioIo;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::process::Command;
use tokio::time::timeout;
use url::Url;

pub use crate::client::{LocalMcpTool, LocalMcpTransport};

const PROTOCOL_VERSION: &str = "2025-03-26";
const DISCOVERY_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_TOOL_PAGES: usize = 16;
const MAX_TOOLS: usize = 256;

pub fn parse_local_target(
    target: Option<&str>,
    command_tail: &[String],
    http_path: Option<&str>,
    cwd: Option<&str>,
) -> Result<LocalMcpTransport> {
    let clean_cwd = cwd
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let clean_http_path = match http_path.map(str::trim).filter(|s| !s.is_empty()) {
        Some(p) if !p.starts_with('/') => bail!("--http-path must start with '/'"),
        Some(p) => Some(p.to_string()),
        None => None,
    };

    if !command_tail.is_empty() {
        if target.is_some_and(|t| !t.trim().is_empty()) {
            bail!("provide either a URL/socket target OR `-- <command> [args...]`, not both");
        }
        let command = command_tail[0].trim();
        if command.is_empty() {
            bail!("local MCP command must not be empty");
        }
        return Ok(LocalMcpTransport::Stdio {
            command: command.to_string(),
            args: command_tail[1..].to_vec(),
            cwd: clean_cwd,
        });
    }

    let raw = target
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            anyhow!(
                "missing local target: pass a unix:// socket, loopback http:// URL, or `-- <command> [args...]`"
            )
        })?;

    if let Some(rest) = raw.strip_prefix("unix://") {
        let sock = rest.trim();
        if sock.is_empty() {
            bail!("unix:// socket path must not be empty");
        }
        return Ok(LocalMcpTransport::Unix {
            socket_path: sock.to_string(),
            http_path: clean_http_path,
        });
    }

    if raw.starts_with("http://") || raw.starts_with("https://") {
        let parsed = Url::parse(raw).with_context(|| format!("invalid local URL {raw:?}"))?;
        if !parsed.username().is_empty() || parsed.password().is_some() {
            bail!("local URL must not embed credentials");
        }
        let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
        let is_loopback = matches!(host.as_str(), "127.0.0.1" | "localhost" | "::1" | "[::1]");
        if !is_loopback {
            bail!(
                "local HTTP URL host {host:?} must be loopback (127.0.0.1, localhost, or ::1); omit --local for remote servers"
            );
        }
        return Ok(LocalMcpTransport::Http {
            url: parsed.to_string(),
        });
    }

    if raw.starts_with('/')
        || raw.starts_with("~/")
        || raw.starts_with("./")
        || raw.ends_with(".sock")
    {
        return Ok(LocalMcpTransport::Unix {
            socket_path: raw.to_string(),
            http_path: clean_http_path,
        });
    }

    Ok(LocalMcpTransport::Stdio {
        command: raw.to_string(),
        args: Vec::new(),
        cwd: clean_cwd,
    })
}

pub async fn discover_local_tools(transport: &LocalMcpTransport) -> Result<Vec<LocalMcpTool>> {
    timeout(DISCOVERY_TIMEOUT, async {
        match transport {
            LocalMcpTransport::Stdio { command, args, cwd } => {
                discover_stdio_tools(command, args, cwd.as_deref()).await
            }
            LocalMcpTransport::Unix {
                socket_path,
                http_path,
            } => discover_unix_tools(socket_path, http_path.as_deref().unwrap_or("/mcp")).await,
            LocalMcpTransport::Http { url } => discover_http_tools(url).await,
        }
    })
    .await
    .map_err(|_| {
        anyhow!(
            "timed out after {}s discovering tools from {}",
            DISCOVERY_TIMEOUT.as_secs(),
            transport.display_url()
        )
    })?
}

fn expand_home_path(raw: &str) -> PathBuf {
    if (raw == "~" || raw.starts_with("~/"))
        && let Ok(home) = std::env::var("HOME")
    {
        let suffix = raw.strip_prefix("~/").unwrap_or("");
        return PathBuf::from(home).join(suffix);
    }
    PathBuf::from(raw)
}

fn initialize_request(id: u64) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "initialize",
        "params": {
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": {
                "name": "mcpfs-cli",
                "version": env!("CARGO_PKG_VERSION"),
            },
        },
    })
}

fn initialized_notification() -> Value {
    json!({
        "jsonrpc": "2.0",
        "method": "notifications/initialized",
        "params": {},
    })
}

fn tools_list_request(id: u64, cursor: Option<&str>) -> Value {
    let params = match cursor {
        Some(c) => json!({ "cursor": c }),
        None => json!({}),
    };
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "tools/list",
        "params": params,
    })
}

fn parse_sse_or_json(content_type: &str, body: &str) -> Result<Value> {
    if !content_type.to_ascii_lowercase().contains("text/event-stream") {
        return serde_json::from_str(body.trim())
            .with_context(|| "parse JSON-RPC response from local MCP server");
    }
    let mut data_lines: Vec<&str> = Vec::new();
    let mut last_msg: Option<Value> = None;
    let flush = |lines: &mut Vec<&str>, out: &mut Option<Value>| -> Result<()> {
        if lines.is_empty() {
            return Ok(());
        }
        let payload = lines.join("\n");
        lines.clear();
        let trimmed = payload.trim();
        if trimmed.is_empty() || trimmed == "[DONE]" {
            return Ok(());
        }
        let val: Value = serde_json::from_str(trimmed)
            .with_context(|| "parse SSE JSON-RPC frame from local MCP server")?;
        if val.get("result").is_some() || val.get("error").is_some() {
            *out = Some(val);
        }
        Ok(())
    };
    for line in body.lines() {
        let clean = line.trim_end_matches('\r');
        if clean.is_empty() {
            flush(&mut data_lines, &mut last_msg)?;
        } else if let Some(rest) = clean.strip_prefix("data:") {
            data_lines.push(rest.trim_start());
        }
    }
    flush(&mut data_lines, &mut last_msg)?;
    last_msg.ok_or_else(|| anyhow!("local MCP SSE stream contained no JSON-RPC response"))
}

struct ToolsPage {
    tools: Vec<LocalMcpTool>,
    next_cursor: Option<String>,
}

struct UnixHttpResp {
    status: u16,
    content_type: String,
    session_id: Option<String>,
    body: String,
}

fn extract_tools_page(rpc: &Value) -> Result<ToolsPage> {
    if let Some(err) = rpc.get("error") {
        let msg = err
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("unknown JSON-RPC error");
        bail!("local MCP tools/list error: {msg}");
    }
    let result = rpc
        .get("result")
        .ok_or_else(|| anyhow!("local MCP tools/list response missing `result`"))?;
    let raw_tools = result
        .get("tools")
        .and_then(Value::as_array)
        .ok_or_else(|| anyhow!("local MCP tools/list response missing `result.tools` array"))?;
    let mut tools = Vec::with_capacity(raw_tools.len());
    for item in raw_tools {
        let Some(name) = item.get("name").and_then(Value::as_str).map(str::trim) else {
            continue;
        };
        if name.is_empty() {
            continue;
        }
        let description = item
            .get("description")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let input_schema = item
            .get("inputSchema")
            .filter(|v| v.is_object())
            .cloned()
            .unwrap_or_else(|| json!({ "type": "object", "properties": {} }));
        let output_schema = item.get("outputSchema").filter(|v| v.is_object()).cloned();
        tools.push(LocalMcpTool {
            name: name.to_string(),
            description,
            input_schema,
            output_schema,
        });
    }
    let next_cursor = result
        .get("nextCursor")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    Ok(ToolsPage { tools, next_cursor })
}

async fn send_stdio_line(stdin: &mut tokio::process::ChildStdin, payload: Value) -> Result<()> {
    let mut bytes = serde_json::to_vec(&payload)?;
    bytes.push(b'\n');
    stdin.write_all(&bytes).await?;
    stdin.flush().await?;
    Ok(())
}

async fn read_stdio_rpc_id(
    reader: &mut BufReader<tokio::process::ChildStdout>,
    want_id: u64,
) -> Result<Value> {
    let mut line = String::new();
    loop {
        line.clear();
        let n = reader.read_line(&mut line).await?;
        if n == 0 {
            bail!("local MCP process closed stdout before answering request id {want_id}");
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if val.get("id").and_then(Value::as_u64) == Some(want_id) {
            return Ok(val);
        }
    }
}

async fn discover_stdio_tools(
    command: &str,
    args: &[String],
    cwd: Option<&str>,
) -> Result<Vec<LocalMcpTool>> {
    let mut cmd = Command::new(command);
    cmd.args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(dir) = cwd {
        cmd.current_dir(expand_home_path(dir));
    }
    let mut child = cmd.spawn().with_context(|| {
        format!("failed to start local MCP command {command:?}; verify it is installed and in PATH")
    })?;

    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| anyhow!("failed to open stdin for {command:?}"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| anyhow!("failed to open stdout for {command:?}"))?;
    let mut reader = BufReader::new(stdout);

    send_stdio_line(&mut stdin, initialize_request(1)).await?;
    let init_resp = read_stdio_rpc_id(&mut reader, 1).await?;
    if let Some(err) = init_resp.get("error") {
        let msg = err
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("initialize failed");
        bail!("local MCP {command:?} initialize failed: {msg}");
    }

    send_stdio_line(&mut stdin, initialized_notification()).await?;

    let mut all_tools = Vec::new();
    let mut cursor: Option<String> = None;
    for page in 0..MAX_TOOL_PAGES {
        let req_id = (page as u64) + 2;
        send_stdio_line(&mut stdin, tools_list_request(req_id, cursor.as_deref())).await?;
        let resp = read_stdio_rpc_id(&mut reader, req_id).await?;
        let mut page_res = extract_tools_page(&resp)?;
        all_tools.append(&mut page_res.tools);
        if all_tools.len() >= MAX_TOOLS {
            all_tools.truncate(MAX_TOOLS);
            break;
        }
        match page_res.next_cursor {
            Some(c) => cursor = Some(c),
            None => break,
        }
    }

    drop(stdin);
    let _ = child.kill().await;
    Ok(all_tools)
}

async fn post_unix_mcp(
    socket_path: &std::path::Path,
    http_path: &str,
    payload: &Value,
    session_id: Option<&str>,
) -> Result<UnixHttpResp> {
    let stream = UnixStream::connect(socket_path).await.with_context(|| {
        format!(
            "connect to local MCP Unix socket {}",
            socket_path.display()
        )
    })?;
    let io = TokioIo::new(stream);
    let (mut sender, conn) = hyper::client::conn::http1::handshake(io)
        .await
        .context("HTTP/1.1 handshake over local MCP Unix socket")?;
    let conn_task = tokio::spawn(async move {
        let _ = conn.await;
    });

    let body_bytes = serde_json::to_vec(payload)?;
    let mut builder = HyperRequest::builder()
        .method("POST")
        .uri(http_path)
        .header("Host", "localhost")
        .header("Content-Type", "application/json")
        .header("Accept", "application/json, text/event-stream");
    if let Some(sid) = session_id {
        builder = builder.header("Mcp-Session-Id", sid);
    }
    let req = builder
        .body(Full::new(Bytes::from(body_bytes)))
        .context("build Unix HTTP request")?;
    let resp = sender
        .send_request(req)
        .await
        .context("send HTTP request over local MCP Unix socket")?;

    let status = resp.status().as_u16();
    let content_type = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let next_session = resp
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(ToOwned::to_owned);
    let collected = resp
        .into_body()
        .collect()
        .await
        .context("read local MCP Unix socket response body")?
        .to_bytes();
    conn_task.abort();
    let body = String::from_utf8_lossy(&collected).to_string();
    Ok(UnixHttpResp {
        status,
        content_type,
        session_id: next_session,
        body,
    })
}

async fn discover_unix_tools(socket_path: &str, http_path: &str) -> Result<Vec<LocalMcpTool>> {
    let resolved = expand_home_path(socket_path);
    let init = post_unix_mcp(&resolved, http_path, &initialize_request(1), None).await?;
    if !(200..300).contains(&init.status) {
        bail!(
            "local MCP socket {} initialize failed (HTTP {}): {}",
            resolved.display(),
            init.status,
            init.body.trim()
        );
    }
    let _ = post_unix_mcp(
        &resolved,
        http_path,
        &initialized_notification(),
        init.session_id.as_deref(),
    )
    .await;

    let mut all_tools = Vec::new();
    let mut cursor: Option<String> = None;
    for page in 0..MAX_TOOL_PAGES {
        let req_id = (page as u64) + 2;
        let resp = post_unix_mcp(
            &resolved,
            http_path,
            &tools_list_request(req_id, cursor.as_deref()),
            init.session_id.as_deref(),
        )
        .await?;
        if !(200..300).contains(&resp.status) {
            bail!(
                "local MCP socket {} tools/list failed (HTTP {}): {}",
                resolved.display(),
                resp.status,
                resp.body.trim()
            );
        }
        let rpc = parse_sse_or_json(&resp.content_type, &resp.body)?;
        let mut page_res = extract_tools_page(&rpc)?;
        all_tools.append(&mut page_res.tools);
        if all_tools.len() >= MAX_TOOLS {
            all_tools.truncate(MAX_TOOLS);
            break;
        }
        match page_res.next_cursor {
            Some(c) => cursor = Some(c),
            None => break,
        }
    }
    Ok(all_tools)
}

async fn discover_http_tools(url: &str) -> Result<Vec<LocalMcpTool>> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(DISCOVERY_TIMEOUT)
        .build()
        .context("build local HTTP client")?;

    let init_resp = client
        .post(url)
        .header("Accept", "application/json, text/event-stream")
        .json(&initialize_request(1))
        .send()
        .await
        .with_context(|| format!("connect to local MCP URL {url}"))?;
    let init_status = init_resp.status();
    let session_id = init_resp
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(ToOwned::to_owned);
    let init_body = init_resp.text().await.unwrap_or_default();
    if !init_status.is_success() {
        bail!(
            "local MCP {url} initialize failed (HTTP {}): {}",
            init_status.as_u16(),
            init_body.trim()
        );
    }

    let mut notify = client
        .post(url)
        .header("Accept", "application/json, text/event-stream")
        .json(&initialized_notification());
    if let Some(sid) = session_id.as_deref() {
        notify = notify.header("Mcp-Session-Id", sid);
    }
    let _ = notify.send().await;

    let mut all_tools = Vec::new();
    let mut cursor: Option<String> = None;
    for page in 0..MAX_TOOL_PAGES {
        let req_id = (page as u64) + 2;
        let mut req = client
            .post(url)
            .header("Accept", "application/json, text/event-stream")
            .json(&tools_list_request(req_id, cursor.as_deref()));
        if let Some(sid) = session_id.as_deref() {
            req = req.header("Mcp-Session-Id", sid);
        }
        let resp = req
            .send()
            .await
            .with_context(|| format!("call tools/list on local MCP {url}"))?;
        let st = resp.status();
        let ct = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        let text = resp.text().await.unwrap_or_default();
        if !st.is_success() {
            bail!(
                "local MCP {url} tools/list failed (HTTP {}): {}",
                st.as_u16(),
                text.trim()
            );
        }
        let rpc = parse_sse_or_json(&ct, &text)?;
        let mut page_res = extract_tools_page(&rpc)?;
        all_tools.append(&mut page_res.tools);
        if all_tools.len() >= MAX_TOOLS {
            all_tools.truncate(MAX_TOOLS);
            break;
        }
        match page_res.next_cursor {
            Some(c) => cursor = Some(c),
            None => break,
        }
    }
    Ok(all_tools)
}
