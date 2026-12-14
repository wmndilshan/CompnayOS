import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifyTransportOutcome,
  computeTransportBackoffMs,
  DEFAULT_TRANSPORT_RETRY_POLICY,
  deriveExecutionId,
  endsLogicalAttempt,
  formatTransportAudit,
  isTransportRetryable,
  jobOutcomeForTransport,
  NO_TRANSPORT_RETRY_POLICY,
  parseExecutionId,
  resolveTransportRetryPolicy,
  TRANSPORT_OUTCOME_CLASSES,
} from "./execution-attempt.ts";
import { ReconcilingExecutionRuntime } from "../ports/execution-transport.ts";
import { CAPABILITY_IDEMPOTENCY } from "../infrastructure/execution-record.ts";
import { executionFailureCategory } from "../ports/execution-runtime.ts";
import { isRetryableCategory } from "./job-retry.ts";
import type { DispositionedResult } from "../infrastructure/execution-record.ts";
import type { ExecutionRequest, ExecutionRuntimePort } from "../ports/execution-runtime.ts";
import type { TransportOutcomeClass } from "./execution-attempt.ts";

/* ---------------------------------------------------------------------------
 * Slice 11 §54 — execution identity, transport classification, transport
 * retry, same-id reuse, logical-retry new-id, unknown-outcome blocking.
 *
 * These are pure/in-process unit tests over the decision logic. They are NOT
 * where the transport semantics are proven — that happens against the real
 * Rust binary over a real socket in grpc-transport-retry.test.ts (§56). What
 * lives here is the table of decisions, so a change to it is caught precisely.
 * ------------------------------------------------------------------------- */

/* --- §6/§7/§37/§38: execution identity ---------------------------------- */

describe("execution identity (§6/§7/§37/§38)", () => {
  it("derives the same id for the same logical attempt, every time", () => {
    const a = deriveExecutionId({ jobId: "job-1", logicalAttempt: 1 });
    const b = deriveExecutionId({ jobId: "job-1", logicalAttempt: 1 });
    assert.equal(a, b);
    assert.equal(a, "job:job-1:1");
  });

  it("a NEW logical attempt is a NEW id", () => {
    assert.notEqual(deriveExecutionId({ jobId: "job-1", logicalAttempt: 1 }), deriveExecutionId({ jobId: "job-1", logicalAttempt: 2 }));
  });

  it("identity does NOT depend on the worker — Worker B derives Worker A's id (§37/§38)", () => {
    // The signature has no workerId parameter at all, which is the structural
    // form of the guarantee: there is no way to accidentally mix one in.
    const asWorkerA = deriveExecutionId({ jobId: "reclaimed", logicalAttempt: 4 });
    const asWorkerB = deriveExecutionId({ jobId: "reclaimed", logicalAttempt: 4 });
    assert.equal(asWorkerA, asWorkerB);
  });

  it("is stable across calls in a way a random id could never be", () => {
    const ids = new Set(Array.from({ length: 100 }, () => deriveExecutionId({ jobId: "j", logicalAttempt: 3 })));
    assert.equal(ids.size, 1, "100 derivations of one attempt must produce exactly one id");
  });

  it("refuses inputs that cannot name a real attempt", () => {
    assert.throws(() => deriveExecutionId({ jobId: "", logicalAttempt: 1 }));
    assert.throws(() => deriveExecutionId({ jobId: "j", logicalAttempt: 0 }));
    assert.throws(() => deriveExecutionId({ jobId: "j", logicalAttempt: -1 }));
    assert.throws(() => deriveExecutionId({ jobId: "j", logicalAttempt: 1.5 }));
  });

  it("round-trips through parseExecutionId, and refuses ids it did not mint", () => {
    assert.deepEqual(parseExecutionId("job:abc:7"), { jobId: "abc", logicalAttempt: 7 });
    // A job id containing colons still round-trips: the attempt is the LAST
    // segment, so the greedy jobId capture is correct.
    assert.deepEqual(parseExecutionId("job:a:b:c:2"), { jobId: "a:b:c", logicalAttempt: 2 });
    assert.equal(parseExecutionId("some-uuid"), null);
    assert.equal(parseExecutionId("job:abc:0"), null);
    assert.equal(parseExecutionId("job:abc:x"), null);
  });

  it("every derived id parses back to the exact attempt it names", () => {
    for (const attempt of [1, 2, 5, 99]) {
      const id = deriveExecutionId({ jobId: "round", logicalAttempt: attempt });
      assert.deepEqual(parseExecutionId(id), { jobId: "round", logicalAttempt: attempt });
    }
  });
});

