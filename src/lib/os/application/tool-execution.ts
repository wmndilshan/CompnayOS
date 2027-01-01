import { redactForLog } from "../infrastructure/credentials.ts";
import { canonicalJson } from "../infrastructure/execution-record.ts";
import { newId } from "../domain/ids.ts";
import type { Json } from "../domain/types.ts";
import type { CheckpointProcessor } from "./checkpoints.ts";
import { evaluateToolRequest } from "./permission-gateway.ts";
import { setAgentRunStep } from "../domain/state-machine.ts";
import { advanceAgentRunWith } from "../domain/agent-run-transition.ts";
import { computeActionFingerprint, type ApprovalRuntime } from "./approval-runtime.ts";
import { createToolExecution, denyToolExecution, failToolExecution, transitionToolExecution, isToolExecutionTerminal } from "../domain/tool-state-machine.ts";
import type { SkillRuntime } from "./skill-runtime.ts";
import type { HealthRuntime } from "./health-runtime.ts";
import type { AgentRun, ApprovalRequest, SkillResolutionContext, ToolEvent, ToolExecution, ToolExecutionStorePort, ToolRegistryPort } from "../domain/runtime-types.ts";

/** ToolExecutionRuntime: the permission-gated execution boundary every tool call
 *  goes through. Composes the AgentRun reload (concurrency safety), the
 *  permission gateway (role/path/risk — all reused, not reimplemented), and a
 *  ToolRegistryPort adapter (TypeScript today; Rust/MCP/remote later without this
 *  file changing). Deliberately separate from AgentRuntime (runtime.ts) — a tool
 *  failure is not automatically a run failure (Phase D §55).
 *
 *  A CheckpointProcessor is an optional constructor dependency (Phase D Slice 3):
 *  when present, BEFORE_TOOL/AFTER_TOOL checkpoints are evaluated so a pending
 *  pause/cancel can take effect without ever interrupting a tool mid-flight.
 *  Without one, tool execution behaves exactly as Slice 2 left it. */

const NON_EXECUTABLE_RUN_STATES = new Set<AgentRun["state"]>(["COMPLETED", "FAILED", "CANCELLED", "BLOCKED", "PAUSED", "WAITING_FOR_APPROVAL"]);

export interface ToolRequestInput {
  /** The id of the ToolExecution. A caller that may be interrupted chooses it,
   *  so that it can find the call again. */
  id?: string;
  runId: string;
  toolId: string;
  path?: string | null;
  input: Record<string, unknown>;
  /** Validates and narrows `input` before permission evaluation runs — reuse a
   *  tool's existing Zod schema here where one exists. Tools without a schema yet
   *  skip this step (Phase D §6: add incrementally, not all at once). */
  validate?: (raw: Record<string, unknown>) => { ok: true; value: Record<string, unknown> } | { ok: false; message: string };
  /** Called while the tool runs. What it throws is ignored. */
  onEvent?: (event: ToolEvent) => void;
  /** Told the id when the tool starts, which is what `cancelTool` needs. */
  onStart?: (toolExecutionId: string) => void;
}

export type ToolRequestOutcome =
  | { outcome: "succeeded"; execution: ToolExecution }
  | { outcome: "denied"; execution: ToolExecution }
  | { outcome: "waiting-for-approval"; execution: ToolExecution }
  | { outcome: "failed"; execution: ToolExecution }
  | { outcome: "cancelled"; execution: ToolExecution };

function sanitizedInputSummary(input: Record<string, unknown>): Record<string, unknown> {
  return redactForLog(input) as Record<string, unknown>;
}

