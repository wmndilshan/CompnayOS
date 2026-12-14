import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { evaluateApprovalAuthority, evaluateAuthority } from "./authority.ts";
import type { AuthorityPolicy, OrganizationalActor } from "../domain/runtime-types.ts";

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

const ceo = actor({ id: "ceo", role: "CEO", authorityLevel: 50 });
const cto = actor({ id: "cto", role: "CTO", managerId: "ceo", departmentId: "eng", authorityLevel: 40 });
const lead = actor({ id: "lead", role: "Backend Lead", managerId: "cto", departmentId: "eng", teamId: "backend", authorityLevel: 10 });
const backend = actor({ id: "backend", role: "Backend Engineer", managerId: "lead", departmentId: "eng", teamId: "backend", authorityLevel: 0 });
const qa = actor({ id: "qa", role: "QA Engineer", managerId: "cto", departmentId: "eng", teamId: "qa", authorityLevel: 0 });
const cfo = actor({ id: "cfo", role: "CFO", managerId: "ceo", departmentId: "finance", authorityLevel: 40 });
const accountant = actor({ id: "accountant", role: "Accountant", managerId: "cfo", departmentId: "finance", teamId: "finance-ops", authorityLevel: 0 });
const owner = actor({ id: "owner", type: "human", role: "Owner", authorityLevel: 100 });

const ORG_TREE = [ceo, cto, lead, backend, qa, cfo, accountant, owner];

describe("evaluateAuthority — messaging defaults", () => {
  it("same-team MESSAGE is allowed by default", () => {
    const teammate = actor({ id: "backend2", managerId: "lead", departmentId: "eng", teamId: "backend" });
    const decision = evaluateAuthority({ actor: backend, action: "MESSAGE_SEND", target: teammate }, []);
    assert.equal(decision.decision, "ALLOW");
  });

  it("subordinate -> manager STATUS-shaped MESSAGE_SEND is allowed", () => {
    const decision = evaluateAuthority({ actor: backend, action: "MESSAGE_SEND", target: lead }, []);
    assert.equal(decision.decision, "ALLOW");
  });

  it("cross-department MESSAGE is allowed by default (informational collaboration, §57)", () => {
    const decision = evaluateAuthority({ actor: backend, action: "MESSAGE_SEND", target: accountant }, []);
    assert.equal(decision.decision, "ALLOW");
  });

  it("ESCALATE up the manager chain is allowed by default", () => {
    const decision = evaluateAuthority({ actor: backend, action: "ESCALATE", target: lead }, []);
    assert.equal(decision.decision, "ALLOW");
  });
});

describe("evaluateAuthority — command direction", () => {
  it("manager -> direct report COMMAND_SEND is allowed by structural default", () => {
    const decision = evaluateAuthority({ actor: lead, action: "COMMAND_SEND", target: backend }, []);
    assert.equal(decision.decision, "ALLOW");
  });

  it("subordinate -> manager COMMAND_SEND is denied", () => {
    const decision = evaluateAuthority({ actor: backend, action: "COMMAND_SEND", target: lead }, []);
    assert.equal(decision.decision, "DENY");
    if (decision.decision === "DENY") assert.equal(decision.reason, "UPWARD_COMMAND");
  });

  it("skip-level manager -> descendant COMMAND_SEND is allowed", () => {
    const decision = evaluateAuthority({ actor: cto, action: "COMMAND_SEND", target: backend, orgActors: ORG_TREE }, []);
    assert.equal(decision.decision, "ALLOW");
  });

  it("unrelated same-department peers get no command authority by default", () => {
    const decision = evaluateAuthority({ actor: backend, action: "COMMAND_SEND", target: qa }, []);
    assert.equal(decision.decision, "DENY");
  });
});

describe("evaluateAuthority — cross-department delegation", () => {
  it("cross-department TASK_DELEGATE escalates rather than flat-denying", () => {
    const decision = evaluateAuthority({ actor: backend, action: "TASK_DELEGATE", target: accountant }, []);
    assert.equal(decision.decision, "ESCALATE");
  });

  it("CFO commanding a Backend Agent (cross-department, same exec level) escalates, not allowed outright", () => {
    const decision = evaluateAuthority({ actor: cfo, action: "COMMAND_SEND", target: backend }, []);
    assert.equal(decision.decision, "ESCALATE");
  });

  it("an explicit company-level policy can allow cross-department delegation for a specific case", () => {
    const policies: AuthorityPolicy[] = [
      { level: "company", scopeId: "company_1", grants: [{ action: "TASK_DELEGATE", effect: "allow", scope: ["cross-department"] }] },
    ];
    const decision = evaluateAuthority({ actor: backend, action: "TASK_DELEGATE", target: accountant }, policies);
    assert.equal(decision.decision, "ALLOW");
  });
});

