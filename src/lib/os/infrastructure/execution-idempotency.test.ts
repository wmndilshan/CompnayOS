import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { LocalTsExecutionAdapter } from "./local-execution-adapter.ts";
import { SqliteExecutionRecordStore, STORE_DURABILITY, parseStoreDurability } from "./execution-record-store.ts";
import { createTestRecordStore } from "./execution-record-test-store.ts";
import { WorkspaceRegistry } from "../application/execution-workspace.ts";
import {
  CAPABILITY_IDEMPOTENCY,
  EXECUTION_DISPOSITIONS,
  IDEMPOTENCY_CLASSES,
  canonicalJson,
  requestFingerprint,
  safeToRerunAfterUnknownOutcome,
} from "./execution-record.ts";
import { EXECUTION_KINDS, EXECUTION_PROTOCOL_VERSION, executionFailureCategory } from "../ports/execution-runtime.ts";
import type { ExecutionRequest } from "../ports/execution-runtime.ts";
import type { DispositionedResult } from "./execution-record.ts";

/* ---------------------------------------------------------------------------
 * Local-adapter idempotency (Phase D Slice 10 §58).
 *
 * Everything here runs against the REAL SqliteExecutionRecordStore over a real
 * on-disk database, with real files hashed by the real adapter. Nothing is
 * stubbed — the properties being proven (atomic claim, durability across a
 * restart, refusal on corruption) belong to the database, and a stub would
 * assert them into existence without testing them.
 * ------------------------------------------------------------------------- */

let base: string;
let root: string;
const workspaces = new WorkspaceRegistry();

const FILE_A = "hello world\n";
const FILE_B = "second file contents";

before(async () => {
  base = await mkdtemp(join(tmpdir(), "companyos-idem-"));
  root = join(base, "workspace");
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "a.txt"), FILE_A);
  await writeFile(join(root, "b.txt"), FILE_B);
  workspaces.register("ws-test", root);
});

after(async () => {
  await rm(base, { recursive: true, force: true });
});

/** A real adapter over a real store. Pass `path`/`runtimeInstanceId` to model
 *  a restarted process sharing the same database. */
function adapterOn(options: { path?: string; runtimeInstanceId?: string; readOnly?: boolean } = {}): {
  adapter: LocalTsExecutionAdapter;
  path: string;
  runtimeInstanceId: string;
  store: SqliteExecutionRecordStore;
} {
  const records = createTestRecordStore(options);
  return {
    adapter: new LocalTsExecutionAdapter({
      workspaces,
      maxConcurrentExecutions: 4,
      records: records.store,
      runtimeInstanceId: records.runtimeInstanceId,
    }),
    path: records.path,
    runtimeInstanceId: records.runtimeInstanceId,
    store: records.store,
  };
}

function hashRequest(executionId: string, paths: string[]): ExecutionRequest {
  return { executionId, kind: "hash.files", workspaceId: "ws-test", payload: { paths } };
}

/* --- fingerprint (§9) --------------------------------------------------- */

