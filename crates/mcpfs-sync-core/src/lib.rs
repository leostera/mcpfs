//! Concurrent state machines isolated from OS I/O so they can be exhaustively
//! verified under `loom` (`RUSTFLAGS="--cfg loom" cargo gc test -p mcpfs-sync-core --lib`)
//! and checked closed-loop against `specs/sync_core.spock` via `spock_trace`,
//! while being used directly by `mcpfs` in production and DST.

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
    /// All known dirty generations have been flushed cleanly.
    UpToDate,
    /// Either a flush succeeded while newer writes arrived, OR a flush failed
    /// while a newer write (which may have remediated a secret or changed state)
    /// arrived after `ticket.target_gen`. Caller should schedule another flush.
    NewerWritesPending,
    /// The flush failed and no newer writes arrived after `ticket.target_gen`.
    /// Caller should NOT hot-loop immediately; wait for a new write or explicit flush.
    UnflushedFailure,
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

    pub fn is_flushing(&self) -> bool {
        self.state.lock().expect("dirty lock poisoned").flushing
    }

    pub fn is_closed(&self) -> bool {
        self.state.lock().expect("dirty lock poisoned").closed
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
        match outcome {
            FlushOutcome::Succeeded => {
                if ticket.target_gen > st.flushed_gen {
                    st.flushed_gen = ticket.target_gen;
                }
                if st.dirty_gen > st.flushed_gen {
                    FlushCompletion::NewerWritesPending
                } else {
                    FlushCompletion::UpToDate
                }
            }
            FlushOutcome::Failed => {
                if st.dirty_gen > ticket.target_gen {
                    FlushCompletion::NewerWritesPending
                } else {
                    FlushCompletion::UnflushedFailure
                }
            }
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProvisionTicket {
    pub epoch: u64,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ProvisionDecision<V> {
    Existing(V),
    MustProvision(ProvisionTicket),
    InFlight,
}

#[derive(Debug, PartialEq, Eq)]
pub enum RemoveDecision<V> {
    Proceed(Option<V>),
    InFlight,
}

#[derive(Debug)]
struct ProvisionState<V> {
    next_epoch: u64,
    ready: HashMap<String, V>,
    in_flight: HashMap<String, u64>,
    removing: HashSet<String>,
}

/// Single-flight coordinator for lazy `mkdir /Users/Shared/mcpfs/workspace/<name>`
/// and mutually-exclusive `remove_workspace(<name>)`.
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
                next_epoch: 0,
                ready: HashMap::new(),
                in_flight: HashMap::new(),
                removing: HashSet::new(),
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

    /// Inserts a ready workspace ONLY if no provision or removal is currently in
    /// flight for `name`. Returns `false` (no-op) if `name` is busy so a stale
    /// bootstrap snapshot can never resurrect a workspace being removed or
    /// duplicate an in-flight provision.
    pub fn try_insert_ready(&self, name: String, value: V) -> bool {
        let mut st = self.state.lock().expect("provision lock poisoned");
        if st.in_flight.contains_key(&name) || st.removing.contains(&name) {
            return false;
        }
        st.ready.insert(name, value);
        true
    }

    pub fn insert_ready(&self, name: String, value: V) {
        let _ = self.try_insert_ready(name, value);
    }

    pub fn begin_ensure(&self, name: &str) -> ProvisionDecision<V> {
        let mut st = self.state.lock().expect("provision lock poisoned");
        if st.in_flight.contains_key(name) || st.removing.contains(name) {
            return ProvisionDecision::InFlight;
        }
        if let Some(existing) = st.ready.get(name) {
            return ProvisionDecision::Existing(existing.clone());
        }
        st.next_epoch += 1;
        let epoch = st.next_epoch;
        st.in_flight.insert(name.to_string(), epoch);
        ProvisionDecision::MustProvision(ProvisionTicket { epoch })
    }

    pub fn finish_success(&self, name: &str, ticket: ProvisionTicket, value: V) {
        let mut st = self.state.lock().expect("provision lock poisoned");
        if st.in_flight.get(name).copied() == Some(ticket.epoch) {
            st.in_flight.remove(name);
            st.ready.insert(name.to_string(), value);
        }
    }

    pub fn finish_failure(&self, name: &str, ticket: ProvisionTicket) {
        let mut st = self.state.lock().expect("provision lock poisoned");
        if st.in_flight.get(name).copied() == Some(ticket.epoch) {
            st.in_flight.remove(name);
        }
    }

    pub fn begin_remove(&self, name: &str) -> RemoveDecision<V> {
        let mut st = self.state.lock().expect("provision lock poisoned");
        if st.in_flight.contains_key(name) || st.removing.contains(name) {
            return RemoveDecision::InFlight;
        }
        let existing = st.ready.remove(name);
        st.removing.insert(name.to_string());
        RemoveDecision::Proceed(existing)
    }

    pub fn finish_remove(&self, name: &str) {
        let mut st = self.state.lock().expect("provision lock poisoned");
        st.removing.remove(name);
    }

    /// Cancels an in-flight removal (e.g. when remote deletion failed before local
    /// teardown) and restores the previous ready handle atomically under the lock.
    pub fn abort_remove(&self, name: &str, restore: Option<V>) {
        let mut st = self.state.lock().expect("provision lock poisoned");
        if st.removing.remove(name)
            && let Some(val) = restore
        {
            st.ready.insert(name.to_string(), val);
        }
    }

    pub fn is_busy(&self, name: &str) -> bool {
        let st = self.state.lock().expect("provision lock poisoned");
        st.in_flight.contains_key(name) || st.removing.contains(name)
    }
}

#[cfg(all(test, loom))]
mod loom_tests {
    use super::*;
    use std::collections::BTreeSet;
    use std::sync::Mutex as StdMutex;

    use loom::sync::atomic::{AtomicUsize, Ordering};
    use loom::thread;
    use serde_json::json;
    use spock_trace::{Coverage, CoverageSuite, Spec, Trace};

    const SYNC_CORE_FLUSH: Spec<'static> =
        Spec::new("../../specs/sync_core.spock", Some("flush_safe"));
    const SYNC_CORE_WORKSPACE: Spec<'static> =
        Spec::new("../../specs/sync_core.spock", Some("workspace_safe"));

    fn completion_label(c: FlushCompletion) -> &'static str {
        match c {
            FlushCompletion::UpToDate => "UpToDate",
            FlushCompletion::NewerWritesPending => "NewerWritesPending",
            FlushCompletion::UnflushedFailure => "UnflushedFailure",
        }
    }

    // Traced helpers execute the EXACT same lock-protected state transitions as
    // production while recording each step into `spock_trace::Trace` BEFORE
    // releasing the mutex guard so every loom interleaving produces a faithful
    // linearized trace.
    impl DirtyFlushCoordinator {
        fn mark_dirty_traced(&self, trace: &Trace) -> Option<u64> {
            let mut st = self.state.lock().expect("dirty lock poisoned");
            if st.closed {
                trace.step(
                    "mark_dirty_rejected",
                    (),
                    json!({
                        "dirty_gen": st.dirty_gen,
                        "flushed_gen": st.flushed_gen,
                        "flushing": st.flushing,
                        "closed": st.closed,
                    }),
                );
                return None;
            }
            st.dirty_gen += 1;
            let dirty_gen = st.dirty_gen;
            trace.step(
                "mark_dirty",
                (),
                json!({
                    "dirty_gen": st.dirty_gen,
                    "flushed_gen": st.flushed_gen,
                    "flushing": st.flushing,
                    "closed": st.closed,
                }),
            );
            Some(dirty_gen)
        }

        fn try_begin_flush_traced(
            &self,
            trace: &Trace,
            active: &AtomicUsize,
        ) -> Option<FlushTicket> {
            let mut st = self.state.lock().expect("dirty lock poisoned");
            if st.flushing || st.dirty_gen == st.flushed_gen {
                return None;
            }
            st.flushing = true;
            let count = active.fetch_add(1, Ordering::SeqCst) + 1;
            let target_gen = st.dirty_gen;
            trace.step(
                "begin_flush",
                (),
                json!({
                    "dirty_gen": st.dirty_gen,
                    "flushed_gen": st.flushed_gen,
                    "active_target": target_gen,
                    "flushing": true,
                    "closed": st.closed,
                    "active_flushers": count,
                }),
            );
            Some(FlushTicket { target_gen })
        }

        fn try_begin_flush_forced_traced(
            &self,
            trace: &Trace,
            active: &AtomicUsize,
        ) -> Option<FlushTicket> {
            let mut st = self.state.lock().expect("dirty lock poisoned");
            if st.flushing {
                return None;
            }
            st.flushing = true;
            let count = active.fetch_add(1, Ordering::SeqCst) + 1;
            let target_gen = st.dirty_gen;
            trace.step(
                "begin_flush_forced",
                (),
                json!({
                    "dirty_gen": st.dirty_gen,
                    "flushed_gen": st.flushed_gen,
                    "active_target": target_gen,
                    "flushing": true,
                    "closed": st.closed,
                    "active_flushers": count,
                }),
            );
            Some(FlushTicket { target_gen })
        }

        fn finish_flush_traced(
            &self,
            ticket: FlushTicket,
            outcome: FlushOutcome,
            trace: &Trace,
            active: &AtomicUsize,
        ) -> FlushCompletion {
            let mut st = self.state.lock().expect("dirty lock poisoned");
            debug_assert!(st.flushing);
            st.flushing = false;
            let remaining = active.fetch_sub(1, Ordering::SeqCst) - 1;
            let (action, completion) = match outcome {
                FlushOutcome::Succeeded => {
                    if ticket.target_gen > st.flushed_gen {
                        st.flushed_gen = ticket.target_gen;
                    }
                    let comp = if st.dirty_gen > st.flushed_gen {
                        FlushCompletion::NewerWritesPending
                    } else {
                        FlushCompletion::UpToDate
                    };
                    ("finish_flush_ok", comp)
                }
                FlushOutcome::Failed => {
                    let comp = if st.dirty_gen > ticket.target_gen {
                        FlushCompletion::NewerWritesPending
                    } else {
                        FlushCompletion::UnflushedFailure
                    };
                    ("finish_flush_fail", comp)
                }
            };
            trace.step(
                action,
                (),
                json!({
                    "dirty_gen": st.dirty_gen,
                    "flushed_gen": st.flushed_gen,
                    "active_target": ticket.target_gen,
                    "flushing": false,
                    "closed": st.closed,
                    "active_flushers": remaining,
                    "last_completion": completion_label(completion),
                }),
            );
            completion
        }

        fn close_traced(&self, trace: &Trace) {
            let mut st = self.state.lock().expect("dirty lock poisoned");
            st.closed = true;
            trace.step(
                "close",
                (),
                json!({
                    "dirty_gen": st.dirty_gen,
                    "flushed_gen": st.flushed_gen,
                    "flushing": st.flushing,
                    "closed": true,
                }),
            );
        }
    }

    impl<V: Clone> WorkspaceProvisionCoordinator<V> {
        fn begin_ensure_traced(
            &self,
            name: &str,
            trace: &Trace,
            active_ops: &AtomicUsize,
        ) -> ProvisionDecision<V> {
            let mut st = self.state.lock().expect("provision lock poisoned");
            if st.in_flight.contains_key(name) || st.removing.contains(name) {
                return ProvisionDecision::InFlight;
            }
            if let Some(existing) = st.ready.get(name) {
                trace.step(
                    "observe_ready",
                    (),
                    json!({
                        "phase": "Ready",
                        "active_ops": active_ops.load(Ordering::SeqCst),
                        "epoch": st.next_epoch,
                        "zombie_resurrected": false,
                    }),
                );
                return ProvisionDecision::Existing(existing.clone());
            }
            st.next_epoch += 1;
            let epoch = st.next_epoch;
            st.in_flight.insert(name.to_string(), epoch);
            let ops = active_ops.fetch_add(1, Ordering::SeqCst) + 1;
            trace.step(
                "begin_provision",
                (),
                json!({
                    "phase": "Provisioning",
                    "active_ops": ops,
                    "epoch": epoch,
                    "zombie_resurrected": false,
                }),
            );
            ProvisionDecision::MustProvision(ProvisionTicket { epoch })
        }

        fn finish_success_traced(
            &self,
            name: &str,
            ticket: ProvisionTicket,
            value: V,
            trace: &Trace,
            active_ops: &AtomicUsize,
        ) {
            let mut st = self.state.lock().expect("provision lock poisoned");
            assert_eq!(st.in_flight.get(name).copied(), Some(ticket.epoch));
            st.in_flight.remove(name);
            st.ready.insert(name.to_string(), value);
            let ops = active_ops.fetch_sub(1, Ordering::SeqCst) - 1;
            trace.step(
                "finish_provision_ok",
                (),
                json!({
                    "phase": "Ready",
                    "active_ops": ops,
                    "epoch": st.next_epoch,
                    "zombie_resurrected": false,
                }),
            );
        }

        fn finish_failure_traced(
            &self,
            name: &str,
            ticket: ProvisionTicket,
            trace: &Trace,
            active_ops: &AtomicUsize,
        ) {
            let mut st = self.state.lock().expect("provision lock poisoned");
            assert_eq!(st.in_flight.get(name).copied(), Some(ticket.epoch));
            st.in_flight.remove(name);
            let ops = active_ops.fetch_sub(1, Ordering::SeqCst) - 1;
            trace.step(
                "finish_provision_fail",
                (),
                json!({
                    "phase": "Absent",
                    "active_ops": ops,
                    "epoch": st.next_epoch,
                    "zombie_resurrected": false,
                }),
            );
        }

        fn begin_remove_traced(
            &self,
            name: &str,
            trace: &Trace,
            active_ops: &AtomicUsize,
        ) -> RemoveDecision<V> {
            let mut st = self.state.lock().expect("provision lock poisoned");
            if st.in_flight.contains_key(name) || st.removing.contains(name) {
                return RemoveDecision::InFlight;
            }
            let existing = st.ready.remove(name);
            st.removing.insert(name.to_string());
            let ops = active_ops.fetch_add(1, Ordering::SeqCst) + 1;
            trace.step(
                "begin_remove",
                (),
                json!({
                    "phase": "Removing",
                    "active_ops": ops,
                    "epoch": st.next_epoch,
                    "zombie_resurrected": false,
                }),
            );
            RemoveDecision::Proceed(existing)
        }

        fn finish_remove_traced(
            &self,
            name: &str,
            trace: &Trace,
            active_ops: &AtomicUsize,
        ) {
            let mut st = self.state.lock().expect("provision lock poisoned");
            assert!(st.removing.remove(name));
            let ops = active_ops.fetch_sub(1, Ordering::SeqCst) - 1;
            trace.step(
                "finish_remove",
                (),
                json!({
                    "phase": "Absent",
                    "active_ops": ops,
                    "epoch": st.next_epoch,
                    "zombie_resurrected": false,
                }),
            );
        }

        fn bootstrap_sync_traced(
            &self,
            name: &str,
            trace: &Trace,
            active_ops: &AtomicUsize,
        ) -> ProvisionDecision<V> {
            let mut st = self.state.lock().expect("provision lock poisoned");
            if st.in_flight.contains_key(name) || st.removing.contains(name) {
                let phase = if st.removing.contains(name) {
                    "Removing"
                } else {
                    "Provisioning"
                };
                trace.step(
                    "bootstrap_sync_busy",
                    (),
                    json!({
                        "phase": phase,
                        "active_ops": active_ops.load(Ordering::SeqCst),
                        "epoch": st.next_epoch,
                        "zombie_resurrected": false,
                    }),
                );
                return ProvisionDecision::InFlight;
            }
            if let Some(existing) = st.ready.get(name) {
                trace.step(
                    "observe_ready",
                    (),
                    json!({
                        "phase": "Ready",
                        "active_ops": active_ops.load(Ordering::SeqCst),
                        "epoch": st.next_epoch,
                        "zombie_resurrected": false,
                    }),
                );
                return ProvisionDecision::Existing(existing.clone());
            }
            st.next_epoch += 1;
            let epoch = st.next_epoch;
            st.in_flight.insert(name.to_string(), epoch);
            let ops = active_ops.fetch_add(1, Ordering::SeqCst) + 1;
            trace.step(
                "begin_provision",
                (),
                json!({
                    "phase": "Provisioning",
                    "active_ops": ops,
                    "epoch": epoch,
                    "zombie_resurrected": false,
                }),
            );
            ProvisionDecision::MustProvision(ProvisionTicket { epoch })
        }
    }

    // Closed-loop Loom -> spock_trace tests (every distinct schedule verified)

    #[test]
    fn loom_spock_loop_dirty_flush_concurrent_writes_failures_and_forced_drain() {
        let distinct_traces: std::sync::Arc<StdMutex<BTreeSet<String>>> =
            std::sync::Arc::new(StdMutex::new(BTreeSet::new()));
        let schedules_explored = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));

        // Phase A: Writer + Flusher (first flush fails to exercise UnflushedFailure &
        // NewerWritesPending on concurrent write!) + Forced Close Drain.
        let traces_a = distinct_traces.clone();
        let sched_a = schedules_explored.clone();
        let mut builder = loom::model::Builder::new();
        builder.preemption_bound = Some(3);
        builder.check(move || {
            sched_a.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let trace = Trace::new();
            trace.init(json!({
                "dirty_gen": 0,
                "flushed_gen": 0,
                "active_target": 0,
                "flushing": false,
                "closed": false,
                "active_flushers": 0,
                "last_completion": "Init",
            }));

            let coord = Arc::new(DirtyFlushCoordinator::new());
            let active = Arc::new(AtomicUsize::new(0));
            coord.mark_dirty_traced(&trace);

            let c_fail = coord.clone();
            let a_fail = active.clone();
            let t_fail = trace.clone();
            let failing_flusher = thread::spawn(move || {
                if let Some(ticket) = c_fail.try_begin_flush_traced(&t_fail, &a_fail) {
                    thread::yield_now();
                    c_fail.finish_flush_traced(ticket, FlushOutcome::Failed, &t_fail, &a_fail);
                }
            });

            let c_write = coord.clone();
            let t_write = trace.clone();
            let writer = thread::spawn(move || {
                let first = c_write.mark_dirty_traced(&t_write).is_some();
                thread::yield_now();
                let second = c_write.mark_dirty_traced(&t_write).is_some();
                u64::from(first) + u64::from(second)
            });

            let c_close = coord.clone();
            let a_close = active.clone();
            let t_close = trace.clone();
            let closer = thread::spawn(move || {
                c_close.close_traced(&t_close);
                if let Some(ticket) = c_close.try_begin_flush_forced_traced(&t_close, &a_close) {
                    thread::yield_now();
                    c_close.finish_flush_traced(
                        ticket,
                        FlushOutcome::Succeeded,
                        &t_close,
                        &a_close,
                    );
                }
            });

            failing_flusher.join().unwrap();
            let extra_writes = writer.join().unwrap();
            closer.join().unwrap();

            // Final durability drain after all concurrent threads join.
            while let Some(ticket) = coord.try_begin_flush_traced(&trace, &active) {
                coord.finish_flush_traced(ticket, FlushOutcome::Succeeded, &trace, &active);
            }
            let stats = coord.stats();
            assert_eq!(stats.dirty_gen, 1 + extra_writes);
            assert_eq!(stats.flushed_gen, 1 + extra_writes);
            assert!(!stats.flushing);

            traces_a.lock().unwrap().insert(trace.text());
        });

        let collected: Vec<String> = distinct_traces.lock().unwrap().iter().cloned().collect();
        let total_schedules = schedules_explored.load(std::sync::atomic::Ordering::Relaxed);
        assert!(
            total_schedules >= 100,
            "expected deep loom exploration, only saw {total_schedules} schedules"
        );
        assert!(
            collected.len() >= 15,
            "expected many distinct linearized traces, only saw {}",
            collected.len()
        );

        let mut suite = CoverageSuite::new();
        for text in &collected {
            let matched = spock_trace::check_str(
                SYNC_CORE_FLUSH.path,
                SYNC_CORE_FLUSH.model,
                text,
            )
            .unwrap_or_else(|rej| {
                panic!("Loom interleaving violated specs/sync_core.spock (flush_safe):\n{rej}\n\nTrace:\n{text}");
            });
            suite.record(&matched);
        }

        eprintln!(
            "[loom->spock flush_safe] schedules={total_schedules} distinct_traces={} lines={} actions={:?} fields={:?} stutters={}",
            collected.len(),
            suite.lines,
            suite.action_coverage(),
            suite.field_coverage(),
            suite.stutters,
        );

        // Enforce 100% leaf action coverage, 100% state field coverage, and 0 stutters!
        suite.assert_coverage(
            &Coverage::new()
                .require_all_actions()
                .require_all_fields()
                .max_stutters(0),
        );
    }

    #[test]
    fn loom_spock_loop_workspace_ensure_remove_and_retry_races() {
        let distinct_traces: std::sync::Arc<StdMutex<BTreeSet<String>>> =
            std::sync::Arc::new(StdMutex::new(BTreeSet::new()));
        let schedules_explored = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));

        // 3 concurrent actors on the SAME workspace "demo":
        // - Thread 1: attempts provision (fails on first try, exercising failure recovery)
        // - Thread 2: attempts remove (must wait/retry if Provisioning; never breaks single-flight)
        // - Thread 3: attempts ensure (observes Ready or provisions cleanly)
        let traces_ref = distinct_traces.clone();
        let sched_ref = schedules_explored.clone();
        let mut builder = loom::model::Builder::new();
        builder.preemption_bound = Some(3);
        builder.check(move || {
            sched_ref.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let trace = Trace::new();
            trace.init(json!({
                "phase": "Absent",
                "active_ops": 0,
                "epoch": 0,
                "zombie_resurrected": false,
            }));

            let coord = Arc::new(WorkspaceProvisionCoordinator::<u32>::new());
            let active_ops = Arc::new(AtomicUsize::new(0));

            let c1 = coord.clone();
            let o1 = active_ops.clone();
            let t1_trace = trace.clone();
            let t1 = thread::spawn(move || {
                if let ProvisionDecision::MustProvision(ticket) =
                    c1.begin_ensure_traced("demo", &t1_trace, &o1)
                {
                    thread::yield_now();
                    // Simulate transient upstream failure on first attempt.
                    c1.finish_failure_traced("demo", ticket, &t1_trace, &o1);
                }
            });

            let c2 = coord.clone();
            let o2 = active_ops.clone();
            let t2_trace = trace.clone();
            let t2 = thread::spawn(move || {
                for _ in 0..2 {
                    match c2.begin_remove_traced("demo", &t2_trace, &o2) {
                        RemoveDecision::Proceed(_) => {
                            thread::yield_now();
                            c2.finish_remove_traced("demo", &t2_trace, &o2);
                            break;
                        }
                        RemoveDecision::InFlight => {
                            thread::yield_now();
                        }
                    }
                }
            });

            let c3 = coord.clone();
            let o3 = active_ops.clone();
            let t3_trace = trace.clone();
            let t3 = thread::spawn(move || {
                for _ in 0..2 {
                    match c3.bootstrap_sync_traced("demo", &t3_trace, &o3) {
                        ProvisionDecision::Existing(_) => break,
                        ProvisionDecision::MustProvision(ticket) => {
                            thread::yield_now();
                            c3.finish_success_traced("demo", ticket, 1, &t3_trace, &o3);
                            break;
                        }
                        ProvisionDecision::InFlight => {
                            thread::yield_now();
                        }
                    }
                }
            });

            t1.join().unwrap();
            t2.join().unwrap();
            t3.join().unwrap();

            // Observe Ready if still present to exercise observe_ready across schedules.
            if coord.get("demo").is_some() {
                let res = coord.begin_ensure_traced("demo", &trace, &active_ops);
                assert!(matches!(res, ProvisionDecision::Existing(_)));
            }

            assert_eq!(active_ops.load(Ordering::SeqCst), 0);
            assert!(!coord.is_busy("demo"));
            traces_ref.lock().unwrap().insert(trace.text());
        });

        let collected: Vec<String> = distinct_traces.lock().unwrap().iter().cloned().collect();
        let total_schedules = schedules_explored.load(std::sync::atomic::Ordering::Relaxed);
        assert!(
            total_schedules >= 100,
            "expected deep loom exploration, only saw {total_schedules} schedules"
        );
        assert!(
            collected.len() >= 10,
            "expected many distinct linearized workspace traces, only saw {}",
            collected.len()
        );

        let mut suite = CoverageSuite::new();
        for text in &collected {
            let matched = spock_trace::check_str(
                SYNC_CORE_WORKSPACE.path,
                SYNC_CORE_WORKSPACE.model,
                text,
            )
            .unwrap_or_else(|rej| {
                panic!("Loom interleaving violated specs/sync_core.spock (workspace_safe):\n{rej}\n\nTrace:\n{text}");
            });
            suite.record(&matched);
        }

        eprintln!(
            "[loom->spock workspace_safe] schedules={total_schedules} distinct_traces={} lines={} actions={:?} fields={:?} stutters={}",
            collected.len(),
            suite.lines,
            suite.action_coverage(),
            suite.field_coverage(),
            suite.stutters,
        );

        // Enforce 100% leaf action coverage, 100% state field coverage, and 0 stutters!
        suite.assert_coverage(
            &Coverage::new()
                .require_all_actions()
                .require_all_fields()
                .max_stutters(0),
        );

        // Negative control: verify Spock IMMEDIATELY catches the unguarded remove-during-provision bug!
        let bad_trace = Trace::new();
        bad_trace.init(json!({
            "phase": "Absent",
            "active_ops": 0,
            "epoch": 0,
            "zombie_resurrected": false,
        }));
        bad_trace.step(
            "begin_provision",
            (),
            json!({ "phase": "Provisioning", "active_ops": 1, "epoch": 1 }),
        );
        bad_trace.step(
            "begin_remove",
            (),
            json!({ "phase": "Removing", "active_ops": 2, "zombie_resurrected": true }),
        );
        spock_trace::assert_diverges(
            SYNC_CORE_WORKSPACE.path,
            SYNC_CORE_WORKSPACE.model,
            &bad_trace,
        );

        // Negative control 2: verify Spock catches stale bootstrap resurrecting Removing!
        let bad_bootstrap_trace = Trace::new();
        bad_bootstrap_trace.init(json!({
            "phase": "Absent",
            "active_ops": 0,
            "epoch": 0,
            "zombie_resurrected": false,
        }));
        bad_bootstrap_trace.step(
            "begin_remove",
            (),
            json!({ "phase": "Removing", "active_ops": 1, "epoch": 0 }),
        );
        bad_bootstrap_trace.step(
            "bootstrap_sync_busy",
            (),
            json!({ "phase": "Ready", "active_ops": 0, "zombie_resurrected": true }),
        );
        spock_trace::assert_diverges(
            SYNC_CORE_WORKSPACE.path,
            SYNC_CORE_WORKSPACE.model,
            &bad_bootstrap_trace,
        );
    }

    // Focused unit-level exhaustive loom tests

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
    fn loom_snapshot_slot_and_blob_cache_never_retain_stale_evicted_oid() {
        loom::model(|| {
            // Models ReadOnlyGitRepo::reload_snapshot() + read_blob() fix:
            // Reader must only insert into cache if oid is still in current snapshot.
            let slot = Arc::new(SnapshotSlot::new(1u32)); // active oid = 1
            let cache = Arc::new(RwLock::new(HashSet::<u32>::new()));

            let s_swap = slot.clone();
            let c_swap = cache.clone();
            let swapper = thread::spawn(move || {
                s_swap.swap(2u32);
                let mut guard = c_swap.write().unwrap();
                guard.retain(|&oid| oid == 2);
            });

            let s_read = slot.clone();
            let c_read = cache.clone();
            let reader = thread::spawn(move || {
                let oid = *s_read.load();
                thread::yield_now(); // simulate git cat-file blob I/O
                let mut guard = c_read.write().unwrap();
                // Check current snapshot UNDER cache write lock before inserting!
                if *s_read.load() == oid {
                    guard.insert(oid);
                }
            });

            swapper.join().unwrap();
            reader.join().unwrap();
            let final_cache = cache.read().unwrap();
            assert!(
                !final_cache.contains(&1u32),
                "evicted stale oid 1 was re-inserted into blob cache!"
            );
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
    fn loom_dirty_flush_failed_secret_scan_distinguishes_newer_writes() {
        loom::model(|| {
            let coord = Arc::new(DirtyFlushCoordinator::new());
            coord.mark_dirty();

            let c_flush = coord.clone();
            let c_write = coord.clone();

            let flusher = thread::spawn(move || {
                if let Some(ticket) = c_flush.try_begin_flush() {
                    thread::yield_now();
                    c_flush.finish_flush(ticket, FlushOutcome::Failed)
                } else {
                    FlushCompletion::UpToDate
                }
            });
            let writer = thread::spawn(move || {
                c_write.mark_dirty();
            });

            let completion = flusher.join().unwrap();
            writer.join().unwrap();

            assert!(matches!(
                completion,
                FlushCompletion::NewerWritesPending | FlushCompletion::UnflushedFailure
            ));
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
                if let ProvisionDecision::MustProvision(ticket) = d {
                    thread::yield_now();
                    c1.finish_success("demo", ticket, 1);
                }
                d
            });
            let t2 = thread::spawn(move || {
                let d = c2.begin_ensure("demo");
                if let ProvisionDecision::MustProvision(ticket) = d {
                    thread::yield_now();
                    c2.finish_success("demo", ticket, 2);
                }
                d
            });

            let r1 = t1.join().unwrap();
            let r2 = t2.join().unwrap();

            let winners = [r1, r2]
                .into_iter()
                .filter(|r| matches!(r, ProvisionDecision::MustProvision(_)))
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
                if let ProvisionDecision::MustProvision(ticket) = c1.begin_ensure("demo") {
                    thread::yield_now();
                    c1.finish_failure("demo", ticket);
                }
            });
            let t2 = thread::spawn(move || {
                if let ProvisionDecision::MustProvision(ticket) = c2.begin_ensure("demo") {
                    c2.finish_success("demo", ticket, 42);
                }
            });

            t1.join().unwrap();
            t2.join().unwrap();

            if coord.get("demo").is_none() {
                let ProvisionDecision::MustProvision(ticket) = coord.begin_ensure("demo") else {
                    panic!("expected MustProvision on clean retry");
                };
                coord.finish_success("demo", ticket, 99);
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
                let ProvisionDecision::MustProvision(ticket) = c1.begin_ensure("alpha") else {
                    panic!("alpha must provision");
                };
                thread::yield_now();
                c1.finish_success("alpha", ticket, 1);
            });
            let t2 = thread::spawn(move || {
                let ProvisionDecision::MustProvision(ticket) = c2.begin_ensure("beta") else {
                    panic!("beta must provision");
                };
                thread::yield_now();
                c2.finish_success("beta", ticket, 2);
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
            let waiter_state = Arc::new(Mutex::new((false, false)));

            let ProvisionDecision::MustProvision(ticket) = coord.begin_ensure("demo") else {
                panic!("initial provision must win");
            };

            let c_win = coord.clone();
            let w_win = waiter_state.clone();
            let winner = thread::spawn(move || {
                c_win.finish_success("demo", ticket, 7);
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
                        ProvisionDecision::MustProvision(t) => {
                            c_wait.finish_success("demo", t, 8);
                            observed = Some(8);
                            break;
                        }
                        ProvisionDecision::InFlight => {
                            {
                                let mut st = w_wait.lock().unwrap();
                                st.0 = true;
                            }
                            if !c_wait.is_busy("demo") {
                                continue;
                            }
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
    fn loom_bootstrap_sync_never_resurrects_removing_or_duplicates_inflight() {
        loom::model(|| {
            let coord = Arc::new(WorkspaceProvisionCoordinator::<u32>::new());
            assert!(coord.try_insert_ready("demo".to_string(), 1));

            let c_rm = coord.clone();
            let remover = thread::spawn(move || {
                if let RemoveDecision::Proceed(existing) = c_rm.begin_remove("demo") {
                    assert_eq!(existing, Some(1));
                    thread::yield_now();
                    // While removal is active, try_insert_ready must reject resurrection.
                    assert!(!c_rm.try_insert_ready("demo".to_string(), 99));
                    c_rm.finish_remove("demo");
                }
            });

            let c_boot = coord.clone();
            let bootstrapper = thread::spawn(move || match c_boot.begin_ensure("demo") {
                ProvisionDecision::Existing(v) => assert_eq!(v, 1),
                ProvisionDecision::InFlight => {}
                ProvisionDecision::MustProvision(ticket) => {
                    // Only possible after remover finished cleanly.
                    c_boot.finish_success("demo", ticket, 2);
                }
            });

            remover.join().unwrap();
            bootstrapper.join().unwrap();
            assert!(!coord.is_busy("demo"));
        });
    }

    #[test]
    fn loom_dirty_flush_shutdown_drain_under_concurrent_writers_and_failures() {
        loom::model(|| {
            let coord = Arc::new(DirtyFlushCoordinator::new());
            coord.mark_dirty();

            let c_bg = coord.clone();
            let bg = thread::spawn(move || {
                if let Some(ticket) = c_bg.try_begin_flush() {
                    thread::yield_now();
                    // First background flush fails (e.g. transient network/auth error).
                    c_bg.finish_flush(ticket, FlushOutcome::Failed);
                }
            });

            let c_writer = coord.clone();
            let writer = thread::spawn(move || c_writer.mark_dirty().is_some());

            let c_shutdown = coord.clone();
            let shutdown = thread::spawn(move || {
                c_shutdown.close();
                // Drain until no pending work or no active flush.
                for _ in 0..4 {
                    if let Some(ticket) = c_shutdown.try_begin_flush_forced() {
                        c_shutdown.finish_flush(ticket, FlushOutcome::Succeeded);
                        if !c_shutdown.has_pending_work() {
                            break;
                        }
                    } else {
                        thread::yield_now();
                    }
                }
            });

            bg.join().unwrap();
            let accepted = writer.join().unwrap();
            shutdown.join().unwrap();

            // Final post-join drain guarantees durability for every accepted write.
            while let Some(ticket) = coord.try_begin_flush() {
                coord.finish_flush(ticket, FlushOutcome::Succeeded);
            }
            let stats = coord.stats();
            let expected = 1 + u64::from(accepted);
            assert_eq!(stats.dirty_gen, expected);
            assert_eq!(stats.flushed_gen, expected);
            assert!(!stats.flushing);
            assert!(coord.is_closed());
        });
    }

    #[test]
    fn loom_dirty_flush_interleaved_unlink_truncate_secret_recovery() {
        // Simulates a secret write blocked by secretscan, followed by concurrent
        // remediating unlink/truncate and forced flush recovery — verifies mutual
        // exclusion, zero lost remediating writes, and exact final durability.
        loom::model(|| {
            let coord = Arc::new(DirtyFlushCoordinator::new());
            let active_flushes = Arc::new(AtomicUsize::new(0));
            let remediated = Arc::new(loom::sync::atomic::AtomicBool::new(false));

            // Initial tainted write triggers dirty_gen = 1.
            coord.mark_dirty();

            let c_flush = coord.clone();
            let f_active = active_flushes.clone();
            let f_rem = remediated.clone();
            let flusher = thread::spawn(move || {
                for _ in 0..2 {
                    if let Some(ticket) = c_flush.try_begin_flush() {
                        assert_eq!(f_active.fetch_add(1, Ordering::SeqCst), 0);
                        thread::yield_now();
                        let outcome = if f_rem.load(Ordering::Acquire) {
                            FlushOutcome::Succeeded
                        } else {
                            FlushOutcome::Failed
                        };
                        assert_eq!(f_active.fetch_sub(1, Ordering::SeqCst), 1);
                        c_flush.finish_flush(ticket, outcome);
                    } else {
                        thread::yield_now();
                    }
                }
            });

            let c_fix = coord.clone();
            let r_rem = remediated.clone();
            let remediator = thread::spawn(move || {
                // Remediate (truncate/unlink secret) and mark dirty (dirty_gen = 2).
                r_rem.store(true, Ordering::Release);
                c_fix.mark_dirty();
            });

            flusher.join().unwrap();
            remediator.join().unwrap();

            // Final post-join forced flush drain MUST succeed and flush dirty_gen == 2.
            if let Some(ticket) = coord.try_begin_flush_forced() {
                assert_eq!(active_flushes.fetch_add(1, Ordering::SeqCst), 0);
                assert!(remediated.load(Ordering::Acquire));
                assert_eq!(active_flushes.fetch_sub(1, Ordering::SeqCst), 1);
                coord.finish_flush(ticket, FlushOutcome::Succeeded);
            }
            let stats = coord.stats();
            assert_eq!(stats.dirty_gen, 2);
            assert_eq!(stats.flushed_gen, 2);
            assert!(!stats.flushing);
            assert!(!coord.has_pending_work());
        });
    }
}
