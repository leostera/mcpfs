//! Read-only discovery of existing MCP client configuration files.
//!
//! Scans well-known MCP client configs across macOS and Linux (Claude Desktop,
//! Claude Code, Cursor, VS Code, Windsurf, Codex, Pi, OpenCode) to find remote
//! HTTP/SSE servers that can be migrated and cleanly re-authenticated in `mcpfs`.
//!
//! Security invariants:
//! - Strictly read-only: never modifies, creates, or deletes discovered config files.
//! - Secret-blind: never reads, stores, formats, or logs `headers`, `env`, or other
//!   credential fields from discovered configs. Embedded URL userinfo (`user:pass@`)
//!   is stripped during parsing.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use serde_json::Value as JsonValue;
use url::Url;

use crate::client::ServerInfo;
use crate::config::{ResourceKind, validate_name};

const MAX_ALIAS_LEN: usize = 63;

const REMOTE_URL_KEYS: &[&str] = &[
    "url",
    "serverUrl",
    "server_url",
    "httpUrl",
    "http_url",
    "baseUrl",
    "base_url",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfigFormat {
    Json,
    Toml,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigSource {
    pub client: String,
    pub path: PathBuf,
    pub format: ConfigFormat,
}

impl ConfigSource {
    pub fn json(client: impl Into<String>, path: PathBuf) -> Self {
        Self {
            client: client.into(),
            path,
            format: ConfigFormat::Json,
        }
    }

    pub fn toml(client: impl Into<String>, path: PathBuf) -> Self {
        Self {
            client: client.into(),
            path,
            format: ConfigFormat::Toml,
        }
    }

    pub fn from_path(path: PathBuf) -> Self {
        let is_toml = path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("toml"));
        let format = if is_toml {
            ConfigFormat::Toml
        } else {
            ConfigFormat::Json
        };
        let client = path
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|n| !n.is_empty())
            .unwrap_or("config")
            .to_string();
        Self {
            client,
            path,
            format,
        }
    }
}

/// Snapshot of an already-connected server in the user's `mcpfs` account.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExistingServer {
    pub name: String,
    pub url: Option<String>,
}

impl From<&ServerInfo> for ExistingServer {
    fn from(info: &ServerInfo) -> Self {
        Self {
            name: info.name.clone(),
            url: Some(info.url.clone()),
        }
    }
}

/// A remote HTTP/SSE MCP server discovered in local client configs and ready to migrate.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscoveredServer {
    /// Sanitized, collision-free mcpfs server alias (`^[a-z0-9][a-z0-9_-]{0,62}$`).
    pub alias: String,
    /// Clean remote endpoint URL (scheme + host + path, embedded userinfo stripped).
    pub url: String,
    /// Concise display host (`host` or `host:port` when non-default).
    pub host: String,
    /// Deduplicated client labels where this server was discovered.
    pub sources: Vec<String>,
}

impl DiscoveredServer {
    pub fn sources_display(&self) -> String {
        self.sources.join(", ")
    }
}

/// A discovered remote server that is already connected in `mcpfs`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AlreadyConnectedServer {
    pub existing_name: String,
    pub url: String,
    pub host: String,
    pub sources: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DiscoveryReport {
    /// Migratable remote HTTP/SSE servers not yet connected in `mcpfs`.
    pub candidates: Vec<DiscoveredServer>,
    /// Discovered remote servers already present in the user's `mcpfs` account.
    pub already_connected: Vec<AlreadyConnectedServer>,
    /// Number of unique local stdio servers encountered and skipped.
    pub skipped_stdio_count: usize,
    /// Number of existing config files successfully parsed.
    pub scanned_files: usize,
}

impl DiscoveryReport {
    /// Formats a clean 1-line summary for skipped local stdio servers, if any.
    pub fn stdio_summary(&self) -> Option<String> {
        match self.skipped_stdio_count {
            0 => None,
            1 => Some("Skipped 1 local stdio server (mcpfs connects remote HTTP/SSE servers)".into()),
            n => Some(format!(
                "Skipped {n} local stdio servers (mcpfs connects remote HTTP/SSE servers)"
            )),
        }
    }

