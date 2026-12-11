use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{Context, Result};

use crate::workspace::run_git;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalWorktreeInfo {
    pub branch: String,
    pub dir: PathBuf,
    pub head_short: String,
    pub dirty: bool,
    pub unpushed_commits: usize,
}

/// Returns `true` if `mount_point` currently appears as an active NFS mount in the OS mount table.
pub fn is_path_nfs_mounted(mount_point: &Path) -> bool {
    let target = mount_point.to_string_lossy();
    let target_trimmed = target.trim_end_matches('/');
    let Ok(out) = Command::new("mount").output() else {
        return false;
    };
    if !out.status.success() {
        return false;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let needle = format!(" on {target_trimmed} ");
    text.lines().any(|line| {
        line.contains(&needle) && line.to_ascii_lowercase().contains("nfs")
    })
}

/// If `mount_point` is still mounted via legacy NFSv3 (e.g. switching from `managed` to
/// `manual` mode or upgrading from <= v0.12.0), cleanly unmounts it before placing a real Git
/// checkout there.
pub fn ensure_not_legacy_nfs_mount(mount_point: &Path) -> Result<()> {
    if !is_path_nfs_mounted(mount_point) {
        return Ok(());
    }
    tracing::info!(
        "detected legacy NFSv3 mount at {}; unmounting before manual-mode startup",
        mount_point.display()
    );
    let status = Command::new("umount").arg(mount_point).status();
    if matches!(status, Ok(s) if s.success()) && !is_path_nfs_mounted(mount_point) {
        return Ok(());
    }
    if cfg!(target_os = "macos") {
        let _ = Command::new("diskutil")
            .args(["unmount", "force"])
            .arg(mount_point)
            .status();
    } else {
        let _ = Command::new("umount").arg("-l").arg(mount_point).status();
    }
    if is_path_nfs_mounted(mount_point) {
        anyhow::bail!(
            "{} is still mounted via legacy NFS; run `mcpfs stop` or `umount {}` first",
            mount_point.display(),
            mount_point.display()
        );
    }
    Ok(())
}

/// Moves pre-existing local workspaces from `legacy_workspaces_dir`
/// (e.g. `~/.config/mcpfs/worktrees/workspaces/<ws>`) into `target_workspaces_dir`
/// (e.g. `/Users/Shared/mcpfs/workspace/<ws>`) when the target does not already exist,
/// then runs `git worktree repair` so sibling worktree links remain intact with zero loss of
/// uncommitted files, stashes, or unpushed commits.
pub async fn migrate_legacy_worktrees_into_dir(
    legacy_workspaces_dir: &Path,
    target_workspaces_dir: &Path,
) -> Result<Vec<String>> {
    if !tokio::fs::try_exists(legacy_workspaces_dir)
        .await
        .unwrap_or(false)
    {
        return Ok(Vec::new());
    }
    tokio::fs::create_dir_all(target_workspaces_dir)
        .await
        .with_context(|| format!("create {}", target_workspaces_dir.display()))?;

    let mut migrated = Vec::new();
    let Ok(rd) = fs::read_dir(legacy_workspaces_dir) else {
        return Ok(migrated);
    };
    for entry in rd.flatten() {
        let src = entry.path();
        let Ok(meta) = fs::symlink_metadata(&src) else {
            continue;
        };
        if !meta.file_type().is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if name.is_empty() || name.starts_with('.') {
            continue;
        }
        let dst = target_workspaces_dir.join(&name);
        if dst.exists() {
            continue;
        }
        if let Err(err) = fs::rename(&src, &dst) {
            tracing::warn!(
                "could not move legacy workspace {} -> {}: {err}",
                src.display(),
                dst.display()
            );
            continue;
        }
        repair_workspace_worktrees(&dst).await;
        migrated.push(name);
    }
    migrated.sort();
    Ok(migrated)
}

/// Repairs Git worktree administrative pointers after a workspace container moves on disk.
pub async fn repair_workspace_worktrees(workspace_container: &Path) {
    let mut worktree_dirs: Vec<PathBuf> = Vec::new();
    let mut main_dir: Option<PathBuf> = None;

    if let Ok(rd) = fs::read_dir(workspace_container) {
        for entry in rd.flatten() {
            let p = entry.path();
            let Ok(meta) = fs::symlink_metadata(&p) else {
                continue;
            };
            if !meta.file_type().is_dir() {
                continue;
            }
            let git_entry = p.join(".git");
            if let Ok(git_meta) = fs::symlink_metadata(&git_entry) {
                if git_meta.file_type().is_dir() {
                    main_dir = Some(p);
                } else if git_meta.file_type().is_file() {
                    worktree_dirs.push(p);
                }
            }
        }
    }

    let Some(main_dir) = main_dir else {
        return;
    };
    let mut args: Vec<String> = vec!["worktree".to_string(), "repair".to_string()];
    for wt in &worktree_dirs {
        args.push(wt.to_string_lossy().to_string());
    }
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    if let Err(err) = run_git(Some(&main_dir), &refs).await {
        tracing::warn!(
            "git worktree repair failed in {}: {err}",
            main_dir.display()
        );
    }
}

/// Inspects every real worktree directory under `workspace_container` (e.g. `main`, `feat-1`)
/// and reports its Git branch, short HEAD SHA, dirty state, and unpushed commit count.
pub async fn inspect_local_worktrees(workspace_container: &Path) -> Vec<LocalWorktreeInfo> {
    let mut dirs: Vec<(String, PathBuf)> = Vec::new();
    if let Ok(rd) = fs::read_dir(workspace_container) {
        for item in rd.flatten() {
            let p = item.path();
            let Ok(meta) = fs::symlink_metadata(&p) else {
                continue;
            };
            if !meta.file_type().is_dir() {
                continue;
            }
            let name = item.file_name().to_string_lossy().to_string();
            if name.is_empty() || name.starts_with('.') {
                continue;
            }
            if p.join(".git").exists() {
                dirs.push((name, p));
            }
        }
    }
    dirs.sort_by(|a, b| a.0.cmp(&b.0));

    let mut out = Vec::with_capacity(dirs.len());
    for (dir_name, path) in dirs {
        let branch = run_git(Some(&path), &["symbolic-ref", "--short", "HEAD"])
            .await
            .ok()
            .map(|b| String::from_utf8_lossy(&b).trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or(dir_name);
        let head_short = run_git(Some(&path), &["rev-parse", "--short=7", "HEAD"])
            .await
            .ok()
            .map(|b| String::from_utf8_lossy(&b).trim().to_string())
            .unwrap_or_default();
        let dirty = run_git(Some(&path), &["status", "--porcelain"])
            .await
            .ok()
            .is_some_and(|b| !String::from_utf8_lossy(&b).trim().is_empty());
        let unpushed_commits = run_git(
            Some(&path),
            &["rev-list", "--branches", "--not", "--remotes", "--count"],
        )
        .await
        .ok()
        .and_then(|b| String::from_utf8_lossy(&b).trim().parse::<usize>().ok())
        .unwrap_or(0);

        out.push(LocalWorktreeInfo {
            branch,
            dir: path,
            head_short,
            dirty,
            unpushed_commits,
        });
    }
    out
}
