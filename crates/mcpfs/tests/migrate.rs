use std::fs;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};

use mcpfs::config::{CliConfig, ResourceKind, validate_name};
use mcpfs::migrate::{ExistingServer, discover_default, discover_from_file};

fn write_file(path: &Path, contents: &str) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, contents).unwrap();
}

#[test]
fn discovers_across_json_and_codex_toml_dedups_and_skips_connected_and_stdio() {
    let home = TempDir::new().unwrap();
    let cwd = TempDir::new().unwrap();

    // 1. Claude Desktop (macOS path): remote + local stdio + already-connected github
    write_file(
        &home
            .path()
            .join("Library/Application Support/Claude/claude_desktop_config.json"),
        r#"{
          "mcpServers": {
            "Linear": {
              "url": "https://mcp.linear.app/mcp/",
              "headers": { "Authorization": "Bearer SUPER_SECRET_CLAUDE_TOKEN_111" }
            },
            "github": {
              "url": "https://api.githubcopilot.com/mcp"
            },
            "filesystem": {
              "command": "npx",
              "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
              "env": { "SECRET_ENV": "STDIO_SECRET_VALUE_222" }
            }
          }
        }"#,
    );

    // 2. Cursor (global + project): same Linear URL with different casing/port -> must dedup!
    write_file(
        &home.path().join(".cursor/mcp.json"),
        r#"{
          "mcpServers": {
            "linear-cursor": {
              "url": "HTTPS://MCP.LINEAR.APP:443/mcp",
              "headers": { "X-Api-Key": "CURSOR_SECRET_333" }
            },
            "docs": {
              "httpUrl": "https://docs.example.com/mcp"
            }
          }
        }"#,
    );
    write_file(
        &cwd.path().join(".cursor/mcp.json"),
        r#"{
          "mcpServers": {
            "linear-dup-same-client": {
              "url": "https://mcp.linear.app/mcp"
            }
          }
        }"#,
    );

    // 3. Claude Code (`~/.claude.json` top-level + per-project + `./.mcp.json`)
    write_file(
        &home.path().join(".claude.json"),
        r#"{
          "mcpServers": {
            "stripe": {
              "url": "https://mcp.stripe.com"
            }
          },
          "projects": {
            "/Users/dev/app": {
              "mcpServers": {
                "linear": {
                  "url": "https://mcp.linear.app/mcp"
                }
              }
            }
          }
        }"#,
    );
    write_file(
        &cwd.path().join(".mcp.json"),
        r#"{
          "mcpServers": {
            "local-git": {
              "command": "uvx",
              "args": ["mcp-server-git"]
            }
          }
        }"#,
    );

    // 4. VS Code (`.vscode/mcp.json` with JSONC comments, trailing comma, `"servers"`)
    write_file(
        &cwd.path().join(".vscode/mcp.json"),
        r#"{
          // VS Code MCP config
          "servers": {
            "Sentry Issues!": {
              "type": "http",
              "url": "https://mcp.sentry.dev/mcp",
            },
          },
        }"#,
    );

    // 5. Windsurf (`serverUrl`)
    write_file(
        &home.path().join(".codeium/windsurf/mcp_config.json"),
        r#"{
          "mcpServers": {
            "Notion": {
              "serverUrl": "https://mcp.notion.com/mcp"
            }
          }
        }"#,
    );

    // 6. Codex (`~/.codex/config.toml` `[mcp_servers.*]` — includes alias collision `docs` + stdio)
    write_file(
        &home.path().join(".codex/config.toml"),
        r#"
model = "gpt-5"

[mcp_servers.docs]
url = "https://other-docs.example.org/mcp"
http_headers = { Authorization = "Bearer CODEX_SECRET_444" }

[mcp_servers."Cloudflare Docs"]
base_url = "https://docs.mcp.cloudflare.com/mcp"

[mcp_servers.local_sqlite]
command = "npx"
args = ["-y", "mcp-sqlite"]
env = { DB_PASS = "CODEX_ENV_SECRET_555" }
"#,
    );

    // 7. Pi & OpenCode (`mcp` container with `"type": "remote"` and `"type": "local"` command array)
    write_file(
        &home.path().join(".pi/agent/mcp.json"),
        r#"{
          "mcpServers": {
            "github": {
              "url": "https://other-github.example.net/mcp"
            }
          }
        }"#,
    );
    write_file(
        &home.path().join(".config/opencode/opencode.json"),
        r#"{
          "$schema": "https://opencode.ai/config.json",
          "mcp": {
            "posthog": {
              "type": "remote",
              "url": "https://mcp.posthog.com/mcp",
              "headers": { "Authorization": "Bearer OPENCODE_SECRET_666" }
            },
            "opencode_local": {
              "type": "local",
              "command": ["bun", "run", "local-mcp.ts"]
            }
          }
        }"#,
    );

    // Existing connected server in mcpfs: `github` pointing at api.githubcopilot.com/mcp
    let existing = vec![ExistingServer {
        name: "github".to_string(),
        url: Some("https://api.githubcopilot.com/mcp/".to_string()),
    }];

    // Snapshot original Claude Desktop content to prove discovery is strictly read-only.
    let claude_path = home
        .path()
        .join("Library/Application Support/Claude/claude_desktop_config.json");
    let before_bytes = fs::read(&claude_path).unwrap();

    let report = discover_default(home.path(), cwd.path(), &existing);

    // Read-only invariant
    assert_eq!(fs::read(&claude_path).unwrap(), before_bytes);

    // Already connected: `github` matched by normalized URL (even with trailing slash)
    assert_eq!(report.already_connected.len(), 1);
    assert_eq!(report.already_connected[0].existing_name, "github");
    assert_eq!(report.already_connected[0].host, "api.githubcopilot.com");

    // Local stdio skipped count: filesystem, local-git, local_sqlite, opencode_local = 4
    assert_eq!(report.skipped_stdio_count, 4);
    assert!(
        report
            .stdio_summary()
            .unwrap()
            .contains("Skipped 4 local stdio servers")
    );

    // Check every candidate alias is valid and strictly [a-z0-9_-]
    for c in &report.candidates {
        assert!(
            validate_name(ResourceKind::Server, &c.alias).is_ok(),
            "invalid alias {:?}",
            c.alias
        );
        assert!(
            c.alias
                .chars()
                .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_' || ch == '-'),
            "alias {:?} must use only [a-z0-9_-]",
            c.alias
        );
    }

    // Deduped Linear merged sources: Claude Desktop, Claude Code, Cursor (Cursor only once!)
    let linear = report
        .candidates
        .iter()
        .find(|c| c.host == "mcp.linear.app")
        .expect("linear discovered");
    assert_eq!(linear.alias, "linear");
    assert_eq!(
        linear.sources,
        vec!["Claude Desktop", "Claude Code", "Cursor"]
    );

    // Alias collision between two different `docs` URLs -> `docs` and `docs-2`
    let docs_aliases: Vec<&str> = report
        .candidates
        .iter()
        .filter(|c| c.alias.starts_with("docs"))
        .map(|c| c.alias.as_str())
        .collect();
    assert_eq!(docs_aliases, vec!["docs", "docs-2"]);

    // New server named `github` with DIFFERENT URL than existing `github` -> `github-2`
    let alt_github = report
        .candidates
        .iter()
        .find(|c| c.host == "other-github.example.net")
        .expect("pi github server discovered");
    assert_eq!(alt_github.alias, "github-2");

    // Codex, VS Code, Windsurf, OpenCode entries present with sanitized aliases
    assert!(report.candidates.iter().any(|c| c.alias == "cloudflare-docs"));
    assert!(report.candidates.iter().any(|c| c.alias == "sentry-issues"));
    assert!(report.candidates.iter().any(|c| c.alias == "notion"));
    assert!(report.candidates.iter().any(|c| c.alias == "posthog"));
    assert!(report.candidates.iter().any(|c| c.alias == "stripe"));
}

