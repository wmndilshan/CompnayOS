import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { canTransition, createAgentRun, isTerminal, setAgentRunStep, transitionAgentRun } from "./state-machine.ts";
import { InvalidTransitionError, TerminalRunError, type AgentRunState } from "./runtime-types.ts";

let tick = 0;
const clock = () => `t${++tick}`;

function freshRun() {
  tick = 0;
  return createAgentRun({ id: "run_1", agentId: "agent_backend", taskId: "task_1", now: clock });
}

describe("AgentRun state machine — valid transition families", () => {
  const VALID: [AgentRunState, AgentRunState][] = [
    ["CREATED", "QUEUED"],
    ["CREATED", "CANCELLED"],
    ["QUEUED", "PREPARING"],
    ["QUEUED", "CANCELLED"],
    ["PREPARING", "RESOLVING_CONTEXT"],
    ["PREPARING", "BLOCKED"],
    ["PREPARING", "FAILED"],
    ["RESOLVING_CONTEXT", "PLANNING"],
    ["RESOLVING_CONTEXT", "BLOCKED"],
    ["PLANNING", "EXECUTING"],
    ["PLANNING", "WAITING_FOR_APPROVAL"],
    ["EXECUTING", "VALIDATING"],
    ["EXECUTING", "PAUSED"],
    ["EXECUTING", "WAITING_FOR_APPROVAL"],
    ["EXECUTING", "BLOCKED"],
    ["VALIDATING", "COMPLETED"],
    ["VALIDATING", "EXECUTING"],
    ["WAITING_FOR_APPROVAL", "EXECUTING"],
    ["WAITING_FOR_APPROVAL", "VALIDATING"],
    ["WAITING_FOR_APPROVAL", "CANCELLED"],
    ["BLOCKED", "PREPARING"],
    ["BLOCKED", "EXECUTING"],
    ["PAUSED", "EXECUTING"],
    ["PAUSED", "CANCELLED"],
  ];
  for (const [from, to] of VALID) {
    it(`${from} → ${to} is allowed`, () => {
      assert.equal(canTransition(from, to), true);
    });
  }
});

describe("AgentRun state machine — invalid transitions are rejected", () => {
  const INVALID: [AgentRunState, AgentRunState][] = [
    ["CREATED", "COMPLETED"],
    ["CREATED", "EXECUTING"],
    ["COMPLETED", "EXECUTING"],
    ["COMPLETED", "QUEUED"],
    ["CANCELLED", "PLANNING"],
    ["FAILED", "EXECUTING"],
    ["FAILED", "QUEUED"],
    ["QUEUED", "EXECUTING"],
    ["PLANNING", "COMPLETED"],
  ];
  for (const [from, to] of INVALID) {
    it(`${from} → ${to} is rejected`, () => {
      assert.equal(canTransition(from, to), false);
    });
  }

  it("transitionAgentRun throws InvalidTransitionError for an illegal jump", () => {
    const run = freshRun();
    assert.throws(() => transitionAgentRun(run, { to: "COMPLETED" }), InvalidTransitionError);
  });

  it("transitionAgentRun throws TerminalRunError once a run is terminal, even for a nominally listed edge", () => {
    let run = freshRun();
    run = transitionAgentRun(run, { to: "QUEUED" }).run;
    run = transitionAgentRun(run, { to: "CANCELLED" }).run;
    assert.throws(() => transitionAgentRun(run, { to: "PREPARING" }), TerminalRunError);
  });
});

