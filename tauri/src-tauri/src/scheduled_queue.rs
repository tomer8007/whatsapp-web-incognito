//! Port of `app/electron/scheduled_queue.js`.
//!
//! Pure, dependency-free outbox logic: a message is queued with a future
//! timestamp, becomes due once the clock passes it, and is then either sent or
//! failed. The JavaScript original is the reference for the semantics; the
//! tests below mirror `app/electron/scheduled_queue.test.js` and add the
//! boundary cases the JS suite leaves implicit.
//!
//! Differences that come from Rust's type system rather than new behaviour:
//! `mark_sent` takes the clock as an argument instead of reading `Date.now()`,
//! so callers (and tests) stay deterministic, and `list`/`pending`/`due`
//! return owned copies instead of shared object references.

use std::time::{SystemTime, UNIX_EPOCH};

/// Lifecycle of a queued message.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Pending,
    Sent,
    Failed,
}

/// One entry in the outbox.
#[derive(Clone, Debug, PartialEq)]
pub struct ScheduledMessage {
    pub id: String,
    pub chat_jid: String,
    pub message_text: String,
    pub scheduled_timestamp: f64,
    pub status: Status,
    pub created_at: u64,
    pub sent_at: Option<u64>,
    pub error: Option<String>,
}

/// Input accepted by [`ScheduledQueue::add`].
///
/// `id` and `created_at` are optional: when absent (or empty/zero, matching the
/// JS `||` defaults) they are generated from the current clock.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct AddItem {
    pub id: Option<String>,
    pub chat_jid: String,
    pub message_text: String,
    pub scheduled_timestamp: f64,
    pub created_at: Option<u64>,
}

impl AddItem {
    pub fn new(
        chat_jid: impl Into<String>,
        message_text: impl Into<String>,
        scheduled_timestamp: f64,
    ) -> Self {
        Self {
            id: None,
            chat_jid: chat_jid.into(),
            message_text: message_text.into(),
            scheduled_timestamp,
            created_at: None,
        }
    }

    pub fn with_id(mut self, id: impl Into<String>) -> Self {
        self.id = Some(id.into());
        self
    }