    /// Formats a clean 1-line summary for already-connected servers, if any.
    pub fn already_connected_summary(&self) -> Option<String> {
        if self.already_connected.is_empty() {
            return None;
        }
        let names: Vec<&str> = self
            .already_connected
            .iter()
            .map(|s| s.existing_name.as_str())
            .collect();
        let noun = if names.len() == 1 {
            "server"
        } else {
            "servers"
        };
        Some(format!(
            "Already connected in mcpfs ({} {noun}): {}",
            names.len(),
            names.join(", ")
        ))
    }
}

/// Formats discovered candidates in aligned `<alias>  <host>  (<sources>)` rows.
pub fn format_candidate_rows(candidates: &[DiscoveredServer]) -> Vec<String> {
    let name_w = candidates
        .iter()
        .map(|c| c.alias.len())
        .max()
        .unwrap_or(0)
        .clamp(6, 24);
    let host_w = candidates
        .iter()
        .map(|c| c.host.len())
        .max()
        .unwrap_or(0)
        .clamp(10, 36);
    candidates
        .iter()
        .map(|c| {
            format!(
                "{:<name_w$}  {:<host_w$}  ({})",
                c.alias,
                c.host,
                c.sources_display()
            )
        })
        .collect()
}

/// Returns all well-known MCP client config file locations across macOS and Linux.
pub fn default_config_sources(home: &Path, cwd: &Path) -> Vec<ConfigSource> {
    vec![
        // Claude Desktop
        ConfigSource::json(
            "Claude Desktop",
            home.join("Library/Application Support/Claude/claude_desktop_config.json"),
        ),
        ConfigSource::json(
            "Claude Desktop",
            home.join(".config/Claude/claude_desktop_config.json"),
        ),
        // Claude Code
        ConfigSource::json("Claude Code", home.join(".claude.json")),
        ConfigSource::json("Claude Code", home.join(".claude/settings.json")),
        ConfigSource::json("Claude Code", cwd.join(".mcp.json")),
        // Cursor
        ConfigSource::json("Cursor", home.join(".cursor/mcp.json")),
        ConfigSource::json("Cursor", cwd.join(".cursor/mcp.json")),
        // VS Code
        ConfigSource::json(
            "VS Code",
            home.join("Library/Application Support/Code/User/mcp.json"),
        ),
        ConfigSource::json("VS Code", home.join(".config/Code/User/mcp.json")),
        ConfigSource::json("VS Code", cwd.join(".vscode/mcp.json")),
        // Windsurf
        ConfigSource::json(
            "Windsurf",
            home.join(".codeium/windsurf/mcp_config.json"),
        ),
        // Codex
        ConfigSource::toml("Codex", home.join(".codex/config.toml")),
        // Pi
        ConfigSource::json("Pi", home.join(".pi/agent/mcp.json")),
        // OpenCode
        ConfigSource::json("OpenCode", home.join(".config/opencode/opencode.json")),
        ConfigSource::json("OpenCode", cwd.join("opencode.json")),
    ]
}

/// Scans all well-known MCP client configs for the given `home` and `cwd`.
/// Missing or unreadable files are silently skipped.
pub fn discover_default(home: &Path, cwd: &Path, existing: &[ExistingServer]) -> DiscoveryReport {
    let sources = default_config_sources(home, cwd);
    discover_from_sources(&sources, existing)
}

