//! Pure local-artifact removal and install-source detection for `mcpfs uninstall`.
//!
//! Separated from CLI/Keychain/launchctl side effects so filesystem cleanup
//! invariants (notably: never recursively deleting a mountpoint) are verified
//! in isolated temp-directory tests without touching the user's real `$HOME`.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};

/// Directories relative to `$HOME` where `mcpfs skill --install` writes `SKILL.md`.
pub const SKILL_DIR_REL_PATHS: &[&str] = &[
    ".agents/skills/mcpfs",
    ".claude/skills/mcpfs",
    ".pi/agent/skills/mcpfs",
];

/// Local filesystem paths owned by `mcpfs` on this machine.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UninstallTargets {
    pub config_root: PathBuf,
    pub launch_agent_plist: Option<PathBuf>,
    pub skill_dirs: Vec<PathBuf>,
    pub mount_point: Option<PathBuf>,
}

impl UninstallTargets {
    pub fn from_paths(
        home: &Path,
        config_root: PathBuf,
        launch_agent_plist: Option<PathBuf>,
        mount_point: Option<PathBuf>,
    ) -> Self {
        let skill_dirs = SKILL_DIR_REL_PATHS
            .iter()
            .map(|rel| home.join(rel))
            .collect();
        Self {
            config_root,
            launch_agent_plist,
            skill_dirs,
            mount_point,
        }
    }
}

/// Options controlling which local artifacts `mcpfs uninstall` removes.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct UninstallOptions {
    pub keep_skills: bool,
}

/// Outcome of removing local `mcpfs` files and directories.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct UninstallCleanupReport {
    pub removed_launch_agent: bool,
    pub removed_config_dir: bool,
    pub removed_skill_dirs: Vec<PathBuf>,
    pub removed_mount_point: bool,
    pub mount_point_needs_manual_removal: Option<PathBuf>,
}

impl UninstallCleanupReport {
    pub fn removed_anything(&self) -> bool {
        self.removed_launch_agent
            || self.removed_config_dir
            || !self.removed_skill_dirs.is_empty()
            || self.removed_mount_point
    }
}

/// Best-effort detection of how the `mcpfs` CLI binary was installed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BinaryUninstallHint {
    NpmGlobal,
    Cargo,
    Homebrew,
    ManualBinary(PathBuf),
}

impl BinaryUninstallHint {
    pub fn command(&self) -> String {
        match self {
            Self::NpmGlobal => "npm uninstall -g mcpfs-cli".to_string(),
            Self::Cargo => "cargo uninstall mcpfs".to_string(),
            Self::Homebrew => "brew uninstall mcpfs".to_string(),
            Self::ManualBinary(path) => format!("rm -f {}", shell_quote(&path.to_string_lossy())),
        }
    }
}

pub fn detect_binary_uninstall_hint(exe_path: &Path) -> BinaryUninstallHint {
    let raw = exe_path.to_string_lossy();
    let normalized = raw.replace('\\', "/");

    if normalized.contains("/node_modules/") && normalized.contains("mcpfs-cli") {
        return BinaryUninstallHint::NpmGlobal;
    }
    if normalized.contains("/.cargo/bin/") {
        return BinaryUninstallHint::Cargo;
    }
    if normalized.contains("/Cellar/mcpfs/")
        || normalized.starts_with("/opt/homebrew/")
        || normalized.starts_with("/usr/local/Cellar/mcpfs/")
    {
        return BinaryUninstallHint::Homebrew;
    }
    BinaryUninstallHint::ManualBinary(exe_path.to_path_buf())
}

fn shell_quote(s: &str) -> String {
    if !s.is_empty()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"/._-~@:+=".contains(&b))
    {
        return s.to_string();
    }
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// Remove local `mcpfs` config, cache, worktrees, plist, installed skills,
/// and empty mountpoint directory.
///
/// Safety invariant: `mount_point` is ONLY removed with non-recursive
/// `fs::remove_dir` so a still-mounted volume or non-empty user folder can
/// never be recursively deleted.
pub fn remove_local_artifacts(
    targets: &UninstallTargets,
    opts: &UninstallOptions,
) -> Result<UninstallCleanupReport> {
    let mut report = UninstallCleanupReport::default();

    if let Some(plist) = &targets.launch_agent_plist {
        report.removed_launch_agent = remove_file_if_exists(plist)?;
    }

    report.removed_config_dir = remove_dir_all_if_exists(&targets.config_root)?;

    if !opts.keep_skills {
        for skill_dir in &targets.skill_dirs {
            if remove_dir_all_if_exists(skill_dir)? {
                report.removed_skill_dirs.push(skill_dir.clone());
            }
        }
    }

    if let Some(mount_point) = &targets.mount_point {
        match fs::remove_dir(mount_point) {
            Ok(()) => {
                report.removed_mount_point = true;
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Err(err)
                if matches!(
                    err.kind(),
                    io::ErrorKind::PermissionDenied | io::ErrorKind::DirectoryNotEmpty
                ) || err.raw_os_error() == Some(libc::EBUSY)
                    || err.raw_os_error() == Some(libc::ENOTEMPTY)
                    || err.raw_os_error() == Some(libc::EACCES)
                    || err.raw_os_error() == Some(libc::EPERM) =>
            {
                report.mount_point_needs_manual_removal = Some(mount_point.clone());
            }
            Err(err) => {
                return Err(err).with_context(|| {
                    format!("remove empty mount directory {}", mount_point.display())
                });
            }
        }
    }

    Ok(report)
}

fn remove_file_if_exists(path: &Path) -> Result<bool> {
    match fs::remove_file(path) {
        Ok(()) => Ok(true),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(err).with_context(|| format!("remove {}", path.display())),
    }
}

fn remove_dir_all_if_exists(path: &Path) -> Result<bool> {
    match fs::remove_dir_all(path) {
        Ok(()) => Ok(true),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(err).with_context(|| format!("remove directory {}", path.display())),
    }
}
