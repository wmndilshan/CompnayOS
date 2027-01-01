import type { Json, RiskLevel } from "./types.ts";
import type { SkillPackage, SkillRule } from "./skills.ts";

/** AgentRun domain types. An Agent is the long-lived company actor (Backend Agent);
 *  an AgentRun is one concrete execution of that agent against a task/objective
 *  (Backend Agent, run #482, task "Refactor payment service"). Agent.status must not
 *  keep being the only source of execution truth — AgentRun.state is. */

export const AGENT_RUN_STATES = [
  "CREATED",
  "QUEUED",
  "PREPARING",
  "RESOLVING_CONTEXT",
  "PLANNING",
  "EXECUTING",
  "VALIDATING",
  "WAITING_FOR_APPROVAL",
  "BLOCKED",
  "PAUSED",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
] as const;
export type AgentRunState = (typeof AGENT_RUN_STATES)[number];

export const TERMINAL_STATES: ReadonlySet<AgentRunState> = new Set(["COMPLETED", "FAILED", "CANCELLED"]);

/** Fine-grained activity within EXECUTING. Kept separate from AgentRunState so the
 *  top-level state enum stays small (state machine below only validates AgentRunState). */
export const AGENT_RUN_STEPS = [
  "READING",
  "EDITING",
  "RUNNING_TOOL",
  "TESTING",
  "REVIEWING",
  "MESSAGING",
  "DELEGATING",
] as const;
export type AgentRunStep = (typeof AGENT_RUN_STEPS)[number];

/** Typed, non-leaking failure reasons. Detailed diagnostics may be logged internally,
 *  never surfaced as raw stack traces in runtime state. */
export const FAILURE_REASONS = [
  "TOOL_FAILED",
  "PERMISSION_DENIED",
  "SKILL_CONFLICT",
  "APPROVAL_REJECTED",
  "CONTEXT_RESOLUTION_FAILED",
  "VALIDATION_FAILED",
  "CANCELLED_BY_USER",
  "WORKSPACE_CONFLICT",
  "BUDGET_EXHAUSTED",
  "NO_PROGRESS",
  "NEEDS_HUMAN",
  "MODEL_UNAVAILABLE",
] as const;
export type FailureReason = (typeof FAILURE_REASONS)[number];

/** Reasons an AgentRun can be in BLOCKED. Distinct from FailureReason: blocked is not
 *  terminal and is expected to resolve back into a running state. */
export type BlockedReason = "SKILL_CONFLICT" | "WORKSPACE_CONFLICT" | "CONTEXT_RESOLUTION_FAILED" | "BUDGET_EXHAUSTED" | "NO_PROGRESS" | "NEEDS_HUMAN" | "MODEL_UNAVAILABLE";

export interface AgentRun {
  id: string;
  agentId: string;
  taskId: string | null;
  workflowRunId: string | null;
  workflowNodeId: string | null;
  parentRunId: string | null;

  state: AgentRunState;
  step: AgentRunStep | null;

  attempt: number;

  blockedReason: BlockedReason | null;
  blockedDetail: string | null;

  waitingApprovalId: string | null;

  failureReason: FailureReason | null;
  failureDetail: string | null;

  createdAt: string;
  queuedAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;

  /** Operational summary only — never hidden chain-of-thought. */
  planSummary: string | null;
  currentAction: string;

  /** Skill/policy runtime fields (Phase D Slice 5). Typed rather than buried in
   *  metadata because they are queried directly (which run did this policy set
   *  govern, which conflicts are still blocking it) — see §45. All three are
   *  null/empty until RESOLVING_CONTEXT runs skill resolution at least once. */
  skillContextFingerprint: string | null;
  resolvedSkillIds: string[];
  blockingConflictIds: string[];

  metadata: Record<string, Json>;
}

export interface AgentRunEvent {
  id: string;
  runId: string;
  agentId: string;
  type: string;
  fromState: AgentRunState | null;
  toState: AgentRunState | null;
  reason: string | null;
  actor: string | null;
  createdAt: string;
}

export class InvalidTransitionError extends Error {
  readonly code = "INVALID_TRANSITION" as const;
  readonly from: AgentRunState;
  readonly to: AgentRunState;
  constructor(from: AgentRunState, to: AgentRunState) {
    super(`AgentRun cannot transition from ${from} to ${to}`);
    this.name = "InvalidTransitionError";
    this.from = from;
    this.to = to;
  }
}

export class TerminalRunError extends Error {
  readonly code = "RUN_TERMINAL" as const;
  readonly state: AgentRunState;
  constructor(state: AgentRunState) {
    super(`AgentRun is already terminal (${state}); create a new run/attempt instead`);
    this.name = "TerminalRunError";
    this.state = state;
  }
}

export interface ToolExecutionResult {
  status: "succeeded" | "failed";
  output?: unknown;
  error?: { code: string; message: string };
  artifacts?: string[];
  evidence?: unknown;
  startedAt: string;
  completedAt: string;
}

export const TOOL_EXECUTION_STATES = [
  "REQUESTED",
  "VALIDATING",
  "AUTHORIZING",
  "AUTHORIZED",
  "WAITING_FOR_APPROVAL",
  "RUNNING",
  "SUCCEEDED",
  "DENIED",
  "FAILED",
  "CANCELLED",
] as const;
export type ToolExecutionState = (typeof TOOL_EXECUTION_STATES)[number];

/** Typed, non-leaking failure/denial codes. The message is a sanitized, operator-facing
 *  summary — never a raw stack trace. */
export const TOOL_FAILURE_CODES = [
  "INVALID_TOOL_INPUT",
  "TOOL_NOT_FOUND",
  "TOOL_NOT_ALLOWED",
  "PATH_NOT_ALLOWED",
  "PERMISSION_DENIED",
  "APPROVAL_REJECTED",
  "RUN_NOT_EXECUTABLE",
  "TOOL_EXECUTION_FAILED",
  "TOOL_CANCELLED",
] as const;
export type ToolFailureCode = (typeof TOOL_FAILURE_CODES)[number];

export const TOOL_EXECUTION_TERMINAL_STATES: ReadonlySet<ToolExecutionState> = new Set(["SUCCEEDED", "DENIED", "FAILED", "CANCELLED"]);

