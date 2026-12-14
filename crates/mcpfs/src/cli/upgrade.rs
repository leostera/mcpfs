use std::path::Path;
use std::process::Command;

use anyhow::{Context, Result, bail};
use clap::Args;

use std::path::PathBuf;

use mcpfs::config::{default_socket_path, is_daemon_alive, load_daemon_record};
use mcpfs::socket::SocketClient;
use mcpfs::ui::CliUi;
use mcpfs::upgrade::{
    BinaryUpgradeRequest, DEFAULT_GITHUB_API_BASE, DEFAULT_RELEASE_DOWNLOAD_BASE, InstallMethod,
    NpmCliPackage, SemVer, build_npm_install_args, current_release_target, detect_install_method,
    download_and_install_release_binary, fetch_latest_release_version, npm_supports_allow_scripts,
    parse_installed_cli_version,
};

#[derive(Args, Debug, Clone)]
pub(crate) struct UpgradeArgs {
    /// Only check whether a newer release is available
    #[arg(long)]
    pub check: bool,
    /// Install a specific release version (e.g. 0.10.0)
    #[arg(long)]
    pub version: Option<String>,
    /// Reinstall even if already on the target version
    #[arg(long)]
    pub force: bool,
    /// Do not restart the background service after upgrading
    #[arg(long)]
    pub no_restart: bool,
}

fn api_base_url() -> String {
    std::env::var("MCPFS_UPGRADE_API_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_GITHUB_API_BASE.to_string())
}

fn download_base_url() -> String {
    std::env::var("MCPFS_UPGRADE_DOWNLOAD_BASE")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_RELEASE_DOWNLOAD_BASE.to_string())
}

fn upgrade_via_npm(package: NpmCliPackage, version: SemVer, exe_path: &Path) -> Result<()> {
    let supports_allow = npm_supports_allow_scripts();
    let args = build_npm_install_args(package, version, supports_allow);
    let rendered = format!("npm {}", args.join(" "));
    let status = Command::new("npm")
        .args(&args)
        .status()
        .with_context(|| format!("run {rendered}"))?;
    if !status.success() {
        bail!("{rendered} failed");
    }
    // Verify the postinstall script actually updated the native binary rather than
    // being silently skipped by npm's allowScripts / ignore-scripts policy.
    if let Ok(out) = Command::new(exe_path).arg("--version").output()
        && out.status.success()
        && let Some(installed) = parse_installed_cli_version(&String::from_utf8_lossy(&out.stdout))
        && installed != version
    {
        let pkg = package.package_name();
        bail!(
            "npm finished, but {} is still v{installed} (expected v{version}); npm likely skipped postinstall. Run: npm install -g --allow-scripts={pkg} {pkg}@{version}",
            exe_path.display()
        );
    }
    Ok(())
}

fn upgrade_via_cargo(version: SemVer) -> Result<()> {
    let ver = version.to_string();
    let status = Command::new("cargo")
        .args(["install", "mcpfs", "--version", &ver, "--locked"])
        .status()
        .with_context(|| format!("run cargo install mcpfs --version {ver} --locked"))?;
    if !status.success() {
        bail!("cargo install mcpfs --version {ver} --locked failed");
    }
    Ok(())
}

async fn running_daemon_outdated_version() -> Option<Option<String>> {
    let sock_path = match load_daemon_record() {
        Ok(record) if is_daemon_alive(&record) => {
            if record.socket_path.is_empty() {
                default_socket_path().ok()?
            } else {
                PathBuf::from(record.socket_path)
            }
        }
        _ => {
            let p = default_socket_path().ok()?;
            if !p.exists() {
                return None;
            }
            p
        }
    };
    let st = SocketClient::new(sock_path).status().await.ok()?;
    if st.version.as_deref() == Some(env!("CARGO_PKG_VERSION")) {
        None
    } else {
        Some(st.version)
    }
}

