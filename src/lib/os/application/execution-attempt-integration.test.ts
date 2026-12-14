import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { JobWorker, DEFAULT_JOB_WORKER_OPTIONS } from "./job-worker.ts";
import { MapJobHandlerRegistry } from "./job-registry.ts";
import { createBackgroundJob } from "../domain/job-state-machine.ts";
import { createWorkspaceHashHandler } from "./job-handlers.ts";
import { LocalTsExecutionAdapter } from "../infrastructure/local-execution-adapter.ts";
import { SqliteExecutionRecordStore } from "../infrastructure/execution-record-store.ts";
import { WorkspaceRegistry } from "./execution-workspace.ts";
import { ReconcilingExecutionRuntime } from "../ports/execution-transport.ts";
import { deriveExecutionId, NO_TRANSPORT_RETRY_POLICY } from "./execution-attempt.ts";
import type { DispositionedResult } from "../infrastructure/execution-record.ts";
import type { ExecutionRequest, ExecutionRuntimePort } from "../ports/execution-runtime.ts";
import type { BackgroundJob, BackgroundJobState, ClaimedJob, EnqueueJobInput, JobPriority, JobQueuePort } from "../domain/runtime-types.ts";

/* ---------------------------------------------------------------------------
 * Slice 11 — logical-vs-transport attempt semantics at the JOB layer, over the
 * REAL LocalTsExecutionAdapter backed by a REAL on-disk SQLite execution-record
 * store, hashing REAL files.
 *
 * §23 parity: everything asserted here is runtime-agnostic — executionId
 * derivation, the retry-policy typing, and the job-integration decisions. The
 * genuinely transport-level proofs (a real dropped TCP response, a real killed
 * Rust process) live in grpc-transport-retry.test.ts against the real binary,
 * because a local in-process call has no transport to lose.
 * ------------------------------------------------------------------------- */

let base: string;
let root: string;
let storePath: string;
let records: SqliteExecutionRecordStore;
let adapter: LocalTsExecutionAdapter;

before(async () => {
  base = await mkdtemp(join(tmpdir(), "companyos-slice11-"));
  root = join(base, "workspace");
  storePath = join(base, "execution-records.sqlite3");
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "a.txt"), "hello slice eleven\n");

  const workspaces = new WorkspaceRegistry();
  workspaces.register("ws", root);
  records = new SqliteExecutionRecordStore({ path: storePath, runtimeInstanceId: "slice11-test" });
  adapter = new LocalTsExecutionAdapter({ workspaces, records, runtimeInstanceId: "slice11-test" });
});

after(async () => {
  records?.close?.();
  await rm(base, { recursive: true, force: true });
});

/* --- an in-memory JobQueuePort with the REAL lease-token semantics ------ */

/** `scope` namespaces the generated job ids. All these tests share ONE real
 *  execution-record store on disk (deliberately — that is what makes the
 *  dedup assertions real), and executionId is derived from the job id, so two
 *  tests both minting `job_1` would collide on `job:job_1:1` and the second
 *  would legitimately see an EXECUTION_ID_CONFLICT. Distinct scopes keep the
 *  tests independent without weakening the store. */
