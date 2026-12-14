//! Self-upgrade primitives for `mcpfs upgrade`.
//!
//! Pure version parsing, install-method detection, SHA-256 verification, and
//! atomic binary replacement are isolated here so they can be exercised in
//! deterministic tests without touching the user's real installation.

use std::fmt;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{Context, Result, bail};
use serde::Deserialize;
use subtle::ConstantTimeEq;

pub const DEFAULT_GITHUB_API_BASE: &str = "https://api.github.com";
pub const DEFAULT_RELEASE_DOWNLOAD_BASE: &str =
    "https://github.com/leostera/mcpfs/releases/download";
pub const GITHUB_REPO_SLUG: &str = "leostera/mcpfs";
const MAX_CHECKSUMS_BYTES: u64 = 1024 * 1024; // 1 MiB
const MAX_ARCHIVE_BYTES: u64 = 256 * 1024 * 1024; // 256 MiB

/// Parsed MAJOR.MINOR.PATCH release version.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct SemVer {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
}

impl SemVer {
    pub fn parse(raw: &str) -> Result<Self> {
        let trimmed = raw.trim();
        let without_v = trimmed.strip_prefix('v').unwrap_or(trimmed);
        let mut parts = without_v.split('.');
        let major_str = parts
            .next()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| anyhow::anyhow!("invalid version {raw:?}"))?;
        let minor_str = parts
            .next()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| anyhow::anyhow!("invalid version {raw:?}"))?;
        let patch_str = parts.next().unwrap_or("0");
        if parts.next().is_some() {
            bail!("invalid version {raw:?}: expected MAJOR.MINOR.PATCH");
        }
        let major = major_str
            .parse::<u64>()
            .with_context(|| format!("invalid major version in {raw:?}"))?;
        let minor = minor_str
            .parse::<u64>()
            .with_context(|| format!("invalid minor version in {raw:?}"))?;
        let patch = patch_str
            .parse::<u64>()
            .with_context(|| format!("invalid patch version in {raw:?}"))?;
        Ok(Self {
            major,
            minor,
            patch,
        })
    }

    pub fn tag(&self) -> String {
        format!("v{self}")
    }
}

impl fmt::Display for SemVer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}.{}.{}", self.major, self.minor, self.patch)
    }
}

/// Which npm wrapper package installed this CLI, when installed via npm.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NpmCliPackage {
    McpfsCli,
    ScopedMcpfsCli,
}

impl NpmCliPackage {
    pub fn package_name(self) -> &'static str {
        match self {
            Self::McpfsCli => "mcpfs-cli",
            Self::ScopedMcpfsCli => "@mcpfs/cli",
        }
    }
}

/// Build the `npm` argument vector for globally installing `package@version`.
/// When npm supports `--allow-scripts` (npm 11+ supply-chain policy), explicitly
/// allow the package's own `postinstall` (`install.js`) so the native binary is
/// actually downloaded/updated instead of silently skipped.
pub fn build_npm_install_args(
    package: NpmCliPackage,
    version: SemVer,
    supports_allow_scripts: bool,
) -> Vec<String> {
    let pkg = package.package_name();
    let spec = format!("{pkg}@{version}");
    if supports_allow_scripts {
        vec![
            "install".to_string(),
            "-g".to_string(),
            format!("--allow-scripts={pkg}"),
            spec,
        ]
    } else {
        vec!["install".to_string(), "-g".to_string(), spec]
    }
}

/// Detect whether the installed `npm` CLI supports `--allow-scripts`.
pub fn npm_supports_allow_scripts() -> bool {
    Command::new("npm")
        .args(["install", "--help"])
        .output()
        .map(|out| {
            let stdout = String::from_utf8_lossy(&out.stdout);
            let stderr = String::from_utf8_lossy(&out.stderr);
            stdout.contains("--allow-scripts") || stderr.contains("--allow-scripts")
        })
        .unwrap_or(false)
}

/// Parse `mcpfs 0.12.0` style output from `<exe> --version`.
pub fn parse_installed_cli_version(stdout: &str) -> Option<SemVer> {
    stdout
        .split_whitespace()
        .find_map(|tok| SemVer::parse(tok).ok())
}

