import type { AgentRun, RuntimeMessage, ToolExecution } from "../domain/runtime-types.ts";
import type { ModelAttempt, ModelMessage, ModelToolCall } from "../ports/agent-model.ts";

/** What an autonomous run may use. Every limit is checked before each model
 *  call, so a run can pass one by at most a single call. */
export interface RunLimits {
  modelCalls: number;
  toolCalls: number;
  tokens: number;
  costMicroUsd: number;
  activeMinutes: number;
}

export const DEFAULT_RUN_LIMITS: RunLimits = { modelCalls: 80, toolCalls: 250, tokens: 3_000_000, costMicroUsd: 750_000, activeMinutes: 45 };
export const DEFAULT_MISSION_LIMITS: RunLimits = { modelCalls: 400, toolCalls: 1_200, tokens: 12_000_000, costMicroUsd: 3_000_000, activeMinutes: 240 };

export interface Usage {
  modelCalls: number;
  toolCalls: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  costMicroUsd: number;
  activeMs: number;
}

/** The first limit that has been reached, in words, or null. */
export function limitReached(limits: RunLimits, usage: Usage): string | null {
  const checks: [string, number, number][] = [
    ["model calls", usage.modelCalls, limits.modelCalls],
    ["tool calls", usage.toolCalls, limits.toolCalls],
    ["tokens", usage.inputTokens + usage.outputTokens, limits.tokens],
    ["micro-dollars", usage.costMicroUsd, limits.costMicroUsd],
    ["active minutes", usage.activeMs / 60_000, limits.activeMinutes],
  ];
  const hit = checks.find(([, used, limit]) => used >= limit);
  return hit ? `${Math.round(hit[1])} of ${hit[2]} ${hit[0]} used` : null;
}

export interface PlanStep {
  step: string;
  status: "pending" | "in_progress" | "done" | "dropped";
}

/** Why the runtime, and not the model, calls the work finished. */
export interface Verification {
  state: "passed" | "nothing_changed" | "no_checks_configured";
  checks: { toolId: string; toolExecutionId: string }[];
  /** Why someone else had to approve exactly this patch, and who did. */
  review?: { reasons: string[]; reviewers: string[] };
}

export interface SessionResult {
  summary: string;
  verification: Verification;
  patchId: string | null;
}

export interface AgentSession {
  runId: string;
  companyId: string;
  missionRunId: string;
  /** `auto`: an agent with a team decides itself whether to give out work.
   *  `solo` and `team` are a person's decision. */
  strategy: "auto" | "solo" | "team";
  /** `task`, `review` or `coordinate`: part of choosing a model. */
  purpose: string;
  objective: string;
  acceptance: string;
  repositoryId: string | null;
  baseCommit: string | null;
  startedBy: string;
  /** Whose turn comes first when not everything fits: 0 normal, 1 urgent, 2 first. */
  priority: number;
  limits: RunLimits;
  missionLimits: RunLimits;
  plan: PlanStep[];
  compactedBefore: number;
  rejectedCompletions: number;
  waiting: boolean;
  /** Its messages and tool results were deleted after the time the operator set. */
  forgotten: boolean;
  result: SessionResult | null;
}

export interface StoredMessage extends Omit<ModelMessage, "opaque" | "role"> {
  seq: number;
  role: "user" | "assistant" | "tool";
  toolCalls?: ModelToolCall[];
  createdAt?: string;
}

export interface AgentSessionStore {
  insert(session: AgentSession): Promise<void>;
  load(runId: string): Promise<AgentSession | null>;
  save(runId: string, patch: Partial<Pick<AgentSession, "plan" | "compactedBefore" | "rejectedCompletions" | "waiting" | "result" | "limits" | "missionLimits" | "baseCommit">>): Promise<void>;
  messages(runId: string): Promise<StoredMessage[]>;
  /** Adds one message and returns its number. Null when `sourceMessageId` was added before. */
  append(runId: string, message: Omit<StoredMessage, "seq">, sourceMessageId?: string): Promise<number | null>;
  recordModelCall(session: AgentSession, attempt: ModelAttempt): Promise<void>;
  /** Sets aside what one model call may use of the mission's budget. False while
   *  the calls of colleagues could use up what is left. */
  holdBudget(runId: string, costMicroUsd: number, tokens: number): Promise<boolean>;
  releaseBudget(runId: string): Promise<void>;
  /** The budgeted parts of the mission that the run belongs to, its own first. */
  partBudgets(runId: string): Promise<{ title: string; budget: number; used: number }[]>;
  usage(runId: string): Promise<Usage>;
  missionUsage(missionRunId: string): Promise<Usage>;
  /** Messages handed over at a checkpoint and not yet part of the conversation. */
  undigestedMessages(run: AgentRun): Promise<(RuntimeMessage & { senderName: string; relation: "person" | "manager" | "colleague" })[]>;
  /** The run's tool calls, oldest first. */
  toolHistory(runId: string): Promise<ToolExecution[]>;
}
