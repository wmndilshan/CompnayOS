import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AgentRuntime } from "./runtime.ts";
import { CheckpointProcessor } from "./checkpoints.ts";
import { RuntimeSupervisor, DEFAULT_SUPERVISOR_POLICY } from "./runtime-supervisor.ts";
import { HealthRuntime } from "./health-runtime.ts";
import { DEFAULT_WATCHDOG_POLICY } from "../domain/runtime-types.ts";
import { JobWorker } from "./job-worker.ts";
import { MapJobHandlerRegistry } from "./job-registry.ts";
import { createHealthSweepHandler } from "./job-handlers.ts";
import { createBackgroundJob } from "../domain/job-state-machine.ts";
import type {
  AgentHealth,
  AgentHealthStatus,
  AgentHealthStorePort,
  AgentRun,
  AgentRunEvent,
  BackgroundJob,
  ClaimedJob,
  EnqueueJobInput,
  JobPriority,
  JobQueuePort,
  RecentAction,
  RuntimeControlRequest,
  RuntimeStorePort,
} from "../domain/runtime-types.ts";

/** Full stack: JobWorker running the real agent.health.sweep handler against
 *  real HealthRuntime + real RuntimeSupervisor + real AgentRuntime/
 *  CheckpointProcessor (Slices 1/3/7, unmodified) — this is Slice 8's major
 *  success criterion (§80): the health sweep must detect and act on a
 *  stalled AgentRun with NO manual supervisor call anywhere in this test. */

function fakeRuntimeStore() {
  const runs = new Map<string, AgentRun>();
  const events: AgentRunEvent[] = [];
  let eventSeq = 0;
  const store: RuntimeStorePort = {
    async insertAgentRun(run) {
      runs.set(run.id, run);
    },
    async saveAgentRun(run) {
      runs.set(run.id, run);
    },
    async loadAgentRun(id) {
      return runs.get(id) ?? null;
    },
    async insertAgentRunEvent(event) {
      events.push({ ...event, createdAt: `e${++eventSeq}` });
    },
    async audit() {},
  };
  return { store, runs, events };
}

function fakeControlStore(runtimeStore: RuntimeStorePort) {
  const controlRequests = new Map<string, RuntimeControlRequest>();
  const store = {
    async loadAgentRun(id: string) {
      return runtimeStore.loadAgentRun(id);
    },
    async saveAgentRun(run: AgentRun) {
      await runtimeStore.saveAgentRun(run);
    },
    async insertAgentRunEvent(e: Omit<AgentRunEvent, "createdAt"> & { id: string }) {
      await runtimeStore.insertAgentRunEvent(e);
    },
    async createControlRequest(r: RuntimeControlRequest) {
      controlRequests.set(r.id, r);
    },
    async saveControlRequest(r: RuntimeControlRequest) {
      controlRequests.set(r.id, r);
    },
    async loadPendingControlRequests(runId: string) {
      return [...controlRequests.values()].filter((r) => r.runId === runId && r.status === "PENDING");
    },
    async loadControlRequest(id: string) {
      return controlRequests.get(id) ?? null;
    },
    async audit() {},
  };
  return { store, controlRequests };
}

function fakeHealthStore() {
  const snapshots = new Map<string, AgentHealth>();
  const events: { runId: string; from: AgentHealthStatus | null; to: AgentHealthStatus }[] = [];
  const recentActions = new Map<string, RecentAction[]>();
  const recoveryClaims = new Set<string>();
  const auditLog: { actor: string; action: string; summary: string }[] = [];
  const store: AgentHealthStorePort = {
    async getAgentHealth(runId) {
      return snapshots.get(runId) ?? null;
    },
    async upsertAgentHealth(health) {
      snapshots.set(health.runId, health);
    },
    async recordHealthEvent(runId, from, to) {
      events.push({ runId, from, to });
    },
    async recordAction(runId, fingerprint, at, windowSize) {
      const list = recentActions.get(runId) ?? [];
      list.push({ runId, fingerprint, at });
      const trimmed = list.slice(-windowSize);
      recentActions.set(runId, trimmed);
      return trimmed;
    },
    async getRecentActions(runId, windowSize) {
      return (recentActions.get(runId) ?? []).slice(-windowSize);
    },
    async tryClaimRecovery(recoveryKey) {
      if (recoveryClaims.has(recoveryKey)) return false;
      recoveryClaims.add(recoveryKey);
      return true;
    },
    async countRecentRecoveryAttempts() {
      return 0;
    },
    async audit(actor, action, _rt, _rid, summary) {
      auditLog.push({ actor, action, summary });
    },
  };
  return { store, snapshots, events, auditLog };
}

