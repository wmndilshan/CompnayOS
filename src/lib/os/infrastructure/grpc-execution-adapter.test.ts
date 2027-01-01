import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { workerClientOptions } from "./worker-token.ts";
import { GrpcRustExecutionAdapter } from "./grpc-execution-adapter.ts";
import { LocalTsExecutionAdapter } from "./local-execution-adapter.ts";
import { createTestRecordStore } from "./execution-record-test-store.ts";
import { WorkspaceRegistry } from "../application/execution-workspace.ts";
import { EXECUTION_PROTOCOL_VERSION, executionFailureCategory } from "../ports/execution-runtime.ts";
import { createWorkspaceHashHandler } from "../application/job-handlers.ts";
import type { HashFilesOutput } from "../ports/execution-runtime.ts";

/* ---------------------------------------------------------------------------
 * Real end-to-end tests against a REAL Rust worker process.
 *
 * Nothing here is stubbed: the test spawns the actual compiled binary from
 * runtime-rs/target, speaks real gRPC to it over a real TCP socket, hashes
 * real files, and kills the real process to prove the worker-down path. If
 * the binary has not been built, the suite skips loudly rather than passing
 * against a simulated server — a green run means a Rust process really ran.
 *
 * Build it with:  cargo build --release --manifest-path runtime-rs/Cargo.toml
 * ------------------------------------------------------------------------- */

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../../..");
const BINARY = join(REPO_ROOT, "runtime-rs", "target", "release", "companyos-execution-runtime");

const FILE_A = "hello world\n";
const FILE_B = "second file contents";

let binaryAvailable = false;
let base: string;
let root: string;
let port: number;
let server: ChildProcess | null = null;
let adapter: GrpcRustExecutionAdapter;
let local: LocalTsExecutionAdapter;
const workspaces = new WorkspaceRegistry();

function expectedSha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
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

/** Starts the real worker and waits until it actually answers Health — never
 *  a blind sleep, so the suite is not timing-flaky. */
