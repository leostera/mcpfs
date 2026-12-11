use std::io::{self, Read, Write};
use std::path::Path;

use anyhow::Result;
use serde::{Deserialize, Serialize};

use crate::socket::SocketClient;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCredentialRequest {
    #[serde(default)]
    pub protocol: String,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub path: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCredentialResponse {
    pub matched: bool,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
}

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
/// Queries the running daemon over its `0600` Unix socket for a fresh short-lived workspace token
/// only when `(host, path)` matches a mounted mcpfs workspace remote.
pub async fn run_git_credential_helper(action: &str, socket_path: &Path) -> Result<()> {
    if action != "get" {
        // `store` and `erase` are intentional no-ops: credentials never persist on disk.
        return Ok(());
    }
    let mut input = String::new();
    io::stdin().read_to_string(&mut input)?;
    let req = parse_credential_input(&input);
    if req.host.is_empty() {
        return Ok(());
    }
    let client = SocketClient::new(socket_path.to_path_buf());
    let Ok(resp) = client.git_credential(&req).await else {
        return Ok(());
    };
    if resp.matched && !resp.password.is_empty() {
        let mut stdout = io::stdout().lock();
        writeln!(stdout, "username={}", resp.username)?;
        writeln!(stdout, "password={}", resp.password)?;
        stdout.flush()?;
    }
    Ok(())
}
