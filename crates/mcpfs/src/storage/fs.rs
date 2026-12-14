use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::fs::FileTimes;
use std::io::{ErrorKind, SeekFrom};
use std::os::unix::fs::PermissionsExt;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use nfsserve::fs_util::metadata_to_fattr3;
use nfsserve::nfs::{
    fattr3, fileid3, filename3, ftype3, nfspath3, nfsstat3, nfstime3, sattr3, set_atime, set_mode3,
    set_mtime, set_size3, specdata3,
};
use nfsserve::vfs::{DirEntry, NFSFileSystem, ReadDirResult, VFSCapabilities};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

use crate::config::{ResourceKind, validate_name};
use crate::gitrepo::{ReadOnlyGitRepo, TreeSnapshot, WorkspaceRegistry, WritableGitRepo};

const ROOT_ID: fileid3 = 1;
const SERVERS_ID: fileid3 = 2;
const SKILLS_ID: fileid3 = 3;
const WORKSPACE_ID: fileid3 = 4;

#[derive(Debug)]
struct InodeTable {
    next_id: fileid3,
    path_to_id: HashMap<String, fileid3>,
    id_to_path: HashMap<fileid3, String>,
    id_to_is_dir: HashMap<fileid3, bool>,
}

impl InodeTable {
    fn new() -> Self {
        let mut path_to_id = HashMap::new();
        let mut id_to_path = HashMap::new();
        let mut id_to_is_dir = HashMap::new();
        for (id, p) in [
            (ROOT_ID, ""),
            (SERVERS_ID, "servers"),
            (SKILLS_ID, "skills"),
            (WORKSPACE_ID, "workspace"),
        ] {
            path_to_id.insert(p.to_string(), id);
            id_to_path.insert(id, p.to_string());
            id_to_is_dir.insert(id, true);
        }
        Self {
            next_id: 5,
            path_to_id,
            id_to_path,
            id_to_is_dir,
        }
    }

    fn peek_id(&self, path: &str) -> Option<fileid3> {
        self.path_to_id.get(path).copied()
    }

    fn id_for_path(&mut self, path: &str) -> fileid3 {
        if let Some(&id) = self.path_to_id.get(path) {
            return id;
        }
        let id = self.next_id;
        self.next_id += 1;
        self.path_to_id.insert(path.to_string(), id);
        self.id_to_path.insert(id, path.to_string());
        id
    }

    /// Records the observed object type (`NF3DIR` vs non-dir) for `id`, or detects
    /// a type mutation (e.g. remote pull replaced a file with a directory at the
    /// same path). On type mismatch, evicts the stale inode so callers return
    /// `NFS3ERR_STALE` instead of mutating `ftype` under a cached NFS filehandle.
    fn check_or_record_type(&mut self, id: fileid3, is_dir: bool) -> bool {
        if id <= WORKSPACE_ID {
            return true;
        }
        match self.id_to_is_dir.get(&id).copied() {
            Some(prev) if prev != is_dir => {
                if let Some(path) = self.id_to_path.remove(&id) {
                    self.path_to_id.remove(&path);
                }
                self.id_to_is_dir.remove(&id);
                false
            }
            Some(_) => true,
            None => {
                self.id_to_is_dir.insert(id, is_dir);
                true
            }
        }
    }

    fn path_for_id(&self, id: fileid3) -> Option<String> {
        self.id_to_path.get(&id).cloned()
    }

    fn remove_prefix(&mut self, target: &str) {
        let prefix = format!("{target}/");
        let stale: Vec<(fileid3, String)> = self
            .id_to_path
            .iter()
            .filter_map(|(&id, p)| {
                if id <= WORKSPACE_ID {
                    return None;
                }
                if p == target || p.starts_with(&prefix) {
                    Some((id, p.clone()))
                } else {
                    None
                }
            })
            .collect();
        for (id, path) in stale {
            self.id_to_path.remove(&id);
            self.path_to_id.remove(&path);
            self.id_to_is_dir.remove(&id);
        }
    }

    fn rename_prefix(&mut self, old_path: &str, new_path: &str) {
        if old_path == new_path {
            return;
        }
        // Evict any overwritten destination inodes so stale handles return NFS3ERR_STALE.
        self.remove_prefix(new_path);
        let prefix = format!("{old_path}/");
        let updates: Vec<(fileid3, String, String)> = self
            .id_to_path
            .iter()
            .filter_map(|(&id, p)| {
                if p == old_path {
                    Some((id, p.clone(), new_path.to_string()))
                } else {
                    p.strip_prefix(&prefix)
                        .map(|rest| (id, p.clone(), format!("{new_path}/{rest}")))
                }
            })
            .collect();
        for (id, old_p, new_p) in updates {
            self.path_to_id.remove(&old_p);
            self.path_to_id.insert(new_p.clone(), id);
            self.id_to_path.insert(id, new_p);
        }
    }
}

struct RenameTarget<'a> {
    repo: Arc<WritableGitRepo>,
    from_sub: &'a str,
    to_sub: &'a str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PathZone {
    Root,
    ReadOnly,
    Skills { sub_rel: String },
    WorkspaceRoot,
    Workspace { name: String, sub_rel: String },
}

fn route_path(clean: &str) -> PathZone {
    if clean.is_empty() {
        return PathZone::Root;
    }
    if clean == "skills" {
        return PathZone::Skills {
            sub_rel: String::new(),
        };
    }
    if let Some(sub) = clean.strip_prefix("skills/") {
        return PathZone::Skills {
            sub_rel: sub.to_string(),
        };
    }
    if clean == "workspace" {
        return PathZone::WorkspaceRoot;
    }
    if let Some(rest) = clean.strip_prefix("workspace/") {
        let (ws_name, sub) = match rest.split_once('/') {
            Some((n, s)) => (n, s),
            None => (rest, ""),
        };
        return PathZone::Workspace {
            name: ws_name.to_string(),
            sub_rel: sub.to_string(),
        };
    }
    PathZone::ReadOnly
}

