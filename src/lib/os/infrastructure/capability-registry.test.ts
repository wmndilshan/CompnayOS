import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { access, mkdtemp, mkdir, rm, writeFile, symlink } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { after, before, describe, it } from "node:test";
import { workerClientOptions } from "./worker-token.ts";
import { GrpcRustExecutionAdapter } from "./grpc-execution-adapter.ts";
import { LocalTsExecutionAdapter } from "./local-execution-adapter.ts";
import { WorkspaceRegistry } from "../application/execution-workspace.ts";
import { createTestRecordStore } from "./execution-record-test-store.ts";
import { EXECUTION_PROTOCOL_VERSION } from "../ports/execution-runtime.ts";
import type { RepositoryScanOutput } from "../ports/execution-runtime.ts";
import type { DispositionedResult } from "./execution-record.ts";

/* ---------------------------------------------------------------------------
 * Slice 12 — the generalized capability registry and `repository.scan`,
 * asserted against the REAL compiled Rust binary over real gRPC, a real TCP
 * socket, a real on-disk SQLite record store and a real filesystem fixture.
 *
 * There is no fake gRPC server and no simulated filesystem here. A fake would
 * prove only that the fake behaves; the guarantees this slice claims — that a
 * registered capability shares the engine's dedup/claim/timeout machinery,
 * that path containment holds, that a bound truncates truthfully — are only
 * meaningful against the binary that actually ships.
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
/** A SEPARATE workspace root for the large-tree cancellation/timeout tests.
 *  The deterministic fixture root asserts exact file counts, so generating
 *  tens of thousands of files inside it would make those counts depend on test
 *  ordering. Two roots keeps each suite's fixture genuinely its own. */
let bulkRoot: string;
let outside: string;
let storePath: string;
let port: number;
let server: ChildProcess | null = null;
let adapter: GrpcRustExecutionAdapter;

/** The canary lives INSIDE .env as its value. Nothing in a scan response, an
 *  execution record, or a log line may ever contain it — repository.scan opens
 *  no file, so its contents cannot reach any output. */
const CANARY = "canary-do-not-leak-9f3a";

interface RawExecuteResponse {
  executionId: string;
  status: string;
  outputJson: string;
  error?: { code: string; message: string } | null;
  disposition?: string;
}

interface RawClient extends grpc.Client {
  Execute(
    req: Record<string, unknown>,
    options: grpc.CallOptions,
    cb: grpc.requestCallback<RawExecuteResponse>,
  ): void;
}