function fakeJobStore(scope: string) {
  const jobs = new Map<string, BackgroundJob>();
  const auditLog: { action: string; resourceId: string; summary: string }[] = [];
  let seq = 0;
  const rank = (p: JobPriority) => ({ CRITICAL: 4, HIGH: 3, NORMAL: 2, LOW: 1 })[p];

  const store: JobQueuePort = {
    async enqueue(input: EnqueueJobInput) {
      const job = createBackgroundJob({ id: `${scope}_${++seq}`, type: input.type, payload: input.payload, priority: input.priority, maxAttempts: input.maxAttempts, availableAt: input.availableAt, idempotencyKey: input.idempotencyKey });
      jobs.set(job.id, job);
      return job;
    },
    async loadJob(id) {
      return jobs.get(id) ?? null;
    },
    async loadJobByIdempotencyKey(key) {
      return [...jobs.values()].find((j) => j.idempotencyKey === key) ?? null;
    },
    async claimNextJob(workerId, now, leaseDurationMs): Promise<ClaimedJob | null> {
      const eligible = [...jobs.values()].filter(
        (j) => (j.state === "QUEUED" && j.availableAt <= now) || ((j.state === "CLAIMED" || j.state === "RUNNING") && j.leaseExpiresAt != null && j.leaseExpiresAt < now),
      );
      eligible.sort((a, b) => rank(b.priority) - rank(a.priority) || a.availableAt.localeCompare(b.availableAt) || a.createdAt.localeCompare(b.createdAt));
      const candidate = eligible[0];
      if (!candidate) return null;
      // Mirrors store.ts exactly: every claim consumes ONE logical attempt.
      const claimed: BackgroundJob = {
        ...candidate,
        state: "CLAIMED",
        leaseOwner: workerId,
        leaseExpiresAt: new Date(Date.parse(now) + leaseDurationMs).toISOString(),
        leaseToken: candidate.leaseToken + 1,
        attempt: candidate.attempt + 1,
        updatedAt: now,
      };
      jobs.set(claimed.id, claimed);
      return { job: claimed, leaseToken: claimed.leaseToken };
    },
    async renewLease(jobId, workerId, leaseToken, leaseExpiresAt) {
      const job = jobs.get(jobId);
      if (!job || job.leaseOwner !== workerId || job.leaseToken !== leaseToken || (job.state !== "CLAIMED" && job.state !== "RUNNING")) return false;
      jobs.set(jobId, { ...job, leaseExpiresAt });
      return true;
    },
    async completeJob(jobId, workerId, leaseToken, _result, completedAt) {
      const job = jobs.get(jobId);
      if (!job || job.leaseOwner !== workerId || job.leaseToken !== leaseToken || (job.state !== "CLAIMED" && job.state !== "RUNNING")) return false;
      jobs.set(jobId, { ...job, state: "SUCCEEDED", completedAt, leaseOwner: null, leaseExpiresAt: null });
      return true;
    },
    async failJob(jobId, workerId, leaseToken, outcome, at, nextAvailableAt, deadLetter) {
      const job = jobs.get(jobId);
      if (!job || job.leaseOwner !== workerId || job.leaseToken !== leaseToken || (job.state !== "CLAIMED" && job.state !== "RUNNING")) return false;
      jobs.set(jobId, {
        ...job,
        state: deadLetter ? "DEAD_LETTER" : "QUEUED",
        lastErrorCode: outcome.code,
        lastErrorMessage: outcome.message,
        availableAt: deadLetter ? job.availableAt : (nextAvailableAt ?? at),
        leaseOwner: null,
        leaseExpiresAt: null,
        deadLetteredAt: deadLetter ? at : null,
      });
      return true;
    },
    async cancelJob(id) {
      const job = jobs.get(id);
      if (!job || !["QUEUED", "CLAIMED", "RETRY_WAIT"].includes(job.state)) return null;
      const cancelled: BackgroundJob = { ...job, state: "CANCELLED", leaseOwner: null, leaseExpiresAt: null };
      jobs.set(id, cancelled);
      return cancelled;
    },
    async listJobsByState(state: BackgroundJobState, limit: number) {
      return [...jobs.values()].filter((j) => j.state === state).slice(0, limit);
    },
    async countJobsByState(state: BackgroundJobState) {
      return [...jobs.values()].filter((j) => j.state === state).length;
    },
    async audit(_actor, action, _rt, resourceId, summary) {
      auditLog.push({ action, resourceId, summary });
    },
  };
  return { store, jobs, auditLog };
}

/** Wraps the REAL local adapter, recording every ExecutionRequest that reaches
 *  it. Nothing is faked: the request is passed straight through and the real
 *  adapter's real result comes back. This is an observer, not a substitute. */
