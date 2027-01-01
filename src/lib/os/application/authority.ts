import { deriveRelationship, relationshipFromTargetPerspective } from "../domain/hierarchy.ts";
import type {
  AuthorityAction,
  AuthorityDecision,
  AuthorityDecisionExplanation,
  AuthorityGrant,
  AuthorityPolicy,
  AuthorityPolicyLevel,
  AuthorityRequest,
  AuthoritySource,
  OrganizationalActor,
  OrgRelationship,
} from "../domain/runtime-types.ts";
import type { RiskLevel } from "../domain/types.ts";

/** The authority engine: "may this actor issue this organizational command
 *  against this target?" — a distinct question from the Permission Gateway's
 *  "may this tool/role run this technical effect" (permission-gateway.ts).
 *  Deliberately not merged with evaluatePermission (Phase D Slice 4.5 §6/§7):
 *  a Backend Agent can be technically permitted to run test.run yet still be
 *  organizationally forbidden from reassigning a Finance task, and the reverse
 *  can also be true. Both gates apply where relevant; neither subsumes the other. */

/** Actions that default to permissive (messaging-shaped) rather than strict-deny
 *  when no policy says otherwise — ordinary collaboration should not require every
 *  company to hand-configure "same-team MESSAGE = allow" (Phase D Slice 4.5 §29/§57).
 *  Command, delegation, control, and policy actions are NOT in this set: those
 *  require an explicit allow somewhere in the policy stack. */
const PERMISSIVE_BY_DEFAULT: ReadonlySet<AuthorityAction> = new Set(["MESSAGE_SEND", "ESCALATE", "APPROVAL_REQUEST"]);

/** Relationships in which a permissive-by-default action is allowed absent any
 *  configured policy. Cross-department informational messages are fine by
 *  default (§15/§57); command/delegation across departments is not (handled by
 *  the strict-default branch instead, which never reaches this table). */
const DEFAULT_ALLOWED_RELATIONSHIPS: ReadonlySet<OrgRelationship> = new Set([
  "self",
  "manager",
  "direct-report",
  "ancestor-manager",
  "descendant",
  "same-team",
  "same-department",
  "cross-department",
]);

/** The Human Authority Root: an organization owner. */
const OWNER_LEVEL = 50;

const POLICY_LEVEL_ORDER: readonly AuthorityPolicyLevel[] = ["company", "department", "team", "role", "actor"];

function explanation(actor: OrganizationalActor, target: OrganizationalActor, relationship: OrgRelationship): AuthorityDecisionExplanation {
  return {
    relationship,
    actorDepartmentId: actor.departmentId,
    targetDepartmentId: target.departmentId,
    actorScope: actor.departmentId ?? actor.teamId ?? null,
    targetScope: target.departmentId ?? target.teamId ?? null,
  };
}

function scopeIdFor(level: AuthorityPolicyLevel, actor: OrganizationalActor): string | null {
  switch (level) {
    case "company":
      return actor.companyId;
    case "department":
      return actor.departmentId;
    case "team":
      return actor.teamId;
    case "role":
      return actor.role;
    case "actor":
      return actor.id;
  }
}

function grantApplies(grant: AuthorityGrant, action: AuthorityAction, relationship: OrgRelationship): boolean {
  if (grant.action !== action) return false;
  if (!grant.scope || grant.scope.length === 0) return true;
  return grant.scope.includes(relationship);
}

/** Walk company → department → team → role → actor (Phase D Slice 4.5 §11).
 *  DENY at any level wins outright and short-circuits — a lower level can never
 *  silently widen a higher level's deny (§12). An ALLOW is only final once no
 *  remaining, more-specific level can still override it, so we scan every level
 *  in order and let a later (more specific) grant override an earlier ALLOW,
 *  but never override a DENY once seen. */
