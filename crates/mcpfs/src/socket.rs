use std::fmt;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{Context, Result, bail};
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::oneshot;

use crate::client::{RpcForwarder, RpcRequest, RpcResponse};
use crate::config::{ResourceKind, validate_name};

use std::time::Duration;

const MAX_SOCKET_BODY_BYTES: usize = 4 * 1024 * 1024;
const MAX_SOCKET_HEADER_BYTES: usize = 16 * 1024;
const SOCKET_READ_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonStatus {
    pub ok: bool,
    pub pid: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    pub worker_url: String,
    pub mount_point: String,
    pub socket_path: String,
    #[serde(default)]
    pub servers_commit: String,
    #[serde(default)]
    pub skills_commit: String,
    #[serde(default)]
    pub workspaces: Vec<String>,
    #[serde(default)]
    pub last_refresh: String,
    pub started_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceStatus {
    pub name: String,
    pub dir: String,
    #[serde(default)]
    pub commit: String,
}

#[async_trait]
pub trait DaemonControl: Send + Sync {
    async fn status(&self) -> DaemonStatus;
    async fn refresh(&self) -> Result<DaemonStatus>;
    async fn ensure_workspace(&self, name: &str) -> Result<WorkspaceStatus>;
}

pub struct ControlSocketServer {
    socket_path: PathBuf,
    shutdown_tx: Option<oneshot::Sender<()>>,
}

impl fmt::Debug for ControlSocketServer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ControlSocketServer")
            .field("socket_path", &self.socket_path)
            .finish_non_exhaustive()
    }
}

impl ControlSocketServer {
    pub async fn start(
        socket_path: PathBuf,
        rpc: Arc<dyn RpcForwarder>,
        control: Arc<dyn DaemonControl>,
    ) -> Result<Self> {
        if let Some(parent) = socket_path.parent() {
            fs::create_dir_all(parent)
                .with_context(|| format!("create socket parent {}", parent.display()))?;
            let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
        }
        if socket_path.exists() {
            fs::remove_file(&socket_path)
                .with_context(|| format!("remove stale socket {}", socket_path.display()))?;
        }

        let listener = UnixListener::bind(&socket_path)
            .with_context(|| format!("bind unix socket {}", socket_path.display()))?;
        fs::set_permissions(&socket_path, fs::Permissions::from_mode(0o600))
            .with_context(|| format!("chmod 0600 {}", socket_path.display()))?;

        let (shutdown_tx, mut shutdown_rx) = oneshot::channel();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut shutdown_rx => break,
                    accepted = listener.accept() => {
                        let Ok((stream, _)) = accepted else {
                            continue;
                        };
                        let rpc = rpc.clone();
                        let control = control.clone();
                        tokio::spawn(async move {
                            if let Err(e) = handle_connection(stream, rpc, control).await {
                                tracing::debug!("unix socket connection error: {e}");
                            }
                        });
                    }
                }
            }
        });

        Ok(Self {
            socket_path,
            shutdown_tx: Some(shutdown_tx),
        })
    }

    pub fn path(&self) -> &Path {
        &self.socket_path
    }

    pub fn close(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        let _ = fs::remove_file(&self.socket_path);
    }
}

impl Drop for ControlSocketServer {
    fn drop(&mut self) {
        self.close();
    }
}

struct ParsedHttpRequest {
    method: String,
    path: String,
    body: Vec<u8>,
}

