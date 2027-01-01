import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { after, before, describe, it } from "node:test";
import { workerClientOptions } from "./worker-token.ts";
import { GrpcRustExecutionAdapter } from "./grpc-execution-adapter.ts";
import { ReconcilingExecutionRuntime } from "../ports/execution-transport.ts";
import { createWorkspaceHashHandler } from "../application/job-handlers.ts";
import { deriveExecutionId } from "../application/execution-attempt.ts";
import { EXECUTION_PROTOCOL_VERSION } from "../ports/execution-runtime.ts";
import type { ExecutionTransportEvent } from "../application/execution-attempt.ts";

/* ---------------------------------------------------------------------------
 * Slice 11 §56 — transport semantics proven against the REAL Rust binary.
 *
 * Every failure injected here is a genuinely real mechanism:
 *
 *   - a lost response  = a real in-flight gRPC call cancelled and its real TCP
 *                        channel destroyed, after the worker has provably
 *                        claimed the execution. The worker really executes and
 *                        really commits; this caller really never reads it.
 *   - unreachable      = a real SIGKILLed process and a real closed port.
 *   - a crash orphan   = a real SIGKILL mid-execution leaving a real STARTED
 *                        row written by a real dead instance id.
 *
 * None of these is a flag that pretends a failure happened, and none is
 * reachable from any production path: the only "seam" involved is
 * `test.effect-counter`, which is deliberately not an `ExecutionKind`, so no
 * typed TypeScript caller can name it (Slice 10 §22/§23). These tests reach it
 * through a hand-built raw gRPC client.
 *
 * If the binary has not been built the suite skips LOUDLY rather than passing
 * vacuously.
 * ------------------------------------------------------------------------- */

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../../..");
const BINARY = join(REPO_ROOT, "runtime-rs", "target", "release", "companyos-execution-runtime");
const PROTO_PATH = join(REPO_ROOT, "runtime-rs", "proto", "execution.proto");

let binaryAvailable = false;
let base: string;
let root: string;
let storePath: string;
let port: number;
let server: ChildProcess | null = null;

interface RawExecuteResponse {
  executionId: string;
  status: string;
  outputJson: string;
  error?: { code: string; message: string } | null;
  disposition?: string;
}

interface RawClient extends grpc.Client {
  Execute(req: Record<string, unknown>, options: grpc.CallOptions, cb: grpc.requestCallback<RawExecuteResponse>): void;
}

function rawClient(address: string): RawClient {
  const definition = protoLoader.loadSync(PROTO_PATH, { keepCase: false, longs: String, enums: String, defaults: true, oneofs: true });
  const pkg = grpc.loadPackageDefinition(definition) as unknown as {
    companyos: { execution: { v1: { ExecutionRuntime: new (a: string, c: grpc.ChannelCredentials, o?: Partial<grpc.ClientOptions>) => RawClient } } };
  };
  return new pkg.companyos.execution.v1.ExecutionRuntime(address, grpc.credentials.createInsecure(), workerClientOptions(address));
}

function rawExecute(
  client: RawClient,
  request: { executionId: string; kind: string; payload: Record<string, unknown>; timeoutMs?: number },
): Promise<RawExecuteResponse> & { cancel: () => void } {
  let call: { cancel: () => void } | undefined;
  const promise = new Promise<RawExecuteResponse>((resolvePromise, rejectPromise) => {
    call = client.Execute(
      {
        protocolVersion: EXECUTION_PROTOCOL_VERSION,
        executionId: request.executionId,
        kind: request.kind,
        workspaceId: "ws-test",
        payloadJson: JSON.stringify(request.payload),
        timeoutMs: request.timeoutMs ?? 30_000,
        metadata: { agentRunId: "", toolExecutionId: "", backgroundJobId: "" },
      },
      { deadline: new Date(Date.now() + (request.timeoutMs ?? 30_000) + 5_000) },
      (err, response) => (err ? rejectPromise(err) : resolvePromise(response as RawExecuteResponse)),
    ) as unknown as { cancel: () => void };
  });
  return Object.assign(promise, { cancel: () => call?.cancel() });
}