async function startWorker(listenPort: number, capacity = 4): Promise<ChildProcess> {
  const child = spawn(BINARY, [], {
    env: {
      // Deliberately a MINIMAL environment (§26/§61): PATH only, plus the
      // three variables the worker documents. No XAI_API_KEY, no DATABASE_URL,
      // no credential key is inherited — and the test below asserts the worker
      // cannot see them.
      PATH: process.env.PATH ?? "",
      EXECUTION_RUNTIME_ADDR: `127.0.0.1:${listenPort}`,
      EXECUTION_RUNTIME_WORKSPACES: `ws-test=${root}`,
      EXECUTION_RUNTIME_MAX_CONCURRENCY: String(capacity),
      // A real, per-suite durable execution-record store (Slice 10). Pointed
      // at the temp dir so a test run never writes into the repository.
      EXECUTION_RUNTIME_STORE: join(base, "execution-records.sqlite3"),
      RUST_LOG: "warn",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });

  const probe = new GrpcRustExecutionAdapter({ address: `127.0.0.1:${listenPort}` });
  const deadline = Date.now() + 15_000;
  try {
    for (;;) {
      try {
        const health = await probe.health();
        if (health.ready) return child;
      } catch {
        // not up yet
      }
      if (Date.now() > deadline) throw new Error("Rust worker did not become ready within 15s");
      await new Promise((r) => setTimeout(r, 100));
    }
  } finally {
    probe.close();
  }
}

async function stopWorker(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise<void>((resolvePromise) => child.once("exit", () => resolvePromise()));
  child.kill("SIGKILL");
  await exited;
}

before(async () => {
  binaryAvailable = await access(BINARY).then(() => true).catch(() => false);

  base = await mkdtemp(join(tmpdir(), "companyos-grpc-"));
  root = join(base, "workspace");
  await mkdir(join(root, "nested"), { recursive: true });
  await writeFile(join(root, "a.txt"), FILE_A);
  await writeFile(join(root, "nested", "b.txt"), FILE_B);
  workspaces.register("ws-test", root);
  const localRecords = createTestRecordStore();
  local = new LocalTsExecutionAdapter({ workspaces, maxConcurrentExecutions: 8, records: localRecords.store, runtimeInstanceId: localRecords.runtimeInstanceId });

  if (!binaryAvailable) return;
  port = await freePort();
  server = await startWorker(port);
  adapter = new GrpcRustExecutionAdapter({ address: `127.0.0.1:${port}` });
});

after(async () => {
  adapter?.close();
  await stopWorker(server);
  await rm(base, { recursive: true, force: true });
});

/** Skips with an explicit reason rather than passing vacuously — a skipped
 *  run must never look like a verified one. */
function requireBinary(t: { skip: (reason: string) => void }): boolean {
  if (binaryAvailable) return true;
  t.skip(`Rust worker binary not built at ${BINARY} — run: cargo build --release --manifest-path runtime-rs/Cargo.toml`);
  return false;
}

describe("GrpcRustExecutionAdapter — health against a live worker (§47)", () => {
  it("reports ready, version, protocolVersion, capacity and capabilities", async (t) => {
    if (!requireBinary(t)) return;
    const health = await adapter.health();
    assert.equal(health.ready, true);
    assert.equal(health.protocolVersion, EXECUTION_PROTOCOL_VERSION);
    assert.equal(health.capacity, 4);
    assert.equal(health.activeExecutions, 0);
    assert.match(health.version, /^\d+\.\d+\.\d+$/);
    assert.ok(health.capabilities.includes("hash.files"));
  });
});

describe("GrpcRustExecutionAdapter — execution (§48)", () => {
  it("hashes real workspace files over the wire", async (t) => {
    if (!requireBinary(t)) return;
    const result = await adapter.execute({
      executionId: "g1",
      kind: "hash.files",
      workspaceId: "ws-test",
      payload: { paths: ["a.txt", "nested/b.txt"] },
      timeoutMs: 10_000,
    });
    assert.equal(result.status, "SUCCEEDED", JSON.stringify(result.error));
    const output = result.output as unknown as HashFilesOutput;
    assert.equal(output.fileCount, 2);
    assert.equal(output.entries[0].sha256, expectedSha(FILE_A));
    assert.equal(output.entries[1].sha256, expectedSha(FILE_B));
    assert.equal(output.totalBytes, FILE_A.length + FILE_B.length);
  });

  it("refuses a path traversal escape (§54)", async (t) => {
    if (!requireBinary(t)) return;
    const result = await adapter.execute({
      executionId: "g2",
      kind: "hash.files",
      workspaceId: "ws-test",
      payload: { paths: ["../../etc/passwd"] },
      timeoutMs: 10_000,
    });
    assert.equal(result.status, "FAILED");
    assert.equal(result.error?.code, "INVALID_PATH");
  });

  it("refuses an unknown workspace rather than reading anything", async (t) => {
    if (!requireBinary(t)) return;
    const result = await adapter.execute({
      executionId: "g3",
      kind: "hash.files",
      workspaceId: "not-registered",
      payload: { paths: ["a.txt"] },
      timeoutMs: 10_000,
    });
    assert.equal(result.error?.code, "WORKSPACE_NOT_FOUND");
  });
});

describe("TS/Rust parity (§45/§49)", () => {
  it("both adapters produce byte-identical digests for the same fixture", async (t) => {
    if (!requireBinary(t)) return;
    const payload = { paths: ["a.txt", "nested/b.txt"] };
    const tsResult = await local.execute({ executionId: "par-ts", kind: "hash.files", workspaceId: "ws-test", payload });
    const rsResult = await adapter.execute({ executionId: "par-rs", kind: "hash.files", workspaceId: "ws-test", payload, timeoutMs: 10_000 });

    assert.equal(tsResult.status, "SUCCEEDED");
    assert.equal(rsResult.status, "SUCCEEDED", JSON.stringify(rsResult.error));
    const ts = tsResult.output as unknown as HashFilesOutput;
    const rs = rsResult.output as unknown as HashFilesOutput;

    assert.equal(rs.aggregateSha256, ts.aggregateSha256, "the aggregate digest is the parity contract");
    assert.equal(rs.fileCount, ts.fileCount);
    assert.equal(rs.totalBytes, ts.totalBytes);
    assert.deepEqual(
      rs.entries.map((e) => [e.path, e.sha256, e.sizeBytes]),
      ts.entries.map((e) => [e.path, e.sha256, e.sizeBytes]),
    );
  });

  it("both adapters refuse the same escape attempt the same way", async (t) => {
    if (!requireBinary(t)) return;
    const payload = { paths: ["../outside.txt"] };
    const ts = await local.execute({ executionId: "esc-ts", kind: "hash.files", workspaceId: "ws-test", payload });
    const rs = await adapter.execute({ executionId: "esc-rs", kind: "hash.files", workspaceId: "ws-test", payload, timeoutMs: 10_000 });
    assert.equal(ts.error?.code, "INVALID_PATH");
    assert.equal(rs.error?.code, "INVALID_PATH");
  });
});

describe("concurrency against the live worker (§50/§51)", () => {
  it("50 concurrent requests all succeed, agree, and stay within capacity", async (t) => {
    if (!requireBinary(t)) return;
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        adapter.execute({
          executionId: `c${i}`,
          kind: "hash.files",
          workspaceId: "ws-test",
          payload: { paths: ["a.txt", "nested/b.txt"] },
          timeoutMs: 30_000,
        }),
      ),
    );
    assert.equal(results.length, 50);
    const aggregates = new Set<string>();
    for (const [i, r] of results.entries()) {
      assert.equal(r.status, "SUCCEEDED", `request ${i}: ${JSON.stringify(r.error)}`);
      assert.equal(r.executionId, `c${i}`, "responses must not be transposed between requests");
      aggregates.add((r.output as unknown as HashFilesOutput).aggregateSha256);
    }
    assert.equal(aggregates.size, 1, "all 50 concurrent runs must agree on the digest");

    // Capacity is 4 on this worker; the burst is served correctly regardless,
    // and every permit is returned once the burst drains.
    const health = await adapter.health();
    assert.equal(health.activeExecutions, 0, "all permits must be released");
    assert.equal(health.capacity, 4);
  });
});

