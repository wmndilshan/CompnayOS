import { isoNow } from "../domain/ids.ts";
import { NON_RETRYABLE_GOVERNANCE_CATEGORIES } from "../domain/runtime-types.ts";
import type {
  AgentHealthStorePort,
  AgentResourceManagerPort,
  AgentRun,
  HealthAssessment,
  HealthReasonCode,
  RecoveryAction,
  RecoveryFailureCategory,
  RuntimeStorePort,
  SupervisorDecision,
} from "../domain/runtime-types.ts";
import type { AgentRuntime } from "./runtime.ts";
import type { CheckpointProcessor } from "./checkpoints.ts";

/** RuntimeSupervisor: consumes a HealthAssessment and decides/coordinates
 *  intervention. It never mutates AgentRun.state directly and never invents a
 *  second control channel — restart goes through AgentRuntime.startAgentRun,
 *  pause/cancel go through CheckpointProcessor's existing cooperative
 *  mechanism (Phase D Slice 7 §15/§35). This module is the ONLY thing that
 *  turns a health observation into an action; Watchdog only observes.
 *
 *  Holds the same RuntimeStorePort AgentRuntime is built on (read-only reload
 *  + one metadata-only save for recovery bookkeeping) rather than reaching
 *  through CheckpointProcessor/AgentRuntime for plumbing they don't expose —
 *  keeps this module's dependencies explicit and narrow. */

const HEARTBEAT_TO_CATEGORY: Partial<Record<HealthReasonCode, RecoveryFailureCategory>> = {
  HEARTBEAT_TIMEOUT: "TIMEOUT",
  NO_PROGRESS_TIMEOUT: "NO_PROGRESS",
  MAX_DURATION_EXCEEDED: "TIMEOUT",
  LOOP_DETECTED: "LOOP_DETECTED",
  TOOL_CALL_LIMIT_EXCEEDED: "RESOURCE_LIMIT",
  TOKEN_LIMIT_EXCEEDED: "RESOURCE_LIMIT",
  COST_LIMIT_EXCEEDED: "RESOURCE_LIMIT",
  REPEATED_FAILURES: "TOOL_FAILURE",
  PROCESS_EXIT_UNEXPECTED: "PROCESS_CRASH",
};

/** Deterministic default: which action follows which health status/category
 *  (Phase D Slice 7 §17/§18/§24). First loop suspicion asks the agent to
 *  replan (cheaper than a restart); persistent loops fall through to
 *  cancel+restart once a replan has already been requested for this run. */
function defaultActionFor(status: HealthAssessment["status"], alreadyAttemptedReplan: boolean): RecoveryAction {
  switch (status) {
    case "HEALTHY":
    case "DEGRADED":
      return "NONE";
    case "LOOP_SUSPECTED":
      return alreadyAttemptedReplan ? "CANCEL" : "REQUEST_REPLAN";
    case "STALLED":
      return "CANCEL";
    case "UNRESPONSIVE":
    case "CRASHED":
      return "CANCEL";
    case "RESOURCE_EXHAUSTED":
      return "PAUSE";
  }
}

export interface RuntimeSupervisorPolicy {
  maxRestartAttempts: number;
  /** Circuit breaker: max recovery attempts for one task within this many ms
   *  before automatic recovery is disabled and the case escalates instead
   *  (Phase D Slice 7 §53). */
  circuitBreakerWindowMs: number;
  circuitBreakerMaxAttempts: number;
}

export const DEFAULT_SUPERVISOR_POLICY: RuntimeSupervisorPolicy = {
  maxRestartAttempts: 3,
  circuitBreakerWindowMs: 10 * 60_000,
  circuitBreakerMaxAttempts: 3,
};

export class RuntimeSupervisor {
  private readonly store: RuntimeStorePort;
  private readonly healthStore: AgentHealthStorePort;
  private readonly agentRuntime: AgentRuntime;
  private readonly checkpoints: CheckpointProcessor;
  private readonly resourceManager: AgentResourceManagerPort | null;
  private readonly policy: RuntimeSupervisorPolicy;