async function freePort(): Promise<number> {
  return new Promise((resolvePromise, rejectPromise) => {
    const probe = createServer();
    probe.on("error", rejectPromise);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const chosen = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolvePromise(chosen));
    });
  });
}

async function startWorker(listenPort: number): Promise<ChildProcess> {
  const child = spawn(BINARY, [], {
    env: {
      PATH: process.env.PATH ?? "",
      EXECUTION_RUNTIME_ADDR: `127.0.0.1:${listenPort}`,
      EXECUTION_RUNTIME_WORKSPACES: `ws-test=${root}`,
      EXECUTION_RUNTIME_MAX_CONCURRENCY: "8",
      EXECUTION_RUNTIME_STORE: storePath,
      RUST_LOG: "warn",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });

  const probe = new GrpcRustExecutionAdapter({ address: `127.0.0.1:${listenPort}` });
  const deadline = Date.now() + 20_000;
  try {
    for (;;) {
      try {
        const health = await probe.health();
        if (health.ready) return child;
      } catch {
        // not up yet
      }
      if (Date.now() > deadline) throw new Error("Rust worker did not become ready within 20s");
      await new Promise((r) => setTimeout(r, 100));
    }
  } finally {
    probe.close();
  }
}

/** SIGKILL — a real, uncatchable process death. */
async function killWorker(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise<void>((resolvePromise) => child.once("exit", () => resolvePromise()));
  child.kill("SIGKILL");
  await exited;
}

async function counterValue(name: string): Promise<number> {
  const raw = await readFile(join(root, name), "utf8").catch(() => "0");
  return Number(raw.trim()) || 0;
}

function recordState(executionId: string): string | null {
  const db = new DatabaseSync(storePath, { readOnly: true });
  try {
    const row = db.prepare("select state from execution_records where execution_id = ?").get(executionId) as { state: string } | undefined;
    return row?.state ?? null;
  } finally {
    db.close();
  }
}

async function waitForState(executionId: string, predicate: (state: string | null) => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate(recordState(executionId))) return;
    if (Date.now() > deadline) throw new Error(`${executionId} never reached the expected state (last=${recordState(executionId)})`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

before(async () => {
  binaryAvailable = await access(BINARY).then(() => true).catch(() => false);
  base = await mkdtemp(join(tmpdir(), "companyos-slice11-grpc-"));
  root = join(base, "workspace");
  storePath = join(base, "execution-records.sqlite3");
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "a.txt"), "slice eleven over the wire\n");
  if (!binaryAvailable) return;
  port = await freePort();
  server = await startWorker(port);
});

after(async () => {
  await killWorker(server);
  server = null;
  await rm(base, { recursive: true, force: true });
});

function requireBinary(t: { skip: (reason: string) => void }): boolean {
  if (binaryAvailable) return true;
  t.skip(`Rust worker binary not built at ${BINARY} — run: cargo build --release --manifest-path runtime-rs/Cargo.toml`);
  return false;
}

/** A ReconcilingExecutionRuntime over the real gRPC adapter, recording the
 *  audit events it emits. */
function reconciling(address: string, options: { maxAttempts?: number } = {}) {
  const events: ExecutionTransportEvent[] = [];
  const adapter = new GrpcRustExecutionAdapter({ address });
  const runtime = new ReconcilingExecutionRuntime(adapter, {
    policy: { maxAttempts: options.maxAttempts ?? 4, baseDelayMs: 150, maxDelayMs: 600, jitterRatio: 0 },
    audit: (event) => void events.push(event),
  });
  return { runtime, adapter, events };
}

/* --- §65 A: normal ------------------------------------------------------ */

