//! Pure state machine for the Linux screen-capture backend.
//!
//! The backend owns three resources: a portal session, a PipeWire worker thread
//! and an IPC channel. Their teardown has to be provable without a portal or
//! hardware, so this module models the lifecycle and the cleanup it demands
//! without touching any of those resources.
//!
//! # Cleanup ordering
//!
//! [`transition`] reports [`Cleanup`] actions in the exact order they must be
//! executed. Tearing down a live capture is:
//!
//! 1. [`Cleanup::QuitLoop`] – ask the worker loop to stop producing frames.
//! 2. [`Cleanup::CloseSession`] – close the portal session that owns the stream.
//! 3. [`Cleanup::UnregisterChannel`] – remove the IPC channel.
//! 4. [`Cleanup::JoinWorker`] – join the worker thread once it has exited.
//!
//! `JoinWorker` is only reported after [`Event::WorkerExited`], so it can never
//! race a still-running thread. A capture that stops before the portal is ready
//! only ever had a session, so it only reports [`Cleanup::CloseSession`].

/// Lifecycle of one capture session.
///
/// `Starting`, `Active` and `Stopping` all carry the id of the session they
/// belong to; [`State::id`] exposes it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum State {
    /// No capture session exists.
    #[default]
    Idle,
    /// `Start` was accepted and the portal session is being established.
    Starting { id: u64 },
    /// The portal is ready; the worker and channel are live.
    Active { id: u64 },
    /// Teardown was requested; waiting for the worker to exit.
    Stopping { id: u64 },
}

impl State {
    /// The id of the session this state belongs to, if any.
    ///
    /// Used by the model's tests today; the manager addresses the session by its
    /// handle id.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn id(&self) -> Option<u64> {
        match *self {
            State::Idle => None,
            State::Starting { id } | State::Active { id } | State::Stopping { id } => Some(id),
        }
    }
}

/// Something that happened to the capture backend.
///
/// Only [`Event::Start`] carries an id; every other event implicitly acts on
/// the current session (the id in the current [`State`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Event {
    /// Begin a capture session with this id.
    Start { id: u64 },
    /// The portal granted the screen-cast session.
    PortalReady,
    /// The portal refused or cancelled the request.
    PortalCancelled,
    /// Stop the current capture.
    Stop,
    /// The IPC channel to the worker closed.
    ///
    /// The manager tears down explicitly today, so it does not observe this yet;
    /// the model keeps the transition tested for when it does.
    #[allow(dead_code)]
    ChannelClosed,
    /// The PipeWire worker thread exited.
    WorkerExited,
}

/// A cleanup action the caller must perform, in the order returned.
///
/// The order is stable and part of the contract: quit the loop, close the
/// session, unregister the channel, then join the worker. See the module docs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Cleanup {
    /// Close the portal session.
    CloseSession,
    /// Ask the worker loop to quit.
    QuitLoop,
    /// Join the worker thread (only after it exited).
    JoinWorker,
    /// Unregister the IPC channel.
    UnregisterChannel,
}

/// Why an event was rejected.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TransitionError {
    /// Static, human-readable reason.
    pub reason: &'static str,
}

impl TransitionError {
    const fn new(reason: &'static str) -> Self {
        Self { reason }
    }
}

