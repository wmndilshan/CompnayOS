import { newId, isoNow } from "../domain/ids.ts";
import { createAgentRun, setAgentRunStep, type TransitionInput } from "../domain/state-machine.ts";
import { advanceAgentRunWith } from "../domain/agent-run-transition.ts";
import type { AgentRun, RuntimeStorePort, SkillResolutionContext } from "../domain/runtime-types.ts";
import type { SkillRuntime } from "./skill-runtime.ts";
import type { ApprovalRuntime } from "./approval-runtime.ts";

/** Orchestration entrypoint for Slice 1 (AgentRun + state machine + persistence +
 *  events/audit). Deliberately thin — it composes state-machine.ts (pure, DB-free)
 *  with a RuntimeStorePort, rather than growing into one large AgentRuntime class.
 *  Depends only on the port, so it's unit-testable with a fake store (see
 *  runtime.test.ts) and swappable to a future Postgres-direct adapter without
 *  this file changing. Tool execution and checkpoints are separate modules
 *  layered on top; skill resolution (Phase D Slice 5) is delegated to an
 *  optional SkillRuntime rather than reimplemented here — see resolveContext(). */

export class AgentRuntime {
  private readonly store: RuntimeStorePort;
  /** Optional (Phase D Slice 5): absent means resolveContext behaves like a
   *  plain PREPARING → RESOLVING_CONTEXT → PLANNING transition with no skill
   *  gating at all — zero regression for any caller/test that predates skills. */
  private readonly skills: SkillRuntime | null;
  /** Optional (Phase D Slice 6 §21): cancelAgentRun also cancels any
   *  still-PENDING ApprovalRequest for the run, mirroring CheckpointProcessor's
   *  own CANCEL handling — covers the direct-call path (not driven through a
   *  checkpoint). Absent, cancelAgentRun behaves exactly as before. */
  private readonly approvals: ApprovalRuntime | null;

  constructor(store: RuntimeStorePort, skills: SkillRuntime | null = null, approvals: ApprovalRuntime | null = null) {
    this.store = store;
    this.skills = skills;
    this.approvals = approvals;
  }

  /** Create a new AgentRun (CREATED) and immediately queue it — the one entry point
   *  runtime callers use instead of constructing an AgentRun by hand. */
  async startAgentRun(input: {
    agentId: string;
    taskId?: string | null;
    workflowRunId?: string | null;
    workflowNodeId?: string | null;
    parentRunId?: string | null;
    attempt?: number;
    actor?: string;
  }): Promise<AgentRun> {
    const run = createAgentRun({
      id: newId("arun"),
      agentId: input.agentId,
      taskId: input.taskId,
      workflowRunId: input.workflowRunId,
      workflowNodeId: input.workflowNodeId,
      parentRunId: input.parentRunId,
      attempt: input.attempt,
      now: isoNow,
    });
    await this.store.insertAgentRun(run);
    await this.store.insertAgentRunEvent({ id: newId("arev"), runId: run.id, agentId: run.agentId, type: "agent.run.created", fromState: null, toState: run.state, reason: null, actor: input.actor ?? null });
    await this.store.audit(input.actor ?? "system", "agent.run.created", "agent_run", run.id, `AgentRun created for agent ${run.agentId}`);

    return this.advanceAgentRun(run, { to: "QUEUED", reason: "run started", actor: input.actor });
  }

  /** The only way application code should change AgentRun.state. Validates via the
   *  state machine, persists, emits the structured event, and audits — so no call
   *  site can mutate `.state` directly and skip any of those steps. Delegates the
   *  persist+event+audit sequence to advanceAgentRunWith (Phase D Slice 6) so
   *  ToolExecutionRuntime can drive the same transitions identically without
   *  depending on this whole class. */
  async advanceAgentRun(run: AgentRun, input: TransitionInput): Promise<AgentRun> {
    return advanceAgentRunWith(this.store, run, input);
  }

  /** Reload the current persisted run before transitioning, so callers driven by a
   *  stale in-memory copy (e.g. a UI mutation) can't clobber a concurrent transition. */
  async advanceAgentRunById(runId: string, input: TransitionInput): Promise<AgentRun> {
    const run = await this.store.loadAgentRun(runId);
    if (!run) throw new Error(`AgentRun ${runId} not found`);
    return this.advanceAgentRun(run, input);
  }

  async updateAgentRunStep(run: AgentRun, step: AgentRun["step"], currentAction?: string): Promise<AgentRun> {
    const next = setAgentRunStep(run, step, currentAction ? { currentAction } : undefined, isoNow);
    await this.store.saveAgentRun(next);
    return next;
  }

  async pauseAgentRun(run: AgentRun, reason?: string, actor?: string): Promise<AgentRun> {
    return this.advanceAgentRun(run, { to: "PAUSED", reason: reason ?? "Paused at safe checkpoint", actor });
  }

  async resumeAgentRun(run: AgentRun, actor?: string): Promise<AgentRun> {
    if (run.state !== "PAUSED") throw new Error(`Cannot resume AgentRun ${run.id}: not paused (state=${run.state})`);
    return this.advanceAgentRun(run, { to: "EXECUTING", reason: "Resumed", actor, step: "READING" });
  }