function evaluatePolicyStack(
  policies: AuthorityPolicy[],
  actor: OrganizationalActor,
  action: AuthorityAction,
  relationship: OrgRelationship,
): { effect: "allow" | "deny" | "unset"; sources: AuthoritySource[] } {
  const byLevel = new Map<AuthorityPolicyLevel, AuthorityPolicy[]>();
  for (const p of policies) {
    if (!byLevel.has(p.level)) byLevel.set(p.level, []);
    byLevel.get(p.level)!.push(p);
  }

  let effect: "allow" | "deny" | "unset" = "unset";
  const sources: AuthoritySource[] = [];

  for (const level of POLICY_LEVEL_ORDER) {
    const scopeId = scopeIdFor(level, actor);
    if (scopeId == null) continue;
    const levelPolicies = (byLevel.get(level) ?? []).filter((p) => p.scopeId === scopeId);
    for (const policy of levelPolicies) {
      for (const grant of policy.grants) {
        if (!grantApplies(grant, action, relationship)) continue;
        sources.push({ level, scopeId, grant });
        if (grant.effect === "deny") {
          return { effect: "deny", sources }; // DENY wins immediately — Phase D Slice 4.5 §12.
        }
        effect = "allow";
      }
    }
  }

  return { effect, sources };
}

export function evaluateAuthority(request: AuthorityRequest, policies: AuthorityPolicy[]): AuthorityDecision {
  const { actor, target, action } = request;
  const orgActors = request.orgActors ?? [actor, target];

  if (actor.companyId !== target.companyId) {
    const relationship = "unrelated" as const;
    return { decision: "DENY", reason: "CROSS_COMPANY", explanation: explanation(actor, target, relationship) };
  }

  const relationship = deriveRelationship(actor.id, target.id, orgActors);
  const fromTarget = relationshipFromTargetPerspective(actor.id, target.id, orgActors);
  const explain = explanation(actor, target, relationship);

  const { effect, sources } = evaluatePolicyStack(policies, actor, action, relationship);

  if (effect === "deny") {
    return { decision: "DENY", reason: "EXPLICIT_DENY", explanation: explain };
  }
  if (effect === "allow") {
    return { decision: "ALLOW", source: sources, explanation: explain };
  }

  // No explicit policy either way — fall back to structural defaults.
  return evaluateStructuralDefault(actor, target, action, relationship, fromTarget, explain);
}

/** Strict-by-default structural fallback when no policy row exists for this
 *  actor/action/relationship combination (Phase D Slice 4.5 §29). Ordinary
 *  messaging-shaped actions default to allow among related actors (§57);
 *  command/delegation/control/policy actions default to deny unless the
 *  relationship is clearly downward (manager → report or ancestor → descendant). */
function evaluateStructuralDefault(
  actor: OrganizationalActor,
  target: OrganizationalActor,
  action: AuthorityAction,
  relationship: OrgRelationship,
  fromTarget: OrgRelationship,
  explain: AuthorityDecisionExplanation,
): AuthorityDecision {
  if (relationship === "self") {
    return { decision: "ALLOW", source: [], explanation: explain };
  }

  // People stand outside the reporting chain, so no relationship above covers
  // them. A member directs agents below their own level; the owner directs all.
  if (actor.type === "human" && (actor.authorityLevel >= OWNER_LEVEL || (actor.authorityLevel > 0 && target.type === "agent" && actor.authorityLevel > target.authorityLevel))) {
    return { decision: "ALLOW", source: [], explanation: explain };
  }

  if (PERMISSIVE_BY_DEFAULT.has(action)) {
    if (DEFAULT_ALLOWED_RELATIONSHIPS.has(relationship)) {
      return { decision: "ALLOW", source: [], explanation: explain };
    }
    return { decision: "DENY", reason: "UNRELATED_ACTOR", explanation: explain };
  }

  // Everything else (COMMAND_SEND, TASK_ASSIGN, TASK_DELEGATE, WORKFLOW_START,
  // POLICY_PROPOSE, AGENT_PAUSE/CANCEL/TAKEOVER) requires an explicit allow
  // somewhere in the policy stack, EXCEPT the one structural case every company
  // needs to work out of the box: a manager acting on a direct report or any
  // descendant (Phase D Slice 4.5 §13: "a manager may generally be allowed to").
  const actingDownward = fromTarget === "direct-report" || fromTarget === "descendant";
  if (actingDownward) {
    return { decision: "ALLOW", source: [], explanation: explain };
  }

  if (relationship === "manager" || relationship === "ancestor-manager") {
    // Should not happen given actingDownward covers this from the other side,
    // but keep the branch explicit rather than falling through silently.
    return { decision: "ALLOW", source: [], explanation: explain };
  }

  if (relationship === "direct-report" || relationship === "descendant") {
    return { decision: "DENY", reason: "UPWARD_COMMAND", explanation: explain };
  }

  if (relationship === "cross-department") {
    if (action === "TASK_DELEGATE" || action === "COMMAND_SEND") {
      return { decision: "ESCALATE", explanation: explain };
    }
    return { decision: "DENY", reason: "CROSS_DEPARTMENT_DELEGATION", explanation: explain };
  }

  if (relationship === "same-team" || relationship === "same-department") {
    return { decision: "DENY", reason: "NO_EXPLICIT_ALLOW", explanation: explain };
  }

  return { decision: "DENY", reason: "UNRELATED_ACTOR", explanation: explain };
}

