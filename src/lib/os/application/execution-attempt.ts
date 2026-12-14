import { safeToRerunAfterUnknownOutcome } from "../infrastructure/execution-record.ts";
import type { ExecutionDisposition, DispositionedResult, IdempotencyClass } from "../infrastructure/execution-record.ts";
import type { ExecutionErrorCode, ExecutionResult } from "../ports/execution-runtime.ts";
import type { JobFailureCategory } from "../domain/runtime-types.ts";

/* ---------------------------------------------------------------------------
 * Execution attempt semantics (Phase D Slice 11 §2/§3/§6/§9/§13).
 *
 * This module exists to keep four concepts apart that Slices 9 and 10 could
 * afford to blur:
 *
 *   BackgroundJob     — the durable unit of work. Owned by JobWorker/JobQueue.
 *   JobAttempt        — ONE authorized pass at that work. `BackgroundJob.attempt`
 *                       already is this number; every claim consumes one
 *                       (store.ts claimNextJob is the single place it moves).
 *   ExecutionRequest  — the message describing that pass, carrying the
 *                       executionId derived from the attempt.
 *   TransportAttempt  — ONE network try at delivering that message. Many of
 *                       these may belong to a single JobAttempt.
 *   ExecutionRecord   — the durable, runtime-side record keyed by executionId
 *                       (Slice 10). It is what makes a repeated
 *                       TransportAttempt replay rather than re-execute.
 *
 * The invariant the whole slice is built around:
 *
 *   A transport failure is "I failed to hear the answer."
 *   A terminal execution failure is "the operation failed."
 *
 * Only the second may consume a JobAttempt. The first must be reconciled with
 * the SAME executionId, so Slice 10's durable record answers it.
 * ------------------------------------------------------------------------- */

/* --- §6/§7/§37/§38: execution identity --------------------------------- */

/** The ONE authoritative derivation of an execution identity for a job attempt.
 *
 *  Note what is deliberately absent from the inputs: workerId, process id,
 *  hostname, and any random value. Identity belongs to the LOGICAL attempt,
 *  not to whoever happens to be carrying it (§38). That is what makes the
 *  adversarial case correct: if Worker A's lease expires mid-attempt and
 *  Worker B reclaims the job, B derives an id from the same (jobId,
 *  logicalAttempt) inputs — so B either replays A's durable result or, if A
 *  never got that far, executes it exactly once between them.
 *
 *  A random id per transport try (`crypto.randomUUID()` inside the send loop)
 *  would destroy Slice 10's dedup outright: every retry would look like a
 *  brand-new operation and, for an effectful capability, would BE one. */
export function deriveExecutionId(input: { jobId: string; logicalAttempt: number }): string {
  if (!input.jobId) throw new Error("deriveExecutionId requires a non-empty jobId.");
  if (!Number.isInteger(input.logicalAttempt) || input.logicalAttempt < 1) {
    throw new Error(`deriveExecutionId requires a positive integer logicalAttempt, got ${String(input.logicalAttempt)}.`);
  }
  // The format Slice 9/10 already established and that existing records on
  // disk are keyed by. Kept byte-identical on purpose: changing it would make
  // every record written before this slice unreachable, which is precisely the
  // "new id, new effect" failure this module exists to prevent.
  return `job:${input.jobId}:${input.logicalAttempt}`;
}

/** Inverse of `deriveExecutionId`, for audit/diagnostic paths that hold an id
 *  and need the attempt it belongs to. Returns null for any id this module did
 *  not mint, rather than guessing. */
export function parseExecutionId(executionId: string): { jobId: string; logicalAttempt: number } | null {
  const match = /^job:(.+):(\d+)$/.exec(executionId);
  if (!match) return null;
  const logicalAttempt = Number(match[2]);
  if (!Number.isInteger(logicalAttempt) || logicalAttempt < 1) return null;
  return { jobId: match[1], logicalAttempt };
}

/* --- §9/§10/§44/§45: transport outcome classification ------------------ */

/** What one TransportAttempt actually established.
 *
 *  These are NOT new error codes — they are a classification OVER the existing
 *  Slice 9/10 `ExecutionErrorCode` taxonomy (§9: "do not create duplicate
 *  competing error systems"). Each class answers exactly one question that the
 *  existing codes alone cannot: *may this attempt be re-sent, and does it
 *  consume a JobAttempt?* */
