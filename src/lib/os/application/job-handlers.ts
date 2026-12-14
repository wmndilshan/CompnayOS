import { executionFailureCategory } from "../ports/execution-runtime.ts";
import { classifyTransportOutcome, deriveExecutionId, hasTransportTrace, jobOutcomeForTransport } from "./execution-attempt.ts";
import { CAPABILITY_IDEMPOTENCY } from "../infrastructure/execution-record.ts";
import { ReconcilingExecutionRuntime } from "../ports/execution-transport.ts";
import type { ExecutionRuntimePort } from "../ports/execution-runtime.ts";
import type { HealthRuntime } from "./health-runtime.ts";
import type { RuntimeSupervisor } from "./runtime-supervisor.ts";
import type { ApprovalRuntime } from "./approval-runtime.ts";
import type { AgentRun, BackgroundJobHandler, EnqueueJobInput, JobExecutionOutcome } from "../domain/runtime-types.ts";

/** Real job handlers (Phase D Slice 8 §19/§20/§22) — the first background
 *  consumers of Slice 7's Watchdog/RuntimeSupervisor (which had no scheduler
 *  before this slice) and Slice 6's lazy ApprovalRuntime.expireIfPastDue
 *  (which had no sweep before this slice). Neither existing module is
 *  rewritten — these handlers call straight into them, unmodified. */

const SWEEP_BATCH_SIZE = 100;

/** agent.health.sweep — finds a bounded page of active AgentRuns, re-assesses
 *  each (Slice 7's HealthRuntime.assess, unmodified), and hands any non-
 *  HEALTHY/exempt assessment to RuntimeSupervisor.handle() (also unmodified).
 *  If more rows remain past this page, enqueues another sweep page rather
 *  than scanning further in the same job (§21: bounded work per job). */
export function createHealthSweepHandler(deps: {
  listActiveAgentRuns: (limit: number, afterId: string | null) => Promise<{ id: string }[]>;
  loadAgentRun: (id: string) => Promise<AgentRun | null>;
  healthRuntime: HealthRuntime;
  supervisor: RuntimeSupervisor;
  enqueue: (input: EnqueueJobInput) => Promise<unknown>;
}): BackgroundJobHandler<{ afterId?: string | null }> {
  return {
    type: "agent.health.sweep",
    timeoutMs: 30_000,
    validate(payload) {
      return { ok: true, value: { afterId: (payload.afterId as string | null | undefined) ?? null } };
    },
    async execute(_context, payload): Promise<JobExecutionOutcome> {
      const rows = await deps.listActiveAgentRuns(SWEEP_BATCH_SIZE, payload.afterId ?? null);
      let evaluated = 0;
      let actioned = 0;
      let lastId: string | null = payload.afterId ?? null;

      for (const row of rows) {
        lastId = row.id;
        const run = await deps.loadAgentRun(row.id);
        if (!run) continue;
        evaluated++;
        // HealthRuntime.assess re-derives status from the current snapshot —
        // exempt states (WAITING_FOR_APPROVAL/BLOCKED/PAUSED, §81/§82) and
        // terminal runs always come back HEALTHY/exempt from the pure
        // Watchdog itself; RuntimeSupervisor.handle() re-checks the run's
        // live state again before acting regardless (defense in depth,
        // unchanged from Slice 7).
        const assessment = await deps.healthRuntime.assess(run);
        if (assessment.status === "HEALTHY" || assessment.status === "DEGRADED") continue;
        await deps.supervisor.handle(assessment, "system");
        actioned++;
      }

      if (rows.length === SWEEP_BATCH_SIZE) {
        // More rows likely remain — enqueue the next page rather than
        // looping further in this job execution (§21).
        await deps.enqueue({ type: "agent.health.sweep", payload: { afterId: lastId }, priority: "LOW", idempotencyKey: `agent.health.sweep:page:${lastId}` });
      }

      return { status: "succeeded", result: { evaluated, actioned } };
    },
  };
}

/** approval.expiry.sweep — finds pending approvals past their expiresAt and
 *  expires each through the existing, unmodified
 *  ApprovalRuntime.expireIfPastDue (Slice 6, deliberately left as a lazy
 *  per-id check — this handler is the sweep that was missing around it). */
export function createApprovalExpirySweepHandler(deps: {
  listExpiredPendingApprovals: (limit: number) => Promise<{ id: string }[]>;
  approvalRuntime: ApprovalRuntime;
}): BackgroundJobHandler<Record<string, never>> {
  return {
    type: "approval.expiry.sweep",
    timeoutMs: 15_000,
    async execute(): Promise<JobExecutionOutcome> {
      const expired = await deps.listExpiredPendingApprovals(SWEEP_BATCH_SIZE);
      let count = 0;
      for (const row of expired) {
        const result = await deps.approvalRuntime.expireIfPastDue(row.id);
        if (result?.status === "EXPIRED") count++;
      }
      return { status: "succeeded", result: { expired: count } };
    },
  };
}