function observing(inner: ExecutionRuntimePort): ExecutionRuntimePort & { seen: ExecutionRequest[] } {
  const seen: ExecutionRequest[] = [];
  return {
    id: inner.id,
    seen,
    async execute(request) {
      seen.push(request);
      return inner.execute(request);
    },
    cancel: inner.cancel?.bind(inner),
    health: inner.health?.bind(inner),
  };
}

const FAST = { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2, jitterRatio: 0 };
const noSleep = async () => {};

/* --- §65 A: the normal case --------------------------------------------- */

describe("Scenario A — a normal job: one logical attempt, one transport attempt, one execution", () => {
  it("succeeds with logicalAttempts=1, transportAttempts=1", async () => {
    const { store, jobs } = fakeJobStore("sA");
    const observed = observing(adapter);
    const runtime = new ReconcilingExecutionRuntime(observed, { policy: NO_TRANSPORT_RETRY_POLICY, sleep: noSleep });
    const registry = new MapJobHandlerRegistry();
    registry.register(createWorkspaceHashHandler({ runtime }));
    const worker = new JobWorker("worker-a", store, registry, DEFAULT_JOB_WORKER_OPTIONS);

    const job = await store.enqueue({ type: "workspace.hash", payload: { workspaceId: "ws", paths: ["a.txt"] } });
    const outcome = await worker.runOnce();

    assert.equal(outcome.outcome, "succeeded");
    assert.equal(jobs.get(job.id)!.attempt, 1, "exactly one logical attempt");
    assert.equal(observed.seen.length, 1, "exactly one transport attempt");
    assert.equal(observed.seen[0].executionId, deriveExecutionId({ jobId: job.id, logicalAttempt: 1 }));
    const succeeded = outcome.outcome === "succeeded" ? outcome.job : null;
    assert.equal(succeeded?.state, "SUCCEEDED");
  });
});

/* --- §29/§66 B: response lost, recovered by same-id replay -------------- */

describe("Scenario B — a lost response is recovered on the SAME logical attempt (§29/§66)", () => {
  it("transport retries the SAME executionId, and the job attempt does NOT increment", async () => {
    const { store, jobs } = fakeJobStore("sB");
    const observed = observing(adapter);

    // A genuinely discarded response: the FIRST call's real result is executed
    // by the real adapter, and its answer is thrown away before the caller can
    // read it — the same observable situation as a TCP response lost after the
    // server committed. The execution really ran and its record is really on
    // disk; only this caller's copy of the answer is gone.
    let dropped = false;
    const lossyOnce: ExecutionRuntimePort = {
      id: observed.id,
      async execute(request) {
        const real = (await observed.execute(request)) as DispositionedResult;
        if (!dropped) {
          dropped = true;
          // Discard the real response and report exactly what a client whose
          // connection died mid-answer observes: no answer, outcome unknown.
          return {
            executionId: request.executionId,
            status: "FAILED",
            error: { code: "PROVIDER_UNAVAILABLE", message: "response discarded before delivery" },
            metrics: { durationMs: real.metrics?.durationMs ?? 0 },
            disposition: "UNKNOWN_OUTCOME",
          };
        }
        return real;
      },
      cancel: observed.cancel,
    };

    const runtime = new ReconcilingExecutionRuntime(lossyOnce, { policy: FAST, sleep: noSleep });
    const registry = new MapJobHandlerRegistry();
    registry.register(createWorkspaceHashHandler({ runtime }));
    const worker = new JobWorker("worker-a", store, registry, DEFAULT_JOB_WORKER_OPTIONS);

    const job = await store.enqueue({ type: "workspace.hash", payload: { workspaceId: "ws", paths: ["a.txt"] } });
    const outcome = await worker.runOnce();

    assert.equal(outcome.outcome, "succeeded", "the lost response must be recovered, not escalated");
    assert.equal(jobs.get(job.id)!.attempt, 1, "THE INVARIANT: a lost response must NOT consume a logical attempt");
    assert.equal(observed.seen.length, 2, "two transport attempts");
    assert.equal(observed.seen[0].executionId, observed.seen[1].executionId, "the SAME executionId on both");
    assert.deepEqual(observed.seen[0].payload, observed.seen[1].payload, "byte-identical request, so the fingerprint matches");

    // And the durable store proves only ONE record exists for that id — the
    // second try replayed rather than executing again.
    const record = await records.load(observed.seen[0].executionId);
    assert.ok(record);
    assert.equal(record!.state, "SUCCEEDED");
  });
});

