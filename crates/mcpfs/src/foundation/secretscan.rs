use std::collections::HashSet;
use std::fmt;
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::Path;
use std::process::Command;
use std::sync::OnceLock;

use anyhow::{Context, Result};
use regex::Regex;
use serde::{Deserialize, Serialize};

const STREAM_SCAN_THRESHOLD_BYTES: u64 = 4 * 1024 * 1024;
const STREAM_CHUNK_BYTES: usize = 1024 * 1024;
const STREAM_OVERLAP_BYTES: usize = 4096;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SecretFinding {
    pub file: String,
    pub line: usize,
    pub rule: String,
    pub preview: String,
}

impl fmt::Display for SecretFinding {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{}:{} [{}] ({})",
            self.file, self.line, self.rule, self.preview
        )
    }
}

struct SecretRule {
    name: &'static str,
    pattern: Regex,
}

fn secret_rules() -> &'static [SecretRule] {
    static RULES: OnceLock<Vec<SecretRule>> = OnceLock::new();
    RULES.get_or_init(|| {
        vec![
            SecretRule {
                name: "mcpfs-device-token",
                pattern: Regex::new(r"\bmcpfs_dev_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{16,}")
                    .expect("valid regex"),
            },
            SecretRule {
                name: "artifacts-token",
                pattern: Regex::new(r"\bart_v2_[A-Za-z0-9_-]{16,}").expect("valid regex"),
            },
            SecretRule {
                name: "github-token",
                pattern: Regex::new(r"\bgh[pousr]_[A-Za-z0-9]{36}\b").expect("valid regex"),
            },
            SecretRule {
                name: "github-pat",
                pattern: Regex::new(r"\bgithub_pat_[A-Za-z0-9_]{22,}\b").expect("valid regex"),
            },
            SecretRule {
                name: "openai-anthropic-key",
                pattern: Regex::new(r"\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}")
                    .expect("valid regex"),
            },
            SecretRule {
                name: "aws-access-key",
                pattern: Regex::new(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b").expect("valid regex"),
            },
            SecretRule {
                name: "slack-token",
                pattern: Regex::new(r"\bxox[baprs]-[0-9A-Za-z-]{10,}").expect("valid regex"),
            },
            SecretRule {
                name: "linear-api-key",
                pattern: Regex::new(r"\blin_api_[A-Za-z0-9]{20,}\b").expect("valid regex"),
            },
            SecretRule {
                name: "private-key-block",
                pattern: Regex::new(r"-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----")
                    .expect("valid regex"),
            },
            SecretRule {
                name: "mcpfs-token",
                pattern: Regex::new(r"\bmcpfs_(?:tok|code|ho|flow)_[A-Za-z0-9._-]{12,}\b")
                    .expect("valid regex"),
            },
            SecretRule {
                name: "google-api-key",
                pattern: Regex::new(r"\bAIza[0-9A-Za-z_-]{35}\b").expect("valid regex"),
            },
            SecretRule {
                name: "bearer-jwt",
                pattern: Regex::new(
                    r"(?i)\bBearer\s+eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}",
                )
                .expect("valid regex"),
            },
            SecretRule {
                name: "env-secret-assignment",
                pattern: Regex::new(
                    r"^\s*(?:export\s+)?[A-Z0-9_]*(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|PRIVATE_KEY|CLIENT_SECRET|AUTH_TOKEN|DATABASE_PASSWORD)\s*=\s*['\x22]?[A-Za-z0-9/+_.-]{16,}['\x22]?",
                )
                .expect("valid regex"),
            },
        ]
    })
}

fn is_binary_content(data: &[u8]) -> bool {
    let check_len = data.len().min(8192);
    data[..check_len].contains(&0)
}

fn is_printable_ascii_u16(unit: u16) -> bool {
    matches!(unit, 0x09 | 0x0A | 0x0D | 0x20..=0x7E)
}

fn decode_utf16_bytes(bytes: &[u8], little_endian: bool) -> Option<String> {
    // Ignore a stray trailing odd byte so UTF-16LE/BE files with BOM cannot bypass scanning.
    let even_len = bytes.len() - (bytes.len() % 2);
    if even_len < 2 {
        return None;
    }
    let units: Vec<u16> = bytes[..even_len]
        .as_chunks::<2>()
        .0
        .iter()
        .map(|&pair| {
            if little_endian {
                u16::from_le_bytes(pair)
            } else {
                u16::from_be_bytes(pair)
            }
        })
        .collect();
    Some(String::from_utf16_lossy(&units))
}

