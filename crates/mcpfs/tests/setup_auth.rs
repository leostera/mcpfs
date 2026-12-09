use std::io::{self, BufRead, Cursor, Read, Write};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};

use mcpfs::auth_flow::{
    CodeSource, LoopbackAuthListener, StdinLineReader, generate_state_nonce, normalize_pasted_code,
    wait_for_auth_code,
};
use mcpfs::client::{
    ApiClient, ApiHttpError, AuthCodeCompletion, AuthCompleteResponse, RpcForwarder, RpcRequest,
    UsernameClaimCompletion,
};
use mcpfs::config::{
    CliConfig, DEFAULT_SERVER_URL, ServerOrigin, default_account_url, resolve_server_url,
    save_config,
};
use mcpfs::keychain::{MemoryTokenStore, SecretToken, TokenStore};

struct MockAuthServer {
    base_url: String,
    seen_paths: Arc<Mutex<Vec<String>>>,
    seen_callbacks: Arc<Mutex<Vec<(String, String)>>>,
    shutdown_tx: Option<tokio::sync::oneshot::Sender<()>>,
}

impl Drop for MockAuthServer {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
    }
}

#[derive(Clone, Copy)]
enum MockUserMode {
    ExistingUser,
    NewUser,
}

async fn start_mock_auth_server(mode: MockUserMode) -> MockAuthServer {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let base_url = format!("http://127.0.0.1:{port}");
    let seen_paths = Arc::new(Mutex::new(Vec::new()));
    let seen_callbacks = Arc::new(Mutex::new(Vec::new()));
    let (shutdown_tx, mut shutdown_rx) = tokio::sync::oneshot::channel();

    let paths_ref = seen_paths.clone();
    let cb_ref = seen_callbacks.clone();
    let origin = base_url.clone();

    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut shutdown_rx => break,
                accepted = listener.accept() => {
                    let Ok((mut stream, _)) = accepted else {
                        continue;
                    };
                    let paths = paths_ref.clone();
                    let callbacks = cb_ref.clone();
                    let origin = origin.clone();
                    tokio::spawn(async move {
                        let _ = handle_mock_request(&mut stream, &origin, mode, paths, callbacks).await;
                    });
                }
            }
        }
    });

    MockAuthServer {
        base_url,
        seen_paths,
        seen_callbacks,
        shutdown_tx: Some(shutdown_tx),
    }
}

async fn handle_mock_request(
    stream: &mut TcpStream,
    origin: &str,
    mode: MockUserMode,
    seen_paths: Arc<Mutex<Vec<String>>>,
    seen_callbacks: Arc<Mutex<Vec<(String, String)>>>,
) -> anyhow::Result<()> {
    let mut reader = BufReader::new(stream);
    let mut req_line = String::new();
    if reader.read_line(&mut req_line).await? == 0 {
        return Ok(());
    }
    let parts: Vec<&str> = req_line.split_whitespace().collect();
    if parts.len() < 2 {
        return Ok(());
    }
    let method = parts[0].to_string();
    let target = parts[1].to_string();
    let path = target.split('?').next().unwrap_or(&target).to_string();

    let mut content_length = 0usize;
    let mut auth_header = String::new();
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).await?;
        if n == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                content_length = v.trim().parse().unwrap_or(0);
            } else if k.trim().eq_ignore_ascii_case("authorization") {
                auth_header = v.trim().to_string();
            }
        }
    }

    let mut body_bytes = vec![0u8; content_length];
    if content_length > 0 {
        reader.read_exact(&mut body_bytes).await?;
    }
    let body: Value = serde_json::from_slice(&body_bytes).unwrap_or(json!({}));
    seen_paths.lock().unwrap().push(format!("{method} {path}"));

    let (status, resp) = match (method.as_str(), path.as_str()) {
        ("POST", "/api/auth/start") => {
            if let (Some(cb), Some(st)) = (
                body.get("callbackUrl").and_then(Value::as_str),
                body.get("state").and_then(Value::as_str),
            ) {
                seen_callbacks
                    .lock()
                    .unwrap()
                    .push((cb.to_string(), st.to_string()));
            }
            (
                200,
                json!({
                    "ok": true,
                    "expiresInSeconds": 600,
                    "devCode": "424242"
                }),
            )
        }
        ("POST", "/api/auth/complete") => {
            if let Some(claim_token) = body.get("claimToken").and_then(Value::as_str) {
                let username = body.get("username").and_then(Value::as_str).unwrap_or("");
                if claim_token != "claim_test_token" {
                    (401, json!({ "error": "invalid claim token" }))
                } else if username == "taken" {
                    (409, json!({ "error": "username already taken" }))
                } else if username.len() < 3 || username.contains('!') {
                    (400, json!({ "error": "must be 3-32 lowercase letters, digits, or hyphens" }))
                } else {
                    (
                        200,
                        json!({
                            "status": "authenticated",
                            "username": username,
                            "accountUrl": format!("{origin}/u/{username}"),
                            "token": "mcpfs_dev_bmV3dXNlcg.secret123456",
                            "expiresAt": "2099-01-01T00:00:00Z",
                            "servers": []
                        }),
                    )
                }
            } else {
                let email = body.get("email").and_then(Value::as_str).unwrap_or("");
                let code = body.get("code").and_then(Value::as_str).unwrap_or("");
                if code != "424242" {
                    (401, json!({ "error": "invalid verification code" }))
                } else {
                    match mode {
                        MockUserMode::ExistingUser => (
                            200,
                            json!({
                                "status": "authenticated",
                                "username": "alice",
                                "accountUrl": format!("{origin}/u/alice"),
                                "token": "mcpfs_dev_YWxpY2U.secret123456",
                                "expiresAt": "2099-01-01T00:00:00Z",
                                "servers": [
                                    { "name": "linear", "url": "https://mcp.linear.app/mcp", "hasHeaders": true },
                                    { "name": "github", "url": "https://api.githubcopilot.com/mcp", "hasHeaders": true }
                                ]
                            }),
                        ),
                        MockUserMode::NewUser => (
                            200,
                            json!({
                                "status": "needs_username",
                                "email": email,
                                "claimToken": "claim_test_token",
                                "suggestedUsername": "newbie"
                            }),
                        ),
                    }
                }
            }
        }
        ("POST", "/api/auth/web-handoff") => {
            if auth_header != "Bearer mcpfs_dev_YWxpY2U.secret123456"
                && auth_header != "Bearer mcpfs_dev_bmV3dXNlcg.secret123456"
            {
                (401, json!({ "error": "unauthorized" }))
            } else {
                (
                    200,
                    json!({
                        "webLoginUrl": format!("{origin}/auth/session?t=handoff_test_token"),
                        "expiresAt": "2099-01-01T00:00:00Z"
                    }),
                )
            }
        }
        ("GET", "/api/whoami") => {
            if auth_header != "Bearer mcpfs_dev_YWxpY2U.secret123456" {
                (401, json!({ "error": "unauthorized" }))
            } else {
                (
                    200,
                    json!({
                        "ok": true,
                        "userId": "alice",
                        "authMode": "device",
                        "deviceId": "dev_alice"
                    }),
                )
            }
        }
        ("GET", "/api/servers") => {
            if auth_header != "Bearer mcpfs_dev_YWxpY2U.secret123456" {
                (401, json!({ "error": "unauthorized" }))
            } else {
                (
                    200,
                    json!({
                        "servers": [
                            {
                                "name": "linear",
                                "url": "https://mcp.linear.app/mcp",
                                "hasHeaders": false,
                                "code": "needs_sign_in",
                                "signInUrl": "/api/oauth/linear/start"
                            },
                            {
                                "name": "github",
                                "url": "https://api.githubcopilot.com/mcp",
                                "hasHeaders": true
                            }
                        ]
                    }),
                )
            }
        }
        ("POST", "/api/servers/internal") => {
            if auth_header != "Bearer mcpfs_dev_YWxpY2U.secret123456" {
                (401, json!({ "error": "unauthorized" }))
            } else {
                let has_service_token = body
                    .get("headers")
                    .and_then(|h| h.get("CF-Access-Client-Id"))
                    .and_then(Value::as_str)
                    .is_some()
                    && body
                        .get("headers")
                        .and_then(|h| h.get("CF-Access-Client-Secret"))
                        .and_then(Value::as_str)
                        .is_some();
                if has_service_token {
                    (
                        200,
                        json!({
                            "server": {
                                "name": "internal",
                                "url": "https://internal.example.com/mcp",
                                "hasHeaders": true,
                                "status": "ready"
                            }
                        }),
                    )
                } else {
                    (
                        401,
                        json!({
                            "code": "cloudflare_access_required",
                            "error": "Cloudflare Access authentication required",
                            "url": "https://internal.example.com/mcp"
                        }),
                    )
                }
            }
        }
        ("POST", "/api/servers/cf") => {
            if auth_header != "Bearer mcpfs_dev_YWxpY2U.secret123456" {
                (401, json!({ "error": "unauthorized" }))
            } else {
                (
                    202,
                    json!({
                        "status": "pending_auth",
                        "server": "cf",
                        "flowId": "flow_cf_ok",
                        "signInUrl": "/api/auth/mcp/start?flow=flow_cf_ok",
                        "expiresInSeconds": 300
                    }),
                )
            }
        }
        ("POST", "/api/servers/expired") => {
            if auth_header != "Bearer mcpfs_dev_YWxpY2U.secret123456" {
                (401, json!({ "error": "unauthorized" }))
            } else {
                (
                    202,
                    json!({
                        "status": "pending_auth",
                        "server": "expired",
                        "flowId": "flow_expired",
                        "signInUrl": "/api/auth/mcp/start?flow=flow_expired",
                        "expiresInSeconds": 300
                    }),
                )
            }
        }
        ("GET", "/api/auth/mcp/status") => {
            if auth_header != "Bearer mcpfs_dev_YWxpY2U.secret123456" {
                (401, json!({ "error": "unauthorized" }))
            } else if target.contains("flow=flow_expired") {
                (200, json!({ "status": "expired", "server": "expired" }))
            } else if target.contains("flow=flow_cf_ok") {
                let polls = seen_paths
                    .lock()
                    .unwrap()
                    .iter()
                    .filter(|p| p.as_str() == "GET /api/auth/mcp/status")
                    .count();
                if polls < 3 {
                    (200, json!({ "status": "pending", "server": "cf" }))
                } else {
                    (
                        200,
                        json!({
                            "status": "ready",
                            "server": "cf",
                            "toolsCount": 7
                        }),
                    )
                }
            } else {
                (404, json!({ "error": "unknown flow" }))
            }
        }
        ("POST", "/api/servers/linear") => {
            if auth_header != "Bearer mcpfs_dev_YWxpY2U.secret123456" {
                (401, json!({ "error": "unauthorized" }))
            } else {
                (
                    200,
                    json!({
                        "code": "needs_sign_in",
                        "signInUrl": "/api/oauth/linear/start",
                        "server": {
                            "name": "linear",
                            "url": "https://mcp.linear.app/mcp",
                            "hasHeaders": false,
                            "code": "needs_sign_in",
                            "signInUrl": "/api/oauth/linear/start"
                        }
                    }),
                )
            }
        }
        ("POST", "/api/servers/notion") => {
            if auth_header != "Bearer mcpfs_dev_YWxpY2U.secret123456" {
                (401, json!({ "error": "unauthorized" }))
            } else {
                (
                    401,
                    json!({
                        "error": "sign in required",
                        "code": "needs_sign_in",
                        "signInUrl": "https://alice.mcpfs.xyz/oauth/notion/start"
                    }),
                )
            }
        }
        ("POST", "/api/sync") => {
            if auth_header != "Bearer mcpfs_dev_YWxpY2U.secret123456" {
                (401, json!({ "error": "unauthorized" }))
            } else {
                (200, json!({ "changed": true, "commit": "abc123" }))
            }
        }
        ("POST", "/api/rpc") => {
            if auth_header != "Bearer mcpfs_dev_YWxpY2U.secret123456" {
                (401, json!({ "error": "unauthorized" }))
            } else {
                (200, json!({ "ok": true, "tenant": "alice" }))
            }
        }
        _ => (404, json!({ "error": format!("unhandled {method} {path}") })),
    };

    let bytes = serde_json::to_vec(&resp)?;
    let stream = reader.into_inner();
    let head = format!(
        "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        bytes.len()
    );
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(&bytes).await?;
    stream.flush().await?;
    Ok(())
}

