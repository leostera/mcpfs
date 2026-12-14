use std::convert::Infallible;
use std::fmt;
use std::fs;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use async_trait::async_trait;
use bytes::Bytes;
use std::pin::Pin;

use futures_util::Stream;
use http::{Method, Request, Response, StatusCode, header};
use http_body_util::{BodyExt, Either, Full, Limited, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::client::conn::http1 as client_http1;
use hyper::server::conn::http1 as server_http1;
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use serde::{Deserialize, Serialize};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::oneshot;

use crate::client::{ResourceRequest, RpcForwarder, RpcRequest, RpcResponse, UploadRequest};
use crate::events::{EventFilter, EventHub};
use crate::config::{ResourceKind, redact_url_credentials, validate_name};

/// Request sent by `mcpfs git-credential` over the 0600 daemon Unix socket.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitCredentialRequest {
    #[serde(default)]
    pub action: String,
    #[serde(default)]
    pub protocol: String,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub path: String,
}

/// Response from daemon `POST /git-credential`. Only populated when `(protocol, host, path)`
/// strictly matches an active mounted workspace remote.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitCredentialResponse {
    #[serde(default)]
    pub matched: bool,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
}

const MAX_SOCKET_BODY_BYTES: usize = 4 * 1024 * 1024;
const MAX_UPLOAD_SOCKET_BODY_BYTES: usize = 26 * 1024 * 1024;
const MAX_SOCKET_HEADER_BYTES: usize = 16 * 1024;
const SOCKET_HEADER_TIMEOUT: Duration = Duration::from_secs(15);
const SOCKET_REQUEST_TIMEOUT: Duration = Duration::from_secs(400);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonStatus {
    pub ok: bool,
    pub pid: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    pub worker_url: String,
    pub mount_point: String,
    pub socket_path: String,
    #[serde(default)]
    pub mode: String,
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
    async fn git_credential(&self, _req: &GitCredentialRequest) -> GitCredentialResponse {
        GitCredentialResponse::default()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SocketIdentity {
    dev: u64,
    ino: u64,
}

pub struct ControlSocketServer {
    socket_path: PathBuf,
    socket_id: Option<SocketIdentity>,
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
        Self::start_with_events(socket_path, rpc, control, Arc::new(EventHub::new())).await
    }

    pub async fn start_with_events(
        socket_path: PathBuf,
        rpc: Arc<dyn RpcForwarder>,
        control: Arc<dyn DaemonControl>,
        events: Arc<EventHub>,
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
        let socket_id = fs::symlink_metadata(&socket_path)
            .ok()
            .map(|m| SocketIdentity {
                dev: m.dev(),
                ino: m.ino(),
            });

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
                        let events = events.clone();
                        tokio::spawn(async move {
                            if let Err(e) = handle_connection(stream, rpc, control, events).await {
                                tracing::debug!("unix socket connection error: {e}");
                            }
                        });
                    }
                }
            }
        });

        Ok(Self {
            socket_path,
            socket_id,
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
        // Only unlink the socket path if it still refers to the exact inode we bound,
        // so an exiting old daemon never deletes a newer daemon's live socket.
        let should_unlink = match (self.socket_id, fs::symlink_metadata(&self.socket_path).ok()) {
            (Some(expected), Some(meta)) => {
                SocketIdentity {
                    dev: meta.dev(),
                    ino: meta.ino(),
                } == expected
            }
            (None, Some(_)) => true,
            (_, None) => false,
        };
        if should_unlink {
            let _ = fs::remove_file(&self.socket_path);
        }
    }
}

impl Drop for ControlSocketServer {
    fn drop(&mut self) {
        self.close();
    }
}

type EventStreamBody = StreamBody<
    Pin<Box<dyn Stream<Item = std::result::Result<Frame<Bytes>, Infallible>> + Send>>,
>;
type SocketResponseBody = Either<Full<Bytes>, EventStreamBody>;

fn rpc_to_http_response(resp: RpcResponse) -> Response<SocketResponseBody> {
    let status = StatusCode::from_u16(resp.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONNECTION, "close")
        .body(Either::Left(Full::new(Bytes::from(resp.body))))
        .expect("valid HTTP response")
}