fn looks_like_bomless_utf16(bytes: &[u8], little_endian: bool) -> bool {
    if bytes.len() < 16 {
        return false;
    }
    let sample_len = bytes.len().min(512);
    let sample = &bytes[..sample_len - (sample_len % 2)];
    let total_units = sample.len() / 2;
    let mut printable = 0usize;
    let mut zero_high = 0usize;
    for &pair in sample.as_chunks::<2>().0 {
        let (low, high) = if little_endian {
            (pair[0], pair[1])
        } else {
            (pair[1], pair[0])
        };
        if high == 0 {
            zero_high += 1;
        }
        let unit = u16::from_le_bytes([low, high]);
        if is_printable_ascii_u16(unit) {
            printable += 1;
        }
    }
    zero_high * 5 >= total_units * 4 && printable * 5 >= total_units * 4
}

fn decode_scannable_text(data: &[u8]) -> Option<String> {
    if data.is_empty() {
        return None;
    }
    if data.starts_with(&[0xFF, 0xFE]) {
        return decode_utf16_bytes(&data[2..], true);
    }
    if data.starts_with(&[0xFE, 0xFF]) {
        return decode_utf16_bytes(&data[2..], false);
    }
    if looks_like_bomless_utf16(data, true) {
        return decode_utf16_bytes(data, true);
    }
    if looks_like_bomless_utf16(data, false) {
        return decode_utf16_bytes(data, false);
    }
    if is_binary_content(data) {
        return None;
    }
    Some(String::from_utf8_lossy(data).into_owned())
}

fn redact_preview(matched: &str) -> String {
    if matched.starts_with("-----BEGIN ") {
        return matched.to_string();
    }
    let chars: Vec<char> = matched.chars().collect();
    if chars.len() <= 10 {
        return "***".to_string();
    }
    let prefix: String = chars[..4].iter().collect();
    let suffix: String = chars[chars.len() - 2..].iter().collect();
    format!("{prefix}****{suffix}")
}

fn is_unsafe_symlink_target(target: &str) -> bool {
    let trimmed = target.trim();
    if trimmed.starts_with('/') {
        return true;
    }
    Path::new(trimmed)
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir | std::path::Component::RootDir))
}

fn scan_symlink_target(rel_path: &str, target: &str) -> Vec<SecretFinding> {
    let mut findings = scan_content(rel_path, target.as_bytes());
    if is_unsafe_symlink_target(target) {
        findings.push(SecretFinding {
            file: rel_path.to_string(),
            line: 1,
            rule: "unsafe-symlink".to_string(),
            preview: "symlink escapes worktree".to_string(),
        });
    }
    findings
}

fn decode_json_escapes(line: &str) -> Option<String> {
    if !line.contains('\\') {
        return None;
    }
    let bytes = line.as_bytes();
    let mut out = String::with_capacity(line.len());
    let mut i = 0;
    let mut changed = false;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            match bytes[i + 1] {
                b'n' => {
                    out.push('\n');
                    i += 2;
                    changed = true;
                    continue;
                }
                b'r' => {
                    out.push('\r');
                    i += 2;
                    changed = true;
                    continue;
                }
                b't' => {
                    out.push('\t');
                    i += 2;
                    changed = true;
                    continue;
                }
                b'"' => {
                    out.push('"');
                    i += 2;
                    changed = true;
                    continue;
                }
                b'/' => {
                    out.push('/');
                    i += 2;
                    changed = true;
                    continue;
                }
                b'\\' => {
                    out.push('\\');
                    i += 2;
                    changed = true;
                    continue;
                }
                b'u' if i + 6 <= bytes.len() => {
                    if let Ok(hex) = std::str::from_utf8(&bytes[i + 2..i + 6])
                        && let Ok(code) = u32::from_str_radix(hex, 16)
                        && let Some(ch) = char::from_u32(code)
                    {
                        out.push(ch);
                        i += 6;
                        changed = true;
                        continue;
                    }
                }
                _ => {}
            }
        }
        let ch = line[i..].chars().next()?;
        out.push(ch);
        i += ch.len_utf8();
    }
    changed.then_some(out)
}

