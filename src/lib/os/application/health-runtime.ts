import { assessHealth } from "./watchdog.ts";
import type { AgentHealth, AgentHealthStorePort, AgentRun, HealthAssessment, HealthSignal, WatchdogPolicy } from "../domain/runtime-types.ts";
import { DEFAULT_WATCHDOG_POLICY } from "../domain/runtime-types.ts";

/** HealthRuntime: turns raw HealthSignals into an updated AgentHealth
 *  snapshot (§6-9), then asks the pure Watchdog to assess it. This is the
 *  only module that writes to AgentHealthStorePort — Watchdog itself never
 *  touches persistence (Phase D Slice 7 §10). Deliberately narrow: it does
 *  NOT decide or perform any recovery action — that is RuntimeSupervisor's
 *  job (§15/§16). */

function isoNow(): string {
  return new Date().toISOString();
}

function emptyHealth(runId: string, now: string): AgentHealth {
  return {
    runId,
    status: "HEALTHY",
    lastHeartbeatAt: null,
    lastProgressAt: null,
    consecutiveFailures: 0,
    toolCalls: 0,
    repeatedActionCount: 0,
    elapsedMs: 0,
    inputTokens: 0,
    outputTokens: 0,
    estimatedCost: 0,
    reasonCode: null,
    observedAt: now,
  };
}

/** Signals that count as progress (Phase D Slice 7 §9) — meaningful state
 *  change, never every log line/token. HEARTBEAT alone never advances this. */
const PROGRESS_SIGNALS = new Set(["PROGRESS", "TOOL_COMPLETED", "CHECKPOINT_REACHED"]);

export class HealthRuntime {
  private readonly store: AgentHealthStorePort;
  private readonly policy: WatchdogPolicy;
  /** Bounded window size for loop detection (§13) — kept small and fixed
   *  rather than configurable per-run in this slice. */
  private readonly recentActionWindow = 12;

  constructor(store: AgentHealthStorePort, policy: WatchdogPolicy = DEFAULT_WATCHDOG_POLICY) {
    this.store = store;
    this.policy = policy;
  }

  /** Records one signal, updates the snapshot, and returns the freshly
   *  assessed health. Callers that only want to observe (not react) can stop
   *  here; RuntimeSupervisor calls this too, then decides on the result. */
  async recordSignal(run: AgentRun, signal: HealthSignal): Promise<HealthAssessment> {
    const now = isoNow();
    const existing = (await this.store.getAgentHealth(run.id)) ?? emptyHealth(run.id, run.createdAt);

    const next: AgentHealth = { ...existing, observedAt: now };
    if (signal.type === "HEARTBEAT") next.lastHeartbeatAt = signal.at;
    // Heartbeat is implied by any signal — a tool starting, a model call
    // completing, etc. all prove the process is alive even without an
    // explicit HEARTBEAT signal (§8: distinct from progress, but any signal
    // at all is still evidence of life).
    if (!next.lastHeartbeatAt || signal.at > next.lastHeartbeatAt) next.lastHeartbeatAt = signal.at;

    if (PROGRESS_SIGNALS.has(signal.type)) next.lastProgressAt = signal.at;
    if (signal.type === "TOOL_STARTED") next.toolCalls += 1;
    if (signal.type === "ERROR") next.consecutiveFailures += 1;
    if (signal.type === "TOOL_COMPLETED") next.consecutiveFailures = 0;
    if (signal.inputTokens) next.inputTokens += signal.inputTokens;
    if (signal.outputTokens) next.outputTokens += signal.outputTokens;
    if (signal.estimatedCost) next.estimatedCost += signal.estimatedCost;

    const recentActions = signal.actionFingerprint
      ? await this.store.recordAction(run.id, signal.actionFingerprint, signal.at, this.recentActionWindow)
      : await this.store.getRecentActions(run.id, this.recentActionWindow);

    next.elapsedMs = Date.parse(now) - Date.parse(run.createdAt);

    const assessment = assessHealth(run, next, recentActions, this.policy);
    next.status = assessment.status;
    next.reasonCode = assessment.reasonCode;

    await this.store.upsertAgentHealth(next);
    if (existing.status !== next.status) {
      await this.store.recordHealthEvent(run.id, existing.status, next.status, assessment.reasonCode, assessment.detail);
      await this.store.audit("system", "agent.health.changed", "agent_run", run.id, `${existing.status} → ${next.status}: ${assessment.detail}`);
    }

    return assessment;
  }

  /** Re-assess without recording a new signal — used by the Supervisor's
   *  periodic sweep, where no fresh activity occurred but a timeout may still
   *  have elapsed since the last observation. */
  async assess(run: AgentRun): Promise<HealthAssessment> {
    const now = isoNow();
    const existing = (await this.store.getAgentHealth(run.id)) ?? emptyHealth(run.id, run.createdAt);
    const recentActions = await this.store.getRecentActions(run.id, this.recentActionWindow);
    const withElapsed: AgentHealth = { ...existing, elapsedMs: Date.parse(now) - Date.parse(run.createdAt) };
    const assessment = assessHealth(run, withElapsed, recentActions, this.policy);

    if (existing.status !== assessment.status) {
      const updated: AgentHealth = { ...withElapsed, status: assessment.status, reasonCode: assessment.reasonCode, observedAt: now };
      await this.store.upsertAgentHealth(updated);
      await this.store.recordHealthEvent(run.id, existing.status, assessment.status, assessment.reasonCode, assessment.detail);
      await this.store.audit("system", "agent.health.changed", "agent_run", run.id, `${existing.status} → ${assessment.status}: ${assessment.detail}`);
    }

    return assessment;
  }
}
