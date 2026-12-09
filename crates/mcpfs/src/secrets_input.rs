use std::collections::BTreeMap;
use std::io::BufRead;
use std::process::Command;
use std::sync::OnceLock;

use anyhow::{Result, bail};
use regex::Regex;

fn op_ref_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#"op://[^\s'"]+"#).expect("valid op:// regex"))
}

pub fn default_op_read(reference: &str) -> Result<String> {
    let out = Command::new("op")
        .args(["read", reference])
        .output()
        .map_err(|e| anyhow::anyhow!("failed to execute `op read {reference}`: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        bail!("1Password CLI `op read {reference}` failed: {}", stderr.trim());
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// Resolves all `op://vault/item/field` references right before sending over HTTPS.
pub fn resolve_op_references<F>(value: &str, mut resolver: F) -> Result<String>
where
    F: FnMut(&str) -> Result<String>,
{
    if !value.contains("op://") {
        return Ok(value.to_string());
    }
    let mut out = String::with_capacity(value.len());
    let mut last = 0;
    for m in op_ref_re().find_iter(value) {
        out.push_str(&value[last..m.start()]);
        let resolved = resolver(m.as_str())?;
        out.push_str(&resolved);
        last = m.end();
    }
    out.push_str(&value[last..]);
    Ok(out)
}

pub fn parse_header_line(line: &str) -> Result<(String, String)> {
    let trimmed = line.trim();
    if let Some((k, v)) = trimmed.split_once('=')
        && !k.trim().is_empty()
    {
        return Ok((k.trim().to_string(), v.trim().to_string()));
    }
    if let Some((k, v)) = trimmed.split_once(':')
        && !k.trim().is_empty()
    {
        return Ok((k.trim().to_string(), v.trim().to_string()));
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
        let (k, v) = parse_header_line(trimmed)?;
        headers.insert(k, v);
    }
    Ok(headers)
}

pub fn is_sensitive_header_name(key: &str) -> bool {
    let lower = key.trim().to_ascii_lowercase();
    lower == "authorization"
        || lower == "proxy-authorization"
        || lower == "cookie"
        || lower.contains("token")
        || lower.contains("secret")
        || lower.contains("api-key")
        || lower.contains("apikey")
}

pub fn prompt_hidden_tty(prompt: &str) -> Result<String> {
    rpassword::prompt_password(prompt).map_err(|e| {
        anyhow::anyhow!(
            "interactive hidden prompt requires a TTY (use --header-stdin or op://... in scripts): {e}"
        )
    })
}

pub fn collect_server_headers<R, P, O>(
    header_flags: &[String],
    header_stdin: bool,
    prompt_auth: bool,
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

    if header_stdin {
        let from_stdin = read_headers_from_reader(stdin)?;
        for (k, v) in from_stdin {
            let resolved = resolve_op_references(&v, &mut op_resolver)?;
            headers.insert(k, resolved);
        }
    }

    if prompt_auth {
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
        let (k, v) = parse_header_line(raw)?;
        if is_sensitive_header_name(&k) && !v.contains("op://") {
            eprintln!(
                "warning: passing {k} on argv exposes secrets in shell history; prefer --auth, --header-stdin, or op://vault/item/field"
            );
        }
        let resolved = resolve_op_references(&v, &mut op_resolver)?;
        headers.insert(k, resolved);
    }

    Ok(headers)
}
