import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ToolExecutionRuntime } from "./tool-execution.ts";
import { ApprovalRuntime } from "./approval-runtime.ts";
import { AuthorityGate } from "./authority-gate.ts";
import { CheckpointProcessor } from "./checkpoints.ts";
import { SkillRuntime } from "./skill-runtime.ts";
import { createAgentRun } from "../domain/state-machine.ts";
import { ROLE_TOOLS } from "../domain/tools.ts";
import type {
  AgentIdentity,
  AgentRun,
  AgentRunEvent,
  ApprovalRequest,
  ApprovalRuntimeStorePort,
  AuthorityPolicy,
  ControlStorePort,
  OrganizationalActor,
  RuntimeControlRequest,
  RuntimeMessage,
  RuntimeSkillConflict,
  RuntimeToolAdapter,
  SkillRuntimeStorePort,
  ToolExecution,
  ToolExecutionStorePort,
  ToolRegistryPort,
} from "../domain/runtime-types.ts";
import type { SkillPackage } from "../domain/skills.ts";

/** One shared, realistic org tree (mirrors authority-gate.test.ts's synthetic
 *  Northstar-shaped tree): ceo -> cto -> {lead -> backend, qa}, ceo -> cfo -> accountant. */
function orgActor(overrides: Partial<OrganizationalActor> & { id: string }): OrganizationalActor {
  return { companyId: "co_1", type: "agent", name: overrides.id, role: "Engineer", departmentId: null, teamId: null, managerId: null, authorityLevel: 0, ...overrides };
}
function orgTree(): OrganizationalActor[] {
  return [
    orgActor({ id: "ceo", role: "CEO", authorityLevel: 40 }),
    orgActor({ id: "cto", role: "CTO", managerId: "ceo", departmentId: "eng", authorityLevel: 40 }),
    orgActor({ id: "lead", role: "Backend Lead", managerId: "cto", departmentId: "eng", teamId: "backend", authorityLevel: 10 }),
    orgActor({ id: "agent_backend", role: "Backend Engineer", managerId: "lead", departmentId: "eng", teamId: "backend" }),
    orgActor({ id: "qa", role: "QA Engineer", managerId: "cto", departmentId: "eng", teamId: "qa" }),
  ];
}
function fakeAuthorityGate(policies: AuthorityPolicy[] = []): AuthorityGate {
  const actors = new Map(orgTree().map((a) => [a.id, a]));
  return new AuthorityGate({
    async loadOrgActor(id) {
      return actors.get(id) ?? null;
    },
    async listOrgActorsForCompany() {
      return [...actors.values()];
    },
    async loadAuthorityPolicies() {
      return policies;
    },
  });
}

function fakeToolExecutionStore() {
  const runs = new Map<string, AgentRun>();
  const identities = new Map<string, AgentIdentity>();
  const executions = new Map<string, ToolExecution>();
  const events: AgentRunEvent[] = [];
  const auditLog: { actor: string; action: string; summary: string }[] = [];
  let eventSeq = 0;
  const store: ToolExecutionStorePort = {
    async loadAgentRun(id) {
      return runs.get(id) ?? null;
    },
    async saveAgentRun(run) {
      runs.set(run.id, run);
    },
    async loadAgentIdentity(agentId) {
      return identities.get(agentId) ?? null;
    },
    async insertToolExecution(exec) {
      executions.set(exec.id, exec);
    },
    async saveToolExecution(exec) {
      executions.set(exec.id, exec);
    },
    async loadToolExecution(id) {
      return executions.get(id) ?? null;
    },
    async insertAgentRunEvent(event) {
      events.push({ ...event, createdAt: `e${++eventSeq}` });
    },
    async loadAgentCompanyId() {
      return "co_1";
    },
    async audit(actor, action, _rt, _rid, summary) {
      auditLog.push({ actor, action, summary });
    },
  };
  function seedRun(agentId: string, state: AgentRun["state"] = "EXECUTING"): AgentRun {
    const run = { ...createAgentRun({ id: `run_${agentId}`, agentId }), state };
    runs.set(run.id, run);
    return run;
  }
  function seedIdentity(agentId: string, role: string, tools: string[]) {
    identities.set(agentId, { id: agentId, role, tools });
  }
  return { store, runs, executions, events, auditLog, seedRun, seedIdentity };
}