export interface ToolExecution {
  id: string;
  runId: string;
  agentId: string;
  toolId: string;
  /** Path argument for path-aware tools (file.edit, git.*, security.scan). Null for
   *  tools that don't operate on a single path. */
  path: string | null;
  risk: RiskLevel;
  state: ToolExecutionState;
  input: Record<string, Json>;
  approvalId: string | null;
  result: ToolExecutionResult | null;
  failureCode: ToolFailureCode | null;
  failureMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export type MessagePriority = "low" | "normal" | "high" | "urgent";

/** Minimal identity the permission gateway needs to evaluate a tool request — not
 *  the full AgentRecord (budget, provider, heartbeat, etc. are irrelevant here). */
export interface AgentIdentity {
  id: string;
  role: string;
  tools: string[];
}

export interface AuditPort {
  audit(actor: string, action: string, resourceType: string, resourceId: string, summary: string): Promise<void>;
}

/** RuntimeStorePort. The real adapter (runtime/store.ts) reads/writes PGLite/Neon;
 *  a fake in-memory implementation backs unit tests without a database — see
 *  runtime/runtime.test.ts. Keeps AgentRuntime's orchestration logic DB-free. */
export interface RuntimeStorePort extends AuditPort {
  insertAgentRun(run: AgentRun): Promise<void>;
  saveAgentRun(run: AgentRun): Promise<void>;
  loadAgentRun(id: string): Promise<AgentRun | null>;
  insertAgentRunEvent(event: Omit<AgentRunEvent, "createdAt"> & { id: string }): Promise<void>;
}

/** ToolExecutionStorePort. Separate from RuntimeStorePort (cohesive, narrow
 *  interfaces per callsite rather than one broad repository) — see
 *  runtime/tool-execution.test.ts for the fake used in unit tests. */
export interface ToolExecutionStorePort extends AuditPort {
  loadAgentRun(id: string): Promise<AgentRun | null>;
  saveAgentRun(run: AgentRun): Promise<void>;
  /** Saves only the step and the current action, and only while EXECUTING. */
  saveAgentRunStep?(run: AgentRun): Promise<void>;
  loadAgentIdentity(agentId: string): Promise<AgentIdentity | null>;
  insertToolExecution(exec: ToolExecution): Promise<void>;
  saveToolExecution(exec: ToolExecution): Promise<void>;
  loadToolExecution(id: string): Promise<ToolExecution | null>;
  /** Added Phase D Slice 6: ToolExecutionRuntime now drives AgentRun through
   *  WAITING_FOR_APPROVAL and back via the real transitionAgentRun/event log,
   *  the same way AgentRuntime itself does — so the event stream stays
   *  complete regardless of which runtime module caused the transition. */
  insertAgentRunEvent(event: Omit<AgentRunEvent, "createdAt"> & { id: string }): Promise<void>;
  /** Added Phase D Slice 6: AgentIdentity has no companyId (it's a minimal,
   *  tool-permission-specific shape, Phase D Slice 2 §intentional-minimalism) —
   *  an ApprovalRequest needs one, so this is a narrow, single-purpose lookup
   *  rather than widening AgentIdentity for one caller's sake. */
  loadAgentCompanyId(agentId: string): Promise<string | null>;
}

/** ToolRegistryPort. The adapter behind this can be a TypeScript function today,
 *  a Rust process, an MCP server, or a remote worker tomorrow — none of that
 *  changes ToolExecutionRuntime, the permission gateway, or audit (Phase D §26-28). */
export interface RuntimeToolContext {
  runId: string;
  agentId: string;
  taskId: string | null;
  /** The ToolExecution this call belongs to (Phase D Slice 16 §29).
   *
   *  Load-bearing for any adapter that reaches a real, effectful runtime: it is
   *  the stable LOGICAL job identity that `deriveExecutionId` turns into an
   *  executionId, so every transport retry of one tool call replays the same
   *  durable record instead of running a second process. Optional only so that
   *  adapters and tests predating Slice 16 keep compiling unchanged; the
   *  developer-tool adapter requires it and fails closed without it. */
  toolExecutionId?: string;
  /** Why this agent may not use the tool on a path, or null when it may. For a
   *  tool whose paths are inside its input or found while it runs. */
  authorizePath?: (path: string) => string | null;
  /** Hears what a tool that runs a program reports before it is done. */
  onEvent?: (event: ToolEvent) => void;
}

/** Shaped by `application/diagnostics.ts`; text is already redacted. */
export interface ToolEvent {
  /** Enough to cancel the tool from inside the listener. */
  toolExecutionId: string;
  type: "line" | "diagnostic" | "tests" | "dropped";
  [detail: string]: unknown;
}

export interface RuntimeToolResult {
  status: "succeeded" | "failed";
  output?: unknown;
  error?: { code: string; message: string };
  artifacts?: string[];
  evidence?: unknown;
}

export interface RuntimeToolAdapter {
  execute(context: RuntimeToolContext, input: Record<string, Json>): Promise<RuntimeToolResult>;
  /** Optional cooperative cancellation. Not implemented by most adapters today —
   *  no current tool runs a real subprocess (Phase D Slice 3 §17), so there is
   *  nothing to SIGTERM/SIGKILL yet. When a Rust/sandbox adapter does run a real
   *  process later, it can implement this without ToolExecutionRuntime changing. */
  cancel?(executionId: string): Promise<void>;
}

export interface ToolRegistryPort {
  /** Null if the tool has no registered runtime adapter yet — that is not the same
   *  as TOOL_NOT_FOUND (the catalog may still know the tool by id/risk/role for
   *  display purposes without it being executable through this runtime yet). */
  getAdapter(toolId: string): RuntimeToolAdapter | null;
}

/* ---------------------------------------------------------------------------
 * Safe checkpoints + runtime control requests (Phase D Slice 3).
 *
 * A checkpoint is a point in the AgentRun lifecycle where it is safe to react
 * to a pending pause/cancel/takeover — never mid-atomic-operation. Requests are
 * persisted separately from AgentRun.state so "a human asked to pause" and
 * "the run has actually paused" are distinguishable, queryable, and race-safe.
 * ------------------------------------------------------------------------- */

export const RUNTIME_CHECKPOINT_KINDS = [
  "CONTEXT_RESOLVED",
  "PLAN_COMPLETED",
  "BEFORE_TOOL",
  "AFTER_TOOL",
  "PATCH_PREPARED",
  "TESTS_COMPLETED",
  "BEFORE_VALIDATION",
  "VALIDATION_COMPLETED",
  "BEFORE_COMPLETION",
] as const;
export type RuntimeCheckpointKind = (typeof RUNTIME_CHECKPOINT_KINDS)[number];

export const CONTROL_REQUEST_TYPES = ["PAUSE", "CANCEL", "TAKEOVER"] as const;
export type ControlRequestType = (typeof CONTROL_REQUEST_TYPES)[number];

export type ControlRequestStatus = "PENDING" | "APPLIED" | "REJECTED" | "SUPERSEDED";

/** Deterministic priority: CANCEL always wins over TAKEOVER, which wins over
 *  PAUSE. Messages (Slice 4) are not part of this ranking. */
export const CONTROL_PRIORITY: Record<ControlRequestType, number> = { CANCEL: 3, TAKEOVER: 2, PAUSE: 1 };

export interface RuntimeControlRequest {
  id: string;
  runId: string;
  type: ControlRequestType;
  status: ControlRequestStatus;
  requestedBy: string;
  reason: string | null;
  requestedAt: string;
  appliedAt: string | null;
}

/** CONTINUE optionally carries messages the mailbox delivered at this checkpoint
 *  (Phase D Slice 4 §13) — deliberately NOT replaced with one giant unstructured
 *  result shape; PAUSE/CANCEL/TAKEOVER never carry messages (§13: if control is
 *  non-CONTINUE, ordinary messages are not delivered). */
export type CheckpointDecision =
  | { action: "CONTINUE"; deliveredMessages: RuntimeMessage[] }
  | { action: "PAUSE"; requestId: string }
  | { action: "CANCEL"; requestId: string }
  | { action: "TAKEOVER"; requestId: string };

/** ControlStorePort. Separate from RuntimeStorePort/ToolExecutionStorePort for the
 *  same reason those are separate from each other — cohesive, narrow interfaces
 *  per callsite (Phase D Slice 2 §42's rule, applied again here). */
export interface ControlStorePort extends AuditPort {
  loadAgentRun(id: string): Promise<AgentRun | null>;
  saveAgentRun(run: AgentRun): Promise<void>;
  insertAgentRunEvent(event: Omit<AgentRunEvent, "createdAt"> & { id: string }): Promise<void>;
  createControlRequest(request: RuntimeControlRequest): Promise<void>;
  saveControlRequest(request: RuntimeControlRequest): Promise<void>;
  loadPendingControlRequests(runId: string): Promise<RuntimeControlRequest[]>;
  loadControlRequest(id: string): Promise<RuntimeControlRequest | null>;
}

/* ---------------------------------------------------------------------------
 * Mailbox + message delivery (Phase D Slice 4).
 *
 * A RuntimeMessage is structured operational communication between a human or
 * agent and a recipient agent — never hidden chain-of-thought. It is a distinct
 * concept from the existing lib/os/store.ts `messages`/`message_threads` tables,
 * which remain the UI-facing shared thread log and are untouched by this slice
 * (Phase D Slice 4 §35/§58). The mailbox is new runtime infrastructure, exactly
 * like AgentRun/ToolExecution/checkpoints were in Slices 1–3.
 * ------------------------------------------------------------------------- */

export const RUNTIME_MESSAGE_TYPES = [
  "MESSAGE",
  "QUESTION",
  "REQUEST",
  "COMMAND",
  "DELEGATION",
  "STATUS",
  "RESULT",
  "WARNING",
  "INCIDENT",
  "APPROVAL_REQUEST",
  "CONFLICT",
  "DECISION",
] as const;
export type RuntimeMessageType = (typeof RUNTIME_MESSAGE_TYPES)[number];

export type RuntimeMessagePriority = "LOW" | "NORMAL" | "HIGH" | "URGENT";

export const MESSAGE_PRIORITY_RANK: Record<RuntimeMessagePriority, number> = { URGENT: 4, HIGH: 3, NORMAL: 2, LOW: 1 };

export const MESSAGE_DELIVERY_STATES = ["QUEUED", "DELIVERED", "ACKNOWLEDGED", "HANDLED", "CANCELLED"] as const;
export type MessageDeliveryState = (typeof MESSAGE_DELIVERY_STATES)[number];

export interface RuntimeMessage {
  id: string;
  senderId: string;
  recipientId: string;
  type: RuntimeMessageType;
  priority: RuntimeMessagePriority;
  /** Structured operational content, never hidden reasoning (Phase D Slice 4 §8). */
  content: string;
  taskId: string | null;
  /** Run-scoped when set (only that run may consume it); agent-scoped when null
   *  (any of the recipient's eligible runs may) — Phase D Slice 4 §20-22. */
  agentRunId: string | null;
  /** Optional thread/reply relation, reusing the existing message-thread concept
   *  minimally rather than building a new one (§29). */
  parentMessageId: string | null;
  deliveryState: MessageDeliveryState;
  createdAt: string;
  deliveredAt: string | null;
  acknowledgedAt: string | null;
  handledAt: string | null;
}

/** MailboxStorePort. Separate, cohesive interface — same pattern as the other
 *  runtime ports (Phase D Slice 2 §42). */
export interface MailboxStorePort extends AuditPort {
  loadAgentRun(id: string): Promise<AgentRun | null>;
  enqueueMessage(message: RuntimeMessage): Promise<void>;
  saveMessage(message: RuntimeMessage): Promise<void>;
  loadMessage(id: string): Promise<RuntimeMessage | null>;
  /** Deliverable candidates for a run: agent-scoped (recipientId, agentRunId=null)
   *  plus this run's own run-scoped messages, still QUEUED. */
  loadQueuedMessagesForRun(recipientId: string, agentRunId: string): Promise<RuntimeMessage[]>;
}

/* ---------------------------------------------------------------------------
 * Organizational hierarchy + authority engine (Phase D Slice 4.5).
 *
 * Two distinct questions, kept as two distinct modules (hierarchy.ts / authority.ts):
 *   - Hierarchy:  what is this actor's position in the org graph (manager chain,
 *                 team, department), and is the graph itself valid?
 *   - Authority:  given that position, may this actor issue this organizational
 *                 command against that target? This is NOT the same question as
 *                 the Permission Gateway's "may this tool/role combination run
 *                 this technical effect" (permission-gateway.ts) — a manager
 *                 pausing a subordinate's run and an agent calling git.diff are
 *                 gated by two different, non-overlapping engines.
 *
 * Reuses the real `agents.manager_id` / `agents.team_id` / `teams.department_id` /
 * `companies.organization_id` columns that already exist in migrations/0002 —
 * these were persisted from the start but had no TS type or runtime consumer
 * until now (see docs/agent-runtime.md's "Existing org substrate" section).
 * ------------------------------------------------------------------------- */

export type OrganizationalActorType = "human" | "agent" | "external-agent";

/** The minimal org-position shape the hierarchy/authority engines need — not the
 *  full AgentRecord (budget, provider, heartbeat, etc. are irrelevant here, same
 *  reasoning as AgentIdentity above). Humans are actors too (Phase D Slice 4.5
 *  §30): a human's OrganizationalActor has `type: "human"` and typically no
 *  `managerId` (owners/admins sit at the top of the graph). */
export interface OrganizationalActor {
  id: string;
  companyId: string;
  type: OrganizationalActorType;
  name: string;
  role: string;
  departmentId: string | null;
  teamId: string | null;
  managerId: string | null;
  /** Coarse rank, advisory only — relationship topology (manager chain, scope)
   *  is authoritative over this number (Phase D Slice 4.5 §26). Absent for actors
   *  with no configured level; treat as 0 (individual contributor) when unset. */
  authorityLevel: number;
}

/** Named org-graph relationship between two actors, derived purely from the
 *  loaded actor set — never stored (Phase D Slice 4.5 §9). */
export const ORG_RELATIONSHIPS = [
  "self",
  "manager",
  "direct-report",
  "ancestor-manager",
  "descendant",
  "same-team",
  "same-department",
  "cross-department",
  "unrelated",
] as const;
export type OrgRelationship = (typeof ORG_RELATIONSHIPS)[number];

export type OrgValidationIssueCode =
  | "SELF_MANAGER"
  | "MANAGER_CYCLE"
  | "CROSS_COMPANY_MANAGER"
  | "MISSING_MANAGER"
  | "MISSING_DEPARTMENT"
  | "MISSING_TEAM"
  | "TEAM_DEPARTMENT_MISMATCH";

export interface OrgValidationIssue {
  code: OrgValidationIssueCode;
  actorId: string;
  detail: string;
}

/** HierarchyStorePort. Read-only — the org graph is edited through the existing
 *  agent/team/department CRUD (store.ts), not through this port (Phase D Slice
 *  4.5 §43: reuse current persistence, don't build a parallel org repository). */
export interface HierarchyStorePort {
  loadOrgActor(id: string): Promise<OrganizationalActor | null>;
  listOrgActorsForCompany(companyId: string): Promise<OrganizationalActor[]>;
}

/* --- Authority engine ------------------------------------------------------ */

export const AUTHORITY_ACTIONS = [
  "TASK_ASSIGN",
  "TASK_DELEGATE",
  "MESSAGE_SEND",
  "COMMAND_SEND",
  "ESCALATE",
  "APPROVAL_REQUEST",
  "APPROVAL_DECIDE",
  "POLICY_PROPOSE",
  "WORKFLOW_START",
  "AGENT_PAUSE",
  "AGENT_CANCEL",
  "AGENT_TAKEOVER",
] as const;
export type AuthorityAction = (typeof AUTHORITY_ACTIONS)[number];

export type AuthorityEffect = "allow" | "deny";

/** A single configured rule at one policy level (company/department/team/role/actor).
 *  `scope` narrows which relationship(s) the rule applies to; omitted = applies
 *  regardless of relationship (Phase D Slice 4.5 §28). */
export interface AuthorityGrant {
  action: AuthorityAction;
  effect: AuthorityEffect;
  scope?: OrgRelationship[];
}

export type AuthorityPolicyLevel = "company" | "department" | "team" | "role" | "actor";

/** One level's worth of grants, keyed by level so DENY-wins inheritance
 *  (Phase D Slice 4.5 §11/§12) can walk company → department → team → role →
 *  actor without guessing which table a grant came from. */
export interface AuthorityPolicy {
  level: AuthorityPolicyLevel;
  scopeId: string; // companyId / departmentId / teamId / roleId / actorId
  grants: AuthorityGrant[];
}

export type AuthorityDenialReason =
  | "NO_EXPLICIT_ALLOW"
  | "EXPLICIT_DENY"
  | "CROSS_DEPARTMENT_DELEGATION"
  | "CROSS_SCOPE_COMMAND"
  | "UPWARD_COMMAND"
  | "UNRELATED_ACTOR"
  | "MISSING_CAPABILITY"
  | "CROSS_COMPANY";

export interface AuthoritySource {
  level: AuthorityPolicyLevel;
  scopeId: string;
  grant: AuthorityGrant;
}

export interface AuthorityDecisionExplanation {
  relationship: OrgRelationship;
  actorDepartmentId: string | null;
  targetDepartmentId: string | null;
  actorScope: string | null;
  targetScope: string | null;
}

export type AuthorityDecision =
  | { decision: "ALLOW"; source: AuthoritySource[]; explanation: AuthorityDecisionExplanation }
  | { decision: "DENY"; reason: AuthorityDenialReason; explanation: AuthorityDecisionExplanation }
  | { decision: "ESCALATE"; requiredRole?: string; managerId?: string; explanation: AuthorityDecisionExplanation };

export interface AuthorityRequest {
  actor: OrganizationalActor;
  action: AuthorityAction;
  target: OrganizationalActor;
  /** The org actors needed to resolve the actor/target relationship — at minimum
   *  actor and target themselves, but skip-level relationships (a CTO acting on
   *  a report two levels down) need every actor on the path between them to be
   *  present, since hierarchy.ts's traversal is pure and never fetches on its
   *  own (Phase D Slice 4.5 §41/§43). Defaults to [actor, target] when omitted,
   *  which is only correct for direct manager/report pairs. */
  orgActors?: OrganizationalActor[];
  context?: { taskId?: string | null; capability?: string | null };
}

/** AuthorityStorePort. Loads configured policy at each level; falls back to the
 *  engine's strict defaults (Phase D Slice 4.5 §29) when no policy row exists —
 *  absence of configuration is not the same as an explicit allow. */
export interface AuthorityStorePort extends HierarchyStorePort {
  loadAuthorityPolicies(companyId: string): Promise<AuthorityPolicy[]>;
}

/** Only message types that represent an organizational command or a real
 *  work-ownership transfer are authority-gated at send time (Phase D Slice 4.5
 *  §57): ordinary MESSAGE/QUESTION/STATUS/RESULT/etc. stay as permissive as
 *  Slice 4 already made them — bureaucratizing every informational message
 *  would make the company unusable. Types absent from this map are never
 *  gated by MessageAuthorizationPort. */
export const MESSAGE_TYPE_TO_AUTHORITY_ACTION: Partial<Record<RuntimeMessageType, AuthorityAction>> = {
  COMMAND: "COMMAND_SEND",
  DELEGATION: "TASK_DELEGATE",
};

/** The seam mailbox.ts depends on for send-time authorization (Phase D Slice
 *  4.5 §17/§35) — deliberately narrow so a future hierarchy/authority
 *  implementation swap never touches Mailbox itself. Returns null when the
 *  message type is not authority-gated (see MESSAGE_TYPE_TO_AUTHORITY_ACTION),
 *  in which case Mailbox skips the check entirely and behaves exactly as
 *  Slice 4 left it. */
export interface MessageAuthorizationPort {
  authorizeMessage(input: { senderId: string; recipientId: string; type: RuntimeMessageType }): Promise<AuthorityDecision | null>;
}

/** The seam checkpoints.ts depends on to gate RuntimeControlRequest *creation*
 *  (Phase D Slice 4.5 §31/§32) — never checkpoint application. Mirrors
 *  MessageAuthorizationPort's shape for the same reason: keep CheckpointProcessor
 *  decoupled from the concrete hierarchy/authority implementation. */
export interface ControlAuthorizationPort {
  authorizeControl(input: {
    requestedBy: string;
    targetAgentId: string;
    action: Extract<AuthorityAction, "AGENT_PAUSE" | "AGENT_CANCEL" | "AGENT_TAKEOVER">;
  }): Promise<AuthorityDecision>;
}

/* ---------------------------------------------------------------------------
 * Skill / policy runtime integration (Phase D Slice 5).
 *
 * Distinct from the authority engine above: authority answers "who may direct
 * whom," this answers "what rules govern this work." Distinct from the
 * Permission Gateway: that answers "may this tool/role run this technical
 * effect," this answers "what architectural/domain constraints apply to the
 * resulting work." Reuses lib/os/skills.ts's pure `detectSkillConflicts` /
 * `compileSkillContext` and the real `skills` / `skill_assignments` /
 * `skill_conflicts` tables — this module does not replace or duplicate them,
 * it adapts their output into a runtime gate.
 * ------------------------------------------------------------------------- */

/** The only scopes that actually exist in persisted skill_assignments data
 *  today (Phase D Slice 5 §7) — company/project/repository/agent. Department/
 *  team/platform/task appear only in skills.ts's dead SCOPE_RANK table and are
 *  deliberately not resolved here; a future Company Pack can extend this list
 *  without changing the resolution algorithm below. */
export type SkillScopeType = "company" | "project" | "repository" | "agent";

/** The concrete scope instances applicable to one AgentRun, resolved from its
 *  agent/task/project/repository — never invented, only what the DB actually
 *  links (Phase D Slice 5 §7/§36). Absent ids simply contribute no assignments
 *  at that scope (e.g. a run with no taskId has no projectId/repositoryId). */
export interface SkillResolutionContext {
  companyId: string;
  projectId: string | null;
  repositoryId: string | null;
  agentId: string;
  taskHint: string;
}

export interface AppliedSkill {
  skillId: string;
  scopeType: SkillScopeType;
  scopeId: string;
  name: string;
  mode: SkillPackage["mode"];
  priority: number;
}

export interface EffectiveSkillRule extends SkillRule {
  skillId: string;
}

export type SkillConflictStatus = "open" | "resolved";

/** Runtime-facing conflict record — the fields identified in Phase D Slice 5
 *  §11, backed by the existing skill_conflicts table (additive columns:
 *  run_id, fingerprint, resolution_source, resolved_at). */
export interface RuntimeSkillConflict {
  id: string;
  runId: string | null;
  fingerprint: string;
  higherSkillId: string;
  lowerSkillId: string;
  higherScope: string;
  lowerScope: string;
  description: string;
  recommended: string;
  status: SkillConflictStatus;
  resolutionSource: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

/** The compiled, runtime-effective representation of "what rules govern this
 *  work" — distinct from SKILL.md source text (Phase D Slice 5 §3/§32). Not
 *  persisted as one giant blob; enough structured metadata to explain/
 *  reproduce the decision without re-rendering the full prompt text. */
export interface ResolvedSkillContext {
  runId: string;
  appliedSkills: AppliedSkill[];
  effectiveRules: EffectiveSkillRule[];
  promptContext: string[];
  conflicts: RuntimeSkillConflict[];
  compiledAt: string;
  fingerprint: string;
}

export type SkillRuntimeFailureReason =
  | "SKILL_RESOLUTION_FAILED"
  | "SKILL_CONFLICT"
  | "SKILL_NOT_FOUND"
  | "INVALID_SKILL_ASSIGNMENT"
  | "STALE_RESOLUTION";

/** Outcome of resolving skills for one AgentRun. BLOCKED carries the open
 *  conflicts (never a rendered prompt) so the caller can transition the run
 *  and audit without recompiling anything (Phase D Slice 5 §12/§14). */
export type SkillResolutionOutcome =
  | { outcome: "READY"; context: ResolvedSkillContext }
  | { outcome: "BLOCKED"; conflicts: RuntimeSkillConflict[]; fingerprint: string };

/** SkillRuntimeStorePort. Read access to skills/assignments reuses the
 *  existing schema; conflict persistence is the only new write path (Phase D
 *  Slice 5 §43/§44) — no duplicate repository, no new skills table. */
export interface SkillRuntimeStorePort extends AuditPort {
  loadSkillPackagesForScopes(scopes: { scopeType: SkillScopeType; scopeId: string }[]): Promise<SkillPackage[]>;
  /** Most recent conflict row with this fingerprint, regardless of status —
   *  callers decide what an OPEN vs RESOLVED match means (Phase D Slice 5
   *  §22/§28/§29: a resolved conflict must still be found and re-evaluated,
   *  never silently ignored in favor of minting a fresh duplicate). */
  findEquivalentConflict(fingerprint: string): Promise<RuntimeSkillConflict | null>;
  createConflict(conflict: RuntimeSkillConflict): Promise<void>;
  linkConflictToRun(conflictId: string, runId: string): Promise<void>;
  loadConflictsForRun(runId: string): Promise<RuntimeSkillConflict[]>;
  loadConflict(id: string): Promise<RuntimeSkillConflict | null>;
  /** True once a governance decision (CR/human/Raft/Paxos/PBFT) has recorded a
   *  resolution for this conflict — status alone is not trusted; the runtime
   *  re-evaluates the underlying skill set regardless (Phase D Slice 5 §22). */
  isConflictMarkedResolved(conflictId: string): Promise<boolean>;
}

/* ---------------------------------------------------------------------------
 * Approval runtime (Phase D Slice 6).
 *
 * A fourth, independent gate — distinct from Permission ("is this action
 * potentially allowed"), Authority ("who may direct/decide for whom"), and
 * Skill/Policy ("does this comply with applicable rules"). Approval answers:
 * "has an authorized actor explicitly authorized this one concrete action."
 * None of these four gates substitutes for another; all must independently
 * pass before a high-risk tool executes.
 *
 * This is new runtime infrastructure with its own table
 * (runtime_approval_requests, migration 0012) — deliberately NOT the legacy
 * `approval_requests` table, which is owned by lib/os/store.ts's scripted
 * workflow/change-request demo engine (keyed by workflow_run_id, decided_by
 * hardcoded to the literal "human.operator", never linked to any AgentRun or
 * ToolExecution). Mirrors the precedent already set by Slice 4's Mailbox
 * (runtime_messages, distinct from the legacy `messages` table) — new runtime
 * concept, new small table, legacy demo untouched.
 * ------------------------------------------------------------------------- */

export const APPROVAL_REQUEST_STATUSES = ["PENDING", "APPROVED", "REJECTED", "EXPIRED", "CANCELLED"] as const;
export type ApprovalRequestStatus = (typeof APPROVAL_REQUEST_STATUSES)[number];

export const APPROVAL_DECISION_SOURCES = ["HUMAN", "AUTHORIZED_AGENT", "POLICY_AUTOMATION"] as const;
export type ApprovalDecisionSource = (typeof APPROVAL_DECISION_SOURCES)[number];

/** One concrete, one-time authorization request — never a standing grant.
 *  Approving A-918 authorizes exactly the ToolExecution/action it names, not
 *  any later or different call (Phase D Slice 6 §6/§34). */
export interface ApprovalRequest {
  id: string;
  companyId: string;
  agentRunId: string;
  toolExecutionId: string | null;
  requestedByActorId: string;
  actionType: string;
  risk: RiskLevel;
  status: ApprovalRequestStatus;
  /** The AuthorityPolicyLevel-independent minimum an approver must satisfy —
   *  resolved once at request time via the Authority Engine's APPROVAL_DECIDE
   *  action/structural risk tiers, re-validated (not re-derived from scratch)
   *  at decision time. Advisory/explanatory; the actual gate is always a live
   *  authorizeApprovalDecision() call, never this cached string alone. */
  requiredAuthority: string | null;
  /** Deterministic fingerprint over the action being authorized (tool id, path,
   *  a redacted input summary, agentRunId, skillContextFingerprint at request
   *  time) — Phase D Slice 6 §33/§34: an approval no longer applies if the
   *  underlying action materially changed after the request was made. */
  actionFingerprint: string;
  reason: string | null;
  decisionReason: string | null;
  decidedByActorId: string | null;
  decisionSource: ApprovalDecisionSource | null;
  requestedAt: string;
  decidedAt: string | null;
  expiresAt: string | null;
}

export type ApprovalRevalidationFailureReason =
  | "RUN_NOT_EXECUTABLE"
  | "TOOL_EXECUTION_NOT_WAITING"
  | "ACTION_FINGERPRINT_MISMATCH"
  | "PERMISSION_DENIED"
  | "SKILL_CONFLICT"
  | "CONTROL_INTERRUPTED";

export type ApprovalDecisionOutcome =
  | { outcome: "APPROVED_AND_RESUMED" }
  | { outcome: "APPROVED_BUT_BLOCKED"; reason: ApprovalRevalidationFailureReason; detail: string }
  | { outcome: "REJECTED" }
  | { outcome: "UNAUTHORIZED_DECIDER" }
  | { outcome: "ALREADY_DECIDED"; status: ApprovalRequestStatus };

/** The seam approval-runtime.ts depends on to gate WHO may decide an approval
 *  (Phase D Slice 6 §9/§11) — mirrors ControlAuthorizationPort's shape. No
 *  "target" actor in the usual authority sense; the approver is evaluated
 *  against the agent whose run/tool is being approved (the same "may this
 *  actor direct/decide for that actor" question the Authority Engine already
 *  answers), plus a structural minimum authorityLevel for HIGH/CRITICAL risk. */
export interface ApprovalAuthorizationPort {
  authorizeApprovalDecision(input: { deciderId: string; targetAgentId: string; risk: RiskLevel }): Promise<AuthorityDecision>;
}

/** ApprovalRuntimeStorePort. Persists ApprovalRequest rows only — AgentRun/
 *  ToolExecution mutation stays owned by RuntimeStorePort/ToolExecutionStorePort
 *  (Phase D Slice 6 §37: extend only where cohesive, no SQL leaking into
 *  runtime code). */
export interface ApprovalRuntimeStorePort extends AuditPort {
  createApprovalRequest(request: ApprovalRequest): Promise<void>;
  saveApprovalRequest(request: ApprovalRequest): Promise<void>;
  loadApprovalRequest(id: string): Promise<ApprovalRequest | null>;
  listPendingApprovalsForRun(agentRunId: string): Promise<ApprovalRequest[]>;
  /** Atomically transitions the request out of PENDING iff it is still
   *  PENDING (a conditional UPDATE ... WHERE status = 'PENDING' in the real
   *  adapter) — returns the updated row on success, null if another decision
   *  already won the race (Phase D Slice 6 §45: only the first committed
   *  terminal decision may ever apply; a plain load-then-save is not safe
   *  under concurrent decisions). */
  tryClaimPending(id: string, patch: Pick<ApprovalRequest, "status" | "decidedByActorId" | "decisionSource" | "decisionReason" | "decidedAt">): Promise<ApprovalRequest | null>;
}

/* ---------------------------------------------------------------------------
 * Runtime Supervisor + Agent Health (Phase D Slice 7).
 *
 * A fifth, independent concern layered on top of everything else: Permission
 * ("is this potentially allowed"), Authority ("who may direct/decide"),
 * Skill/Policy ("does this comply"), Approval ("did someone authorize this
 * one action") all answer whether a specific effect may happen. Health/
 * Supervision answers a different question entirely: *is the AgentRun itself
 * still a going concern* — alive, making progress, not looping, within
 * budget — and if not, what deterministic recovery follows.
 *
 * Three deliberately separate roles (never collapsed into one god-object):
 *   - Watchdog:            observes signals + policy -> HealthAssessment.
 *                           Pure, DB-free, never calls control/approval APIs.
 *   - RuntimeSupervisor:    HealthAssessment -> RecoveryAction -> intervention,
 *                           via the EXISTING CheckpointProcessor/AgentRuntime/
 *                           ApprovalRuntime/Audit — never mutates AgentRun
 *                           directly, never invents a second control channel.
 *   - AgentResourceManagerPort: allocation-only seam (same agent vs
 *                           replacement) — no model/compute allocation logic
 *                           beyond a deterministic scorer in this slice.
 *
 * Contracts here are plain serializable DTOs (Phase D Slice 7 §34) — no
 * closures, no EventEmitter instances — so they remain valid across a future
 * gRPC boundary to a Rust execution runtime without redesign.
 * ------------------------------------------------------------------------- */

export const AGENT_HEALTH_STATUSES = [
  "HEALTHY",
  "DEGRADED",
  "STALLED",
  "LOOP_SUSPECTED",
  "UNRESPONSIVE",
  "RESOURCE_EXHAUSTED",
  "CRASHED",
] as const;
export type AgentHealthStatus = (typeof AGENT_HEALTH_STATUSES)[number];

/** States where health evaluation must never produce STALLED/LOOP_SUSPECTED/
 *  UNRESPONSIVE — these are legitimate waits, not distress (Phase D Slice 7
 *  §38/§39/§66-68). Health is still *observed* (a snapshot is still written)
 *  but the Watchdog reports HEALTHY regardless of elapsed time in this state. */
export const HEALTH_EXEMPT_RUN_STATES: ReadonlySet<AgentRunState> = new Set(["WAITING_FOR_APPROVAL", "BLOCKED", "PAUSED"]);

export const HEALTH_SIGNAL_TYPES = [
  "HEARTBEAT",
  "PROGRESS",
  "TOOL_STARTED",
  "TOOL_COMPLETED",
  "MODEL_CALL_STARTED",
  "MODEL_CALL_COMPLETED",
  "CHECKPOINT_REACHED",
  "ERROR",
  "PROCESS_EXIT",
] as const;
export type HealthSignalType = (typeof HEALTH_SIGNAL_TYPES)[number];

/** One observed event about a run's liveness/activity. Plain DTO — no
 *  behavior, safe to serialize across a future process/gRPC boundary (§34). */
export interface HealthSignal {
  runId: string;
  type: HealthSignalType;
  at: string;
  /** For TOOL_STARTED/TOOL_COMPLETED: identifies the action for loop
   *  detection (Phase D Slice 7 §13). Absent for signals that aren't
   *  action-shaped (HEARTBEAT, ERROR, PROCESS_EXIT). */
  actionFingerprint?: string | null;
  /** Free-form, structured, non-chain-of-thought detail (§42: no hidden
   *  reasoning ever stored here) — e.g. a tool id, an error code. */
  detail?: string | null;
  inputTokens?: number;
  outputTokens?: number;
  estimatedCost?: number;
}

/** Persisted snapshot — one row per AgentRun, upserted on every signal rather
 *  than appended (Phase D Slice 7 §44: avoid one DB row per heartbeat). */
export interface AgentHealth {
  runId: string;
  status: AgentHealthStatus;

