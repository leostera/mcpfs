use std::io::{self, Read, Write};
use std::path::Path;

use anyhow::Result;

pub use crate::socket::{GitCredentialRequest, GitCredentialResponse};
use crate::socket::SocketClient;

/// Parses Git's `credential` helper key=value stdin format.
pub fn parse_credential_input(stdin_text: &str) -> GitCredentialRequest {
    let mut req = GitCredentialRequest::default();
    for line in stdin_text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            break;
        }
        let Some((key, value)) = trimmed.split_once('=') else {
            continue;
        };
        match key.trim() {
            "protocol" => req.protocol = value.trim().to_string(),
            "host" => req.host = value.trim().to_string(),
            "path" => req.path = value.trim().to_string(),
            _ => {}
        }
    }
    req
}

/// Implements `mcpfs git-credential <get|store|erase>`.
///
/// - `get`: queries the daemon over its `0600` Unix socket for a fresh short-lived workspace token
///   strictly pinned by `(protocol, host, path)`.
/// - `erase`: invalidates the cached in-memory token for `(protocol, host, path)` so the next
///   `get` immediately refreshes from the server.
/// - `store`: intentional no-op (tokens never persist on disk).
pub async fn run_git_credential_helper(action: &str, socket_path: &Path) -> Result<()> {
    if action != "get" && action != "erase" {
        return Ok(());
    }
    let mut input = String::new();
    io::stdin().read_to_string(&mut input)?;
    let mut req = parse_credential_input(&input);
    req.action = action.to_string();
    if req.host.is_empty() {
        return Ok(());
    }
    let client = SocketClient::new(socket_path.to_path_buf());
    let Ok(resp) = client.git_credential(&req).await else {
        return Ok(());
    };
    if action == "get" && resp.matched && !resp.password.is_empty() {
        let mut stdout = io::stdout().lock();
        writeln!(stdout, "username={}", resp.username)?;
        writeln!(stdout, "password={}", resp.password)?;
        stdout.flush()?;
    }
    Ok(())
}