export class ToolExecutionRuntime {
  private readonly store: ToolExecutionStorePort;
  private readonly registry: ToolRegistryPort;
  private readonly checkpoints: CheckpointProcessor | null;
  /** Optional (Phase D Slice 6): absent means "require-approval" behaves
   *  exactly as Slice 2 left it — ToolExecution parks at WAITING_FOR_APPROVAL
   *  with no persisted ApprovalRequest and no AgentRun-level transition, and
   *  resumeAfterApproval(id, boolean) still works standalone (zero regression
   *  for any caller/test that predates the approval runtime). */
  private readonly approvals: ApprovalRuntime | null;
  /** Optional (Phase D Slice 6 §24/§64): when configured alongside a
   *  resolveSkillContext loader, an approval decision re-resolves skills
   *  before resuming — a conflict discovered only now still blocks the run,
   *  exactly as it would have during ordinary RESOLVING_CONTEXT (§5's "no
   *  layer bypasses another"). Absent, approval resume behaves exactly as
   *  Slice 2/3 left it (no skill re-check at resume). */
  private readonly skills: SkillRuntime | null;
  private readonly resolveSkillContext: ((run: AgentRun) => Promise<SkillResolutionContext | null>) | null;
  /** Optional (Phase D Slice 7 §7): emits TOOL_STARTED/TOOL_COMPLETED/ERROR
   *  health signals around real tool execution — one of the "representative
   *  paths" the spec calls for, not every subsystem. Absent, tool execution
   *  behaves exactly as Slice 6 left it (no health tracking). */
  private readonly health: HealthRuntime | null;

  constructor(
    store: ToolExecutionStorePort,
    registry: ToolRegistryPort,
    checkpoints: CheckpointProcessor | null = null,
    approvals: ApprovalRuntime | null = null,
    skills: SkillRuntime | null = null,
    resolveSkillContext: ((run: AgentRun) => Promise<SkillResolutionContext | null>) | null = null,
    health: HealthRuntime | null = null,
  ) {
    this.store = store;
    this.registry = registry;
    this.checkpoints = checkpoints;
    this.approvals = approvals;
    this.skills = skills;
    this.resolveSkillContext = resolveSkillContext;
    this.health = health;
  }

  async requestTool(input: ToolRequestInput, actor?: string): Promise<ToolRequestOutcome> {
    // Reload AgentRun fresh — never trust a caller's stale in-memory copy (Phase D §14/§31).
    let run = await this.store.loadAgentRun(input.runId);
    let exec = createToolExecution({
      id: input.id ?? newId("texec"),
      runId: input.runId,
      agentId: run?.agentId ?? "unknown",
      toolId: input.toolId,
      path: input.path,
      risk: "low", // provisional; the gateway assigns the real classification below
      rawInput: input.input,
    });
    await this.store.insertToolExecution(exec);
    await this.store.audit(actor ?? "system", "tool.execution.requested", "tool_execution", exec.id, `Requested ${input.toolId}${input.path ? ` on ${input.path}` : ""}`);

    if (!run) {
      return this.fail(exec, "RUN_NOT_EXECUTABLE", "AgentRun not found.", actor);
    }
    if (NON_EXECUTABLE_RUN_STATES.has(run.state)) {
      return this.fail(exec, "RUN_NOT_EXECUTABLE", `AgentRun is ${run.state}; tools cannot execute.`, actor);
    }

    const identity = await this.store.loadAgentIdentity(run.agentId);
    if (!identity) {
      return this.fail(exec, "RUN_NOT_EXECUTABLE", "Agent not found.", actor);
    }

    // VALIDATING
    exec = await this.advance(exec, "VALIDATING", actor);
    if (input.validate) {
      const result = input.validate(input.input);
      if (!result.ok) {
        return this.fail(exec, "INVALID_TOOL_INPUT", result.message, actor);
      }
      exec = { ...exec, input: sanitizedInputSummary(result.value) as ToolExecution["input"] };
      await this.store.saveToolExecution(exec);
    }

    // AUTHORIZING
    exec = await this.advance(exec, "AUTHORIZING", actor);
    const decision = evaluateToolRequest({ identity, toolId: input.toolId, path: input.path });
    exec = { ...exec, risk: decision.risk };
    await this.store.saveToolExecution(exec);

    if (decision.outcome === "deny") {
      return this.deny(exec, decision.code, decision.reason, actor);
    }
    if (decision.outcome === "require-approval") {
      // Only the masked input is kept. A person would approve one thing and another would run.
      if (canonicalJson(exec.input) !== canonicalJson(input.input as Json)) return this.fail(exec, "INVALID_TOOL_INPUT", "An input that holds a secret cannot wait for an approval.", actor);
      let approvalId: string | null = null;
      if (this.approvals) {
        const companyId = await this.store.loadAgentCompanyId(run.agentId);
        const fingerprint = computeActionFingerprint({
          toolId: exec.toolId,
          path: exec.path,
          input: exec.input as Record<string, unknown>,
          agentRunId: run.id,
          skillContextFingerprint: run.skillContextFingerprint,
        });
        const request = await this.approvals.createRequest({
          companyId: companyId ?? "unknown",
          agentRunId: run.id,
          toolExecutionId: exec.id,
          requestedByActorId: run.agentId,
          actionType: exec.toolId,
          risk: decision.risk,
          actionFingerprint: fingerprint,
          reason: decision.reason,
        });
        approvalId = request.id;
      }

      exec = await this.advance(exec, "WAITING_FOR_APPROVAL", actor, approvalId ? { approvalId } : undefined);
      await this.store.audit(actor ?? "system", "tool.execution.waiting_approval", "tool_execution", exec.id, decision.reason);

      if (approvalId) {
        run = await advanceAgentRunWith(this.store, run, { to: "WAITING_FOR_APPROVAL", reason: `Tool ${exec.toolId} requires approval`, actor, patch: { waitingApprovalId: approvalId } });
      }

      return { outcome: "waiting-for-approval", execution: exec };
    }

    // AUTHORIZED
    exec = await this.advance(exec, "AUTHORIZED", actor);
    await this.store.audit(actor ?? "system", "tool.execution.authorized", "tool_execution", exec.id, `${input.toolId} authorized (${decision.risk} risk).`);

    return this.runAuthorized(exec, input, actor);
  }

