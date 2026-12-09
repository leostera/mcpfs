use std::io::{self, IsTerminal, Write};
use std::path::PathBuf;

use anyhow::{Context, Result, bail};
use clap::Args;

use mcpfs::client::ApiClient;
use mcpfs::config::{
    config_root, default_mount_point, home_dir, is_daemon_alive, launch_agent_path, load_config,
    load_daemon_record,
};
use mcpfs::daemon::unmount_volume;
use mcpfs::keychain::{default_token_store, token_account_for_config};
use mcpfs::ui::CliUi;
use mcpfs::uninstall::{
    UninstallOptions, UninstallTargets, detect_binary_uninstall_hint, remove_local_artifacts,
};

use crate::cli_daemon::{stop_running_daemon_quiet, uninstall_launch_agent};

#[derive(Args, Debug, Clone)]
pub(crate) struct UninstallArgs {
    /// Skip interactive confirmation prompt
    #[arg(short = 'y', long)]
    pub yes: bool,
    /// Keep installed agent skill files (SKILL.md)
    #[arg(long)]
    pub keep_skills: bool,
    /// Also revoke all other signed-in devices on this account
    #[arg(long)]
    pub all: bool,
}

fn confirm_uninstall(ui: CliUi, keep_skills: bool) -> Result<bool> {
    let prompt = if keep_skills {
        "Unmount mcpfs and remove local service, config, cache, and credentials?"
    } else {
        "Unmount mcpfs and remove local service, config, cache, credentials, and agent skills?"
    };

    if !io::stdin().is_terminal() || !io::stderr().is_terminal() {
        bail!(
            "Refusing to uninstall without confirmation in non-interactive mode. Pass --yes to proceed."
        );
    }

    if ui.is_rich() {
        let confirmed = cliclack::confirm(prompt)
            .initial_value(false)
            .interact()
            .context("confirm uninstall")?;
        return Ok(confirmed);
    }

    eprint!("{prompt} [y/N] ");
    io::stderr().flush().ok();
    let mut line = String::new();
    io::stdin()
        .read_line(&mut line)
        .context("read confirmation")?;
    let trimmed = line.trim().to_ascii_lowercase();
    Ok(trimmed == "y" || trimmed == "yes")
}

async fn stop_service_and_revoke(
    ui: CliUi,
    cfg: Option<&mcpfs::config::CliConfig>,
    mount_point: Option<&PathBuf>,
    revoke_all: bool,
) -> bool {
    let mut stopped_service = false;
    if let Ok(rec) = load_daemon_record() {
        let was_alive = is_daemon_alive(&rec);
        let _ = stop_running_daemon_quiet(&rec).await;
        stopped_service = was_alive;
    } else if let Some(mp) = mount_point {
        unmount_volume(mp);
    }
    if stopped_service {
        ui.success("Stopped background service and unmounted folder");
    }

    if let Some(cfg) = cfg {
        let store = default_token_store();
        if let Ok(client) = ApiClient::from_config(cfg, store.clone()) {
            if revoke_all {
                let _ = client.revoke_all_sessions().await;
            } else if let Some(dev_id) = &cfg.device_id {
                let _ = client.revoke_session(dev_id).await;
            }
        }
        if let Err(err) = store.delete(&token_account_for_config(Some(cfg))) {
            ui.warning(&format!("Could not clear saved credentials: {err}"));
        } else {
            ui.success("Revoked session and cleared saved credentials");
        }
    }
    stopped_service
}

fn report_cleanup_results(
    ui: CliUi,
    home: &std::path::Path,
    unloaded_agent: bool,
    stopped_service: bool,
    had_config: bool,
    report: &mcpfs::uninstall::UninstallCleanupReport,
) {
    if unloaded_agent || report.removed_launch_agent {
        ui.success("Removed auto-start background service");
    }
    if report.removed_config_dir {
        ui.success("Removed local config, cache, worktrees, and logs (~/.config/mcpfs)");
    }
    if !report.removed_skill_dirs.is_empty() {
        let display_paths: Vec<String> = report
            .removed_skill_dirs
            .iter()
            .map(|p| match p.strip_prefix(home) {
                Ok(rel) => format!("~/{}", rel.display()),
                Err(_) => p.display().to_string(),
            })
            .collect();
        ui.success_list("Removed agent skills", &display_paths);
    }
    if report.removed_mount_point {
        ui.success("Removed mount directory");
    } else if let Some(mp) = &report.mount_point_needs_manual_removal {
        ui.info(&format!(
            "To remove the empty mount directory: sudo rmdir {}",
            mp.display()
        ));
    }

    if !stopped_service && !had_config && !unloaded_agent && !report.removed_anything() {
        ui.info("No local mcpfs files or running service found.");
    }

    if let Ok(exe) = std::env::current_exe() {
        let hint = detect_binary_uninstall_hint(&exe);
        ui.step(&format!(
            "To also remove the CLI binary, run:\n  {}",
            hint.command()
        ));
    }
}

pub(crate) async fn cmd_uninstall(args: UninstallArgs) -> Result<()> {
    let ui = CliUi::detect();
    ui.intro("mcpfs uninstall");

    if !args.yes && !confirm_uninstall(ui, args.keep_skills)? {
        ui.outro_cancel("Uninstall cancelled.");
        return Ok(());
    }

    let cfg = load_config().ok();
    let mount_point = cfg
        .as_ref()
        .and_then(|c| c.mount_point.as_deref().map(PathBuf::from))
        .or_else(|| default_mount_point().ok());

    // 1. Unload LaunchAgent first so macOS does not respawn the service when stopped.
    let unloaded_agent = match uninstall_launch_agent() {
        Ok(removed) => removed,
        Err(err) => {
            ui.warning(&format!("Could not unload auto-start service: {err:#}"));
            false
        }
    };

    // 2. Stop running service, unmount, revoke session, and clear credentials.
    let stopped_service =
        stop_service_and_revoke(ui, cfg.as_ref(), mount_point.as_ref(), args.all).await;

    // 3. Remove local config, cache, worktrees, logs, plist, skills, and empty mount dir.
    let home = home_dir()?;
    let plist_target = if cfg!(target_os = "macos") {
        launch_agent_path().ok()
    } else {
        None
    };
    let targets = UninstallTargets::from_paths(&home, config_root()?, plist_target, mount_point);
    let report = remove_local_artifacts(
        &targets,
        &UninstallOptions {
            keep_skills: args.keep_skills,
        },
    )?;

    report_cleanup_results(
        ui,
        &home,
        unloaded_agent,
        stopped_service,
        cfg.is_some(),
        &report,
    );
    ui.outro("mcpfs uninstalled");
    Ok(())
}