/* --- §9/§10/§44/§45: transport classification --------------------------- */

function result(over: Partial<DispositionedResult>): DispositionedResult {
  return { executionId: "job:x:1", status: "FAILED", disposition: "UNKNOWN_OUTCOME", ...over };
}

describe("transport outcome classification (§9/§10/§44/§45)", () => {
  it("a success response is SUCCESS_RESPONSE", () => {
    assert.equal(classifyTransportOutcome(result({ status: "SUCCEEDED", disposition: "NEW" })), "SUCCESS_RESPONSE");
    assert.equal(classifyTransportOutcome(result({ status: "SUCCEEDED", disposition: "REPLAYED" })), "SUCCESS_RESPONSE");
  });

  it("a real runtime failure is TERMINAL_EXECUTION_FAILURE", () => {
    assert.equal(classifyTransportOutcome(result({ disposition: "NEW", error: { code: "INVALID_PATH", message: "" } })), "TERMINAL_EXECUTION_FAILURE");
    assert.equal(classifyTransportOutcome(result({ disposition: "REPLAYED", error: { code: "INTERNAL", message: "" } })), "TERMINAL_EXECUTION_FAILURE");
  });

  it("an undelivered request is TRANSPORT_UNAVAILABLE", () => {
    assert.equal(
      classifyTransportOutcome(result({ disposition: "UNKNOWN_OUTCOME", error: { code: "PROVIDER_UNAVAILABLE", message: "" } })),
      "TRANSPORT_UNAVAILABLE",
    );
  });

  it("THE §45 DISTINCTION — the same TIMED_OUT code splits on whether the runtime answered", () => {
    // The runtime answered: it enforced its own deadline and terminated the
    // work. A durable, terminal answer.
    assert.equal(
      classifyTransportOutcome(result({ status: "TIMED_OUT", disposition: "NEW", error: { code: "TIMED_OUT", message: "" } })),
      "TERMINAL_EXECUTION_FAILURE",
      "an EXECUTION timeout is a real answer about the work",
    );
    // Nobody answered: the CALLER's deadline blew. The work may still be
    // running. This must NOT by itself consume a logical attempt (§10).
    assert.equal(
      classifyTransportOutcome(result({ status: "FAILED", disposition: "UNKNOWN_OUTCOME", error: { code: "TIMED_OUT", message: "" } })),
      "TRANSPORT_TIMEOUT",
      "a TRANSPORT timeout means 'I stopped waiting', not 'it did not happen'",
    );
    // And they are treated differently, which is the whole point.
    assert.notEqual(isTransportRetryable("TERMINAL_EXECUTION_FAILURE"), isTransportRetryable("TRANSPORT_TIMEOUT"));
  });

  it("a store outage and a concurrent owner are 'ask again', not 'this failed'", () => {
    assert.equal(
      classifyTransportOutcome(result({ disposition: "REFUSED", error: { code: "EXECUTION_STORE_UNAVAILABLE", message: "" } })),
      "TRANSPORT_UNAVAILABLE",
    );
    assert.equal(
      classifyTransportOutcome(result({ disposition: "IN_PROGRESS", error: { code: "EXECUTION_IN_PROGRESS", message: "" } })),
      "TRANSPORT_UNAVAILABLE",
    );
  });

  it("an id conflict, a protocol error and an unknown outcome each get their own class", () => {
    assert.equal(classifyTransportOutcome(result({ disposition: "REFUSED", error: { code: "EXECUTION_ID_CONFLICT", message: "" } })), "EXECUTION_ID_CONFLICT");
    assert.equal(
      classifyTransportOutcome(result({ disposition: "REFUSED", error: { code: "PROTOCOL_VERSION_MISMATCH", message: "" } })),
      "PROTOCOL_ERROR",
    );
    assert.equal(
      classifyTransportOutcome(result({ disposition: "UNKNOWN_OUTCOME", error: { code: "EXECUTION_OUTCOME_UNKNOWN", message: "" } })),
      "EXECUTION_OUTCOME_UNKNOWN",
    );
    assert.equal(
      classifyTransportOutcome(result({ disposition: "REFUSED", error: { code: "EXECUTION_RECORD_CORRUPT", message: "" } })),
      "EXECUTION_OUTCOME_UNKNOWN",
      "a record that cannot be decoded is equally 'I cannot tell you what happened'",
    );
  });

  it("only the two transport classes are retryable — §14's conservative list", () => {
    const retryable = TRANSPORT_OUTCOME_CLASSES.filter(isTransportRetryable);
    assert.deepEqual([...retryable].sort(), ["TRANSPORT_TIMEOUT", "TRANSPORT_UNAVAILABLE"]);
    for (const never of ["EXECUTION_ID_CONFLICT", "PROTOCOL_ERROR", "TERMINAL_EXECUTION_FAILURE", "EXECUTION_OUTCOME_UNKNOWN"] as const) {
      assert.equal(isTransportRetryable(never), false, `${never} must never be transport-retried`);
    }
  });

  it("everything except a success ends the current logical attempt", () => {
    assert.equal(endsLogicalAttempt("SUCCESS_RESPONSE"), false);
    for (const cls of TRANSPORT_OUTCOME_CLASSES.filter((c) => c !== "SUCCESS_RESPONSE")) {
      assert.equal(endsLogicalAttempt(cls), true);
    }
  });
});