#[test]
fn discover_from_file_errors_on_missing_or_malformed_file_without_leaking_secrets() {
    let dir = TempDir::new().unwrap();
    let missing = dir.path().join("does-not-exist.json");
    assert!(discover_from_file(&missing, &[]).is_err());

    let bad = dir.path().join("bad.json");
    write_file(&bad, r#"{ "secret": "ULTRA_PRIVATE_SECRET_999", broken"#);
    let err = discover_from_file(&bad, &[]).unwrap_err();
    let msg = format!("{err:#}");
    assert!(
        !msg.contains("ULTRA_PRIVATE_SECRET_999"),
        "parse error must never leak file contents: {msg}"
    );
}

#[test]
fn cli_migrate_dry_run_never_leaks_secrets_and_requires_no_prompts() {
    let home = TempDir::new().unwrap();
    let cwd = TempDir::new().unwrap();
    let xdg = TempDir::new().unwrap();

    write_file(
        &home.path().join(".cursor/mcp.json"),
        r#"{
          "mcpServers": {
            "linear": {
              "url": "https://user:EMBEDDED_URL_PASS_777@mcp.linear.app/mcp",
              "headers": {
                "Authorization": "Bearer HEADER_SECRET_TOKEN_888",
                "X-Custom-Key": "CUSTOM_API_SECRET_999"
              }
            },
            "local_tool": {
              "command": "node",
              "args": ["server.js"],
              "env": {
                "OPENAI_API_KEY": "sk-proj-ENV_SECRET_000"
              }
            }
          }
        }"#,
    );

    let bin = env!("CARGO_BIN_EXE_mcpfs");
    let output = Command::new(bin)
        .args(["migrate", "--dry-run"])
        .current_dir(cwd.path())
        .env("HOME", home.path())
        .env("XDG_CONFIG_HOME", xdg.path())
        .env("MCPFS_TOKEN_STORE", "memory")
        .env_remove("MCPFS_TOKEN")
        .stdin(Stdio::null())
        .output()
        .expect("run mcpfs migrate --dry-run");

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let combined = format!("{stdout}\n{stderr}");

    assert!(
        output.status.success(),
        "mcpfs migrate --dry-run failed:\n{combined}"
    );
    assert!(stdout.contains("linear"), "expected linear in:\n{stdout}");
    assert!(
        stdout.contains("mcp.linear.app"),
        "expected host in:\n{stdout}"
    );
    assert!(stdout.contains("Cursor"), "expected source in:\n{stdout}");
    assert!(
        stdout.contains("Skipped 1 local stdio server"),
        "expected stdio summary in:\n{stdout}"
    );

    for secret in [
        "EMBEDDED_URL_PASS_777",
        "HEADER_SECRET_TOKEN_888",
        "CUSTOM_API_SECRET_999",
        "sk-proj-ENV_SECRET_000",
    ] {
        assert!(
            !combined.contains(secret),
            "SECRET LEAKED ({secret}) in --dry-run output:\n{combined}"
        );
    }
}

