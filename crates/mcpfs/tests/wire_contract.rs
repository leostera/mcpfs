use mcpfs::client::{
    AddServerResponse, ApiHttpError, McpAuthFlowState, McpAuthStatusResponse, ServerInfo, ServerRef,
    SyncRecord,
};
use serde_json::json;

#[test]
fn server_upsert_and_oauth_status_wire_contract() {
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
    assert_eq!(pending.server.as_ref().map(ServerRef::name), Some("stripe"));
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
        needs_client.server.as_ref().map(ServerRef::name),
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
    assert_eq!(ready.server.as_ref().map(ServerRef::name), Some("docs"));
    assert_eq!(
        ready.server.as_ref().and_then(ServerRef::url),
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
        poll_pending.server.as_ref().map(ServerRef::name),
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
    assert_eq!(poll_ready.server.as_ref().map(ServerRef::name), Some("stripe"));

    let poll_failed: McpAuthStatusResponse = serde_json::from_value(json!({
        "status": "failed",
        "server": "stripe",
        "error": "access_denied"
    }))
    .expect("failed OAuth status with server: string must deserialize");
    assert_eq!(poll_failed.flow_state, McpAuthFlowState::Failed);
    assert_eq!(poll_failed.error_detail(), Some("access_denied"));

    // 5. Partial sync failure wire contract (healthy servers synced, sibling failed)
    let partial_sync: SyncRecord = serde_json::from_value(json!({
        "changed": true,
        "commit": "abc123",
        "failedServers": [
            {
                "server": "gitbench",
                "url": "https://gitbench.artifacts-dev.workers.dev/mcp",
                "error": "This MCP server is protected by Cloudflare Access",
                "errorCode": "cloudflare_access_required",
                "status": "error"
            }
        ]
    }))
    .expect("SyncRecord with failedServers must deserialize");
    assert_eq!(partial_sync.failed_servers.len(), 1);
    assert_eq!(partial_sync.failed_servers[0].server, "gitbench");
    assert_eq!(
        partial_sync.failed_servers[0].error_code.as_deref(),
        Some("cloudflare_access_required")
    );

    // 6. ServerInfo error status + lastError wire contract
    let err_srv: ServerInfo = serde_json::from_value(json!({
        "name": "gitbench",
        "url": "https://gitbench.artifacts-dev.workers.dev/mcp",
        "hasHeaders": true,
        "status": "error",
        "lastError": "This MCP server is protected by Cloudflare Access"
    }))
    .expect("ServerInfo with error status and lastError must deserialize");
    assert!(err_srv.is_error());
    assert_eq!(
        err_srv.clean_last_error(),
        Some("This MCP server is protected by Cloudflare Access")
    );

    // 7. ApiHttpError::requires_cf_access_for never misattributes a sibling server's Access 403
    let cf_err = ApiHttpError {
        status: 403,
        message: "This MCP server is protected by Cloudflare Access".to_string(),
        code: Some("cloudflare_access_required".to_string()),
        sign_in_url: None,
        flow_id: None,
        error_url: Some("https://gitbench.artifacts-dev.workers.dev/mcp".to_string()),
    };
    assert!(cf_err.requires_cf_access_for("https://gitbench.artifacts-dev.workers.dev/mcp"));
    assert!(cf_err.requires_cf_access_for("https://gitbench.artifacts-dev.workers.dev/mcp/"));
    assert!(!cf_err.requires_cf_access_for("https://developers.openai.com/mcp"));
}

#[tokio::test]
async fn cli_sync_reports_partial_failures_and_exits_nonzero_while_ls_shows_error() {
    use http::{Method, Request, Response, StatusCode};
    use http_body_util::Full;
    use hyper::body::Incoming;
    use hyper::server::conn::http1;
    use hyper::service::service_fn;
    use hyper_util::rt::TokioIo;
    use std::convert::Infallible;
    use tokio::net::TcpListener;

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            tokio::spawn(async move {
                let svc = service_fn(|req: Request<Incoming>| async move {
                    let (status, body) = match (req.method(), req.uri().path()) {
                        (&Method::POST, "/api/sync") => (
                            StatusCode::OK,
                            json!({
                                "changed": true,
                                "commit": "abc123",
                                "failedServers": [{
                                    "server": "gitbench",
                                    "url": "https://gitbench.artifacts-dev.workers.dev/mcp",
                                    "error": "This MCP server is protected by Cloudflare Access",
                                    "errorCode": "cloudflare_access_required",
                                    "status": "error"
                                }]
                            }),
                        ),
                        (&Method::GET, "/api/servers") => (
                            StatusCode::OK,
                            json!({
                                "servers": [
                                    {
                                        "name": "openaideveloperdocs",
                                        "url": "https://developers.openai.com/mcp",
                                        "hasHeaders": false,
                                        "status": "ready"
                                    },
                                    {
                                        "name": "gitbench",
                                        "url": "https://gitbench.artifacts-dev.workers.dev/mcp",
                                        "hasHeaders": true,
                                        "status": "error",
                                        "lastError": "This MCP server is protected by Cloudflare Access"
                                    }
                                ]
                            }),
                        ),
                        (&Method::POST, "/api/servers/openaideveloperdocs") => (
                            StatusCode::OK,
                            json!({
                                "server": {
                                    "name": "openaideveloperdocs",
                                    "url": "https://developers.openai.com/mcp",
                                    "hasHeaders": false,
                                    "status": "ready"
                                },
                                "sync": {
                                    "changed": true,
                                    "commit": "abc123",
                                    "failedServers": [{
                                        "server": "gitbench",
                                        "url": "https://gitbench.artifacts-dev.workers.dev/mcp",
                                        "error": "This MCP server is protected by Cloudflare Access",
                                        "errorCode": "cloudflare_access_required",
                                        "status": "error"
                                    }]
                                }
                            }),
                        ),
                        _ => (StatusCode::NOT_FOUND, json!({ "error": "not found" })),
                    };
                    Ok::<_, Infallible>(
                        Response::builder()
                            .status(status)
                            .header("content-type", "application/json")
                            .body(Full::new(bytes::Bytes::from(body.to_string())))
                            .unwrap(),
                    )
                });
                let _ = http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), svc)
                    .await;
            });
        }
    });

    let tmp = tempfile::tempdir().unwrap();
    let cfg_dir = tmp.path().join("xdg/mcpfs");
    std::fs::create_dir_all(&cfg_dir).unwrap();
    let worker_url = format!("http://{addr}");
    std::fs::write(
        cfg_dir.join("config.json"),
        json!({
            "workerUrl": worker_url,
            "userId": "alice",
            "deviceId": "dev_test",
            "mountPoint": tmp.path().join("mnt").to_string_lossy()
        })
        .to_string(),
    )
    .unwrap();

    let run = |args: &[&str]| {
        tokio::process::Command::new(env!("CARGO_BIN_EXE_mcpfs"))
            .args(args)
            .env("HOME", tmp.path())
            .env("XDG_CONFIG_HOME", tmp.path().join("xdg"))
            .env("MCPFS_SOCKET", tmp.path().join("nonexistent.sock"))
            .env("MCPFS_TOKEN", "mcpfs_dev_test.secret1234567890")
            .env("NO_COLOR", "1")
            .output()
    };

    // 1. `mcpfs sync` exits non-zero and names the failing server + fix hint
    let sync_out = run(&["sync"]).await.unwrap();
    assert!(!sync_out.status.success(), "mcpfs sync must exit non-zero on partial failures");
    let sync_combined = format!(
        "{}{}",
        String::from_utf8_lossy(&sync_out.stdout),
        String::from_utf8_lossy(&sync_out.stderr)
    );
    assert!(sync_combined.contains("gitbench"), "expected gitbench in output: {sync_combined}");
    assert!(sync_combined.contains("--cf-access"), "expected --cf-access hint in output: {sync_combined}");

    // 2. `mcpfs ls` clearly marks errored servers and displays lastError
    let ls_out = run(&["ls"]).await.unwrap();
    assert!(ls_out.status.success());
    let ls_stdout = String::from_utf8_lossy(&ls_out.stdout);
    assert!(ls_stdout.contains("[error]"), "expected [error] in ls: {ls_stdout}");
    assert!(ls_stdout.contains("error: This MCP server is protected by Cloudflare Access"), "ls: {ls_stdout}");

    // 3. `mcpfs add openaideveloperdocs` succeeds even when sibling `gitbench` failed sync
    let add_out = run(&["add", "openaideveloperdocs", "https://developers.openai.com/mcp"])
        .await
        .unwrap();
    assert!(
        add_out.status.success(),
        "adding healthy server must succeed despite unhealthy sibling: {}",
        String::from_utf8_lossy(&add_out.stderr)
    );
    let add_combined = format!(
        "{}{}",
        String::from_utf8_lossy(&add_out.stdout),
        String::from_utf8_lossy(&add_out.stderr)
    );
    assert!(add_combined.contains("Added openaideveloperdocs"), "add: {add_combined}");
    assert!(add_combined.contains("gitbench"), "expected sibling warning in add: {add_combined}");
}

