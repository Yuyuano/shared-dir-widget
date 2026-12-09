//! Scheduling helpers shared by the engine and tests.

use crate::model::ScanState;
use std::time::{Duration, Instant};

#[derive(Clone, Debug)]
pub struct FullScanSchedule {
    interval: Duration,
    next: Instant,
}

impl FullScanSchedule {
    pub fn new(interval: Duration) -> Self {
        Self {
            interval,
            next: Instant::now() + interval,
        }
    }

    pub fn due(&self, now: Instant) -> bool {
        now >= self.next
    }

    pub fn mark_done(&mut self, now: Instant) {
        self.next = now + self.interval;
    }

    pub fn force(&mut self, now: Instant) {
        self.next = now;
    }

    pub fn next_at(&self) -> Instant {
        self.next
    }

    pub fn interval(&self) -> Duration {
        self.interval
    }
}

/// Aggregate per-root states into the single state shown in the UI.
pub fn aggregate_state(states: &[ScanState]) -> ScanState {
    if states.is_empty() {
        return ScanState::Idle;
    }
    if states
        .iter()
        .any(|state| matches!(state, ScanState::Indexing))
    {
        return ScanState::Indexing;
    }
    if states
        .iter()
        .any(|state| matches!(state, ScanState::Offline))
    {
        return ScanState::Offline;
    }
    ScanState::Online
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn schedule_uses_monotonic_deadlines() {
        let now = Instant::now();
        let mut schedule = FullScanSchedule::new(Duration::from_secs(300));
        assert!(!schedule.due(now));
        schedule.force(now);
        assert!(schedule.due(now));
        schedule.mark_done(now);
        assert!(!schedule.due(now));
        assert!(schedule.due(now + Duration::from_secs(301)));
    }

    #[test]
    fn aggregates_states_by_priority() {
        assert_eq!(aggregate_state(&[]), ScanState::Idle);
        assert_eq!(
            aggregate_state(&[ScanState::Online, ScanState::Online]),
            ScanState::Online
        );
        assert_eq!(
            aggregate_state(&[ScanState::Online, ScanState::Offline]),
            ScanState::Offline
        );
        assert_eq!(
            aggregate_state(&[ScanState::Offline, ScanState::Indexing]),
            ScanState::Indexing
        );
    }
}