struct MockMigrateServer {
    base_url: String,
    requests: Arc<Mutex<Vec<(String, String, Value)>>>,
    shutdown_tx: Option<tokio::sync::oneshot::Sender<()>>,
}

impl Drop for MockMigrateServer {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
    }
}

async fn start_mock_migrate_server() -> MockMigrateServer {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let base_url = format!("http://127.0.0.1:{port}");
    let requests = Arc::new(Mutex::new(Vec::new()));
    let (shutdown_tx, mut shutdown_rx) = tokio::sync::oneshot::channel();

    let reqs_ref = requests.clone();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut shutdown_rx => break,
                accepted = listener.accept() => {
                    let Ok((mut stream, _)) = accepted else {
                        continue;
                    };
                    let reqs = reqs_ref.clone();
                    tokio::spawn(async move {
                        let _ = handle_migrate_request(&mut stream, reqs).await;
                    });
                }
            }
        }
    });

    MockMigrateServer {
        base_url,
        requests,
        shutdown_tx: Some(shutdown_tx),
    }
}

async fn handle_migrate_request(
    stream: &mut TcpStream,
    requests: Arc<Mutex<Vec<(String, String, Value)>>>,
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

    let (status, resp) = if auth_header != "Bearer mcpfs_dev_YWxpY2U.migrate_test" {
        (401, json!({ "error": "unauthorized" }))
    } else {
        requests
            .lock()
            .unwrap()
            .push((method.clone(), path.clone(), body.clone()));
        match (method.as_str(), path.as_str()) {
            ("GET", "/api/whoami") => (
                200,
                json!({
                    "ok": true,
                    "userId": "alice",
                    "authMode": "device",
                    "deviceId": "dev_1"
                }),
            ),
            ("GET", "/api/servers") => (
                200,
                json!({
                    "servers": [
                        {
                            "name": "github",
                            "url": "https://api.githubcopilot.com/mcp",
                            "hasHeaders": true
                        }
                    ]
                }),
            ),
            ("POST", "/api/servers/linear") => (
                200,
                json!({
                    "server": {
                        "name": "linear",
                        "url": "https://mcp.linear.app/mcp",
                        "hasHeaders": false
                    }
                }),
            ),
            ("POST", "/api/servers/cloudflare") => (
                202,
                json!({
                    "status": "pending_auth",
                    "server": "cloudflare",
                    "flowId": "flow_cf_migrate",
                    "signInUrl": "/api/auth/mcp/start?flow=flow_cf_migrate",
                    "expiresInSeconds": 60
                }),
            ),
            ("GET", "/api/auth/mcp/status") => {
                let polls = requests
                    .lock()
                    .unwrap()
                    .iter()
                    .filter(|(m, p, _)| m == "GET" && p == "/api/auth/mcp/status")
                    .count();
                if polls < 2 {
                    (200, json!({ "status": "pending", "server": "cloudflare" }))
                } else {
                    (
                        200,
                        json!({
                            "status": "ready",
                            "server": "cloudflare",
                            "toolsCount": 12
                        }),
                    )
                }
            }
            ("POST", "/api/sync") => (200, json!({ "changed": true, "commit": "def456" })),
            _ => (404, json!({ "error": format!("unhandled {method} {path}") })),
        }
    };

    let body_str = serde_json::to_string(&resp)?;
    let response = format!(
        "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body_str}",
        body_str.len()
    );
    let stream = reader.into_inner();
    stream.write_all(response.as_bytes()).await?;
    stream.flush().await?;
    Ok(())
}

