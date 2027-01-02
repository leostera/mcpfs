use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result};
use async_trait::async_trait;
use reqwest::StatusCode;
use serde::Deserialize;
use serde_json::Value;

use super::cloudflared::fetch_cloudflared_access_token;
use super::types::{
    AddServerRequest, AddServerResponse, ApiHttpError, AuthCodeCompletion, AuthCompleteResponse,
    AuthStartResponse, BootstrapResponse, LocalMcpTool, LocalMcpTransport, LoginAuth,
    LoginResponse, McpAuthStatusResponse, RemoveServerResponse, ResourceRequest, RpcForwarder,
    RpcRequest, RpcResponse, ServersResponse, SyncMode, SyncPolicy, SyncRecord, SyncStreamEvent,
    CreatedWebhookRecord, ElicitationAction, ElicitationRespondResponse, ElicitationsResponse,
    RotatedWebhookSecretRecord,
    ServerEventsSetupResponse, ServerEventsStatusResponse, ServerEventsTestResponse,
    UploadRequest,
    WebhooksResponse,
    UsernameClaimCompletion, WebHandoffResponse, WhoamiResponse, WorkspaceBootstrap,
    WorkspaceProvisioner, WorkspacesResponse,
};
use crate::config::{CliConfig, ResourceKind, redact_url_credentials, validate_name};
use crate::keychain::{TokenStore, token_account_for_config};

const DEFAULT_HTTP_TIMEOUT: Duration = Duration::from_secs(60);
const DEFAULT_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const MIN_RPC_TIMEOUT_MS: u64 = 1_000;
const MAX_RPC_TIMEOUT_MS: u64 = 360_000;
const RPC_TIMEOUT_GRACE_MS: u64 = 15_000;
const UPLOAD_HTTP_TIMEOUT: Duration = Duration::from_secs(200);
const MAX_ERROR_BODY_CHARS: usize = 240;

struct HttpHeader<'a> {
    name: &'a str,
    value: String,
}

struct RawHttpResponse {
    status: StatusCode,
    location: Option<String>,
    body: Vec<u8>,
}

#[derive(Clone)]
pub struct ApiClient {
    worker_url: String,
    account: String,
    token_store: Option<Arc<dyn TokenStore>>,
    http: reqwest::Client,
}

impl fmt::Debug for ApiClient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ApiClient")
            .field("worker_url", &self.worker_url)
            .field("account", &self.account)
            .finish_non_exhaustive()
    }
}

impl ApiClient {
    pub fn new(
        worker_url: impl Into<String>,
        account: impl Into<String>,
        token_store: Option<Arc<dyn TokenStore>>,
    ) -> Result<Self> {
        Self::with_timeout(worker_url, account, token_store, DEFAULT_HTTP_TIMEOUT)
    }

    pub fn with_timeout(
        worker_url: impl Into<String>,
        account: impl Into<String>,
        token_store: Option<Arc<dyn TokenStore>>,
        timeout: Duration,
    ) -> Result<Self> {
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(DEFAULT_CONNECT_TIMEOUT.min(timeout))
            .timeout(timeout)
            .build()
            .context("build reqwest client")?;
        let origin = worker_url.into().trim_end_matches('/').to_string();
        Ok(Self {
            worker_url: origin,
            account: account.into(),
            token_store,
            http,
        })
    }

    pub fn from_config(cfg: &CliConfig, token_store: Arc<dyn TokenStore>) -> Result<Self> {
        Self::new(
            cfg.worker_url.clone(),
            token_account_for_config(Some(cfg)),
            Some(token_store),
        )
    }

    pub fn worker_url(&self) -> &str {
        &self.worker_url
    }

    pub fn current_device_token(&self) -> Result<Option<String>> {
        self.load_device_token()
    }

    pub async fn list_webhooks(&self) -> Result<WebhooksResponse> {
        self.send_api_json(reqwest::Method::GET, "/webhooks", None, &[], true)
            .await
    }

    pub async fn create_webhook(
        &self,
        server: &str,
        uri: Option<&str>,
    ) -> Result<CreatedWebhookRecord> {
        let mut body = serde_json::json!({ "server": server });
        if let Some(u) = uri.filter(|s| !s.trim().is_empty()) {
            body["uri"] = serde_json::json!(u.trim());
        }
        self.send_api_json(reqwest::Method::POST, "/webhooks", Some(body), &[], true)
            .await
    }

