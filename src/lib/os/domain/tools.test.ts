import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CODING_LOOP,
  CODING_TOOLS,
  codingLoopMermaid,
  mergeTools,
  ROLE_TOOLS,
  toolsForRole,
  toolsInUse,
  TOOL_BY_ID,
  TOOL_KINDS,
} from "./tools.ts";

describe("coding tools", () => {
  it("gives backend the full edit-test-commit loop", () => {
    const tools = toolsForRole("Backend Engineer", "agent");
    for (const id of ["search.grep", "file.read", "file.edit", "lsp.diagnostics", "test.run", "review.pr", "git.commit", "sandbox.exec"]) {
      assert.ok(tools.includes(id), id);
    }
    const qa = toolsForRole("QA Engineer", "agent");
    for (const id of ["qa.find", "qa.fix", "qa.retest", "security.scan", "skill.bound"]) {
      assert.ok(qa.includes(id), id);
    }
    assert.equal(qa.includes("git.commit"), false);
    assert.equal(qa.includes("file.delete"), false);
    const sec = toolsForRole("Security Engineer", "agent");
    assert.ok(sec.includes("security.scan"));
    assert.equal(sec.includes("git.push"), false);
  });

  it("catalog covers every coding surface agents need", () => {
    const ids = CODING_TOOLS.map((t) => t.id);
    for (const id of [
      "search.glob",
      "search.web",
      "file.list",
      "file.apply_patch",
      "file.rename",
      "file.delete",
      "lsp.definition",
      "lsp.references",
      "lsp.format",
      "lint.run",
      "git.log",
      "git.blame",
      "git.branch",
      "git.push",
      "test.coverage",
      "terminal.exec",
      "package.install",
      "browser.screenshot",
      "browser.interact",
      "architecture.diagram",
      "review.pr",
      "review.policy",
      "review.security",
      "rag.plan",
      "rag.index",
      "rag.pack",
      "swarm.split",
      "message.conflict",
      "policy.resolve",
      "policy.detect",
      "consensus.propose",
      "consensus.vote",
      "consensus.elect",
      "consensus.commit",
      "consensus.heartbeat",
      "consensus.partition",
      "paxos.prepare",
      "paxos.accept",
      "paxos.learn",
      "paxos.duel",
      "bft.preprepare",
      "bft.commit",
      "bft.viewchange",
      "bft.byzantine",
      "test.backtest",
      "test.fuzz",
      "test.verify",
      "test.pbt",
      "qa.find",
      "qa.fix",
      "qa.retest",
      "security.scan",
      "skill.inject",
      "skill.bound",
      "company.roster",
      "company.capacity",
      "company.audit",
    ]) {
      assert.ok(ids.includes(id), id);
    }
    assert.ok(TOOL_KINDS.includes("browser"));
    assert.ok(TOOL_KINDS.includes("review"));
    assert.equal(TOOL_BY_ID.get("file.delete")?.risk, "high");
    assert.equal(TOOL_BY_ID.get("package.install")?.risk, "high");
    assert.equal(TOOL_BY_ID.get("git.push")?.risk, "high");
    assert.equal(TOOL_BY_ID.get("review.pr")?.risk, "low");
    assert.equal(CODING_LOOP.length, 7);
  });

  it("merges catalog tools onto a sparse agent record", () => {
    const merged = mergeTools("QA Engineer", "agent", ["test.run"]);
    assert.ok(merged.includes("file.read"));
    assert.ok(merged.includes("git.diff"));
    assert.ok(merged.includes("test.run"));
    assert.ok(merged.includes("browser.screenshot"));
  });

  it("renders a coding-loop mermaid with the required edges", () => {
    const src = codingLoopMermaid();
    assert.match(src, /flowchart LR/);
    assert.match(src, /file\.read/);
    assert.match(src, /file\.edit/);
    assert.match(src, /test\.run/);
    assert.match(src, /git\.commit/);
    assert.match(src, /review\.pr/);
    assert.match(src, /architecture\.validate/);
    assert.match(src, /1 · Search/);
    assert.match(src, /6 · Review/);
    assert.match(src, /rag\.plan/);
    assert.match(src, /rag\.pack/);
    assert.match(src, /consensus\.commit/);
    assert.match(src, /paxos\.prepare/);
    assert.match(src, /paxos\.learn/);
    assert.match(src, /bft\.preprepare/);
    assert.match(src, /bft\.commit/);
    assert.match(src, /search\.web/);
    assert.match(src, /test\.backtest/);
    assert.match(src, /test\.fuzz/);
    assert.match(src, /test\.verify/);
    assert.match(src, /test\.pbt/);
    assert.match(src, /qa\.find/);
    assert.match(src, /qa\.fix/);
    assert.match(src, /security\.scan/);
    assert.match(src, /skill\.inject/);
    assert.match(src, /skill\.bound/);
  });

  it("keeps CEO off the coding loop", () => {
    for (const tool of ["file.edit", "file.create", "file.delete", "file.apply_patch", "code.rename", "sandbox.exec", "git.commit", "git.push"]) assert.ok(!ROLE_TOOLS.ceo.includes(tool), tool);
    for (const tool of ["task.assign", "task.integrate", "message.send"]) assert.ok(ROLE_TOOLS.ceo.includes(tool), tool);
  });

  it("maps agent status onto the tools in use", () => {
    assert.ok(toolsInUse("editing", "Writing application ports").includes("file.edit"));
    assert.ok(toolsInUse("testing", "Run idempotency cases").includes("test.run"));
    assert.ok(toolsInUse("reviewing", "Specialist PR review").includes("review.pr"));
    assert.ok(toolsInUse("planning", "Retrieving repository knowledge").includes("search.semantic"));
    assert.ok(toolsInUse("reading", "Retrieving repository knowledge").includes("rag.pack"));
    assert.ok(toolsInUse("reviewing", "TypeORM on the domain entity — not-like").includes("message.conflict"));
    assert.ok(toolsInUse("planning", "Split parallel lanes").includes("swarm.split"));
    assert.ok(toolsInUse("reviewing", "Policy quorum term 1").includes("consensus.commit"));
    assert.ok(toolsInUse("planning", "Paxos Prepare ballot").includes("paxos.prepare"));
    assert.ok(toolsInUse("planning", "PBFT Pre-prepare").includes("bft.preprepare"));
    assert.ok(toolsInUse("testing", "Backtest ledger replay").includes("test.backtest"));
    assert.ok(toolsInUse("testing", "Fuzz charges shrink counterexample").includes("test.fuzz"));
    assert.ok(toolsInUse("testing", "Verify invariants").includes("test.verify"));
    assert.ok(toolsInUse("testing", "Hypothesis fast-check jqwik").includes("test.pbt"));
    assert.ok(toolsInUse("planning", "Web search Stripe idempotency key").includes("search.web"));
    assert.ok(toolsInUse("watching", "Inspect unified hunks").includes("git.diff"));
    assert.ok(toolsInUse("testing", "Find fail-open bugs").includes("qa.find"));
    assert.ok(toolsInUse("reviewing", "Security scan of .env").includes("security.scan"));
    assert.ok(toolsInUse("planning", "Inject SKILL.md files").includes("skill.inject"));
    assert.ok(toolsInUse("planning", "Boundary denied out of lane").includes("skill.bound"));
  });
});