describe("evaluateAuthority — deny wins (policy inheritance)", () => {
  it("company-level DENY beats a department/actor-level ALLOW for the same action", () => {
    const policies: AuthorityPolicy[] = [
      { level: "company", scopeId: "company_1", grants: [{ action: "AGENT_CANCEL", effect: "deny" }] },
      { level: "department", scopeId: "eng", grants: [{ action: "AGENT_CANCEL", effect: "allow" }] },
      { level: "actor", scopeId: "lead", grants: [{ action: "AGENT_CANCEL", effect: "allow" }] },
    ];
    const decision = evaluateAuthority({ actor: lead, action: "AGENT_CANCEL", target: backend }, policies);
    assert.equal(decision.decision, "DENY");
    if (decision.decision === "DENY") assert.equal(decision.reason, "EXPLICIT_DENY");
  });

  it("an ALLOW with no conflicting DENY anywhere in the stack succeeds", () => {
    const policies: AuthorityPolicy[] = [{ level: "team", scopeId: "backend", grants: [{ action: "AGENT_CANCEL", effect: "allow" }] }];
    const decision = evaluateAuthority({ actor: lead, action: "AGENT_CANCEL", target: backend }, policies);
    assert.equal(decision.decision, "ALLOW");
  });
});

describe("evaluateAuthority — domain scope", () => {
  it("CFO commanding engineering directly is escalated even though CFO/CTO share exec authorityLevel", () => {
    const decision = evaluateAuthority({ actor: cfo, action: "WORKFLOW_START", target: backend }, []);
    assert.notEqual(decision.decision, "ALLOW");
  });

  it("owner (human, top of graph, cross-department reach) can still be granted explicit company-wide authority", () => {
    const policies: AuthorityPolicy[] = [{ level: "actor", scopeId: "owner", grants: [{ action: "COMMAND_SEND", effect: "allow" }] }];
    const decision = evaluateAuthority({ actor: owner, action: "COMMAND_SEND", target: backend }, policies);
    assert.equal(decision.decision, "ALLOW");
  });
});

describe("evaluateAuthority — runtime control actions (pause/cancel/takeover)", () => {
  it("manager pausing a subordinate's run is allowed by structural default", () => {
    const decision = evaluateAuthority({ actor: lead, action: "AGENT_PAUSE", target: backend }, []);
    assert.equal(decision.decision, "ALLOW");
  });

  it("an unrelated agent pausing another agent's run is denied", () => {
    const decision = evaluateAuthority({ actor: qa, action: "AGENT_PAUSE", target: backend }, []);
    assert.equal(decision.decision, "DENY");
  });

  it("subordinate cancelling their manager's run is denied", () => {
    const decision = evaluateAuthority({ actor: backend, action: "AGENT_CANCEL", target: lead }, []);
    assert.equal(decision.decision, "DENY");
    if (decision.decision === "DENY") assert.equal(decision.reason, "UPWARD_COMMAND");
  });

  it("owner can be granted TAKEOVER over any run via explicit company-wide policy", () => {
    const policies: AuthorityPolicy[] = [{ level: "actor", scopeId: "owner", grants: [{ action: "AGENT_TAKEOVER", effect: "allow" }] }];
    const decision = evaluateAuthority({ actor: owner, action: "AGENT_TAKEOVER", target: qa }, policies);
    assert.equal(decision.decision, "ALLOW");
  });
});

describe("evaluateAuthority — self", () => {
  it("an actor always has authority over actions targeting itself", () => {
    const decision = evaluateAuthority({ actor: backend, action: "ESCALATE", target: backend }, []);
    assert.equal(decision.decision, "ALLOW");
  });
});