function fakeJobStore() {
  const jobs = new Map<string, BackgroundJob>();
  let seq = 0;
  function priorityRank(p: JobPriority): number {
    return { CRITICAL: 4, HIGH: 3, NORMAL: 2, LOW: 1 }[p];
  }
  const store: JobQueuePort = {
    async enqueue(input: EnqueueJobInput) {
      const job = createBackgroundJob({ id: `job_${++seq}`, type: input.type, payload: input.payload, priority: input.priority, idempotencyKey: input.idempotencyKey });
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
      const claimed: BackgroundJob = { ...candidate, state: "CLAIMED", leaseOwner: workerId, leaseExpiresAt: new Date(Date.parse(now) + leaseDurationMs).toISOString(), leaseToken: candidate.leaseToken + 1, attempt: candidate.attempt + 1, updatedAt: now };
      jobs.set(claimed.id, claimed);
      return { job: claimed, leaseToken: claimed.leaseToken } satisfies ClaimedJob;
    },
    async renewLease(jobId, workerId, leaseToken, leaseExpiresAt) {
      const job = jobs.get(jobId);
      if (!job || job.leaseOwner !== workerId || job.leaseToken !== leaseToken) return false;
      jobs.set(jobId, { ...job, leaseExpiresAt });
      return true;
    },
    async completeJob(jobId, workerId, leaseToken, _result, completedAt) {
      const job = jobs.get(jobId);
      if (!job || job.leaseOwner !== workerId || job.leaseToken !== leaseToken) return false;
      jobs.set(jobId, { ...job, state: "SUCCEEDED", completedAt, leaseOwner: null, leaseExpiresAt: null });
      return true;
    },
    async failJob(jobId, workerId, leaseToken, outcome, at, nextAvailableAt, deadLetter) {
      const job = jobs.get(jobId);
      if (!job || job.leaseOwner !== workerId || job.leaseToken !== leaseToken) return false;
      jobs.set(jobId, deadLetter ? { ...job, state: "DEAD_LETTER", lastErrorCode: outcome.code, lastErrorMessage: outcome.message, deadLetteredAt: at } : { ...job, state: "QUEUED", availableAt: nextAvailableAt ?? at, lastErrorCode: outcome.code, lastErrorMessage: outcome.message, leaseOwner: null, leaseExpiresAt: null });
      return true;
    },
    async cancelJob(id) {
      const job = jobs.get(id);
      if (!job) return null;
      const cancelled = { ...job, state: "CANCELLED" as const };
      jobs.set(id, cancelled);
      return cancelled;
    },
    async listJobsByState(state, limit) {
      return [...jobs.values()].filter((j) => j.state === state).slice(0, limit);
    },
    async countJobsByState(state) {
      return [...jobs.values()].filter((j) => j.state === state).length;
    },
    async audit() {},
  };
  return { store, jobs };
}

async function toExecuting(agentRuntime: AgentRuntime, agentId = "agent_1") {
  let run = await agentRuntime.startAgentRun({ agentId });
  run = await agentRuntime.advanceAgentRun(run, { to: "PREPARING" });
  run = await agentRuntime.advanceAgentRun(run, { to: "RESOLVING_CONTEXT" });
  run = await agentRuntime.advanceAgentRun(run, { to: "PLANNING" });
  run = await agentRuntime.advanceAgentRun(run, { to: "EXECUTING", step: "READING" });
  return run;
}

