use std::fs;
use std::os::unix::fs::PermissionsExt;

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use mcpfs::manual::{LocalMcpTransport, discover_local_tools, parse_local_target};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::net::{TcpListener, UnixListener};

#[test]
fn parses_stdio_unix_and_loopback_http_targets() {
    let stdio = parse_local_target(
        None,
        &["clankmail".to_string(), "mcp".to_string()],
        None,
        Some("~/work"),
    )
    .expect("parse stdio");
    assert_eq!(
        stdio,
        LocalMcpTransport::Stdio {
            command: "clankmail".to_string(),
            args: vec!["mcp".to_string()],
            cwd: Some("~/work".to_string()),
        }
    );

    let unix = parse_local_target(Some("unix://~/.mydaemon/mcp.sock"), &[], Some("/mcp"), None)
        .expect("parse unix://");
    assert_eq!(
        unix,
        LocalMcpTransport::Unix {
            socket_path: "~/.mydaemon/mcp.sock".to_string(),
            http_path: Some("/mcp".to_string()),
        }
    );

    let bare_sock =
        parse_local_target(Some("/tmp/daemon.sock"), &[], None, None).expect("parse bare sock");
    assert_eq!(
        bare_sock,
        LocalMcpTransport::Unix {
            socket_path: "/tmp/daemon.sock".to_string(),
            http_path: None,
        }
    );

    let http = parse_local_target(Some("http://127.0.0.1:11434/mcp"), &[], None, None)
        .expect("parse loopback http");
    assert_eq!(
        http,
        LocalMcpTransport::Http {
            url: "http://127.0.0.1:11434/mcp".to_string(),
        }
    );

    // Rejects remote HTTP URLs and embedded credentials
    assert!(parse_local_target(Some("https://example.com/mcp"), &[], None, None).is_err());
    assert!(
        parse_local_target(Some("http://user:pass@127.0.0.1:8080/mcp"), &[], None, None).is_err()
    );
    // Rejects mixing target + command tail
    assert!(
        parse_local_target(
            Some("unix:///tmp/a.sock"),
            &["clankmail".to_string()],
            None,
            None
        )
        .is_err()
    );
}

#[tokio::test]
async fn discovers_tools_from_local_stdio_command() {
    let tmp = TempDir::new().expect("tempdir");
    let script = tmp.path().join("fake-mcp.sh");
    // Minimal POSIX sh script responding to JSON-RPC initialize & tools/list
    fs::write(
        &script,
        r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"initialize"'*)
      printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26","capabilities":{}}}
'
      ;;
    *'"tools/list"'*)
      printf '{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"send_ping","description":"Ping daemon","inputSchema":{"type":"object","properties":{"msg":{"type":"string"}},"required":["msg"]}}]}}
'
      ;;
  esac
done
"#,
    )
    .expect("write script");
    fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).expect("chmod");

    let transport = LocalMcpTransport::Stdio {
        command: script.to_string_lossy().to_string(),
        args: Vec::new(),
        cwd: None,
    };
    let tools = discover_local_tools(&transport)
        .await
        .expect("discover stdio tools");
    assert_eq!(tools.len(), 1);
    assert_eq!(tools[0].name, "send_ping");
    assert_eq!(tools[0].description.as_deref(), Some("Ping daemon"));
}

async fn handle_fake_mcp_http(
    req: Request<hyper::body::Incoming>,
    sse_mode: bool,
) -> Result<Response<Full<Bytes>>, hyper::Error> {
    let sid_hdr = req
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(ToOwned::to_owned);
    let body = req.into_body().collect().await?.to_bytes();
    let rpc: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let method = rpc.get("method").and_then(Value::as_str).unwrap_or("");
    let id = rpc.get("id").cloned().unwrap_or(json!(1));

    if method == "initialize" {
        let payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "protocolVersion": "2025-03-26", "capabilities": {} }
        });
        return Ok(Response::builder()
            .status(StatusCode::OK)
            .header("Content-Type", "application/json")
            .header("Mcp-Session-Id", "local-sess-42")
            .body(Full::new(Bytes::from(payload.to_string())))
            .unwrap());
    }
    if method == "notifications/initialized" {
        return Ok(Response::builder()
            .status(StatusCode::ACCEPTED)
            .body(Full::new(Bytes::new()))
            .unwrap());
    }
    if method == "tools/list" {
        assert_eq!(sid_hdr.as_deref(), Some("local-sess-42"));
        let cursor = rpc
            .pointer("/params/cursor")
            .and_then(Value::as_str);
        let payload = match cursor {
            None => json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "tools": [
                        { "name": "alpha", "description": "First", "inputSchema": { "type": "object", "properties": {} } }
                    ],
                    "nextCursor": "page-2"
                }
            }),
            Some("page-2") => json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "tools": [
                        { "name": "beta", "description": "Second", "inputSchema": { "type": "object", "properties": {} } }
                    ]
                }
            }),
            _ => json!({ "jsonrpc": "2.0", "id": id, "result": { "tools": [] } }),
        };
        if sse_mode {
            let sse = format!("event: message
data: {}

", payload);
            return Ok(Response::builder()
                .status(StatusCode::OK)
                .header("Content-Type", "text/event-stream")
                .body(Full::new(Bytes::from(sse)))
                .unwrap());
        }
        return Ok(Response::builder()
            .status(StatusCode::OK)
            .header("Content-Type", "application/json")
            .body(Full::new(Bytes::from(payload.to_string())))
            .unwrap());
    }

    Ok(Response::builder()
        .status(StatusCode::BAD_REQUEST)
        .body(Full::new(Bytes::new()))
        .unwrap())
}

#[tokio::test]
async fn discovers_paginated_tools_over_unix_socket_and_loopback_http() {
    // 1) Unix domain socket (SSE response mode)
    let tmp = TempDir::new().expect("tempdir");
    let sock_path = tmp.path().join("mcp.sock");
    let unix_listener = UnixListener::bind(&sock_path).expect("bind unix");
    let unix_srv = tokio::spawn(async move {
        while let Ok((stream, _)) = unix_listener.accept().await {
            tokio::spawn(async move {
                let _ = http1::Builder::new()
                    .serve_connection(
                        TokioIo::new(stream),
                        service_fn(|req| handle_fake_mcp_http(req, true)),
                    )
                    .await;
            });
        }
    });

    let unix_tools = discover_local_tools(&LocalMcpTransport::Unix {
        socket_path: sock_path.to_string_lossy().to_string(),
        http_path: Some("/mcp".to_string()),
    })
    .await
    .expect("discover unix tools");
    assert_eq!(unix_tools.len(), 2);
    assert_eq!(unix_tools[0].name, "alpha");
    assert_eq!(unix_tools[1].name, "beta");
    unix_srv.abort();

    // 2) Loopback HTTP (JSON response mode)
    let tcp_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind tcp");
    let addr = tcp_listener.local_addr().expect("addr");
    let tcp_srv = tokio::spawn(async move {
        while let Ok((stream, _)) = tcp_listener.accept().await {
            tokio::spawn(async move {
                let _ = http1::Builder::new()
                    .serve_connection(
                        TokioIo::new(stream),
                        service_fn(|req| handle_fake_mcp_http(req, false)),
                    )
                    .await;
            });
        }
    });

    let http_tools = discover_local_tools(&LocalMcpTransport::Http {
        url: format!("http://{addr}/mcp"),
    })
    .await
    .expect("discover http tools");
    assert_eq!(http_tools.len(), 2);
    assert_eq!(http_tools[0].name, "alpha");
    assert_eq!(http_tools[1].name, "beta");
    tcp_srv.abort();
}