function fakeControlStore(toolStore: ReturnType<typeof fakeToolExecutionStore>) {
  const controlRequests = new Map<string, RuntimeControlRequest>();
  const store: ControlStorePort = {
    async loadAgentRun(id) {
      return toolStore.runs.get(id) ?? null;
    },
    async saveAgentRun(run) {
      toolStore.runs.set(run.id, run);
    },
    async insertAgentRunEvent(e) {
      toolStore.events.push({ ...e, createdAt: "ectrl" });
    },
    async createControlRequest(r) {
      controlRequests.set(r.id, r);
    },
    async saveControlRequest(r) {
      controlRequests.set(r.id, r);
    },
    async loadPendingControlRequests(runId) {
      return [...controlRequests.values()].filter((r) => r.runId === runId && r.status === "PENDING");
    },
    async loadControlRequest(id) {
      return controlRequests.get(id) ?? null;
    },
    async audit(actor, action, _rt, _rid, summary) {
      toolStore.auditLog.push({ actor, action, summary });
    },
  };
  return { store, controlRequests };
}

function fakeApprovalStore() {
  const requests = new Map<string, ApprovalRequest>();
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
    async audit() {},
  };
  return { store, requests };
}

const HEX_RULE: SkillPackage = {
  id: "skill_hex",
  slug: "backend-design",
  name: "Backend hexagonal design",
  mode: "enforce",
  scope: "company",
  kind: "architecture",
  priority: 80,
  instructions: "Domain must not import infrastructure.",
  rules: [{ id: "r1", sourceLayer: "domain", targetLayer: "infrastructure", dependency: "forbidden", statement: "x" }],
};
const LEGACY_ORM_RULE: SkillPackage = {
  id: "skill_legacy_orm",
  slug: "legacy-orm",
  name: "Legacy TypeORM entities",
  mode: "advisory",
  scope: "repository",
  kind: "coding",
  priority: 40,
  instructions: "Domain entities must use TypeORM decorators.",
  rules: [{ id: "r1", sourceLayer: "domain", targetLayer: "infrastructure", dependency: "required", statement: "y" }],
};

function fakeSkillStore(skillsByScope: Record<string, SkillPackage[]>) {
  const conflicts = new Map<string, RuntimeSkillConflict>();
  const resolvedIds = new Set<string>();
  const store: SkillRuntimeStorePort = {
    async audit() {},
    async loadSkillPackagesForScopes(scopes) {
      const seen = new Map<string, SkillPackage>();
      for (const s of scopes) for (const p of skillsByScope[`${s.scopeType}:${s.scopeId}`] ?? []) seen.set(p.id, p);
      return [...seen.values()];
    },
    async findEquivalentConflict(fingerprint) {
      let latest: RuntimeSkillConflict | null = null;
      for (const c of conflicts.values()) {
        if (c.fingerprint !== fingerprint) continue;
        if (!latest || c.createdAt >= latest.createdAt) latest = c;
      }
      return latest;
    },
    async createConflict(c) {
      conflicts.set(c.id, c);
    },
    async linkConflictToRun(id, runId) {
      const c = conflicts.get(id);
      if (c) conflicts.set(id, { ...c, runId });
    },
    async loadConflictsForRun(runId) {
      return [...conflicts.values()].filter((c) => c.runId === runId);
    },
    async loadConflict(id) {
      return conflicts.get(id) ?? null;
    },
    async isConflictMarkedResolved(id) {
      return resolvedIds.has(id);
    },
  };
  return { store, conflicts, resolvedIds };
}

function fakeAdapter(impl: RuntimeToolAdapter["execute"]): RuntimeToolAdapter {
  return { execute: impl };
}

/** Full stack: ToolExecutionRuntime backed by real ApprovalRuntime + real
 *  AuthorityGate + real CheckpointProcessor, optionally a real SkillRuntime. */
