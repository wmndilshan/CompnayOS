import type { AgentHealth, AgentRun, HealthAssessment, RecentAction, WatchdogPolicy } from "../domain/runtime-types.ts";
import { HEALTH_EXEMPT_RUN_STATES } from "../domain/runtime-types.ts";

/** The Watchdog: observation + classification only. Pure, DB-free, never
 *  calls a control/approval API and never mutates anything (Phase D Slice 7
 *  §10) — it answers "what is true about this run's health right now," and
 *  hands that HealthAssessment to the RuntimeSupervisor, which decides what
 *  (if anything) to do about it. Kept this way so the same assessment logic
 *  is trivially unit-testable with plain objects and remains valid across a
 *  future gRPC boundary (§34). */

function isoNow(): string {
  return new Date().toISOString();
}

/** Deterministic loop detection (Phase D Slice 7 §13/§14): the same action
 *  fingerprint appearing at least `maxRepeatedActions` times in the bounded
 *  recent-action window, with no progress signal newer than the oldest of
 *  those repeats. Heartbeat continuing does not clear this — a live-but-
 *  looping run must not read as HEALTHY (§65). */
function detectLoop(recentActions: RecentAction[], lastProgressAt: string | null, maxRepeatedActions: number): { looping: boolean; fingerprint: string | null; count: number } {
  const counts = new Map<string, RecentAction[]>();
  for (const action of recentActions) {
    if (!counts.has(action.fingerprint)) counts.set(action.fingerprint, []);
    counts.get(action.fingerprint)!.push(action);
  }
  for (const [fingerprint, occurrences] of counts) {
    if (occurrences.length < maxRepeatedActions) continue;
    const oldestRepeat = occurrences[occurrences.length - maxRepeatedActions].at;
    const progressedSinceRepeatsStarted = lastProgressAt != null && lastProgressAt > oldestRepeat;
    if (!progressedSinceRepeatsStarted) {
      return { looping: true, fingerprint, count: occurrences.length };
    }
  }
  return { looping: false, fingerprint: null, count: 0 };
}

/** Assess one AgentRun's health from its current snapshot + recent-action
 *  window + policy. Terminal runs and health-exempt states (WAITING_FOR_APPROVAL
 *  / BLOCKED / PAUSED) always assess HEALTHY/exempt — legitimate waits are
 *  never distress (Phase D Slice 7 §38/§39/§66-68). */
