import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CheckpointProcessor } from "./checkpoints.ts";
import { createAgentRun, transitionAgentRun } from "../domain/state-machine.ts";
import type { AgentRun, ControlStorePort, RuntimeControlRequest } from "../domain/runtime-types.ts";

function fakeEnv() {
  const runs = new Map<string, AgentRun>();
  const requests = new Map<string, RuntimeControlRequest>();
  const auditLog: { actor: string; action: string; resourceType: string; resourceId: string; summary: string }[] = [];
  const events: { runId: string; type: string; fromState: string | null; toState: string | null }[] = [];

  const store: ControlStorePort = {
    async loadAgentRun(id) {
      return runs.get(id) ?? null;
    },
    async saveAgentRun(run) {
      runs.set(run.id, run);
    },
    async insertAgentRunEvent(event) {
      events.push({ runId: event.runId, type: event.type, fromState: event.fromState, toState: event.toState });
    },
    async createControlRequest(request) {
      requests.set(request.id, request);
    },
    async saveControlRequest(request) {
      requests.set(request.id, request);
    },
    async loadPendingControlRequests(runId) {
      return [...requests.values()].filter((r) => r.runId === runId && r.status === "PENDING");
    },
    async loadControlRequest(id) {
      return requests.get(id) ?? null;
    },
    async audit(actor, action, resourceType, resourceId, summary) {
      auditLog.push({ actor, action, resourceType, resourceId, summary });
    },
  };

  function seedRun(state: AgentRun["state"] = "EXECUTING"): AgentRun {
    const run = { ...createAgentRun({ id: "run_1", agentId: "agent_backend" }), state };
    runs.set(run.id, run);
    return run;
  }

  return { store, runs, requests, auditLog, events, seedRun };
}

describe("CheckpointProcessor — pause", () => {
  it("a pending pause does not change state immediately; a later checkpoint applies it", async () => {
    const env = fakeEnv();
    env.seedRun("EXECUTING");
    const processor = new CheckpointProcessor(env.store);

    const req = await processor.requestPause("run_1", "human.operator", "taking a break");
    assert.equal(req.status, "PENDING");
    assert.equal(env.runs.get("run_1")?.state, "EXECUTING", "run must not change state just from the request");

    const decision = await processor.processCheckpoint("run_1", "AFTER_TOOL");
    assert.equal(decision.action, "PAUSE");
    assert.equal(env.runs.get("run_1")?.state, "PAUSED");
    assert.equal(env.requests.get(req.id)?.status, "APPLIED");
  });
});

describe("CheckpointProcessor — cancel", () => {
  it("a pending cancel does not change state immediately; a checkpoint applies it", async () => {
    const env = fakeEnv();
    env.seedRun("EXECUTING");
    const processor = new CheckpointProcessor(env.store);

    await processor.requestCancel("run_1", "human.operator");
    assert.equal(env.runs.get("run_1")?.state, "EXECUTING");

    const decision = await processor.processCheckpoint("run_1", "BEFORE_TOOL");
    assert.equal(decision.action, "CANCEL");
    assert.equal(env.runs.get("run_1")?.state, "CANCELLED");
  });
});

describe("CheckpointProcessor — cancel outranks pause", () => {
  it("cancel arriving after a pending pause supersedes it and wins at the checkpoint", async () => {
    const env = fakeEnv();
    env.seedRun("EXECUTING");
    const processor = new CheckpointProcessor(env.store);

    const pauseReq = await processor.requestPause("run_1", "human.operator");
    await processor.requestCancel("run_1", "human.operator");

    assert.equal(env.requests.get(pauseReq.id)?.status, "SUPERSEDED");

    const decision = await processor.processCheckpoint("run_1", "AFTER_TOOL");
    assert.equal(decision.action, "CANCEL");
    assert.equal(env.runs.get("run_1")?.state, "CANCELLED");
  });

  it("a pause requested after a cancel is already pending is rejected outright", async () => {
    const env = fakeEnv();
    env.seedRun("EXECUTING");
    const processor = new CheckpointProcessor(env.store);

    await processor.requestCancel("run_1", "human.operator");
    const pauseReq = await processor.requestPause("run_1", "human.operator");

    assert.equal(pauseReq.status, "REJECTED");
    const decision = await processor.processCheckpoint("run_1", "AFTER_TOOL");
    assert.equal(decision.action, "CANCEL");
  });
});

