import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  ExecutionRecordCorruptError,
  ExecutionStoreUnavailableError,
  EXECUTION_RECORD_STATES,
  IDEMPOTENCY_CLASSES,
  MAX_PERSISTED_OUTPUT_BYTES,
} from "./execution-record.ts";
import type {
  ExecutionClaim,
  ExecutionRecord,
  ExecutionRecordState,
  ExecutionRecordStorePort,
  IdempotencyClass,
} from "./execution-record.ts";
import type { ExecutionErrorCode } from "../ports/execution-runtime.ts";
import type { Json } from "../domain/types.ts";

/* ---------------------------------------------------------------------------
 * Durable execution-record store for the LOCAL TypeScript adapter (Slice 10
 * §24/§43).
 *
 * ## Why SQLite and not PGLite
 *
 * The obvious first instinct is to reuse `@/lib/db` like every other runtime
 * store. That would be wrong here, and the reason matters:
 *
 *   `src/lib/db.ts` constructs PGLite as `new PGlite({ parsers })` — with **no
 *   `dataDir`**. That is an in-memory database. It is entirely correct for
 *   preview app data (it is rebuilt from `migrations/` on every boot), but an
 *   execution-record store whose whole job is to survive a process restart
 *   cannot be built on storage that a process restart erases (§8). Using it
 *   would produce a store that *looks* durable in code review and silently
 *   isn't.
 *
 * `node:sqlite` is a Node 24 built-in — no new dependency — and it is a real
 * on-disk database with real fsync semantics, which is exactly what the Rust
 * side uses for the same reason. The two implementations are meant to be read
 * side by side (`runtime-rs/src/store.rs`).
 *
 * ## What makes the claim atomic
 *
 * A single `INSERT ... ON CONFLICT DO NOTHING` against a PRIMARY KEY. Not a
 * JavaScript lock, not a `Map` guard: those hold only within one process and
 * vanish on restart, which is the case dedup exists for. The database decides
 * the race (§13/§48).
 * ------------------------------------------------------------------------- */

const SCHEMA = `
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
`;

const READINESS_PROBE_ID = "__readiness_probe__";

interface RecordRow {
  execution_id: string;
  capability: string;
  request_fingerprint: string;
  state: string;
  output_json: string | null;
  error_code: string | null;
  error_message: string | null;
  duration_ms: number;
  started_at_ms: number;
  completed_at_ms: number | null;
  runtime_instance_id: string;
  protocol_version: number;
  idempotency_class: string;
}

/** How hard the store fsyncs (§69).
 *
 *  Measured on this machine, per write, WAL mode: `FULL` ≈ 61 ms claim + 44 ms
 *  commit; `NORMAL` ≈ 0.03 ms + 0.02 ms — a ~2000x difference that dominates a
 *  35 ms `hash.files` execution entirely. That is not a micro-optimization
 *  worth hiding, so the tradeoff is an explicit, documented choice:
 *
 *  - `FULL` (default) — every commit reaches the platter before the caller is
 *    answered. Survives process crash AND sudden power loss / OS panic.
 *  - `NORMAL` — in WAL mode a committed record still survives a *process*
 *    crash (SIGKILL, OOM kill), which is the failure this slice's crash tests
 *    exercise. It does NOT survive the machine losing power between commit and
 *    checkpoint: a terminal record could be lost, and the execution would then
 *    look like an unknown outcome on retry.
 *
 *  Mirrors `Durability` in `runtime-rs/src/store.rs`. Default is FULL
 *  deliberately — downgrading is an operator's informed decision about their
 *  hardware, never a silent default chosen for a benchmark number. */
export const STORE_DURABILITY = ["FULL", "NORMAL"] as const;
export type StoreDurability = (typeof STORE_DURABILITY)[number];

/** An unrecognized value means FULL: a typo must never quietly weaken
 *  durability. */
export function parseStoreDurability(value: string | undefined): StoreDurability {
  return value?.trim().toUpperCase() === "NORMAL" ? "NORMAL" : "FULL";
}