export const TRANSPORT_OUTCOME_CLASSES = [
  /** A response arrived and the execution reached a terminal SUCCESS. */
  "SUCCESS_RESPONSE",
  /** A response arrived and the execution genuinely failed/was cancelled/timed
   *  out INSIDE the runtime. The runtime knows the answer; this ends the
   *  logical attempt and hands the decision to the job retry policy. */
  "TERMINAL_EXECUTION_FAILURE",
  /** No response, because the runtime could not be reached at all. */
  "TRANSPORT_UNAVAILABLE",
  /** No response, because THIS CALLER stopped waiting. Explicitly NOT the same
   *  as an execution timeout (§45): the work may well have completed. */
  "TRANSPORT_TIMEOUT",
  /** The wire contract itself is wrong (version mismatch, undecodable frame).
   *  Never retried — a timer does not fix a contract. */
  "PROTOCOL_ERROR",
  /** The executionId was already used for a DIFFERENT request. A correctness
   *  bug in the caller, never a transient condition (§33). */
  "EXECUTION_ID_CONFLICT",
  /** The runtime cannot say whether the effect happened. The hard stop (§20). */
  "EXECUTION_OUTCOME_UNKNOWN",
] as const;
export type TransportOutcomeClass = (typeof TRANSPORT_OUTCOME_CLASSES)[number];

/** Classifies one adapter result into a transport outcome class.
 *
 *  The `disposition` (Slice 10) is what makes this possible without inventing
 *  anything: it already distinguishes "the runtime answered" from "the runtime
 *  could not be reached", which a bare status/error pair cannot.
 *
 *  Read the TIMED_OUT branch carefully — it is the subtlest rule in the slice.
 *  The SAME error code means two opposite things depending on disposition:
 *
 *    disposition NEW/REPLAYED + TIMED_OUT  → the runtime enforced its deadline
 *                                            and terminated the work. A real,
 *                                            durable, terminal answer.
 *    disposition UNKNOWN_OUTCOME + TIMED_OUT → the CALLER's gRPC deadline blew
 *                                            with no response. The work may
 *                                            still be running. Not an answer. */
export function classifyTransportOutcome(result: ExecutionResult & { disposition?: ExecutionDisposition }): TransportOutcomeClass {
  const code = result.error?.code;
  const disposition = result.disposition;

  /* The error CODE is the primary signal, not the disposition.
   *
   * This is a correction learned from running the real adapter against a real
   * dead worker: `GrpcRustExecutionAdapter.verify()` fails its Health probe
   * before the Execute is ever sent, and truthfully reports
   * `disposition: REFUSED` — because nothing ran. But REFUSED is ambiguous
   * about *why*: it covers both "the runtime answered and refused" (an id
   * conflict, a corrupt record) and "the runtime could not be reached at all".
   * Classifying on disposition alone read an unreachable worker as a terminal
   * answer and skipped the retry entirely.
   *
   * The codes below are unambiguous about it, so they are checked first and
   * the disposition is consulted only where the code genuinely needs it. */

  if (code === "EXECUTION_ID_CONFLICT") return "EXECUTION_ID_CONFLICT";
  if (code === "EXECUTION_OUTCOME_UNKNOWN" || code === "EXECUTION_RECORD_CORRUPT") return "EXECUTION_OUTCOME_UNKNOWN";
  if (code === "PROTOCOL_VERSION_MISMATCH") return "PROTOCOL_ERROR";

  if (result.status === "SUCCEEDED") return "SUCCESS_RESPONSE";

  // "Nothing ran, and it is worth asking again with this same id." A worker
  // that is down, a worker whose record store is not writable, and a worker
  // that currently has another owner for this id are all this case: none of
  // them is an answer about the work, and all three are transient.
  if (code === "PROVIDER_UNAVAILABLE" || code === "EXECUTION_STORE_UNAVAILABLE" || code === "EXECUTION_IN_PROGRESS") {
    return "TRANSPORT_UNAVAILABLE";
  }

  // §45's distinction, and the one place the disposition is genuinely load
  // bearing. The SAME TIMED_OUT code means two opposite things:
  //
  //   the runtime answered (NEW/REPLAYED)  → it enforced its own deadline and
  //     terminated the work. A durable, terminal answer.
  //   nobody answered                      → the CALLER's gRPC deadline blew.
  //     The work may still be running. Not an answer, and re-sending the same
  //     id is the correct response.
  if (code === "TIMED_OUT") {
    const answered = disposition === "NEW" || disposition === "REPLAYED";
    return answered ? "TERMINAL_EXECUTION_FAILURE" : "TRANSPORT_TIMEOUT";
  }

  // A response with no code at all and no disposition established: treat the
  // silence conservatively as unreachable rather than as a terminal answer.
  if (!code && disposition == null) return "TRANSPORT_UNAVAILABLE";

  return "TERMINAL_EXECUTION_FAILURE";
}

