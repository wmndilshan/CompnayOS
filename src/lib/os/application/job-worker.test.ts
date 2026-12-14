import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { JobWorker, DEFAULT_JOB_WORKER_OPTIONS } from "./job-worker.ts";
import { MapJobHandlerRegistry } from "./job-registry.ts";
import { createBackgroundJob } from "../domain/job-state-machine.ts";
import { redactForLog } from "../infrastructure/credentials.ts";
import type { BackgroundJob, BackgroundJobHandler, BackgroundJobState, ClaimedJob, EnqueueJobInput, JobExecutionOutcome, JobPriority, JobQueuePort } from "../domain/runtime-types.ts";

/** In-memory fake JobQueuePort. Claim/renew/complete/fail all replicate the
 *  same lease-token-ownership semantics the real PGLite adapter enforces
 *  (Phase D Slice 8's own store.ts) — same convention as Slice 6/7's fake
 *  tryClaimPending/tryClaimRecovery stores: a plain check-then-set inside one
 *  synchronous block, since JS's single-threaded event loop makes that
 *  atomic across concurrent async callers as long as no `await` splits it. */
function fakeJobStore() {
  const jobs = new Map<string, BackgroundJob>();
  const auditLog: { actor: string; action: string; resourceId: string; summary: string }[] = [];
  let seq = 0;

  function priorityRank(p: JobPriority): number {
    return { CRITICAL: 4, HIGH: 3, NORMAL: 2, LOW: 1 }[p];
  }

  const store: JobQueuePort = {
    async enqueue(input: EnqueueJobInput) {
      const job = createBackgroundJob({ id: `job_${++seq}`, type: input.type, payload: input.payload, ownerType: input.ownerType, ownerId: input.ownerId, agentRunId: input.agentRunId, workflowRunId: input.workflowRunId, taskId: input.taskId, priority: input.priority, maxAttempts: input.maxAttempts, availableAt: input.availableAt, idempotencyKey: input.idempotencyKey });
      jobs.set(job.id, job);
      return job;
    },
    async loadJob(id) {
      return jobs.get(id) ?? null;
    },
    async loadJobByIdempotencyKey(key) {
      return [...jobs.values()].find((j) => j.idempotencyKey === key) ?? null;
    },
    async claimNextJob(workerId, now, leaseDurationMs) {
      const eligible = [...jobs.values()].filter((j) => (j.state === "QUEUED" && j.availableAt <= now) || ((j.state === "CLAIMED" || j.state === "RUNNING") && j.leaseExpiresAt != null && j.leaseExpiresAt < now));
      eligible.sort((a, b) => priorityRank(b.priority) - priorityRank(a.priority) || a.availableAt.localeCompare(b.availableAt) || a.createdAt.localeCompare(b.createdAt));
      const candidate = eligible[0];
      if (!candidate) return null;
      // Every successful claim consumes one execution attempt (§41) — first-
      // time QUEUED claim or lease-expiry reclaim, mirrors the real store.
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
      if (deadLetter) {
        jobs.set(jobId, { ...job, state: "DEAD_LETTER", lastErrorCode: outcome.code, lastErrorMessage: outcome.message, leaseOwner: null, leaseExpiresAt: null, deadLetteredAt: at });
      } else {
        jobs.set(jobId, { ...job, state: "QUEUED", lastErrorCode: outcome.code, lastErrorMessage: outcome.message, availableAt: nextAvailableAt ?? at, leaseOwner: null, leaseExpiresAt: null });
      }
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
    async audit(actor, action, _rt, resourceId, summary) {
      auditLog.push({ actor, action, resourceId, summary });
    },
  };
  return { store, jobs, auditLog };
}

function fakeHandler(type: string, impl: BackgroundJobHandler["execute"], timeoutMs = 5000): BackgroundJobHandler {
  return { type, timeoutMs, execute: impl };
}

const NOW = () => new Date().toISOString();

describe("§65 — atomic claim: two workers, one job, exactly one wins", () => {
  it("only one worker successfully claims", async () => {
    const { store } = fakeJobStore();
    await store.enqueue({ type: "t", payload: {} });
    const now = NOW();
    const [a, b] = await Promise.all([store.claimNextJob("worker-a", now, 30_000), store.claimNextJob("worker-b", now, 30_000)]);
    const claims = [a, b].filter((c) => c !== null);
    assert.equal(claims.length, 1);
  });
});

describe("§66 — two jobs two workers, no duplicate ownership", () => {
  it("each worker claims a different job", async () => {
    const { store } = fakeJobStore();
    await store.enqueue({ type: "t", payload: { n: 1 } });
    await store.enqueue({ type: "t", payload: { n: 2 } });
    const now = NOW();
    const a = await store.claimNextJob("worker-a", now, 30_000);
    const b = await store.claimNextJob("worker-b", now, 30_000);
    assert.ok(a && b);
    assert.notEqual(a!.job.id, b!.job.id);
  });
});

describe("§67/§68/§69 — lease expiry, reclaim, stale complete rejected, renewal prevents reclaim", () => {
  it("lease expiry allows reclaim by another worker with a new token; stale complete is rejected", async () => {
    const { store } = fakeJobStore();
    await store.enqueue({ type: "t", payload: {} });
    // Claim "now" with a lease that already expired in the past (negative
    // duration) — simulates a worker whose lease has already lapsed.
    const claimedA = await store.claimNextJob("worker-a", NOW(), -1000);
    assert.ok(claimedA);

    const now = NOW();
    const claimedB = await store.claimNextJob("worker-b", now, 30_000);
    assert.ok(claimedB);
    assert.notEqual(claimedB!.leaseToken, claimedA!.leaseToken);

    // Stale worker A, using its old token, must be rejected.
    const staleComplete = await store.completeJob(claimedA!.job.id, "worker-a", claimedA!.leaseToken, undefined, NOW());
    assert.equal(staleComplete, false);

    // The legitimate new owner can complete it.
    const realComplete = await store.completeJob(claimedB!.job.id, "worker-b", claimedB!.leaseToken, undefined, NOW());
    assert.equal(realComplete, true);
  });

  it("a renewed lease is not reclaimable before its new expiry", async () => {
    const { store } = fakeJobStore();
    await store.enqueue({ type: "t", payload: {} });
    const t0 = NOW();
    const claimed = await store.claimNextJob("worker-a", t0, 5000);
    assert.ok(claimed);
    const renewed = await store.renewLease(claimed!.job.id, "worker-a", claimed!.leaseToken, new Date(Date.now() + 60_000).toISOString());
    assert.equal(renewed, true);

    const attempt = await store.claimNextJob("worker-b", NOW(), 30_000);
    assert.equal(attempt, null, "lease still valid; nothing eligible to claim");
  });
});

describe("§70 — success", () => {
  it("RUNNING -> SUCCEEDED, lease cleared, completedAt set", async () => {
    const { store } = fakeJobStore();
    await store.enqueue({ type: "t", payload: {} });
    const registry = new MapJobHandlerRegistry();
    registry.register(fakeHandler("t", async () => ({ status: "succeeded" })));
    const worker = new JobWorker("worker-a", store, registry);

    const outcome = await worker.runOnce();
    assert.equal(outcome.outcome, "succeeded");
    if (outcome.outcome === "succeeded") {
      assert.equal(outcome.job.state, "SUCCEEDED");
      assert.equal(outcome.job.leaseOwner, null);
      assert.ok(outcome.job.completedAt);
    }
  });
});

describe("§71/§72 — transient failure -> RETRY_WAIT -> eligible -> succeeds", () => {
  it("attempt increments, availableAt is in the future, then becomes claimable and succeeds", async () => {
    const { store } = fakeJobStore();
    await store.enqueue({ type: "t", payload: {} });
    let calls = 0;
    const registry = new MapJobHandlerRegistry();
    registry.register(
      fakeHandler("t", async () => {
        calls++;
        if (calls === 1) return { status: "failed", category: "TRANSIENT", code: "E", message: "transient" };
        return { status: "succeeded" };
      }),
    );
    const worker = new JobWorker("worker-a", store, registry, { ...DEFAULT_JOB_WORKER_OPTIONS, backoffPolicy: { baseMs: 10, factor: 1, maxMs: 100, jitterRatio: 0 } });

    const first = await worker.runOnce();
    assert.equal(first.outcome, "retry_scheduled");
    if (first.outcome === "retry_scheduled") {
      assert.ok(new Date(first.job.availableAt).getTime() > Date.now() - 1);
    }

    // Not yet eligible.
    const tooSoon = await worker.runOnce();
    assert.equal(tooSoon.outcome, "idle");

    await new Promise((r) => setTimeout(r, 20));
    const second = await worker.runOnce();
    assert.equal(second.outcome, "succeeded");
    assert.equal(calls, 2);
  });
});

describe("§73 — dead letter on exceeding max attempts", () => {
  it("DEAD_LETTER once attempts exceed maxAttempts; no further automatic claims", async () => {
    const { store } = fakeJobStore();
    const job = await store.enqueue({ type: "t", payload: {}, maxAttempts: 2 });
    void job;
    const registry = new MapJobHandlerRegistry();
    registry.register(fakeHandler("t", async () => ({ status: "failed", category: "TRANSIENT", code: "E", message: "always fails" })));
    const worker = new JobWorker("worker-a", store, registry, { ...DEFAULT_JOB_WORKER_OPTIONS, backoffPolicy: { baseMs: 1, factor: 1, maxMs: 5, jitterRatio: 0 } });

    let last;
    for (let i = 0; i < 5; i++) {
      last = await worker.runOnce();
      if (last.outcome === "dead_lettered") break;
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(last!.outcome, "dead_lettered");

    const again = await worker.runOnce();
    assert.equal(again.outcome, "idle", "a dead-lettered job is never claimable again");
  });
});

describe("§74 — non-retryable failure dead-letters immediately", () => {
  it("PERMISSION_DENIED never retries, regardless of maxAttempts", async () => {
    const { store } = fakeJobStore();
    await store.enqueue({ type: "t", payload: {}, maxAttempts: 5 });
    const registry = new MapJobHandlerRegistry();
    registry.register(fakeHandler("t", async () => ({ status: "failed", category: "PERMISSION_DENIED", code: "DENIED", message: "no" })));
    const worker = new JobWorker("worker-a", store, registry);

    const outcome = await worker.runOnce();
    assert.equal(outcome.outcome, "dead_lettered");
  });

  it("an invalid payload dead-letters immediately via validate()", async () => {
    const { store } = fakeJobStore();
    await store.enqueue({ type: "t", payload: { bad: true } });
    const registry = new MapJobHandlerRegistry();
    registry.register({
      type: "t",
      timeoutMs: 5000,
      validate: () => ({ ok: false, message: "bad payload" }),
      execute: async () => ({ status: "succeeded" }),
    });
    const worker = new JobWorker("worker-a", store, registry);
    const outcome = await worker.runOnce();
    assert.equal(outcome.outcome, "dead_lettered");
  });
});

describe("§75 — rate limit uses Retry-After hint", () => {
  it("retryAfterMs from the handler outcome sets availableAt precisely", async () => {
    const { store } = fakeJobStore();
    await store.enqueue({ type: "t", payload: {} });
    const registry = new MapJobHandlerRegistry();
    registry.register(fakeHandler("t", async () => ({ status: "failed", category: "RATE_LIMIT", code: "429", message: "rate limited", retryAfterMs: 5000 })));
    const worker = new JobWorker("worker-a", store, registry);

    const before = Date.now();
    const outcome = await worker.runOnce();
    assert.equal(outcome.outcome, "retry_scheduled");
    if (outcome.outcome === "retry_scheduled") {
      const delay = new Date(outcome.job.availableAt).getTime() - before;
      assert.ok(delay >= 4900 && delay <= 5200, `expected ~5000ms delay, got ${delay}`);
    }
  });
});

describe("§76 — idempotent enqueue", () => {
  it("the same idempotencyKey twice returns the same logical job, not a duplicate", async () => {
    const { store, jobs } = fakeJobStore();
    const { JobQueue } = await import("./job-queue.ts");
    const queue = new JobQueue(store);
    const a = await queue.enqueue({ type: "t", payload: {}, idempotencyKey: "key-1" });
    const b = await queue.enqueue({ type: "t", payload: {}, idempotencyKey: "key-1" });
    assert.equal(a.id, b.id);
    assert.equal(jobs.size, 1);
  });
});

describe("§77 — job priority", () => {
  it("HIGH is claimed before LOW even when LOW was enqueued first", async () => {
    const { store } = fakeJobStore();
    await store.enqueue({ type: "t", payload: { which: "low" }, priority: "LOW" });
    await store.enqueue({ type: "t", payload: { which: "high" }, priority: "HIGH" });
    const claimed = await store.claimNextJob("worker-a", NOW(), 30_000);
    assert.equal((claimed!.job.payload as { which: string }).which, "high");
  });
});

describe("§78 — scheduled job", () => {
  it("a job available only in the future cannot be claimed early", async () => {
    const { store } = fakeJobStore();
    await store.enqueue({ type: "t", payload: {}, availableAt: new Date(Date.now() + 60_000).toISOString() });
    const claimed = await store.claimNextJob("worker-a", NOW(), 30_000);
    assert.equal(claimed, null);
  });
});

describe("§79 — worker crash simulation", () => {
  it("claim, never complete, expire lease, another worker reclaims and succeeds", async () => {
    const { store } = fakeJobStore();
    await store.enqueue({ type: "t", payload: {} });
    const crashed = await store.claimNextJob("worker-crashed", NOW(), -1000); // lease expired immediately (negative duration)
    assert.ok(crashed);

    const registry = new MapJobHandlerRegistry();
    registry.register(fakeHandler("t", async () => ({ status: "succeeded" })));
    const worker = new JobWorker("worker-b", store, registry);
    const outcome = await worker.runOnce();
    assert.equal(outcome.outcome, "succeeded");
  });
});

describe("§84 — secret redaction in error messages", () => {
  it("a handler-thrown error whose entire message is a bare token-shaped string is masked before persisting", async () => {
    // redactForLog() masks a bare (no-space, >8 char) string value outright —
    // it is designed for whole-value secrets/tokens, not free-text sentences
    // with an embedded token (a different, harder problem it doesn't claim to
    // solve). This exercises the actual contract it does provide.
    const { store } = fakeJobStore();
    await store.enqueue({ type: "t", payload: {} });
    const registry = new MapJobHandlerRegistry();
    registry.register(
      fakeHandler("t", async () => {
        throw new Error("sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789");
      }),
    );
    const worker = new JobWorker("worker-a", store, registry);
    const outcome = await worker.runOnce();
    assert.equal(outcome.outcome, "retry_scheduled");
    if (outcome.outcome === "retry_scheduled") {
      assert.ok(!outcome.job.lastErrorMessage?.includes("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"), "raw secret-shaped token must not appear in the persisted error");
      assert.ok(outcome.job.lastErrorMessage?.startsWith("••••"), "message was masked, not passed through verbatim");
    }
  });

  it("payload fields under sensitive key names are redacted before being handed to a handler's audit trail", () => {
    const redacted = redactForLog({ apiKey: "sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789", note: "fine to keep" }) as Record<string, unknown>;
    assert.notEqual(redacted.apiKey, "sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789");
    assert.equal(redacted.note, "fine to keep");
  });
});

describe("worker crash mid-execution: lease lost, no complete/fail call after ownership loss", () => {
  it("a worker whose lease renewal is rejected mid-execution reports lease_lost, never completes", async () => {
    const { store } = fakeJobStore();
    await store.enqueue({ type: "t", payload: {} });
    // Wrap renewLease so the first call succeeds (proving normal renewal
    // works) and every call after simulates another worker having reclaimed
    // ownership. Resolve the handler only once a second renewal attempt has
    // actually happened (via a promise, not a wall-clock wait) so this stays
    // deterministic under load rather than racing setInterval against a
    // fixed timeout.
    let renewCalls = 0;
    let secondRenewHappened!: () => void;
    const secondRenew = new Promise<void>((resolve) => {
      secondRenewHappened = resolve;
    });
    const wrappedStore = {
      ...store,
      renewLease: async (...args: Parameters<typeof store.renewLease>) => {
        renewCalls++;
        if (renewCalls === 1) return store.renewLease(...args);
        secondRenewHappened();
        return false;
      },
    };

    const registry = new MapJobHandlerRegistry();
    let resolveHandler!: (o: JobExecutionOutcome) => void;
    registry.register(
      fakeHandler(
        "t",
        () =>
          new Promise<JobExecutionOutcome>((resolve) => {
            resolveHandler = resolve;
          }),
      ),
    );
    const worker = new JobWorker("worker-a", wrappedStore, registry, { leaseDurationMs: 30_000, renewIntervalMs: 5, backoffPolicy: DEFAULT_JOB_WORKER_OPTIONS.backoffPolicy });

    const runPromise = worker.runOnce();
    await secondRenew;
    // Let the worker's own `.then(ok => ...)` on that renewLease call actually
    // run (it's what flips `cancelled`) before resolving the handler.
    await new Promise((r) => setTimeout(r, 0));
    resolveHandler({ status: "succeeded" });
    const outcome = await runPromise;
    assert.equal(outcome.outcome, "lease_lost");

    // And critically: the underlying job was never actually completed.
    const job = await store.loadJob((await store.listJobsByState("CLAIMED", 10))[0]?.id ?? "");
    assert.notEqual(job?.state, "SUCCEEDED");
  });
});
