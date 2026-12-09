//! Exhaustive concurrency permutation tests powered by `loom`.
//! Mirrors the exact algorithms in `mcpfs::sync_core` under loom's scheduler so
//! every `cargo gc test` run verifies race-freedom (and `RUSTFLAGS="--cfg loom"
//! cargo gc test --lib` also exercises `sync_core` directly with loom primitives).

use std::collections::{HashMap, HashSet};

use loom::sync::{Arc, Mutex, RwLock};
use loom::thread;

#[derive(Default)]
struct DirtyState {
    dirty_gen: u64,
    flushed_gen: u64,
    flushing: bool,
}

#[derive(Default)]
struct DirtyCoord {
    state: Mutex<DirtyState>,
}

impl DirtyCoord {
    fn mark_dirty(&self) {
        let mut st = self.state.lock().unwrap();
        st.dirty_gen += 1;
    }

    fn try_begin_flush(&self) -> Option<u64> {
        let mut st = self.state.lock().unwrap();
        if st.flushing || st.dirty_gen == st.flushed_gen {
            return None;
        }
        st.flushing = true;
        Some(st.dirty_gen)
    }

    fn finish_flush(&self, target: u64, ok: bool) -> bool {
        let mut st = self.state.lock().unwrap();
        assert!(st.flushing);
        st.flushing = false;
        if ok && target > st.flushed_gen {
            st.flushed_gen = target;
        }
        st.dirty_gen > st.flushed_gen
    }
}

#[test]
fn loom_snapshot_swap_never_tears_under_concurrent_readers() {
    loom::model(|| {
        let slot = Arc::new(RwLock::new(Arc::new((1u64, 1u64))));
        let w = slot.clone();
        let r = slot.clone();

        let writer = thread::spawn(move || {
            *w.write().unwrap() = Arc::new((2, 2));
        });
        let reader = thread::spawn(move || {
            let snap = r.read().unwrap().clone();
            assert_eq!(snap.0, snap.1);
        });

        writer.join().unwrap();
        reader.join().unwrap();
        assert_eq!(*slot.read().unwrap().as_ref(), (2, 2));
    });
}

#[test]
fn loom_dirty_flush_never_drops_concurrent_write_and_enforces_mutual_exclusion() {
    loom::model(|| {
        let coord = Arc::new(DirtyCoord::default());
        coord.mark_dirty();

        let active_flushes = Arc::new(loom::sync::atomic::AtomicUsize::new(0));

        let c_f1 = coord.clone();
        let af1 = active_flushes.clone();
        let flusher1 = thread::spawn(move || {
            if let Some(target) = c_f1.try_begin_flush() {
                let prev = af1.fetch_add(1, loom::sync::atomic::Ordering::SeqCst);
                assert_eq!(prev, 0, "two flushes overlapped!");
                thread::yield_now();
                af1.fetch_sub(1, loom::sync::atomic::Ordering::SeqCst);
                c_f1.finish_flush(target, true);
            }
        });

        let c_f2 = coord.clone();
        let af2 = active_flushes.clone();
        let flusher2 = thread::spawn(move || {
            if let Some(target) = c_f2.try_begin_flush() {
                let prev = af2.fetch_add(1, loom::sync::atomic::Ordering::SeqCst);
                assert_eq!(prev, 0, "two flushes overlapped!");
                af2.fetch_sub(1, loom::sync::atomic::Ordering::SeqCst);
                c_f2.finish_flush(target, true);
            }
        });

        let c_w = coord.clone();
        let writer = thread::spawn(move || {
            c_w.mark_dirty();
        });

        flusher1.join().unwrap();
        flusher2.join().unwrap();
        writer.join().unwrap();

        // Final drain guarantees all writes (dirty_gen == 2) are flushed!
        while let Some(target) = coord.try_begin_flush() {
            coord.finish_flush(target, true);
        }
        let st = coord.state.lock().unwrap();
        assert_eq!(st.dirty_gen, 2);
        assert_eq!(st.flushed_gen, 2);
        assert!(!st.flushing);
    });
}

type SharedWorkspaceState = Arc<Mutex<(HashMap<String, u32>, HashSet<String>)>>;

#[test]
fn loom_workspace_provision_single_flight_race() {
    loom::model(|| {
        let state: SharedWorkspaceState = Arc::new(Mutex::new((HashMap::new(), HashSet::new())));
        let wins = Arc::new(loom::sync::atomic::AtomicUsize::new(0));

        let spawn_caller =
            |s: SharedWorkspaceState, w: Arc<loom::sync::atomic::AtomicUsize>| {
            thread::spawn(move || {
                let won = {
                    let mut guard = s.lock().unwrap();
                    if guard.0.contains_key("demo") || guard.1.contains("demo") {
                        false
                    } else {
                        guard.1.insert("demo".to_string());
                        true
                    }
                };
                if won {
                    w.fetch_add(1, loom::sync::atomic::Ordering::SeqCst);
                    thread::yield_now();
                    let mut guard = s.lock().unwrap();
                    guard.1.remove("demo");
                    guard.0.insert("demo".to_string(), 1);
                }
            })
        };

        let t1 = spawn_caller(state.clone(), wins.clone());
        let t2 = spawn_caller(state.clone(), wins.clone());
        t1.join().unwrap();
        t2.join().unwrap();

        assert_eq!(wins.load(loom::sync::atomic::Ordering::SeqCst), 1);
        assert_eq!(state.lock().unwrap().0.get("demo"), Some(&1));
    });
}
