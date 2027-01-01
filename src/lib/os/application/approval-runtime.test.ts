import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ApprovalRuntime, computeActionFingerprint } from "./approval-runtime.ts";
import type { ApprovalAuthorizationPort, ApprovalRequest, ApprovalRuntimeStorePort, AuthorityDecision } from "../domain/runtime-types.ts";

function fakeStore() {
  const requests = new Map<string, ApprovalRequest>();
  const auditLog: { actor: string; action: string; summary: string }[] = [];
  const store: ApprovalRuntimeStorePort = {
    async createApprovalRequest(r) {
      requests.set(r.id, r);
    },
    async saveApprovalRequest(r) {
      requests.set(r.id, r);
    },
    async loadApprovalRequest(id) {
      return requests.get(id) ?? null;
    },
    async listPendingApprovalsForRun(runId) {
      return [...requests.values()].filter((r) => r.agentRunId === runId && r.status === "PENDING");
    },
    async tryClaimPending(id, patch) {
      const current = requests.get(id);
      if (!current || current.status !== "PENDING") return null;
      const claimed = { ...current, ...patch };
      requests.set(id, claimed);
      return claimed;
    },
    async audit(actor, action, _rt, _rid, summary) {
      auditLog.push({ actor, action, summary });
    },
  };
  return { store, requests, auditLog };
}

function fakeAuthPort(decision: AuthorityDecision): ApprovalAuthorizationPort {
  return { async authorizeApprovalDecision() { return decision; } };
}

const EXPLAIN = { relationship: "unrelated" as const, actorDepartmentId: null, targetDepartmentId: null, actorScope: null, targetScope: null };
const ALLOW: AuthorityDecision = { decision: "ALLOW", source: [], explanation: EXPLAIN };
const DENY: AuthorityDecision = { decision: "DENY", reason: "MISSING_CAPABILITY", explanation: EXPLAIN };

describe("computeActionFingerprint", () => {
  it("is deterministic and order-independent over input keys", () => {
    const a = computeActionFingerprint({ toolId: "git.commit", path: "src/x.ts", input: { message: "m", files: ["a"] }, agentRunId: "run_1", skillContextFingerprint: "fp1" });
    const b = computeActionFingerprint({ toolId: "git.commit", path: "src/x.ts", input: { files: ["a"], message: "m" }, agentRunId: "run_1", skillContextFingerprint: "fp1" });
    assert.equal(a, b);
  });

  it("changes when the input materially changes", () => {
    const a = computeActionFingerprint({ toolId: "git.commit", path: "src/x.ts", input: { files: ["a"] }, agentRunId: "run_1", skillContextFingerprint: "fp1" });
    const b = computeActionFingerprint({ toolId: "git.commit", path: "src/x.ts", input: { files: ["a", "b"] }, agentRunId: "run_1", skillContextFingerprint: "fp1" });
    assert.notEqual(a, b);
  });
});

describe("computeActionFingerprint, whole input", () => {
  const of = (input: Record<string, unknown>, path: string | null = null) => computeActionFingerprint({ toolId: "t", path, input, agentRunId: "r", skillContextFingerprint: null });
  it("sees nested values, not their order", () => {
    assert.equal(of({ a: { x: 1, y: [{ p: 1, q: 2 }] } }), of({ a: { y: [{ q: 2, p: 1 }], x: 1 } }));
    assert.notEqual(of({ a: { x: 1 } }), of({ a: { x: 2 } }));
  });
  it("cannot be shifted between fields", () => {
    assert.notEqual(of({}, "a::b"), of({ b: 1 }, "a"));
    assert.notEqual(of({}, ""), of({}, null));
  });
});

describe("ApprovalRuntime.createRequest", () => {
  it("creates a PENDING request and audits it", async () => {
    const { store, requests, auditLog } = fakeStore();
    const runtime = new ApprovalRuntime(store);
    const request = await runtime.createRequest({
      companyId: "co_1",
      agentRunId: "run_1",
      toolExecutionId: "texec_1",
      requestedByActorId: "agent_1",
      actionType: "git.commit",
      risk: "high",
      actionFingerprint: "fp",
    });
    assert.equal(request.status, "PENDING");
    assert.equal(requests.size, 1);
    assert.ok(auditLog.some((a) => a.action === "approval.requested"));
  });
});

describe("ApprovalRuntime.decide — authorized approver", () => {
  it("approves and audits", async () => {
    const { store } = fakeStore();
    const runtime = new ApprovalRuntime(store, fakeAuthPort(ALLOW));
    const request = await runtime.createRequest({ companyId: "co_1", agentRunId: "run_1", toolExecutionId: null, requestedByActorId: "agent_1", actionType: "x", risk: "high", actionFingerprint: "fp" });
    const { request: decided, authorized } = await runtime.decide({ requestId: request.id, deciderId: "lead", targetAgentId: "agent_1", approve: true });
    assert.equal(authorized, true);
    assert.equal(decided.status, "APPROVED");
    assert.equal(decided.decidedByActorId, "lead");
  });
});

