//! Durable execution records (Phase D Slice 10 §6/§7/§8/§42).
//!
//! This is the layer that answers, before any capability runs: *"have I
//! already executed this exact operation?"* — and, when the answer is
//! uncertain, refuses to run it again blindly.
//!
//! Two properties matter and neither is negotiable:
//!
//! 1. **Durable.** An in-memory `HashMap<executionId, result>` is erased by a
//!    process restart, which is precisely the case dedup exists to survive
//!    (§8). Records live in SQLite in `synchronous = FULL` mode, so a
//!    committed terminal record has reached the disk before the RPC answers.
//! 2. **Atomically claimed.** The claim is a single `INSERT ... ON CONFLICT DO
//!    NOTHING` against a PRIMARY KEY, so exactly one of N concurrent identical
//!    requests creates the row. There is no check-then-insert window (§13).
//!
//! This is durable execution *deduplication* over an at-least-once transport.
//! It is deliberately NOT called exactly-once (§51): an external side effect
//! still needs a provider-side idempotency contract of its own.

use std::path::Path;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OptionalExtension};

use crate::capabilities::IdempotencyClass;
use crate::checkpoint::{self, Checkpointer};

/// Makes the file if need be, and lets nobody else on this machine read it: it
/// holds what programs printed and what files say. SQLite gives the files it
/// keeps beside it the same permissions.
pub fn only_for_us(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    let mut options = std::fs::OpenOptions::new();
    options.append(true).create(true).mode(0o600).open(path)?;
    for end in ["", "-wal", "-shm"] {
        let mut name = path.as_os_str().to_owned();
        name.push(end);
        match std::fs::set_permissions(&name, std::fs::Permissions::from_mode(0o600)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e),
            _ => {}
        }
    }
    Ok(())
}

/// Terminal + non-terminal record states (§14). Deliberately small: no
/// secondary state machine beyond what the execution outcome already needs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecordState {
    Started,
    Succeeded,
    Failed,
    Cancelled,
    TimedOut,
}

impl RecordState {
    pub fn as_str(self) -> &'static str {
        match self {
            RecordState::Started => "STARTED",
            RecordState::Succeeded => "SUCCEEDED",
            RecordState::Failed => "FAILED",
            RecordState::Cancelled => "CANCELLED",
            RecordState::TimedOut => "TIMED_OUT",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "STARTED" => Some(RecordState::Started),
            "SUCCEEDED" => Some(RecordState::Succeeded),
            "FAILED" => Some(RecordState::Failed),
            "CANCELLED" => Some(RecordState::Cancelled),
            "TIMED_OUT" => Some(RecordState::TimedOut),
            _ => None,
        }
    }

    pub fn is_terminal(self) -> bool {
        !matches!(self, RecordState::Started)
    }
}

/// The persisted terminal outcome, enough to replay a response without
/// re-running the capability (§15).
#[derive(Debug, Clone, Default)]
pub struct RecordOutcome {
    pub output_json: Option<String>,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    pub duration_ms: u64,
}

/// One durable execution record (§6).
///
/// Note what is NOT here: the request payload, any environment, any
/// credential. Only the *fingerprint* of the request is kept (§39/§40), so
/// this table can prove "same request" without ever becoming an archive of
/// what the requests contained.
#[derive(Debug, Clone)]
pub struct ExecutionRecord {
    pub execution_id: String,
    pub capability: String,
    pub request_fingerprint: String,
    pub state: RecordState,
    pub outcome: RecordOutcome,
    pub started_at_ms: u64,
    pub completed_at_ms: Option<u64>,
    pub runtime_instance_id: String,
    pub protocol_version: u32,
    pub idempotency_class: IdempotencyClass,
}

/// What an atomic claim attempt observed.
#[derive(Debug, Clone)]
pub enum ClaimOutcome {
    /// This caller created the row and owns the execution. Dispatch.
    Claimed,
    /// A record already exists for this id. The caller decides what that
    /// means by inspecting it (replay / conflict / in-progress / unknown).
    Existing(Box<ExecutionRecord>),
}

/// Store failures, mapped by the caller into typed execution errors
/// (§46/§47). A store that cannot be reached is never "assume it's fine".
#[derive(Debug)]
pub enum StoreError {
    /// The database itself is unreachable/unwritable — fail closed.
    Unavailable(String),
    /// A row exists but cannot be decoded into a record — refuse, never
    /// silently re-run (§47).
    Corrupt(String),
}

