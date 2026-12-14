import type { OrganizationalActor, OrgRelationship, OrgValidationIssue } from "./runtime-types.ts";

/** Pure org-graph traversal: manager chains, relationship classification, and
 *  structural validation. No DB access here (Phase D Slice 4.5 §41/§44) — callers
 *  load the actor set once (via HierarchyStorePort) and pass it in. The graph is
 *  small (one company's worth of agents/humans), so plain in-memory traversal is
 *  sufficient; no graph database, no caching layer. */

function byId(actors: OrganizationalActor[]): Map<string, OrganizationalActor> {
  return new Map(actors.map((a) => [a.id, a]));
}

/** The actor's manager chain, nearest first, stopping at the first missing or
 *  already-visited manager (cycle guard — never infinite-loops even against an
 *  invalid graph that validateOrgGraph would reject). */
export function managerChain(actorId: string, actors: OrganizationalActor[]): OrganizationalActor[] {
  const map = byId(actors);
  const chain: OrganizationalActor[] = [];
  const visited = new Set<string>([actorId]);
  let current = map.get(actorId);
  while (current?.managerId) {
    const manager = map.get(current.managerId);
    if (!manager || visited.has(manager.id)) break;
    chain.push(manager);
    visited.add(manager.id);
    current = manager;
  }
  return chain;
}

export function isAncestorManager(managerId: string, actorId: string, actors: OrganizationalActor[]): boolean {
  return managerChain(actorId, actors).some((a) => a.id === managerId);
}

export function isDescendant(actorId: string, managerId: string, actors: OrganizationalActor[]): boolean {
  return isAncestorManager(managerId, actorId, actors);
}

export function isDirectReport(actorId: string, managerId: string, actors: OrganizationalActor[]): boolean {
  const map = byId(actors);
  return map.get(actorId)?.managerId === managerId;
}

/** Classify the relationship of `actor` relative to `target` — the vocabulary
 *  both the authority engine and its tests key off (Phase D Slice 4.5 §9). Order
 *  matters: self/direct manager relationships are checked before falling back to
 *  team/department proximity, since two actors can be both same-team AND in a
 *  manager relationship (a lead managing their own team). */
export function deriveRelationship(actorId: string, targetId: string, actors: OrganizationalActor[]): OrgRelationship {
  if (actorId === targetId) return "self";

  const map = byId(actors);
  const actor = map.get(actorId);
  const target = map.get(targetId);
  if (!actor || !target) return "unrelated";

  if (target.managerId === actorId) return "manager"; // actor manages target directly
  if (actor.managerId === targetId) return "direct-report"; // actor reports to target directly
  if (isAncestorManager(actorId, targetId, actors)) return "manager"; // actor is somewhere up target's chain
  if (isAncestorManager(targetId, actorId, actors)) return "direct-report"; // target is somewhere up actor's chain

  if (actor.companyId !== target.companyId) return "unrelated";

  if (actor.teamId && actor.teamId === target.teamId) return "same-team";
  if (actor.departmentId && actor.departmentId === target.departmentId) return "same-department";
  if (actor.departmentId && target.departmentId && actor.departmentId !== target.departmentId) return "cross-department";
  return "unrelated";
}

/** Relationship as seen from `target`'s point of view — e.g. deriveRelationship
 *  says a manager IS "manager" of a report; from the report's side that relation
 *  is "direct-report" or "ancestor-manager" depending on distance. Used where the
 *  authority engine needs to know "is this actor MY manager" rather than "what is
 *  my relationship TO this actor" (Phase D Slice 4.5 §13/§14: upward vs downward
 *  communication read from the sender's perspective). */
export function relationshipFromTargetPerspective(actorId: string, targetId: string, actors: OrganizationalActor[]): OrgRelationship {
  if (actorId === targetId) return "self";
  if (isDirectReport(targetId, actorId, actors)) return "direct-report"; // target reports directly to actor
  if (isDirectReport(actorId, targetId, actors)) return "manager"; // actor reports directly to target
  if (isAncestorManager(actorId, targetId, actors)) return "descendant"; // actor is somewhere above target, i.e. target is actor's descendant
  if (isAncestorManager(targetId, actorId, actors)) return "ancestor-manager"; // actor is somewhere below target, i.e. target is actor's ancestor-manager
  return deriveRelationship(actorId, targetId, actors);
}

/** Structural validation of the org graph — cycles, self-management, missing
 *  references, cross-company manager links (Phase D Slice 4.5 §10). Pure; takes
 *  the full actor set for one company (or several, to catch cross-company links). */
export function validateOrgGraph(actors: OrganizationalActor[]): OrgValidationIssue[] {
  const issues: OrgValidationIssue[] = [];
  const map = byId(actors);

  for (const actor of actors) {
    if (actor.managerId === actor.id) {
      issues.push({ code: "SELF_MANAGER", actorId: actor.id, detail: `${actor.id} is its own manager.` });
      continue;
    }
    if (actor.managerId == null) continue;

    const manager = map.get(actor.managerId);
    if (!manager) {
      issues.push({ code: "MISSING_MANAGER", actorId: actor.id, detail: `${actor.id} references missing manager ${actor.managerId}.` });
      continue;
    }
    if (manager.companyId !== actor.companyId) {
      issues.push({ code: "CROSS_COMPANY_MANAGER", actorId: actor.id, detail: `${actor.id} (company ${actor.companyId}) reports to ${manager.id} in a different company (${manager.companyId}).` });
      continue;
    }

    // Cycle detection: walk the chain; if we ever see `actor.id` again, it's a cycle.
    const visited = new Set<string>([actor.id]);
    let current: OrganizationalActor | undefined = manager;
    while (current) {
      if (visited.has(current.id)) {
        issues.push({ code: "MANAGER_CYCLE", actorId: actor.id, detail: `Manager cycle detected starting at ${actor.id} (via ${current.id}).` });
        break;
      }
      visited.add(current.id);
      current = current.managerId ? map.get(current.managerId) : undefined;
    }
  }

  return issues;
}