  constructor(
    store: RuntimeStorePort,
    healthStore: AgentHealthStorePort,
    agentRuntime: AgentRuntime,
    checkpoints: CheckpointProcessor,
    resourceManager: AgentResourceManagerPort | null = null,
    policy: RuntimeSupervisorPolicy = DEFAULT_SUPERVISOR_POLICY,
  ) {
    this.store = store;
    this.healthStore = healthStore;
    this.agentRuntime = agentRuntime;
    this.checkpoints = checkpoints;
    this.resourceManager = resourceManager;
    this.policy = policy;
  }

  /** The single entry point: given a fresh HealthAssessment, reload the run
   *  (never trust the caller's copy — §49-52), decide the action, and act.
   *  Returns NONE if the run turns out to be terminal/exempt/already handled
   *  by the time this actually runs. */
  async handle(assessment: HealthAssessment, requestedBy = "system"): Promise<SupervisorDecision> {
    const run = await this.store.loadAgentRun(assessment.runId);
    const at = isoNow();

    if (!run || run.state === "COMPLETED" || run.state === "FAILED" || run.state === "CANCELLED") {
      // §49: never resurrect/act on a run that already finished by the time
      // we got here — including a manual CANCEL that raced ahead (§50).
      return { runId: assessment.runId, action: "NONE", reasonCode: null, detail: "Run is terminal or missing; no intervention.", decidedAt: at };
    }
    // Re-derive exemption from the freshly reloaded state (not the possibly
    // stale assessment) — this is what actually enforces §38/§39/§51/§52
    // under a race between assessment time and action time.
    if (run.state === "WAITING_FOR_APPROVAL" || run.state === "BLOCKED" || run.state === "PAUSED") {
      return { runId: assessment.runId, action: "NONE", reasonCode: null, detail: `AgentRun is ${run.state}; health-exempt, no intervention.`, decidedAt: at };
    }

    if (assessment.status === "HEALTHY" || assessment.status === "DEGRADED") {
      return { runId: assessment.runId, action: "NONE", reasonCode: assessment.reasonCode, detail: assessment.detail, decidedAt: at };
    }

    const category = assessment.reasonCode ? (HEARTBEAT_TO_CATEGORY[assessment.reasonCode] ?? null) : null;
    // §25/§26: governance failure categories never enter automatic recovery.
    // No current health-driven reasonCode maps to a governance category, but
    // this guard makes the invariant structural rather than incidental.
    if (category && NON_RETRYABLE_GOVERNANCE_CATEGORIES.has(category)) {
      return { runId: assessment.runId, action: "ESCALATE", reasonCode: category, detail: `${category} requires governance resolution, not automatic recovery.`, decidedAt: at };
    }

    const alreadyAttemptedReplan = Boolean((run.metadata as Record<string, unknown>)?.replanRequestedAt);
    const action = defaultActionFor(assessment.status, alreadyAttemptedReplan);
    if (action === "NONE") {
      return { runId: assessment.runId, action: "NONE", reasonCode: assessment.reasonCode, detail: assessment.detail, decidedAt: at };
    }

    // Idempotency: only one supervisor evaluation may perform THIS specific
    // intervention for THIS specific run attempt (§47/§48). Keyed on the
    // decided action + run.attempt, not just runId+reasonCode — a run can
    // legitimately receive more than one *different* intervention over its
    // life (a replan, then later a cancel+restart if the loop persists); the
    // guard exists to stop two concurrent evaluations from both performing
    // the SAME intervention twice, not to permanently silence a run after
    // its first-ever recovery episode.
    const recoveryKey = `${run.id}::${run.attempt}::${action}`;
    const claimed = await this.healthStore.tryClaimRecovery(recoveryKey, run.id, assessment.reasonCode ?? assessment.status);
    if (!claimed) {
      return { runId: assessment.runId, action: "NONE", reasonCode: assessment.reasonCode, detail: "Another supervisor evaluation already claimed this recovery episode.", decidedAt: at };
    }

    return this.apply(run, action, assessment, category, requestedBy);
  }

