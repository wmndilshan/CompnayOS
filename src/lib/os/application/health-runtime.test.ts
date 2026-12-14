import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HealthRuntime } from "./health-runtime.ts";
import { createAgentRun } from "../domain/state-machine.ts";
import { DEFAULT_WATCHDOG_POLICY } from "../domain/runtime-types.ts";
import type { AgentHealth, AgentHealthStatus, AgentHealthStorePort, RecentAction } from "../domain/runtime-types.ts";

function fakeHealthStore() {
  const snapshots = new Map<string, AgentHealth>();
  const events: { runId: string; from: AgentHealthStatus | null; to: AgentHealthStatus; reasonCode: string | null; detail: string }[] = [];
  const recentActions = new Map<string, RecentAction[]>();
  const auditLog: { actor: string; action: string; summary: string }[] = [];
  const store: AgentHealthStorePort = {
    async getAgentHealth(runId) {
      return snapshots.get(runId) ?? null;
    },
    async upsertAgentHealth(health) {
      snapshots.set(health.runId, health);
    },
    async recordHealthEvent(runId, from, to, reasonCode, detail) {
      events.push({ runId, from, to, reasonCode: reasonCode as string | null, detail });
    },
    async recordAction(runId, fingerprint, at, windowSize) {
      const list = recentActions.get(runId) ?? [];
      list.push({ runId, fingerprint, at });
      const trimmed = list.slice(-windowSize);
      recentActions.set(runId, trimmed);
      return trimmed;
    },
    async getRecentActions(runId, windowSize) {
      return (recentActions.get(runId) ?? []).slice(-windowSize);
    },
    async tryClaimRecovery() {
      return true;
    },
    async countRecentRecoveryAttempts() {
      return 0;
    },
    async audit(actor, action, _rt, _rid, summary) {
      auditLog.push({ actor, action, summary });
    },
  };
  return { store, snapshots, events, recentActions, auditLog };
}

