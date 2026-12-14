import type { BackgroundJob, EnqueueJobInput, JobQueuePort } from "../domain/runtime-types.ts";

/** JobQueue: the enqueue-side API. Deliberately thin — almost every method
 *  delegates straight to JobQueuePort, whose real adapter (runtime/store.ts)
 *  owns the actual SQL. Kept as its own class (not just the raw port) so
 *  callers have one stable import and so idempotent-enqueue behavior
 *  (§26/§27/§76) lives in exactly one place rather than being re-implemented
 *  at every call site. */
export class JobQueue {
  private readonly store: JobQueuePort;

  constructor(store: JobQueuePort) {
    this.store = store;
  }

  /** Enqueues a job. If `idempotencyKey` is set and a job with that key
   *  already exists, returns the EXISTING job unchanged rather than creating
   *  a duplicate (§26/§27/§76) — "one logical job," not "one row per call." */
  async enqueue(input: EnqueueJobInput): Promise<BackgroundJob> {
    if (input.idempotencyKey) {
      const existing = await this.store.loadJobByIdempotencyKey(input.idempotencyKey);
      if (existing) return existing;
    }
    const job = await this.store.enqueue(input);
    await this.store.audit("system", "job.queued", "background_job", job.id, `${job.type} queued (priority ${job.priority}).`);
    return job;
  }

  async loadJob(id: string): Promise<BackgroundJob | null> {
    return this.store.loadJob(id);
  }

  async cancelJob(id: string, actor: string, reason?: string): Promise<BackgroundJob | null> {
    const cancelled = await this.store.cancelJob(id, actor, reason);
    if (cancelled) {
      await this.store.audit(actor, "job.cancelled", "background_job", id, reason ?? "Cancelled.");
    }
    return cancelled;
  }

  async listJobsByState(state: Parameters<JobQueuePort["listJobsByState"]>[0], limit = 100): Promise<BackgroundJob[]> {
    return this.store.listJobsByState(state, limit);
  }

  async countJobsByState(state: Parameters<JobQueuePort["countJobsByState"]>[0]): Promise<number> {
    return this.store.countJobsByState(state);
  }
}