/* --- §13/§15/§61: retry policy ------------------------------------------ */

describe("transport retry policy (§13/§15/§61)", () => {
  it("is bounded — never infinite", () => {
    assert.ok(DEFAULT_TRANSPORT_RETRY_POLICY.maxAttempts >= 1 && DEFAULT_TRANSPORT_RETRY_POLICY.maxAttempts <= 10);
    assert.ok(Number.isFinite(DEFAULT_TRANSPORT_RETRY_POLICY.maxDelayMs));
  });

  it("backs off exponentially and stays under maxDelayMs", () => {
    const policy = { maxAttempts: 6, baseDelayMs: 100, maxDelayMs: 500, jitterRatio: 0 };
    assert.equal(computeTransportBackoffMs(1, policy, () => 0.5), 100);
    assert.equal(computeTransportBackoffMs(2, policy, () => 0.5), 200);
    assert.equal(computeTransportBackoffMs(3, policy, () => 0.5), 400);
    assert.equal(computeTransportBackoffMs(4, policy, () => 0.5), 500, "capped");
    assert.equal(computeTransportBackoffMs(9, policy, () => 0.5), 500, "still capped");
  });

  it("jitter stays within the declared band and never goes negative", () => {
    const policy = { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 1_000, jitterRatio: 0.5 };
    assert.equal(computeTransportBackoffMs(1, policy, () => 0), 50);
    assert.equal(computeTransportBackoffMs(1, policy, () => 1), 150);
    assert.ok(computeTransportBackoffMs(1, { ...policy, jitterRatio: 1 }, () => 0) >= 0);
  });

  it("reads env overrides and ignores nonsense rather than throwing (§61)", () => {
    assert.deepEqual(
      resolveTransportRetryPolicy({ RUST_EXECUTION_TRANSPORT_MAX_ATTEMPTS: "5", RUST_EXECUTION_TRANSPORT_BASE_DELAY_MS: "50", RUST_EXECUTION_TRANSPORT_MAX_DELAY_MS: "900", RUST_EXECUTION_TRANSPORT_JITTER_RATIO: "0" }),
      { maxAttempts: 5, baseDelayMs: 50, maxDelayMs: 900, jitterRatio: 0 },
    );
    // A typo, a hostile value, and an unbounded value all fall back to the
    // conservative default — never widen the budget by accident.
    assert.deepEqual(resolveTransportRetryPolicy({ RUST_EXECUTION_TRANSPORT_MAX_ATTEMPTS: "banana" }), DEFAULT_TRANSPORT_RETRY_POLICY);
    assert.deepEqual(resolveTransportRetryPolicy({ RUST_EXECUTION_TRANSPORT_MAX_ATTEMPTS: "99999" }), DEFAULT_TRANSPORT_RETRY_POLICY);
    assert.deepEqual(resolveTransportRetryPolicy({}), DEFAULT_TRANSPORT_RETRY_POLICY);
  });
});

