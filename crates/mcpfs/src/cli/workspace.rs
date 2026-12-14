use std::fs;
use std::path::PathBuf;

use anyhow::{Result, bail};
use console::style;

use super::WorkspaceAction;
use super::daemon::{DaemonRefreshOutcome, notify_daemon_refresh};
use mcpfs::client::{ApiClient, WorkspaceProvisioner};
use mcpfs::config::{
    MountMode, ResourceKind, default_mount_point, default_socket_path, load_config, validate_name,
};
use mcpfs::keychain::default_token_store;
use mcpfs::manual::inspect_local_worktrees;
use mcpfs::socket::SocketClient;

pub(crate) async fn cmd_workspace(action: WorkspaceAction) -> Result<()> {
    match action {
        WorkspaceAction::Ls => {
            let cfg = load_config()?;
            let client = ApiClient::from_config(&cfg, default_token_store())?;
            let res = client.list_workspaces().await?;
            if res.workspaces.is_empty() {
                println!(
                    "No workspaces yet. Create one with `mcpfs workspace create <name>`."
                );
                return Ok(());
            }
            let mount_base = cfg
                .mount_point
                .as_deref()
                .map(PathBuf::from)
                .unwrap_or_else(|| {
                    default_mount_point().unwrap_or_else(|_| PathBuf::from("/Users/Shared/mcpfs"))
                });
            for ws in &res.workspaces {
                let ws_dir = mount_base.join("workspace").join(&ws.name);
                let worktrees = inspect_local_worktrees(&ws_dir).await;
                if worktrees.is_empty() {
                    println!("{:<18} {}", style(&ws.name).bold(), ws_dir.display());
                } else {
                    let branches: Vec<String> = worktrees
                        .iter()
                        .map(|wt| {
                            let mut tags = Vec::new();
                            if !wt.head_short.is_empty() {
                                tags.push(wt.head_short.clone());
                            }
                            if wt.dirty {
                                tags.push("dirty".to_string());
                            }
                            if wt.unpushed_commits > 0 {
                                tags.push(format!("{} unpushed", wt.unpushed_commits));
                            }
                            if tags.is_empty() {
                                wt.branch.clone()
                            } else {
                                format!("{} ({})", wt.branch, tags.join(", "))
                            }
                        })
                        .collect();
                    println!(
                        "{:<18} {}  {}",
                        style(&ws.name).bold(),
                        ws_dir.display(),
                        style(branches.join("  ")).dim()
                    );
                }
            }
            Ok(())
        }
        WorkspaceAction::Create { name } => {
            validate_name(ResourceKind::Workspace, &name)?;
            if let Ok(sock_path) = default_socket_path()
                && let Ok(ws) = SocketClient::new(sock_path).ensure_workspace(&name).await
            {
                println!("✓ Workspace ready: {}", ws.dir);
                return Ok(());
            }
            let cfg = load_config()?;
            let client = ApiClient::from_config(&cfg, default_token_store())?;
            let ws = client.create_workspace(&name).await?;
            if cfg.mode == MountMode::Manual {
                let mount_base = cfg
                    .mount_point
                    .as_deref()
                    .map(PathBuf::from)
                    .unwrap_or_else(|| {
                        default_mount_point()
                            .unwrap_or_else(|_| PathBuf::from("/Users/Shared/mcpfs"))
                    });
                let repo = mcpfs::workspace::GitWorkspace::open(mcpfs::workspace::GitWorkspaceSpec {
                    name: ws.name.clone(),
                    remote: ws.remote.clone(),
                    token: ws.token.clone(),
                    expires_at: ws.expires_at.clone(),
                    default_branch: "main".to_string(),
                    container_dir: mount_base.join("workspace").join(&ws.name),
                    mcpfs_bin: None,
                })
                .await?;
                println!("✓ Workspace ready: {}", repo.main_dir().display());
                return Ok(());
            }
            println!("✓ Created workspace {}", ws.name);
            Ok(())
        }
        WorkspaceAction::Rm { name, force } => {
            validate_name(ResourceKind::Workspace, &name)?;
            let cfg = load_config()?;
            let mount_base = cfg
                .mount_point
                .as_deref()
                .map(PathBuf::from)
                .unwrap_or_else(|| {
                    default_mount_point().unwrap_or_else(|_| PathBuf::from("/Users/Shared/mcpfs"))
                });
            let ws_dir = mount_base.join("workspace").join(&name);
            if !force {
                let worktrees = inspect_local_worktrees(&ws_dir).await;
                let unsafe_branches: Vec<String> = worktrees
                    .iter()
                    .filter(|wt| wt.dirty || wt.unpushed_commits > 0)
                    .map(|wt| {
                        let mut reasons = Vec::new();
                        if wt.dirty {
                            reasons.push("uncommitted changes".to_string());
                        }
                        if wt.unpushed_commits > 0 {
                            reasons.push(format!("{} unpushed commit(s)", wt.unpushed_commits));
                        }
                        format!("{} ({})", wt.branch, reasons.join(", "))
                    })
                    .collect();
                if !unsafe_branches.is_empty() {
                    bail!(
                        "refusing to remove workspace {name:?} with unsaved local work in: {}. Push or commit first, or pass --force.",
                        unsafe_branches.join("; ")
                    );
                }
            }
            let client = ApiClient::from_config(&cfg, default_token_store())?;
            client.delete_workspace(&name).await?;
            match notify_daemon_refresh().await {
                DaemonRefreshOutcome::Refreshed(_) => {}
                DaemonRefreshOutcome::NotRunning => {
                    if ws_dir.exists() {
                        let _ = fs::remove_dir_all(&ws_dir);
                    }
                }
                DaemonRefreshOutcome::Failed(err) => {
                    eprintln!("warning: local mount refresh failed: {err:#}");
                }
            }
            println!("✓ Removed workspace {name}");
            Ok(())
        }
        WorkspaceAction::Sync => match notify_daemon_refresh().await {
            DaemonRefreshOutcome::Refreshed(mp) => {
                println!("✓ Synced workspaces and fetched remote refs for {mp}");
                Ok(())
            }
            DaemonRefreshOutcome::NotRunning => {
                bail!("mcpfs daemon is not running — start it with `mcpfs start` first");
            }
            DaemonRefreshOutcome::Failed(err) => Err(err),
        },
    }
}


