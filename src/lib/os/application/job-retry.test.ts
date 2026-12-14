import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computeBackoffMs, computeRetryDelayMs, isRetryableCategory, DEFAULT_BACKOFF_POLICY } from "./job-retry.ts";

describe("isRetryableCategory", () => {
  it("TRANSIENT/RATE_LIMIT/TIMEOUT/PROVIDER_UNAVAILABLE/WORKER_CRASH are retryable", () => {
    for (const c of ["TRANSIENT", "RATE_LIMIT", "TIMEOUT", "PROVIDER_UNAVAILABLE", "WORKER_CRASH"] as const) {
      assert.equal(isRetryableCategory(c), true, c);
    }
  });

  it("governance categories reused from Slice 7 are never retryable", () => {
    for (const c of ["PERMISSION_DENIED", "INVALID_INPUT", "SKILL_CONFLICT", "APPROVAL_REJECTED"] as const) {
      assert.equal(isRetryableCategory(c), false, c);
    }
  });

  it("SECURITY_VIOLATION is never retryable", () => {
    assert.equal(isRetryableCategory("SECURITY_VIOLATION"), false);
  });
});

describe("computeBackoffMs — deterministic with injected random source", () => {
  it("increases with attempt (no jitter, fixed randomSource)", () => {
    const noJitter = () => 0.5; // maps to zero offset: (0.5*2-1)*span = 0
    const d1 = computeBackoffMs(1, DEFAULT_BACKOFF_POLICY, noJitter);
    const d2 = computeBackoffMs(2, DEFAULT_BACKOFF_POLICY, noJitter);
    const d3 = computeBackoffMs(3, DEFAULT_BACKOFF_POLICY, noJitter);
    assert.ok(d2 > d1);
    assert.ok(d3 > d2);
  });

  it("is bounded by maxMs", () => {
    const noJitter = () => 0.5;
    const d = computeBackoffMs(20, DEFAULT_BACKOFF_POLICY, noJitter);
    assert.ok(d <= DEFAULT_BACKOFF_POLICY.maxMs * (1 + DEFAULT_BACKOFF_POLICY.jitterRatio));
  });

  it("jitter varies the delay within the configured ratio", () => {
    const low = computeBackoffMs(2, DEFAULT_BACKOFF_POLICY, () => 0);
    const high = computeBackoffMs(2, DEFAULT_BACKOFF_POLICY, () => 1);
    assert.notEqual(low, high);
  });

  it("never returns a negative delay", () => {
    const d = computeBackoffMs(1, DEFAULT_BACKOFF_POLICY, () => 0);
    assert.ok(d >= 0);
  });
});

describe("computeRetryDelayMs — Retry-After integration", () => {
  it("honors a sane retryAfterMs hint", () => {
    const delay = computeRetryDelayMs(1, 5000, DEFAULT_BACKOFF_POLICY);
    assert.equal(delay, 5000);
  });

  it("falls back to backoff policy when no hint is given", () => {
    const noJitter = () => 0.5;
    const delay = computeRetryDelayMs(1, undefined, DEFAULT_BACKOFF_POLICY, noJitter);
    const expected = computeBackoffMs(1, DEFAULT_BACKOFF_POLICY, noJitter);
    assert.equal(delay, expected);
  });

  it("bounds an unreasonably large retryAfterMs hint rather than trusting it unconditionally", () => {
    const delay = computeRetryDelayMs(1, 10_000_000, DEFAULT_BACKOFF_POLICY);
    assert.ok(delay <= DEFAULT_BACKOFF_POLICY.maxMs * 4);
  });
});
