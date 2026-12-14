use crate::sync_primitives::Mutex;

#[derive(Debug, Default)]
pub(crate) struct DirtyState {
    pub(crate) dirty_gen: u64,
    pub(crate) flushed_gen: u64,
    pub(crate) flushing: bool,
    pub(crate) closed: bool,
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

/// Serializes debounced flush execution while guaranteeing no concurrent write
/// is ever dropped between `mark_dirty()` and `finish_flush()`.
#[derive(Debug)]
pub struct DirtyFlushCoordinator {
    pub(crate) state: Mutex<DirtyState>,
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