  private async apply(run: AgentRun, action: RecoveryAction, assessment: HealthAssessment, category: RecoveryFailureCategory | null, requestedBy: string): Promise<SupervisorDecision> {
    const at = isoNow();
    const reasonCode = assessment.reasonCode ?? category;

    switch (action) {
      case "REQUEST_REPLAN": {
        // No AgentRunState edge exists for "same state, different metadata"
        // (transitionAgentRun always requires a legal state change) — record
        // the replan request as metadata + audit + health event instead. The
        // agent's own next real transition carries this metadata forward
        // (metadata is preserved across transitions unless explicitly patched).
        await this.store.saveAgentRun({ ...run, metadata: { ...run.metadata, replanRequestedAt: at, replanReason: reasonCode } });
        await this.healthStore.audit(requestedBy, "agent.supervisor.replan_requested", "agent_run", run.id, assessment.detail);
        await this.healthStore.recordHealthEvent(run.id, assessment.status, assessment.status, reasonCode, `REQUEST_REPLAN: ${assessment.detail}`);
        return { runId: run.id, action, reasonCode, detail: assessment.detail, decidedAt: at };
      }
      case "PAUSE": {
        await this.checkpoints.requestPause(run.id, requestedBy, `Supervisor: ${assessment.detail}`);
        await this.healthStore.audit(requestedBy, "agent.supervisor.pause_requested", "agent_run", run.id, assessment.detail);
        return { runId: run.id, action, reasonCode, detail: assessment.detail, decidedAt: at };
      }
      case "CANCEL": {
        await this.checkpoints.requestCancel(run.id, requestedBy, `Supervisor: ${assessment.detail}`);
        await this.healthStore.audit(requestedBy, "agent.supervisor.cancel_requested", "agent_run", run.id, assessment.detail);
        return this.maybeRestart(run, assessment, category, requestedBy);
      }
      case "ESCALATE": {
        await this.healthStore.audit(requestedBy, "agent.supervisor.escalated", "agent_run", run.id, assessment.detail);
        return { runId: run.id, action, reasonCode, detail: assessment.detail, decidedAt: at };
      }
      default:
        return { runId: run.id, action: "NONE", reasonCode, detail: assessment.detail, decidedAt: at };
    }
  }

  /** Security violations receive dedicated, non-negotiable handling (Phase D
   *  Slice 7 §57): request cancellation, escalate, and NEVER auto-restart —
   *  a compromised execution must not clone itself. This is a separate entry
   *  point (not routed through `handle()`/`defaultActionFor`) because
   *  SECURITY_VIOLATION is not a HealthAssessment status/reasonCode the
   *  Watchdog itself can derive — it is reported explicitly by a caller that
   *  detected the violation (e.g. Security Sentinel), which is exactly why
   *  it bypasses the loop/timeout decision tree entirely. */
  async handleSecurityViolation(runId: string, detail: string, requestedBy = "system"): Promise<SupervisorDecision> {
    const at = isoNow();
    const run = await this.store.loadAgentRun(runId);
    if (!run || run.state === "COMPLETED" || run.state === "FAILED" || run.state === "CANCELLED") {
      return { runId, action: "NONE", reasonCode: "SECURITY_VIOLATION", detail: "Run is terminal or missing; no intervention.", decidedAt: at };
    }

    await this.checkpoints.requestCancel(runId, requestedBy, `Security violation: ${detail}`);
    await this.healthStore.audit(requestedBy, "agent.supervisor.cancel_requested", "agent_run", runId, `Security violation: ${detail}`);
    await this.healthStore.audit(requestedBy, "agent.supervisor.escalated", "agent_run", runId, `Security violation escalated, no automatic restart: ${detail}`);
    return { runId, action: "ESCALATE", reasonCode: "SECURITY_VIOLATION", detail, decidedAt: at };
  }