fn scan_text_lines(
    rel_path: &str,
    text: &str,
    line_offset: usize,
    findings: &mut Vec<SecretFinding>,
) {
    let rules = secret_rules();
    for (idx, line) in text.lines().enumerate() {
        let line_no = line_offset + idx + 1;
        let mut matched_rules: HashSet<&'static str> = HashSet::new();
        for rule in rules {
            if let Some(m) = rule.pattern.find(line) {
                matched_rules.insert(rule.name);
                findings.push(SecretFinding {
                    file: rel_path.to_string(),
                    line: line_no,
                    rule: rule.name.to_string(),
                    preview: redact_preview(m.as_str()),
                });
            }
        }
        if let Some(unescaped) = decode_json_escapes(line) {
            for rule in rules {
                if matched_rules.contains(rule.name) {
                    continue;
                }
                if let Some(m) = rule.pattern.find(&unescaped) {
                    matched_rules.insert(rule.name);
                    findings.push(SecretFinding {
                        file: rel_path.to_string(),
                        line: line_no,
                        rule: rule.name.to_string(),
                        preview: redact_preview(m.as_str()),
                    });
                }
            }
        }
    }
}

/// Scans a single file's bytes for leaked secrets. Decodes UTF-16LE/BE text
/// (with or without BOM), handles JSON string escapes, and skips genuine binary blobs.
pub fn scan_content(rel_path: &str, data: &[u8]) -> Vec<SecretFinding> {
    let Some(text) = decode_scannable_text(data) else {
        return Vec::new();
    };
    let mut findings = Vec::new();
    scan_text_lines(rel_path, &text, 0, &mut findings);
    findings
}

#[derive(Clone, Copy)]
enum StreamEncoding {
    Utf8,
    Utf16Le,
    Utf16Be,
    Binary,
}

#[derive(Clone, Copy)]
struct StreamHeader {
    encoding: StreamEncoding,
    bom_len: usize,
}

#[derive(Hash, PartialEq, Eq)]
struct FindingKey {
    line: usize,
    rule: String,
}

fn detect_stream_encoding(head: &[u8]) -> StreamHeader {
    if head.starts_with(&[0xFF, 0xFE]) {
        return StreamHeader {
            encoding: StreamEncoding::Utf16Le,
            bom_len: 2,
        };
    }
    if head.starts_with(&[0xFE, 0xFF]) {
        return StreamHeader {
            encoding: StreamEncoding::Utf16Be,
            bom_len: 2,
        };
    }
    if looks_like_bomless_utf16(head, true) {
        return StreamHeader {
            encoding: StreamEncoding::Utf16Le,
            bom_len: 0,
        };
    }
    if looks_like_bomless_utf16(head, false) {
        return StreamHeader {
            encoding: StreamEncoding::Utf16Be,
            bom_len: 0,
        };
    }
    if is_binary_content(head) {
        return StreamHeader {
            encoding: StreamEncoding::Binary,
            bom_len: 0,
        };
    }
    StreamHeader {
        encoding: StreamEncoding::Utf8,
        bom_len: 0,
    }
}