#[tokio::test]
async fn cli_migrate_yes_adds_without_copying_secrets_polls_oauth_and_syncs_once() {
    let srv = start_mock_migrate_server().await;
    let home = TempDir::new().unwrap();
    let cwd = TempDir::new().unwrap();
    let xdg = TempDir::new().unwrap();

    // Save CLI config pointing at mock server
    let cfg = CliConfig {
        worker_url: srv.base_url.clone(),
        account_url: Some(format!("{}/u/alice", srv.base_url)),
        user_id: Some("alice".to_string()),
        device_id: Some("dev_1".to_string()),
        device_name: Some("test-mac".to_string()),
        mount_point: Some(home.path().join("mnt").to_string_lossy().to_string()),
        mode: mcpfs::config::MountMode::Managed,
    };
    write_file(
        &xdg.path().join("mcpfs/config.json"),
        &serde_json::to_string_pretty(&cfg).unwrap(),
    );

    let custom_cfg = cwd.path().join("custom-mcp.json");
    write_file(
        &custom_cfg,
        r#"{
          "mcpServers": {
            "github": {
              "url": "https://api.githubcopilot.com/mcp",
              "headers": { "Authorization": "Bearer STALE_GITHUB_SECRET" }
            },
            "linear": {
              "url": "https://mcp.linear.app/mcp",
              "headers": { "Authorization": "Bearer STALE_LINEAR_SECRET" }
            },
            "cloudflare": {
              "url": "https://mcp.cloudflare.com/mcp",
              "headers": { "X-Secret": "STALE_CF_SECRET" }
            },
            "local_fs": {
              "command": "npx",
              "args": ["-y", "@modelcontextprotocol/server-filesystem"]
            }
          }
        }"#,
    );

    let bin = env!("CARGO_BIN_EXE_mcpfs");

    // 1. Non-interactive without --yes or --dry-run must fail fast with guidance (never hang)
    let no_yes = tokio::task::spawn_blocking({
        let bin = bin.to_string();
        let custom_cfg = custom_cfg.clone();
        let cwd_path = cwd.path().to_path_buf();
        let home_path = home.path().to_path_buf();
        let xdg_path = xdg.path().to_path_buf();
        move || {
            Command::new(bin)
                .args(["migrate", "--from", custom_cfg.to_str().unwrap()])
                .current_dir(cwd_path)
                .env("HOME", home_path)
                .env("XDG_CONFIG_HOME", xdg_path)
                .env("MCPFS_TOKEN_STORE", "memory")
                .env("MCPFS_TOKEN", "mcpfs_dev_YWxpY2U.migrate_test")
                .env("MCPFS_NO_BROWSER", "1")
                .stdin(Stdio::null())
                .output()
        }
    })
    .await
    .unwrap()
    .expect("run mcpfs migrate without --yes");
    assert!(
        !no_yes.status.success(),
        "non-interactive migrate without --yes should require explicit flag"
    );
    let no_yes_err = String::from_utf8_lossy(&no_yes.stderr);
    assert!(
        no_yes_err.contains("--yes") && no_yes_err.contains("--dry-run"),
        "expected helpful flag hint, got: {no_yes_err}"
    );

    // Clear recorded requests from the aborted check
    srv.requests.lock().unwrap().clear();

    // 2. Run `mcpfs migrate --yes --from <path>`
    let output = tokio::task::spawn_blocking({
        let bin = bin.to_string();
        let custom_cfg = custom_cfg.clone();
        let cwd_path = cwd.path().to_path_buf();
        let home_path = home.path().to_path_buf();
        let xdg_path = xdg.path().to_path_buf();
        move || {
            Command::new(bin)
                .args(["migrate", "--yes", "--from", custom_cfg.to_str().unwrap()])
                .current_dir(cwd_path)
                .env("HOME", home_path)
                .env("XDG_CONFIG_HOME", xdg_path)
                .env("MCPFS_TOKEN_STORE", "memory")
                .env("MCPFS_TOKEN", "mcpfs_dev_YWxpY2U.migrate_test")
                .env("MCPFS_NO_BROWSER", "1")
                .env("MCPFS_AUTH_POLL_MS", "15")
                .stdin(Stdio::null())
                .output()
        }
    })
    .await
    .unwrap()
    .expect("run mcpfs migrate --yes");

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let combined = format!("{stdout}\n{stderr}");
    assert!(
        output.status.success(),
        "mcpfs migrate --yes failed:\n{combined}"
    );

    // Secrets must NEVER appear in output
    for secret in [
        "STALE_GITHUB_SECRET",
        "STALE_LINEAR_SECRET",
        "STALE_CF_SECRET",
    ] {
        assert!(
            !combined.contains(secret),
            "SECRET LEAKED ({secret}) in migrate output:\n{combined}"
        );
    }

    let reqs = srv.requests.lock().unwrap().clone();
    // Already-connected `github` must NOT be added again
    assert!(
        !reqs.iter().any(|(_, p, _)| p == "/api/servers/github"),
        "already-connected github should be skipped"
    );

    // Both `linear` and `cloudflare` added with sync=false and NO copied headers!
    for name in ["linear", "cloudflare"] {
        let (_, _, body) = reqs
            .iter()
            .find(|(m, p, _)| m == "POST" && p == &format!("/api/servers/{name}"))
            .unwrap_or_else(|| panic!("expected POST /api/servers/{name}, got: {reqs:?}"));
        assert_eq!(body.get("sync"), Some(&json!(false)));
        assert!(
            body.get("headers").is_none(),
            "must NOT blindly copy stale plaintext headers from old mcp.json for {name}: {body}"
        );
    }

    // OAuth status was polled for cloudflare
    let oauth_polls = reqs
        .iter()
        .filter(|(m, p, _)| m == "GET" && p == "/api/auth/mcp/status")
        .count();
    assert!(
        oauth_polls >= 2,
        "expected >= 2 OAuth polls, got {oauth_polls}"
    );

    // `POST /api/sync` was called ONCE at the end!
    let sync_calls = reqs
        .iter()
        .filter(|(m, p, _)| m == "POST" && p == "/api/sync")
        .count();
    assert_eq!(sync_calls, 1, "expected single sync call at the end");
}

