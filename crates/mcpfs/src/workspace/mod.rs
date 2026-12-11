//! Git-native workspaces (`./workspace/<name>/<branch>`, defaulting to `./workspace/<name>/main`).
//!
//! Unlike `skills/` (which auto-commits on debounce), workspaces are real Git repositories where
//! agents own branches, commits, pushes, and sibling worktrees (`git worktree add ../feat-1` or
//! `git twig`). The daemon manages only:
//! - provisioning and initial checkout into `<container>/main`
//! - credential-free `.git/config` wired to `mcpfs git-credential` over the `0600` Unix socket
//! - automatic `pre-push` secret scanning (`mcpfs git-hook pre-push`)
//! - safe background `git fetch --prune` (updates `origin/*` refs only; never touches working trees)

mod credential;
pub mod git_exec;
mod hook;
mod repo;

pub use credential::{
    GitCredentialRequest, GitCredentialResponse, parse_credential_input,
    run_git_credential_helper,
};
pub use git_exec::{
    is_corrupt_repo_error, is_git_auth_error, is_git_repo_not_found_error, run_git,
};
pub use hook::{
    PrePushHookOptions, PrePushRefUpdate, parse_pre_push_stdin, run_pre_push_hook,
    run_pre_push_hook_with_options, scan_pre_push_updates, scan_pre_push_updates_with_options,
};
pub use repo::{
    GitHomeSpec, GitWorkspace, GitWorkspaceSpec, encode_basic_auth_header, strip_url_credentials,
};