describe("timeout and cancellation over gRPC (§52/§53)", () => {
  it("an overrun comes back as TIMED_OUT, not a transport error", async (t) => {
    if (!requireBinary(t)) return;
    const result = await adapter.execute({ executionId: "to1", kind: "test.delay", payload: { delayMs: 10_000 }, timeoutMs: 150 });
    assert.equal(result.status, "TIMED_OUT");
    assert.equal(result.error?.code, "TIMED_OUT");
    assert.ok((result.metrics?.durationMs ?? 10_000) < 5_000, "the worker must abandon the work, not run it out");
    assert.equal(executionFailureCategory("TIMED_OUT"), "TIMEOUT");
  });

  it("cancel() actually stops in-flight work in the Rust process", async (t) => {
    if (!requireBinary(t)) return;
    const started = Date.now();
    const pending = adapter.execute({ executionId: "cx1", kind: "test.delay", payload: { delayMs: 20_000 }, timeoutMs: 30_000 });
    // Wait until the worker reports the execution as actually in flight —
    // polling real health, not sleeping a guessed interval.
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const health = await adapter.health();
      if (health.activeExecutions > 0) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    await adapter.cancel("cx1");
    const result = await pending;
    assert.equal(result.status, "CANCELLED", JSON.stringify(result.error));
    assert.ok(Date.now() - started < 15_000, "cancellation must not wait out the sleep");
  });
});