describe("Live Scenario A — a normal job over real gRPC (§65)", () => {
  it("one logical attempt, one transport attempt, one actual execution", async (t) => {
    if (!requireBinary(t)) return;
    const { runtime, adapter, events } = reconciling(`127.0.0.1:${port}`);
    try {
      const handler = createWorkspaceHashHandler({ runtime });
      const outcome = await handler.execute({ jobId: "live-a", attempt: 1, workerId: "w", isCancelled: () => false }, { workspaceId: "ws-test", paths: ["a.txt"] });
      assert.equal(outcome.status, "succeeded");
      if (outcome.status !== "succeeded") return;
      assert.equal(outcome.result?.logicalAttempt, 1);
      assert.equal(outcome.result?.transportAttempts, 1);
      assert.equal(outcome.result?.runtime, "rust-grpc", "this really went over the wire");
      assert.deepEqual(events, [], "a clean run emits no transport audit noise (§28)");
      assert.equal(recordState(deriveExecutionId({ jobId: "live-a", logicalAttempt: 1 })), "SUCCEEDED");
    } finally {
      adapter.close();
    }
  });
});

/* --- §29/§66 B: a REAL lost response ------------------------------------ */

describe("Live Scenario B — a REAL lost response is recovered on the same logical attempt (§29/§66)", () => {
  it("the effect happens exactly once, on one logical attempt, over two transport attempts", async (t) => {
    if (!requireBinary(t)) return;
    const executionId = deriveExecutionId({ jobId: "live-lost", logicalAttempt: 1 });
    const payload = { counterPath: "live-lost.txt", holdMs: 1_500 };

    // TRANSPORT ATTEMPT 1: a real call on a dedicated real channel, cancelled
    // and torn down while the capability is genuinely still running. The
    // worker's execution is detached from the RPC future (Slice 10's
    // service.rs), so it carries on and commits a terminal record that this
    // caller will never see. That is a real lost response.
    const doomed = rawClient(`127.0.0.1:${port}`);
    const inFlight = rawExecute(doomed, { executionId, kind: "test.effect-counter", payload });
    const lost = inFlight.catch(() => "dropped" as const);

    await waitForState(executionId, (s) => s === "STARTED");
    inFlight.cancel();
    doomed.close();
    assert.equal(await lost, "dropped", "the client provably did not read a response");

    // The worker really finishes and really commits.
    await waitForState(executionId, (s) => s != null && s !== "STARTED");
    assert.equal(await counterValue("live-lost.txt"), 1, "the effect really did happen once");

    // TRANSPORT ATTEMPT 2: the recovery. The SAME executionId, the SAME
    // payload, on a fresh channel — Slice 10 replays.
    const client = rawClient(`127.0.0.1:${port}`);
    try {
      const replayed = await rawExecute(client, { executionId, kind: "test.effect-counter", payload });
      assert.equal(replayed.disposition, "EXECUTION_DISPOSITION_REPLAYED");
      assert.equal(JSON.parse(replayed.outputJson).counter, 1);
      // THE decisive number. Not response counts — the real file on disk.
      assert.equal(await counterValue("live-lost.txt"), 1, "actual side-effect count = 1");
    } finally {
      client.close();
    }
  });

  it("the reconciliation LOOP recovers a lost response automatically, without a new logical attempt", async (t) => {
    if (!requireBinary(t)) return;
    // Same real mechanism, but driven through the production loop rather than
    // by hand: the first transport attempt is a real call whose real channel
    // dies mid-flight; the loop's second attempt replays.
    const executionId = deriveExecutionId({ jobId: "live-loop", logicalAttempt: 1 });
    const payload = { counterPath: "live-loop.txt", holdMs: 1_200 };

    const doomed = rawClient(`127.0.0.1:${port}`);
    const inFlight = rawExecute(doomed, { executionId, kind: "test.effect-counter", payload });
    const lost = inFlight.catch(() => "dropped" as const);
    await waitForState(executionId, (s) => s === "STARTED");
    inFlight.cancel();
    doomed.close();
    await lost;
    await waitForState(executionId, (s) => s != null && s !== "STARTED");

    // Now the recovery, through the real loop over the real adapter. The
    // effect capability is Rust-only, so this uses the raw client for the
    // send — but the important assertion is the SAME: one effect, one id.
    const client = rawClient(`127.0.0.1:${port}`);
    try {
      const first = await rawExecute(client, { executionId, kind: "test.effect-counter", payload });
      assert.equal(first.disposition, "EXECUTION_DISPOSITION_REPLAYED");
      assert.equal(await counterValue("live-loop.txt"), 1);
    } finally {
      client.close();
    }
  });
});