    pub async fn rotate_webhook_secret(
        &self,
        id: &str,
        secret: Option<&str>,
    ) -> Result<RotatedWebhookSecretRecord> {
        let mut body = serde_json::json!({});
        if let Some(s) = secret.filter(|v| !v.trim().is_empty()) {
            body["secret"] = serde_json::json!(s.trim());
        }
        let path = format!("/webhooks/{}/secret", urlencoding::encode(id));
        self.send_api_json(reqwest::Method::POST, &path, Some(body), &[], true)
            .await
    }

    pub async fn delete_webhook(&self, id: &str) -> Result<()> {
        let path = format!("/webhooks/{}", urlencoding::encode(id));
        let resp = self
            .send_api_raw(reqwest::Method::DELETE, &path, None, &[], true)
            .await?;
        if !resp.status.is_success() {
            return Err(format_api_error(
                resp.status,
                resp.location.as_deref(),
                &resp.body,
            ));
        }
        Ok(())
    }

    pub async fn get_server_events(&self, server: &str) -> Result<ServerEventsStatusResponse> {
        let path = format!("/servers/{}/events", urlencoding::encode(server));
        self.send_api_json(reqwest::Method::GET, &path, None, &[], true)
            .await
    }

    pub async fn setup_server_events(
        &self,
        server: &str,
        mode: Option<&str>,
        uri: Option<&str>,
        callback_url: Option<&str>,
        create_new_webhook: bool,
    ) -> Result<ServerEventsSetupResponse> {
        let path = format!("/servers/{}/events/setup", urlencoding::encode(server));
        let mut body = serde_json::Map::new();
        if let Some(m) = mode.filter(|s| !s.trim().is_empty()) {
            body.insert("mode".to_string(), serde_json::json!(m.trim()));
        }
        if let Some(u) = uri.filter(|s| !s.trim().is_empty()) {
            body.insert("uri".to_string(), serde_json::json!(u.trim()));
        }
        if let Some(cb) = callback_url.filter(|s| !s.trim().is_empty()) {
            body.insert("callbackUrl".to_string(), serde_json::json!(cb.trim()));
        }
        if create_new_webhook {
            body.insert("createNewWebhook".to_string(), serde_json::json!(true));
        }
        self.send_api_json(
            reqwest::Method::POST,
            &path,
            Some(Value::Object(body)),
            &[],
            true,
        )
        .await
    }

    pub async fn test_server_events(&self, server: &str) -> Result<ServerEventsTestResponse> {
        let path = format!("/servers/{}/events/test", urlencoding::encode(server));
        self.send_api_json(reqwest::Method::POST, &path, None, &[], true)
            .await
    }

    pub async fn list_elicitations(&self) -> Result<ElicitationsResponse> {
        self.send_api_json(reqwest::Method::GET, "/elicitations", None, &[], true)
            .await
    }

    pub async fn respond_elicitation(
        &self,
        id: &str,
        action: ElicitationAction,
        content: Option<Value>,
    ) -> Result<ElicitationRespondResponse> {
        let path = format!("/elicitations/{}/respond", urlencoding::encode(id));
        let mut body = serde_json::json!({ "action": action });
        if let Some(c) = content {
            body["content"] = c;
        }
        self.send_api_json(reqwest::Method::POST, &path, Some(body), &[], true)
            .await
    }

    fn load_device_token(&self) -> Result<Option<String>> {
        let Some(store) = &self.token_store else {
            return Ok(None);
        };
        let tok = store
            .load(&self.account)
            .with_context(|| format!("load sign-in credentials for {:?}", self.account))?;
        Ok(Some(tok))
    }

    async fn send_api_raw_with_timeout(
        &self,
        method: reqwest::Method,
        rel_path: &str,
        body: Option<Value>,
        extra_headers: &[HttpHeader<'_>],
        use_device_token: bool,
        timeout_override: Option<Duration>,
    ) -> Result<RawHttpResponse> {
        let url = format!("{}/api{}", self.worker_url, rel_path);
        let mut req = self.http.request(method.clone(), &url);
        if let Some(t) = timeout_override {
            req = req.timeout(t);
        }
        if let Some(b) = body {
            req = req.json(&b);
        }
        if use_device_token && let Some(tok) = self.load_device_token()? {
            req = req.bearer_auth(tok);
        }
        for h in extra_headers {
            req = req.header(h.name, &h.value);
        }
        let resp = req
            .send()
            .await
            .with_context(|| format!("{method} {} failed", redact_url_credentials(&url)))?;
        let status = resp.status();
        let location = resp
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok())
            .map(ToString::to_string);
        let bytes = resp.bytes().await?.to_vec();
        Ok(RawHttpResponse {
            status,
            location,
            body: bytes,
        })
    }