/// How the running `mcpfs` binary was installed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InstallMethod {
    NpmGlobal { package: NpmCliPackage },
    Cargo,
    StandaloneBinary { exe_path: PathBuf },
}

pub fn detect_install_method(exe_path: &Path) -> InstallMethod {
    let raw = exe_path.to_string_lossy();
    let normalized = raw.replace('\\', "/");

    if normalized.contains("/node_modules/@mcpfs/cli/") {
        return InstallMethod::NpmGlobal {
            package: NpmCliPackage::ScopedMcpfsCli,
        };
    }
    if normalized.contains("/node_modules/mcpfs-cli/") {
        return InstallMethod::NpmGlobal {
            package: NpmCliPackage::McpfsCli,
        };
    }
    if normalized.contains("/.cargo/bin/") {
        return InstallMethod::Cargo;
    }
    InstallMethod::StandaloneBinary {
        exe_path: exe_path.to_path_buf(),
    }
}

/// Prebuilt release target supported by GitHub Releases.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReleaseTarget {
    MacOsArm64,
    MacOsX86_64,
    LinuxX86_64Musl,
    LinuxArm64Musl,
}

impl ReleaseTarget {
    pub fn triple(self) -> &'static str {
        match self {
            Self::MacOsArm64 => "aarch64-apple-darwin",
            Self::MacOsX86_64 => "x86_64-apple-darwin",
            Self::LinuxX86_64Musl => "x86_64-unknown-linux-musl",
            Self::LinuxArm64Musl => "aarch64-unknown-linux-musl",
        }
    }

    pub fn archive_name(self, version: SemVer) -> String {
        format!("mcpfs-{}-{}.tar.gz", version.tag(), self.triple())
    }
}

pub fn current_release_target() -> Option<ReleaseTarget> {
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        Some(ReleaseTarget::MacOsArm64)
    }
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    {
        Some(ReleaseTarget::MacOsX86_64)
    }
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        Some(ReleaseTarget::LinuxX86_64Musl)
    }
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    {
        Some(ReleaseTarget::LinuxArm64Musl)
    }
    #[cfg(not(any(
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "macos", target_arch = "x86_64"),
        all(target_os = "linux", target_arch = "x86_64"),
        all(target_os = "linux", target_arch = "aarch64"),
    )))]
    {
        None
    }
}

#[derive(Debug, Clone)]
pub struct ReleaseUrls {
    pub archive_url: String,
    pub checksums_url: String,
    pub archive_name: String,
}

pub fn build_release_urls(download_base: &str, version: SemVer, target: ReleaseTarget) -> ReleaseUrls {
    let base = download_base.trim_end_matches('/');
    let tag = version.tag();
    let archive_name = target.archive_name(version);
    ReleaseUrls {
        archive_url: format!("{base}/{tag}/{archive_name}"),
        checksums_url: format!("{base}/{tag}/SHA256SUMS"),
        archive_name,
    }
}

#[derive(Debug, Deserialize)]
struct GithubLatestRelease {
    tag_name: String,
}

pub async fn fetch_latest_release_version(
    client: &reqwest::Client,
    api_base: &str,
) -> Result<SemVer> {
    let base = api_base.trim_end_matches('/');
    let url = format!("{base}/repos/{GITHUB_REPO_SLUG}/releases/latest");
    let resp = client
        .get(&url)
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", format!("mcpfs/{}", env!("CARGO_PKG_VERSION")))
        .send()
        .await
        .with_context(|| format!("fetch latest release from {url}"))?;
    let status = resp.status();
    if !status.is_success() {
        bail!("failed to check latest release (HTTP {status})");
    }
    let body: GithubLatestRelease = resp
        .json()
        .await
        .context("parse latest release response")?;
    SemVer::parse(&body.tag_name)
}

/// Parsed `SHA256SUMS` release manifest.
#[derive(Debug, Clone)]
pub struct Sha256Manifest {
    raw: String,
}