pub fn scan_reader_streaming(rel_path: &str, mut file: impl Read) -> Result<Vec<SecretFinding>> {
    let mut read_buf = vec![0u8; STREAM_CHUNK_BYTES];
    let first_n = file
        .read(&mut read_buf)
        .with_context(|| format!("read {rel_path} for secret scan"))?;
    if first_n == 0 {
        return Ok(Vec::new());
    }
    let header = detect_stream_encoding(&read_buf[..first_n]);
    if matches!(header.encoding, StreamEncoding::Binary) {
        return Ok(Vec::new());
    }

    let mut findings = Vec::new();
    let mut window = read_buf[header.bom_len..first_n].to_vec();
    let mut line_offset = 0usize;
    let mut seen: HashSet<FindingKey> = HashSet::new();

    loop {
        let decoded = match header.encoding {
            StreamEncoding::Utf8 => String::from_utf8_lossy(&window).into_owned(),
            StreamEncoding::Utf16Le => decode_utf16_bytes(&window, true).unwrap_or_default(),
            StreamEncoding::Utf16Be => decode_utf16_bytes(&window, false).unwrap_or_default(),
            StreamEncoding::Binary => break,
        };
        let mut chunk_findings = Vec::new();
        scan_text_lines(rel_path, &decoded, line_offset, &mut chunk_findings);
        for f in chunk_findings {
            let key = FindingKey {
                line: f.line,
                rule: f.rule.clone(),
            };
            if seen.insert(key) {
                findings.push(f);
            }
        }

        let n = file
            .read(&mut read_buf)
            .with_context(|| format!("read {rel_path} for secret scan"))?;
        if n == 0 {
            break;
        }
        let overlap = window.len().min(STREAM_OVERLAP_BYTES);
        let even_overlap = if matches!(
            header.encoding,
            StreamEncoding::Utf16Le | StreamEncoding::Utf16Be
        ) {
            overlap - (overlap % 2)
        } else {
            overlap
        };
        let prefix_len = window.len() - even_overlap;
        line_offset += match header.encoding {
            StreamEncoding::Utf8 => window[..prefix_len].iter().filter(|&&b| b == b'\n').count(),
            StreamEncoding::Utf16Le => decode_utf16_bytes(&window[..prefix_len], true)
                .map(|s| s.matches('\n').count())
                .unwrap_or(0),
            StreamEncoding::Utf16Be => decode_utf16_bytes(&window[..prefix_len], false)
                .map(|s| s.matches('\n').count())
                .unwrap_or(0),
            StreamEncoding::Binary => 0,
        };
        let tail = window[prefix_len..].to_vec();
        window.clear();
        window.extend_from_slice(&tail);
        window.extend_from_slice(&read_buf[..n]);
    }
    Ok(findings)
}

fn scan_file_path(rel_path: &str, abs: &Path) -> Result<Vec<SecretFinding>> {
    let mut file = match File::open(abs) {
        Ok(f) => f,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e).with_context(|| format!("open {rel_path} for secret scan")),
    };
    let size = file.metadata().map(|m| m.len()).unwrap_or(0);
    if size > STREAM_SCAN_THRESHOLD_BYTES {
        return scan_reader_streaming(rel_path, file);
    }
    let mut data = Vec::with_capacity(size as usize);
    file.read_to_end(&mut data)
        .with_context(|| format!("read {rel_path} for secret scan"))?;
    Ok(scan_content(rel_path, &data))
}

/// Scans modified and untracked files in a Git working tree before staging.
/// Falls back to scanning all non-`.git` files if `git status` is unavailable.
pub fn scan_worktree(dir: &Path) -> Result<Vec<SecretFinding>> {
    let Some(changed_paths) = changed_worktree_files(dir) else {
        return scan_all_files(dir);
    };
    let mut findings = Vec::new();
    for rel in changed_paths {
        if rel.is_empty()
            || Path::new(&rel)
                .components()
                .any(|c| c.as_os_str().eq_ignore_ascii_case(".git"))
        {
            continue;
        }
        let abs = dir.join(&rel);
        let Ok(meta) = fs::symlink_metadata(&abs) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            if let Ok(target) = fs::read_link(&abs) {
                findings.extend(scan_symlink_target(&rel, &target.to_string_lossy()));
            }
            continue;
        }
        if !meta.file_type().is_file() {
            continue;
        }
        findings.extend(scan_file_path(&rel, &abs)?);
    }
    Ok(findings)
}

