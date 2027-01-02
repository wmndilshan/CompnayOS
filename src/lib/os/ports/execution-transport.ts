import {
  classifyTransportOutcome,
  computeTransportBackoffMs,
  DEFAULT_TRANSPORT_RETRY_POLICY,
  formatTransportAudit,
  isTransportRetryable,
  parseExecutionId,
} from "../application/execution-attempt.ts";
import type {
  ExecutionTransportEvent,
  ExecutionTransportRetryPolicy,
  ReconciledResult,
  TransportOutcomeClass,
} from "../application/execution-attempt.ts";
import type { DispositionedResult } from "../infrastructure/execution-record.ts";
import type { ExecutionRequest, ExecutionRuntimePort, TerminalInput } from "./execution-runtime.ts";

/* ---------------------------------------------------------------------------
 * Transport reconciliation (Phase D Slice 11 §11/§12/§13/§19/§24/§46).
 *
 * One bounded loop that re-sends the SAME ExecutionRequest — same executionId,
 * same payload, same fingerprint — when and only when a TransportAttempt failed
 * without establishing an answer.
 *
 * ## Why re-sending `execute()` and not a new `getExecution()` verb (§11)
 *
 * The spec offers both and asks for a real decision. This is re-send, for three
 * reasons that are properties of the code as it actually stands:
 *
 *  1. Slice 10 ALREADY implements exactly this. A duplicate `execute()` with a
 *     terminal record present returns `disposition: REPLAYED` carrying the
 *     original output, error and measured duration. A `getExecution()` would be
 *     a second path to the same answer, and two paths must then be kept
 *     agreeing forever.
 *  2. Re-send is strictly more capable. If the reconnect happens BEFORE the
 *     runtime ever claimed the id (the §30 unreachable-before-delivery case),
 *     re-send executes the work; `getExecution()` would answer "no record" and
 *     the caller would have to fall back to `execute()` anyway.
 *  3. `getExecution()` would need its own protocol version bump, its own Rust
 *     RPC, and its own idempotency-class reasoning. §59 says not to bump the
 *     protocol without an incompatible contract change. There is none here.
 *
 * The one property that makes re-send safe is Rust-side and was built in Slice
 * 10: `service.rs` detaches execution onto its own tokio task, so a dropped
 * client connection can never abandon a claimed execution in a permanently
 * STARTED state. Without that, re-send would wedge. With it, re-send is the
 * whole recovery mechanism.
 *
 * ## What this layer is NOT allowed to decide (§24)
 *
 * It never creates a logical attempt, never touches a job lease, never
 * dead-letters anything. It answers exactly one question — "did I hear the
 * answer?" — and hands everything else up to JobWorker.
 * ------------------------------------------------------------------------- */

/** Emitted for abnormal/recovery paths only (§28). A first-try success emits
 *  nothing at all — audit is for what deserves attention. */
export type TransportAuditSink = (event: ExecutionTransportEvent, summary: string) => void | Promise<void>;

export interface ReconcilingExecutionOptions {
  policy?: ExecutionTransportRetryPolicy;
  /** Injectable so tests do not spend real seconds sleeping (§15). The default
   *  is a real `setTimeout`, and production never passes this — the seam
   *  changes how long a test waits, never what the loop does. */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable jitter source, same convention as job-retry.ts (§15). */
  randomSource?: () => number;
  audit?: TransportAuditSink;
  /** Cooperative cancellation (§46). Checked before each retry and before each
   *  backoff sleep. When it flips true mid-loop the loop STOPS and issues a
   *  real `cancel(executionId)` against the underlying port — a reconciliation
   *  loop must never resurrect work the control plane has cancelled. */
  isCancelled?: () => boolean;
}

const realSleep = (ms: number): Promise<void> => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

/** Wraps any ExecutionRuntimePort with bounded same-id transport
 *  reconciliation. It is a port itself, so it composes: JobWorker's handler
 *  holds an `ExecutionRuntimePort` and cannot tell whether it is wrapped —
 *  which is what keeps §23 parity honest rather than adapter-specific. */
export class ReconcilingExecutionRuntime implements ExecutionRuntimePort {
  readonly id: string;
  private readonly inner: ExecutionRuntimePort;
  private readonly policy: ExecutionTransportRetryPolicy;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly randomSource: () => number;
  private readonly audit: TransportAuditSink | undefined;
  private readonly isCancelled: () => boolean;

  constructor(inner: ExecutionRuntimePort, options: ReconcilingExecutionOptions = {}) {
    this.inner = inner;
    this.id = inner.id;
    this.policy = options.policy ?? DEFAULT_TRANSPORT_RETRY_POLICY;
    this.sleep = options.sleep ?? realSleep;
    this.randomSource = options.randomSource ?? Math.random;
    this.audit = options.audit;
    this.isCancelled = options.isCancelled ?? (() => false);
  }

  async health(): ReturnType<NonNullable<ExecutionRuntimePort["health"]>> {
    if (!this.inner.health) throw new Error(`Runtime ${this.inner.id} does not implement health().`);
    return this.inner.health();
  }

  async cancel(executionId: string): Promise<void> {
    await this.inner.cancel?.(executionId);
  }

  async input(executionId: string, input: TerminalInput): Promise<boolean> {
    if (!this.inner.input) throw new Error("Terminals need the Rust worker (EXECUTION_RUNTIME=rust-grpc).");
    return this.inner.input(executionId, input);
  }

  async watch(...args: Parameters<NonNullable<ExecutionRuntimePort["watch"]>>): Promise<void> {
    await this.inner.watch?.(...args);
  }

