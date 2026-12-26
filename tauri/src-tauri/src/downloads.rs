//! Download staging for the save-as dialog.
//!
//! wry's `on_download` handler is synchronous and runs on the GTK main thread, so it
//! cannot block on a dialog (that deadlocks against rfd's GTK thread and the dialog
//! plugin's main-thread dispatch). WebKitGTK supports an async `decide-destination`,
//! but wry commits the destination before the handler returns.
//!
//! Workaround: point the download at a staging file, show the non-blocking save
//! dialog, and move the file when both the download and the answer are known. The
//! state machine here is pure so both orderings (answer-first, finish-first) are tested
//! without a display.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

#[derive(Debug, PartialEq, Eq)]
pub enum Action {
    None,
    Move { from: PathBuf, to: PathBuf },
    Delete(PathBuf),
}

struct Pending {
    answered: bool,
    chosen: Option<PathBuf>,
    finished: bool,
    success: bool,
}

#[derive(Default)]
pub struct Downloads {
    pending: Mutex<HashMap<PathBuf, Pending>>,
    seq: AtomicU64,
}

impl Downloads {
    /// Unique staging path for this download. The suggested name is kept so a
    /// failed dialog still leaves a recognisable file.
    pub fn staging_path(&self, dir: &Path, suggested: &str) -> PathBuf {
        let n = self.seq.fetch_add(1, Ordering::Relaxed);
        let safe: String = suggested
            .chars()
            .map(|c| if c == '/' || c == '\\' || c == '\0' { '_' } else { c })
            .collect();
        dir.join(format!("{n}-{safe}"))
    }

    pub fn begin(&self, staging: PathBuf) {
        if let Ok(mut map) = self.pending.lock() {
            map.insert(
                staging,
                Pending { answered: false, chosen: None, finished: false, success: false },
            );
        }
    }

    /// Dialog answered. Returns the action to run once both events are known.
    pub fn answer(&self, staging: &Path, chosen: Option<PathBuf>) -> Action {
        let Ok(mut map) = self.pending.lock() else { return Action::None };
        let Some(pending) = map.get_mut(staging) else { return Action::None };
        pending.answered = true;
        pending.chosen = chosen;
        if !pending.finished {
            return Action::None;
        }
        let pending = map.remove(staging).expect("checked above");
        decide(staging, pending)
    }

    /// Download finished. Returns the action to run once both events are known.
    pub fn finished(&self, staging: &Path, success: bool) -> Action {
        let Ok(mut map) = self.pending.lock() else { return Action::None };
        let Some(pending) = map.get_mut(staging) else { return Action::None };
        pending.finished = true;
        pending.success = success;
        if !pending.answered {
            return Action::None;
        }
        let pending = map.remove(staging).expect("checked above");
        decide(staging, pending)
    }
}

fn decide(staging: &Path, pending: Pending) -> Action {
    if !pending.success {
        return Action::Delete(staging.to_path_buf());
    }
    match pending.chosen {
        Some(to) => Action::Move { from: staging.to_path_buf(), to },
        None => Action::Delete(staging.to_path_buf()),
    }
}

/// Perform the filesystem side. Called off the GTK main thread.
pub fn execute(action: Action) {
    match action {
        Action::None => {}
        Action::Delete(path) => {
            let _ = std::fs::remove_file(path);
        }
        Action::Move { from, to } => {
            if std::fs::rename(&from, &to).is_ok() {
                return;
            }
            // Cross-filesystem or an existing target on Windows: copy, then drop
            // the staging file.
            if std::fs::copy(&from, &to).is_ok() {
                let _ = std::fs::remove_file(&from);
            } else {
                eprintln!("[wai] could not move download to {}", to.display());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(s: &str) -> PathBuf {
        PathBuf::from(s)
    }

    #[test]
    fn answer_first_then_finish_moves() {
        let d = Downloads::default();
        d.begin(p("/tmp/stage"));
        assert_eq!(d.answer(&p("/tmp/stage"), Some(p("/home/u/file.pdf"))), Action::None);
        assert_eq!(
            d.finished(&p("/tmp/stage"), true),
            Action::Move { from: p("/tmp/stage"), to: p("/home/u/file.pdf") }
        );
    }

    #[test]
    fn finish_first_then_answer_moves() {
        let d = Downloads::default();
        d.begin(p("/tmp/stage"));
        assert_eq!(d.finished(&p("/tmp/stage"), true), Action::None);
        assert_eq!(
            d.answer(&p("/tmp/stage"), Some(p("/home/u/file.pdf"))),
            Action::Move { from: p("/tmp/stage"), to: p("/home/u/file.pdf") }
        );
    }

    #[test]
    fn cancelled_dialog_deletes_once_finished() {
        let d = Downloads::default();
        d.begin(p("/tmp/stage"));
        d.answer(&p("/tmp/stage"), None);
        assert_eq!(d.finished(&p("/tmp/stage"), true), Action::Delete(p("/tmp/stage")));
    }

    #[test]
    fn failed_download_deletes_even_with_a_chosen_path() {
        let d = Downloads::default();
        d.begin(p("/tmp/stage"));
        d.answer(&p("/tmp/stage"), Some(p("/home/u/file.pdf")));
        assert_eq!(d.finished(&p("/tmp/stage"), false), Action::Delete(p("/tmp/stage")));
    }

    #[test]
    fn unknown_paths_and_duplicate_events_are_ignored() {
        let d = Downloads::default();
        assert_eq!(d.finished(&p("/nope"), true), Action::None);
        assert_eq!(d.answer(&p("/nope"), Some(p("/x"))), Action::None);
        d.begin(p("/tmp/stage"));
        d.answer(&p("/tmp/stage"), Some(p("/x")));
        d.finished(&p("/tmp/stage"), true);
        // Second finish has no pending entry.
        assert_eq!(d.finished(&p("/tmp/stage"), true), Action::None);
    }

    #[test]
    fn staging_paths_are_unique_and_keep_the_name() {
        let d = Downloads::default();
        let a = d.staging_path(Path::new("/tmp/d"), "file.pdf");
        let b = d.staging_path(Path::new("/tmp/d"), "file.pdf");
        assert_ne!(a, b);
        assert!(a.to_string_lossy().ends_with("-file.pdf"));
        let c = d.staging_path(Path::new("/tmp/d"), "a/b");
        assert!(c.to_string_lossy().ends_with("-a_b"));
    }
}
