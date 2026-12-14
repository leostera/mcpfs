use std::path::Path;

use anyhow::{Context, Result, bail};
use tokio::process::Command;

use crate::config::redact_url_credentials;

pub async fn run_git(dir: Option<&Path>, args: &[&str]) -> Result<Vec<u8>> {
    let safe_cwd = dir.filter(|p| p.is_dir()).unwrap_or_else(|| Path::new("/"));
    let mut cmd = Command::new("git");
    cmd.args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_HTTP_LOW_SPEED_LIMIT", "1000")
        .env("GIT_HTTP_LOW_SPEED_TIME", "20")
        .kill_on_drop(true)
        .current_dir(safe_cwd);
    let safe_args = || {
        args.iter()
            .map(|a| redact_url_credentials(a))
            .collect::<Vec<_>>()
            .join(" ")
    };
    let out = cmd
        .output()
        .await
        .with_context(|| format!("spawn git {}", safe_args()))?;
    if !out.status.success() {
        let stderr = redact_url_credentials(String::from_utf8_lossy(&out.stderr).trim());
        let detail = if !stderr.is_empty() {
            stderr
        } else {
            redact_url_credentials(String::from_utf8_lossy(&out.stdout).trim())
        };
        bail!("git {} failed: {}", safe_args(), detail);
    }
    Ok(out.stdout)
}

pub fn is_git_auth_error(err: &anyhow::Error) -> bool {
    let msg = err.to_string().to_ascii_lowercase();
    msg.contains("401")
        || msg.contains("403")
        || msg.contains("authentication failed")
        || msg.contains("could not read username")
        || msg.contains("terminal prompts disabled")
        || msg.contains("unauthorized")
}

pub fn is_git_repo_not_found_error(err: &anyhow::Error) -> bool {
    let msg = err.to_string().to_ascii_lowercase();
    msg.contains("404")
        || msg.contains("repository not found")
        || msg.contains("does not appear to be a git repository")
}

pub fn is_corrupt_repo_error(err: &anyhow::Error) -> bool {
    let msg = err.to_string().to_ascii_lowercase();
    msg.contains("not a git repository")
        || msg.contains("bad object")
        || msg.contains("corrupt")
        || msg.contains("invalid object")
        || msg.contains("invalid ref")
        || msg.contains("bad ref")
        || msg.contains("broken link")
        || msg.contains("unable to read")
        || msg.contains("bad config")
        || msg.contains("does not point to a valid object")
        || msg.contains("missing object")
        || msg.contains("loose object")
}