#[test]
fn cli_setup_accepts_no_migrate_flag_and_skill_mentions_migrate_and_global_install() {
    let bin = env!("CARGO_BIN_EXE_mcpfs");

    let help = Command::new(bin)
        .args(["setup", "--help"])
        .output()
        .expect("run mcpfs setup --help");
    assert!(help.status.success());
    let help_out = String::from_utf8_lossy(&help.stdout);
    assert!(
        help_out.contains("--no-migrate"),
        "setup --help must expose --no-migrate:\n{help_out}"
    );

    let migrate_help = Command::new(bin)
        .args(["migrate", "--help"])
        .output()
        .expect("run mcpfs migrate --help");
    assert!(migrate_help.status.success());
    let m_out = String::from_utf8_lossy(&migrate_help.stdout);
    for flag in ["--dry-run", "--yes", "--from"] {
        assert!(
            m_out.contains(flag),
            "migrate --help must expose {flag}:\n{m_out}"
        );
    }

    let skill = Command::new(bin)
        .arg("skill")
        .output()
        .expect("run mcpfs skill");
    assert!(skill.status.success());
    let skill_out = String::from_utf8_lossy(&skill.stdout);
    assert!(
        skill_out.contains("mcpfs migrate"),
        "SKILL.md must document mcpfs migrate"
    );
    assert!(
        skill_out.contains("npm install -g mcpfs-cli"),
        "SKILL.md must recommend npm install -g mcpfs-cli"
    );
    assert!(
        skill_out.contains("cargo install mcpfs"),
        "SKILL.md must recommend cargo install mcpfs"
    );
}