describe("HealthRuntime.recordSignal", () => {
  it("HEARTBEAT alone advances lastHeartbeatAt but not lastProgressAt", async () => {
    const { store, snapshots } = fakeHealthStore();
    const runtime = new HealthRuntime(store, DEFAULT_WATCHDOG_POLICY);
    const run = createAgentRun({ id: "run_1", agentId: "agent_1" });

    await runtime.recordSignal(run, { runId: run.id, type: "HEARTBEAT", at: "2026-01-01T00:00:01.000Z" });
    const health = snapshots.get(run.id);
    assert.equal(health?.lastHeartbeatAt, "2026-01-01T00:00:01.000Z");
    assert.equal(health?.lastProgressAt, null);
  });

  it("PROGRESS/TOOL_COMPLETED/CHECKPOINT_REACHED advance lastProgressAt; other signals do not", async () => {
    const { store, snapshots } = fakeHealthStore();
    const runtime = new HealthRuntime(store, DEFAULT_WATCHDOG_POLICY);
    const run = createAgentRun({ id: "run_2", agentId: "agent_1" });

    await runtime.recordSignal(run, { runId: run.id, type: "PROGRESS", at: "2026-01-01T00:00:01.000Z" });
    assert.equal(snapshots.get(run.id)?.lastProgressAt, "2026-01-01T00:00:01.000Z");

    await runtime.recordSignal(run, { runId: run.id, type: "MODEL_CALL_STARTED", at: "2026-01-01T00:00:02.000Z" });
    assert.equal(snapshots.get(run.id)?.lastProgressAt, "2026-01-01T00:00:01.000Z", "a non-progress signal does not advance lastProgressAt");
  });

  it("TOOL_STARTED increments toolCalls; ERROR increments consecutiveFailures; TOOL_COMPLETED resets it", async () => {
    const { store, snapshots } = fakeHealthStore();
    const runtime = new HealthRuntime(store, DEFAULT_WATCHDOG_POLICY);
    const run = createAgentRun({ id: "run_3", agentId: "agent_1" });

    await runtime.recordSignal(run, { runId: run.id, type: "TOOL_STARTED", at: "2026-01-01T00:00:01.000Z" });
    assert.equal(snapshots.get(run.id)?.toolCalls, 1);

    await runtime.recordSignal(run, { runId: run.id, type: "ERROR", at: "2026-01-01T00:00:02.000Z" });
    assert.equal(snapshots.get(run.id)?.consecutiveFailures, 1);

    await runtime.recordSignal(run, { runId: run.id, type: "TOOL_COMPLETED", at: "2026-01-01T00:00:03.000Z" });
    assert.equal(snapshots.get(run.id)?.consecutiveFailures, 0);
  });

  it("accumulates token/cost fields across signals", async () => {
    const { store, snapshots } = fakeHealthStore();
    const runtime = new HealthRuntime(store, DEFAULT_WATCHDOG_POLICY);
    const run = createAgentRun({ id: "run_4", agentId: "agent_1" });

    await runtime.recordSignal(run, { runId: run.id, type: "MODEL_CALL_COMPLETED", at: "2026-01-01T00:00:01.000Z", inputTokens: 100, outputTokens: 50, estimatedCost: 0.01 });
    await runtime.recordSignal(run, { runId: run.id, type: "MODEL_CALL_COMPLETED", at: "2026-01-01T00:00:02.000Z", inputTokens: 200, outputTokens: 75, estimatedCost: 0.02 });

    const health = snapshots.get(run.id);
    assert.equal(health?.inputTokens, 300);
    assert.equal(health?.outputTokens, 125);
    assert.ok(Math.abs((health?.estimatedCost ?? 0) - 0.03) < 1e-9);
  });

  it("records a health event and audits only on an actual status transition", async () => {
    const { store, events, auditLog } = fakeHealthStore();
    const runtime = new HealthRuntime(store, DEFAULT_WATCHDOG_POLICY);
    const run = createAgentRun({ id: "run_5", agentId: "agent_1" });

    await runtime.recordSignal(run, { runId: run.id, type: "HEARTBEAT", at: new Date().toISOString() });
    assert.equal(events.length, 0, "no transition yet (still HEALTHY -> HEALTHY)");
    assert.equal(auditLog.length, 0);
  });

  it("loop detection flows through recordSignal end-to-end via recorded action fingerprints", async () => {
    const { store } = fakeHealthStore();
    const policy = { ...DEFAULT_WATCHDOG_POLICY, maxRepeatedActions: 3 };
    const runtime = new HealthRuntime(store, policy);
    const run = createAgentRun({ id: "run_6", agentId: "agent_1" });
    const now = Date.now();
    const at = (offsetMs: number) => new Date(now + offsetMs).toISOString();

    let assessment = await runtime.recordSignal(run, { runId: run.id, type: "TOOL_STARTED", at: at(0), actionFingerprint: "git.diff::x" });
    assessment = await runtime.recordSignal(run, { runId: run.id, type: "TOOL_STARTED", at: at(1000), actionFingerprint: "git.diff::x" });
    assessment = await runtime.recordSignal(run, { runId: run.id, type: "TOOL_STARTED", at: at(2000), actionFingerprint: "git.diff::x" });

    assert.equal(assessment.status, "LOOP_SUSPECTED");
  });
});

describe("HealthRuntime.assess", () => {
  it("re-assesses using the current window without recording a new signal", async () => {
    const { store, recentActions } = fakeHealthStore();
    const runtime = new HealthRuntime(store, DEFAULT_WATCHDOG_POLICY);
    const run = createAgentRun({ id: "run_7", agentId: "agent_1" });

    await runtime.recordSignal(run, { runId: run.id, type: "PROGRESS", at: "2026-01-01T00:00:01.000Z" });
    const before = recentActions.get(run.id)?.length ?? 0;
    await runtime.assess(run);
    const after = recentActions.get(run.id)?.length ?? 0;
    assert.equal(after, before, "assess() does not append a new action");
  });
});
