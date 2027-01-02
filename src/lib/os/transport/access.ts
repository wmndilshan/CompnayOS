import { createMiddleware } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import { roleCan, type Capability, type MemberRole } from "../domain/membership.ts";

/** Who is calling and what they may touch. Every server function resolves the
 *  caller here, from the session. No function takes an actor from its input. */
export interface Caller {
  userId: string;
  /** Organization id to role. */
  memberships: ReadonlyMap<string, MemberRole>;
}

export class AccessError extends Error {
  readonly status: 403 | 404;
  constructor(status: 403 | 404) {
    super(status === 404 ? "Not found" : "Forbidden");
    this.name = "AccessError";
    this.status = status;
  }
}

export const callerMiddleware = createMiddleware({ type: "function" })
  .middleware([authMiddleware])
  .server(async ({ next, context }) => {
    const { loadMemberships } = await import("../infrastructure/identity-store.ts");
    // Where no start hook exists, as in a production build, the first request starts it.
    (await import("../application/agent-driver.ts")).agentDriver();
    const caller: Caller = { userId: context.userId, memberships: await loadMemberships(context.userId) };
    return next({ context: { caller } });
  });

/** Something in another organization answers like something that does not
 *  exist, so ids cannot be probed. */
export function requireOrg(caller: Caller, organizationId: string | null | undefined, capability: Capability): string {
  const role = organizationId ? caller.memberships.get(organizationId) : undefined;
  if (!organizationId || !role) throw new AccessError(404);
  if (!roleCan(role, capability)) throw new AccessError(403);
  return organizationId;
}

/** Tables whose rows lead to a company, each with the query that finds it. */
const COMPANY_OF = {
  company: "select id as company_id from companies where id = $1",
  agent: "select company_id from agents where id = $1",
  run: "select a.company_id from agent_runs r join agents a on a.id = r.agent_id where r.id = $1",
  approval: "select company_id from runtime_approval_requests where id = $1",
  credential: "select company_id from credentials where id = $1",
  job: "select payload::jsonb->>'companyId' as company_id from runtime_jobs where id = $1",
  knowledge: "select company_id from knowledge where id = $1",
  patch: "select a.company_id from patch_artifacts p join agent_runs r on r.id = p.agent_run_id join agents a on a.id = r.agent_id where p.id = $1",
  terminal: "select company_id from terminal_sessions where id = $1",
  repository: "select p.company_id from repositories r join projects p on p.id = r.project_id where r.id = $1",
} as const;

export interface CompanyAccess {
  companyId: string;
  organizationId: string;
  role: MemberRole;
  /** The caller's actor inside this company: what audit and authority see. */
  actorId: string;
}

export async function requireAccess(caller: Caller, kind: keyof typeof COMPANY_OF, id: string, capability: Capability): Promise<CompanyAccess> {
  const { getSql } = await import("@/lib/db");
  const sql = await getSql();
  const rows = await sql.query<{ company_id: string; organization_id: string }>(
    `select c.id as company_id, c.organization_id from companies c join (${COMPANY_OF[kind]}) t on t.company_id = c.id`,
    [id],
  );
  const organizationId = requireOrg(caller, rows[0]?.organization_id, capability);
  const { ensureHumanActor } = await import("../infrastructure/identity-store.ts");
  const companyId = rows[0].company_id;
  return { companyId, organizationId, role: caller.memberships.get(organizationId)!, actorId: await ensureHumanActor(companyId, caller.userId) };
}

/** The companies a list may draw from: one, or every one the caller belongs to. */
export async function companyScope(caller: Caller, companyId: string | undefined, capability: Capability = "read"): Promise<string[]> {
  if (companyId) return [(await requireAccess(caller, "company", companyId, capability)).companyId];
  const organizations = [...caller.memberships].filter(([, role]) => roleCan(role, capability)).map(([id]) => id);
  const { getSql } = await import("@/lib/db");
  const sql = await getSql();
  const rows = await sql.query<{ id: string }>("select id from companies where organization_id = any($1)", [organizations]);
  return rows.map((r) => r.id);
}
