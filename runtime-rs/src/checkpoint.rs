//! Moves SQLite's checkpoint work off the calls that commit.
//!
//! By default whichever commit crosses 1000 WAL pages copies them back and
//! flushes twice, about 100 ms on a slow disk. Here a thread does it, and a
//! PASSIVE checkpoint never blocks a reader or a writer. Only a log past
//! `MAX_LOG` makes the writer wait.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant, SystemTime};

use rusqlite::Connection;

const MAX_LOG: u64 = 256 * 1024 * 1024;
/// `truncate` holds the write lock while it copies, over 10 s on a slow disk. A
/// writer must outwait that, not fail with "locked".
const PATIENCE: Duration = Duration::from_secs(120);

/// The thread ends when this is dropped.
pub struct Checkpointer {
    _alive: Arc<()>,
    wal: PathBuf,
}

impl Checkpointer {
    /// For a writer that commits without a pause, after each commit. The thread
    /// cannot keep up with one: the log only starts over when nobody writes.
    pub fn keep_bounded(&self, writer: &Connection) {
        let until = Instant::now() + PATIENCE;
        // SQLite refuses at once, without its busy timeout, while the thread copies.
        while std::fs::metadata(&self.wal).is_ok_and(|m| m.len() > MAX_LOG) {
            let _ = writer.query_row("pragma wal_checkpoint(truncate)", [], |_| Ok(()));
            if Instant::now() > until {
                return; // The commit itself is safe: only the log is longer.
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}

/// Turns off the automatic checkpoint on `writer` and takes over that duty.
pub fn in_background(writer: &Connection, path: &Path) -> rusqlite::Result<Checkpointer> {
    let connection = Connection::open(path)?;
    connection.busy_timeout(Duration::from_secs(5))?;
    let alive = Arc::new(());
    let watching = Arc::downgrade(&alive);
    let wal = PathBuf::from(format!("{}-wal", path.display()));
    let log = wal.clone();
    let started = std::thread::Builder::new()
        .name("sqlite-checkpoint".into())
        .spawn(move || run(&connection, &log, &watching));
    if started.is_ok() {
        writer.pragma_update(None, "wal_autocheckpoint", 0)?;
        // Give disk space back once a burst has been checkpointed.
        writer.pragma_update(None, "journal_size_limit", 64 * 1024 * 1024)?;
        writer.busy_timeout(PATIENCE)?;
    }
    Ok(Checkpointer { _alive: alive, wal })
}

fn run(connection: &Connection, wal: &Path, alive: &Weak<()>) {
    let mut done: Option<SystemTime> = None;
    loop {
        std::thread::sleep(Duration::from_secs(1));
        if alive.strong_count() == 0 {
            return;
        }
        let modified = std::fs::metadata(wal).and_then(|m| m.modified()).ok();
        if modified == done {
            continue;
        }
        // A writer that never pauses keeps the log from starting over. Past this
        // size it has to wait once, or the log grows without a bound.
        let large = std::fs::metadata(wal).is_ok_and(|m| m.len() > MAX_LOG);
        let checkpoint = |how: &str| {
            connection.query_row(&format!("pragma wal_checkpoint({how})"), [], |r| {
                Ok(r.get::<_, i64>(0)? != 0 || r.get::<_, i64>(1)? != r.get::<_, i64>(2)?)
            })
        };
        // `busy` or an error leaves `done` alone, so the next round retries.
        let mut busy = checkpoint("passive");
        if large {
            // Only what was written meanwhile is left to copy under the lock.
            busy = checkpoint("truncate");
        }
        if busy == Ok(false) {
            done = modified;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_writer_that_never_pauses_keeps_its_log_bounded() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.sqlite3");
        let writer = Connection::open(&path).unwrap();
        writer
            .execute_batch("pragma journal_mode=wal; pragma synchronous=off; create table t(x);")
            .unwrap();
        let guard = in_background(&writer, &path).unwrap();
        for _ in 0..12 {
            writer
                .execute("insert into t values(zeroblob(40000000))", [])
                .unwrap();
            guard.keep_bounded(&writer);
            let log = std::fs::metadata(&guard.wal).map_or(0, |m| m.len());
            assert!(log <= MAX_LOG, "{log}");
        }
    }

    #[test]
    fn commits_reach_the_database_file_without_the_writer_checkpointing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.sqlite3");
        let writer = Connection::open(&path).unwrap();
        writer
            .execute_batch("pragma journal_mode=wal; create table t(x);")
            .unwrap();
        let guard = in_background(&writer, &path).unwrap();
        let patience = writer.query_row("pragma busy_timeout", [], |r| r.get::<_, i64>(0));
        assert_eq!(patience, Ok(120_000), "a writer outwaits a long checkpoint");
        writer
            .execute("insert into t values(randomblob(6000000))", [])
            .unwrap();
        let size = || std::fs::metadata(&path).unwrap().len();
        assert!(size() < 1_000_000, "the commit itself did not checkpoint");
        // Takes two seconds alone; the test above keeps a slow disk busy for longer.
        let deadline = std::time::Instant::now() + 2 * PATIENCE;
        while size() < 6_000_000 {
            assert!(std::time::Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(50));
        }
        drop(guard);
    }
}
