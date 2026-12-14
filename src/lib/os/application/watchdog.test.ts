import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assessHealth } from "./watchdog.ts";
import { createAgentRun } from "../domain/state-machine.ts";
import { DEFAULT_WATCHDOG_POLICY } from "../domain/runtime-types.ts";
import type { AgentHealth, AgentRun, RecentAction, WatchdogPolicy } from "../domain/runtime-types.ts";

const BASE_TIME = "2026-01-01T00:00:00.000Z";

function run(overrides: Partial<AgentRun> = {}): AgentRun {
  return { ...createAgentRun({ id: "run_1", agentId: "agent_1", now: () => BASE_TIME }), state: "EXECUTING", ...overrides };
}

function health(overrides: Partial<AgentHealth> = {}): AgentHealth {
  return {
    runId: "run_1",
    status: "HEALTHY",
    lastHeartbeatAt: BASE_TIME,
    lastProgressAt: BASE_TIME,
    consecutiveFailures: 0,
    toolCalls: 0,
    repeatedActionCount: 0,
    elapsedMs: 0,
    inputTokens: 0,
    outputTokens: 0,
    estimatedCost: 0,
    reasonCode: null,
    observedAt: BASE_TIME,
    ...overrides,
  };
}

function plusMs(iso: string, ms: number): string {
  return new Date(Date.parse(iso) + ms).toISOString();
}

const POLICY: WatchdogPolicy = { ...DEFAULT_WATCHDOG_POLICY, heartbeatTimeoutMs: 60_000, noProgressTimeoutMs: 300_000, maxRunDurationMs: 3_600_000, maxRepeatedActions: 3 };

describe("§62 — healthy run", () => {
  it("fresh heartbeat + progress assesses HEALTHY", () => {
    const now = () => plusMs(BASE_TIME, 1000);
    const assessment = assessHealth(run(), health(), [], POLICY, now);
    assert.equal(assessment.status, "HEALTHY");
    assert.equal(assessment.exempt, false);
  });
});

describe("§63 — heartbeat lost", () => {
  it("no heartbeat beyond threshold assesses UNRESPONSIVE, distinct from STALLED", () => {
    const now = () => plusMs(BASE_TIME, 61_000);
    const h = health({ lastHeartbeatAt: BASE_TIME, lastProgressAt: BASE_TIME });
    const assessment = assessHealth(run(), h, [], POLICY, now);
    assert.equal(assessment.status, "UNRESPONSIVE");
    assert.equal(assessment.reasonCode, "HEARTBEAT_TIMEOUT");
  });
});

describe("§64 — alive but stalled", () => {
  it("heartbeat continues but no progress beyond threshold assesses STALLED", () => {
    const now = () => plusMs(BASE_TIME, 301_000);
    const h = health({ lastHeartbeatAt: plusMs(BASE_TIME, 300_000), lastProgressAt: BASE_TIME });
    const assessment = assessHealth(run(), h, [], POLICY, now);
    assert.equal(assessment.status, "STALLED");
    assert.equal(assessment.reasonCode, "NO_PROGRESS_TIMEOUT");
  });
});

describe("§65 — loop detection", () => {
  it("repeated same action fingerprint with no progress assesses LOOP_SUSPECTED even with a live heartbeat", () => {
    const now = () => plusMs(BASE_TIME, 5000);
    const recent: RecentAction[] = [
      { runId: "run_1", fingerprint: "git.diff::x", at: plusMs(BASE_TIME, 1000) },
      { runId: "run_1", fingerprint: "git.diff::x", at: plusMs(BASE_TIME, 2000) },
      { runId: "run_1", fingerprint: "git.diff::x", at: plusMs(BASE_TIME, 3000) },
    ];
    const h = health({ lastHeartbeatAt: plusMs(BASE_TIME, 4000), lastProgressAt: BASE_TIME });
    const assessment = assessHealth(run(), h, recent, POLICY, now);
    assert.equal(assessment.status, "LOOP_SUSPECTED");
    assert.equal(assessment.reasonCode, "LOOP_DETECTED");
  });

  it("does not false-positive when progress occurred after the repeats", () => {
    const now = () => plusMs(BASE_TIME, 5000);
    const recent: RecentAction[] = [
      { runId: "run_1", fingerprint: "git.diff::x", at: plusMs(BASE_TIME, 1000) },
      { runId: "run_1", fingerprint: "git.diff::x", at: plusMs(BASE_TIME, 2000) },
      { runId: "run_1", fingerprint: "git.diff::x", at: plusMs(BASE_TIME, 3000) },
    ];
    const h = health({ lastHeartbeatAt: plusMs(BASE_TIME, 4000), lastProgressAt: plusMs(BASE_TIME, 3500) });
    const assessment = assessHealth(run(), h, recent, POLICY, now);
    assert.notEqual(assessment.status, "LOOP_SUSPECTED");
  });
});