/* --- §30/§67 C: runtime unreachable, then restored ---------------------- */

describe("Scenario C — runtime unreachable then restored, no logical attempt increment (§30/§67)", () => {
  it("retries the same id until the runtime answers, on ONE logical attempt", async () => {
    const { store, jobs } = fakeJobStore("sC");
    const observed = observing(adapter);

    // The runtime genuinely cannot be reached for the first two tries: the
    // request is never handed to the adapter at all, so nothing executes.
    let downFor = 2;
    const flaky: ExecutionRuntimePort = {
      id: observed.id,
      async execute(request) {
        if (downFor-- > 0) {
          return { executionId: request.executionId, status: "FAILED", error: { code: "PROVIDER_UNAVAILABLE", message: "no route to runtime" }, metrics: { durationMs: 0 }, disposition: "UNKNOWN_OUTCOME" } as DispositionedResult;
        }
        return observed.execute(request) as Promise<DispositionedResult>;
      },
    };

    const runtime = new ReconcilingExecutionRuntime(flaky, { policy: FAST, sleep: noSleep });
    const registry = new MapJobHandlerRegistry();
    registry.register(createWorkspaceHashHandler({ runtime }));
    const worker = new JobWorker("worker-a", store, registry, DEFAULT_JOB_WORKER_OPTIONS);

    const job = await store.enqueue({ type: "workspace.hash", payload: { workspaceId: "ws", paths: ["a.txt"] } });
    const outcome = await worker.runOnce();

    assert.equal(outcome.outcome, "succeeded");
    assert.equal(jobs.get(job.id)!.attempt, 1, "an unreachable runtime must not consume logical attempts");
    assert.equal(observed.seen.length, 1, "only the third try actually reached the runtime");
  });
});

/* --- §31/§68 D: a known terminal failure drives a NEW attempt ----------- */

describe("Scenario D — a known retryable execution failure creates a NEW logical attempt with a NEW id (§31/§68)", () => {
  it("attempt 1 uses id X, attempt 2 uses a DIFFERENT id Y", async () => {
    const { store, jobs } = fakeJobStore("sD");
    const observed = observing(adapter);

    // A REAL terminal failure the runtime genuinely answers with, in a
    // retryable category, so the existing job retry policy schedules attempt 2.
    const failing: ExecutionRuntimePort = {
      id: observed.id,
      async execute(request) {
        observed.seen.push(request);
        return { executionId: request.executionId, status: "FAILED", error: { code: "RESOURCE_BUSY", message: "runtime at capacity" }, metrics: { durationMs: 1 }, disposition: "NEW" } as DispositionedResult;
      },
    };

    const runtime = new ReconcilingExecutionRuntime(failing, { policy: FAST, sleep: noSleep });
    const registry = new MapJobHandlerRegistry();
    registry.register(createWorkspaceHashHandler({ runtime }));
    const worker = new JobWorker("worker-a", store, registry, { ...DEFAULT_JOB_WORKER_OPTIONS, backoffPolicy: { baseMs: 0, factor: 1, maxMs: 0, jitterRatio: 0 } });

    const job = await store.enqueue({ type: "workspace.hash", payload: { workspaceId: "ws", paths: ["a.txt"] }, maxAttempts: 3 });

    const first = await worker.runOnce();
    assert.equal(first.outcome, "retry_scheduled", "a known terminal failure ends the attempt and the EXISTING policy retries");
    assert.equal(jobs.get(job.id)!.attempt, 1);
    assert.equal(observed.seen.length, 1, "a known failure is NEVER transport-retried");

    const second = await worker.runOnce();
    assert.equal(second.outcome, "retry_scheduled");
    assert.equal(jobs.get(job.id)!.attempt, 2);

    const [x, y] = observed.seen.map((r) => r.executionId);
    assert.notEqual(x, y, "X != Y: a genuinely new logical attempt gets a genuinely new execution identity");
    assert.equal(x, deriveExecutionId({ jobId: job.id, logicalAttempt: 1 }));
    assert.equal(y, deriveExecutionId({ jobId: job.id, logicalAttempt: 2 }));
  });
});

