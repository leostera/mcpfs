use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fmt;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use anyhow::{Context, Result};
use url::Url;

pub use crate::config::redact_url_credentials;

#[derive(Debug, Clone)]
pub struct GitFileEntry {
    pub path: String,
    pub oid: String,
    pub executable: bool,
    pub size: u64,
}

#[derive(Debug, Clone)]
pub struct TreeSnapshot {
    pub head: String,
    pub loaded_at: SystemTime,
    pub files: HashMap<String, GitFileEntry>,
    pub dirs: HashMap<String, Vec<String>>,
    pub active_oids: HashSet<String>,
}

impl TreeSnapshot {
    pub fn empty() -> Self {
        let mut dirs = HashMap::new();
        dirs.insert(String::new(), Vec::new());
        Self {
            head: String::new(),
            loaded_at: SystemTime::now(),
            files: HashMap::new(),
            dirs,
            active_oids: HashSet::new(),
        }
    }
}

#[derive(Clone)]
pub struct ReadOnlyRepoSpec {
    pub remote: String,
    pub token: String,
    pub branch: String,
    pub cache_dir: PathBuf,
}

impl fmt::Debug for ReadOnlyRepoSpec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ReadOnlyRepoSpec")
            .field("remote", &self.remote)
            .field("branch", &self.branch)
            .field("cache_dir", &self.cache_dir)
            .finish_non_exhaustive()
    }
}

#[derive(Clone)]
pub struct WritableRepoSpec {
    pub label: String,
    pub remote: String,
    pub token: String,
    pub branch: String,
    pub dir: PathBuf,
    pub debounce: Duration,
}

impl fmt::Debug for WritableRepoSpec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WritableRepoSpec")
            .field("label", &self.label)
            .field("remote", &self.remote)
            .field("branch", &self.branch)
            .field("dir", &self.dir)
            .field("debounce", &self.debounce)
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Copy)]
pub struct RemoteAuth<'a> {
    pub raw_url: &'a str,
    pub token: &'a str,
}

impl fmt::Debug for RemoteAuth<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RemoteAuth")
            .field("raw_url", &self.raw_url)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, Copy)]
pub struct TreeListing<'a> {
    pub head: &'a str,
    pub output: &'a str,
}



pub(super) fn conflict_copy_path(rel_path: &str, short_sha: &str) -> String {
    let (dir, base) = match rel_path.rsplit_once('/') {
        Some((d, b)) => (Some(d), b),
        None => (None, rel_path),
    };
    let conflict_name = match base.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() => format!("{stem}.conflict-{short_sha}.{ext}"),
        _ => format!("{base}.conflict-{short_sha}"),
    };
    match dir {
        Some(d) => format!("{d}/{conflict_name}"),
        None => conflict_name,
    }
}

pub(super) async fn ensure_managed_git_exclude(git_dir: &Path) {
    const MARKER_START: &str = "# BEGIN mcpfs managed excludes";
    const MARKER_END: &str = "# END mcpfs managed excludes";
    const MANAGED_BLOCK: &str = "# BEGIN mcpfs managed excludes\n.DS_Store\n._*\n*.swp\n*.swo\n*~\n# END mcpfs managed excludes\n";

    let info_dir = git_dir.join("info");
    if tokio::fs::create_dir_all(&info_dir).await.is_err() {
        return;
    }
    let exclude_path = info_dir.join("exclude");
    let existing = tokio::fs::read_to_string(&exclude_path)
        .await
        .unwrap_or_default();
    if existing.contains(MARKER_START) && existing.contains(MARKER_END) {
        return;
    }
    let mut updated = existing;
    if !updated.is_empty() && !updated.ends_with('\n') {
        updated.push('\n');
    }
    updated.push_str(MANAGED_BLOCK);
    let _ = tokio::fs::write(&exclude_path, updated).await;
}

pub(super) async fn cleanup_stale_git_locks(git_dir: &Path) {
    for rel in [
        "index.lock",
        "HEAD.lock",
        "config.lock",
        "shallow.lock",
        "packed-refs.lock",
    ] {
        let lock_path = git_dir.join(rel);
        if tokio::fs::try_exists(&lock_path).await.unwrap_or(false) {
            tracing::warn!("removing stale git lockfile {}", lock_path.display());
            let _ = tokio::fs::remove_file(&lock_path).await;
        }
    }
    // Recursively clean any stale ref lockfiles under `.git/refs/` (e.g. `refs/heads/main.lock`).
    let refs_dir = git_dir.join("refs");
    let mut stack = vec![refs_dir];
    while let Some(dir) = stack.pop() {
        let Ok(mut rd) = tokio::fs::read_dir(&dir).await else {
            continue;
        };
        while let Ok(Some(entry)) = rd.next_entry().await {
            let path = entry.path();
            let Ok(ft) = entry.file_type().await else {
                continue;
            };
            if ft.is_dir() {
                stack.push(path);
            } else if ft.is_file()
                && path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.ends_with(".lock"))
            {
                tracing::warn!("removing stale git ref lockfile {}", path.display());
                let _ = tokio::fs::remove_file(&path).await;
            }
        }
    }
}