describe("§66 — waiting for approval is exempt", () => {
  it("WAITING_FOR_APPROVAL beyond the no-progress timeout is not STALLED", () => {
    const now = () => plusMs(BASE_TIME, 301_000);
    const h = health({ lastProgressAt: BASE_TIME });
    const assessment = assessHealth(run({ state: "WAITING_FOR_APPROVAL" }), h, [], POLICY, now);
    assert.equal(assessment.status, "HEALTHY");
    assert.equal(assessment.exempt, true);
  });
});

describe("§67 — skill block is exempt", () => {
  it("BLOCKED/SKILL_CONFLICT is not automatically flagged as distress", () => {
    const now = () => plusMs(BASE_TIME, 301_000);
    const h = health({ lastProgressAt: BASE_TIME });
    const assessment = assessHealth(run({ state: "BLOCKED", blockedReason: "SKILL_CONFLICT" }), h, [], POLICY, now);
    assert.equal(assessment.status, "HEALTHY");
    assert.equal(assessment.exempt, true);
  });
});

describe("§68 — paused is exempt", () => {
  it("PAUSED beyond the no-progress timeout does not trigger no-progress recovery", () => {
    const now = () => plusMs(BASE_TIME, 301_000);
    const h = health({ lastProgressAt: BASE_TIME });
    const assessment = assessHealth(run({ state: "PAUSED" }), h, [], POLICY, now);
    assert.equal(assessment.status, "HEALTHY");
    assert.equal(assessment.exempt, true);
  });
});

describe("terminal runs are exempt", () => {
  for (const state of ["COMPLETED", "FAILED", "CANCELLED"] as const) {
    it(`${state} is always HEALTHY/exempt regardless of elapsed time`, () => {
      const now = () => plusMs(BASE_TIME, 10_000_000);
      const assessment = assessHealth(run({ state }), health({ lastProgressAt: BASE_TIME }), [], POLICY, now);
      assert.equal(assessment.status, "HEALTHY");
      assert.equal(assessment.exempt, true);
    });
  }
});

describe("resource limits", () => {
  it("tool call limit exceeded assesses RESOURCE_EXHAUSTED", () => {
    const now = () => plusMs(BASE_TIME, 1000);
    const h = health({ toolCalls: 200 });
    const assessment = assessHealth(run(), h, [], { ...POLICY, maxToolCalls: 200 }, now);
    assert.equal(assessment.status, "RESOURCE_EXHAUSTED");
    assert.equal(assessment.reasonCode, "TOOL_CALL_LIMIT_EXCEEDED");
  });

  it("max run duration exceeded assesses RESOURCE_EXHAUSTED", () => {
    const now = () => plusMs(BASE_TIME, 3_600_001);
    const assessment = assessHealth(run(), health(), [], POLICY, now);
    assert.equal(assessment.status, "RESOURCE_EXHAUSTED");
    assert.equal(assessment.reasonCode, "MAX_DURATION_EXCEEDED");
  });

  it("degraded warning at 80% of a budget, not yet exhausted", () => {
    const now = () => plusMs(BASE_TIME, 1000);
    const h = health({ toolCalls: 160 });
    const assessment = assessHealth(run(), h, [], { ...POLICY, maxToolCalls: 200 }, now);
    assert.equal(assessment.status, "DEGRADED");
  });
});
