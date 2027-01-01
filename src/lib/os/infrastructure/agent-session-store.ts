import { getSql } from "@/lib/db";
import { newId } from "../domain/ids.ts";
import type { AgentSession, AgentSessionStore, StoredMessage, Usage } from "../application/agent-session.ts";
import { loadMessage, loadToolExecutionsForRun } from "./store.ts";

type Row = Record<string, unknown>;

const LEASE_SECONDS = 30;

function mapSession(r: Row): AgentSession {
  const json = <T>(value: unknown) => JSON.parse(String(value)) as T;
  const text = (value: unknown) => (value == null ? null : String(value));
  return {
    runId: String(r.run_id),
    companyId: String(r.company_id),
    missionRunId: String(r.mission_run_id),
    purpose: String(r.purpose),
    objective: String(r.objective),
    acceptance: String(r.acceptance),
    repositoryId: text(r.repository_id),
    baseCommit: text(r.base_commit),
    startedBy: String(r.started_by),
    strategy: String(r.strategy) as AgentSession["strategy"],
    limits: json(r.limits),
    missionLimits: json(r.mission_limits),
    plan: json(r.plan),
    compactedBefore: Number(r.compacted_before),
    rejectedCompletions: Number(r.rejected_completions),
    waiting: Boolean(r.waiting),
    result: r.result == null ? null : json(r.result),
  };
}

/** `column` is one of two literals below, never input. */
async function usageBy(column: "run_id" | "mission_run_id", id: string): Promise<Usage> {
  const sql = await getSql();
  const rows = await sql.query(
    `select
      (select count(*) from model_calls where ${column} = $1) as model_calls,
      (select coalesce(sum(input_tokens), 0) from model_calls where ${column} = $1) as input_tokens,
      (select coalesce(sum(cached_tokens), 0) from model_calls where ${column} = $1) as cached_tokens,
      (select coalesce(sum(output_tokens), 0) from model_calls where ${column} = $1) as output_tokens,
      (select coalesce(sum(cost_micro_usd), 0) from model_calls where ${column} = $1) as cost,
      (select count(*) from tool_executions t join agent_sessions s on s.run_id = t.run_id where s.${column} = $1) as tool_calls,
      (select coalesce(sum(active_ms), 0) from agent_sessions where ${column} = $1) as active_ms`,
    [id],
  );
  const r = rows[0] as Row;
  return {
    modelCalls: Number(r.model_calls),
    toolCalls: Number(r.tool_calls),
    inputTokens: Number(r.input_tokens),
    cachedTokens: Number(r.cached_tokens),
    outputTokens: Number(r.output_tokens),
    costMicroUsd: Number(r.cost),
    activeMs: Number(r.active_ms),
  };
}

const COLUMNS = {
  plan: "plan",
  compactedBefore: "compacted_before",
  rejectedCompletions: "rejected_completions",
  waiting: "waiting",
  result: "result",
  limits: "limits",
  missionLimits: "mission_limits",
  baseCommit: "base_commit",
} as const;

export const sqlAgentSessionStore: AgentSessionStore = {
  async insert(s) {
    const sql = await getSql();
    await sql`insert into agent_sessions (run_id, company_id, mission_run_id, purpose, objective, acceptance, repository_id, base_commit, started_by, strategy, limits, mission_limits)
      values (${s.runId}, ${s.companyId}, ${s.missionRunId}, ${s.purpose}, ${s.objective}, ${s.acceptance}, ${s.repositoryId}, ${s.baseCommit}, ${s.startedBy}, ${s.strategy}, ${JSON.stringify(s.limits)}, ${JSON.stringify(s.missionLimits)})`;
  },
  async load(runId) {
    const sql = await getSql();
    const rows = await sql`select * from agent_sessions where run_id = ${runId}`;
    return rows[0] ? mapSession(rows[0]) : null;
  },
  async save(runId, patch) {
    const entries = Object.entries(patch) as [keyof typeof COLUMNS, unknown][];
    const values = entries.map(([, v]) => (v !== null && typeof v === "object" ? JSON.stringify(v) : v));
    const sql = await getSql();
    await sql.query(`update agent_sessions set ${entries.map(([k], i) => `${COLUMNS[k]} = $${i + 2}`).join(", ")}, updated_at = now() where run_id = $1`, [runId, ...values]);
  },
  async messages(runId) {
    const sql = await getSql();
    const rows = await sql`select * from agent_session_messages where run_id = ${runId} order by seq`;
    return rows.map((r) => ({
      seq: Number(r.seq),
      role: String(r.role) as StoredMessage["role"],
      content: String(r.content),
      ...(r.tool_calls ? { toolCalls: JSON.parse(String(r.tool_calls)) } : {}),
      ...(r.tool_call_id ? { toolCallId: String(r.tool_call_id) } : {}),
      createdAt: new Date(r.created_at as string).toISOString(),
    }));
  },
  async append(runId, m, sourceMessageId) {
    const sql = await getSql();
    const rows = await sql`insert into agent_session_messages (run_id, seq, role, content, tool_calls, tool_call_id, source_message_id)
      select ${runId}, coalesce(max(seq), 0) + 1, ${m.role}, ${m.content}, ${m.toolCalls ? JSON.stringify(m.toolCalls) : null}, ${m.toolCallId ?? null}, ${sourceMessageId ?? null}
      from agent_session_messages where run_id = ${runId}
      on conflict (run_id, source_message_id) where source_message_id is not null do nothing
      returning seq`;
    return rows[0] ? Number(rows[0].seq) : null;
  },
  async recordModelCall(s, a) {
    const sql = await getSql();
    await sql`insert into model_calls (id, run_id, mission_run_id, company_id, provider, model, outcome, input_tokens, cached_tokens, output_tokens, cost_micro_usd, duration_ms)
      values (${newId("mcall")}, ${s.runId}, ${s.missionRunId}, ${s.companyId}, ${a.provider}, ${a.model}, ${a.outcome}, ${a.usage.inputTokens}, ${a.usage.cachedTokens}, ${a.usage.outputTokens}, ${a.usage.costMicroUsd}, ${Math.round(a.durationMs)})`;
  },
  usage: (runId) => usageBy("run_id", runId),
  missionUsage: (missionRunId) => usageBy("mission_run_id", missionRunId),
  async undigestedMessages(run) {
    const sql = await getSql();
    const rows = await sql`select m.id, coalesce(g.name, a.name, 'unknown') as sender_name,
        case when a.type = 'human' then 'person' when g.id = me.manager_id then 'manager' else 'colleague' end as relation
      from runtime_messages m join agents me on me.id = m.recipient_id
      left join agents g on g.id = m.sender_id left join actors a on a.id = m.sender_id
      where m.recipient_id = ${run.agentId} and m.delivery_state = 'DELIVERED' and (m.agent_run_id is null or m.agent_run_id = ${run.id})
      order by m.created_at`;
    return Promise.all(rows.map(async (r) => ({ ...(await loadMessage(String(r.id)))!, senderName: String(r.sender_name), relation: r.relation as "person" | "manager" | "colleague" })));
  },
  toolHistory: loadToolExecutionsForRun,
};