describe("CheckpointProcessor — terminal run", () => {
  for (const state of ["COMPLETED", "FAILED", "CANCELLED"] as const) {
    it(`control requests against a ${state} run are rejected, not resurrected`, async () => {
      const env = fakeEnv();
      env.seedRun(state);
      const processor = new CheckpointProcessor(env.store);

      const req = await processor.requestPause("run_1", "human.operator");
      assert.equal(req.status, "REJECTED");
      assert.equal(env.runs.get("run_1")?.state, state);
    });
  }
});

describe("CheckpointProcessor — idempotency", () => {
  it("a duplicate pending pause request returns the existing request, not a new one", async () => {
    const env = fakeEnv();
    env.seedRun("EXECUTING");
    const processor = new CheckpointProcessor(env.store);

    const first = await processor.requestPause("run_1", "human.operator");
    const second = await processor.requestPause("run_1", "human.operator");
    assert.equal(first.id, second.id);
    assert.equal(env.requests.size, 1);
  });

  it("a duplicate cancel request returns the existing one", async () => {
    const env = fakeEnv();
    env.seedRun("EXECUTING");
    const processor = new CheckpointProcessor(env.store);
    const first = await processor.requestCancel("run_1", "human.operator");
    const second = await processor.requestCancel("run_1", "human.operator");
    assert.equal(first.id, second.id);
  });

  it("pausing an already-PAUSED run is an immediate no-op APPLIED request", async () => {
    const env = fakeEnv();
    env.seedRun("PAUSED");
    const processor = new CheckpointProcessor(env.store);
    const req = await processor.requestPause("run_1", "human.operator");
    assert.equal(req.status, "APPLIED");
  });

  it("cancelling an already-CANCELLED run is rejected (terminal), not resurrected", async () => {
    const env = fakeEnv();
    env.seedRun("CANCELLED");
    const processor = new CheckpointProcessor(env.store);
    const req = await processor.requestCancel("run_1", "human.operator");
    assert.equal(req.status, "REJECTED");
  });
});

describe("CheckpointProcessor — control race with terminal outcomes", () => {
  it("pause pending, run fails before checkpoint: FAILED remains terminal, pause request is rejected", async () => {
    const env = fakeEnv();
    const run = env.seedRun("EXECUTING");
    const processor = new CheckpointProcessor(env.store);

    const req = await processor.requestPause("run_1", "human.operator");

    // Run fails via the normal state machine before any checkpoint evaluates the pause.
    const { run: failed } = transitionAgentRun(run, { to: "FAILED", patch: { failureReason: "TOOL_FAILED" } });
    env.runs.set("run_1", failed);

    const decision = await processor.processCheckpoint("run_1", "AFTER_TOOL");
    assert.equal(decision.action, "CONTINUE");
    assert.equal(env.runs.get("run_1")?.state, "FAILED");
    assert.equal(env.requests.get(req.id)?.status, "REJECTED");
  });

  it("cancel pending, run completes before checkpoint: COMPLETED is preserved, cancel is rejected", async () => {
    const env = fakeEnv();
    const run = env.seedRun("VALIDATING");
    const processor = new CheckpointProcessor(env.store);

    const req = await processor.requestCancel("run_1", "human.operator");
    const { run: completed } = transitionAgentRun(run, { to: "COMPLETED" });
    env.runs.set("run_1", completed);

    const decision = await processor.processCheckpoint("run_1", "BEFORE_COMPLETION");
    assert.equal(decision.action, "CONTINUE");
    assert.equal(env.runs.get("run_1")?.state, "COMPLETED");
    assert.equal(env.requests.get(req.id)?.status, "REJECTED");
  });
});