  /** After requesting cancellation, decide whether a restart follows.
   *  Restart NEVER resumes the old run — it always creates a new AgentRun
   *  (§19), bounded by maxRestartAttempts and the circuit breaker (§21/§53).
   *  Note: CANCEL is only a cooperative *request* here (Slice 3 semantics) —
   *  the old run may still be PENDING-cancel briefly; restart proceeds
   *  immediately regardless, since the new run is independent history and
   *  the old run's own cancellation completes via its normal checkpoint path. */
  private async maybeRestart(run: AgentRun, assessment: HealthAssessment, category: RecoveryFailureCategory | null, requestedBy: string): Promise<SupervisorDecision> {
    const at = isoNow();
    const reasonCode = assessment.reasonCode ?? category;

    if (run.attempt >= this.policy.maxRestartAttempts) {
      await this.healthStore.audit(requestedBy, "agent.supervisor.escalated", "agent_run", run.id, `Max restart attempts (${this.policy.maxRestartAttempts}) reached.`);
      return { runId: run.id, action: "ESCALATE", reasonCode, detail: `Max restart attempts (${this.policy.maxRestartAttempts}) reached.`, decidedAt: at };
    }

    if (run.taskId) {
      const since = new Date(Date.now() - this.policy.circuitBreakerWindowMs).toISOString();
      const recentAttempts = await this.healthStore.countRecentRecoveryAttempts(run.taskId, since);
      if (recentAttempts >= this.policy.circuitBreakerMaxAttempts) {
        await this.healthStore.audit(requestedBy, "agent.supervisor.escalated", "agent_run", run.id, `Circuit breaker: ${recentAttempts} recovery attempts for task ${run.taskId} within ${this.policy.circuitBreakerWindowMs}ms.`);
        return { runId: run.id, action: "ESCALATE", reasonCode, detail: "Circuit breaker tripped; automatic recovery disabled for this task.", decidedAt: at };
      }
    }

    let assignedAgentId = run.agentId;
    let sameAgent = true;
    if (this.resourceManager) {
      const decision = await this.resourceManager.selectRecoveryAgent({
        taskId: run.taskId,
        requiredRole: null,
        previousAgentId: run.agentId,
        failureCategory: category ?? "TIMEOUT",
        priorAttempts: run.attempt,
      });
      assignedAgentId = decision.agentId;
      sameAgent = decision.sameAgent;
    }

    const recoverySummary = `Previous run ${run.id} ended: ${reasonCode ?? "unknown"}. ${assessment.detail}`;
    const restarted = await this.agentRuntime.startAgentRun({
      agentId: assignedAgentId,
      taskId: run.taskId,
      workflowRunId: run.workflowRunId,
      workflowNodeId: run.workflowNodeId,
      parentRunId: run.id,
      attempt: run.attempt + 1,
      actor: requestedBy,
    });

    // Stamp recovery metadata directly (no legal same-state transition edge
    // carries a patch-only update at CREATED/QUEUED) — a plain save, never
    // touching Run #1's own history (§77: no history mutation).
    await this.store.saveAgentRun({
      ...restarted,
      metadata: {
        ...restarted.metadata,
        recovery: { recoveryReason: reasonCode ?? "TIMEOUT", restartedFromRunId: run.id, assignedAgentId, recoverySummary },
      },
    });

    await this.healthStore.audit(requestedBy, "agent.supervisor.restart_created", "agent_run", restarted.id, `Restarted from ${run.id} (attempt ${restarted.attempt}); reason ${reasonCode}.`);
    if (!sameAgent) {
      await this.healthStore.audit(requestedBy, "agent.supervisor.reassigned", "agent_run", restarted.id, `Reassigned from ${run.agentId} to ${assignedAgentId}.`);
    }

    return { runId: run.id, action: sameAgent ? "RESTART" : "REASSIGN", reasonCode, detail: recoverySummary, decidedAt: at };
  }
}