async fn read_http_request(stream: &mut UnixStream) -> Result<Option<ParsedHttpRequest>> {
    let mut reader = BufReader::new(stream);
    let mut request_line = String::new();
    let n = (&mut reader)
        .take(MAX_SOCKET_HEADER_BYTES as u64)
        .read_line(&mut request_line)
        .await?;
    if n == 0 {
        return Ok(None);
    }
    if n >= MAX_SOCKET_HEADER_BYTES && !request_line.ends_with('\n') {
        bail!("HTTP request line exceeds limit");
    }
    let parts: Vec<&str> = request_line.split_whitespace().collect();
    if parts.len() < 2 {
        bail!("malformed HTTP request line");
    }
    let method = parts[0].to_string();
    let raw_target = parts[1];
    let path = raw_target
        .split('?')
        .next()
        .unwrap_or(raw_target)
        .to_string();

    let mut content_length: Option<usize> = None;
    let mut chunked = false;
    let mut total_header_bytes = n;
    loop {
        let remaining = MAX_SOCKET_HEADER_BYTES.saturating_sub(total_header_bytes);
        if remaining == 0 {
            bail!("HTTP headers exceed limit");
        }
        let mut line = String::new();
        let read = (&mut reader)
            .take(remaining as u64)
            .read_line(&mut line)
            .await?;
        total_header_bytes += read;
        if read == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        if !line.ends_with('\n') {
            bail!("HTTP headers exceed limit");
        }
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim();
            if key == "content-length" {
                let parsed = val
                    .parse::<usize>()
                    .map_err(|_| anyhow::anyhow!("invalid Content-Length header"))?;
                if content_length.is_some() {
                    bail!("duplicate Content-Length header");
                }
                content_length = Some(parsed);
            } else if key == "transfer-encoding" && val.to_ascii_lowercase().contains("chunked") {
                chunked = true;
            }
        }
    }

    if chunked && content_length.is_some() {
        bail!("conflicting Transfer-Encoding and Content-Length headers");
    }

    let body = if chunked {
        read_chunked_body(&mut reader).await?
    } else if let Some(len) = content_length
        && len > 0
    {
        if len > MAX_SOCKET_BODY_BYTES {
            bail!("request body exceeds limit");
        }
        let mut buf = vec![0u8; len];
        reader.read_exact(&mut buf).await?;
        buf
    } else {
        Vec::new()
    };

    Ok(Some(ParsedHttpRequest { method, path, body }))
}

async fn read_chunked_body<R: AsyncBufReadExt + Unpin>(reader: &mut R) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let mut size_line = String::new();
        reader.read_line(&mut size_line).await?;
        let hex = size_line.trim().split(';').next().unwrap_or("0");
        let chunk_len = usize::from_str_radix(hex, 16).unwrap_or(0);
        if chunk_len == 0 {
            let mut trailer = String::new();
            let _ = reader.read_line(&mut trailer).await;
            break;
        }
        if out.len() + chunk_len > MAX_SOCKET_BODY_BYTES {
            bail!("chunked body exceeds limit");
        }
        let mut chunk = vec![0u8; chunk_len];
        reader.read_exact(&mut chunk).await?;
        out.extend_from_slice(&chunk);
        let mut crlf = String::new();
        let _ = reader.read_line(&mut crlf).await;
    }
    Ok(out)
}

async fn write_http_response(stream: &mut UnixStream, resp: &RpcResponse) -> Result<()> {
    let reason = match resp.status {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        _ => "Response",
    };
    let head = format!(
        "HTTP/1.1 {} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        resp.status,
        resp.body.len()
    );
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(&resp.body).await?;
    stream.flush().await?;
    Ok(())
}

fn json_error_response(status: u16, msg: &str) -> RpcResponse {
    RpcResponse {
        status,
        body: serde_json::to_vec(&serde_json::json!({ "error": msg })).unwrap_or_default(),
    }
}

async fn handle_workspace_post(raw_name: &str, control: &dyn DaemonControl) -> RpcResponse {
    let Ok(decoded) = urlencoding::decode(raw_name) else {
        return json_error_response(400, "invalid workspace name");
    };
    if decoded.contains('/') || validate_name(ResourceKind::Workspace, &decoded).is_err() {
        return json_error_response(400, "invalid workspace name");
    }
    match control.ensure_workspace(&decoded).await {
        Ok(ws) => RpcResponse {
            status: 200,
            body: serde_json::to_vec(&ws).unwrap_or_default(),
        },
        Err(e) => json_error_response(502, &e.to_string()),
    }
}

async fn route_socket_request(
    req: &ParsedHttpRequest,
    rpc: &dyn RpcForwarder,
    control: &dyn DaemonControl,
) -> RpcResponse {
    let method = req.method.as_str();
    let path = req.path.as_str();

    if path == "/rpc" {
        if method != "POST" {
            return json_error_response(405, "method not allowed");
        }
        return match serde_json::from_slice::<RpcRequest>(&req.body) {
            Ok(rpc_req) if !rpc_req.server.is_empty() && !rpc_req.tool.is_empty() => {
                match rpc.call_rpc(&rpc_req).await {
                    Ok(resp) => resp,
                    Err(e) => json_error_response(502, &e.to_string()),
                }
            }
            Ok(_) => json_error_response(400, "server and tool are required"),
            Err(e) => json_error_response(400, &format!("invalid json: {e}")),
        };
    }

    if path == "/status" {
        if method != "GET" {
            return json_error_response(405, "method not allowed");
        }
        let st = control.status().await;
        return RpcResponse {
            status: 200,
            body: serde_json::to_vec(&st).unwrap_or_default(),
        };
    }

    if path == "/refresh" {
        if method != "POST" {
            return json_error_response(405, "method not allowed");
        }
        return match control.refresh().await {
            Ok(st) => RpcResponse {
                status: 200,
                body: serde_json::to_vec(&st).unwrap_or_default(),
            },
            Err(e) => json_error_response(502, &e.to_string()),
        };
    }

    if let Some(raw_name) = path.strip_prefix("/workspaces/") {
        if method != "POST" {
            return json_error_response(405, "method not allowed");
        }
        return handle_workspace_post(raw_name, control).await;
    }

    json_error_response(404, "not found")
}

