use std::collections::HashSet;
use std::io::{self, Cursor, Read};
use std::path::Path;

use anyhow::{Context, Result, bail};

use super::git_exec::run_git;
use crate::secretscan::{SecretFinding, format_findings, scan_content, scan_reader_streaming};

const ZERO_OID: &str = "0000000000000000000000000000000000000000";
/// Blobs above this limit are scanned via `scan_reader_streaming` (supports UTF-8, UTF-16LE,
/// and UTF-16BE with aligned overlap windows) instead of skipped.
const CHUNK_SCAN_WINDOW_BYTES: usize = 512 * 1024;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct PrePushHookOptions {
    /// When true (for the root personal `home` repository), reject any commit touching
    /// reserved mount paths (`servers`, `servers/...`, `workspace`, `workspace/...`).
    pub block_reserved_home_paths: bool,
}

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

/// Scans every commit introduced by the pushed ref updates for:
/// 1. Leaked secrets in regular file blobs (including >8 MiB blobs via overlapping chunk windows).
/// 2. Symlinks (`120000` tree entries) whose targets escape the repository root (`/` or `..`).
pub async fn scan_pre_push_updates(
    repo_dir: &Path,
    remote_name: &str,
    updates: &[PrePushRefUpdate],
) -> Result<Vec<SecretFinding>> {
    scan_pre_push_updates_with_options(
        repo_dir,
        remote_name,
        updates,
        PrePushHookOptions::default(),
    )
    .await
}

/// Scans every commit introduced by the pushed ref updates with configurable policy options.
pub async fn scan_pre_push_updates_with_options(
    repo_dir: &Path,
    remote_name: &str,
    updates: &[PrePushRefUpdate],
    options: PrePushHookOptions,
) -> Result<Vec<SecretFinding>> {
    let mut findings = Vec::new();
    let mut seen_blobs: HashSet<(String, String)> = HashSet::new();
    let mut seen_commits: HashSet<String> = HashSet::new();

    for update in updates {
        if is_zero_oid(&update.local_sha) {
            // Ref deletion: no new commits to scan.
            continue;
        }

        // If pushing an annotated tag object, scan the tag header + message directly too.
        if let Ok(obj_type) = run_git(Some(repo_dir), &["cat-file", "-t", &update.local_sha]).await
            && String::from_utf8_lossy(&obj_type).trim() == "tag"
            && let Ok(tag_bytes) =
                run_git(Some(repo_dir), &["cat-file", "tag", &update.local_sha]).await
        {
            let tag_label = format!("tag:{}", update.local_ref);
            findings.extend(scan_content(&tag_label, &tag_bytes));
        }

        let commit_oids = list_commits_to_scan(repo_dir, remote_name, update).await?;
        for commit_oid in commit_oids {
            if !seen_commits.insert(commit_oid.clone()) {
                continue;
            }
            // Scan commit message body so secrets cannot be smuggled into commit metadata.
            if let Ok(msg_bytes) =
                run_git(Some(repo_dir), &["show", "-s", "--format=%B", &commit_oid]).await
            {
                let short_oid = &commit_oid[..commit_oid.len().min(12)];
                let msg_label = format!("commit:{short_oid}");
                findings.extend(scan_content(&msg_label, &msg_bytes));
            }
            // Inspect every tree entry in this commit (catches both regular blobs and 120000 symlinks).
            let raw_tree = run_git(
                Some(repo_dir),
                &[
                    "-c",
                    "core.quotepath=false",
                    "ls-tree",
                    "-r",
                    "-z",
                    &commit_oid,
                ],
            )
            .await
            .with_context(|| format!("list tree for commit {commit_oid}"))?;

            for entry in raw_tree.split(|&b| b == 0) {
                if entry.is_empty() {
                    continue;
                }
                let Some(tab_pos) = entry.iter().position(|&b| b == b'\t') else {
                    continue;
                };
                let meta = String::from_utf8_lossy(&entry[..tab_pos]);
                let rel_path = String::from_utf8_lossy(&entry[tab_pos + 1..]).to_string();
                let mut meta_parts = meta.split_whitespace();
                let mode = meta_parts.next().unwrap_or("");
                let kind = meta_parts.next().unwrap_or("");
                let oid = meta_parts.next().unwrap_or("");
                if options.block_reserved_home_paths && is_reserved_home_path(&rel_path) {
                    findings.push(SecretFinding {
                        file: rel_path.clone(),
                        line: 1,
                        rule: "reserved-home-path".to_string(),
                        preview: format!(
                            "reserved path {rel_path:?} cannot be committed to the mcpfs home repository"
                        ),
                    });
                    continue;
                }
                if kind != "blob" || oid.is_empty() || rel_path.is_empty() {
                    continue;
                }
                if !seen_blobs.insert((oid.to_string(), rel_path.clone())) {
                    continue;
                }

                let data = run_git(Some(repo_dir), &["cat-file", "blob", oid])
                    .await
                    .with_context(|| format!("read git blob {oid} ({rel_path})"))?;

                if mode == "120000" {
                    let target = String::from_utf8_lossy(&data);
                    let target_clean = target.trim_end_matches(['\r', '\n']);
                    if is_escaping_symlink_target(&rel_path, target_clean) {
                        findings.push(SecretFinding {
                            file: rel_path.clone(),
                            line: 1,
                            rule: "symlink-escape".to_string(),
                            preview: format!("symlink target escapes repository: {target_clean}"),
                        });
                    }
                    findings.extend(scan_content(&rel_path, &data));
                    continue;
                }

                findings.extend(scan_blob_bytes(&rel_path, &data)?);
            }
        }
    }

    Ok(findings)
}

