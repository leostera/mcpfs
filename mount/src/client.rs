use std::collections::BTreeMap;
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use async_trait::async_trait;
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::config::{CliConfig, resolve_server_url, validate_name};
use crate::keychain::{TokenStore, token_account_for_config};

#[derive(Debug, thiserror::Error)]
#[error("HTTP {status}: {message}")]
pub struct ApiHttpError {
    pub status: u16,
    pub message: String,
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
#[serde(untagged)]
pub enum AuthServerEntry {
    Named(ServerInfo),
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
        account_url: String,
        api_base: String,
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerInfo {
    pub name: String,
    pub url: String,
    #[serde(default)]
    pub has_headers: bool,
    #[serde(default)]
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapResponse {
    pub user_id: String,
    pub servers_repo: RepoBootstrap,
    pub skills_repo: RepoBootstrap,
    #[serde(default)]
    pub workspaces: Vec<WorkspaceBootstrap>,
    #[serde(default)]
    pub servers: Vec<ServerInfo>,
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
#[serde(rename_all = "camelCase")]
pub struct AddServerResponse {
    pub server: ServerInfo,
    #[serde(default)]
    pub sync: Option<SyncRecord>,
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

/// Abstraction for lazy workspace provisioning (`POST /api/workspaces/:name`),
/// enabling deterministic mocks in unit and simulation tests.
#[async_trait]
pub trait WorkspaceProvisioner: Send + Sync {
    async fn create_workspace(&self, name: &str) -> Result<WorkspaceBootstrap>;
    async fn delete_workspace(&self, name: &str) -> Result<()>;
}

/// Abstraction for `/rpc` forwarding from the local Unix socket to `<worker>/api/rpc`.
#[async_trait]
pub trait RpcForwarder: Send + Sync {
    async fn call_rpc(&self, req: &RpcRequest) -> Result<(u16, Vec<u8>)>;
}

#[derive(Clone)]
pub struct ApiClient {
    worker_url: String,
    api_base: String,
    account: String,
    token_store: Option<Arc<dyn TokenStore>>,
    http: reqwest::Client,
}

impl ApiClient {
    pub fn new(
        worker_url: impl Into<String>,
        account: impl Into<String>,
        token_store: Option<Arc<dyn TokenStore>>,
    ) -> Result<Self> {
        let origin = worker_url.into().trim_end_matches('/').to_string();
        let api_base = format!("{origin}/api");
        Self::with_api_base(origin, api_base, account, token_store)
    }

    pub fn with_api_base(
        worker_url: impl Into<String>,
        api_base: impl Into<String>,
        account: impl Into<String>,
        token_store: Option<Arc<dyn TokenStore>>,
    ) -> Result<Self> {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(60))
            .build()
            .context("build reqwest client")?;
        let origin = worker_url.into().trim_end_matches('/').to_string();
        let resolved_api_base = resolve_server_url(&origin, &api_base.into());
        Ok(Self {
            worker_url: origin,
            api_base: resolved_api_base,
            account: account.into(),
            token_store,
            http,
        })
    }

    pub fn from_config(cfg: &CliConfig, token_store: Arc<dyn TokenStore>) -> Result<Self> {
        Self::with_api_base(
            cfg.worker_url.clone(),
            cfg.effective_api_base(),
            token_account_for_config(Some(cfg)),
            Some(token_store),
        )
    }

    pub fn worker_url(&self) -> &str {
        &self.worker_url
    }

    pub fn api_base(&self) -> &str {
        &self.api_base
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

    async fn send_raw_url(
        &self,
        method: reqwest::Method,
        url: &str,
        body: Option<Value>,
        extra_headers: &[(&str, String)],
        use_device_token: bool,
    ) -> Result<(StatusCode, Vec<u8>)> {
        let mut req = self.http.request(method.clone(), url);
        if let Some(b) = body {
            req = req.json(&b);
        }
        if use_device_token && let Some(tok) = self.load_device_token()? {
            req = req.bearer_auth(tok);
        }
        for (k, v) in extra_headers {
            req = req.header(*k, v);
        }
        let resp = req
            .send()
            .await
            .with_context(|| format!("{method} {url} failed"))?;
        let status = resp.status();
        let bytes = resp.bytes().await?.to_vec();
        Ok((status, bytes))
    }

    async fn send_origin_json<T: for<'de> Deserialize<'de>>(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
        extra_headers: &[(&str, String)],
        use_device_token: bool,
    ) -> Result<T> {
        let url = format!("{}{}", self.worker_url, path);
        let (status, bytes) = self
            .send_raw_url(method.clone(), &url, body, extra_headers, use_device_token)
            .await?;
        if !status.is_success() {
            return Err(format_api_error(status, &bytes));
        }
        serde_json::from_slice(&bytes)
            .with_context(|| format!("invalid JSON response from {method} {path}"))
    }

    async fn send_api_raw(
        &self,
        method: reqwest::Method,
        rel_path: &str,
        body: Option<Value>,
        extra_headers: &[(&str, String)],
        use_device_token: bool,
    ) -> Result<(StatusCode, Vec<u8>)> {
        let url = format!("{}{}", self.api_base, rel_path);
        self.send_raw_url(method, &url, body, extra_headers, use_device_token)
            .await
    }

    async fn send_api_json<T: for<'de> Deserialize<'de>>(
        &self,
        method: reqwest::Method,
        rel_path: &str,
        body: Option<Value>,
        extra_headers: &[(&str, String)],
        use_device_token: bool,
    ) -> Result<T> {
        let (status, bytes) = self
            .send_api_raw(method.clone(), rel_path, body, extra_headers, use_device_token)
            .await?;
        if !status.is_success() {
            return Err(format_api_error(status, &bytes));
        }
        serde_json::from_slice(&bytes)
            .with_context(|| format!("invalid JSON response from {method} {rel_path}"))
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
        self.send_origin_json(
            reqwest::Method::POST,
            "/api/auth/start",
            Some(payload),
            &[],
            false,
        )
        .await
    }

    pub async fn auth_complete_code(
        &self,
        email: &str,
        code: &str,
        device_name: Option<&str>,
    ) -> Result<AuthCompleteResponse> {
        let mut payload = serde_json::json!({
            "email": email,
            "code": code,
        });
        if let Some(name) = device_name
            && !name.is_empty()
        {
            payload["deviceName"] = Value::String(name.to_string());
        }
        self.send_origin_json(
            reqwest::Method::POST,
            "/api/auth/complete",
            Some(payload),
            &[],
            false,
        )
        .await
    }

    pub async fn auth_complete_username(
        &self,
        claim_token: &str,
        username: &str,
        device_name: Option<&str>,
    ) -> Result<AuthCompleteResponse> {
        let mut payload = serde_json::json!({
            "claimToken": claim_token,
            "username": username,
        });
        if let Some(name) = device_name
            && !name.is_empty()
        {
            payload["deviceName"] = Value::String(name.to_string());
        }
        self.send_origin_json(
            reqwest::Method::POST,
            "/api/auth/complete",
            Some(payload),
            &[],
            false,
        )
        .await
    }

    pub async fn login(&self, device_name: &str, auth: &LoginAuth) -> Result<LoginResponse> {
        let mut headers = Vec::new();
        match auth {
            LoginAuth::Access => {
                let jwt = fetch_cloudflared_access_token(&self.worker_url)?;
                headers.push(("Cf-Access-Jwt-Assertion", jwt));
            }
            LoginAuth::AdminToken(tok) if !tok.is_empty() => {
                headers.push(("Authorization", format!("Bearer {tok}")));
            }
            LoginAuth::AdminToken(_) | LoginAuth::Local => {}
        }
        let body = if device_name.is_empty() {
            serde_json::json!({})
        } else {
            serde_json::json!({ "deviceName": device_name })
        };
        self.send_origin_json(reqwest::Method::POST, "/api/login", Some(body), &headers, false)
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

    pub async fn add_server(
        &self,
        name: &str,
        server_url: &str,
        headers: &BTreeMap<String, String>,
        sync: bool,
    ) -> Result<AddServerResponse> {
        validate_name("server", name)?;
        let mut payload = serde_json::json!({
            "url": server_url,
            "sync": sync,
        });
        if !headers.is_empty() {
            payload["headers"] = serde_json::to_value(headers)?;
        }
        let path = format!("/servers/{}", urlencoding::encode(name));
        self.send_api_json(reqwest::Method::POST, &path, Some(payload), &[], true)
            .await
    }

    pub async fn remove_server(&self, name: &str) -> Result<RemoveServerResponse> {
        validate_name("server", name)?;
        let path = format!("/servers/{}", urlencoding::encode(name));
        self.send_api_json(reqwest::Method::DELETE, &path, None, &[], true)
            .await
    }

    pub async fn sync(&self, async_mode: bool) -> Result<SyncRecord> {
        let path = if async_mode { "/sync?async=1" } else { "/sync" };
        self.send_api_json(reqwest::Method::POST, path, None, &[], true)
            .await
    }

    pub async fn list_workspaces(&self) -> Result<WorkspacesResponse> {
        self.send_api_json(reqwest::Method::GET, "/workspaces", None, &[], true)
            .await
    }

    pub async fn revoke_session(&self, device_id: &str) -> Result<()> {
        let path = format!("/sessions/{}", urlencoding::encode(device_id));
        let (status, bytes) = self
            .send_api_raw(reqwest::Method::DELETE, &path, None, &[], true)
            .await?;
        if !status.is_success() {
            return Err(format_api_error(status, &bytes));
        }
        Ok(())
    }

    pub async fn revoke_all_sessions(&self) -> Result<()> {
        let (status, bytes) = self
            .send_api_raw(reqwest::Method::DELETE, "/sessions", None, &[], true)
            .await?;
        if !status.is_success() {
            return Err(format_api_error(status, &bytes));
        }
        Ok(())
    }
}

#[async_trait]
impl WorkspaceProvisioner for ApiClient {
    async fn create_workspace(&self, name: &str) -> Result<WorkspaceBootstrap> {
        validate_name("workspace", name)?;
        let path = format!("/workspaces/{}", urlencoding::encode(name));
        self.send_api_json(reqwest::Method::POST, &path, None, &[], true)
            .await
    }

    async fn delete_workspace(&self, name: &str) -> Result<()> {
        validate_name("workspace", name)?;
        let path = format!("/workspaces/{}", urlencoding::encode(name));
        let (status, bytes) = self
            .send_api_raw(reqwest::Method::DELETE, &path, None, &[], true)
            .await?;
        if !status.is_success() {
            return Err(format_api_error(status, &bytes));
        }
        Ok(())
    }
}

#[async_trait]
impl RpcForwarder for ApiClient {
    async fn call_rpc(&self, req: &RpcRequest) -> Result<(u16, Vec<u8>)> {
        let body = serde_json::to_value(req)?;
        let (status, bytes) = self
            .send_api_raw(reqwest::Method::POST, "/rpc", Some(body), &[], true)
            .await?;
        Ok((status.as_u16(), bytes))
    }
}

fn format_api_error(status: StatusCode, bytes: &[u8]) -> anyhow::Error {
    let message = if let Ok(val) = serde_json::from_slice::<Value>(bytes)
        && let Some(msg) = val.get("error").and_then(Value::as_str)
        && !msg.is_empty()
    {
        msg.to_string()
    } else {
        String::from_utf8_lossy(bytes).trim().to_string()
    };
    anyhow::Error::new(ApiHttpError {
        status: status.as_u16(),
        message,
    })
}

pub fn fetch_cloudflared_access_token(app_url: &str) -> Result<String> {
    let out = Command::new("cloudflared")
        .args(["access", "token", &format!("-app={app_url}")])
        .output()
        .context("failed to run `cloudflared access token`")?;
    if !out.status.success() {
        let msg = String::from_utf8_lossy(&out.stderr);
        bail!(
            "cloudflared access token failed (try `mcpfs login {app_url} --access`): {}",
            msg.trim()
        );
    }
    let tok = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if tok.is_empty() {
        bail!("cloudflared returned empty Access token for {app_url}");
    }
    Ok(tok)
}

pub fn run_cloudflared_login(app_url: &str) -> Result<()> {
    let status = Command::new("cloudflared")
        .args(["access", "login", app_url])
        .status()
        .context("failed to run `cloudflared access login`")?;
    if !status.success() {
        bail!("cloudflared access login exited with {status}");
    }
    Ok(())
}