#[test]
fn state_nonce_and_code_normalization() {
    let a = generate_state_nonce().unwrap();
    let b = generate_state_nonce().unwrap();
    assert_eq!(a.len(), 48);
    assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
    assert_ne!(a, b);

    assert_eq!(normalize_pasted_code("  123456\n"), "123456");
    assert_eq!(normalize_pasted_code("123 456"), "123456");
    assert_eq!(normalize_pasted_code("123-456"), "123456");
    assert_eq!(normalize_pasted_code("   \n"), "");

    assert_eq!(DEFAULT_SERVER_URL, "https://mcpfs.xyz");
    assert_eq!(
        default_account_url(ServerOrigin("https://mcpfs.xyz"), "leo"),
        "https://leo.mcpfs.xyz"
    );
    assert_eq!(
        default_account_url(ServerOrigin("http://127.0.0.1:8787"), "leo"),
        "http://127.0.0.1:8787/u/leo"
    );
    assert_eq!(
        resolve_server_url(ServerOrigin("https://mcpfs.xyz/"), "/api/oauth/linear/start/"),
        "https://mcpfs.xyz/api/oauth/linear/start"
    );
    assert_eq!(
        resolve_server_url(ServerOrigin("https://mcpfs.xyz"), "https://leo.mcpfs.xyz/"),
        "https://leo.mcpfs.xyz"
    );
    assert_eq!(
        mcpfs::config::dashboard_url_for_config(&CliConfig {
            worker_url: "https://mcpfs.xyz".into(),
            account_url: Some("https://leo.mcpfs.xyz".into()),
            user_id: Some("leo".into()),
            device_id: None,
            device_name: None,
            mount_point: None,
        }),
        "https://leo.mcpfs.xyz/mcp_servers"
    );
    assert_eq!(
        mcpfs::config::dashboard_url_for_config(&CliConfig {
            worker_url: "http://127.0.0.1:8787/".into(),
            account_url: None,
            user_id: Some("leo".into()),
            device_id: None,
            device_name: None,
            mount_point: None,
        }),
        "http://127.0.0.1:8787/mcp_servers"
    );
}

#[tokio::test]
async fn loopback_callback_rejects_bad_state_and_accepts_valid_click() {
    let listener = LoopbackAuthListener::bind().await.unwrap();
    let cb_url = listener.callback_url().to_string();
    let expected_state = listener.state().to_string();

    // Closed stdin (EOF) must NOT abort the race before the loopback click arrives.
    let mut stdin = StdinLineReader::from_reader(Cursor::new(Vec::<u8>::new()));
    let race = tokio::spawn(async move {
        wait_for_auth_code(listener, &mut stdin, Duration::from_secs(5)).await
    });

    let http = reqwest::Client::new();

    // 1. /favicon.ico -> 404, listener stays alive
    let base_origin = cb_url.trim_end_matches("/callback");
    let fav = http
        .get(format!("{base_origin}/favicon.ico"))
        .send()
        .await
        .unwrap();
    assert_eq!(fav.status(), 404);

    // 2. Wrong state -> 400, listener stays alive
    let bad = http
        .get(format!("{cb_url}?code=999999&state=wrongstate"))
        .send()
        .await
        .unwrap();
    assert_eq!(bad.status(), 400);

    // 2b. Duplicate state / code parameter pollution -> 400, listener stays alive
    let dup = http
        .get(format!(
            "{cb_url}?code=123456&code=999999&state={expected_state}"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(dup.status(), 400);

    // 3. Valid state + code -> CallbackHandoff redirects waiting tab via 302 Found
    let no_redirect_http = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let click_task = tokio::spawn({
        let url = format!("{cb_url}?code=123456&state={expected_state}");
        async move { no_redirect_http.get(url).send().await.unwrap() }
    });

    let outcome = race.await.unwrap().unwrap();
    assert_eq!(outcome.code(), "123456");
    assert!(outcome.is_callback());
    outcome
        .take_handoff()
        .expect("callback must provide handoff responder")
        .redirect("https://alice.mcpfs.xyz/auth/session?t=tok_123")
        .await;

    let resp = click_task.await.unwrap();
    assert_eq!(resp.status(), 302);
    assert_eq!(
        resp.headers()
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok()),
        Some("https://alice.mcpfs.xyz/auth/session?t=tok_123")
    );
}

#[tokio::test]
async fn loopback_callback_fallback_renders_success_html() {
    let listener = LoopbackAuthListener::bind().await.unwrap();
    let cb_url = listener.callback_url().to_string();
    let expected_state = listener.state().to_string();

    let mut stdin = StdinLineReader::from_reader(Cursor::new(Vec::<u8>::new()));
    let race = tokio::spawn(async move {
        wait_for_auth_code(listener, &mut stdin, Duration::from_secs(5)).await
    });

    let click_task = tokio::spawn({
        let url = format!("{cb_url}?code=777888&state={expected_state}");
        async move { reqwest::Client::new().get(url).send().await.unwrap() }
    });

    let outcome = race.await.unwrap().unwrap();
    assert_eq!(outcome.code(), "777888");
    outcome
        .take_handoff()
        .expect("callback must provide handoff responder")
        .finish_success_page()
        .await;

    let ok = click_task.await.unwrap();
    assert_eq!(ok.status(), 200);
    let html = ok.text().await.unwrap();
    assert!(
        html.contains("Signed in! You can close this tab and return to your terminal."),
        "unexpected callback HTML: {html}"
    );
}

/// Reader backed by a channel so tests can send lines at controlled times.
struct ChannelBufReader {
    rx: std::sync::mpsc::Receiver<String>,
    buf: Vec<u8>,
    pos: usize,
}

impl Read for ChannelBufReader {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if self.pos >= self.buf.len() {
            match self.rx.recv() {
                Ok(s) => {
                    self.buf = s.into_bytes();
                    self.pos = 0;
                }
                Err(_) => return Ok(0),
            }
        }
        let n = (self.buf.len() - self.pos).min(out.len());
        out[..n].copy_from_slice(&self.buf[self.pos..self.pos + n]);
        self.pos += n;
        Ok(n)
    }
}

