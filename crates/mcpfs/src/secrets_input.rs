use std::collections::BTreeMap;
use std::io::BufRead;
use std::process::Command;
use std::sync::OnceLock;

use anyhow::{Result, bail};
use regex::Regex;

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
    RE.get_or_init(|| Regex::new(r#"op://[^\s'"]+"#).expect("valid op:// regex"))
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
        || lower.contains("token")
        || lower.contains("secret")
        || lower.contains("api-key")
        || lower.contains("apikey")
}

pub fn prompt_hidden_tty(prompt: &str) -> Result<String> {
    let clean_prompt = prompt.trim_end().trim_end_matches(':');
    dialoguer::Password::new()
        .with_prompt(clean_prompt)
        .allow_empty_password(true)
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
