use std::fs::{self, File, OpenOptions};
use std::io::{Seek, SeekFrom, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::os::unix::io::AsRawFd;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicU64, Ordering};

use anyhow::{Context, Result, bail};
use regex::Regex;
use serde::{Deserialize, Serialize};

pub const KEYCHAIN_SERVICE: &str = "dev.leostera.mcpfs";
pub const LAUNCH_AGENT_LABEL: &str = "dev.leostera.mcpfsd";
pub const DEFAULT_DARWIN_MOUNTPOINT: &str = "/Users/Shared/mcpfs";
pub const DEFAULT_SERVER_URL: &str = "https://mcpfs.xyz";

/// Local mount architecture mode.
/// - `Managed`: legacy NFSv3 mount with daemon-managed auto-sync on `skills/`.
/// - `Manual`: zero-NFSv3 local Git repository at `mount_point` (`./servers` atomic read-only
///   symlink, `./workspace/<name>/<branch>` native Git worktrees, agent-owned Git everywhere).
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum MountMode {
    #[default]
    Managed,
    Manual,
}

impl MountMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Managed => "managed",
            Self::Manual => "manual",
        }
    }

    pub fn is_default(&self) -> bool {
        matches!(self, Self::Managed)
    }
}

impl std::fmt::Display for MountMode {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

impl std::str::FromStr for MountMode {
    type Err = anyhow::Error;

    fn from_str(s: &str) -> Result<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "managed" => Ok(Self::Managed),
            "manual" => Ok(Self::Manual),
            other => bail!("invalid mode {other:?}: expected \"managed\" or \"manual\""),
        }
    }
}

/// Non-secret CLI configuration stored at `~/.config/mcpfs/config.json` (mode 0600).
/// Device credentials are NEVER written here; they live exclusively in `TokenStore`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CliConfig {
    #[serde(alias = "server")]
    pub worker_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mount_point: Option<String>,
    #[serde(default, skip_serializing_if = "MountMode::is_default")]
    pub mode: MountMode,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ServerOrigin<'a>(pub &'a str);

/// Returns the server URL from `~/.config/mcpfs/config.json` (`server` or `workerUrl`),
/// falling back to `DEFAULT_SERVER_URL` (`https://mcpfs.xyz`) if unconfigured.
pub fn configured_default_server() -> String {
    load_config()
        .ok()
        .map(|cfg| cfg.worker_url.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_SERVER_URL.to_string())
}

/// Resolves an absolute or root-relative URL returned by the server against its origin.
pub fn resolve_server_url(origin: ServerOrigin<'_>, raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        return trimmed.to_string();
    }
    let origin = origin.0.trim_end_matches('/');
    if trimmed.starts_with('/') {
        format!("{origin}{trimmed}")
    } else if trimmed.is_empty() {
        origin.to_string()
    } else {
        format!("{origin}/{trimmed}")
    }
}

/// Builds the default display URL for an account when the server omits `accountUrl`.
/// Uses `https://<username>.mcpfs.xyz` for the hosted `mcpfs.xyz` origin, and falls
/// back to `<origin>/u/<username>` for local or custom self-hosted origins.
pub fn default_account_url(origin: ServerOrigin<'_>, username: &str) -> String {
    let trimmed = origin.0.trim_end_matches('/');
    if let Ok(parsed) = url::Url::parse(trimmed)
        && matches!(parsed.host_str(), Some("mcpfs.xyz" | "www.mcpfs.xyz"))
    {
        return format!("https://{username}.mcpfs.xyz");
    }
    format!("{trimmed}/u/{username}")
}

/// Builds the web dashboard URL (`/mcp_servers`) for a configured account.
pub fn dashboard_url_for_config(cfg: &CliConfig) -> String {
    let base = cfg
        .account_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(cfg.worker_url.as_str())
        .trim_end_matches('/');
    format!("{base}/mcp_servers")
}

/// Metadata tracking the single persistent `mcpfsd` daemon process.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DaemonRecord {
    pub pid: u32,
    pub port: u16,
    pub mount_point: String,
    pub socket_path: String,
    pub worker_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    pub started_at: String,
    pub log_path: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResourceKind {
    Server,
    Workspace,
}

impl ResourceKind {
    fn as_label(self) -> &'static str {
        match self {
            Self::Server => "server",
            Self::Workspace => "workspace",
        }
    }
}

fn valid_server_name_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$").expect("valid name regex"))
}

