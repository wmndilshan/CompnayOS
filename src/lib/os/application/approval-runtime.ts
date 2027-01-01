import { createHash } from "node:crypto";
import { newId, isoNow } from "../domain/ids.ts";
import type { Json } from "../domain/types.ts";
import { canonicalJson } from "../infrastructure/execution-record.ts";
import type { ApprovalAuthorizationPort, ApprovalDecisionSource, ApprovalRequest, ApprovalRuntimeStorePort } from "../domain/runtime-types.ts";
import type { RiskLevel } from "../domain/types.ts";

/** ApprovalRuntime: the approval lifecycle only — creation, authorized
 *  decision, cancellation, expiry. It does NOT itself revalidate/resume a
 *  ToolExecution or AgentRun; that orchestration lives in ToolExecutionRuntime
 *  (which already owns permission/skill/control revalidation) so this module
 *  stays a focused lifecycle service, not a second god-class (Phase D Slice 6
 *  §35/§36). ToolExecutionRuntime calls into this module for the approval
 *  lifecycle steps and back into itself for the resume/revalidate steps. */

/** Deterministic fingerprint over the concrete action being authorized — an
 *  approval no longer applies if the underlying action materially changed
 *  after the request was made (Phase D Slice 6 §33/§34). Inputs are the ones
 *  that matter to "is this still the same action": tool, path, the whole
 *  input, the run it belongs to, and the skill context that governed it at
 *  request time (so a later skill re-resolution is visible here too). */
export function computeActionFingerprint(input: {
  toolId: string;
  path: string | null;
  input: Record<string, unknown>;
  agentRunId: string;
  skillContextFingerprint: string | null;
}): string {
  return createHash("sha256").update(canonicalJson([input.toolId, input.path, input.input, input.agentRunId, input.skillContextFingerprint] as Json)).digest("hex");
}

export class ApprovalRuntime {
  private readonly store: ApprovalRuntimeStorePort;
  private readonly authorization: ApprovalAuthorizationPort | null;

  constructor(store: ApprovalRuntimeStorePort, authorization: ApprovalAuthorizationPort | null = null) {
    this.store = store;
    this.authorization = authorization;
  }

  async getRequest(id: string): Promise<ApprovalRequest | null> {
    return this.store.loadApprovalRequest(id);
  }

  async createRequest(input: {
    companyId: string;
    agentRunId: string;
    toolExecutionId: string | null;
    requestedByActorId: string;
    actionType: string;
    risk: RiskLevel;
    actionFingerprint: string;
    requiredAuthority?: string | null;
    reason?: string | null;
    expiresAt?: string | null;
  }): Promise<ApprovalRequest> {
    const request: ApprovalRequest = {
      id: newId("apprv"),
      companyId: input.companyId,
      agentRunId: input.agentRunId,
      toolExecutionId: input.toolExecutionId,
      requestedByActorId: input.requestedByActorId,
      actionType: input.actionType,
      risk: input.risk,
      status: "PENDING",
      requiredAuthority: input.requiredAuthority ?? null,
      actionFingerprint: input.actionFingerprint,
      reason: input.reason ?? null,
      decisionReason: null,
      decidedByActorId: null,
      decisionSource: null,
      requestedAt: isoNow(),
      decidedAt: null,
      expiresAt: input.expiresAt ?? null,
    };
    await this.store.createApprovalRequest(request);
    await this.store.audit(input.requestedByActorId, "approval.requested", "approval_request", request.id, `${input.actionType} (${input.risk} risk) requires approval.`);
    return request;
  }

