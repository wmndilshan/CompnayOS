import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deriveRelationship, isAncestorManager, isDescendant, isDirectReport, managerChain, relationshipFromTargetPerspective, validateOrgGraph } from "./hierarchy.ts";
import type { OrganizationalActor } from "./runtime-types.ts";

function actor(overrides: Partial<OrganizationalActor> & { id: string }): OrganizationalActor {
  return {
    companyId: "company_1",
    type: "agent",
    name: overrides.id,
    role: "Engineer",
    departmentId: null,
    teamId: null,
    managerId: null,
    authorityLevel: 0,
    ...overrides,
  };
}

// A representative tree: CEO -> CTO -> {Lead} -> {Backend, QA}
function orgTree(): OrganizationalActor[] {
  return [
    actor({ id: "ceo", role: "CEO", authorityLevel: 50 }),
    actor({ id: "cto", role: "CTO", managerId: "ceo", departmentId: "eng", authorityLevel: 40 }),
    actor({ id: "lead", role: "Backend Lead", managerId: "cto", departmentId: "eng", teamId: "backend", authorityLevel: 10 }),
    actor({ id: "backend", role: "Backend Engineer", managerId: "lead", departmentId: "eng", teamId: "backend", authorityLevel: 0 }),
    actor({ id: "qa", role: "QA Engineer", managerId: "cto", departmentId: "eng", teamId: "qa", authorityLevel: 0 }),
    actor({ id: "cfo", role: "CFO", managerId: "ceo", departmentId: "finance", authorityLevel: 40 }),
    actor({ id: "accountant", role: "Accountant", managerId: "cfo", departmentId: "finance", teamId: "finance-ops", authorityLevel: 0 }),
  ];
}

describe("managerChain", () => {
  it("returns the full chain to the top, nearest first", () => {
    const actors = orgTree();
    assert.deepEqual(
      managerChain("backend", actors).map((a) => a.id),
      ["lead", "cto", "ceo"],
    );
  });

  it("is empty for an actor with no manager", () => {
    assert.deepEqual(managerChain("ceo", orgTree()), []);
  });

  it("does not infinite-loop against a cyclic graph", () => {
    const actors = [actor({ id: "a", managerId: "b" }), actor({ id: "b", managerId: "a" })];
    const chain = managerChain("a", actors);
    assert.ok(chain.length <= 2);
  });
});

describe("isAncestorManager / isDescendant / isDirectReport", () => {
  it("direct manager is both a direct report relation and an ancestor manager", () => {
    const actors = orgTree();
    assert.equal(isDirectReport("backend", "lead", actors), true);
    assert.equal(isAncestorManager("lead", "backend", actors), true);
  });

  it("a non-direct ancestor (skip-level) is an ancestor manager but not a direct report", () => {
    const actors = orgTree();
    assert.equal(isDirectReport("backend", "cto", actors), false);
    assert.equal(isAncestorManager("cto", "backend", actors), true);
  });

  it("isDescendant is the inverse of isAncestorManager", () => {
    const actors = orgTree();
    assert.equal(isDescendant("backend", "cto", actors), true);
    assert.equal(isDescendant("cto", "backend", actors), false);
  });

  it("unrelated actors are neither ancestor nor descendant", () => {
    const actors = orgTree();
    assert.equal(isAncestorManager("cfo", "backend", actors), false);
    assert.equal(isDescendant("backend", "cfo", actors), false);
  });
});