async fn list_commits_to_scan(
    repo_dir: &Path,
    remote_name: &str,
    update: &PrePushRefUpdate,
) -> Result<Vec<String>> {
    let remote_glob = if remote_name.is_empty() {
        "--remotes".to_string()
    } else {
        format!("--remotes={remote_name}")
    };

    // If remote_sha is non-zero AND present locally, scan `remote_sha..local_sha`.
    // Otherwise (new branch, force-push, shallow repo), fall back to `local_sha --not --remotes=...`.
    let use_range = !is_zero_oid(&update.remote_sha)
        && run_git(
            Some(repo_dir),
            &["cat-file", "-e", &format!("{}^{{commit}}", update.remote_sha)],
        )
        .await
        .is_ok();

    let raw = if use_range {
        run_git(
            Some(repo_dir),
            &[
                "rev-list",
                &format!("{}..{}", update.remote_sha, update.local_sha),
            ],
        )
        .await
    } else {
        run_git(
            Some(repo_dir),
            &["rev-list", &update.local_sha, "--not", &remote_glob],
        )
        .await
    }
    .context("list commits for pre-push secret scan")?;

    Ok(String::from_utf8_lossy(&raw)
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect())
}

fn scan_blob_bytes(rel_path: &str, data: &[u8]) -> Result<Vec<SecretFinding>> {
    if data.len() <= CHUNK_SCAN_WINDOW_BYTES {
        return Ok(scan_content(rel_path, data));
    }
    scan_reader_streaming(rel_path, Cursor::new(data))
}

fn is_escaping_symlink_target(rel_path: &str, target: &str) -> bool {
    if target.is_empty() {
        return false;
    }
    // Reject absolute paths (POSIX `/...`, Windows `\\...` or drive prefix `C:...`).
    if target.starts_with('/')
        || target.starts_with('\\')
        || (target.len() >= 2 && target.as_bytes()[0].is_ascii_alphabetic() && target.as_bytes()[1] == b':')
    {
        return true;
    }
    // Walk normalized path depth from rel_path's parent directory; going below 0 escapes repo root.
    let mut depth: isize = rel_path
        .rsplit_once('/')
        .map(|(dir, _)| {
            dir.split('/')
                .filter(|seg| !seg.is_empty() && *seg != ".")
                .count() as isize
        })
        .unwrap_or(0);
    for seg in target.split(['/', '\\']) {
        match seg {
            "" | "." => {}
            ".." => {
                depth -= 1;
                if depth < 0 {
                    return true;
                }
            }
            _ => {
                depth += 1;
            }
        }
    }
    false
}

/// CLI entrypoint for `mcpfs git-hook pre-push [--home] <remote_name> <remote_url>`.
pub async fn run_pre_push_hook(repo_dir: &Path, remote_name: &str) -> Result<()> {
    run_pre_push_hook_with_options(repo_dir, remote_name, PrePushHookOptions::default()).await
}

pub async fn run_pre_push_hook_with_options(
    repo_dir: &Path,
    remote_name: &str,
    options: PrePushHookOptions,
) -> Result<()> {
    let mut stdin_text = String::new();
    io::stdin().read_to_string(&mut stdin_text)?;
    let updates = parse_pre_push_stdin(&stdin_text);
    let findings = scan_pre_push_updates_with_options(repo_dir, remote_name, &updates, options).await?;
    if !findings.is_empty() {
        let summary = format_findings(&findings);
        bail!(
            "mcpfs pre-push secret scan blocked push: {summary}\nFix the flagged file(s) (or pass --no-verify to override explicitly)."
        );
    }
    Ok(())
}

fn is_reserved_home_path(rel_path: &str) -> bool {
    let norm = rel_path.trim_start_matches('/');
    norm == "servers"
        || norm.starts_with("servers/")
        || norm == "workspace"
        || norm.starts_with("workspace/")
}

fn is_zero_oid(oid: &str) -> bool {
    oid.is_empty() || oid == ZERO_OID || oid.bytes().all(|b| b == b'0')
}
