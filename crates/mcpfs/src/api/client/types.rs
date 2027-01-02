use std::collections::BTreeMap;

use anyhow::Result;
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;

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
    #[serde(default, rename = "timeoutMs", skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ResourceRequest {
    pub server: String,
    pub op: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uri: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UploadRequest {
    pub server: String,
    pub upload_url: String,
    pub method: String,
    pub headers_json: Option<String>,
    pub content_type: Option<String>,
    pub body: Vec<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookRecord {
    pub id: String,
    pub server: String,
    #[serde(default)]
    pub uri: String,
    pub webhook_url: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedWebhookRecord {
    pub id: String,
    pub server: String,
    #[serde(default)]
    pub uri: String,
    pub webhook_url: String,
    pub webhook_secret: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RotatedWebhookSecretRecord {
    pub webhook: WebhookRecord,
    pub webhook_secret: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhooksResponse {
    #[serde(default)]
    pub webhooks: Vec<WebhookRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpstreamEventSubscriptionRecord {
    pub id: String,
    pub server: String,
    pub event_name: String,
    #[serde(default)]
    pub remote_subscription_id: String,
    pub callback_url: String,
    pub status: String,
    #[serde(default)]
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboundEventSubscriptionRecord {
    pub id: String,
    #[serde(default)]
    pub label: String,
    pub callback_url: String,
    #[serde(default)]
    pub active: bool,
    #[serde(default)]
    pub secret: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerWebhookHint {
    pub signature_header: String,
    pub signature_format: String,
    #[serde(default)]
    pub console_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerMcpSubscribeInfo {
    pub mcp_url: String,
    pub event_name: String,
    pub cli_watch_command: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentServerEventRecord {
    pub id: String,
    pub seq: u64,
    pub event_type: String,
    pub occurred_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerEventsStatusResponse {
    pub server: String,
    pub server_status: String,
    pub ready: bool,
    pub kind: String,
    pub mode: String,
    #[serde(default)]
    pub upstream_subscriptions: Vec<UpstreamEventSubscriptionRecord>,
    #[serde(default)]
    pub webhooks: Vec<WebhookRecord>,
    #[serde(default)]
    pub event_subscriptions: Vec<OutboundEventSubscriptionRecord>,
    #[serde(default)]
    pub recent_events: Vec<RecentServerEventRecord>,
    pub webhook_hint: ServerWebhookHint,
    pub mcp_subscribe: ServerMcpSubscribeInfo,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerEventsSetupResponse {
    pub server: String,
    pub mode: String,
    pub created: bool,
    #[serde(default)]
    pub upstream_subscriptions: Vec<UpstreamEventSubscriptionRecord>,
    #[serde(default)]
    pub webhooks: Vec<WebhookRecord>,
    #[serde(default)]
    pub webhook: Option<WebhookRecord>,
    #[serde(default)]
    pub webhook_secret: Option<String>,
    #[serde(default)]
    pub event_subscription: Option<OutboundEventSubscriptionRecord>,
    pub webhook_hint: ServerWebhookHint,
    pub mcp_subscribe: ServerMcpSubscribeInfo,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerEventsTestResponse {
    pub ok: bool,
    pub server: String,
    pub event_type: String,
    pub event_id: String,
    pub seq: u64,
    pub delivery_id: String,
    pub at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ElicitationAction {
    Accept,
    Decline,
    Cancel,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ElicitationMode {
    Form,
    Url,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ElicitationStatus {
    Pending,
    Accept,
    Decline,
    Cancel,
    Timeout,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ElicitationRecord {
    pub id: String,
    pub server: String,
    pub tool: String,
    pub mode: ElicitationMode,
    pub message: String,
    #[serde(default)]
    pub requested_schema: Option<Value>,
    #[serde(default)]
    pub url: Option<String>,
    pub status: ElicitationStatus,
    pub created_at: String,
    pub expires_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ElicitationsResponse {
    #[serde(default)]
    pub elicitations: Vec<ElicitationRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ElicitationRespondResponse {
    pub ok: bool,
    pub id: String,
    pub action: String,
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

/// Abstraction for `/rpc`, `/resources`, and `/uploads` forwarding from the local Unix socket.
#[async_trait]
pub trait RpcForwarder: Send + Sync {
    async fn call_rpc(&self, req: &RpcRequest) -> Result<RpcResponse>;

    async fn call_resource(&self, _req: &ResourceRequest) -> Result<RpcResponse> {
        Ok(RpcResponse {
            status: 501,
            body: br#"{"error":"resource forwarding not implemented"}"#.to_vec(),
        })
    }

    async fn call_upload(&self, _req: &UploadRequest) -> Result<RpcResponse> {
        Ok(RpcResponse {
            status: 501,
            body: br#"{"error":"upload forwarding not implemented"}"#.to_vec(),
        })
    }
}