impl BufRead for ChannelBufReader {
    fn fill_buf(&mut self) -> io::Result<&[u8]> {
        if self.pos >= self.buf.len() {
            match self.rx.recv() {
                Ok(s) => {
                    self.buf = s.into_bytes();
                    self.pos = 0;
                }
                Err(_) => return Ok(&[]),
            }
        }
        Ok(&self.buf[self.pos..])
    }

    fn consume(&mut self, amt: usize) {
        self.pos = (self.pos + amt).min(self.buf.len());
    }
}

#[tokio::test]
async fn stdin_paste_wins_race_and_subsequent_prompt_still_works_after_callback() {
    // Part A: Manual code paste wins over loopback listener
    let listener = LoopbackAuthListener::bind().await.unwrap();
    let mut stdin = StdinLineReader::from_reader(Cursor::new(b"\n  654 321 \n".to_vec()));
    let res = wait_for_auth_code(listener, &mut stdin, Duration::from_secs(5))
        .await
        .unwrap();
    assert!(matches!(
        res,
        CodeSource::ManualInput(ref c) if c == "654321"
    ));

    // Part B: Loopback callback wins, then follow-up username read STILL receives input
    let listener = LoopbackAuthListener::bind().await.unwrap();
    let cb_url = listener.callback_url().to_string();
    let state = listener.state().to_string();
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    let mut stdin = StdinLineReader::from_reader(ChannelBufReader {
        rx,
        buf: Vec::new(),
        pos: 0,
    });

    let http = reqwest::Client::new();
    let click_task = tokio::spawn(async move {
        http.get(format!("{cb_url}?code=424242&state={state}"))
            .send()
            .await
            .unwrap()
    });

    let res = wait_for_auth_code(listener, &mut stdin, Duration::from_secs(5))
        .await
        .unwrap();
    assert_eq!(res.code(), "424242");
    assert!(res.is_callback());
    res.take_handoff()
        .expect("callback handoff")
        .finish_success_page()
        .await;
    assert_eq!(click_task.await.unwrap().status(), 200);

    // Now simulate the user typing a username at Step 7 — must not be stolen!
    tx.send("leostera\n".to_string()).unwrap();
    let next = stdin.next_line().await.unwrap();
    assert_eq!(next.as_deref(), Some("leostera\n"));
}

#[tokio::test]
async fn auth_contract_and_direct_api_routing() {
    let srv = start_mock_auth_server(MockUserMode::ExistingUser).await;
    let client = ApiClient::new(&srv.base_url, "", None).unwrap();

    let start = client
        .auth_start(
            "alice@example.com",
            Some("http://127.0.0.1:43210/callback"),
            Some("state123"),
        )
        .await
        .unwrap();
    assert!(start.ok);
    assert_eq!(start.expires_in_seconds, 600);
    assert_eq!(start.dev_code.as_deref(), Some("424242"));

    let complete = client
        .auth_complete_code(AuthCodeCompletion {
            email: "alice@example.com",
            code: "424242",
            device_name: Some("macbook"),
        })
        .await
        .unwrap();
    let AuthCompleteResponse::Authenticated {
        username,
        account_url,
        token,
        servers,
        ..
    } = complete
    else {
        panic!("expected authenticated response");
    };
    assert_eq!(username, "alice");
    assert_eq!(account_url, format!("{}/u/alice", srv.base_url));
    assert_eq!(servers.len(), 2);
    assert_eq!(servers[0].name(), "linear");
    assert_eq!(servers[1].name(), "github");

    // Save token in memory store and verify all subsequent API calls route directly to /api/*
    let store = Arc::new(MemoryTokenStore::new());
    store.save("alice", &SecretToken::new(token)).unwrap();
    let cfg = CliConfig {
        worker_url: srv.base_url.clone(),
        account_url: Some(account_url),
        user_id: Some("alice".into()),
        device_id: None,
        device_name: Some("macbook".into()),
        mount_point: Some("/Volumes/mcpfs".into()),
    };
    let authed = ApiClient::from_config(&cfg, store).unwrap();

    let who = authed.whoami().await.unwrap();
    assert_eq!(who.user_id, "alice");

    let list = authed.list_servers().await.unwrap();
    assert_eq!(list.servers.len(), 2);
    assert!(list.servers[0].needs_sign_in());
    assert!(!list.servers[1].needs_sign_in());

    let rpc_resp = authed
        .call_rpc(&RpcRequest {
            server: "linear".into(),
            tool: "list_issues".into(),
            arguments: None,
        })
        .await
        .unwrap();
    assert_eq!(rpc_resp.status, 200);
    let rpc_json: Value = serde_json::from_slice(&rpc_resp.body).unwrap();
    assert_eq!(rpc_json["tenant"], "alice");

    let paths = srv.seen_paths.lock().unwrap().clone();
    assert!(paths.contains(&"POST /api/auth/start".to_string()));
    assert!(paths.contains(&"POST /api/auth/complete".to_string()));
    assert!(paths.contains(&"GET /api/whoami".to_string()));
    assert!(paths.contains(&"GET /api/servers".to_string()));
    assert!(paths.contains(&"POST /api/rpc".to_string()));
    assert!(paths.iter().all(|p| !p.contains("/u/")));
}

#[tokio::test]
async fn new_user_username_claim_handles_409_and_400_typed_errors() {
    let srv = start_mock_auth_server(MockUserMode::NewUser).await;
    let client = ApiClient::new(&srv.base_url, "", None).unwrap();

    let step_a = client
        .auth_complete_code(AuthCodeCompletion {
            email: "newbie@example.com",
            code: "424242",
            device_name: Some("laptop"),
        })
        .await
        .unwrap();
    let AuthCompleteResponse::NeedsUsername {
        claim_token,
        suggested_username,
        ..
    } = step_a
    else {
        panic!("expected needs_username");
    };
    assert_eq!(suggested_username, "newbie");

    let err_409 = client
        .auth_complete_username(UsernameClaimCompletion {
            claim_token: &claim_token,
            username: "taken",
            device_name: Some("laptop"),
        })
        .await
        .unwrap_err();
    assert_eq!(
        err_409.downcast_ref::<ApiHttpError>().map(|e| e.status),
        Some(409)
    );

    let err_400 = client
        .auth_complete_username(UsernameClaimCompletion {
            claim_token: &claim_token,
            username: "bad!",
            device_name: Some("laptop"),
        })
        .await
        .unwrap_err();
    assert_eq!(
        err_400.downcast_ref::<ApiHttpError>().map(|e| e.status),
        Some(400)
    );

    let ok = client
        .auth_complete_username(UsernameClaimCompletion {
            claim_token: &claim_token,
            username: "leostera",
            device_name: Some("laptop"),
        })
        .await
        .unwrap();
    match ok {
        AuthCompleteResponse::Authenticated {
            username,
            account_url,
            ..
        } => {
            assert_eq!(username, "leostera");
            assert!(account_url.ends_with("/u/leostera"));
        }
        _ => panic!("expected authenticated after valid username claim"),
    }
}

#[tokio::test]
async fn cli_setup_end_to_end_new_user_retries_409_and_has_clean_user_output() {
    let srv = start_mock_auth_server(MockUserMode::NewUser).await;
    let xdg = TempDir::new().unwrap();
    let bin = env!("CARGO_BIN_EXE_mcpfs");

    let mut child = Command::new(bin)
        .args([
            "setup",
            "--server",
            &srv.base_url,
            "--email",
            "newbie@example.com",
            "--no-mount",
            "--no-launchagent",
        ])
        .env("HOME", xdg.path())
        .env("XDG_CONFIG_HOME", xdg.path())
        .env("MCPFS_TOKEN_STORE", "memory")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn mcpfs setup");

    // Feed: pasted code -> taken username (409) -> invalid username (400) -> valid username
    {
        let mut stdin = child.stdin.take().unwrap();
        writeln!(stdin, "424242").unwrap();
        writeln!(stdin, "taken").unwrap();
        writeln!(stdin, "bad!").unwrap();
        writeln!(stdin, "leostera").unwrap();
    }

    let output = tokio::task::spawn_blocking(move || child.wait_with_output())
        .await
        .unwrap()
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        output.status.success(),
        "mcpfs setup failed:\nstdout:\n{stdout}\nstderr:\n{stderr}"
    );

    assert!(stdout.contains("Check your inbox — click the sign-in link or paste the code below."));
    assert!(stdout.contains("already taken"));
    assert!(stdout.contains("Invalid username"));
    assert!(stdout.contains(&format!("✓ Signed in as leostera ({}/u/leostera)", srv.base_url)));
    assert!(stdout.contains("✓ Installed agent skill (~/.agents/skills/mcpfs/SKILL.md)"));
    let installed_skill = xdg.path().join(".agents/skills/mcpfs/SKILL.md");
    assert!(
        installed_skill.exists(),
        "setup must install ~/.agents/skills/mcpfs/SKILL.md by default"
    );

    // Verify ZERO infrastructure jargon leaks into normal CLI output!
    let lower = stdout.to_ascii_lowercase();
    for forbidden in [
        "cloudflare",
        "artifacts",
        "durable object",
        "nfsv3",
        "keychain",
        "launchagent",
        "mcpfsd",
        "worker",
    ] {
        assert!(
            !lower.contains(forbidden),
            "CLI output must not mention {forbidden:?}:\n{stdout}"
        );
    }

    // Verify saved config.json stores display accountUrl and zero token/apiBase!
    let cfg_path = xdg.path().join("mcpfs").join("config.json");
    let cfg_raw = std::fs::read_to_string(&cfg_path).unwrap();
    assert!(!cfg_raw.contains("token"));
    assert!(!cfg_raw.contains("apiBase"));
    let cfg: CliConfig = serde_json::from_str(&cfg_raw).unwrap();
    assert_eq!(cfg.user_id.as_deref(), Some("leostera"));
    assert_eq!(
        cfg.account_url.as_deref(),
        Some(format!("{}/u/leostera", srv.base_url).as_str())
    );
}