fn is_hidden_git_path(sub_rel: &str) -> bool {
    sub_rel
        .split('/')
        .any(|seg| seg.eq_ignore_ascii_case(".git"))
}

fn join_clean(parent: &str, name: &str) -> Result<String, nfsstat3> {
    if name.is_empty() || name == "." || name == ".." || name.contains('/') || name.contains('\0') {
        return Err(nfsstat3::NFS3ERR_INVAL);
    }
    if parent.is_empty() {
        Ok(name.to_string())
    } else {
        Ok(format!("{parent}/{name}"))
    }
}

fn safe_worktree_abs(repo: &WritableGitRepo, sub_rel: &str) -> Result<PathBuf, nfsstat3> {
    if is_hidden_git_path(sub_rel) {
        return Err(nfsstat3::NFS3ERR_NOENT);
    }
    let root = repo.dir();
    if sub_rel.is_empty() {
        return Ok(root.to_path_buf());
    }
    let mut abs = root.to_path_buf();
    for comp in Path::new(sub_rel).components() {
        match comp {
            Component::Normal(seg) => {
                if seg.eq_ignore_ascii_case(".git") {
                    return Err(nfsstat3::NFS3ERR_NOENT);
                }
                abs.push(seg);
                if let Ok(meta) = std::fs::symlink_metadata(&abs)
                    && meta.file_type().is_symlink()
                {
                    return Err(nfsstat3::NFS3ERR_ACCES);
                }
            }
            Component::Prefix(_)
            | Component::RootDir
            | Component::CurDir
            | Component::ParentDir => return Err(nfsstat3::NFS3ERR_ACCES),
        }
    }
    Ok(abs)
}

#[cfg(target_os = "macos")]
fn verify_exact_case_on_disk(abs: &Path, expected_name: &str) -> Result<(), nfsstat3> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let Ok(cpath) = CString::new(abs.as_os_str().as_bytes()) else {
        return Err(nfsstat3::NFS3ERR_INVAL);
    };
    // SAFETY: `open` with O_RDONLY | O_NOFOLLOW is a read-only fd open; fd is always closed below.
    let fd = unsafe { libc::open(cpath.as_ptr(), libc::O_RDONLY | libc::O_NOFOLLOW) };
    if fd < 0 {
        return Err(io_err_to_nfs(&std::io::Error::last_os_error()));
    }
    let mut buf = [0u8; libc::PATH_MAX as usize];
    // SAFETY: `buf` is at least PATH_MAX bytes as required by F_GETPATH on macOS.
    let rc = unsafe { libc::fcntl(fd, libc::F_GETPATH, buf.as_mut_ptr()) };
    // SAFETY: `fd` is an open descriptor owned by this function.
    unsafe {
        libc::close(fd);
    }
    if rc < 0 {
        return Ok(());
    }
    let nul = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
    let actual_path = std::ffi::OsStr::from_bytes(&buf[..nul]);
    if let Some(actual_name) = Path::new(actual_path).file_name().and_then(|n| n.to_str())
        && actual_name != expected_name
    {
        return Err(nfsstat3::NFS3ERR_NOENT);
    }
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn verify_exact_case_on_disk(_abs: &Path, _expected_name: &str) -> Result<(), nfsstat3> {
    Ok(())
}

fn sys_time_to_nfs(t: SystemTime) -> nfstime3 {
    let dur = t.duration_since(UNIX_EPOCH).unwrap_or_default();
    nfstime3 {
        seconds: dur.as_secs() as u32,
        nseconds: dur.subsec_nanos(),
    }
}

struct PosixOwner {
    uid: u32,
    gid: u32,
}

fn current_owner() -> PosixOwner {
    // SAFETY: getuid/getgid are always-safe POSIX syscalls with no pointer arguments.
    unsafe {
        PosixOwner {
            uid: libc::getuid(),
            gid: libc::getgid(),
        }
    }
}

fn symlink_fattr(fid: fileid3, target_len: u64, mtime: SystemTime) -> fattr3 {
    let owner = current_owner();
    let ts = sys_time_to_nfs(mtime);
    fattr3 {
        ftype: ftype3::NF3LNK,
        mode: 0o777,
        nlink: 1,
        uid: owner.uid,
        gid: owner.gid,
        size: target_len,
        used: target_len,
        rdev: specdata3::default(),
        fsid: 0,
        fileid: fid,
        atime: ts,
        mtime: ts,
        ctime: ts,
    }
}

fn dir_fattr(fid: fileid3, mode: u32, mtime: SystemTime) -> fattr3 {
    let owner = current_owner();
    let ts = sys_time_to_nfs(mtime);
    fattr3 {
        ftype: ftype3::NF3DIR,
        mode,
        nlink: 2,
        uid: owner.uid,
        gid: owner.gid,
        size: 512,
        used: 512,
        rdev: specdata3::default(),
        fsid: 0,
        fileid: fid,
        atime: ts,
        mtime: ts,
        ctime: ts,
    }
}

fn reg_fattr(fid: fileid3, size: u64, executable: bool, mtime: SystemTime) -> fattr3 {
    let owner = current_owner();
    let ts = sys_time_to_nfs(mtime);
    fattr3 {
        ftype: ftype3::NF3REG,
        mode: if executable { 0o555 } else { 0o444 },
        nlink: 1,
        uid: owner.uid,
        gid: owner.gid,
        size,
        used: size,
        rdev: specdata3::default(),
        fsid: 0,
        fileid: fid,
        atime: ts,
        mtime: ts,
        ctime: ts,
    }
}