describe("AgentRun state machine — timestamps and step", () => {
  it("stamps queuedAt only once, on first entry to QUEUED", () => {
    let run = freshRun();
    const r1 = transitionAgentRun(run, { to: "QUEUED" });
    assert.ok(r1.run.queuedAt);
    const firstQueuedAt = r1.run.queuedAt;
    // Can't re-enter QUEUED from QUEUED in this graph, but verify the guard logic
    // directly: queuedAt must not be clobbered by a later, unrelated transition.
    run = r1.run;
    run = transitionAgentRun(run, { to: "PREPARING" }).run;
    assert.equal(run.queuedAt, firstQueuedAt);
  });

  it("stamps startedAt on first entry to EXECUTING and completedAt on terminal states", () => {
    let run = freshRun();
    run = transitionAgentRun(run, { to: "QUEUED" }).run;
    run = transitionAgentRun(run, { to: "PREPARING" }).run;
    run = transitionAgentRun(run, { to: "RESOLVING_CONTEXT" }).run;
    run = transitionAgentRun(run, { to: "PLANNING" }).run;
    assert.equal(run.startedAt, null);
    run = transitionAgentRun(run, { to: "EXECUTING" }).run;
    assert.ok(run.startedAt);
    assert.equal(run.completedAt, null);
    run = transitionAgentRun(run, { to: "VALIDATING" }).run;
    run = transitionAgentRun(run, { to: "COMPLETED" }).run;
    assert.ok(run.completedAt);
    assert.equal(isTerminal(run.state), true);
  });

  it("clears blockedReason automatically when leaving BLOCKED without re-specifying it", () => {
    let run = freshRun();
    run = transitionAgentRun(run, { to: "QUEUED" }).run;
    run = transitionAgentRun(run, { to: "PREPARING" }).run;
    run = transitionAgentRun(run, {
      to: "BLOCKED",
      patch: { blockedReason: "SKILL_CONFLICT", blockedDetail: "hexagonal vs TypeORM" },
    }).run;
    assert.equal(run.blockedReason, "SKILL_CONFLICT");
    run = transitionAgentRun(run, { to: "PREPARING" }).run;
    assert.equal(run.blockedReason, null);
    assert.equal(run.blockedDetail, null);
  });

  it("clears waitingApprovalId automatically when leaving WAITING_FOR_APPROVAL", () => {
    let run = freshRun();
    run = transitionAgentRun(run, { to: "QUEUED" }).run;
    run = transitionAgentRun(run, { to: "PREPARING" }).run;
    run = transitionAgentRun(run, { to: "RESOLVING_CONTEXT" }).run;
    run = transitionAgentRun(run, { to: "PLANNING" }).run;
    run = transitionAgentRun(run, { to: "WAITING_FOR_APPROVAL", patch: { waitingApprovalId: "appr_1" } }).run;
    assert.equal(run.waitingApprovalId, "appr_1");
    run = transitionAgentRun(run, { to: "EXECUTING" }).run;
    assert.equal(run.waitingApprovalId, null);
  });

  it("sets step on entry to EXECUTING, updates it in place via setAgentRunStep, and clears it leaving EXECUTING", () => {
    let run = freshRun();
    run = transitionAgentRun(run, { to: "QUEUED" }).run;
    run = transitionAgentRun(run, { to: "PREPARING" }).run;
    run = transitionAgentRun(run, { to: "RESOLVING_CONTEXT" }).run;
    run = transitionAgentRun(run, { to: "PLANNING" }).run;
    run = transitionAgentRun(run, { to: "EXECUTING", step: "READING" }).run;
    assert.equal(run.step, "READING");
    run = setAgentRunStep(run, "RUNNING_TOOL");
    assert.equal(run.step, "RUNNING_TOOL");
    run = transitionAgentRun(run, { to: "VALIDATING" }).run;
    assert.equal(run.step, null);
  });

  it("setAgentRunStep refuses to run outside EXECUTING", () => {
    const run = freshRun();
    assert.throws(() => setAgentRunStep(run, "READING"));
  });
});

describe("AgentRun state machine — events", () => {
  it("emits a structured agent.run.state_changed event on every transition", () => {
    const run = freshRun();
    const { event } = transitionAgentRun(run, { to: "QUEUED", reason: "task assigned", actor: "human.operator" });
    assert.equal(event.type, "agent.run.state_changed");
    assert.equal(event.fromState, "CREATED");
    assert.equal(event.toState, "QUEUED");
    assert.equal(event.reason, "task assigned");
    assert.equal(event.actor, "human.operator");
    assert.equal(event.runId, run.id);
    assert.equal(event.agentId, run.agentId);
  });
});