#[tokio::test]
async fn cli_sync_streams_ndjson_per_server_outcomes_and_tool_deltas() {
    use http::{Method, Request, Response, StatusCode};
    use http_body_util::Full;
    use hyper::body::Incoming;
    use hyper::server::conn::http1;
    use hyper::service::service_fn;
    use hyper_util::rt::TokioIo;
    use std::convert::Infallible;
    use tokio::net::TcpListener;

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            tokio::spawn(async move {
                let svc = service_fn(move |req: Request<Incoming>| async move {
                    if req.method() == Method::POST && req.uri().path() == "/api/sync" {
                        let ndjson = [
                            json!({
                                "type": "start",
                                "servers": [
                                    { "name": "axo", "url": "https://axo.example/mcp", "kind": "mcp" },
                                    { "name": "linear", "url": "https://mcp.linear.app/mcp", "kind": "mcp" },
                                    { "name": "cloudbuild", "url": "https://cb.example/mcp", "kind": "mcp" }
                                ]
                            }),
                            json!({
                                "type": "server",
                                "outcome": {
                                    "server": "axo",
                                    "url": "https://axo.example/mcp",
                                    "status": "ok",
                                    "tools": 8,
                                    "added": 0,
                                    "removed": 0
                                }
                            }),
                            json!({
                                "type": "server",
                                "outcome": {
                                    "server": "linear",
                                    "url": "https://mcp.linear.app/mcp",
                                    "status": "ok",
                                    "tools": 12,
                                    "added": 3,
                                    "removed": 0
                                }
                            }),
                            json!({
                                "type": "server",
                                "outcome": {
                                    "server": "cloudbuild",
                                    "url": "https://cb.example/mcp",
                                    "status": "error",
                                    "error": "This MCP server is protected by Cloudflare Access",
                                    "errorCode": "cloudflare_access_required"
                                }
                            }),
                            json!({ "type": "projecting" }),
                            json!({
                                "type": "done",
                                "result": {
                                    "changed": true,
                                    "commit": "deadbeef",
                                    "servers": [
                                        { "server": "axo", "url": "https://axo.example/mcp", "status": "ok", "tools": 8, "added": 0, "removed": 0 },
                                        { "server": "linear", "url": "https://mcp.linear.app/mcp", "status": "ok", "tools": 12, "added": 3, "removed": 0 },
                                        { "server": "cloudbuild", "url": "https://cb.example/mcp", "status": "error", "error": "This MCP server is protected by Cloudflare Access", "errorCode": "cloudflare_access_required" }
                                    ],
                                    "failedServers": [{
                                        "server": "cloudbuild",
                                        "url": "https://cb.example/mcp",
                                        "error": "This MCP server is protected by Cloudflare Access",
                                        "errorCode": "cloudflare_access_required",
                                        "status": "error"
                                    }]
                                }
                            }),
                        ]
                        .iter()
                        .map(ToString::to_string)
                        .collect::<Vec<_>>()
                        .join("\n")
                            + "\n";
                        return Ok::<_, Infallible>(
                            Response::builder()
                                .status(StatusCode::OK)
                                .header("content-type", "application/x-ndjson; charset=utf-8")
                                .body(Full::new(bytes::Bytes::from(ndjson)))
                                .unwrap(),
                        );
                    }
                    Ok::<_, Infallible>(
                        Response::builder()
                            .status(StatusCode::NOT_FOUND)
                            .body(Full::new(bytes::Bytes::from("{}")))
                            .unwrap(),
                    )
                });
                let _ = http1::Builder::new().serve_connection(TokioIo::new(stream), svc).await;
            });
        }
    });

    let tmp = tempfile::tempdir().unwrap();
    let cfg_dir = tmp.path().join("xdg").join("mcpfs");
    std::fs::create_dir_all(&cfg_dir).unwrap();
    std::fs::write(
        cfg_dir.join("config.json"),
        serde_json::to_vec(&json!({
            "workerUrl": format!("http://127.0.0.1:{}", addr.port()),
            "userId": "testuser"
        }))
        .unwrap(),
    )
    .unwrap();

    let out = tokio::process::Command::new(env!("CARGO_BIN_EXE_mcpfs"))
        .args(["sync"])
        .env("HOME", tmp.path())
        .env("XDG_CONFIG_HOME", tmp.path().join("xdg"))
        .env("MCPFS_SOCKET", tmp.path().join("nonexistent.sock"))
        .env("MCPFS_TOKEN", "mcpfs_dev_test.secret1234567890")
        .env("NO_COLOR", "1")
        .output()
        .await
        .unwrap();

    assert!(!out.status.success(), "expected non-zero exit when cloudbuild fails");
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stdout.contains("✓ axo"), "stdout:\n{stdout}");
    assert!(stdout.contains("8 tools"), "stdout:\n{stdout}");
    assert!(stdout.contains("✓ linear"), "stdout:\n{stdout}");
    assert!(stdout.contains("12 tools (+3 new)"), "stdout:\n{stdout}");
    assert!(stdout.contains("✗ cloudbuild"), "stdout:\n{stdout}");
    assert!(stdout.contains("protected by Cloudflare Access"), "stdout:\n{stdout}");
    assert!(stdout.contains("\n\n ▲ "), "expected blank line before summary:\n{stdout}");
    assert!(stdout.contains("mcpfs add cloudbuild https://cb.example/mcp --cf-access"), "stdout:\n{stdout}");
    assert!(
        !stderr.contains("failed to sync server(s)"),
        "must not print redundant error line on stderr:\n{stderr}"
    );
}

