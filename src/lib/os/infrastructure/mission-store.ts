import { getSql } from "@/lib/db";
import type { MissionTask, OrgToolDeps } from "../application/org-tools.ts";
import { loadPatch, loadReviews } from "./workspace-manager.ts";

/** Work that runs give to other agents, and who those agents are. */

type Row = Record<string, unknown>;
const text = (value: unknown) => (value == null ? null : String(value));

export function mapTask(r: Row): MissionTask {
  return {
    id: String(r.id),
    coordinatorRunId: String(r.coordinator_run_id),
    title: String(r.title),
    objective: String(r.objective),
    acceptance: String(r.acceptance),
    agentId: String(r.agent_id),
    dependsOn: JSON.parse(String(r.depends_on)),
    reviewOf: text(r.review_of),
    replaces: text(r.replaces),
    budgetMicroUsd: r.budget_micro_usd == null ? null : Number(r.budget_micro_usd),
    state: String(r.state) as MissionTask["state"],
    runId: text(r.run_id),
    patchId: text(r.patch_id),
    summary: text(r.summary),
  };
}

/** A task whose agent became unavailable counts as running until the runtime has
 *  said who goes on with it, or its coordinator would take it for lost. */
export async function loadTasks(coordinatorRunId: string): Promise<MissionTask[]> {
  const sql = await getSql();
  const rows = await sql`select t.*, t.state = 'FAILED' and t.summary like 'The agent became unavailable%' and not exists (select 1 from runtime_messages m where m.id = 'rmsg_' || t.id) as moving
    from mission_tasks t where coordinator_run_id = ${coordinatorRunId} order by created_at, id`;
  return rows.map((r) => mapTask(r.moving ? { ...r, state: "RUNNING" } : r));
}

export async function loadTaskOfRun(runId: string): Promise<MissionTask | null> {
  const sql = await getSql();
  const rows = await sql`select * from mission_tasks where run_id = ${runId}`;
  return rows[0] ? mapTask(rows[0]) : null;
}

/** Adds the task once. Whatever waited for the task it replaces waits for the
 *  new one from then on. */
export async function addTask(t: MissionTask): Promise<void> {
  const sql = await getSql();
  await sql`insert into mission_tasks (id, coordinator_run_id, title, objective, acceptance, agent_id, depends_on, review_of, replaces, patch_id, budget_micro_usd)
    values (${t.id}, ${t.coordinatorRunId}, ${t.title}, ${t.objective}, ${t.acceptance}, ${t.agentId}, ${JSON.stringify(t.dependsOn)}, ${t.reviewOf}, ${t.replaces}, ${t.patchId}, ${t.budgetMicroUsd}) on conflict do nothing`;
  if (!t.replaces) return;
  await sql`update mission_tasks set depends_on = replace(depends_on, ${JSON.stringify(t.replaces)}, ${JSON.stringify(t.id)}), review_of = case when review_of = ${t.replaces} then ${t.id} else review_of end
    where coordinator_run_id = ${t.coordinatorRunId} and state = 'PENDING' and id <> ${t.id}`;
  await sql`update mission_tasks set state = 'REPLACED', updated_at = now() where id = ${t.replaces}`;
}

/** What is left of each budgeted part the run belongs to, its own first. */
export async function partBudgets(runId: string): Promise<{ title: string; budget: number; used: number }[]> {
  const sql = await getSql();
  const rows = await sql`select title, budget, used from part_budgets(${runId})`;
  return rows.map((r) => ({ title: String(r.title), budget: Number(r.budget), used: Number(r.used) }));
}

/** The least that is left of the mission and of every part around the run, less
 *  what the run has promised to its own unfinished parts. Parts beside those
 *  around it may use some of it first: each call is checked against all of them. */
export async function budgetLeft(runId: string): Promise<number> {
  const sql = await getSql();
  const [r] = await sql`select (m.mission_limits::json->>'costMicroUsd')::bigint as budget,
      (select coalesce(sum(c.cost_micro_usd), 0) from model_calls c where c.mission_run_id = m.run_id) as used,
      (select coalesce(sum(greatest(0, t.budget_micro_usd - (select coalesce(sum(c.cost_micro_usd), 0) from model_calls c where c.run_id in (select b.run_id from runs_below(t.run_id) b)))), 0)
        from mission_tasks t where t.coordinator_run_id = s.run_id and t.state in ('PENDING', 'RUNNING') and t.budget_micro_usd is not null) as promised
    from agent_sessions s join agent_sessions m on m.run_id = s.mission_run_id where s.run_id = ${runId}`;
  const around = (await partBudgets(runId)).map((p) => p.budget - p.used);
  return Math.min(Number(r.budget) - Number(r.used), ...around) - Number(r.promised);
}

/** What takes the place of a task may use what that has left of its budget. */
export async function restOfBudget(task: MissionTask): Promise<number | null> {
  if (task.budgetMicroUsd === null || !task.runId) return task.budgetMicroUsd;
  const own = (await partBudgets(task.runId))[0];
  return Math.max(0, own.budget - own.used);
}

