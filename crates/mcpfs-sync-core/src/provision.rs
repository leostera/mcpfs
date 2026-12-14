use std::collections::{HashMap, HashSet};

use crate::sync_primitives::Mutex;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceEntry<V> {
    pub name: String,
    pub value: V,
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
pub(crate) struct ProvisionState<V> {
    pub(crate) next_epoch: u64,
    pub(crate) ready: HashMap<String, V>,
    pub(crate) in_flight: HashMap<String, u64>,
    pub(crate) removing: HashSet<String>,
}

/// Single-flight coordinator for lazy `mkdir /Users/Shared/mcpfs/workspace/<name>`
/// and mutually-exclusive `remove_workspace(<name>)`.
#[derive(Debug)]
pub struct WorkspaceProvisionCoordinator<V: Clone> {
    pub(crate) state: Mutex<ProvisionState<V>>,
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
