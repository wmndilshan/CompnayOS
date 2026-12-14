import { InvalidTransitionError, TERMINAL_STATES, TerminalRunError, type AgentRun, type AgentRunState } from "./runtime-types.ts";

/** The one authoritative transition graph. Nothing outside transitionAgentRun() may
 *  set AgentRun.state directly — search the codebase for `.state =` on an AgentRun
 *  before adding a new call site; route it through here instead. */
const TRANSITIONS: Record<AgentRunState, readonly AgentRunState[]> = {
  CREATED: ["QUEUED", "CANCELLED"],
  QUEUED: ["PREPARING", "CANCELLED"],
  PREPARING: ["RESOLVING_CONTEXT", "BLOCKED", "FAILED", "CANCELLED"],
  RESOLVING_CONTEXT: ["PLANNING", "BLOCKED", "FAILED", "CANCELLED"],
  PLANNING: ["EXECUTING", "WAITING_FOR_APPROVAL", "BLOCKED", "FAILED", "CANCELLED"],
  EXECUTING: ["VALIDATING", "WAITING_FOR_APPROVAL", "BLOCKED", "PAUSED", "FAILED", "CANCELLED"],
  VALIDATING: ["COMPLETED", "EXECUTING", "WAITING_FOR_APPROVAL", "BLOCKED", "FAILED"],
  WAITING_FOR_APPROVAL: ["EXECUTING", "VALIDATING", "CANCELLED", "FAILED"],
  // BLOCKED can resume into whichever stage the blocking condition was discovered in.
  // BLOCKED -> BLOCKED is legal (Phase D Slice 5 §27): re-resolving skills when
  // some but not all open conflicts have cleared updates blockedDetail/
  // blockingConflictIds without actually changing state.
  BLOCKED: ["PREPARING", "RESOLVING_CONTEXT", "PLANNING", "EXECUTING", "CANCELLED", "BLOCKED"],
  PAUSED: ["EXECUTING", "CANCELLED"],
  COMPLETED: [],
  FAILED: [],
  CANCELLED: [],
};

export function canTransition(from: AgentRunState, to: AgentRunState): boolean {
  return TRANSITIONS[from].includes(to);
}

export function isTerminal(state: AgentRunState): boolean {
  return TERMINAL_STATES.has(state);
}

export interface TransitionInput {
  to: AgentRunState;
  reason?: string;
  actor?: string;
  step?: AgentRun["step"];
  patch?: Partial<
    Pick<
      AgentRun,
      | "blockedReason"
      | "blockedDetail"
      | "waitingApprovalId"
      | "failureReason"
      | "failureDetail"
      | "planSummary"
      | "currentAction"
      | "metadata"
      | "skillContextFingerprint"
      | "resolvedSkillIds"
      | "blockingConflictIds"
    >
  >;
}

export interface TransitionResult {
  run: AgentRun;
  event: {
    type: "agent.run.state_changed";
    runId: string;
    agentId: string;
    fromState: AgentRunState;
    toState: AgentRunState;
    reason: string | null;
    actor: string | null;
    at: string;
  };
}

/** The only function allowed to change AgentRun.state. Validates the transition,
 *  stamps timestamps, and returns the structured event for the caller to persist/audit —
 *  this module has no DB dependency so it stays unit-testable without one. */
export function transitionAgentRun(run: AgentRun, input: TransitionInput, now: () => string = isoNow): TransitionResult {
  if (isTerminal(run.state)) {
    throw new TerminalRunError(run.state);
  }
  if (!canTransition(run.state, input.to)) {
    throw new InvalidTransitionError(run.state, input.to);
  }

  const at = now();
  const next: AgentRun = {
    ...run,
    state: input.to,
    step: input.step !== undefined ? input.step : input.to === "EXECUTING" ? run.step : null,
    updatedAt: at,
    ...input.patch,
  };

  if (input.to === "QUEUED" && !next.queuedAt) next.queuedAt = at;
  if (input.to === "EXECUTING" && !next.startedAt) next.startedAt = at;
  if (isTerminal(input.to)) next.completedAt = at;

  // Leaving these states clears the condition that put the run there, unless the
  // caller explicitly re-set it via patch (e.g. re-blocking for a different reason).
  if (run.state === "BLOCKED" && input.to !== "BLOCKED" && input.patch?.blockedReason === undefined) {
    next.blockedReason = null;
    next.blockedDetail = null;
  }
  if (run.state === "WAITING_FOR_APPROVAL" && input.to !== "WAITING_FOR_APPROVAL" && input.patch?.waitingApprovalId === undefined) {
    next.waitingApprovalId = null;
  }

  return {
    run: next,
    event: {
      type: "agent.run.state_changed",
      runId: run.id,
      agentId: run.agentId,
      fromState: run.state,
      toState: input.to,
      reason: input.reason ?? null,
      actor: input.actor ?? null,
      at,
    },
  };
}

/** Update the fine-grained activity within EXECUTING without a state transition —
 *  EXECUTING → EXECUTING is not a legal edge in TRANSITIONS (it isn't a state change),
 *  so moving from step READING to step RUNNING_TOOL goes through here instead. */
export function setAgentRunStep(
  run: AgentRun,
  step: AgentRun["step"],
  patch?: Partial<Pick<AgentRun, "currentAction">>,
  now: () => string = isoNow,
): AgentRun {
  if (run.state !== "EXECUTING") {
    throw new Error(`Cannot set an execution step while AgentRun is ${run.state}, not EXECUTING`);
  }
  return { ...run, step, updatedAt: now(), ...patch };
}

function isoNow(): string {
  return new Date().toISOString();
}

export function createAgentRun(input: {
  id: string;
  agentId: string;
  taskId?: string | null;
  workflowRunId?: string | null;
  workflowNodeId?: string | null;
  parentRunId?: string | null;
  attempt?: number;
  now?: () => string;
}): AgentRun {
  const at = (input.now ?? isoNow)();
  return {
    id: input.id,
    agentId: input.agentId,
    taskId: input.taskId ?? null,
    workflowRunId: input.workflowRunId ?? null,
    workflowNodeId: input.workflowNodeId ?? null,
    parentRunId: input.parentRunId ?? null,
    state: "CREATED",
    step: null,
    attempt: input.attempt ?? 1,
    blockedReason: null,
    blockedDetail: null,
    waitingApprovalId: null,
    failureReason: null,
    failureDetail: null,
    createdAt: at,
    queuedAt: null,
    startedAt: null,
    completedAt: null,
    updatedAt: at,
    planSummary: null,
    currentAction: "Created",
    skillContextFingerprint: null,
    resolvedSkillIds: [],
    blockingConflictIds: [],
    metadata: {},
  };
}
