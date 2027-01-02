import { getSql } from "@/lib/db";

/** What is known about a repository beyond its files: who found it, on what
 *  evidence, who confirmed it, and whether its files have changed since. */

export interface Knowledge {
  id: string;
  repositoryId: string;
  kind: "convention" | "decision" | "pitfall";
  statement: string;
  evidence: string;
  files: { path: string; hash: string }[];
  state: "PROPOSED" | "CONFIRMED" | "RETIRED";
  proposedBy: string;
  runId: string;
  decidedBy: string | null;
}

const SHOWN = 20;

export async function propose(k: Omit<Knowledge, "state" | "decidedBy"> & { companyId: string }): Promise<boolean> {
  const sql = await getSql();
  const rows = await sql`insert into knowledge (id, company_id, repository_id, kind, statement, evidence, files, proposed_by, run_id)
    values (${k.id}, ${k.companyId}, ${k.repositoryId}, ${k.kind}, ${k.statement}, ${k.evidence}, ${JSON.stringify(k.files)}, ${k.proposedBy}, ${k.runId}) on conflict do nothing returning id`;
  return rows.length > 0;
}

export async function loadKnowledge(repositoryId: string): Promise<Knowledge[]> {
  const sql = await getSql();
  const rows = await sql`select k.*, g.name as proposer, coalesce(a.name, k.decided_by) as decider from knowledge k left join agents g on g.id = k.proposed_by left join actors a on a.id = k.decided_by
    where k.repository_id = ${repositoryId} order by k.created_at desc, k.id limit 200`;
  return rows.map((r) => ({
    id: String(r.id), repositoryId: String(r.repository_id), kind: r.kind as Knowledge["kind"], statement: String(r.statement), evidence: String(r.evidence), files: JSON.parse(String(r.files)),
    state: r.state as Knowledge["state"], proposedBy: String(r.proposer ?? r.proposed_by), runId: String(r.run_id), decidedBy: r.decider == null ? null : String(r.decider),
  }));
}

/** False when somebody else decided first. */
export async function decideKnowledge(id: string, from: Knowledge["state"], to: "CONFIRMED" | "RETIRED", actorId: string): Promise<boolean> {
  const sql = await getSql();
  return (await sql`update knowledge set state = ${to}, decided_by = ${actorId}, decided_at = now() where id = ${id} and state = ${from} returning id`).length > 0;
}

/** The confirmed facts, as a run is told them, and what colleagues in the same
 *  mission proposed, which goes no further until a person confirms it. One whose
 *  files have changed says so: it may still hold. */
export async function knownFacts(repositoryId: string, missionRunId: string, hashOf: (path: string) => Promise<string | null>): Promise<string | null> {
  const sql = await getSql();
  const mission = new Set((await sql`select run_id from agent_sessions where mission_run_id = ${missionRunId}`).map((r) => String(r.run_id)));
  // shortcut: the newest 20; choose by relevance to the objective when repositories collect more.
  const facts = (await loadKnowledge(repositoryId)).filter((k) => k.state === "CONFIRMED" || (k.state === "PROPOSED" && mission.has(k.runId))).slice(0, SHOWN);
  const lines = await Promise.all(facts.map(async (k) => {
    const changed = (await Promise.all(k.files.map(async (f) => ((await hashOf(f.path)) === f.hash ? null : f.path)))).filter(Boolean);
    return `- (${k.kind}) ${k.statement}${k.state === "PROPOSED" ? " [a colleague in this mission says so; nobody has confirmed it]" : ""}${changed.length ? ` [${changed.join(", ")} changed since; check that it still holds]` : ""}`;
  }));
  return lines.join("\n") || null;
}