#[tokio::test]
async fn cli_setup_with_no_migrate_is_deterministic_even_when_local_configs_exist() {
    let srv = start_mock_migrate_server().await;
    let home = TempDir::new().unwrap();
    let xdg = TempDir::new().unwrap();

    // Pre-existing signed-in config so setup hits the reuse-session path cleanly
    let cfg = CliConfig {
        worker_url: srv.base_url.clone(),
        account_url: Some(format!("{}/u/alice", srv.base_url)),
        user_id: Some("alice".to_string()),
        device_id: Some("dev_1".to_string()),
        device_name: Some("test-mac".to_string()),
        mount_point: Some(home.path().join("mnt").to_string_lossy().to_string()),
        mode: mcpfs::config::MountMode::Managed,
    };
    write_file(
        &xdg.path().join("mcpfs/config.json"),
        &serde_json::to_string_pretty(&cfg).unwrap(),
    );

    // Populate a discoverable Cursor config in HOME with a secret header
    write_file(
        &home.path().join(".cursor/mcp.json"),
        r#"{
          "mcpServers": {
            "linear": {
              "url": "https://mcp.linear.app/mcp",
              "headers": { "Authorization": "Bearer NEVER_TOUCH_IN_SETUP" }
            }
          }
        }"#,
    );

    let bin = env!("CARGO_BIN_EXE_mcpfs");
    let output = tokio::task::spawn_blocking({
        let bin = bin.to_string();
        let server = srv.base_url.clone();
        let home_path = home.path().to_path_buf();
        let xdg_path = xdg.path().to_path_buf();
        move || {
            Command::new(bin)
                .args([
                    "setup",
                    "--server",
                    &server,
                    "--no-mount",
                    "--no-skill",
                    "--no-migrate",
                    "--no-launchagent",
                ])
                .env("HOME", home_path)
                .env("XDG_CONFIG_HOME", xdg_path)
                .env("MCPFS_TOKEN_STORE", "memory")
                .env("MCPFS_TOKEN", "mcpfs_dev_YWxpY2U.migrate_test")
                .stdin(Stdio::null())
                .output()
        }
    })
    .await
    .unwrap()
    .expect("run mcpfs setup --no-migrate");

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        output.status.success(),
        "mcpfs setup --no-migrate failed:\nstdout:\n{stdout}\nstderr:\n{stderr}"
    );
    assert!(!stdout.contains("NEVER_TOUCH_IN_SETUP"));
    assert!(!stderr.contains("NEVER_TOUCH_IN_SETUP"));

    // Setup must NOT have posted any servers when --no-migrate is set
    let reqs = srv.requests.lock().unwrap().clone();
    assert!(
        !reqs.iter().any(|(m, p, _)| m == "POST" && p.starts_with("/api/servers")),
        "setup --no-migrate must not add servers: {reqs:?}"
    );
}