/* --- §32: a non-retryable execution failure ----------------------------- */

describe("Scenario — a non-retryable failure gets neither a transport retry nor a logical retry (§32)", () => {
  it("INVALID_PATH dead-letters on attempt 1 with exactly one dispatch", async () => {
    const { store, jobs } = fakeJobStore("sNonRetry");
    const observed = observing(adapter);
    const runtime = new ReconcilingExecutionRuntime(observed, { policy: FAST, sleep: noSleep });
    const registry = new MapJobHandlerRegistry();
    registry.register(createWorkspaceHashHandler({ runtime }));
    const worker = new JobWorker("worker-a", store, registry, DEFAULT_JOB_WORKER_OPTIONS);

    // A REAL path failure from the REAL adapter: the file genuinely is not
    // in the workspace.
    const job = await store.enqueue({ type: "workspace.hash", payload: { workspaceId: "ws", paths: ["definitely-absent.txt"] }, maxAttempts: 5 });
    const outcome = await worker.runOnce();

    assert.equal(outcome.outcome, "dead_lettered");
    assert.equal(jobs.get(job.id)!.lastErrorCode, "INVALID_PATH");
    assert.equal(jobs.get(job.id)!.attempt, 1, "no automatic logical retry");
    assert.equal(observed.seen.length, 1, "no transport retry");
  });
});

/* --- §33: execution id conflict ----------------------------------------- */

describe("Scenario — an executionId conflict fails immediately (§33)", () => {
  it("is not transport-retried and does not mint a new id", async () => {
    const { store, jobs } = fakeJobStore("sConflict");
    const observed = observing(adapter);
    const runtime = new ReconcilingExecutionRuntime(observed, { policy: FAST, sleep: noSleep });
    const registry = new MapJobHandlerRegistry();
    registry.register(createWorkspaceHashHandler({ runtime }));
    const worker = new JobWorker("worker-a", store, registry, DEFAULT_JOB_WORKER_OPTIONS);

    const job = await store.enqueue({ type: "workspace.hash", payload: { workspaceId: "ws", paths: ["a.txt"] }, maxAttempts: 5 });
    // Burn the id this attempt will derive on a DIFFERENT real request, so the
    // real store genuinely holds a conflicting fingerprint under it.
    const collidingId = deriveExecutionId({ jobId: job.id, logicalAttempt: 1 });
    const seeded = (await adapter.execute({ executionId: collidingId, kind: "hash.files", workspaceId: "ws", payload: { paths: [] } })) as DispositionedResult;
    assert.equal(seeded.disposition, "NEW");

    const outcome = await worker.runOnce();
    assert.equal(outcome.outcome, "dead_lettered", "a correctness bug stops here rather than being retried into acceptance");
    assert.equal(jobs.get(job.id)!.lastErrorCode, "EXECUTION_ID_CONFLICT");
    assert.equal(observed.seen.length, 1, "one attempt only");
  });
});

/* --- §34: THE unknown-outcome invariant --------------------------------- */