fn events_stream_response(
    events: &EventHub,
    query: Option<&str>,
) -> Response<SocketResponseBody> {
    let filter = EventFilter::from_query(query);
    let rx = events.subscribe();
    let stream = futures_util::stream::unfold((rx, filter), |(mut rx, filter)| async move {
        loop {
            match rx.recv().await {
                Ok(line) => {
                    if filter.matches_json_line(&line) {
                        let mut out = line.into_bytes();
                        out.push(b'\n');
                        return Some((Ok(Frame::data(Bytes::from(out))), (rx, filter)));
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(tokio::sync::broadcast::error::RecvError::Closed) => return None,
            }
        }
    });
    let boxed: Pin<Box<dyn Stream<Item = std::result::Result<Frame<Bytes>, Infallible>> + Send>> =
        Box::pin(stream);
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/x-ndjson")
        .header(header::CACHE_CONTROL, "no-cache")
        .header(header::CONNECTION, "close")
        .body(Either::Right(StreamBody::new(boxed)))
        .expect("valid HTTP response")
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
        Err(e) => json_error_response(502, &redact_url_credentials(&format!("{e:#}"))),
    }
}

async fn handle_resources_post(body: &[u8], rpc: &dyn RpcForwarder) -> RpcResponse {
    match serde_json::from_slice::<ResourceRequest>(body) {
        Ok(res_req)
            if !res_req.server.is_empty()
                && (res_req.op == "list"
                    || res_req.op == "templates"
                    || (res_req.op == "read"
                        && res_req.uri.as_deref().is_some_and(|u| !u.trim().is_empty()))) =>
        {
            match rpc.call_resource(&res_req).await {
                Ok(resp) => resp,
                Err(e) => json_error_response(502, &redact_url_credentials(&format!("{e:#}"))),
            }
        }
        Ok(_) => json_error_response(
            400,
            "server and valid op ('list', 'templates', or 'read' with uri) are required",
        ),
        Err(e) => json_error_response(400, &format!("invalid json: {e}")),
    }
}

async fn handle_upload_post(
    headers: &http::HeaderMap,
    body: &[u8],
    rpc: &dyn RpcForwarder,
) -> RpcResponse {
    let header_str = |name: &str| {
        headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
    };
    let Some(server) = header_str("x-mcpfs-server") else {
        return json_error_response(400, "X-MCPFS-Server header is required");
    };
    let Some(upload_url) = header_str("x-mcpfs-upload-url") else {
        return json_error_response(400, "X-MCPFS-Upload-Url header is required");
    };
    let method = header_str("x-mcpfs-upload-method").unwrap_or_else(|| "PUT".to_string());
    let upload_req = UploadRequest {
        server,
        upload_url,
        method,
        headers_json: header_str("x-mcpfs-upload-headers"),
        content_type: header_str("content-type"),
        body: body.to_vec(),
    };
    match rpc.call_upload(&upload_req).await {
        Ok(resp) => resp,
        Err(e) => json_error_response(502, &redact_url_credentials(&format!("{e:#}"))),
    }
}

async fn route_socket_request(
    method: &Method,
    path: &str,
    headers: &http::HeaderMap,
    body: &[u8],
    rpc: &dyn RpcForwarder,
    control: &dyn DaemonControl,
) -> RpcResponse {
    if path == "/rpc" {
        if *method != Method::POST {
            return json_error_response(405, "method not allowed");
        }
        return match serde_json::from_slice::<RpcRequest>(body) {
            Ok(rpc_req) if !rpc_req.server.is_empty() && !rpc_req.tool.is_empty() => {
                match rpc.call_rpc(&rpc_req).await {
                    Ok(resp) => resp,
                    Err(e) => json_error_response(502, &redact_url_credentials(&format!("{e:#}"))),
                }
            }
            Ok(_) => json_error_response(400, "server and tool are required"),
            Err(e) => json_error_response(400, &format!("invalid json: {e}")),
        };
    }

    if path == "/resources" {
        if *method != Method::POST {
            return json_error_response(405, "method not allowed");
        }
        return handle_resources_post(body, rpc).await;
    }

    if path == "/uploads" {
        if *method != Method::POST {
            return json_error_response(405, "method not allowed");
        }
        return handle_upload_post(headers, body, rpc).await;
    }

    if path == "/status" {
        if *method != Method::GET {
            return json_error_response(405, "method not allowed");
        }
        let st = control.status().await;
        return RpcResponse {
            status: 200,
            body: serde_json::to_vec(&st).unwrap_or_default(),
        };
    }

    if path == "/refresh" {
        if *method != Method::POST {
            return json_error_response(405, "method not allowed");
        }
        return match control.refresh().await {
            Ok(st) => RpcResponse {
                status: 200,
                body: serde_json::to_vec(&st).unwrap_or_default(),
            },
            Err(e) => json_error_response(502, &redact_url_credentials(&format!("{e:#}"))),
        };
    }

    if path == "/git-credential" {
        if *method != Method::POST {
            return json_error_response(405, "method not allowed");
        }
        return match serde_json::from_slice::<GitCredentialRequest>(body) {
            Ok(req) => {
                let resp = control.git_credential(&req).await;
                RpcResponse {
                    status: 200,
                    body: serde_json::to_vec(&resp).unwrap_or_default(),
                }
            }
            Err(e) => json_error_response(400, &format!("invalid json: {e}")),
        };
    }

    if let Some(raw_name) = path.strip_prefix("/workspaces/") {
        if *method != Method::POST {
            return json_error_response(405, "method not allowed");
        }
        return handle_workspace_post(raw_name, control).await;
    }

    json_error_response(404, "not found")
}

async fn handle_hyper_request(
    req: Request<Incoming>,
    rpc: Arc<dyn RpcForwarder>,
    control: Arc<dyn DaemonControl>,
    events: Arc<EventHub>,
) -> std::result::Result<Response<SocketResponseBody>, Infallible> {
    let method = req.method().clone();
    let path = req.uri().path().to_string();
    if path == "/events" {
        if method != Method::GET {
            return Ok(rpc_to_http_response(json_error_response(
                405,
                "method not allowed",
            )));
        }
        return Ok(events_stream_response(&events, req.uri().query()));
    }
    let headers = req.headers().clone();
    let body_limit = if path == "/uploads" {
        MAX_UPLOAD_SOCKET_BODY_BYTES
    } else {
        MAX_SOCKET_BODY_BYTES
    };
    let fut = async {
        let collected = match Limited::new(req.into_body(), body_limit).collect().await {
            Ok(body) => body.to_bytes(),
            Err(_) => {
                return rpc_to_http_response(json_error_response(
                    413,
                    "request body exceeds limit",
                ));
            }
        };
        let resp = route_socket_request(
            &method,
            &path,
            &headers,
            &collected,
            rpc.as_ref(),
            control.as_ref(),
        )
        .await;
        rpc_to_http_response(resp)
    };
    let response = match tokio::time::timeout(SOCKET_REQUEST_TIMEOUT, fut).await {
        Ok(resp) => resp,
        Err(_) => rpc_to_http_response(json_error_response(504, "unix socket request timeout")),
    };
    Ok(response)
}

async fn handle_connection(
    stream: UnixStream,
    rpc: Arc<dyn RpcForwarder>,
    control: Arc<dyn DaemonControl>,
    events: Arc<EventHub>,
) -> Result<()> {
    let io = TokioIo::new(stream);
    let service = service_fn(move |req| {
        let rpc = rpc.clone();
        let control = control.clone();
        let events = events.clone();
        handle_hyper_request(req, rpc, control, events)
    });
    server_http1::Builder::new()
        .keep_alive(false)
        .timer(TokioTimer::new())
        .header_read_timeout(SOCKET_HEADER_TIMEOUT)
        .max_buf_size(MAX_SOCKET_HEADER_BYTES)
        .serve_connection(io, service)
        .await
        .context("serve unix socket HTTP request")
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

    async fn request(&self, method: Method, path: &str, body: Option<Vec<u8>>) -> Result<RpcResponse> {
        let stream = UnixStream::connect(&self.socket_path)
            .await
            .with_context(|| format!("connect unix socket {}", self.socket_path.display()))?;
        let io = TokioIo::new(stream);
        let (mut sender, conn) = client_http1::handshake(io)
            .await
            .context("unix socket HTTP handshake")?;
        tokio::spawn(async move {
            if let Err(err) = conn.await {
                tracing::debug!("unix socket client connection closed: {err}");
            }
        });

        let payload = Bytes::from(body.unwrap_or_default());
        let req = Request::builder()
            .method(method)
            .uri(path)
            .header(header::HOST, "mcpfsd")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::CONNECTION, "close")
            .body(Full::new(payload))
            .context("build unix socket HTTP request")?;

        let resp = sender
            .send_request(req)
            .await
            .context("send unix socket HTTP request")?;
        let status = resp.status().as_u16();
        let bytes = Limited::new(resp.into_body(), MAX_SOCKET_BODY_BYTES)
            .collect()
            .await
            .map_err(|e| anyhow::anyhow!("read unix socket HTTP response body: {e}"))?
            .to_bytes();

        Ok(RpcResponse {
            status,
            body: bytes.to_vec(),
        })
    }

    pub async fn status(&self) -> Result<DaemonStatus> {
        let resp = self.request(Method::GET, "/status", None).await?;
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
        let resp = self.request(Method::POST, "/refresh", None).await?;
        if !(200..300).contains(&resp.status) {
            let reason = parse_socket_error_body(&resp.body);
            bail!("{reason}");
        }
        Ok(serde_json::from_slice(&resp.body)?)
    }

    pub async fn ensure_workspace(&self, name: &str) -> Result<WorkspaceStatus> {
        validate_name(ResourceKind::Workspace, name)?;
        let path = format!("/workspaces/{}", urlencoding::encode(name));
        let resp = self.request(Method::POST, &path, None).await?;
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
        self.request(Method::POST, "/rpc", Some(payload)).await
    }

    pub async fn call_resource(&self, req: &ResourceRequest) -> Result<RpcResponse> {
        let payload = serde_json::to_vec(req)?;
        self.request(Method::POST, "/resources", Some(payload)).await
    }

    pub async fn watch_events<F>(&self, query: &str, mut on_line: F) -> Result<()>
    where
        F: FnMut(&str) -> Result<bool>,
    {
        let stream = UnixStream::connect(&self.socket_path)
            .await
            .with_context(|| format!("connect unix socket {}", self.socket_path.display()))?;
        let io = TokioIo::new(stream);
        let (mut sender, conn) = client_http1::handshake(io)
            .await
            .context("unix socket HTTP handshake")?;
        tokio::spawn(async move {
            if let Err(err) = conn.await {
                tracing::debug!("unix socket events connection closed: {err}");
            }
        });
        let path = if query.is_empty() {
            "/events".to_string()
        } else {
            format!("/events?{query}")
        };
        let req = Request::builder()
            .method(Method::GET)
            .uri(path)
            .header(header::HOST, "localhost")
            .body(Full::new(Bytes::new()))?;
        let mut resp = sender.send_request(req).await.context("GET /events")?;
        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            let body = resp.into_body().collect().await?.to_bytes();
            bail!(
                "socket /events HTTP {status}: {}",
                parse_socket_error_body(&body)
            );
        }
        let mut buf = Vec::<u8>::new();
        while let Some(frame) = resp.frame().await {
            let frame = frame.context("read /events stream frame")?;
            if let Some(chunk) = frame.data_ref() {
                buf.extend_from_slice(chunk);
                while let Some(pos) = buf.iter().position(|&b| b == b'\n') {
                    let line_bytes: Vec<u8> = buf.drain(..=pos).collect();
                    let line = String::from_utf8_lossy(&line_bytes).trim().to_string();
                    if !line.is_empty() && !on_line(&line)? {
                        return Ok(());
                    }
                }
            }
        }
        Ok(())
    }

    pub async fn git_credential(
        &self,
        req: &GitCredentialRequest,
    ) -> Result<GitCredentialResponse> {
        let payload = serde_json::to_vec(req)?;
        let resp = self
            .request(Method::POST, "/git-credential", Some(payload))
            .await?;
        if !(200..300).contains(&resp.status) {
            bail!(
                "socket /git-credential HTTP {}: {}",
                resp.status,
                String::from_utf8_lossy(&resp.body)
            );
        }
        Ok(serde_json::from_slice(&resp.body)?)
    }
}

fn parse_socket_error_body(body: &[u8]) -> String {
    if let Ok(v) = serde_json::from_slice::<serde_json::Value>(body)
        && let Some(err) = v.get("error").and_then(|e| e.as_str())
        && !err.trim().is_empty()
    {
        return err.trim().to_string();
    }
    let raw = String::from_utf8_lossy(body).trim().to_string();
    if raw.is_empty() {
        "local mount refresh failed".to_string()
    } else {
        raw
    }
}

/// Returns `true` when an error from `SocketClient` indicates no local daemon is
/// listening on the Unix socket (socket missing or connection refused).
pub fn is_daemon_unavailable(err: &anyhow::Error) -> bool {
    err.chain().any(|cause| {
        cause.downcast_ref::<std::io::Error>().is_some_and(|io_err| {
            matches!(
                io_err.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused
            )
        })
    })
}