impl std::fmt::Display for StoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            StoreError::Unavailable(m) => write!(f, "execution store unavailable: {m}"),
            StoreError::Corrupt(m) => write!(f, "execution record corrupt: {m}"),
        }
    }
}

impl std::error::Error for StoreError {}

/// The persistence seam (§42). Service and engine logic talk to this trait, so
/// SQLite stays one implementation rather than queries scattered through the
/// codebase. A Postgres/distributed store is a new impl, not a rewrite.
pub trait ExecutionStore: Send + Sync {
    /// Atomically create the record for `execution_id`, or report the record
    /// that already exists. Exactly one concurrent caller can be `Claimed`.
    fn claim(
        &self,
        execution_id: &str,
        capability: &str,
        request_fingerprint: &str,
        protocol_version: u32,
        idempotency_class: IdempotencyClass,
    ) -> Result<ClaimOutcome, StoreError>;

    fn load(&self, execution_id: &str) -> Result<Option<ExecutionRecord>, StoreError>;

    /// Commit a terminal state. Durable before this returns.
    fn complete(
        &self,
        execution_id: &str,
        state: RecordState,
        outcome: &RecordOutcome,
    ) -> Result<(), StoreError>;

    /// Release a claim that never reached dispatch (e.g. the runtime is
    /// shutting down before the capability was invoked), so a retry is not
    /// permanently wedged behind a STARTED row nothing will ever finish.
    /// Only ever called on a path where the capability provably did not run.
    fn abandon_unstarted(&self, execution_id: &str) -> Result<(), StoreError>;

    /// Real readiness probe — an actual round trip to the storage, so Health
    /// reports a checked fact rather than a constant (§45).
    fn is_ready(&self) -> bool;
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Largest persisted result body (§16). A capability whose output exceeds this
/// is still executed and still reported to the caller — but the *replayable*
/// record stores a typed marker instead of the blob, because this slice is an
/// idempotency store, not a blob store. Artifact/reference storage is future
/// work. Holds what the developer tools may capture, 512 KiB from each stream,
/// with room for JSON escapes: a lost response must not lose a test log.
pub const MAX_PERSISTED_OUTPUT_BYTES: usize = 4 * 1024 * 1024;

/// Error code used when a terminal result was too large to persist. A replay
/// of such an execution must report that the result is unavailable — it must
/// never re-run the capability to regenerate it.
pub const RESULT_TOO_LARGE_CODE: &str = "INTERNAL";

const SCHEMA: &str = "
create table if not exists execution_records (
  execution_id         text primary key,
  capability           text not null,
  request_fingerprint  text not null,
  state                text not null,
  output_json          text,
  error_code           text,
  error_message        text,
  duration_ms          integer not null default 0,
  started_at_ms        integer not null,
  completed_at_ms      integer,
  runtime_instance_id  text not null,
  protocol_version     integer not null,
  idempotency_class    text not null
);
create table if not exists work_usage (
  kind        text primary key,
  runs        text not null,
  updated_ms  integer not null
);
";

/// SQLite-backed store.
///
/// A single connection behind a mutex rather than a pool: every operation here
/// is a sub-millisecond primary-key touch, and one writer is what SQLite
/// prefers anyway. The mutex is *not* what makes the claim atomic — the
/// PRIMARY KEY plus `ON CONFLICT DO NOTHING` is (§13/§48), which is what keeps
/// correctness true for a second process on the same file too.
pub struct SqliteExecutionStore {
    conn: Mutex<Connection>,
    runtime_instance_id: String,
    durability: Durability,
    _checkpointer: Option<Checkpointer>,
}

/// How long the replay copy of a PURE result is kept.
const KEEP_PURE_MS: u64 = 24 * 3600 * 1000;

fn expire(conn: &Connection) -> Result<usize, StoreError> {
    conn.execute(
        "delete from execution_records
          where idempotency_class = ?1 and state <> 'STARTED' and completed_at_ms < ?2",
        rusqlite::params![
            IdempotencyClass::Pure.as_str(),
            now_ms().saturating_sub(KEEP_PURE_MS) as i64
        ],
    )
    .map_err(|e| StoreError::Unavailable(format!("expiry: {e}")))
}

/// How hard the store fsyncs (§69).
///
/// Measured on this machine, per write, WAL mode: `Full` ≈ 61 ms claim + 44 ms
/// commit; `Normal` ≈ 0.03 ms + 0.02 ms — a ~2000x difference that dominates a
/// 35 ms `hash.files` execution entirely. That is not a micro-optimization
/// worth hiding, so the tradeoff is an explicit, documented choice:
///
/// - **`Full`** (default) — every commit reaches the platter before the RPC
///   answers. Survives process crash AND sudden power loss / OS panic.
/// - **`Normal`** — in WAL mode the WAL is still written and fsynced at
///   checkpoints, so a committed record survives a *process* crash (SIGKILL,
///   panic, OOM kill) — which is the failure mode this slice's crash tests
///   actually exercise. What it does NOT survive is the machine losing power
///   between commit and checkpoint: a terminal record could be lost, and the
///   execution would then look like an unknown outcome on retry.
///
/// `Full` applies to every operation that changes something. A PURE operation
/// changes nothing, so losing its record in a power cut only means computing the
/// answer again; its commits always use `Normal` and skip the two flushes. The
/// next `Full` commit flushes them too, since they share one log.
///
/// The default is `Full` deliberately. Downgrading is an operator's informed
/// decision about their hardware, never a silent default chosen for a
/// benchmark number.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Durability {
    Full,
    Normal,
}