    async fn send_api_raw(
        &self,
        method: reqwest::Method,
        rel_path: &str,
        body: Option<Value>,
        extra_headers: &[HttpHeader<'_>],
        use_device_token: bool,
    ) -> Result<RawHttpResponse> {
        self.send_api_raw_with_timeout(method, rel_path, body, extra_headers, use_device_token, None)
            .await
    }

    async fn send_api_json<T: for<'de> Deserialize<'de>>(
        &self,
        method: reqwest::Method,
        rel_path: &str,
        body: Option<Value>,
        extra_headers: &[HttpHeader<'_>],
        use_device_token: bool,
    ) -> Result<T> {
        let resp = self
            .send_api_raw(method.clone(), rel_path, body, extra_headers, use_device_token)
            .await?;
        if !resp.status.is_success() {
            return Err(format_api_error(
                resp.status,
                resp.location.as_deref(),
                &resp.body,
            ));
        }
        serde_json::from_slice(&resp.body)
            .with_context(|| format!("invalid JSON response from {method} /api{rel_path}"))
    }

    pub async fn auth_start(
        &self,
        email: &str,
        callback_url: Option<&str>,
        state: Option<&str>,
    ) -> Result<AuthStartResponse> {
        let mut payload = serde_json::json!({ "email": email });
        if let Some(cb) = callback_url {
            payload["callbackUrl"] = Value::String(cb.to_string());
        }
        if let Some(st) = state {
            payload["state"] = Value::String(st.to_string());
        }
        self.send_api_json(
            reqwest::Method::POST,
            "/auth/start",
            Some(payload),
            &[],
            false,
        )
        .await
    }

    pub async fn auth_complete_code(
        &self,
        req: AuthCodeCompletion<'_>,
    ) -> Result<AuthCompleteResponse> {
        let mut payload = serde_json::json!({
            "email": req.email,
            "code": req.code,
        });
        if let Some(name) = req.device_name
            && !name.is_empty()
        {
            payload["deviceName"] = Value::String(name.to_string());
        }
        self.send_api_json(
            reqwest::Method::POST,
            "/auth/complete",
            Some(payload),
            &[],
            false,
        )
        .await
    }

    pub async fn auth_complete_username(
        &self,
        req: UsernameClaimCompletion<'_>,
    ) -> Result<AuthCompleteResponse> {
        let mut payload = serde_json::json!({
            "claimToken": req.claim_token,
            "username": req.username,
        });
        if let Some(name) = req.device_name
            && !name.is_empty()
        {
            payload["deviceName"] = Value::String(name.to_string());
        }
        self.send_api_json(
            reqwest::Method::POST,
            "/auth/complete",
            Some(payload),
            &[],
            false,
        )
        .await
    }

    pub async fn create_web_handoff(&self) -> Result<WebHandoffResponse> {
        self.send_api_json(
            reqwest::Method::POST,
            "/auth/web-handoff",
            Some(serde_json::json!({})),
            &[],
            true,
        )
        .await
    }

    pub async fn login(&self, device_name: &str, auth: &LoginAuth) -> Result<LoginResponse> {
        let mut headers = Vec::new();
        match auth {
            LoginAuth::Access => {
                let jwt = fetch_cloudflared_access_token(&self.worker_url)?;
                headers.push(HttpHeader {
                    name: "Cf-Access-Jwt-Assertion",
                    value: jwt,
                });
            }
            LoginAuth::AdminToken(tok) if !tok.is_empty() => {
                headers.push(HttpHeader {
                    name: "Authorization",
                    value: format!("Bearer {tok}"),
                });
            }
            LoginAuth::AdminToken(_) | LoginAuth::Local => {}
        }
        let body = if device_name.is_empty() {
            serde_json::json!({})
        } else {
            serde_json::json!({ "deviceName": device_name })
        };
        self.send_api_json(reqwest::Method::POST, "/login", Some(body), &headers, false)
            .await
    }

    pub async fn whoami(&self) -> Result<WhoamiResponse> {
        self.send_api_json(reqwest::Method::GET, "/whoami", None, &[], true)
            .await
    }

    pub async fn bootstrap(&self) -> Result<BootstrapResponse> {
        self.send_api_json(reqwest::Method::GET, "/bootstrap", None, &[], true)
            .await
    }

    pub async fn list_servers(&self) -> Result<ServersResponse> {
        self.send_api_json(reqwest::Method::GET, "/servers", None, &[], true)
            .await
    }

    pub async fn add_server(&self, req: AddServerRequest<'_>) -> Result<AddServerResponse> {
        validate_name(ResourceKind::Server, req.name)?;
        let mut payload = serde_json::json!({
            "url": req.server_url,
            "sync": req.sync_policy == SyncPolicy::SyncNow,
        });
        if !req.headers.is_empty() {
            payload["headers"] = serde_json::to_value(req.headers)?;
        }
        let path = format!("/servers/{}", urlencoding::encode(req.name));
        self.send_api_json(reqwest::Method::POST, &path, Some(payload), &[], true)
            .await
    }

    pub async fn add_local_server(
        &self,
        name: &str,
        transport: &LocalMcpTransport,
        tools: &[LocalMcpTool],
        sync_policy: SyncPolicy,
    ) -> Result<AddServerResponse> {
        validate_name(ResourceKind::Server, name)?;
        let payload = serde_json::json!({
            "kind": "local",
            "url": transport.display_url(),
            "localConfig": transport,
            "tools": tools,
            "sync": sync_policy == SyncPolicy::SyncNow,
        });
        let path = format!("/servers/{}", urlencoding::encode(name));
        self.send_api_json(reqwest::Method::POST, &path, Some(payload), &[], true)
            .await
    }

    pub async fn mcp_auth_status(&self, flow_id: &str) -> Result<McpAuthStatusResponse> {
        let path = format!("/auth/mcp/status?flow={}", urlencoding::encode(flow_id));
        self.send_api_json(reqwest::Method::GET, &path, None, &[], true)
            .await
    }

    pub async fn remove_server(&self, name: &str) -> Result<RemoveServerResponse> {
        validate_name(ResourceKind::Server, name)?;
        let path = format!("/servers/{}", urlencoding::encode(name));
        self.send_api_json(reqwest::Method::DELETE, &path, None, &[], true)
            .await
    }

    pub async fn sync(&self, mode: SyncMode) -> Result<SyncRecord> {
        let path = match mode {
            SyncMode::Background => "/sync?async=1",
            SyncMode::Blocking => "/sync",
        };
        self.send_api_json(reqwest::Method::POST, path, None, &[], true)
            .await
    }

    /// Runs a blocking sync over `POST /api/sync?stream=1`, invoking `on_event`
    /// in real time as each server finishes discovering. Falls back transparently
    /// to standard JSON parsing when talking to an older server.
    pub async fn sync_stream<F>(&self, mut on_event: F) -> Result<SyncRecord>
    where
        F: FnMut(SyncStreamEvent),
    {
        let url = format!("{}/api/sync?stream=1", self.worker_url);
        let mut req = self
            .http
            .request(reqwest::Method::POST, &url)
            .header(
                reqwest::header::ACCEPT,
                "application/x-ndjson, application/json",
            );
        if let Some(tok) = self.load_device_token()? {
            req = req.bearer_auth(tok);
        }
        let mut resp = req
            .send()
            .await
            .with_context(|| format!("POST {} failed", redact_url_credentials(&url)))?;
        let status = resp.status();
        let location = resp
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok())
            .map(ToString::to_string);
        if !status.is_success() {
            let body = resp.bytes().await?.to_vec();
            return Err(format_api_error(status, location.as_deref(), &body));
        }

        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();

        if !content_type.contains("ndjson") {
            let body = resp.bytes().await?.to_vec();
            let record: SyncRecord =
                serde_json::from_slice(&body).with_context(|| "decode sync response JSON")?;
            return Ok(record);
        }

        let mut buf: Vec<u8> = Vec::new();
        let mut final_record: Option<SyncRecord> = None;

        while let Some(chunk) = resp.chunk().await? {
            buf.extend_from_slice(&chunk);
            while let Some(pos) = buf.iter().position(|&b| b == b'\n') {
                let line = buf.drain(..=pos).collect::<Vec<u8>>();
                let text = String::from_utf8_lossy(&line);
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let event: SyncStreamEvent = serde_json::from_str(trimmed)
                    .with_context(|| "decode sync stream NDJSON line")?;
                match event {
                    SyncStreamEvent::Done { result } => {
                        final_record = Some(result);
                    }
                    SyncStreamEvent::Error {
                        error,
                        error_code,
                        sign_in_url,
                    } => {
                        return Err(anyhow::Error::new(ApiHttpError {
                            status: 500,
                            message: error,
                            code: error_code,
                            sign_in_url,
                            flow_id: None,
                            error_url: None,
                        }));
                    }
                    other => on_event(other),
                }
            }
        }

        let tail = String::from_utf8_lossy(&buf);
        let tail_trimmed = tail.trim();
        if !tail_trimmed.is_empty() {
            let event: SyncStreamEvent = serde_json::from_str(tail_trimmed)
                .with_context(|| "decode sync stream NDJSON tail")?;
            match event {
                SyncStreamEvent::Done { result } => {
                    final_record = Some(result);
                }
                SyncStreamEvent::Error {
                    error,
                    error_code,
                    sign_in_url,
                } => {
                    return Err(anyhow::Error::new(ApiHttpError {
                        status: 500,
                        message: error,
                        code: error_code,
                        sign_in_url,
                        flow_id: None,
                        error_url: None,
                    }));
                }
                other => on_event(other),
            }
        }

        final_record.ok_or_else(|| anyhow::anyhow!("sync stream ended before completion"))
    }

    pub async fn list_workspaces(&self) -> Result<WorkspacesResponse> {
        self.send_api_json(reqwest::Method::GET, "/workspaces", None, &[], true)
            .await
    }

    pub async fn revoke_session(&self, device_id: &str) -> Result<()> {
        let path = format!("/sessions/{}", urlencoding::encode(device_id));
        let resp = self
            .send_api_raw(reqwest::Method::DELETE, &path, None, &[], true)
            .await?;
        if !resp.status.is_success() {
            return Err(format_api_error(
                resp.status,
                resp.location.as_deref(),
                &resp.body,
            ));
        }
        Ok(())
    }

    pub async fn revoke_all_sessions(&self) -> Result<()> {
        let resp = self
            .send_api_raw(reqwest::Method::DELETE, "/sessions", None, &[], true)
            .await?;
        if !resp.status.is_success() {
            return Err(format_api_error(
                resp.status,
                resp.location.as_deref(),
                &resp.body,
            ));
        }
        Ok(())
    }
}

#[async_trait]
impl WorkspaceProvisioner for ApiClient {
    async fn create_workspace(&self, name: &str) -> Result<WorkspaceBootstrap> {
        validate_name(ResourceKind::Workspace, name)?;
        let path = format!("/workspaces/{}", urlencoding::encode(name));
        self.send_api_json(
            reqwest::Method::POST,
            &path,
            None,
            &[HttpHeader {
                name: "X-Mcpfs-Workspace-Create",
                value: "explicit".to_string(),
            }],
            true,
        )
        .await
    }