fn restart_running_service(ui: CliUi, exe_path: &Path, step_label: &str) {
    let Ok(record) = load_daemon_record() else {
        return;
    };
    if !is_daemon_alive(&record) {
        return;
    }
    ui.step(step_label);
    match Command::new(exe_path).args(["daemon", "restart"]).status() {
        Ok(status) if status.success() => {
            ui.success("Background service restarted.");
        }
        Ok(status) => {
            ui.warning(&format!(
                "Upgrade succeeded, but restarting the service exited with {status}. Run `mcpfs daemon restart`."
            ));
        }
        Err(err) => {
            ui.warning(&format!(
                "Upgrade succeeded, but restarting the service failed ({err}). Run `mcpfs daemon restart`."
            ));
        }
    }
}

pub(crate) async fn cmd_upgrade(args: UpgradeArgs) -> Result<()> {
    let ui = CliUi::detect();
    let current = SemVer::parse(env!("CARGO_PKG_VERSION"))?;
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(60))
        .build()
        .context("build HTTP client")?;

    let target_version = match &args.version {
        Some(raw) => SemVer::parse(raw)?,
        None => {
            ui.step("Checking for latest mcpfs release...");
            fetch_latest_release_version(&client, &api_base_url()).await?
        }
    };

    if args.check {
        if target_version > current {
            ui.info(&format!(
                "Update available: mcpfs v{current} -> v{target_version} (run `mcpfs upgrade`)"
            ));
        } else {
            ui.success(&format!("mcpfs v{current} is up to date."));
            if let Some(running) = running_daemon_outdated_version().await {
                let running_label = running
                    .as_deref()
                    .map(|v| format!("v{v}"))
                    .unwrap_or_else(|| "an older version".to_string());
                ui.warning(&format!(
                    "Background service is still running {running_label}. Run `mcpfs daemon restart`."
                ));
            }
        }
        return Ok(());
    }

    if target_version <= current && !args.force {
        ui.success(&format!("mcpfs v{current} is already up to date."));
        if !args.no_restart
            && let Some(running) = running_daemon_outdated_version().await
        {
            let raw_exe = std::env::current_exe().context("locate current mcpfs executable")?;
            let exe_path = raw_exe.canonicalize().unwrap_or(raw_exe);
            let label = running
                .as_deref()
                .map(|v| format!("Background service is running v{v}; restarting to v{current}..."))
                .unwrap_or_else(|| {
                    format!("Background service is running an older version; restarting to v{current}...")
                });
            restart_running_service(ui, &exe_path, &label);
        }
        return Ok(());
    }

    let raw_exe = std::env::current_exe().context("locate current mcpfs executable")?;
    let exe_path = raw_exe.canonicalize().unwrap_or(raw_exe);
    let method = detect_install_method(&exe_path);

    match method {
        InstallMethod::NpmGlobal { package } => {
            ui.step(&format!(
                "Upgrading {} to v{target_version} via npm...",
                package.package_name()
            ));
            upgrade_via_npm(package, target_version, &exe_path)?;
        }
        InstallMethod::Cargo => {
            ui.step(&format!(
                "Upgrading mcpfs to v{target_version} via cargo..."
            ));
            upgrade_via_cargo(target_version)?;
        }
        InstallMethod::StandaloneBinary { exe_path: dest } => {
            let release_target = current_release_target().ok_or_else(|| {
                anyhow::anyhow!(
                    "no prebuilt release binary for this platform; upgrade with `cargo install mcpfs --locked` or `npm install -g mcpfs-cli`"
                )
            })?;
            ui.step(&format!(
                "Downloading mcpfs v{target_version} ({})...",
                release_target.triple()
            ));
            let base = download_base_url();
            let req = BinaryUpgradeRequest {
                client: &client,
                download_base: &base,
                version: target_version,
                target: release_target,
                dest_exe: &dest,
            };
            download_and_install_release_binary(&req).await?;
        }
    }

    ui.success(&format!("Upgraded mcpfs: v{current} -> v{target_version}"));
    if !args.no_restart {
        restart_running_service(ui, &exe_path, "Restarting background service...");
    }
    Ok(())
}