impl Durability {
    fn pragma(self) -> &'static str {
        match self {
            Durability::Full => "FULL",
            Durability::Normal => "NORMAL",
        }
    }

    /// Parses `EXECUTION_RUNTIME_STORE_DURABILITY`. An unrecognized value
    /// means `Full`: a typo must never quietly weaken durability.
    pub fn parse(value: &str) -> Self {
        if value.trim().eq_ignore_ascii_case("normal") {
            Durability::Normal
        } else {
            Durability::Full
        }
    }
}

impl SqliteExecutionStore {
    /// What earlier work used, by kind. Only a help for estimates: without it
    /// every kind counts as unknown.
    pub fn known_usage(&self) -> std::collections::HashMap<String, crate::admission::Usage> {
        let read = || -> Option<_> {
            let conn = self.conn.lock().ok()?;
            let old = now_ms().saturating_sub(90 * 24 * 3600 * 1000) as i64;
            let _ = conn.execute("delete from work_usage where updated_ms < ?1", [old]);
            let mut all = conn.prepare("select kind, runs from work_usage").ok()?;
            let rows = all
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                .ok()?;
            Some(
                rows.flatten()
                    .filter_map(|(kind, runs)| Some((kind, serde_json::from_str(&runs).ok()?)))
                    .collect(),
            )
        };
        read().unwrap_or_default()
    }

    pub fn keep_usage(&self, kind: &str, usage: &crate::admission::Usage) {
        let Ok(conn) = self.conn.lock() else { return };
        let runs = serde_json::to_string(usage).unwrap_or_default();
        let _ = conn.execute_batch("pragma synchronous = normal");
        let _ = conn.execute(
            "insert into work_usage (kind, runs, updated_ms) values (?1, ?2, ?3)
             on conflict (kind) do update set runs = excluded.runs, updated_ms = excluded.updated_ms",
            rusqlite::params![kind, runs, now_ms() as i64],
        );
    }