    async fn delete_workspace(&self, name: &str) -> Result<()> {
        validate_name(ResourceKind::Workspace, name)?;
        let path = format!("/workspaces/{}", urlencoding::encode(name));
        let resp = self
            .send_api_raw(reqwest::Method::DELETE, &path, None, &[], true)
            .await?;
        if !resp.status.is_success() {
            return Err(format_api_error(
                resp.status,
                resp.location.as_deref(),
                &resp.body,
            ));
        }
        Ok(())
    }
}

#[async_trait]
impl RpcForwarder for ApiClient {
    async fn call_rpc(&self, req: &RpcRequest) -> Result<RpcResponse> {
        let body = serde_json::to_value(req)?;
        let timeout_override = Some(match req.timeout_ms {
            Some(ms) => {
                let clamped = ms.clamp(MIN_RPC_TIMEOUT_MS, MAX_RPC_TIMEOUT_MS);
                Duration::from_millis(clamped.saturating_add(RPC_TIMEOUT_GRACE_MS))
            }
            None => Duration::from_millis(MAX_RPC_TIMEOUT_MS.saturating_add(RPC_TIMEOUT_GRACE_MS)),
        });
        let resp = self
            .send_api_raw_with_timeout(
                reqwest::Method::POST,
                "/rpc",
                Some(body),
                &[],
                true,
                timeout_override,
            )
            .await?;
        Ok(RpcResponse {
            status: resp.status.as_u16(),
            body: resp.body,
        })
    }