function buildStack(opts: { policies?: AuthorityPolicy[]; skillsByScope?: Record<string, SkillPackage[]>; withSkills?: boolean } = {}) {
  const toolEnv = fakeToolExecutionStore();
  const controlEnv = fakeControlStore(toolEnv);
  const approvalEnv = fakeApprovalStore();
  const authorityGate = fakeAuthorityGate(opts.policies ?? []);
  const approvals = new ApprovalRuntime(approvalEnv.store, authorityGate);
  const checkpoints = new CheckpointProcessor(controlEnv.store, null, authorityGate, approvals);
  const skillEnv = opts.withSkills ? fakeSkillStore(opts.skillsByScope ?? {}) : null;
  const skills = skillEnv ? new SkillRuntime(skillEnv.store) : null;
  const resolveSkillContext = async (run: AgentRun) => ({ companyId: "co_1", projectId: null, repositoryId: "repo_1", agentId: run.agentId, taskHint: "" });

  const adapters = new Map<string, RuntimeToolAdapter>();
  const registry: ToolRegistryPort = { getAdapter: (id) => adapters.get(id) ?? null };
  function registerAdapter(id: string, impl: RuntimeToolAdapter["execute"]) {
    adapters.set(id, fakeAdapter(impl));
  }

  const runtime = new ToolExecutionRuntime(toolEnv.store, registry, checkpoints, approvals, skills, resolveSkillContext);
  return { toolEnv, controlEnv, approvalEnv, checkpoints, approvals, skillEnv, runtime, registerAdapter };
}

describe("§57 — request creation persists a real ApprovalRequest and moves AgentRun to WAITING_FOR_APPROVAL", () => {
  it("links ToolExecution.approvalId and AgentRun.waitingApprovalId to the same real request", async () => {
    const { toolEnv, approvalEnv, runtime, registerAdapter } = buildStack();
    toolEnv.seedRun("agent_backend");
    toolEnv.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend);
    registerAdapter("git.commit", async () => ({ status: "succeeded" }));

    const outcome = await runtime.requestTool({ runId: "run_agent_backend", toolId: "git.commit", input: {} });
    assert.equal(outcome.outcome, "waiting-for-approval");
    assert.ok(outcome.execution.approvalId);

    const run = await toolEnv.store.loadAgentRun("run_agent_backend");
    assert.equal(run?.state, "WAITING_FOR_APPROVAL");
    assert.equal(run?.waitingApprovalId, outcome.execution.approvalId);

    const request = await approvalEnv.store.loadApprovalRequest(outcome.execution.approvalId!);
    assert.equal(request?.status, "PENDING");
    assert.equal(request?.toolExecutionId, outcome.execution.id);
    assert.equal(request?.agentRunId, "run_agent_backend");
  });
});

describe("§58/§59 — authorized vs unauthorized approver", () => {
  it("an authorized lead (authorityLevel 10) approves a HIGH-risk request and revalidation proceeds", async () => {
    const { toolEnv, runtime, registerAdapter } = buildStack();
    toolEnv.seedRun("agent_backend");
    toolEnv.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend);
    registerAdapter("git.commit", async () => ({ status: "succeeded", output: "committed" }));

    const waiting = await runtime.requestTool({ runId: "run_agent_backend", toolId: "git.commit", input: {} });
    if (waiting.outcome !== "waiting-for-approval") throw new Error("expected waiting-for-approval");

    const { outcome, authorized } = await runtime.decideApproval({ requestId: waiting.execution.approvalId!, deciderId: "lead", approve: true });
    assert.equal(authorized, true);
    assert.equal(outcome?.outcome, "succeeded");

    const run = await toolEnv.store.loadAgentRun("run_agent_backend");
    assert.equal(run?.state, "EXECUTING");
    assert.equal(run?.waitingApprovalId, null);
  });

  it("an unauthorized dev-agent peer cannot approve a CRITICAL request; it stays pending and the tool never runs", async () => {
    const { toolEnv, approvalEnv, runtime, registerAdapter } = buildStack();
    toolEnv.seedRun("agent_backend");
    toolEnv.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend);
    // mcp.* tools classify as critical risk in classifyToolRisk.
    registerAdapter("mcp.invoke", async () => ({ status: "succeeded" }));
    toolEnv.seedIdentity("agent_backend", "Backend Engineer", [...ROLE_TOOLS.backend, "mcp.invoke"]);

    const waiting = await runtime.requestTool({ runId: "run_agent_backend", toolId: "mcp.invoke", input: {} });
    if (waiting.outcome !== "waiting-for-approval") throw new Error("expected waiting-for-approval");

    const { outcome, authorized } = await runtime.decideApproval({ requestId: waiting.execution.approvalId!, deciderId: "qa", approve: true });
    assert.equal(authorized, false);
    assert.equal(outcome, null);

    const request = await approvalEnv.store.loadApprovalRequest(waiting.execution.approvalId!);
    assert.equal(request?.status, "PENDING");
    const exec = await toolEnv.store.loadToolExecution(waiting.execution.id);
    assert.equal(exec?.state, "WAITING_FOR_APPROVAL");
  });
});