pub fn inject_basic_auth(auth: RemoteAuth<'_>) -> Result<String> {
    if auth.raw_url.is_empty() || auth.token.is_empty() {
        return Ok(auth.raw_url.to_string());
    }
    let secret = auth.token.split("?expires=").next().unwrap_or(auth.token);
    let safe_raw = redact_url_credentials(auth.raw_url);
    let mut u =
        Url::parse(auth.raw_url).with_context(|| format!("invalid remote url {safe_raw:?}"))?;
    u.set_username("x")
        .map_err(|()| anyhow::anyhow!("cannot set basic auth username on {safe_raw:?}"))?;
    u.set_password(Some(secret))
        .map_err(|()| anyhow::anyhow!("cannot set basic auth password on {safe_raw:?}"))?;
    Ok(u.to_string())
}

pub use crate::workspace::git_exec::{
    is_corrupt_repo_error, is_git_auth_error, is_git_repo_not_found_error, run_git,
};

pub fn is_unborn_branch_error(err: &anyhow::Error) -> bool {
    let msg = err.to_string().to_ascii_lowercase();
    msg.contains("couldn't find remote ref")
        || msg.contains("does not match any")
        || msg.contains("not a valid object name")
}

pub fn is_non_fast_forward_error(err: &anyhow::Error) -> bool {
    let msg = err.to_string().to_ascii_lowercase();
    msg.contains("non-fast-forward") || msg.contains("fetch first") || msg.contains("rejected")
}

pub fn build_tree_snapshot(listing: TreeListing<'_>) -> TreeSnapshot {
    let mut files = HashMap::new();
    let mut dir_sets: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    dir_sets.insert(String::new(), BTreeSet::new());

    for line in listing.output.lines() {
        if let Some(entry) = parse_tree_line(line) {
            register_ancestors(&mut dir_sets, &entry.path);
            files.insert(entry.path.clone(), entry);
        }
    }

    let dirs = dir_sets
        .into_iter()
        .map(|(k, set)| (k, set.into_iter().collect()))
        .collect();
    let active_oids = files.values().map(|e| e.oid.clone()).collect();

    TreeSnapshot {
        head: listing.head.to_string(),
        loaded_at: SystemTime::now(),
        files,
        dirs,
        active_oids,
    }
}

fn parse_tree_line(line: &str) -> Option<GitFileEntry> {
    let (meta, raw_path) = line.split_once('\t')?;
    let fields: Vec<&str> = meta.split_whitespace().collect();
    if fields.len() < 4 || fields[1] != "blob" {
        return None;
    }
    let size = fields[3].parse::<u64>().unwrap_or(0);
    Some(GitFileEntry {
        path: unquote_git_path(raw_path),
        oid: fields[2].to_string(),
        executable: fields[0] == "100755",
        size,
    })
}

fn register_ancestors(dir_sets: &mut BTreeMap<String, BTreeSet<String>>, rel_path: &str) {
    let mut cur = rel_path;
    loop {
        let (parent, base) = match cur.rsplit_once('/') {
            Some((p, b)) => (p, b),
            None => ("", cur),
        };
        dir_sets
            .entry(parent.to_string())
            .or_default()
            .insert(base.to_string());
        if parent.is_empty() {
            break;
        }
        cur = parent;
    }
}

fn unquote_git_path(raw: &str) -> String {
    if !(raw.len() >= 2 && raw.starts_with('"') && raw.ends_with('"')) {
        return raw.to_string();
    }
    let inner = &raw[1..raw.len() - 1];
    let bytes = inner.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'\\' || i + 1 >= bytes.len() {
            decoded.push(bytes[i]);
            i += 1;
            continue;
        }
        let next = bytes[i + 1];
        if (b'0'..=b'3').contains(&next) && i + 3 < bytes.len() {
            let d1 = bytes[i + 2];
            let d2 = bytes[i + 3];
            if (b'0'..=b'7').contains(&d1) && (b'0'..=b'7').contains(&d2) {
                let val = ((next - b'0') << 6) | ((d1 - b'0') << 3) | (d2 - b'0');
                decoded.push(val);
                i += 4;
                continue;
            }
        }
        let unescaped = match next {
            b'a' => 0x07,
            b'b' => 0x08,
            b'f' => 0x0C,
            b'n' => b'\n',
            b'r' => b'\r',
            b't' => b'\t',
            b'v' => 0x0B,
            b'\\' => b'\\',
            b'"' => b'"',
            other => other,
        };
        decoded.push(unescaped);
        i += 2;
    }
    String::from_utf8(decoded).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
}

