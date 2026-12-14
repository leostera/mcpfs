use std::process::Command;

use anyhow::{Context, Result, bail};

use crate::config::redact_url_credentials;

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

