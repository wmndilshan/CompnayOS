import { getSql } from "@/lib/db";
import { newId } from "../domain/ids.ts";
import { authorityLevelOf } from "../domain/membership.ts";
import type {
  AgentHealth,
  AgentHealthStatus,
  AgentHealthStorePort,
  AgentIdentity,
  AgentRun,
  AgentRunEvent,
  ApprovalRequest,
  ApprovalRequestStatus,
  ApprovalRuntimeStorePort,
  AuthorityAction,
  AuthorityGrant,
  AuthorityPolicy,
  AuthorityPolicyLevel,
  AuthorityStorePort,
  BackgroundJob,
  BackgroundJobState,
  ClaimedJob,
  ControlStorePort,
  EnqueueJobInput,
  HealthReasonCode,
  HierarchyStorePort,
  JobExecutionOutcome,
  JobPriority,
  JobQueuePort,
  MailboxStorePort,
  OrganizationalActor,
  OrgRelationship,
  RecentAction,
  RecoveryFailureCategory,
  RuntimeControlRequest,
  RuntimeMessage,
  RuntimeSkillConflict,
  RuntimeStorePort,
  SkillRuntimeStorePort,
  SkillScopeType,
  ToolExecution,
  ToolExecutionStorePort,
} from "../domain/runtime-types.ts";
import type { SkillPackage, SkillRule } from "../domain/skills.ts";

/** How each audited resource leads to its company. `$5` is the resource id. */
const AUDIT_COMPANY: Record<string, string> = {
  agent_run: "select a.company_id from agent_runs r join agents a on a.id = r.agent_id where r.id = $5",
  tool_execution: "select a.company_id from tool_executions t join agents a on a.id = t.agent_id where t.id = $5",
  approval_request: "select company_id from runtime_approval_requests where id = $5",
  background_job: "select payload::jsonb->>'companyId' from runtime_jobs where id = $5",
};

/** Generic AuditPort implementation shared by every pglite*Store below —
 *  writes to the same `audit_events` table the org-store (real company/agent
 *  CRUD) uses, so the Audit page shows one unified, real trail regardless of
 *  which part of the app produced the event. The company comes from the
 *  resource, so each organization can be shown its own events and no others. */
export async function audit(actor: string, action: string, resourceType: string, resourceId: string, summary: string): Promise<void> {
  const sql = await getSql();
  const companyOf = AUDIT_COMPANY[resourceType] ?? "null";
  await sql.query(
    `insert into audit_events (id, company_id, actor_name, action, resource_type, resource_id, summary)
     values ($1, coalesce((${companyOf}), (select company_id from agents where id = $2), (select company_id from actors where id = $2)), $2, $3, $4, $5, $6)`,
    [newId("aud"), actor, action, resourceType, resourceId, summary],
  );
}

/** AgentRun persistence — the runtime's one authoritative read/write path
 *  independent of that demo engine. */

type Row = Record<string, unknown>;

function str(v: unknown, fallback = ""): string {
  return v == null ? fallback : String(v);
}
function strOrNull(v: unknown): string | null {
  return v == null ? null : String(v);
}
function iso(v: unknown): string {
  if (v == null) return "";
  return v instanceof Date ? v.toISOString() : String(v);
}
function isoOrNull(v: unknown): string | null {
  if (v == null) return null;
  return v instanceof Date ? v.toISOString() : String(v);
}
function toJson(v: unknown): string {
  return JSON.stringify(v ?? {});
}
function fromJson<T>(v: unknown, fallback: T): T {
  if (v == null) return fallback;
  if (typeof v === "object") return v as T;
  try {
    return JSON.parse(String(v)) as T;
  } catch {
    return fallback;
  }
}

function mapAgentRun(r: Row): AgentRun {
  return {
    id: str(r.id),
    agentId: str(r.agent_id),
    taskId: strOrNull(r.task_id),
    workflowRunId: strOrNull(r.workflow_run_id),
    workflowNodeId: strOrNull(r.workflow_node_id),
    parentRunId: strOrNull(r.parent_run_id),
    state: str(r.state, "CREATED") as AgentRun["state"],
    step: (strOrNull(r.step) as AgentRun["step"]) ?? null,
    attempt: Number(r.attempt ?? 1),
    blockedReason: (strOrNull(r.blocked_reason) as AgentRun["blockedReason"]) ?? null,
    blockedDetail: strOrNull(r.blocked_detail),
    waitingApprovalId: strOrNull(r.waiting_approval_id),
    failureReason: (strOrNull(r.failure_reason) as AgentRun["failureReason"]) ?? null,
    failureDetail: strOrNull(r.failure_detail),
    createdAt: iso(r.created_at),
    queuedAt: isoOrNull(r.queued_at),
    startedAt: isoOrNull(r.started_at),
    completedAt: isoOrNull(r.completed_at),
    updatedAt: iso(r.updated_at),
    planSummary: strOrNull(r.plan_summary) || null,
    currentAction: str(r.current_action),
    skillContextFingerprint: strOrNull(r.skill_context_fingerprint),
    resolvedSkillIds: fromJson<string[]>(r.resolved_skill_ids, []),
    blockingConflictIds: fromJson<string[]>(r.blocking_conflict_ids, []),
    metadata: fromJson(r.metadata, {}),
  };
}

function mapEvent(r: Row): AgentRunEvent {
  return {
    id: str(r.id),
    runId: str(r.run_id),
    agentId: str(r.agent_id),
    type: str(r.type),
    fromState: (strOrNull(r.from_state) as AgentRunEvent["fromState"]) ?? null,
    toState: (strOrNull(r.to_state) as AgentRunEvent["toState"]) ?? null,
    reason: strOrNull(r.reason),
    actor: strOrNull(r.actor),
    createdAt: iso(r.created_at),
  };
}

