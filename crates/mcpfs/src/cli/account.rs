use std::path::PathBuf;

use anyhow::{Context, Result, bail};
use console::style;
use url::Url;

use super::daemon::{
    cmd_daemon_restart, ensure_daemon_running, stop_running_daemon_quiet, uninstall_launch_agent,
};
use super::{default_device_name, validate_server_url, which_in_path};
use mcpfs::client::{
    ApiClient, LoginAuth, fetch_cloudflared_access_token, run_cloudflared_login,
};
use mcpfs::config::{
    CliConfig, MountMode, default_mount_point, is_daemon_alive, load_config, load_daemon_record,
    remove_config, save_config,
};
use mcpfs::keychain::{SecretToken, default_token_store, token_account_for_config};

pub(crate) async fn cmd_login(
    raw_url: &str,
    use_access: bool,
    admin_token: Option<String>,
    device_name: Option<String>,
    mountpoint: Option<PathBuf>,
    no_mount: bool,
) -> Result<()> {
    let trimmed = validate_server_url(raw_url)?;
    let parsed = Url::parse(&trimmed)?;

    let is_local = matches!(parsed.host_str(), Some("127.0.0.1" | "localhost"));
    let auth = if use_access {
        LoginAuth::Access
    } else if let Some(tok) = admin_token.filter(|s| !s.is_empty()) {
        LoginAuth::AdminToken(tok)
    } else if !is_local && which_in_path("cloudflared") {
        LoginAuth::Access
    } else {
        LoginAuth::Local
    };

    if matches!(auth, LoginAuth::Access) && fetch_cloudflared_access_token(&trimmed).is_err() {
        println!("Opening browser sign-in for {trimmed}...");
        run_cloudflared_login(&trimmed)?;
    }

    let dev_name = default_device_name(device_name);

    let client = ApiClient::new(&trimmed, "", None)?;
    let res = client.login(&dev_name, &auth).await?;
    if res.token.is_empty() {
        bail!("sign-in response was missing credentials");
    }

    let server_url = if res.api_url.is_empty() {
        trimmed
    } else {
        res.api_url.trim_end_matches('/').to_string()
    };
    let target_mount = match mountpoint {
        Some(p) => p,
        None => default_mount_point()?,
    };

    let existing_mode = load_config().ok().map(|c| c.mode).unwrap_or_default();
    let cfg = CliConfig {
        worker_url: server_url,
        account_url: None,
        user_id: Some(res.user_id.clone()),
        device_id: Some(res.device_id.clone()),
        device_name: Some(res.device_name.clone()),
        mount_point: Some(target_mount.to_string_lossy().to_string()),
        mode: existing_mode,
    };

    let store = default_token_store();
    store
        .save(
            &token_account_for_config(Some(&cfg)),
            &SecretToken::new(res.token),
        )
        .context("save sign-in credentials")?;
    save_config(cfg.clone())?;

    println!("✓ Signed in as {} ({})", res.user_id, cfg.worker_url);

    if no_mount {
        return Ok(());
    }

    if let Err(err) = ensure_daemon_running(&cfg).await {
        eprintln!("Could not mount {}: {err:#}", target_mount.display());
        eprintln!("Run `mcpfs setup` or pass `--mountpoint ~/mcpfs`.");
        return Ok(());
    }
    println!("✓ Mounted {}", target_mount.display());
    Ok(())
}


pub(crate) async fn cmd_whoami() -> Result<()> {
    let cfg = load_config()?;
    let who = ApiClient::from_config(&cfg, default_token_store())?
        .whoami()
        .await?;
    if let Some(account_url) = &cfg.account_url {
        println!(
            "{} {} {}",
            style("account:").dim(),
            style(&who.user_id).bold(),
            style(format!("({account_url})")).dim()
        );
    } else {
        println!("{} {}", style("account:").dim(), style(&who.user_id).bold());
        println!("{}  {}", style("server:").dim(), style(&cfg.worker_url).dim());
    }
    if let Some(dev_name) = &cfg.device_name {
        println!("{}  {}", style("device:").dim(), dev_name);
    }
    Ok(())
}

pub(crate) async fn cmd_logout(all: bool) -> Result<()> {
    let _ = uninstall_launch_agent();
    if let Ok(rec) = load_daemon_record()
        && is_daemon_alive(&rec)
    {
        let _ = stop_running_daemon_quiet(&rec).await;
    }

    let store = default_token_store();
    if let Ok(cfg) = load_config() {
        if let Ok(client) = ApiClient::from_config(&cfg, store.clone()) {
            if all {
                let _ = client.revoke_all_sessions().await;
            } else if let Some(dev_id) = &cfg.device_id {
                let _ = client.revoke_session(dev_id).await;
            }
        }
        if let Err(e) = store.delete(&token_account_for_config(Some(&cfg))) {
            eprintln!("warning: could not clear saved credentials: {e}");
        }
    }
    remove_config()?;
    println!("✓ Signed out.");
    Ok(())
}

pub(crate) async fn cmd_mode(target: Option<MountMode>) -> Result<()> {
    let mut cfg = load_config().context("not signed in — run `mcpfs setup` first")?;
    let Some(next_mode) = target else {
        println!(
            "mode: {} ({})",
            style(cfg.mode.as_str()).magenta().bold(),
            match cfg.mode {
                MountMode::Managed => "daemon-managed mount with auto-sync on skills/",
                MountMode::Manual =>
                    "Git-native repo at mountpoint (no NFS; agents manage git directly)",
            }
        );
        return Ok(());
    };
    if cfg.mode == next_mode {
        println!("Already using {} mode.", style(next_mode.as_str()).bold());
        return Ok(());
    }
    cfg.mode = next_mode;
    save_config(cfg.clone())?;
    println!(
        "{} Switched mode to {}",
        style("✓").green().bold(),
        style(next_mode.as_str()).magenta().bold()
    );
    if load_daemon_record()
        .ok()
        .is_some_and(|rec| is_daemon_alive(&rec))
    {
        cmd_daemon_restart(cfg.mount_point.map(PathBuf::from)).await?;
    } else {
        println!(
            "{} Run {} to start in {} mode.",
            style("Next:").dim(),
            style("`mcpfs start`").cyan(),
            next_mode.as_str()
        );
    }
    Ok(())
}