/// Scans an explicit config file passed via `--from <path>`.
/// Unlike auto-discovery, fails with a clear error if the file does not exist or
/// cannot be parsed (without ever echoing secret values from the file).
pub fn discover_from_file(path: &Path, existing: &[ExistingServer]) -> Result<DiscoveryReport> {
    if !path.is_file() {
        bail!("config file not found: {}", path.display());
    }
    let source = ConfigSource::from_path(path.to_path_buf());
    let raw = fs::read_to_string(path)
        .with_context(|| format!("read MCP config {}", path.display()))?;
    let mut acc = DiscoveryAccumulator::new(existing);
    acc.parse_source_content(&source, &raw)
        .with_context(|| format!("parse MCP config {}", path.display()))?;
    acc.scanned_files = 1;
    Ok(acc.finish())
}

/// Scans an explicit slice of [`ConfigSource`] entries (pure/testable core).
/// Missing or malformed files are ignored cleanly without failing the scan.
pub fn discover_from_sources(
    sources: &[ConfigSource],
    existing: &[ExistingServer],
) -> DiscoveryReport {
    let mut acc = DiscoveryAccumulator::new(existing);
    let mut seen_paths = BTreeSet::new();

    for source in sources {
        if !source.path.is_file() {
            continue;
        }
        let canonical = fs::canonicalize(&source.path).unwrap_or_else(|_| source.path.clone());
        if !seen_paths.insert(canonical) {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&source.path) else {
            continue;
        };
        if acc.parse_source_content(source, &raw).is_ok() {
            acc.scanned_files += 1;
        }
    }

    acc.finish()
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedRemoteUrl {
    /// Canonical lowercase key used for deduplication and matching existing servers.
    dedup_key: String,
    /// Clean URL passed to `mcpfs add` (embedded userinfo stripped).
    clean_url: String,
    /// Concise display host (`host` or `host:port` if non-default).
    host: String,
}

fn parse_remote_url(raw: &str) -> Option<ParsedRemoteUrl> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut parsed = Url::parse(trimmed).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    let host_str = parsed.host_str()?.to_string();
    if host_str.is_empty() {
        return None;
    }

    // Never propagate embedded credentials (`user:pass@host`) from legacy configs.
    let _ = parsed.set_username("");
    let _ = parsed.set_password(None);
    parsed.set_fragment(None);

    let host_display = match parsed.port() {
        Some(port) => format!("{host_str}:{port}"),
        None => host_str,
    };

    let raw_path = parsed.path();
    let trimmed_path = raw_path.trim_end_matches('/');
    let dedup_path = if trimmed_path.is_empty() {
        ""
    } else {
        trimmed_path
    };

    let clean_path = if trimmed_path.is_empty() {
        if raw_path == "/" { "/" } else { "" }
    } else {
        trimmed_path
    };

    let mut dedup_key = format!("{}://{host_display}{dedup_path}", parsed.scheme());
    let mut clean_url = format!("{}://{host_display}{clean_path}", parsed.scheme());
    if let Some(q) = parsed.query().filter(|q| !q.is_empty()) {
        dedup_key.push('?');
        dedup_key.push_str(q);
        clean_url.push('?');
        clean_url.push_str(q);
    }

    Some(ParsedRemoteUrl {
        dedup_key,
        clean_url,
        host: host_display,
    })
}

/// Normalizes a server URL for equality/dedup comparison.
pub fn normalize_server_url_key(raw: &str) -> Option<String> {
    parse_remote_url(raw).map(|u| u.dedup_key)
}

/// Inputs used to derive a clean `mcpfs` server alias slug.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AliasSeed<'a> {
    pub raw_name: &'a str,
    pub fallback_host: &'a str,
}

/// Sanitizes an arbitrary server name into a valid `mcpfs` alias slug
/// (`^[a-z0-9][a-z0-9_-]{0,62}$`), falling back to the host label if empty.
pub fn sanitize_alias(seed: AliasSeed<'_>) -> String {
    let primary = slugify_alias_candidate(seed.raw_name);
    if !primary.is_empty() {
        return primary;
    }
    let host_no_port = seed
        .fallback_host
        .split(':')
        .next()
        .unwrap_or(seed.fallback_host);
    let host_label = if host_no_port.parse::<std::net::IpAddr>().is_ok() {
        host_no_port
    } else {
        host_no_port
            .split('.')
            .find(|seg| {
                !seg.is_empty()
                    && !matches!(
                        seg.to_ascii_lowercase().as_str(),
                        "mcp" | "www" | "api" | "app" | "com" | "org" | "net" | "io" | "dev" | "ai"
                    )
            })
            .unwrap_or(host_no_port)
    };
    let from_host = slugify_alias_candidate(host_label);
    if !from_host.is_empty() {
        return from_host;
    }
    "server".to_string()
}