fn valid_workspace_name_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^[a-z0-9][a-z0-9._-]{0,31}$").expect("valid workspace name regex")
    })
}

pub fn validate_name(kind: ResourceKind, name: &str) -> Result<()> {
    let valid = match kind {
        ResourceKind::Server => valid_server_name_re().is_match(name),
        ResourceKind::Workspace => valid_workspace_name_re().is_match(name),
    };
    if !valid {
        let label = kind.as_label();
        match kind {
            ResourceKind::Server => bail!(
                "invalid {label} name {name:?}: must start with a letter or digit and use only [A-Za-z0-9._-] (max 63 chars)"
            ),
            ResourceKind::Workspace => bail!(
                "invalid {label} name {name:?}: must start with a lowercase letter or digit and use only [a-z0-9._-] (max 32 chars)"
            ),
        }
    }
    Ok(())
}

pub fn home_dir() -> Result<PathBuf> {
    if let Ok(home) = std::env::var("HOME")
        && !home.is_empty()
    {
        return Ok(PathBuf::from(home));
    }
    bail!("HOME environment variable is not set")
}

pub fn config_root() -> Result<PathBuf> {
    if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME")
        && !xdg.is_empty()
    {
        return Ok(PathBuf::from(xdg).join("mcpfs"));
    }
    Ok(home_dir()?.join(".config").join("mcpfs"))
}

pub fn default_mount_point() -> Result<PathBuf> {
    if let Ok(mp) = std::env::var("MCPFS_MOUNTPOINT") {
        let trimmed = mp.trim();
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed));
        }
    }
    if cfg!(target_os = "macos") {
        Ok(PathBuf::from(DEFAULT_DARWIN_MOUNTPOINT))
    } else {
        Ok(home_dir()?.join(".mcpfs"))
    }
}

pub fn default_socket_path() -> Result<PathBuf> {
    if let Ok(sock) = std::env::var("MCPFS_SOCKET") {
        let trimmed = sock.trim();
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed));
        }
    }
    Ok(config_root()?.join("mcpfsd.sock"))
}

pub fn config_file_path() -> Result<PathBuf> {
    Ok(config_root()?.join("config.json"))
}

pub fn daemon_record_path() -> Result<PathBuf> {
    Ok(config_root()?.join("daemon.json"))
}

pub fn daemon_lock_path() -> Result<PathBuf> {
    Ok(config_root()?.join("daemon.lock"))
}

/// Runtime single-instance lock path derived from the daemon's socket path so
/// production daemons enforce a strict singleton while isolated test daemons
/// using custom `--socket` paths never collide.
pub fn daemon_instance_lock_path(socket_path: &Path) -> PathBuf {
    let stem = socket_path
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("mcpfsd");
    let lock_name = format!("{stem}.instance.lock");
    match socket_path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.join(lock_name),
        _ => PathBuf::from(lock_name),
    }
}

/// Metadata recorded inside the runtime single-instance lock file by the active daemon.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DaemonInstanceHolder {
    pub pid: u32,
    pub mount_point: Option<String>,
}

/// Format an actionable error message instructing the user how to stop an
/// already-running `mcpfs` daemon before starting another one.
pub fn format_daemon_already_running_message(holder: Option<&DaemonInstanceHolder>) -> String {
    match holder {
        Some(h) if h.pid > 0 => {
            let where_info = match h.mount_point.as_deref().filter(|s| !s.is_empty()) {
                Some(mp) => format!("pid {}, mount {mp}", h.pid),
                None => format!("pid {}", h.pid),
            };
            format!(
                "another mcpfs daemon is already running ({where_info}). \
                 Stop it first with `mcpfs stop` (or `mcpfs restart`, or `kill {}`).",
                h.pid
            )
        }
        _ => "another mcpfs daemon is already running. \
              Stop it first with `mcpfs stop` (or `mcpfs restart`)."
            .to_string(),
    }
}

/// Persistent exclusive advisory `flock(2)` guard held for the entire lifetime
/// of a running `mcpfs` daemon so two daemons can never run concurrently against
/// the same socket/worktrees. Released automatically by the OS if the daemon crashes.
#[derive(Debug)]
pub struct DaemonInstanceLock {
    file: File,
}

impl Drop for DaemonInstanceLock {
    fn drop(&mut self) {
        // SAFETY: self.file is a valid open file descriptor for the lifetime of Self.
        unsafe {
            libc::flock(self.file.as_raw_fd(), libc::LOCK_UN);
        }
    }
}

