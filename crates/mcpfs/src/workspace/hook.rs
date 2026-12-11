use std::collections::HashSet;
use std::io::{self, Read};
use std::path::Path;

use anyhow::{Context, Result, bail};

use crate::gitrepo::run_git;
use crate::secretscan::{SecretFinding, format_findings, scan_content};

const ZERO_OID: &str = "0000000000000000000000000000000000000000";
const MAX_HOOK_BLOB_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrePushRefUpdate {
    pub local_ref: String,
    pub local_sha: String,
    pub remote_ref: String,
    pub remote_sha: String,
}

/// Parses Git's `pre-push` hook stdin lines: `<local_ref> <local_sha> <remote_ref> <remote_sha>`.
pub fn parse_pre_push_stdin(stdin_text: &str) -> Vec<PrePushRefUpdate> {
    let mut out = Vec::new();
    for line in stdin_text.lines() {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 4 {
            continue;
        }
        out.push(PrePushRefUpdate {
            local_ref: parts[0].to_string(),
            local_sha: parts[1].to_string(),
            remote_ref: parts[2].to_string(),
            remote_sha: parts[3].to_string(),
        });
    }
    out
}

/// Scans every blob introduced by the pushed ref updates for leaked secrets.
pub async fn scan_pre_push_updates(
    repo_dir: &Path,
    remote_name: &str,
    updates: &[PrePushRefUpdate],
) -> Result<Vec<SecretFinding>> {
    let mut findings = Vec::new();
    let mut seen_blobs: HashSet<(String, String)> = HashSet::new();

    for update in updates {
        if is_zero_oid(&update.local_sha) {
            // Ref deletion: no new commits to scan.
            continue;
        }
        let rev_args: Vec<String> = if is_zero_oid(&update.remote_sha) {
            let remote_glob = if remote_name.is_empty() {
                "--remotes".to_string()
            } else {
                format!("--remotes={remote_name}")
            };
            vec![
                "rev-list".to_string(),
                "--objects".to_string(),
                update.local_sha.clone(),
                "--not".to_string(),
                remote_glob,
            ]
        } else {
            vec![
                "rev-list".to_string(),
                "--objects".to_string(),
                format!("{}..{}", update.remote_sha, update.local_sha),
            ]
        };

        let arg_refs: Vec<&str> = rev_args.iter().map(String::as_str).collect();
        let raw_list = run_git(Some(repo_dir), &arg_refs)
            .await
            .context("list objects for pre-push secret scan")?;
        let text = String::from_utf8_lossy(&raw_list);

        for line in text.lines() {
            let Some((oid, rel_path)) = line.split_once(' ') else {
                continue;
            };
            let rel_path = rel_path.trim();
            if oid.is_empty() || rel_path.is_empty() {
                continue;
            }
            if !seen_blobs.insert((oid.to_string(), rel_path.to_string())) {
                continue;
            }

            let kind = run_git(Some(repo_dir), &["cat-file", "-t", oid]).await?;
            if String::from_utf8_lossy(&kind).trim() != "blob" {
                continue;
            }
            let size_bytes = run_git(Some(repo_dir), &["cat-file", "-s", oid]).await?;
            let blob_size: usize = String::from_utf8_lossy(&size_bytes)
                .trim()
                .parse()
                .unwrap_or(0);
            if blob_size == 0 || blob_size > MAX_HOOK_BLOB_BYTES {
                continue;
            }
            let data = run_git(Some(repo_dir), &["cat-file", "blob", oid]).await?;
            findings.extend(scan_content(rel_path, &data));
        }
    }

    Ok(findings)
}

/// CLI entrypoint for `mcpfs git-hook pre-push <remote_name> <remote_url>`.
pub async fn run_pre_push_hook(repo_dir: &Path, remote_name: &str) -> Result<()> {
    let mut stdin_text = String::new();
    io::stdin().read_to_string(&mut stdin_text)?;
    let updates = parse_pre_push_stdin(&stdin_text);
    let findings = scan_pre_push_updates(repo_dir, remote_name, &updates).await?;
    if !findings.is_empty() {
        let summary = format_findings(&findings);
        bail!(
            "mcpfs pre-push secret scan blocked push: {summary}\nRemove the secret (or pass --no-verify to override explicitly)."
        );
    }
    Ok(())
}

fn is_zero_oid(oid: &str) -> bool {
    oid.is_empty() || oid == ZERO_OID || oid.bytes().all(|b| b == b'0')
}