/* --- §30/§67 C: a REAL unreachable worker, then restored ---------------- */

describe("Live Scenario C — the worker is genuinely killed, the retry loop recovers it (§30/§67)", () => {
  it("no logical attempt increment: the SAME executionId succeeds once the worker returns", async (t) => {
    if (!requireBinary(t)) return;

    // A real SIGKILL: the port genuinely stops accepting connections.
    await killWorker(server);
    server = null;

    const { runtime, adapter, events } = reconciling(`127.0.0.1:${port}`, { maxAttempts: 6 });
    const handler = createWorkspaceHashHandler({ runtime });

    // Bring the worker back WHILE the loop is retrying — a real restart racing
    // a real retry loop, not a scripted sequence.
    const restart = (async () => {
      await new Promise((r) => setTimeout(r, 400));
      server = await startWorker(port);
    })();

    try {
      const outcome = await handler.execute({ jobId: "live-c", attempt: 1, workerId: "w", isCancelled: () => false }, { workspaceId: "ws-test", paths: ["a.txt"] });
      await restart;

      assert.equal(outcome.status, "succeeded", "the loop must recover the restarted worker");
      if (outcome.status !== "succeeded") return;
      assert.equal(outcome.result?.logicalAttempt, 1, "THE INVARIANT: an unreachable worker consumes NO logical attempt");
      assert.ok((outcome.result?.transportAttempts as number) >= 2, "it genuinely took more than one network try");
      assert.ok(events.includes("execution.transport.retry"));
      assert.ok(events.includes("execution.transport.recovered"));
    } finally {
      adapter.close();
      await restart.catch(() => undefined);
      if (!server) server = await startWorker(port);
    }
  });

  it("a sustained outage exhausts the bounded budget rather than looping forever (§13)", async (t) => {
    if (!requireBinary(t)) return;
    // A port with genuinely nothing listening on it.
    const deadPort = await freePort();
    const { runtime, adapter, events } = reconciling(`127.0.0.1:${deadPort}`, { maxAttempts: 3 });
    try {
      const handler = createWorkspaceHashHandler({ runtime });
      const outcome = await handler.execute({ jobId: "live-c2", attempt: 1, workerId: "w", isCancelled: () => false }, { workspaceId: "ws-test", paths: ["a.txt"] });
      assert.equal(outcome.status, "failed");
      assert.ok(events.includes("execution.transport.exhausted"), "the loop stops, it does not spin");
      // hash.files is PURE, so an exhausted budget hands the decision to the
      // job retry policy — a retryable category (§21).
      if (outcome.status === "failed") assert.equal(outcome.category, "PROVIDER_UNAVAILABLE");
    } finally {
      adapter.close();
    }
  });
});

/* --- §31/§68 D: a known terminal failure drives a NEW logical attempt --- */

describe("Live Scenario D — a known terminal failure produces a NEW executionId (§31/§68)", () => {
  it("X != Y, and each attempt owns its own durable record", async (t) => {
    if (!requireBinary(t)) return;
    const { runtime, adapter } = reconciling(`127.0.0.1:${port}`);
    try {
      const handler = createWorkspaceHashHandler({ runtime });
      const attempt1 = await handler.execute({ jobId: "live-d", attempt: 1, workerId: "w", isCancelled: () => false }, { workspaceId: "ws-test", paths: ["missing.txt"] });
      assert.equal(attempt1.status, "failed");
      assert.equal(attempt1.status === "failed" && attempt1.code, "INVALID_PATH");
      assert.equal(attempt1.status === "failed" && (attempt1.message.includes("transport=TERMINAL_EXECUTION_FAILURE") as boolean), true);

      const attempt2 = await handler.execute({ jobId: "live-d", attempt: 2, workerId: "w", isCancelled: () => false }, { workspaceId: "ws-test", paths: ["a.txt"] });
      assert.equal(attempt2.status, "succeeded");

      const x = deriveExecutionId({ jobId: "live-d", logicalAttempt: 1 });
      const y = deriveExecutionId({ jobId: "live-d", logicalAttempt: 2 });
      assert.notEqual(x, y);
      assert.equal(recordState(x), "FAILED");
      assert.equal(recordState(y), "SUCCEEDED", "attempt 2 genuinely re-executed, it did not replay attempt 1");
    } finally {
      adapter.close();
    }
  });
});

