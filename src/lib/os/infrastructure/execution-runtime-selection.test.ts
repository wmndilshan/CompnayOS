import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  buildWorkspaceRegistry,
  createExecutionRuntime,
  resolveExecutionRuntimeMode,
  DEFAULT_EXECUTION_RUNTIME_MODE,
} from "./execution-runtime-selection.ts";
import { createWorkspaceHashHandler } from "../application/job-handlers.ts";
import { LocalTsExecutionAdapter } from "./local-execution-adapter.ts";
import { createTestRecordStore } from "./execution-record-test-store.ts";
import { WorkspaceRegistry } from "../application/execution-workspace.ts";
import { isRetryableCategory } from "../application/job-retry.ts";
import type { ExecutionErrorCode, ExecutionRequest, ExecutionResult, ExecutionRuntimePort } from "../ports/execution-runtime.ts";
import type { JobFailureCategory } from "../domain/runtime-types.ts";

let base: string;
let root: string;

before(async () => {
  base = await mkdtemp(join(tmpdir(), "companyos-select-"));
  root = join(base, "ws");
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "a.txt"), "hello world\n");
});

after(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("EXECUTION_RUNTIME selection (§42)", () => {
  it("defaults to the local adapter when unset — dev never depends on Rust (§64)", () => {
    assert.equal(resolveExecutionRuntimeMode({}), "local");
    assert.equal(DEFAULT_EXECUTION_RUNTIME_MODE, "local");
    assert.equal(createExecutionRuntime({}).id, "local-ts");
  });

  it("selects the gRPC adapter for rust-grpc", () => {
    assert.equal(resolveExecutionRuntimeMode({ EXECUTION_RUNTIME: "rust-grpc" }), "rust-grpc");
    const runtime = createExecutionRuntime({ EXECUTION_RUNTIME: "rust-grpc", EXECUTION_RUNTIME_ADDRESS: "127.0.0.1:1" });
    assert.equal(runtime.id, "rust-grpc");
    (runtime as unknown as { close(): void }).close();
  });

  it("falls back to local for an unrecognized value rather than routing at a maybe-absent worker", () => {
    assert.equal(resolveExecutionRuntimeMode({ EXECUTION_RUNTIME: "rust_grpc" }), "local");
    assert.equal(resolveExecutionRuntimeMode({ EXECUTION_RUNTIME: "" }), "local");
    assert.equal(resolveExecutionRuntimeMode({ EXECUTION_RUNTIME: "  rust-grpc  " }), "rust-grpc");
  });
});

describe("workspace registry from env (§27)", () => {
  it("registers the same id=path spec the Rust worker parses", () => {
    const registry = buildWorkspaceRegistry({ EXECUTION_RUNTIME_WORKSPACES: `ws-a=${root},ws-b=${base}` });
    assert.deepEqual(registry.list().sort(), ["ws-a", "ws-b"]);
    assert.equal(registry.resolve("ws-a"), root);
  });

  it("registers nothing when unset — no workspace is reachable by default", () => {
    assert.deepEqual(buildWorkspaceRegistry({}).list(), []);
  });

  it("refuses a relative root", () => {
    assert.throws(() => buildWorkspaceRegistry({ EXECUTION_RUNTIME_WORKSPACES: "ws=relative/path" }));
  });
});

describe("workspace.hash handler — control-plane ownership (§20/§34/§60)", () => {
  const workspaces = new WorkspaceRegistry();

  it("classifies every runtime failure into the existing job taxonomy (§33)", async () => {
    // A port implementation that returns each failure code in turn. This is
    // not a stand-in for the runtime — the real adapters are exercised
    // end-to-end elsewhere; this asserts the HANDLER's mapping is exhaustive,
    // which requires driving codes a healthy worker will not produce.
    //
    // Slice 11 §45 note: a probe that reports NO disposition is, by
    // definition, one that did not establish that the runtime answered. Two
    // codes are therefore classified as transport-level here rather than as
    // terminal answers about the work, and that is the deliberate change this
    // slice makes:
    //
    //   TIMED_OUT with no disposition       → the CALLER stopped waiting, so
    //     the same executionId is re-sent rather than a new attempt minted.
    //   PROVIDER_UNAVAILABLE                → nothing was delivered at all.
    //
    // Both land in PROVIDER_UNAVAILABLE, which the EXISTING job retry policy
    // already treats as retryable — no new taxonomy, just a truer reading of
    // which failures are answers. A TIMED_OUT that DOES carry a disposition
    // (the runtime enforced its own deadline) still maps to TIMEOUT; that
    // split is asserted directly in execution-attempt.test.ts.
    const cases: { code: ExecutionErrorCode; expected: JobFailureCategory; retryable: boolean }[] = [
      { code: "PROVIDER_UNAVAILABLE", expected: "PROVIDER_UNAVAILABLE", retryable: true },
      { code: "TIMED_OUT", expected: "PROVIDER_UNAVAILABLE", retryable: true },
      { code: "INVALID_PATH", expected: "INVALID_INPUT", retryable: false },
      { code: "PROTOCOL_VERSION_MISMATCH", expected: "INVALID_INPUT", retryable: false },
      { code: "WORKSPACE_NOT_FOUND", expected: "INVALID_INPUT", retryable: false },
      { code: "INTERNAL", expected: "WORKER_CRASH", retryable: true },
    ];

    for (const testCase of cases) {
      const runtime: ExecutionRuntimePort = {
        id: "code-probe",
        async execute(request: ExecutionRequest): Promise<ExecutionResult> {
          return { executionId: request.executionId, status: "FAILED", error: { code: testCase.code, message: "probe" } };
        },
      };
      const outcome = await createWorkspaceHashHandler({ runtime }).execute(
        { jobId: "j", attempt: 1, workerId: "w", isCancelled: () => false },
        { workspaceId: "ws", paths: ["a.txt"] },
      );
      assert.equal(outcome.status, "failed");
      if (outcome.status !== "failed") continue;
      assert.equal(outcome.category, testCase.expected, testCase.code);
      assert.equal(isRetryableCategory(outcome.category), testCase.retryable, testCase.code);
    }
  });

  it("derives a stable executionId from jobId+attempt, so a re-sent attempt is recognizable (§35/§37)", async () => {
    const seen: string[] = [];
    const runtime: ExecutionRuntimePort = {
      id: "id-probe",
      async execute(request: ExecutionRequest): Promise<ExecutionResult> {
        seen.push(request.executionId);
        return { executionId: request.executionId, status: "SUCCEEDED", output: {} };
      },
    };
    const handler = createWorkspaceHashHandler({ runtime });
    const payload = { workspaceId: "ws", paths: ["a.txt"] };
    await handler.execute({ jobId: "job-9", attempt: 1, workerId: "w", isCancelled: () => false }, payload);
    await handler.execute({ jobId: "job-9", attempt: 1, workerId: "w", isCancelled: () => false }, payload);
    await handler.execute({ jobId: "job-9", attempt: 2, workerId: "w", isCancelled: () => false }, payload);

    assert.equal(seen[0], "job:job-9:1");
    assert.equal(seen[1], "job:job-9:1", "the same attempt re-sent must reuse the same execution id");
    assert.equal(seen[2], "job:job-9:2", "a new attempt gets a new id");
  });

  it("passes the backgroundJobId through as correlation, never as authority (§8)", async () => {
    let captured: ExecutionRequest | null = null;
    const runtime: ExecutionRuntimePort = {
      id: "meta-probe",
      async execute(request: ExecutionRequest): Promise<ExecutionResult> {
        captured = request;
        return { executionId: request.executionId, status: "SUCCEEDED", output: {} };
      },
    };
    await createWorkspaceHashHandler({ runtime }).execute(
      { jobId: "job-corr", attempt: 1, workerId: "w", isCancelled: () => false },
      { workspaceId: "ws", paths: ["a.txt"] },
    );
    assert.equal(captured!.metadata?.backgroundJobId, "job-corr");
    // No lease token, no worker id, no credential rides along.
    assert.deepEqual(Object.keys(captured!.metadata!), ["backgroundJobId"]);
  });

  it("reports which runtime actually produced the result", async () => {
    workspaces.register("ws-sel", root);
    const selRecords = createTestRecordStore();
    const local = new LocalTsExecutionAdapter({ workspaces, records: selRecords.store, runtimeInstanceId: selRecords.runtimeInstanceId });
    const outcome = await createWorkspaceHashHandler({ runtime: local }).execute(
      { jobId: "job-r", attempt: 1, workerId: "w", isCancelled: () => false },
      { workspaceId: "ws-sel", paths: ["a.txt"] },
    );
    assert.equal(outcome.status === "succeeded" && outcome.result?.runtime, "local-ts");
    assert.equal(outcome.status === "succeeded" && outcome.result?.aggregateSha256 !== undefined, true);
  });
});
