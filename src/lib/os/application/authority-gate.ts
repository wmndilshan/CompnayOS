import { evaluateApprovalAuthority, evaluateAuthority } from "./authority.ts";
import { managerChain } from "../domain/hierarchy.ts";
import { MESSAGE_TYPE_TO_AUTHORITY_ACTION } from "../domain/runtime-types.ts";
import type {
  ApprovalAuthorizationPort,
  AuthorityAction,
  AuthorityDecision,
  AuthorityStorePort,
  ControlAuthorizationPort,
  MessageAuthorizationPort,
  OrganizationalActor,
  RuntimeMessageType,
} from "../domain/runtime-types.ts";
import type { RiskLevel } from "../domain/types.ts";

/** Concrete MessageAuthorizationPort + a matching control-request gate, both
 *  built on the same AuthorityStorePort: load the actor/target's org position
 *  (and the manager chain between them, so skip-level relationships resolve
 *  correctly — see authority.ts's AuthorityRequest.orgActors), then delegate
 *  the actual decision to the pure evaluateAuthority function. This is the one
 *  place hierarchy.ts, authority.ts, and persistence meet — Mailbox and
 *  CheckpointProcessor depend only on the narrow ports (Phase D Slice 4.5
 *  §41/§42: pure evaluation logic never touches the database directly). */

async function loadRelevantOrgActors(store: AuthorityStorePort, actorId: string, targetId: string): Promise<{ actor: OrganizationalActor; target: OrganizationalActor; orgActors: OrganizationalActor[] } | null> {
  const [actor, target] = await Promise.all([store.loadOrgActor(actorId), store.loadOrgActor(targetId)]);
  if (!actor || !target) return null;

  // Load both manager chains so multi-hop (skip-level) relationships resolve —
  // hierarchy.ts's traversal is pure and only sees what's handed to it.
  const companyActors = await store.listOrgActorsForCompany(actor.companyId);
  const orgActors = companyActors.length ? companyActors : [actor, target, ...managerChain(actor.id, [actor, target]), ...managerChain(target.id, [actor, target])];
  return { actor, target, orgActors };
}

export class AuthorityGate implements MessageAuthorizationPort, ControlAuthorizationPort, ApprovalAuthorizationPort {
  private readonly store: AuthorityStorePort;

  constructor(store: AuthorityStorePort) {
    this.store = store;
  }

  async authorizeMessage(input: { senderId: string; recipientId: string; type: RuntimeMessageType }): Promise<AuthorityDecision | null> {
    const action = MESSAGE_TYPE_TO_AUTHORITY_ACTION[input.type];
    if (!action) return null; // not authority-gated — Mailbox proceeds exactly as Slice 4 left it.

    const loaded = await loadRelevantOrgActors(this.store, input.senderId, input.recipientId);
    if (!loaded) {
      // Unknown actor (e.g. a message sender/recipient id that isn't a real
      // agent/human) — strict default: deny rather than silently allow.
      return { decision: "DENY", reason: "UNRELATED_ACTOR", explanation: { relationship: "unrelated", actorDepartmentId: null, targetDepartmentId: null, actorScope: null, targetScope: null } };
    }

    const policies = await this.store.loadAuthorityPolicies(loaded.actor.companyId);
    return evaluateAuthority({ actor: loaded.actor, action, target: loaded.target, orgActors: loaded.orgActors }, policies);
  }

  /** Same shape of check, for AgentRun control requests (Phase D Slice 4.5
   *  §31/§32): gates RuntimeControlRequest *creation*, never checkpoint
   *  application — safe-checkpoint semantics from Slice 3 are untouched. */
  async authorizeControl(input: { requestedBy: string; targetAgentId: string; action: Extract<AuthorityAction, "AGENT_PAUSE" | "AGENT_CANCEL" | "AGENT_TAKEOVER"> }): Promise<AuthorityDecision> {
    const loaded = await loadRelevantOrgActors(this.store, input.requestedBy, input.targetAgentId);
    if (!loaded) {
      return { decision: "DENY", reason: "UNRELATED_ACTOR", explanation: { relationship: "unrelated", actorDepartmentId: null, targetDepartmentId: null, actorScope: null, targetScope: null } };
    }
    const policies = await this.store.loadAuthorityPolicies(loaded.actor.companyId);
    return evaluateAuthority({ actor: loaded.actor, action: input.action, target: loaded.target, orgActors: loaded.orgActors }, policies);
  }

  /** May this actor give that agent work to do? */
  async authorizeAssignment(input: { assignerId: string; agentId: string }): Promise<AuthorityDecision> {
    const loaded = await loadRelevantOrgActors(this.store, input.assignerId, input.agentId);
    if (!loaded) {
      return { decision: "DENY", reason: "UNRELATED_ACTOR", explanation: { relationship: "unrelated", actorDepartmentId: null, targetDepartmentId: null, actorScope: null, targetScope: null } };
    }
    const policies = await this.store.loadAuthorityPolicies(loaded.actor.companyId);
    return evaluateAuthority({ actor: loaded.actor, action: "TASK_ASSIGN", target: loaded.target, orgActors: loaded.orgActors }, policies);
  }

  /** Phase D Slice 6 §9/§11: may `deciderId` approve/reject a request of this
   *  `risk` tier for the agent (`targetAgentId`) whose run/tool it belongs to?
   *  Not a "direct/command" question — see evaluateApprovalAuthority's own
   *  doc comment for why it's a separate structural fallback. */
  async authorizeApprovalDecision(input: { deciderId: string; targetAgentId: string; risk: RiskLevel }): Promise<AuthorityDecision> {
    const loaded = await loadRelevantOrgActors(this.store, input.deciderId, input.targetAgentId);
    if (!loaded) {
      return { decision: "DENY", reason: "UNRELATED_ACTOR", explanation: { relationship: "unrelated", actorDepartmentId: null, targetDepartmentId: null, actorScope: null, targetScope: null } };
    }
    const policies = await this.store.loadAuthorityPolicies(loaded.actor.companyId);
    return evaluateApprovalAuthority(loaded.actor, loaded.target, input.risk, policies, loaded.orgActors);
  }
}