/** workspace.hash — the first background job routed through
 *  ExecutionRuntimePort (Phase D Slice 9 §20/§58). The boundary this proves:
 *
 *      BackgroundJob -> JobWorker -> handler -> ExecutionRuntimePort -> Rust
 *
 *  Note what this handler deliberately does NOT do. It does not claim, lease,
 *  renew, retry, or dead-letter anything — JobWorker still owns every bit of
 *  that (§20/§34), unchanged by this slice. The handler's whole job is to
 *  translate one execution outcome into the JobExecutionOutcome vocabulary
 *  JobWorker already understands, using the EXISTING failure taxonomy (§33).
 *  Swap `runtime` between the local and gRPC adapter and this code does not
 *  change at all — which is the point of the port. */
export function createWorkspaceHashHandler(deps: {
  runtime: ExecutionRuntimePort;
}): BackgroundJobHandler<{ workspaceId: string; paths: string[] }> {
  return {
    type: "workspace.hash",
    timeoutMs: 60_000,
    validate(payload) {
      const workspaceId = payload.workspaceId;
      const paths = payload.paths;
      if (typeof workspaceId !== "string" || workspaceId.length === 0) {
        return { ok: false, message: "workspace.hash requires a non-empty string workspaceId." };
      }
      if (!Array.isArray(paths) || paths.length === 0 || paths.some((p) => typeof p !== "string")) {
        return { ok: false, message: "workspace.hash requires a non-empty array of string paths." };
      }
      return { ok: true, value: { workspaceId, paths: paths as string[] } };
    },
    async execute(context, payload): Promise<JobExecutionOutcome> {
      // ONE authoritative derivation (Slice 11 §6). `context.attempt` IS the
      // logical attempt: store.ts's claimNextJob is the single place it moves,
      // and it moves once per claim. Note what is NOT an input — workerId,
      // process id, or any random value — so a lease-expiry reclaim by a
      // different worker derives the SAME id for the SAME logical attempt
      // (§37/§38) and therefore replays rather than re-executes.
      const executionId = deriveExecutionId({ jobId: context.jobId, logicalAttempt: context.attempt });

      // §46: bind THIS job's cancellation signal to the reconciliation loop,
      // so a cancel (or a lost lease, which JobWorker surfaces through the
      // same predicate) stops the retry cycle and issues a real
      // ExecutionRuntimePort.cancel — rather than a stale loop carrying on and
      // resurrecting work the control plane has already given up on. An
      // unwrapped port has no loop to govern, so it is used as-is.
      const runtime = deps.runtime instanceof ReconcilingExecutionRuntime ? deps.runtime.withCancellation(context.isCancelled) : deps.runtime;

      const result = await runtime.execute({
        executionId,
        kind: "hash.files",
        workspaceId: payload.workspaceId,
        payload: { paths: payload.paths },
        timeoutMs: 45_000,
        metadata: { backgroundJobId: context.jobId },
      });

      // How many network tries this took, when the runtime is wrapped in a
      // ReconcilingExecutionRuntime. An unwrapped port reports one attempt,
      // which is the truth for it (§26/§23).
      const transportAttempts = hasTransportTrace(result) ? result.transport.transportAttempts : 1;

      if (result.status === "SUCCEEDED") {
        return {
          status: "succeeded",
          result: { ...(result.output ?? {}), runtime: deps.runtime.id, durationMs: result.metrics?.durationMs ?? 0, logicalAttempt: context.attempt, transportAttempts },
        };
      }

      // Slice 11's central decision (§18/§19/§20/§21). The transport class
      // says whether the runtime actually ANSWERED; the capability class says
      // what an unanswered effect is allowed to do next. Neither is a new
      // taxonomy — the outcome still lands in the existing
      // JobFailureCategory vocabulary JobWorker already understands.
      const code = result.error?.code ?? "INTERNAL";
      const outcome = classifyTransportOutcome(result);
      const decision = jobOutcomeForTransport(outcome, code, executionFailureCategory(code), CAPABILITY_IDEMPOTENCY["hash.files"]);

      return {
        status: "failed",
        category: decision.category,
        code,
        // `forceTerminal` is carried to JobWorker as a typed category
        // (INVALID_INPUT is already never retried by job-retry.ts) rather than
        // as a new flag on JobExecutionOutcome — the existing retryability
        // table stays the single authority on what gets retried (§8).
        message: `${result.error?.message ?? `Execution ended ${result.status}.`} [transport=${decision.reason} attempts=${transportAttempts}${decision.forceTerminal ? " terminal=forced" : ""}]`,
      };
    },
  };
}

/** Builds a stable, idempotent schedule key for a recurring sweep tick — one
 *  key per job type per minute is enough granularity for health/approval
 *  sweeps (§48) without needing a cron expression parser (§46: availableAt
 *  is enough; do not build a cron parser unless needed). */
export function scheduleKeyForTick(jobType: string, now: Date = new Date()): string {
  const bucket = new Date(Math.floor(now.getTime() / 60_000) * 60_000).toISOString();
  return `${jobType}:${bucket}`;
}