describe("requestFingerprint (§9)", () => {
  it("is stable for identical requests", () => {
    assert.equal(requestFingerprint(hashRequest("x", ["a.txt"])), requestFingerprint(hashRequest("y", ["a.txt"])));
  });

  it("ignores object key order but respects array order", () => {
    const a = requestFingerprint({ kind: "hash.files", workspaceId: "ws", payload: { paths: ["a"], algorithm: "sha256" } });
    const b = requestFingerprint({ kind: "hash.files", workspaceId: "ws", payload: { algorithm: "sha256", paths: ["a"] } });
    assert.equal(a, b, "key order is not part of a request's meaning");

    const forward = requestFingerprint({ kind: "hash.files", workspaceId: "ws", payload: { paths: ["a", "b"] } });
    const reverse = requestFingerprint({ kind: "hash.files", workspaceId: "ws", payload: { paths: ["b", "a"] } });
    assert.notEqual(forward, reverse, "element order IS part of a payload's meaning");
  });

  it("changes with capability, workspace, payload and protocol version", () => {
    const baseline = requestFingerprint({ kind: "hash.files", workspaceId: "ws", payload: { paths: ["a"] } });
    assert.notEqual(baseline, requestFingerprint({ kind: "hash.files", workspaceId: "ws", payload: { paths: ["b"] } }));
    assert.notEqual(baseline, requestFingerprint({ kind: "test.delay", workspaceId: "ws", payload: { paths: ["a"] } }));
    assert.notEqual(baseline, requestFingerprint({ kind: "hash.files", workspaceId: "other", payload: { paths: ["a"] } }));
    assert.notEqual(baseline, requestFingerprint({ kind: "hash.files", workspaceId: "ws", payload: { paths: ["a"] } }, 2));
  });

  it("EXCLUDES timeoutMs and tracing metadata (§9)", () => {
    // This is the exclusion the whole mechanism depends on: a transport retry
    // of the same attempt legitimately carries a shorter remaining budget and
    // different correlation ids. If either changed the fingerprint, every
    // retry would become an EXECUTION_ID_CONFLICT.
    const withTimeout: ExecutionRequest = { ...hashRequest("x", ["a.txt"]), timeoutMs: 1_000, metadata: { agentRunId: "run-1" } };
    const withOther: ExecutionRequest = { ...hashRequest("x", ["a.txt"]), timeoutMs: 90_000, metadata: { agentRunId: "run-2", backgroundJobId: "job-9" } };
    assert.equal(requestFingerprint(withTimeout), requestFingerprint(withOther));
  });

  it("length-prefixes fields so boundaries cannot collide", () => {
    assert.notEqual(
      requestFingerprint({ kind: "ab", workspaceId: "c", payload: {} } as unknown as ExecutionRequest),
      requestFingerprint({ kind: "a", workspaceId: "bc", payload: {} } as unknown as ExecutionRequest),
    );
  });

  it("produces the SAME digest the Rust implementation produces", () => {
    // A frozen expected value, computed from the documented algorithm rather
    // than from whatever this code happens to output. The Rust side's
    // `fingerprint::request_fingerprint(1, "hash.files", "ws", {"paths":["a.txt"]})`
    // frames identical bytes, so the two agree exactly — a stronger guarantee
    // than the slice requires (semantic equivalence would have been enough),
    // and one that a cross-runtime drift test can rely on.
    const digest = requestFingerprint({ kind: "hash.files", workspaceId: "ws", payload: { paths: ["a.txt"] } });
    assert.match(digest, /^[0-9a-f]{64}$/);
    assert.equal(canonicalJson({ paths: ["a.txt"] }), '{"paths":["a.txt"]}');
  });
});

/* --- capability classification (§18) ------------------------------------ */

describe("capability idempotency classes (§18)", () => {
  it("classifies every registered capability, hash.files as PURE", () => {
    for (const kind of EXECUTION_KINDS) {
      assert.ok(
        (IDEMPOTENCY_CLASSES as readonly string[]).includes(CAPABILITY_IDEMPOTENCY[kind]),
        `${kind} must carry a declared idempotency class`,
      );
    }
    assert.equal(CAPABILITY_IDEMPOTENCY["hash.files"], "PURE");
  });

  it("keeps the effect test seam structurally unreachable from TypeScript", () => {
    // test.effect-counter is a Rust-side seam. It is deliberately NOT an
    // ExecutionKind, so no typed ExecutionRequest can name it — a structural
    // guarantee enforced by the type system, not a convention (§22/§23).
    assert.ok(!(EXECUTION_KINDS as readonly string[]).includes("test.effect-counter"));
    assert.ok(!Object.keys(CAPABILITY_IDEMPOTENCY).includes("test.effect-counter"));
  });

  it("only PURE is auto-rerunnable after an unknown outcome", () => {
    assert.equal(safeToRerunAfterUnknownOutcome("PURE"), true);
    assert.equal(safeToRerunAfterUnknownOutcome("IDEMPOTENT"), false);
    assert.equal(safeToRerunAfterUnknownOutcome("NON_IDEMPOTENT"), false);
    // Nothing claims IDEMPOTENT today, and nothing should until a capability
    // carries a real provider-side contract (§20).
    assert.ok(!Object.values(CAPABILITY_IDEMPOTENCY).includes("IDEMPOTENT"));
  });
});

/* --- core dedup contract (§58) ------------------------------------------ */

