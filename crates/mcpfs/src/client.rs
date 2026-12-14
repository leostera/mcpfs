use std::collections::BTreeMap;
use std::fmt;
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use async_trait::async_trait;
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::config::{CliConfig, ResourceKind, redact_url_credentials, validate_name};
use crate::keychain::{TokenStore, token_account_for_config};

const DEFAULT_HTTP_TIMEOUT: Duration = Duration::from_secs(60);
const DEFAULT_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_ERROR_BODY_CHARS: usize = 240;

#[derive(Debug, thiserror::Error)]
#[error("HTTP {status}: {message}")]
pub struct ApiHttpError {
    pub status: u16,
    pub message: String,
    pub code: Option<String>,
    pub sign_in_url: Option<String>,
    pub flow_id: Option<String>,
    pub error_url: Option<String>,
}

impl ApiHttpError {
    pub fn needs_sign_in(&self) -> bool {
        matches!(
            self.code.as_deref(),
            Some("needs_sign_in" | "pending_auth")
        )
    }

    pub fn requires_cf_access(&self) -> bool {
        self.code.as_deref() == Some("cloudflare_access_required")
    }

    /// True when the error is a Cloudflare Access requirement attributable to expected_url
    /// (never misattributing a sibling server's Access failure).
    pub fn requires_cf_access_for(&self, expected_url: &str) -> bool {
        if !self.requires_cf_access() {
            return false;
        }
        let Some(actual) = self.error_url.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
            return true;
        };
        let norm_actual = actual.trim_end_matches('/');
        let norm_expected = expected_url.trim().trim_end_matches('/');
        norm_actual.eq_ignore_ascii_case(norm_expected)
    }

    pub fn clean_flow_id(&self) -> Option<&str> {
        self.flow_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthStartResponse {
    pub ok: bool,
    #[serde(default)]
    pub expires_in_seconds: u64,
    #[serde(default)]
    pub dev_code: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebHandoffResponse {
    pub web_login_url: String,
    #[serde(default)]
    pub expires_at: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum AuthServerEntry {
    Named(Box<ServerInfo>),
    Name(String),
}

impl AuthServerEntry {
    pub fn name(&self) -> &str {
        match self {
            Self::Named(info) => &info.name,
            Self::Name(s) => s,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum AuthCompleteResponse {
    #[serde(rename_all = "camelCase")]
    Authenticated {
        username: String,
        #[serde(default)]
        account_url: String,
        token: String,
        #[serde(default)]
        expires_at: String,
        #[serde(default)]
        device_id: Option<String>,
        #[serde(default)]
        device_name: Option<String>,
        #[serde(default)]
        servers: Vec<AuthServerEntry>,
    },
    #[serde(rename_all = "camelCase")]
    NeedsUsername {
        email: String,
        claim_token: String,
        #[serde(default)]
        suggested_username: String,
    },
}

#[derive(Debug, Clone)]
pub enum LoginAuth {
    Local,
    Access,
    AdminToken(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginResponse {
    pub user_id: String,
    pub device_id: String,
    pub device_name: String,
    pub token: String,
    pub expires_at: String,
    #[serde(default)]
    pub api_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WhoamiResponse {
    pub ok: bool,
    pub user_id: String,
    pub auth_mode: String,
    #[serde(default)]
    pub device_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoBootstrap {
    pub name: String,
    pub remote: String,
    pub token: String,
    pub expires_at: String,
    #[serde(default)]
    pub commit: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBootstrap {
    pub name: String,
    #[serde(default)]
    pub repo: String,
    pub remote: String,
    pub token: String,
    #[serde(default)]
    pub expires_at: String,
    #[serde(default)]
    pub created_at: Option<String>,
    #[serde(default)]
    pub created: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum LocalMcpTransport {
    Stdio {
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cwd: Option<String>,
    },
    Unix {
        #[serde(rename = "socketPath")]
        socket_path: String,
        #[serde(rename = "httpPath", skip_serializing_if = "Option::is_none")]
        http_path: Option<String>,
    },
    Http {
        url: String,
    },
}

impl LocalMcpTransport {
    pub fn display_url(&self) -> String {
        match self {
            Self::Stdio { command, .. } => format!("stdio://{command}"),
            Self::Unix { socket_path, .. } => format!("unix://{socket_path}"),
            Self::Http { url } => url.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalMcpTool {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub input_schema: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_schema: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerInfo {
    pub name: String,
    pub url: String,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub has_headers: bool,
    #[serde(default)]
    pub updated_at: Option<String>,
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub auth_status: Option<String>,
    #[serde(default)]
    pub sign_in_url: Option<String>,
    #[serde(default, alias = "flow_id")]
    pub flow_id: Option<String>,
    #[serde(default)]
    pub last_error: Option<String>,
}

impl ServerInfo {
    pub fn is_local(&self) -> bool {
        self.kind.as_deref() == Some("local")
    }

    pub fn is_error(&self) -> bool {
        self.status.as_deref() == Some("error")
    }

    pub fn clean_last_error(&self) -> Option<&str> {
        self.last_error
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }
    pub fn needs_sign_in(&self) -> bool {
        matches!(
            self.code.as_deref(),
            Some("needs_sign_in" | "pending_auth")
        ) || matches!(
            self.status.as_deref(),
            Some("needs_sign_in" | "pending_auth")
        ) || matches!(
            self.auth_status.as_deref(),
            Some("needs_sign_in" | "pending_auth")
        ) || self
            .sign_in_url
            .as_deref()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false)
    }

    pub fn clean_sign_in_url(&self) -> Option<&str> {
        self.sign_in_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }

    pub fn clean_flow_id(&self) -> Option<&str> {
        self.flow_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapResponse {
    pub user_id: String,
    pub servers_repo: RepoBootstrap,
    pub skills_repo: RepoBootstrap,
    #[serde(default)]
    pub home_repo: Option<RepoBootstrap>,
    #[serde(default)]
    pub workspaces: Vec<WorkspaceBootstrap>,
    #[serde(default)]
    pub servers: Vec<ServerInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncServerFailure {
    pub server: String,
    pub url: String,
    pub error: String,
    #[serde(default)]
    pub error_code: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SyncServerOutcome {
    pub server: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub tools: Option<u64>,
    #[serde(default)]
    pub added: Option<u64>,
    #[serde(default)]
    pub removed: Option<u64>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub error_code: Option<String>,
    #[serde(default)]
    pub duration_ms: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SyncStreamStartServer {
    pub name: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub kind: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum SyncStreamEvent {
    Start {
        #[serde(default)]
        servers: Vec<SyncStreamStartServer>,
    },
    Server {
        outcome: SyncServerOutcome,
    },
    Projecting,
    Done {
        result: SyncRecord,
    },
    Error {
        error: String,
        #[serde(default, rename = "errorCode")]
        error_code: Option<String>,
        #[serde(default, rename = "signInUrl")]
        sign_in_url: Option<String>,
    },
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncRecord {
    #[serde(default)]
    pub repo: Option<String>,
    #[serde(default)]
    pub remote: Option<String>,
    #[serde(default)]
    pub commit: Option<String>,
    #[serde(default)]
    pub changed: Option<bool>,
    #[serde(default)]
    pub synced_at: Option<String>,
    #[serde(default)]
    pub operation_id: Option<String>,
    #[serde(default)]
    pub config_version: Option<u64>,
    #[serde(default)]
    pub servers: Vec<SyncServerOutcome>,
    #[serde(default)]
    pub failed_servers: Vec<SyncServerFailure>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServersResponse {
    #[serde(default)]
    pub servers: Vec<ServerInfo>,
    #[serde(default)]
    pub last_sync: Option<SyncRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ServerRef {
    Info(Box<ServerInfo>),
    Name(String),
}

impl ServerRef {
    pub fn info(&self) -> Option<&ServerInfo> {
        match self {
            Self::Info(info) => Some(info.as_ref()),
            Self::Name(_) => None,
        }
    }

    pub fn name(&self) -> &str {
        match self {
            Self::Info(info) => info.name.as_str(),
            Self::Name(name) => name.as_str(),
        }
    }

    pub fn url(&self) -> Option<&str> {
        self.info().map(|info| info.url.as_str())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddServerResponse {
    #[serde(default)]
    pub server: Option<ServerRef>,
    #[serde(default)]
    pub sync: Option<SyncRecord>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default, alias = "flow_id")]
    pub flow_id: Option<String>,
    #[serde(default, alias = "sign_in_url")]
    pub sign_in_url: Option<String>,
    #[serde(default)]
    pub expires_in_seconds: Option<u64>,
    #[serde(default)]
    pub message: Option<String>,
}

impl AddServerResponse {
    pub fn needs_oauth_client(&self) -> bool {
        matches!(self.status.as_deref(), Some("needs_client"))
            || matches!(self.code.as_deref(), Some("needs_client"))
    }

    pub fn needs_sign_in(&self) -> bool {
        self.needs_oauth_client()
            || matches!(
                self.status.as_deref(),
                Some("pending_auth" | "needs_sign_in")
            )
            || matches!(self.code.as_deref(), Some("pending_auth" | "needs_sign_in"))
            || self
                .server
                .as_ref()
                .and_then(ServerRef::info)
                .map(ServerInfo::needs_sign_in)
                .unwrap_or(false)
            || self
                .sign_in_url
                .as_deref()
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false)
    }

    pub fn clean_sign_in_url(&self) -> Option<&str> {
        self.sign_in_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                self.server
                    .as_ref()
                    .and_then(ServerRef::info)
                    .and_then(ServerInfo::clean_sign_in_url)
            })
    }

    pub fn clean_flow_id(&self) -> Option<&str> {
        self.flow_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                self.server
                    .as_ref()
                    .and_then(ServerRef::info)
                    .and_then(ServerInfo::clean_flow_id)
            })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpAuthFlowState {
    #[serde(alias = "pending_auth", alias = "needs_sign_in", alias = "in_progress")]
    Pending,
    #[serde(alias = "complete", alias = "completed", alias = "authenticated")]
    Ready,
    #[serde(alias = "timeout")]
    Expired,
    #[serde(alias = "error", alias = "denied", alias = "cancelled", other)]
    Failed,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpAuthStatusResponse {
    #[serde(rename = "status")]
    pub flow_state: McpAuthFlowState,
    #[serde(default)]
    pub server: Option<ServerRef>,
    #[serde(default)]
    pub tools_count: Option<u64>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
}

impl McpAuthStatusResponse {
    pub fn error_detail(&self) -> Option<&str> {
        self.error
            .as_deref()
            .or(self.message.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoveServerResponse {
    pub deleted: bool,
    #[serde(default)]
    pub sync: Option<SyncRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacesResponse {
    #[serde(default)]
    pub workspaces: Vec<WorkspaceBootstrap>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RpcRequest {
    pub server: String,
    pub tool: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub arguments: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ResourceRequest {
    pub server: String,
    pub op: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uri: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RpcResponse {
    pub status: u16,
    pub body: Vec<u8>,
}

#[derive(Debug, Clone, Copy)]
pub struct AuthCodeCompletion<'a> {
    pub email: &'a str,
    pub code: &'a str,
    pub device_name: Option<&'a str>,
}

#[derive(Debug, Clone, Copy)]
pub struct UsernameClaimCompletion<'a> {
    pub claim_token: &'a str,
    pub username: &'a str,
    pub device_name: Option<&'a str>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SyncPolicy {
    SyncNow,
    SkipSync,
}

#[derive(Debug, Clone, Copy)]
pub struct AddServerRequest<'a> {
    pub name: &'a str,
    pub server_url: &'a str,
    pub headers: &'a BTreeMap<String, String>,
    pub sync_policy: SyncPolicy,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SyncMode {
    Blocking,
    Background,
}

/// Abstraction for lazy workspace provisioning (`POST /api/workspaces/:name`),
/// enabling deterministic mocks in unit and simulation tests.
#[async_trait]
pub trait WorkspaceProvisioner: Send + Sync {
    async fn create_workspace(&self, name: &str) -> Result<WorkspaceBootstrap>;
    async fn delete_workspace(&self, name: &str) -> Result<()>;
}

/// Abstraction for `/rpc` and `/resources` forwarding from the local Unix socket.
#[async_trait]
pub trait RpcForwarder: Send + Sync {
    async fn call_rpc(&self, req: &RpcRequest) -> Result<RpcResponse>;

    async fn call_resource(&self, _req: &ResourceRequest) -> Result<RpcResponse> {
        Ok(RpcResponse {
            status: 501,
            body: br#"{"error":"resource forwarding not implemented"}"#.to_vec(),
        })
    }
}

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

    fn load_device_token(&self) -> Result<Option<String>> {
        let Some(store) = &self.token_store else {
            return Ok(None);
        };
        let tok = store
            .load(&self.account)
            .with_context(|| format!("load sign-in credentials for {:?}", self.account))?;
        Ok(Some(tok))
    }

    async fn send_api_raw(
        &self,
        method: reqwest::Method,
        rel_path: &str,
        body: Option<Value>,
        extra_headers: &[HttpHeader<'_>],
        use_device_token: bool,
    ) -> Result<RawHttpResponse> {
        let url = format!("{}/api{}", self.worker_url, rel_path);
        let mut req = self.http.request(method.clone(), &url);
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
        let resp = self
            .send_api_raw(reqwest::Method::POST, "/rpc", Some(body), &[], true)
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

fn validate_cloudflared_origin(raw_url: &str) -> Result<String> {
    let trimmed = raw_url.trim();
    let safe_raw = redact_url_credentials(trimmed);
    let parsed =
        url::Url::parse(trimmed).with_context(|| format!("invalid Access origin {safe_raw:?}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        bail!("invalid Access origin {safe_raw:?}: scheme must be http or https");
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| anyhow::anyhow!("invalid Access origin {safe_raw:?}: missing host"))?;
    let origin = match parsed.port() {
        Some(port) => format!("{}://{host}:{port}", parsed.scheme()),
        None => format!("{}://{host}", parsed.scheme()),
    };
    Ok(origin)
}

#[derive(Debug, Clone, Copy)]
pub struct CloudflaredBinary<'a>(pub &'a str);

pub fn fetch_cloudflared_access_token(app_url: &str) -> Result<String> {
    fetch_cloudflared_access_token_with_bin(CloudflaredBinary("cloudflared"), app_url)
}

pub fn fetch_cloudflared_access_token_with_bin(
    bin: CloudflaredBinary<'_>,
    app_url: &str,
) -> Result<String> {
    let origin = validate_cloudflared_origin(app_url)?;
    let out = match Command::new(bin.0)
        .args(["access", "token", &format!("-app={origin}")])
        .output()
    {
        Ok(o) => o,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            bail!(
                "cloudflared CLI ({}) not found in PATH — install cloudflared or use a Cloudflare Access Service Token",
                bin.0
            );
        }
        Err(e) => return Err(e).context("failed to run `cloudflared access token`"),
    };
    if !out.status.success() {
        let msg = redact_url_credentials(String::from_utf8_lossy(&out.stderr).trim());
        bail!("cloudflared access token failed (try `mcpfs login {origin} --access`): {msg}");
    }
    let tok = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if tok.is_empty() {
        bail!("cloudflared returned an empty Access token");
    }
    Ok(tok)
}

pub fn run_cloudflared_login(app_url: &str) -> Result<()> {
    run_cloudflared_login_with_bin(CloudflaredBinary("cloudflared"), app_url)
}

pub fn run_cloudflared_login_with_bin(bin: CloudflaredBinary<'_>, app_url: &str) -> Result<()> {
    let origin = validate_cloudflared_origin(app_url)?;
    let status = match Command::new(bin.0)
        .args(["access", "login", &origin])
        .status()
    {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            bail!(
                "cloudflared CLI ({}) not found in PATH — install cloudflared or use a Cloudflare Access Service Token",
                bin.0
            );
        }
        Err(e) => return Err(e).context("failed to run `cloudflared access login`"),
    };
    if !status.success() {
        bail!("cloudflared access login failed with exit status {status}");
    }
    Ok(())
}
