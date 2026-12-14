import type { RiskLevel } from "./types.ts";
import { TOOL_EXECUTION_TERMINAL_STATES } from "./runtime-types.ts";
import type { ToolExecution, ToolExecutionState, ToolFailureCode } from "./runtime-types.ts";

/** ToolExecution's own transition graph — deliberately separate from AgentRun's.
 *  A ToolExecution is one attempt to run one tool; its lifecycle is much shorter
 *  and its terminal states (SUCCEEDED/DENIED/FAILED/CANCELLED) never resurrect. */
const TRANSITIONS: Record<ToolExecutionState, readonly ToolExecutionState[]> = {
  REQUESTED: ["VALIDATING", "FAILED", "CANCELLED"],
  VALIDATING: ["AUTHORIZING", "FAILED", "CANCELLED"],
  AUTHORIZING: ["AUTHORIZED", "DENIED", "WAITING_FOR_APPROVAL", "FAILED", "CANCELLED"],
  WAITING_FOR_APPROVAL: ["AUTHORIZED", "DENIED", "CANCELLED"],
  // AUTHORIZED -> FAILED covers a registry lookup miss (TOOL_NOT_FOUND) or the
  // pre-execute AgentRun re-check (Phase D §31) discovering the run went terminal
  // between authorization and the effectful call — a runtime condition, not a
  // policy re-evaluation, so it fails rather than denies.
  AUTHORIZED: ["RUNNING", "FAILED", "CANCELLED"],
  RUNNING: ["SUCCEEDED", "FAILED", "CANCELLED"],
  SUCCEEDED: [],
  DENIED: [],
  FAILED: [],
  CANCELLED: [],
};

export class InvalidToolTransitionError extends Error {
  readonly code = "INVALID_TOOL_TRANSITION" as const;
  readonly from: ToolExecutionState;
  readonly to: ToolExecutionState;
  constructor(from: ToolExecutionState, to: ToolExecutionState) {
    super(`ToolExecution cannot transition from ${from} to ${to}`);
    this.name = "InvalidToolTransitionError";
    this.from = from;
    this.to = to;
  }
}

export class ToolExecutionTerminalError extends Error {
  readonly code = "TOOL_EXECUTION_TERMINAL" as const;
  readonly state: ToolExecutionState;
  constructor(state: ToolExecutionState) {
    super(`ToolExecution is already terminal (${state})`);
    this.name = "ToolExecutionTerminalError";
    this.state = state;
  }
}

export function canTransitionTool(from: ToolExecutionState, to: ToolExecutionState): boolean {
  return TRANSITIONS[from].includes(to);
}

export function isToolExecutionTerminal(state: ToolExecutionState): boolean {
  return TOOL_EXECUTION_TERMINAL_STATES.has(state);
}

export interface ToolTransitionInput {
  to: ToolExecutionState;
  patch?: Partial<Pick<ToolExecution, "approvalId" | "result" | "failureCode" | "failureMessage">>;
}

function isoNow(): string {
  return new Date().toISOString();
}

export function transitionToolExecution(exec: ToolExecution, input: ToolTransitionInput, now: () => string = isoNow): ToolExecution {
  if (isToolExecutionTerminal(exec.state)) {
    throw new ToolExecutionTerminalError(exec.state);
  }
  if (!canTransitionTool(exec.state, input.to)) {
    throw new InvalidToolTransitionError(exec.state, input.to);
  }
  return { ...exec, state: input.to, updatedAt: now(), ...input.patch };
}

export function createToolExecution(input: {
  id: string;
  runId: string;
  agentId: string;
  toolId: string;
  path?: string | null;
  risk: RiskLevel;
  rawInput: Record<string, unknown>;
  now?: () => string;
}): ToolExecution {
  const at = (input.now ?? isoNow)();
  return {
    id: input.id,
    runId: input.runId,
    agentId: input.agentId,
    toolId: input.toolId,
    path: input.path ?? null,
    risk: input.risk,
    state: "REQUESTED",
    input: input.rawInput as ToolExecution["input"],
    approvalId: null,
    result: null,
    failureCode: null,
    failureMessage: null,
    createdAt: at,
    updatedAt: at,
  };
}

export function denyToolExecution(exec: ToolExecution, code: ToolFailureCode, message: string, now?: () => string): ToolExecution {
  return transitionToolExecution(exec, { to: "DENIED", patch: { failureCode: code, failureMessage: message } }, now);
}

export function failToolExecution(exec: ToolExecution, code: ToolFailureCode, message: string, now?: () => string): ToolExecution {
  return transitionToolExecution(exec, { to: "FAILED", patch: { failureCode: code, failureMessage: message } }, now);
}