/* --- §18/§19/§20/§21: the job-layer decision table ---------------------- */

describe("job outcome for a transport class (§18/§19/§20/§21)", () => {
  const PURE = CAPABILITY_IDEMPOTENCY["hash.files"];

  it("a known terminal failure keeps the EXISTING Slice 9 category (§18)", () => {
    const decision = jobOutcomeForTransport("TERMINAL_EXECUTION_FAILURE", "RESOURCE_BUSY", executionFailureCategory("RESOURCE_BUSY"), PURE);
    assert.equal(decision.category, "TRANSIENT");
    assert.equal(decision.forceTerminal, false);
    assert.equal(isRetryableCategory(decision.category), true, "the existing job retry policy still decides — untouched");
  });

  it("a known NON-retryable terminal failure is still non-retryable (§32)", () => {
    const decision = jobOutcomeForTransport("TERMINAL_EXECUTION_FAILURE", "INVALID_PATH", executionFailureCategory("INVALID_PATH"), PURE);
    assert.equal(decision.category, "INVALID_INPUT");
    assert.equal(isRetryableCategory(decision.category), false);
  });

  it("THE §20 HARD STOP — an unknown outcome can never be auto-retried", () => {
    for (const cls of ["PURE", "IDEMPOTENT", "NON_IDEMPOTENT"] as const) {
      const decision = jobOutcomeForTransport("EXECUTION_OUTCOME_UNKNOWN", "EXECUTION_OUTCOME_UNKNOWN", executionFailureCategory("EXECUTION_OUTCOME_UNKNOWN"), cls);
      assert.equal(decision.forceTerminal, true, `${cls}: unknown outcome must be terminal`);
      assert.equal(isRetryableCategory(decision.category), false, `${cls}: unknown outcome must never be retryable`);
    }
  });

  it("an id conflict fails immediately as a correctness bug, not a transient (§33)", () => {
    const decision = jobOutcomeForTransport("EXECUTION_ID_CONFLICT", "EXECUTION_ID_CONFLICT", executionFailureCategory("EXECUTION_ID_CONFLICT"), PURE);
    assert.equal(decision.forceTerminal, true);
    assert.equal(isRetryableCategory(decision.category), false);
  });

  it("a protocol error is never retried — a timer does not fix a contract", () => {
    const decision = jobOutcomeForTransport("PROTOCOL_ERROR", "PROTOCOL_VERSION_MISMATCH", executionFailureCategory("PROTOCOL_VERSION_MISMATCH"), PURE);
    assert.equal(decision.forceTerminal, true);
    assert.equal(isRetryableCategory(decision.category), false);
  });

  it("§21/§22 — exhausted transport is decided by CAPABILITY CLASS, not capability id", () => {
    // PURE: re-running is observationally free, so a new logical attempt is
    // allowed and the job layer's own backoff takes over.
    const pure = jobOutcomeForTransport("TRANSPORT_UNAVAILABLE", "PROVIDER_UNAVAILABLE", "PROVIDER_UNAVAILABLE", "PURE");
    assert.equal(pure.forceTerminal, false);
    assert.equal(isRetryableCategory(pure.category), true);

    // Effectful: exhausted transport is indistinguishable from an unknown
    // outcome, and gets the same hard stop.
    for (const effectful of ["IDEMPOTENT", "NON_IDEMPOTENT"] as const) {
      const decision = jobOutcomeForTransport("TRANSPORT_UNAVAILABLE", "PROVIDER_UNAVAILABLE", "PROVIDER_UNAVAILABLE", effectful);
      assert.equal(decision.forceTerminal, true, `${effectful}: an unheard effect must not authorize another`);
      assert.equal(isRetryableCategory(decision.category), false);
    }
  });

  it("the decision carries the typed reason for the audit trail, never free text", () => {
    for (const cls of TRANSPORT_OUTCOME_CLASSES) {
      const decision = jobOutcomeForTransport(cls, "INTERNAL", "WORKER_CRASH", "PURE");
      assert.ok(TRANSPORT_OUTCOME_CLASSES.includes(decision.reason));
      assert.equal(decision.reason, cls);
    }
  });
});