  /** Authority-gated decision. Never trusts a caller's stale copy — always
   *  reloads. Returns a typed outcome rather than throwing for the expected
   *  "already decided" / "unauthorized" cases so callers (server functions,
   *  UI) can render them without a try/catch (Phase D Slice 6 §11/§45). */
  async decide(input: {
    requestId: string;
    deciderId: string;
    targetAgentId: string;
    approve: boolean;
    decisionReason?: string | null;
    decisionSource?: ApprovalDecisionSource;
  }): Promise<{ request: ApprovalRequest; authorized: boolean }> {
    const request = await this.expireIfPastDue(input.requestId);
    if (!request) throw new Error(`ApprovalRequest ${input.requestId} not found`);

    // Only PENDING is mutable (Phase D Slice 6 §12) — a second decision on an
    // already-terminal request is a deterministic no-op, never an overwrite of
    // history (§45's double-decision concurrency requirement).
    if (request.status !== "PENDING") {
      return { request, authorized: false };
    }

    if (this.authorization) {
      const decision = await this.authorization.authorizeApprovalDecision({ deciderId: input.deciderId, targetAgentId: input.targetAgentId, risk: request.risk });
      if (decision.decision !== "ALLOW") {
        await this.store.audit(
          input.deciderId,
          "approval.decision_unauthorized",
          "approval_request",
          request.id,
          `Decision attempt denied: ${decision.decision}${decision.decision === "DENY" ? ` (${decision.reason})` : ""}.`,
        );
        // The request itself is untouched — remains PENDING for an actually
        // authorized approver (Phase D Slice 6 §11).
        return { request, authorized: false };
      }
    }

    // Atomic conditional claim — the authority check above can pass for two
    // concurrent decisions on the same request; only one may actually win the
    // status flip (Phase D Slice 6 §45/§66). A lost race returns null, never
    // throws — the loser gets a typed "not authorized to have been the
    // decision that stuck" outcome, not an overwritten history.
    const claimed = await this.store.tryClaimPending(request.id, {
      status: input.approve ? "APPROVED" : "REJECTED",
      decidedByActorId: input.deciderId,
      decisionSource: input.decisionSource ?? "HUMAN",
      decisionReason: input.decisionReason ?? null,
      decidedAt: isoNow(),
    });
    if (!claimed) {
      const current = await this.store.loadApprovalRequest(request.id);
      return { request: current ?? request, authorized: false };
    }
    await this.store.audit(
      input.deciderId,
      input.approve ? "approval.approved" : "approval.rejected",
      "approval_request",
      request.id,
      input.decisionReason ?? (input.approve ? "Approved." : "Rejected."),
    );
    return { request: claimed, authorized: true };
  }

  /** Cancels every still-PENDING approval for a run — used when the run itself
   *  is cancelled, so a stray later decision on an orphaned request can never
   *  resume a tool for a run that no longer exists in an executable sense
   *  (Phase D Slice 6 §21). */
  async cancelPendingForRun(agentRunId: string, actor?: string): Promise<ApprovalRequest[]> {
    const pending = await this.store.listPendingApprovalsForRun(agentRunId);
    const cancelled: ApprovalRequest[] = [];
    for (const request of pending) {
      const next: ApprovalRequest = { ...request, status: "CANCELLED", decidedAt: isoNow(), decidedByActorId: actor ?? "system" };
      await this.store.saveApprovalRequest(next);
      await this.store.audit(actor ?? "system", "approval.cancelled", "approval_request", request.id, "Cancelled: AgentRun was cancelled while this approval was pending.");
      cancelled.push(next);
    }
    return cancelled;
  }

  /** Marks a still-PENDING request EXPIRED if its expiresAt has passed. Simple
   *  timestamp check on read/decision, not a scheduler (Phase D Slice 6 §20 —
   *  deliberately no background job in this slice). */
  async expireIfPastDue(requestId: string): Promise<ApprovalRequest | null> {
    const request = await this.store.loadApprovalRequest(requestId);
    if (!request || request.status !== "PENDING" || !request.expiresAt) return request;
    if (new Date(request.expiresAt).getTime() > Date.now()) return request;
    const expired: ApprovalRequest = { ...request, status: "EXPIRED", decidedAt: isoNow() };
    await this.store.saveApprovalRequest(expired);
    await this.store.audit("system", "approval.expired", "approval_request", request.id, "Expired before a decision was made.");
    return expired;
  }
}
