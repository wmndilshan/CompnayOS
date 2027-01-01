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
import { createWorkspaceHashHandler } from "../application/job-handlers.ts";
import { EXECUTION_PROTOCOL_VERSION } from "../ports/execution-runtime.ts";
import type { DispositionedResult } from "./execution-record.ts";

/* ---------------------------------------------------------------------------
 * Idempotency against the REAL Rust worker (Phase D Slice 10 §59/§60/§62/§63).
 *
 * Every guarantee here is asserted against the actual compiled binary speaking
 * real gRPC over a real TCP socket, against a real on-disk SQLite record store,
 * with a real side effect (`test.effect-counter` writes a real file). There is
 * no fake gRPC server: a fake one would prove only that the fake deduplicates.
 *
 * `test.effect-counter` is a Rust-side TEST SEAM. It is deliberately not an
 * `ExecutionKind`, so the typed `GrpcRustExecutionAdapter` cannot name it —
 * these tests reach it through a hand-built raw gRPC client, which is exactly
 * the point: production TypeScript structurally cannot.
 *
 * If the binary has not been built the suite skips LOUDLY rather than passing
 * vacuously. A green run means a Rust process really ran.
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
let adapter: GrpcRustExecutionAdapter;

/* --- a raw client, so the Rust-only test seam is reachable -------------- */

interface RawExecuteResponse {
  executionId: string;
  status: string;
  outputJson: string;
  error?: { code: string; message: string } | null;
  metrics?: { durationMs: string | number } | null;
  disposition?: string;
}

interface RawClient extends grpc.Client {
  Execute(req: Record<string, unknown>, options: grpc.CallOptions, cb: grpc.requestCallback<RawExecuteResponse>): void;
  Health(req: Record<string, unknown>, options: grpc.CallOptions, cb: grpc.requestCallback<Record<string, unknown>>): void;
}

function rawClient(address: string): RawClient {
  const definition = protoLoader.loadSync(PROTO_PATH, { keepCase: false, longs: String, enums: String, defaults: true, oneofs: true });
  const pkg = grpc.loadPackageDefinition(definition) as unknown as {
    companyos: { execution: { v1: { ExecutionRuntime: new (a: string, c: grpc.ChannelCredentials, o?: Partial<grpc.ClientOptions>) => RawClient } } };
  };
  return new pkg.companyos.execution.v1.ExecutionRuntime(address, grpc.credentials.createInsecure(), workerClientOptions(address));
}

/** One raw Execute. `abandon` closes the channel the instant the request is
 *  written and never reads the response — a real dropped response, which is
 *  the scenario §33/§34 requires. */