fn io_err_to_nfs(err: &std::io::Error) -> nfsstat3 {
    let kind = err.kind();
    if kind == ErrorKind::NotFound {
        nfsstat3::NFS3ERR_NOENT
    } else if kind == ErrorKind::PermissionDenied {
        nfsstat3::NFS3ERR_ACCES
    } else if kind == ErrorKind::AlreadyExists {
        nfsstat3::NFS3ERR_EXIST
    } else if kind == ErrorKind::InvalidInput {
        nfsstat3::NFS3ERR_INVAL
    } else if kind == ErrorKind::DirectoryNotEmpty {
        nfsstat3::NFS3ERR_NOTEMPTY
    } else if kind == ErrorKind::NotADirectory {
        nfsstat3::NFS3ERR_NOTDIR
    } else if kind == ErrorKind::IsADirectory {
        nfsstat3::NFS3ERR_ISDIR
    } else {
        nfsstat3::NFS3ERR_IO
    }
}

fn filename_to_str(name: &filename3) -> Result<&str, nfsstat3> {
    std::str::from_utf8(&name.0).map_err(|_| nfsstat3::NFS3ERR_INVAL)
}

/// Single unified NFSv3 filesystem mounted at `/Users/Shared/mcpfs`:
/// - `client.ts`, `package.json`, `servers/...` (read-only from `u-*-servers`)
/// - `skills/...` (read-write from `u-*-skills`, debounced secret-scanned commits)
/// - `workspace/<name>/...` (read-write, lazily provisioned per subfolder)
pub struct UnifiedVolumeFS {
    servers_repo: Arc<ReadOnlyGitRepo>,
    skills_repo: Arc<WritableGitRepo>,
    workspaces: Arc<WorkspaceRegistry>,
    inodes: RwLock<InodeTable>,
    started_at: SystemTime,
}

impl fmt::Debug for UnifiedVolumeFS {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("UnifiedVolumeFS")
            .field("servers_repo", &self.servers_repo)
            .field("skills_repo", &self.skills_repo)
            .field("workspaces", &self.workspaces)
            .finish_non_exhaustive()
    }
}

impl UnifiedVolumeFS {
    pub fn new(
        servers_repo: Arc<ReadOnlyGitRepo>,
        skills_repo: Arc<WritableGitRepo>,
        workspaces: Arc<WorkspaceRegistry>,
    ) -> Self {
        Self {
            servers_repo,
            skills_repo,
            workspaces,
            inodes: RwLock::new(InodeTable::new()),
            started_at: SystemTime::now(),
        }
    }

    fn path_for_id(&self, id: fileid3) -> Result<String, nfsstat3> {
        self.inodes
            .read()
            .expect("inode lock")
            .path_for_id(id)
            .ok_or(nfsstat3::NFS3ERR_STALE)
    }

    fn peek_id(&self, path: &str) -> Option<fileid3> {
        self.inodes.read().expect("inode lock").peek_id(path)
    }

    fn id_for_path(&self, path: &str) -> fileid3 {
        self.inodes.write().expect("inode lock").id_for_path(path)
    }

    fn invalidate_inode_prefix(&self, path: &str) {
        self.inodes
            .write()
            .expect("inode lock")
            .remove_prefix(path);
    }

    fn resolve_writable_repo(&self, zone: &PathZone) -> Result<Arc<WritableGitRepo>, nfsstat3> {
        match zone {
            PathZone::Skills { .. } => Ok(self.skills_repo.clone()),
            PathZone::Root
            | PathZone::ReadOnly
            | PathZone::WorkspaceRoot
            | PathZone::Workspace { .. } => Err(nfsstat3::NFS3ERR_ROFS),
        }
    }

    fn resolve_workspace_branch_target(&self, ws_name: &str, branch: &str) -> Option<PathBuf> {
        if branch.is_empty()
            || branch.contains('/')
            || branch.contains('\\')
            || branch.starts_with('.')
        {
            return None;
        }
        let ws = self.workspaces.get(ws_name)?;
        let candidate = ws.container_dir().join(branch);
        // Use symlink_metadata (never follow symlinks!) so a planted symlink inside
        // container_dir can never escape to arbitrary host paths.
        let meta = std::fs::symlink_metadata(&candidate).ok()?;
        if !meta.file_type().is_dir() {
            return None;
        }
        if verify_exact_case_on_disk(&candidate, branch).is_err() {
            return None;
        }
        Some(candidate)
    }

    fn stat_read_only(
        &self,
        fid: fileid3,
        clean: &str,
        snap: &TreeSnapshot,
    ) -> Result<fattr3, nfsstat3> {
        if clean == "servers" || snap.dirs.contains_key(clean) {
            return Ok(dir_fattr(fid, 0o555, snap.loaded_at));
        }
        if let Some(entry) = snap.files.get(clean) {
            return Ok(reg_fattr(fid, entry.size, entry.executable, snap.loaded_at));
        }
        Err(nfsstat3::NFS3ERR_NOENT)
    }

    async fn stat_path(&self, fid: fileid3, clean: &str) -> Result<fattr3, nfsstat3> {
        match route_path(clean) {
            PathZone::Root => {
                let snap = self.servers_repo.snapshot();
                Ok(dir_fattr(ROOT_ID, 0o755, snap.loaded_at.max(self.started_at)))
            }
            PathZone::WorkspaceRoot => Ok(dir_fattr(WORKSPACE_ID, 0o755, self.started_at)),
            PathZone::ReadOnly => {
                let snap = self.servers_repo.snapshot();
                self.stat_read_only(fid, clean, &snap)
            }
            PathZone::Skills { sub_rel } => {
                self.stat_writable(fid, &self.skills_repo, &sub_rel).await
            }
            PathZone::Workspace { name, sub_rel } => {
                let ws = self.workspaces.get(&name).ok_or(nfsstat3::NFS3ERR_NOENT)?;
                if sub_rel.is_empty() {
                    let mtime = std::fs::metadata(ws.container_dir())
                        .and_then(|m| m.modified())
                        .unwrap_or(self.started_at);
                    return Ok(dir_fattr(fid, 0o755, mtime));
                }
                let target = self
                    .resolve_workspace_branch_target(&name, &sub_rel)
                    .ok_or(nfsstat3::NFS3ERR_NOENT)?;
                let mtime = std::fs::metadata(&target)
                    .and_then(|m| m.modified())
                    .unwrap_or(self.started_at);
                let target_len = target.as_os_str().len() as u64;
                Ok(symlink_fattr(fid, target_len, mtime))
            }
        }
    }