describe("ApprovalRuntime.decide — unauthorized approver", () => {
  it("does not change status and audits the unauthorized attempt", async () => {
    const { store, auditLog } = fakeStore();
    const runtime = new ApprovalRuntime(store, fakeAuthPort(DENY));
    const request = await runtime.createRequest({ companyId: "co_1", agentRunId: "run_1", toolExecutionId: null, requestedByActorId: "agent_1", actionType: "x", risk: "critical", actionFingerprint: "fp" });
    const { request: after, authorized } = await runtime.decide({ requestId: request.id, deciderId: "dev-agent", targetAgentId: "agent_1", approve: true });
    assert.equal(authorized, false);
    assert.equal(after.status, "PENDING");
    assert.ok(auditLog.some((a) => a.action === "approval.decision_unauthorized"));
  });
});

describe("ApprovalRuntime.decide — double decision", () => {
  it("a second decision on an already-terminal request is a deterministic no-op", async () => {
    const { store } = fakeStore();
    const runtime = new ApprovalRuntime(store, fakeAuthPort(ALLOW));
    const request = await runtime.createRequest({ companyId: "co_1", agentRunId: "run_1", toolExecutionId: null, requestedByActorId: "agent_1", actionType: "x", risk: "high", actionFingerprint: "fp" });
    const first = await runtime.decide({ requestId: request.id, deciderId: "lead", targetAgentId: "agent_1", approve: true });
    assert.equal(first.request.status, "APPROVED");

    const second = await runtime.decide({ requestId: request.id, deciderId: "cto", targetAgentId: "agent_1", approve: false });
    assert.equal(second.authorized, false);
    assert.equal(second.request.status, "APPROVED", "first terminal decision wins; history is not overwritten");
  });
});

describe("ApprovalRuntime.decide — reject", () => {
  it("rejects and preserves decisionReason", async () => {
    const { store } = fakeStore();
    const runtime = new ApprovalRuntime(store, fakeAuthPort(ALLOW));
    const request = await runtime.createRequest({ companyId: "co_1", agentRunId: "run_1", toolExecutionId: null, requestedByActorId: "agent_1", actionType: "x", risk: "high", actionFingerprint: "fp" });
    const { request: decided } = await runtime.decide({ requestId: request.id, deciderId: "lead", targetAgentId: "agent_1", approve: false, decisionReason: "not ready" });
    assert.equal(decided.status, "REJECTED");
    assert.equal(decided.decisionReason, "not ready");
  });
});

describe("ApprovalRuntime.cancelPendingForRun", () => {
  it("cancels every still-PENDING request for a run, leaving decided ones alone", async () => {
    const { store } = fakeStore();
    const runtime = new ApprovalRuntime(store, fakeAuthPort(ALLOW));
    const p1 = await runtime.createRequest({ companyId: "co_1", agentRunId: "run_1", toolExecutionId: null, requestedByActorId: "agent_1", actionType: "a", risk: "high", actionFingerprint: "fp1" });
    const p2 = await runtime.createRequest({ companyId: "co_1", agentRunId: "run_1", toolExecutionId: null, requestedByActorId: "agent_1", actionType: "b", risk: "high", actionFingerprint: "fp2" });
    await runtime.decide({ requestId: p2.id, deciderId: "lead", targetAgentId: "agent_1", approve: true });

    const cancelled = await runtime.cancelPendingForRun("run_1");
    assert.equal(cancelled.length, 1);
    assert.equal(cancelled[0].id, p1.id);

    const reloadedP2 = await store.loadApprovalRequest(p2.id);
    assert.equal(reloadedP2?.status, "APPROVED", "an already-decided request is not touched by cancellation");
  });
});

describe("ApprovalRuntime.expireIfPastDue", () => {
  it("expires a PENDING request whose expiresAt has passed", async () => {
    const { store } = fakeStore();
    const runtime = new ApprovalRuntime(store);
    const request = await runtime.createRequest({
      companyId: "co_1",
      agentRunId: "run_1",
      toolExecutionId: null,
      requestedByActorId: "agent_1",
      actionType: "x",
      risk: "high",
      actionFingerprint: "fp",
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });
    const expired = await runtime.expireIfPastDue(request.id);
    assert.equal(expired?.status, "EXPIRED");
  });

  it("leaves a not-yet-expired PENDING request untouched", async () => {
    const { store } = fakeStore();
    const runtime = new ApprovalRuntime(store);
    const request = await runtime.createRequest({
      companyId: "co_1",
      agentRunId: "run_1",
      toolExecutionId: null,
      requestedByActorId: "agent_1",
      actionType: "x",
      risk: "high",
      actionFingerprint: "fp",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const result = await runtime.expireIfPastDue(request.id);
    assert.equal(result?.status, "PENDING");
  });
});