  /** Resume a ToolExecution that was left WAITING_FOR_APPROVAL once a human has
   *  decided. Revalidates the AgentRun and re-evaluates permission before running —
   *  approval does not carry forward stale authorization (Phase D §38/§70).
   *
   *  Standalone boolean form, unchanged from Slice 2/3: no ApprovalRequest
   *  linkage, no AgentRun-level WAITING_FOR_APPROVAL clearing. Kept for
   *  backward compatibility with callers/tests that predate the approval
   *  runtime and never put the AgentRun itself into WAITING_FOR_APPROVAL. */
  async resumeAfterApproval(executionId: string, approved: boolean, actor?: string): Promise<ToolRequestOutcome> {
    const exec0 = await this.store.loadToolExecution(executionId);
    if (!exec0 || exec0.state !== "WAITING_FOR_APPROVAL") {
      throw new Error(`ToolExecution ${executionId} is not waiting for approval`);
    }
    if (!approved) {
      return this.deny(exec0, "APPROVAL_REJECTED", "Approval was rejected.", actor);
    }
    return this.resumeAfterApprovalGranted(exec0, actor);
  }

  /** Shared "approval says proceed" path for both the legacy boolean entry
   *  point and the new approval-runtime-backed decideApproval(). Clears the
   *  AgentRun out of WAITING_FOR_APPROVAL *before* re-checking executability —
   *  otherwise a run legitimately parked in WAITING_FOR_APPROVAL would always
   *  fail its own "is this run executable" check, since that state is itself
   *  in NON_EXECUTABLE_RUN_STATES (Phase D Slice 6 §17/§53 step order). */
  private async resumeAfterApprovalGranted(exec0: ToolExecution, actor?: string): Promise<ToolRequestOutcome> {
    let run = await this.store.loadAgentRun(exec0.runId);
    if (!run) {
      return this.deny(exec0, "RUN_NOT_EXECUTABLE", "AgentRun is no longer executable.", actor);
    }
    if (run.state === "WAITING_FOR_APPROVAL" && run.waitingApprovalId === exec0.approvalId) {
      run = await advanceAgentRunWith(this.store, run, { to: "EXECUTING", reason: "Approval granted; resuming", actor, step: "RUNNING_TOOL" });
    }
    if (NON_EXECUTABLE_RUN_STATES.has(run.state)) {
      return this.deny(exec0, "RUN_NOT_EXECUTABLE", `AgentRun is ${run.state}; cannot resume.`, actor);
    }

    // Re-resolve skills before re-checking permission (Phase D Slice 6 §24/§53
    // step 9-10/§64): approval cannot override a skill conflict discovered
    // only now. Mirrors AgentRuntime.resolveContext's own algorithm exactly —
    // never trusts a cached fingerprint, always re-derives.
    if (this.skills && this.resolveSkillContext) {
      const skillContext = await this.resolveSkillContext(run);
      if (skillContext) {
        const result = await this.skills.resolve(run.id, skillContext);
        if (result.outcome === "BLOCKED") {
          run = await advanceAgentRunWith(this.store, run, {
            to: "BLOCKED",
            reason: `Unresolved skill conflict(s) discovered at approval resume: ${result.conflicts.map((c) => c.id).join(", ")}`,
            actor,
            patch: { blockedReason: "SKILL_CONFLICT", blockedDetail: result.conflicts.map((c) => c.description).join(" | "), skillContextFingerprint: result.fingerprint, blockingConflictIds: result.conflicts.map((c) => c.id) },
          });
          return this.deny(exec0, "RUN_NOT_EXECUTABLE", "AgentRun blocked by a skill conflict discovered during approval revalidation.", actor);
        }
      }
    }

    const identity = await this.store.loadAgentIdentity(exec0.agentId);
    if (!identity) {
      return this.deny(exec0, "RUN_NOT_EXECUTABLE", "Agent not found.", actor);
    }
    // Revalidate — but only reject if something now says an outright DENY (role/path
    // changed, tool removed from the agent's list, etc). Re-observing the same
    // "require-approval" this tool always produces (it's high/critical risk by
    // design) would deny every approved high-risk tool at resume, which defeats
    // the point of approval. The human decision already answered "should this
    // proceed despite the risk" — resume only needs to confirm nothing *else*
    // changed since (Phase D §38: revalidate, don't discard, the approval).
    const decision = evaluateToolRequest({ identity, toolId: exec0.toolId, path: exec0.path });
    if (decision.outcome === "deny") {
      return this.deny(exec0, decision.code, `Policy changed since approval: ${decision.reason}`, actor);
    }

    const exec = await this.advance(exec0, "AUTHORIZED", actor);
    await this.store.audit(actor ?? "system", "tool.execution.authorized", "tool_execution", exec.id, "Authorized after approval; permission revalidated.");
    return this.runAuthorized(exec, { runId: exec.runId, toolId: exec.toolId, path: exec.path, input: exec.input as Record<string, unknown> }, actor);
  }