    async fn stat_writable(
        &self,
        fid: fileid3,
        repo: &WritableGitRepo,
        sub_rel: &str,
    ) -> Result<fattr3, nfsstat3> {
        let abs = safe_worktree_abs(repo, sub_rel)?;
        let meta = tokio::fs::symlink_metadata(&abs)
            .await
            .map_err(|e| io_err_to_nfs(&e))?;
        Ok(metadata_to_fattr3(fid, &meta))
    }

    async fn list_dir_entries(&self, clean: &str) -> Result<Vec<DirEntry>, nfsstat3> {
        match route_path(clean) {
            PathZone::Root => Ok(self.list_root_entries()),
            PathZone::WorkspaceRoot => Ok(self.list_workspace_root_entries()),
            PathZone::ReadOnly => self.list_read_only_entries(clean),
            PathZone::Skills { sub_rel } => {
                self.list_writable_entries(clean, &self.skills_repo, &sub_rel)
                    .await
            }
            PathZone::Workspace { name, sub_rel } => {
                let ws = self.workspaces.get(&name).ok_or(nfsstat3::NFS3ERR_NOENT)?;
                if !sub_rel.is_empty() {
                    return Err(nfsstat3::NFS3ERR_NOTDIR);
                }
                let mut entries = Vec::new();
                for (branch_name, target_path) in ws.list_worktree_dirs() {
                    let child_path = format!("{clean}/{branch_name}");
                    let fid = self.id_for_path(&child_path);
                    self.inodes
                        .write()
                        .expect("inode lock")
                        .check_or_record_type(fid, false);
                    let mtime = std::fs::metadata(&target_path)
                        .and_then(|m| m.modified())
                        .unwrap_or(self.started_at);
                    let target_len = target_path.as_os_str().len() as u64;
                    entries.push(DirEntry {
                        fileid: fid,
                        name: branch_name.as_bytes().into(),
                        attr: symlink_fattr(fid, target_len, mtime),
                    });
                }
                Ok(entries)
            }
        }
    }

    fn list_root_entries(&self) -> Vec<DirEntry> {
        let snap = self.servers_repo.snapshot();
        let mut by_name: BTreeMap<String, DirEntry> = BTreeMap::new();
        if let Some(children) = snap.dirs.get("") {
            for name in children {
                if name == "skills" || name == "workspace" {
                    continue;
                }
                let fid = self.id_for_path(name);
                if let Ok(attr) = self.stat_read_only(fid, name, &snap) {
                    by_name.insert(
                        name.clone(),
                        DirEntry {
                            fileid: fid,
                            name: name.as_bytes().into(),
                            attr,
                        },
                    );
                }
            }
        }
        by_name
            .entry("servers".to_string())
            .or_insert_with(|| DirEntry {
                fileid: SERVERS_ID,
                name: b"servers"[..].into(),
                attr: dir_fattr(SERVERS_ID, 0o555, snap.loaded_at),
            });
        by_name.insert(
            "skills".to_string(),
            DirEntry {
                fileid: SKILLS_ID,
                name: b"skills"[..].into(),
                attr: dir_fattr(SKILLS_ID, 0o755, self.started_at),
            },
        );
        by_name.insert(
            "workspace".to_string(),
            DirEntry {
                fileid: WORKSPACE_ID,
                name: b"workspace"[..].into(),
                attr: dir_fattr(WORKSPACE_ID, 0o755, self.started_at),
            },
        );
        by_name.into_values().collect()
    }

    fn list_workspace_root_entries(&self) -> Vec<DirEntry> {
        let mut entries = Vec::new();
        for name in self.workspaces.names() {
            let child_path = format!("workspace/{name}");
            let fid = self.id_for_path(&child_path);
            let mtime = self
                .workspaces
                .get(&name)
                .and_then(|r| std::fs::metadata(r.container_dir()).ok())
                .and_then(|m| m.modified().ok())
                .unwrap_or(self.started_at);
            entries.push(DirEntry {
                fileid: fid,
                name: name.as_bytes().into(),
                attr: dir_fattr(fid, 0o755, mtime),
            });
        }
        entries
    }

    fn list_read_only_entries(&self, clean: &str) -> Result<Vec<DirEntry>, nfsstat3> {
        let snap = self.servers_repo.snapshot();
        let Some(children) = snap.dirs.get(clean) else {
            if clean == "servers" {
                return Ok(Vec::new());
            }
            return Err(nfsstat3::NFS3ERR_NOENT);
        };
        let mut entries = Vec::with_capacity(children.len());
        for name in children {
            let child_path = format!("{clean}/{name}");
            let fid = self.id_for_path(&child_path);
            if let Ok(attr) = self.stat_read_only(fid, &child_path, &snap) {
                entries.push(DirEntry {
                    fileid: fid,
                    name: name.as_bytes().into(),
                    attr,
                });
            }
        }
        Ok(entries)
    }