#[tokio::test]
async fn cli_setup_end_to_end_existing_user_via_loopback_click_and_clean_help() {
    let srv = start_mock_auth_server(MockUserMode::ExistingUser).await;
    let xdg = TempDir::new().unwrap();
    let bin = env!("CARGO_BIN_EXE_mcpfs");

    // 1. Verify `mcpfs --help` has zero infrastructure jargon (except the explicit
    //    `create-worker` self-hosting subcommand name itself).
    let help = Command::new(bin).arg("--help").output().unwrap();
    assert!(help.status.success());
    let help_text = String::from_utf8_lossy(&help.stdout).to_ascii_lowercase();
    for forbidden in [
        "cloudflare",
        "artifacts",
        "durable object",
        "nfsv3",
        "keychain",
        "launchagent",
        "mcpfsd",
    ] {
        assert!(
            !help_text.contains(forbidden),
            "help output must not mention {forbidden:?}:\n{}",
            String::from_utf8_lossy(&help.stdout)
        );
    }
    let help_without_create_worker = help_text.replace("create-worker", "");
    assert!(
        !help_without_create_worker.contains("worker"),
        "help output must not mention \"worker\" outside create-worker:\n{}",
        String::from_utf8_lossy(&help.stdout)
    );

    // 2. Run `mcpfs setup` with /dev/null stdin and complete via 1-click loopback callback
    let callbacks = srv.seen_callbacks.clone();
    let child = Command::new(bin)
        .args([
            "setup",
            "--server",
            &srv.base_url,
            "--email",
            "alice@example.com",
            "--no-mount",
            "--no-launchagent",
            "--no-skill",
        ])
        .env("HOME", xdg.path())
        .env("XDG_CONFIG_HOME", xdg.path())
        .env("MCPFS_TOKEN_STORE", "memory")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn mcpfs setup");

    // Wait for POST /api/auth/start to record callbackUrl & state, then simulate clicking the email link
    let (cb_url, state) = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(pair) = callbacks.lock().unwrap().first().cloned() {
                return pair;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("expected auth/start callback registration");

    let no_redirect = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let click_resp = no_redirect
        .get(format!("{cb_url}?code=424242&state={state}"))
        .send()
        .await
        .unwrap();
    assert_eq!(click_resp.status(), 302);
    assert_eq!(
        click_resp
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok()),
        Some(format!("{}/auth/session?t=handoff_test_token", srv.base_url).as_str())
    );
    assert!(
        srv.seen_paths
            .lock()
            .unwrap()
            .iter()
            .any(|p| p == "POST /api/auth/web-handoff"),
        "expected setup to call POST /api/auth/web-handoff for browser redirect"
    );

    let output = tokio::task::spawn_blocking(move || child.wait_with_output())
        .await
        .unwrap()
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        output.status.success(),
        "mcpfs setup failed:\nstdout:\n{stdout}\nstderr:\n{stderr}"
    );
    assert!(stdout.contains(&format!("✓ Signed in as alice ({}/u/alice)", srv.base_url)));
    assert!(
        !xdg.path().join(".agents/skills/mcpfs/SKILL.md").exists(),
        "--no-skill must skip installing SKILL.md"
    );
}

#[test]
fn cli_skill_prints_and_installs_clean_agent_skill() {
    let home = TempDir::new().unwrap();
    std::fs::create_dir_all(home.path().join(".claude")).unwrap();
    std::fs::create_dir_all(home.path().join(".pi/agent")).unwrap();
    let bin = env!("CARGO_BIN_EXE_mcpfs");

    // 1. `mcpfs skill` prints bundled SKILL.md with valid YAML frontmatter & zero infra jargon
    let printed = Command::new(bin).arg("skill").output().unwrap();
    assert!(printed.status.success());
    let skill_md = String::from_utf8_lossy(&printed.stdout);
    assert!(skill_md.starts_with("---\nname: mcpfs\n"));
    assert!(skill_md.contains("/Volumes/mcpfs/servers"));
    assert!(skill_md.contains("/Volumes/mcpfs/skills/"));
    assert!(skill_md.contains("/Volumes/mcpfs/workspace/"));
    assert!(skill_md.contains("codemode"));
    assert!(!skill_md.contains("node -e"));
    let lower = skill_md.to_ascii_lowercase();
    for forbidden in [
        "cloudflare",
        "artifacts",
        "durable object",
        "nfsv3",
        "keychain",
        "launchagent",
        "mcpfsd",
        "worker",
    ] {
        assert!(
            !lower.contains(forbidden),
            "SKILL.md must not contain internal jargon {forbidden:?}"
        );
    }

    // 2. `mcpfs skill --install` writes to ~/.agents, ~/.claude, and ~/.pi/agent
    let installed = Command::new(bin)
        .args(["skill", "--install"])
        .env("HOME", home.path())
        .output()
        .unwrap();
    assert!(
        installed.status.success(),
        "mcpfs skill --install failed: {}",
        String::from_utf8_lossy(&installed.stderr)
    );
    let out = String::from_utf8_lossy(&installed.stdout);
    assert!(out.contains("✓ Installed agent skill"));
    for rel in [
        ".agents/skills/mcpfs/SKILL.md",
        ".claude/skills/mcpfs/SKILL.md",
        ".pi/agent/skills/mcpfs/SKILL.md",
    ] {
        let p = home.path().join(rel);
        assert!(p.exists(), "expected installed skill at {}", p.display());
        assert_eq!(std::fs::read_to_string(&p).unwrap(), skill_md);
    }
}

