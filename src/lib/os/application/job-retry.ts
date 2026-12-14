import { NON_RETRYABLE_GOVERNANCE_CATEGORIES } from "../domain/runtime-types.ts";
import type { JobFailureCategory, RecoveryFailureCategory } from "../domain/runtime-types.ts";

const GOVERNANCE_CATEGORIES: ReadonlySet<JobFailureCategory> = NON_RETRYABLE_GOVERNANCE_CATEGORIES as ReadonlySet<RecoveryFailureCategory & JobFailureCategory>;

/** Retry classification + backoff — pure, DB-free (Phase D Slice 8 §11/§13).
 *  Extends Slice 7's RecoveryFailureCategory rather than duplicating it: the
 *  13 existing categories plus PROVIDER_UNAVAILABLE/WORKER_CRASH (see
 *  JOB_FAILURE_CATEGORIES in types.ts). */

/** Categories eligible for automatic retry. Governance categories
 *  (SKILL_CONFLICT/PERMISSION_DENIED/APPROVAL_REJECTED/INVALID_INPUT, reused
 *  unmodified from Slice 7's NON_RETRYABLE_GOVERNANCE_CATEGORIES) are never
 *  retried — they require an explicit resolution, not a timer (§25/§26).
 *  SECURITY_VIOLATION is also never retried (terminate/escalate, §57 carried
 *  over from Slice 7). Everything else defaults non-retryable unless listed. */
const RETRYABLE_CATEGORIES: ReadonlySet<JobFailureCategory> = new Set(["TRANSIENT", "RATE_LIMIT", "TIMEOUT", "PROVIDER_UNAVAILABLE", "WORKER_CRASH"]);

export function isRetryableCategory(category: JobFailureCategory): boolean {
  if (GOVERNANCE_CATEGORIES.has(category)) return false;
  if (category === "SECURITY_VIOLATION") return false;
  return RETRYABLE_CATEGORIES.has(category);
}

export interface BackoffPolicy {
  baseMs: number;
  /** Multiplier applied per attempt: delay = baseMs * factor^attempt. */
  factor: number;
  maxMs: number;
  /** Jitter as a fraction of the computed delay (0-1) — e.g. 0.2 means ±20%.
   *  Tests inject a fixed randomSource for determinism (§14). */
  jitterRatio: number;
}

export const DEFAULT_BACKOFF_POLICY: BackoffPolicy = {
  baseMs: 2000,
  factor: 2.5,
  maxMs: 60_000,
  jitterRatio: 0.2,
};

/** Exponential backoff with bounded jitter. `randomSource` defaults to
 *  Math.random but is injectable so tests stay deterministic (§14) — pass a
 *  fixed value (e.g. () => 0.5, meaning "no jitter offset") to get exact,
 *  reproducible delays. */
export function computeBackoffMs(attempt: number, policy: BackoffPolicy = DEFAULT_BACKOFF_POLICY, randomSource: () => number = Math.random): number {
  const raw = policy.baseMs * Math.pow(policy.factor, Math.max(0, attempt - 1));
  const bounded = Math.min(raw, policy.maxMs);
  const jitterSpan = bounded * policy.jitterRatio;
  // randomSource() in [0,1) maps to a jitter offset in [-jitterSpan, +jitterSpan).
  const jitter = (randomSource() * 2 - 1) * jitterSpan;
  return Math.max(0, Math.round(bounded + jitter));
}

/** Honor a provider Retry-After hint when present and sane; otherwise fall
 *  back to policy-driven backoff (§59). */
export function computeRetryDelayMs(attempt: number, retryAfterMs: number | undefined, policy: BackoffPolicy = DEFAULT_BACKOFF_POLICY, randomSource: () => number = Math.random): number {
  if (retryAfterMs != null && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
    return Math.min(retryAfterMs, policy.maxMs * 4); // still bounded — never trust an adversarial/misconfigured provider hint unconditionally
  }
  return computeBackoffMs(attempt, policy, randomSource);
}
