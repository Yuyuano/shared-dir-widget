//! Offline backoff state machine helpers.

use std::time::Duration;

#[derive(Clone, Debug)]
pub struct Backoff {
    sequence: Vec<u64>,
    attempt: usize,
}

impl Backoff {
    pub fn new(sequence: Vec<u64>) -> Self {
        Self {
            sequence: if sequence.is_empty() {
                vec![5, 10, 20, 40, 60]
            } else {
                sequence
            },
            attempt: 0,
        }
    }

    /// Delay for the next retry. The sequence is capped at its last value.
    pub fn next_delay(&mut self) -> Duration {
        let seconds = self
            .sequence
            .get(self.attempt)
            .copied()
            .unwrap_or_else(|| *self.sequence.last().unwrap_or(&60));
        if self.attempt + 1 < self.sequence.len() {
            self.attempt += 1;
        }
        Duration::from_secs(seconds)
    }

    pub fn reset(&mut self) {
        self.attempt = 0;
    }

    pub fn attempt(&self) -> usize {
        self.attempt
    }

    pub fn current_seconds(&self) -> u64 {
        self.sequence
            .get(self.attempt)
            .copied()
            .unwrap_or_else(|| *self.sequence.last().unwrap_or(&60))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn follows_and_caps_the_sequence() {
        let mut backoff = Backoff::new(vec![5, 10, 20, 40, 60]);
        let delays: Vec<u64> = (0..8).map(|_| backoff.next_delay().as_secs()).collect();
        assert_eq!(delays, vec![5, 10, 20, 40, 60, 60, 60, 60]);
    }

    #[test]
    fn reset_starts_over() {
        let mut backoff = Backoff::new(vec![5, 10]);
        assert_eq!(backoff.next_delay().as_secs(), 5);
        assert_eq!(backoff.next_delay().as_secs(), 10);
        backoff.reset();
        assert_eq!(backoff.next_delay().as_secs(), 5);
    }

    #[test]
    fn empty_sequence_falls_back_to_default() {
        let mut backoff = Backoff::new(Vec::new());
        assert_eq!(backoff.next_delay().as_secs(), 5);
    }
}