  /** Approval-runtime-backed resume path (Phase D Slice 6). Unlike the plain
   *  boolean resumeAfterApproval, this consults the ApprovalRuntime for the
   *  full lifecycle: authority-gated decide, action-fingerprint check, and
   *  (on approval) the same revalidation + AgentRun WAITING_FOR_APPROVAL
   *  clearing as resumeAfterApprovalGranted. Requires this.approvals to be
   *  configured. */
  async decideApproval(input: { requestId: string; deciderId: string; approve: boolean; decisionReason?: string | null }, actor?: string): Promise<{ outcome: ToolRequestOutcome | null; authorized: boolean; request: ApprovalRequest }> {
    if (!this.approvals) throw new Error("No ApprovalRuntime configured");

    const before = await this.approvals.getRequest(input.requestId);
    if (!before) throw new Error(`ApprovalRequest ${input.requestId} not found`);
    if (!before.toolExecutionId) throw new Error(`ApprovalRequest ${input.requestId} has no linked ToolExecution`);

    const exec0 = await this.store.loadToolExecution(before.toolExecutionId);
    if (!exec0) throw new Error(`ToolExecution ${before.toolExecutionId} not found`);

    const { request, authorized } = await this.approvals.decide({
      requestId: input.requestId,
      deciderId: input.deciderId,
      targetAgentId: exec0.agentId,
      approve: input.approve,
      decisionReason: input.decisionReason,
    });

    if (!authorized) {
      return { outcome: null, authorized: false, request };
    }
    return { outcome: await this.carryOut(request, exec0, actor), authorized: true, request };
  }

  /** Carries out a decision that was recorded but not acted on, because the
   *  process stopped in between or because the request expired. */
  async settleApproval(requestId: string, actor?: string): Promise<ToolRequestOutcome | null> {
    const request = await this.approvals?.getRequest(requestId);
    const exec = request?.toolExecutionId ? await this.store.loadToolExecution(request.toolExecutionId) : null;
    if (!request || !exec || request.status === "PENDING") return null;
    return this.carryOut(request, exec, actor);
  }