    pub fn with_created_at(mut self, created_at: u64) -> Self {
        self.created_at = Some(created_at);
        self
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// The scheduled-message outbox.
#[derive(Debug, Default)]
pub struct ScheduledQueue {
    queue: Vec<ScheduledMessage>,
    /// Monotonic suffix for generated ids, so two adds in the same
    /// millisecond never collide.
    seq: u64,
}

impl ScheduledQueue {
    /// Seed the queue with existing entries (they are kept as given, including
    /// their status).
    pub fn new(initial: Vec<ScheduledMessage>) -> Self {
        Self {
            queue: initial,
            seq: 0,
        }
    }

    /// Validate and append an entry, returning the stored copy.
    ///
    /// Mirrors the JS: `chat_jid`/`message_text` must be non-empty and the
    /// timestamp must be a positive, finite number. Duplicate ids are not
    /// rejected, exactly like the original array-backed queue.
    pub fn add(&mut self, item: AddItem) -> Result<ScheduledMessage, String> {
        if item.chat_jid.is_empty() || item.message_text.is_empty() {
            return Err("chat_jid and message_text are required".to_string());
        }
        let ts = item.scheduled_timestamp;
        if !ts.is_finite() || ts <= 0.0 {
            return Err("scheduled_timestamp must be a positive number".to_string());
        }

        let now = now_ms();
        let id = match item.id {
            Some(id) if !id.is_empty() => id,
            _ => {
                let id = format!("{now}-{}", self.seq);
                self.seq += 1;
                id
            }
        };
        let entry = ScheduledMessage {
            id,
            chat_jid: item.chat_jid,
            message_text: item.message_text,
            scheduled_timestamp: ts,
            status: Status::Pending,
            // JS `item.created_at || nowMs()`: zero is falsy there too.
            created_at: match item.created_at {
                Some(at) if at != 0 => at,
                _ => now,
            },
            sent_at: None,
            error: None,
        };
        self.queue.push(entry.clone());
        Ok(entry)
    }

    /// A snapshot copy of every entry.
    pub fn list(&self) -> Vec<ScheduledMessage> {
        self.queue.clone()
    }

    /// Remove the first entry with `id`; false when there is none.
    pub fn cancel(&mut self, id: &str) -> bool {
        match self.queue.iter().position(|q| q.id == id) {
            Some(idx) => {
                self.queue.remove(idx);
                true
            }
            None => false,
        }
    }

    /// Pending entries whose timestamp is at or before `now`.
    ///
    /// A non-finite `now` falls back to the wall clock, as in the JS.
    pub fn due(&self, now: f64) -> Vec<ScheduledMessage> {
        let t = if now.is_finite() { now } else { now_ms() as f64 };
        self.queue
            .iter()
            .filter(|q| q.status == Status::Pending && q.scheduled_timestamp <= t)
            .cloned()
            .collect()
    }

    /// Mark the first entry with `id` sent at `now`; false when there is none.
    pub fn mark_sent(&mut self, id: &str, now: u64) -> bool {
        match self.queue.iter_mut().find(|q| q.id == id) {
            Some(q) => {
                q.status = Status::Sent;
                q.sent_at = Some(now);
                true
            }
            None => false,
        }
    }

    /// Mark the first entry with `id` failed; an absent or empty reason becomes
    /// `"unknown"` (JS `reason || "unknown"`).
    pub fn mark_failed(&mut self, id: &str, reason: Option<&str>) -> bool {
        match self.queue.iter_mut().find(|q| q.id == id) {
            Some(q) => {
                q.status = Status::Failed;
                q.error = Some(match reason {
                    Some(r) if !r.is_empty() => r.to_string(),
                    _ => "unknown".to_string(),
                });
                true
            }
            None => false,
        }
    }

    /// A snapshot copy of the entries still waiting to be sent.
    pub fn pending(&self) -> Vec<ScheduledMessage> {
        self.queue
            .iter()
            .filter(|q| q.status == Status::Pending)
            .cloned()
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A pre-built queue entry, for seeding `ScheduledQueue::new`.
    fn msg(id: &str, ts: f64) -> ScheduledMessage {
        ScheduledMessage {
            id: id.to_string(),
            chat_jid: "seed@c.us".to_string(),
            message_text: format!("text-{id}"),
            scheduled_timestamp: ts,
            status: Status::Pending,
            created_at: 1,
            sent_at: None,
            error: None,
        }
    }

    fn item(chat_jid: &str, message_text: &str, ts: f64) -> AddItem {
        AddItem::new(chat_jid, message_text, ts)
    }

    // ------------------------------------------------- mirrors the JS suite

    #[test]
    fn add_schedules_a_pending_message() {
        let mut q = ScheduledQueue::default();
        let e = q.add(item("123@c.us", "hi", 1_000.0)).unwrap();
        assert_eq!(e.status, Status::Pending);
        assert_eq!(q.list().len(), 1);
    }

    #[test]
    fn add_requires_chat_jid_and_message_text() {
        let mut q = ScheduledQueue::default();
        let err = q.add(item("", "hi", 1.0)).unwrap_err();
        assert!(err.contains("chat_jid"), "unexpected error: {}", err);
        let err = q.add(item("x", "", 1.0)).unwrap_err();
        assert!(err.contains("message_text"), "unexpected error: {}", err);
        assert!(q.list().is_empty());
    }

    #[test]
    fn add_requires_positive_scheduled_timestamp() {
        let mut q = ScheduledQueue::default();
        for ts in [0.0, -5.0, f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            let err = q.add(item("x", "hi", ts)).unwrap_err();
            assert!(
                err.contains("scheduled_timestamp"),
                "ts {}: {}",
                ts,
                err
            );
        }
        assert!(q.list().is_empty());
    }

    #[test]
    fn due_returns_only_pending_messages_at_or_before_now() {
        let now = 1000.0;
        let mut q = ScheduledQueue::default();
        q.add(item("a", "m1", 500.0)).unwrap();
        q.add(item("b", "m2", 1500.0)).unwrap();
        let d = q.due(now);
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].message_text, "m1");
    }

    #[test]
    fn mark_sent_changes_status_and_tracks_sent_at() {
        let mut q = ScheduledQueue::default();
        let e = q.add(item("a", "m", 10.0)).unwrap();
        assert!(q.mark_sent(&e.id, 1234));
        let sent = q.list().into_iter().find(|x| x.id == e.id).unwrap();
        assert_eq!(sent.status, Status::Sent);
        assert_eq!(sent.sent_at, Some(1234));
    }

    #[test]
    fn cancel_removes_entry() {
        let mut q = ScheduledQueue::default();
        let e = q.add(item("a", "m", 10.0)).unwrap();
        assert!(q.cancel(&e.id));
        assert_eq!(q.list().len(), 0);
        assert!(!q.cancel(&e.id));
    }

    #[test]
    fn pending_excludes_sent() {
        let mut q = ScheduledQueue::default();
        let e = q.add(item("a", "m", 10.0)).unwrap();
        q.mark_sent(&e.id, 1);
        assert_eq!(q.pending().len(), 0);
    }

    // ------------------------------------------------- boundary cases

    #[test]
    fn empty_queue_operations_are_safe() {
        let mut q = ScheduledQueue::default();
        assert!(q.list().is_empty());
        assert!(q.due(0.0).is_empty());
        assert!(q.pending().is_empty());
        assert!(!q.cancel("missing"));
        assert!(!q.mark_sent("missing", 1));
        assert!(!q.mark_failed("missing", None));
    }

    #[test]
    fn due_includes_a_message_exactly_at_now() {
        let mut q = ScheduledQueue::default();
        q.add(item("a", "m", 1000.0)).unwrap();
        assert!(q.due(999.999).is_empty());
        assert_eq!(q.due(1000.0).len(), 1);
    }

    #[test]
    fn cancelled_items_are_never_due() {
        let mut q = ScheduledQueue::default();
        let e = q.add(item("a", "m", 10.0)).unwrap();
        assert!(q.cancel(&e.id));
        assert!(q.due(1_000_000.0).is_empty());
    }

    #[test]
    fn sent_and_failed_messages_are_never_due() {
        let mut q = ScheduledQueue::default();
        let sent = q.add(item("a", "m", 10.0)).unwrap();
        let failed = q.add(item("b", "m", 10.0)).unwrap();
        q.mark_sent(&sent.id, 1);
        q.mark_failed(&failed.id, None);
        assert!(q.due(1_000_000.0).is_empty());
    }

    #[test]
    fn due_falls_back_to_the_clock_when_now_is_not_finite() {
        let mut q = ScheduledQueue::default();
        q.add(item("a", "m", 1.0)).unwrap();
        assert_eq!(q.due(f64::NAN).len(), 1);
        assert_eq!(q.due(f64::INFINITY).len(), 1);
    }

    #[test]
    fn duplicate_ids_are_kept_and_the_first_match_wins() {
        // The JS queue is a plain array: duplicates are allowed, findIndex and
        // find always hit the first one.
        let mut q = ScheduledQueue::default();
        q.add(item("a", "first", 10.0).with_id("dup")).unwrap();
        q.add(item("b", "second", 20.0).with_id("dup")).unwrap();
        assert_eq!(q.list().len(), 2);

        assert!(q.mark_sent("dup", 7));
        let list = q.list();
        assert_eq!(list[0].status, Status::Sent);
        assert_eq!(list[1].status, Status::Pending);

        assert!(q.cancel("dup"));
        let rest = q.list();
        assert_eq!(rest.len(), 1);
        assert_eq!(rest[0].message_text, "second");
    }

    #[test]
    fn list_returns_copies() {
        let mut q = ScheduledQueue::default();
        q.add(item("a", "m", 10.0)).unwrap();

        let mut snapshot = q.list();
        snapshot[0].message_text = "mutated".to_string();
        snapshot[0].status = Status::Sent;
        snapshot.push(msg("extra", 99.0));

        let fresh = q.list();
        assert_eq!(fresh.len(), 1);
        assert_eq!(fresh[0].message_text, "m");
        assert_eq!(fresh[0].status, Status::Pending);
    }

    #[test]
    fn new_seeds_from_initial_entries() {
        let mut initial = vec![msg("seed", 5.0)];
        initial.push(ScheduledMessage {
            status: Status::Sent,
            ..msg("already-sent", 5.0)
        });
        let q = ScheduledQueue::new(initial);
        assert_eq!(q.list().len(), 2);
        assert_eq!(q.due(5.0).len(), 1);
        assert_eq!(q.due(5.0)[0].id, "seed");
        assert_eq!(q.pending().len(), 1);
    }

    #[test]
    fn add_generates_unique_ids_and_defaults_created_at() {
        let mut q = ScheduledQueue::default();
        let a = q.add(item("a", "m", 10.0)).unwrap();
        let b = q.add(item("b", "m", 10.0)).unwrap();
        assert!(!a.id.is_empty());
        assert_ne!(a.id, b.id);
        assert!(a.created_at > 0);
        assert_eq!(a.sent_at, None);
        assert_eq!(a.error, None);
    }

    #[test]
    fn add_keeps_explicit_metadata_and_treats_empty_values_as_absent() {
        let mut q = ScheduledQueue::default();
        let e = q
            .add(item("a", "m", 10.0).with_id("fixed").with_created_at(42))
            .unwrap();
        assert_eq!(e.id, "fixed");
        assert_eq!(e.created_at, 42);

        // JS `item.id || ...` / `item.created_at || ...`: empty/zero fall back.
        let d = q
            .add(AddItem {
                id: Some(String::new()),
                created_at: Some(0),
                ..item("b", "m", 10.0)
            })
            .unwrap();
        assert!(!d.id.is_empty());
        assert!(d.created_at > 0);
    }

    #[test]
    fn add_returns_the_stored_entry() {
        let mut q = ScheduledQueue::default();
        let e = q.add(item("a", "m", 10.0)).unwrap();
        assert_eq!(q.list()[0], e);
    }

    #[test]
    fn mark_failed_records_the_reason_and_defaults_to_unknown() {
        let mut q = ScheduledQueue::default();

        let e = q.add(item("a", "m", 10.0)).unwrap();
        assert!(q.mark_failed(&e.id, Some("boom")));
        let failed = q.list().into_iter().find(|x| x.id == e.id).unwrap();
        assert_eq!(failed.status, Status::Failed);
        assert_eq!(failed.error.as_deref(), Some("boom"));

        let e = q.add(item("b", "m", 10.0)).unwrap();
        q.mark_failed(&e.id, None);
        let failed = q.list().into_iter().find(|x| x.id == e.id).unwrap();
        assert_eq!(failed.error.as_deref(), Some("unknown"));

        // Empty reason is falsy in JS, so it becomes "unknown" too.
        let e = q.add(item("c", "m", 10.0)).unwrap();
        q.mark_failed(&e.id, Some(""));
        let failed = q.list().into_iter().find(|x| x.id == e.id).unwrap();
        assert_eq!(failed.error.as_deref(), Some("unknown"));
    }
}
