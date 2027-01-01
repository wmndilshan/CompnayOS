/** What a member of an organization may do. This is the first of the separate
 *  checks: it decides which server functions a person may call. Whether that
 *  person may command a particular agent, or decide a particular approval, is
 *  still the authority engine's question (application/authority.ts). */
export const MEMBER_ROLES = ["owner", "admin", "operator", "viewer"] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];

/** read: see it. operate: run agents, decide approvals. manage: change the
 *  organization's structure and credentials. govern: members and policies. */
export type Capability = "read" | "operate" | "manage" | "govern";

const CAPABILITIES: Record<MemberRole, readonly Capability[]> = {
  owner: ["read", "operate", "manage", "govern"],
  admin: ["read", "operate", "manage"],
  operator: ["read", "operate"],
  viewer: ["read"],
};

/** Position on the authority ladder in application/authority.ts. The owner is
 *  the Human Authority Root. */
const AUTHORITY_LEVEL: Record<MemberRole, number> = { owner: 50, admin: 40, operator: 10, viewer: 0 };

export function isMemberRole(value: unknown): value is MemberRole {
  return MEMBER_ROLES.includes(value as MemberRole);
}
export function roleCan(role: MemberRole, capability: Capability): boolean {
  return CAPABILITIES[role].includes(capability);
}
export function authorityLevelOf(role: unknown): number {
  return isMemberRole(role) ? AUTHORITY_LEVEL[role] : 0;
}
