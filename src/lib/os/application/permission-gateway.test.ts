import assert from "node:assert/strict";
import { describe, it, before, after } from "node:test";
import { evaluateToolRequest } from "./permission-gateway.ts";
import { ROLE_TOOLS } from "../domain/tools.ts";
import { BOUNDARIES } from "../domain/qa.ts";
import type { AgentIdentity } from "../domain/runtime-types.ts";

function identity(role: string, tools: string[]): AgentIdentity {
  return { id: `agent_${role.toLowerCase().replace(/\s+/g, "_")}`, role, tools };
}

// BOUNDARIES ships empty by default (no real target repository/sandbox to
// define paths against yet — see qa.ts's header comment). This suite is
// specifically about path-boundary behavior, so it declares an explicit
// fixture table for its own duration and restores the empty table after —
// visible, scoped test data, not hidden global mock state.
const ORIGINAL_BOUNDARIES = { ...BOUNDARIES };
before(() => {
  Object.assign(BOUNDARIES, {
    qa: { role: "qa", allowedPaths: ["src/**"], deniedPaths: [".env", "**/.env*"], deniedTools: ["git.push", "credential.write"], network: "none", maxTokens: 400 },
    backend: { role: "backend", allowedPaths: ["src/**"], deniedPaths: [".env", "**/.env*", "src/admin/**"], deniedTools: [], network: "none", maxTokens: 800 },
    security: { role: "security", allowedPaths: ["src/**"], deniedPaths: [".env", "**/.env*"], deniedTools: [], network: "none", maxTokens: 360 },
  });
});
after(() => {
  for (const key of Object.keys(BOUNDARIES)) delete (BOUNDARIES as Record<string, unknown>)[key];
  Object.assign(BOUNDARIES, ORIGINAL_BOUNDARIES);
});

describe("permission gateway — allowed low-risk tool", () => {
  it("Backend Agent may run git.diff (low risk, on role list, path in bounds)", () => {
    const decision = evaluateToolRequest({
      identity: identity("Backend Engineer", ROLE_TOOLS.backend),
      toolId: "git.diff",
      path: "src/payments/payment.controller.ts",
    });
    assert.deepEqual(decision, { outcome: "allow", risk: "low" });
  });

  it("Backend Agent may run file.edit (medium risk) inside the payments boundary", () => {
    const decision = evaluateToolRequest({
      identity: identity("Backend Engineer", ROLE_TOOLS.backend),
      toolId: "file.edit",
      path: "src/payments/payment.service.ts",
    });
    assert.equal(decision.outcome, "allow");
    assert.equal(decision.risk, "medium");
  });
});

describe("permission gateway — denied role tool", () => {
  it("QA Agent requesting git.push is denied before any implementation could run", () => {
    const decision = evaluateToolRequest({ identity: identity("QA Engineer", ROLE_TOOLS.qa), toolId: "git.push" });
    assert.equal(decision.outcome, "deny");
    if (decision.outcome !== "deny") return;
    assert.equal(decision.code, "TOOL_NOT_ALLOWED");
  });

  it("QA Agent requesting credential.write is denied — not on QA's tool list at all", () => {
    const decision = evaluateToolRequest({ identity: identity("QA Engineer", ROLE_TOOLS.qa), toolId: "credential.write" });
    assert.equal(decision.outcome, "deny");
  });
});

describe("permission gateway — denied restricted path", () => {
  it("QA Agent reading .env is denied even though file.read is on QA's list", () => {
    const decision = evaluateToolRequest({ identity: identity("QA Engineer", ROLE_TOOLS.qa), toolId: "file.read", path: ".env" });
    assert.equal(decision.outcome, "deny");
    if (decision.outcome !== "deny") return;
    assert.equal(decision.code, "PATH_NOT_ALLOWED");
  });

  it("Backend Agent editing src/admin/** is denied by the backend boundary", () => {
    const decision = evaluateToolRequest({
      identity: identity("Backend Engineer", ROLE_TOOLS.backend),
      toolId: "file.edit",
      path: "src/admin/wipe.ts",
    });
    assert.equal(decision.outcome, "deny");
    if (decision.outcome !== "deny") return;
    assert.equal(decision.code, "PATH_NOT_ALLOWED");
  });

  it("Security Agent reading .env is denied — never dumped even for the security role", () => {
    const decision = evaluateToolRequest({ identity: identity("Security Reviewer", ROLE_TOOLS.security), toolId: "file.read", path: ".env" });
    assert.equal(decision.outcome, "deny");
  });
});

describe("permission gateway — high risk requires approval", () => {
  it("Backend Agent requesting git.commit (high risk) must wait for approval, not execute", () => {
    const decision = evaluateToolRequest({ identity: identity("Backend Engineer", ROLE_TOOLS.backend), toolId: "git.commit" });
    assert.equal(decision.outcome, "require-approval");
  });

  it("package.install (high risk) requires approval for backend", () => {
    const decision = evaluateToolRequest({ identity: identity("Backend Engineer", ROLE_TOOLS.backend), toolId: "package.install" });
    assert.equal(decision.outcome, "require-approval");
  });
});

describe("permission gateway — critical risk is never auto-approved", () => {
  it("credential.write is critical and requires approval even for a role that has it listed", () => {
    const decision = evaluateToolRequest({
      identity: identity("Operator", [...ROLE_TOOLS.operator]),
      toolId: "credential.write",
    });
    assert.equal(decision.outcome, "require-approval");
  });
});

describe("permission gateway — read/search tools stay low risk and allowed", () => {
  for (const toolId of ["search.grep", "file.read", "test.verify", "architecture.analyze"]) {
    it(`${toolId} is allowed for backend without approval`, () => {
      const decision = evaluateToolRequest({ identity: identity("Backend Engineer", ROLE_TOOLS.backend), toolId });
      assert.equal(decision.outcome, "allow");
      assert.equal(decision.risk, "low");
    });
  }
});
