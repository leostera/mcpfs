#[cfg(loom)]
pub use loom::sync::{Arc, Mutex, RwLock};

#[cfg(not(loom))]
pub use std::sync::{Arc, Mutex, RwLock};
