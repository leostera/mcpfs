//! Zero-NFSv3 manual mode: the mount root (`/Users/Shared/mcpfs`) is a real local Git
//! repository (`home`) with an atomic read-only `./servers` snapshot symlink and native Git
//! worktrees under `./workspace/<name>/<branch>`.

mod local_mcp;
mod migration;
mod servers_pub;

pub use local_mcp::{
    LocalMcpTool, LocalMcpTransport, discover_local_tools, parse_local_target,
};
pub use migration::{
    LocalWorktreeInfo, ensure_not_legacy_nfs_mount, inspect_local_worktrees, is_path_nfs_mounted,
    migrate_legacy_worktrees_into_dir, repair_workspace_worktrees,
};
pub use servers_pub::{ServersSnapshotPublisher, remove_readonly_tree};