impl DaemonInstanceLock {
    /// Attempt to acquire the singleton runtime lock without blocking.
    ///
    /// Returns `Ok(Ok(lock))` on success, or `Ok(Err(holder))` if another live
    /// daemon already holds the lock.
    pub fn try_acquire_at(
        path: &Path,
        mount_point: &Path,
    ) -> Result<std::result::Result<Self, Option<DaemonInstanceHolder>>> {
        let mut file = open_daemon_lock_file_at(path)?;
        ensure_cloexec(file.as_raw_fd());
        // SAFETY: file.as_raw_fd() is a valid open file descriptor owned by `file`.
        let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if rc == 0 {
            let pid = std::process::id();
            let payload = format!("{pid}\n{}\n", mount_point.display());
            let _ = file.set_len(0);
            let _ = file.seek(SeekFrom::Start(0));
            let _ = file.write_all(payload.as_bytes());
            let _ = file.sync_data();
            return Ok(Ok(Self { file }));
        }
        let err = std::io::Error::last_os_error();
        if err.kind() == std::io::ErrorKind::WouldBlock {
            return Ok(Err(read_daemon_instance_holder_at(path)));
        }
        Err(err).context("acquire daemon single-instance lock")
    }

    /// Non-destructively check whether another daemon currently holds the lock
    /// at `path`. Returns `Some(holder)` if locked by another process, or `None`
    /// if no daemon holds the lock.
    pub fn probe_locked_at(path: &Path) -> Result<Option<Option<DaemonInstanceHolder>>> {
        if !path.exists() {
            return Ok(None);
        }
        let file = open_daemon_lock_file_at(path)?;
        ensure_cloexec(file.as_raw_fd());
        // SAFETY: file.as_raw_fd() is a valid open file descriptor owned by `file`.
        let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if rc == 0 {
            // SAFETY: immediately release the probe lock before dropping.
            unsafe {
                libc::flock(file.as_raw_fd(), libc::LOCK_UN);
            }
            return Ok(None);
        }
        let err = std::io::Error::last_os_error();
        if err.kind() == std::io::ErrorKind::WouldBlock {
            return Ok(Some(read_daemon_instance_holder_at(path)));
        }
        Err(err).context("probe daemon single-instance lock")
    }
}

pub fn read_daemon_instance_holder_at(path: &Path) -> Option<DaemonInstanceHolder> {
    let raw = fs::read_to_string(path).ok()?;
    let mut lines = raw.lines();
    let pid = lines.next()?.trim().parse::<u32>().ok()?;
    if pid == 0 {
        return None;
    }
    let mount_point = lines
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    Some(DaemonInstanceHolder { pid, mount_point })
}

fn ensure_cloexec(fd: std::os::unix::io::RawFd) {
    // SAFETY: `fd` is a valid open file descriptor; setting FD_CLOEXEC ensures
    // child subprocesses (`git`, `mount_nfs`, `umount`) never inherit the lock.
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFD);
        if flags >= 0 {
            libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC);
        }
    }
}

/// Cross-process exclusive advisory `flock(2)` guard serializing `mcpfs start`,
/// `mcpfs stop`, and `mcpfs restart` so concurrent invocations cannot double-mount
/// or clobber a freshly started daemon's socket/PID record.
#[derive(Debug)]
pub struct DaemonLifecycleLock {
    _file: File,
}

impl Drop for DaemonLifecycleLock {
    fn drop(&mut self) {
        // Explicitly unlock before closing so a concurrent fork() in another
        // thread (between fork and exec) cannot keep the flock held after drop.
        // SAFETY: self._file is a valid open file descriptor for the lifetime of Self.
        unsafe {
            libc::flock(self._file.as_raw_fd(), libc::LOCK_UN);
        }
    }
}

impl DaemonLifecycleLock {
    pub fn acquire() -> Result<Self> {
        Self::acquire_at(&daemon_lock_path()?)
    }

    pub fn try_acquire() -> Result<Option<Self>> {
        Self::try_acquire_at(&daemon_lock_path()?)
    }