    async fn list_writable_entries(
        &self,
        clean: &str,
        repo: &WritableGitRepo,
        sub_rel: &str,
    ) -> Result<Vec<DirEntry>, nfsstat3> {
        let abs = safe_worktree_abs(repo, sub_rel)?;
        let mut rd = tokio::fs::read_dir(&abs)
            .await
            .map_err(|e| io_err_to_nfs(&e))?;
        let mut by_name: BTreeMap<String, DirEntry> = BTreeMap::new();
        while let Some(entry) = rd.next_entry().await.map_err(|e| io_err_to_nfs(&e))? {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.eq_ignore_ascii_case(".git") {
                continue;
            }
            let Ok(meta) = entry.metadata().await else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            let child_path = format!("{clean}/{name}");
            let fid = self.id_for_path(&child_path);
            let is_dir = meta.is_dir();
            let fid = if self
                .inodes
                .write()
                .expect("inode lock")
                .check_or_record_type(fid, is_dir)
            {
                fid
            } else {
                let next_fid = self.id_for_path(&child_path);
                self.inodes
                    .write()
                    .expect("inode lock")
                    .check_or_record_type(next_fid, is_dir);
                next_fid
            };
            by_name.insert(
                name.clone(),
                DirEntry {
                    fileid: fid,
                    name: name.as_bytes().into(),
                    attr: metadata_to_fattr3(fid, &meta),
                },
            );
        }
        Ok(by_name.into_values().collect())
    }

    fn resolve_rename_target<'a>(
        &self,
        from_zone: &'a PathZone,
        to_zone: &'a PathZone,
    ) -> Result<RenameTarget<'a>, nfsstat3> {
        match from_zone {
            PathZone::Skills { sub_rel: from_sub } if !from_sub.is_empty() => match to_zone {
                PathZone::Skills { sub_rel: to_sub } if !to_sub.is_empty() => Ok(RenameTarget {
                    repo: self.skills_repo.clone(),
                    from_sub: from_sub.as_str(),
                    to_sub: to_sub.as_str(),
                }),
                PathZone::Workspace { .. } => Err(nfsstat3::NFS3ERR_XDEV),
                _ => Err(nfsstat3::NFS3ERR_ROFS),
            },
            PathZone::Workspace { .. } => Err(nfsstat3::NFS3ERR_XDEV),
            PathZone::Skills { .. }
            | PathZone::Root
            | PathZone::ReadOnly
            | PathZone::WorkspaceRoot => Err(nfsstat3::NFS3ERR_ROFS),
        }
    }
}

#[async_trait]
impl NFSFileSystem for UnifiedVolumeFS {
    fn capabilities(&self) -> VFSCapabilities {
        VFSCapabilities::ReadWrite
    }

    fn root_dir(&self) -> fileid3 {
        ROOT_ID
    }

    async fn lookup(&self, dirid: fileid3, filename: &filename3) -> Result<fileid3, nfsstat3> {
        let parent = self.path_for_id(dirid)?;
        let name = filename_to_str(filename)?;
        if name == "." {
            return Ok(dirid);
        }
        if name == ".." {
            if parent.is_empty() {
                return Ok(ROOT_ID);
            }
            let up = parent.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
            return Ok(self.id_for_path(up));
        }

        let child_path = join_clean(&parent, name)?;
        let zone = route_path(&child_path);
        match &zone {
            PathZone::Skills { sub_rel } if !sub_rel.is_empty() => {
                let abs = safe_worktree_abs(&self.skills_repo, sub_rel)?;
                verify_exact_case_on_disk(&abs, name)?;
            }
            _ => {}
        }
        let probe_fid = self.peek_id(&child_path).unwrap_or(0);
        let attr = self.stat_path(probe_fid, &child_path).await?;
        let is_dir = matches!(attr.ftype, ftype3::NF3DIR);
        let mut table = self.inodes.write().expect("inode lock");
        let fid = table.id_for_path(&child_path);
        if !table.check_or_record_type(fid, is_dir) {
            let fresh = table.id_for_path(&child_path);
            table.check_or_record_type(fresh, is_dir);
            return Ok(fresh);
        }
        Ok(fid)
    }

    async fn getattr(&self, id: fileid3) -> Result<fattr3, nfsstat3> {
        let path = self.path_for_id(id)?;
        let attr = self.stat_path(id, &path).await?;
        let is_dir = matches!(attr.ftype, ftype3::NF3DIR);
        if !self
            .inodes
            .write()
            .expect("inode lock")
            .check_or_record_type(id, is_dir)
        {
            return Err(nfsstat3::NFS3ERR_STALE);
        }
        Ok(attr)
    }

    async fn setattr(&self, id: fileid3, setattr: sattr3) -> Result<fattr3, nfsstat3> {
        let clean = self.path_for_id(id)?;
        let zone = route_path(&clean);
        match &zone {
            PathZone::Skills { sub_rel } | PathZone::Workspace { sub_rel, .. } => {
                let repo = self.resolve_writable_repo(&zone)?;
                if sub_rel.is_empty() {
                    return self.stat_path(id, &clean).await;
                }
                let _wt_guard = repo.lock_worktree_io().await;
                let abs = safe_worktree_abs(&repo, sub_rel)?;
                safe_worktree_setattr(&abs, &setattr).await?;
                repo.mark_dirty();
                self.stat_path(id, &clean).await
            }
            PathZone::Root | PathZone::ReadOnly | PathZone::WorkspaceRoot => {
                Err(nfsstat3::NFS3ERR_ROFS)
            }
        }
    }

