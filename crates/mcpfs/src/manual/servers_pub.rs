use std::collections::HashSet;
use std::fs;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex as StdMutex;

use anyhow::{Context, Result, bail};

use crate::config::short_sha;
use crate::gitrepo::ReadOnlyGitRepo;

/// Atomically publishes `ReadOnlyGitRepo` snapshots to `<mount_point>/servers`
/// as a symlink pointing to an immutable, read-only (`0555`/`0444`) directory under
/// `<snapshots_dir>/<short-sha>`.
///
/// Keeps the current snapshot plus one previous snapshot so in-flight imports never hit ENOENT,
/// and cleans up older snapshots by restoring write bits before removal.
#[derive(Debug)]
pub struct ServersSnapshotPublisher {
    mount_point: PathBuf,
    snapshots_dir: PathBuf,
    state: StdMutex<PublisherState>,
}

#[derive(Debug, Default)]
struct PublisherState {
    current_id: Option<String>,
    previous_id: Option<String>,
}

static SEQ: AtomicU64 = AtomicU64::new(0);

impl ServersSnapshotPublisher {
    pub fn new(mount_point: PathBuf, snapshots_dir: PathBuf) -> Self {
        Self {
            mount_point,
            snapshots_dir,
            state: StdMutex::new(PublisherState::default()),
        }
    }

    pub fn link_path(&self) -> PathBuf {
        self.mount_point.join("servers")
    }

    pub fn snapshots_dir(&self) -> &Path {
        &self.snapshots_dir
    }

    /// Materializes the current `ReadOnlyGitRepo` tree snapshot (if not already present)
    /// and atomically points `<mount_point>/servers` to it.
    pub async fn publish(&self, repo: &ReadOnlyGitRepo) -> Result<PathBuf> {
        let snapshot = repo.snapshot();
        let snap_id = if snapshot.head.trim().is_empty() {
            "empty".to_string()
        } else {
            short_sha(&snapshot.head).to_string()
        };

        tokio::fs::create_dir_all(&self.snapshots_dir)
            .await
            .with_context(|| format!("create {}", self.snapshots_dir.display()))?;
        tokio::fs::create_dir_all(&self.mount_point)
            .await
            .with_context(|| format!("create {}", self.mount_point.display()))?;

        let target_dir = self.snapshots_dir.join(&snap_id);
        if !tokio::fs::try_exists(&target_dir).await.unwrap_or(false) {
            let seq = SEQ.fetch_add(1, Ordering::Relaxed);
            let staging_dir = self
                .snapshots_dir
                .join(format!(".tmp-{snap_id}-{}-{seq}", std::process::id()));
            let _ = remove_readonly_tree(&staging_dir);
            tokio::fs::create_dir_all(&staging_dir)
                .await
                .with_context(|| format!("create staging {}", staging_dir.display()))?;

            // Collect files sorted by path for deterministic creation.
            let mut entries: Vec<_> = snapshot.files.values().cloned().collect();
            entries.sort_by(|a, b| a.path.cmp(&b.path));

            let mut created_dirs: Vec<PathBuf> = vec![staging_dir.clone()];
            let mut seen_dirs: HashSet<PathBuf> = HashSet::new();
            seen_dirs.insert(staging_dir.clone());

            for entry in entries {
                if !is_safe_rel_path(&entry.path) {
                    continue;
                }
                let blob = repo
                    .read_blob(&entry.oid)
                    .await
                    .with_context(|| format!("read servers blob {}", entry.path))?;
                let dest = staging_dir.join(&entry.path);
                if let Some(parent) = dest.parent() {
                    tokio::fs::create_dir_all(parent).await?;
                    let mut cur = parent.to_path_buf();
                    while cur.starts_with(&staging_dir) && seen_dirs.insert(cur.clone()) {
                        created_dirs.push(cur.clone());
                        let Some(next) = cur.parent() else {
                            break;
                        };
                        cur = next.to_path_buf();
                    }
                }
                tokio::fs::write(&dest, &blob)
                    .await
                    .with_context(|| format!("write {}", dest.display()))?;
                let mode = if entry.executable { 0o555 } else { 0o444 };
                fs::set_permissions(&dest, fs::Permissions::from_mode(mode))
                    .with_context(|| format!("chmod {mode:o} {}", dest.display()))?;
            }

            // Lock directories read-only bottom-up (deepest first).
            created_dirs.sort_by_key(|a| std::cmp::Reverse(a.components().count()));
            for dir in &created_dirs {
                fs::set_permissions(dir, fs::Permissions::from_mode(0o555))
                    .with_context(|| format!("chmod 0555 {}", dir.display()))?;
            }

            if let Err(err) = fs::rename(&staging_dir, &target_dir) {
                if target_dir.exists() {
                    let _ = remove_readonly_tree(&staging_dir);
                } else {
                    let _ = remove_readonly_tree(&staging_dir);
                    return Err(err).with_context(|| {
                        format!(
                            "promote snapshot {} -> {}",
                            staging_dir.display(),
                            target_dir.display()
                        )
                    });
                }
            }
        }

        self.swap_servers_symlink(&target_dir)?;

        let keep = {
            let mut st = self.state.lock().expect("publisher state lock");
            if st.current_id.as_deref() != Some(snap_id.as_str()) {
                st.previous_id = st.current_id.take();
                st.current_id = Some(snap_id.clone());
            }
            let mut keep = HashSet::new();
            if let Some(cur) = &st.current_id {
                keep.insert(cur.clone());
            }
            if let Some(prev) = &st.previous_id {
                keep.insert(prev.clone());
            }
            keep
        };

        self.gc_old_snapshots(&keep);
        Ok(target_dir)
    }

