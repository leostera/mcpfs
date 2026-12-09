use std::fmt;
use std::fs;
use std::path::Path;
use std::process::Command;
use std::sync::OnceLock;

use anyhow::{Context, Result};
use regex::Regex;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SecretFinding {
    pub file: String,
    pub line: usize,
    pub rule: String,
    pub preview: String,
}

impl fmt::Display for SecretFinding {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}:{} [{}] ({})", self.file, self.line, self.rule, self.preview)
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
                pattern: Regex::new(r"\bmcpfs_dev_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{16,}\b")
                    .expect("valid regex"),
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
                pattern: Regex::new(r"\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b")
                    .expect("valid regex"),
            },
            SecretRule {
                name: "aws-access-key",
                pattern: Regex::new(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b").expect("valid regex"),
            },
            SecretRule {
                name: "slack-token",
                pattern: Regex::new(r"\bxox[baprs]-[0-9A-Za-z-]{10,}\b").expect("valid regex"),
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
                name: "bearer-jwt",
                pattern: Regex::new(
                    r"(?i)\bBearer\s+eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}",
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

/// Scans a single file's bytes for leaked secrets. Skips binary files.
pub fn scan_content(rel_path: &str, data: &[u8]) -> Vec<SecretFinding> {
    if data.is_empty() || is_binary_content(data) {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(data);
    let rules = secret_rules();
    let mut findings = Vec::new();
    for (idx, line) in text.lines().enumerate() {
        for rule in rules {
            if let Some(m) = rule.pattern.find(line) {
                findings.push(SecretFinding {
                    file: rel_path.to_string(),
                    line: idx + 1,
                    rule: rule.name.to_string(),
                    preview: redact_preview(m.as_str()),
                });
            }
        }
    }
    findings
}

/// Scans modified and untracked files in a Git working tree before commit.
/// Falls back to scanning all non-`.git` files if `git status` is unavailable.
pub fn scan_worktree(dir: &Path) -> Result<Vec<SecretFinding>> {
    let Some(changed_paths) = changed_worktree_files(dir) else {
        return scan_all_files(dir);
    };
    let mut findings = Vec::new();
    for rel in changed_paths {
        if rel.is_empty() || rel == ".git" || rel.starts_with(".git/") {
            continue;
        }
        let abs = dir.join(&rel);
        let Ok(meta) = fs::symlink_metadata(&abs) else {
            continue;
        };
        if !meta.file_type().is_file() {
            continue;
        }
        let data = fs::read(&abs).with_context(|| format!("read {rel} for secret scan"))?;
        findings.extend(scan_content(&rel, &data));
    }
    Ok(findings)
}

fn changed_worktree_files(dir: &Path) -> Option<Vec<String>> {
    let out = Command::new("git")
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
                if entry.file_name() == ".git" {
                    continue;
                }
                stack.push(path);
            } else if file_type.is_file() {
                let rel = path
                    .strip_prefix(root)
                    .unwrap_or(&path)
                    .to_string_lossy()
                    .replace('\\', "/");
                let data = fs::read(&path)?;
                findings.extend(scan_content(&rel, &data));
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
