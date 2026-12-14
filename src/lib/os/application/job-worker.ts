import { redactForLog } from "../infrastructure/credentials.ts";
import { computeRetryDelayMs, isRetryableCategory, DEFAULT_BACKOFF_POLICY } from "./job-retry.ts";
import type { BackoffPolicy } from "./job-retry.ts";
import type { BackgroundJob, ClaimedJob, JobExecutionOutcome, JobHandlerRegistry, JobQueuePort } from "../domain/runtime-types.ts";

/** JobWorker: claim -> start -> heartbeat lease -> execute handler ->
 *  complete/retry/dead-letter (Phase D Slice 8 §31). Deliberately NOT
 *  RuntimeSupervisor — the Supervisor decides agent-run-level recovery
 *  actions; this executes arbitrary background job types (one of which,
 *  agent.health.sweep, happens to call the Supervisor). A worker is
 *  infrastructure: it never bypasses Permission/Authority/Skill/Approval —
 *  job handlers that touch the agent runtime call the same gated APIs any
 *  other caller would (§55). */

export interface JobWorkerOptions {
  leaseDurationMs: number;
  /** Renew the lease at this fraction of leaseDurationMs into the lease
   *  (e.g. 0.5 renews halfway through) — keeps a long-running handler owning
   *  its lease without renewing so often it floods the audit/DB (§42/§50). */
  renewIntervalMs: number;
  backoffPolicy: BackoffPolicy;
}

export const DEFAULT_JOB_WORKER_OPTIONS: JobWorkerOptions = {
  leaseDurationMs: 30_000,
  renewIntervalMs: 10_000,
  backoffPolicy: DEFAULT_BACKOFF_POLICY,
};

function isoNow(): string {
  return new Date().toISOString();
}

export type JobWorkerOutcome =
  | { outcome: "idle" }
  | { outcome: "succeeded"; job: BackgroundJob }
  | { outcome: "retry_scheduled"; job: BackgroundJob }
  | { outcome: "dead_lettered"; job: BackgroundJob }
  | { outcome: "cancelled"; job: BackgroundJob }
  | { outcome: "lease_lost"; jobId: string };

export class JobWorker {
  readonly workerId: string;
  private readonly store: JobQueuePort;
  private readonly registry: JobHandlerRegistry;
  private readonly options: JobWorkerOptions;

  constructor(workerId: string, store: JobQueuePort, registry: JobHandlerRegistry, options: JobWorkerOptions = DEFAULT_JOB_WORKER_OPTIONS) {
    this.workerId = workerId;
    this.store = store;
    this.registry = registry;
    this.options = options;
  }

  /** Claims and runs exactly one job, if one is eligible. Returns `idle` if
   *  nothing was claimable — callers loop this (or call it from a scheduled
   *  sweep) rather than this method looping internally, so a single call
   *  stays a bounded, testable unit (§21: bounded work, not infinite scan). */
  async runOnce(): Promise<JobWorkerOutcome> {
    const claimed = await this.store.claimNextJob(this.workerId, isoNow(), this.options.leaseDurationMs);
    if (!claimed) return { outcome: "idle" };

    await this.store.audit(this.workerId, "job.claimed", "background_job", claimed.job.id, `Claimed by ${this.workerId} (attempt ${claimed.job.attempt}).`);
    return this.execute(claimed);
  }

