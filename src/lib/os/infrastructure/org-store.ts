import { getSql } from "@/lib/db";
import { newId, isoNow } from "../domain/ids.ts";
import { toolsForRole } from "../domain/tools.ts";

/** Real organizational data store — organizations, companies, departments,
 *  teams, actors, agents. Replaces the scripted demo engine's seeded rows
 *  (lib/os/store.ts's ensureSeeded) with genuine user-created records. No
 *  fixed/hardcoded ids, no fake data: every row here is created through a
 *  real form submission and persists in the same PGLite/Neon database the
 *  formal runtime (lib/os/runtime/*) already reads from — Authority,
 *  AgentRun.agentId, and every org-graph lookup in the runtime resolve
 *  against these exact tables. */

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

/** Generic audit writer, company-scoped (real companies, not a fixed demo
 *  id) — the same `audit_events` table the runtime and the legacy demo both
 *  write to, so the Audit page shows one unified, real trail. */
export async function audit(companyId: string, actor: string, action: string, resourceType: string, resourceId: string, summary: string): Promise<void> {
  const sql = await getSql();
  await sql`insert into audit_events (id, company_id, actor_name, action, resource_type, resource_id, summary)
    values (${newId("aud")}, ${companyId}, ${actor}, ${action}, ${resourceType}, ${resourceId}, ${summary})`;
}

/** Events of these companies. `everything` adds the ones tied to no company. */
export async function loadAuditEvents(companyIds: string[], everything: boolean, limit = 200) {
  const sql = await getSql();
  const rows = await sql`select e.*, coalesce(a.name, g.name) as display_name from audit_events e
    left join actors a on a.id = e.actor_name left join agents g on g.id = e.actor_name
    where e.company_id = any(${companyIds}) or (e.company_id is null and ${everything})
    order by e.created_at desc limit ${limit}`;
  return rows.map((r) => ({
    id: str(r.id),
    companyId: str(r.company_id),
    actor: str(r.display_name ?? r.actor_name),
    actorId: str(r.actor_name),
    action: str(r.action),
    resourceType: strOrNull(r.resource_type),
    resourceId: strOrNull(r.resource_id),
    summary: str(r.summary),
    createdAt: iso(r.created_at),
  }));
}

/* --- Organizations --------------------------------------------------- */

export interface Organization {
  id: string;
  name: string;
  slug: string;
  createdAt: string;
}

function mapOrganization(r: Record<string, unknown>): Organization {
  return { id: str(r.id), name: str(r.name), slug: str(r.slug), createdAt: iso(r.created_at) };
}

export async function listOrganizations(ids: string[]): Promise<Organization[]> {
  const sql = await getSql();
  const rows = await sql`select * from organizations where id = any(${ids}) order by created_at desc`;
  return rows.map(mapOrganization);
}

export async function createOrganization(input: { name: string; slug: string }): Promise<Organization> {
  const sql = await getSql();
  const id = newId("org");
  await sql`insert into organizations (id, name, slug) values (${id}, ${input.name}, ${input.slug})`;
  return { id, name: input.name, slug: input.slug, createdAt: isoNow() };
}

/* --- Companies ---------------------------------------------------------- */

export interface Company {
  id: string;
  organizationId: string;
  name: string;
  slug: string;
  status: string;
  mission: string;
  createdAt: string;
}

function mapCompany(r: Record<string, unknown>): Company {
  return {
    id: str(r.id),
    organizationId: str(r.organization_id),
    name: str(r.name),
    slug: str(r.slug),
    status: str(r.status, "active"),
    mission: str(r.mission),
    createdAt: iso(r.created_at),
  };
}

export async function listCompanies(ids: string[]): Promise<Company[]> {
  const sql = await getSql();
  const rows = await sql`select * from companies where id = any(${ids}) order by created_at desc`;
  return rows.map(mapCompany);
}

export async function loadCompany(id: string): Promise<Company | null> {
  const sql = await getSql();
  const rows = await sql`select * from companies where id = ${id}`;
  return rows[0] ? mapCompany(rows[0]) : null;
}

export async function createCompany(input: { actor: string; organizationId: string; name: string; slug: string; mission?: string }): Promise<Company> {
  const sql = await getSql();
  const id = newId("co");
  await sql`insert into companies (id, organization_id, name, slug, mission) values (${id}, ${input.organizationId}, ${input.name}, ${input.slug}, ${input.mission ?? ""})`;
  await audit(id, input.actor, "company.created", "company", id, `Company "${input.name}" created.`);
  return { id, organizationId: input.organizationId, name: input.name, slug: input.slug, status: "active", mission: input.mission ?? "", createdAt: isoNow() };
}

/* --- Departments ---------------------------------------------------------- */

export interface Department {
  id: string;
  companyId: string;
  name: string;
  createdAt: string;
}

function mapDepartment(r: Record<string, unknown>): Department {
  return { id: str(r.id), companyId: str(r.company_id), name: str(r.name), createdAt: iso(r.created_at) };
}

export async function listDepartments(companyIds: string[]): Promise<Department[]> {
  const sql = await getSql();
  const rows = await sql`select * from departments where company_id = any(${companyIds}) order by created_at desc`;
  return rows.map(mapDepartment);
}

