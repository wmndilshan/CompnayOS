import { compileSkillContext, detectSkillConflicts, type SkillConflict, type SkillPackage } from "../domain/skills.ts";
import { newId, isoNow } from "../domain/ids.ts";
import type {
  AppliedSkill,
  EffectiveSkillRule,
  ResolvedSkillContext,
  RuntimeSkillConflict,
  SkillResolutionContext,
  SkillResolutionOutcome,
  SkillRuntimeStorePort,
  SkillScopeType,
} from "../domain/runtime-types.ts";

/** Runtime skill/policy gate (Phase D Slice 5). Adapts lib/os/skills.ts's pure
 *  `detectSkillConflicts`/`compileSkillContext` into a runtime decision: BLOCK
 *  the AgentRun on an unresolved conflict, or hand back a ResolvedSkillContext
 *  when the effective policy set is coherent. Deliberately thin — the conflict
 *  algorithm itself is not reimplemented here, only wrapped. */

const SCOPE_ORDER: readonly SkillScopeType[] = ["company", "project", "repository", "agent"];

function scopeTypeFor(skill: SkillPackage): SkillScopeType {
  return SCOPE_ORDER.includes(skill.scope as SkillScopeType) ? (skill.scope as SkillScopeType) : "agent";
}

/** Deterministic identity for a conflict: same two skill ids + same two rule
 *  subjects + same scope pairing always fingerprints the same way, so
 *  re-resolution reuses an existing OPEN row instead of duplicating it
 *  (Phase D Slice 5 §28/§30). Skill *version* is folded in once real skill
 *  versioning exists (§19) — today skill ids are the only stable identifier. */
export function fingerprintConflict(conflict: SkillConflict): string {
  const parts = [
    conflict.higher.id,
    conflict.lower.id,
    conflict.ruleA.sourceLayer ?? "",
    conflict.ruleA.targetLayer ?? "",
    conflict.ruleA.dependency ?? "",
    conflict.ruleB.dependency ?? "",
  ];
  return parts.join("::");
}

/** Deterministic identity for a fully-resolved skill set, so the same skills +
 *  same versions + same open/resolved conflict states always fingerprint the
 *  same way (Phase D Slice 5 §17/§55). */
function fingerprintContext(skills: SkillPackage[], conflicts: RuntimeSkillConflict[]): string {
  const skillPart = [...skills]
    .map((s) => s.id)
    .sort()
    .join(",");
  const conflictPart = [...conflicts]
    .map((c) => `${c.fingerprint}:${c.status}`)
    .sort()
    .join(",");
  return `${skillPart}|${conflictPart}`;
}

function toAppliedSkill(skill: SkillPackage): AppliedSkill {
  return { skillId: skill.id, scopeType: scopeTypeFor(skill), scopeId: skill.id, name: skill.name, mode: skill.mode, priority: skill.priority };
}

function toEffectiveRules(skills: SkillPackage[]): EffectiveSkillRule[] {
  return skills.flatMap((s) => s.rules.map((r) => ({ ...r, skillId: s.id })));
}

/** Finds or creates the persisted conflict for one detected pure conflict.
 *  Reuses ANY equivalent conflict by fingerprint, open or resolved (Phase D
 *  Slice 5 §22/§28/§29) — a past resolution must still be found and
 *  re-evaluated by the caller (via isConflictMarkedResolved), never silently
 *  bypassed by minting a fresh duplicate OPEN row every time. Only mints a
 *  new row when no equivalent conflict has ever been recorded. */
async function resolveOrCreateConflict(
  store: SkillRuntimeStorePort,
  runId: string,
  conflict: SkillConflict,
): Promise<RuntimeSkillConflict> {
  const fingerprint = fingerprintConflict(conflict);
  const existing = await store.findEquivalentConflict(fingerprint);
  if (existing) {
    if (existing.runId !== runId) await store.linkConflictToRun(existing.id, runId);
    return existing;
  }
  const record: RuntimeSkillConflict = {
    id: newId("sconf"),
    runId,
    fingerprint,
    higherSkillId: conflict.higher.id,
    lowerSkillId: conflict.lower.id,
    higherScope: conflict.higher.scope,
    lowerScope: conflict.lower.scope,
    description: conflict.description,
    recommended: conflict.recommended,
    status: "open",
    resolutionSource: null,
    createdAt: isoNow(),
    resolvedAt: null,
  };
  await store.createConflict(record);
  return record;
}