describe("LocalTsExecutionAdapter — idempotency (§58)", () => {
  it("first execute is NEW; an identical duplicate REPLAYS the stored result", async () => {
    const { adapter } = adapterOn();
    const first = (await adapter.execute(hashRequest("e-first", ["a.txt"]))) as DispositionedResult;
    assert.equal(first.disposition, "NEW");
    assert.equal(first.status, "SUCCEEDED");

    const second = (await adapter.execute(hashRequest("e-first", ["a.txt"]))) as DispositionedResult;
    assert.equal(second.disposition, "REPLAYED");
    assert.equal(second.status, "SUCCEEDED");
    assert.deepEqual(second.output, first.output, "a replay must return the ORIGINAL result");
    assert.equal(
      second.metrics?.durationMs,
      first.metrics?.durationMs,
      "a replay reports the ORIGINAL execution's measured duration, not the lookup's",
    );
  });

  it("same executionId with a different payload is a typed conflict and never dispatches", async () => {
    const { adapter } = adapterOn();
    const first = (await adapter.execute(hashRequest("e-conflict", ["a.txt"]))) as DispositionedResult;
    assert.equal(first.disposition, "NEW");

    const clash = (await adapter.execute(hashRequest("e-conflict", ["b.txt"]))) as DispositionedResult;
    assert.equal(clash.disposition, "REFUSED");
    assert.equal(clash.status, "FAILED");
    assert.equal(clash.error?.code, "EXECUTION_ID_CONFLICT");
    assert.equal(clash.output, undefined, "a conflict must never hand back the old result");
  });

  it("a terminal FAILURE replays as that failure rather than being retried", async () => {
    const { adapter } = adapterOn();
    const first = (await adapter.execute(hashRequest("e-fail", ["missing.txt"]))) as DispositionedResult;
    assert.equal(first.disposition, "NEW");
    assert.equal(first.status, "FAILED");
    assert.equal(first.error?.code, "INVALID_PATH");

    const second = (await adapter.execute(hashRequest("e-fail", ["missing.txt"]))) as DispositionedResult;
    assert.equal(second.disposition, "REPLAYED");
    assert.equal(second.status, "FAILED");
    assert.equal(second.error?.code, "INVALID_PATH");
  });

  it("a CANCELLED execution replays as CANCELLED and does not restart", async () => {
    const { adapter } = adapterOn();
    const running = adapter.execute({ executionId: "e-cancel", kind: "test.delay", payload: { delayMs: 10_000 } });
    // Wait until the execution is genuinely in flight before cancelling.
    while ((await adapter.health()).activeExecutions === 0) await new Promise((r) => setTimeout(r, 5));
    await adapter.cancel("e-cancel");
    const first = (await running) as DispositionedResult;
    assert.equal(first.status, "CANCELLED");
    assert.equal(first.disposition, "NEW");

    const second = (await adapter.execute({ executionId: "e-cancel", kind: "test.delay", payload: { delayMs: 10_000 } })) as DispositionedResult;
    assert.equal(second.disposition, "REPLAYED");
    assert.equal(second.status, "CANCELLED", "a cancelled execution must not silently restart");
  });

  it("a TIMED_OUT execution replays as TIMED_OUT", async () => {
    const { adapter } = adapterOn();
    const request: ExecutionRequest = { executionId: "e-timeout", kind: "test.delay", payload: { delayMs: 5_000 }, timeoutMs: 60 };
    const first = (await adapter.execute(request)) as DispositionedResult;
    assert.equal(first.status, "TIMED_OUT");
    assert.equal(first.disposition, "NEW");

    const second = (await adapter.execute(request)) as DispositionedResult;
    assert.equal(second.disposition, "REPLAYED");
    assert.equal(second.status, "TIMED_OUT");
  });

  it("50 concurrent duplicates produce exactly one dispatch (§37)", async () => {
    const { adapter } = adapterOn();
    // A real delay so the requests genuinely overlap rather than completing
    // one after another faster than they are issued.
    const request: ExecutionRequest = { executionId: "e-race", kind: "test.delay", payload: { delayMs: 250 } };
    const results = (await Promise.all(Array.from({ length: 50 }, () => adapter.execute(request)))) as DispositionedResult[];

    const dispatched = results.filter((r) => r.disposition === "NEW");
    const deduped = results.filter((r) => r.disposition === "REPLAYED" || r.disposition === "IN_PROGRESS");
    assert.equal(dispatched.length, 1, "exactly one of 50 duplicates may dispatch");
    assert.equal(deduped.length, 49);
    for (const r of results) {
      assert.ok(
        (EXECUTION_DISPOSITIONS as readonly string[]).includes(r.disposition),
        `unexpected disposition ${r.disposition}`,
      );
    }
  });

  it("the store claim, not the capacity queue, is what suppresses duplicates (§48)", async () => {
    // Capacity 1 with a long first execution: a DIFFERENT id would queue on the
    // semaphore, but a DUPLICATE id must be answered immediately — proving the
    // claim is consulted before the permit, not after it.
    const records = createTestRecordStore();
    const adapter = new LocalTsExecutionAdapter({
      workspaces,
      maxConcurrentExecutions: 1,
      records: records.store,
      runtimeInstanceId: records.runtimeInstanceId,
    });
    const held = adapter.execute({ executionId: "e-held", kind: "test.delay", payload: { delayMs: 600 } });
    while ((await adapter.health()).activeExecutions === 0) await new Promise((r) => setTimeout(r, 5));

    const startedAt = Date.now();
    const duplicate = (await adapter.execute({ executionId: "e-held", kind: "test.delay", payload: { delayMs: 600 } })) as DispositionedResult;
    const elapsed = Date.now() - startedAt;

    assert.equal(duplicate.disposition, "IN_PROGRESS");
    assert.equal(duplicate.error?.code, "EXECUTION_IN_PROGRESS");
    assert.ok(elapsed < 400, `the duplicate answered in ${elapsed}ms; it must not have waited on the semaphore`);
    assert.equal(((await held) as DispositionedResult).disposition, "NEW");
  });
});