/* --- Leases: one driver for one run -------------------------------------- */

/** Runs that a driver could move on now. A waiting one needs news:
 *  a message, a request to stop, or none of its tasks still being worked on. A
 *  task that went well (RESULT, NORMAL) is no news while others are going on. */
const DRIVABLE = `r.state in ('QUEUED', 'PREPARING', 'RESOLVING_CONTEXT', 'PLANNING', 'EXECUTING', 'VALIDATING')
  and a.status <> 'unavailable'
  and (not s.waiting
    or exists (select 1 from runtime_messages m where m.recipient_id = r.agent_id and m.delivery_state in ('QUEUED', 'DELIVERED') and (m.agent_run_id is null or m.agent_run_id = r.id)
      and not (m.type = 'RESULT' and m.priority = 'NORMAL'))
    or exists (select 1 from runtime_control_requests c where c.run_id = r.id and c.status = 'PENDING')
    or not exists (select 1 from mission_tasks t where t.coordinator_run_id = r.id and t.state in ('PENDING', 'RUNNING')))`;

/** Takes the next run that may move. No company gets more than `perCompany`
 *  drivers at once, so one cannot starve the others. */
export async function claimNextRun(token: string, perCompany: number): Promise<string | null> {
  const sql = await getSql();
  const rows = await sql.query<{ run_id: string }>(
    `update agent_sessions set lease_token = $1, lease_until = now() + interval '${LEASE_SECONDS} seconds'
     where run_id = (
       select s.run_id from agent_sessions s join agent_runs r on r.id = s.run_id join agents a on a.id = r.agent_id
       where (s.lease_until is null or s.lease_until < now()) and ${DRIVABLE}
         and (select count(*) from agent_sessions o where o.company_id = s.company_id and o.lease_until > now()) < $2
       order by s.updated_at limit 1 for update of s skip locked)
     returning run_id`,
    [token, perCompany],
  );
  return rows[0]?.run_id ?? null;
}

/** Takes one particular run, whatever its state. False when a driver has it. */
export async function claimRun(runId: string, token: string): Promise<boolean> {
  const sql = await getSql();
  const rows = await sql.query(
    `update agent_sessions set lease_token = $2, lease_until = now() + interval '${LEASE_SECONDS} seconds'
     where run_id = $1 and (lease_until is null or lease_until < now()) returning run_id`,
    [runId, token],
  );
  return rows.length > 0;
}

/** Keeps the lease and books the time worked. False when it was lost. */
export async function renewRun(runId: string, token: string, workedMs: number): Promise<boolean> {
  const sql = await getSql();
  const rows = await sql.query(
    `update agent_sessions set lease_until = now() + interval '${LEASE_SECONDS} seconds', active_ms = active_ms + $3
     where run_id = $1 and lease_token = $2 returning run_id`,
    [runId, token, Math.round(workedMs)],
  );
  return rows.length > 0;
}

export async function releaseRun(runId: string, token: string, workedMs: number): Promise<void> {
  const sql = await getSql();
  await sql`update agent_sessions set lease_token = null, lease_until = null, active_ms = active_ms + ${Math.round(workedMs)}, updated_at = now() where run_id = ${runId} and lease_token = ${token}`;
}

/** Runs parked for an approval that has been decided, or has expired, while
 *  nobody carried the decision out: the process stopped in between. */
export async function settledApprovals(): Promise<{ runId: string; requestId: string }[]> {
  const sql = await getSql();
  const rows = await sql`select r.id as run_id, p.id as request_id from agent_runs r
    join agent_sessions s on s.run_id = r.id join runtime_approval_requests p on p.id = r.waiting_approval_id
    where r.state = 'WAITING_FOR_APPROVAL' and p.status <> 'PENDING' and (s.lease_until is null or s.lease_until < now()) limit 20`;
  return rows.map((r) => ({ runId: String(r.run_id), requestId: String(r.request_id) }));
}
