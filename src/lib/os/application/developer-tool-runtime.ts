import type { Json } from "../domain/types.ts";
import type { CodingWorkspace } from "./coding-workspace.ts";
import {
  DEVELOPER_TOOLS,
  buildDeveloperToolResult,
  developerToolAuditMetadata,
  isDeveloperToolId,
  type DeveloperToolFailureCode,
  type DeveloperToolId,
  type DeveloperToolInput,
  type DeveloperToolProcessSpec,
  type DeveloperToolResult,
  type RepositoryToolConfigPort,
} from "./developer-tools.ts";
import { redactForLog } from "../infrastructure/credentials.ts";
import { OutputAnalyzer } from "./diagnostics.ts";
import { deriveExecutionId } from "./execution-attempt.ts";
import type { ExecutionOutputChunk, ExecutionRuntimePort, ProcessExecOutput } from "../ports/execution-runtime.ts";
import type { AuditPort, RuntimeToolAdapter, RuntimeToolContext, RuntimeToolResult, ToolEvent, ToolRegistryPort } from "../domain/runtime-types.ts";

/* ---------------------------------------------------------------------------
 * The developer-tool adapter (Phase D Slice 16 §11/§12/§20/§21/§30/§31).
 *
 * This is the bridge between the EXISTING `ToolExecutionRuntime` — which has
 * already done role authorization, path boundaries, risk classification,
 * approval and checkpoints before calling in here — and the EXISTING
 * `ExecutionRuntimePort`, which reaches the real sandboxed Rust worker.
 *
 * It adds exactly three things and reuses everything else:
 *
 *   1. Workspace binding (§12). Resolve the AgentRun's OWN CodingWorkspace and
 *      verify it belongs to this run. An agent cannot name a workspace; there
 *      is no input field for one, and the lookup key is the runId the
 *      ToolExecutionRuntime supplied from the reloaded AgentRun — not anything
 *      the agent said.
 *   2. ProcessSpec generation, delegated wholly to the tool definition.
 *   3. Typed result/failure mapping (§20), including the two behaviours that
 *      must be decided HERE rather than inherited silently from the execution
 *      layer: lost-response replay (§30) and unknown-outcome refusal (§31).
 *
 * It does NOT contain a permission check, an approval gate, an idempotency
 * store, or a retry loop. Every one of those already exists, and a second
 * implementation of any of them would be a second thing to get wrong.
 * ------------------------------------------------------------------------- */

/** Resolves the ONE workspace an AgentRun owns.
 *
 *  The unique constraint on `coding_workspaces.agent_run_id` (Slice 14 §8) is
 *  what makes this a lookup rather than a choice: there is exactly one row, or
 *  none. That is the whole of the workspace-binding security argument — an
 *  agent cannot target another agent's workspace because the query is keyed by
 *  its own run, and there is no code path that accepts a workspace id from
 *  input. */
export interface CodingWorkspacePort {
  /** Null when this run has no workspace. Never another run's. */
  loadWorkspaceForRun(agentRunId: string): Promise<CodingWorkspace | null>;
}

export interface DeveloperToolRuntimeDeps {
  execution: ExecutionRuntimePort;
  workspaces: CodingWorkspacePort;
  config: RepositoryToolConfigPort;
  audit: AuditPort;
  /** Persists the full bounded output as reviewable evidence and returns its
   *  reference (§19/§49). Optional: without one, a result carries no artifact
   *  reference and says so by carrying an empty list — it never invents one. */
  storeEvidence?: (input: {
    toolExecutionId: string;
    toolId: DeveloperToolId;
    stdout: string;
    stderr: string;
  }) => Promise<string>;
}

/** A failure the adapter reports upward. `ToolExecutionRuntime` turns a
 *  `status: "failed"` into a FAILED ToolExecution with its own
 *  `TOOL_EXECUTION_FAILED` code; the DEVELOPER-TOOL code — the one an agent
 *  actually reasons with — travels in the error payload, where it survives
 *  into the persisted result rather than being flattened into prose. */
