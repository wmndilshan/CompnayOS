import type { SkillMode } from "./types.ts";

export interface SkillPackage {
  id: string;
  slug: string;
  name: string;
  mode: SkillMode;
  scope: string;
  kind: string;
  priority: number;
  rules: SkillRule[];
  instructions: string;
}

export interface SkillRule {
  id: string;
  sourceLayer: string | null;
  targetLayer: string | null;
  dependency: "forbidden" | "allowed" | "required" | null;
  statement: string;
}

export interface CompiledSkillContext {
  instructions: string[];
  rules: SkillRule[];
  conflicts: SkillConflict[];
}

export interface SkillConflict {
  higher: SkillPackage;
  lower: SkillPackage;
  ruleA: SkillRule;
  ruleB: SkillRule;
  description: string;
  recommended: string;
}

const SCOPE_RANK: Record<string, number> = {
  platform: 100,
  organization: 90,
  company: 80,
  department: 70,
  team: 60,
  project: 50,
  repository: 40,
  agent: 30,
  task: 20,
};

export function scopeRank(scope: string): number {
  return SCOPE_RANK[scope] ?? 0;
}

export function parseSkillMarkdown(md: string): SkillRule[] {
  const rules: SkillRule[] = [];
  const lines = md.split("\n");
  for (const line of lines) {
    const m = line.match(/^\s*[-*]\s+(?:MUST NOT|must not)\s+(.+)/i);
    if (m) {
      const statement = m[1].trim();
      const layers = statement.match(/(\w+)\s+.*\s+(\w+)/);
      rules.push({
        id: `rule_${rules.length + 1}`,
        statement,
        sourceLayer: layers?.[1]?.toLowerCase() ?? null,
        targetLayer: layers?.[2]?.toLowerCase() ?? null,
        dependency: "forbidden",
      });
    }
  }
  const jsonBlocks = md.match(/```json\n([\s\S]*?)```/g) ?? [];
  for (const block of jsonBlocks) {
    const raw = block.replace(/```json\n?/, "").replace(/```$/, "");
    try {
      const parsed = JSON.parse(raw) as SkillRule | SkillRule[];
      const list = Array.isArray(parsed) ? parsed : [parsed];
      for (const r of list) {
        if (r && r.statement) {
          rules.push({
            id: r.id ?? `rule_${rules.length + 1}`,
            statement: r.statement,
            sourceLayer: r.sourceLayer ?? null,
            targetLayer: r.targetLayer ?? null,
            dependency: r.dependency ?? null,
          });
        }
      }
    } catch {
      /* ignore malformed policy blocks */
    }
  }
  return rules;
}

export function detectSkillConflicts(skills: SkillPackage[]): SkillConflict[] {
  const ranked = [...skills].sort((a, b) => b.priority - a.priority);
  const conflicts: SkillConflict[] = [];
  for (let i = 0; i < ranked.length; i++) {
    for (let j = i + 1; j < ranked.length; j++) {
      const a = ranked[i];
      const b = ranked[j];
      for (const ra of a.rules) {
        for (const rb of b.rules) {
          if (!ra.sourceLayer || !rb.sourceLayer) continue;
          if (ra.sourceLayer !== rb.sourceLayer || ra.targetLayer !== rb.targetLayer) continue;
          if (ra.dependency && rb.dependency && ra.dependency !== rb.dependency) {
            conflicts.push({
              higher: a,
              lower: b,
              ruleA: ra,
              ruleB: rb,
              description: `${a.name} forbids ${ra.sourceLayer} → ${ra.targetLayer} while ${b.name} requires it.`,
              recommended: `Keep ${a.name} (${a.scope}). Treat ${b.name} as a migration exception, not a silent override.`,
            });
          }
        }
      }
    }
  }
  return conflicts;
}

export function compileSkillContext(skills: SkillPackage[], taskHint: string): CompiledSkillContext {
  const conflicts = detectSkillConflicts(skills);
  const conflictIds = new Set(conflicts.flatMap((c) => [c.higher.id, c.lower.id]));
  const relevant = skills.filter((s) => {
    if (conflictIds.has(s.id)) return true;
    if (!taskHint) return true;
    const hay = `${s.name} ${s.kind} ${s.instructions}`.toLowerCase();
    const words = taskHint.toLowerCase().split(/\W+/).filter((w) => w.length > 4);
    return words.length === 0 || words.some((w) => hay.includes(w)) || s.scope === "platform" || s.kind === "architecture";
  });
  const suppressed = new Set(conflicts.map((c) => c.lower.id));
  const active = relevant.filter((s) => !suppressed.has(s.id) || s.mode === "enforce");
  return {
    instructions: active.map((s) => `[${s.scope}/${s.mode}] ${s.instructions}`),
    rules: active.flatMap((s) => s.rules),
    conflicts,
  };
}