  private async carryOut(request: ApprovalRequest, exec0: ToolExecution, actor?: string): Promise<ToolRequestOutcome> {
    if (request.status !== "APPROVED") {
      const outcome = isToolExecutionTerminal(exec0.state)
        ? outcomeOf(exec0)
        : await this.deny(exec0, "APPROVAL_REJECTED", request.status === "EXPIRED" ? "Nobody decided in time." : (request.decisionReason ?? "Approval was rejected."), actor);
      // Rejection leaves the AgentRun's own path to the caller (Phase D Slice
      // 6 §18/§19: an agent may replan, ask again, or stop — this slice does
      // not auto-fail the run). If the run is still parked WAITING_FOR_APPROVAL
      // for this exact request, bring it back to EXECUTING so the agent can
      // decide what to do next rather than leaving it stuck.
      const run = await this.store.loadAgentRun(exec0.runId);
      if (run && run.state === "WAITING_FOR_APPROVAL" && run.waitingApprovalId === request.id) {
        await advanceAgentRunWith(this.store, run, { to: "EXECUTING", reason: "Approval rejected; agent may replan", actor, step: "READING" });
      }
      return outcome;
    }

    // APPROVED — verify the action fingerprint still matches before proceeding
    // (Phase D Slice 6 §33/§34): approving A no longer authorizes a materially
    // different B if the tool's input changed underneath the request.
    const currentFingerprint = computeActionFingerprint({
      toolId: exec0.toolId,
      path: exec0.path,
      input: exec0.input as Record<string, unknown>,
      agentRunId: exec0.runId,
      skillContextFingerprint: (await this.store.loadAgentRun(exec0.runId))?.skillContextFingerprint ?? null,
    });
    if (currentFingerprint !== request.actionFingerprint) {
      const outcome = await this.deny(exec0, "TOOL_NOT_ALLOWED", "Action fingerprint mismatch: input changed since approval was requested.", actor);
      await this.store.audit(actor ?? "system", "approval.revalidation.failed", "approval_request", request.id, "ACTION_FINGERPRINT_MISMATCH");
      return outcome;
    }

    if (exec0.state !== "WAITING_FOR_APPROVAL") return this.finishInterrupted(exec0.id, actor);
    return this.resumeAfterApprovalGranted(exec0, actor);
  }

  /** Brings a call to its end after the process that made it has died. Only the
   *  one that now drives the run may do this.
   *
   *  A call that had started goes to its adapter again under the same id. The
   *  worker then returns the recorded result, or says that the outcome is
   *  unknown; it does not run the effect twice. A call that had not started is
   *  closed, and the agent decides whether it still wants it. */
  async finishInterrupted(toolExecutionId: string, actor?: string): Promise<ToolRequestOutcome> {
    const exec = await this.store.loadToolExecution(toolExecutionId);
    if (!exec) throw new Error(`ToolExecution ${toolExecutionId} not found`);
    if (isToolExecutionTerminal(exec.state) || exec.state === "WAITING_FOR_APPROVAL") return outcomeOf(exec);
    if (exec.state === "RUNNING" || exec.state === "AUTHORIZED") {
      await this.store.audit(actor ?? "system", "tool.execution.recovered", "tool_execution", exec.id, `Interrupted while ${exec.state}; reconciling under the same id.`);
      return this.runAuthorized(exec, { runId: exec.runId, toolId: exec.toolId, path: exec.path, input: exec.input as Record<string, unknown> }, actor);
    }
    return this.fail(exec, "RUN_NOT_EXECUTABLE", "Interrupted before it started. Nothing was done.", actor);
  }

  /** Parallel calls each write the step they are at. That must never put back
   *  a state another one has just left, such as undoing a pause. */
  private saveStep(run: AgentRun): Promise<void> {
    return this.store.saveAgentRunStep ? this.store.saveAgentRunStep(run) : this.store.saveAgentRun(run);
  }

  /** Stops a tool that is running now. False when it is not running or cannot
   *  be stopped. The call that started it still returns, with a failure. */
  async cancelTool(toolExecutionId: string, actor?: string): Promise<boolean> {
    const exec = await this.store.loadToolExecution(toolExecutionId);
    const adapter = exec?.state === "RUNNING" ? this.registry.getAdapter(exec.toolId) : null;
    if (!exec || !adapter?.cancel) return false;
    await this.store.audit(actor ?? "system", "tool.execution.cancel_requested", "tool_execution", exec.id, `Stopping ${exec.toolId}.`);
    await adapter.cancel(exec.id);
    return true;
  }