async fn handle_connection(
    mut stream: UnixStream,
    rpc: Arc<dyn RpcForwarder>,
    control: Arc<dyn DaemonControl>,
) -> Result<()> {
    let req = tokio::time::timeout(SOCKET_READ_TIMEOUT, read_http_request(&mut stream))
        .await
        .context("unix socket read timeout")??;
    let Some(req) = req else {
        return Ok(());
    };
    let resp = route_socket_request(&req, rpc.as_ref(), control.as_ref()).await;
    write_http_response(&mut stream, &resp).await
}

/// Async HTTP/1.1 client over the local `mcpfsd` Unix domain socket.
#[derive(Debug, Clone)]
pub struct SocketClient {
    socket_path: PathBuf,
}

impl SocketClient {
    pub fn new(socket_path: PathBuf) -> Self {
        Self { socket_path }
    }

    async fn request(&self, method: &str, path: &str, body: Option<&[u8]>) -> Result<RpcResponse> {
        let mut stream = UnixStream::connect(&self.socket_path)
            .await
            .with_context(|| format!("connect unix socket {}", self.socket_path.display()))?;
        let payload = body.unwrap_or(&[]);
        let head = format!(
            "{method} {path} HTTP/1.1\r\nHost: mcpfsd\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            payload.len()
        );
        stream.write_all(head.as_bytes()).await?;
        if !payload.is_empty() {
            stream.write_all(payload).await?;
        }
        stream.flush().await?;

        let mut reader = BufReader::new(stream);
        let mut status_line = String::new();
        reader.read_line(&mut status_line).await?;
        let status = status_line
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse::<u16>().ok())
            .ok_or_else(|| anyhow::anyhow!("malformed HTTP status line: {status_line:?}"))?;

        let mut content_length: Option<usize> = None;
        loop {
            let mut line = String::new();
            let n = reader.read_line(&mut line).await?;
            if n == 0 || line == "\r\n" || line == "\n" {
                break;
            }
            if let Some((k, v)) = line.split_once(':')
                && k.trim().eq_ignore_ascii_case("content-length")
            {
                content_length = v.trim().parse::<usize>().ok();
            }
        }

        let resp_body = if let Some(len) = content_length {
            let mut buf = vec![0u8; len];
            reader.read_exact(&mut buf).await?;
            buf
        } else {
            let mut buf = Vec::new();
            reader.read_to_end(&mut buf).await?;
            buf
        };

        Ok(RpcResponse {
            status,
            body: resp_body,
        })
    }

    pub async fn status(&self) -> Result<DaemonStatus> {
        let resp = self.request("GET", "/status", None).await?;
        if !(200..300).contains(&resp.status) {
            bail!(
                "socket /status HTTP {}: {}",
                resp.status,
                String::from_utf8_lossy(&resp.body)
            );
        }
        Ok(serde_json::from_slice(&resp.body)?)
    }

    pub async fn refresh(&self) -> Result<DaemonStatus> {
        let resp = self.request("POST", "/refresh", None).await?;
        if !(200..300).contains(&resp.status) {
            bail!(
                "socket /refresh HTTP {}: {}",
                resp.status,
                String::from_utf8_lossy(&resp.body)
            );
        }
        Ok(serde_json::from_slice(&resp.body)?)
    }

    pub async fn ensure_workspace(&self, name: &str) -> Result<WorkspaceStatus> {
        validate_name(ResourceKind::Workspace, name)?;
        let path = format!("/workspaces/{}", urlencoding::encode(name));
        let resp = self.request("POST", &path, None).await?;
        if !(200..300).contains(&resp.status) {
            bail!(
                "socket /workspaces/{name} HTTP {}: {}",
                resp.status,
                String::from_utf8_lossy(&resp.body)
            );
        }
        Ok(serde_json::from_slice(&resp.body)?)
    }

    pub async fn call_rpc(&self, req: &RpcRequest) -> Result<RpcResponse> {
        let payload = serde_json::to_vec(req)?;
        self.request("POST", "/rpc", Some(&payload)).await
    }
}