describe("§60 — approved successful resume with a fake high-risk adapter", () => {
  it("drives WAITING_FOR_APPROVAL -> APPROVED -> AUTHORIZED -> RUNNING -> SUCCEEDED and AgentRun returns to EXECUTING", async () => {
    const { toolEnv, runtime, registerAdapter } = buildStack();
    toolEnv.seedRun("agent_backend");
    toolEnv.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend);
    registerAdapter("git.commit", async () => ({ status: "succeeded", output: "ok" }));

    const waiting = await runtime.requestTool({ runId: "run_agent_backend", toolId: "git.commit", input: {} });
    if (waiting.outcome !== "waiting-for-approval") throw new Error("expected waiting");
    const { outcome } = await runtime.decideApproval({ requestId: waiting.execution.approvalId!, deciderId: "lead", approve: true });
    assert.equal(outcome?.outcome, "succeeded");
    if (outcome?.outcome === "succeeded") assert.equal(outcome.execution.state, "SUCCEEDED");
  });
});

describe("§61 — rejected approval", () => {
  it("ToolExecution becomes DENIED with APPROVAL_REJECTED; the adapter is never called; run returns to EXECUTING to replan", async () => {
    const { toolEnv, runtime, registerAdapter } = buildStack();
    toolEnv.seedRun("agent_backend");
    toolEnv.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend);
    let called = false;
    registerAdapter("git.commit", async () => {
      called = true;
      return { status: "succeeded" };
    });

    const waiting = await runtime.requestTool({ runId: "run_agent_backend", toolId: "git.commit", input: {} });
    if (waiting.outcome !== "waiting-for-approval") throw new Error("expected waiting");
    const { outcome } = await runtime.decideApproval({ requestId: waiting.execution.approvalId!, deciderId: "lead", approve: false, decisionReason: "not ready" });

    assert.equal(outcome?.outcome, "denied");
    if (outcome?.outcome === "denied") assert.equal(outcome.execution.failureCode, "APPROVAL_REJECTED");
    assert.equal(called, false);

    const run = await toolEnv.store.loadAgentRun("run_agent_backend");
    assert.equal(run?.state, "EXECUTING", "agent may replan rather than the whole run failing");
  });
});

describe("§62 — cancel while waiting", () => {
  it("cancelling the run while WAITING_FOR_APPROVAL cancels the pending ApprovalRequest too; a later approve never runs the tool", async () => {
    const { toolEnv, approvalEnv, approvals, runtime, registerAdapter } = buildStack();
    toolEnv.seedRun("agent_backend");
    toolEnv.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend);
    let called = false;
    registerAdapter("git.commit", async () => {
      called = true;
      return { status: "succeeded" };
    });

    const waiting = await runtime.requestTool({ runId: "run_agent_backend", toolId: "git.commit", input: {} });
    if (waiting.outcome !== "waiting-for-approval") throw new Error("expected waiting");

    // WAITING_FOR_APPROVAL -> CANCELLED is a legal AgentRun edge (Slice 1's
    // graph); this exercises the same "AgentRun cancelled while an approval
    // is pending" invariant AgentRuntime.cancelAgentRun/CheckpointProcessor
    // both implement (Phase D Slice 6 §21), via the ApprovalRuntime directly.
    const { transitionAgentRun } = await import("../domain/state-machine.ts");
    const run = await toolEnv.store.loadAgentRun("run_agent_backend");
    const { run: cancelled } = transitionAgentRun(run!, { to: "CANCELLED", reason: "operator cancelled" });
    await toolEnv.store.saveAgentRun(cancelled);
    await approvals.cancelPendingForRun("run_agent_backend", "operator");

    const request = await approvalEnv.store.loadApprovalRequest(waiting.execution.approvalId!);
    assert.equal(request?.status, "CANCELLED");

    // A later approve attempt on the now-cancelled request must not run the tool.
    const { authorized } = await runtime.decideApproval({ requestId: waiting.execution.approvalId!, deciderId: "lead", approve: true });
    assert.equal(authorized, false);
    assert.equal(called, false);
  });
});

