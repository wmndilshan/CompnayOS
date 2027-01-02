//! The on-disk index.
//!
//! Analysis is stored per CONTENT hash and shared; which path holds which
//! content is stored per workspace root. So a second worktree of the same
//! repository, a branch switch or a rename re-parses nothing, while every query
//! joins through its own root's file list and cannot see another workspace.
//!
//! It is a cache: deleting the file costs one re-index and loses nothing.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::io::Read;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};
use sha2::{Digest, Sha256};

use super::embed::Embedder;
use super::parse::{analyze, encode, Analysis, Lang, Symbol};
use super::resolve::ImportGraph;
use super::watch::{is_skipped, Budget, Changes, Watcher};
use crate::capabilities::git::diff::is_secret_path;
use crate::checkpoint::{self, Checkpointer};

/// Bump when parsing, chunking or the schema changes: the index is rebuilt.
const VERSION: i64 = 5;
const MAX_FILE_BYTES: u64 = 1024 * 1024;
const MAX_FILES: usize = 100_000;
/// How long analysis nobody references is kept for branch switches.
const KEEP_UNUSED_SECS: i64 = 7 * 24 * 3600;
/// Analysed per transaction, so memory stays bounded on a first index.
const BATCH: usize = 512;
/// Watched workspaces are still walked in full this often; see `watch`.
const WALK_EVERY: Duration = Duration::from_secs(300);
/// Workspaces whose watches, graph and file list stay in memory.
const MAX_LIVE_ROOTS: usize = 16;
const CHUNK_LINES: u32 = 60;
const MAX_SYMBOL_CHUNK_LINES: u32 = 200;
const CONTAINER_CHUNK_LINES: u32 = 30;

const SCHEMA: &str = "
create table blobs(id integer primary key, hash blob not null unique, unused_since integer);
create index blobs_unused on blobs(unused_since) where unused_since is not null;
create table symbols(blob integer not null, name text not null collate nocase, kind text not null,
  line integer not null, end_line integer not null, container text, local integer not null, ty text, params text);
create index symbols_name on symbols(name);
create index symbols_blob on symbols(blob);
create table refs(name text not null, blob integer not null, via text not null, lines text not null,
  primary key(name, blob, via)) without rowid;
create index refs_blob on refs(blob);
create table imports(blob integer not null, spec text not null, name text not null, local text not null);
create index imports_blob on imports(blob);
create index imports_local on imports(local) where local<>name;
create table exports(blob integer not null, name text not null, source text not null, spec text not null);
create index exports_blob on exports(blob);
create table chunks(id integer primary key, blob integer not null, symbol text, line integer not null,
  end_line integer not null);
create index chunks_blob on chunks(blob);
-- The vectors of a blob's chunks one after another, in the order of their ids.
create table vectors(blob integer primary key, data blob not null);
create virtual table chunk_text using fts5(symbol, body, content='', contentless_delete=1, tokenize='porter unicode61');
create virtual table grams using fts5(body, content='', contentless_delete=1, detail=none, tokenize='ascii');
create table files(root text not null, path text not null, blob integer not null, size integer not null,
  mtime integer not null, ctime integer not null, inode integer not null,
  primary key(root, path)) without rowid;
create index files_blob on files(blob);
";

pub type Result<T> = std::result::Result<T, String>;

