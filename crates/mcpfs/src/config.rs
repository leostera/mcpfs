use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicU64, Ordering};

use anyhow::{Context, Result, bail};
use regex::Regex;
use serde::{Deserialize, Serialize};

pub const KEYCHAIN_SERVICE: &str = "dev.leostera.mcpfs";
pub const LAUNCH_AGENT_LABEL: &str = "dev.leostera.mcpfsd";
pub const DEFAULT_DARWIN_MOUNTPOINT: &str = "/Volumes/mcpfs";
pub const DEFAULT_SERVER_URL: &str = "https://mcpfs.xyz";

/// Non-secret CLI configuration stored at `~/.config/mcpfs/config.json` (mode 0600).
/// Device credentials are NEVER written here; they live exclusively in `TokenStore`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CliConfig {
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
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ServerOrigin<'a>(pub &'a str);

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

fn valid_name_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$").expect("valid name regex"))
}

pub fn validate_name(kind: ResourceKind, name: &str) -> Result<()> {
    if !valid_name_re().is_match(name) {
        let label = kind.as_label();
        bail!(
            "invalid {label} name {name:?}: must start with a letter or digit and use only [A-Za-z0-9._-] (max 63 chars)"
        );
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
        Ok(home_dir()?.join("mcpfs"))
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

pub fn daemon_log_path() -> Result<PathBuf> {
    Ok(config_root()?.join("logs").join("mcpfsd.log"))
}

pub fn servers_cache_dir() -> Result<PathBuf> {
    Ok(config_root()?.join("cache").join("servers.git"))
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
    let mut data = serde_json::to_vec_pretty(rec)?;
    data.push(b'\n');
    write_private_file(&daemon_record_path()?, &data)
}

pub fn load_daemon_record() -> Result<DaemonRecord> {
    let path = daemon_record_path()?;
    let data = fs::read(&path).with_context(|| format!("read {}", path.display()))?;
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
    match fs::read(&path) {
        Ok(data) => match serde_json::from_slice::<DaemonRecord>(&data) {
            Ok(rec) if rec.pid != expected_pid => return false,
            Ok(_) | Err(_) => {}
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return false,
        Err(_) => return false,
    }
    match fs::remove_file(&path) {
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

pub fn matches_daemon_command(cmdline: &str, rec: &DaemonRecord) -> bool {
    let tokens: Vec<&str> = cmdline.split_whitespace().collect();
    let has_mcpfs = tokens
        .first()
        .map(|bin| bin.contains("mcpfs"))
        .unwrap_or(false);
    let has_daemon = tokens.iter().any(|&tok| tok == "daemon" || tok == "_daemon");
    if !has_mcpfs || !has_daemon {
        return false;
    }
    if !rec.mount_point.is_empty() {
        let mp = rec.mount_point.as_str();
        let exact_match = tokens.iter().any(|&tok| {
            tok == mp
                || tok.strip_prefix("--mountpoint=") == Some(mp)
                || tok.strip_prefix("--mount=") == Some(mp)
        });
        if !exact_match {
            return false;
        }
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
