import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AgentRuntime } from "./runtime.ts";
import { CheckpointProcessor } from "./checkpoints.ts";
import { RuntimeSupervisor, DEFAULT_SUPERVISOR_POLICY } from "./runtime-supervisor.ts";
import { AgentResourceManager } from "./agent-resource-manager.ts";
import type {
  AgentHealth,
  AgentHealthStatus,
  AgentHealthStorePort,
  AgentRun,
  AgentRunEvent,
  HealthAssessment,
  RecentAction,
  RuntimeControlRequest,
  RuntimeStorePort,
} from "../domain/runtime-types.ts";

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
  const auditLog: { actor: string; action: string; summary: string }[] = [];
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
    async audit(actor: string, action: string, _rt: string, _rid: string, summary: string) {
      auditLog.push({ actor, action, summary });
    },
  };
  return { store, controlRequests, auditLog };
}

function fakeHealthStore() {
  const snapshots = new Map<string, AgentHealth>();
  const events: { runId: string; from: AgentHealthStatus | null; to: AgentHealthStatus; reasonCode: string | null; detail: string }[] = [];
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
    async recordHealthEvent(runId, from, to, reasonCode, detail) {
      events.push({ runId, from, to, reasonCode: reasonCode as string | null, detail });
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
  return { store, snapshots, events, recoveryClaims, auditLog };
}

function assessment(overrides: Partial<HealthAssessment> & { runId: string }): HealthAssessment {
  return { status: "HEALTHY", reasonCode: null, detail: "", exempt: false, assessedAt: new Date().toISOString(), ...overrides };
}

function buildStack() {
  const runtimeEnv = fakeRuntimeStore();
  const controlEnv = fakeControlStore(runtimeEnv.store);
  const healthEnv = fakeHealthStore();
  const agentRuntime = new AgentRuntime(runtimeEnv.store);
  const checkpoints = new CheckpointProcessor(controlEnv.store);
  const supervisor = new RuntimeSupervisor(runtimeEnv.store, healthEnv.store, agentRuntime, checkpoints);
  return { runtimeEnv, controlEnv, healthEnv, agentRuntime, checkpoints, supervisor };
}

async function toExecuting(agentRuntime: AgentRuntime, agentId = "agent_1", extra: { taskId?: string; workflowRunId?: string } = {}) {
  let run = await agentRuntime.startAgentRun({ agentId, taskId: extra.taskId, workflowRunId: extra.workflowRunId });
  run = await agentRuntime.advanceAgentRun(run, { to: "PREPARING" });
  run = await agentRuntime.advanceAgentRun(run, { to: "RESOLVING_CONTEXT" });
  run = await agentRuntime.advanceAgentRun(run, { to: "PLANNING" });
  run = await agentRuntime.advanceAgentRun(run, { to: "EXECUTING", step: "READING" });
  return run;
}

describe("§69 — restart creates a genuinely new AgentRun, old run preserved", () => {
  it("Run #1 stays terminal/history; Run #2 is created with attempt+1 and parentRunId", async () => {
    const { runtimeEnv, agentRuntime, supervisor } = buildStack();
    const run = await toExecuting(agentRuntime);
    const decision = await supervisor.handle(assessment({ runId: run.id, status: "STALLED", reasonCode: "NO_PROGRESS_TIMEOUT", detail: "no progress" }));

    assert.equal(decision.action, "RESTART");
    // Cancel is only requested cooperatively here (Slice 3 semantics) — the
    // old run's actual CANCELLED transition happens at its own next safe
    // checkpoint, not synchronously with the supervisor's decision. What
    // must be true immediately is that Run #1's own attempt/history is
    // untouched and a pending CANCEL now exists for it.
    const original = await runtimeEnv.store.loadAgentRun(run.id);
    assert.equal(original?.attempt, 1);
    assert.equal(original?.state, "EXECUTING", "old run only transitions to CANCELLED at its own next safe checkpoint");

    const allRuns = [...runtimeEnv.runs.values()];
    const restarted = allRuns.find((r) => r.parentRunId === run.id);
    assert.ok(restarted);
    assert.equal(restarted?.attempt, 2);
    assert.equal((restarted?.metadata as Record<string, unknown>)?.recovery !== undefined, true);
  });
});

describe("§70 — restart limit", () => {
  it("no further restart once maxRestartAttempts is reached; ESCALATE instead", async () => {
    const { runtimeEnv, agentRuntime, supervisor } = buildStack();
    const run = await toExecuting(agentRuntime, "agent_2");
    const atLimit = { ...run, attempt: DEFAULT_SUPERVISOR_POLICY.maxRestartAttempts };
    await runtimeEnv.store.saveAgentRun(atLimit);

    const before = runtimeEnv.runs.size;
    const decision = await supervisor.handle(assessment({ runId: run.id, status: "STALLED", reasonCode: "NO_PROGRESS_TIMEOUT", detail: "no progress" }));

    assert.equal(decision.action, "ESCALATE");
    assert.equal(runtimeEnv.runs.size, before, "no new run was created");
  });
});

describe("§71 — double supervisor", () => {
  it("two concurrent evaluations for the same recovery episode produce exactly one recovery run", async () => {
    const { runtimeEnv, agentRuntime, supervisor } = buildStack();
    const run = await toExecuting(agentRuntime, "agent_3");
    const a = assessment({ runId: run.id, status: "STALLED", reasonCode: "NO_PROGRESS_TIMEOUT", detail: "no progress" });

    const [d1, d2] = await Promise.all([supervisor.handle(a), supervisor.handle(a)]);
    const restarts = [d1, d2].filter((d) => d.action === "RESTART" || d.action === "REASSIGN");
    assert.equal(restarts.length, 1, "exactly one supervisor evaluation performed the recovery");

    const childRuns = [...runtimeEnv.runs.values()].filter((r) => r.parentRunId === run.id);
    assert.equal(childRuns.length, 1);
  });
});

describe("§72 — complete race", () => {
  it("if the run completes before recovery is applied, COMPLETED remains and no restart happens", async () => {
    const { runtimeEnv, agentRuntime, supervisor } = buildStack();
    let run = await toExecuting(agentRuntime, "agent_4");
    run = await agentRuntime.advanceAgentRun(run, { to: "VALIDATING" });
    run = await agentRuntime.advanceAgentRun(run, { to: "COMPLETED" });

    const decision = await supervisor.handle(assessment({ runId: run.id, status: "STALLED", reasonCode: "NO_PROGRESS_TIMEOUT", detail: "stale assessment" }));
    assert.equal(decision.action, "NONE");
    const reloaded = await runtimeEnv.store.loadAgentRun(run.id);
    assert.equal(reloaded?.state, "COMPLETED");
    const childRuns = [...runtimeEnv.runs.values()].filter((r) => r.parentRunId === run.id);
    assert.equal(childRuns.length, 0);
  });
});

describe("§73 — cancel race (manual cancel suppresses automatic recovery)", () => {
  it("a manually CANCELLED run before supervisor action stays CANCELLED with no automatic restart", async () => {
    const { runtimeEnv, agentRuntime, supervisor } = buildStack();
    let run = await toExecuting(agentRuntime, "agent_5");
    run = await agentRuntime.cancelAgentRun(run, "operator cancelled manually");

    const decision = await supervisor.handle(assessment({ runId: run.id, status: "STALLED", reasonCode: "NO_PROGRESS_TIMEOUT", detail: "stale assessment" }));
    assert.equal(decision.action, "NONE");
    const childRuns = [...runtimeEnv.runs.values()].filter((r) => r.parentRunId === run.id);
    assert.equal(childRuns.length, 0);
  });
});

describe("§74 — security violation never blindly restarts", () => {
  it("cancels and escalates, never creates a new run", async () => {
    const { runtimeEnv, agentRuntime, supervisor } = buildStack();
    const run = await toExecuting(agentRuntime, "agent_6");

    const decision = await supervisor.handleSecurityViolation(run.id, "unauthorized credential access attempt");
    assert.equal(decision.action, "ESCALATE");
    assert.equal(decision.reasonCode, "SECURITY_VIOLATION");
    const childRuns = [...runtimeEnv.runs.values()].filter((r) => r.parentRunId === run.id);
    assert.equal(childRuns.length, 0);
  });
});

describe("§75 — different agent reassignment", () => {
  it("a fake resource manager returning a replacement agent produces REASSIGN, same task/workflow context", async () => {
    const runtimeEnv = fakeRuntimeStore();
    const controlEnv = fakeControlStore(runtimeEnv.store);
    const healthEnv = fakeHealthStore();
    const agentRuntime = new AgentRuntime(runtimeEnv.store);
    const checkpoints = new CheckpointProcessor(controlEnv.store);
    const resourceManager = new AgentResourceManager(async () => [{ id: "agent_replacement", role: "Backend Engineer", companyId: "co_1", recentFailures: 0 }]);
    const supervisor = new RuntimeSupervisor(runtimeEnv.store, healthEnv.store, agentRuntime, checkpoints, resourceManager);

    const run = await toExecuting(agentRuntime, "agent_original", { taskId: "task_1", workflowRunId: "wf_1" });

    const decision = await supervisor.handle(assessment({ runId: run.id, status: "LOOP_SUSPECTED", reasonCode: "LOOP_DETECTED", detail: "repeated action" }));
    // First loop suspicion requests a replan, not a restart yet.
    assert.equal(decision.action, "REQUEST_REPLAN");

    const second = await supervisor.handle(assessment({ runId: run.id, status: "LOOP_SUSPECTED", reasonCode: "LOOP_DETECTED", detail: "still looping" }));
    assert.equal(second.action, "REASSIGN");
    const restarted = [...runtimeEnv.runs.values()].find((r) => r.parentRunId === run.id);
    assert.equal(restarted?.agentId, "agent_replacement");
    assert.equal(restarted?.taskId, "task_1");
    assert.equal(restarted?.workflowRunId, "wf_1");
  });
});

describe("§76 — same agent retry for transient-shaped failure", () => {
  it("a heartbeat-timeout (UNRESPONSIVE) restart keeps the same agent by default", async () => {
    const { runtimeEnv, agentRuntime, supervisor } = buildStack();
    const run = await toExecuting(agentRuntime, "agent_7");
    const decision = await supervisor.handle(assessment({ runId: run.id, status: "UNRESPONSIVE", reasonCode: "HEARTBEAT_TIMEOUT", detail: "no heartbeat" }));
    assert.equal(decision.action, "RESTART");
    const restarted = [...runtimeEnv.runs.values()].find((r) => r.parentRunId === run.id);
    assert.equal(restarted?.agentId, "agent_7");
  });
});

describe("§77 — no history mutation", () => {
  it("Run #1's createdAt/attempt/events are untouched after Run #2 is created", async () => {
    const { runtimeEnv, agentRuntime, supervisor } = buildStack();
    const run = await toExecuting(agentRuntime, "agent_8");
    const eventsBefore = runtimeEnv.events.filter((e) => e.runId === run.id).length;

    await supervisor.handle(assessment({ runId: run.id, status: "STALLED", reasonCode: "NO_PROGRESS_TIMEOUT", detail: "no progress" }));

    const reloaded = await runtimeEnv.store.loadAgentRun(run.id);
    assert.equal(reloaded?.createdAt, run.createdAt);
    assert.equal(reloaded?.attempt, 1, "Run #1's own attempt number is never bumped");
    const eventsAfter = runtimeEnv.events.filter((e) => e.runId === run.id).length;
    assert.ok(eventsAfter >= eventsBefore, "Run #1's own event history only grows (its CANCEL), never rewritten");
  });
});

describe("waiting-for-approval / blocked / paused are never auto-restarted", () => {
  it("WAITING_FOR_APPROVAL: NONE, no restart", async () => {
    const { runtimeEnv, agentRuntime, supervisor } = buildStack();
    let run = await toExecuting(agentRuntime, "agent_9");
    run = await agentRuntime.advanceAgentRun(run, { to: "WAITING_FOR_APPROVAL", patch: { waitingApprovalId: "apprv_1" } });
    const decision = await supervisor.handle(assessment({ runId: run.id, status: "STALLED", reasonCode: "NO_PROGRESS_TIMEOUT", detail: "stale", exempt: true }));
    assert.equal(decision.action, "NONE");
    assert.equal([...runtimeEnv.runs.values()].filter((r) => r.parentRunId === run.id).length, 0);
  });

  it("BLOCKED/SKILL_CONFLICT: NONE, no restart", async () => {
    const { runtimeEnv, agentRuntime, supervisor } = buildStack();
    let run = await toExecuting(agentRuntime, "agent_10");
    run = await agentRuntime.advanceAgentRun(run, { to: "BLOCKED", patch: { blockedReason: "SKILL_CONFLICT" } });
    const decision = await supervisor.handle(assessment({ runId: run.id, status: "STALLED", reasonCode: "NO_PROGRESS_TIMEOUT", detail: "stale", exempt: true }));
    assert.equal(decision.action, "NONE");
    assert.equal([...runtimeEnv.runs.values()].filter((r) => r.parentRunId === run.id).length, 0);
  });

  it("PAUSED: NONE, no restart", async () => {
    const { runtimeEnv, agentRuntime, supervisor } = buildStack();
    let run = await toExecuting(agentRuntime, "agent_11");
    run = await agentRuntime.pauseAgentRun(run);
    const decision = await supervisor.handle(assessment({ runId: run.id, status: "STALLED", reasonCode: "NO_PROGRESS_TIMEOUT", detail: "stale", exempt: true }));
    assert.equal(decision.action, "NONE");
    assert.equal([...runtimeEnv.runs.values()].filter((r) => r.parentRunId === run.id).length, 0);
  });
});

describe("circuit breaker", () => {
  it("escalates once recent recovery attempts for the task reach the configured max", async () => {
    const runtimeEnv = fakeRuntimeStore();
    const controlEnv = fakeControlStore(runtimeEnv.store);
    const healthEnv = fakeHealthStore();
    healthEnv.store.countRecentRecoveryAttempts = async () => DEFAULT_SUPERVISOR_POLICY.circuitBreakerMaxAttempts;
    const agentRuntime = new AgentRuntime(runtimeEnv.store);
    const checkpoints = new CheckpointProcessor(controlEnv.store);
    const supervisor = new RuntimeSupervisor(runtimeEnv.store, healthEnv.store, agentRuntime, checkpoints);

    const run = await toExecuting(agentRuntime, "agent_12", { taskId: "task_breaker" });

    const decision = await supervisor.handle(assessment({ runId: run.id, status: "STALLED", reasonCode: "NO_PROGRESS_TIMEOUT", detail: "no progress" }));
    assert.equal(decision.action, "ESCALATE");
    assert.equal([...runtimeEnv.runs.values()].filter((r) => r.parentRunId === run.id).length, 0);
  });
});