fn sql(error: rusqlite::Error) -> String {
    format!("code index: {error}")
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    // Every write is transactional, so a panicked holder left nothing half-done.
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

#[derive(Debug, Default, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReport {
    pub files: usize,
    /// Content never seen before, parsed now.
    pub analyzed: usize,
    /// Changed path whose content was already analysed.
    pub reused: usize,
    pub removed: usize,
    /// Files whose content is never read because their name marks a secret.
    pub withheld: usize,
    /// The file limit was hit, so results may be incomplete.
    pub truncated: bool,
    /// Every file was compared with the disk, not only the reported changes.
    pub full_walk: bool,
    pub sync_ms: f64,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Stat {
    size: i64,
    mtime: i64,
    ctime: i64,
    inode: i64,
}

impl Stat {
    fn of(meta: &std::fs::Metadata) -> Self {
        let nanos = |secs: i64, nanos: i64| secs.wrapping_mul(1_000_000_000) + nanos;
        Self {
            size: i64::try_from(meta.len()).unwrap_or(i64::MAX),
            mtime: nanos(meta.mtime(), meta.mtime_nsec()),
            ctime: nanos(meta.ctime(), meta.ctime_nsec()),
            inode: meta.ino().cast_signed(),
        }
    }
}

/// What is remembered about one workspace between queries. Locked while it syncs.
#[derive(Default)]
pub struct RootState {
    watcher: Option<Watcher>,
    /// Watching failed then; retrying at every query would be slow.
    unwatched: Option<Instant>,
    /// When everything was last compared with the disk. `None`: never, or the
    /// last sync did not finish.
    walked: Option<Instant>,
    /// Which directory was walked, and the rules file no watch covers.
    identity: Option<Identity>,
    files: usize,
    withheld: HashSet<String>,
    truncated: bool,
    paths: Option<Arc<Vec<String>>>,
    graph: Option<Arc<ImportGraph>>,
    environment: Option<Arc<serde_json::Value>>,
}

type Identity = (u64, u64, Option<SystemTime>);

struct Root {
    state: Arc<Mutex<RootState>>,
    used: Instant,
}

pub struct CodeIndex {
    path: PathBuf,
    pub embedder: Option<Embedder>,
    writer: Mutex<Connection>,
    parsing: Mutex<()>,
    readers: Mutex<Vec<Connection>>,
    roots: Mutex<HashMap<String, Root>>,
    watches: Budget,
    checkpointer: Checkpointer,
}

impl CodeIndex {
    #[cfg(test)]
    pub fn open(path: &Path) -> Result<Self> {
        Self::open_with(path, Budget::of_this_host(), None)
    }

    pub fn open_with(path: &Path, watches: Budget, embedder: Option<Embedder>) -> Result<Self> {
        let model = embedder.as_ref().map_or(0, |e| e.id);
        let writer = match Self::prepare(path, model) {
            Ok(connection) => connection,
            // Corrupt or from another version: it is a cache, start over.
            Err(_) => {
                for suffix in ["", "-wal", "-shm"] {
                    let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
                }
                Self::prepare(path, model)?
            }
        };
        let checkpointer = checkpoint::in_background(&writer, path).map_err(sql)?;
        let index = Self {
            checkpointer,
            embedder,
            watches,
            path: path.to_path_buf(),
            writer: Mutex::new(writer),
            parsing: Mutex::new(()),
            readers: Mutex::new(Vec::new()),
            roots: Mutex::new(HashMap::new()),
        };
        index.forget_missing_roots()?;
        Ok(index)
    }

    fn prepare(path: &Path, model: i32) -> Result<Connection> {
        crate::store::only_for_us(path).map_err(|e| e.to_string())?;
        let connection = Connection::open(path).map_err(sql)?;
        connection
            .busy_timeout(Duration::from_secs(10))
            .map_err(sql)?;
        connection
            .execute_batch(
                "pragma journal_mode=wal; pragma synchronous=normal; pragma cache_size=-16384;",
            )
            .map_err(sql)?;
        let version: i64 = connection
            .query_row("pragma user_version", [], |r| r.get(0))
            .map_err(sql)?;
        let built_with: i32 = connection
            .query_row("pragma application_id", [], |r| r.get(0))
            .map_err(sql)?;
        if version == 0 {
            connection
                .execute_batch(&format!(
                    "begin immediate; {SCHEMA} pragma user_version={VERSION}; pragma application_id={model}; commit;"
                ))
                .map_err(sql)?;
        } else if version != VERSION || built_with != model {
            return Err("code index: other version or embedding model".into());
        }
        Ok(connection)
    }

    fn forget_missing_roots(&self) -> Result<()> {
        let mut writer = lock(&self.writer);
        let roots: Vec<String> = writer
            .prepare("select distinct root from files")
            .and_then(|mut s| s.query_map([], |r| r.get(0))?.collect())
            .map_err(sql)?;
        let tx = writer.transaction().map_err(sql)?;
        for root in roots.iter().filter(|root| !Path::new(root).is_dir()) {
            tx.execute("delete from files where root=?1", [root])
                .map_err(sql)?;
        }
        collect_garbage(&tx).map_err(sql)?;
        tx.commit().map_err(sql)
    }

    /// Runs `query` on a pooled read connection; readers never block writers.
    pub fn read<T>(&self, query: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T> {
        let pooled = lock(&self.readers).pop();
        let connection = match pooled {
            Some(connection) => connection,
            None => {
                let connection = Connection::open(&self.path).map_err(sql)?;
                connection
                    .busy_timeout(Duration::from_secs(10))
                    .map_err(sql)?;
                connection
                    .execute_batch("pragma query_only=1; pragma cache_size=-8192;")
                    .map_err(sql)?;
                connection
            }
        };
        let result = query(&connection).map_err(sql);
        lock(&self.readers).push(connection);
        result
    }

    fn root(&self, key: &str) -> Arc<Mutex<RootState>> {
        let mut roots = lock(&self.roots);
        if !roots.contains_key(key) && roots.len() >= MAX_LIVE_ROOTS {
            let oldest = roots
                .iter()
                .min_by_key(|(_, r)| r.used)
                .map(|(k, _)| k.clone());
            oldest.and_then(|k| roots.remove(&k));
        }
        let root = roots.entry(key.to_string()).or_insert_with(|| Root {
            state: Arc::default(),
            used: Instant::now(),
        });
        root.used = Instant::now();
        root.state.clone()
    }

    /// A value derived from the whole workspace, computed once and kept until a
    /// sync clears it.
    fn derived<T>(
        &self,
        key: &str,
        slot: impl Fn(&mut RootState) -> &mut Option<Arc<T>>,
        build: impl FnOnce() -> Result<T>,
    ) -> Result<Arc<T>> {
        let root = self.root(key);
        let mut state = lock(&root);
        if let Some(value) = slot(&mut state) {
            return Ok(value.clone());
        }
        let value = Arc::new(build()?);
        *slot(&mut state) = Some(value.clone());
        Ok(value)
    }

    pub fn graph(
        &self,
        key: &str,
        build: impl FnOnce() -> Result<ImportGraph>,
    ) -> Result<Arc<ImportGraph>> {
        self.derived(key, |state| &mut state.graph, build)
    }

    pub fn environment(
        &self,
        key: &str,
        build: impl FnOnce() -> Result<serde_json::Value>,
    ) -> Result<Arc<serde_json::Value>> {
        self.derived(key, |state| &mut state.environment, build)
    }

    /// Every indexed path of the workspace, sorted.
    pub fn paths(&self, key: &str) -> Result<Arc<Vec<String>>> {
        self.derived(
            key,
            |state| &mut state.paths,
            || {
                self.read(|c| {
                    c.prepare_cached("select path from files where root=?1 order by path")?
                        .query_map([key], |r| r.get(0))?
                        .collect()
                })
            },
        )
    }

    /// Brings one workspace's file list up to date. Only paths that may have
    /// changed are looked at, only changed files are read, and only content never
    /// seen before is parsed.
    pub fn sync(&self, root: &Path, stop: &(dyn Fn() -> bool + Sync)) -> Result<SyncReport> {
        let key = root.to_string_lossy().into_owned();
        // One sync per workspace at a time; different workspaces do not wait.
        let shared = self.root(&key);
        let mut state = lock(&shared);
        let result = self.sync_locked(root, &key, &mut state, stop);
        if result.is_err() {
            // The events are consumed, so only a full walk finds the rest.
            state.walked = None;
        }
        result
    }

    /// True when the next `sync` of this workspace would repeat the full walk.
    pub fn walk_due(&self, root: &Path) -> bool {
        lock(&self.root(&root.to_string_lossy()))
            .walked
            .is_none_or(|at| at.elapsed() > WALK_EVERY)
    }

    /// Repeats the full walk if it is still due, so that no query waits for it.
    pub fn walk_again(&self, root: &Path) {
        if self.walk_due(root) {
            lock(&self.root(&root.to_string_lossy())).walked = None;
            if let Err(error) = self.sync(root, &|| false) {
                tracing::warn!("background walk failed: {error}");
            }
        }
    }

    fn sync_locked(
        &self,
        root: &Path,
        key: &str,
        state: &mut RootState,
        stop: &(dyn Fn() -> bool + Sync),
    ) -> Result<SyncReport> {
        if stop() {
            return Err("stopped".into());
        }
        let started = Instant::now();
        let now = i64::try_from(
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos(),
        )
        .unwrap_or(i64::MAX);
        let meta = std::fs::metadata(root).map_err(|e| format!("workspace: {e}"))?;
        let exclude = std::fs::metadata(root.join(".git/info/exclude"));
        let identity = Some((
            meta.dev(),
            meta.ino(),
            exclude.and_then(|m| m.modified()).ok(),
        ));

        let mut scope = Some(BTreeSet::new());
        if state.identity != identity
            || state.watcher.is_none()
            || state.truncated
            // A background walk is due first; this is for when it never came.
            || state.walked.is_none_or(|at| at.elapsed() > WALK_EVERY * 2)
        {
            scope = None;
        }
        if state.identity != identity {
            state.watcher = None;
        }
        match state.watcher.as_mut().map(Watcher::changes) {
            Some(Changes::Paths(paths)) => {
                if let Some(scope) = &mut scope {
                    *scope = paths;
                }
            }
            Some(Changes::Everything) => scope = None,
            None => {}
        }

        let mut report = SyncReport::default();
        let mut known = self.known(key, scope.as_ref())?;
        let mut changed: Vec<(String, Stat)> = Vec::new();
        if let Some(scope) = &mut scope {
            state.withheld.retain(|path| !is_within(scope, path));
            // Files already in the index need no walk: they are not ignored.
            scope.retain(|path| {
                let Ok(meta) = std::fs::symlink_metadata(root.join(path)) else {
                    return false;
                };
                match known.get(path) {
                    Some(stat) if meta.is_file() && meta.len() <= MAX_FILE_BYTES => {
                        let current = Stat::of(&meta);
                        if *stat != current {
                            changed.push((path.clone(), current));
                        }
                        known.remove(path);
                        false
                    }
                    _ => true,
                }
            });
        } else {
            state.withheld.clear();
            state.files = 0;
            state.truncated = false;
            if state.unwatched.is_none_or(|at| at.elapsed() > WALK_EVERY) {
                state.watcher = state
                    .watcher
                    .take()
                    .or_else(|| Watcher::new(root, &self.watches));
            }
            if !state.watcher.as_mut().is_some_and(|w| w.add(root, "")) {
                state.watcher = None;
            }
        }
        let mut added = 0;
        if scope.as_ref().is_none_or(|s| !s.is_empty()) {
            // `filter_entry` runs before the directory is listed.
            let watcher = Arc::new(Mutex::new(state.watcher.take()));
            for entry in walk(root, scope.clone(), watcher.clone()) {
                let Ok(entry) = entry else { continue };
                // Symlinks are not followed: a link could point outside the root.
                if !entry.file_type().is_some_and(|t| t.is_file()) {
                    continue;
                }
                let Some(path) = relative(root, entry.path()) else {
                    continue;
                };
                if !scope.as_ref().is_none_or(|s| is_within(s, path)) {
                    continue;
                }
                if is_secret_path(path) {
                    state.withheld.insert(path.to_string());
                    continue;
                }
                let Ok(meta) = entry.metadata() else { continue };
                if meta.len() > MAX_FILE_BYTES {
                    continue;
                }
                if state.files + added == MAX_FILES {
                    state.truncated = true;
                    break;
                }
                if added % 1024 == 0 && stop() {
                    return Err("stopped".into());
                }
                let stat = Stat::of(&meta);
                match known.remove(path) {
                    Some(before) if scope.is_none() => {
                        state.files += 1;
                        if before != stat {
                            changed.push((path.to_string(), stat));
                        }
                    }
                    before => {
                        added += usize::from(before.is_none());
                        if before != Some(stat) {
                            changed.push((path.to_string(), stat));
                        }
                    }
                }
            }
            state.watcher = lock(&watcher).take();
        }
        if state.watcher.is_some() {
            state.unwatched = None;
        } else if state.unwatched.is_none_or(|at| at.elapsed() > WALK_EVERY) {
            state.unwatched = Some(Instant::now());
        }
        // Hitting the limit means the walk is incomplete, not that files vanished.
        let removed: Vec<String> = if state.truncated {
            Vec::new()
        } else {
            known.into_keys().collect()
        };
        if scope.is_some() {
            state.files = state.files.saturating_sub(removed.len());
        }
        state.files += added;

        if added > 0 || !removed.is_empty() {
            state.paths = None;
            state.graph = None;
            state.environment = None;
        }
        let names = |(path, _): &(String, Stat)| path.rsplit('/').next().unwrap_or("").to_string();
        if changed
            .iter()
            .map(names)
            .any(|n| super::environment::is_read(&n))
        {
            state.environment = None;
        }
        if changed
            .iter()
            .map(names)
            .any(|n| super::resolve::is_config(&n))
        {
            state.graph = None;
        }
        if !changed.is_empty() {
            // About the order on disk. The walk's order is random, and on a
            // spinning disk every file would then cost a seek.
            changed.sort_unstable_by_key(|(_, stat)| stat.inode);
            self.index_all(root, key, &changed, now, stop, state, &mut report)?;
        }
        if !removed.is_empty() {
            let mut writer = lock(&self.writer);
            let tx = writer.transaction().map_err(sql)?;
            for path in &removed {
                tx.prepare_cached("delete from files where root=?1 and path=?2")
                    .and_then(|mut s| s.execute(params![key, path]))
                    .map_err(sql)?;
            }
            tx.commit().map_err(sql)?;
        }
        if scope.is_none() {
            let mut writer = lock(&self.writer);
            let tx = writer.transaction().map_err(sql)?;
            collect_garbage(&tx).map_err(sql)?;
            tx.commit().map_err(sql)?;
            state.walked = Some(started);
            state.identity = identity;
        }
        report.files = state.files;
        report.removed = removed.len();
        report.withheld = state.withheld.len();
        report.truncated = state.truncated;
        report.full_walk = scope.is_none();
        report.sync_ms = started.elapsed().as_secs_f64() * 1000.0;
        Ok(report)
    }

    /// The indexed files, or only those at or below one of the `scope` paths.
    fn known(&self, key: &str, scope: Option<&BTreeSet<String>>) -> Result<HashMap<String, Stat>> {
        let row = |r: &rusqlite::Row| {
            Ok((
                r.get(0)?,
                Stat {
                    size: r.get(1)?,
                    mtime: r.get(2)?,
                    ctime: r.get(3)?,
                    inode: r.get(4)?,
                },
            ))
        };
        self.read(|c| {
            let Some(scope) = scope else {
                return c
                    .prepare_cached("select path,size,mtime,ctime,inode from files where root=?1")?
                    .query_map([key], row)?
                    .collect();
            };
            let mut known = HashMap::new();
            for path in scope {
                // '0' is the character after '/'.
                let mut statement = c.prepare_cached(
                    "select path,size,mtime,ctime,inode from files where root=?1 and path=?2
                     union all select path,size,mtime,ctime,inode from files
                     where root=?1 and path>?2||'/' and path<?2||'0'",
                )?;
                for item in statement.query_map([key, path], row)? {
                    let (path, stat) = item?;
                    known.insert(path, stat);
                }
            }
            Ok(known)
        })
    }

    /// Parses on all cores while the previous batch is being written.
    #[allow(clippy::too_many_arguments)]
    fn index_all(
        &self,
        root: &Path,
        key: &str,
        changed: &[(String, Stat)],
        now: i64,
        stop: &(dyn Fn() -> bool + Sync),
        state: &mut RootState,
        report: &mut SyncReport,
    ) -> Result<()> {
        let seen: Mutex<HashSet<[u8; 32]>> = Mutex::new(HashSet::new());
        let prepare = |(path, _): &(String, Stat)| {
            if stop() {
                return None;
            }
            let bytes = read_beneath(root, path)?;
            let lang = Lang::of(path);
            let hash = content_hash(lang, &bytes);
            let exists = self
                .read(|c| {
                    c.prepare_cached("select 1 from blobs where hash=?1")?
                        .query_row([hash], |_| Ok(()))
                        .optional()
                })
                .ok()?
                .is_some();
            let fresh = !exists && lock(&seen).insert(hash);
            Some(Prepared {
                hash,
                content: fresh.then(|| Content::of(lang, bytes, self.embedder.as_ref())),
            })
        };
        std::thread::scope(|scope| {
            let (send, receive) = std::sync::mpsc::sync_channel(1);
            let prepare = &prepare;
            scope.spawn(move || {
                for batch in changed.chunks(BATCH) {
                    // Several first indexes at once take turns with the cores and
                    // the memory. A small change does not wait for them.
                    let turn = (changed.len() > BATCH).then(|| lock(&self.parsing));
                    let results = parallel(batch, prepare);
                    drop(turn);
                    if send.send((batch, results)).is_err() {
                        return;
                    }
                }
            });
            for (batch, results) in receive {
                if stop() {
                    return Err("stopped".into());
                }
                self.write_batch(root, key, batch, results, now, state, report)?;
            }
            Ok(())
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn write_batch(
        &self,
        root: &Path,
        key: &str,
        batch: &[(String, Stat)],
        results: Vec<Option<Prepared>>,
        now: i64,
        state: &mut RootState,
        report: &mut SyncReport,
    ) -> Result<()> {
        let mut writer = lock(&self.writer);
        let tx = writer.transaction().map_err(sql)?;
        let contents = results.iter().flatten();
        let contents = contents.filter_map(|p| Some((&p.hash, p.content.as_ref()?)));
        report.analyzed += store(&tx, contents).map_err(sql)?;
        for ((path, stat), prepared) in batch.iter().zip(results) {
            // Vanished or unreadable since the walk: drop it. The next change of
            // the file, or the next full walk, brings it back.
            let Some(prepared) = prepared else {
                tx.execute(
                    "delete from files where root=?1 and path=?2",
                    params![key, path],
                )
                .map_err(sql)?;
                (state.paths, state.graph) = (None, None);
                continue;
            };
            let blob_of = |tx: &Connection| {
                tx.prepare_cached("select id from blobs where hash=?1")?
                    .query_row([prepared.hash], |r| r.get::<_, i64>(0))
                    .optional()
            };
            let mut blob = blob_of(&tx).map_err(sql)?;
            if blob.is_none() {
                // Expired between the check and now. Rare, so parse it here.
                let lang = Lang::of(path);
                let bytes =
                    read_beneath(root, path).filter(|b| content_hash(lang, b) == prepared.hash);
                let content = bytes.map(|b| Content::of(lang, b, self.embedder.as_ref()));
                store(&tx, content.iter().map(|c| (&prepared.hash, c))).map_err(sql)?;
                blob = blob_of(&tx).map_err(sql)?;
            }
            // Changed again meanwhile: that change is its own event.
            let Some(blob) = blob else { continue };
            report.reused += usize::from(prepared.content.is_none());
            if state.graph.is_some() && imports_differ(&tx, key, path, blob).map_err(sql)? {
                state.graph = None;
            }
            // Timestamps are only as fine as the kernel tick. A file touched
            // this recently could change again without its stat changing, so
            // record it as never matching and re-check it next time.
            let settled = now - stat.ctime.max(stat.mtime) > 20_000_000;
            tx.prepare_cached(
                "insert into files(root,path,blob,size,mtime,ctime,inode) values(?1,?2,?3,?4,?5,?6,?7)
                 on conflict(root,path) do update set blob=excluded.blob,size=excluded.size,
                   mtime=excluded.mtime,ctime=excluded.ctime,inode=excluded.inode",
            )
            .and_then(|mut s| {
                s.execute(params![
                    key,
                    path,
                    blob,
                    if settled { stat.size } else { -1 },
                    stat.mtime,
                    stat.ctime,
                    stat.inode
                ])
            })
            .map_err(sql)?;
        }
        tx.commit().map_err(sql)?;
        self.checkpointer.keep_bounded(&writer);
        Ok(())
    }
}

/// Whether replacing the file at `path` by `blob` changes what it imports or
/// passes on.
fn imports_differ(tx: &Connection, key: &str, path: &str, blob: i64) -> rusqlite::Result<bool> {
    let of = |blob: &str| {
        format!(
            "select spec,'','' from imports where name='' and blob={blob}
             union all select spec,name,source from exports where spec<>'' and blob={blob}"
        )
    };
    let before = of("(select blob from files where root=?1 and path=?2)");
    let after = of("?3");
    tx.prepare_cached(&format!(
        "select exists(select * from ({before}) except select * from ({after}))
             or exists(select * from ({after}) except select * from ({before}))"
    ))?
    .query_row(params![key, path, blob], |r| r.get(0))
}

fn relative<'a>(root: &Path, path: &'a Path) -> Option<&'a str> {
    path.strip_prefix(root).ok().and_then(Path::to_str)
}

/// `path` is one of `scope` or lies below one of them.
fn is_within(scope: &BTreeSet<String>, path: &str) -> bool {
    scope.contains(path)
        || path
            .match_indices('/')
            .any(|(i, _)| scope.contains(&path[..i]))
}

/// Reads one regular file without following ANY symlink. A process working in
/// the same worktree can swap a file or directory for a link after the walk, and
/// checking the path first would only narrow that race.
pub fn read_beneath(root: &Path, path: &str) -> Option<Vec<u8>> {
    use nix::fcntl::{openat2, OFlag, OpenHow, ResolveFlag};
    let directory = std::fs::File::open(root).ok()?;
    let how = OpenHow::new()
        // Non-blocking, so a named pipe cannot hang the open.
        .flags(OFlag::O_RDONLY | OFlag::O_CLOEXEC | OFlag::O_NONBLOCK)
        .resolve(ResolveFlag::RESOLVE_BENEATH | ResolveFlag::RESOLVE_NO_SYMLINKS);
    let file: std::fs::File = openat2(&directory, path, how).ok()?.into();
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(MAX_FILE_BYTES + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() as u64 <= MAX_FILE_BYTES).then_some(bytes)
}

/// Walks everything, or with a `scope` only what lies at, above or below those
/// paths. Either way the same ignore rules decide what is visible.
fn walk(
    root: &Path,
    scope: Option<BTreeSet<String>>,
    watcher: Arc<Mutex<Option<Watcher>>>,
) -> ignore::Walk {
    let base = root.to_path_buf();
    ignore::WalkBuilder::new(root)
        .hidden(true)
        .follow_links(false)
        // Rules from outside the workspace must not change what is visible.
        .parents(false)
        .git_global(false)
        .require_git(false)
        .filter_entry(move |entry| {
            if is_skipped(entry.file_name()) && entry.depth() > 0 {
                return false;
            }
            let Some(path) = relative(&base, entry.path()) else {
                // Not UTF-8: a directory below could not be named either.
                return false;
            };
            let below = |scope: &BTreeSet<String>| {
                let prefix = format!("{path}/");
                scope
                    .range(prefix.clone()..)
                    .next()
                    .is_some_and(|p| p.starts_with(&prefix))
            };
            if !scope
                .as_ref()
                .is_none_or(|s| path.is_empty() || is_within(s, path) || below(s))
            {
                return false;
            }
            if entry.file_type().is_some_and(|t| t.is_dir()) {
                let mut watcher = lock(&watcher);
                if watcher.as_mut().is_some_and(|w| !w.add(&base, path)) {
                    // Out of watches: a partly watched workspace would go stale.
                    *watcher = None;
                }
            }
            true
        })
        .build()
}

/// Ordered parallel map over scoped threads.
fn parallel<T: Sync, R: Send>(items: &[T], work: impl Fn(&T) -> R + Sync) -> Vec<R> {
    let threads = std::thread::available_parallelism()
        .map_or(1, |n| n.get())
        .min(4)
        .min(items.len().div_ceil(4));
    if threads <= 1 {
        return items.iter().map(work).collect();
    }
    let next = AtomicUsize::new(0);
    let mut out: Vec<(usize, R)> = std::thread::scope(|scope| {
        let workers: Vec<_> = (0..threads)
            .map(|_| {
                scope.spawn(|| {
                    let mut done = Vec::new();
                    loop {
                        let i = next.fetch_add(1, Ordering::Relaxed);
                        let Some(item) = items.get(i) else {
                            return done;
                        };
                        done.push((i, work(item)));
                    }
                })
            })
            .collect();
        workers
            .into_iter()
            .flat_map(|w| {
                w.join()
                    .unwrap_or_else(|panic| std::panic::resume_unwind(panic))
            })
            .collect()
    });
    out.sort_by_key(|(i, _)| *i);
    out.into_iter().map(|(_, r)| r).collect()
}

struct Prepared {
    hash: [u8; 32],
    /// Present only when this content still has to be stored.
    content: Option<Content>,
}

struct Content {
    grams: String,
    analysis: Analysis,
    chunks: Vec<Chunk>,
    vectors: Vec<u8>,
}

struct Chunk {
    symbol: Option<String>,
    line: u32,
    end_line: u32,
    names: String,
    words: String,
}

impl Content {
    fn of(lang: Lang, bytes: Vec<u8>, embedder: Option<&Embedder>) -> Self {
        // Not UTF-8: known by path, never by content.
        let source = String::from_utf8(bytes)
            .ok()
            .filter(|s| !s.contains('\0'))
            .unwrap_or_default();
        let analysis = analyze(lang, &source);
        let chunks = if lang == Lang::Generated {
            Vec::new()
        } else {
            chunk(&source, &analysis.symbols)
        };
        let vectors = embedder.map_or_else(Vec::new, |embedder| {
            let lines: Vec<&str> = source.lines().collect();
            let vector = |c: &Chunk| {
                embedder.embed(&lines[c.line as usize - 1..c.end_line as usize].join("\n"))
            };
            chunks
                .iter()
                .flat_map(vector)
                .map(i8::cast_unsigned)
                .collect()
        });
        Self {
            grams: grams(&source),
            analysis,
            chunks,
            vectors,
        }
    }
}

/// The language is part of the identity: the same bytes parse differently as
/// `.ts` and `.tsx`.
pub fn content_hash(lang: Lang, bytes: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update([lang as u8]);
    hasher.update(bytes);
    hasher.finalize().into()
}

/// One chunk per top-level symbol and method, plus windows over what is left.
fn chunk(source: &str, symbols: &[Symbol]) -> Vec<Chunk> {
    let lines: Vec<&str> = source.lines().collect();
    let total = u32::try_from(lines.len()).unwrap_or(u32::MAX);
    let mut out: Vec<Chunk> = Vec::new();
    let mut push = |symbol: Option<&Symbol>, line: u32, end_line: u32| {
        let body = lines[line as usize - 1..end_line as usize].join("\n");
        if body.trim().is_empty() {
            return;
        }
        let name = symbol.map(|s| match &s.container {
            Some(container) => format!("{container}.{}", s.name),
            None => s.name.clone(),
        });
        out.push(Chunk {
            names: words(name.as_deref().unwrap_or("")),
            words: words(&body),
            symbol: name,
            line,
            end_line,
        });
    };

    let mut covered_to = 0u32;
    let mut inside_function = 0u32;
    for symbol in symbols {
        let end = symbol.end_line.min(total);
        // A field on its own says little; it stays in the chunk of its type.
        if symbol.kind == "property" || symbol.line <= inside_function || symbol.line > total {
            continue;
        }
        let container = matches!(
            symbol.kind,
            "class" | "interface" | "trait" | "module" | "struct" | "enum" | "impl"
        );
        let limit = if container {
            CONTAINER_CHUNK_LINES
        } else {
            inside_function = end;
            MAX_SYMBOL_CHUNK_LINES
        };
        // Doc comments and attributes belong to the symbol below them.
        let mut start = symbol.line;
        // Some styles leave an empty line between the two.
        if start > covered_to + 2
            && lines[start as usize - 2].trim().is_empty()
            && lines[start as usize - 3].trim() == "*/"
        {
            start -= 1;
        }
        while start > covered_to + 1 && is_annotation(lines[start as usize - 2]) {
            start -= 1;
        }
        for window in windows(covered_to + 1, start - 1) {
            push(None, window.0, window.1);
        }
        let stop = end.min(symbol.line.saturating_add(limit - 1));
        push(Some(symbol), start, stop);
        covered_to = covered_to.max(stop);
    }
    for window in windows(covered_to + 1, total) {
        push(None, window.0, window.1);
    }
    out
}

fn windows(from: u32, to: u32) -> impl Iterator<Item = (u32, u32)> {
    (from..=to)
        .step_by(CHUNK_LINES as usize)
        .map(move |start| (start, to.min(start + CHUNK_LINES - 1)))
}

fn is_annotation(line: &str) -> bool {
    let line = line.trim_start();
    ["//", "/*", "*", "#", "@"]
        .iter()
        .any(|marker| line.starts_with(marker))
}

/// The distinct three-character sequences of `text`, ignoring case, as words for
/// the full-text index. Two sequences may share a word: that costs a needless
/// look at a file, never a missed one.
pub fn grams(text: &str) -> String {
    const DIGITS: &[u8; 32] = b"0123456789abcdefghijklmnopqrstuv";
    let mut codes = Vec::with_capacity(text.len());
    let (mut a, mut b) = (0u32, 0u32);
    for (i, c) in text.chars().flat_map(char::to_lowercase).enumerate() {
        let c = u32::from(c);
        if i >= 2 {
            let mixed = (a.wrapping_mul(0x9E37_79B1) ^ b).wrapping_mul(0x85EB_CA77) ^ c;
            codes.push(mixed.wrapping_mul(0xC2B2_AE3D) >> 7);
        }
        (a, b) = (b, c);
    }
    codes.sort_unstable();
    codes.dedup();
    let mut out = String::with_capacity(codes.len() * 6);
    for code in codes {
        out.extend((0..5).map(|i| char::from(DIGITS[(code >> (5 * i)) as usize & 31])));
        out.push(' ');
    }
    out
}

/// Splits identifiers so `loadAgentRun` is found by "agent run" and by itself.
pub fn words(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + text.len() / 2);
    for word in text.split(|c: char| !c.is_alphanumeric() && c != '_') {
        if word.is_empty() {
            continue;
        }
        let mut parts = 0;
        let mut split = String::new();
        let mut previous = '_';
        let mut chars = word.chars().peekable();
        while let Some(c) = chars.next() {
            let boundary = c.is_uppercase()
                && (previous.is_lowercase()
                    || previous.is_numeric()
                    || chars.peek().is_some_and(|n| n.is_lowercase()));
            if c == '_' || (boundary && previous != '_') {
                split.push(' ');
                parts += 1;
            }
            if c != '_' {
                split.extend(c.to_lowercase());
            }
            previous = c;
        }
        if parts > 0 {
            out.push_str(&split);
            out.push(' ');
            out.extend(
                word.chars()
                    .filter(|c| *c != '_')
                    .flat_map(char::to_lowercase),
            );
        } else {
            out.push_str(&split);
        }
        out.push(' ');
    }
    out
}

/// Returns how many of them were new.
fn store<'a>(
    tx: &Connection,
    contents: impl Iterator<Item = (&'a [u8; 32], &'a Content)>,
) -> rusqlite::Result<usize> {
    let mut stored = 0;
    let mut refs = Vec::new();
    for (hash, content) in contents {
        // Another workspace may have stored the same content since we looked.
        if tx
            .prepare_cached("insert or ignore into blobs(hash) values(?1)")?
            .execute([hash])?
            == 0
        {
            continue;
        }
        stored += 1;
        let blob = tx.last_insert_rowid();
        for s in &content.analysis.symbols {
            tx.prepare_cached("insert into symbols values(?1,?2,?3,?4,?5,?6,?7,?8,?9)")?
                .execute(params![
                    blob,
                    s.name,
                    s.kind,
                    s.line,
                    s.end_line,
                    s.container,
                    s.local,
                    s.ty,
                    s.params
                ])?;
        }
        let uses = content.analysis.refs.iter();
        refs.extend(uses.map(|((name, via), lines)| (name, blob, via, lines)));
        for i in &content.analysis.imports {
            tx.prepare_cached("insert into imports values(?1,?2,?3,?4)")?
                .execute(params![blob, i.spec, i.name, i.local])?;
        }
        for e in &content.analysis.exports {
            tx.prepare_cached("insert into exports values(?1,?2,?3,?4)")?
                .execute(params![blob, e.name, e.source, e.spec])?;
        }
        for c in &content.chunks {
            tx.prepare_cached("insert into chunks(blob,symbol,line,end_line) values(?1,?2,?3,?4)")?
                .execute(params![blob, c.symbol, c.line, c.end_line])?;
            tx.prepare_cached("insert into chunk_text(rowid,symbol,body) values(?1,?2,?3)")?
                .execute(params![tx.last_insert_rowid(), c.names, c.words])?;
        }
        if !content.vectors.is_empty() {
            tx.prepare_cached("insert into vectors values(?1,?2)")?
                .execute(params![blob, content.vectors])?;
        }
        tx.prepare_cached("insert into grams(rowid,body) values(?1,?2)")?
            .execute(params![blob, content.grams])?;
    }
    // In key order, so that one batch touches each page of the table once.
    refs.sort_unstable_by_key(|(name, blob, via, _)| (*name, *blob, *via));
    for (name, blob, via, lines) in refs {
        tx.prepare_cached("insert into refs values(?1,?2,?3,?4)")?
            .execute(params![name, blob, via, encode(lines)])?;
    }
    Ok(stored)
}

fn collect_garbage(tx: &Connection) -> rusqlite::Result<()> {
    tx.execute_batch(
        "update blobs set unused_since=null
           where unused_since is not null and exists(select 1 from files where blob=blobs.id);
         update blobs set unused_since=unixepoch()
           where unused_since is null and not exists(select 1 from files where blob=blobs.id);",
    )?;
    let expired = "select id from blobs where unused_since < unixepoch() - ?1";
    for statement in [
        format!("delete from chunk_text where rowid in (select id from chunks where blob in ({expired}))"),
        format!("delete from chunks where blob in ({expired})"),
        format!("delete from vectors where blob in ({expired})"),
        format!("delete from grams where rowid in ({expired})"),
        format!("delete from symbols where blob in ({expired})"),
        format!("delete from refs where blob in ({expired})"),
        format!("delete from imports where blob in ({expired})"),
        format!("delete from exports where blob in ({expired})"),
        "delete from blobs where unused_since < unixepoch() - ?1".to_string(),
    ] {
        tx.execute(&statement, [KEEP_UNUSED_SECS])?;
    }
    Ok(())
}