/* --- §27/§58: audit formatting ------------------------------------------ */

describe("transport audit fields (§27/§58)", () => {
  it("carries ids and a typed reason, and nothing else", () => {
    const summary = formatTransportAudit({ executionId: "job:j1:2", jobId: "j1", logicalAttempt: 2, transportAttempt: 3, reason: "TRANSPORT_TIMEOUT" });
    assert.equal(summary, "executionId=job:j1:2 jobId=j1 logicalAttempt=2 transportAttempt=3 reason=TRANSPORT_TIMEOUT");
  });

  it("cannot carry a payload, a credential or an error body — there is no field for one", () => {
    const summary = formatTransportAudit({ executionId: "job:j1:1", jobId: null, logicalAttempt: null, transportAttempt: 1, reason: "TRANSPORT_UNAVAILABLE" });
    assert.ok(!summary.includes("password"));
    assert.match(summary, /^executionId=\S+ jobId=\S+ logicalAttempt=\S+ transportAttempt=\d+ reason=[A-Z_]+$/);
  });
});

/* --- §12/§13/§19/§46: the reconciliation loop --------------------------- */

/** A scripted port. Each entry is a REAL DispositionedResult the loop will
 *  observe; nothing here pretends a failure happened that did not — the
 *  results are the actual values a real adapter returns for those cases, and
 *  the loop under test is the production loop. The genuine transport failures
 *  (a real dropped TCP response, a real killed process) are proven separately
 *  against the real Rust binary in grpc-transport-retry.test.ts (§56). */
function scriptedRuntime(script: DispositionedResult[]): ExecutionRuntimePort & { calls: ExecutionRequest[]; cancelled: string[] } {
  const calls: ExecutionRequest[] = [];
  const cancelled: string[] = [];
  let index = 0;
  return {
    id: "scripted",
    calls,
    cancelled,
    async execute(request) {
      calls.push(request);
      const next = script[Math.min(index, script.length - 1)];
      index++;
      return { ...next, executionId: request.executionId };
    },
    async cancel(executionId) {
      cancelled.push(executionId);
    },
  };
}

const FAST = { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2, jitterRatio: 0 };
const noSleep = async () => {};