/* --- Approval decision authority (Phase D Slice 6) -------------------------
 *
 * "May this actor decide (approve/reject) a HIGH/CRITICAL-risk request for
 * that actor's run?" A distinct question from evaluateAuthority's usual
 * "direct/command" shape — the decider isn't commanding the requester, they're
 * exercising an org-position-derived authority level over the risk tier of
 * the requester's action. Reuses the same policy-stack/deny-wins machinery
 * (explicit APPROVAL_DECIDE grants still win, in either direction) but the
 * structural fallback is risk-tiered minimum authorityLevel, not relationship
 * topology — a company can always override this via explicit policy. */

/** Minimum OrganizationalActor.authorityLevel a decider needs for a given risk
 *  tier, absent any explicit APPROVAL_DECIDE policy. LOW/MEDIUM never reach
 *  approval at all (permissions.ts only requires approval for HIGH/CRITICAL) —
 *  thresholds are still defined for completeness/documentation. Mirrors the
 *  seeded DEFAULT_AUTHORITY_LEVEL_BY_ROLE ladder in runtime/store.ts (owner=50,
 *  ceo=40, cto/cfo/coo/cio=35, head/director=30, manager/lead=10, ic=0). */
const MIN_AUTHORITY_LEVEL_FOR_RISK: Record<RiskLevel, number> = {
  low: 0,
  medium: 0,
  high: 10,
  critical: 40,
};

export function evaluateApprovalAuthority(
  decider: OrganizationalActor,
  requester: OrganizationalActor,
  risk: RiskLevel,
  policies: AuthorityPolicy[],
  orgActors?: OrganizationalActor[],
): AuthorityDecision {
  const actors = orgActors ?? [decider, requester];

  if (decider.companyId !== requester.companyId) {
    return { decision: "DENY", reason: "CROSS_COMPANY", explanation: explanation(decider, requester, "unrelated") };
  }

  const relationship = decider.id === requester.id ? "self" : deriveRelationship(decider.id, requester.id, actors);
  const explain = explanation(decider, requester, relationship);

  const { effect, sources } = evaluatePolicyStack(policies, decider, "APPROVAL_DECIDE", relationship);
  if (effect === "deny") {
    return { decision: "DENY", reason: "EXPLICIT_DENY", explanation: explain };
  }
  if (effect === "allow") {
    return { decision: "ALLOW", source: sources, explanation: explain };
  }

  // Structural default: an actor never approves their own request (approval
  // is a check BY someone else — self-approval defeats the point of the gate,
  // unlike ordinary command/message actions where self is always allowed).
  if (relationship === "self") {
    return { decision: "DENY", reason: "MISSING_CAPABILITY", explanation: explain };
  }

  const required = MIN_AUTHORITY_LEVEL_FOR_RISK[risk];
  if (decider.authorityLevel >= required) {
    return { decision: "ALLOW", source: [], explanation: explain };
  }
  return { decision: "DENY", reason: "MISSING_CAPABILITY", explanation: explain };
}
