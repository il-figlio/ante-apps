//! The one-recording-at-a-time state machine, free of hardware so it can be tested.
//!
//! idle -> recording -> processing -> idle. `start` fails while anything is active (one recording at a time,
//! anywhere in the app). `cancel` returns to idle from any state and invalidates the running take, so a
//! transcription that finishes afterwards is discarded and never delivered (Parrot: cancelled results never
//! reach the terminal).
use crate::VoiceError;
use std::sync::Mutex;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    Idle,
    Recording,
    Processing,
}

/// Identifies one take. A ticket from before a `cancel` is stale.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Ticket(u64);

#[derive(Default)]
struct Inner {
    phase: Option<Phase>,
    take: u64,
}

#[derive(Default)]
pub struct Session {
    inner: Mutex<Inner>,
}

impl Session {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn phase(&self) -> Phase {
        self.inner.lock().unwrap().phase.unwrap_or(Phase::Idle)
    }

    /// idle -> recording. `Err(Busy)` when a take is already recording or processing.
    pub fn start(&self) -> Result<Ticket, VoiceError> {
        let mut s = self.inner.lock().unwrap();
        if s.phase.unwrap_or(Phase::Idle) != Phase::Idle {
            return Err(VoiceError::Busy);
        }
        s.take += 1;
        s.phase = Some(Phase::Recording);
        Ok(Ticket(s.take))
    }

    /// recording -> processing. False when the ticket is stale or the take is not recording.
    pub fn begin_processing(&self, t: Ticket) -> bool {
        let mut s = self.inner.lock().unwrap();
        if s.take == t.0 && s.phase == Some(Phase::Recording) {
            s.phase = Some(Phase::Processing);
            true
        } else {
            false
        }
    }

    /// processing -> idle. True only if the ticket is still current: the result may then be delivered.
    pub fn complete(&self, t: Ticket) -> bool {
        let mut s = self.inner.lock().unwrap();
        if s.take == t.0 && s.phase == Some(Phase::Processing) {
            s.phase = Some(Phase::Idle);
            true
        } else {
            false
        }
    }

    /// Any state -> idle, invalidating the current take. True if there was something to cancel.
    pub fn cancel(&self) -> bool {
        let mut s = self.inner.lock().unwrap();
        let was = s.phase.unwrap_or(Phase::Idle) != Phase::Idle;
        s.take += 1;
        s.phase = Some(Phase::Idle);
        was
    }

    /// A take that failed (capture or transcription error): back to idle if the ticket is still current.
    pub fn fail(&self, t: Ticket) {
        let mut s = self.inner.lock().unwrap();
        if s.take == t.0 {
            s.phase = Some(Phase::Idle);
        }
    }

    pub fn is_current(&self, t: Ticket) -> bool {
        let s = self.inner.lock().unwrap();
        s.take == t.0 && s.phase.unwrap_or(Phase::Idle) != Phase::Idle
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_second_start_is_refused_while_recording_or_processing() {
        let s = Session::new();
        let t = s.start().unwrap();
        assert_eq!(s.start(), Err(VoiceError::Busy));
        assert!(s.begin_processing(t));
        assert_eq!(s.start(), Err(VoiceError::Busy));
        assert!(s.complete(t));
        assert_eq!(s.phase(), Phase::Idle);
        s.start().unwrap();
    }

    #[test]
    fn cancel_during_processing_discards_the_result() {
        let s = Session::new();
        let t = s.start().unwrap();
        assert!(s.begin_processing(t));
        assert!(s.cancel());
        assert!(!s.complete(t), "the stale take must not deliver");
        assert_eq!(s.phase(), Phase::Idle);
        // and a new take is unaffected by the stale ticket
        let t2 = s.start().unwrap();
        assert!(!s.complete(t));
        assert!(s.begin_processing(t2));
        assert!(s.complete(t2));
    }

    #[test]
    fn cancel_while_recording_blocks_finishing_it() {
        let s = Session::new();
        let t = s.start().unwrap();
        assert!(s.cancel());
        assert!(!s.begin_processing(t));
        assert!(!s.cancel(), "nothing left to cancel");
    }

    #[test]
    fn complete_needs_processing_and_failure_returns_to_idle() {
        let s = Session::new();
        let t = s.start().unwrap();
        assert!(!s.complete(t));
        s.fail(t);
        assert_eq!(s.phase(), Phase::Idle);
        let t2 = s.start().unwrap();
        s.fail(t);
        assert_eq!(s.phase(), Phase::Recording, "a stale failure does not end the new take");
        assert!(s.is_current(t2));
    }
}