describe("evaluateAuthority — explanation payload", () => {
  it("DENY includes a structured, non-vague explanation", () => {
    const decision = evaluateAuthority({ actor: backend, action: "COMMAND_SEND", target: lead }, []);
    assert.equal(decision.decision, "DENY");
    if (decision.decision === "DENY") {
      assert.equal(decision.explanation.relationship, "direct-report");
      assert.equal(decision.explanation.actorDepartmentId, "eng");
    }
  });

  it("ALLOW records which policy source granted it when policy-driven", () => {
    const policies: AuthorityPolicy[] = [{ level: "team", scopeId: "backend", grants: [{ action: "AGENT_CANCEL", effect: "allow" }] }];
    const decision = evaluateAuthority({ actor: lead, action: "AGENT_CANCEL", target: backend }, policies);
    assert.equal(decision.decision, "ALLOW");
    if (decision.decision === "ALLOW") {
      assert.equal(decision.source.length, 1);
      assert.equal(decision.source[0].level, "team");
    }
  });
});

describe("evaluateAuthority — cross-company", () => {
  it("actors in different companies never have authority over each other", () => {
    const outsider = actor({ id: "outsider", companyId: "company_2" });
    const decision = evaluateAuthority({ actor: outsider, action: "MESSAGE_SEND", target: backend }, []);
    assert.equal(decision.decision, "DENY");
    if (decision.decision === "DENY") assert.equal(decision.reason, "CROSS_COMPANY");
  });
});

describe("evaluateApprovalAuthority — risk-tiered structural default (Phase D Slice 6)", () => {
  it("a lead (authorityLevel 10) may decide a HIGH-risk request for a report", () => {
    const decision = evaluateApprovalAuthority(lead, backend, "high", [], ORG_TREE);
    assert.equal(decision.decision, "ALLOW");
  });

  it("a lead (authorityLevel 10) may NOT decide a CRITICAL-risk request (requires 40+)", () => {
    const decision = evaluateApprovalAuthority(lead, backend, "critical", [], ORG_TREE);
    assert.equal(decision.decision, "DENY");
    if (decision.decision === "DENY") assert.equal(decision.reason, "MISSING_CAPABILITY");
  });

  it("a CTO (authorityLevel 40) may decide a CRITICAL-risk request", () => {
    const decision = evaluateApprovalAuthority(cto, backend, "critical", [], ORG_TREE);
    assert.equal(decision.decision, "ALLOW");
  });

  it("an individual contributor (authorityLevel 0) may not decide even a HIGH-risk request", () => {
    const decision = evaluateApprovalAuthority(qa, backend, "high", [], ORG_TREE);
    assert.equal(decision.decision, "DENY");
  });

  it("an actor may never approve their own request (self-approval is denied even for an executive)", () => {
    const decision = evaluateApprovalAuthority(ceo, ceo, "critical", [], ORG_TREE);
    assert.equal(decision.decision, "DENY");
    if (decision.decision === "DENY") assert.equal(decision.reason, "MISSING_CAPABILITY");
  });

  it("cross-company deciders are always denied", () => {
    const outsider = actor({ id: "outsider2", companyId: "company_2", authorityLevel: 100 });
    const decision = evaluateApprovalAuthority(outsider, backend, "critical", []);
    assert.equal(decision.decision, "DENY");
    if (decision.decision === "DENY") assert.equal(decision.reason, "CROSS_COMPANY");
  });

  it("an explicit company-level APPROVAL_DECIDE deny beats a sufficient authorityLevel", () => {
    const policies: AuthorityPolicy[] = [{ level: "company", scopeId: "company_1", grants: [{ action: "APPROVAL_DECIDE", effect: "deny" }] }];
    const decision = evaluateApprovalAuthority(ceo, backend, "high", policies, ORG_TREE);
    assert.equal(decision.decision, "DENY");
    if (decision.decision === "DENY") assert.equal(decision.reason, "EXPLICIT_DENY");
  });

  it("an explicit actor-level APPROVAL_DECIDE allow overrides an insufficient authorityLevel", () => {
    const policies: AuthorityPolicy[] = [{ level: "actor", scopeId: "qa", grants: [{ action: "APPROVAL_DECIDE", effect: "allow" }] }];
    const decision = evaluateApprovalAuthority(qa, backend, "critical", policies, ORG_TREE);
    assert.equal(decision.decision, "ALLOW");
  });
});