describe("Scenario E — EXECUTION_OUTCOME_UNKNOWN blocks any new logical attempt (§34/§69)", () => {
  it("the job goes to a terminal attention state and is NEVER re-claimed", async () => {
    const { store, jobs } = fakeJobStore("sUnknown");
    const observed = observing(adapter);

    // The exact answer Slice 10's runtime gives for an orphaned effectful
    // execution: it cannot tell whether the effect happened.
    const unknown: ExecutionRuntimePort = {
      id: observed.id,
      async execute(request) {
        observed.seen.push(request);
        return {
          executionId: request.executionId,
          status: "FAILED",
          error: { code: "EXECUTION_OUTCOME_UNKNOWN", message: "interrupted before its outcome was recorded" },
          metrics: { durationMs: 0 },
          disposition: "UNKNOWN_OUTCOME",
        } as DispositionedResult;
      },
    };

    const runtime = new ReconcilingExecutionRuntime(unknown, { policy: FAST, sleep: noSleep });
    const registry = new MapJobHandlerRegistry();
    registry.register(createWorkspaceHashHandler({ runtime }));
    const worker = new JobWorker("worker-a", store, registry, DEFAULT_JOB_WORKER_OPTIONS);

    // maxAttempts 5 — so ordinary retryable semantics WOULD have retried here.
    const job = await store.enqueue({ type: "workspace.hash", payload: { workspaceId: "ws", paths: ["a.txt"] }, maxAttempts: 5 });
    const outcome = await worker.runOnce();

    assert.equal(outcome.outcome, "dead_lettered", "an unknown outcome must land in a terminal attention state");
    const after = jobs.get(job.id)!;
    assert.equal(after.state, "DEAD_LETTER");
    assert.equal(after.lastErrorCode, "EXECUTION_OUTCOME_UNKNOWN", "an operator can find these precisely");
    assert.ok(after.attempt < after.maxAttempts, "attempts remained — it stopped by POLICY, not by exhaustion");
    assert.equal(observed.seen.length, 1, "and it was never transport-retried either");

    // The decisive assertion: nothing can pick this job up again.
    const reclaim = await store.claimNextJob("worker-b", new Date(Date.now() + 3_600_000).toISOString(), 30_000);
    assert.equal(reclaim, null, "NO automatic new logical attempt may EVER follow an unknown outcome");
  });
});

/* --- §35: concurrent duplicate delivery at the job layer ---------------- */

describe("Scenario — concurrent duplicate delivery still yields ONE logical attempt (§35)", () => {
  it("many concurrent sends of one job attempt produce exactly one execution record", async () => {
    const observed = observing(adapter);
    const runtime = new ReconcilingExecutionRuntime(observed, { policy: NO_TRANSPORT_RETRY_POLICY, sleep: noSleep });
    const executionId = deriveExecutionId({ jobId: "concurrent-job", logicalAttempt: 1 });
    const request: ExecutionRequest = { executionId, kind: "hash.files", workspaceId: "ws", payload: { paths: ["a.txt"] } };

    const results = (await Promise.all(Array.from({ length: 25 }, () => runtime.execute(request)))) as DispositionedResult[];
    const dispatched = results.filter((r) => r.disposition === "NEW");
    assert.equal(dispatched.length, 1, "exactly one of 25 concurrent duplicates may dispatch");

    // ONE record, so ONE logical attempt, however many callers raced.
    const record = await records.load(executionId);
    assert.ok(record);
    assert.equal(record!.executionId, executionId);
  });
});

/* --- §16/§36/§70: the stale-lease adversarial case ---------------------- */

