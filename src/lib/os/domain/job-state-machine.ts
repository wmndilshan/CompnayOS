import { JOB_TERMINAL_STATES } from "./runtime-types.ts";
import type { BackgroundJob, BackgroundJobState } from "./runtime-types.ts";

/** BackgroundJob's own transition graph — deliberately separate from
 *  AgentRun's and ToolExecution's (Phase D Slice 8 §5). A job's lifecycle is
 *  about durable execution of one unit of work, not agent orchestration. */
const TRANSITIONS: Record<BackgroundJobState, readonly BackgroundJobState[]> = {
  QUEUED: ["CLAIMED", "CANCELLED"],
  CLAIMED: ["RUNNING", "QUEUED", "CANCELLED"], // QUEUED: a claim can be superseded by lease-expiry reclaim logic reverting state before RUNNING is reached
  RUNNING: ["SUCCEEDED", "RETRY_WAIT", "FAILED", "CANCELLED"],
  RETRY_WAIT: ["QUEUED", "CANCELLED"],
  FAILED: ["DEAD_LETTER"],
  SUCCEEDED: [],
  DEAD_LETTER: [],
  CANCELLED: [],
};

export class InvalidJobTransitionError extends Error {
  readonly code = "INVALID_JOB_TRANSITION" as const;
  readonly from: BackgroundJobState;
  readonly to: BackgroundJobState;
  constructor(from: BackgroundJobState, to: BackgroundJobState) {
    super(`BackgroundJob cannot transition from ${from} to ${to}`);
    this.name = "InvalidJobTransitionError";
    this.from = from;
    this.to = to;
  }
}

export class JobTerminalError extends Error {
  readonly code = "JOB_TERMINAL" as const;
  readonly state: BackgroundJobState;
  constructor(state: BackgroundJobState) {
    super(`BackgroundJob is already terminal (${state})`);
    this.name = "JobTerminalError";
    this.state = state;
  }
}

export function canTransitionJob(from: BackgroundJobState, to: BackgroundJobState): boolean {
  return TRANSITIONS[from].includes(to);
}

export function isJobTerminal(state: BackgroundJobState): boolean {
  return JOB_TERMINAL_STATES.has(state);
}

export interface JobTransitionInput {
  to: BackgroundJobState;
  patch?: Partial<
    Pick<
      BackgroundJob,
      | "leaseOwner"
      | "leaseExpiresAt"
      | "leaseToken"
      | "attempt"
      | "availableAt"
      | "startedAt"
      | "completedAt"
      | "lastErrorCode"
      | "lastErrorMessage"
      | "deadLetteredAt"
    >
  >;
}

function isoNow(): string {
  return new Date().toISOString();
}

export function transitionJob(job: BackgroundJob, input: JobTransitionInput, now: () => string = isoNow): BackgroundJob {
  if (isJobTerminal(job.state)) {
    throw new JobTerminalError(job.state);
  }
  if (!canTransitionJob(job.state, input.to)) {
    throw new InvalidJobTransitionError(job.state, input.to);
  }
  return { ...job, state: input.to, updatedAt: now(), ...input.patch };
}

export function createBackgroundJob(input: {
  id: string;
  type: string;
  payload: BackgroundJob["payload"];
  ownerType?: string | null;
  ownerId?: string | null;
  agentRunId?: string | null;
  workflowRunId?: string | null;
  taskId?: string | null;
  priority?: BackgroundJob["priority"];
  maxAttempts?: number;
  availableAt?: string;
  idempotencyKey?: string | null;
  now?: () => string;
}): BackgroundJob {
  const at = (input.now ?? isoNow)();
  return {
    id: input.id,
    type: input.type,
    state: "QUEUED",
    payload: input.payload,
    ownerType: input.ownerType ?? null,
    ownerId: input.ownerId ?? null,
    agentRunId: input.agentRunId ?? null,
    workflowRunId: input.workflowRunId ?? null,
    taskId: input.taskId ?? null,
    priority: input.priority ?? "NORMAL",
    attempt: 0,
    maxAttempts: input.maxAttempts ?? 5,
    availableAt: input.availableAt ?? at,
    leaseOwner: null,
    leaseExpiresAt: null,
    leaseToken: 0,
    startedAt: null,
    completedAt: null,
    lastErrorCode: null,
    lastErrorMessage: null,
    idempotencyKey: input.idempotencyKey ?? null,
    createdAt: at,
    updatedAt: at,
    deadLetteredAt: null,
  };
}