    async fn call_resource(&self, req: &ResourceRequest) -> Result<RpcResponse> {
        let body = serde_json::to_value(req)?;
        let resp = self
            .send_api_raw(reqwest::Method::POST, "/resources", Some(body), &[], true)
            .await?;
        Ok(RpcResponse {
            status: resp.status.as_u16(),
            body: resp.body,
        })
    }

    async fn call_upload(&self, req: &UploadRequest) -> Result<RpcResponse> {
        let url = format!("{}/api/uploads", self.worker_url);
        let mut builder = self
            .http
            .post(&url)
            .timeout(UPLOAD_HTTP_TIMEOUT)
            .header("X-MCPFS-Server", &req.server)
            .header("X-MCPFS-Upload-Url", &req.upload_url)
            .header("X-MCPFS-Upload-Method", &req.method);
        if let Some(hdrs) = &req.headers_json {
            builder = builder.header("X-MCPFS-Upload-Headers", hdrs);
        }
        if let Some(ct) = &req.content_type {
            builder = builder.header(reqwest::header::CONTENT_TYPE, ct);
        }
        if let Some(tok) = self.load_device_token()? {
            builder = builder.bearer_auth(tok);
        }
        let resp = builder
            .body(req.body.clone())
            .send()
            .await
            .with_context(|| format!("POST {} failed", redact_url_credentials(&url)))?;
        let status = resp.status().as_u16();
        let body = resp.bytes().await?.to_vec();
        Ok(RpcResponse { status, body })
    }
}

fn looks_like_html(body: &str) -> bool {
    let trimmed = body.trim_start();
    let prefix: String = trimmed.chars().take(32).collect();
    let lower = prefix.to_ascii_lowercase();
    lower.starts_with("<!doctype html")
        || lower.starts_with("<html")
        || lower.starts_with("<head")
        || lower.starts_with("<body")
        || lower.starts_with("<title")
}

fn sanitize_raw_error_body(status: StatusCode, bytes: &[u8]) -> String {
    let raw = String::from_utf8_lossy(bytes);
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return status
            .canonical_reason()
            .unwrap_or("request failed")
            .to_string();
    }
    if looks_like_html(trimmed) {
        return format!("upstream returned HTML error page (HTTP {})", status.as_u16());
    }
    let redacted = redact_url_credentials(trimmed);
    let collapsed: String = redacted.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() > MAX_ERROR_BODY_CHARS {
        let truncated: String = collapsed.chars().take(MAX_ERROR_BODY_CHARS).collect();
        format!("{truncated}…")
    } else {
        collapsed
    }
}