  lastHeartbeatAt: string | null;
  lastProgressAt: string | null;

  consecutiveFailures: number;
  toolCalls: number;
  repeatedActionCount: number;

  /** Wall-clock since the run's own createdAt, computed at observation time —
   *  never stored as a stale precomputed duration. */
  elapsedMs: number;

  inputTokens: number;
  outputTokens: number;
  estimatedCost: number;

  reasonCode: string | null;
  observedAt: string;
}

/** Bounded recent-action window used for deterministic loop detection (Phase
 *  D Slice 7 §13) — never grows unbounded; the store enforces a max window
 *  (see AgentHealthStorePort.recordAction). */
export interface RecentAction {
  runId: string;
  fingerprint: string;
  at: string;
}

export interface WatchdogPolicy {
  heartbeatTimeoutMs: number;
  noProgressTimeoutMs: number;
  maxRunDurationMs: number;
  maxToolCalls: number | null;
  maxRepeatedActions: number | null;
  maxInputTokens: number | null;
  maxOutputTokens: number | null;
  maxEstimatedCost: number | null;
}

export const DEFAULT_WATCHDOG_POLICY: WatchdogPolicy = {
  heartbeatTimeoutMs: 60_000,
  noProgressTimeoutMs: 5 * 60_000,
  maxRunDurationMs: 60 * 60_000,
  maxToolCalls: 200,
  maxRepeatedActions: 3,
  maxInputTokens: null,
  maxOutputTokens: null,
  maxEstimatedCost: null,
};

export type HealthReasonCode =
  | "HEARTBEAT_TIMEOUT"
  | "NO_PROGRESS_TIMEOUT"
  | "MAX_DURATION_EXCEEDED"
  | "LOOP_DETECTED"
  | "TOOL_CALL_LIMIT_EXCEEDED"
  | "TOKEN_LIMIT_EXCEEDED"
  | "COST_LIMIT_EXCEEDED"
  | "REPEATED_FAILURES"
  | "PROCESS_EXIT_UNEXPECTED";

/** Watchdog's pure output — an observation, not a decision (Phase D Slice 7
 *  §10). The Supervisor decides what, if anything, to do about it. */
export interface HealthAssessment {
  runId: string;
  status: AgentHealthStatus;
  reasonCode: HealthReasonCode | null;
  detail: string;
  /** True when the run is in a health-exempt state (§38/§39) — the
   *  Supervisor must treat this as a hard "do not intervene" signal
   *  regardless of `status`. */
  exempt: boolean;
  assessedAt: string;
}

export const RECOVERY_ACTIONS = ["NONE", "REQUEST_REPLAN", "PAUSE", "CANCEL", "RESTART", "REASSIGN", "ESCALATE"] as const;
export type RecoveryAction = (typeof RECOVERY_ACTIONS)[number];

export const FAILURE_DOMAINS = ["AGENT", "TOOL", "MODEL_PROVIDER", "INFRASTRUCTURE", "TASK_POLICY"] as const;
export type FailureDomain = (typeof FAILURE_DOMAINS)[number];

/** Typed recovery classification (Phase D Slice 7 §23/§24) — deliberately
 *  distinct from FailureReason/BlockedReason (extension, not a competing
 *  enum): those describe *why an AgentRun/ToolExecution ended*, this
 *  describes *how the Supervisor should react*. */
export const RECOVERY_FAILURE_CATEGORIES = [
  "TRANSIENT",
  "RATE_LIMIT",
  "TIMEOUT",
  "NO_PROGRESS",
  "LOOP_DETECTED",
  "RESOURCE_LIMIT",
  "TOOL_FAILURE",
  "INVALID_INPUT",
  "PERMISSION_DENIED",
  "APPROVAL_REJECTED",
  "SKILL_CONFLICT",
  "SECURITY_VIOLATION",
  "PROCESS_CRASH",
] as const;
export type RecoveryFailureCategory = (typeof RECOVERY_FAILURE_CATEGORIES)[number];

/** Categories that must NEVER enter blind automatic retry/restart (Phase D
 *  Slice 7 §25/§26) — governance failures require explicit resolution
 *  (skill-conflict re-resolution, a real ApprovalRequest, a permission/policy
 *  change), never a timer-driven respawn. */
export const NON_RETRYABLE_GOVERNANCE_CATEGORIES: ReadonlySet<RecoveryFailureCategory> = new Set(["SKILL_CONFLICT", "PERMISSION_DENIED", "APPROVAL_REJECTED", "INVALID_INPUT"]);

export interface SupervisorDecision {
  runId: string;
  action: RecoveryAction;
  reasonCode: HealthReasonCode | RecoveryFailureCategory | null;
  detail: string;
  decidedAt: string;
}

/** One durable recovery attempt record — reuses AgentRun history (parentRunId
 *  / attempt / metadata) rather than a parallel table (Phase D Slice 7 §20:
 *  "do not create redundant fields if metadata already cleanly supports
 *  some"). Persisted as metadata on the NEW run, not a separate row, except
 *  for the idempotency claim itself (see RecoveryClaimStorePort). */
export interface RecoveryMetadata {
  recoveryReason: HealthReasonCode | RecoveryFailureCategory;
  restartedFromRunId: string;
  assignedAgentId: string;
  recoverySummary: string | null;
}

export interface RecoveryAllocationRequest {
  taskId: string | null;
  requiredRole: string | null;
  previousAgentId: string;
  failureCategory: RecoveryFailureCategory;
  priorAttempts: number;
}

export interface RecoveryAllocationDecision {
  agentId: string;
  sameAgent: boolean;
  reason: string;
}

/** AgentResourceManagerPort (Phase D Slice 7 §26) — AI-native AgentOps
 *  allocation seam. Deliberately minimal: one method, a deterministic
 *  decision. Model/compute/concurrency allocation is future work; only the
 *  same-agent-vs-replacement seam is real today. */
export interface AgentResourceManagerPort {
  selectRecoveryAgent(input: RecoveryAllocationRequest): Promise<RecoveryAllocationDecision>;
}

/** AgentHealthStorePort. Snapshot + significant-event persistence only
 *  (Phase D Slice 7 §44/§46) — no per-heartbeat row, no parallel recovery
 *  table (recovery attempts live in AgentRun history via parentRunId). */
export interface AgentHealthStorePort extends AuditPort {
  getAgentHealth(runId: string): Promise<AgentHealth | null>;
  upsertAgentHealth(health: AgentHealth): Promise<void>;
  /** Only significant status transitions are persisted as events — never one
   *  row per heartbeat (§44). */
  recordHealthEvent(runId: string, fromStatus: AgentHealthStatus | null, toStatus: AgentHealthStatus, reasonCode: HealthReasonCode | RecoveryFailureCategory | null, detail: string): Promise<void>;
  /** Appends to a bounded recent-action window and returns it (already
   *  trimmed) for loop detection — the store owns the trim so callers never
   *  see an unbounded list (§13). */
  recordAction(runId: string, fingerprint: string, at: string, windowSize: number): Promise<RecentAction[]>;
  /** Read-only view of the current recent-action window, for callers (e.g. a
   *  periodic re-assessment sweep) that need loop-detection context without
   *  recording a new action. */
  getRecentActions(runId: string, windowSize: number): Promise<RecentAction[]>;
  /** Atomic conditional claim, same pattern as ApprovalRuntimeStorePort's
   *  tryClaimPending (Phase D Slice 7 §47/§48): only the first supervisor to
   *  claim a given recovery key may act on it — a concurrent second
   *  evaluation for the same runId+reasonCode gets null, never a duplicate
   *  restart. */
  tryClaimRecovery(recoveryKey: string, runId: string, reasonCode: string): Promise<boolean>;
  /** Recovery attempts for a task within a lookback window, for the circuit
   *  breaker (§53) — counts AgentRuns with recoveryReason metadata, not a
   *  separate table. */
  countRecentRecoveryAttempts(taskId: string, sinceIso: string): Promise<number>;
}

/* ---------------------------------------------------------------------------
 * Durable background jobs + worker leases (Phase D Slice 8).
 *
 * A worker process is disposable; a BackgroundJob is durable. This layer
 * answers a question none of Slices 1-7 answer: "if the process running this
 * work disappears mid-flight, does the work itself survive?" It does not
 * replace or duplicate anything — it is where periodic/deferred work now
 * lives: Slice 7's Watchdog/RuntimeSupervisor had no scheduler to call them
 * automatically; Slice 6's ApprovalRuntime.expireIfPastDue was deliberately
 * lazy/on-read with no sweep. This slice adds the sweep, not new domain
 * logic — job handlers call straight into the existing, unmodified Slice 5-7
 * runtime modules.
 *
 * Contracts here are plain serializable DTOs (mirroring Slice 7 §34's
 * gRPC-readiness rule) so a future Rust worker can implement the same
 * JobQueuePort/JobWorkerPort without this file changing.
 * ------------------------------------------------------------------------- */

export const BACKGROUND_JOB_STATES = ["QUEUED", "CLAIMED", "RUNNING", "RETRY_WAIT", "SUCCEEDED", "FAILED", "DEAD_LETTER", "CANCELLED"] as const;
export type BackgroundJobState = (typeof BACKGROUND_JOB_STATES)[number];

export const JOB_TERMINAL_STATES: ReadonlySet<BackgroundJobState> = new Set(["SUCCEEDED", "DEAD_LETTER", "CANCELLED"]);

export const JOB_PRIORITIES = ["CRITICAL", "HIGH", "NORMAL", "LOW"] as const;
export type JobPriority = (typeof JOB_PRIORITIES)[number];
export const JOB_PRIORITY_RANK: Record<JobPriority, number> = { CRITICAL: 4, HIGH: 3, NORMAL: 2, LOW: 1 };

/** Extends, not duplicates, Slice 7's RecoveryFailureCategory (§11: "do not
 *  create duplicate retry enums if existing Slice 7 categories can be
 *  extended cleanly") with the two job-specific categories Slice 8
 *  introduces. The full retryability table lives in job-retry.ts. */
export const JOB_FAILURE_CATEGORIES = [...RECOVERY_FAILURE_CATEGORIES, "PROVIDER_UNAVAILABLE", "WORKER_CRASH"] as const;
export type JobFailureCategory = (typeof JOB_FAILURE_CATEGORIES)[number];

export interface BackgroundJob {
  id: string;
  type: string;
  state: BackgroundJobState;