function failure(
  code: DeveloperToolFailureCode,
  message: string,
  result?: DeveloperToolResult,
): RuntimeToolResult {
  return {
    status: "failed",
    error: { code, message },
    output: result as unknown as Json,
    artifacts: result?.artifacts ?? [],
  };
}

/** The logical attempt counter for one ToolExecution.
 *
 *  `deriveExecutionId({jobId, logicalAttempt})` (Slice 11) is reused verbatim:
 *  the ToolExecution's own id is the stable logical job identity, so every
 *  TRANSPORT retry of one tool call reuses one executionId and replays rather
 *  than re-running, while a NEW ToolExecution — which is what an agent issues
 *  after replanning — has a different id and is a genuinely new attempt.
 *
 *  This is why there is no retry loop in this file. The distinction between
 *  "the network ate my response" and "I want to run the tests again" is carried
 *  by the identity, not by a counter someone has to remember to bump. */
const FIRST_LOGICAL_ATTEMPT = 1;

export function developerToolExecutionId(toolExecutionId: string): string {
  return deriveExecutionId({ jobId: toolExecutionId, logicalAttempt: FIRST_LOGICAL_ATTEMPT });
}

/** Builds the adapter for ONE developer tool. */
export function createDeveloperToolAdapter(
  toolId: DeveloperToolId,
  deps: DeveloperToolRuntimeDeps,
): RuntimeToolAdapter {
  const definition = DEVELOPER_TOOLS[toolId];

  return {
    async execute(context: RuntimeToolContext, rawInput: Record<string, Json>): Promise<RuntimeToolResult> {
      // Re-validate against the tool's own schema even though
      // ToolExecutionRuntime already ran it. The adapter is a boundary in its
      // own right, and a boundary that trusts its caller to have validated is
      // one refactor away from not being validated at all. `.strict()` means a
      // smuggled `program`/`cwd`/`env` is refused here too.
      const parsed = definition.input.safeParse(rawInput);
      if (!parsed.success) {
        return failure("TOOL_NOT_CONFIGURED", `Invalid ${toolId} input: ${parsed.error.issues[0]?.message ?? "rejected"}`);
      }
      const input = parsed.data as DeveloperToolInput;

      // --- workspace binding (§12) -------------------------------------
      // Keyed by the RUN, never by anything in `rawInput`. There is no
      // workspace field in any schema above, so there is nothing to key by
      // even if this wanted to.
      const workspace = await deps.workspaces.loadWorkspaceForRun(context.runId);
      if (!workspace) {
        return failure(
          "WORKSPACE_NOT_RUNNABLE",
          `AgentRun ${context.runId} owns no CodingWorkspace; developer tools run only inside an isolated worktree.`,
        );
      }
      // Defence in depth against a port bug: the row must belong to this run.
      // A mismatch means the lookup returned someone else's workspace, which
      // must never execute.
      if (workspace.agentRunId !== context.runId) {
        return failure(
          "WORKSPACE_NOT_RUNNABLE",
          "Workspace/run ownership mismatch; refusing to execute.",
        );
      }

      // --- ProcessSpec generation (§5) ---------------------------------
      const command = await deps.config.loadCommand(workspace.repositoryId, toolId);
      const resolution = definition.resolveProcessSpec(workspace, command, input);
      if (!resolution.ok) {
        // Nothing has been spawned and no sandbox has been created. The
        // refusal happened strictly before execution, which is what the
        // no-process-spawn tests assert via a side channel.
        return failure(resolution.refusal.code, resolution.refusal.message);
      }
      const spec: DeveloperToolProcessSpec = resolution.spec;

      await deps.audit.audit(
        context.agentId,
        "tool.developer.dispatched",
        "coding_workspace",
        workspace.id,
        JSON.stringify(
          developerToolAuditMetadata({
            toolId,
            workspaceId: workspace.id,
            sandboxProfile: spec.sandboxProfile,
          }),
        ),
      );

      const { executionWorkspaceId, ...payload } = spec;
      // Fail CLOSED rather than falling back to the runId. A run issues many
      // tool calls, so keying on it would give two different `test.run`s the
      // same executionId — the second would replay the first's result and
      // report a stale verdict as current. That is worse than refusing.
      if (!context.toolExecutionId) {
        return failure(
          "RUNTIME_UNAVAILABLE",
          `${toolId} requires a ToolExecution identity for durable idempotency; refusing to execute without one.`,
        );
      }
      const executionId = developerToolExecutionId(context.toolExecutionId);

      const onEvent = context.onEvent;
      const outcome = await deps.execution.execute({
        executionId,
        kind: "process.exec",
        ...(onEvent ? { onOutput: liveEvents(context.toolExecutionId, onEvent) } : {}),
        workspaceId: executionWorkspaceId,
        payload: payload as unknown as Record<string, Json>,
        timeoutMs: spec.timeoutMs,
        metadata: {
          agentRunId: context.runId,
          toolExecutionId: context.toolExecutionId ?? undefined,
        },
      });

      // --- outcome mapping (§20/§21/§30/§31) ----------------------------
      //
      // TWO execution-layer outcomes carry a real MEASUREMENT of a process
      // that genuinely ran, and both must be mapped the same way:
      //
      //   - `SUCCEEDED`            — the process exited 0.
      //   - `PROCESS_EXIT_NONZERO` — the process exited non-zero. Still a
      //     FAILED execution (Slice 13's rule is untouched: a non-zero exit is
      //     never a success), but the measured output rides alongside the
      //     error so a red suite is reported as TEST_FAILED with its evidence,
      //     not as an infrastructure refusal.
      //
      // Every OTHER failure means nothing ran, or that what happened is
      // unknown, and none of those may ever produce a tool verdict.
      // A signalled process (INTERNAL + `PROCESS_SIGNALLED`) also RAN and was
      // MEASURED — the kernel killed it, typically the sandbox's own pids.max
      // or OOM enforcement. Whatever it wrote before dying is real evidence and
      // is frequently the ONLY evidence, so it takes the measured path too and
      // `classifyProcessOutcome` decides what the signal means.
      const signalled = outcome.error?.code === "INTERNAL" && outcome.error.message.includes("PROCESS_SIGNALLED") && outcome.output !== undefined;
      const measured = outcome.status === "SUCCEEDED" || outcome.error?.code === "PROCESS_EXIT_NONZERO" || signalled || (outcome.status === "TIMED_OUT" && outcome.output !== undefined);
      if (measured) {
        // `disposition` (Slice 10/11) distinguishes a fresh run from a durable
        // REPLAY of an already-recorded result. Both are legitimate; the
        // replay is precisely what makes a lost response safe (§30), and it
        // reaches here indistinguishable in content — as it must, since a
        // replayed result IS the original result.
        const output = outcome.output as unknown as ProcessExecOutput | undefined;
        if (!output) {
          // A measured outcome with no measurement is a contract violation, not
          // a tool verdict. Refusing is the only honest answer — inventing an
          // exit code here is exactly the fabrication this project forbids.
          return failure(
            "RUNTIME_UNAVAILABLE",
            `${toolId} reported a measured outcome without a measurement; refusing to guess a verdict.`,
          );
        }

        let artifacts: string[] = [];
        if (deps.storeEvidence) {
          const ref = await deps.storeEvidence({
            toolExecutionId: context.toolExecutionId,
            toolId,
            stdout: output.stdout,
            stderr: output.stderr,
          });
          artifacts = [ref];
        }

        const result = buildDeveloperToolResult({
          definition,
          workspaceId: workspace.id,
          sandboxProfile: spec.sandboxProfile,
          output,
          artifacts,
        });

        if (result.success) {
          // `disposition` is present only on adapters that implement the
          // durable-record contract (`DispositionedResult`). Read it
          // defensively rather than widening the port's type: an adapter that
          // does not report one is not lying about a replay, it simply has
          // nothing to report, and `replayed` is omitted rather than
          // fabricated as `false`.
          const disposition = (outcome as { disposition?: string }).disposition;
          return {
            status: "succeeded",
            output: result as unknown as Json,
            artifacts: result.artifacts,
            evidence: disposition === undefined ? {} : { replayed: disposition === "REPLAYED" },
          };
        }
        // A red suite. Terminal for this ToolExecution, and deliberately NOT a
        // failure of the AgentRun (§23) — `ToolExecutionRuntime` has never
        // failed a run because a tool failed, and this slice does not change
        // that. The agent receives the evidence and may replan.
        return failure(result.failureCode ?? definition.nonZeroExitFailureCode, outcome.status === "TIMED_OUT" ? `${toolId}: ${outcome.error?.message ?? "it took too long"}` : summarize(result), result);
      }

      if (outcome.status === "TIMED_OUT") {
        return failure("TIMEOUT", `${toolId} exceeded its ${spec.timeoutMs}ms budget; the process tree was terminated.`);
      }
      if (outcome.status === "CANCELLED") {
        // Surfaced as a typed failure here; `ToolExecutionRuntime`'s own
        // checkpoint machinery (Slice 3) owns the CANCELLED ToolExecution
        // state, and this slice does not redesign that cooperative model.
        return failure("TIMEOUT", `${toolId} was cancelled; the process tree was terminated.`);
      }

      // FAILED: an execution-layer error, never a tool verdict.
      const code = outcome.error?.code;
      if (code === "EXECUTION_OUTCOME_UNKNOWN") {
        // §31, and the most important decision in this file.
        //
        // A `build.run` really started, really had an effect, and the worker
        // really died before committing its terminal record. The execution
        // layer correctly refuses to re-run a NON_IDEMPOTENT capability and
        // says so. What matters HERE is that this layer does not quietly undo
        // that by trying again: it returns a terminal, explicitly
        // non-retryable failure (`isRetryableByNewAttempt` is false for this
        // code), and the agent must escalate rather than re-run. Inheriting
        // the lower layer's refusal silently — and then retrying anyway one
        // level up — is exactly the bug this is written to prevent, and a test
        // asserts no second process is spawned.
        return failure(
          "EXECUTION_OUTCOME_UNKNOWN",
          `${toolId} started but its outcome cannot be determined; it will NOT be re-run automatically. Inspect the workspace.`,
        );
      }
      if (code === "PROCESS_EXIT_NONZERO") {
        // Unreachable: handled by the measured branch above. Kept as an
        // explicit, typed refusal rather than letting it fall through to
        // SANDBOX_DENIED, which would silently mislabel a red suite as an
        // infrastructure denial if the branch above ever changed.
        return failure(
          "RUNTIME_UNAVAILABLE",
          `${toolId} exited non-zero but its measurement did not reach the tool layer.`,
        );
      }
      if (code === "MEMORY_LIMIT_EXCEEDED" || code === "PROCESS_LIMIT_EXCEEDED") {
        // The process REALLY RAN and the KERNEL stopped it. These are neither
        // tool verdicts (the code may be perfectly correct — the workload is
        // simply too big) nor infrastructure denials (the sandbox worked
        // exactly as designed; that is why the host is still healthy). They get
        // their own codes so an agent can narrow a selector or fix a leak
        // instead of "fixing" a test that never failed.
        return failure(
          code,
          `${toolId} exceeded the ${spec.sandboxProfile} profile's ${code === "MEMORY_LIMIT_EXCEEDED" ? "memory" : "process"} limit and was terminated by the kernel.`,
        );
      }
      if (code === "DISK_LIMIT_EXCEEDED") return failure(code, `${toolId}: ${outcome.error?.message ?? "too much was written to the disk"}`);
      if (code === "INVALID_INPUT" || code === "INVALID_PATH" || code === "WORKSPACE_NOT_FOUND") {
        // A policy refusal at the Rust boundary (a program not on the
        // allowlist, a cwd outside the root, an unknown sandbox profile). The
        // child NEVER started — the sandbox and the policy both fail closed.
        return failure("SANDBOX_DENIED", `${toolId} was refused before execution: ${outcome.error?.message ?? code}`);
      }
      if (code === "PROVIDER_UNAVAILABLE" || code === "EXECUTION_STORE_UNAVAILABLE" || code === "RESOURCE_BUSY") {
        return failure("RUNTIME_UNAVAILABLE", `${toolId} could not be executed: ${outcome.error?.message ?? code}`);
      }
      // Everything else, including a sandbox that could not be established.
      // Fail-closed means the child never ran, so this is never a tool verdict.
      return failure("SANDBOX_DENIED", `${toolId} could not be executed safely: ${outcome.error?.message ?? code ?? "unknown"}`);
    },

    async cancel(executionId: string): Promise<void> {
      // Real cancellation, reaching the real supervisor: the Rust side
      // terminates the whole process GROUP (setsid + killpg, Slice 13), so a
      // test that forked children leaves none behind.
      //
      // `cancel` is optional on the port. A runtime that cannot cancel must
      // say so loudly — silently resolving would tell a caller the process
      // tree is gone when it is still running, which is the one lie that makes
      // cancellation worse than not offering it.
      if (!deps.execution.cancel) {
        throw new Error(`The configured execution runtime cannot cancel ${toolId}; the process may still be running.`);
      }
      await deps.execution.cancel(developerToolExecutionId(executionId));
    },
  };
}

