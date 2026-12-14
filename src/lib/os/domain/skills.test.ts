import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { compileSkillContext, detectSkillConflicts, parseSkillMarkdown, type SkillPackage } from "./skills.ts";

const COMPANY_HEX_RULE: SkillPackage = {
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

const REPO_LEGACY_ORM_RULE: SkillPackage = {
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

describe("skill compiler", () => {
  it("parses forbidden-layer rules", () => {
    const rules = parseSkillMarkdown("- MUST NOT let domain import infrastructure");
    assert.equal(rules[0]?.dependency, "forbidden");
  });

  it("surfaces a hexagonal-vs-legacy-ORM style conflict", () => {
    const conflicts = detectSkillConflicts([COMPANY_HEX_RULE, REPO_LEGACY_ORM_RULE]);
    assert.ok(conflicts.length >= 1);
    assert.equal(conflicts[0].higher.scope, "company");
    assert.equal(conflicts[0].lower.scope, "repository");
  });

  it("does not silently drop the higher safety policy", () => {
    const compiled = compileSkillContext([COMPANY_HEX_RULE, REPO_LEGACY_ORM_RULE], "refactor architecture");
    assert.ok(compiled.conflicts.length >= 1);
    assert.ok(compiled.rules.some((r) => r.dependency === "forbidden"));
  });
});