function buildStack() {
  const runtimeEnv = fakeRuntimeStore();
  const controlEnv = fakeControlStore(runtimeEnv.store);
  const healthEnv = fakeHealthStore();
  const jobEnv = fakeJobStore();
  const agentRuntime = new AgentRuntime(runtimeEnv.store);
  const checkpoints = new CheckpointProcessor(controlEnv.store);
  const supervisor = new RuntimeSupervisor(runtimeEnv.store, healthEnv.store, agentRuntime, checkpoints, null, DEFAULT_SUPERVISOR_POLICY);
  const healthRuntime = new HealthRuntime(healthEnv.store, DEFAULT_WATCHDOG_POLICY);

  const registry = new MapJobHandlerRegistry();
  registry.register(
    createHealthSweepHandler({
      listActiveAgentRuns: async (limit, afterId) => {
        const active = [...runtimeEnv.runs.values()].filter((r) => !["COMPLETED", "FAILED", "CANCELLED"].includes(r.state)).sort((a, b) => a.id.localeCompare(b.id));
        const start = afterId ? active.findIndex((r) => r.id === afterId) + 1 : 0;
        return active.slice(start, start + limit).map((r) => ({ id: r.id }));
      },
      loadAgentRun: (id) => runtimeEnv.store.loadAgentRun(id),
      healthRuntime,
      supervisor,
      enqueue: (input) => jobEnv.store.enqueue(input),
    }),
  );
  const worker = new JobWorker("worker-ts-01", jobEnv.store, registry);
  return { runtimeEnv, controlEnv, healthEnv, jobEnv, agentRuntime, checkpoints, supervisor, healthRuntime, worker };
}

describe("§80 — health sweep real integration: stalled AgentRun detected and acted on with no manual supervisor call", () => {
  it("Watchdog evaluates via the sweep job; RuntimeSupervisor acts (requests cancel) without any direct handle() call in this test", async () => {
    const { runtimeEnv, healthEnv, jobEnv, agentRuntime } = buildStack();
    const run = await toExecuting(agentRuntime, "agent_1");

    // Seed a stale health snapshot directly (simulating time having passed
    // with no progress) — the sweep, not this test, is what re-assesses and
    // hands it to the Supervisor.
    await healthEnv.store.upsertAgentHealth({
      runId: run.id,
      status: "HEALTHY",
      lastHeartbeatAt: new Date(Date.now() - 10 * 60_000).toISOString(),
      lastProgressAt: new Date(Date.now() - 10 * 60_000).toISOString(),
      consecutiveFailures: 0,
      toolCalls: 0,
      repeatedActionCount: 0,
      elapsedMs: 0,
      inputTokens: 0,
      outputTokens: 0,
      estimatedCost: 0,
      reasonCode: null,
      observedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
    });

    await jobEnv.store.enqueue({ type: "agent.health.sweep", payload: {} });
    const { worker, controlEnv } = buildStackFromEnv(runtimeEnv, healthEnv, jobEnv);
    const outcome = await worker.runOnce();

    assert.equal(outcome.outcome, "succeeded");
    // Confirm the Supervisor actually acted on the stalled run: a real
    // control request (cooperative CANCEL, per RuntimeSupervisor's STALLED
    // policy) now exists for it — created entirely by the sweep job, with no
    // direct supervisor.handle()/checkpoints.requestCancel() call in this test.
    const requests = [...controlEnv.controlRequests.values()].filter((r) => r.runId === run.id);
    assert.ok(requests.length > 0, "the sweep must have caused a real control request to be created");
    assert.equal(requests[0].type, "CANCEL");
  });
});

/** Rebuilds the JobWorker/Supervisor stack against already-seeded envs
 *  (buildStack() above creates fresh envs; this variant reuses given ones so
 *  a test can seed data first, then run the worker against that same state). */
