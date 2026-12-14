import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { LocalTsExecutionAdapter, aggregateHash, sha256File } from "./local-execution-adapter.ts";
import { createTestRecordStore } from "./execution-record-test-store.ts";
import { WorkspaceRegistry, isWithinRoot, resolveWorkspacePath } from "../application/execution-workspace.ts";
import { EXECUTION_PROTOCOL_VERSION, executionFailureCategory, executionEventForStatus } from "../ports/execution-runtime.ts";
import type { HashFilesOutput } from "../ports/execution-runtime.ts";

/* Real fixtures on the real filesystem — every assertion below is against
 * bytes actually written and hashed, never a stubbed digest. */

let root: string;
let outside: string;
let adapter: LocalTsExecutionAdapter;
let records: ReturnType<typeof createTestRecordStore>;
const workspaces = new WorkspaceRegistry();

const FILE_A = "hello world\n";
const FILE_B = "second file contents";

function expectedSha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

before(async () => {
  const base = await mkdtemp(join(tmpdir(), "companyos-exec-"));
  root = join(base, "workspace");
  outside = join(base, "outside");
  await mkdir(join(root, "nested"), { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(root, "a.txt"), FILE_A);
  await writeFile(join(root, "nested", "b.txt"), FILE_B);
  await writeFile(join(outside, "secret.txt"), "do not read me");
  await symlink(join(outside, "secret.txt"), join(root, "escape-link.txt"));
  workspaces.register("ws-test", root);
  records = createTestRecordStore();
  adapter = new LocalTsExecutionAdapter({ workspaces, maxConcurrentExecutions: 4, records: records.store, runtimeInstanceId: records.runtimeInstanceId });
});

after(async () => {
  await rm(join(root, ".."), { recursive: true, force: true });
});

describe("resolveWorkspacePath — lexical containment (§28)", () => {
  it("accepts a plain relative path", () => {
    const r = resolveWorkspacePath("/ws", "a/b.txt");
    assert.equal(r.ok, true);
    assert.equal(r.ok && r.absolutePath, "/ws/a/b.txt");
  });

  it("rejects a traversal escape", () => {
    const r = resolveWorkspacePath("/ws", "../../etc/passwd");
    assert.deepEqual(r, { ok: false, reason: "ESCAPES_ROOT" });
  });

  it("rejects an absolute path", () => {
    assert.deepEqual(resolveWorkspacePath("/ws", "/etc/passwd"), { ok: false, reason: "ABSOLUTE_PATH" });
  });

  it("rejects a NUL byte and an empty path", () => {
    assert.deepEqual(resolveWorkspacePath("/ws", "a\0b"), { ok: false, reason: "NUL_BYTE" });
    assert.deepEqual(resolveWorkspacePath("/ws", ""), { ok: false, reason: "EMPTY_PATH" });
  });

  it("allows a traversal that stays inside the root", () => {
    const r = resolveWorkspacePath("/ws", "a/../b.txt");
    assert.equal(r.ok && r.absolutePath, "/ws/b.txt");
  });

  it("does not treat a sibling prefix directory as inside the root", () => {
    assert.equal(isWithinRoot("/ws", "/ws-evil/x"), false);
    assert.equal(isWithinRoot("/ws", "/ws/x"), true);
    assert.equal(isWithinRoot("/ws", "/ws"), true);
  });
});

describe("LocalTsExecutionAdapter — hash.files (§46/§55)", () => {
  it("computes real sha256 digests for workspace files", async () => {
    const result = await adapter.execute({
      executionId: "e1",
      kind: "hash.files",
      workspaceId: "ws-test",
      payload: { paths: ["a.txt", "nested/b.txt"] },
    });
    assert.equal(result.status, "SUCCEEDED", JSON.stringify(result.error));
    const output = result.output as unknown as HashFilesOutput;
    assert.equal(output.fileCount, 2);
    assert.equal(output.totalBytes, FILE_A.length + FILE_B.length);
    assert.equal(output.entries[0].sha256, expectedSha(FILE_A));
    assert.equal(output.entries[1].sha256, expectedSha(FILE_B));
    assert.equal(output.aggregateSha256, aggregateHash(output.entries));
    assert.ok((result.metrics?.durationMs ?? -1) >= 0);
  });

  it("the aggregate is order-independent", async () => {
    const forward = await adapter.execute({ executionId: "e2", kind: "hash.files", workspaceId: "ws-test", payload: { paths: ["a.txt", "nested/b.txt"] } });
    const reverse = await adapter.execute({ executionId: "e3", kind: "hash.files", workspaceId: "ws-test", payload: { paths: ["nested/b.txt", "a.txt"] } });
    const f = forward.output as unknown as HashFilesOutput;
    const r = reverse.output as unknown as HashFilesOutput;
    assert.equal(f.aggregateSha256, r.aggregateSha256);
  });

  it("rejects a path traversal escape (§54)", async () => {
    const result = await adapter.execute({
      executionId: "e4",
      kind: "hash.files",
      workspaceId: "ws-test",
      payload: { paths: ["../outside/secret.txt"] },
    });
    assert.equal(result.status, "FAILED");
    assert.equal(result.error?.code, "INVALID_PATH");
  });

  it("rejects a symlink that points outside the workspace", async () => {
    const result = await adapter.execute({
      executionId: "e5",
      kind: "hash.files",
      workspaceId: "ws-test",
      payload: { paths: ["escape-link.txt"] },
    });
    assert.equal(result.status, "FAILED");
    assert.equal(result.error?.code, "INVALID_PATH");
  });

  it("rejects an unregistered workspace rather than defaulting to cwd", async () => {
    const result = await adapter.execute({ executionId: "e6", kind: "hash.files", workspaceId: "ws-nope", payload: { paths: ["a.txt"] } });
    assert.equal(result.error?.code, "WORKSPACE_NOT_FOUND");
  });

  it("rejects a malformed payload", async () => {
    const result = await adapter.execute({ executionId: "e7", kind: "hash.files", workspaceId: "ws-test", payload: { paths: "a.txt" } });
    assert.equal(result.error?.code, "INVALID_INPUT");
  });

  it("rejects an unsupported capability id", async () => {
    // An id no build registers. This previously used `repository.scan` (made
    // real in Slice 12) and then `process.exec` (made real in Slice 13), so it
    // now names something genuinely unregistered rather than weakening the
    // assertion each time a capability lands.
    const result = await adapter.execute({
      executionId: "e8",
      kind: "git.commit" as never,
      workspaceId: "ws-test",
      payload: {},
    });
    assert.equal(result.error?.code, "UNSUPPORTED_CAPABILITY");
  });

  /* --- process.exec parity decision (Slice 13 §53/§54) ---------------- */

  it("refuses process.exec with a typed, explanatory UNSUPPORTED_CAPABILITY", async () => {
    // A deliberate asymmetry, not an omission. Process supervision —
    // process-group creation, TERM/KILL escalation across a whole tree,
    // non-deadlocking pipe drainage, reaping — lives in ONE implementation, in
    // Rust. A second TypeScript implementation would be two chances to get
    // signal handling subtly wrong, and a silent divergence there is a
    // security bug rather than a parity bug.
    const result = await adapter.execute({
      executionId: "px-local",
      kind: "process.exec",
      workspaceId: "ws-test",
      payload: { program: "node", args: ["-e", "0"] },
    });
    assert.equal(result.error?.code, "UNSUPPORTED_CAPABILITY");
    assert.equal(result.disposition, "REFUSED");
    assert.match(result.error?.message ?? "", /Rust execution runtime/, "the refusal must say WHERE it is implemented");
    assert.equal(result.output, undefined);
  });

  it("does not advertise process.exec in health — no silent fallback (§98)", async () => {
    // Health must be truthful: a caller that checks `capabilities` before
    // sending must not be told this runtime handles process.exec and then be
    // refused by it.
    const health = await adapter.health();
    assert.ok(!health.capabilities.includes("process.exec"));
    assert.ok(health.capabilities.includes("hash.files"));
    assert.ok(health.capabilities.includes("repository.scan"));
  });

  it("a refused process.exec writes NO durable execution record", async () => {
    // The refusal happens before the durable claim, so a capability this
    // adapter can never perform leaves no row that a later, Rust-backed run of
    // the same id would collide with.
    await adapter.execute({
      executionId: "px-local-no-record",
      kind: "process.exec",
      workspaceId: "ws-test",
      payload: { program: "node", args: [] },
    });
    assert.equal(await records.store.load("px-local-no-record"), null);
  });

  it("rejects every id this build does not register, without fuzzy matching", async () => {
    // Exact match only: a near-miss of a REAL capability id must not resolve
    // to it. Guards against a future registry gaining prefix/case tolerance.
    for (const kind of ["repository", "repository.scan.extra", "REPOSITORY.SCAN", "hash", "git.commit"]) {
      const result = await adapter.execute({
        executionId: `unregistered-${kind}`,
        kind: kind as never,
        workspaceId: "ws-test",
        payload: {},
      });
      assert.equal(result.error?.code, "UNSUPPORTED_CAPABILITY", `${kind} must be refused`);
      assert.equal(result.output, undefined, `${kind} must not produce output`);
    }
  });
});

describe("LocalTsExecutionAdapter — timeout and cancellation (§52/§53)", () => {
  it("maps an overrun to TIMED_OUT", async () => {
    const result = await adapter.execute({ executionId: "t1", kind: "test.delay", payload: { delayMs: 5_000 }, timeoutMs: 40 });
    assert.equal(result.status, "TIMED_OUT");
    assert.equal(result.error?.code, "TIMED_OUT");
  });

  it("cancel() stops an in-flight execution and yields CANCELLED", async () => {
    const pending = adapter.execute({ executionId: "c1", kind: "test.delay", payload: { delayMs: 5_000 }, timeoutMs: 10_000 });
    // Yield to the event loop so the delay is actually registered before cancelling.
    await new Promise((r) => setImmediate(r));
    await adapter.cancel("c1");
    const result = await pending;
    assert.equal(result.status, "CANCELLED");
    assert.ok((result.metrics?.durationMs ?? 10_000) < 4_000, "cancellation must not wait out the full delay");
  });

  it("cancel() on an unknown execution id is a no-op, not a throw", async () => {
    await adapter.cancel("nonexistent");
  });
});

describe("LocalTsExecutionAdapter — bounded concurrency (§50/§51)", () => {
  it("50 concurrent hash requests all complete with identical, uncorrupted results", async () => {
    const boundedRecords = createTestRecordStore();
    const bounded = new LocalTsExecutionAdapter({ workspaces, maxConcurrentExecutions: 4, records: boundedRecords.store, runtimeInstanceId: boundedRecords.runtimeInstanceId });
    const requests = Array.from({ length: 50 }, (_, i) =>
      bounded.execute({ executionId: `p${i}`, kind: "hash.files", workspaceId: "ws-test", payload: { paths: ["a.txt", "nested/b.txt"] } }),
    );
    const results = await Promise.all(requests);
    assert.equal(results.length, 50);
    const aggregates = new Set(results.map((r) => (r.output as unknown as HashFilesOutput).aggregateSha256));
    assert.equal(aggregates.size, 1, "all 50 concurrent runs must agree on the digest");
    for (const [i, r] of results.entries()) {
      assert.equal(r.status, "SUCCEEDED");
      assert.equal(r.executionId, `p${i}`, "results must not be transposed between requests");
    }
    const health = await bounded.health();
    assert.equal(health.activeExecutions, 0, "capacity must be fully released after the burst");
  });

  it("never exceeds the configured capacity", async () => {
    const capacity = 3;
    const boundedRecords = createTestRecordStore();
    const bounded = new LocalTsExecutionAdapter({ workspaces, maxConcurrentExecutions: capacity, records: boundedRecords.store, runtimeInstanceId: boundedRecords.runtimeInstanceId });
    let peak = 0;
    const sampler = setInterval(async () => {
      const h = await bounded.health();
      peak = Math.max(peak, h.activeExecutions);
    }, 2);
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => bounded.execute({ executionId: `q${i}`, kind: "test.delay", payload: { delayMs: 15 } })),
    );
    clearInterval(sampler);
    assert.ok(peak <= capacity, `observed ${peak} concurrent executions, capacity is ${capacity}`);
    assert.ok(peak > 0, "sampler must have observed at least some in-flight work");
  });
});