/** May this outcome be re-sent with the SAME executionId?
 *
 *  Deliberately conservative (§14). Everything not listed here is refused: a
 *  class added later without a decision defaults to "do not retry", which is
 *  the safe direction. */
export function isTransportRetryable(outcome: TransportOutcomeClass): boolean {
  return outcome === "TRANSPORT_UNAVAILABLE" || outcome === "TRANSPORT_TIMEOUT";
}

/** Does this outcome end the current JobAttempt and hand the decision to the
 *  EXISTING job retry policy (which may then mint a NEW executionId)?
 *
 *  Every non-retryable class does — with one exception. EXECUTION_OUTCOME_UNKNOWN
 *  ends the attempt too, but it must never authorize a *new effectful* one, so
 *  it is routed separately by `jobOutcomeForTransport` below. */
export function endsLogicalAttempt(outcome: TransportOutcomeClass): boolean {
  return outcome !== "SUCCESS_RESPONSE";
}

/* --- §13/§15/§61: bounded transport retry policy ----------------------- */

export interface ExecutionTransportRetryPolicy {
  /** Total TransportAttempts for one JobAttempt, including the first. 1 means
   *  "no transport retry at all". Never unbounded (§13). */
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** Jitter as a fraction of the computed delay (0-1), matching job-retry.ts's
   *  convention so there is one backoff idea in the codebase, not two. */
  jitterRatio: number;
}

/** Conservative by design (§61). Three tries with sub-second backoff covers a
 *  worker restart or a momentarily dropped connection; it does NOT cover a
 *  sustained outage, which is correctly the job retry policy's problem (a
 *  minutes-scale backoff), not a socket loop's. */
export const DEFAULT_TRANSPORT_RETRY_POLICY: ExecutionTransportRetryPolicy = {
  maxAttempts: 3,
  baseDelayMs: 200,
  maxDelayMs: 2_000,
  jitterRatio: 0.2,
};

/** A policy that performs no transport retry — the honest configuration for
 *  the local adapter, which has no transport to fail (§23). */
export const NO_TRANSPORT_RETRY_POLICY: ExecutionTransportRetryPolicy = {
  maxAttempts: 1,
  baseDelayMs: 0,
  maxDelayMs: 0,
  jitterRatio: 0,
};

/** Reads the policy from the environment, following the same bare-`process.env`
 *  convention as `resolveExecutionRuntimeMode`. An absent, non-numeric, or
 *  out-of-range value falls back to the conservative default rather than
 *  throwing: a typo must never silently widen the retry budget, and it must
 *  never take the runtime down either. */
export function resolveTransportRetryPolicy(env: NodeJS.ProcessEnv = process.env): ExecutionTransportRetryPolicy {
  const read = (name: string, fallback: number, min: number, max: number): number => {
    const raw = Number(env[name]);
    if (!Number.isFinite(raw) || raw < min || raw > max) return fallback;
    return raw;
  };
  return {
    // Capped at 10: past that, a socket loop is squatting on a job lease when
    // the job retry policy should have taken over.
    maxAttempts: read("RUST_EXECUTION_TRANSPORT_MAX_ATTEMPTS", DEFAULT_TRANSPORT_RETRY_POLICY.maxAttempts, 1, 10),
    baseDelayMs: read("RUST_EXECUTION_TRANSPORT_BASE_DELAY_MS", DEFAULT_TRANSPORT_RETRY_POLICY.baseDelayMs, 0, 60_000),
    maxDelayMs: read("RUST_EXECUTION_TRANSPORT_MAX_DELAY_MS", DEFAULT_TRANSPORT_RETRY_POLICY.maxDelayMs, 0, 60_000),
    jitterRatio: read("RUST_EXECUTION_TRANSPORT_JITTER_RATIO", DEFAULT_TRANSPORT_RETRY_POLICY.jitterRatio, 0, 1),
  };
}