export interface SqliteExecutionRecordStoreOptions {
  /** Absolute path to the database file. `:memory:` is accepted for unit tests
   *  of pure logic, but never by the production selection path — a
   *  memory-backed record store is not durable and must not masquerade as one. */
  path: string;
  /** Identifies this process's lifetime (§17). A STARTED record carrying a
   *  DIFFERENT id is one this process did not create, which is how a crashed
   *  predecessor's orphan is recognized. Fresh per start, deliberately. */
  runtimeInstanceId: string;
  /** Opens the database without write access — the real degraded state of a
   *  read-only replica or a volume remounted `ro` after an I/O error. Such a
   *  store cannot claim, so the adapter fails closed (§46). */
  readOnly?: boolean;
  /** Defaults to FULL. See `STORE_DURABILITY` for the measured cost of each
   *  level and exactly which failures each one survives. */
  durability?: StoreDurability;
}

export class SqliteExecutionRecordStore implements ExecutionRecordStorePort {
  private readonly db: DatabaseSync;
  private readonly runtimeInstanceId: string;

  constructor(options: SqliteExecutionRecordStoreOptions) {
    this.runtimeInstanceId = options.runtimeInstanceId;
    if (options.path !== ":memory:") {
      try {
        mkdirSync(dirname(options.path), { recursive: true });
      } catch (err) {
        throw new ExecutionStoreUnavailableError(`cannot create the execution-store directory: ${message(err)}`);
      }
    }
    try {
      this.db = new DatabaseSync(options.path, options.readOnly ? { readOnly: true } : {});
    } catch (err) {
      throw new ExecutionStoreUnavailableError(`cannot open ${options.path}: ${message(err)}`);
    }
    if (!options.readOnly) {
      try {
        // WAL keeps readers off the writer's back. The synchronous level
        // decides how much a committed terminal record survives — see
        // STORE_DURABILITY, where the measured cost of each option lives.
        this.db.exec("pragma journal_mode = WAL");
        // A pragma cannot be parameterized, so the value is re-derived from
        // the closed union rather than interpolated from caller input.
        this.db.exec(options.durability === "NORMAL" ? "pragma synchronous = NORMAL" : "pragma synchronous = FULL");
        this.db.exec("pragma busy_timeout = 5000");
        this.db.exec(SCHEMA);
      } catch (err) {
        throw new ExecutionStoreUnavailableError(`cannot initialize the execution store: ${message(err)}`);
      }
    }
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // Closing an already-closed handle is not an error worth surfacing.
    }
  }

  async claim(input: {
    executionId: string;
    capability: string;
    requestFingerprint: string;
    protocolVersion: number;
    idempotencyClass: IdempotencyClass;
  }): Promise<ExecutionClaim> {
    let changes: number;
    try {
      // One statement decides the whole race: the PRIMARY KEY means exactly
      // one concurrent caller inserts, and every other caller sees 0 changes
      // and must read what is already there. No check-then-insert window.
      const result = this.db
        .prepare(
          `insert into execution_records
             (execution_id, capability, request_fingerprint, state, duration_ms,
              started_at_ms, runtime_instance_id, protocol_version, idempotency_class)
           values (?, ?, ?, 'STARTED', 0, ?, ?, ?, ?)
           on conflict(execution_id) do nothing`,
        )
        .run(
          input.executionId,
          input.capability,
          input.requestFingerprint,
          Date.now(),
          this.runtimeInstanceId,
          input.protocolVersion,
          input.idempotencyClass,
        );
      changes = Number(result.changes);
    } catch (err) {
      throw new ExecutionStoreUnavailableError(message(err));
    }

    if (changes === 1) return { claimed: true };

    const existing = await this.load(input.executionId);
    if (!existing) {
      // The key rejected the insert but the row is unreadable — something is
      // wrong with the store. Refuse rather than dispatch.
      throw new ExecutionRecordCorruptError(`conflict on ${input.executionId} but no record could be read back`);
    }
    return { claimed: false, existing };
  }

  async load(executionId: string): Promise<ExecutionRecord | null> {
    let row: RecordRow | undefined;
    try {
      row = this.db.prepare("select * from execution_records where execution_id = ?").get(executionId) as RecordRow | undefined;
    } catch (err) {
      throw new ExecutionStoreUnavailableError(message(err));
    }
    return row ? toRecord(row) : null;
  }

  async complete(executionId: string, state: Exclude<ExecutionRecordState, "STARTED">, result: NonNullable<ExecutionRecord["result"]>): Promise<void> {
    let outputJson = result.output === undefined ? null : JSON.stringify(result.output);
    let errorCode: string | null = result.error?.code ?? null;
    let errorMessage: string | null = result.error?.message ?? null;

    // Oversized results are replaced by a typed marker rather than stored
    // (§16). The execution still reports its real result to THIS caller; only
    // the replay copy is elided, and a replay then says so explicitly instead
    // of silently re-running the capability.
    if (outputJson !== null && Buffer.byteLength(outputJson, "utf8") > MAX_PERSISTED_OUTPUT_BYTES) {
      const size = Buffer.byteLength(outputJson, "utf8");
      outputJson = null;
      errorCode = "INTERNAL";
      errorMessage = `result of ${size} bytes exceeds the ${MAX_PERSISTED_OUTPUT_BYTES}-byte replay limit and was not persisted`;
    }

    try {
      // `state = 'STARTED'` in the WHERE clause makes the terminal write
      // once-only: a terminal record is never overwritten by a later writer.
      this.db
        .prepare(
          `update execution_records
              set state = ?, output_json = ?, error_code = ?, error_message = ?,
                  duration_ms = ?, completed_at_ms = ?
            where execution_id = ? and state = 'STARTED'`,
        )
        .run(state, outputJson, errorCode, errorMessage, result.durationMs, Date.now(), executionId);
    } catch (err) {
      throw new ExecutionStoreUnavailableError(message(err));
    }
  }

  async abandonUnstarted(executionId: string): Promise<void> {
    try {
      this.db.prepare("delete from execution_records where execution_id = ? and state = 'STARTED'").run(executionId);
    } catch (err) {
      throw new ExecutionStoreUnavailableError(message(err));
    }
  }

  async isReady(): Promise<boolean> {
    // A real round trip that exercises the WRITE path, not just a read. A
    // store that can be read but not written cannot claim an execution, so
    // reporting it ready would advertise protection it cannot give. The
    // savepoint is rolled back, so the probe leaves nothing behind.
    try {
      this.db.exec("savepoint readiness_probe");
    } catch {
      return false;
    }
    let writable = false;
    try {
      this.db
        .prepare(
          `insert into execution_records
             (execution_id, capability, request_fingerprint, state, duration_ms,
              started_at_ms, runtime_instance_id, protocol_version, idempotency_class)
           values (?, '', '', 'STARTED', 0, 0, '', 0, 'PURE')
           on conflict(execution_id) do nothing`,
        )
        .run(READINESS_PROBE_ID);
      writable = true;
    } catch {
      writable = false;
    }
    try {
      this.db.exec("rollback to readiness_probe");
      this.db.exec("release readiness_probe");
    } catch {
      // A failed rollback means the handle is unusable; not ready either way.
      return false;
    }
    return writable;
  }
}