describe("deriveRelationship", () => {
  it("self", () => {
    assert.equal(deriveRelationship("backend", "backend", orgTree()), "self");
  });

  it("manager: lead relative to backend (lead manages backend)", () => {
    assert.equal(deriveRelationship("lead", "backend", orgTree()), "manager");
  });

  it("direct-report: backend relative to lead (backend reports to lead)", () => {
    assert.equal(deriveRelationship("backend", "lead", orgTree()), "direct-report");
  });

  it("manager (skip-level): cto relative to backend", () => {
    assert.equal(deriveRelationship("cto", "backend", orgTree()), "manager");
  });

  it("direct-report (skip-level): backend relative to cto", () => {
    assert.equal(deriveRelationship("backend", "cto", orgTree()), "direct-report");
  });

  it("same-team: backend and lead are both on the backend team (but lead outranks via manager check first)", () => {
    // lead IS backend's manager, so manager/direct-report wins over same-team by design.
    assert.equal(deriveRelationship("backend", "lead", orgTree()), "direct-report");
  });

  it("same-team: two siblings with no manager relation", () => {
    const actors = [...orgTree(), actor({ id: "backend2", managerId: "lead", departmentId: "eng", teamId: "backend" })];
    assert.equal(deriveRelationship("backend", "backend2", actors), "same-team");
  });

  it("same-department: backend and qa share engineering but different teams", () => {
    assert.equal(deriveRelationship("backend", "qa", orgTree()), "same-department");
  });

  it("cross-department: backend (engineering) and accountant (finance)", () => {
    assert.equal(deriveRelationship("backend", "accountant", orgTree()), "cross-department");
  });

  it("unrelated: different companies", () => {
    const actors = [actor({ id: "a", companyId: "co1" }), actor({ id: "b", companyId: "co2" })];
    assert.equal(deriveRelationship("a", "b", actors), "unrelated");
  });
});

describe("relationshipFromTargetPerspective", () => {
  it("from the report's perspective, their direct manager reads as 'manager'", () => {
    assert.equal(relationshipFromTargetPerspective("backend", "lead", orgTree()), "manager");
  });

  it("from the manager's perspective, their direct report reads as 'direct-report'", () => {
    assert.equal(relationshipFromTargetPerspective("lead", "backend", orgTree()), "direct-report");
  });

  it("from a skip-level report's perspective, a higher manager reads as 'ancestor-manager'", () => {
    assert.equal(relationshipFromTargetPerspective("backend", "cto", orgTree()), "ancestor-manager");
  });

  it("from a skip-level manager's perspective, a lower report reads as 'descendant'", () => {
    assert.equal(relationshipFromTargetPerspective("cto", "backend", orgTree()), "descendant");
  });
});

describe("validateOrgGraph", () => {
  it("a valid tree produces no issues", () => {
    assert.deepEqual(validateOrgGraph(orgTree()), []);
  });

  it("rejects self-management", () => {
    const actors = [actor({ id: "a", managerId: "a" })];
    const issues = validateOrgGraph(actors);
    assert.equal(issues.length, 1);
    assert.equal(issues[0].code, "SELF_MANAGER");
  });

  it("rejects a two-node manager cycle", () => {
    const actors = [actor({ id: "a", managerId: "b" }), actor({ id: "b", managerId: "a" })];
    const issues = validateOrgGraph(actors);
    assert.ok(issues.some((i) => i.code === "MANAGER_CYCLE"));
  });

  it("rejects a longer manager cycle", () => {
    const actors = [actor({ id: "a", managerId: "b" }), actor({ id: "b", managerId: "c" }), actor({ id: "c", managerId: "a" })];
    const issues = validateOrgGraph(actors);
    assert.ok(issues.some((i) => i.code === "MANAGER_CYCLE"));
  });

  it("rejects a cross-company manager reference", () => {
    const actors = [actor({ id: "a", companyId: "co1", managerId: "b" }), actor({ id: "b", companyId: "co2" })];
    const issues = validateOrgGraph(actors);
    assert.equal(issues[0].code, "CROSS_COMPANY_MANAGER");
  });

  it("rejects a missing manager reference", () => {
    const actors = [actor({ id: "a", managerId: "ghost" })];
    const issues = validateOrgGraph(actors);
    assert.equal(issues[0].code, "MISSING_MANAGER");
  });

  it("an actor with no manager (top of the tree) is always valid", () => {
    assert.deepEqual(validateOrgGraph([actor({ id: "ceo" })]), []);
  });
});