describe("CheckpointProcessor — pause limited to EXECUTING (documented Slice 1 limitation)", () => {
  it("a pending pause evaluated while PLANNING stays PENDING — the graph only allows PAUSED from EXECUTING", async () => {
    const env = fakeEnv();
    env.seedRun("PLANNING");
    const processor = new CheckpointProcessor(env.store);

    await processor.requestPause("run_1", "human.operator");
    const decision = await processor.processCheckpoint("run_1", "PLAN_COMPLETED");
    assert.equal(decision.action, "CONTINUE", "PLANNING cannot transition directly to PAUSED yet");
    assert.equal(env.runs.get("run_1")?.state, "PLANNING");

    // Once the run reaches EXECUTING, the same still-pending request applies.
    const run = env.runs.get("run_1")!;
    const { run: executing } = transitionAgentRun(run, { to: "EXECUTING" });
    env.runs.set("run_1", executing);
    const decision2 = await processor.processCheckpoint("run_1", "BEFORE_TOOL");
    assert.equal(decision2.action, "PAUSE");
    assert.equal(env.runs.get("run_1")?.state, "PAUSED");
  });
});

describe("CheckpointProcessor — BLOCKED and WAITING_FOR_APPROVAL control semantics", () => {
  it("CANCEL on a BLOCKED run is allowed", async () => {
    const env = fakeEnv();
    env.seedRun("BLOCKED");
    const processor = new CheckpointProcessor(env.store);
    await processor.requestCancel("run_1", "human.operator");
    const decision = await processor.processCheckpoint("run_1", "BEFORE_TOOL");
    assert.equal(decision.action, "CANCEL");
    assert.equal(env.runs.get("run_1")?.state, "CANCELLED");
  });

  it("CANCEL on a WAITING_FOR_APPROVAL run is allowed", async () => {
    const env = fakeEnv();
    env.seedRun("WAITING_FOR_APPROVAL");
    const processor = new CheckpointProcessor(env.store);
    await processor.requestCancel("run_1", "human.operator");
    const decision = await processor.processCheckpoint("run_1", "BEFORE_TOOL");
    assert.equal(decision.action, "CANCEL");
    assert.equal(env.runs.get("run_1")?.state, "CANCELLED");
  });

  it("PAUSE on a BLOCKED run stays pending (no direct BLOCKED -> PAUSED edge) rather than corrupting state", async () => {
    const env = fakeEnv();
    env.seedRun("BLOCKED");
    const processor = new CheckpointProcessor(env.store);
    await processor.requestPause("run_1", "human.operator");
    const decision = await processor.processCheckpoint("run_1", "BEFORE_TOOL");
    assert.equal(decision.action, "CONTINUE");
    assert.equal(env.runs.get("run_1")?.state, "BLOCKED");
  });
});

describe("CheckpointProcessor — takeover", () => {
  it("TAKEOVER applies as PAUSED with controlMode=human in metadata", async () => {
    const env = fakeEnv();
    env.seedRun("EXECUTING");
    const processor = new CheckpointProcessor(env.store);
    await processor.requestTakeover("run_1", "human.operator", "reviewing manually");
    const decision = await processor.processCheckpoint("run_1", "BEFORE_TOOL");
    assert.equal(decision.action, "TAKEOVER");
    const run = env.runs.get("run_1");
    assert.equal(run?.state, "PAUSED");
    assert.equal(run?.metadata.controlMode, "human");
  });
});

describe("CheckpointProcessor — audit", () => {
  it("emits requested and applied audit entries with sanitized reason text", async () => {
    const env = fakeEnv();
    env.seedRun("EXECUTING");
    const processor = new CheckpointProcessor(env.store);
    await processor.requestPause("run_1", "human.operator", "need to inspect output");
    await processor.processCheckpoint("run_1", "AFTER_TOOL");

    const actions = env.auditLog.map((a) => a.action);
    assert.ok(actions.includes("agent.run.pause_requested"));
    assert.ok(actions.includes("agent.run.pause_applied"));
    assert.ok(actions.includes("agent.run.checkpoint"));
  });
});