function mapToolExecution(r: Row): ToolExecution {
  return {
    id: str(r.id),
    runId: str(r.run_id),
    agentId: str(r.agent_id),
    toolId: str(r.tool_id),
    path: strOrNull(r.path),
    risk: str(r.risk, "medium") as ToolExecution["risk"],
    state: str(r.state, "REQUESTED") as ToolExecution["state"],
    input: fromJson(r.input, {}),
    approvalId: strOrNull(r.approval_id),
    result: r.result == null ? null : fromJson(r.result, null),
    failureCode: (strOrNull(r.failure_code) as ToolExecution["failureCode"]) ?? null,
    failureMessage: strOrNull(r.failure_message),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

function mapAgentIdentity(r: Row): AgentIdentity {
  return {
    id: str(r.id),
    role: str(r.role),
    tools: fromJson(r.tools, []),
  };
}

export async function insertAgentRun(run: AgentRun): Promise<void> {
  const sql = await getSql();
  await sql`insert into agent_runs (
      id, agent_id, task_id, workflow_run_id, workflow_node_id, parent_run_id,
      state, step, attempt, blocked_reason, blocked_detail, waiting_approval_id,
      failure_reason, failure_detail, queued_at, started_at, completed_at,
      plan_summary, current_action, metadata, status,
      skill_context_fingerprint, resolved_skill_ids, blocking_conflict_ids
    ) values (
      ${run.id}, ${run.agentId}, ${run.taskId}, ${run.workflowRunId}, ${run.workflowNodeId}, ${run.parentRunId},
      ${run.state}, ${run.step}, ${run.attempt}, ${run.blockedReason}, ${run.blockedDetail}, ${run.waitingApprovalId},
      ${run.failureReason}, ${run.failureDetail}, ${run.queuedAt}, ${run.startedAt}, ${run.completedAt},
      ${run.planSummary ?? ""}, ${run.currentAction}, ${toJson(run.metadata)}, ${run.state.toLowerCase()},
      ${run.skillContextFingerprint}, ${toJson(run.resolvedSkillIds)}, ${toJson(run.blockingConflictIds)}
    )`;
}

export async function saveAgentRun(run: AgentRun): Promise<void> {
  const sql = await getSql();
  await sql`update agent_runs set
      state = ${run.state},
      step = ${run.step},
      attempt = ${run.attempt},
      blocked_reason = ${run.blockedReason},
      blocked_detail = ${run.blockedDetail},
      waiting_approval_id = ${run.waitingApprovalId},
      failure_reason = ${run.failureReason},
      failure_detail = ${run.failureDetail},
      queued_at = ${run.queuedAt},
      started_at = ${run.startedAt},
      completed_at = ${run.completedAt},
      plan_summary = ${run.planSummary ?? ""},
      current_action = ${run.currentAction},
      metadata = ${toJson(run.metadata)},
      status = ${run.state.toLowerCase()},
      updated_at = ${run.updatedAt},
      skill_context_fingerprint = ${run.skillContextFingerprint},
      resolved_skill_ids = ${toJson(run.resolvedSkillIds)},
      blocking_conflict_ids = ${toJson(run.blockingConflictIds)}
    where id = ${run.id}`;
}

export async function saveAgentRunStep(run: AgentRun): Promise<void> {
  const sql = await getSql();
  await sql`update agent_runs set step = ${run.step}, current_action = ${run.currentAction}, updated_at = ${run.updatedAt} where id = ${run.id} and state = ${"EXECUTING"}`;
}

export async function loadAgentRun(id: string): Promise<AgentRun | null> {
  const sql = await getSql();
  const rows = await sql`select * from agent_runs where id = ${id}`;
  return rows[0] ? mapAgentRun(rows[0]) : null;
}

export async function loadAgentRunsForAgent(agentId: string, limit = 10): Promise<AgentRun[]> {
  const sql = await getSql();
  const rows = await sql`select * from agent_runs where agent_id = ${agentId} order by created_at desc limit ${limit}`;
  return rows.map(mapAgentRun);
}

export async function loadAgentRunsForTask(taskId: string): Promise<AgentRun[]> {
  const sql = await getSql();
  const rows = await sql`select * from agent_runs where task_id = ${taskId} order by attempt asc`;
  return rows.map(mapAgentRun);
}

export async function loadChildRuns(parentRunId: string): Promise<AgentRun[]> {
  const sql = await getSql();
  const rows = await sql`select * from agent_runs where parent_run_id = ${parentRunId} order by created_at asc`;
  return rows.map(mapAgentRun);
}

/** Non-terminal AgentRuns, cursor-paginated by id (Phase D Slice 8 §21: the
 *  health sweep must never scan an unbounded set in one job). Health-exempt
 *  states (WAITING_FOR_APPROVAL/BLOCKED/PAUSED) are still included here —
 *  filtering happens in the Watchdog/Supervisor, which already knows how to
 *  treat them as exempt; excluding them here would just move the same
 *  knowledge into a second place. */
/** Leaves out runs with a session: the agent loop watches those itself, and two
 *  recoveries of one run would do its work twice. */
export async function listActiveAgentRuns(limit: number, afterId: string | null): Promise<AgentRun[]> {
  const sql = await getSql();
  const rows = afterId
    ? await sql`select * from agent_runs
        where state not in ('COMPLETED', 'FAILED', 'CANCELLED') and id > ${afterId}
          and not exists (select 1 from agent_sessions s where s.run_id = agent_runs.id)
        order by id asc limit ${limit}`
    : await sql`select * from agent_runs
        where state not in ('COMPLETED', 'FAILED', 'CANCELLED')
          and not exists (select 1 from agent_sessions s where s.run_id = agent_runs.id)
        order by id asc limit ${limit}`;
  return rows.map(mapAgentRun);
}

export async function insertAgentRunEvent(event: Omit<AgentRunEvent, "id" | "createdAt"> & { id: string }): Promise<void> {
  const sql = await getSql();
  await sql`insert into agent_run_events (id, run_id, agent_id, type, from_state, to_state, reason, actor)
    values (${event.id}, ${event.runId}, ${event.agentId}, ${event.type}, ${event.fromState}, ${event.toState}, ${event.reason}, ${event.actor})`;
}

export async function loadAgentRunEvents(runId: string): Promise<AgentRunEvent[]> {
  const sql = await getSql();
  const rows = await sql`select * from agent_run_events where run_id = ${runId} order by created_at asc`;
  return rows.map(mapEvent);
}

export async function insertToolExecution(exec: ToolExecution): Promise<void> {
  const sql = await getSql();
  await sql`insert into tool_executions (id, run_id, agent_id, tool_id, path, risk, state, input, approval_id, result, failure_code, failure_message)
    values (${exec.id}, ${exec.runId}, ${exec.agentId}, ${exec.toolId}, ${exec.path}, ${exec.risk}, ${exec.state}, ${toJson(exec.input)}, ${exec.approvalId}, ${exec.result ? toJson(exec.result) : null}, ${exec.failureCode}, ${exec.failureMessage})`;
}

export async function saveToolExecution(exec: ToolExecution): Promise<void> {
  const sql = await getSql();
  await sql`update tool_executions set
      state = ${exec.state},
      risk = ${exec.risk},
      approval_id = ${exec.approvalId},
      result = ${exec.result ? toJson(exec.result) : null},
      failure_code = ${exec.failureCode},
      failure_message = ${exec.failureMessage},
      updated_at = ${exec.updatedAt}
    where id = ${exec.id}`;
}

export async function loadToolExecution(id: string): Promise<ToolExecution | null> {
  const sql = await getSql();
  const rows = await sql`select * from tool_executions where id = ${id}`;
  return rows[0] ? mapToolExecution(rows[0]) : null;
}

export async function loadToolExecutionsForRun(runId: string): Promise<ToolExecution[]> {
  const sql = await getSql();
  const rows = await sql`select * from tool_executions where run_id = ${runId} order by created_at asc`;
  return rows.map(mapToolExecution);
}

export async function loadAgentIdentity(agentId: string): Promise<AgentIdentity | null> {
  const sql = await getSql();
  const rows = await sql`select id, role, tools from agents where id = ${agentId}`;
  return rows[0] ? mapAgentIdentity(rows[0]) : null;
}

export async function loadAgentCompanyId(agentId: string): Promise<string | null> {
  const sql = await getSql();
  const rows = await sql`select company_id from agents where id = ${agentId}`;
  return rows[0] ? str(rows[0].company_id) : null;
}

export const pgliteRuntimeStore: RuntimeStorePort = {
  insertAgentRun,
  saveAgentRun,
  loadAgentRun,
  insertAgentRunEvent,
  audit,
};

export const pgliteToolExecutionStore: ToolExecutionStorePort = {
  loadAgentRun,
  saveAgentRun,
  saveAgentRunStep,
  loadAgentIdentity,
  insertToolExecution,
  saveToolExecution,
  loadToolExecution,
  insertAgentRunEvent,
  loadAgentCompanyId,
  audit,
};

function mapControlRequest(r: Row): RuntimeControlRequest {
  return {
    id: str(r.id),
    runId: str(r.run_id),
    type: str(r.type) as RuntimeControlRequest["type"],
    status: str(r.status, "PENDING") as RuntimeControlRequest["status"],
    requestedBy: str(r.requested_by),
    reason: strOrNull(r.reason),
    requestedAt: iso(r.requested_at),
    appliedAt: isoOrNull(r.applied_at),
  };
}

export async function createControlRequest(request: RuntimeControlRequest): Promise<void> {
  const sql = await getSql();
  await sql`insert into runtime_control_requests (id, run_id, type, status, requested_by, reason, requested_at, applied_at)
    values (${request.id}, ${request.runId}, ${request.type}, ${request.status}, ${request.requestedBy}, ${request.reason}, ${request.requestedAt}, ${request.appliedAt})`;
}

export async function saveControlRequest(request: RuntimeControlRequest): Promise<void> {
  const sql = await getSql();
  await sql`update runtime_control_requests set status = ${request.status}, applied_at = ${request.appliedAt} where id = ${request.id}`;
}

export async function loadPendingControlRequests(runId: string): Promise<RuntimeControlRequest[]> {
  const sql = await getSql();
  const rows = await sql`select * from runtime_control_requests where run_id = ${runId} and status = ${"PENDING"} order by requested_at asc`;
  return rows.map(mapControlRequest);
}

export async function loadControlRequest(id: string): Promise<RuntimeControlRequest | null> {
  const sql = await getSql();
  const rows = await sql`select * from runtime_control_requests where id = ${id}`;
  return rows[0] ? mapControlRequest(rows[0]) : null;
}

export async function loadControlRequestsForRun(runId: string): Promise<RuntimeControlRequest[]> {
  const sql = await getSql();
  const rows = await sql`select * from runtime_control_requests where run_id = ${runId} order by requested_at asc`;
  return rows.map(mapControlRequest);
}

export const pgliteControlStore: ControlStorePort = {
  loadAgentRun,
  saveAgentRun,
  insertAgentRunEvent,
  createControlRequest,
  saveControlRequest,
  loadPendingControlRequests,
  loadControlRequest,
  audit,
};

function mapRuntimeMessage(r: Row): RuntimeMessage {
  return {
    id: str(r.id),
    senderId: str(r.sender_id),
    recipientId: str(r.recipient_id),
    type: str(r.type) as RuntimeMessage["type"],
    priority: str(r.priority, "NORMAL") as RuntimeMessage["priority"],
    content: str(r.content),
    taskId: strOrNull(r.task_id),
    agentRunId: strOrNull(r.agent_run_id),
    parentMessageId: strOrNull(r.parent_message_id),
    deliveryState: str(r.delivery_state, "QUEUED") as RuntimeMessage["deliveryState"],
    createdAt: iso(r.created_at),
    deliveredAt: isoOrNull(r.delivered_at),
    acknowledgedAt: isoOrNull(r.acknowledged_at),
    handledAt: isoOrNull(r.handled_at),
  };
}

export async function enqueueMessage(message: RuntimeMessage): Promise<void> {
  const sql = await getSql();
  await sql`insert into runtime_messages (
      id, sender_id, recipient_id, type, priority, content, task_id, agent_run_id,
      parent_message_id, delivery_state, created_at, delivered_at, acknowledged_at, handled_at
    ) values (
      ${message.id}, ${message.senderId}, ${message.recipientId}, ${message.type}, ${message.priority},
      ${message.content}, ${message.taskId}, ${message.agentRunId}, ${message.parentMessageId},
      ${message.deliveryState}, ${message.createdAt}, ${message.deliveredAt}, ${message.acknowledgedAt}, ${message.handledAt}
    )`;
}

export async function saveMessage(message: RuntimeMessage): Promise<void> {
  const sql = await getSql();
  await sql`update runtime_messages set
      delivery_state = ${message.deliveryState},
      delivered_at = ${message.deliveredAt},
      acknowledged_at = ${message.acknowledgedAt},
      handled_at = ${message.handledAt}
    where id = ${message.id}`;
}

export async function loadMessage(id: string): Promise<RuntimeMessage | null> {
  const sql = await getSql();
  const rows = await sql`select * from runtime_messages where id = ${id}`;
  return rows[0] ? mapRuntimeMessage(rows[0]) : null;
}

/** Agent-scoped messages (agent_run_id null, addressed to the run's agent in
 *  general) plus messages scoped specifically to this run — both QUEUED only.
 *  (Phase D Slice 4 §21: run-scoped vs agent-scoped delivery targeting.) */
export async function loadQueuedMessagesForRun(recipientId: string, agentRunId: string): Promise<RuntimeMessage[]> {
  const sql = await getSql();
  const rows = await sql`select * from runtime_messages
    where recipient_id = ${recipientId}
      and delivery_state = ${"QUEUED"}
      and (agent_run_id is null or agent_run_id = ${agentRunId})
    order by created_at asc`;
  return rows.map(mapRuntimeMessage);
}

export const pgliteMailboxStore: MailboxStorePort = {
  loadAgentRun,
  enqueueMessage,
  saveMessage,
  loadMessage,
  loadQueuedMessagesForRun,
  audit,
};

/* ---------------------------------------------------------------------------
 * Organizational hierarchy + authority engine persistence (Phase D Slice 4.5).
 * Reuses the existing agents/teams/departments/actors tables — no parallel org
 * repository (Phase D Slice 4.5 §43). `agents.authority_level` is nullable
 * (added additively in migration 0010); a NULL value defaults to a role-derived
 * rank here rather than requiring every seeded/historical agent row to be
 * backfilled (Phase D Slice 4.5 §64: additive migration, safe defaults). */

const DEFAULT_AUTHORITY_LEVEL_BY_ROLE: { pattern: RegExp; level: number }[] = [
  { pattern: /\bowner\b|\bboard\b/i, level: 50 },
  { pattern: /\bceo\b/i, level: 40 },
  { pattern: /\bcto\b|\bcfo\b|\bcoo\b|\bcio\b/i, level: 35 },
  { pattern: /\bhead\b|\bdirector\b|department/i, level: 30 },
  { pattern: /\bmanager\b|\blead\b/i, level: 10 },
];

function defaultAuthorityLevelForRole(role: string): number {
  for (const { pattern, level } of DEFAULT_AUTHORITY_LEVEL_BY_ROLE) {
    if (pattern.test(role)) return level;
  }
  return 0;
}

interface OrgActorRow extends Row {
  id: unknown;
  company_id: unknown;
  type: unknown;
  name: unknown;
  role: unknown;
  department_id: unknown;
  team_id: unknown;
  manager_id: unknown;
  authority_level: unknown;
}

function mapOrganizationalActor(r: OrgActorRow): OrganizationalActor {
  const role = str(r.role, "");
  return {
    id: str(r.id),
    companyId: str(r.company_id),
    type: str(r.type, "agent") as OrganizationalActor["type"],
    name: str(r.name),
    role,
    departmentId: strOrNull(r.department_id),
    teamId: strOrNull(r.team_id),
    managerId: strOrNull(r.manager_id),
    authorityLevel: r.authority_level == null ? defaultAuthorityLevelForRole(role) : Number(r.authority_level),
  };
}

/** An agent's OrganizationalActor, joined to its team's department (agents
 *  carry team_id/manager_id directly; department_id is derived through teams,
 *  matching the real schema rather than duplicating department_id onto agents). */
async function loadAgentOrgActor(id: string): Promise<OrganizationalActor | null> {
  const sql = await getSql();
  const rows = await sql`select a.id, a.company_id, ${"agent"} as type, a.name, a.role,
      t.department_id as department_id, a.team_id, a.manager_id, a.authority_level
    from agents a
    left join teams t on t.id = a.team_id
    where a.id = ${id}`;
  return rows[0] ? mapOrganizationalActor(rows[0] as OrgActorRow) : null;
}

/** A human actor has no agents row and sits outside the reporting chain. Its
 *  authority is its user's membership in the organization that owns the company:
 *  no user or no membership means none. */
const HUMAN_ORG_ACTORS = `select a.id, a.company_id, a.name, m.role
  from actors a
  join companies c on c.id = a.company_id
  left join organization_members m on m.organization_id = c.organization_id and m.user_id = a.user_id
  where a.type = 'human'`;

function mapHumanOrgActor(row: Row): OrganizationalActor {
  return {
    id: str(row.id),
    companyId: str(row.company_id),
    type: "human",
    name: str(row.name),
    role: str(row.role, "none"),
    departmentId: null,
    teamId: null,
    managerId: null,
    authorityLevel: authorityLevelOf(row.role),
  };
}

async function loadHumanOrgActor(id: string): Promise<OrganizationalActor | null> {
  const sql = await getSql();
  const rows = await sql.query<Row>(`${HUMAN_ORG_ACTORS} and a.id = $1`, [id]);
  return rows[0] ? mapHumanOrgActor(rows[0]) : null;
}

export async function loadOrgActor(id: string): Promise<OrganizationalActor | null> {
  return (await loadAgentOrgActor(id)) ?? (await loadHumanOrgActor(id));
}

export async function listOrgActorsForCompany(companyId: string): Promise<OrganizationalActor[]> {
  const sql = await getSql();
  const agentRows = await sql`select a.id, a.company_id, ${"agent"} as type, a.name, a.role,
      t.department_id as department_id, a.team_id, a.manager_id, a.authority_level
    from agents a
    left join teams t on t.id = a.team_id
    where a.company_id = ${companyId}`;
  const humanRows = await sql.query<Row>(`${HUMAN_ORG_ACTORS} and a.company_id = $1`, [companyId]);
  const agents = agentRows.map((r) => mapOrganizationalActor(r as OrgActorRow));
  return [...agents, ...humanRows.map(mapHumanOrgActor)];
}

export const pgliteHierarchyStore: HierarchyStorePort = {
  loadOrgActor,
  listOrgActorsForCompany,
};

function mapAuthorityPolicy(rows: Row[]): AuthorityPolicy[] {
  return rows.map((r) => ({
    level: str(r.level) as AuthorityPolicyLevel,
    scopeId: str(r.scope_id),
    grants: [
      {
        action: str(r.action) as AuthorityAction,
        effect: str(r.effect) as AuthorityGrant["effect"],
        scope: r.scope_relationships ? fromJson<OrgRelationship[]>(r.scope_relationships, []) : undefined,
      },
    ],
  }));
}

export async function loadAuthorityPolicies(companyId: string): Promise<AuthorityPolicy[]> {
  const sql = await getSql();
  const rows = await sql`select * from authority_policies where company_id = ${companyId}`;
  return mapAuthorityPolicy(rows);
}

export async function createAuthorityPolicy(input: {
  companyId: string;
  level: AuthorityPolicyLevel;
  scopeId: string;
  action: AuthorityAction;
  effect: "allow" | "deny";
  scopeRelationships?: OrgRelationship[];
}): Promise<void> {
  const sql = await getSql();
  await sql`insert into authority_policies (id, company_id, level, scope_id, action, effect, scope_relationships)
    values (${newId("apol")}, ${input.companyId}, ${input.level}, ${input.scopeId}, ${input.action}, ${input.effect},
      ${input.scopeRelationships ? toJson(input.scopeRelationships) : null})`;
}

export const pgliteAuthorityStore: AuthorityStorePort = {
  loadOrgActor,
  listOrgActorsForCompany,
  loadAuthorityPolicies,
};

/* ---------------------------------------------------------------------------
 * Skill / policy runtime (Phase D Slice 5). Reads the existing skills /
 * skill_assignments tables (owned by lib/os/store.ts's demo seeding); writes
 * only to skill_conflicts, using the additive run_id/fingerprint/
 * resolution_source/resolved_at columns from migration 0011. Does not
 * duplicate any repository lib/os/store.ts already provides.
 * ------------------------------------------------------------------------- */

/** Scope priority ladder, restricted to the scopes that actually exist in
 *  persisted skill_assignments data (Phase D Slice 5 §8) — replaces the dead,
 *  unused `SCOPE_RANK`/`scopeRank` in lib/os/skills.ts rather than leaving two
 *  competing orderings. `priority` is not itself a persisted column (the
 *  original BACKEND_SKILLS seed objects carried it in-memory only); scope is
 *  the one persisted signal, so priority is derived from it deterministically. */
const SKILL_SCOPE_PRIORITY: Record<string, number> = { company: 80, project: 50, repository: 40, agent: 30 };

function mapSkillPackage(r: Row): SkillPackage {
  const manifest = fromJson<{ rules?: SkillRule[] }>(r.manifest, {});
  const scope = str(r.scope, "company");
  return {
    id: str(r.id),
    slug: str(r.slug),
    name: str(r.name),
    mode: str(r.mode, "advisory") as SkillPackage["mode"],
    scope,
    kind: str(r.kind),
    priority: SKILL_SCOPE_PRIORITY[scope] ?? 0,
    rules: manifest.rules ?? [],
    instructions: str(r.skill_md ?? r.description),
  };
}

export async function loadSkillPackagesForScopes(scopes: { scopeType: SkillScopeType; scopeId: string }[]): Promise<SkillPackage[]> {
  if (!scopes.length) return [];
  const sql = await getSql();
  const seen = new Map<string, SkillPackage>();
  for (const { scopeType, scopeId } of scopes) {
    const rows = await sql`select s.*
      from skills s
      join skill_assignments sa on sa.skill_id = s.id
      where sa.scope_type = ${scopeType} and sa.scope_id = ${scopeId}`;
    for (const r of rows) {
      const pkg = mapSkillPackage(r);
      seen.set(pkg.id, pkg);
    }
  }
  return [...seen.values()];
}

function mapRuntimeSkillConflict(r: Row): RuntimeSkillConflict {
  return {
    id: str(r.id),
    runId: strOrNull(r.run_id),
    fingerprint: str(r.fingerprint),
    higherSkillId: str(r.higher_skill_id),
    lowerSkillId: str(r.lower_skill_id),
    higherScope: str(r.higher_scope),
    lowerScope: str(r.lower_scope),
    description: str(r.description),
    recommended: str(r.recommended_resolution),
    status: str(r.status, "open") as RuntimeSkillConflict["status"],
    resolutionSource: strOrNull(r.resolution_source),
    createdAt: iso(r.created_at),
    resolvedAt: isoOrNull(r.resolved_at),
  };
}

export async function findEquivalentConflict(fingerprint: string): Promise<RuntimeSkillConflict | null> {
  const sql = await getSql();
  const rows = await sql`select * from skill_conflicts where fingerprint = ${fingerprint} order by created_at desc limit 1`;
  return rows[0] ? mapRuntimeSkillConflict(rows[0]) : null;
}

export async function createConflict(conflict: RuntimeSkillConflict): Promise<void> {
  const sql = await getSql();
  await sql`insert into skill_conflicts (
      id, project_id, higher_skill_id, lower_skill_id, description, risk, recommended_resolution, status,
      run_id, fingerprint, higher_scope, lower_scope
    ) values (
      ${conflict.id}, ${null}, ${conflict.higherSkillId}, ${conflict.lowerSkillId}, ${conflict.description}, ${"high"},
      ${conflict.recommended}, ${conflict.status}, ${conflict.runId}, ${conflict.fingerprint}, ${conflict.higherScope}, ${conflict.lowerScope}
    )`;
}

export async function linkConflictToRun(conflictId: string, runId: string): Promise<void> {
  const sql = await getSql();
  await sql`update skill_conflicts set run_id = ${runId} where id = ${conflictId}`;
}

export async function loadConflictsForRun(runId: string): Promise<RuntimeSkillConflict[]> {
  const sql = await getSql();
  const rows = await sql`select * from skill_conflicts where run_id = ${runId}`;
  return rows.map(mapRuntimeSkillConflict);
}

export async function loadConflict(id: string): Promise<RuntimeSkillConflict | null> {
  const sql = await getSql();
  const rows = await sql`select * from skill_conflicts where id = ${id}`;
  return rows[0] ? mapRuntimeSkillConflict(rows[0]) : null;
}

export async function isConflictMarkedResolved(conflictId: string): Promise<boolean> {
  const sql = await getSql();
  const rows = await sql`select status from skill_conflicts where id = ${conflictId}`;
  return rows[0] ? str(rows[0].status) === "resolved" : false;
}

/** Derives the scope chain for one AgentRun: company/team come from the agent
 *  row, project/repository come from the run's task (a run with no taskId has
 *  no project/repository — those scopes simply contribute no assignments,
 *  Phase D Slice 5 §7). Not part of SkillRuntimeStorePort itself — this is
 *  AgentRun-specific wiring the runtime composition layer needs, kept here
 *  alongside the other AgentRun-adjacent queries rather than in skill-runtime.ts
 *  (which stays DB-free). */
export async function loadSkillResolutionContext(run: AgentRun): Promise<{ companyId: string; projectId: string | null; repositoryId: string | null; agentId: string } | null> {
  const sql = await getSql();
  const agentRows = await sql`select company_id from agents where id = ${run.agentId}`;
  if (!agentRows[0]) return null;
  const companyId = str(agentRows[0].company_id);

  let projectId: string | null = null;
  let repositoryId: string | null = null;
  if (run.taskId) {
    const taskRows = await sql`select project_id from tasks where id = ${run.taskId}`;
    if (taskRows[0]) {
      projectId = strOrNull(taskRows[0].project_id);
      if (projectId) {
        const repoRows = await sql`select id from repositories where project_id = ${projectId} limit 1`;
        repositoryId = repoRows[0] ? str(repoRows[0].id) : null;
      }
    }
  }
  if (!repositoryId) {
    const work = await sql`select r.id, r.project_id from agent_sessions s join repositories r on r.id = s.repository_id where s.run_id = ${run.id}`;
    if (work[0]) [projectId, repositoryId] = [str(work[0].project_id), str(work[0].id)];
  }
  return { companyId, projectId, repositoryId, agentId: run.agentId };
}

/** Agents who could take over from another: same company, same role, available. */
export async function loadReplacementCandidates(input: { previousAgentId: string }): Promise<{ id: string; role: string; companyId: string; recentFailures: number }[]> {
  const sql = await getSql();
  const rows = await sql`select a.id, a.role, a.company_id,
      (select count(*) from agent_runs r where r.agent_id = a.id and r.state = 'FAILED' and r.completed_at > now() - interval '1 day') as failures
    from agents a join agents p on p.id = ${input.previousAgentId} and p.company_id = a.company_id and lower(p.role) = lower(a.role)
    where a.id <> p.id and a.status <> 'unavailable'`;
  return rows.map((r) => ({ id: str(r.id), role: str(r.role), companyId: str(r.company_id), recentFailures: Number(r.failures) }));
}

export const pgliteSkillRuntimeStore: SkillRuntimeStorePort = {
  audit,
  loadSkillPackagesForScopes,
  findEquivalentConflict,
  createConflict,
  linkConflictToRun,
  loadConflictsForRun,
  loadConflict,
  isConflictMarkedResolved,
};

/* ---------------------------------------------------------------------------
 * Approval runtime (Phase D Slice 6). New, small table
 * (runtime_approval_requests, migration 0012) — see types.ts's Slice 6 header
 * comment for why this is deliberately not the legacy approval_requests table.
 * ------------------------------------------------------------------------- */

function mapApprovalRequest(r: Row): ApprovalRequest {
  return {
    id: str(r.id),
    companyId: str(r.company_id),
    agentRunId: str(r.agent_run_id),
    toolExecutionId: strOrNull(r.tool_execution_id),
    requestedByActorId: str(r.requested_by_actor_id),
    actionType: str(r.action_type),
    risk: str(r.risk, "medium") as ApprovalRequest["risk"],
    status: str(r.status, "PENDING") as ApprovalRequestStatus,
    requiredAuthority: strOrNull(r.required_authority),
    actionFingerprint: str(r.action_fingerprint),
    reason: strOrNull(r.reason),
    decisionReason: strOrNull(r.decision_reason),
    decidedByActorId: strOrNull(r.decided_by_actor_id),
    decisionSource: (strOrNull(r.decision_source) as ApprovalRequest["decisionSource"]) ?? null,
    requestedAt: iso(r.requested_at),
    decidedAt: isoOrNull(r.decided_at),
    expiresAt: isoOrNull(r.expires_at),
  };
}

export async function createApprovalRequest(request: ApprovalRequest): Promise<void> {
  const sql = await getSql();
  await sql`insert into runtime_approval_requests (
      id, company_id, agent_run_id, tool_execution_id, requested_by_actor_id, action_type, risk, status,
      required_authority, action_fingerprint, reason, decision_reason, decided_by_actor_id, decision_source,
      requested_at, decided_at, expires_at
    ) values (
      ${request.id}, ${request.companyId}, ${request.agentRunId}, ${request.toolExecutionId}, ${request.requestedByActorId},
      ${request.actionType}, ${request.risk}, ${request.status}, ${request.requiredAuthority}, ${request.actionFingerprint},
      ${request.reason}, ${request.decisionReason}, ${request.decidedByActorId}, ${request.decisionSource},
      ${request.requestedAt}, ${request.decidedAt}, ${request.expiresAt}
    )`;
}

export async function saveApprovalRequest(request: ApprovalRequest): Promise<void> {
  const sql = await getSql();
  await sql`update runtime_approval_requests set
      status = ${request.status},
      decision_reason = ${request.decisionReason},
      decided_by_actor_id = ${request.decidedByActorId},
      decision_source = ${request.decisionSource},
      decided_at = ${request.decidedAt}
    where id = ${request.id}`;
}

export async function loadApprovalRequest(id: string): Promise<ApprovalRequest | null> {
  const sql = await getSql();
  const rows = await sql`select * from runtime_approval_requests where id = ${id}`;
  return rows[0] ? mapApprovalRequest(rows[0]) : null;
}

export async function listPendingApprovalsForRun(agentRunId: string): Promise<ApprovalRequest[]> {
  const sql = await getSql();
  const rows = await sql`select * from runtime_approval_requests where agent_run_id = ${agentRunId} and status = ${"PENDING"}`;
  return rows.map(mapApprovalRequest);
}

/** Pending approvals whose expiresAt has already passed, cursor-bounded
 *  (Phase D Slice 8 §22/§21) — feeds approval.expiry.sweep, which then calls
 *  the existing, unmodified ApprovalRuntime.expireIfPastDue per id. */
export async function listExpiredPendingApprovals(limit: number): Promise<ApprovalRequest[]> {
  const sql = await getSql();
  const rows = await sql`select * from runtime_approval_requests
    where status = ${"PENDING"} and expires_at is not null and expires_at < now()
    order by expires_at asc limit ${limit}`;
  return rows.map(mapApprovalRequest);
}

/** Atomic conditional claim (Phase D Slice 6 §45): the WHERE clause only ever
 *  matches a row still PENDING, so two concurrent decisions race at the
 *  database, not in application code — the loser's UPDATE affects zero rows
 *  and this returns null rather than silently overwriting the winner. */
export async function tryClaimPending(
  id: string,
  patch: Pick<ApprovalRequest, "status" | "decidedByActorId" | "decisionSource" | "decisionReason" | "decidedAt">,
): Promise<ApprovalRequest | null> {
  const sql = await getSql();
  const rows = await sql`update runtime_approval_requests set
      status = ${patch.status},
      decided_by_actor_id = ${patch.decidedByActorId},
      decision_source = ${patch.decisionSource},
      decision_reason = ${patch.decisionReason},
      decided_at = ${patch.decidedAt}
    where id = ${id} and status = ${"PENDING"}
    returning *`;
  return rows[0] ? mapApprovalRequest(rows[0]) : null;
}

export const pgliteApprovalStore: ApprovalRuntimeStorePort = {
  audit,
  createApprovalRequest,
  saveApprovalRequest,
  loadApprovalRequest,
  listPendingApprovalsForRun,
  tryClaimPending,
};

/* ---------------------------------------------------------------------------
 * Runtime Supervisor + Agent Health (Phase D Slice 7). Snapshot + significant-
 * event persistence only (migration 0013) — recovery attempts reuse AgentRun
 * history (parentRunId/attempt/metadata) rather than a third parallel table.
 * ------------------------------------------------------------------------- */

function mapAgentHealth(r: Row): AgentHealth {
  return {
    runId: str(r.run_id),
    status: str(r.status, "HEALTHY") as AgentHealthStatus,
    lastHeartbeatAt: isoOrNull(r.last_heartbeat_at),
    lastProgressAt: isoOrNull(r.last_progress_at),
    consecutiveFailures: Number(r.consecutive_failures ?? 0),
    toolCalls: Number(r.tool_calls ?? 0),
    repeatedActionCount: Number(r.repeated_action_count ?? 0),
    elapsedMs: 0, // always recomputed at observation time, never trusted from storage
    inputTokens: Number(r.input_tokens ?? 0),
    outputTokens: Number(r.output_tokens ?? 0),
    estimatedCost: Number(r.estimated_cost ?? 0),
    reasonCode: (strOrNull(r.reason_code) as HealthReasonCode | RecoveryFailureCategory | null) ?? null,
    observedAt: iso(r.observed_at),
  };
}

export async function getAgentHealth(runId: string): Promise<AgentHealth | null> {
  const sql = await getSql();
  const rows = await sql`select * from agent_health where run_id = ${runId}`;
  return rows[0] ? mapAgentHealth(rows[0]) : null;
}

export async function upsertAgentHealth(health: AgentHealth): Promise<void> {
  const sql = await getSql();
  await sql`insert into agent_health (
      run_id, status, last_heartbeat_at, last_progress_at, consecutive_failures,
      tool_calls, repeated_action_count, input_tokens, output_tokens, estimated_cost,
      reason_code, observed_at
    ) values (
      ${health.runId}, ${health.status}, ${health.lastHeartbeatAt}, ${health.lastProgressAt}, ${health.consecutiveFailures},
      ${health.toolCalls}, ${health.repeatedActionCount}, ${health.inputTokens}, ${health.outputTokens}, ${health.estimatedCost},
      ${health.reasonCode}, ${health.observedAt}
    )
    on conflict (run_id) do update set
      status = excluded.status,
      last_heartbeat_at = excluded.last_heartbeat_at,
      last_progress_at = excluded.last_progress_at,
      consecutive_failures = excluded.consecutive_failures,
      tool_calls = excluded.tool_calls,
      repeated_action_count = excluded.repeated_action_count,
      input_tokens = excluded.input_tokens,
      output_tokens = excluded.output_tokens,
      estimated_cost = excluded.estimated_cost,
      reason_code = excluded.reason_code,
      observed_at = excluded.observed_at`;
}

export async function recordHealthEvent(
  runId: string,
  fromStatus: AgentHealthStatus | null,
  toStatus: AgentHealthStatus,
  reasonCode: HealthReasonCode | RecoveryFailureCategory | null,
  detail: string,
): Promise<void> {
  const sql = await getSql();
  await sql`insert into agent_health_events (id, run_id, from_status, to_status, reason_code, detail)
    values (${newId("ahev")}, ${runId}, ${fromStatus}, ${toStatus}, ${reasonCode}, ${detail})`;
}

function mapRecentAction(r: Row): RecentAction {
  return { runId: str(r.run_id), fingerprint: str(r.fingerprint), at: iso(r.created_at) };
}

export async function recordAction(runId: string, fingerprint: string, at: string, windowSize: number): Promise<RecentAction[]> {
  const sql = await getSql();
  await sql`insert into agent_recent_actions (id, run_id, fingerprint, created_at) values (${newId("ract")}, ${runId}, ${fingerprint}, ${at})`;
  // Trim to the configured window so this table never grows unbounded per run.
  await sql`delete from agent_recent_actions where run_id = ${runId} and id not in (
      select id from agent_recent_actions where run_id = ${runId} order by created_at desc limit ${windowSize}
    )`;
  const rows = await sql`select * from agent_recent_actions where run_id = ${runId} order by created_at desc limit ${windowSize}`;
  return rows.map(mapRecentAction).reverse();
}

export async function getRecentActions(runId: string, windowSize: number): Promise<RecentAction[]> {
  const sql = await getSql();
  const rows = await sql`select * from agent_recent_actions where run_id = ${runId} order by created_at desc limit ${windowSize}`;
  return rows.map(mapRecentAction).reverse();
}

/** Atomic conditional claim (Phase D Slice 7 §47/§48) — same pattern as
 *  tryClaimPending: a plain insert with a primary key on recovery_key means
 *  only the first concurrent caller succeeds; the loser's insert violates the
 *  PK and is caught here, returning false rather than throwing. */
export async function tryClaimRecovery(recoveryKey: string, runId: string, reasonCode: string): Promise<boolean> {
  const sql = await getSql();
  try {
    await sql`insert into agent_recovery_claims (recovery_key, run_id, reason_code) values (${recoveryKey}, ${runId}, ${reasonCode})`;
    return true;
  } catch {
    return false;
  }
}

export async function countRecentRecoveryAttempts(taskId: string, sinceIso: string): Promise<number> {
  const sql = await getSql();
  const rows = await sql`select count(*) as n from agent_runs
    where task_id = ${taskId} and created_at >= ${sinceIso} and metadata::text like ${"%recoveryReason%"}`;
  return rows[0] ? Number(rows[0].n) : 0;
}

export const pgliteHealthStore: AgentHealthStorePort = {
  audit,
  getAgentHealth,
  upsertAgentHealth,
  recordHealthEvent,
  recordAction,
  getRecentActions,
  tryClaimRecovery,
  countRecentRecoveryAttempts,
};

/* ---------------------------------------------------------------------------
 * Durable background jobs + worker leases (Phase D Slice 8). New table
 * (runtime_jobs, migration 0014). A worker process is disposable; this table
 * is the durable unit of work — see types.ts's Slice 8 header comment.
 * ------------------------------------------------------------------------- */

function mapBackgroundJob(r: Row): BackgroundJob {
  return {
    id: str(r.id),
    type: str(r.type),
    state: str(r.state, "QUEUED") as BackgroundJobState,
    payload: fromJson(r.payload, {}),
    ownerType: strOrNull(r.owner_type),
    ownerId: strOrNull(r.owner_id),
    agentRunId: strOrNull(r.agent_run_id),
    workflowRunId: strOrNull(r.workflow_run_id),
    taskId: strOrNull(r.task_id),
    priority: str(r.priority, "NORMAL") as JobPriority,
    attempt: Number(r.attempt ?? 0),
    maxAttempts: Number(r.max_attempts ?? 5),
    availableAt: iso(r.available_at),
    leaseOwner: strOrNull(r.lease_owner),
    leaseExpiresAt: isoOrNull(r.lease_expires_at),
    leaseToken: Number(r.lease_token ?? 0),
    startedAt: isoOrNull(r.started_at),
    completedAt: isoOrNull(r.completed_at),
    lastErrorCode: strOrNull(r.last_error_code),
    lastErrorMessage: strOrNull(r.last_error_message),
    idempotencyKey: strOrNull(r.idempotency_key),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
    deadLetteredAt: isoOrNull(r.dead_lettered_at),
  };
}

export async function enqueueJob(input: EnqueueJobInput): Promise<BackgroundJob> {
  const sql = await getSql();
  const now = new Date().toISOString();
  const id = newId("job");
  await sql`insert into runtime_jobs (
      id, type, state, payload, owner_type, owner_id, agent_run_id, workflow_run_id, task_id,
      priority, attempt, max_attempts, available_at, lease_token, idempotency_key, created_at, updated_at
    ) values (
      ${id}, ${input.type}, ${"QUEUED"}, ${toJson(input.payload)}, ${input.ownerType ?? null}, ${input.ownerId ?? null},
      ${input.agentRunId ?? null}, ${input.workflowRunId ?? null}, ${input.taskId ?? null},
      ${input.priority ?? "NORMAL"}, ${0}, ${input.maxAttempts ?? 5}, ${input.availableAt ?? now}, ${0},
      ${input.idempotencyKey ?? null}, ${now}, ${now}
    )`;
  const job = await loadJob(id);
  return job!;
}

export async function loadJob(id: string): Promise<BackgroundJob | null> {
  const sql = await getSql();
  const rows = await sql`select * from runtime_jobs where id = ${id}`;
  return rows[0] ? mapBackgroundJob(rows[0]) : null;
}

export async function loadJobByIdempotencyKey(key: string): Promise<BackgroundJob | null> {
  const sql = await getSql();
  const rows = await sql`select * from runtime_jobs where idempotency_key = ${key}`;
  return rows[0] ? mapBackgroundJob(rows[0]) : null;
}

/** Atomic claim (Phase D Slice 8 §6/§9/§10/§39): find the single best
 *  eligible candidate (QUEUED-and-available, OR CLAIMED/RUNNING-with-expired-
 *  lease, ordered priority desc / availableAt asc / createdAt asc, §44), then
 *  a conditional UPDATE re-checks the same eligibility at write time and
 *  bumps lease_token — the select is advisory, the UPDATE's WHERE clause is
 *  what actually prevents two workers from both winning the same row. On a
 *  lost race (another worker updated it between select and update), retries
 *  against the next candidate rather than giving up immediately. */
export async function claimNextJob(workerId: string, now: string, leaseDurationMs: number): Promise<ClaimedJob | null> {
  const sql = await getSql();
  const leaseExpiresAt = new Date(Date.parse(now) + leaseDurationMs).toISOString();

  for (let i = 0; i < 5; i++) {
    const candidates = await sql`select id, priority from runtime_jobs
      where (state = 'QUEUED' and available_at <= ${now})
         or (state in ('CLAIMED', 'RUNNING') and lease_expires_at is not null and lease_expires_at < ${now})
      order by
        case priority when 'CRITICAL' then 4 when 'HIGH' then 3 when 'NORMAL' then 2 when 'LOW' then 1 else 0 end desc,
        available_at asc, created_at asc
      limit 1`;
    const candidate = candidates[0];
    if (!candidate) return null;
    const candidateId = str(candidate.id);

    // Every successful claim consumes one execution attempt (§41) — a
    // first-time QUEUED claim is "attempt 1 starting" just as much as a
    // lease-expiry reclaim is "attempt N+1 starting after the prior worker
    // presumably died mid-execution." completeJob/failJob never touch
    // `attempt` themselves; this is the one place it changes.
    const rows = await sql`update runtime_jobs set
        state = 'CLAIMED',
        lease_owner = ${workerId},
        lease_expires_at = ${leaseExpiresAt},
        lease_token = lease_token + 1,
        attempt = attempt + 1,
        updated_at = ${now}
      where id = ${candidateId}
        and (
          (state = 'QUEUED' and available_at <= ${now})
          or (state in ('CLAIMED', 'RUNNING') and lease_expires_at is not null and lease_expires_at < ${now})
        )
      returning *`;
    if (rows[0]) {
      const job = mapBackgroundJob(rows[0]);
      return { job, leaseToken: job.leaseToken };
    }
    // Lost the race for this candidate — loop and try the next-best one.
  }
  return null;
}

export async function renewLease(jobId: string, workerId: string, leaseToken: number, leaseExpiresAt: string): Promise<boolean> {
  const sql = await getSql();
  const rows = await sql`update runtime_jobs set lease_expires_at = ${leaseExpiresAt}
    where id = ${jobId} and lease_owner = ${workerId} and lease_token = ${leaseToken}
      and state in ('CLAIMED', 'RUNNING')
    returning id`;
  return rows.length > 0;
}

export async function completeJob(jobId: string, workerId: string, leaseToken: number, result: Record<string, unknown> | undefined, completedAt: string): Promise<boolean> {
  const sql = await getSql();
  const rows = await sql`update runtime_jobs set
      state = 'SUCCEEDED',
      completed_at = ${completedAt},
      lease_owner = null,
      lease_expires_at = null,
      updated_at = ${completedAt}
    where id = ${jobId} and lease_owner = ${workerId} and lease_token = ${leaseToken}
      and state in ('CLAIMED', 'RUNNING')
    returning id`;
  void result; // result summaries are not persisted as a separate column in V1 — audit carries the human-readable outcome
  return rows.length > 0;
}

export async function failJob(
  jobId: string,
  workerId: string,
  leaseToken: number,
  outcome: Extract<JobExecutionOutcome, { status: "failed" }>,
  at: string,
  nextAvailableAt: string | null,
  deadLetter: boolean,
): Promise<boolean> {
  const sql = await getSql();
  if (deadLetter) {
    const rows = await sql`update runtime_jobs set
        state = 'DEAD_LETTER',
        last_error_code = ${outcome.code},
        last_error_message = ${outcome.message},
        lease_owner = null,
        lease_expires_at = null,
        dead_lettered_at = ${at},
        updated_at = ${at}
      where id = ${jobId} and lease_owner = ${workerId} and lease_token = ${leaseToken}
        and state in ('CLAIMED', 'RUNNING')
      returning id`;
    return rows.length > 0;
  }
  const rows = await sql`update runtime_jobs set
      state = 'QUEUED',
      last_error_code = ${outcome.code},
      last_error_message = ${outcome.message},
      available_at = ${nextAvailableAt},
      lease_owner = null,
      lease_expires_at = null,
      updated_at = ${at}
    where id = ${jobId} and lease_owner = ${workerId} and lease_token = ${leaseToken}
      and state in ('CLAIMED', 'RUNNING')
    returning id`;
  return rows.length > 0;
}

export async function cancelJob(id: string, actor: string, reason?: string): Promise<BackgroundJob | null> {
  const sql = await getSql();
  const at = new Date().toISOString();
  const rows = await sql`update runtime_jobs set
      state = 'CANCELLED',
      lease_owner = null,
      lease_expires_at = null,
      updated_at = ${at}
    where id = ${id} and state in ('QUEUED', 'CLAIMED', 'RETRY_WAIT')
    returning *`;
  void actor;
  void reason;
  return rows[0] ? mapBackgroundJob(rows[0]) : null;
}

export async function listJobsByState(state: BackgroundJobState, limit: number): Promise<BackgroundJob[]> {
  const sql = await getSql();
  const rows = await sql`select * from runtime_jobs where state = ${state} order by updated_at desc limit ${limit}`;
  return rows.map(mapBackgroundJob);
}

export async function countJobsByState(state: BackgroundJobState): Promise<number> {
  const sql = await getSql();
  const rows = await sql`select count(*) as n from runtime_jobs where state = ${state}`;
  return rows[0] ? Number(rows[0].n) : 0;
}

export const pgliteJobStore: JobQueuePort = {
  audit,
  enqueue: enqueueJob,
  loadJob,
  loadJobByIdempotencyKey,
  claimNextJob,
  renewLease,
  completeJob,
  failJob,
  cancelJob,
  listJobsByState,
  countJobsByState,
};

/** Idempotent recurring-schedule enqueue (Phase D Slice 8 §48): only the
 *  first caller for a given schedule key within its own bookkeeping row
 *  actually enqueues; concurrent/duplicate scheduler ticks are no-ops. This
 *  is intentionally simpler than a distributed lock — a plain unique-PK
 *  insert on (schedule_key), same pattern as tryClaimRecovery. */
export async function tryClaimSchedule(scheduleKey: string, jobType: string): Promise<boolean> {
  const sql = await getSql();
  try {
    await sql`insert into runtime_job_schedules (schedule_key, job_type) values (${scheduleKey}, ${jobType})`;
    return true;
  } catch {
    return false;
  }
}