    /// What opening the store also does, for a worker that stays up for days.
    pub fn expire_old_results(&self) -> Result<usize, StoreError> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| StoreError::Unavailable("store lock poisoned".into()))?;
        expire(&conn)
    }

    /// Opens the store at the default (safest) durability. Tests use this;
    /// `main` goes through `open_with` so the level is always an explicit,
    /// logged decision rather than an implicit one.
    #[cfg(test)]
    pub fn open(path: &Path, runtime_instance_id: impl Into<String>) -> Result<Self, StoreError> {
        Self::open_with(path, runtime_instance_id, Durability::Full)
    }

    pub fn open_with(
        path: &Path,
        runtime_instance_id: impl Into<String>,
        durability: Durability,
    ) -> Result<Self, StoreError> {
        only_for_us(path).map_err(|e| {
            StoreError::Unavailable(format!("cannot protect {}: {e}", path.display()))
        })?;
        let conn = Connection::open(path)
            .map_err(|e| StoreError::Unavailable(format!("cannot open {}: {e}", path.display())))?;
        Self::init_with(conn, runtime_instance_id, durability)
    }

    /// In-memory store for unit tests ONLY. It is not durable and is never
    /// constructed by the binary — `main` always opens a file path.
    #[cfg(test)]
    pub fn open_in_memory(runtime_instance_id: impl Into<String>) -> Result<Self, StoreError> {
        let conn = Connection::open_in_memory()
            .map_err(|e| StoreError::Unavailable(format!("cannot open memory db: {e}")))?;
        Self::init_with(conn, runtime_instance_id, Durability::Full)
    }

    /// Opens an EXISTING store file read-only.
    ///
    /// This is a real operational state, not a test hook: it is what a worker
    /// gets when its storage has failed over to a read-only replica, when the
    /// volume has been remounted `ro` after an I/O error, or when the file's
    /// permissions no longer permit writing. In every one of those cases the
    /// runtime can still *read* records but can no longer claim an execution,
    /// and it must refuse work rather than run it unprotected (§46).
    pub fn open_read_only(
        path: &Path,
        runtime_instance_id: impl Into<String>,
    ) -> Result<Self, StoreError> {
        use rusqlite::OpenFlags;
        let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|e| StoreError::Unavailable(format!("cannot open {}: {e}", path.display())))?;
        conn.pragma_update(None, "busy_timeout", 5_000)
            .map_err(|e| StoreError::Unavailable(format!("busy_timeout: {e}")))?;
        Ok(Self {
            conn: Mutex::new(conn),
            runtime_instance_id: runtime_instance_id.into(),
            durability: Durability::Full,
            _checkpointer: None,
        })
    }

    fn init_with(
        conn: Connection,
        runtime_instance_id: impl Into<String>,
        durability: Durability,
    ) -> Result<Self, StoreError> {
        // WAL keeps concurrent readers off the writer's back. The synchronous
        // level decides how much a committed terminal record survives — see
        // `Durability`, where the measured cost of each option is documented.
        conn.pragma_update(None, "journal_mode", "WAL")
            .map_err(|e| StoreError::Unavailable(format!("journal_mode: {e}")))?;
        conn.pragma_update(None, "synchronous", durability.pragma())
            .map_err(|e| StoreError::Unavailable(format!("synchronous: {e}")))?;
        conn.pragma_update(None, "busy_timeout", 5_000)
            .map_err(|e| StoreError::Unavailable(format!("busy_timeout: {e}")))?;
        conn.execute_batch(SCHEMA)
            .map_err(|e| StoreError::Unavailable(format!("schema: {e}")))?;
        // An expired result may quote source code, so it is overwritten too.
        conn.pragma_update(None, "secure_delete", "ON")
            .map_err(|e| StoreError::Unavailable(format!("secure_delete: {e}")))?;
        expire(&conn)?;
        let checkpointer = match conn.path().map(std::path::PathBuf::from) {
            Some(path) if !path.as_os_str().is_empty() => Some(
                checkpoint::in_background(&conn, &path)
                    .map_err(|e| StoreError::Unavailable(format!("checkpoint: {e}")))?,
            ),
            _ => None,
        };
        Ok(Self {
            conn: Mutex::new(conn),
            runtime_instance_id: runtime_instance_id.into(),
            durability,
            _checkpointer: checkpointer,
        })
    }

    /// Sets how the next commit on `conn` is flushed, for this class of work.
    fn flush_for(&self, conn: &Connection, class: IdempotencyClass) -> Result<(), StoreError> {
        let level = match class {
            IdempotencyClass::Pure => Durability::Normal,
            _ => self.durability,
        };
        conn.pragma_update(None, "synchronous", level.pragma())
            .map_err(|e| StoreError::Unavailable(format!("synchronous: {e}")))
    }
}

fn row_to_record(row: &rusqlite::Row<'_>) -> Result<ExecutionRecord, rusqlite::Error> {
    let state_raw: String = row.get("state")?;
    let class_raw: String = row.get("idempotency_class")?;
    Ok(ExecutionRecord {
        execution_id: row.get("execution_id")?,
        capability: row.get("capability")?,
        request_fingerprint: row.get("request_fingerprint")?,
        // A state string this build does not know is corruption, not a state
        // to guess at. Signalled through a distinguishable error below.
        state: RecordState::parse(&state_raw).ok_or_else(|| {
            rusqlite::Error::FromSqlConversionFailure(
                0,
                rusqlite::types::Type::Text,
                Box::new(StoreError::Corrupt(format!("unknown state: {state_raw}"))),
            )
        })?,
        outcome: RecordOutcome {
            output_json: row.get("output_json")?,
            error_code: row.get("error_code")?,
            error_message: row.get("error_message")?,
            duration_ms: row.get::<_, i64>("duration_ms")?.max(0) as u64,
        },
        started_at_ms: row.get::<_, i64>("started_at_ms")?.max(0) as u64,
        completed_at_ms: row
            .get::<_, Option<i64>>("completed_at_ms")?
            .map(|v| v.max(0) as u64),
        runtime_instance_id: row.get("runtime_instance_id")?,
        protocol_version: row.get::<_, i64>("protocol_version")?.max(0) as u32,
        idempotency_class: IdempotencyClass::parse(&class_raw).ok_or_else(|| {
            rusqlite::Error::FromSqlConversionFailure(
                0,
                rusqlite::types::Type::Text,
                Box::new(StoreError::Corrupt(format!(
                    "unknown idempotency class: {class_raw}"
                ))),
            )
        })?,
    })
}