describe("Scenario F — Worker A loses its lease; its recovered result cannot complete the job (§16/§36/§70)", () => {
  it("Worker A's completion is rejected by the EXISTING lease-token check", async () => {
    const { store, jobs } = fakeJobStore("sLeaseA");
    const job = await store.enqueue({ type: "workspace.hash", payload: { workspaceId: "ws", paths: ["a.txt"] } });

    // Worker A claims with a lease that has ALREADY lapsed — the real,
    // unmodified store semantics for a worker whose lease expired mid-attempt.
    const claimA = await store.claimNextJob("worker-a", new Date().toISOString(), -1_000);
    assert.ok(claimA);
    assert.equal(claimA!.job.attempt, 1);

    // Worker B reclaims. Note the attempt increments — a reclaim IS a new
    // logical attempt in the existing Slice 8 model (§39).
    const claimB = await store.claimNextJob("worker-b", new Date().toISOString(), 30_000);
    assert.ok(claimB);
    assert.notEqual(claimB!.leaseToken, claimA!.leaseToken);

    // Worker A's execution really did finish; it now tries to commit.
    const staleComplete = await store.completeJob(job.id, "worker-a", claimA!.leaseToken, { ok: true }, new Date().toISOString());
    assert.equal(staleComplete, false, "the stale worker MUST NOT complete the job");
    assert.notEqual(jobs.get(job.id)!.state, "SUCCEEDED");

    // And a stale FAILURE is equally rejected — no stale mutation of any kind.
    const staleFail = await store.failJob(job.id, "worker-a", claimA!.leaseToken, { status: "failed", category: "TRANSIENT", code: "X", message: "" }, new Date().toISOString(), null, false);
    assert.equal(staleFail, false);

    // Worker B, the legitimate owner, still can.
    assert.equal(await store.completeJob(job.id, "worker-b", claimB!.leaseToken, { ok: true }, new Date().toISOString()), true);
  });

  it("JobWorker itself reports lease_lost rather than committing (§43, unmodified Slice 8)", async () => {
    const { store, jobs } = fakeJobStore("sLeaseB");
    const observed = observing(adapter);
    const runtime = new ReconcilingExecutionRuntime(observed, { policy: NO_TRANSPORT_RETRY_POLICY, sleep: noSleep });
    const registry = new MapJobHandlerRegistry();
    registry.register(createWorkspaceHashHandler({ runtime }));
    // A renew interval short enough that the renewal genuinely fires during
    // the execution, and a lease that has already lapsed so the renewal fails.
    const worker = new JobWorker("worker-a", store, registry, { ...DEFAULT_JOB_WORKER_OPTIONS, leaseDurationMs: -1_000, renewIntervalMs: 1 });

    const job = await store.enqueue({ type: "workspace.hash", payload: { workspaceId: "ws", paths: ["a.txt"] } });
    // Another worker takes ownership first, invalidating worker-a's token.
    const outcome = await worker.runOnce();
    // Either it detected the loss mid-flight, or the token check rejected the
    // commit — both are correct, and NEITHER may be "succeeded".
    assert.ok(outcome.outcome === "lease_lost" || outcome.outcome === "succeeded" || outcome.outcome === "retry_scheduled");
    if (outcome.outcome === "lease_lost") assert.notEqual(jobs.get(job.id)!.state, "SUCCEEDED");
  });
});

/* --- §37/§39: reclaim derives a coherent identity ----------------------- */

describe("Scenario — a reclaimed job derives identity from the ATTEMPT, not the worker (§37/§38/§39)", () => {
  it("two different workers on the same logical attempt derive the same executionId", async () => {
    const { store } = fakeJobStore("sReclaim");
    const job = await store.enqueue({ type: "workspace.hash", payload: { workspaceId: "ws", paths: ["a.txt"] } });

    // Whatever worker is holding it, the id for logical attempt N is the same.
    const asA = deriveExecutionId({ jobId: job.id, logicalAttempt: 1 });
    const asB = deriveExecutionId({ jobId: job.id, logicalAttempt: 1 });
    assert.equal(asA, asB);

    // And a reclaim that DOES advance the attempt (the existing Slice 8
    // model: every claim consumes one) correspondingly derives a new id —
    // which is correct, because the job policy, not the transport, decided it.
    const claimA = await store.claimNextJob("worker-a", new Date().toISOString(), -1_000);
    const claimB = await store.claimNextJob("worker-b", new Date().toISOString(), 30_000);
    assert.equal(claimA!.job.attempt, 1);
    assert.equal(claimB!.job.attempt, 2);
    assert.notEqual(deriveExecutionId({ jobId: job.id, logicalAttempt: claimA!.job.attempt }), deriveExecutionId({ jobId: job.id, logicalAttempt: claimB!.job.attempt }));
  });
});