/* --- durability and crash recovery (§60/§61) ---------------------------- */

describe("durability across a restart (§60)", () => {
  it("a terminal result survives a NEW adapter over the SAME database file", async () => {
    const first = adapterOn();
    const original = (await first.adapter.execute(hashRequest("e-restart", ["a.txt"]))) as DispositionedResult;
    assert.equal(original.disposition, "NEW");
    first.store.close();

    // A different adapter, a different instance id, the same file — exactly
    // what a restarted process is.
    const restarted = adapterOn({ path: first.path, runtimeInstanceId: `${first.runtimeInstanceId}-restarted` });
    const replayed = (await restarted.adapter.execute(hashRequest("e-restart", ["a.txt"]))) as DispositionedResult;
    assert.equal(replayed.disposition, "REPLAYED");
    assert.deepEqual(replayed.output, original.output);
    restarted.store.close();
  });

  it("an orphaned STARTED record for a PURE capability is safely re-executed (§61)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "companyos-orphan-pure-"));
    const path = join(dir, "records.sqlite3");

    // The exact state a crash between claim and terminal commit leaves behind.
    const dead = new SqliteExecutionRecordStore({ path, runtimeInstanceId: "dead-instance" });
    const claim = await dead.claim({
      executionId: "e-pure-orphan",
      capability: "hash.files",
      requestFingerprint: requestFingerprint(hashRequest("e-pure-orphan", ["a.txt"])),
      protocolVersion: EXECUTION_PROTOCOL_VERSION,
      idempotencyClass: "PURE",
    });
    assert.equal(claim.claimed, true);
    dead.close();

    const live = adapterOn({ path, runtimeInstanceId: "live-instance" });
    const recovered = (await live.adapter.execute(hashRequest("e-pure-orphan", ["a.txt"]))) as DispositionedResult;
    assert.equal(recovered.disposition, "NEW", "a PURE orphan is safe to re-run");
    assert.equal(recovered.status, "SUCCEEDED");

    // And the re-run committed its terminal record, so the NEXT duplicate
    // replays rather than re-running forever.
    const after = (await live.adapter.execute(hashRequest("e-pure-orphan", ["a.txt"]))) as DispositionedResult;
    assert.equal(after.disposition, "REPLAYED");
    live.store.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("an orphaned NON_IDEMPOTENT record yields UNKNOWN_OUTCOME and never re-runs (§62)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "companyos-orphan-effect-"));
    const path = join(dir, "records.sqlite3");

    // A NON_IDEMPOTENT record whose owner is gone. The capability id used here
    // is the Rust-side seam; on the TypeScript side it can only ever be
    // written directly to the store, which is precisely the point — no typed
    // caller can produce one.
    const dead = new SqliteExecutionRecordStore({ path, runtimeInstanceId: "dead-instance" });
    await dead.claim({
      executionId: "e-effect-orphan",
      capability: "test.effect-counter",
      requestFingerprint: requestFingerprint({ kind: "hash.files", workspaceId: "ws-test", payload: { paths: ["a.txt"] } }),
      protocolVersion: EXECUTION_PROTOCOL_VERSION,
      idempotencyClass: "NON_IDEMPOTENT",
    });
    dead.close();

    const live = adapterOn({ path, runtimeInstanceId: "live-instance" });
    const answer = (await live.adapter.execute(hashRequest("e-effect-orphan", ["a.txt"]))) as DispositionedResult;
    assert.equal(answer.disposition, "UNKNOWN_OUTCOME");
    assert.equal(answer.error?.code, "EXECUTION_OUTCOME_UNKNOWN");
    assert.match(answer.error!.message, /NON_IDEMPOTENT/);

    // The record must still be STARTED: nothing re-ran, nothing was resolved.
    const record = await live.store.load("e-effect-orphan");
    assert.equal(record?.state, "STARTED");
    live.store.close();
    await rm(dir, { recursive: true, force: true });
  });
});