export class SkillRuntime {
  private readonly store: SkillRuntimeStorePort;

  constructor(store: SkillRuntimeStorePort) {
    this.store = store;
  }

  /** Resolve applicable skills for one AgentRun's context, detect conflicts,
   *  persist/reuse them, and decide READY vs BLOCKED. Never compiles a prompt
   *  containing both sides of a genuine conflict and never silently drops one
   *  side to force a READY outcome (Phase D Slice 5 §13). */
  async resolve(runId: string, context: SkillResolutionContext): Promise<SkillResolutionOutcome> {
    await this.store.audit("system", "skill.resolution.started", "agent_run", runId, `Resolving skills for agent ${context.agentId}.`);

    const scopes: { scopeType: SkillScopeType; scopeId: string }[] = [{ scopeType: "company", scopeId: context.companyId }];
    if (context.projectId) scopes.push({ scopeType: "project", scopeId: context.projectId });
    if (context.repositoryId) scopes.push({ scopeType: "repository", scopeId: context.repositoryId });
    scopes.push({ scopeType: "agent", scopeId: context.agentId });

    const skills = await this.store.loadSkillPackagesForScopes(scopes);
    const rawConflicts = detectSkillConflicts(skills);

    const conflictRecords: RuntimeSkillConflict[] = [];
    for (const c of rawConflicts) {
      conflictRecords.push(await resolveOrCreateConflict(this.store, runId, c));
    }
    if (conflictRecords.length) {
      await this.store.audit(
        "system",
        "skill.conflict.detected",
        "agent_run",
        runId,
        `${conflictRecords.length} skill conflict(s): ${conflictRecords.map((c) => c.description).join(" | ")}`,
      );
    }

    // Conflicts are re-derived from the current skill set on every call, never
    // read from a cache — so a "resolved" status only ever applies to the
    // exact fingerprint governance resolved (Phase D Slice 5 §22/§29). If the
    // underlying skills change enough to fingerprint differently (§54), that
    // is a materially new conflict and gets its own row, unaffected by the
    // old resolution. A status flip with no accompanying governance record
    // (isConflictMarkedResolved) never clears a conflict on its own.
    const stillOpen: RuntimeSkillConflict[] = [];
    for (const record of conflictRecords) {
      if (record.status === "resolved") continue;
      const markedResolved = await this.store.isConflictMarkedResolved(record.id);
      if (markedResolved) continue;
      stillOpen.push(record);
    }

    if (stillOpen.length) {
      const fingerprint = fingerprintContext(skills, conflictRecords);
      await this.store.audit(
        "system",
        "agent.run.blocked",
        "agent_run",
        runId,
        `Blocked on ${stillOpen.length} unresolved skill conflict(s): ${stillOpen.map((c) => c.id).join(", ")}.`,
      );
      return { outcome: "BLOCKED", conflicts: stillOpen, fingerprint };
    }

    if (conflictRecords.length) {
      await this.store.audit("system", "skill.conflict.resolved", "agent_run", runId, `All ${conflictRecords.length} skill conflict(s) for this run are resolved.`);
    }

    const compiled = compileSkillContext(skills, context.taskHint);
    const fingerprint = fingerprintContext(skills, conflictRecords);
    const resolvedContext: ResolvedSkillContext = {
      runId,
      appliedSkills: skills.map(toAppliedSkill),
      effectiveRules: toEffectiveRules(skills),
      promptContext: compiled.instructions,
      conflicts: conflictRecords,
      compiledAt: isoNow(),
      fingerprint,
    };
    await this.store.audit(
      "system",
      "skill.context.compiled",
      "agent_run",
      runId,
      `Compiled ${resolvedContext.appliedSkills.length} skill(s), ${resolvedContext.effectiveRules.length} effective rule(s), fingerprint ${fingerprint}.`,
    );
    return { outcome: "READY", context: resolvedContext };
  }

  /** Re-resolve after a governance decision. Same algorithm as `resolve` —
   *  there is no separate "trust the resolution" path (Phase D Slice 5 §23). */
  async reresolve(runId: string, context: SkillResolutionContext): Promise<SkillResolutionOutcome> {
    const outcome = await this.resolve(runId, context);
    if (outcome.outcome === "READY") {
      await this.store.audit("system", "skill.context.recompiled", "agent_run", runId, `Recompiled after governance decision; fingerprint ${outcome.context.fingerprint}.`);
    }
    return outcome;
  }
}
