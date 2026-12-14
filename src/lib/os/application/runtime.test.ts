import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AgentRuntime } from "./runtime.ts";
import { InvalidTransitionError, TerminalRunError, type AgentRun, type AgentRunEvent, type RuntimeStorePort } from "../domain/runtime-types.ts";

function fakeStore() {
  const runs = new Map<string, AgentRun>();
  const events: AgentRunEvent[] = [];
  const auditLog: { actor: string; action: string; resourceType: string; resourceId: string; summary: string }[] = [];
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
    async audit(actor, action, resourceType, resourceId, summary) {
      auditLog.push({ actor, action, resourceType, resourceId, summary });
    },
  };
  return { store, runs, events, auditLog };
}

describe("AgentRuntime.startAgentRun", () => {
  it("creates a run, persists it, emits created+queued events, and audits both", async () => {
    const { store, runs, events, auditLog } = fakeStore();
    const runtime = new AgentRuntime(store);
    const run = await runtime.startAgentRun({ agentId: "agent_backend", taskId: "task_1", actor: "human.operator" });

    assert.equal(run.state, "QUEUED");
    assert.equal(runs.get(run.id)?.state, "QUEUED");
    assert.equal(events.length, 2);
    assert.equal(events[0].type, "agent.run.created");
    assert.equal(events[0].toState, "CREATED");
    assert.equal(events[1].type, "agent.run.state_changed");
    assert.equal(events[1].fromState, "CREATED");
    assert.equal(events[1].toState, "QUEUED");
    assert.equal(auditLog.length, 2);
    assert.equal(auditLog[0].action, "agent.run.created");
    assert.equal(auditLog[1].action, "agent.run.queued");
  });
});

describe("AgentRuntime.advanceAgentRun — full happy path", () => {
  it("drives CREATED → QUEUED → ... → COMPLETED, persisting every hop", async () => {
    const { store, runs } = fakeStore();
    const runtime = new AgentRuntime(store);
    let run = await runtime.startAgentRun({ agentId: "agent_backend" });
    run = await runtime.advanceAgentRun(run, { to: "PREPARING" });
    run = await runtime.advanceAgentRun(run, { to: "RESOLVING_CONTEXT" });
    run = await runtime.advanceAgentRun(run, { to: "PLANNING" });
    run = await runtime.advanceAgentRun(run, { to: "EXECUTING", step: "READING" });
    run = await runtime.advanceAgentRun(run, { to: "VALIDATING" });
    run = await runtime.advanceAgentRun(run, { to: "COMPLETED" });

    assert.equal(run.state, "COMPLETED");
    assert.ok(run.completedAt);
    assert.equal(runs.get(run.id)?.state, "COMPLETED");
  });

  it("rejects an illegal jump and leaves the persisted run untouched", async () => {
    const { store, runs } = fakeStore();
    const runtime = new AgentRuntime(store);
    const run = await runtime.startAgentRun({ agentId: "agent_backend" });
    await assert.rejects(() => runtime.advanceAgentRun(run, { to: "COMPLETED" }), InvalidTransitionError);
    assert.equal(runs.get(run.id)?.state, "QUEUED");
  });

  it("refuses to advance a terminal run", async () => {
    const { store } = fakeStore();
    const runtime = new AgentRuntime(store);
    let run = await runtime.startAgentRun({ agentId: "agent_backend" });
    run = await runtime.cancelAgentRun(run, "operator cancelled");
    await assert.rejects(() => runtime.advanceAgentRun(run, { to: "PREPARING" }), TerminalRunError);
  });
});

describe("AgentRuntime — pause/resume/cancel/fail/block convenience wrappers", () => {
  async function toExecuting(runtime: AgentRuntime, agentId = "agent_backend") {
    let run = await runtime.startAgentRun({ agentId });
    run = await runtime.advanceAgentRun(run, { to: "PREPARING" });
    run = await runtime.advanceAgentRun(run, { to: "RESOLVING_CONTEXT" });
    run = await runtime.advanceAgentRun(run, { to: "PLANNING" });
    run = await runtime.advanceAgentRun(run, { to: "EXECUTING", step: "EDITING" });
    return run;
  }

  it("pause then resume returns to EXECUTING with step reset to READING", async () => {
    const { store } = fakeStore();
    const runtime = new AgentRuntime(store);
    let run = await toExecuting(runtime);
    run = await runtime.pauseAgentRun(run, "human takeover");
    assert.equal(run.state, "PAUSED");
    run = await runtime.resumeAgentRun(run);
    assert.equal(run.state, "EXECUTING");
    assert.equal(run.step, "READING");
  });

  it("resume throws if the run is not paused", async () => {
    const { store } = fakeStore();
    const runtime = new AgentRuntime(store);
    const run = await toExecuting(runtime);
    await assert.rejects(() => runtime.resumeAgentRun(run));
  });

  it("failAgentRun sets a typed failure reason without leaking a stack trace", async () => {
    const { store } = fakeStore();
    const runtime = new AgentRuntime(store);
    const run = await toExecuting(runtime);
    const failed = await runtime.failAgentRun(run, "TOOL_FAILED", "search.grep timed out");
    assert.equal(failed.state, "FAILED");
    assert.equal(failed.failureReason, "TOOL_FAILED");
    assert.equal(failed.failureDetail, "search.grep timed out");
  });

  it("blockAgentRun sets a typed blocked reason and clears it on resume", async () => {
    const { store } = fakeStore();
    const runtime = new AgentRuntime(store);
    let run = await toExecuting(runtime);
    run = await runtime.blockAgentRun(run, "SKILL_CONFLICT", "hexagonal vs TypeORM");
    assert.equal(run.state, "BLOCKED");
    assert.equal(run.blockedReason, "SKILL_CONFLICT");
    run = await runtime.advanceAgentRun(run, { to: "EXECUTING", reason: "conflict resolved" });
    assert.equal(run.blockedReason, null);
  });

  it("updateAgentRunStep moves READING → RUNNING_TOOL without a state transition", async () => {
    const { store } = fakeStore();
    const runtime = new AgentRuntime(store);
    let run = await toExecuting(runtime);
    run = await runtime.updateAgentRunStep(run, "RUNNING_TOOL", "Calling search.grep");
    assert.equal(run.state, "EXECUTING");
    assert.equal(run.step, "RUNNING_TOOL");
    assert.equal(run.currentAction, "Calling search.grep");
  });
});

describe("AgentRuntime.advanceAgentRunById — concurrency safety", () => {
  it("reloads the persisted run before transitioning, so a stale in-memory copy cannot clobber a concurrent change", async () => {
    const { store } = fakeStore();
    const runtime = new AgentRuntime(store);
    const staleRun = await runtime.startAgentRun({ agentId: "agent_backend" });

    // Simulate a concurrent transition that the caller's in-memory `staleRun` doesn't know about.
    await runtime.advanceAgentRun(staleRun, { to: "PREPARING" });

    // Caller acts on the run purely by id, as a server function boundary would.
    const advanced = await runtime.advanceAgentRunById(staleRun.id, { to: "RESOLVING_CONTEXT" });
    assert.equal(advanced.state, "RESOLVING_CONTEXT");
  });

  it("throws for an unknown run id", async () => {
    const { store } = fakeStore();
    const runtime = new AgentRuntime(store);
    await assert.rejects(() => runtime.advanceAgentRunById("does_not_exist", { to: "PREPARING" }));
  });
});