  private async runAuthorized(execIn: ToolExecution, input: ToolRequestInput, actor?: string): Promise<ToolRequestOutcome> {
    // Re-check the run immediately before the effectful call — approved-then-cancelled
    // must never execute (Phase D §31/§70).
    let run = await this.store.loadAgentRun(execIn.runId);
    if (!run || NON_EXECUTABLE_RUN_STATES.has(run.state)) {
      return this.fail(execIn, "RUN_NOT_EXECUTABLE", "AgentRun became non-executable before the tool could run.", actor);
    }

    const adapter = this.registry.getAdapter(execIn.toolId);
    if (!adapter) {
      return this.fail(execIn, "TOOL_NOT_FOUND", `No runtime adapter registered for ${execIn.toolId}.`, actor);
    }

    // BEFORE_TOOL checkpoint: the last safe point to honor a pending pause/cancel
    // before this new effectful operation begins (Phase D Slice 3 §18/§20).
    if (this.checkpoints) {
      const decision = await this.checkpoints.processCheckpoint(execIn.runId, "BEFORE_TOOL");
      if (decision.action === "CANCEL") {
        const cancelled = transitionToolExecution(execIn, { to: "CANCELLED" });
        await this.store.saveToolExecution(cancelled);
        await this.store.audit(actor ?? "system", "tool.execution.cancelled", "tool_execution", execIn.id, "Cancelled at BEFORE_TOOL checkpoint; never started.");
        return { outcome: "cancelled", execution: cancelled };
      }
      if (decision.action === "PAUSE" || decision.action === "TAKEOVER") {
        const cancelled = transitionToolExecution(execIn, { to: "CANCELLED" });
        await this.store.saveToolExecution(cancelled);
        await this.store.audit(actor ?? "system", "tool.execution.cancelled", "tool_execution", execIn.id, `Run ${decision.action.toLowerCase()}d at BEFORE_TOOL checkpoint; tool never started.`);
        return { outcome: "cancelled", execution: cancelled };
      }
      // CONTINUE — reload once more since the checkpoint may have observed a
      // different run than the one loaded above (it does its own fresh load).
      run = await this.store.loadAgentRun(execIn.runId);
      if (!run || NON_EXECUTABLE_RUN_STATES.has(run.state)) {
        return this.fail(execIn, "RUN_NOT_EXECUTABLE", "AgentRun became non-executable before the tool could run.", actor);
      }
    }

    const identity = await this.store.loadAgentIdentity(run.agentId);
    const authorizePath = (path: string) => {
      if (!identity) return "Agent not found.";
      const decision = evaluateToolRequest({ identity, toolId: execIn.toolId, path });
      return decision.outcome === "deny" ? decision.reason : null;
    };

    const priorStep = run.step;
    if (run.state === "EXECUTING") {
      await this.saveStep(setAgentRunStep(run, "RUNNING_TOOL", { currentAction: `Running ${execIn.toolId}` }));
    }

    // A call found RUNNING was interrupted; see finishInterrupted.
    let exec = execIn.state === "RUNNING" ? execIn : await this.advance(execIn, "RUNNING", actor);
    await this.store.audit(actor ?? "system", "tool.execution.started", "tool_execution", exec.id, `Running ${exec.toolId}.`);

    input.onStart?.(exec.id);
    const startedAt = new Date().toISOString();
    if (this.health) {
      const fingerprint = computeActionFingerprint({ toolId: exec.toolId, path: exec.path, input: exec.input as Record<string, unknown>, agentRunId: run.id, skillContextFingerprint: run.skillContextFingerprint });
      await this.health.recordSignal(run, { runId: run.id, type: "TOOL_STARTED", at: startedAt, actionFingerprint: fingerprint });
    }
    let outcome: ToolRequestOutcome;
    try {
      const result = await adapter.execute({ runId: exec.runId, agentId: exec.agentId, taskId: run.taskId, toolExecutionId: exec.id, onEvent: input.onEvent, authorizePath }, input.input as ToolExecution["input"]);
      const completedAt = new Date().toISOString();
      if (result.status === "failed") {
        outcome = await this.fail(exec, "TOOL_EXECUTION_FAILED", result.error?.message ?? "Tool reported failure.", actor, {
          status: "failed",
          error: result.error,
          // A failed test run is only useful with what it printed.
          ...(result.output === undefined ? {} : { output: redactForLog(result.output) }),
          ...(result.artifacts?.length ? { artifacts: result.artifacts } : {}),
          startedAt,
          completedAt,
        });
        if (this.health) await this.health.recordSignal(run, { runId: run.id, type: "ERROR", at: completedAt, detail: result.error?.code ?? "TOOL_EXECUTION_FAILED" });
      } else {
        exec = await this.advance(exec, "SUCCEEDED", actor, {
          result: {
            status: "succeeded",
            output: redactForLog(result.output),
            artifacts: result.artifacts,
            evidence: result.evidence ? redactForLog(result.evidence) : undefined,
            startedAt,
            completedAt,
          },
        });
        await this.store.audit(actor ?? "system", "tool.execution.succeeded", "tool_execution", exec.id, `${exec.toolId} succeeded.`);
        outcome = { outcome: "succeeded", execution: exec };
        if (this.health) await this.health.recordSignal(run, { runId: run.id, type: "TOOL_COMPLETED", at: completedAt });
      }
    } catch (err) {
      // The thrown error's message may be adapter internals — sanitize before persisting.
      const message = err instanceof Error ? err.message : "Tool adapter threw.";
      outcome = await this.fail(exec, "TOOL_EXECUTION_FAILED", sanitizeErrorMessage(message), actor, {
        status: "failed",
        error: { code: "TOOL_EXECUTION_FAILED", message: sanitizeErrorMessage(message) },
        startedAt,
        completedAt: new Date().toISOString(),
      });
      if (this.health) await this.health.recordSignal(run, { runId: run.id, type: "ERROR", at: new Date().toISOString(), detail: "TOOL_EXECUTION_FAILED" });
    }

    // AFTER_TOOL checkpoint: the tool has finished (success or failure) — this is
    // a safe point to apply any pause/cancel that arrived while it was running
    // (Phase D Slice 3 §14/§19/§21: cooperative, never a mid-flight interrupt).
    const runAfter = await this.store.loadAgentRun(execIn.runId);
    if (runAfter && runAfter.state === "EXECUTING") {
      await this.saveStep(setAgentRunStep(runAfter, priorStep ?? "READING", { currentAction: "Idle after tool" }));
    }
    if (this.checkpoints) {
      await this.checkpoints.processCheckpoint(execIn.runId, "AFTER_TOOL");
    }
    return outcome;
  }