    fn swap_servers_symlink(&self, target_dir: &Path) -> Result<()> {
        let link_path = self.link_path();
        if let Ok(meta) = fs::symlink_metadata(&link_path) {
            if meta.file_type().is_symlink() {
                if fs::read_link(&link_path).ok().as_deref() == Some(target_dir) {
                    return Ok(());
                }
            } else if meta.file_type().is_dir() {
                // Only replace an empty leftover directory; never delete unexpected user files.
                fs::remove_dir(&link_path).with_context(|| {
                    format!(
                        "{} is a non-empty directory (expected mcpfs-managed servers symlink); move or remove it first",
                        link_path.display()
                    )
                })?;
            } else {
                bail!(
                    "{} exists and is not a symlink; move or remove it before running manual mode",
                    link_path.display()
                );
            }
        }

        let seq = SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp_link = self
            .mount_point
            .join(format!(".mcpfs-servers-link-{}-{seq}", std::process::id()));
        let _ = fs::remove_file(&tmp_link);
        symlink(target_dir, &tmp_link).with_context(|| {
            format!(
                "create temp symlink {} -> {}",
                tmp_link.display(),
                target_dir.display()
            )
        })?;
        if let Err(err) = fs::rename(&tmp_link, &link_path) {
            let _ = fs::remove_file(&tmp_link);
            return Err(err).with_context(|| {
                format!(
                    "atomically swap {} -> {}",
                    link_path.display(),
                    target_dir.display()
                )
            });
        }
        Ok(())
    }

    fn gc_old_snapshots(&self, keep: &HashSet<String>) {
        let Ok(rd) = fs::read_dir(&self.snapshots_dir) else {
            return;
        };
        for item in rd.flatten() {
            let name = item.file_name().to_string_lossy().to_string();
            if name.starts_with(".tmp-") || keep.contains(&name) {
                continue;
            }
            let _ = remove_readonly_tree(&item.path());
        }
    }
}

fn is_safe_rel_path(rel: &str) -> bool {
    if rel.is_empty() || rel.starts_with('/') || rel.contains('\\') {
        return false;
    }
    !rel.split('/')
        .any(|seg| seg.is_empty() || seg == "." || seg == ".." || seg == ".git")
}

/// Restores owner write permissions recursively before removing a read-only snapshot tree.
pub fn remove_readonly_tree(path: &Path) -> Result<()> {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return Ok(());
    };
    if meta.file_type().is_dir() {
        restore_writable_recursive(path);
        fs::remove_dir_all(path).with_context(|| format!("remove {}", path.display()))?;
    } else {
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
        fs::remove_file(path).with_context(|| format!("remove {}", path.display()))?;
    }
    Ok(())
}

fn restore_writable_recursive(dir: &Path) {
    let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    let Ok(rd) = fs::read_dir(dir) else {
        return;
    };
    for entry in rd.flatten() {
        let p = entry.path();
        let Ok(meta) = fs::symlink_metadata(&p) else {
            continue;
        };
        if meta.file_type().is_dir() {
            restore_writable_recursive(&p);
        } else {
            let _ = fs::set_permissions(&p, fs::Permissions::from_mode(0o600));
        }
    }
}