describe("same-id transport reconciliation (§12/§13/§19)", () => {
  const request: ExecutionRequest = { executionId: "job:recon:1", kind: "hash.files", workspaceId: "ws", payload: { paths: ["a.txt"] } };

  it("re-sends the IDENTICAL request — same executionId, same payload (§7/§12)", async () => {
    const inner = scriptedRuntime([
      { executionId: "", status: "FAILED", disposition: "UNKNOWN_OUTCOME", error: { code: "PROVIDER_UNAVAILABLE", message: "down" } },
      { executionId: "", status: "SUCCEEDED", disposition: "REPLAYED", output: { ok: true } },
    ]);
    const runtime = new ReconcilingExecutionRuntime(inner, { policy: FAST, sleep: noSleep });
    const out = await runtime.execute(request);

    assert.equal(out.status, "SUCCEEDED");
    assert.equal(out.transport.transportAttempts, 2);
    assert.equal(out.transport.recovered, true);
    assert.equal(inner.calls.length, 2);
    // The decisive assertion: byte-identical requests. A differing payload
    // would change the fingerprint and Slice 10 would answer with an id
    // conflict instead of a replay.
    assert.equal(inner.calls[0].executionId, inner.calls[1].executionId);
    assert.deepEqual(inner.calls[0].payload, inner.calls[1].payload);
    assert.equal(inner.calls[1].executionId, "job:recon:1", "the LOGICAL attempt's id, unchanged");
  });

  it("a first-try success makes exactly one attempt and emits no audit noise (§28)", async () => {
    const events: string[] = [];
    const inner = scriptedRuntime([{ executionId: "", status: "SUCCEEDED", disposition: "NEW", output: {} }]);
    const runtime = new ReconcilingExecutionRuntime(inner, { policy: FAST, sleep: noSleep, audit: (e) => void events.push(e) });
    const out = await runtime.execute(request);
    assert.equal(out.transport.transportAttempts, 1);
    assert.equal(inner.calls.length, 1);
    assert.deepEqual(events, [], "a clean first try must not flood the audit log");
  });

  it("stops at the bound and reports exhausted rather than looping forever (§13)", async () => {
    const events: string[] = [];
    const inner = scriptedRuntime([{ executionId: "", status: "FAILED", disposition: "UNKNOWN_OUTCOME", error: { code: "PROVIDER_UNAVAILABLE", message: "down" } }]);
    const runtime = new ReconcilingExecutionRuntime(inner, { policy: FAST, sleep: noSleep, audit: (e) => void events.push(e) });
    const out = await runtime.execute(request);

    assert.equal(inner.calls.length, FAST.maxAttempts);
    assert.equal(out.transport.exhausted, true);
    assert.equal(out.transport.outcome, "TRANSPORT_UNAVAILABLE");
    assert.deepEqual(events, ["execution.transport.retry", "execution.transport.retry", "execution.transport.exhausted"]);
  });

  it("NEVER transport-retries an id conflict (§14/§33)", async () => {
    const inner = scriptedRuntime([{ executionId: "", status: "FAILED", disposition: "REFUSED", error: { code: "EXECUTION_ID_CONFLICT", message: "clash" } }]);
    const runtime = new ReconcilingExecutionRuntime(inner, { policy: FAST, sleep: noSleep });
    const out = await runtime.execute(request);
    assert.equal(inner.calls.length, 1, "one attempt only — a conflict is a bug, not a blip");
    assert.equal(out.transport.outcome, "EXECUTION_ID_CONFLICT");
    assert.equal(out.transport.exhausted, false);
  });

  it("NEVER transport-retries a known terminal failure or a protocol error (§14)", async () => {
    for (const code of ["INVALID_PATH", "INVALID_INPUT", "PROTOCOL_VERSION_MISMATCH"] as const) {
      const inner = scriptedRuntime([{ executionId: "", status: "FAILED", disposition: "NEW", error: { code, message: "no" } }]);
      const runtime = new ReconcilingExecutionRuntime(inner, { policy: FAST, sleep: noSleep });
      await runtime.execute(request);
      assert.equal(inner.calls.length, 1, `${code} must not be transport-retried`);
    }
  });

  it("NEVER transport-retries an unknown outcome, and audits it (§20/§27)", async () => {
    const events: string[] = [];
    const inner = scriptedRuntime([{ executionId: "", status: "FAILED", disposition: "UNKNOWN_OUTCOME", error: { code: "EXECUTION_OUTCOME_UNKNOWN", message: "orphan" } }]);
    const runtime = new ReconcilingExecutionRuntime(inner, { policy: FAST, sleep: noSleep, audit: (e) => void events.push(e) });
    const out = await runtime.execute(request);
    assert.equal(inner.calls.length, 1, "re-sending would risk the duplicate effect the slice exists to prevent");
    assert.equal(out.transport.outcome, "EXECUTION_OUTCOME_UNKNOWN");
    assert.deepEqual(events, ["execution.outcome.unknown"]);
  });

  it("waits between tries using the injected sleeper, not a real clock (§15)", async () => {
    const slept: number[] = [];
    const inner = scriptedRuntime([{ executionId: "", status: "FAILED", disposition: "UNKNOWN_OUTCOME", error: { code: "PROVIDER_UNAVAILABLE", message: "" } }]);
    const runtime = new ReconcilingExecutionRuntime(inner, {
      policy: { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 1_000, jitterRatio: 0 },
      sleep: async (ms) => void slept.push(ms),
    });
    await runtime.execute(request);
    assert.deepEqual(slept, [100, 200], "bounded exponential backoff between the tries, and no sleep after the last");
  });

  it("a policy of maxAttempts:1 performs no reconciliation at all (§23, local mode)", async () => {
    const inner = scriptedRuntime([{ executionId: "", status: "FAILED", disposition: "UNKNOWN_OUTCOME", error: { code: "PROVIDER_UNAVAILABLE", message: "" } }]);
    const runtime = new ReconcilingExecutionRuntime(inner, { policy: NO_TRANSPORT_RETRY_POLICY, sleep: noSleep });
    const out = await runtime.execute(request);
    assert.equal(inner.calls.length, 1);
    assert.equal(out.transport.transportAttempts, 1);
  });
});

