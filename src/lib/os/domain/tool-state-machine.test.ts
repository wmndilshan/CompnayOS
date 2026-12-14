import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  canTransitionTool,
  createToolExecution,
  denyToolExecution,
  failToolExecution,
  isToolExecutionTerminal,
  InvalidToolTransitionError,
  ToolExecutionTerminalError,
  transitionToolExecution,
} from "./tool-state-machine.ts";
import type { ToolExecutionState } from "./runtime-types.ts";

let tick = 0;
const clock = () => `t${++tick}`;
function freshExec() {
  tick = 0;
  return createToolExecution({ id: "texec_1", runId: "run_1", agentId: "agent_backend", toolId: "git.diff", risk: "low", rawInput: {}, now: clock });
}

describe("ToolExecution state machine — valid transitions", () => {
  const VALID: [ToolExecutionState, ToolExecutionState][] = [
    ["REQUESTED", "VALIDATING"],
    ["VALIDATING", "AUTHORIZING"],
    ["AUTHORIZING", "AUTHORIZED"],
    ["AUTHORIZING", "DENIED"],
    ["AUTHORIZING", "WAITING_FOR_APPROVAL"],
    ["WAITING_FOR_APPROVAL", "AUTHORIZED"],
    ["WAITING_FOR_APPROVAL", "DENIED"],
    ["AUTHORIZED", "RUNNING"],
    ["RUNNING", "SUCCEEDED"],
    ["RUNNING", "FAILED"],
  ];
  for (const [from, to] of VALID) {
    it(`${from} → ${to} is allowed`, () => assert.equal(canTransitionTool(from, to), true));
  }
});

describe("ToolExecution state machine — invalid transitions", () => {
  const INVALID: [ToolExecutionState, ToolExecutionState][] = [
    ["REQUESTED", "SUCCEEDED"],
    ["DENIED", "RUNNING"],
    ["FAILED", "AUTHORIZED"],
    ["SUCCEEDED", "RUNNING"],
    ["REQUESTED", "AUTHORIZED"],
    ["VALIDATING", "RUNNING"],
  ];
  for (const [from, to] of INVALID) {
    it(`${from} → ${to} is rejected`, () => assert.equal(canTransitionTool(from, to), false));
  }

  it("transitionToolExecution throws InvalidToolTransitionError", () => {
    const exec = freshExec();
    assert.throws(() => transitionToolExecution(exec, { to: "SUCCEEDED" }), InvalidToolTransitionError);
  });

  it("transitionToolExecution throws ToolExecutionTerminalError once terminal", () => {
    let exec = freshExec();
    exec = transitionToolExecution(exec, { to: "VALIDATING" });
    exec = transitionToolExecution(exec, { to: "AUTHORIZING" });
    exec = denyToolExecution(exec, "TOOL_NOT_ALLOWED", "not on role list");
    assert.equal(isToolExecutionTerminal(exec.state), true);
    assert.throws(() => transitionToolExecution(exec, { to: "AUTHORIZED" }), ToolExecutionTerminalError);
  });
});

describe("ToolExecution state machine — happy path and failure helpers", () => {
  it("drives REQUESTED → ... → SUCCEEDED with a result patch", () => {
    let exec = freshExec();
    exec = transitionToolExecution(exec, { to: "VALIDATING" });
    exec = transitionToolExecution(exec, { to: "AUTHORIZING" });
    exec = transitionToolExecution(exec, { to: "AUTHORIZED" });
    exec = transitionToolExecution(exec, { to: "RUNNING" });
    exec = transitionToolExecution(exec, {
      to: "SUCCEEDED",
      patch: { result: { status: "succeeded", output: "diff text", startedAt: "t1", completedAt: "t2" } },
    });
    assert.equal(exec.state, "SUCCEEDED");
    assert.equal(exec.result?.status, "succeeded");
  });

  it("failToolExecution sets a typed code and sanitized message, never a stack trace", () => {
    let exec = freshExec();
    exec = transitionToolExecution(exec, { to: "VALIDATING" });
    exec = transitionToolExecution(exec, { to: "AUTHORIZING" });
    exec = transitionToolExecution(exec, { to: "AUTHORIZED" });
    exec = transitionToolExecution(exec, { to: "RUNNING" });
    exec = failToolExecution(exec, "TOOL_EXECUTION_FAILED", "git diff timed out");
    assert.equal(exec.state, "FAILED");
    assert.equal(exec.failureCode, "TOOL_EXECUTION_FAILED");
    assert.equal(exec.failureMessage, "git diff timed out");
  });

  it("denyToolExecution short-circuits at AUTHORIZING with a typed denial code", () => {
    let exec = freshExec();
    exec = transitionToolExecution(exec, { to: "VALIDATING" });
    exec = transitionToolExecution(exec, { to: "AUTHORIZING" });
    exec = denyToolExecution(exec, "PATH_NOT_ALLOWED", ".env is outside the qa boundary.");
    assert.equal(exec.state, "DENIED");
    assert.equal(exec.failureCode, "PATH_NOT_ALLOWED");
  });
});