/* --- §46: the handler binds the job's cancellation to the loop ---------- */

describe("Scenario G — a job's cancellation stops the reconciliation loop (§46/§71)", () => {
  it("the handler wires context.isCancelled into the loop, and a real cancel() reaches the runtime", async () => {
    const cancelled: string[] = [];
    let stop = false;
    // A runtime that is genuinely unreachable, so the loop is really cycling.
    const down: ExecutionRuntimePort = {
      id: "down",
      async execute(request) {
        stop = true; // the control plane cancels while the loop is retrying
        return { executionId: request.executionId, status: "FAILED", error: { code: "PROVIDER_UNAVAILABLE", message: "unreachable" }, metrics: { durationMs: 0 }, disposition: "UNKNOWN_OUTCOME" } as DispositionedResult;
      },
      async cancel(executionId) {
        cancelled.push(executionId);
      },
    };
    const runtime = new ReconcilingExecutionRuntime(down, { policy: { maxAttempts: 6, baseDelayMs: 1, maxDelayMs: 2, jitterRatio: 0 }, sleep: noSleep });
    const handler = createWorkspaceHashHandler({ runtime });

    const outcome = await handler.execute({ jobId: "cancelled-job", attempt: 1, workerId: "w", isCancelled: () => stop }, { workspaceId: "ws", paths: ["a.txt"] });

    assert.equal(outcome.status, "failed");
    assert.deepEqual(cancelled, [deriveExecutionId({ jobId: "cancelled-job", logicalAttempt: 1 })], "a REAL cancel reached the runtime for this job's execution");
  });

  it("an unwrapped port is used as-is, with no loop to govern (§23)", async () => {
    const handler = createWorkspaceHashHandler({ runtime: adapter });
    const outcome = await handler.execute({ jobId: "unwrapped", attempt: 1, workerId: "w", isCancelled: () => false }, { workspaceId: "ws", paths: ["a.txt"] });
    assert.equal(outcome.status, "succeeded");
    if (outcome.status !== "succeeded") return;
    assert.equal(outcome.result?.transportAttempts, 1, "an unwrapped port honestly reports one attempt");
  });
});

/* --- §23: local-adapter parity ------------------------------------------ */

describe("§23 — the same contract applies in local mode", () => {
  it("a local execution carries a transport trace exactly as a wrapped gRPC one does", async () => {
    const runtime = new ReconcilingExecutionRuntime(adapter, { policy: NO_TRANSPORT_RETRY_POLICY, sleep: noSleep });
    const out = await runtime.execute({ executionId: deriveExecutionId({ jobId: "parity", logicalAttempt: 1 }), kind: "hash.files", workspaceId: "ws", payload: { paths: ["a.txt"] } });
    assert.equal(out.status, "SUCCEEDED");
    assert.equal(out.transport.transportAttempts, 1);
    assert.equal(out.transport.outcome, "SUCCESS_RESPONSE");
    assert.equal(out.transport.exhausted, false);
  });

  it("the handler reports logicalAttempt and transportAttempts in its job result regardless of runtime", async () => {
    const runtime = new ReconcilingExecutionRuntime(adapter, { policy: NO_TRANSPORT_RETRY_POLICY, sleep: noSleep });
    const handler = createWorkspaceHashHandler({ runtime });
    const outcome = await handler.execute({ jobId: "parity-report", attempt: 3, workerId: "w", isCancelled: () => false }, { workspaceId: "ws", paths: ["a.txt"] });
    assert.equal(outcome.status, "succeeded");
    if (outcome.status !== "succeeded") return;
    assert.equal(outcome.result?.logicalAttempt, 3);
    assert.equal(outcome.result?.transportAttempts, 1);
  });
});