#[tokio::test]
async fn cli_status_warns_when_daemon_version_is_outdated() {
    use async_trait::async_trait;
    use mcpfs::client::{RpcForwarder, RpcRequest, RpcResponse};
    use mcpfs::socket::{ControlSocketServer, DaemonControl, DaemonStatus, WorkspaceStatus};
    use std::sync::Arc;

    struct OldDaemonControl {
        version: Option<String>,
        sock: String,
    }
    #[async_trait]
    impl DaemonControl for OldDaemonControl {
        async fn status(&self) -> DaemonStatus {
            DaemonStatus {
                ok: true,
                pid: 4242,
                version: self.version.clone(),
                user_id: Some("leo".into()),
                worker_url: "https://mcpfs.xyz".into(),
                mount_point: "/Users/Shared/mcpfs".into(),
                socket_path: self.sock.clone(),
                mode: "managed".into(),
                servers_commit: "abc".into(),
                skills_commit: "def".into(),
                workspaces: vec![],
                last_refresh: "now".into(),
                started_at: "now".into(),
            }
        }
        async fn refresh(&self) -> anyhow::Result<DaemonStatus> {
            Ok(self.status().await)
        }
        async fn ensure_workspace(&self, name: &str) -> anyhow::Result<WorkspaceStatus> {
            Ok(WorkspaceStatus {
                name: name.to_string(),
                dir: String::new(),
                commit: String::new(),
            })
        }
    }
    struct NoopRpc;
    #[async_trait]
    impl RpcForwarder for NoopRpc {
        async fn call_rpc(&self, _req: &RpcRequest) -> anyhow::Result<RpcResponse> {
            anyhow::bail!("unused")
        }
    }

    let tmp = tempfile::tempdir().unwrap();
    let sock_path = tmp.path().join("mcpfsd.sock");
    let _srv = ControlSocketServer::start(
        sock_path.clone(),
        Arc::new(NoopRpc),
        Arc::new(OldDaemonControl {
            version: Some("0.12.0".into()),
            sock: sock_path.to_string_lossy().to_string(),
        }),
    )
    .await
    .unwrap();

    let out = tokio::process::Command::new(env!("CARGO_BIN_EXE_mcpfs"))
        .args(["status"])
        .env("HOME", tmp.path())
        .env("XDG_CONFIG_HOME", tmp.path().join("xdg"))
        .env("MCPFS_SOCKET", &sock_path)
        .env("NO_COLOR", "1")
        .output()
        .await
        .unwrap();
    assert!(out.status.success(), "stderr: {}", String::from_utf8_lossy(&out.stderr));
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(stdout.contains("daemon:"), "expected outdated daemon warning:\n{stdout}");
    assert!(stdout.contains("v0.12.0"), "expected old daemon version:\n{stdout}");
    assert!(stdout.contains("mcpfs daemon restart"), "expected restart hint:\n{stdout}");
}