describe("LocalTsExecutionAdapter — health (§31/§47)", () => {
  it("reports real, non-invented fields", async () => {
    const health = await adapter.health();
    assert.equal(health.ready, true);
    assert.equal(health.protocolVersion, EXECUTION_PROTOCOL_VERSION);
    assert.equal(health.capacity, 4);
    assert.ok(health.capabilities.includes("hash.files"));
    assert.match(health.version, /^\d+\.\d+\.\d+$/);
  });
});

describe("failure mapping into the existing job taxonomy (§33)", () => {
  it("maps each execution error code to an existing JobFailureCategory", () => {
    assert.equal(executionFailureCategory("TIMED_OUT"), "TIMEOUT");
    assert.equal(executionFailureCategory("PROVIDER_UNAVAILABLE"), "PROVIDER_UNAVAILABLE");
    assert.equal(executionFailureCategory("INVALID_PATH"), "INVALID_INPUT");
    assert.equal(executionFailureCategory("PROTOCOL_VERSION_MISMATCH"), "INVALID_INPUT");
    assert.equal(executionFailureCategory("RESOURCE_BUSY"), "TRANSIENT");
    assert.equal(executionFailureCategory("INTERNAL"), "WORKER_CRASH");
  });

  it("maps status to the right control-plane event name (§39)", () => {
    assert.equal(executionEventForStatus("SUCCEEDED"), "execution.runtime.completed");
    assert.equal(executionEventForStatus("CANCELLED"), "execution.runtime.cancelled");
    assert.equal(executionEventForStatus("TIMED_OUT"), "execution.runtime.failed");
    assert.equal(executionEventForStatus("FAILED"), "execution.runtime.failed");
  });
});

describe("sha256File — real digest of real bytes", () => {
  it("matches a directly computed digest", async () => {
    assert.equal(await sha256File(join(root, "a.txt")), expectedSha(FILE_A));
  });
});