/** Everything given out below a run, on all levels, with what each part has cost. */
export async function tasksBelow(runId: string): Promise<(MissionTask & { costMicroUsd: number; runState: string | null; action: string | null })[]> {
  const sql = await getSql();
  const rows = await sql`select t.*, r.state as run_state, r.current_action,
      (select coalesce(sum(c.cost_micro_usd), 0) from model_calls c where c.run_id in (select b.run_id from runs_below(t.run_id) b)) as cost
    from mission_tasks t left join agent_runs r on r.id = t.run_id
    where t.coordinator_run_id in (select b.run_id from runs_below(${runId}) b) order by t.created_at, t.id`;
  return rows.map((r) => ({ ...mapTask(r), costMicroUsd: Number(r.cost), runState: text(r.run_state), action: text(r.current_action) }));
}

export async function chain(runId: string): Promise<string[]> {
  const sql = await getSql();
  const rows = await sql`with recursive up(run_id, depth) as (select ${runId}::text, 0 union all select t.coordinator_run_id, up.depth + 1 from up join mission_tasks t on t.run_id = up.run_id where up.depth < 20)
    select r.agent_id from up join agent_runs r on r.id = up.run_id order by up.depth`;
  return rows.map((r) => String(r.agent_id));
}

export async function missionTasks(missionRunId: string): Promise<number> {
  const sql = await getSql();
  return Number((await sql`select count(*) as n from mission_tasks t join agent_sessions s on s.run_id = t.coordinator_run_id where s.mission_run_id = ${missionRunId}`)[0].n);
}

/** Everyone who worked on these runs or on what was given out below them. */
export async function authors(runIds: string[]): Promise<string[]> {
  const sql = await getSql();
  const rows = await sql`with recursive down(run_id) as (select unnest(${runIds}::text[]) union select t.run_id from down join mission_tasks t on t.coordinator_run_id = down.run_id where t.run_id is not null and t.review_of is null)
    select distinct r.agent_id from down join agent_runs r on r.id = down.run_id`;
  return rows.map((r) => String(r.agent_id));
}

/** Who can review a patch soonest: may submit reviews and is not one of `not`.
 *  Those who write no code go first, so that the others stay free for work;
 *  `preferred` are those the coordinator directs. */
export async function pickReviewer(input: { companyId: string; not: string[]; preferred: string[] }): Promise<{ id: string; name: string } | null> {
  const sql = await getSql();
  const rows = await sql`select a.id, a.name, a.tools, (select count(*) from mission_tasks t where t.agent_id = a.id and t.state in ('PENDING', 'RUNNING')) as load
    from agents a where a.company_id = ${input.companyId} and a.status <> 'unavailable' order by a.id`;
  const able = rows
    .map((r) => ({ id: String(r.id), name: String(r.name), tools: JSON.parse(String(r.tools)) as string[], load: Number(r.load) }))
    .filter((a) => a.tools.includes("review.submit") && !input.not.includes(a.id));
  const rank = (a: (typeof able)[number]) => [input.preferred.includes(a.id) ? 0 : 1, a.load, a.tools.includes("file.edit") ? 1 : 0];
  able.sort((a, b) => rank(a).map((n, i) => n - rank(b)[i]).find((d) => d !== 0) ?? 0);
  return able[0] ?? null;
}

/** The patch as reviewers and integrators see it. */
export async function loadPatchForReview(patchId: string): ReturnType<OrgToolDeps["patch"]> {
  const patch = await loadPatch(patchId);
  if (!patch) return null;
  const sql = await getSql();
  const rows = await sql`select agent_id from agent_runs where id = ${patch.agentRunId}`;
  return { id: patch.id, sha256: patch.patchSha256, authorAgentId: String(rows[0]?.agent_id), status: patch.status, files: patch.files };
}

export async function addReview(r: { id: string; patchId: string; sha256: string; reviewerActorId: string; reviewerRunId: string | null; verdict: "APPROVED" | "REJECTED"; findings: string }): Promise<void> {
  const sql = await getSql();
  await sql`insert into patch_reviews (id, patch_id, patch_sha256, reviewer_actor_id, reviewer_run_id, verdict, findings)
    values (${r.id}, ${r.patchId}, ${r.sha256}, ${r.reviewerActorId}, ${r.reviewerRunId}, ${r.verdict}, ${r.findings}) on conflict do nothing`;
}

export async function colleague(companyId: string, actorId: string): ReturnType<OrgToolDeps["colleague"]> {
  const sql = await getSql();
  const agents = await sql`select id, name, status from agents where id = ${actorId} and company_id = ${companyId}`;
  if (agents[0]) return { id: String(agents[0].id), type: "agent", name: String(agents[0].name), available: agents[0].status !== "unavailable" };
  const people = await sql`select id, name from actors where id = ${actorId} and company_id = ${companyId} and type = 'human'`;
  return people[0] ? { id: String(people[0].id), type: "human", name: String(people[0].name), available: true } : null;
}

export const missionDeps: Pick<OrgToolDeps, "colleague" | "tasks" | "chain" | "missionTasks" | "budgetLeft" | "taskOfRun" | "addTask" | "patch" | "reviews" | "addReview"> = {
  colleague,
  tasks: loadTasks,
  chain,
  missionTasks,
  budgetLeft,
  taskOfRun: loadTaskOfRun,
  addTask,
  patch: loadPatchForReview,
  reviews: loadReviews,
  addReview,
};