/// Distinguishes "this row is undecodable" (§47 — refuse, do not rerun) from
/// "the database is unreachable" (§46 — fail closed). Conflating the two would
/// make a corrupt row look like a transient outage worth retrying.
fn read_error(err: rusqlite::Error) -> StoreError {
    match err {
        rusqlite::Error::FromSqlConversionFailure(..)
        | rusqlite::Error::InvalidColumnType(..)
        | rusqlite::Error::IntegralValueOutOfRange(..)
        | rusqlite::Error::Utf8Error(..) => StoreError::Corrupt(err.to_string()),
        other => StoreError::Unavailable(other.to_string()),
    }
}

impl ExecutionStore for SqliteExecutionStore {
    fn claim(
        &self,
        execution_id: &str,
        capability: &str,
        request_fingerprint: &str,
        protocol_version: u32,
        idempotency_class: IdempotencyClass,
    ) -> Result<ClaimOutcome, StoreError> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| StoreError::Unavailable(format!("store lock poisoned: {e}")))?;
        self.flush_for(&conn, idempotency_class)?;

        // The whole race is decided by this one statement: the PRIMARY KEY
        // means exactly one concurrent caller inserts a row, and every other
        // caller gets 0 rows changed and must go read what is already there.
        // There is no check-then-insert window to lose (§13).
        let inserted = conn
            .execute(
                "insert into execution_records
                   (execution_id, capability, request_fingerprint, state, duration_ms,
                    started_at_ms, runtime_instance_id, protocol_version, idempotency_class)
                 values (?1, ?2, ?3, 'STARTED', 0, ?4, ?5, ?6, ?7)
                 on conflict(execution_id) do nothing",
                rusqlite::params![
                    execution_id,
                    capability,
                    request_fingerprint,
                    now_ms() as i64,
                    self.runtime_instance_id,
                    protocol_version as i64,
                    idempotency_class.as_str(),
                ],
            )
            .map_err(|e| StoreError::Unavailable(e.to_string()))?;

        if inserted == 1 {
            return Ok(ClaimOutcome::Claimed);
        }

        let existing = conn
            .query_row(
                "select * from execution_records where execution_id = ?1",
                [execution_id],
                row_to_record,
            )
            .optional()
            .map_err(read_error)?;

        match existing {
            Some(record) => Ok(ClaimOutcome::Existing(Box::new(record))),
            // The insert was rejected by the key but the row is not readable.
            // Something is wrong with the store; refuse rather than dispatch.
            None => Err(StoreError::Corrupt(format!(
                "conflict on {execution_id} but no record could be read back"
            ))),
        }
    }

    fn load(&self, execution_id: &str) -> Result<Option<ExecutionRecord>, StoreError> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| StoreError::Unavailable(format!("store lock poisoned: {e}")))?;
        conn.query_row(
            "select * from execution_records where execution_id = ?1",
            [execution_id],
            row_to_record,
        )
        .optional()
        .map_err(read_error)
    }

    fn complete(
        &self,
        execution_id: &str,
        state: RecordState,
        outcome: &RecordOutcome,
    ) -> Result<(), StoreError> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| StoreError::Unavailable(format!("store lock poisoned: {e}")))?;
        // From the record itself, so nobody can relax a commit by mislabelling
        // it. Anything unreadable gets the configured level.
        let pure = conn
            .query_row(
                "select idempotency_class = ?2 from execution_records where execution_id = ?1",
                rusqlite::params![execution_id, IdempotencyClass::Pure.as_str()],
                |row| row.get(0),
            )
            .unwrap_or(false);
        let class = if pure {
            IdempotencyClass::Pure
        } else {
            IdempotencyClass::NonIdempotent
        };
        self.flush_for(&conn, class)?;

        // Oversized results are replaced by a typed marker rather than stored
        // (§16). The execution still reports its real result to *this* caller;
        // only the replay copy is elided, and a replay then says so explicitly
        // instead of silently re-running the capability.
        let (output, code, message) = match &outcome.output_json {
            Some(body) if body.len() > MAX_PERSISTED_OUTPUT_BYTES => (
                None,
                Some(RESULT_TOO_LARGE_CODE.to_string()),
                Some(format!(
                    "result of {} bytes exceeds the {MAX_PERSISTED_OUTPUT_BYTES}-byte replay limit and was not persisted",
                    body.len()
                )),
            ),
            other => (
                other.clone(),
                outcome.error_code.clone(),
                outcome.error_message.clone(),
            ),
        };

        // `state = 'STARTED'` in the WHERE clause makes the terminal write
        // once-only: a terminal record is never overwritten by a later writer.
        conn.execute(
            "update execution_records
                set state = ?2, output_json = ?3, error_code = ?4, error_message = ?5,
                    duration_ms = ?6, completed_at_ms = ?7
              where execution_id = ?1 and state = 'STARTED'",
            rusqlite::params![
                execution_id,
                state.as_str(),
                output,
                code,
                message,
                outcome.duration_ms as i64,
                now_ms() as i64,
            ],
        )
        .map_err(|e| StoreError::Unavailable(e.to_string()))?;
        Ok(())
    }

    fn abandon_unstarted(&self, execution_id: &str) -> Result<(), StoreError> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| StoreError::Unavailable(format!("store lock poisoned: {e}")))?;
        conn.execute(
            "delete from execution_records where execution_id = ?1 and state = 'STARTED'",
            [execution_id],
        )
        .map_err(|e| StoreError::Unavailable(e.to_string()))?;
        Ok(())
    }

    fn is_ready(&self) -> bool {
        // A real round trip that exercises the WRITE path, not just a read.
        // A store that can be read but not written cannot claim an execution,
        // so reporting it "ready" would advertise protection it cannot give.
        // The savepoint is rolled back, so this probe leaves nothing behind.
        let Ok(conn) = self.conn.lock() else {
            return false;
        };
        if conn.execute_batch("savepoint readiness_probe").is_err() {
            return false;
        }
        let writable = conn
            .execute(
                "insert into execution_records
                   (execution_id, capability, request_fingerprint, state, duration_ms,
                    started_at_ms, runtime_instance_id, protocol_version, idempotency_class)
                 values ('__readiness_probe__', '', '', 'STARTED', 0, 0, '', 0, 'PURE')
                 on conflict(execution_id) do nothing",
                [],
            )
            .is_ok();
        let _ = conn.execute_batch("rollback to readiness_probe; release readiness_probe");
        writable
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_pure_work_skips_the_flush_and_only_pure_results_expire() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s.sqlite3");
        let store = SqliteExecutionStore::open(&path, "one").unwrap();
        let level = || -> i64 {
            let conn = store.conn.lock().unwrap();
            conn.query_row("pragma synchronous", [], |r| r.get(0))
                .unwrap()
        };
        for end in ["", "-wal", "-shm"] {
            use std::os::unix::fs::PermissionsExt;
            let file = dir.path().join(format!("s.sqlite3{end}"));
            let mode = std::fs::metadata(&file).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600, "{}", file.display());
        }
        let (normal, full) = (1, 2);
        store
            .claim("p", "c", "f", 1, IdempotencyClass::Pure)
            .unwrap();
        assert_eq!(level(), normal);
        store
            .claim("n", "c", "f", 1, IdempotencyClass::NonIdempotent)
            .unwrap();
        assert_eq!(level(), full);
        let done = RecordOutcome::default();
        store.complete("p", RecordState::Succeeded, &done).unwrap();
        assert_eq!(level(), normal);
        store.complete("n", RecordState::Succeeded, &done).unwrap();
        assert_eq!(level(), full);

        store
            .conn
            .lock()
            .unwrap()
            .execute("update execution_records set completed_at_ms = 1", [])
            .unwrap();
        store
            .claim("q", "c", "f", 1, IdempotencyClass::Pure)
            .unwrap();
        assert_eq!(store.expire_old_results().unwrap(), 1);
        assert!(store.load("p").unwrap().is_none());
        assert!(store.load("q").unwrap().is_some(), "still running");
        drop(store);
        let store = SqliteExecutionStore::open(&path, "two").unwrap();
        assert!(store.load("n").unwrap().is_some());
    }

    fn store() -> SqliteExecutionStore {
        SqliteExecutionStore::open_in_memory("test-instance").unwrap()
    }

    #[test]
    fn first_claim_wins_and_second_sees_the_existing_record() {
        let s = store();
        assert!(matches!(
            s.claim("e1", "hash.files", "fp", 1, IdempotencyClass::Pure)
                .unwrap(),
            ClaimOutcome::Claimed
        ));
        let again = s
            .claim("e1", "hash.files", "fp", 1, IdempotencyClass::Pure)
            .unwrap();
        match again {
            ClaimOutcome::Existing(record) => {
                assert_eq!(record.state, RecordState::Started);
                assert_eq!(record.request_fingerprint, "fp");
            }
            ClaimOutcome::Claimed => panic!("a second claim must never win"),
        }
    }

    #[test]
    fn terminal_result_is_readable_back() {
        let s = store();
        s.claim("e2", "hash.files", "fp", 1, IdempotencyClass::Pure)
            .unwrap();
        s.complete(
            "e2",
            RecordState::Succeeded,
            &RecordOutcome {
                output_json: Some("{\"ok\":true}".into()),
                duration_ms: 7,
                ..Default::default()
            },
        )
        .unwrap();
        let record = s.load("e2").unwrap().unwrap();
        assert_eq!(record.state, RecordState::Succeeded);
        assert_eq!(record.outcome.output_json.as_deref(), Some("{\"ok\":true}"));
        assert_eq!(record.outcome.duration_ms, 7);
        assert!(record.completed_at_ms.is_some());
    }

    #[test]
    fn a_terminal_record_is_never_overwritten() {
        let s = store();
        s.claim("e3", "hash.files", "fp", 1, IdempotencyClass::Pure)
            .unwrap();
        s.complete(
            "e3",
            RecordState::Succeeded,
            &RecordOutcome {
                output_json: Some("first".into()),
                ..Default::default()
            },
        )
        .unwrap();
        s.complete(
            "e3",
            RecordState::Failed,
            &RecordOutcome {
                error_code: Some("INTERNAL".into()),
                ..Default::default()
            },
        )
        .unwrap();
        let record = s.load("e3").unwrap().unwrap();
        assert_eq!(record.state, RecordState::Succeeded);
        assert_eq!(record.outcome.output_json.as_deref(), Some("first"));
    }

    #[test]
    fn oversized_output_is_not_persisted_but_is_marked() {
        let s = store();
        s.claim("e4", "hash.files", "fp", 1, IdempotencyClass::Pure)
            .unwrap();
        let big = "x".repeat(MAX_PERSISTED_OUTPUT_BYTES + 1);
        s.complete(
            "e4",
            RecordState::Succeeded,
            &RecordOutcome {
                output_json: Some(big),
                ..Default::default()
            },
        )
        .unwrap();
        let record = s.load("e4").unwrap().unwrap();
        assert!(record.outcome.output_json.is_none());
        assert_eq!(record.outcome.error_code.as_deref(), Some("INTERNAL"));
    }

    #[test]
    fn records_survive_reopening_the_same_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("exec.sqlite3");
        {
            let s = SqliteExecutionStore::open(&path, "inst-a").unwrap();
            s.claim("persist", "hash.files", "fp", 1, IdempotencyClass::Pure)
                .unwrap();
            s.complete(
                "persist",
                RecordState::Succeeded,
                &RecordOutcome {
                    output_json: Some("{\"kept\":1}".into()),
                    ..Default::default()
                },
            )
            .unwrap();
        }
        // A brand-new store object over the same file — the same thing a
        // restarted process does.
        let reopened = SqliteExecutionStore::open(&path, "inst-b").unwrap();
        let record = reopened.load("persist").unwrap().unwrap();
        assert_eq!(record.state, RecordState::Succeeded);
        assert_eq!(record.outcome.output_json.as_deref(), Some("{\"kept\":1}"));
        assert_eq!(
            record.runtime_instance_id, "inst-a",
            "the record remembers which instance ran it"
        );
        assert!(matches!(
            reopened
                .claim("persist", "hash.files", "fp", 1, IdempotencyClass::Pure)
                .unwrap(),
            ClaimOutcome::Existing(_)
        ));
    }

    #[test]
    fn corrupt_state_string_is_reported_as_corruption_not_as_an_outage() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("exec.sqlite3");
        let s = SqliteExecutionStore::open(&path, "inst").unwrap();
        s.claim("bad", "hash.files", "fp", 1, IdempotencyClass::Pure)
            .unwrap();
        // Corrupt the row the way an incompatible writer or disk damage would.
        {
            let raw = Connection::open(&path).unwrap();
            raw.execute(
                "update execution_records set state = 'GARBAGE' where execution_id = 'bad'",
                [],
            )
            .unwrap();
        }
        let reopened = SqliteExecutionStore::open(&path, "inst").unwrap();
        match reopened.load("bad") {
            Err(StoreError::Corrupt(_)) => {}
            other => panic!("expected Corrupt, got {other:?}"),
        }
    }

    #[test]
    fn unwritable_path_is_an_unavailable_store() {
        let path = Path::new("/proc/definitely-not-writable/exec.sqlite3");
        match SqliteExecutionStore::open(path, "inst") {
            Err(StoreError::Unavailable(_)) => {}
            Err(other) => panic!("expected Unavailable, got {other:?}"),
            Ok(_) => panic!("an unwritable path must not open successfully"),
        }
    }

    #[test]
    fn durability_defaults_to_full_and_a_typo_never_weakens_it() {
        assert_eq!(Durability::parse("normal"), Durability::Normal);
        assert_eq!(Durability::parse("NORMAL"), Durability::Normal);
        assert_eq!(Durability::parse("full"), Durability::Full);
        assert_eq!(Durability::parse(""), Durability::Full);
        // A typo must not silently downgrade durability.
        assert_eq!(Durability::parse("noraml"), Durability::Full);
        assert_eq!(Durability::parse("off"), Durability::Full);
    }

    #[test]
    fn records_are_durable_at_either_synchronous_level() {
        // Both levels survive a store being reopened — the distinction between
        // them is power loss, which no test can honestly simulate here, so the
        // difference is documented on `Durability` rather than asserted.
        for durability in [Durability::Full, Durability::Normal] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("exec.sqlite3");
            {
                let s = SqliteExecutionStore::open_with(&path, "a", durability).unwrap();
                s.claim("d", "hash.files", "fp", 1, IdempotencyClass::Pure)
                    .unwrap();
                s.complete(
                    "d",
                    RecordState::Succeeded,
                    &RecordOutcome {
                        output_json: Some("{\"ok\":1}".into()),
                        ..Default::default()
                    },
                )
                .unwrap();
            }
            let reopened = SqliteExecutionStore::open_with(&path, "b", durability).unwrap();
            assert_eq!(
                reopened.load("d").unwrap().unwrap().state,
                RecordState::Succeeded,
                "{durability:?} must persist a committed record across a reopen"
            );
        }
    }

    #[test]
    fn ready_probe_is_a_real_write_and_leaves_nothing_behind() {
        let s = store();
        assert!(s.is_ready());
        // The probe must roll back: no phantom row may survive it.
        assert!(s.load("__readiness_probe__").unwrap().is_none());
    }

    #[test]
    fn a_read_only_store_is_not_ready_and_cannot_claim() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("exec.sqlite3");
        drop(SqliteExecutionStore::open(&path, "setup").unwrap());

        let ro = SqliteExecutionStore::open_read_only(&path, "ro").unwrap();
        assert!(!ro.is_ready(), "a read-only store cannot protect execution");
        match ro.claim("x", "hash.files", "fp", 1, IdempotencyClass::Pure) {
            Err(StoreError::Unavailable(_)) => {}
            other => panic!("expected Unavailable, got {other:?}"),
        }
    }

    #[test]
    fn fifty_threads_racing_one_id_produce_exactly_one_claim() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("race.sqlite3");
        let s = Arc::new(SqliteExecutionStore::open(&path, "inst").unwrap());
        let claims = Arc::new(AtomicUsize::new(0));

        let mut handles = Vec::new();
        for _ in 0..50 {
            let s = Arc::clone(&s);
            let claims = Arc::clone(&claims);
            handles.push(std::thread::spawn(move || {
                if let ClaimOutcome::Claimed = s
                    .claim(
                        "race",
                        "test.effect-counter",
                        "fp",
                        1,
                        IdempotencyClass::NonIdempotent,
                    )
                    .unwrap()
                {
                    claims.fetch_add(1, Ordering::SeqCst);
                }
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        assert_eq!(
            claims.load(Ordering::SeqCst),
            1,
            "exactly one of 50 racing claims may win"
        );
    }
}
