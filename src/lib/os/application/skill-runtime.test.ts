import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SkillRuntime, fingerprintConflict } from "./skill-runtime.ts";
import { detectSkillConflicts, type SkillPackage } from "../domain/skills.ts";
import type { RuntimeSkillConflict, SkillRuntimeStorePort } from "../domain/runtime-types.ts";

/** Synthetic skill packages mirroring the real BACKEND_SKILLS demo shape
 *  (company-level hexagonal rule vs repository-level legacy-ORM rule), plus a
 *  compatible pair (company architecture + repository folder convention) for
 *  the no-conflict case. */
function companyHexRule(): SkillPackage {
  return {
    id: "skill_hex",
    slug: "backend-design",
    name: "Backend hexagonal design",
    mode: "enforce",
    scope: "company",
    kind: "architecture",
    priority: 80,
    instructions: "Domain must not import infrastructure.",
    rules: [{ id: "r1", sourceLayer: "domain", targetLayer: "infrastructure", dependency: "forbidden", statement: "domain must not import infrastructure" }],
  };
}

function repoLegacyOrmRule(): SkillPackage {
  return {
    id: "skill_legacy_orm",
    slug: "legacy-orm",
    name: "Legacy TypeORM entities",
    mode: "advisory",
    scope: "repository",
    kind: "coding",
    priority: 40,
    instructions: "Domain entities must use TypeORM decorators.",
    rules: [{ id: "r1", sourceLayer: "domain", targetLayer: "infrastructure", dependency: "required", statement: "domain requires infrastructure" }],
  };
}

function companyArchitectureRule(): SkillPackage {
  return {
    id: "skill_arch",
    slug: "hexagonal",
    name: "Use hexagonal architecture",
    mode: "advisory",
    scope: "company",
    kind: "architecture",
    priority: 80,
    instructions: "Use hexagonal architecture.",
    rules: [],
  };
}

function repoAdapterFolderRule(): SkillPackage {
  return {
    id: "skill_adapters_folder",
    slug: "adapters-folder",
    name: "Adapters under infrastructure/",
    mode: "advisory",
    scope: "repository",
    kind: "coding",
    priority: 40,
    instructions: "Place adapters under src/infrastructure/.",
    rules: [],
  };
}

interface FakeStoreHandle {
  store: SkillRuntimeStorePort;
  conflicts: Map<string, RuntimeSkillConflict>;
  auditLog: { action: string; summary: string }[];
  assignments: Map<string, SkillPackage[]>; // key: `${scopeType}:${scopeId}`
  resolvedIds: Set<string>;
}