function rawExecute(
  client: RawClient,
  request: { executionId: string; kind: string; workspaceId?: string; payload: Record<string, unknown>; timeoutMs?: number },
): Promise<RawExecuteResponse> & { cancel: () => void } {
  let call: { cancel: () => void } | undefined;
  const promise = new Promise<RawExecuteResponse>((resolvePromise, rejectPromise) => {
    call = client.Execute(
      {
        protocolVersion: EXECUTION_PROTOCOL_VERSION,
        executionId: request.executionId,
        kind: request.kind,
        workspaceId: request.workspaceId ?? "ws-test",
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

/** Starts the real worker and waits until it actually answers Health. */
async function startWorker(listenPort: number, capacity = 8): Promise<ChildProcess> {
  const child = spawn(BINARY, [], {
    env: {
      // Minimal environment: nothing but PATH and the documented variables.
      PATH: process.env.PATH ?? "",
      EXECUTION_RUNTIME_ADDR: `127.0.0.1:${listenPort}`,
      EXECUTION_RUNTIME_WORKSPACES: `ws-test=${root}`,
      EXECUTION_RUNTIME_MAX_CONCURRENCY: String(capacity),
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

/** SIGKILL — a real, uncatchable process death, not a graceful shutdown. */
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

before(async () => {
  binaryAvailable = await access(BINARY).then(() => true).catch(() => false);
  base = await mkdtemp(join(tmpdir(), "companyos-grpc-idem-"));
  root = join(base, "workspace");
  storePath = join(base, "execution-records.sqlite3");
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "a.txt"), "hello world\n");
  await writeFile(join(root, "b.txt"), "second file contents");
  if (!binaryAvailable) return;
  port = await freePort();
  server = await startWorker(port);
  adapter = new GrpcRustExecutionAdapter({ address: `127.0.0.1:${port}` });
});

after(async () => {
  adapter?.close();
  await killWorker(server);
  await rm(base, { recursive: true, force: true });
});

function requireBinary(t: { skip: (reason: string) => void }): boolean {
  if (binaryAvailable) return true;
  t.skip(`Rust worker binary not built at ${BINARY} — run: cargo build --release --manifest-path runtime-rs/Cargo.toml`);
  return false;
}

/* --- core contract over the wire (§59) ---------------------------------- */

describe("Rust idempotency over real gRPC (§59)", () => {
  it("reports a real execution-store readiness in Health (§45)", async (t) => {
    if (!requireBinary(t)) return;
    const health = await adapter.health();
    assert.equal(health.executionStoreReady, true, "the worker must report a CHECKED store readiness");
    assert.equal(health.ready, true);
    assert.ok(health.capabilities.includes("hash.files"));
    assert.ok(health.capabilities.includes("test.effect-counter"), "the seam is registered in the Rust build");
  });

  it("first execute is NEW; an identical duplicate REPLAYS", async (t) => {
    if (!requireBinary(t)) return;
    const request = { executionId: "g-first", kind: "hash.files" as const, workspaceId: "ws-test", payload: { paths: ["a.txt"] } };
    const first = (await adapter.execute(request)) as DispositionedResult;
    assert.equal(first.disposition, "NEW");
    assert.equal(first.status, "SUCCEEDED");

    const second = (await adapter.execute(request)) as DispositionedResult;
    assert.equal(second.disposition, "REPLAYED");
    assert.deepEqual(second.output, first.output);
  });

  it("same executionId with a different payload is a typed conflict (§38)", async (t) => {
    if (!requireBinary(t)) return;
    await adapter.execute({ executionId: "g-conflict", kind: "hash.files", workspaceId: "ws-test", payload: { paths: ["a.txt"] } });
    const clash = (await adapter.execute({
      executionId: "g-conflict",
      kind: "hash.files",
      workspaceId: "ws-test",
      payload: { paths: ["b.txt"] },
    })) as DispositionedResult;
    assert.equal(clash.disposition, "REFUSED");
    assert.equal(clash.error?.code, "EXECUTION_ID_CONFLICT");
    assert.equal(clash.output, undefined);
  });

  it("a terminal failure replays as that failure", async (t) => {
    if (!requireBinary(t)) return;
    const request = { executionId: "g-fail", kind: "hash.files" as const, workspaceId: "ws-test", payload: { paths: ["nope.txt"] } };
    const first = (await adapter.execute(request)) as DispositionedResult;
    assert.equal(first.status, "FAILED");
    assert.equal(first.error?.code, "INVALID_PATH");
    const second = (await adapter.execute(request)) as DispositionedResult;
    assert.equal(second.disposition, "REPLAYED");
    assert.equal(second.error?.code, "INVALID_PATH");
  });
});

/* --- the effect proof (§23/§37) ----------------------------------------- */

describe("duplicate suppression proven by a REAL side effect (§23/§37)", () => {
  it("a duplicate of an effectful execution produces exactly one effect", async (t) => {
    if (!requireBinary(t)) return;
    const client = rawClient(`127.0.0.1:${port}`);
    try {
      const payload = { counterPath: "effect-once.txt", holdMs: 0 };
      const first = await rawExecute(client, { executionId: "g-effect-once", kind: "test.effect-counter", payload });
      assert.equal(first.disposition, "EXECUTION_DISPOSITION_NEW");
      assert.equal(JSON.parse(first.outputJson).counter, 1);

      for (let i = 0; i < 5; i++) {
        const again = await rawExecute(client, { executionId: "g-effect-once", kind: "test.effect-counter", payload });
        assert.equal(again.disposition, "EXECUTION_DISPOSITION_REPLAYED");
        assert.equal(JSON.parse(again.outputJson).counter, 1);
      }
      // The REAL file is the authority, not the responses.
      assert.equal(await counterValue("effect-once.txt"), 1, "five duplicates must not have incremented the counter");
    } finally {
      client.close();
    }
  });

  it("50 concurrent duplicates over real gRPC produce exactly ONE effect (§37/§68 D)", async (t) => {
    if (!requireBinary(t)) return;
    const client = rawClient(`127.0.0.1:${port}`);
    try {
      // A real hold so the 50 requests genuinely overlap in the worker.
      const payload = { counterPath: "effect-race.txt", holdMs: 250 };
      const responses = await Promise.all(
        Array.from({ length: 50 }, () => rawExecute(client, { executionId: "g-effect-race", kind: "test.effect-counter", payload })),
      );

      const dispatched = responses.filter((r) => r.disposition === "EXECUTION_DISPOSITION_NEW");
      const suppressed = responses.filter(
        (r) => r.disposition === "EXECUTION_DISPOSITION_REPLAYED" || r.disposition === "EXECUTION_DISPOSITION_IN_PROGRESS",
      );
      assert.equal(dispatched.length, 1, "exactly one of 50 concurrent duplicates may dispatch");
      assert.equal(suppressed.length, 49);

      // The decisive assertion: read the persisted counter, not the responses.
      assert.equal(await counterValue("effect-race.txt"), 1, "the real counter file must show exactly one effect");
    } finally {
      client.close();
    }
  });
});

/* --- restart persistence (§35/§60) -------------------------------------- */

describe("persistence across a real process restart (§35/§60/§68 E)", () => {
  it("a terminal result survives SIGKILL + restart and replays without re-dispatch", async (t) => {
    if (!requireBinary(t)) return;
    const client = rawClient(`127.0.0.1:${port}`);
    let restarted: ChildProcess | null = null;
    try {
      const payload = { counterPath: "effect-restart.txt", holdMs: 0 };
      const first = await rawExecute(client, { executionId: "g-restart", kind: "test.effect-counter", payload });
      assert.equal(first.disposition, "EXECUTION_DISPOSITION_NEW");
      assert.equal(await counterValue("effect-restart.txt"), 1);
      client.close();

      // A real, uncatchable process death, then a genuinely new process over
      // the SAME store file.
      await killWorker(server);
      server = null;
      restarted = await startWorker(port);
      server = restarted;

      const afterRestart = rawClient(`127.0.0.1:${port}`);
      try {
        const replayed = await rawExecute(afterRestart, { executionId: "g-restart", kind: "test.effect-counter", payload });
        assert.equal(replayed.disposition, "EXECUTION_DISPOSITION_REPLAYED", "the record must have survived the restart");
        assert.equal(JSON.parse(replayed.outputJson).counter, 1);
        assert.equal(await counterValue("effect-restart.txt"), 1, "restart must not re-run the effect");
      } finally {
        afterRestart.close();
      }
    } catch (err) {
      client.close();
      throw err;
    }
  });

  it("a NON_IDEMPOTENT execution killed MID-FLIGHT yields UNKNOWN_OUTCOME, never a second effect (§36/§62)", async (t) => {
    if (!requireBinary(t)) return;
    // This is the single most important property in the slice. The worker is
    // SIGKILLed while the effect capability is genuinely mid-execution, after
    // it has claimed the record and BEFORE it can commit a terminal state.
    const client = rawClient(`127.0.0.1:${port}`);
    const payload = { counterPath: "effect-crash.txt", holdMs: 4_000 };

    // Fire and deliberately do not await: the process dies under it.
    const doomed = rawExecute(client, { executionId: "g-crash", kind: "test.effect-counter", payload }).catch(() => null);

    // Wait until the claim is genuinely on disk before killing, so the test
    // is deterministic rather than racing the worker.
    const deadline = Date.now() + 10_000;
    for (;;) {
      const db = new DatabaseSync(storePath, { readOnly: true });
      const row = db.prepare("select state from execution_records where execution_id = ?").get("g-crash") as { state: string } | undefined;
      db.close();
      if (row?.state === "STARTED") break;
      if (Date.now() > deadline) throw new Error("the worker never claimed g-crash");
      await new Promise((r) => setTimeout(r, 25));
    }

    await killWorker(server);
    server = null;
    await doomed;
    client.close();

    // The effect had not yet happened (the capability was still holding), so
    // the counter is 0. Whatever its value, the point is that it MUST NOT
    // change when the request is resubmitted.
    const before = await counterValue("effect-crash.txt");

    server = await startWorker(port);
    const afterRestart = rawClient(`127.0.0.1:${port}`);
    try {
      const answer = await rawExecute(afterRestart, { executionId: "g-crash", kind: "test.effect-counter", payload, timeoutMs: 10_000 });
      assert.equal(answer.disposition, "EXECUTION_DISPOSITION_UNKNOWN_OUTCOME");
      assert.equal(answer.error?.code, "EXECUTION_OUTCOME_UNKNOWN");
      assert.equal(await counterValue("effect-crash.txt"), before, "the effect must NOT have run a second time");
    } finally {
      afterRestart.close();
    }
  });

  it("an orphaned PURE execution IS safely re-executed after a crash (§61/§68 G)", async (t) => {
    if (!requireBinary(t)) return;
    // The mirror case: a replay-safe capability's orphaned record may re-run,
    // and the decision comes from capability metadata, not from optimism.
    const client = rawClient(`127.0.0.1:${port}`);
    const payload = { paths: ["a.txt"] };
    try {
      // The orphan's fingerprint must be exactly what the worker computes, or
      // the request would be read as a conflict rather than as the same one.
      // Rather than reimplement the Rust hash here, have the worker produce it:
      // run the identical payload once under a throwaway id and read the real
      // stored value back.
      const seed = await rawExecute(client, { executionId: "g-pure-seed", kind: "hash.files", payload });
      assert.equal(seed.disposition, "EXECUTION_DISPOSITION_NEW");

      const db = new DatabaseSync(storePath);
      const { request_fingerprint: fingerprint } = db
        .prepare("select request_fingerprint from execution_records where execution_id = ?")
        .get("g-pure-seed") as { request_fingerprint: string };
      // Now plant the orphan: the exact row a crash between claim and terminal
      // commit leaves behind, written through the real schema with the real
      // fingerprint and a runtime_instance_id that is not the live worker's.
      db.prepare(
        `insert into execution_records
           (execution_id, capability, request_fingerprint, state, duration_ms, started_at_ms,
            runtime_instance_id, protocol_version, idempotency_class)
         values ('g-pure-orphan', 'hash.files', ?, 'STARTED', 0, ?, 'a-dead-instance', ?, 'PURE')`,
      ).run(fingerprint, Date.now(), EXECUTION_PROTOCOL_VERSION);
      db.close();

      const recovered = await rawExecute(client, { executionId: "g-pure-orphan", kind: "hash.files", payload });
      assert.equal(recovered.disposition, "EXECUTION_DISPOSITION_NEW", "a PURE orphan is safe to re-run");
      assert.equal(JSON.parse(recovered.outputJson).fileCount, 1);

      // And its terminal record is now committed, so the next duplicate replays.
      const settled = await rawExecute(client, { executionId: "g-pure-orphan", kind: "hash.files", payload });
      assert.equal(settled.disposition, "EXECUTION_DISPOSITION_REPLAYED");
    } finally {
      client.close();
    }
  });
});

/* --- lost response / transport retry (§33/§34/§63) ---------------------- */

describe("lost response and transport retry (§33/§34/§63)", () => {
  it("a dropped response is recovered by re-sending the SAME executionId, with no second effect", async (t) => {
    if (!requireBinary(t)) return;
    // A long enough hold that the channel can be cut with certainty while the
    // capability is still running — the client provably cannot have read a
    // response that the server has not yet produced.
    const holdMs = 1_500;
    const payload = { counterPath: "effect-lost.txt", holdMs };

    // A dedicated channel that is destroyed while the call is in flight: the
    // worker executes and persists, the client never sees the answer. This is
    // a genuinely lost response, not a simulated flag.
    const doomedClient = rawClient(`127.0.0.1:${port}`);
    const inFlight = rawExecute(doomedClient, { executionId: "g-lost", kind: "test.effect-counter", payload });
    const lost = inFlight.catch(() => "dropped" as const);

    // Wait until the worker has actually claimed the execution, then cut the
    // call while the capability is still holding.
    const deadline = Date.now() + 10_000;
    for (;;) {
      const db = new DatabaseSync(storePath, { readOnly: true });
      const row = db.prepare("select state from execution_records where execution_id = ?").get("g-lost") as { state: string } | undefined;
      db.close();
      if (row?.state === "STARTED") break;
      if (Date.now() > deadline) throw new Error("the worker never claimed g-lost");
      await new Promise((r) => setTimeout(r, 10));
    }
    // Cancel the in-flight call and tear the channel down. The RPC ends for
    // the client with no response — exactly what a network partition or a
    // client crash between "server committed" and "client read" produces.
    inFlight.cancel();
    doomedClient.close();
    const observed = await lost;
    assert.equal(observed, "dropped", "the client must NOT have observed the response");

    // The worker carries on regardless — cancelling a channel does not cancel
    // the execution. Wait for its terminal record to actually land on disk.
    const settleBy = Date.now() + 15_000;
    for (;;) {
      const db = new DatabaseSync(storePath, { readOnly: true });
      const row = db.prepare("select state from execution_records where execution_id = ?").get("g-lost") as { state: string } | undefined;
      db.close();
      if (row && row.state !== "STARTED") break;
      if (Date.now() > settleBy) throw new Error("g-lost never reached a terminal state");
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(await counterValue("effect-lost.txt"), 1, "the worker really did execute the effect");

    // The retry path: the SAME executionId, from a fresh channel.
    const retryClient = rawClient(`127.0.0.1:${port}`);
    try {
      const replayed = await rawExecute(retryClient, { executionId: "g-lost", kind: "test.effect-counter", payload });
      assert.equal(replayed.disposition, "EXECUTION_DISPOSITION_REPLAYED");
      assert.equal(JSON.parse(replayed.outputJson).counter, 1);
      assert.equal(await counterValue("effect-lost.txt"), 1, "the retry must NOT have produced a second effect");
    } finally {
      retryClient.close();
    }
  });

  it("a job attempt's executionId is stable, so a transport retry replays (§32/§63)", async (t) => {
    if (!requireBinary(t)) return;
    const handler = createWorkspaceHashHandler({ runtime: adapter });
    const context = { jobId: "job-transport", attempt: 1, workerId: "w", isCancelled: () => false };
    const payload = { workspaceId: "ws-test", paths: ["a.txt"] };

    const first = await handler.execute(context, payload);
    assert.equal(first.status, "succeeded");

    // The SAME job attempt running again — what a control plane does when a
    // response was lost. The executionId is job:{jobId}:{attempt}, unchanged,
    // so the worker replays rather than re-executing.
    const retry = await handler.execute(context, payload);
    assert.equal(retry.status, "succeeded");
    assert.deepEqual(
      retry.status === "succeeded" ? retry.result?.aggregateSha256 : null,
      first.status === "succeeded" ? first.result?.aggregateSha256 : undefined,
      "the same attempt must produce the same answer",
    );
  });

  it("a NEW job attempt is a NEW execution, not a replay (§32/§64)", async (t) => {
    if (!requireBinary(t)) return;
    const handler = createWorkspaceHashHandler({ runtime: adapter });
    const payload = { workspaceId: "ws-test", paths: ["a.txt"] };

    const attempt1 = await handler.execute({ jobId: "job-attempts", attempt: 1, workerId: "w", isCancelled: () => false }, payload);
    const attempt2 = await handler.execute({ jobId: "job-attempts", attempt: 2, workerId: "w", isCancelled: () => false }, payload);
    assert.equal(attempt1.status, "succeeded");
    assert.equal(attempt2.status, "succeeded");

    // Two DISTINCT records exist: attempt 2 genuinely re-executed, because a
    // real terminal failure driving a retry must produce a real new execution.
    const db = new DatabaseSync(storePath, { readOnly: true });
    const rows = db
      .prepare("select execution_id from execution_records where execution_id like 'job:job-attempts:%' order by execution_id")
      .all() as { execution_id: string }[];
    db.close();
    assert.deepEqual(
      rows.map((r) => r.execution_id),
      ["job:job-attempts:1", "job:job-attempts:2"],
      "each job attempt owns its own execution id",
    );
  });

  it("a known terminal failure drives a NEW attempt with a NEW executionId (§64)", async (t) => {
    if (!requireBinary(t)) return;
    const handler = createWorkspaceHashHandler({ runtime: adapter });
    const payload = { workspaceId: "ws-test", paths: ["absent.txt"] };

    const attempt1 = await handler.execute({ jobId: "job-known-fail", attempt: 1, workerId: "w", isCancelled: () => false }, payload);
    assert.equal(attempt1.status, "failed");
    assert.equal(attempt1.status === "failed" && attempt1.code, "INVALID_PATH");

    // Attempt 2 is a genuinely new execution — NOT the replay of attempt 1's
    // stored failure. That distinction is what keeps job retry semantics and
    // transport retry semantics from collapsing into one another.
    const attempt2 = await handler.execute({ jobId: "job-known-fail", attempt: 2, workerId: "w", isCancelled: () => false }, payload);
    assert.equal(attempt2.status, "failed");

    const db = new DatabaseSync(storePath, { readOnly: true });
    const rows = db.prepare("select execution_id, state from execution_records where execution_id like 'job:job-known-fail:%'").all() as {
      execution_id: string;
      state: string;
    }[];
    db.close();
    assert.equal(rows.length, 2, "two attempts, two records");
    for (const row of rows) assert.equal(row.state, "FAILED");
  });
});

/* --- secret safety (§39/§67) -------------------------------------------- */

describe("the Rust execution-record store is not a secret archive (§39/§67)", () => {
  it("contains no hashed file contents anywhere in the real database file", async (t) => {
    if (!requireBinary(t)) return;
    const canary = "CANARY-SLICE10-RUST-4e91c07a-do-not-persist";
    await mkdir(join(root, "vault"), { recursive: true });
    await writeFile(join(root, "vault", "token.txt"), `${canary}\n`);

    const result = (await adapter.execute({
      executionId: "g-canary",
      kind: "hash.files",
      workspaceId: "ws-test",
      payload: { paths: ["vault/token.txt"] },
    })) as DispositionedResult;
    assert.equal(result.status, "SUCCEEDED");

    for (const suffix of ["", "-wal", "-shm"]) {
      const bytes = await readFile(`${storePath}${suffix}`).catch(() => null);
      if (!bytes) continue;
      assert.ok(!bytes.includes(canary), `hashed file contents must never appear in ${storePath}${suffix}`);
    }

    // The request itself is kept only as a one-way fingerprint (§40).
    const db = new DatabaseSync(storePath, { readOnly: true });
    const row = db.prepare("select request_fingerprint, capability from execution_records where execution_id = ?").get("g-canary") as {
      request_fingerprint: string;
      capability: string;
    };
    db.close();
    assert.match(row.request_fingerprint, /^[0-9a-f]{64}$/);
    assert.equal(row.capability, "hash.files");
  });
});