/* --- row decoding ------------------------------------------------------- */

function toRecord(row: RecordRow): ExecutionRecord {
  // A state or class string this build does not know is CORRUPTION, not a
  // value to guess at (§47). Guessing would mean acting on a record whose
  // meaning is unknown, which is precisely what this slice exists to prevent.
  if (!(EXECUTION_RECORD_STATES as readonly string[]).includes(row.state)) {
    throw new ExecutionRecordCorruptError(`unknown execution state: ${row.state}`);
  }
  if (!(IDEMPOTENCY_CLASSES as readonly string[]).includes(row.idempotency_class)) {
    throw new ExecutionRecordCorruptError(`unknown idempotency class: ${row.idempotency_class}`);
  }

  const state = row.state as ExecutionRecordState;
  const record: ExecutionRecord = {
    executionId: row.execution_id,
    capability: row.capability,
    requestFingerprint: row.request_fingerprint,
    state,
    startedAt: new Date(row.started_at_ms).toISOString(),
    ...(row.completed_at_ms == null ? {} : { completedAt: new Date(row.completed_at_ms).toISOString() }),
    runtimeInstanceId: row.runtime_instance_id,
    protocolVersion: Number(row.protocol_version),
    idempotencyClass: row.idempotency_class as IdempotencyClass,
  };

  if (state !== "STARTED") {
    let output: Record<string, Json> | undefined;
    if (row.output_json != null) {
      try {
        output = JSON.parse(row.output_json) as Record<string, Json>;
      } catch {
        // A stored result that will not parse is a corrupt record, not a
        // reason to re-run the capability.
        throw new ExecutionRecordCorruptError(`stored result for ${row.execution_id} could not be decoded`);
      }
    }
    record.result = {
      ...(output === undefined ? {} : { output }),
      ...(row.error_code == null ? {} : { error: { code: row.error_code as ExecutionErrorCode, message: row.error_message ?? "stored failure" } }),
      durationMs: Number(row.duration_ms),
    };
  }

  return record;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