function fakeStore(assignmentsInit: { scopeType: string; scopeId: string; skills: SkillPackage[] }[]): FakeStoreHandle {
  const conflicts = new Map<string, RuntimeSkillConflict>();
  const auditLog: { action: string; summary: string }[] = [];
  const assignments = new Map<string, SkillPackage[]>();
  for (const a of assignmentsInit) assignments.set(`${a.scopeType}:${a.scopeId}`, a.skills);
  const resolvedIds = new Set<string>();
  let seq = 0;

  const store: SkillRuntimeStorePort = {
    async audit(_actor, action, _rt, _rid, summary) {
      auditLog.push({ action, summary });
    },
    async loadSkillPackagesForScopes(scopes) {
      const seen = new Map<string, SkillPackage>();
      for (const s of scopes) {
        const pkgs = assignments.get(`${s.scopeType}:${s.scopeId}`) ?? [];
        for (const p of pkgs) seen.set(p.id, p);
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
    async createConflict(conflict) {
      conflicts.set(conflict.id, conflict);
    },
    async linkConflictToRun(conflictId, runId) {
      const c = conflicts.get(conflictId);
      if (c) conflicts.set(conflictId, { ...c, runId });
    },
    async loadConflictsForRun(runId) {
      return [...conflicts.values()].filter((c) => c.runId === runId);
    },
    async loadConflict(id) {
      return conflicts.get(id) ?? null;
    },
    async isConflictMarkedResolved(conflictId) {
      return resolvedIds.has(conflictId);
    },
  };
  void seq;
  return { store, conflicts, auditLog, assignments, resolvedIds };
}

describe("SkillRuntime.resolve — no conflict", () => {
  it("compiles effective context and does not block", async () => {
    const { store } = fakeStore([
      { scopeType: "company", scopeId: "co_1", skills: [companyArchitectureRule()] },
      { scopeType: "repository", scopeId: "repo_1", skills: [repoAdapterFolderRule()] },
    ]);
    const runtime = new SkillRuntime(store);
    const result = await runtime.resolve("arun_1", { companyId: "co_1", projectId: null, repositoryId: "repo_1", agentId: "agent_1", taskHint: "" });

    assert.equal(result.outcome, "READY");
    if (result.outcome === "READY") {
      assert.equal(result.context.conflicts.length, 0);
      assert.ok(result.context.appliedSkills.some((s) => s.skillId === "skill_arch"));
      assert.ok(result.context.appliedSkills.some((s) => s.skillId === "skill_adapters_folder"));
      assert.ok(result.context.fingerprint.length > 0);
    }
  });
});

describe("SkillRuntime.resolve — direct conflict", () => {
  it("persists a conflict and blocks, without compiling a mixed prompt", async () => {
    const { store, conflicts, auditLog } = fakeStore([
      { scopeType: "company", scopeId: "co_1", skills: [companyHexRule()] },
      { scopeType: "repository", scopeId: "repo_1", skills: [repoLegacyOrmRule()] },
    ]);
    const runtime = new SkillRuntime(store);
    const result = await runtime.resolve("arun_2", { companyId: "co_1", projectId: null, repositoryId: "repo_1", agentId: "agent_1", taskHint: "" });

    assert.equal(result.outcome, "BLOCKED");
    if (result.outcome === "BLOCKED") {
      assert.equal(result.conflicts.length, 1);
      assert.equal(result.conflicts[0].higherSkillId, "skill_hex");
      assert.equal(result.conflicts[0].lowerSkillId, "skill_legacy_orm");
      assert.equal(result.conflicts[0].status, "open");
    }
    assert.equal(conflicts.size, 1);
    assert.ok(auditLog.some((a) => a.action === "agent.run.blocked"));
    assert.ok(!auditLog.some((a) => a.action === "skill.context.compiled"));
  });
});

describe("SkillRuntime.resolve — duplicate detection does not create a new row", () => {
  it("reuses the same OPEN conflict across repeated resolutions of the same run", async () => {
    const { store, conflicts } = fakeStore([
      { scopeType: "company", scopeId: "co_1", skills: [companyHexRule()] },
      { scopeType: "repository", scopeId: "repo_1", skills: [repoLegacyOrmRule()] },
    ]);
    const runtime = new SkillRuntime(store);
    const context = { companyId: "co_1", projectId: null, repositoryId: "repo_1", agentId: "agent_1", taskHint: "" };
    await runtime.resolve("arun_3", context);
    await runtime.resolve("arun_3", context);

    assert.equal(conflicts.size, 1);
  });

  it("reuses an equivalent open conflict for a different run rather than duplicating", async () => {
    const { store, conflicts } = fakeStore([
      { scopeType: "company", scopeId: "co_1", skills: [companyHexRule()] },
      { scopeType: "repository", scopeId: "repo_1", skills: [repoLegacyOrmRule()] },
    ]);
    const runtime = new SkillRuntime(store);
    const context = { companyId: "co_1", projectId: null, repositoryId: "repo_1", agentId: "agent_1", taskHint: "" };
    await runtime.resolve("arun_a", context);
    const second = await runtime.resolve("arun_b", context);

    assert.equal(conflicts.size, 1);
    if (second.outcome === "BLOCKED") {
      assert.equal(second.conflicts[0].id, [...conflicts.values()][0].id);
    }
  });
});

describe("SkillRuntime.resolve — multiple independent conflicts", () => {
  function secondConflictPair(): { higher: SkillPackage; lower: SkillPackage } {
    return {
      higher: {
        id: "skill_security",
        slug: "security",
        name: "Security: no plaintext secrets",
        mode: "enforce",
        scope: "company",
        kind: "security",
        priority: 80,
        instructions: "Application must not import raw-secrets.",
        rules: [{ id: "r1", sourceLayer: "application", targetLayer: "rawsecrets", dependency: "forbidden", statement: "application must not import raw-secrets" }],
      },
      lower: {
        id: "skill_debug_tool",
        slug: "debug-tool",
        name: "Debug tooling",
        mode: "advisory",
        scope: "agent",
        kind: "coding",
        priority: 30,
        instructions: "Application requires raw-secrets for the debug console.",
        rules: [{ id: "r1", sourceLayer: "application", targetLayer: "rawsecrets", dependency: "required", statement: "application requires raw-secrets" }],
      },
    };
  }

  it("stays BLOCKED until every open conflict is resolved, then resumes", async () => {
    const pair2 = secondConflictPair();
    const { store, resolvedIds } = fakeStore([
      { scopeType: "company", scopeId: "co_1", skills: [companyHexRule(), pair2.higher] },
      { scopeType: "repository", scopeId: "repo_1", skills: [repoLegacyOrmRule()] },
      { scopeType: "agent", scopeId: "agent_1", skills: [pair2.lower] },
    ]);
    const runtime = new SkillRuntime(store);
    const context = { companyId: "co_1", projectId: null, repositoryId: "repo_1", agentId: "agent_1", taskHint: "" };

    const first = await runtime.resolve("arun_multi", context);
    assert.equal(first.outcome, "BLOCKED");
    if (first.outcome !== "BLOCKED") throw new Error("expected BLOCKED");
    assert.equal(first.conflicts.length, 2);

    // Resolve only one of the two conflicts.
    resolvedIds.add(first.conflicts[0].id);
    const second = await runtime.reresolve("arun_multi", context);
    assert.equal(second.outcome, "BLOCKED");
    if (second.outcome === "BLOCKED") assert.equal(second.conflicts.length, 1);

    // Resolve the second.
    resolvedIds.add(first.conflicts[1].id);
    const third = await runtime.reresolve("arun_multi", context);
    assert.equal(third.outcome, "READY");
  });
});

describe("SkillRuntime.resolve — governance resolution for the same fingerprint is honored", () => {
  it("re-resolving after status flips to resolved finds the same row (not a duplicate) and unblocks", async () => {
    const { store, conflicts } = fakeStore([
      { scopeType: "company", scopeId: "co_1", skills: [companyHexRule()] },
      { scopeType: "repository", scopeId: "repo_1", skills: [repoLegacyOrmRule()] },
    ]);
    const runtime = new SkillRuntime(store);
    const context = { companyId: "co_1", projectId: null, repositoryId: "repo_1", agentId: "agent_1", taskHint: "" };
    const first = await runtime.resolve("arun_stale", context);
    if (first.outcome !== "BLOCKED") throw new Error("expected BLOCKED");

    const record = conflicts.get(first.conflicts[0].id)!;
    conflicts.set(record.id, { ...record, status: "resolved" });

    const second = await runtime.reresolve("arun_stale", context);
    assert.equal(second.outcome, "READY");
    // The same fingerprint must resolve to the same row, not a new duplicate
    // (Phase D Slice 5 §28/§29) — governance resolutions are looked up by
    // fingerprint identity, not re-created every time the run re-resolves.
    assert.equal(conflicts.size, 1);
  });

  it("a skill-set change that reproduces a materially different conflict is not silently covered by an old resolution", async () => {
    const { store, conflicts } = fakeStore([
      { scopeType: "company", scopeId: "co_1", skills: [companyHexRule()] },
      { scopeType: "repository", scopeId: "repo_1", skills: [repoLegacyOrmRule()] },
    ]);
    const runtime = new SkillRuntime(store);
    const context = { companyId: "co_1", projectId: null, repositoryId: "repo_1", agentId: "agent_1", taskHint: "" };
    const first = await runtime.resolve("arun_v1", context);
    if (first.outcome !== "BLOCKED") throw new Error("expected BLOCKED");
    const record = conflicts.get(first.conflicts[0].id)!;
    conflicts.set(record.id, { ...record, status: "resolved" });

    // A different repository skill with the same layers but a different id
    // (simulating a version bump, since real skill versioning does not exist
    // yet — Phase D Slice 5 §19/§54) fingerprints differently and must be
    // evaluated as a new conflict, not covered by the old resolution.
    const bumped: SkillPackage = { ...repoLegacyOrmRule(), id: "skill_legacy_orm_v2" };
    const { store: store2, conflicts: conflicts2 } = fakeStore([
      { scopeType: "company", scopeId: "co_1", skills: [companyHexRule()] },
      { scopeType: "repository", scopeId: "repo_1", skills: [bumped] },
    ]);
    const runtime2 = new SkillRuntime(store2);
    const second = await runtime2.resolve("arun_v2", context);
    assert.equal(second.outcome, "BLOCKED");
    assert.equal(conflicts2.size, 1);
    if (second.outcome === "BLOCKED") assert.notEqual(second.conflicts[0].fingerprint, record.fingerprint);
  });
});

describe("fingerprintConflict", () => {
  it("is deterministic for the same skill/rule pairing", () => {
    const conflicts = detectSkillConflicts([companyHexRule(), repoLegacyOrmRule()]);
    assert.equal(conflicts.length, 1);
    const fp1 = fingerprintConflict(conflicts[0]);
    const fp2 = fingerprintConflict(conflicts[0]);
    assert.equal(fp1, fp2);
  });
});
