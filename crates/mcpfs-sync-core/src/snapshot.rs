use crate::sync_primitives::{Arc, RwLock};

/// Lock-protected immutable snapshot holder.
/// Readers always observe a complete, consistent `Arc<T>` while writers swap in
/// new snapshots without tearing in-flight reads.
#[derive(Debug)]
pub struct SnapshotSlot<T> {
    inner: RwLock<Arc<T>>,
}

impl<T> SnapshotSlot<T> {
    pub fn new(initial: T) -> Self {
        Self {
            inner: RwLock::new(Arc::new(initial)),
        }
    }

    pub fn load(&self) -> Arc<T> {
        self.inner.read().expect("snapshot lock poisoned").clone()
    }

    pub fn swap(&self, next: T) -> Arc<T> {
        let mut guard = self.inner.write().expect("snapshot lock poisoned");
        std::mem::replace(&mut *guard, Arc::new(next))
    }
}