impl Sha256Manifest {
    pub fn new(raw: impl Into<String>) -> Self {
        Self { raw: raw.into() }
    }

    /// Look up the expected 64-char lowercase hex SHA-256 for `asset_name`.
    pub fn lookup(&self, asset_name: &str) -> Option<String> {
        for line in self.raw.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') {
                continue;
            }
            let mut parts = trimmed.split_whitespace();
            let hash = parts.next()?;
            let file = parts.next()?;
            let normalized = file
                .trim_start_matches('*')
                .strip_prefix("./")
                .unwrap_or_else(|| file.trim_start_matches('*'));
            if normalized == asset_name
                && hash.len() == 64
                && hash.bytes().all(|b| b.is_ascii_hexdigit())
            {
                return Some(hash.to_ascii_lowercase());
            }
        }
        None
    }
}

/// Compute lowercase hex SHA-256 of `path` using the platform's standard tool.
pub fn compute_file_sha256(path: &Path) -> Result<String> {
    let output = if cfg!(target_os = "macos") {
        Command::new("shasum")
            .args(["-a", "256"])
            .arg(path)
            .output()
            .context("run shasum -a 256")?
    } else {
        Command::new("sha256sum")
            .arg(path)
            .output()
            .context("run sha256sum")?
    };
    if !output.status.success() {
        bail!(
            "checksum tool failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let hex = stdout
        .split_whitespace()
        .next()
        .ok_or_else(|| anyhow::anyhow!("unexpected checksum output"))?
        .to_ascii_lowercase();
    if hex.len() != 64 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        bail!("unexpected SHA-256 digest {hex:?}");
    }
    Ok(hex)
}

pub fn verify_file_sha256(path: &Path, expected_hex: &str) -> Result<()> {
    let actual = compute_file_sha256(path)?;
    let expected = expected_hex.trim().to_ascii_lowercase();
    if expected.len() != 64 || !bool::from(actual.as_bytes().ct_eq(expected.as_bytes())) {
        bail!(
            "SHA-256 mismatch for {}: expected {expected}, got {actual}",
            path.display()
        );
    }
    Ok(())
}

fn random_hex_nonce() -> Result<String> {
    let mut nonce = [0u8; 8];
    getrandom::fill(&mut nonce)
        .map_err(|err| anyhow::anyhow!("generate random staging suffix: {err}"))?;
    let mut suffix = String::with_capacity(16);
    for b in nonce {
        suffix.push_str(&format!("{b:02x}"));
    }
    Ok(suffix)
}

/// Stage `new_binary` next to `dest` with `0o755` permissions, fsync it, and
/// atomically rename it into place so interrupted upgrades or sudden power loss
/// never leave a partial or zero-byte binary.
pub fn atomic_replace_binary(new_binary: &Path, dest: &Path) -> Result<()> {
    let src_meta = fs::symlink_metadata(new_binary)
        .with_context(|| format!("inspect candidate binary {}", new_binary.display()))?;
    if !src_meta.file_type().is_file() {
        bail!(
            "candidate binary {} is not a regular file",
            new_binary.display()
        );
    }
    if src_meta.len() == 0 {
        bail!("candidate binary {} is empty", new_binary.display());
    }

    let parent = dest
        .parent()
        .ok_or_else(|| anyhow::anyhow!("destination has no parent directory: {}", dest.display()))?;
    let file_name = dest
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("mcpfs");
    let pid = std::process::id();
    let nonce = random_hex_nonce()?;
    let staged = parent.join(format!(".{file_name}.upgrade-{pid}-{nonce}.tmp"));

    let copy_result = (|| -> Result<()> {
        fs::copy(new_binary, &staged).with_context(|| {
            format!(
                "stage upgraded binary at {} (check write permissions on {})",
                staged.display(),
                parent.display()
            )
        })?;
        fs::set_permissions(&staged, fs::Permissions::from_mode(0o755))
            .with_context(|| format!("chmod 0755 {}", staged.display()))?;
        fs::File::open(&staged)
            .and_then(|f| f.sync_all())
            .with_context(|| format!("fsync {}", staged.display()))?;
        fs::rename(&staged, dest).with_context(|| {
            format!(
                "replace {} with upgraded binary",
                dest.display()
            )
        })?;
        Ok(())
    })();

    if copy_result.is_err() {
        let _ = fs::remove_file(&staged);
    }
    copy_result
}

#[derive(Debug)]
pub struct BinaryUpgradeRequest<'a> {
    pub client: &'a reqwest::Client,
    pub download_base: &'a str,
    pub version: SemVer,
    pub target: ReleaseTarget,
    pub dest_exe: &'a Path,
}