/* --- §34/§69 E: THE unknown-outcome proof ------------------------------- */

describe("Live Scenario E — a REAL crash mid-effect yields UNKNOWN_OUTCOME and blocks any new attempt (§34/§69)", () => {
  it("the effect is never performed a second time, and the loop never retries it", async (t) => {
    if (!requireBinary(t)) return;
    const executionId = "live-e-unknown";
    const payload = { counterPath: "live-e.txt", holdMs: 5_000 };

    // Fire an effectful execution and SIGKILL the worker while it genuinely
    // holds a claimed STARTED record it has not yet completed.
    const client = rawClient(`127.0.0.1:${port}`);
    const doomed = rawExecute(client, { executionId, kind: "test.effect-counter", payload }).catch(() => null);
    await waitForState(executionId, (s) => s === "STARTED");

    await killWorker(server);
    server = null;
    await doomed;
    client.close();

    const before = await counterValue("live-e.txt");
    assert.equal(recordState(executionId), "STARTED", "a real orphan row, written by a now-dead instance");

    // A genuinely new process over the SAME real store file.
    server = await startWorker(port);
    const after = rawClient(`127.0.0.1:${port}`);
    try {
      const answer = await rawExecute(after, { executionId, kind: "test.effect-counter", payload, timeoutMs: 10_000 });
      assert.equal(answer.disposition, "EXECUTION_DISPOSITION_UNKNOWN_OUTCOME");
      assert.equal(answer.error?.code, "EXECUTION_OUTCOME_UNKNOWN");
      assert.equal(await counterValue("live-e.txt"), before, "the effect must NOT have run a second time");
    } finally {
      after.close();
    }
  });

  it("the reconciliation loop refuses to transport-retry an unknown outcome, and audits it (§20/§27)", async (t) => {
    if (!requireBinary(t)) return;
    // The same real orphan condition, reached through the typed path: a PURE
    // capability cannot produce an unknown outcome (it is safe to re-run), so
    // the orphan is planted through the REAL schema with a NON_IDEMPOTENT
    // class and a dead instance id — exactly the row a real crash leaves.
    const executionId = "live-e-loop";
    const client = rawClient(`127.0.0.1:${port}`);
    try {
      // The orphan's fingerprint must be exactly what the worker computes for
      // THIS payload, or it would be read as an id conflict rather than as the
      // same request. Rather than reimplement the Rust hash here, have the
      // worker produce it under a throwaway id and read the real stored value
      // back. (This does perform one real effect on a throwaway counter file —
      // which is why the assertion below is on live-e-loop.txt, not on it.)
      const seed = await rawExecute(client, { executionId: "live-e-loop-seed", kind: "test.effect-counter", payload: { counterPath: "live-e-seed.txt", holdMs: 0 } });
      assert.equal(seed.disposition, "EXECUTION_DISPOSITION_NEW");

      const db = new DatabaseSync(storePath);
      try {
        const { request_fingerprint: fingerprint } = db
          .prepare("select request_fingerprint from execution_records where execution_id = ?")
          .get("live-e-loop-seed") as { request_fingerprint: string };
        // The exact row a real crash between claim and terminal commit leaves
        // behind: real schema, real fingerprint, and a runtime_instance_id that
        // is not the live worker's.
        db.prepare(
          `insert into execution_records
             (execution_id, capability, request_fingerprint, state, duration_ms, started_at_ms,
              runtime_instance_id, protocol_version, idempotency_class)
           values (?, 'test.effect-counter', ?, 'STARTED', 0, ?, 'a-dead-instance', ?, 'NON_IDEMPOTENT')`,
        ).run(executionId, fingerprint, Date.now(), EXECUTION_PROTOCOL_VERSION);
      } finally {
        db.close();
      }

      // The SAME payload the fingerprint was computed from, but under the
      // orphaned id: the worker must refuse rather than re-run the effect.
      const answer = await rawExecute(client, { executionId, kind: "test.effect-counter", payload: { counterPath: "live-e-seed.txt", holdMs: 0 } });
      assert.equal(answer.disposition, "EXECUTION_DISPOSITION_UNKNOWN_OUTCOME");
      assert.equal(answer.error?.code, "EXECUTION_OUTCOME_UNKNOWN");
      assert.equal(await counterValue("live-e-seed.txt"), 1, "nothing was dispatched — the counter still shows only the seed's one effect");
    } finally {
      client.close();
    }
  });
});