  /** Releases the wrapped runtime's resources, if it holds any. The gRPC
   *  adapter owns a live socket and must be closed by short-lived callers
   *  (tests, one-shot scripts); wrapping it must not hide that, or a wrapped
   *  adapter would leak a channel where an unwrapped one did not. */
  close(): void {
    (this.inner as { close?: () => void }).close?.();
  }

  /** A view of this runtime whose reconciliation loop is governed by ONE
   *  caller's cancellation signal (§46). JobWorker already owns exactly such a
   *  signal — `JobExecutionContext.isCancelled`, which it flips the moment a
   *  lease renewal fails — so a handler binds it here rather than the runtime
   *  guessing at which job a request belongs to. The underlying adapter,
   *  policy, sleeper and audit sink are shared; only the predicate differs. */
  withCancellation(isCancelled: () => boolean): ReconcilingExecutionRuntime {
    return new ReconcilingExecutionRuntime(this.inner, {
      policy: this.policy,
      sleep: this.sleep,
      randomSource: this.randomSource,
      audit: this.audit,
      isCancelled,
    });
  }

  async execute(request: ExecutionRequest): Promise<ReconciledResult> {
    const identity = parseExecutionId(request.executionId);
    const jobId = identity?.jobId ?? request.metadata?.backgroundJobId ?? null;
    const logicalAttempt = identity?.logicalAttempt ?? null;

    let transportAttempt = 0;
    let last: DispositionedResult | null = null;
    let outcome: TransportOutcomeClass = "TRANSPORT_UNAVAILABLE";

    while (transportAttempt < this.policy.maxAttempts) {
      transportAttempt++;

      // §46: a cancellation that arrived while we were backing off means the
      // control plane no longer wants this work. Do not send again.
      if (transportAttempt > 1 && this.isCancelled()) {
        await this.cancelInFlight(request.executionId);
        return this.finish(request, last, "TRANSPORT_UNAVAILABLE", transportAttempt - 1, true);
      }

      // The SAME request object every time. No new executionId, no regenerated
      // payload — the fingerprint must match byte for byte or Slice 10 would
      // read the retry as EXECUTION_ID_CONFLICT instead of a replay.
      last = (await this.inner.execute(request)) as DispositionedResult;
      outcome = classifyTransportOutcome(last);

      if (!isTransportRetryable(outcome)) break;
      if (transportAttempt >= this.policy.maxAttempts) break;

      // §46 again, at the other edge: cancelled between the failed send and
      // the decision to send again.
      if (this.isCancelled()) {
        await this.cancelInFlight(request.executionId);
        return this.finish(request, last, outcome, transportAttempt, true);
      }

      await this.emit("execution.transport.retry", { executionId: request.executionId, jobId, logicalAttempt, transportAttempt, reason: outcome });
      await this.sleep(computeTransportBackoffMs(transportAttempt, this.policy, this.randomSource));
    }

    const exhausted = isTransportRetryable(outcome);
    if (transportAttempt > 1 && !exhausted) {
      await this.emit("execution.transport.recovered", { executionId: request.executionId, jobId, logicalAttempt, transportAttempt, reason: outcome });
    }
    if (exhausted) {
      await this.emit("execution.transport.exhausted", { executionId: request.executionId, jobId, logicalAttempt, transportAttempt, reason: outcome });
    }
    if (outcome === "EXECUTION_OUTCOME_UNKNOWN") {
      await this.emit("execution.outcome.unknown", { executionId: request.executionId, jobId, logicalAttempt, transportAttempt, reason: outcome });
    }

    return this.finish(request, last, outcome, transportAttempt, false);
  }

  /** Best-effort real cancellation against the underlying runtime. It is
   *  best-effort because the runtime may be the very thing that is
   *  unreachable — but it is a genuine `Cancel` RPC when it can be made, never
   *  a flag that pretends one happened. */
  private async cancelInFlight(executionId: string): Promise<void> {
    await this.inner.cancel?.(executionId).catch(() => undefined);
  }

  private finish(
    request: ExecutionRequest,
    last: DispositionedResult | null,
    outcome: TransportOutcomeClass,
    transportAttempts: number,
    cancelledByControlPlane: boolean,
  ): ReconciledResult {
    const base: DispositionedResult = cancelledByControlPlane
      ? {
          executionId: request.executionId,
          status: "CANCELLED",
          error: { code: "CANCELLED", message: `Transport reconciliation for ${request.executionId} stopped: the control plane cancelled this work.` },
          metrics: { durationMs: last?.metrics?.durationMs ?? 0 },
          disposition: "REFUSED",
        }
      : (last ?? {
          executionId: request.executionId,
          status: "FAILED",
          error: { code: "PROVIDER_UNAVAILABLE", message: `No transport attempt was made for ${request.executionId}.` },
          metrics: { durationMs: 0 },
          disposition: "UNKNOWN_OUTCOME",
        });

    const effective: TransportOutcomeClass = cancelledByControlPlane ? "TERMINAL_EXECUTION_FAILURE" : outcome;
    return {
      ...base,
      transport: {
        transportAttempts: Math.max(1, transportAttempts),
        outcome: effective,
        recovered: !cancelledByControlPlane && transportAttempts > 1 && !isTransportRetryable(outcome),
        exhausted: !cancelledByControlPlane && isTransportRetryable(outcome),
      },
    };
  }

  private async emit(event: ExecutionTransportEvent, fields: Parameters<typeof formatTransportAudit>[0]): Promise<void> {
    if (!this.audit) return;
    await this.audit(event, formatTransportAudit(fields));
  }
}