/** Bounded exponential backoff for TransportAttempt `attempt` (1-based: the
 *  delay BEFORE attempt 2 is `computeTransportBackoffMs(1, ...)`).
 *
 *  Same shape as `computeBackoffMs` in job-retry.ts but a separate function on
 *  purpose: these operate on different time scales (hundreds of ms vs tens of
 *  seconds) and are configured by different operators, and folding them
 *  together would mean one knob moving both. */
export function computeTransportBackoffMs(
  transportAttempt: number,
  policy: ExecutionTransportRetryPolicy = DEFAULT_TRANSPORT_RETRY_POLICY,
  randomSource: () => number = Math.random,
): number {
  const raw = policy.baseDelayMs * Math.pow(2, Math.max(0, transportAttempt - 1));
  const bounded = Math.min(raw, policy.maxDelayMs);
  const jitterSpan = bounded * policy.jitterRatio;
  const jitter = (randomSource() * 2 - 1) * jitterSpan;
  return Math.max(0, Math.round(bounded + jitter));
}

/* --- §26: transport observability -------------------------------------- */

/** What a reconciliation loop actually did, carried back on the result so a
 *  caller can answer "how many network tries were needed?" without a new
 *  database row per try (§26). */
export interface TransportTrace {
  /** Total TransportAttempts made, including the first. Always >= 1. */
  transportAttempts: number;
  /** The class of the LAST attempt — what the loop concluded with. */
  outcome: TransportOutcomeClass;
  /** True when more than one attempt was needed AND the final one succeeded or
   *  produced a terminal answer: the recovery case worth auditing (§28). */
  recovered: boolean;
  /** True when the retry budget ran out without a decoded answer. */
  exhausted: boolean;
}

/** A DispositionedResult plus what the transport layer went through to get it.
 *  Purely additive, exactly as `disposition` was in Slice 10: a caller that
 *  reads only status/output/error is unaffected. */
export interface ReconciledResult extends DispositionedResult {
  transport: TransportTrace;
}

export function hasTransportTrace(result: ExecutionResult): result is ReconciledResult {
  const candidate = (result as Partial<ReconciledResult>).transport;
  return typeof candidate === "object" && candidate !== null && typeof candidate.transportAttempts === "number";
}

/* --- §27: audit events -------------------------------------------------- */

export const EXECUTION_TRANSPORT_EVENTS = [
  /** One TransportAttempt failed retryably and another will follow. */
  "execution.transport.retry",
  /** A later TransportAttempt got the answer the earlier one lost. */
  "execution.transport.recovered",
  /** The retry budget ran out; the job layer now owns the decision. */
  "execution.transport.exhausted",
  /** The runtime cannot say whether the effect happened (§20). */
  "execution.outcome.unknown",
] as const;
export type ExecutionTransportEvent = (typeof EXECUTION_TRANSPORT_EVENTS)[number];

/** The fields every transport audit event carries (§27). IDs and typed reason
 *  codes only — no payload, no error detail beyond a code, no environment,
 *  nothing that could carry a credential (§58). */
export interface TransportAuditFields {
  executionId: string;
  jobId: string | null;
  logicalAttempt: number | null;
  transportAttempt: number;
  reason: TransportOutcomeClass;
}

/** Formats one transport audit summary. Deliberately built from typed values
 *  only, so there is no path by which a message body reaches an audit row. */
export function formatTransportAudit(fields: TransportAuditFields): string {
  const attempt = fields.logicalAttempt == null ? "?" : String(fields.logicalAttempt);
  return `executionId=${fields.executionId} jobId=${fields.jobId ?? "-"} logicalAttempt=${attempt} transportAttempt=${fields.transportAttempt} reason=${fields.reason}`;
}