  async cancelAgentRun(run: AgentRun, reason?: string, actor?: string): Promise<AgentRun> {
    const next = await this.advanceAgentRun(run, { to: "CANCELLED", reason: reason ?? "Cancelled", actor });
    if (this.approvals) {
      await this.approvals.cancelPendingForRun(run.id, actor ?? "system");
    }
    return next;
  }

  async failAgentRun(
    run: AgentRun,
    failureReason: NonNullable<AgentRun["failureReason"]>,
    detail?: string,
    actor?: string,
  ): Promise<AgentRun> {
    return this.advanceAgentRun(run, {
      to: "FAILED",
      reason: detail ?? failureReason,
      actor,
      patch: { failureReason, failureDetail: detail ?? null },
    });
  }

  async blockAgentRun(
    run: AgentRun,
    blockedReason: NonNullable<AgentRun["blockedReason"]>,
    detail?: string,
    actor?: string,
  ): Promise<AgentRun> {
    return this.advanceAgentRun(run, {
      to: "BLOCKED",
      reason: detail ?? blockedReason,
      actor,
      patch: { blockedReason, blockedDetail: detail ?? null },
    });
  }

  /** Drives PREPARING → RESOLVING_CONTEXT, then resolves skills for this run's
   *  context (Phase D Slice 5 §4). No unresolved conflict → RESOLVING_CONTEXT →
   *  PLANNING with the compiled context's fingerprint/skill ids recorded on the
   *  run. An unresolved conflict → BLOCKED with blockedReason SKILL_CONFLICT and
   *  the specific conflict ids recorded — never PLANNING, never a model call
   *  (§13). With no SkillRuntime configured, this is a plain pass-through
   *  RESOLVING_CONTEXT → PLANNING transition (no behavior change for callers
   *  that predate skill gating). */
  async resolveContext(runId: string, context?: SkillResolutionContext, actor?: string): Promise<AgentRun> {
    let run = await this.store.loadAgentRun(runId);
    if (!run) throw new Error(`AgentRun ${runId} not found`);
    if (run.state === "QUEUED") run = await this.advanceAgentRun(run, { to: "PREPARING", reason: "Preparing", actor });
    // Already there when the process stopped in the middle of this.
    if (run.state !== "RESOLVING_CONTEXT") run = await this.advanceAgentRun(run, { to: "RESOLVING_CONTEXT", reason: "Resolving context", actor });

    if (!this.skills || !context) {
      return this.advanceAgentRun(run, { to: "PLANNING", reason: "Context resolved", actor });
    }

    const result = await this.skills.resolve(runId, context);
    if (result.outcome === "BLOCKED") {
      return this.advanceAgentRun(run, {
        to: "BLOCKED",
        reason: `Unresolved skill conflict(s): ${result.conflicts.map((c) => c.id).join(", ")}`,
        actor,
        patch: {
          blockedReason: "SKILL_CONFLICT",
          blockedDetail: result.conflicts.map((c) => c.description).join(" | "),
          skillContextFingerprint: result.fingerprint,
          blockingConflictIds: result.conflicts.map((c) => c.id),
        },
      });
    }

    const next = await this.advanceAgentRun(run, {
      to: "PLANNING",
      reason: "Context resolved; skill policy compiled",
      actor,
      patch: {
        skillContextFingerprint: result.context.fingerprint,
        resolvedSkillIds: result.context.appliedSkills.map((s) => s.skillId),
        blockingConflictIds: [],
      },
    });
    return next;
  }

  /** Re-resolve a BLOCKED run after a governance decision (Phase D Slice 5
   *  §22/§25/§26). Refuses to resume a terminal or non-BLOCKED run rather than
   *  resurrecting stale state; deliberately never resumes a PAUSED run
   *  automatically (§57) — PAUSED is not this method's concern, only BLOCKED. */
  async reresolveBlocked(runId: string, context: SkillResolutionContext, actor?: string): Promise<AgentRun> {
    const run = await this.store.loadAgentRun(runId);
    if (!run) throw new Error(`AgentRun ${runId} not found`);
    if (run.state !== "BLOCKED") throw new Error(`AgentRun ${runId} is not BLOCKED (state=${run.state}); nothing to re-resolve`);
    if (!this.skills) throw new Error("No SkillRuntime configured; cannot re-resolve skill conflicts");

    const result = await this.skills.reresolve(runId, context);
    if (result.outcome === "BLOCKED") {
      // Multiple conflicts: only some may have resolved. Stay BLOCKED, but
      // refresh which conflict ids are still open (§27).
      return this.advanceAgentRun(run, {
        to: "BLOCKED",
        reason: `Still blocked: ${result.conflicts.map((c) => c.id).join(", ")}`,
        actor,
        patch: {
          blockedReason: "SKILL_CONFLICT",
          blockedDetail: result.conflicts.map((c) => c.description).join(" | "),
          skillContextFingerprint: result.fingerprint,
          blockingConflictIds: result.conflicts.map((c) => c.id),
        },
      });
    }

    return this.advanceAgentRun(run, {
      to: "RESOLVING_CONTEXT",
      reason: "All skill conflicts resolved; re-resolving context",
      actor,
      patch: {
        skillContextFingerprint: result.context.fingerprint,
        resolvedSkillIds: result.context.appliedSkills.map((s) => s.skillId),
        blockingConflictIds: [],
      },
    }).then((r) => this.advanceAgentRun(r, { to: "PLANNING", reason: "Context resolved; skill policy compiled", actor }));
  }
}