export function assessHealth(run: AgentRun, health: AgentHealth, recentActions: RecentAction[], policy: WatchdogPolicy, now: () => string = isoNow): HealthAssessment {
  const at = now();

  if (run.state === "COMPLETED" || run.state === "FAILED" || run.state === "CANCELLED") {
    return { runId: run.id, status: "HEALTHY", reasonCode: null, detail: `AgentRun is terminal (${run.state}); no health intervention applies.`, exempt: true, assessedAt: at };
  }

  if (HEALTH_EXEMPT_RUN_STATES.has(run.state)) {
    return { runId: run.id, status: "HEALTHY", reasonCode: null, detail: `AgentRun is ${run.state}; a legitimate wait, not distress.`, exempt: true, assessedAt: at };
  }

  const elapsedMs = Date.parse(at) - Date.parse(run.createdAt);

  // Resource limits first — these are hard, policy-configured ceilings.
  if (policy.maxToolCalls != null && health.toolCalls >= policy.maxToolCalls) {
    return { runId: run.id, status: "RESOURCE_EXHAUSTED", reasonCode: "TOOL_CALL_LIMIT_EXCEEDED", detail: `${health.toolCalls} tool calls reached the configured limit of ${policy.maxToolCalls}.`, exempt: false, assessedAt: at };
  }
  if (policy.maxInputTokens != null && health.inputTokens >= policy.maxInputTokens) {
    return { runId: run.id, status: "RESOURCE_EXHAUSTED", reasonCode: "TOKEN_LIMIT_EXCEEDED", detail: `Input tokens (${health.inputTokens}) reached the configured limit of ${policy.maxInputTokens}.`, exempt: false, assessedAt: at };
  }
  if (policy.maxOutputTokens != null && health.outputTokens >= policy.maxOutputTokens) {
    return { runId: run.id, status: "RESOURCE_EXHAUSTED", reasonCode: "TOKEN_LIMIT_EXCEEDED", detail: `Output tokens (${health.outputTokens}) reached the configured limit of ${policy.maxOutputTokens}.`, exempt: false, assessedAt: at };
  }
  if (policy.maxEstimatedCost != null && health.estimatedCost >= policy.maxEstimatedCost) {
    return { runId: run.id, status: "RESOURCE_EXHAUSTED", reasonCode: "COST_LIMIT_EXCEEDED", detail: `Estimated cost (${health.estimatedCost}) reached the configured limit of ${policy.maxEstimatedCost}.`, exempt: false, assessedAt: at };
  }
  if (elapsedMs >= policy.maxRunDurationMs) {
    return { runId: run.id, status: "RESOURCE_EXHAUSTED", reasonCode: "MAX_DURATION_EXCEEDED", detail: `Run duration (${elapsedMs}ms) exceeded the configured maximum of ${policy.maxRunDurationMs}ms.`, exempt: false, assessedAt: at };
  }

  // Heartbeat timeout — UNRESPONSIVE (distinct from STALLED, §12).
  if (health.lastHeartbeatAt) {
    const sinceHeartbeat = Date.parse(at) - Date.parse(health.lastHeartbeatAt);
    if (sinceHeartbeat >= policy.heartbeatTimeoutMs) {
      return { runId: run.id, status: "UNRESPONSIVE", reasonCode: "HEARTBEAT_TIMEOUT", detail: `No heartbeat for ${sinceHeartbeat}ms (threshold ${policy.heartbeatTimeoutMs}ms).`, exempt: false, assessedAt: at };
    }
  }

  // Loop detection — alive, but repeating the same action with no progress.
  if (policy.maxRepeatedActions != null) {
    const loop = detectLoop(recentActions, health.lastProgressAt, policy.maxRepeatedActions);
    if (loop.looping) {
      return { runId: run.id, status: "LOOP_SUSPECTED", reasonCode: "LOOP_DETECTED", detail: `Action fingerprint "${loop.fingerprint}" repeated ${loop.count} times with no progress since.`, exempt: false, assessedAt: at };
    }
  }

  // No-progress timeout — alive (heartbeat healthy), but stalled (§8/§9).
  const progressBaseline = health.lastProgressAt ?? run.createdAt;
  const sinceProgress = Date.parse(at) - Date.parse(progressBaseline);
  if (sinceProgress >= policy.noProgressTimeoutMs) {
    return { runId: run.id, status: "STALLED", reasonCode: "NO_PROGRESS_TIMEOUT", detail: `No progress for ${sinceProgress}ms (threshold ${policy.noProgressTimeoutMs}ms).`, exempt: false, assessedAt: at };
  }

  // Degraded warning at 80% of any configured budget, informational only.
  const nearingLimit =
    (policy.maxToolCalls != null && health.toolCalls >= policy.maxToolCalls * 0.8) ||
    (policy.maxInputTokens != null && health.inputTokens >= policy.maxInputTokens * 0.8) ||
    (policy.maxOutputTokens != null && health.outputTokens >= policy.maxOutputTokens * 0.8) ||
    (policy.maxEstimatedCost != null && health.estimatedCost >= policy.maxEstimatedCost * 0.8);
  if (nearingLimit) {
    return { runId: run.id, status: "DEGRADED", reasonCode: null, detail: "Approaching a configured resource limit (80%+).", exempt: false, assessedAt: at };
  }

  return { runId: run.id, status: "HEALTHY", reasonCode: null, detail: "Heartbeat and progress within policy thresholds.", exempt: false, assessedAt: at };
}