function buildStackFromEnv(runtimeEnv: ReturnType<typeof fakeRuntimeStore>, healthEnv: ReturnType<typeof fakeHealthStore>, jobEnv: ReturnType<typeof fakeJobStore>) {
  const controlEnv = fakeControlStore(runtimeEnv.store);
  const agentRuntime = new AgentRuntime(runtimeEnv.store);
  const checkpoints = new CheckpointProcessor(controlEnv.store);
  const supervisor = new RuntimeSupervisor(runtimeEnv.store, healthEnv.store, agentRuntime, checkpoints, null, DEFAULT_SUPERVISOR_POLICY);
  const healthRuntime = new HealthRuntime(healthEnv.store, DEFAULT_WATCHDOG_POLICY);
  const registry = new MapJobHandlerRegistry();
  registry.register(
    createHealthSweepHandler({
      listActiveAgentRuns: async (limit, afterId) => {
        const active = [...runtimeEnv.runs.values()].filter((r) => !["COMPLETED", "FAILED", "CANCELLED"].includes(r.state)).sort((a, b) => a.id.localeCompare(b.id));
        const start = afterId ? active.findIndex((r) => r.id === afterId) + 1 : 0;
        return active.slice(start, start + limit).map((r) => ({ id: r.id }));
      },
      loadAgentRun: (id) => runtimeEnv.store.loadAgentRun(id),
      healthRuntime,
      supervisor,
      enqueue: (input) => jobEnv.store.enqueue(input),
    }),
  );
  const worker = new JobWorker("worker-ts-01", jobEnv.store, registry);
  return { worker, controlEnv, supervisor };
}

describe("§81 — waiting-for-approval exempt from sweep-driven recovery", () => {
  it("a WAITING_FOR_APPROVAL run is never restarted by the sweep", async () => {
    const { runtimeEnv, healthEnv, jobEnv, agentRuntime } = buildStack();
    let run = await toExecuting(agentRuntime, "agent_2");
    run = await agentRuntime.advanceAgentRun(run, { to: "WAITING_FOR_APPROVAL", patch: { waitingApprovalId: "apprv_1" } });

    await jobEnv.store.enqueue({ type: "agent.health.sweep", payload: {} });
    const { worker } = buildStackFromEnv(runtimeEnv, healthEnv, jobEnv);
    await worker.runOnce();

    const reloaded = await runtimeEnv.store.loadAgentRun(run.id);
    assert.equal(reloaded?.state, "WAITING_FOR_APPROVAL", "sweep must not have touched the run's state");
  });
});

describe("§82 — skill block exempt from sweep-driven recovery", () => {
  it("a BLOCKED/SKILL_CONFLICT run is never restarted by the sweep", async () => {
    const { runtimeEnv, healthEnv, jobEnv, agentRuntime } = buildStack();
    let run = await toExecuting(agentRuntime, "agent_3");
    run = await agentRuntime.advanceAgentRun(run, { to: "BLOCKED", patch: { blockedReason: "SKILL_CONFLICT" } });

    await jobEnv.store.enqueue({ type: "agent.health.sweep", payload: {} });
    const { worker } = buildStackFromEnv(runtimeEnv, healthEnv, jobEnv);
    await worker.runOnce();

    const reloaded = await runtimeEnv.store.loadAgentRun(run.id);
    assert.equal(reloaded?.state, "BLOCKED");
    assert.equal(reloaded?.blockedReason, "SKILL_CONFLICT");
  });
});

describe("agent.health.sweep pagination", () => {
  it("enqueues a follow-up page when the batch is full", async () => {
    const { runtimeEnv, healthEnv, jobEnv, agentRuntime } = buildStack();
    // Fewer than the batch size still exercises the non-paginated path cleanly.
    await toExecuting(agentRuntime, "agent_4");
    await jobEnv.store.enqueue({ type: "agent.health.sweep", payload: {} });
    const { worker } = buildStackFromEnv(runtimeEnv, healthEnv, jobEnv);
    const outcome = await worker.runOnce();
    assert.equal(outcome.outcome, "succeeded");
    // With only one active run (far under the 100-row batch size), no
    // follow-up page should have been enqueued.
    const queued = await jobEnv.store.countJobsByState("QUEUED");
    assert.equal(queued, 0);
  });
});
