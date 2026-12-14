use std::collections::BTreeMap;
use std::io::BufRead;
use std::process::Command;
use std::sync::OnceLock;

use anyhow::{Context, Result, bail};
use regex::Regex;
use url::Url;

use crate::config::redact_url_credentials;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedHeader {
    pub name: String,
    pub value: String,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct HeaderCollectionOptions {
    pub read_stdin: bool,
    pub prompt_bearer_auth: bool,
}

fn op_ref_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#""(op://[^"]+)"|'(op://[^']+)'|(op://[^\s'"]+)"#).expect("valid op:// regex")
    })
}

fn single_trailing_op_ref_start(trimmed: &str) -> Option<usize> {
    if trimmed.contains('"') || trimmed.contains('\'') {
        return None;
    }
    let idx = trimmed.find("op://")?;
    if trimmed[idx + 5..].contains("op://") {
        return None;
    }
    if idx == 0 {
        return Some(0);
    }
    let prefix = &trimmed[..idx];
    if !prefix.ends_with(char::is_whitespace) {
        return None;
    }
    let scheme = prefix.trim();
    if scheme.is_empty()
        || scheme
            .chars()
            .any(|c| c.is_whitespace() || matches!(c, '=' | ';' | ','))
    {
        return None;
    }
    Some(idx)
}