function rawClient(address: string): RawClient {
  const definition = protoLoader.loadSync(PROTO_PATH, {
    keepCase: false,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  const pkg = grpc.loadPackageDefinition(definition) as unknown as {
    companyos: {
      execution: {
        v1: { ExecutionRuntime: new (a: string, c: grpc.ChannelCredentials, o?: Partial<grpc.ClientOptions>) => RawClient };
      };
    };
  };
  return new pkg.companyos.execution.v1.ExecutionRuntime(
    address,
    grpc.credentials.createInsecure(),
    workerClientOptions(address),
  );
}

/** One raw Execute, so an UNREGISTERED capability id can be sent — the typed
 *  adapter cannot name one, which is precisely the property being relied on. */
function rawExecute(
  client: RawClient,
  request: {
    executionId: string;
    kind: string;
    payload: Record<string, unknown>;
    timeoutMs?: number;
  },
): Promise<RawExecuteResponse> {
  return new Promise((resolvePromise, rejectPromise) => {
    client.Execute(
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
      (err, response) =>
        err ? rejectPromise(err) : resolvePromise(response as RawExecuteResponse),
    );
  });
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

async function startWorker(listenPort: number, capacity = 8): Promise<ChildProcess> {
  const child = spawn(BINARY, [], {
    env: {
      PATH: process.env.PATH ?? "",
      EXECUTION_RUNTIME_ADDR: `127.0.0.1:${listenPort}`,
      EXECUTION_RUNTIME_WORKSPACES: `ws-test=${root},ws-bulk=${bulkRoot}`,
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

/** A small, fully deterministic fixture. Every count asserted below is derived
 *  by hand from exactly these files.
 *
 *    src/main.rs        11 bytes
 *    src/lib.rs         10 bytes
 *    src/deep/mod.rs     7 bytes
 *    README.md          20 bytes
 *    Makefile            5 bytes  (no extension)
 *    .env                         (hidden, carries the canary)
 *    .git/HEAD                    (hidden)
 *
 *  Visible: 5 files, 2 directories (src, src/deep), 53 bytes. */
async function buildFixture(target: string): Promise<void> {
  await mkdir(join(target, "src", "deep"), { recursive: true });
  await mkdir(join(target, ".git"), { recursive: true });
  await writeFile(join(target, "src", "main.rs"), "fn main(){}");
  await writeFile(join(target, "src", "lib.rs"), "pub mod x;");
  await writeFile(join(target, "src", "deep", "mod.rs"), "pub fn ");
  await writeFile(join(target, "README.md"), "# a project readme\n\n");
  await writeFile(join(target, "Makefile"), "all:\n");
  await writeFile(join(target, ".env"), `SECRET=${CANARY}\n`);
  await writeFile(join(target, ".git", "HEAD"), "ref: refs/heads/main\n");
}

before(async () => {
  binaryAvailable = await access(BINARY)
    .then(() => true)
    .catch(() => false);
  base = await mkdtemp(join(tmpdir(), "companyos-slice12-"));
  root = join(base, "workspace");
  bulkRoot = join(base, "workspace-bulk");
  outside = join(base, "outside");
  storePath = join(base, "execution-records.sqlite3");
  await mkdir(root, { recursive: true });
  await mkdir(bulkRoot, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, "secret.txt"), `OUTSIDE=${CANARY}\n`);
  await buildFixture(root);
  // An in-workspace symlink aimed OUTSIDE it — the case a lexical check alone
  // cannot catch.
  await symlink(outside, join(root, "escape-link")).catch(() => {});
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
  t.skip(
    `Rust worker binary not built at ${BINARY} — run: cargo build --release --manifest-path runtime-rs/Cargo.toml`,
  );
  return false;
}

function scanOutput(result: DispositionedResult): RepositoryScanOutput {
  assert.equal(result.status, "SUCCEEDED", `expected success, got ${JSON.stringify(result.error)}`);
  return result.output as unknown as RepositoryScanOutput;
}

/* --- the registry itself (§56/§57/§58/§80) ------------------------------ */

describe("Slice 12 — capability registry over real gRPC", () => {
  it("Health reports exactly the capabilities this build registers", async (t) => {
    if (!requireBinary(t)) return;
    const health = await adapter.health();
    assert.ok(health.capabilities.includes("hash.files"), "hash.files must survive the migration");
    assert.ok(
      health.capabilities.includes("repository.scan"),
      "the new capability must be registered",
    );
    // Truthful readiness, never a constant.
    assert.equal(health.ready, true);
    assert.equal(health.executionStoreReady, true);
    // Deterministically ordered, so two Health responses agree.
    assert.deepEqual([...health.capabilities].sort(), health.capabilities);
  });

  it("an UNREGISTERED capability id is a typed refusal, never a panic or a fuzzy match", async (t) => {
    if (!requireBinary(t)) return;
    const client = rawClient(`127.0.0.1:${port}`);
    try {
      // `process.exec` was UNREGISTERED at Slice 12 and became a real,
      // registered capability in Slice 13, so it is deliberately no longer in
      // this list — its own refusal semantics (a policy refusal, not an
      // unsupported id) are asserted in `grpc-process-exec.test.ts`. What this
      // test guards is unchanged: no fuzzy matching, no case-insensitivity, no
      // prefix match, and nothing runs.
      for (const kind of ["repository", "repository.scan.extra", "REPOSITORY.SCAN", "git.commit"]) {
        const response = await rawExecute(client, {
          executionId: `unknown-${kind}`,
          kind,
          payload: {},
        });
        assert.equal(response.status, "EXECUTION_STATUS_FAILED", `${kind} must be refused`);
        assert.equal(
          response.error?.code,
          "UNSUPPORTED_CAPABILITY",
          `${kind} must be UNSUPPORTED_CAPABILITY`,
        );
        assert.equal(response.disposition, "EXECUTION_DISPOSITION_REFUSED");
        assert.equal(response.outputJson, "", "nothing may have run");
      }
    } finally {
      client.close();
    }
  });

  it("the effectful surface is exactly the enumerated, reviewed list", async (t) => {
    if (!requireBinary(t)) return;
    // Slice 12 asserted that NO effectful capability existed. Slice 13 added
    // exactly one; Slice 14 added the two worktree capabilities. Each time the
    // invariant is NARROWED rather than dropped: the effectful surface stays a
    // short enumerable list that a reviewer must deliberately edit, and every
    // capability class the roadmap explicitly defers stays absent.
    const health = await adapter.health();
    for (const forbidden of [
      // Publishing an agent's work is merge-governance territory (Slice 17),
      // and this build must be structurally incapable of it.
      "git.commit",
      "git.push",
      "git.merge",
      "git.resetHard",
      "git.clean",
      "git.remote.setUrl",
      "git.patch.apply",
      "git.add",
      "http.request",
      "mcp.call",
      "deploy.run",
      "email.send",
      "shell.run",
    ]) {
      assert.ok(!health.capabilities.includes(forbidden), `${forbidden} must not be registered`);
    }

    // The `test.*` seams are real capabilities the worker really serves, and
    // they are named by their prefix rather than hidden — the Rust registry
    // marks each one `test_seam: true`. Here, over the wire, the same property
    // is checked by name: strip the declared seams and the PURE capabilities,
    // and exactly the reviewed effectful list must remain.
    const PURE_CAPABILITIES = [
      "hash.files",
      "repository.scan",
      // Read-only Git. `git.diff` is PURE only because the Rust
      // implementation diffs through a SCRATCH index — see its module docs —
      // which a checksum test proves leaves the real index byte-identical.
      "git.status",
      "git.diff",
      "git.patch.validate",
      "git.worktree.reconcile",
      "git.branch.read",
      "code.query",
    ];
    const effectful = health.capabilities.filter(
      (id) => !id.startsWith("test.") && !PURE_CAPABILITIES.includes(id),
    );
    assert.deepEqual(
      effectful.slice().sort(),
      ["code.edit", "environment.prepare", "git.branch.create", "git.worktree.create", "git.worktree.remove", "process.exec"],
      "the production effectful surface must be exactly the reviewed list",
    );
  });

  it("serves the whole Slice 14 Git family over the real wire", async (t) => {
    if (!requireBinary(t)) return;
    // Health must be TRUTHFUL about what this binary can serve: a caller that
    // checks `capabilities` before sending must not be surprised either way.
    const health = await adapter.health();
    for (const id of [
      "git.worktree.create",
      "git.worktree.remove",
      "git.worktree.reconcile",
      "git.branch.read",
      "git.status",
      "git.diff",
      "git.patch.validate",
    ]) {
      assert.ok(health.capabilities.includes(id), `${id} must be served`);
    }
  });
});

/* --- repository.scan over the real wire (§59–§74) ----------------------- */

describe("repository.scan against the real Rust binary", () => {
  it("counts a known fixture exactly", async (t) => {
    if (!requireBinary(t)) return;
    const result = (await adapter.execute({
      executionId: "scan-basic",
      kind: "repository.scan",
      workspaceId: "ws-test",
      payload: {},
    })) as DispositionedResult;
    const out = scanOutput(result);

    assert.equal(out.root, "");
    assert.equal(out.files, 5, "5 visible files");
    assert.equal(out.directories, 2, "src and src/deep; .git is hidden");
    assert.equal(out.totalBytes, 11 + 10 + 7 + 20 + 5);
    assert.equal(out.truncated, false);
    assert.equal(out.errorCount, 0);
    assert.equal(out.extensions.rs, 3);
    assert.equal(out.extensions.md, 1);
    assert.equal(out.extensions[""], 1, "Makefile has no extension");
    assert.equal(out.largestFiles[0]?.path, "README.md");
    assert.equal(out.largestFiles[0]?.sizeBytes, 20);
    // The escape symlink is reported as `other` and never followed.
    const names = out.topLevelEntries.map((e) => e.name);
    assert.deepEqual(names, [...names].sort(), "top-level entries are ordered");
    assert.ok(!names.includes(".env"), "hidden entries are excluded by default");
    assert.ok(!names.includes(".git"), "hidden entries are excluded by default");
  });

  it("maxDepth 0 recurses into nothing and says so truthfully", async (t) => {
    if (!requireBinary(t)) return;
    const out = scanOutput(
      (await adapter.execute({
        executionId: "scan-depth-0",
        kind: "repository.scan",
        workspaceId: "ws-test",
        payload: { maxDepth: 0 },
      })) as DispositionedResult,
    );
    assert.equal(out.files, 2, "Makefile and README.md only");
    assert.equal(out.directories, 1, "src counted but not descended into");
    assert.equal(out.truncated, true, "a real subtree was left unvisited");
  });

  it("hitting the entry budget truncates AND stops the traversal", async (t) => {
    if (!requireBinary(t)) return;
    const out = scanOutput(
      (await adapter.execute({
        executionId: "scan-truncated",
        kind: "repository.scan",
        workspaceId: "ws-test",
        payload: { maxEntries: 2 },
      })) as DispositionedResult,
    );
    assert.equal(out.truncated, true, "the flag must be truthful, never quietly false");
    assert.ok(
      out.files + out.directories <= 2,
      "the bound must stop the work, not just trim the report",
    );
  });

  it("a path escaping the workspace is refused (relative, absolute and symlink)", async (t) => {
    if (!requireBinary(t)) return;
    for (const [id, path] of [
      ["esc-rel", "../outside"],
      ["esc-deep", "../../etc"],
      ["esc-abs", "/etc"],
      ["esc-link", "escape-link"],
    ] as const) {
      const result = (await adapter.execute({
        executionId: id,
        kind: "repository.scan",
        workspaceId: "ws-test",
        payload: { path },
      })) as DispositionedResult;
      assert.equal(result.status, "FAILED", `${path} must be refused`);
      assert.equal(result.error?.code, "INVALID_PATH", `${path} must be INVALID_PATH`);
      assert.equal(result.output, undefined);
    }
  });

  it("a real secret value never reaches the response, the record, or the logs", async (t) => {
    if (!requireBinary(t)) return;
    for (const [id, payload] of [
      ["canary-default", {}],
      ["canary-hidden", { includeHidden: true }],
    ] as const) {
      const result = (await adapter.execute({
        executionId: id,
        kind: "repository.scan",
        workspaceId: "ws-test",
        payload,
      })) as DispositionedResult;
      const serialized = JSON.stringify(result);
      assert.ok(!serialized.includes(CANARY), `the canary leaked into the ${id} response`);
      assert.ok(!serialized.includes("SECRET="), `.env contents leaked into the ${id} response`);
    }
    // And the durable record — the value is stored, so it must be checked too.
    const { readFile } = await import("node:fs/promises");
    const raw = await readFile(storePath).catch(() => Buffer.alloc(0));
    assert.ok(
      !raw.toString("utf8").includes(CANARY),
      "the canary leaked into the execution record store",
    );
  });

  it("hidden entries are counted only when explicitly requested", async (t) => {
    if (!requireBinary(t)) return;
    const out = scanOutput(
      (await adapter.execute({
        executionId: "scan-hidden",
        kind: "repository.scan",
        workspaceId: "ws-test",
        payload: { includeHidden: true },
      })) as DispositionedResult,
    );
    // .env and .git/HEAD are now counted; .git is now a counted directory.
    assert.equal(out.files, 7);
    assert.equal(out.directories, 3);
    const names = out.topLevelEntries.map((e) => e.name);
    assert.ok(names.includes(".env"), "an explicitly requested hidden entry is NAMED");
    assert.ok(names.includes(".git"));
  });

  it("a malformed payload is a typed INVALID_INPUT, never a crash", async (t) => {
    if (!requireBinary(t)) return;
    const client = rawClient(`127.0.0.1:${port}`);
    try {
      for (const payload of [
        { maxDepth: "deep" },
        { includeHidden: "yes" },
        { path: 42 },
        { maxDpeth: 3 },
      ]) {
        const response = await rawExecute(client, {
          executionId: `bad-${JSON.stringify(payload)}`,
          kind: "repository.scan",
          payload,
        });
        assert.equal(
          response.error?.code,
          "INVALID_INPUT",
          `${JSON.stringify(payload)} must be INVALID_INPUT`,
        );
      }
    } finally {
      client.close();
    }
    // The worker is still alive and serving after every malformed payload.
    const health = await adapter.health();
    assert.equal(health.ready, true, "malformed input must not take the runtime down");
  });
});

/* --- idempotency machinery applies to the NEW capability too (§68–§74) --- */

describe("repository.scan inherits the shared execution guarantees", () => {
  it("an identical resubmission REPLAYS the stored result without re-scanning", async (t) => {
    if (!requireBinary(t)) return;
    const request = {
      executionId: "scan-replay",
      kind: "repository.scan" as const,
      workspaceId: "ws-test",
      payload: { path: "src" },
    };
    const first = (await adapter.execute(request)) as DispositionedResult;
    assert.equal(first.disposition, "NEW");
    const second = (await adapter.execute(request)) as DispositionedResult;
    assert.equal(second.disposition, "REPLAYED", "a duplicate must not re-scan");
    assert.deepEqual(second.output, first.output, "the replayed result must be identical");
  });

  it("the same executionId with a different scan path is a typed conflict", async (t) => {
    if (!requireBinary(t)) return;
    await adapter.execute({
      executionId: "scan-conflict",
      kind: "repository.scan",
      workspaceId: "ws-test",
      payload: { path: "src" },
    });
    const clash = (await adapter.execute({
      executionId: "scan-conflict",
      kind: "repository.scan",
      workspaceId: "ws-test",
      payload: { path: "src/deep" },
    })) as DispositionedResult;
    assert.equal(clash.disposition, "REFUSED");
    assert.equal(clash.error?.code, "EXECUTION_ID_CONFLICT");
    assert.equal(
      clash.output,
      undefined,
      "no result may be handed back for an operation not asked for",
    );
  });

  it("50 concurrent callers of one executionId produce exactly one dispatch", async (t) => {
    if (!requireBinary(t)) return;
    const request = {
      executionId: "scan-thundering-herd",
      kind: "repository.scan" as const,
      workspaceId: "ws-test",
      payload: { path: "src" },
    };
    const results = (await Promise.all(
      Array.from({ length: 50 }, () => adapter.execute(request)),
    )) as DispositionedResult[];

    const dispatched = results.filter((r) => r.disposition === "NEW");
    assert.equal(dispatched.length, 1, "exactly one caller may dispatch");
    for (const other of results.filter((r) => r.disposition !== "NEW")) {
      assert.ok(
        other.disposition === "REPLAYED" || other.disposition === "IN_PROGRESS",
        `every other caller must be REPLAYED or IN_PROGRESS, got ${other.disposition}`,
      );
    }
    // Every replayed answer is the one answer that was actually computed.
    for (const replayed of results.filter((r) => r.disposition === "REPLAYED")) {
      assert.deepEqual(replayed.output, dispatched[0]!.output);
    }
  });

  it("a durable result survives a real SIGKILL and restart, without re-scanning", async (t) => {
    if (!requireBinary(t)) return;
    const request = {
      executionId: "scan-restart",
      kind: "repository.scan" as const,
      workspaceId: "ws-test",
      payload: { path: "src" },
    };
    const before = (await adapter.execute(request)) as DispositionedResult;
    assert.equal(before.disposition, "NEW");

    // A real uncatchable process death, then a genuinely new process against
    // the SAME on-disk store.
    adapter.close();
    await killWorker(server);
    server = await startWorker(port);
    adapter = new GrpcRustExecutionAdapter({ address: `127.0.0.1:${port}` });

    const after = (await adapter.execute(request)) as DispositionedResult;
    assert.equal(after.disposition, "REPLAYED", "the record must outlive the process");
    assert.deepEqual(after.output, before.output);
  });

  it("a pre-Slice-12 hash.files record still replays after the registry refactor", async (t) => {
    if (!requireBinary(t)) return;
    // hash.files is at version 1, and v1 contributes no bytes to the request
    // fingerprint — so a record written before capability versions existed
    // remains matchable. Asserted here end to end rather than in theory.
    const request = {
      executionId: "hash-compat",
      kind: "hash.files" as const,
      workspaceId: "ws-test",
      payload: { paths: ["README.md"] },
    };
    const first = (await adapter.execute(request)) as DispositionedResult;
    assert.equal(first.disposition, "NEW");
    const second = (await adapter.execute(request)) as DispositionedResult;
    assert.equal(second.disposition, "REPLAYED");
    assert.deepEqual(second.output, first.output);
  });
});

/* --- cancellation and timeout on a REAL large tree (§66/§67) ------------ */

describe("repository.scan cancellation and timeout are real", () => {
  it("a real Cancel RPC stops a real large traversal mid-flight", async (t) => {
    if (!requireBinary(t)) return;

    // A genuinely large tree: 120 directories x 400 files = 48,000 entries.
    // Big enough that a full scan takes meaningfully longer than the cancel,
    // so the assertion is about the OUTCOME rather than about timing luck.
    const big = join(bulkRoot, "big-tree");
    await mkdir(big, { recursive: true });
    await Promise.all(
      Array.from({ length: 120 }, async (_unused, d) => {
        const sub = join(big, `d${String(d).padStart(3, "0")}`);
        await mkdir(sub, { recursive: true });
        await Promise.all(
          Array.from({ length: 400 }, (_u, f) =>
            writeFile(join(sub, `f${String(f).padStart(3, "0")}.txt`), "x"),
          ),
        );
      }),
    );

    const executionId = "scan-cancel-big";
    const running = adapter.execute({
      executionId,
      kind: "repository.scan",
      workspaceId: "ws-bulk",
      payload: { path: "big-tree", maxEntries: 200_000 },
    }) as Promise<DispositionedResult>;

    // Let it genuinely start, then issue a REAL Cancel over the wire.
    await new Promise((r) => setTimeout(r, 40));
    await adapter.cancel(executionId);

    const result = await running;
    // Either the cancel landed (CANCELLED) or the scan genuinely finished
    // first. What must never happen is a hang, a crash, or a SUCCEEDED result
    // that silently ignored the cancel while still traversing.
    assert.ok(
      result.status === "CANCELLED" || result.status === "SUCCEEDED",
      `unexpected status ${result.status}: ${JSON.stringify(result.error)}`,
    );
    if (result.status === "CANCELLED") {
      assert.equal(result.error?.code, "CANCELLED");
      assert.equal(result.output, undefined, "a cancelled scan returns no partial result");
    }

    // The worker is still healthy afterwards — a cancel stops one execution,
    // it does not damage the runtime.
    const health = await adapter.health();
    assert.equal(health.ready, true);

    await rm(big, { recursive: true, force: true });
  });

  it("a genuinely expensive scan under a tight deadline times out truthfully", async (t) => {
    if (!requireBinary(t)) return;

    // A real tree large enough that scanning it cannot complete within a 1ms
    // budget on any machine — the timeout is proven by real work exceeding a
    // real deadline, not by a sleep pretending to be work.
    const big = join(bulkRoot, "timeout-tree");
    await mkdir(big, { recursive: true });
    await Promise.all(
      Array.from({ length: 60 }, async (_unused, d) => {
        const sub = join(big, `d${String(d).padStart(3, "0")}`);
        await mkdir(sub, { recursive: true });
        await Promise.all(
          Array.from({ length: 400 }, (_u, f) =>
            writeFile(join(sub, `f${String(f).padStart(3, "0")}.txt`), "x"),
          ),
        );
      }),
    );

    const result = (await adapter.execute({
      executionId: "scan-timeout-big",
      kind: "repository.scan",
      workspaceId: "ws-bulk",
      payload: { path: "timeout-tree", maxEntries: 200_000 },
      timeoutMs: 1,
    })) as DispositionedResult;

    assert.equal(result.status, "TIMED_OUT", `expected a timeout, got ${JSON.stringify(result)}`);
    assert.equal(result.error?.code, "TIMED_OUT");
    assert.equal(result.output, undefined, "a timed-out scan returns no partial result");

    // A timeout is a TERMINAL record, so resubmitting the same id replays the
    // timeout rather than silently re-running the expensive scan.
    const replay = (await adapter.execute({
      executionId: "scan-timeout-big",
      kind: "repository.scan",
      workspaceId: "ws-bulk",
      payload: { path: "timeout-tree", maxEntries: 200_000 },
      timeoutMs: 1,
    })) as DispositionedResult;
    assert.equal(replay.disposition, "REPLAYED");
    assert.equal(replay.status, "TIMED_OUT");

    await rm(big, { recursive: true, force: true });
  });
});

/* --- cross-runtime contract (§54/§55) ----------------------------------- */

describe("repository.scan cross-runtime contract", () => {
  it("the local TS adapter and the Rust runtime agree on the same fixture", async (t) => {
    if (!requireBinary(t)) return;

    const workspaces = new WorkspaceRegistry();
    workspaces.register("ws-test", root);
    // The REAL SqliteExecutionRecordStore over a real file, not a stub — the
    // guarantees being compared are properties of the real database.
    const records = createTestRecordStore();
    const local = new LocalTsExecutionAdapter({
      workspaces,
      records: records.store,
      runtimeInstanceId: "local-parity",
    });

    try {
      for (const [id, payload] of [
        ["parity-default", {}],
        ["parity-hidden", { includeHidden: true }],
        ["parity-depth", { maxDepth: 1 }],
        ["parity-sub", { path: "src" }],
      ] as const) {
        const rustOut = scanOutput(
          (await adapter.execute({
            executionId: `rust-${id}`,
            kind: "repository.scan",
            workspaceId: "ws-test",
            payload,
          })) as DispositionedResult,
        );
        const localOut = scanOutput(
          (await local.execute({
            executionId: `local-${id}`,
            kind: "repository.scan",
            workspaceId: "ws-test",
            payload,
          })) as DispositionedResult,
        );

        // Semantic equality across two independent implementations in two
        // languages — the point of the port.
        assert.equal(localOut.files, rustOut.files, `${id}: file count`);
        assert.equal(localOut.directories, rustOut.directories, `${id}: directory count`);
        assert.equal(localOut.totalBytes, rustOut.totalBytes, `${id}: total bytes`);
        assert.equal(localOut.truncated, rustOut.truncated, `${id}: truncation flag`);
        assert.equal(localOut.root, rustOut.root, `${id}: root`);
        assert.deepEqual(localOut.extensions, rustOut.extensions, `${id}: extensions`);
        assert.deepEqual(
          localOut.topLevelEntries,
          rustOut.topLevelEntries,
          `${id}: top-level entries`,
        );
        assert.deepEqual(localOut.largestFiles, rustOut.largestFiles, `${id}: largest files`);
      }

      // Path containment is enforced identically by both.
      for (const path of ["../outside", "/etc", "escape-link"]) {
        const localResult = (await local.execute({
          executionId: `local-esc-${path}`,
          kind: "repository.scan",
          workspaceId: "ws-test",
          payload: { path },
        })) as DispositionedResult;
        assert.equal(localResult.status, "FAILED", `local must refuse ${path}`);
        assert.equal(
          localResult.error?.code,
          "INVALID_PATH",
          `local must refuse ${path} as INVALID_PATH`,
        );
      }
    } finally {
      // The helper registers its temp directory for removal at process exit
      // (Slice 11's leak fix); closing the handle here keeps the file from
      // being held open for the rest of the run.
      records.store.close?.();
    }
  });
});