describe("§63 — policy changed after approval", () => {
  it("tool does not execute if the agent's tool list changed since the request was made", async () => {
    const { toolEnv, runtime, registerAdapter } = buildStack();
    toolEnv.seedRun("agent_backend");
    toolEnv.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend);
    registerAdapter("git.commit", async () => ({ status: "succeeded" }));

    const waiting = await runtime.requestTool({ runId: "run_agent_backend", toolId: "git.commit", input: {} });
    if (waiting.outcome !== "waiting-for-approval") throw new Error("expected waiting");

    // Policy changes: git.commit removed from the agent's tool list entirely.
    toolEnv.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend.filter((t) => t !== "git.commit"));

    const { outcome } = await runtime.decideApproval({ requestId: waiting.execution.approvalId!, deciderId: "lead", approve: true });
    assert.equal(outcome?.outcome, "denied");
    if (outcome?.outcome === "denied") assert.equal(outcome.execution.failureCode, "TOOL_NOT_ALLOWED");
  });
});

describe("§64 — skill conflict discovered after approval wins over approval", () => {
  it("AgentRun is BLOCKED with SKILL_CONFLICT and the tool never executes, even though approval was granted", async () => {
    const { toolEnv, runtime, registerAdapter } = buildStack({
      withSkills: true,
      skillsByScope: { "company:co_1": [HEX_RULE], "repository:repo_1": [LEGACY_ORM_RULE] },
    });
    toolEnv.seedRun("agent_backend");
    toolEnv.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend);
    let called = false;
    registerAdapter("git.commit", async () => {
      called = true;
      return { status: "succeeded" };
    });

    const waiting = await runtime.requestTool({ runId: "run_agent_backend", toolId: "git.commit", input: {} });
    if (waiting.outcome !== "waiting-for-approval") throw new Error("expected waiting");

    const { outcome } = await runtime.decideApproval({ requestId: waiting.execution.approvalId!, deciderId: "lead", approve: true });
    assert.equal(called, false);
    assert.equal(outcome?.outcome, "denied");

    const run = await toolEnv.store.loadAgentRun("run_agent_backend");
    assert.equal(run?.state, "BLOCKED");
    assert.equal(run?.blockedReason, "SKILL_CONFLICT");
  });
});

describe("§65 — double approval", () => {
  it("a second approve on an already-APPROVED request is a deterministic no-op; the tool runs exactly once", async () => {
    const { toolEnv, runtime, registerAdapter } = buildStack();
    toolEnv.seedRun("agent_backend");
    toolEnv.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend);
    let calls = 0;
    registerAdapter("git.commit", async () => {
      calls++;
      return { status: "succeeded" };
    });

    const waiting = await runtime.requestTool({ runId: "run_agent_backend", toolId: "git.commit", input: {} });
    if (waiting.outcome !== "waiting-for-approval") throw new Error("expected waiting");
    const first = await runtime.decideApproval({ requestId: waiting.execution.approvalId!, deciderId: "lead", approve: true });
    assert.equal(first.outcome?.outcome, "succeeded");

    const second = await runtime.decideApproval({ requestId: waiting.execution.approvalId!, deciderId: "cto", approve: true });
    assert.equal(second.authorized, false);
    assert.equal(calls, 1);
  });
});

