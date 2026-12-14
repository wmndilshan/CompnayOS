import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyToolRisk, evaluatePermission } from "./permissions.ts";

describe("permission gateway", () => {
  it("allows reads without approval", () => {
    const d = evaluatePermission({ tool: "file.read", risk: "low", agentId: "a1" });
    assert.equal(d.allowed, true);
    assert.equal(d.requiresApproval, false);
  });

  it("gates production deploy as critical", () => {
    assert.equal(classifyToolRisk("deploy.production"), "critical");
    assert.equal(classifyToolRisk("credential.write"), "critical");
    const d = evaluatePermission({ tool: "deploy.production", risk: "critical", agentId: "a1" });
    assert.equal(d.allowed, false);
    assert.equal(d.requiresApproval, true);
  });

  it("gates delete, commit, push, and package install", () => {
    assert.equal(classifyToolRisk("file.delete"), "high");
    assert.equal(classifyToolRisk("git.push"), "high");
    assert.equal(classifyToolRisk("package.install"), "high");
    assert.equal(classifyToolRisk("search.glob"), "low");
    assert.equal(classifyToolRisk("lsp.format"), "low");
    assert.equal(classifyToolRisk("browser.screenshot"), "low");
    assert.equal(classifyToolRisk("rag.pack"), "low");
    assert.equal(classifyToolRisk("rag.index"), "low");
    assert.equal(classifyToolRisk("rag.plan"), "low");
    assert.equal(classifyToolRisk("swarm.split"), "low");
    assert.equal(classifyToolRisk("message.conflict"), "low");
    assert.equal(classifyToolRisk("consensus.vote"), "low");
    assert.equal(classifyToolRisk("consensus.elect"), "low");
    assert.equal(classifyToolRisk("consensus.heartbeat"), "low");
    assert.equal(classifyToolRisk("paxos.learn"), "low");
    assert.equal(classifyToolRisk("paxos.duel"), "low");
    assert.equal(classifyToolRisk("bft.viewchange"), "low");
    assert.equal(classifyToolRisk("policy.detect"), "low");
    assert.equal(classifyToolRisk("review.policy"), "low");
    assert.equal(classifyToolRisk("company.roster"), "low");
    assert.equal(classifyToolRisk("search.web"), "low");
    assert.equal(classifyToolRisk("test.backtest"), "medium");
    assert.equal(classifyToolRisk("test.fuzz"), "medium");
    assert.equal(classifyToolRisk("test.verify"), "low");
    assert.equal(classifyToolRisk("test.pbt"), "low");
    assert.equal(classifyToolRisk("qa.find"), "low");
    assert.equal(classifyToolRisk("security.scan"), "low");
    assert.equal(classifyToolRisk("skill.inject"), "low");
    assert.equal(classifyToolRisk("skill.bound"), "low");
    assert.equal(classifyToolRisk("qa.fix"), "medium");
    assert.equal(classifyToolRisk("qa.retest"), "medium");
  });
});