  private async execute(claimed: ClaimedJob): Promise<JobWorkerOutcome> {
    const { job, leaseToken } = claimed;
    const handler = this.registry.getHandler(job.type);
    if (!handler) {
      return this.fail(job.id, leaseToken, job.attempt, { status: "failed", category: "INVALID_INPUT", code: "HANDLER_NOT_FOUND", message: `No handler registered for job type ${job.type}.` }, false);
    }

    let payload = job.payload;
    if (handler.validate) {
      const result = handler.validate(job.payload);
      if (!result.ok) {
        // Invalid payload can never succeed on retry (§54) — dead-letter immediately.
        return this.fail(job.id, leaseToken, job.attempt, { status: "failed", category: "INVALID_INPUT", code: "INVALID_PAYLOAD", message: result.message }, true);
      }
      payload = result.value;
    }

    let cancelled = false;
    const context = { jobId: job.id, attempt: job.attempt, workerId: this.workerId, isCancelled: () => cancelled };

    // Lease heartbeat: renew periodically while the handler runs (§8/§42).
    // A distinct concept from AgentHealth's own heartbeat (Slice 7) — this
    // says "this worker still owns this job," not "this AgentRun is alive."
    const renewTimer = setInterval(() => {
      void this.store.renewLease(job.id, this.workerId, leaseToken, new Date(Date.now() + this.options.leaseDurationMs).toISOString()).then((ok) => {
        if (!ok) cancelled = true; // §43: lease lost mid-flight — stop trusting ownership; do not commit further effects.
      });
    }, this.options.renewIntervalMs);

    let outcome: JobExecutionOutcome;
    try {
      outcome = await Promise.race([
        handler.execute(context, payload),
        new Promise<JobExecutionOutcome>((resolve) =>
          setTimeout(() => resolve({ status: "failed", category: "TIMEOUT", code: "JOB_TIMEOUT", message: `${job.type} exceeded its ${handler.timeoutMs}ms timeout.` }), handler.timeoutMs),
        ),
      ]);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Job handler threw.";
      outcome = { status: "failed", category: "TRANSIENT", code: "HANDLER_THREW", message: String(redactForLog(message)) };
    } finally {
      clearInterval(renewTimer);
    }

    if (cancelled) {
      // Ownership was lost mid-execution (§37/§43) — never call
      // complete/fail with a token another worker has already superseded.
      return { outcome: "lease_lost", jobId: job.id };
    }

    if (outcome.status === "succeeded") {
      return this.succeed(job.id, leaseToken, outcome.result);
    }
    return this.fail(job.id, leaseToken, job.attempt, outcome, !isRetryableCategory(outcome.category));
  }

  private async succeed(jobId: string, leaseToken: number, result: Record<string, unknown> | undefined): Promise<JobWorkerOutcome> {
    const at = isoNow();
    const ok = await this.store.completeJob(jobId, this.workerId, leaseToken, result as never, at);
    if (!ok) return { outcome: "lease_lost", jobId };
    const job = await this.store.loadJob(jobId);
    await this.store.audit(this.workerId, "job.succeeded", "background_job", jobId, "Completed successfully.");
    return { outcome: "succeeded", job: job! };
  }

  /** `attempt` is the CURRENT attempt number — claimNextJob already
   *  incremented it before execute() ran (§41: every claim consumes one
   *  attempt, whether first-time or lease-expiry reclaim) — so dead-lettering
   *  is decided against `attempt` directly, not `attempt + 1`. */
  private async fail(jobId: string, leaseToken: number, attempt: number, outcome: Extract<JobExecutionOutcome, { status: "failed" }>, forceDeadLetter: boolean): Promise<JobWorkerOutcome> {
    const at = isoNow();
    const job = await this.store.loadJob(jobId);
    const maxAttempts = job?.maxAttempts ?? 5;
    const deadLetter = forceDeadLetter || attempt >= maxAttempts;

    const nextAvailableAt = deadLetter ? null : new Date(Date.now() + computeRetryDelayMs(attempt, outcome.retryAfterMs, this.options.backoffPolicy)).toISOString();
    const ok = await this.store.failJob(jobId, this.workerId, leaseToken, outcome, at, nextAvailableAt, deadLetter);
    if (!ok) return { outcome: "lease_lost", jobId };

    const reloaded = await this.store.loadJob(jobId);
    if (deadLetter) {
      await this.store.audit(this.workerId, "job.dead_lettered", "background_job", jobId, `${outcome.category}/${outcome.code}: ${outcome.message}`);
      return { outcome: "dead_lettered", job: reloaded! };
    }
    await this.store.audit(this.workerId, "job.retry_scheduled", "background_job", jobId, `${outcome.category}/${outcome.code}: ${outcome.message} — retrying at ${nextAvailableAt}.`);
    return { outcome: "retry_scheduled", job: reloaded! };
  }
}