  private async advance(exec: ToolExecution, to: ToolExecution["state"], actor?: string, patch?: Partial<ToolExecution>): Promise<ToolExecution> {
    const next = transitionToolExecution(exec, { to, patch });
    await this.store.saveToolExecution(next);
    return next;
  }

  private async deny(exec: ToolExecution, code: NonNullable<ToolExecution["failureCode"]>, reason: string, actor?: string): Promise<ToolRequestOutcome> {
    const next = denyToolExecution(exec, code, reason);
    await this.store.saveToolExecution(next);
    await this.store.audit(actor ?? "system", "tool.execution.denied", "tool_execution", exec.id, reason);
    return { outcome: "denied", execution: next };
  }

  private async fail(
    exec: ToolExecution,
    code: NonNullable<ToolExecution["failureCode"]>,
    message: string,
    actor?: string,
    result?: ToolExecution["result"],
  ): Promise<ToolRequestOutcome> {
    const next = failToolExecution({ ...exec, result: result ?? exec.result }, code, message);
    await this.store.saveToolExecution(next);
    await this.store.audit(actor ?? "system", "tool.execution.failed", "tool_execution", exec.id, message);
    return { outcome: "failed", execution: next };
  }
}

function outcomeOf(execution: ToolExecution): ToolRequestOutcome {
  const outcome = { SUCCEEDED: "succeeded", DENIED: "denied", CANCELLED: "cancelled", WAITING_FOR_APPROVAL: "waiting-for-approval" } as const;
  return { outcome: outcome[execution.state as keyof typeof outcome] ?? "failed", execution };
}

function sanitizeErrorMessage(message: string): string {
  // Strip anything stack-trace-shaped; keep only the first line, sanitized for secrets.
  const firstLine = message.split("\n")[0];
  return String(redactForLog(firstLine));
}
