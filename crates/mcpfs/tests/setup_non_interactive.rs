use std::convert::Infallible;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use http_body_util::{BodyExt, Full};
use hyper::body::{Bytes, Incoming};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::net::TcpListener;

async fn spawn_auth_mock(needs_username: bool) -> (String, Arc<AtomicUsize>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let start_calls = Arc::new(AtomicUsize::new(0));
    let start_calls_bg = Arc::clone(&start_calls);

    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            let calls = Arc::clone(&start_calls_bg);
            tokio::spawn(async move {
                let svc = service_fn(move |req: Request<Incoming>| {
                    let calls = Arc::clone(&calls);
                    async move {
                        let path = req.uri().path().to_string();
                        let bytes = req
                            .into_body()
                            .collect()
                            .await
                            .map(|c| c.to_bytes())
                            .unwrap_or_default();
                        let body: Value = serde_json::from_slice(&bytes).unwrap_or(json!({}));

                        let (status, payload) = match path.as_str() {
                            "/api/auth/start" => {
                                calls.fetch_add(1, Ordering::SeqCst);
                                (
                                    StatusCode::OK,
                                    json!({ "ok": true, "expiresInSeconds": 600 }),
                                )
                            }
                            "/api/auth/complete" => {
                                if let Some(claim) = body.get("claimToken").and_then(Value::as_str)
                                {
                                    let username =
                                        body.get("username").and_then(Value::as_str).unwrap_or("");
                                    if claim == "claim-1" && !username.is_empty() {
                                        (
                                            StatusCode::OK,
                                            json!({
                                                "status": "authenticated",
                                                "username": username,
                                                "accountUrl": format!("https://{username}.mcpfs.xyz"),
                                                "token": "tok_new_user",
                                                "deviceId": "dev-new",
                                                "servers": []
                                            }),
                                        )
                                    } else {
                                        (StatusCode::BAD_REQUEST, json!({ "error": "bad claim" }))
                                    }
                                } else {
                                    let code =
                                        body.get("code").and_then(Value::as_str).unwrap_or("");
                                    if code != "424242" {
                                        (
                                            StatusCode::UNAUTHORIZED,
                                            json!({ "error": "invalid verification code" }),
                                        )
                                    } else if needs_username {
                                        (
                                            StatusCode::OK,
                                            json!({
                                                "status": "needs_username",
                                                "claimToken": "claim-1",
                                                "email": "leandro@ostera.io",
                                                "suggestedUsername": "leandro"
                                            }),
                                        )
                                    } else {
                                        (
                                            StatusCode::OK,
                                            json!({
                                                "status": "authenticated",
                                                "username": "alice",
                                                "accountUrl": "https://alice.mcpfs.xyz",
                                                "token": "tok_existing",
                                                "deviceId": "dev-1",
                                                "servers": []
                                            }),
                                        )
                                    }
                                }
                            }
                            _ => (StatusCode::NOT_FOUND, json!({ "error": "not found" })),
                        };

                        let resp = Response::builder()
                            .status(status)
                            .header("content-type", "application/json")
                            .body(Full::new(Bytes::from(payload.to_string())))
                            .unwrap();
                        Ok::<_, Infallible>(resp)
                    }
                });
                let _ = http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), svc)
                    .await;
            });
        }
    });

    (format!("http://{addr}"), start_calls)
}

#[tokio::test]
async fn setup_send_code_and_code_work_non_interactively() {
    let (base_url, start_calls) = spawn_auth_mock(false).await;
    let xdg = TempDir::new().unwrap();
    let home = TempDir::new().unwrap();
    let bin = env!("CARGO_BIN_EXE_mcpfs");

    let run_cli = |args: Vec<String>| {
        let xdg_path = xdg.path().to_path_buf();
        let home_path = home.path().to_path_buf();
        tokio::task::spawn_blocking(move || {
            Command::new(bin)
                .args(&args)
                .env("XDG_CONFIG_HOME", &xdg_path)
                .env("HOME", &home_path)
                .env("MCPFS_TOKEN_STORE", "memory")
                .stdin(Stdio::null())
                .output()
                .expect("run mcpfs")
        })
    };

    // 1. --send-code without --email fails cleanly.
    let missing = run_cli(vec![
        "setup".into(),
        "--server".into(),
        base_url.clone(),
        "--send-code".into(),
    ])
    .await
    .unwrap();
    assert!(!missing.status.success());
    assert!(String::from_utf8_lossy(&missing.stderr).contains("--email"));

    // 2. Step 1: --email + --send-code exits immediately with next-step guidance.
    let send = run_cli(vec![
        "setup".into(),
        "--server".into(),
        base_url.clone(),
        "--email".into(),
        "leandro@ostera.io".into(),
        "--send-code".into(),
    ])
    .await
    .unwrap();
    assert!(
        send.status.success(),
        "setup --send-code failed:\n{}",
        String::from_utf8_lossy(&send.stderr)
    );
    assert_eq!(start_calls.load(Ordering::SeqCst), 1);
    assert!(
        String::from_utf8_lossy(&send.stdout)
            .contains("mcpfs setup --email leandro@ostera.io --code <CODE>")
    );

    // 3. Step 2: --email + --code skips /api/auth/start and signs in cleanly.
    let complete = run_cli(vec![
        "setup".into(),
        "--server".into(),
        base_url.clone(),
        "--email".into(),
        "leandro@ostera.io".into(),
        "--code".into(),
        "424-242".into(),
        "--no-mount".into(),
        "--no-launchagent".into(),
    ])
    .await
    .unwrap();
    assert!(
        complete.status.success(),
        "setup --code failed:\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&complete.stdout),
        String::from_utf8_lossy(&complete.stderr),
    );
    assert_eq!(
        start_calls.load(Ordering::SeqCst),
        1,
        "--code must not re-call /api/auth/start"
    );
    let cfg_text = std::fs::read_to_string(xdg.path().join("mcpfs/config.json")).unwrap();
    assert!(cfg_text.contains("\"alice\""));
    assert!(home.path().join(".agents/skills/mcpfs/SKILL.md").exists());
}

#[tokio::test]
async fn setup_code_auto_claims_suggested_username_on_eof() {
    let (base_url, _) = spawn_auth_mock(true).await;
    let xdg = TempDir::new().unwrap();
    let home = TempDir::new().unwrap();
    let bin = env!("CARGO_BIN_EXE_mcpfs");

    let xdg_path = xdg.path().to_path_buf();
    let home_path = home.path().to_path_buf();
    let out = tokio::task::spawn_blocking(move || {
        Command::new(bin)
            .args([
                "setup",
                "--server",
                &base_url,
                "--email",
                "leandro@ostera.io",
                "--code",
                "424242",
                "--no-mount",
                "--no-launchagent",
            ])
            .env("XDG_CONFIG_HOME", &xdg_path)
            .env("HOME", &home_path)
            .env("MCPFS_TOKEN_STORE", "memory")
            .stdin(Stdio::null())
            .output()
            .expect("run mcpfs")
    })
    .await
    .unwrap();
    assert!(
        out.status.success(),
        "new-user non-interactive setup failed:\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr),
    );
    let cfg_text = std::fs::read_to_string(xdg.path().join("mcpfs/config.json")).unwrap();
    assert!(cfg_text.contains("\"leandro\""));
}