  /** Structured payload only — never raw secrets (redacted via the same
   *  redactForLog() used for tool inputs/errors, Phase D Slice 8 §53). */
  payload: Record<string, Json>;

  ownerType: string | null;
  ownerId: string | null;
  agentRunId: string | null;
  workflowRunId: string | null;
  taskId: string | null;

  priority: JobPriority;

  attempt: number;
  maxAttempts: number;

  availableAt: string;

  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  /** Incrementing token bumped on every successful claim (Phase D Slice 8
   *  §39) — a stale worker's complete/fail call is rejected once another
   *  worker has reclaimed the job, even if the stale worker doesn't know it
   *  yet. Not the same thing as `attempt` (which counts execution attempts,
   *  survives across retries the same worker might legitimately continue). */
  leaseToken: number;

  startedAt: string | null;
  completedAt: string | null;

  lastErrorCode: string | null;
  lastErrorMessage: string | null;

  /** Prevents duplicate *logical* enqueue (Phase D Slice 8 §26/§27) — not a
   *  guarantee against duplicate *execution* (a lease can still expire and
   *  be reclaimed after partial work; handlers must still be idempotent or
   *  guard themselves for at-least-once delivery, §30). */
  idempotencyKey: string | null;

  createdAt: string;
  updatedAt: string;
  deadLetteredAt: string | null;
}

export interface ClaimedJob {
  job: BackgroundJob;
  leaseToken: number;
}

export type JobExecutionOutcome =
  | { status: "succeeded"; result?: Record<string, Json> }
  | { status: "failed"; category: JobFailureCategory; code: string; message: string; retryAfterMs?: number };

/** JobExecutionContext — deliberately minimal and serializable (§33/§34): no
 *  AbortController instance is required of a handler, only an optional
 *  cooperative check (§62), the same "cooperative, not preemptive" philosophy
 *  Slice 3's checkpoints already established for tool execution. */
export interface JobExecutionContext {
  jobId: string;
  attempt: number;
  workerId: string;
  isCancelled(): boolean;
}

export interface BackgroundJobHandler<TPayload extends Record<string, Json> = Record<string, Json>> {
  type: string;
  /** Optional payload validation (Zod or equivalent, §54) — a schema
   *  mismatch is always non-retryable (goes straight to DEAD_LETTER, since
   *  retrying identical bad input can never succeed). */
  validate?(payload: Record<string, Json>): { ok: true; value: TPayload } | { ok: false; message: string };
  execute(context: JobExecutionContext, payload: TPayload): Promise<JobExecutionOutcome>;
  /** Per-type timeout (§60) — no single global timeout fits every job type. */
  timeoutMs: number;
}

export interface JobHandlerRegistry {
  getHandler(type: string): BackgroundJobHandler | null;
}

export interface EnqueueJobInput {
  type: string;
  payload: Record<string, Json>;
  ownerType?: string | null;
  ownerId?: string | null;
  agentRunId?: string | null;
  workflowRunId?: string | null;
  taskId?: string | null;
  priority?: JobPriority;
  maxAttempts?: number;
  availableAt?: string;
  idempotencyKey?: string | null;
}

/** JobQueuePort — the transport-neutral contract a future GrpcRustWorker
 *  could implement identically (§33/§89/§90: no gRPC yet, but the shape must
 *  not need to change when it arrives). */
export interface JobQueuePort extends AuditPort {
  enqueue(input: EnqueueJobInput): Promise<BackgroundJob>;
  loadJob(id: string): Promise<BackgroundJob | null>;
  loadJobByIdempotencyKey(key: string): Promise<BackgroundJob | null>;
  /** Atomically claims the highest-priority eligible job for this worker —
   *  QUEUED/RETRY_WAIT-turned-QUEUED rows with availableAt <= now, or a
   *  CLAIMED/RUNNING row whose lease has expired (§9/§10) — and returns it
   *  with a freshly incremented leaseToken, or null if nothing is eligible. */
  claimNextJob(workerId: string, now: string, leaseDurationMs: number): Promise<ClaimedJob | null>;
  /** Rejects if `leaseToken` no longer matches the persisted row (already
   *  reclaimed by another worker, §37/§39) — returns false rather than
   *  throwing, since losing a race is an expected outcome, not an error. */
  renewLease(jobId: string, workerId: string, leaseToken: number, leaseExpiresAt: string): Promise<boolean>;
  completeJob(jobId: string, workerId: string, leaseToken: number, result: Record<string, Json> | undefined, completedAt: string): Promise<boolean>;
  /** Persists the classified failure and next state (RETRY_WAIT -> future
   *  availableAt, or FAILED -> DEAD_LETTER once maxAttempts is exceeded) —
   *  same leaseToken-ownership rejection as completeJob. */
  failJob(jobId: string, workerId: string, leaseToken: number, outcome: Extract<JobExecutionOutcome, { status: "failed" }>, at: string, nextAvailableAt: string | null, deadLetter: boolean): Promise<boolean>;
  cancelJob(id: string, actor: string, reason?: string): Promise<BackgroundJob | null>;
  listJobsByState(state: BackgroundJobState, limit: number): Promise<BackgroundJob[]>;
  countJobsByState(state: BackgroundJobState): Promise<number>;
}