    pub fn acquire_at(path: &Path) -> Result<Self> {
        let file = open_daemon_lock_file_at(path)?;
        loop {
            // SAFETY: file.as_raw_fd() is a valid open file descriptor owned by `file`.
            let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX) };
            if rc == 0 {
                return Ok(Self { _file: file });
            }
            let err = std::io::Error::last_os_error();
            if err.kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            return Err(err).context("acquire daemon lifecycle lock");
        }
    }

    pub fn try_acquire_at(path: &Path) -> Result<Option<Self>> {
        let file = open_daemon_lock_file_at(path)?;
        // SAFETY: file.as_raw_fd() is a valid open file descriptor owned by `file`.
        let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if rc == 0 {
            return Ok(Some(Self { _file: file }));
        }
        let err = std::io::Error::last_os_error();
        if err.kind() == std::io::ErrorKind::WouldBlock {
            return Ok(None);
        }
        Err(err).context("try_acquire daemon lifecycle lock")
    }
}

fn open_daemon_lock_file_at(path: &Path) -> Result<File> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).with_context(|| format!("create dir {}", parent.display()))?;
        let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
    }
    let file = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .mode(0o600)
        .open(path)
        .with_context(|| format!("open daemon lock {}", path.display()))?;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    Ok(file)
}

pub fn daemon_log_path() -> Result<PathBuf> {
    Ok(config_root()?.join("logs").join("mcpfsd.log"))
}

pub fn servers_cache_dir() -> Result<PathBuf> {
    Ok(config_root()?.join("cache").join("servers.git"))
}

pub fn servers_snapshots_dir() -> Result<PathBuf> {
    Ok(config_root()?.join("cache").join("servers-snapshots"))
}

pub fn worktrees_root_dir() -> Result<PathBuf> {
    Ok(config_root()?.join("worktrees"))
}

pub fn launch_agent_path() -> Result<PathBuf> {
    Ok(home_dir()?
        .join("Library")
        .join("LaunchAgents")
        .join(format!("{LAUNCH_AGENT_LABEL}.plist")))
}

fn write_private_file(path: &Path, bytes: &[u8]) -> Result<()> {
    static TMP_SEQ: AtomicU64 = AtomicU64::new(0);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).with_context(|| format!("create dir {}", parent.display()))?;
        let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
    }
    let file_name = path
        .file_name()
        .map(|n| n.to_string_lossy())
        .unwrap_or_default();
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = path.with_file_name(format!(".{file_name}.tmp.{}.{seq}", std::process::id()));
    let write_res = (|| -> Result<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp_path)
            .with_context(|| format!("create private temp file {}", tmp_path.display()))?;
        file.write_all(bytes)
            .with_context(|| format!("write {}", tmp_path.display()))?;
        file.sync_all()
            .with_context(|| format!("sync {}", tmp_path.display()))?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }
    if let Err(err) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(err).with_context(|| format!("rename into {}", path.display()));
    }
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))
        .with_context(|| format!("chmod 0600 {}", path.display()))?;
    Ok(())
}

pub fn save_config(mut cfg: CliConfig) -> Result<()> {
    cfg.worker_url = cfg.worker_url.trim_end_matches('/').to_string();
    if let Some(url) = cfg.account_url.as_mut() {
        *url = url.trim_end_matches('/').to_string();
    }
    let mut data = serde_json::to_vec_pretty(&cfg)?;
    data.push(b'\n');
    write_private_file(&config_file_path()?, &data)
}

pub fn load_config() -> Result<CliConfig> {
    let path = config_file_path()?;
    let data = match fs::read(&path) {
        Ok(d) => d,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            bail!("not signed in — run `mcpfs setup`")
        }
        Err(e) => return Err(e).with_context(|| format!("read {}", path.display())),
    };
    let mut cfg: CliConfig =
        serde_json::from_slice(&data).with_context(|| format!("corrupt config {}", path.display()))?;
    cfg.worker_url = cfg.worker_url.trim_end_matches('/').to_string();
    if let Some(url) = cfg.account_url.as_mut() {
        *url = url.trim_end_matches('/').to_string();
    }
    Ok(cfg)
}

pub fn remove_config() -> Result<()> {
    let path = config_file_path()?;
    match fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e).with_context(|| format!("remove {}", path.display())),
    }
}

pub fn save_daemon_record(rec: &DaemonRecord) -> Result<()> {
    save_daemon_record_at(&daemon_record_path()?, rec)
}

pub fn save_daemon_record_at(path: &Path, rec: &DaemonRecord) -> Result<()> {
    let mut data = serde_json::to_vec_pretty(rec)?;
    data.push(b'\n');
    write_private_file(path, &data)
}