fn format_api_error(status: StatusCode, location: Option<&str>, bytes: &[u8]) -> anyhow::Error {
    if status.is_redirection() {
        let loc_lower = location.unwrap_or("").to_ascii_lowercase();
        let is_access = loc_lower.contains("cloudflareaccess.com")
            || loc_lower.contains("/cdn-cgi/access/login");
        let (code, message) = if is_access {
            (
                Some("cloudflare_access_required".to_string()),
                "Cloudflare Access authentication required (redirect not followed)".to_string(),
            )
        } else {
            (
                Some("unexpected_redirect".to_string()),
                format!(
                    "refused HTTP {} redirect to protect credentials",
                    status.as_u16()
                ),
            )
        };
        return anyhow::Error::new(ApiHttpError {
            status: status.as_u16(),
            message,
            code,
            sign_in_url: None,
            flow_id: None,
            error_url: None,
        });
    }

    let parsed = serde_json::from_slice::<Value>(bytes).ok();
    let code = parsed
        .as_ref()
        .and_then(|v| v.get("code").or_else(|| v.get("status")))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let sign_in_url = parsed
        .as_ref()
        .and_then(|v| {
            v.get("signInUrl")
                .or_else(|| v.get("sign_in_url"))
                .or_else(|| v.get("authorizeUrl"))
        })
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let flow_id = parsed
        .as_ref()
        .and_then(|v| v.get("flowId").or_else(|| v.get("flow_id")))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let error_url = parsed
        .as_ref()
        .and_then(|v| v.get("url"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(redact_url_credentials);
    let message = parsed
        .as_ref()
        .and_then(|v| v.get("error").or_else(|| v.get("message")))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(redact_url_credentials)
        .unwrap_or_else(|| sanitize_raw_error_body(status, bytes));
    anyhow::Error::new(ApiHttpError {
        status: status.as_u16(),
        message,
        code,
        sign_in_url,
        flow_id,
        error_url,
    })
}