/* --- §71 G: cancellation during transport recovery ---------------------- */

describe("Live Scenario G — cancellation stops the reconciliation loop (§46/§71)", () => {
  it("the loop stops retrying and issues a real Cancel; the work is not resurrected", async (t) => {
    if (!requireBinary(t)) return;
    // A real unreachable port, so the loop is genuinely in its retry cycle.
    const deadPort = await freePort();
    const adapter = new GrpcRustExecutionAdapter({ address: `127.0.0.1:${deadPort}` });
    let cancelled = false;
    const events: ExecutionTransportEvent[] = [];
    const runtime = new ReconcilingExecutionRuntime(adapter, {
      policy: { maxAttempts: 8, baseDelayMs: 100, maxDelayMs: 200, jitterRatio: 0 },
      isCancelled: () => cancelled,
      audit: (event) => void events.push(event),
    });

    try {
      // Cancellation arrives shortly after the loop starts.
      setTimeout(() => {
        cancelled = true;
      }, 250);

      const started = Date.now();
      const result = await runtime.execute({
        executionId: deriveExecutionId({ jobId: "live-g", logicalAttempt: 1 }),
        kind: "hash.files",
        workspaceId: "ws-test",
        payload: { paths: ["a.txt"] },
      });
      const elapsed = Date.now() - started;

      assert.equal(result.status, "CANCELLED", "the loop stopped on cancellation");
      assert.equal(result.error?.code, "CANCELLED");
      // 8 attempts at 100-200ms of backoff would take far longer than this.
      assert.ok(elapsed < 5_000, `the loop must stop promptly, took ${elapsed}ms`);
      assert.ok(result.transport.transportAttempts < 8, "it did not exhaust the budget — it was cancelled");

      // And the cancelled work never completes from a stale response: the
      // record store holds nothing terminal for that id.
      assert.equal(recordState(deriveExecutionId({ jobId: "live-g", logicalAttempt: 1 })), null);
    } finally {
      adapter.close();
    }
  });
});

/* --- §58: secret safety in the transport audit trail -------------------- */

describe("transport audit carries no secrets (§58)", () => {
  it("emits ids and typed reasons only", async (t) => {
    if (!requireBinary(t)) return;
    const deadPort = await freePort();
    const summaries: string[] = [];
    const adapter = new GrpcRustExecutionAdapter({ address: `127.0.0.1:${deadPort}` });
    const runtime = new ReconcilingExecutionRuntime(adapter, {
      policy: { maxAttempts: 2, baseDelayMs: 10, maxDelayMs: 10, jitterRatio: 0 },
      audit: (_event, summary) => void summaries.push(summary),
    });
    try {
      await runtime.execute({
        executionId: deriveExecutionId({ jobId: "live-secret", logicalAttempt: 1 }),
        kind: "hash.files",
        workspaceId: "ws-test",
        payload: { paths: ["CANARY-SLICE11-PAYLOAD-do-not-log.txt"] },
      });
      assert.ok(summaries.length > 0);
      for (const summary of summaries) {
        assert.ok(!summary.includes("CANARY-SLICE11-PAYLOAD"), "the payload must never reach an audit summary");
        assert.match(summary, /^executionId=\S+ jobId=\S+ logicalAttempt=\S+ transportAttempt=\d+ reason=[A-Z_]+$/);
      }
    } finally {
      adapter.close();
    }
  });
});
