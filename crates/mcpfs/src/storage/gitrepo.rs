mod readonly;
mod registry;
mod tree;
mod writable;

use std::time::Duration;

pub const DEFAULT_WRITE_DEBOUNCE: Duration = Duration::from_millis(750);

mod futures_like_refresher {
    use std::future::Future;
    use std::pin::Pin;
    use std::sync::Arc;

    use anyhow::Result;

    pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;
    pub type TokenRefreshFn = Arc<dyn Fn() -> BoxFuture<'static, Result<String>> + Send + Sync>;
}

pub use futures_like_refresher::BoxFuture;
pub(self) use futures_like_refresher::TokenRefreshFn;

pub use readonly::ReadOnlyGitRepo;
pub use registry::WorkspaceRegistry;
pub use tree::{
    GitFileEntry, ReadOnlyRepoSpec, RemoteAuth, TreeListing, TreeSnapshot, WritableRepoSpec,
    build_tree_snapshot, inject_basic_auth, is_corrupt_repo_error, is_git_auth_error,
    is_git_repo_not_found_error, is_non_fast_forward_error, is_unborn_branch_error,
    redact_url_credentials, run_git,
};
pub use writable::WritableGitRepo;