#[tokio::test]
async fn cli_add_and_ls_render_clean_needs_sign_in_urls() {
    let srv = start_mock_auth_server(MockUserMode::ExistingUser).await;
    let xdg = TempDir::new().unwrap();
    let bin = env!("CARGO_BIN_EXE_mcpfs");

    let cfg = CliConfig {
        worker_url: srv.base_url.clone(),
        account_url: Some("https://alice.mcpfs.xyz".into()),
        user_id: Some("alice".into()),
        device_id: Some("dev_alice".into()),
        device_name: Some("macbook".into()),
        mount_point: Some("/Volumes/mcpfs".into()),
    };
    let cfg_dir = xdg.path().join("mcpfs");
    std::fs::create_dir_all(&cfg_dir).unwrap();
    let cfg_path = cfg_dir.join("config.json");
    std::fs::write(&cfg_path, serde_json::to_vec_pretty(&cfg).unwrap()).unwrap();
    let _ = save_config; // keep helper referenced for type checks

    // 1. `mcpfs add` handling legacy 200 OK + code: "needs_sign_in" (no flowId)
    // Must NOT print a success checkmark prematurely.
    let xdg_path = xdg.path().to_path_buf();
    let add_linear = tokio::task::spawn_blocking(move || {
        Command::new(bin)
            .args(["add", "linear", "https://mcp.linear.app/mcp"])
            .env("XDG_CONFIG_HOME", &xdg_path)
            .env("MCPFS_TOKEN", "mcpfs_dev_YWxpY2U.secret123456")
            .env("MCPFS_NO_BROWSER", "1")
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    let add_linear_out = String::from_utf8_lossy(&add_linear.stdout);
    assert!(
        add_linear.status.success(),
        "mcpfs add linear failed: {}",
        String::from_utf8_lossy(&add_linear.stderr)
    );
    assert!(
        !add_linear_out.contains("✓ Added"),
        "pending sign-in must not print premature checkmark:\n{add_linear_out}"
    );
    assert!(add_linear_out.contains(&format!(
        "Sign in to connect linear: {}/api/oauth/linear/start",
        srv.base_url
    )));

    // 2. `mcpfs add` handling 401 + code: "needs_sign_in" with absolute signInUrl
    let xdg_path = xdg.path().to_path_buf();
    let add_notion = tokio::task::spawn_blocking(move || {
        Command::new(bin)
            .args(["add", "notion", "https://mcp.notion.com/mcp"])
            .env("XDG_CONFIG_HOME", &xdg_path)
            .env("MCPFS_TOKEN", "mcpfs_dev_YWxpY2U.secret123456")
            .env("MCPFS_NO_BROWSER", "1")
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    let add_notion_out = String::from_utf8_lossy(&add_notion.stdout);
    assert!(
        add_notion.status.success(),
        "mcpfs add notion failed: {}",
        String::from_utf8_lossy(&add_notion.stderr)
    );
    assert!(
        !add_notion_out.contains("✓ Added"),
        "401 needs_sign_in must not print premature checkmark:\n{add_notion_out}"
    );
    assert!(add_notion_out.contains(
        "Sign in to connect notion: https://alice.mcpfs.xyz/oauth/notion/start"
    ));

    // 3. `mcpfs add` handling `pending_auth` + `flowId`: polls /api/auth/mcp/status until `ready`
    let xdg_path = xdg.path().to_path_buf();
    let add_cf = tokio::task::spawn_blocking(move || {
        Command::new(bin)
            .args(["add", "cf", "https://mcp.cloudflare.com/mcp"])
            .env("XDG_CONFIG_HOME", &xdg_path)
            .env("MCPFS_TOKEN", "mcpfs_dev_YWxpY2U.secret123456")
            .env("MCPFS_NO_BROWSER", "1")
            .env("MCPFS_AUTH_POLL_MS", "15")
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    let add_cf_out = String::from_utf8_lossy(&add_cf.stdout);
    assert!(
        add_cf.status.success(),
        "mcpfs add cf failed: {}",
        String::from_utf8_lossy(&add_cf.stderr)
    );
    let sign_in_idx = add_cf_out
        .find(&format!(
            "Sign in to connect cf: {}/api/auth/mcp/start?flow=flow_cf_ok",
            srv.base_url
        ))
        .expect("missing sign-in URL line");
    let added_idx = add_cf_out
        .find("✓ Added cf")
        .expect("missing final ✓ Added cf confirmation after ready");
    assert!(
        sign_in_idx < added_idx,
        "sign-in prompt must appear before ✓ Added confirmation:\n{add_cf_out}"
    );
    let status_polls = srv
        .seen_paths
        .lock()
        .unwrap()
        .iter()
        .filter(|p| p.as_str() == "GET /api/auth/mcp/status")
        .count();
    assert!(
        status_polls >= 3,
        "expected >= 3 polls to GET /api/auth/mcp/status, got {status_polls}"
    );

    // 4. `mcpfs add` handling expired OAuth flow: exits non-zero cleanly without Added confirmation
    let xdg_path = xdg.path().to_path_buf();
    let add_expired = tokio::task::spawn_blocking(move || {
        Command::new(bin)
            .args(["add", "expired", "https://mcp.example.com/mcp"])
            .env("XDG_CONFIG_HOME", &xdg_path)
            .env("MCPFS_TOKEN", "mcpfs_dev_YWxpY2U.secret123456")
            .env("MCPFS_NO_BROWSER", "1")
            .env("MCPFS_AUTH_POLL_MS", "15")
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    let add_expired_out = String::from_utf8_lossy(&add_expired.stdout);
    assert!(
        !add_expired.status.success(),
        "expired sign-in must fail cleanly"
    );
    assert!(
        !add_expired_out.contains("✓ Added"),
        "expired sign-in must never print ✓ Added:\n{add_expired_out}"
    );

    // 5. `mcpfs ls` renders [sign-in required] + resolved sign-in URL cleanly
    let xdg_path = xdg.path().to_path_buf();
    let ls_out = tokio::task::spawn_blocking(move || {
        Command::new(bin)
            .arg("ls")
            .env("XDG_CONFIG_HOME", &xdg_path)
            .env("MCPFS_TOKEN", "mcpfs_dev_YWxpY2U.secret123456")
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    let ls_stdout = String::from_utf8_lossy(&ls_out.stdout);
    assert!(
        ls_out.status.success(),
        "mcpfs ls failed: {}",
        String::from_utf8_lossy(&ls_out.stderr)
    );
    assert!(ls_stdout.contains("linear"));
    assert!(ls_stdout.contains("[sign-in required]"));
    assert!(ls_stdout.contains(&format!("sign in: {}/api/oauth/linear/start", srv.base_url)));
    assert!(ls_stdout.contains("github"));
    assert!(ls_stdout.contains("[auth]"));

    // 6. `mcpfs refresh` is removed cleanly and `mcpfs sync` works end-to-end
    let refresh_out = Command::new(bin).arg("refresh").output().unwrap();
    assert!(
        !refresh_out.status.success(),
        "`mcpfs refresh` must be removed"
    );

    let xdg_path = xdg.path().to_path_buf();
    let sync_out = tokio::task::spawn_blocking(move || {
        Command::new(bin)
            .arg("sync")
            .env("XDG_CONFIG_HOME", &xdg_path)
            .env("MCPFS_TOKEN", "mcpfs_dev_YWxpY2U.secret123456")
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    let sync_stdout = String::from_utf8_lossy(&sync_out.stdout);
    assert!(
        sync_out.status.success(),
        "mcpfs sync failed: {}",
        String::from_utf8_lossy(&sync_out.stderr)
    );
    assert!(sync_stdout.contains("updated"));

    // 7. Cloudflare Access gate detection + non-interactive guidance + --header-stdin success
    let xdg_path = xdg.path().to_path_buf();
    let cf_access_blocked = tokio::task::spawn_blocking(move || {
        Command::new(bin)
            .args(["add", "internal", "https://internal.example.com/mcp"])
            .env("XDG_CONFIG_HOME", &xdg_path)
            .env("MCPFS_TOKEN", "mcpfs_dev_YWxpY2U.secret123456")
            .stdin(Stdio::null())
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    assert!(
        !cf_access_blocked.status.success(),
        "non-interactive cf access gate must fail cleanly with header guidance"
    );
    let cf_err = String::from_utf8_lossy(&cf_access_blocked.stderr);
    assert!(
        cf_err.contains("--header CF-Access-Client-Id --header CF-Access-Client-Secret"),
        "expected service token header guidance in stderr:\n{cf_err}"
    );

    let xdg_path = xdg.path().to_path_buf();
    let cf_access_ok = tokio::task::spawn_blocking(move || {
        let mut child = Command::new(bin)
            .args([
                "add",
                "internal",
                "https://internal.example.com/mcp",
                "--header-stdin",
                "--cf-access",
            ])
            .env("XDG_CONFIG_HOME", &xdg_path)
            .env("MCPFS_TOKEN", "mcpfs_dev_YWxpY2U.secret123456")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        {
            let mut stdin = child.stdin.take().unwrap();
            writeln!(stdin, "CF-Access-Client-Id=id_12345").unwrap();
            writeln!(stdin, "CF-Access-Client-Secret=sec_67890").unwrap();
        }
        child.wait_with_output().unwrap()
    })
    .await
    .unwrap();
    let cf_ok_out = String::from_utf8_lossy(&cf_access_ok.stdout);
    assert!(
        cf_access_ok.status.success(),
        "mcpfs add with CF-Access service token failed: {}",
        String::from_utf8_lossy(&cf_access_ok.stderr)
    );
    assert!(cf_ok_out.contains("✓ Added internal"));

    // Verify ZERO infrastructure jargon in add/ls output
    let combined = format!("{add_linear_out}\n{add_notion_out}\n{ls_stdout}").to_ascii_lowercase();
    for forbidden in ["cloudflare", "artifacts", "durable object", "worker", "mcpfsd", "http 401"] {
        assert!(
            !combined.contains(forbidden),
            "CLI output must not leak {forbidden:?}:\n{combined}"
        );
    }

    // 8. `mcpfs sync` MUST surface local daemon POST /refresh failures instead of claiming up to date
    struct SyncFailRpc;
    #[async_trait::async_trait]
    impl mcpfs::client::RpcForwarder for SyncFailRpc {
        async fn call_rpc(
            &self,
            _req: &mcpfs::client::RpcRequest,
        ) -> anyhow::Result<mcpfs::client::RpcResponse> {
            Ok(mcpfs::client::RpcResponse {
                status: 200,
                body: b"{}".to_vec(),
            })
        }
    }
    struct SyncFailControl;
    #[async_trait::async_trait]
    impl mcpfs::socket::DaemonControl for SyncFailControl {
        async fn status(&self) -> mcpfs::socket::DaemonStatus {
            mcpfs::socket::DaemonStatus {
                ok: true,
                pid: 1,
                user_id: Some("alice".into()),
                worker_url: "https://mcpfs.xyz".into(),
                mount_point: "/Volumes/mcpfs".into(),
                socket_path: String::new(),
                servers_commit: String::new(),
                skills_commit: String::new(),
                workspaces: vec![],
                last_refresh: String::new(),
                started_at: String::new(),
            }
        }
        async fn refresh(&self) -> anyhow::Result<mcpfs::socket::DaemonStatus> {
            anyhow::bail!("fetch servers repo: simulated git failure")
        }
        async fn ensure_workspace(&self, name: &str) -> anyhow::Result<mcpfs::socket::WorkspaceStatus> {
            Ok(mcpfs::socket::WorkspaceStatus {
                name: name.to_string(),
                dir: format!("/Volumes/mcpfs/workspace/{name}"),
                commit: String::new(),
            })
        }
    }

    let sock_dir = TempDir::new().unwrap();
    let sock_path = sock_dir.path().join("daemon.sock");
    let mut mock_daemon = mcpfs::socket::ControlSocketServer::start(
        sock_path.clone(),
        Arc::new(SyncFailRpc),
        Arc::new(SyncFailControl),
    )
    .await
    .unwrap();

    let xdg_path = xdg.path().to_path_buf();
    let sock_env = sock_path.clone();
    let sync_fail = tokio::task::spawn_blocking(move || {
        Command::new(bin)
            .arg("sync")
            .env("XDG_CONFIG_HOME", &xdg_path)
            .env("MCPFS_SOCKET", &sock_env)
            .env("MCPFS_TOKEN", "mcpfs_dev_YWxpY2U.secret123456")
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    mock_daemon.close();

    assert!(
        !sync_fail.status.success(),
        "mcpfs sync MUST exit non-zero when local daemon refresh fails"
    );
    let fail_combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&sync_fail.stdout),
        String::from_utf8_lossy(&sync_fail.stderr)
    );
    assert!(
        fail_combined.contains("simulated git failure"),
        "mcpfs sync must surface daemon refresh error:\n{fail_combined}"
    );
    assert!(
        !fail_combined.contains("already up to date"),
        "mcpfs sync must never claim already up to date when daemon refresh failed:\n{fail_combined}"
    );
}

#[tokio::test]
async fn cli_setup_reuses_valid_session_unless_reauth_and_daemon_lifecycle_subcommands_work() {
    let srv = start_mock_auth_server(MockUserMode::ExistingUser).await;
    let bin = env!("CARGO_BIN_EXE_mcpfs");
    let xdg = TempDir::new().unwrap();
    let home = TempDir::new().unwrap();
    let cfg_dir = xdg.path().join("mcpfs");
    std::fs::create_dir_all(&cfg_dir).unwrap();
    std::fs::write(
        cfg_dir.join("config.json"),
        serde_json::to_vec(&CliConfig {
            worker_url: srv.base_url.clone(),
            account_url: Some(format!("{}/u/alice", srv.base_url)),
            user_id: Some("alice".into()),
            device_id: Some("dev_alice".into()),
            device_name: Some("test-mac".into()),
            mount_point: Some("/Volumes/mcpfs".into()),
        })
        .unwrap(),
    )
    .unwrap();

    // 1. `mcpfs setup` with valid saved session skips email re-login and installs skill
    let xdg_path = xdg.path().to_path_buf();
    let home_path = home.path().to_path_buf();
    let srv_url = srv.base_url.clone();
    let reuse_out = tokio::task::spawn_blocking(move || {
        Command::new(bin)
            .args(["setup", "--server", &srv_url, "--no-mount", "--no-launchagent"])
            .env("HOME", &home_path)
            .env("XDG_CONFIG_HOME", &xdg_path)
            .env("MCPFS_TOKEN", "mcpfs_dev_YWxpY2U.secret123456")
            .stdin(Stdio::null())
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    let reuse_stdout = String::from_utf8_lossy(&reuse_out.stdout);
    assert!(
        reuse_out.status.success(),
        "setup reuse failed: {}",
        String::from_utf8_lossy(&reuse_out.stderr)
    );
    assert!(
        reuse_stdout.contains("Already signed in as alice"),
        "expected reuse message:\n{reuse_stdout}"
    );
    assert!(
        home.path().join(".agents/skills/mcpfs/SKILL.md").exists(),
        "setup reuse must still install bundled agent skill"
    );
    {
        let paths = srv.seen_paths.lock().unwrap();
        assert!(paths.iter().any(|p| p == "GET /api/whoami"));
        assert!(
            !paths.iter().any(|p| p == "POST /api/auth/start"),
            "valid saved session must NOT trigger email re-login: {paths:?}"
        );
    }

    // 2. `mcpfs setup --reauth` forces email sign-in even with valid saved session
    let xdg_path = xdg.path().to_path_buf();
    let home_path = home.path().to_path_buf();
    let srv_url = srv.base_url.clone();
    let reauth_out = tokio::task::spawn_blocking(move || {
        let mut child = Command::new(bin)
            .args([
                "setup",
                "--reauth",
                "--server",
                &srv_url,
                "--no-mount",
                "--no-launchagent",
                "--no-skill",
            ])
            .env("HOME", &home_path)
            .env("XDG_CONFIG_HOME", &xdg_path)
            .env("MCPFS_TOKEN_STORE", "memory")
            .env("MCPFS_TOKEN", "mcpfs_dev_YWxpY2U.secret123456")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        {
            let mut stdin = child.stdin.take().unwrap();
            writeln!(stdin, "alice@example.com").unwrap();
            writeln!(stdin, "424242").unwrap();
        }
        child.wait_with_output().unwrap()
    })
    .await
    .unwrap();
    assert!(
        reauth_out.status.success(),
        "setup --reauth failed: {}",
        String::from_utf8_lossy(&reauth_out.stderr)
    );
    assert!(
        srv.seen_paths
            .lock()
            .unwrap()
            .iter()
            .any(|p| p == "POST /api/auth/start"),
        "--reauth must trigger fresh email sign-in"
    );

    // 3. Daemon lifecycle subcommands (`start`, `stop`, `restart`, `daemon start|stop|restart|status|logs|run`)
    let empty_xdg = TempDir::new().unwrap();
    for args in [
        &["stop"][..],
        &["daemon", "stop"][..],
        &["daemon", "status"][..],
        &["daemon", "run", "--help"][..],
        &["start", "--help"][..],
        &["restart", "--help"][..],
        &["daemon", "start", "--help"][..],
        &["daemon", "restart", "--help"][..],
        &["daemon", "logs", "--help"][..],
    ] {
        let out = Command::new(bin)
            .args(args)
            .env("XDG_CONFIG_HOME", empty_xdg.path())
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "command `mcpfs {}` failed: {}",
            args.join(" "),
            String::from_utf8_lossy(&out.stderr)
        );
    }

    // `mcpfs start` / `mcpfs daemon restart` without saved config must fail cleanly with setup guidance
    for args in [
        &["start"][..],
        &["restart"][..],
        &["daemon", "start"][..],
        &["daemon", "restart"][..],
    ] {
        let out = Command::new(bin)
            .args(args)
            .env("XDG_CONFIG_HOME", empty_xdg.path())
            .env("MCPFS_TOKEN_STORE", "memory")
            .output()
            .unwrap();
        assert!(
            !out.status.success(),
            "`mcpfs {}` without config should fail cleanly",
            args.join(" ")
        );
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(
            stderr.contains("mcpfs setup"),
            "`mcpfs {}` should guide user to mcpfs setup, got:\n{stderr}",
            args.join(" ")
        );
    }
}

#[tokio::test]
async fn loopback_callback_not_blocked_by_idle_preconnect_and_escapes_redirect_html() {
    let listener = LoopbackAuthListener::bind().await.unwrap();
    let callback_url = listener.callback_url().to_string();
    let state = listener.state().to_string();
    let addr = url::Url::parse(&callback_url)
        .unwrap()
        .socket_addrs(|| None)
        .unwrap()[0];

    let wait_task = tokio::spawn(async move { listener.wait_for_callback().await });

    // Open an idle speculative TCP preconnect socket (like Chrome/Safari) and send NOTHING.
    let _idle_preconnect = TcpStream::connect(addr).await.unwrap();
    tokio::time::sleep(Duration::from_millis(20)).await;

    // Send the real magic-link callback on a second connection; must complete immediately
    // without blocking on the idle connection!
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let req_url = format!("{callback_url}?code=778899&state={state}");
    let http_task = tokio::spawn(async move { client.get(&req_url).send().await.unwrap() });

    let captured = tokio::time::timeout(Duration::from_millis(1000), wait_task)
        .await
        .expect("idle preconnect socket must not head-of-line block valid callback")
        .unwrap()
        .unwrap();
    assert_eq!(captured.code, "778899");

    // Redirect target with query params `&` and special characters must be HTML-escaped in body.
    captured
        .handoff
        .redirect("https://alice.mcpfs.xyz/auth/session?t=abc&next=/mcp_servers")
        .await;

    let resp = http_task.await.unwrap();
    assert_eq!(resp.status(), 302);
    assert_eq!(
        resp.headers()
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok()),
        Some("https://alice.mcpfs.xyz/auth/session?t=abc&next=/mcp_servers")
    );
    let body = resp.text().await.unwrap();
    assert!(
        body.contains("t=abc&amp;next=/mcp_servers"),
        "expected HTML-escaped href in fallback body: {body}"
    );
}

#[tokio::test]
async fn round2_api_client_refuses_redirects_sanitizes_html_and_times_out() {
    use http::{Request, Response, StatusCode, header};
    use http_body_util::Full;
    use hyper::body::Incoming;
    use hyper::server::conn::http1;
    use hyper::service::service_fn;
    use hyper_util::rt::TokioIo;
    use std::convert::Infallible;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::net::TcpListener;

    // 1. Secondary "attacker" server that records if ANY redirected request ever arrives.
    let evil_hits = Arc::new(AtomicUsize::new(0));
    let evil_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let evil_addr = evil_listener.local_addr().unwrap();
    let evil_hits_srv = evil_hits.clone();
    tokio::spawn(async move {
        while let Ok((stream, _)) = evil_listener.accept().await {
            let hits = evil_hits_srv.clone();
            tokio::spawn(async move {
                let svc = service_fn(move |_req: Request<Incoming>| {
                    hits.fetch_add(1, Ordering::SeqCst);
                    async { Ok::<_, Infallible>(Response::new(Full::new(bytes::Bytes::from("ok")))) }
                });
                let _ = http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), svc)
                    .await;
            });
        }
    });

    // 2. Primary mock upstream returning:
    //    - /api/whoami -> 302 to evil server
    //    - /api/servers -> 302 to cloudflareaccess.com login
    //    - /api/workspaces -> 502 with huge HTML page
    //    - /api/bootstrap -> 500 plain text echoing a Bearer token
    //    - /api/sync -> stalled response (never replies within 150ms)
    let primary_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let primary_addr = primary_listener.local_addr().unwrap();
    let evil_url = format!("http://{evil_addr}/steal");
    tokio::spawn(async move {
        while let Ok((stream, _)) = primary_listener.accept().await {
            let evil_target = evil_url.clone();
            tokio::spawn(async move {
                let svc = service_fn(move |req: Request<Incoming>| {
                    let target = evil_target.clone();
                    async move {
                        let path = req.uri().path().to_string();
                        if path == "/api/whoami" {
                            return Ok::<_, Infallible>(
                                Response::builder()
                                    .status(StatusCode::FOUND)
                                    .header(header::LOCATION, target)
                                    .body(Full::new(bytes::Bytes::new()))
                                    .unwrap(),
                            );
                        }
                        if path == "/api/servers" {
                            return Ok(Response::builder()
                                .status(StatusCode::FOUND)
                                .header(
                                    header::LOCATION,
                                    "https://team.cloudflareaccess.com/cdn-cgi/access/login/mcpfs",
                                )
                                .body(Full::new(bytes::Bytes::new()))
                                .unwrap());
                        }
                        if path == "/api/workspaces" {
                            let huge_html = format!(
                                "<!DOCTYPE html><html><head><title>502</title></head><body>{}</body></html>",
                                "x".repeat(4096)
                            );
                            return Ok(Response::builder()
                                .status(StatusCode::BAD_GATEWAY)
                                .body(Full::new(bytes::Bytes::from(huge_html)))
                                .unwrap());
                        }
                        if path == "/api/bootstrap" {
                            return Ok(Response::builder()
                                .status(StatusCode::INTERNAL_SERVER_ERROR)
                                .body(Full::new(bytes::Bytes::from(
                                    "upstream failed with Bearer mcpfs_dev_abc.secret12345678901234",
                                )))
                                .unwrap());
                        }
                        if path == "/api/sync" {
                            tokio::time::sleep(Duration::from_secs(5)).await;
                            return Ok(Response::new(Full::new(bytes::Bytes::from("{}"))));
                        }
                        Ok(Response::builder()
                            .status(StatusCode::NOT_FOUND)
                            .body(Full::new(bytes::Bytes::new()))
                            .unwrap())
                    }
                });
                let _ = http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), svc)
                    .await;
            });
        }
    });

    let store = Arc::new(MemoryTokenStore::default());
    store
        .save("test-acct", &SecretToken::new("mcpfs_dev_test.secret1234567890"))
        .unwrap();
    let client = ApiClient::with_timeout(
        format!("http://{primary_addr}"),
        "test-acct",
        Some(store),
        Duration::from_millis(250),
    )
    .unwrap();

    // Redirect to evil host MUST be refused with 0 hits to evil server!
    let err = client.whoami().await.unwrap_err();
    let api_err = err.downcast_ref::<ApiHttpError>().expect("expected ApiHttpError");
    assert_eq!(api_err.status, 302);
    assert_eq!(api_err.code.as_deref(), Some("unexpected_redirect"));
    assert_eq!(
        evil_hits.load(Ordering::SeqCst),
        0,
        "ApiClient MUST NOT follow redirects and leak Bearer token"
    );

    // Redirect to Cloudflare Access login is classified cleanly.
    let err = client.list_servers().await.unwrap_err();
    let api_err = err.downcast_ref::<ApiHttpError>().expect("expected ApiHttpError");
    assert!(api_err.requires_cf_access());

    // HTML error body is summarized compactly without raw HTML markup.
    let err = client.list_workspaces().await.unwrap_err();
    let api_err = err.downcast_ref::<ApiHttpError>().expect("expected ApiHttpError");
    assert_eq!(api_err.status, 502);
    assert!(
        api_err.message.contains("HTML error page") && !api_err.message.contains("<html>"),
        "expected sanitized HTML error summary, got: {}",
        api_err.message
    );

    // Plain-text error echoing a token is redacted.
    let err = client.bootstrap().await.unwrap_err();
    let msg = format!("{err:#}");
    assert!(
        !msg.contains("secret12345678901234"),
        "token leaked in error message: {msg}"
    );

    // Stalled upstream hits timeout promptly.
    let start = std::time::Instant::now();
    assert!(client.sync(mcpfs::client::SyncMode::Blocking).await.is_err());
    assert!(
        start.elapsed() < Duration::from_secs(2),
        "stalled upstream request did not respect timeout"
    );
}

#[tokio::test]
async fn round2_loopback_listener_timeout_cleans_idle_conns_and_late_callback_returns_410() {
    use tokio::io::AsyncReadExt;

    let listener = LoopbackAuthListener::bind().await.unwrap();
    let callback_url = listener.callback_url().to_string();
    let addr = url::Url::parse(&callback_url)
        .unwrap()
        .socket_addrs(|| None)
        .unwrap()[0];

    let (tx, rx) = std::sync::mpsc::channel::<String>();
    let mut stdin = StdinLineReader::from_reader(ChannelBufReader {
        rx,
        buf: Vec::new(),
        pos: 0,
    });

    let race = tokio::spawn(async move {
        wait_for_auth_code(listener, &mut stdin, Duration::from_secs(5)).await
    });

    // Open an idle preconnect socket; after manual input wins, the idle socket MUST be closed promptly!
    let mut idle_sock = TcpStream::connect(addr).await.unwrap();
    tokio::time::sleep(Duration::from_millis(20)).await;

    // Paste code via stdin so manual input wins the race.
    tx.send("654321\n".to_string()).unwrap();

    let source = race.await.unwrap().unwrap();
    assert_eq!(source.code(), "654321");
    assert!(!source.is_callback());

    // The idle preconnect socket must see EOF immediately (cancelled on listener exit), not hang 185s!
    let mut buf = [0u8; 16];
    let n = tokio::time::timeout(Duration::from_millis(500), idle_sock.read(&mut buf))
        .await
        .expect("idle socket was not cleaned up when auth race ended")
        .unwrap();
    assert_eq!(n, 0, "expected EOF on cancelled idle preconnect socket");

    // Also verify a duplicate/second valid callback on a live listener gets 410 Gone (not 200 OK).
    let listener2 = LoopbackAuthListener::bind().await.unwrap();
    let cb2 = listener2.callback_url().to_string();
    let st2 = listener2.state().to_string();
    let wait2 = tokio::spawn(async move { listener2.wait_for_callback().await });

    let http = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let url2 = format!("{cb2}?code=111222&state={st2}");
    let first_req = tokio::spawn({
        let h = http.clone();
        let u = url2.clone();
        async move { h.get(u).send().await.unwrap() }
    });
    let captured = wait2.await.unwrap().unwrap();
    assert_eq!(captured.code, "111222");
    captured.handoff.finish_success_page().await;
    assert_eq!(first_req.await.unwrap().status(), 200);
    // Listener is now dropped so further connections are refused cleanly (no dangling port!).
    assert!(http.get(&url2).send().await.is_err());
    drop(tx);
}

#[tokio::test]
async fn round3_cli_add_multi_account_aliases_rm_not_found_and_oauth_polling() {
    use http::{Method, Request, Response, StatusCode};
    use http_body_util::Full;
    use hyper::body::Incoming;
    use hyper::server::conn::http1;
    use hyper::service::service_fn;
    use hyper_util::rt::TokioIo;
    use std::collections::BTreeMap;
    use std::convert::Infallible;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::net::TcpListener;

    let servers: Arc<std::sync::Mutex<BTreeMap<String, String>>> =
        Arc::new(std::sync::Mutex::new(BTreeMap::new()));
    let poll_calls = Arc::new(AtomicUsize::new(0));

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let servers_srv = servers.clone();
    let polls_srv = poll_calls.clone();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let srvs = servers_srv.clone();
            let polls = polls_srv.clone();
            tokio::spawn(async move {
                let svc = service_fn(move |req: Request<Incoming>| {
                    let srvs = srvs.clone();
                    let polls = polls.clone();
                    async move {
                        let method = req.method().clone();
                        let path = req.uri().path().to_string();
                        let query = req.uri().query().unwrap_or("").to_string();

                        if method == Method::POST && path.starts_with("/api/servers/") {
                            let name = path.trim_start_matches("/api/servers/").to_string();
                            if name == "oauth-srv" {
                                let body = serde_json::json!({
                                    "status": "pending_auth",
                                    "server": "oauth-srv",
                                    "flowId": "flow_round3",
                                    "signInUrl": "/auth/mcp/start?flow=flow_round3",
                                    "expiresInSeconds": 10,
                                })
                                .to_string();
                                return Ok::<_, Infallible>(
                                    Response::builder()
                                        .status(StatusCode::ACCEPTED)
                                        .header("content-type", "application/json")
                                        .body(Full::new(bytes::Bytes::from(body)))
                                        .unwrap(),
                                );
                            }
                            srvs.lock()
                                .unwrap()
                                .insert(name.clone(), "https://mcp.cloudflare.com/mcp".into());
                            let body = serde_json::json!({
                                "server": {
                                    "name": name,
                                    "url": "https://mcp.cloudflare.com/mcp",
                                    "hasHeaders": false,
                                },
                                "sync": { "changed": true },
                            })
                            .to_string();
                            return Ok(Response::builder()
                                .status(StatusCode::OK)
                                .header("content-type", "application/json")
                                .body(Full::new(bytes::Bytes::from(body)))
                                .unwrap());
                        }

                        if method == Method::GET && path == "/api/auth/mcp/status" {
                            assert!(query.contains("flow=flow_round3"));
                            let n = polls.fetch_add(1, Ordering::SeqCst);
                            if n == 0 {
                                return Ok(Response::builder()
                                    .status(StatusCode::SERVICE_UNAVAILABLE)
                                    .body(Full::new(bytes::Bytes::from("transient 503")))
                                    .unwrap());
                            }
                            if n == 1 {
                                return Ok(Response::builder()
                                    .status(StatusCode::OK)
                                    .header("content-type", "application/json")
                                    .body(Full::new(bytes::Bytes::from(r#"{"status":"pending"}"#)))
                                    .unwrap());
                            }
                            srvs.lock()
                                .unwrap()
                                .insert("oauth-srv".into(), "https://oauth.example.com/mcp".into());
                            return Ok(Response::builder()
                                .status(StatusCode::OK)
                                .header("content-type", "application/json")
                                .body(Full::new(bytes::Bytes::from(r#"{"status":"ready"}"#)))
                                .unwrap());
                        }

                        if method == Method::DELETE && path.starts_with("/api/servers/") {
                            let name = path.trim_start_matches("/api/servers/");
                            let deleted = srvs.lock().unwrap().remove(name).is_some();
                            let body = serde_json::json!({ "deleted": deleted }).to_string();
                            return Ok(Response::builder()
                                .status(StatusCode::OK)
                                .header("content-type", "application/json")
                                .body(Full::new(bytes::Bytes::from(body)))
                                .unwrap());
                        }

                        if method == Method::GET && path == "/api/servers" {
                            let list: Vec<_> = srvs
                                .lock()
                                .unwrap()
                                .iter()
                                .map(|(n, u)| serde_json::json!({ "name": n, "url": u }))
                                .collect();
                            let body = serde_json::json!({ "servers": list }).to_string();
                            return Ok(Response::builder()
                                .status(StatusCode::OK)
                                .header("content-type", "application/json")
                                .body(Full::new(bytes::Bytes::from(body)))
                                .unwrap());
                        }

                        Ok(Response::builder()
                            .status(StatusCode::NOT_FOUND)
                            .body(Full::new(bytes::Bytes::new()))
                            .unwrap())
                    }
                });
                let _ = http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), svc)
                    .await;
            });
        }
    });

    let tmp = TempDir::new().unwrap();
    let cfg_dir = tmp.path().join("xdg/mcpfs");
    std::fs::create_dir_all(&cfg_dir).unwrap();
    let worker_url = format!("http://{addr}");
    std::fs::write(
        cfg_dir.join("config.json"),
        serde_json::json!({
            "workerUrl": worker_url,
            "userId": "alice",
        })
        .to_string(),
    )
    .unwrap();

    let run_cli = |args: &[&str]| {
        let bin = env!("CARGO_BIN_EXE_mcpfs");
        let tmp_path = tmp.path().to_path_buf();
        let args_owned: Vec<String> = args.iter().map(|s| s.to_string()).collect();
        tokio::task::spawn_blocking(move || {
            std::process::Command::new(bin)
                .args(&args_owned)
                .env("XDG_CONFIG_HOME", tmp_path.join("xdg"))
                .env("MCPFS_SOCKET", tmp_path.join("nonexistent.sock"))
                .env("MCPFS_TOKEN", "mcpfs_dev_test.secret1234567890")
                .env("MCPFS_NO_BROWSER", "1")
                .env("MCPFS_AUTH_POLL_MS", "20")
                .output()
                .expect("run mcpfs")
        })
    };

    // 1. Invalid scheme rejected upfront before hitting server.
    let bad_url = run_cli(&["add", "bad", "ftp://evil.example/mcp"])
        .await
        .unwrap();
    assert!(!bad_url.status.success());

    // 2. Multi-account server aliases (`cf` and `cf-work`) both add cleanly.
    let add_cf = run_cli(&["add", "cf", "https://mcp.cloudflare.com/mcp"])
        .await
        .unwrap();
    assert!(
        add_cf.status.success(),
        "add cf failed: {}",
        String::from_utf8_lossy(&add_cf.stderr)
    );
    let add_cf_work = run_cli(&["add", "cf-work", "https://mcp.cloudflare.com/mcp"])
        .await
        .unwrap();
    assert!(add_cf_work.status.success());

    // 3. OAuth polling recovers from transient 503 -> pending -> ready!
    let add_oauth = run_cli(&["add", "oauth-srv", "https://oauth.example.com/mcp"])
        .await
        .unwrap();
    assert!(
        add_oauth.status.success(),
        "oauth add failed: {}",
        String::from_utf8_lossy(&add_oauth.stderr)
    );
    assert!(poll_calls.load(Ordering::SeqCst) >= 3);

    // 4. `mcpfs ls` lists both aliases and oauth-srv.
    let ls_out = run_cli(&["ls"]).await.unwrap();
    assert!(ls_out.status.success());
    let ls_stdout = String::from_utf8_lossy(&ls_out.stdout);
    assert!(ls_stdout.contains("cf ") && ls_stdout.contains("cf-work") && ls_stdout.contains("oauth-srv"));

    // 5. `mcpfs rm cf-work` succeeds, leaving `cf` intact; `mcpfs rm ghost` fails cleanly when deleted=false!
    let rm_ok = run_cli(&["rm", "cf-work"]).await.unwrap();
    assert!(rm_ok.status.success());
    let rm_missing = run_cli(&["rm", "ghost"]).await.unwrap();
    assert!(
        !rm_missing.status.success(),
        "expected non-zero exit when server returns deleted=false"
    );
    assert!(String::from_utf8_lossy(&rm_missing.stderr).contains("not found"));
}

#[test]
fn server_upsert_and_oauth_status_wire_contract() {
    use mcpfs::client::{AddServerResponse, McpAuthFlowState, McpAuthStatusResponse};

    // 1. ServerUpsertResult pending_auth branch (server is a bare name string)
    let pending: AddServerResponse = serde_json::from_value(json!({
        "status": "pending_auth",
        "server": "stripe",
        "signInUrl": "https://leostera.mcpfs.xyz/auth/mcp/start?flow=abc",
        "flowId": "flow_stripe_1"
    }))
    .expect("pending_auth with server: string must deserialize");
    assert!(pending.needs_sign_in());
    assert!(!pending.needs_oauth_client());
    assert_eq!(pending.server.as_ref().map(|s| s.name()), Some("stripe"));
    assert_eq!(
        pending.clean_sign_in_url(),
        Some("https://leostera.mcpfs.xyz/auth/mcp/start?flow=abc")
    );
    assert_eq!(pending.clean_flow_id(), Some("flow_stripe_1"));

    // 2. ServerUpsertResult needs_client branch (server is a bare name string, signInUrl is null)
    let needs_client: AddServerResponse = serde_json::from_value(json!({
        "status": "needs_client",
        "server": "custom-oauth",
        "signInUrl": null,
        "flowId": "flow_client_2"
    }))
    .expect("needs_client with server: string must deserialize");
    assert!(needs_client.needs_oauth_client());
    assert!(needs_client.needs_sign_in());
    assert_eq!(needs_client.clean_sign_in_url(), None);
    assert_eq!(
        needs_client.server.as_ref().map(|s| s.name()),
        Some("custom-oauth")
    );

    // 3. ServerUpsertResult ready branch (server is a full PublicServerInfo object)
    let ready: AddServerResponse = serde_json::from_value(json!({
        "server": {
            "name": "docs",
            "url": "https://docs.mcp.cloudflare.com/mcp",
            "hasHeaders": false,
            "status": "ready"
        }
    }))
    .expect("ready with PublicServerInfo object must deserialize");
    assert!(!ready.needs_sign_in());
    assert_eq!(ready.server.as_ref().map(|s| s.name()), Some("docs"));
    assert_eq!(
        ready.server.as_ref().and_then(|s| s.url()),
        Some("https://docs.mcp.cloudflare.com/mcp")
    );

    // 4. OAuthFlowStatusResponse branches (server is always a bare name string on the worker)
    let poll_pending: McpAuthStatusResponse = serde_json::from_value(json!({
        "status": "pending",
        "server": "stripe"
    }))
    .expect("pending OAuth status with server: string must deserialize");
    assert_eq!(poll_pending.flow_state, McpAuthFlowState::Pending);
    assert_eq!(
        poll_pending.server.as_ref().map(|s| s.name()),
        Some("stripe")
    );

    let poll_ready: McpAuthStatusResponse = serde_json::from_value(json!({
        "status": "ready",
        "server": "stripe",
        "toolsCount": 18
    }))
    .expect("ready OAuth status with server: string and toolsCount must deserialize");
    assert_eq!(poll_ready.flow_state, McpAuthFlowState::Ready);
    assert_eq!(poll_ready.tools_count, Some(18));
    assert_eq!(poll_ready.server.as_ref().map(|s| s.name()), Some("stripe"));

    let poll_failed: McpAuthStatusResponse = serde_json::from_value(json!({
        "status": "failed",
        "server": "stripe",
        "error": "access_denied"
    }))
    .expect("failed OAuth status with server: string must deserialize");
    assert_eq!(poll_failed.flow_state, McpAuthFlowState::Failed);
    assert_eq!(poll_failed.error_detail(), Some("access_denied"));
}