/// Scans the exact immutable blobs staged in the Git index (`git diff --cached`
/// and `git cat-file blob :path`) right before `git commit`, eliminating any
/// TOCTOU window where a concurrent write happens between `scan_worktree` and
/// `git add -A`.
pub fn scan_staged_index(dir: &Path) -> Result<Vec<SecretFinding>> {
    let staged_paths = staged_index_paths(dir)?;
    if staged_paths.is_empty() {
        return Ok(Vec::new());
    }
    let staged_set: HashSet<String> = staged_paths.into_iter().collect();
    let ls_out = Command::new("git")
        .current_dir(dir)
        .arg("-C")
        .arg(dir)
        .args(["ls-files", "--stage", "-z"])
        .output()
        .context("spawn git ls-files --stage")?;
    if !ls_out.status.success() {
        anyhow::bail!(
            "git ls-files --stage failed: {}",
            String::from_utf8_lossy(&ls_out.stderr).trim()
        );
    }

    let mut findings = Vec::new();
    for record in ls_out.stdout.split(|&b| b == 0) {
        if record.is_empty() {
            continue;
        }
        let text = String::from_utf8_lossy(record);
        let Some((meta, rel_path)) = text.split_once('\t') else {
            continue;
        };
        if !staged_set.contains(rel_path) {
            continue;
        }
        let mut parts = meta.split_whitespace();
        let mode = parts.next().unwrap_or("");
        let oid = parts.next().unwrap_or("");
        if oid.is_empty() {
            continue;
        }
        let blob = read_git_object(dir, oid)?;
        if mode == "120000" {
            let target = String::from_utf8_lossy(&blob);
            findings.extend(scan_symlink_target(rel_path, &target));
        } else {
            findings.extend(scan_content(rel_path, &blob));
        }
    }
    Ok(findings)
}

fn read_git_object(dir: &Path, oid: &str) -> Result<Vec<u8>> {
    let out = Command::new("git")
        .current_dir(dir)
        .arg("-C")
        .arg(dir)
        .args(["cat-file", "blob", oid])
        .output()
        .with_context(|| format!("spawn git cat-file blob {oid}"))?;
    if !out.status.success() {
        anyhow::bail!(
            "git cat-file blob {oid} failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(out.stdout)
}

fn staged_index_paths(dir: &Path) -> Result<Vec<String>> {
    let out = Command::new("git")
        .current_dir(dir)
        .arg("-C")
        .arg(dir)
        .args(["diff", "--cached", "--name-only", "--diff-filter=AMCRT", "-z"])
        .output()
        .context("spawn git diff --cached --name-only")?;
    if !out.status.success() {
        anyhow::bail!(
            "git diff --cached failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    let paths = out
        .stdout
        .split(|&b| b == 0)
        .filter(|s| !s.is_empty())
        .map(|s| String::from_utf8_lossy(s).into_owned())
        .collect();
    Ok(paths)
}

fn changed_worktree_files(dir: &Path) -> Option<Vec<String>> {
    let out = Command::new("git")
        .current_dir(dir)
        .arg("-C")
        .arg(dir)
        .args(["status", "--porcelain", "-z", "-uall"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    if out.stdout.is_empty() {
        return Some(Vec::new());
    }
    let mut paths = Vec::new();
    let tokens: Vec<&[u8]> = out.stdout.split(|&b| b == 0).collect();
    let mut i = 0;
    while i < tokens.len() {
        let tok = tokens[i];
        i += 1;
        if tok.len() < 4 {
            continue;
        }
        let x = tok[0] as char;
        let y = tok[1] as char;
        let file_path = String::from_utf8_lossy(&tok[3..]).to_string();
        if matches!(x, 'R' | 'C') || matches!(y, 'R' | 'C') {
            i += 1;
        }
        if x == 'D' || y == 'D' {
            continue;
        }
        paths.push(file_path);
    }
    Some(paths)
}

fn scan_all_files(root: &Path) -> Result<Vec<SecretFinding>> {
    let mut findings = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in fs::read_dir(&dir)? {
            let entry = entry?;
            let file_type = entry.file_type()?;
            let path = entry.path();
            if file_type.is_dir() {
                if entry.file_name().eq_ignore_ascii_case(".git") {
                    continue;
                }
                stack.push(path);
            } else if file_type.is_symlink() {
                let rel = path
                    .strip_prefix(root)
                    .unwrap_or(&path)
                    .to_string_lossy()
                    .replace('\\', "/");
                if let Ok(target) = fs::read_link(&path) {
                    findings.extend(scan_symlink_target(&rel, &target.to_string_lossy()));
                }
            } else if file_type.is_file() {
                let rel = path
                    .strip_prefix(root)
                    .unwrap_or(&path)
                    .to_string_lossy()
                    .replace('\\', "/");
                findings.extend(scan_file_path(&rel, &path)?);
            }
        }
    }
    Ok(findings)
}

pub fn format_findings(findings: &[SecretFinding]) -> String {
    findings
        .iter()
        .map(ToString::to_string)
        .collect::<Vec<_>>()
        .join("; ")
}