/// Apply `event` to `state`.
///
/// Returns the next state and the cleanup actions to run, in order, or an
/// error explaining why the event is not valid now. On error the caller's
/// state is unchanged: `state` was passed by value and nothing is returned to
/// replace it with.
pub fn transition(state: State, event: Event) -> Result<(State, Vec<Cleanup>), TransitionError> {
    use Cleanup::{CloseSession, JoinWorker, QuitLoop, UnregisterChannel};
    use Event::{ChannelClosed, PortalCancelled, PortalReady, Start, Stop, WorkerExited};
    use State::{Active, Idle, Starting, Stopping};

    match (state, event) {
        // ---- Idle: only Start is meaningful. ----
        (Idle, Start { id }) => Ok((Starting { id }, Vec::new())),
        (Idle, _) => Err(TransitionError::new("no capture in progress")),

        // ---- Starting: the portal session is being established. ----
        // Neither the worker nor the channel exists yet, so neither can have
        // exited or closed.
        (Starting { id }, Start { id: next }) => {
            if id == next {
                Err(TransitionError::new("already starting"))
            } else {
                Err(TransitionError::new("session id mismatch"))
            }
        }
        (Starting { id }, PortalReady) => Ok((Active { id }, Vec::new())),
        (Starting { .. }, PortalCancelled) => Ok((Idle, vec![CloseSession])),
        (Starting { .. }, Stop) => Ok((Idle, vec![CloseSession])),
        (Starting { .. }, ChannelClosed) => Err(TransitionError::new("channel not open")),
        (Starting { .. }, WorkerExited) => {
            Err(TransitionError::new("worker cannot exit before ready"))
        }

        // ---- Active: session, worker and channel are all live. ----
        // The explicit rule for this pair wins over the generic id-mismatch
        // rule: a Start while active always reports "already capturing".
        (Active { .. }, Start { .. }) => Err(TransitionError::new("already capturing")),
        // The portal lifecycle already completed when we became active.
        (Active { .. }, PortalReady) | (Active { .. }, PortalCancelled) => {
            Err(TransitionError::new("portal already ready"))
        }
        (Active { id }, Stop) | (Active { id }, ChannelClosed) => Ok((
            Stopping { id },
            vec![QuitLoop, CloseSession, UnregisterChannel],
        )),
        // A worker may only exit after a stop was requested; otherwise the
        // teardown sequence would be skipped.
        (Active { .. }, WorkerExited) => Err(TransitionError::new("worker exited without stop")),

        // ---- Stopping: teardown requested, waiting for the worker to exit. ----
        (Stopping { id }, Start { id: next }) => {
            if id == next {
                Err(TransitionError::new("still stopping"))
            } else {
                Err(TransitionError::new("session id mismatch"))
            }
        }
        // Idempotent: the first Stop already reported the cleanup actions.
        (Stopping { id }, Stop) => Ok((Stopping { id }, Vec::new())),
        // The channel was already unregistered; its close needs no new work.
        (Stopping { id }, ChannelClosed) => Ok((Stopping { id }, Vec::new())),
        (Stopping { .. }, PortalReady) | (Stopping { .. }, PortalCancelled) => {
            Err(TransitionError::new("already stopping"))
        }
        (Stopping { .. }, WorkerExited) => Ok((Idle, vec![JoinWorker])),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The reason an invalid transition was rejected.
    fn err(state: State, event: Event) -> &'static str {
        match transition(state, event) {
            Ok(next) => panic!("expected {:?} from {:?} to fail, got {:?}", event, state, next),
            Err(e) => e.reason,
        }
    }

    #[test]
    fn idle_start_enters_starting() {
        assert_eq!(
            transition(State::Idle, Event::Start { id: 1 }),
            Ok((State::Starting { id: 1 }, vec![]))
        );
    }

    #[test]
    fn starting_portal_ready_enters_active() {
        assert_eq!(
            transition(State::Starting { id: 2 }, Event::PortalReady),
            Ok((State::Active { id: 2 }, vec![]))
        );
    }

    #[test]
    fn starting_portal_cancelled_closes_session_only() {
        assert_eq!(
            transition(State::Starting { id: 3 }, Event::PortalCancelled),
            Ok((State::Idle, vec![Cleanup::CloseSession]))
        );
    }

    #[test]
    fn starting_stop_before_ready_closes_session_only() {
        assert_eq!(
            transition(State::Starting { id: 4 }, Event::Stop),
            Ok((State::Idle, vec![Cleanup::CloseSession]))
        );
    }

    #[test]
    fn active_stop_orders_cleanup() {
        assert_eq!(
            transition(State::Active { id: 5 }, Event::Stop),
            Ok((
                State::Stopping { id: 5 },
                vec![
                    Cleanup::QuitLoop,
                    Cleanup::CloseSession,
                    Cleanup::UnregisterChannel
                ],
            ))
        );
    }

    #[test]
    fn active_channel_closed_behaves_like_stop() {
        assert_eq!(
            transition(State::Active { id: 6 }, Event::ChannelClosed),
            transition(State::Active { id: 6 }, Event::Stop),
        );
        assert_eq!(
            transition(State::Active { id: 6 }, Event::ChannelClosed),
            Ok((
                State::Stopping { id: 6 },
                vec![
                    Cleanup::QuitLoop,
                    Cleanup::CloseSession,
                    Cleanup::UnregisterChannel
                ],
            ))
        );
    }

    #[test]
    fn stopping_worker_exited_joins_worker() {
        assert_eq!(
            transition(State::Stopping { id: 7 }, Event::WorkerExited),
            Ok((State::Idle, vec![Cleanup::JoinWorker]))
        );
    }

    #[test]
    fn stopping_stop_is_idempotent() {
        let state = State::Stopping { id: 8 };
        assert_eq!(transition(state, Event::Stop), Ok((state, vec![])));
        // Still idempotent afterwards.
        assert_eq!(transition(state, Event::Stop), Ok((state, vec![])));
    }

    #[test]
    fn active_start_is_rejected() {
        assert_eq!(
            err(State::Active { id: 1 }, Event::Start { id: 1 }),
            "already capturing"
        );
        // The explicit Active + Start rule wins even when the id differs.
        assert_eq!(
            err(State::Active { id: 1 }, Event::Start { id: 2 }),
            "already capturing"
        );
    }

    #[test]
    fn idle_rejects_everything_but_start() {
        for event in [
            Event::PortalReady,
            Event::PortalCancelled,
            Event::Stop,
            Event::ChannelClosed,
            Event::WorkerExited,
        ] {
            assert_eq!(err(State::Idle, event), "no capture in progress");
        }
    }

    #[test]
    fn starting_rejects_worker_exit() {
        assert_eq!(
            err(State::Starting { id: 1 }, Event::WorkerExited),
            "worker cannot exit before ready"
        );
    }

    #[test]
    fn starting_rejects_channel_close() {
        assert_eq!(
            err(State::Starting { id: 1 }, Event::ChannelClosed),
            "channel not open"
        );
    }

    #[test]
    fn id_mismatch_is_rejected() {
        assert_eq!(
            err(State::Starting { id: 1 }, Event::Start { id: 2 }),
            "session id mismatch"
        );
        assert_eq!(
            err(State::Stopping { id: 1 }, Event::Start { id: 2 }),
            "session id mismatch"
        );
    }

    #[test]
    fn repeated_start_is_rejected() {
        assert_eq!(
            err(State::Starting { id: 1 }, Event::Start { id: 1 }),
            "already starting"
        );
        assert_eq!(
            err(State::Stopping { id: 1 }, Event::Start { id: 1 }),
            "still stopping"
        );
    }

    #[test]
    fn active_rejects_portal_events_and_worker_exit() {
        assert_eq!(
            err(State::Active { id: 1 }, Event::PortalReady),
            "portal already ready"
        );
        assert_eq!(
            err(State::Active { id: 1 }, Event::PortalCancelled),
            "portal already ready"
        );
        assert_eq!(
            err(State::Active { id: 1 }, Event::WorkerExited),
            "worker exited without stop"
        );
    }

    #[test]
    fn stopping_channel_close_is_a_no_op() {
        let state = State::Stopping { id: 1 };
        assert_eq!(
            transition(state, Event::ChannelClosed),
            Ok((state, vec![]))
        );
    }

    #[test]
    fn stopping_rejects_portal_events() {
        assert_eq!(
            err(State::Stopping { id: 1 }, Event::PortalReady),
            "already stopping"
        );
        assert_eq!(
            err(State::Stopping { id: 1 }, Event::PortalCancelled),
            "already stopping"
        );
    }

    #[test]
    fn invalid_transition_leaves_state_unchanged() {
        let mut state = State::Active { id: 9 };
        assert!(transition(state, Event::PortalReady).is_err());
        // The rejected event did not move the machine.
        assert_eq!(state, State::Active { id: 9 });
        let (next, cleanup) = transition(state, Event::Stop).unwrap();
        state = next;
        assert_eq!(state, State::Stopping { id: 9 });
        assert_eq!(
            cleanup,
            vec![
                Cleanup::QuitLoop,
                Cleanup::CloseSession,
                Cleanup::UnregisterChannel
            ]
        );
    }

    #[test]
    fn cleanup_order_is_stable() {
        let (_, teardown) = transition(State::Active { id: 1 }, Event::Stop).unwrap();
        assert_eq!(
            teardown,
            vec![
                Cleanup::QuitLoop,
                Cleanup::CloseSession,
                Cleanup::UnregisterChannel
            ]
        );
        let (_, join) = transition(State::Stopping { id: 1 }, Event::WorkerExited).unwrap();
        assert_eq!(join, vec![Cleanup::JoinWorker]);
    }

    #[test]
    fn full_lifecycle() {
        let id = 42;

        let (state, cleanup) = transition(State::Idle, Event::Start { id }).unwrap();
        assert_eq!(state, State::Starting { id });
        assert!(cleanup.is_empty());
        assert_eq!(state.id(), Some(id));

        let (state, cleanup) = transition(state, Event::PortalReady).unwrap();
        assert_eq!(state, State::Active { id });
        assert!(cleanup.is_empty());

        let (state, cleanup) = transition(state, Event::Stop).unwrap();
        assert_eq!(state, State::Stopping { id });
        assert_eq!(
            cleanup,
            vec![
                Cleanup::QuitLoop,
                Cleanup::CloseSession,
                Cleanup::UnregisterChannel
            ]
        );

        let (state, cleanup) = transition(state, Event::WorkerExited).unwrap();
        assert_eq!(state, State::Idle);
        assert_eq!(cleanup, vec![Cleanup::JoinWorker]);
        assert_eq!(state.id(), None);
    }

    #[test]
    fn state_id_reports_current_session() {
        assert_eq!(State::Idle.id(), None);
        assert_eq!(State::Starting { id: 7 }.id(), Some(7));
        assert_eq!(State::Active { id: 7 }.id(), Some(7));
        assert_eq!(State::Stopping { id: 7 }.id(), Some(7));
    }
}