    async fn read(&self, id: fileid3, offset: u64, count: u32) -> Result<(Vec<u8>, bool), nfsstat3> {
        let clean = self.path_for_id(id)?;
        let zone = route_path(&clean);
        match &zone {
            PathZone::ReadOnly => {
                let snap = self.servers_repo.snapshot();
                let entry = snap.files.get(&clean).ok_or(nfsstat3::NFS3ERR_NOENT)?;
                let blob = self
                    .servers_repo
                    .read_blob(&entry.oid)
                    .await
                    .map_err(|_| nfsstat3::NFS3ERR_IO)?;
                let start = (offset as usize).min(blob.len());
                let end = start.saturating_add(count as usize).min(blob.len());
                let eof = end >= blob.len();
                Ok((blob[start..end].to_vec(), eof))
            }
            PathZone::Skills { sub_rel } | PathZone::Workspace { sub_rel, .. } => {
                if sub_rel.is_empty() {
                    return Err(nfsstat3::NFS3ERR_ISDIR);
                }
                let repo = self.resolve_writable_repo(&zone)?;
                let abs = safe_worktree_abs(&repo, sub_rel)?;
                let mut file = tokio::fs::OpenOptions::new()
                    .read(true)
                    .custom_flags(libc::O_NOFOLLOW)
                    .open(&abs)
                    .await
                    .map_err(|e| io_err_to_nfs(&e))?;
                let total_len = file
                    .metadata()
                    .await
                    .map_err(|e| io_err_to_nfs(&e))?
                    .len();
                if offset >= total_len {
                    return Ok((Vec::new(), true));
                }
                file.seek(SeekFrom::Start(offset))
                    .await
                    .map_err(|e| io_err_to_nfs(&e))?;
                let to_read = (count as u64).min(total_len - offset) as usize;
                let mut buf = vec![0u8; to_read];
                let mut read_so_far = 0;
                let mut hit_eof = false;
                while read_so_far < to_read {
                    let n = file
                        .read(&mut buf[read_so_far..])
                        .await
                        .map_err(|e| io_err_to_nfs(&e))?;
                    if n == 0 {
                        hit_eof = true;
                        break;
                    }
                    read_so_far += n;
                }
                buf.truncate(read_so_far);
                let eof = hit_eof || offset + (read_so_far as u64) >= total_len;
                Ok((buf, eof))
            }
            PathZone::Root | PathZone::WorkspaceRoot => Err(nfsstat3::NFS3ERR_ISDIR),
        }
    }

    async fn write(&self, id: fileid3, offset: u64, data: &[u8]) -> Result<fattr3, nfsstat3> {
        let clean = self.path_for_id(id)?;
        let zone = route_path(&clean);
        match &zone {
            PathZone::Skills { sub_rel } | PathZone::Workspace { sub_rel, .. } => {
                if sub_rel.is_empty() {
                    return Err(nfsstat3::NFS3ERR_ISDIR);
                }
                let repo = self.resolve_writable_repo(&zone)?;
                let _wt_guard = repo.lock_worktree_io().await;
                let abs = safe_worktree_abs(&repo, sub_rel)?;
                let mut file = tokio::fs::OpenOptions::new()
                    .read(true)
                    .write(true)
                    .custom_flags(libc::O_NOFOLLOW)
                    .open(&abs)
                    .await
                    .map_err(|e| io_err_to_nfs(&e))?;
                file.seek(SeekFrom::Start(offset))
                    .await
                    .map_err(|e| io_err_to_nfs(&e))?;
                file.write_all(data)
                    .await
                    .map_err(|e| io_err_to_nfs(&e))?;
                file.flush().await.map_err(|e| io_err_to_nfs(&e))?;
                repo.mark_dirty();
                self.stat_path(id, &clean).await
            }
            PathZone::Root | PathZone::ReadOnly | PathZone::WorkspaceRoot => {
                Err(nfsstat3::NFS3ERR_ROFS)
            }
        }
    }

    async fn create(
        &self,
        dirid: fileid3,
        filename: &filename3,
        attr: sattr3,
    ) -> Result<(fileid3, fattr3), nfsstat3> {
        let parent = self.path_for_id(dirid)?;
        let name = filename_to_str(filename)?;
        let child_path = join_clean(&parent, name)?;
        let zone = route_path(&child_path);

        match &zone {
            PathZone::Skills { sub_rel } | PathZone::Workspace { sub_rel, .. } => {
                if sub_rel.is_empty() {
                    return Err(nfsstat3::NFS3ERR_ACCES);
                }
                let repo = self.resolve_writable_repo(&zone)?;
                let _wt_guard = repo.lock_worktree_io().await;
                let abs = safe_worktree_abs(&repo, sub_rel)?;
                // Per RFC 1813 Section 3.3.8, CREATE(UNCHECKED) on an existing file
                // MUST NOT truncate unless `attr.size` is explicitly provided.
                let file = tokio::fs::OpenOptions::new()
                    .create(true)
                    .truncate(false)
                    .write(true)
                    .custom_flags(libc::O_NOFOLLOW)
                    .open(&abs)
                    .await
                    .map_err(|e| io_err_to_nfs(&e))?;
                if let set_size3::size(new_size) = attr.size {
                    file.set_len(new_size)
                        .await
                        .map_err(|e| io_err_to_nfs(&e))?;
                }
                if let set_mode3::mode(m) = attr.mode {
                    let _ = file
                        .set_permissions(std::fs::Permissions::from_mode(m & 0o777))
                        .await;
                }
                repo.mark_dirty();
                let fid = self.id_for_path(&child_path);
                self.inodes
                    .write()
                    .expect("inode lock")
                    .check_or_record_type(fid, false);
                let fattr = self.stat_path(fid, &child_path).await?;
                Ok((fid, fattr))
            }
            PathZone::Root | PathZone::ReadOnly | PathZone::WorkspaceRoot => {
                Err(nfsstat3::NFS3ERR_ROFS)
            }
        }
    }