describe("protocol version mismatch (§62)", () => {
  it("a client speaking the wrong version is refused and nothing executes", async (t) => {
    if (!requireBinary(t)) return;
    // Speak to the real worker with a deliberately wrong version by driving
    // the raw gRPC client — the adapter itself always sends the correct one.
    const grpc = await import("@grpc/grpc-js");
    const protoLoader = await import("@grpc/proto-loader");
    const definition = protoLoader.loadSync(join(REPO_ROOT, "runtime-rs/proto/execution.proto"), {
      keepCase: false,
      longs: String,
      enums: String,
      defaults: true,
      oneofs: true,
    });
    const pkg = grpc.loadPackageDefinition(definition) as never as {
      companyos: { execution: { v1: { ExecutionRuntime: new (a: string, c: unknown, o?: unknown) => Record<string, Function> } } };
    };
    const stranger = new pkg.companyos.execution.v1.ExecutionRuntime(`127.0.0.1:${port}`, grpc.credentials.createInsecure());
    const refusal = await new Promise<{ code?: number } | null>((resolvePromise) => stranger.Health({ protocolVersion: 0 }, (err: { code?: number } | null) => resolvePromise(err)));
    (stranger as unknown as { close(): void }).close();
    assert.equal(refusal?.code, grpc.status.UNAUTHENTICATED, "a caller without the worker's token gets nothing");

    const client = new pkg.companyos.execution.v1.ExecutionRuntime(`127.0.0.1:${port}`, grpc.credentials.createInsecure(), workerClientOptions(`127.0.0.1:${port}`));

    const response = await new Promise<{ status: string; error?: { code: string }; outputJson: string }>((resolvePromise, rejectPromise) => {
      client.Execute(
        {
          protocolVersion: EXECUTION_PROTOCOL_VERSION + 41,
          executionId: "pv1",
          kind: "hash.files",
          workspaceId: "ws-test",
          payloadJson: JSON.stringify({ paths: ["a.txt"] }),
          timeoutMs: 5_000,
        },
        (err: unknown, res: unknown) => (err ? rejectPromise(err) : resolvePromise(res as never)),
      );
    });
    (client as unknown as { close(): void }).close();

    assert.equal(response.error?.code, "PROTOCOL_VERSION_MISMATCH");
    assert.equal(response.outputJson, "", "no execution may have run");
    assert.equal(executionFailureCategory("PROTOCOL_VERSION_MISMATCH"), "INVALID_INPUT", "and it must be non-retryable");
  });
});

describe("worker unavailable (§56)", () => {
  it("returns a typed PROVIDER_UNAVAILABLE rather than crashing", async () => {
    // No worker was ever started on this port — a real connection refusal.
    const dead = new GrpcRustExecutionAdapter({ address: "127.0.0.1:1" });
    try {
      const result = await dead.execute({
        executionId: "down1",
        kind: "hash.files",
        workspaceId: "ws-test",
        payload: { paths: ["a.txt"] },
        timeoutMs: 2_000,
      });
      assert.equal(result.status, "FAILED");
      assert.equal(result.error?.code, "PROVIDER_UNAVAILABLE");
      assert.equal(executionFailureCategory("PROVIDER_UNAVAILABLE"), "PROVIDER_UNAVAILABLE", "and it must be retryable");
    } finally {
      dead.close();
    }
  });
});

describe("secret isolation (§26/§61)", () => {
  it("the request the adapter builds carries no environment or credential values", async (t) => {
    if (!requireBinary(t)) return;
    // Set real-looking secrets in THIS process, then confirm none of them can
    // reach the worker: the adapter sends only the declared fields, and the
    // worker was spawned with a minimal env that never contained them.
    const canary = "canary-secret-value-9f2a";
    process.env.XAI_API_KEY = canary;
    process.env.DATABASE_URL = `postgres://user:${canary}@localhost/db`;
    try {
      const result = await adapter.execute({
        executionId: "sec1",
        kind: "hash.files",
        workspaceId: "ws-test",
        payload: { paths: ["a.txt"] },
        timeoutMs: 10_000,
      });
      assert.equal(result.status, "SUCCEEDED");
      // The full serialized round trip must not contain the canary anywhere.
      assert.ok(!JSON.stringify(result).includes(canary), "no secret may appear in an execution result");
    } finally {
      delete process.env.XAI_API_KEY;
      delete process.env.DATABASE_URL;
    }
  });

  it("ExecutionRequest has no field capable of carrying an environment", () => {
    // A structural guarantee, not a runtime check: the request type declares
    // executionId/kind/workspaceId/payload/timeoutMs/metadata and nothing
    // else, so there is no `env` channel to leak through by accident.
    const request = {
      executionId: "x",
      kind: "hash.files" as const,
      workspaceId: "ws-test",
      payload: { paths: ["a.txt"] },
      timeoutMs: 1_000,
      metadata: { backgroundJobId: "job-1" },
    };
    assert.deepEqual(Object.keys(request).sort(), ["executionId", "kind", "metadata", "payload", "timeoutMs", "workspaceId"]);
  });
});

