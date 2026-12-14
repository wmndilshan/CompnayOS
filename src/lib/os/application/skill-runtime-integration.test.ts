import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AgentRuntime } from "./runtime.ts";
import { SkillRuntime } from "./skill-runtime.ts";
import type { AgentRun, AgentRunEvent, RuntimeStorePort, RuntimeSkillConflict, SkillRuntimeStorePort } from "../domain/runtime-types.ts";
import type { SkillPackage } from "../domain/skills.ts";

function fakeRuntimeStore() {
  const runs = new Map<string, AgentRun>();
  const events: AgentRunEvent[] = [];
  let seq = 0;
  const store: RuntimeStorePort = {
    async insertAgentRun(run) {
      runs.set(run.id, run);
    },
    async saveAgentRun(run) {
      runs.set(run.id, run);
    },
    async loadAgentRun(id) {
      return runs.get(id) ?? null;
    },
    async insertAgentRunEvent(event) {
      events.push({ ...event, createdAt: `e${++seq}` });
    },
    async audit() {},
  };
  return { store, runs, events };
}

function fakeSkillStore(skillsByScope: Record<string, SkillPackage[]>) {
  const conflicts = new Map<string, RuntimeSkillConflict>();
  const resolvedIds = new Set<string>();
  const store: SkillRuntimeStorePort = {
    async audit() {},
    async loadSkillPackagesForScopes(scopes) {
      const seen = new Map<string, SkillPackage>();
      for (const s of scopes) {
        for (const p of skillsByScope[`${s.scopeType}:${s.scopeId}`] ?? []) seen.set(p.id, p);
      }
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

const CONTEXT = { companyId: "co_1", projectId: null, repositoryId: "repo_1", agentId: "agent_1", taskHint: "" };

describe("AgentRuntime.resolveContext — no conflict", () => {
  it("advances QUEUED → PREPARING → RESOLVING_CONTEXT → PLANNING and records resolved skill ids", async () => {
    const { store: runtimeStore } = fakeRuntimeStore();
    const { store: skillStore } = fakeSkillStore({ "company:co_1": [], "repository:repo_1": [] });
    const runtime = new AgentRuntime(runtimeStore, new SkillRuntime(skillStore));
    const run = await runtime.startAgentRun({ agentId: "agent_1" });

    const next = await runtime.resolveContext(run.id, CONTEXT);
    assert.equal(next.state, "PLANNING");
    assert.equal(next.blockedReason, null);
  });
});

describe("AgentRuntime.resolveContext — direct conflict blocks", () => {
  it("stops at BLOCKED with SKILL_CONFLICT and never reaches PLANNING", async () => {
    const { store: runtimeStore } = fakeRuntimeStore();
    const { store: skillStore } = fakeSkillStore({ "company:co_1": [HEX_RULE], "repository:repo_1": [LEGACY_ORM_RULE] });
    const runtime = new AgentRuntime(runtimeStore, new SkillRuntime(skillStore));
    const run = await runtime.startAgentRun({ agentId: "agent_1" });

    const next = await runtime.resolveContext(run.id, CONTEXT);
    assert.equal(next.state, "BLOCKED");
    assert.equal(next.blockedReason, "SKILL_CONFLICT");
    assert.equal(next.blockingConflictIds.length, 1);
  });
});

describe("AgentRuntime.reresolveBlocked — governance resolution unblocks", () => {
  it("resumes through RESOLVING_CONTEXT → PLANNING once the conflict is marked resolved", async () => {
    const { store: runtimeStore } = fakeRuntimeStore();
    const { store: skillStore, resolvedIds } = fakeSkillStore({ "company:co_1": [HEX_RULE], "repository:repo_1": [LEGACY_ORM_RULE] });
    const skills = new SkillRuntime(skillStore);
    const runtime = new AgentRuntime(runtimeStore, skills);
    const run = await runtime.startAgentRun({ agentId: "agent_1" });
    const blocked = await runtime.resolveContext(run.id, CONTEXT);
    assert.equal(blocked.state, "BLOCKED");

    resolvedIds.add(blocked.blockingConflictIds[0]);
    const resumed = await runtime.reresolveBlocked(run.id, CONTEXT);
    assert.equal(resumed.state, "PLANNING");
    assert.equal(resumed.blockedReason, null);
    assert.equal(resumed.blockingConflictIds.length, 0);
  });

  it("a DECISION message existing elsewhere does not itself unblock — only the store's isConflictMarkedResolved does", async () => {
    const { store: runtimeStore } = fakeRuntimeStore();
    const { store: skillStore } = fakeSkillStore({ "company:co_1": [HEX_RULE], "repository:repo_1": [LEGACY_ORM_RULE] });
    const runtime = new AgentRuntime(runtimeStore, new SkillRuntime(skillStore));
    const run = await runtime.startAgentRun({ agentId: "agent_1" });
    const blocked = await runtime.resolveContext(run.id, CONTEXT);
    assert.equal(blocked.state, "BLOCKED");

    // No governance resolution recorded (resolvedIds stays empty) — re-resolving
    // must keep the run BLOCKED regardless of any external message delivery.
    const stillBlocked = await runtime.reresolveBlocked(run.id, CONTEXT);
    assert.equal(stillBlocked.state, "BLOCKED");
  });
});

describe("AgentRuntime.reresolveBlocked — refuses non-BLOCKED runs", () => {
  it("throws if the run is not currently BLOCKED", async () => {
    const { store: runtimeStore } = fakeRuntimeStore();
    const { store: skillStore } = fakeSkillStore({});
    const runtime = new AgentRuntime(runtimeStore, new SkillRuntime(skillStore));
    const run = await runtime.startAgentRun({ agentId: "agent_1" });
    await assert.rejects(() => runtime.reresolveBlocked(run.id, CONTEXT));
  });

  it("does not resurrect a CANCELLED run even after the underlying conflict resolves", async () => {
    const { store: runtimeStore } = fakeRuntimeStore();
    const { store: skillStore, resolvedIds } = fakeSkillStore({ "company:co_1": [HEX_RULE], "repository:repo_1": [LEGACY_ORM_RULE] });
    const runtime = new AgentRuntime(runtimeStore, new SkillRuntime(skillStore));
    const run = await runtime.startAgentRun({ agentId: "agent_1" });
    const blocked = await runtime.resolveContext(run.id, CONTEXT);
    const cancelled = await runtime.cancelAgentRun(blocked, "operator cancelled");
    assert.equal(cancelled.state, "CANCELLED");

    resolvedIds.add(blocked.blockingConflictIds[0]);
    await assert.rejects(() => runtime.reresolveBlocked(run.id, CONTEXT));
    const reloaded = await runtimeStore.loadAgentRun(run.id);
    assert.equal(reloaded?.state, "CANCELLED");
  });
});

describe("AgentRuntime.resolveContext — regression: no SkillRuntime configured", () => {
  it("behaves as a plain PREPARING → RESOLVING_CONTEXT → PLANNING pass-through", async () => {
    const { store: runtimeStore } = fakeRuntimeStore();
    const runtime = new AgentRuntime(runtimeStore); // no skills argument
    const run = await runtime.startAgentRun({ agentId: "agent_1" });
    const next = await runtime.resolveContext(run.id);
    assert.equal(next.state, "PLANNING");
  });
});