async fn download_bytes(
    client: &reqwest::Client,
    url: &str,
    max_bytes: u64,
) -> Result<Vec<u8>> {
    let mut resp = client
        .get(url)
        .header("User-Agent", format!("mcpfs/{}", env!("CARGO_PKG_VERSION")))
        .send()
        .await
        .with_context(|| format!("download {url}"))?;
    let status = resp.status();
    if !status.is_success() {
        bail!("download {url} failed with HTTP {status}");
    }
    if let Some(len) = resp.content_length()
        && len > max_bytes
    {
        bail!("download {url} exceeded size limit ({len} > {max_bytes} bytes)");
    }
    let mut out = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .with_context(|| format!("read response body from {url}"))?
    {
        if (out.len() as u64).saturating_add(chunk.len() as u64) > max_bytes {
            bail!("download {url} exceeded size limit ({max_bytes} bytes)");
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

fn create_staging_dir() -> Result<PathBuf> {
    let suffix = random_hex_nonce()?;
    let dir = std::env::temp_dir().join(format!("mcpfs-upgrade-{suffix}"));
    fs::create_dir_all(&dir)
        .with_context(|| format!("create staging directory {}", dir.display()))?;
    Ok(dir)
}

pub async fn download_and_install_release_binary(req: &BinaryUpgradeRequest<'_>) -> Result<()> {
    let urls = build_release_urls(req.download_base, req.version, req.target);
    let checksums_bytes =
        download_bytes(req.client, &urls.checksums_url, MAX_CHECKSUMS_BYTES).await?;
    let checksums_text = String::from_utf8(checksums_bytes)
        .context("decode SHA256SUMS as UTF-8")?;
    let manifest = Sha256Manifest::new(checksums_text);
    let expected_sha = manifest
        .lookup(&urls.archive_name)
        .ok_or_else(|| anyhow::anyhow!("{} not found in SHA256SUMS", urls.archive_name))?;

    let archive_bytes = download_bytes(req.client, &urls.archive_url, MAX_ARCHIVE_BYTES).await?;
    let staging = create_staging_dir()?;
    let install_result = (|| -> Result<()> {
        let archive_path = staging.join(&urls.archive_name);
        fs::write(&archive_path, &archive_bytes)
            .with_context(|| format!("write {}", archive_path.display()))?;
        verify_file_sha256(&archive_path, &expected_sha)?;

        let extract_dir = staging.join("extracted");
        fs::create_dir_all(&extract_dir)
            .with_context(|| format!("create {}", extract_dir.display()))?;
        let status = Command::new("tar")
            .args(["-xzf"])
            .arg(&archive_path)
            .arg("-C")
            .arg(&extract_dir)
            .status()
            .context("extract release archive with tar")?;
        if !status.success() {
            bail!("tar failed to extract {}", archive_path.display());
        }

        let extracted_bin = extract_dir.join("mcpfs");
        let meta = fs::symlink_metadata(&extracted_bin).with_context(|| {
            "release archive did not contain expected mcpfs binary"
        })?;
        if !meta.file_type().is_file() {
            bail!("release archive mcpfs entry is not a regular file (symlink or directory rejected)");
        }
        if meta.len() == 0 {
            bail!("release archive mcpfs binary is empty");
        }
        atomic_replace_binary(&extracted_bin, req.dest_exe)?;
        Ok(())
    })();

    let _ = fs::remove_dir_all(&staging);
    install_result
}