/* --- §46: cancellation during reconciliation ---------------------------- */

describe("cancellation during reconciliation (§46)", () => {
  const request: ExecutionRequest = { executionId: "job:cancelme:1", kind: "hash.files", workspaceId: "ws", payload: { paths: ["a.txt"] } };

  it("stops retrying and issues a REAL cancel against the runtime", async () => {
    let cancelledFlag = false;
    const inner = scriptedRuntime([{ executionId: "", status: "FAILED", disposition: "UNKNOWN_OUTCOME", error: { code: "PROVIDER_UNAVAILABLE", message: "" } }]);
    const runtime = new ReconcilingExecutionRuntime(inner, {
      policy: { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 2, jitterRatio: 0 },
      sleep: noSleep,
      // Cancellation arrives after the first failed try.
      isCancelled: () => cancelledFlag,
    });
    // Flip it as soon as the first call has been made.
    const originalExecute = inner.execute.bind(inner);
    inner.execute = async (req) => {
      const out = await originalExecute(req);
      cancelledFlag = true;
      return out;
    };

    const out = await runtime.execute(request);
    assert.equal(inner.calls.length, 1, "the loop must not send again after cancellation");
    assert.equal(out.status, "CANCELLED");
    assert.deepEqual(inner.cancelled, ["job:cancelme:1"], "a real cancel() call, not a flag that pretends one happened");
  });

  it("does not resurrect cancelled work on a later pass", async () => {
    const inner = scriptedRuntime([{ executionId: "", status: "FAILED", disposition: "UNKNOWN_OUTCOME", error: { code: "PROVIDER_UNAVAILABLE", message: "" } }]);
    const runtime = new ReconcilingExecutionRuntime(inner, { policy: { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 2, jitterRatio: 0 }, sleep: noSleep, isCancelled: () => true });
    const out = await runtime.execute(request);
    // Cancelled before the retry decision: exactly one send, then stop.
    assert.equal(inner.calls.length, 1);
    assert.equal(out.status, "CANCELLED");
  });
});

/* --- exhaustiveness guard ------------------------------------------------ */

describe("the classification table is exhaustive", () => {
  it("every transport class has a defined job decision under every capability class", () => {
    for (const cls of TRANSPORT_OUTCOME_CLASSES) {
      for (const capability of ["PURE", "IDEMPOTENT", "NON_IDEMPOTENT"] as const) {
        const decision = jobOutcomeForTransport(cls as TransportOutcomeClass, "INTERNAL", "WORKER_CRASH", capability);
        assert.ok(typeof decision.category === "string" && decision.category.length > 0);
        assert.equal(typeof decision.forceTerminal, "boolean");
      }
    }
  });
});