fn slugify_alias_candidate(input: &str) -> String {
    let mut out = String::with_capacity(input.len().min(MAX_ALIAS_LEN));
    let mut prev_sep = false;

    for ch in input.trim().chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_lowercase() || lower.is_ascii_digit() {
            out.push(lower);
            prev_sep = false;
        } else if lower == '_' || lower == '-' {
            if !out.is_empty() && !prev_sep {
                out.push(lower);
                prev_sep = true;
            }
        } else if !out.is_empty() && !prev_sep {
            out.push('-');
            prev_sep = true;
        }
    }

    let trimmed = out
        .trim_start_matches(|c: char| !c.is_ascii_alphanumeric())
        .trim_end_matches(['-', '_']);
    let truncated: String = trimmed.chars().take(MAX_ALIAS_LEN).collect();
    truncated.trim_end_matches(['-', '_']).to_string()
}

fn allocate_unique_alias(base: &str, used: &mut BTreeSet<String>) -> String {
    if used.insert(base.to_string()) {
        debug_assert!(validate_name(ResourceKind::Server, base).is_ok());
        return base.to_string();
    }
    for idx in 2u32.. {
        let suffix = format!("-{idx}");
        let max_base = MAX_ALIAS_LEN.saturating_sub(suffix.len());
        let prefix: String = base.chars().take(max_base).collect();
        let prefix = prefix.trim_end_matches(['-', '_']);
        let candidate = if prefix.is_empty() {
            format!("server{suffix}")
        } else {
            format!("{prefix}{suffix}")
        };
        if used.insert(candidate.clone()) {
            debug_assert!(validate_name(ResourceKind::Server, &candidate).is_ok());
            return candidate;
        }
    }
    unreachable!("unbounded u32 alias suffix loop")
}

struct PendingRemote {
    raw_name: String,
    parsed: ParsedRemoteUrl,
    sources: Vec<String>,
}

struct DiscoveryAccumulator {
    existing_by_url: BTreeMap<String, String>,
    existing_names: BTreeSet<String>,
    remotes: BTreeMap<String, PendingRemote>,
    stdio_names: BTreeSet<String>,
    scanned_files: usize,
}

impl DiscoveryAccumulator {
    fn new(existing: &[ExistingServer]) -> Self {
        let mut existing_by_url = BTreeMap::new();
        let mut existing_names = BTreeSet::new();
        for srv in existing {
            let trimmed_name = srv.name.trim();
            if !trimmed_name.is_empty() {
                existing_names.insert(trimmed_name.to_ascii_lowercase());
            }
            if let Some(raw_url) = srv.url.as_deref()
                && let Some(key) = normalize_server_url_key(raw_url)
            {
                existing_by_url.insert(key, srv.name.clone());
            }
        }
        Self {
            existing_by_url,
            existing_names,
            remotes: BTreeMap::new(),
            stdio_names: BTreeSet::new(),
            scanned_files: 0,
        }
    }

    fn record_remote(&mut self, raw_name: &str, parsed: ParsedRemoteUrl, client: &str) {
        let key = parsed.dedup_key.clone();
        match self.remotes.get_mut(&key) {
            Some(entry) => {
                if !entry.sources.iter().any(|s| s == client) {
                    entry.sources.push(client.to_string());
                }
            }
            None => {
                self.remotes.insert(
                    key,
                    PendingRemote {
                        raw_name: raw_name.to_string(),
                        parsed,
                        sources: vec![client.to_string()],
                    },
                );
            }
        }
    }