pub fn load_daemon_record() -> Result<DaemonRecord> {
    load_daemon_record_at(&daemon_record_path()?)
}

pub fn load_daemon_record_at(path: &Path) -> Result<DaemonRecord> {
    let data = fs::read(path).with_context(|| format!("read {}", path.display()))?;
    let rec: DaemonRecord = serde_json::from_slice(&data)?;
    Ok(rec)
}

pub fn remove_daemon_record() {
    if let Ok(path) = daemon_record_path()
        && let Err(e) = fs::remove_file(&path)
        && e.kind() != std::io::ErrorKind::NotFound
    {
        tracing::warn!("failed to remove daemon record {}: {}", path.display(), e);
    }
}

/// Removes `daemon.json` only when its recorded `pid` matches `expected_pid`
/// (or when the file is unreadable/corrupt), preventing an exiting old daemon
/// from clobbering a freshly started replacement daemon's PID record.
pub fn remove_daemon_record_if_pid(expected_pid: u32) -> bool {
    let Ok(path) = daemon_record_path() else {
        return false;
    };
    remove_daemon_record_if_pid_at(&path, expected_pid)
}

pub fn remove_daemon_record_if_pid_at(path: &Path, expected_pid: u32) -> bool {
    match fs::read(path) {
        Ok(data) => match serde_json::from_slice::<DaemonRecord>(&data) {
            Ok(rec) if rec.pid != expected_pid => return false,
            Ok(_) | Err(_) => {}
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return false,
        Err(_) => return false,
    }
    match fs::remove_file(path) {
        Ok(()) => true,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(e) => {
            tracing::warn!("failed to remove daemon record {}: {}", path.display(), e);
            false
        }
    }
}

/// Verifies both that `rec.pid` exists under the current user AND that its command
/// line matches our `mcpfs daemon` process for this mountpoint, preventing recycled
/// PIDs from receiving signals.
pub fn is_daemon_alive(rec: &DaemonRecord) -> bool {
    if rec.pid == 0 {
        return false;
    }
    // SAFETY: signal 0 performs only a kernel existence/permission check without delivering a signal.
    let alive = unsafe { libc::kill(rec.pid as libc::pid_t, 0) == 0 };
    if !alive {
        return false;
    }
    let out = match Command::new("ps")
        .args(["-p", &rec.pid.to_string(), "-o", "command="])
        .output()
    {
        Ok(o) if o.status.success() => o.stdout,
        Ok(_) | Err(_) => return false,
    };
    let cmdline = String::from_utf8_lossy(&out);
    matches_daemon_command(cmdline.trim(), rec)
}

/// Check whether `pid` is currently alive and running an `mcpfs daemon` process.
pub fn is_pid_running_mcpfs_daemon(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    // SAFETY: signal 0 performs only a kernel existence/permission check.
    if unsafe { libc::kill(pid as libc::pid_t, 0) != 0 } {
        return false;
    }
    let out = match Command::new("ps")
        .args(["-p", &pid.to_string(), "-o", "command="])
        .output()
    {
        Ok(o) if o.status.success() => o.stdout,
        Ok(_) | Err(_) => return false,
    };
    let cmdline = String::from_utf8_lossy(&out);
    let Some(parsed) = split_daemon_cmdline(cmdline.trim()) else {
        return false;
    };
    Path::new(parsed.exe_part)
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|name| name == "mcpfs" || name.starts_with("mcpfs-"))
}

struct ParsedDaemonCmdline<'a> {
    exe_part: &'a str,
    args_part: &'a str,
}

fn split_daemon_cmdline(cmdline: &str) -> Option<ParsedDaemonCmdline<'_>> {
    for sub in [" daemon", " _daemon"] {
        if let Some(pos) = cmdline.find(sub) {
            let after = &cmdline[pos + sub.len()..];
            if after.is_empty() || after.starts_with(char::is_whitespace) {
                return Some(ParsedDaemonCmdline {
                    exe_part: cmdline[..pos].trim(),
                    args_part: after,
                });
            }
        }
    }
    None
}

