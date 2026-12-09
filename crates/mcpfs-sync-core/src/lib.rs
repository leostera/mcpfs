//! Concurrent state machines isolated from OS I/O so they can be exhaustively
//! verified under `loom` (`RUSTFLAGS="--cfg loom" cargo gc test -p mcpfs-sync-core --lib`)
//! and used directly by `mcpfs` in production and DST.

#[cfg(loom)]
pub mod sync_primitives {
    pub use loom::sync::{Arc, Mutex, RwLock};
}

#[cfg(not(loom))]
pub mod sync_primitives {
    pub use std::sync::{Arc, Mutex, RwLock};
}

use std::collections::{HashMap, HashSet};
use sync_primitives::{Arc, Mutex, RwLock};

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

#[derive(Debug, Default)]
struct DirtyState {
    dirty_gen: u64,
    flushed_gen: u64,
    flushing: bool,
    closed: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FlushTicket {
    pub target_gen: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FlushCompletion {
    UpToDate,
    NeedsAnotherFlush,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FlushOutcome {
    Succeeded,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FlushStats {
    pub dirty_gen: u64,
    pub flushed_gen: u64,
    pub flushing: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceEntry<V> {
    pub name: String,
    pub value: V,
}

/// Serializes debounced flush execution while guaranteeing no concurrent write
/// is ever dropped between `mark_dirty()` and `finish_flush()`.
#[derive(Debug)]
pub struct DirtyFlushCoordinator {
    state: Mutex<DirtyState>,
}

impl Default for DirtyFlushCoordinator {
    fn default() -> Self {
        Self::new()
    }
}

impl DirtyFlushCoordinator {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(DirtyState::default()),
        }
    }

    pub fn mark_dirty(&self) -> Option<u64> {
        let mut st = self.state.lock().expect("dirty lock poisoned");
        if st.closed {
            return None;
        }
        st.dirty_gen += 1;
        Some(st.dirty_gen)
    }

    pub fn has_pending_work(&self) -> bool {
        let st = self.state.lock().expect("dirty lock poisoned");
        st.flushing || st.dirty_gen > st.flushed_gen
    }

    pub fn try_begin_flush(&self) -> Option<FlushTicket> {
        let mut st = self.state.lock().expect("dirty lock poisoned");
        if st.flushing || st.dirty_gen == st.flushed_gen {
            return None;
        }
        st.flushing = true;
        Some(FlushTicket {
            target_gen: st.dirty_gen,
        })
    }

    pub fn try_begin_flush_forced(&self) -> Option<FlushTicket> {
        let mut st = self.state.lock().expect("dirty lock poisoned");
        if st.flushing {
            return None;
        }
        st.flushing = true;
        Some(FlushTicket {
            target_gen: st.dirty_gen,
        })
    }

    pub fn finish_flush(&self, ticket: FlushTicket, outcome: FlushOutcome) -> FlushCompletion {
        let mut st = self.state.lock().expect("dirty lock poisoned");
        debug_assert!(st.flushing, "finish_flush called without active flush");
        st.flushing = false;
        if outcome == FlushOutcome::Succeeded && ticket.target_gen > st.flushed_gen {
            st.flushed_gen = ticket.target_gen;
        }
        if st.dirty_gen > st.flushed_gen {
            FlushCompletion::NeedsAnotherFlush
        } else {
            FlushCompletion::UpToDate
        }
    }

    pub fn close(&self) {
        let mut st = self.state.lock().expect("dirty lock poisoned");
        st.closed = true;
    }

    pub fn stats(&self) -> FlushStats {
        let st = self.state.lock().expect("dirty lock poisoned");
        FlushStats {
            dirty_gen: st.dirty_gen,
            flushed_gen: st.flushed_gen,
            flushing: st.flushing,
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum ProvisionDecision<V> {
    Existing(V),
    MustProvision,
    InFlight,
}

#[derive(Debug)]
struct ProvisionState<V> {
    ready: HashMap<String, V>,
    in_flight: HashSet<String>,
}

/// Single-flight coordinator for lazy `mkdir /Volumes/mcpfs/workspace/<name>`.
#[derive(Debug)]
pub struct WorkspaceProvisionCoordinator<V: Clone> {
    state: Mutex<ProvisionState<V>>,
}

impl<V: Clone> Default for WorkspaceProvisionCoordinator<V> {
    fn default() -> Self {
        Self::new()
    }
}

impl<V: Clone> WorkspaceProvisionCoordinator<V> {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(ProvisionState {
                ready: HashMap::new(),
                in_flight: HashSet::new(),
            }),
        }
    }

    pub fn get(&self, name: &str) -> Option<V> {
        self.state
            .lock()
            .expect("provision lock poisoned")
            .ready
            .get(name)
            .cloned()
    }

    pub fn names(&self) -> Vec<String> {
        let mut names: Vec<String> = self
            .state
            .lock()
            .expect("provision lock poisoned")
            .ready
            .keys()
            .cloned()
            .collect();
        names.sort();
        names
    }

    pub fn values(&self) -> Vec<WorkspaceEntry<V>> {
        self.state
            .lock()
            .expect("provision lock poisoned")
            .ready
            .iter()
            .map(|(k, v)| WorkspaceEntry {
                name: k.clone(),
                value: v.clone(),
            })
            .collect()
    }

    pub fn insert_ready(&self, name: String, value: V) {
        let mut st = self.state.lock().expect("provision lock poisoned");
        st.in_flight.remove(&name);
        st.ready.insert(name, value);
    }

    pub fn remove(&self, name: &str) -> Option<V> {
        let mut st = self.state.lock().expect("provision lock poisoned");
        st.in_flight.remove(name);
        st.ready.remove(name)
    }

    pub fn begin_ensure(&self, name: &str) -> ProvisionDecision<V> {
        let mut st = self.state.lock().expect("provision lock poisoned");
        if let Some(existing) = st.ready.get(name) {
            return ProvisionDecision::Existing(existing.clone());
        }
        if st.in_flight.contains(name) {
            return ProvisionDecision::InFlight;
        }
        st.in_flight.insert(name.to_string());
        ProvisionDecision::MustProvision
    }

    pub fn finish_success(&self, name: &str, value: V) {
        let mut st = self.state.lock().expect("provision lock poisoned");
        st.in_flight.remove(name);
        st.ready.insert(name.to_string(), value);
    }

    pub fn finish_failure(&self, name: &str) {
        let mut st = self.state.lock().expect("provision lock poisoned");
        st.in_flight.remove(name);
    }

    pub fn is_in_flight(&self, name: &str) -> bool {
        self.state
            .lock()
            .expect("provision lock poisoned")
            .in_flight
            .contains(name)
    }
}

#[cfg(all(test, loom))]
mod loom_tests {
    use super::*;
    use loom::sync::atomic::{AtomicUsize, Ordering};
    use loom::thread;

    #[test]
    fn loom_snapshot_slot_readers_never_observe_torn_state() {
        loom::model(|| {
            let slot = Arc::new(SnapshotSlot::new(vec![1u32, 1u32]));
            let s1 = slot.clone();
            let s2 = slot.clone();
            let s3 = slot.clone();

            let writer = thread::spawn(move || {
                s1.swap(vec![2, 2]);
            });
            let r1 = thread::spawn(move || {
                let snap = s2.load();
                assert_eq!(snap.len(), 2);
                assert_eq!(snap[0], snap[1]);
            });
            let r2 = thread::spawn(move || {
                let snap = s3.load();
                assert_eq!(snap.len(), 2);
                assert_eq!(snap[0], snap[1]);
            });

            writer.join().unwrap();
            r1.join().unwrap();
            r2.join().unwrap();
            assert_eq!(*slot.load(), vec![2, 2]);
        });
    }

    #[test]
    fn loom_snapshot_slot_concurrent_swaps_never_tear() {
        loom::model(|| {
            let slot = Arc::new(SnapshotSlot::new((0u32, 0u32)));
            let w1 = slot.clone();
            let w2 = slot.clone();
            let r = slot.clone();

            let t1 = thread::spawn(move || {
                w1.swap((1, 1));
            });
            let t2 = thread::spawn(move || {
                w2.swap((2, 2));
            });
            let reader = thread::spawn(move || {
                let snap = r.load();
                assert_eq!(snap.0, snap.1);
            });

            t1.join().unwrap();
            t2.join().unwrap();
            reader.join().unwrap();
            let final_snap = slot.load();
            assert_eq!(final_snap.0, final_snap.1);
            assert!(final_snap.0 == 1 || final_snap.0 == 2);
        });
    }

    #[test]
    fn loom_dirty_flush_never_drops_concurrent_write_and_serializes_flushes() {
        loom::model(|| {
            let coord = Arc::new(DirtyFlushCoordinator::new());
            let active = Arc::new(AtomicUsize::new(0));
            coord.mark_dirty();

            let c_f1 = coord.clone();
            let a1 = active.clone();
            let flusher1 = thread::spawn(move || {
                if let Some(ticket) = c_f1.try_begin_flush() {
                    assert_eq!(a1.fetch_add(1, Ordering::SeqCst), 0, "overlapping flush!");
                    thread::yield_now();
                    a1.fetch_sub(1, Ordering::SeqCst);
                    c_f1.finish_flush(ticket, FlushOutcome::Succeeded);
                }
            });

            let c_f2 = coord.clone();
            let a2 = active.clone();
            let flusher2 = thread::spawn(move || {
                if let Some(ticket) = c_f2.try_begin_flush() {
                    assert_eq!(a2.fetch_add(1, Ordering::SeqCst), 0, "overlapping flush!");
                    thread::yield_now();
                    a2.fetch_sub(1, Ordering::SeqCst);
                    c_f2.finish_flush(ticket, FlushOutcome::Succeeded);
                }
            });

            let c_write = coord.clone();
            let writer = thread::spawn(move || {
                c_write.mark_dirty();
            });

            flusher1.join().unwrap();
            flusher2.join().unwrap();
            writer.join().unwrap();

            while let Some(ticket) = coord.try_begin_flush() {
                coord.finish_flush(ticket, FlushOutcome::Succeeded);
            }
            let stats = coord.stats();
            assert_eq!(stats.dirty_gen, 2);
            assert_eq!(stats.flushed_gen, 2);
            assert!(!stats.flushing);
        });
    }

    #[test]
    fn loom_dirty_flush_failed_secret_scan_preserves_pending_dirty_state() {
        loom::model(|| {
            let coord = Arc::new(DirtyFlushCoordinator::new());
            coord.mark_dirty();

            let c_flush = coord.clone();
            let c_write = coord.clone();

            let flusher = thread::spawn(move || {
                if let Some(ticket) = c_flush.try_begin_flush() {
                    thread::yield_now();
                    // Secret scan failed -> finish_flush(ticket, Failed) MUST leave dirty work pending.
                    let completion = c_flush.finish_flush(ticket, FlushOutcome::Failed);
                    assert_eq!(completion, FlushCompletion::NeedsAnotherFlush);
                }
            });
            let writer = thread::spawn(move || {
                c_write.mark_dirty();
            });

            flusher.join().unwrap();
            writer.join().unwrap();

            assert!(coord.has_pending_work());
            let stats = coord.stats();
            assert_eq!(stats.dirty_gen, 2);
            assert_eq!(stats.flushed_gen, 0);
            assert!(!stats.flushing);
        });
    }

    #[test]
    fn loom_dirty_flush_close_and_forced_flush_drain_concurrent_writes() {
        loom::model(|| {
            let coord = Arc::new(DirtyFlushCoordinator::new());
            let c_close = coord.clone();
            let c_write = coord.clone();

            let closer = thread::spawn(move || {
                c_close.close();
                if let Some(ticket) = c_close.try_begin_flush_forced() {
                    c_close.finish_flush(ticket, FlushOutcome::Succeeded);
                }
            });
            let writer = thread::spawn(move || c_write.mark_dirty());

            closer.join().unwrap();
            let write_accepted = writer.join().unwrap().is_some();

            // Drain any flush that remained after close.
            while let Some(ticket) = coord.try_begin_flush() {
                coord.finish_flush(ticket, FlushOutcome::Succeeded);
            }
            let stats = coord.stats();
            let expected = u64::from(write_accepted);
            assert_eq!(stats.dirty_gen, expected);
            assert_eq!(stats.flushed_gen, expected);
            assert!(!stats.flushing);
        });
    }

    #[test]
    fn loom_workspace_provision_single_flight() {
        loom::model(|| {
            let coord = Arc::new(WorkspaceProvisionCoordinator::<u32>::new());
            let c1 = coord.clone();
            let c2 = coord.clone();

            let t1 = thread::spawn(move || {
                let d = c1.begin_ensure("demo");
                if d == ProvisionDecision::MustProvision {
                    thread::yield_now();
                    c1.finish_success("demo", 1);
                }
                d
            });
            let t2 = thread::spawn(move || {
                let d = c2.begin_ensure("demo");
                if d == ProvisionDecision::MustProvision {
                    thread::yield_now();
                    c2.finish_success("demo", 2);
                }
                d
            });

            let r1 = t1.join().unwrap();
            let r2 = t2.join().unwrap();

            let winners = [r1, r2]
                .into_iter()
                .filter(|r| matches!(r, ProvisionDecision::MustProvision))
                .count();
            assert_eq!(winners, 1, "exactly one caller must win single-flight provision");
            assert!(coord.get("demo").is_some());
        });
    }

    #[test]
    fn loom_workspace_provision_failure_allows_clean_retry() {
        loom::model(|| {
            let coord = Arc::new(WorkspaceProvisionCoordinator::<u32>::new());
            let c1 = coord.clone();
            let c2 = coord.clone();

            let t1 = thread::spawn(move || {
                if c1.begin_ensure("demo") == ProvisionDecision::MustProvision {
                    thread::yield_now();
                    c1.finish_failure("demo");
                }
            });
            let t2 = thread::spawn(move || {
                if c2.begin_ensure("demo") == ProvisionDecision::MustProvision {
                    c2.finish_success("demo", 42);
                }
            });

            t1.join().unwrap();
            t2.join().unwrap();

            // If t1 won and failed while t2 observed InFlight, a subsequent retry must succeed cleanly.
            if coord.get("demo").is_none() {
                assert_eq!(coord.begin_ensure("demo"), ProvisionDecision::MustProvision);
                coord.finish_success("demo", 99);
            }
            assert!(coord.get("demo").is_some());
        });
    }

    #[test]
    fn loom_workspace_distinct_names_provision_concurrently() {
        loom::model(|| {
            let coord = Arc::new(WorkspaceProvisionCoordinator::<u32>::new());
            let c1 = coord.clone();
            let c2 = coord.clone();

            let t1 = thread::spawn(move || {
                let d = c1.begin_ensure("alpha");
                assert_eq!(d, ProvisionDecision::MustProvision);
                thread::yield_now();
                c1.finish_success("alpha", 1);
            });
            let t2 = thread::spawn(move || {
                let d = c2.begin_ensure("beta");
                assert_eq!(d, ProvisionDecision::MustProvision);
                thread::yield_now();
                c2.finish_success("beta", 2);
            });

            t1.join().unwrap();
            t2.join().unwrap();
            assert_eq!(coord.get("alpha"), Some(1));
            assert_eq!(coord.get("beta"), Some(2));
        });
    }

    #[test]
    fn loom_workspace_in_flight_waiter_recheck_never_loses_wakeup() {
        loom::model(|| {
            let coord = Arc::new(WorkspaceProvisionCoordinator::<u32>::new());
            // Mirror WorkspaceRegistry's waiter protocol:
            // Winner: finish_success -> set notified=true under waiter lock.
            // Waiter: register interest -> re-check is_in_flight -> only block if still in_flight.
            let waiter_state = Arc::new(Mutex::new((false, false))); // (registered, woke)

            assert_eq!(coord.begin_ensure("demo"), ProvisionDecision::MustProvision);

            let c_win = coord.clone();
            let w_win = waiter_state.clone();
            let winner = thread::spawn(move || {
                c_win.finish_success("demo", 7);
                let mut st = w_win.lock().unwrap();
                st.1 = true;
            });

            let c_wait = coord.clone();
            let w_wait = waiter_state.clone();
            let waiter = thread::spawn(move || {
                let mut observed = None;
                for _ in 0..3 {
                    match c_wait.begin_ensure("demo") {
                        ProvisionDecision::Existing(v) => {
                            observed = Some(v);
                            break;
                        }
                        ProvisionDecision::MustProvision => {
                            c_wait.finish_success("demo", 8);
                            observed = Some(8);
                            break;
                        }
                        ProvisionDecision::InFlight => {
                            {
                                let mut st = w_wait.lock().unwrap();
                                st.0 = true;
                            }
                            if !c_wait.is_in_flight("demo") {
                                continue;
                            }
                            // Only allowed to wait if winner has not yet signaled; yield until woken.
                            while !w_wait.lock().unwrap().1 {
                                thread::yield_now();
                            }
                        }
                    }
                }
                observed
            });

            winner.join().unwrap();
            let got = waiter.join().unwrap();
            assert_eq!(got, Some(7));
        });
    }

    #[test]
    fn loom_forced_flush_and_background_flush_with_concurrent_write_drain_all() {
        loom::model(|| {
            let coord = Arc::new(DirtyFlushCoordinator::new());
            let active = Arc::new(AtomicUsize::new(0));
            coord.mark_dirty();

            let c_bg = coord.clone();
            let a_bg = active.clone();
            let bg_flusher = thread::spawn(move || {
                if let Some(ticket) = c_bg.try_begin_flush() {
                    assert_eq!(a_bg.fetch_add(1, Ordering::SeqCst), 0);
                    thread::yield_now();
                    a_bg.fetch_sub(1, Ordering::SeqCst);
                    c_bg.finish_flush(ticket, FlushOutcome::Succeeded);
                }
            });

            let c_write = coord.clone();
            let writer = thread::spawn(move || c_write.mark_dirty().is_some());

            let c_force = coord.clone();
            let a_force = active.clone();
            let forced_shutdown = thread::spawn(move || {
                c_force.close();
                while c_force.has_pending_work() {
                    if let Some(ticket) = c_force.try_begin_flush_forced() {
                        assert_eq!(a_force.fetch_add(1, Ordering::SeqCst), 0);
                        a_force.fetch_sub(1, Ordering::SeqCst);
                        c_force.finish_flush(ticket, FlushOutcome::Succeeded);
                    } else {
                        thread::yield_now();
                    }
                }
            });

            bg_flusher.join().unwrap();
            let second_write_accepted = writer.join().unwrap();
            forced_shutdown.join().unwrap();

            let stats = coord.stats();
            let expected = 1 + u64::from(second_write_accepted);
            assert_eq!(stats.dirty_gen, expected);
            assert_eq!(stats.flushed_gen, expected);
            assert!(!stats.flushing);
        });
    }
}