    fn record_stdio(&mut self, raw_name: &str) {
        let key = raw_name.trim().to_ascii_lowercase();
        if !key.is_empty() {
            self.stdio_names.insert(key);
        }
    }

    fn finish(self) -> DiscoveryReport {
        let mut already_connected = Vec::new();
        let mut new_entries = Vec::new();

        for (key, entry) in self.remotes {
            if let Some(existing_name) = self.existing_by_url.get(&key) {
                already_connected.push(AlreadyConnectedServer {
                    existing_name: existing_name.clone(),
                    url: entry.parsed.clean_url,
                    host: entry.parsed.host,
                    sources: entry.sources,
                });
            } else {
                let base_alias = sanitize_alias(AliasSeed {
                    raw_name: &entry.raw_name,
                    fallback_host: &entry.parsed.host,
                });
                new_entries.push((base_alias, key, entry));
            }
        }

        // Deterministic ordering before assigning collision suffixes (`-2`, `-3`, ...).
        new_entries.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));

        let mut used_aliases = self.existing_names;
        let mut candidates = Vec::with_capacity(new_entries.len());
        for (base_alias, _key, entry) in new_entries {
            let alias = allocate_unique_alias(&base_alias, &mut used_aliases);
            candidates.push(DiscoveredServer {
                alias,
                url: entry.parsed.clean_url,
                host: entry.parsed.host,
                sources: entry.sources,
            });
        }

        already_connected.sort_by(|a, b| a.existing_name.cmp(&b.existing_name));

        DiscoveryReport {
            candidates,
            already_connected,
            skipped_stdio_count: self.stdio_names.len(),
            scanned_files: self.scanned_files,
        }
    }
    fn parse_source_content(&mut self, source: &ConfigSource, raw: &str) -> Result<()> {
        match source.format {
            ConfigFormat::Json => {
                let value = parse_json_or_jsonc(raw).map_err(|_| anyhow::anyhow!("invalid JSON"))?;
                self.extract_from_json(&value, &source.client);
                Ok(())
            }
            ConfigFormat::Toml => {
                let value: toml::Value =
                    toml::from_str(raw).map_err(|_| anyhow::anyhow!("invalid TOML"))?;
                self.extract_from_toml(&value, &source.client);
                Ok(())
            }
        }
    }

    fn extract_from_json(&mut self, root: &JsonValue, client: &str) {
        let Some(obj) = root.as_object() else {
            return;
        };

        if let Some(map) = obj.get("mcpServers").and_then(JsonValue::as_object) {
            self.extract_json_server_map(map, client);
        }

        if let Some(map) = obj.get("servers").and_then(JsonValue::as_object) {
            self.extract_json_server_map(map, client);
        }

        if let Some(mcp_map) = obj.get("mcp").and_then(JsonValue::as_object) {
            // VS Code settings style (`"mcp": { "servers": { ... } }`) vs
            // OpenCode style (`"mcp": { "<name>": { "type": "remote", "url": "..." } }`).
            if let Some(nested) = mcp_map.get("servers").and_then(JsonValue::as_object)
                && !looks_like_json_server_def(nested)
            {
                self.extract_json_server_map(nested, client);
            } else {
                self.extract_json_server_map(mcp_map, client);
            }
        }

        // Claude Code stores per-project MCP configs under `~/.claude.json -> projects.<dir>.mcpServers`.
        if let Some(projects) = obj.get("projects").and_then(JsonValue::as_object) {
            for proj_val in projects.values() {
                if let Some(proj_obj) = proj_val.as_object()
                    && let Some(map) = proj_obj.get("mcpServers").and_then(JsonValue::as_object)
                {
                    self.extract_json_server_map(map, client);
                }
            }
        }
    }

    fn extract_json_server_map(
        &mut self,
        map: &serde_json::Map<String, JsonValue>,
        client: &str,
    ) {
        for (name, val) in map {
            let Some(entry) = val.as_object() else {
                continue;
            };
            self.classify_json_entry(name, entry, client);
        }
    }

    fn classify_json_entry(
        &mut self,
        name: &str,
        entry: &serde_json::Map<String, JsonValue>,
        client: &str,
    ) {
        // Only inspect URL and transport/command fields; NEVER read `headers`, `env`, or auth tokens.
        for key in REMOTE_URL_KEYS {
            if let Some(raw_url) = entry.get(*key).and_then(JsonValue::as_str) {
                if let Some(parsed) = parse_remote_url(raw_url) {
                    self.record_remote(name, parsed, client);
                }
                return;
            }
        }

        let is_local_type = entry
            .get("type")
            .and_then(JsonValue::as_str)
            .map(|t| matches!(t.to_ascii_lowercase().as_str(), "stdio" | "local"))
            .unwrap_or(false);

        if json_has_command(entry.get("command")) || is_local_type {
            self.record_stdio(name);
        }
    }

    fn extract_from_toml(&mut self, root: &toml::Value, client: &str) {
        let Some(table) = root.as_table() else {
            return;
        };

        for container_key in ["mcp_servers", "mcpServers", "servers"] {
            if let Some(servers) = table.get(container_key).and_then(toml::Value::as_table) {
                for (name, val) in servers {
                    let Some(entry) = val.as_table() else {
                        continue;
                    };
                    self.classify_toml_entry(name, entry, client);
                }
            }
        }
    }

    fn classify_toml_entry(
        &mut self,
        name: &str,
        entry: &toml::map::Map<String, toml::Value>,
        client: &str,
    ) {
        // Only inspect URL and transport/command fields; NEVER read `http_headers`, `headers`, `env`, etc.
        for key in REMOTE_URL_KEYS {
            if let Some(raw_url) = entry.get(*key).and_then(toml::Value::as_str) {
                if let Some(parsed) = parse_remote_url(raw_url) {
                    self.record_remote(name, parsed, client);
                }
                return;
            }
        }

        let is_local_type = entry
            .get("type")
            .and_then(toml::Value::as_str)
            .map(|t| matches!(t.to_ascii_lowercase().as_str(), "stdio" | "local"))
            .unwrap_or(false);

        if toml_has_command(entry.get("command")) || is_local_type {
            self.record_stdio(name);
        }
    }
}