pub fn default_op_read(reference: &str) -> Result<String> {
    let out = Command::new("op")
        .args(["read", reference])
        .output()
        .map_err(|e| anyhow::anyhow!("failed to execute `op read {reference}`: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        bail!(
            "1Password CLI `op read {reference}` failed: {}",
            stderr.trim()
        );
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// Resolves all `op://vault/item/field` references right before sending over HTTPS.
///
/// Supports spaces inside vault/item/section/field names for bare references
/// (`op://Private/Spock Cloud/CF-Access-Client-Id`), scheme-prefixed references
/// (`Bearer op://Private/Spock Cloud/API Token`), and quoted references inside
/// larger header values (`Bearer "op://Private/Spock Cloud/API Token"`).
pub fn resolve_op_references<F>(value: &str, mut resolver: F) -> Result<String>
where
    F: FnMut(&str) -> Result<String>,
{
    if !value.contains("op://") {
        return Ok(value.to_string());
    }
    let trimmed = value.trim();
    if let Some(rel_idx) = single_trailing_op_ref_start(trimmed) {
        let lead = value.len() - value.trim_start().len();
        let trail_start = lead + trimmed.len();
        let op_start = lead + rel_idx;
        let resolved = resolver(&value[op_start..trail_start])?;
        let mut out = String::with_capacity(value.len());
        out.push_str(&value[..op_start]);
        out.push_str(&resolved);
        out.push_str(&value[trail_start..]);
        return Ok(out);
    }

    let mut out = String::with_capacity(value.len());
    let mut last = 0;
    for caps in op_ref_re().captures_iter(value) {
        let full = caps.get(0).expect("full regex match");
        let reference = caps
            .get(1)
            .or_else(|| caps.get(2))
            .or_else(|| caps.get(3))
            .expect("op:// capture group")
            .as_str();
        out.push_str(&value[last..full.start()]);
        let resolved = resolver(reference)?;
        out.push_str(&resolved);
        last = full.end();
    }
    out.push_str(&value[last..]);
    Ok(out)
}

pub fn parse_header_line(line: &str) -> Result<ParsedHeader> {
    let trimmed = line.trim();
    if let Some((k, v)) = trimmed.split_once('=')
        && !k.trim().is_empty()
    {
        return Ok(ParsedHeader {
            name: k.trim().to_string(),
            value: v.trim().to_string(),
        });
    }
    if let Some((k, v)) = trimmed.split_once(':')
        && !k.trim().is_empty()
    {
        return Ok(ParsedHeader {
            name: k.trim().to_string(),
            value: v.trim().to_string(),
        });
    }
    bail!("invalid header {trimmed:?} (expected Key=Value or Key: Value)")
}

pub fn read_headers_from_reader<R: BufRead>(reader: R) -> Result<BTreeMap<String, String>> {
    let mut headers = BTreeMap::new();
    for line in reader.lines() {
        let line = line?;
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let parsed = parse_header_line(trimmed)?;
        headers.insert(parsed.name, parsed.value);
    }
    Ok(headers)
}

pub fn is_sensitive_header_name(key: &str) -> bool {
    let lower = key.trim().to_ascii_lowercase();
    lower == "authorization"
        || lower == "proxy-authorization"
        || lower == "cookie"
        || lower.starts_with("cf-access-")
        || lower.contains("token")
        || lower.contains("secret")
        || lower.contains("api-key")
        || lower.contains("apikey")
}

pub fn has_cf_access_headers(headers: &BTreeMap<String, String>) -> bool {
    headers.keys().any(|k| {
        let lower = k.trim().to_ascii_lowercase();
        lower == "cf-access-client-id"
            || lower == "cf-access-client-secret"
            || lower == "cf-access-token"
            || lower == "cf-access-jwt-assertion"
    })
}

/// Extracts `http(s)://host[:port]` from an MCP endpoint URL for `cloudflared access`.
pub fn mcp_origin_from_url(raw_url: &str) -> Result<String> {
    let safe_raw = redact_url_credentials(raw_url.trim());
    let parsed = Url::parse(raw_url.trim())
        .with_context(|| format!("invalid MCP server URL {safe_raw:?}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        bail!("invalid MCP server URL {safe_raw:?}: scheme must be http or https");
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| anyhow::anyhow!("MCP server URL {safe_raw:?} is missing a host"))?;
    let origin = match parsed.port() {
        Some(port) => format!("{}://{host}:{port}", parsed.scheme()),
        None => format!("{}://{host}", parsed.scheme()),
    };
    Ok(origin)
}

/// Prompts for Cloudflare Access Service Token headers (`CF-Access-Client-Id`
/// and `CF-Access-Client-Secret`), resolving any `op://...` references.
pub fn collect_cf_access_service_token_headers<P, O>(
    mut prompt_fn: P,
    mut op_resolver: O,
) -> Result<BTreeMap<String, String>>
where
    P: FnMut(&str) -> Result<String>,
    O: FnMut(&str) -> Result<String>,
{
    let raw_id = prompt_fn("CF-Access-Client-Id (supports op://...): ")?;
    let client_id = resolve_op_references(raw_id.trim(), &mut op_resolver)?;
    if client_id.trim().is_empty() {
        bail!("CF-Access-Client-Id is required");
    }

    let raw_secret = prompt_fn("CF-Access-Client-Secret (supports op://...): ")?;
    let client_secret = resolve_op_references(raw_secret.trim(), &mut op_resolver)?;
    if client_secret.trim().is_empty() {
        bail!("CF-Access-Client-Secret is required");
    }

    let mut headers = BTreeMap::new();
    headers.insert("CF-Access-Client-Id".to_string(), client_id.trim().to_string());
    headers.insert(
        "CF-Access-Client-Secret".to_string(),
        client_secret.trim().to_string(),
    );
    Ok(headers)
}

pub fn prompt_hidden_tty(prompt: &str) -> Result<String> {
    let clean_prompt = prompt.trim_end().trim_end_matches(':');
    cliclack::password(clean_prompt)
        .allow_empty()
        .interact()
        .map_err(|e| {
            anyhow::anyhow!(
                "interactive hidden prompt requires a TTY (use --header-stdin or op://... in scripts): {e}"
            )
        })
}

pub fn collect_server_headers<R, P, O>(
    header_flags: &[String],
    options: HeaderCollectionOptions,
    stdin: R,
    mut prompt_fn: P,
    mut op_resolver: O,
) -> Result<BTreeMap<String, String>>
where
    R: BufRead,
    P: FnMut(&str) -> Result<String>,
    O: FnMut(&str) -> Result<String>,
{
    let mut headers = BTreeMap::new();

    if options.read_stdin {
        let from_stdin = read_headers_from_reader(stdin)?;
        for (k, v) in from_stdin {
            let resolved = resolve_op_references(&v, &mut op_resolver)?;
            headers.insert(k, resolved);
        }
    }

    if options.prompt_bearer_auth {
        let raw = prompt_fn("Bearer token (hidden): ")?;
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            let resolved = resolve_op_references(trimmed, &mut op_resolver)?;
            let header_val = if resolved.contains(' ') {
                resolved
            } else {
                format!("Bearer {resolved}")
            };
            headers.insert("Authorization".to_string(), header_val);
        }
    }

    for raw in header_flags {
        if !raw.contains('=') {
            let key = raw.trim();
            if key.is_empty() {
                bail!("empty --header name");
            }
            let val = prompt_fn(&format!("Header {key} (hidden): "))?;
            let resolved = resolve_op_references(val.trim(), &mut op_resolver)?;
            headers.insert(key.to_string(), resolved);
            continue;
        }
        let parsed = parse_header_line(raw)?;
        if is_sensitive_header_name(&parsed.name) && !parsed.value.contains("op://") {
            eprintln!(
                "warning: passing {} on argv exposes secrets in shell history; prefer --auth, --header-stdin, or op://vault/item/field",
                parsed.name
            );
        }
        let resolved = resolve_op_references(&parsed.value, &mut op_resolver)?;
        headers.insert(parsed.name, resolved);
    }

    Ok(headers)
}