/** Turns raw chunks into redacted events for the caller of the tool. */
function liveEvents(toolExecutionId: string, onEvent: (event: ToolEvent) => void): (chunk: ExecutionOutputChunk) => void {
  const analyzer = new OutputAnalyzer();
  const send = (event: Omit<ToolEvent, "toolExecutionId">) => {
    try {
      onEvent({ ...event, toolExecutionId } as ToolEvent);
    } catch {
      // A listener's bug must not fail the tool it listens to.
    }
  };
  return (chunk) => {
    if (chunk.droppedBytes) send({ type: "dropped", bytes: chunk.droppedBytes });
    for (const event of analyzer.push(chunk.stream, chunk.data)) {
      if (event.type === "line") send({ ...event, text: String(redactForLog(event.text)) });
      else if (event.type === "tests") send({ ...event });
      else send({ type: "diagnostic", diagnostic: { ...event.diagnostic, message: String(redactForLog(event.diagnostic.message)) } });
    }
  };
}

/** A one-line, operator-readable summary of a failed run. Never the full
 *  output — that is what the artifact reference is for. */
function summarize(result: DeveloperToolResult): string {
  const exit = result.exitCode === null ? "signalled" : `exit ${result.exitCode}`;
  return `${result.toolId} failed (${exit}) after ${result.durationMs}ms under ${result.sandboxProfile}.`;
}

/** The registry the composition root installs (§53).
 *
 *  Binds adapters for EXACTLY the three developer tool ids. `process.exec` is
 *  not among them and cannot be added by configuration — `isDeveloperToolId`
 *  is the only gate, and it is a closed union. An agent requesting
 *  `process.exec` is refused twice over: by the permission gateway's role check
 *  (it is on no role's tool list), and by this registry returning null. */
export function createDeveloperToolRegistry(deps: DeveloperToolRuntimeDeps): ToolRegistryPort {
  const adapters = new Map<string, RuntimeToolAdapter>();
  return {
    getAdapter(toolId: string): RuntimeToolAdapter | null {
      if (!isDeveloperToolId(toolId)) return null;
      let adapter = adapters.get(toolId);
      if (!adapter) {
        adapter = createDeveloperToolAdapter(toolId, deps);
        adapters.set(toolId, adapter);
      }
      return adapter;
    },
  };
}