fn matches_mountpoint_flag(args_part: &str, mp: &str) -> bool {
    for prefix in [
        format!(" --mountpoint {mp}"),
        format!(" --mountpoint={mp}"),
        format!(" --mount {mp}"),
        format!(" --mount={mp}"),
    ] {
        let mut rest = args_part;
        while let Some(pos) = rest.find(&prefix) {
            let tail = &rest[pos + prefix.len()..];
            let trimmed_tail = tail.trim_start();
            if tail.is_empty()
                || trimmed_tail.is_empty()
                || (tail.starts_with(char::is_whitespace) && trimmed_tail.starts_with('-'))
            {
                return true;
            }
            rest = &rest[pos + 1..];
        }
    }
    false
}

pub fn matches_daemon_command(cmdline: &str, rec: &DaemonRecord) -> bool {
    let Some(parsed) = split_daemon_cmdline(cmdline) else {
        return false;
    };
    if parsed.exe_part.is_empty()
        || parsed.exe_part.contains(" /")
        || parsed.exe_part.contains(" -")
    {
        return false;
    }
    let bin_name = parsed
        .exe_part
        .rsplit('/')
        .next()
        .unwrap_or(parsed.exe_part);
    if !bin_name.starts_with("mcpfs") {
        return false;
    }
    if !rec.mount_point.is_empty() && !matches_mountpoint_flag(parsed.args_part, &rec.mount_point) {
        return false;
    }
    true
}

pub fn render_launch_agent_plist(exe_path: &Path, mount_point: &Path, log_path: &Path) -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>{exe}</string>
    <string>daemon</string>
    <string>--foreground</string>
    <string>--mountpoint</string>
    <string>{mount}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>/</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>{log}</string>
  <key>StandardErrorPath</key>
  <string>{log}</string>
</dict>
</plist>
"#,
        label = LAUNCH_AGENT_LABEL,
        exe = exe_path.display(),
        mount = mount_point.display(),
        log = log_path.display(),
    )
}

pub fn short_sha(sha: &str) -> &str {
    if sha.len() > 12 { &sha[..12] } else { sha }
}

pub fn short_sha_or_dash(sha: &str) -> &str {
    if sha.is_empty() {
        "(empty)"
    } else {
        short_sha(sha)
    }
}

/// Redacts embedded credentials from URLs (`scheme://user:pass@host` ->
/// `scheme://***@host`) and any raw mcpfs/artifacts/Bearer/Access tokens before
/// logging or formatting errors.
pub fn redact_url_credentials(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(scheme_pos) = rest.find("://") {
        let after_scheme = scheme_pos + 3;
        out.push_str(&rest[..after_scheme]);
        let tail = &rest[after_scheme..];
        let auth_end = tail
            .find(|c: char| {
                matches!(
                    c,
                    '/' | '?' | '#' | ' ' | '\t' | '\r' | '\n' | '\'' | '"' | ')' | '>' | ']'
                )
            })
            .unwrap_or(tail.len());
        let authority = &tail[..auth_end];
        if let Some(at_pos) = authority.rfind('@') {
            out.push_str("***@");
            out.push_str(&authority[at_pos + 1..]);
        } else {
            out.push_str(authority);
        }
        rest = &tail[auth_end..];
    }
    out.push_str(rest);
    redact_token_prefixes(&out)
}

fn redact_token_prefixes(input: &str) -> String {
    let mut out = input.to_string();
    for prefix in ["art_v2_", "mcpfs_dev_"] {
        out = redact_after_marker(&out, prefix, false);
    }
    for header_prefix in [
        "Bearer ",
        "Basic ",
        "bearer ",
        "basic ",
        "Cf-Access-Jwt-Assertion: ",
        "cf-access-jwt-assertion: ",
        "token=",
        "access_token=",
        "claim_token=",
    ] {
        out = redact_after_marker(&out, header_prefix, true);
    }
    out
}

fn redact_after_marker(input: &str, marker: &str, keep_marker: bool) -> String {
    let mut next = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(pos) = rest.find(marker) {
        next.push_str(&rest[..pos]);
        let after_marker = if keep_marker {
            next.push_str(marker);
            &rest[pos + marker.len()..]
        } else {
            &rest[pos..]
        };
        let tok_end = after_marker
            .find(|c: char| {
                c.is_whitespace()
                    || matches!(
                        c,
                        '\'' | '"' | '@' | '/' | '?' | '#' | ')' | '>' | ']' | ',' | ';' | '&'
                    )
            })
            .unwrap_or(after_marker.len());
        if tok_end > 0 {
            next.push_str("[REDACTED]");
        }
        rest = &after_marker[tok_end..];
    }
    next.push_str(rest);
    next
}