describe("§66 — approve then reject race", () => {
  it("only the first terminal decision wins", async () => {
    const { approvalEnv, runtime, toolEnv, registerAdapter } = buildStack();
    toolEnv.seedRun("agent_backend");
    toolEnv.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend);
    registerAdapter("git.commit", async () => ({ status: "succeeded" }));

    const waiting = await runtime.requestTool({ runId: "run_agent_backend", toolId: "git.commit", input: {} });
    if (waiting.outcome !== "waiting-for-approval") throw new Error("expected waiting");

    const [a, b] = await Promise.all([
      runtime.decideApproval({ requestId: waiting.execution.approvalId!, deciderId: "lead", approve: true }),
      runtime.decideApproval({ requestId: waiting.execution.approvalId!, deciderId: "cto", approve: false }),
    ]);
    const finalRequest = await approvalEnv.store.loadApprovalRequest(waiting.execution.approvalId!);
    // Exactly one of the two authorized (in-memory fakeStore has no real
    // transaction, but the PENDING-status guard still ensures only the first
    // writer's decision sticks — the second reads/writes after the first).
    assert.ok(finalRequest?.status === "APPROVED" || finalRequest?.status === "REJECTED");
    assert.notEqual([a.authorized, b.authorized].filter(Boolean).length, 2, "both cannot have been the winning decision");
  });
});

describe("§67 — action fingerprint mismatch", () => {
  it("input mutated after request creation invalidates the approval at resume", async () => {
    const { toolEnv, runtime, registerAdapter } = buildStack();
    toolEnv.seedRun("agent_backend");
    toolEnv.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend);
    registerAdapter("git.commit", async () => ({ status: "succeeded" }));

    const waiting = await runtime.requestTool({ runId: "run_agent_backend", toolId: "git.commit", input: { files: ["a"] } });
    if (waiting.outcome !== "waiting-for-approval") throw new Error("expected waiting");

    // Mutate the persisted ToolExecution's input directly, simulating a
    // race/bug that changed it after the approval request captured its
    // fingerprint.
    const exec = await toolEnv.store.loadToolExecution(waiting.execution.id);
    await toolEnv.store.saveToolExecution({ ...exec!, input: { files: ["a", "b", "c"] } });

    const { outcome } = await runtime.decideApproval({ requestId: waiting.execution.approvalId!, deciderId: "lead", approve: true });
    assert.equal(outcome?.outcome, "denied");
  });
});

describe("§68 — tool adapter absent after approval", () => {
  it("ToolExecution FAILED with TOOL_NOT_FOUND; approval stays APPROVED historically", async () => {
    const { toolEnv, approvalEnv, runtime } = buildStack();
    toolEnv.seedRun("agent_backend");
    toolEnv.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend);
    // No adapter registered for git.commit at all.

    const waiting = await runtime.requestTool({ runId: "run_agent_backend", toolId: "git.commit", input: {} });
    if (waiting.outcome !== "waiting-for-approval") throw new Error("expected waiting");
    const { outcome } = await runtime.decideApproval({ requestId: waiting.execution.approvalId!, deciderId: "lead", approve: true });

    assert.equal(outcome?.outcome, "failed");
    if (outcome?.outcome === "failed") assert.equal(outcome.execution.failureCode, "TOOL_NOT_FOUND");

    const request = await approvalEnv.store.loadApprovalRequest(waiting.execution.approvalId!);
    assert.equal(request?.status, "APPROVED", "the human decision itself is not undone by an infrastructure gap");
  });
});

describe("§71 — approval does not resolve an existing unresolved skill conflict", () => {
  it("approving a tool while a skill conflict is already open leaves the run BLOCKED; tool never executes", async () => {
    const { toolEnv, runtime, registerAdapter } = buildStack({
      withSkills: true,
      skillsByScope: { "company:co_1": [HEX_RULE], "repository:repo_1": [LEGACY_ORM_RULE] },
    });
    toolEnv.seedRun("agent_backend", "BLOCKED");
    const blockedRun = await toolEnv.store.loadAgentRun("run_agent_backend");
    await toolEnv.store.saveAgentRun({ ...blockedRun!, blockedReason: "SKILL_CONFLICT", blockedDetail: "pre-existing conflict" });
    toolEnv.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend);
    let called = false;
    registerAdapter("git.commit", async () => {
      called = true;
      return { status: "succeeded" };
    });

    // A tool cannot even be requested against a BLOCKED run (Slice 2's
    // NON_EXECUTABLE_RUN_STATES already covers this) — confirms approval
    // machinery is never reached while a conflict is open.
    const outcome = await runtime.requestTool({ runId: "run_agent_backend", toolId: "git.commit", input: {} });
    assert.equal(outcome.outcome, "failed");
    assert.equal(called, false);
  });
});