    async fn create_exclusive(
        &self,
        dirid: fileid3,
        filename: &filename3,
    ) -> Result<fileid3, nfsstat3> {
        let parent = self.path_for_id(dirid)?;
        let name = filename_to_str(filename)?;
        let child_path = join_clean(&parent, name)?;
        let zone = route_path(&child_path);

        match &zone {
            PathZone::Skills { sub_rel } | PathZone::Workspace { sub_rel, .. } => {
                if sub_rel.is_empty() {
                    return Err(nfsstat3::NFS3ERR_ACCES);
                }
                let repo = self.resolve_writable_repo(&zone)?;
                let _wt_guard = repo.lock_worktree_io().await;
                let abs = safe_worktree_abs(&repo, sub_rel)?;
                let _file = tokio::fs::OpenOptions::new()
                    .create_new(true)
                    .write(true)
                    .custom_flags(libc::O_NOFOLLOW)
                    .open(&abs)
                    .await
                    .map_err(|e| io_err_to_nfs(&e))?;
                repo.mark_dirty();
                let fid = self.id_for_path(&child_path);
                self.inodes
                    .write()
                    .expect("inode lock")
                    .check_or_record_type(fid, false);
                Ok(fid)
            }
            PathZone::Root | PathZone::ReadOnly | PathZone::WorkspaceRoot => {
                Err(nfsstat3::NFS3ERR_ROFS)
            }
        }
    }

    async fn mkdir(
        &self,
        dirid: fileid3,
        dirname: &filename3,
    ) -> Result<(fileid3, fattr3), nfsstat3> {
        let parent = self.path_for_id(dirid)?;
        let name = filename_to_str(dirname)?;
        let child_path = join_clean(&parent, name)?;
        let zone = route_path(&child_path);

        match &zone {
            PathZone::Skills { sub_rel } => {
                if sub_rel.is_empty() {
                    return Err(nfsstat3::NFS3ERR_EXIST);
                }
                let _wt_guard = self.skills_repo.lock_worktree_io().await;
                let abs = safe_worktree_abs(&self.skills_repo, sub_rel)?;
                tokio::fs::create_dir(&abs)
                    .await
                    .map_err(|e| io_err_to_nfs(&e))?;
                self.skills_repo.mark_dirty();
                let fid = self.id_for_path(&child_path);
                self.inodes
                    .write()
                    .expect("inode lock")
                    .check_or_record_type(fid, true);
                let attr = self.stat_path(fid, &child_path).await?;
                Ok((fid, attr))
            }
            PathZone::Workspace {
                name: ws_name,
                sub_rel,
            } => {
                if !sub_rel.is_empty() {
                    return Err(nfsstat3::NFS3ERR_ROFS);
                }
                if validate_name(ResourceKind::Workspace, ws_name).is_err() {
                    return Err(nfsstat3::NFS3ERR_ACCES);
                }
                let _ws = self
                    .workspaces
                    .ensure_workspace(ws_name)
                    .await
                    .map_err(|e| {
                        tracing::error!("lazy workspace provision {} failed: {}", ws_name, e);
                        nfsstat3::NFS3ERR_IO
                    })?;
                let fid = self.id_for_path(&child_path);
                self.inodes
                    .write()
                    .expect("inode lock")
                    .check_or_record_type(fid, true);
                let attr = self.stat_path(fid, &child_path).await?;
                Ok((fid, attr))
            }
            PathZone::Root | PathZone::ReadOnly | PathZone::WorkspaceRoot => {
                Err(nfsstat3::NFS3ERR_ROFS)
            }
        }
    }

    async fn remove(&self, dirid: fileid3, filename: &filename3) -> Result<(), nfsstat3> {
        let parent = self.path_for_id(dirid)?;
        let name = filename_to_str(filename)?;
        let child_path = join_clean(&parent, name)?;
        let zone = route_path(&child_path);

        match &zone {
            PathZone::Skills { sub_rel } => {
                if sub_rel.is_empty() {
                    return Err(nfsstat3::NFS3ERR_ACCES);
                }
                let _wt_guard = self.skills_repo.lock_worktree_io().await;
                let abs = safe_worktree_abs(&self.skills_repo, sub_rel)?;
                remove_file_or_empty_dir(&abs).await?;
                self.invalidate_inode_prefix(&child_path);
                self.skills_repo.mark_dirty();
                Ok(())
            }
            PathZone::Workspace {
                name: ws_name,
                sub_rel,
            } => {
                if !sub_rel.is_empty() {
                    return Err(nfsstat3::NFS3ERR_ROFS);
                }
                let Some(ws) = self.workspaces.get(ws_name) else {
                    return Err(nfsstat3::NFS3ERR_NOENT);
                };
                // Enforce POSIX RMDIR semantics: refuse removing a workspace that has user
                // files or sibling worktrees so accidental `rmdir` never destroys local work.
                if ws
                    .has_visible_content()
                    .await
                    .map_err(|_| nfsstat3::NFS3ERR_IO)?
                {
                    return Err(nfsstat3::NFS3ERR_NOTEMPTY);
                }
                self.workspaces
                    .remove_workspace(ws_name)
                    .await
                    .map_err(|_| nfsstat3::NFS3ERR_IO)?;
                self.invalidate_inode_prefix(&child_path);
                Ok(())
            }
            PathZone::Root | PathZone::ReadOnly | PathZone::WorkspaceRoot => {
                Err(nfsstat3::NFS3ERR_ROFS)
            }
        }
    }

    async fn rename(
        &self,
        from_dirid: fileid3,
        from_filename: &filename3,
        to_dirid: fileid3,
        to_filename: &filename3,
    ) -> Result<(), nfsstat3> {
        let from_parent = self.path_for_id(from_dirid)?;
        let to_parent = self.path_for_id(to_dirid)?;
        let from_path = join_clean(&from_parent, filename_to_str(from_filename)?)?;
        let to_path = join_clean(&to_parent, filename_to_str(to_filename)?)?;

        let from_zone = route_path(&from_path);
        let to_zone = route_path(&to_path);

        let target = self.resolve_rename_target(&from_zone, &to_zone)?;
        let _wt_guard = target.repo.lock_worktree_io().await;

        let from_abs = safe_worktree_abs(&target.repo, target.from_sub)?;
        let to_abs = safe_worktree_abs(&target.repo, target.to_sub)?;
        tokio::fs::rename(&from_abs, &to_abs)
            .await
            .map_err(|e| io_err_to_nfs(&e))?;
        if target.from_sub != target.to_sub && target.from_sub.eq_ignore_ascii_case(target.to_sub) {
            target
                .repo
                .record_case_only_rename(target.from_sub, target.to_sub);
        }
        self.inodes
            .write()
            .expect("inode lock")
            .rename_prefix(&from_path, &to_path);
        target.repo.mark_dirty();
        Ok(())
    }