export async function createDepartment(input: { actor: string; companyId: string; name: string }): Promise<Department> {
  const sql = await getSql();
  const id = newId("dept");
  await sql`insert into departments (id, company_id, name) values (${id}, ${input.companyId}, ${input.name})`;
  await audit(input.companyId, input.actor, "department.created", "department", id, `Department "${input.name}" created.`);
  return { id, companyId: input.companyId, name: input.name, createdAt: isoNow() };
}

/* --- Teams ---------------------------------------------------------- */

export interface Team {
  id: string;
  companyId: string;
  departmentId: string;
  name: string;
  createdAt: string;
}

function mapTeam(r: Record<string, unknown>): Team {
  return { id: str(r.id), companyId: str(r.company_id), departmentId: str(r.department_id), name: str(r.name), createdAt: iso(r.created_at) };
}

export async function listTeams(companyIds: string[]): Promise<Team[]> {
  const sql = await getSql();
  const rows = await sql`select * from teams where company_id = any(${companyIds}) order by created_at desc`;
  return rows.map(mapTeam);
}

export async function createTeam(input: { actor: string; companyId: string; departmentId: string; name: string }): Promise<Team> {
  const sql = await getSql();
  const id = newId("team");
  await sql`insert into teams (id, company_id, department_id, name) values (${id}, ${input.companyId}, ${input.departmentId}, ${input.name})`;
  await audit(input.companyId, input.actor, "team.created", "team", id, `Team "${input.name}" created.`);
  return { id, companyId: input.companyId, departmentId: input.departmentId, name: input.name, createdAt: isoNow() };
}

/* --- Actors + Agents ---------------------------------------------------------- */

export interface Actor {
  id: string;
  companyId: string;
  type: "human" | "agent";
  name: string;
  createdAt: string;
}

export interface Agent {
  id: string;
  companyId: string;
  teamId: string | null;
  managerId: string | null;
  actorId: string;
  name: string;
  role: string;
  description: string;
  status: string;
  authorityLevel: number | null;
  createdAt: string;
  updatedAt: string;
}

function mapAgent(r: Record<string, unknown>): Agent {
  return {
    id: str(r.id),
    companyId: str(r.company_id),
    teamId: strOrNull(r.team_id),
    managerId: strOrNull(r.manager_id),
    actorId: str(r.actor_id),
    name: str(r.name),
    role: str(r.role),
    description: str(r.description),
    status: str(r.status, "idle"),
    authorityLevel: r.authority_level == null ? null : Number(r.authority_level),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

export async function listAgents(companyIds: string[]): Promise<Agent[]> {
  const sql = await getSql();
  const rows = await sql`select * from agents where company_id = any(${companyIds}) order by created_at desc`;
  return rows.map(mapAgent);
}

export async function loadAgent(id: string): Promise<Agent | null> {
  const sql = await getSql();
  const rows = await sql`select * from agents where id = ${id}`;
  return rows[0] ? mapAgent(rows[0]) : null;
}

export async function createAgent(input: {
  actor: string;
  companyId: string;
  teamId?: string | null;
  managerId?: string | null;
  name: string;
  role: string;
  description?: string;
  authorityLevel?: number | null;
}): Promise<Agent> {
  const sql = await getSql();
  const actorId = newId("actor");
  await sql`insert into actors (id, company_id, type, name) values (${actorId}, ${input.companyId}, ${"agent"}, ${input.name})`;
  const id = newId("agent");
  const tools = toolsForRole(input.role, "agent");
  await sql`insert into agents (id, company_id, team_id, manager_id, actor_id, name, role, description, authority_level, tools)
    values (${id}, ${input.companyId}, ${input.teamId ?? null}, ${input.managerId ?? null}, ${actorId}, ${input.name}, ${input.role}, ${input.description ?? ""}, ${input.authorityLevel ?? null}, ${JSON.stringify(tools)})`;
  await audit(input.companyId, input.actor, "agent.created", "agent", id, `Agent "${input.name}" (${input.role}) created.`);
  return {
    id,
    companyId: input.companyId,
    teamId: input.teamId ?? null,
    managerId: input.managerId ?? null,
    actorId,
    name: input.name,
    role: input.role,
    description: input.description ?? "",
    status: "idle",
    authorityLevel: input.authorityLevel ?? null,
    createdAt: isoNow(),
    updatedAt: isoNow(),
  };
}

export async function createHumanActor(input: { actor: string; companyId: string; name: string }): Promise<Actor> {
  const sql = await getSql();
  const id = newId("actor");
  await sql`insert into actors (id, company_id, type, name) values (${id}, ${input.companyId}, ${"human"}, ${input.name})`;
  await audit(input.companyId, input.actor, "actor.created", "actor", id, `Human actor "${input.name}" created.`);
  return { id, companyId: input.companyId, type: "human", name: input.name, createdAt: isoNow() };
}

export async function listActors(companyIds: string[]): Promise<Actor[]> {
  const sql = await getSql();
  const rows = await sql`select * from actors where company_id = any(${companyIds}) order by created_at desc`;
  return rows.map((r) => ({ id: str(r.id), companyId: str(r.company_id), type: str(r.type) as "human" | "agent", name: str(r.name), createdAt: iso(r.created_at) }));
}
