import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { getSql } from "@/lib/db";
import { newId } from "../domain/ids.ts";
import { isMemberRole, type MemberRole } from "../domain/membership.ts";
import { audit } from "./store.ts";

/** Users, their memberships, and the actor each one is inside a company.
 *  Knows a user only by id, so any sign-in system that yields a verified user
 *  id can stand in for Better Auth. */

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MIN_SETUP_CODE = 16;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

export async function loadMemberships(userId: string): Promise<Map<string, MemberRole>> {
  const sql = await getSql();
  const rows = await sql`select organization_id, role from organization_members where user_id = ${userId}`;
  return new Map(rows.filter((r) => isMemberRole(r.role)).map((r) => [String(r.organization_id), r.role as MemberRole]));
}

/** The id this user acts under in a company; made on first use. */
export async function ensureHumanActor(companyId: string, userId: string): Promise<string> {
  const sql = await getSql();
  const found = () => sql`select id from actors where company_id = ${companyId} and user_id = ${userId}`;
  const existing = await found();
  if (existing[0]) return String(existing[0].id);
  const users = await sql`select name from "user" where id = ${userId}`;
  await sql`insert into actors (id, company_id, type, name, user_id)
    values (${newId("actor")}, ${companyId}, ${"human"}, ${String(users[0]?.name ?? "Member")}, ${userId})
    on conflict do nothing`;
  return String((await found())[0].id);
}

/* --- First-time setup ---------------------------------------------------- */

const setupRef = globalThis as typeof globalThis & { __companyosSetupCode__?: string };

/** The code that lets the first person claim this installation. Without one,
 *  whoever reached the page first would become its owner. */
function setupCode(): string {
  const configured = process.env.COMPANYOS_SETUP_CODE?.trim();
  if (configured) {
    if (configured.length < MIN_SETUP_CODE) throw new Error(`COMPANYOS_SETUP_CODE must have at least ${MIN_SETUP_CODE} characters.`);
    return configured;
  }
  if (!setupRef.__companyosSetupCode__) {
    setupRef.__companyosSetupCode__ = randomBytes(18).toString("base64url");
    console.log(`[setup] No organization has an owner yet. Setup code: ${setupRef.__companyosSetupCode__}`);
  }
  return setupRef.__companyosSetupCode__;
}

export async function needsSetup(): Promise<boolean> {
  const sql = await getSql();
  const rows = await sql`select 1 from organization_members where role = ${"owner"} limit 1`;
  if (rows.length) return false;
  setupCode(); // prints it for the operator
  return true;
}

export function setupCodeMatches(given: string): boolean {
  return timingSafeEqual(Buffer.from(hash(given)), Buffer.from(hash(setupCode())));
}

/** Organizations made before memberships existed go to whoever holds the code. */
export async function claimOwnerlessOrganizations(userId: string): Promise<void> {
  const sql = await getSql();
  await sql`insert into organization_members (organization_id, user_id, role)
    select o.id, ${userId}, ${"owner"} from organizations o
    where not exists (select 1 from organization_members m where m.organization_id = o.id)
    on conflict do nothing`;
}

/** True when one person owns every organization here, so nothing instance-wide
 *  can belong to somebody else. */
export async function ownsWholeInstance(memberships: ReadonlyMap<string, MemberRole>): Promise<boolean> {
  const sql = await getSql();
  const rows = await sql`select count(*) as n from organizations`;
  const owned = [...memberships.values()].filter((role) => role === "owner").length;
  return owned > 0 && owned === Number(rows[0].n);
}

/* --- Members and invitations --------------------------------------------- */

export async function addMember(organizationId: string, userId: string, role: MemberRole): Promise<void> {
  const sql = await getSql();
  await sql`insert into organization_members (organization_id, user_id, role) values (${organizationId}, ${userId}, ${role})`;
}

export async function listMembers(organizationId: string) {
  const sql = await getSql();
  const rows = await sql`select m.user_id, m.role, m.created_at, u.name, u.email
    from organization_members m left join "user" u on u.id = m.user_id
    where m.organization_id = ${organizationId} order by m.created_at`;
  return rows.map((r) => ({ userId: String(r.user_id), role: String(r.role) as MemberRole, name: String(r.name ?? ""), email: String(r.email ?? ""), since: new Date(r.created_at as string).toISOString() }));
}

/** Changes or (with null) removes a member. An organization always keeps an
 *  owner: the check is part of the statement, so two owners cannot remove each
 *  other at the same moment and leave nobody. */
export async function setMemberRole(organizationId: string, userId: string, role: MemberRole | null, by: string): Promise<boolean> {
  const sql = await getSql();
  const locked = `with owners as (
      select user_id from organization_members where organization_id = $1 and role = 'owner' order by user_id for update
    ), ok as (select 1 where exists (select 1 from owners where user_id <> $2) or $3::text = 'owner'
      or not exists (select 1 from owners where user_id = $2))`;
  const rows = role
    ? await sql.query(`${locked} update organization_members set role = $3 where organization_id = $1 and user_id = $2 and exists (select 1 from ok) returning user_id`, [organizationId, userId, role])
    : await sql.query(`${locked} delete from organization_members where organization_id = $1 and user_id = $2 and exists (select 1 from ok) returning user_id`, [organizationId, userId, null]);
  if (rows.length) await audit(by, role ? "member.role_changed" : "member.removed", "organization", organizationId, `${userId} is now ${role ?? "not a member"}.`);
  return rows.length > 0;
}

/** Returns the code once. It cannot be read back later. */
export async function createInvite(organizationId: string, role: MemberRole, by: string): Promise<{ code: string; expiresAt: string }> {
  const sql = await getSql();
  const code = randomBytes(24).toString("base64url");
  const expiresAt = new Date(Date.now() + INVITE_TTL_MS).toISOString();
  await sql`insert into organization_invites (id, organization_id, role, token_hash, created_by, expires_at)
    values (${newId("inv")}, ${organizationId}, ${role}, ${hash(code)}, ${by}, ${expiresAt})`;
  await audit(by, "member.invited", "organization", organizationId, `Invitation for role ${role} created.`);
  return { code, expiresAt };
}

/** Uses up the code and joins, in one statement: a code can never admit two people. */
export async function acceptInvite(code: string, userId: string): Promise<{ organizationId: string; role: MemberRole } | null> {
  const sql = await getSql();
  const rows = await sql`with used as (
      update organization_invites set used_by = ${userId}, used_at = now()
      where token_hash = ${hash(code)} and used_at is null and expires_at > now()
        and not exists (select 1 from organization_members m where m.organization_id = organization_invites.organization_id and m.user_id = ${userId})
      returning organization_id, role
    ) insert into organization_members (organization_id, user_id, role)
      select organization_id, ${userId}, role from used returning organization_id, role`;
  if (!rows[0]) return null;
  const organizationId = String(rows[0].organization_id);
  await audit(userId, "member.joined", "organization", organizationId, `Joined as ${rows[0].role}.`);
  return { organizationId, role: rows[0].role as MemberRole };
}