/* --- §18/§19/§20/§21: what the job layer does with an outcome ----------- */

/** How a transport outcome maps into the job layer's own vocabulary.
 *
 *  This is the decision that Slice 10 could not make, and it is stated as data
 *  rather than as branching so the table can be read and tested directly. */
export interface JobOutcomeDecision {
  /** The EXISTING JobFailureCategory this becomes. Not a new taxonomy (§44). */
  category: JobFailureCategory;
  /** True when the job MUST NOT be automatically retried, regardless of what
   *  the category alone would suggest. This is the §20 hard stop. */
  forceTerminal: boolean;
  /** Why, in one typed word, for the audit trail. */
  reason: TransportOutcomeClass;
}

/** The §20 invariant, expressed once.
 *
 *  EXECUTION_OUTCOME_UNKNOWN is routed to DEAD_LETTER — the existing terminal
 *  attention state (§20: "use the closest existing safe terminal/attention
 *  state; do not invent one"). BACKGROUND_JOB_STATES already has exactly one
 *  state meaning "stopped, needs a human", and that is it. A new
 *  NEEDS_RECONCILIATION state would have required a migration, a state-machine
 *  edge, and UI, to express something DEAD_LETTER already expresses; the
 *  distinguishing information (`lastErrorCode = EXECUTION_OUTCOME_UNKNOWN`) is
 *  already persisted on the job row, so an operator can find these precisely.
 *
 *  What must NOT happen is the job going back to QUEUED, because the next
 *  claim would increment `attempt`, mint a NEW executionId, and — for an
 *  effectful capability — perform the side effect a second time while the
 *  first one's status is still unknown. That is the exact bug this slice
 *  exists to make impossible. */
export function jobOutcomeForTransport(
  outcome: TransportOutcomeClass,
  code: ExecutionErrorCode | undefined,
  baseCategory: JobFailureCategory,
  idempotencyClass: IdempotencyClass,
): JobOutcomeDecision {
  switch (outcome) {
    case "EXECUTION_OUTCOME_UNKNOWN":
      return { category: "INVALID_INPUT", forceTerminal: true, reason: outcome };
    case "EXECUTION_ID_CONFLICT":
      // A caller correctness bug. Retrying cannot fix it and a new id would
      // hide it; it stops here and surfaces (§33).
      return { category: "INVALID_INPUT", forceTerminal: true, reason: outcome };
    case "PROTOCOL_ERROR":
      return { category: "INVALID_INPUT", forceTerminal: true, reason: outcome };
    case "TRANSPORT_UNAVAILABLE":
    case "TRANSPORT_TIMEOUT":
      // The transport budget is already spent by the time this is reached.
      //
      // Whether a NEW logical attempt may follow is decided by the CAPABILITY
      // CLASS (§21/§22), never by the capability id and never by optimism:
      //
      //   PURE — re-running is observationally free, so the job layer's own
      //     (much longer) backoff is the right next scale. The next attempt's
      //     id is new only because the job policy, not the socket, decided the
      //     current attempt was over.
      //
      //   IDEMPOTENT / NON_IDEMPOTENT — exhausted transport means the effect's
      //     status is genuinely unknown to this caller: the runtime may have
      //     executed and persisted a terminal record nobody read. That is
      //     indistinguishable, from here, from EXECUTION_OUTCOME_UNKNOWN, and
      //     it gets the same hard stop. Automatically minting a new
      //     executionId would authorize the side effect a second time.
      //
      // `safeToRerunAfterUnknownOutcome` is Slice 10's own predicate, reused
      // rather than re-derived, so there is exactly one place that decides
      // what a class permits.
      return safeToRerunAfterUnknownOutcome(idempotencyClass)
        ? { category: "PROVIDER_UNAVAILABLE", forceTerminal: false, reason: outcome }
        : { category: "INVALID_INPUT", forceTerminal: true, reason: outcome };
    case "TERMINAL_EXECUTION_FAILURE":
    case "SUCCESS_RESPONSE":
      // The runtime gave a real answer; the existing Slice 9 mapping stands
      // unchanged. `code` is threaded through only so a caller can see it was
      // considered — the base category already derives from it.
      void code;
      return { category: baseCategory, forceTerminal: false, reason: outcome };
  }
}