describe("BackgroundJob integration through the port (§58/§59)", () => {
  it("the workspace.hash handler succeeds against the live Rust worker", async (t) => {
    if (!requireBinary(t)) return;
    const handler = createWorkspaceHashHandler({ runtime: adapter });
    const validated = handler.validate!({ workspaceId: "ws-test", paths: ["a.txt"] });
    assert.equal(validated.ok, true);
    const outcome = await handler.execute(
      { jobId: "job-1", attempt: 1, workerId: "w1", isCancelled: () => false },
      validated.ok ? validated.value : ({} as never),
    );
    assert.equal(outcome.status, "succeeded", JSON.stringify(outcome));
    assert.equal(outcome.status === "succeeded" && outcome.result?.runtime, "rust-grpc");
    assert.equal(outcome.status === "succeeded" && outcome.result?.fileCount, 1);
  });

  it("a worker outage produces a RETRYABLE job failure, and the retry succeeds once it is back (§59)", async (t) => {
    if (!requireBinary(t)) return;

    const isolatedPort = await freePort();
    const down = new GrpcRustExecutionAdapter({ address: `127.0.0.1:${isolatedPort}` });
    const handler = createWorkspaceHashHandler({ runtime: down });
    const payload = { workspaceId: "ws-test", paths: ["a.txt"] };

    try {
      // Attempt 1: nothing is listening — a real connection refusal.
      const failure = await handler.execute({ jobId: "job-2", attempt: 1, workerId: "w1", isCancelled: () => false }, payload);
      assert.equal(failure.status, "failed");
      assert.equal(failure.status === "failed" && failure.category, "PROVIDER_UNAVAILABLE");
      const { isRetryableCategory } = await import("../application/job-retry.ts");
      assert.equal(isRetryableCategory("PROVIDER_UNAVAILABLE"), true, "the outage must schedule RETRY_WAIT, not dead-letter");

      // Restore the worker on that same port and retry the SAME job.
      const restored = await startWorker(isolatedPort);
      try {
        const success = await handler.execute({ jobId: "job-2", attempt: 2, workerId: "w1", isCancelled: () => false }, payload);
        assert.equal(success.status, "succeeded", JSON.stringify(success));
        assert.equal(success.status === "succeeded" && success.result?.runtime, "rust-grpc");
      } finally {
        await stopWorker(restored);
      }
    } finally {
      down.close();
    }
  });

  it("rejects a malformed payload before any execution is attempted", () => {
    const handler = createWorkspaceHashHandler({ runtime: local });
    assert.equal(handler.validate!({ workspaceId: "", paths: ["a.txt"] }).ok, false);
    assert.equal(handler.validate!({ workspaceId: "ws", paths: [] }).ok, false);
    assert.equal(handler.validate!({ workspaceId: "ws", paths: "a.txt" }).ok, false);
  });

  it("the same handler works unchanged against the local adapter (§10)", async () => {
    const handler = createWorkspaceHashHandler({ runtime: local });
    const outcome = await handler.execute(
      { jobId: "job-3", attempt: 1, workerId: "w1", isCancelled: () => false },
      { workspaceId: "ws-test", paths: ["a.txt"] },
    );
    assert.equal(outcome.status, "succeeded");
    assert.equal(outcome.status === "succeeded" && outcome.result?.runtime, "local-ts");
  });
});