    async fn readdir(
        &self,
        dirid: fileid3,
        start_after: fileid3,
        max_entries: usize,
    ) -> Result<ReadDirResult, nfsstat3> {
        let clean = self.path_for_id(dirid)?;
        let mut all = self.list_dir_entries(&clean).await?;
        // Order strictly by monotonic fileid so cookie (= fileid) pagination
        // never truncates, skips entries, or loops under concurrent unlink/rename.
        all.sort_by_key(|e| e.fileid);

        let start_idx = if start_after == 0 {
            0
        } else {
            all.iter()
                .position(|e| e.fileid > start_after)
                .unwrap_or(all.len())
        };

        let remaining = &all[start_idx..];
        let take = remaining.len().min(max_entries);
        let end = start_idx + take >= all.len();
        let entries = remaining[..take]
            .iter()
            .map(|e| DirEntry {
                fileid: e.fileid,
                name: e.name.clone(),
                attr: e.attr,
            })
            .collect();

        Ok(ReadDirResult { entries, end })
    }

    async fn symlink(
        &self,
        _dirid: fileid3,
        _linkname: &filename3,
        _symlink: &nfspath3,
        _attr: &sattr3,
    ) -> Result<(fileid3, fattr3), nfsstat3> {
        Err(nfsstat3::NFS3ERR_NOTSUPP)
    }

    async fn readlink(&self, id: fileid3) -> Result<nfspath3, nfsstat3> {
        let clean = self.path_for_id(id)?;
        match route_path(&clean) {
            PathZone::Workspace { name, sub_rel } if !sub_rel.is_empty() => {
                let target = self
                    .resolve_workspace_branch_target(&name, &sub_rel)
                    .ok_or(nfsstat3::NFS3ERR_NOENT)?;
                Ok(target.as_os_str().as_encoded_bytes().into())
            }
            _ => Err(nfsstat3::NFS3ERR_INVAL),
        }
    }
}

async fn remove_file_or_empty_dir(path: &Path) -> Result<(), nfsstat3> {
    let meta = tokio::fs::symlink_metadata(path)
        .await
        .map_err(|e| io_err_to_nfs(&e))?;
    if meta.is_dir() {
        tokio::fs::remove_dir(path)
            .await
            .map_err(|e| io_err_to_nfs(&e))
    } else {
        tokio::fs::remove_file(path)
            .await
            .map_err(|e| io_err_to_nfs(&e))
    }
}

fn nfs_time_to_system(t: nfstime3) -> SystemTime {
    UNIX_EPOCH + Duration::new(t.seconds as u64, t.nseconds)
}

fn build_file_times(setattr: &sattr3) -> Option<FileTimes> {
    let mut times = FileTimes::new();
    let mut any = false;
    match setattr.atime {
        set_atime::SET_TO_SERVER_TIME => {
            times = times.set_accessed(SystemTime::now());
            any = true;
        }
        set_atime::SET_TO_CLIENT_TIME(t) => {
            times = times.set_accessed(nfs_time_to_system(t));
            any = true;
        }
        set_atime::DONT_CHANGE => {}
    }
    match setattr.mtime {
        set_mtime::SET_TO_SERVER_TIME => {
            times = times.set_modified(SystemTime::now());
            any = true;
        }
        set_mtime::SET_TO_CLIENT_TIME(t) => {
            times = times.set_modified(nfs_time_to_system(t));
            any = true;
        }
        set_mtime::DONT_CHANGE => {}
    }
    any.then_some(times)
}

/// Applies NFSv3 `SETATTR` strictly via an `O_NOFOLLOW` file descriptor so
/// concurrent symlink replacement can never escape the worktree, and clamps
/// permissions to `0o777` (disallowing setuid/setgid/sticky escalation).
async fn safe_worktree_setattr(abs: &Path, setattr: &sattr3) -> Result<(), nfsstat3> {
    let meta = tokio::fs::symlink_metadata(abs)
        .await
        .map_err(|e| io_err_to_nfs(&e))?;
    if meta.file_type().is_symlink() {
        return Err(nfsstat3::NFS3ERR_ACCES);
    }

    let wants_size = matches!(setattr.size, set_size3::size(_));
    if meta.is_dir() && wants_size {
        return Err(nfsstat3::NFS3ERR_ISDIR);
    }

    let file = if meta.is_dir() {
        tokio::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
            .open(abs)
            .await
            .map_err(|e| io_err_to_nfs(&e))?
    } else if wants_size {
        tokio::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(abs)
            .await
            .map_err(|e| io_err_to_nfs(&e))?
    } else {
        tokio::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(abs)
            .await
            .map_err(|e| io_err_to_nfs(&e))?
    };

    if let set_size3::size(new_size) = setattr.size {
        file.set_len(new_size)
            .await
            .map_err(|e| io_err_to_nfs(&e))?;
    }
    if let set_mode3::mode(m) = setattr.mode {
        file.set_permissions(std::fs::Permissions::from_mode(m & 0o777))
            .await
            .map_err(|e| io_err_to_nfs(&e))?;
    }
    if let Some(times) = build_file_times(setattr) {
        let std_file = file.into_std().await;
        let _ = std_file.set_times(times);
    }
    Ok(())
}
