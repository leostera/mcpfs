//! Concurrent state machines isolated from OS I/O so they can be exhaustively
//! verified under `loom` (`RUSTFLAGS="--cfg loom" cargo test -p mcpfs-sync-core --lib`)
//! and checked closed-loop against `specs/sync_core.spock` via `spock_trace`,
//! while being used directly by `mcpfs` in production and DST.

pub mod flush;
pub mod provision;
pub mod snapshot;
pub mod sync_primitives;

#[cfg(all(test, loom))]
mod loom_tests;

pub use flush::{
    DirtyFlushCoordinator, FlushCompletion, FlushOutcome, FlushStats, FlushTicket,
};
pub use provision::{
    ProvisionDecision, ProvisionTicket, RemoveDecision, WorkspaceEntry,
    WorkspaceProvisionCoordinator,
};
pub use snapshot::SnapshotSlot;