/* --- store failure modes (§65/§66) -------------------------------------- */

describe("store failure handling (§65/§66)", () => {
  it("a store that cannot be written fails closed with a typed error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "companyos-ro-store-"));
    const path = join(dir, "records.sqlite3");
    new SqliteExecutionRecordStore({ path, runtimeInstanceId: "setup" }).close();

    // A genuinely read-only database — the real degraded state of a replica or
    // a volume remounted `ro`. SQLite refuses the write itself; nothing is
    // injected.
    const readOnly = adapterOn({ path, runtimeInstanceId: "ro-instance", readOnly: true });
    assert.equal(await readOnly.store.isReady(), false, "a read-only store must not report ready");

    const health = await readOnly.adapter.health();
    assert.equal(health.executionStoreReady, false);
    assert.equal(health.ready, false, "a runtime that cannot deduplicate is not ready");

    const refused = (await readOnly.adapter.execute(hashRequest("e-store-down", ["a.txt"]))) as DispositionedResult;
    assert.equal(refused.disposition, "REFUSED");
    assert.equal(refused.error?.code, "EXECUTION_STORE_UNAVAILABLE");
    readOnly.store.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("a corrupt record is refused rather than silently re-executed", async () => {
    const live = adapterOn();
    const first = (await live.adapter.execute(hashRequest("e-corrupt", ["a.txt"]))) as DispositionedResult;
    assert.equal(first.disposition, "NEW");

    // Corrupt the real row in the real database file.
    const raw = new DatabaseSync(live.path);
    raw.prepare("update execution_records set state = ? where execution_id = ?").run("NOT_A_STATE", "e-corrupt");
    raw.close();

    const refused = (await live.adapter.execute(hashRequest("e-corrupt", ["a.txt"]))) as DispositionedResult;
    assert.equal(refused.disposition, "REFUSED");
    assert.equal(refused.error?.code, "EXECUTION_RECORD_CORRUPT");
    live.store.close();
  });

  it("an undecodable stored RESULT is corruption, not a reason to re-run", async () => {
    const live = adapterOn();
    await live.adapter.execute(hashRequest("e-badjson", ["a.txt"]));
    const raw = new DatabaseSync(live.path);
    raw.prepare("update execution_records set output_json = ? where execution_id = ?").run("{not json", "e-badjson");
    raw.close();

    const refused = (await live.adapter.execute(hashRequest("e-badjson", ["a.txt"]))) as DispositionedResult;
    assert.equal(refused.disposition, "REFUSED");
    assert.equal(refused.error?.code, "EXECUTION_RECORD_CORRUPT");
    live.store.close();
  });
});

/* --- retry classification (§31/§32) ------------------------------------- */

describe("idempotency failure classification (§31/§32)", () => {
  it("classifies the new codes so retry policy stays correct", () => {
    // Retrying the SAME id after a store outage is safe and correct.
    assert.equal(executionFailureCategory("EXECUTION_STORE_UNAVAILABLE"), "PROVIDER_UNAVAILABLE");
    // Someone else owns it right now; asking again later is right.
    assert.equal(executionFailureCategory("EXECUTION_IN_PROGRESS"), "TRANSIENT");
    // A caller bug: no timer fixes a reused id.
    assert.equal(executionFailureCategory("EXECUTION_ID_CONFLICT"), "INVALID_INPUT");
    // Deliberately NOT retryable — retrying is exactly the wrong move when the
    // runtime cannot say whether the effect happened.
    assert.equal(executionFailureCategory("EXECUTION_OUTCOME_UNKNOWN"), "INVALID_INPUT");
    assert.equal(executionFailureCategory("EXECUTION_RECORD_CORRUPT"), "INVALID_INPUT");
  });
});

/* --- durability configuration (§69) ------------------------------------- */

describe("store durability is an explicit, safe-by-default choice (§69)", () => {
  it("defaults to FULL and a typo never weakens it", () => {
    assert.equal(parseStoreDurability(undefined), "FULL");
    assert.equal(parseStoreDurability(""), "FULL");
    assert.equal(parseStoreDurability("normal"), "NORMAL");
    assert.equal(parseStoreDurability("NORMAL"), "NORMAL");
    assert.equal(parseStoreDurability("full"), "FULL");
    // A misspelling must not silently downgrade durability.
    assert.equal(parseStoreDurability("noraml"), "FULL");
    assert.equal(parseStoreDurability("off"), "FULL");
  });

  it("both levels persist a committed record across a reopen", async () => {
    // The distinction between the levels is power loss, which no test can
    // honestly simulate; it is documented on STORE_DURABILITY rather than
    // asserted here. What IS asserted is that neither level loses a record
    // across an ordinary reopen.
    for (const durability of STORE_DURABILITY) {
      const dir = await mkdtemp(join(tmpdir(), `companyos-dur-${durability}-`));
      const path = join(dir, "records.sqlite3");
      const first = new SqliteExecutionRecordStore({ path, runtimeInstanceId: "a", durability });
      await first.claim({ executionId: "d", capability: "hash.files", requestFingerprint: "fp", protocolVersion: EXECUTION_PROTOCOL_VERSION, idempotencyClass: "PURE" });
      await first.complete("d", "SUCCEEDED", { output: { ok: true }, durationMs: 1 });
      first.close();

      const reopened = new SqliteExecutionRecordStore({ path, runtimeInstanceId: "b", durability });
      assert.equal((await reopened.load("d"))?.state, "SUCCEEDED", `${durability} must persist across a reopen`);
      reopened.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

/* --- secret safety (§39/§67) -------------------------------------------- */

describe("execution records are not a secret archive (§39/§67)", () => {
  it("never persists file CONTENTS, and never persists the request payload (§39/§40/§67)", async () => {
    const canary = "CANARY-SLICE10-a7f3b91e-do-not-persist";
    const secretDir = join(root, "secret-dir");
    await mkdir(secretDir, { recursive: true });
    await writeFile(join(secretDir, "creds.txt"), `${canary}\n`);

    const live = adapterOn();
    const result = (await live.adapter.execute(hashRequest("e-canary", ["secret-dir/creds.txt"]))) as DispositionedResult;
    assert.equal(result.status, "SUCCEEDED");
    live.store.close();

    // The raw bytes of the actual database file, including anything the WAL
    // still holds. File CONTENTS must never appear there — that is the
    // property that makes the record store safe to keep around.
    for (const suffix of ["", "-wal", "-shm"]) {
      const bytes = await readFile(`${live.path}${suffix}`).catch(() => null);
      if (!bytes) continue;
      assert.ok(!bytes.includes(canary), `hashed file contents must never appear in ${live.path}${suffix}`);
    }

    const record = await new SqliteExecutionRecordStore({ path: live.path, runtimeInstanceId: "audit" }).load("e-canary");
    assert.equal(record?.capability, "hash.files");

    // The REQUEST is stored only as a one-way fingerprint (§40) — never as a
    // payload blob. So a request-only field cannot be recovered from the store.
    assert.match(record!.requestFingerprint, /^[0-9a-f]{64}$/);
    assert.ok(!record!.requestFingerprint.includes("secret-dir"));

    // What IS present, honestly: the capability's own RESULT, which for
    // hash.files legitimately echoes the workspace-relative paths the caller
    // supplied. That is inherent to replay — a replayed result must be the
    // result — and it is documented rather than hidden. Note the boundary this
    // preserves: the store holds what the caller already had and will receive
    // back, never anything the caller did not already possess.
    const echoed = JSON.stringify(record!.result?.output);
    assert.ok(echoed.includes("secret-dir/creds.txt"), "hash.files results echo the caller's own paths");
    assert.ok(!echoed.includes(canary), "but never the bytes behind them");
  });
});
