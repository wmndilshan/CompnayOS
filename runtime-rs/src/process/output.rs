//! Output of running executions, for whoever wants to watch it live.
//!
//! This is a view. The durable result still carries the captured output, so a
//! watcher that is slow, late or gone changes nothing about the execution: the
//! child is never made to wait, and old chunks are dropped instead.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use tokio::sync::Notify;

/// What a watcher that joins late can still see, per execution.
const BACKLOG_BYTES: usize = 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    Stdout,
    Stderr,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Chunk {
    pub source: Source,
    pub data: Vec<u8>,
    /// Bytes that this watcher missed right before `data`.
    pub dropped: u64,
}

#[derive(Default)]
struct State {
    chunks: VecDeque<(Source, Vec<u8>)>,
    held: usize,
    /// Chunks and bytes that are no longer in `chunks`.
    gone: u64,
    gone_bytes: u64,
    done: bool,
}

#[derive(Default)]
pub struct Feed {
    state: Mutex<State>,
    changed: Notify,
}

/// Where one watcher is.
#[derive(Default)]
pub struct Position {
    chunk: u64,
    gone_bytes: u64,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Feed {
    pub fn push(&self, source: Source, data: &[u8]) {
        let mut state = lock(&self.state);
        state.held += data.len();
        state.chunks.push_back((source, data.to_vec()));
        while state.held > BACKLOG_BYTES && state.chunks.len() > 1 {
            let (_, old) = state.chunks.pop_front().expect("more than one chunk");
            state.held -= old.len();
            state.gone += 1;
            state.gone_bytes += old.len() as u64;
        }
        drop(state);
        self.changed.notify_waiters();
    }

    fn finish(&self) {
        lock(&self.state).done = true;
        self.changed.notify_waiters();
    }

    /// The next chunk after `at`, or `None` once the execution is over.
    pub async fn next(&self, at: &mut Position) -> Option<Chunk> {
        loop {
            let changed = self.changed.notified();
            tokio::pin!(changed);
            // Registered before looking, so a push in between is not missed.
            changed.as_mut().enable();
            {
                let state = lock(&self.state);
                let mut dropped = 0;
                if at.chunk < state.gone {
                    dropped = state.gone_bytes - at.gone_bytes;
                    at.chunk = state.gone;
                }
                if let Some((source, data)) = state.chunks.get((at.chunk - state.gone) as usize) {
                    at.chunk += 1;
                    // Everything up to and including this one has been seen.
                    let before = (at.chunk - state.gone) as usize;
                    let seen = state.chunks.iter().take(before).map(|(_, d)| d.len());
                    at.gone_bytes = state.gone_bytes + seen.sum::<usize>() as u64;
                    return Some(Chunk {
                        source: *source,
                        data: data.clone(),
                        dropped,
                    });
                }
                if state.done {
                    return None;
                }
            }
            changed.await;
        }
    }
}

/// The feeds of everything that runs or is waited for.
#[derive(Default)]
pub struct OutputHub {
    feeds: Mutex<HashMap<String, Arc<Feed>>>,
}

impl OutputHub {
    /// A watcher may ask before the execution starts, so either side creates it.
    pub fn feed(&self, execution_id: &str) -> Arc<Feed> {
        let mut feeds = lock(&self.feeds);
        Arc::clone(feeds.entry(execution_id.to_string()).or_default())
    }

    pub fn finish(&self, execution_id: &str) {
        if let Some(feed) = lock(&self.feeds).remove(execution_id) {
            feed.finish();
        }
    }

    /// A watcher left. Forgets a feed that no execution holds either.
    pub fn leave(&self, execution_id: &str, feed: Arc<Feed>) {
        let mut feeds = lock(&self.feeds);
        // One count here and one in the map.
        if Arc::strong_count(&feed) <= 2
            && feeds
                .get(execution_id)
                .is_some_and(|f| Arc::ptr_eq(f, &feed))
        {
            feeds.remove(execution_id);
        }
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        lock(&self.feeds).len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_watcher_sees_everything_in_order_and_then_the_end() {
        let hub = Arc::new(OutputHub::default());
        let early = hub.feed("x");
        let watcher = tokio::spawn(async move {
            let (mut at, mut seen) = (Position::default(), Vec::new());
            while let Some(chunk) = early.next(&mut at).await {
                assert_eq!(chunk.dropped, 0);
                seen.extend(chunk.data);
            }
            seen
        });
        let feed = hub.feed("x");
        for n in 0..200u32 {
            feed.push(Source::Stdout, format!("{n},").as_bytes());
            if n % 50 == 0 {
                tokio::task::yield_now().await;
            }
        }
        hub.finish("x");
        let expected: String = (0..200).map(|n| format!("{n},")).collect();
        assert_eq!(watcher.await.unwrap(), expected.as_bytes());
        assert_eq!(hub.len(), 0);
    }

    #[tokio::test]
    async fn a_slow_watcher_is_told_how_much_it_missed() {
        let feed = Feed::default();
        let block = vec![b'x'; BACKLOG_BYTES / 4];
        let mut at = Position::default();
        feed.push(Source::Stdout, &block);
        assert_eq!(feed.next(&mut at).await.unwrap().dropped, 0);
        for _ in 0..7 {
            feed.push(Source::Stderr, &block);
        }
        feed.finish();
        let next = feed.next(&mut at).await.unwrap();
        assert_eq!(next.dropped, 3 * block.len() as u64);
        let mut rest = 1;
        while let Some(chunk) = feed.next(&mut at).await {
            assert_eq!(chunk.dropped, 0);
            rest += 1;
        }
        assert_eq!(rest, 4);
    }

    #[test]
    fn a_watch_on_nothing_leaves_nothing_behind() {
        let hub = OutputHub::default();
        let feed = hub.feed("never");
        hub.leave("never", feed);
        assert_eq!(hub.len(), 0);
        let (running, watching) = (hub.feed("runs"), hub.feed("runs"));
        hub.leave("runs", watching);
        assert_eq!(hub.len(), 1, "the execution still writes to it");
        drop(running);
    }
}