fn parse_json_or_jsonc(raw: &str) -> Result<JsonValue, serde_json::Error> {
    match serde_json::from_str::<JsonValue>(raw) {
        Ok(val) => Ok(val),
        Err(_) => {
            let no_comments = strip_jsonc_comments(raw);
            let stripped = strip_trailing_commas(&no_comments);
            serde_json::from_str::<JsonValue>(&stripped)
        }
    }
}

/// Strips `//` line comments and `/* ... */` block comments outside JSON string literals.
fn strip_jsonc_comments(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    let mut in_string = false;
    let mut escaped = false;

    while i < bytes.len() {
        let ch = input[i..].chars().next().unwrap_or('\0');
        let ch_len = ch.len_utf8();

        if in_string {
            out.push(ch);
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            i += ch_len;
            continue;
        }

        if ch == '"' {
            in_string = true;
            out.push(ch);
            i += ch_len;
        } else if ch == '/' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
        } else if ch == '/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                if bytes[i] == b'\n' {
                    out.push('\n');
                }
                i += 1;
            }
            i = (i + 2).min(bytes.len());
        } else {
            out.push(ch);
            i += ch_len;
        }
    }

    out
}

/// Removes trailing commas before `}` or `]` outside JSON string literals.
fn strip_trailing_commas(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let chars: Vec<char> = input.chars().collect();
    let mut idx = 0;
    let mut in_string = false;
    let mut escaped = false;

    while idx < chars.len() {
        let ch = chars[idx];
        if in_string {
            out.push(ch);
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            idx += 1;
            continue;
        }
        if ch == '"' {
            in_string = true;
            out.push(ch);
            idx += 1;
            continue;
        }
        if ch == ',' {
            let mut lookahead = idx + 1;
            while lookahead < chars.len() && chars[lookahead].is_whitespace() {
                lookahead += 1;
            }
            if lookahead < chars.len() && matches!(chars[lookahead], '}' | ']') {
                idx += 1;
                continue;
            }
        }
        out.push(ch);
        idx += 1;
    }

    out
}

fn looks_like_json_server_def(map: &serde_json::Map<String, JsonValue>) -> bool {
    REMOTE_URL_KEYS.iter().any(|k| map.contains_key(*k))
        || map.contains_key("command")
        || map.contains_key("args")
}

fn json_has_command(val: Option<&JsonValue>) -> bool {
    if let Some(JsonValue::String(s)) = val {
        return !s.trim().is_empty();
    }
    if let Some(JsonValue::Array(arr)) = val {
        return !arr.is_empty();
    }
    false
}

fn toml_has_command(val: Option<&toml::Value>) -> bool {
    if let Some(toml::Value::String(s)) = val {
        return !s.trim().is_empty();
    }
    if let Some(toml::Value::Array(arr)) = val {
        return !arr.is_empty();
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_alias_enforces_slug_invariants() {
        let alias = |raw_name, fallback_host| {
            sanitize_alias(AliasSeed {
                raw_name,
                fallback_host,
            })
        };
        assert_eq!(alias("Linear", "mcp.linear.app"), "linear");
        assert_eq!(alias("My Cool Server!!", "mcp.example.com"), "my-cool-server");
        assert_eq!(
            alias("__leading_underscore", "mcp.example.com"),
            "leading_underscore"
        );
        assert_eq!(
            alias("@modelcontextprotocol/github", "api.github.com"),
            "modelcontextprotocol-github"
        );
        assert_eq!(alias("...", "mcp.sentry.dev"), "sentry");
        assert_eq!(alias("   ", "127.0.0.1:8080"), "127-0-0-1");

        let long_name = "a".repeat(90);
        let slug = alias(&long_name, "mcp.example.com");
        assert_eq!(slug.len(), MAX_ALIAS_LEN);
        assert!(validate_name(ResourceKind::Server, &slug).is_ok());
    }

    #[test]
    fn parse_remote_url_normalizes_and_strips_embedded_credentials() {
        let a = parse_remote_url("HTTPS://user:super_secret_pw@MCP.LINEAR.APP:443/mcp/#frag")
            .expect("valid https url");
        let b = parse_remote_url("https://mcp.linear.app/mcp").expect("valid https url");

        assert_eq!(a.dedup_key, b.dedup_key);
        assert_eq!(a.clean_url, "https://mcp.linear.app/mcp");
        assert_eq!(a.host, "mcp.linear.app");
        assert!(!a.clean_url.contains("super_secret_pw"));
        assert!(!a.dedup_key.contains("super_secret_pw"));

        let custom_port = parse_remote_url("http://localhost:8787/mcp/").expect("valid http url");
        assert_eq!(custom_port.host, "localhost:8787");
        assert_eq!(custom_port.clean_url, "http://localhost:8787/mcp");

        assert!(parse_remote_url("stdio://local").is_none());
        assert!(parse_remote_url("${MCP_URL}").is_none());
    }

    #[test]
    fn strip_jsonc_handles_comments_and_trailing_commas() {
        let raw = r#"{
            // Line comment with "https://ignored.example/mcp"
            "servers": {
                /* Block comment */
                "sentry": {
                    "url": "https://mcp.sentry.dev/mcp", // inline comment
                },
            },
        }"#;
        let parsed = parse_json_or_jsonc(raw).expect("jsonc should parse");
        assert_eq!(
            parsed["servers"]["sentry"]["url"].as_str(),
            Some("https://mcp.sentry.dev/mcp")
        );
    }
}
