import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { access, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { after, before, describe, it } from "node:test";
import { GrpcRustExecutionAdapter } from "./grpc-execution-adapter.ts";
import { EXECUTION_PROTOCOL_VERSION } from "../ports/execution-runtime.ts";
import type { ProcessExecOutput } from "../ports/execution-runtime.ts";
import type { DispositionedResult } from "./execution-record.ts";

/* ---------------------------------------------------------------------------
 * process.exec against the REAL Rust worker (Phase D Slice 13 §57–§74).
 *
 * Every guarantee here is asserted against the actual compiled release binary,
 * speaking real gRPC over a real TCP socket, spawning REAL OS processes with
 * real pids, real signals and real exit codes, backed by a real on-disk SQLite
 * record store. Nothing here is simulated: a fake would only prove that the
 * fake behaves.
 *
 * The programs used are `node` — genuinely installed, and on the worker's
 * production executable allowlist. The Rust-side fixture binary is deliberately
 * NOT reachable from here: it is absent from the production allowlist, which is
 * exactly the structural unreachability the slice requires. The Rust unit
 * suites drive the fixture directly for the tree-kill and SIGTERM-escalation
 * proofs; this suite proves the same machinery end to end over the wire with a
 * real, allowlisted program.
 *
 * If the binary has not been built the suite skips LOUDLY rather than passing
 * vacuously. A green run means real processes really ran.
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
  Cancel(
    req: Record<string, unknown>,
    options: grpc.CallOptions,
    cb: grpc.requestCallback<{ cancelled: boolean }>,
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
        v1: { ExecutionRuntime: new (a: string, c: grpc.ChannelCredentials) => RawClient };
      };
    };
  };
  return new pkg.companyos.execution.v1.ExecutionRuntime(
    address,
    grpc.credentials.createInsecure(),
  );
}

function rawExecute(
  client: RawClient,
  request: {
    executionId: string;
    kind: string;
    workspaceId?: string;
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
        workspaceId: request.workspaceId ?? "ws-test",
        payloadJson: JSON.stringify(request.payload),
        timeoutMs: request.timeoutMs ?? 30_000,
        metadata: { agentRunId: "", toolExecutionId: "", backgroundJobId: "" },
      },
      { deadline: new Date(Date.now() + (request.timeoutMs ?? 30_000) + 10_000) },
      (err, response) =>
        err ? rejectPromise(err) : resolvePromise(response as RawExecuteResponse),
    );
  });
}

/** Sends a real Execute and returns a handle that can ABANDON the call while
 *  it is genuinely in flight, so the client never reads the response.
 *
 *  This is a real dropped response, not a simulation: the RPC is really
 *  cancelled client-side, while the worker — which detaches an accepted
 *  execution from its RPC future — really runs the process to completion and
 *  really commits its terminal record. Precisely the Slice 11
 *  transport-uncertainty scenario, now with a real process effect behind it. */
function rawExecutePending(
  client: RawClient,
  request: { executionId: string; kind: string; payload: Record<string, unknown> },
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
        timeoutMs: 30_000,
        metadata: { agentRunId: "", toolExecutionId: "", backgroundJobId: "" },
      },
      { deadline: new Date(Date.now() + 30_000) },
      (err, response) =>
        err ? rejectPromise(err) : resolvePromise(response as RawExecuteResponse),
    ) as unknown as { cancel: () => void };
  });
  return Object.assign(promise, { cancel: () => call?.cancel() });
}

/** Polls the REAL store for an execution's state. */
async function waitForState(
  executionId: string,
  matches: (state: string | null) => boolean,
  withinMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + withinMs;
  for (;;) {
    const db = new DatabaseSync(storePath, { readOnly: true });
    const row = db
      .prepare("select state from execution_records where execution_id = ?")
      .get(executionId) as { state: string } | undefined;
    db.close();
    if (matches(row?.state ?? null)) return;
    if (Date.now() > deadline) throw new Error(`${executionId} never reached the expected state`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

function rawCancel(client: RawClient, executionId: string): Promise<boolean> {
  return new Promise((resolvePromise, rejectPromise) => {
    client.Cancel(
      { protocolVersion: EXECUTION_PROTOCOL_VERSION, executionId },
      { deadline: new Date(Date.now() + 10_000) },
      (err, response) => (err ? rejectPromise(err) : resolvePromise(Boolean(response?.cancelled))),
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

/** Starts the real worker with REAL secret-shaped variables in its own
 *  environment. The canary test below asserts that none of them can reach a
 *  child process — which is only meaningful because they genuinely are in the
 *  parent. */
const CANARIES: Record<string, string> = {
  XAI_API_KEY: "CANARY-XAI-4b91ee72",
  DATABASE_URL: "postgres://CANARY-DB-9f31a4@localhost/x",
  COMPANYOS_SECRET_CANARY: "CANARY-SECRET-77af0219",
  AWS_SECRET_ACCESS_KEY: "CANARY-AWS-c41e88",
};

async function startWorker(listenPort: number, capacity = 8): Promise<ChildProcess> {
  const child = spawn(BINARY, [], {
    env: {
      PATH: process.env.PATH ?? "",
      EXECUTION_RUNTIME_ADDR: `127.0.0.1:${listenPort}`,
      EXECUTION_RUNTIME_WORKSPACES: `ws-test=${root}`,
      EXECUTION_RUNTIME_MAX_CONCURRENCY: String(capacity),
      EXECUTION_RUNTIME_STORE: storePath,
      RUST_LOG: "warn",
      ...CANARIES,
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

/** A real node program, passed as a structured argv entry — never a shell
 *  string. `node -e <source>` is `execve("node", ["-e", source])`; no shell
 *  parses it, which is the whole point. */
function nodeScript(source: string, ...extra: string[]): Record<string, unknown> {
  return { program: "node", args: ["-e", source, ...extra] };
}

async function markerLines(name: string): Promise<number> {
  const raw = await readFile(join(root, name), "utf8").catch(() => "");
  return raw.split("\n").filter((line) => line.trim().length > 0).length;
}

function output(response: RawExecuteResponse): ProcessExecOutput {
  return JSON.parse(response.outputJson) as ProcessExecOutput;
}

before(async () => {
  binaryAvailable = await access(BINARY)
    .then(() => true)
    .catch(() => false);
  base = await mkdtemp(join(tmpdir(), "companyos-process-exec-"));
  root = join(base, "workspace");
  storePath = join(base, "execution-records.sqlite3");
  await mkdir(join(root, "sub"), { recursive: true });
  await mkdir(join(base, "outside"), { recursive: true });
  await symlink(join(base, "outside"), join(root, "escape-link"));
  await writeFile(join(root, "a.txt"), "hello\n");
  if (!binaryAvailable) return;
  port = await freePort();
  server = await startWorker(port);
  adapter = new GrpcRustExecutionAdapter({ address: `127.0.0.1:${port}` });
});

after(async () => {
  adapter?.close();
  await killWorker(server);
  server = null;
  // Everything this suite created lives under one temp base, removed here.
  // Subprocesses were given HOME and TMPDIR inside the workspace, so their
  // scratch files are inside it too and go with it.
  await rm(base, { recursive: true, force: true });
});

function requireBinary(t: { skip: (reason: string) => void }): boolean {
  if (binaryAvailable) return true;
  t.skip(
    `Rust worker binary not built at ${BINARY} — run: cargo build --release --manifest-path runtime-rs/Cargo.toml`,
  );
  return false;
}

/* --- registry and health honesty (§98) ---------------------------------- */

describe("process.exec registration and health", () => {
  it("the worker reports process.exec as a capability it really serves", async (t) => {
    if (!requireBinary(t)) return;
    const health = await adapter.health();
    assert.ok(health.capabilities.includes("process.exec"));
    assert.equal(health.ready, true);
  });

  it("runs through the typed ExecutionRuntimePort, not only the raw client", async (t) => {
    if (!requireBinary(t)) return;
    // The path a real caller uses: the typed adapter, typed payload, typed
    // disposition. The raw client elsewhere in this suite exists only to reach
    // wire-level detail (dispositions on refusals, abandoned calls) that the
    // port deliberately abstracts away.
    const result: DispositionedResult = await adapter.execute({
      executionId: "px-typed-port",
      kind: "process.exec",
      workspaceId: "ws-test",
      payload: { program: "node", args: ["-e", "console.log('typed')"] },
      timeoutMs: 30_000,
    });
    assert.equal(result.status, "SUCCEEDED");
    assert.equal(result.disposition, "NEW");
    const typed = result.output as unknown as ProcessExecOutput;
    assert.equal(typed.stdout.trim(), "typed");
    assert.equal(typed.termination, "EXITED");
  });

  it("the Rust-side test fixture is NOT reachable as an executable (§96)", async (t) => {
    if (!requireBinary(t)) return;
    const client = rawClient(`127.0.0.1:${port}`);
    try {
      const response = await rawExecute(client, {
        executionId: "px-fixture-denied",
        kind: "process.exec",
        payload: { program: "fixture", args: ["exit-code", "0"] },
      });
      assert.equal(response.status, "EXECUTION_STATUS_FAILED");
      assert.match(response.error?.message ?? "", /EXECUTABLE_NOT_ALLOWED/);
    } finally {
      client.close();
    }
  });
});

/* --- the no-shell guarantee (§69) --------------------------------------- */

describe("structured argv, never a shell (§8/§69)", () => {
  it("shell metacharacters arrive as literal argv values and are never interpreted", async (t) => {
    if (!requireBinary(t)) return;
    const client = rawClient(`127.0.0.1:${port}`);
    const dangerous = [
      "a;b",
      "x && rm -rf /",
      "| cat",
      "$(whoami)",
      "`id`",
      "*",
      "$HOME",
      "> pwned.txt",
    ];
    try {
      const response = await rawExecute(client, {
        executionId: "px-metachars",
        kind: "process.exec",
        payload: {
          program: "node",
          // A real node program that echoes its own argv back, one per line.
          args: ["-e", "process.argv.slice(1).forEach(a => console.log(a))", ...dangerous],
        },
      });
      assert.equal(response.status, "EXECUTION_STATUS_SUCCEEDED", response.error?.message);
      const lines = output(response).stdout.split("\n").filter(Boolean);
      assert.deepEqual(lines, dangerous, "every argument must arrive byte-for-byte literal");
      // Nothing was created by a redirect that never happened, and nothing was
      // deleted by a command substitution that never ran.
      await assert.rejects(access(join(root, "pwned.txt")));
      await access(join(root, "a.txt"));
    } finally {
      client.close();
    }
  });

  it("a `shell` field is refused rather than silently ignored", async (t) => {
    if (!requireBinary(t)) return;
    const client = rawClient(`127.0.0.1:${port}`);
    try {
      const response = await rawExecute(client, {
        executionId: "px-shell-field",
        kind: "process.exec",
        payload: { program: "node", args: ["-e", "0"], shell: true },
      });
      assert.equal(response.error?.code, "INVALID_INPUT");
    } finally {
      client.close();
    }
  });

  it("unenforced resource-limit fields are refused, never accepted-and-ignored (§32/§33)", async (t) => {
    if (!requireBinary(t)) return;
    const client = rawClient(`127.0.0.1:${port}`);
    try {
      for (const [index, field] of ["memoryMb", "cpuTimeMs", "networkAllowed"].entries()) {
        const response = await rawExecute(client, {
          executionId: `px-unenforced-${index}`,
          kind: "process.exec",
          payload: { program: "node", args: ["-e", "0"], [field]: 128 },
        });
        assert.equal(response.error?.code, "INVALID_INPUT", `${field} must be refused`);
      }
    } finally {
      client.close();
    }
  });
});

/* --- executable policy (§10/§11/§70) ------------------------------------ */

describe("executable allowlist (§70)", () => {
  it("an unregistered program is refused and nothing runs", async (t) => {
    if (!requireBinary(t)) return;
    const client = rawClient(`127.0.0.1:${port}`);
    try {
      for (const [index, program] of ["rm", "sh", "bash", "curl", "python3"].entries()) {
        const response = await rawExecute(client, {
          executionId: `px-deny-${index}`,
          kind: "process.exec",
          payload: { program, args: ["--version"] },
        });
        assert.equal(response.status, "EXECUTION_STATUS_FAILED", program);
        assert.match(response.error?.message ?? "", /EXECUTABLE_NOT_ALLOWED/, program);
      }
    } finally {
      client.close();
    }
  });

  it("an absolute path is refused rather than resolved (§47)", async (t) => {
    if (!requireBinary(t)) return;
    const client = rawClient(`127.0.0.1:${port}`);
    try {
      for (const [index, program] of ["/bin/sh", "/usr/bin/env", "./node", "../node"].entries()) {
        const response = await rawExecute(client, {
          executionId: `px-abs-${index}`,
          kind: "process.exec",
          payload: { program, args: [] },
        });
        assert.match(response.error?.message ?? "", /EXECUTABLE_NOT_ALLOWED/, program);
      }
    } finally {
      client.close();
    }
  });
});

/* --- working-directory containment (§46/§71) ---------------------------- */

describe("working-directory containment (§71)", () => {
  it("an omitted working directory is the workspace root, never the worker's cwd", async (t) => {
    if (!requireBinary(t)) return;
    const client = rawClient(`127.0.0.1:${port}`);
    try {
      const response = await rawExecute(client, {
        executionId: "px-cwd-default",
        kind: "process.exec",
        payload: nodeScript("console.log(process.cwd())"),
      });
      assert.equal(response.status, "EXECUTION_STATUS_SUCCEEDED", response.error?.message);
      assert.equal(output(response).stdout.trim(), root);
      assert.notEqual(output(response).stdout.trim(), REPO_ROOT, "never the worker's own checkout");
    } finally {
      client.close();
    }
  });

  it("a subdirectory inside the workspace is accepted", async (t) => {
    if (!requireBinary(t)) return;
    const client = rawClient(`127.0.0.1:${port}`);
    try {
      const response = await rawExecute(client, {
        executionId: "px-cwd-sub",
        kind: "process.exec",
        payload: { ...nodeScript("console.log(process.cwd())"), workingDirectory: "sub" },
      });
      assert.equal(output(response).stdout.trim(), join(root, "sub"));
    } finally {
      client.close();
    }
  });

  it("traversal, absolute and symlink escapes are all refused", async (t) => {
    if (!requireBinary(t)) return;
    const client = rawClient(`127.0.0.1:${port}`);
    try {
      // `escape-link` is a REAL symlink pointing at a real directory outside
      // the workspace — the case a purely lexical check cannot see.
      for (const [index, workingDirectory] of [
        "..",
        "../..",
        "/etc",
        "sub/../../outside",
        "escape-link",
      ].entries()) {
        const response = await rawExecute(client, {
          executionId: `px-cwd-escape-${index}`,
          kind: "process.exec",
          payload: { ...nodeScript("console.log(process.cwd())"), workingDirectory },
        });
        assert.equal(response.error?.code, "INVALID_PATH", workingDirectory);
        assert.match(response.error?.message ?? "", /WORKING_DIRECTORY_INVALID/, workingDirectory);
      }
    } finally {
      client.close();
    }
  });
});

/* --- environment isolation: THE security proof (§45/§64/§65) ------------ */

describe("environment isolation (§64/§65)", () => {
  it("no secret in the worker's own environment reaches a real child process", async (t) => {
    if (!requireBinary(t)) return;
    const client = rawClient(`127.0.0.1:${port}`);
    try {
      const response = await rawExecute(client, {
        executionId: "px-canary",
        kind: "process.exec",
        // A real child printing its REAL, complete environment.
        payload: nodeScript(
          "for (const [k, v] of Object.entries(process.env)) console.log(k + '=' + v)",
        ),
      });
      assert.equal(response.status, "EXECUTION_STATUS_SUCCEEDED", response.error?.message);
      const env = output(response).stdout;

      for (const [name, value] of Object.entries(CANARIES)) {
        assert.ok(!env.includes(value), `the child's environment leaked the VALUE of ${name}`);
        assert.ok(!env.includes(`${name}=`), `the child's environment carries the NAME ${name}`);
      }
      // And exactly the documented base set arrived — nothing more.
      const names = env
        .split("\n")
        .filter(Boolean)
        .map((line) => line.split("=")[0])
        .sort();
      assert.deepEqual(names, ["HOME", "LANG", "PATH", "TMPDIR"], env);
      // HOME points inside the workspace, not at the worker's real home.
      assert.ok(env.includes(`HOME=${root}`));
    } finally {
      client.close();
    }
  });

  it("an allowed variable really reaches the child; a disallowed one is REFUSED, not dropped", async (t) => {
    if (!requireBinary(t)) return;
    const client = rawClient(`127.0.0.1:${port}`);
    try {
      const allowed = await rawExecute(client, {
        executionId: "px-env-allowed",
        kind: "process.exec",
        payload: {
          ...nodeScript("console.log(process.env.RUST_LOG ?? 'MISSING')"),
          environment: { RUST_LOG: "marker-2f8a" },
        },
      });
      assert.equal(output(allowed).stdout.trim(), "marker-2f8a");

      const denied = await rawExecute(client, {
        executionId: "px-env-denied",
        kind: "process.exec",
        payload: {
          ...nodeScript("console.log('ran')"),
          environment: { AWS_SECRET_ACCESS_KEY: "x" },
        },
      });
      assert.equal(denied.status, "EXECUTION_STATUS_FAILED");
      assert.match(denied.error?.message ?? "", /ENV_NOT_ALLOWED/);
      assert.equal(denied.outputJson, "", "a refused request produces no output");

      // PATH is not caller-settable: allowing it would defeat startup
      // executable resolution entirely.
      const pathAttempt = await rawExecute(client, {
        executionId: "px-env-path",
        kind: "process.exec",
        payload: { ...nodeScript("console.log('ran')"), environment: { PATH: "/tmp/evil" } },
      });
      assert.match(pathAttempt.error?.message ?? "", /ENV_NOT_ALLOWED/);
    } finally {
      client.close();
    }
  });
});

/* --- output bounds (§63/§68) -------------------------------------------- */

describe("bounded output without deadlock (§63)", () => {
  it("10 MiB on BOTH streams at once truncates, does not deadlock, and reports honestly", async (t) => {
    if (!requireBinary(t)) return;
    const client = rawClient(`127.0.0.1:${port}`);
    try {
      // A REAL node program writing 10 MiB to stdout AND 10 MiB to stderr,
      // interleaved. A supervisor draining one stream at a time hangs here.
      const source = [
        "const chunk = 'x'.repeat(65536);",
        "for (let i = 0; i < 160; i++) { process.stdout.write(chunk); process.stderr.write(chunk); }",
      ].join("");
      const startedAt = Date.now();
      const response = await rawExecute(client, {
        executionId: "px-flood",
        kind: "process.exec",
        payload: {
          program: "node",
          args: ["-e", source],
          stdoutLimitBytes: 65536,
          stderrLimitBytes: 65536,
        },
        timeoutMs: 60_000,
      });
      assert.equal(response.status, "EXECUTION_STATUS_SUCCEEDED", response.error?.message);
      const result = output(response);
      assert.equal(
        result.termination,
        "EXITED",
        "the child must finish, not be timed out by a deadlock",
      );
      assert.equal(result.stdoutTruncated, true);
      assert.equal(result.stderrTruncated, true);
      assert.equal(result.stdout.length, 65536, "retention is exactly the requested limit");
      assert.equal(result.stderr.length, 65536);
      assert.equal(
        result.stdoutBytes,
        160 * 65536,
        "the byte counter reports what was really written",
      );
      assert.equal(result.stderrBytes, 160 * 65536);
      assert.ok(Date.now() - startedAt < 45_000, "must not have hung");
    } finally {
      client.close();
    }
  });

  it("output under the limit is not marked truncated", async (t) => {
    if (!requireBinary(t)) return;
    const client = rawClient(`127.0.0.1:${port}`);
    try {
      const response = await rawExecute(client, {
        executionId: "px-small-output",
        kind: "process.exec",
        payload: nodeScript("process.stdout.write('small'); process.stderr.write('also small')"),
      });
      const result = output(response);
      assert.equal(result.stdoutTruncated, false);
      assert.equal(result.stderrTruncated, false);
      assert.equal(result.stdout, "small");
      assert.equal(result.stderr, "also small", "streams are captured SEPARATELY, never merged");
    } finally {
      client.close();
    }
  });

  it("invalid UTF-8 output does not crash the worker and is replaced deterministically (§74)", async (t) => {
    if (!requireBinary(t)) return;
    const client = rawClient(`127.0.0.1:${port}`);
    try {
      const response = await rawExecute(client, {
        executionId: "px-bad-utf8",
        kind: "process.exec",
        payload: nodeScript("process.stdout.write(Buffer.from([0x68, 0x69, 0xff, 0xfe, 0x80]))"),
      });
      assert.equal(response.status, "EXECUTION_STATUS_SUCCEEDED", response.error?.message);
      const result = output(response);
      assert.ok(result.stdout.startsWith("hi"));
      assert.ok(result.stdout.includes("�"), "lossy replacement, not a panic");
      // The worker is still alive and serving after non-UTF-8 bytes.
      const health = await adapter.health();
      assert.equal(health.ready, true);
    } finally {
      client.close();
    }
  });
});

/* --- exit codes, cancel, timeout (§66/§67/§73) -------------------------- */

describe("termination semantics", () => {
  it("a nonzero exit is a structured FAILURE that still surfaces the code and output (§73)", async (t) => {
    if (!requireBinary(t)) return;
    const client = rawClient(`127.0.0.1:${port}`);
    try {
      const response = await rawExecute(client, {
        executionId: "px-exit-7",
        kind: "process.exec",
        payload: nodeScript(
          "console.log('stdout evidence'); console.error('stderr evidence'); process.exit(7)",
        ),
      });
      assert.equal(response.status, "EXECUTION_STATUS_FAILED");
      assert.match(response.error?.message ?? "", /PROCESS_EXIT_NONZERO/);
      assert.match(response.error?.message ?? "", /code 7/);
      assert.match(
        response.error?.message ?? "",
        /stderr evidence/,
        "stderr is carried as evidence",
      );
    } finally {
      client.close();
    }
  });

  it("a real Cancel terminates a running process (§66)", async (t) => {
    if (!requireBinary(t)) return;
    const client = rawClient(`127.0.0.1:${port}`);
    try {
      // A real, long-lived node process that also spawns a real CHILD of its
      // own — so what is cancelled is a genuine process tree, not a lone
      // process. Both write their pids into the workspace before sleeping.
      const source = [
        "const fs = require('fs');",
        "const cp = require('child_process');",
        "const child = cp.spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 120000)'], { stdio: 'ignore' });",
        "fs.writeFileSync('tree-pids.txt', process.pid + '\\n' + child.pid + '\\n');",
        "setTimeout(() => {}, 120000);",
      ].join("");
      const pending = rawExecute(client, {
        executionId: "px-cancel",
        kind: "process.exec",
        payload: { program: "node", args: ["-e", source] },
        timeoutMs: 120_000,
      });

      // Wait until the tree genuinely exists before cancelling.
      const deadline = Date.now() + 15_000;
      let pids: number[] = [];
      for (;;) {
        const raw = await readFile(join(root, "tree-pids.txt"), "utf8").catch(() => "");
        pids = raw.split("\n").filter(Boolean).map(Number);
        if (pids.length === 2) break;
        if (Date.now() > deadline) throw new Error("the process tree never started");
        await new Promise((r) => setTimeout(r, 50));
      }

      assert.equal(
        await rawCancel(client, "px-cancel"),
        true,
        "a live execution must report as cancelled",
      );
      const response = await pending;
      assert.equal(response.status, "EXECUTION_STATUS_CANCELLED");

      // Both the parent AND its child are really gone — verified by signalling
      // the real pids, not by trusting the response.
      for (const pid of pids) {
        const gone = await waitUntilDead(pid, 15_000);
        assert.ok(gone, `pid ${pid} survived the cancel — the whole tree must die`);
      }
    } finally {
      client.close();
    }
  });

  it("a process that IGNORES SIGTERM is escalated to a real SIGKILL (§68)", async (t) => {
    if (!requireBinary(t)) return;
    const client = rawClient(`127.0.0.1:${port}`);
    try {
      // A REAL node process that genuinely installs a SIGTERM handler which
      // does nothing. Only an actual SIGKILL ends it, so if the supervisor's
      // escalation were missing, this test would hang until its own deadline.
      const source = [
        "const fs = require('fs');",
        "process.on('SIGTERM', () => {});",
        "fs.writeFileSync('stubborn-pid.txt', String(process.pid));",
        "setInterval(() => {}, 1000);",
      ].join("");
      const startedAt = Date.now();
      const response = await rawExecute(client, {
        executionId: "px-stubborn",
        kind: "process.exec",
        payload: { program: "node", args: ["-e", source], timeoutMs: 2_000 },
        timeoutMs: 60_000,
      });
      assert.equal(response.status, "EXECUTION_STATUS_TIMED_OUT");
      const elapsed = Date.now() - startedAt;
      assert.ok(elapsed < 30_000, `escalation must not wait out the process: took ${elapsed}ms`);

      const pid = Number((await readFile(join(root, "stubborn-pid.txt"), "utf8")).trim());
      assert.ok(
        await waitUntilDead(pid, 15_000),
        `pid ${pid} ignored SIGTERM and survived — the escalation must actually reach SIGKILL`,
      );
    } finally {
      client.close();
    }
  });

  it("a timeout terminates the process and reports TIMED_OUT (§67)", async (t) => {
    if (!requireBinary(t)) return;
    const client = rawClient(`127.0.0.1:${port}`);
    try {
      const source = [
        "const fs = require('fs');",
        "fs.writeFileSync('timeout-pid.txt', String(process.pid));",
        "setTimeout(() => {}, 120000);",
      ].join("");
      const startedAt = Date.now();
      const response = await rawExecute(client, {
        executionId: "px-timeout",
        kind: "process.exec",
        payload: { program: "node", args: ["-e", source], timeoutMs: 2_000 },
        timeoutMs: 60_000,
      });
      assert.equal(response.status, "EXECUTION_STATUS_TIMED_OUT");
      assert.ok(
        Date.now() - startedAt < 30_000,
        "the spec's 2s timeout must win over the 120s sleep",
      );
      const pid = Number((await readFile(join(root, "timeout-pid.txt"), "utf8")).trim());
      assert.ok(await waitUntilDead(pid, 15_000), `pid ${pid} survived the timeout`);
    } finally {
      client.close();
    }
  });

  it("the execution deadline still bounds a process that asked for longer (§24)", async (t) => {
    if (!requireBinary(t)) return;
    const client = rawClient(`127.0.0.1:${port}`);
    try {
      const startedAt = Date.now();
      const response = await rawExecute(client, {
        executionId: "px-deadline-wins",
        kind: "process.exec",
        // The spec asks for 50s; the execution deadline is 2s. The MINIMUM
        // applies, so the engine stays the single timeout authority.
        payload: {
          program: "node",
          args: ["-e", "setTimeout(() => {}, 120000)"],
          timeoutMs: 50_000,
        },
        timeoutMs: 2_000,
      });
      assert.equal(response.status, "EXECUTION_STATUS_TIMED_OUT");
      assert.ok(Date.now() - startedAt < 30_000);
    } finally {
      client.close();
    }
  });
});

/** Is a pid genuinely alive? `kill(pid, 0)` performs the existence and
 *  permission check without delivering a signal — the real test, not a guess. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntilDead(pid: number, withinMs: number): Promise<boolean> {
  const deadline = Date.now() + withinMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return !isAlive(pid);
}

/* --- idempotency over the wire (§58/§59/§72) ---------------------------- */

describe("idempotency for an effectful capability (§58/§59)", () => {
  it("a duplicate replays and spawns no second process", async (t) => {
    if (!requireBinary(t)) return;
    const client = rawClient(`127.0.0.1:${port}`);
    try {
      // The marker file APPENDS, so a wrongly-repeated execution would show up
      // as a second line. The file is the authority, not the responses.
      const payload = nodeScript(
        "require('fs').appendFileSync('dup-marker.txt', process.pid + '\\n')",
      );
      const first = await rawExecute(client, {
        executionId: "px-dup",
        kind: "process.exec",
        payload,
      });
      assert.equal(first.disposition, "EXECUTION_DISPOSITION_NEW");
      assert.equal(await markerLines("dup-marker.txt"), 1);

      for (let i = 0; i < 5; i++) {
        const again = await rawExecute(client, {
          executionId: "px-dup",
          kind: "process.exec",
          payload,
        });
        assert.equal(again.disposition, "EXECUTION_DISPOSITION_REPLAYED");
      }
      assert.equal(
        await markerLines("dup-marker.txt"),
        1,
        "five duplicates must not have run a second process",
      );
    } finally {
      client.close();
    }
  });

  it("a LOST RESPONSE replays on retry and spawns no second process (§58)", async (t) => {
    if (!requireBinary(t)) return;
    // The Slice 11 transport-uncertainty scenario, now with a real effect: the
    // process runs to completion and its terminal record commits, but the
    // client never sees the answer because the call is abandoned mid-flight.
    // Retrying the SAME executionId must REPLAY that stored result rather than
    // running the command a second time.
    //
    // The RPC is cancelled client-side, not the execution: the worker detaches
    // an accepted execution from its RPC future precisely so a dropped
    // connection cannot abandon claimed work. A deliberate `Cancel` RPC is the
    // only thing that cancels an execution.
    const client = rawClient(`127.0.0.1:${port}`);
    try {
      const payload = nodeScript(
        "require('fs').appendFileSync('lost-marker.txt', process.pid + '\\n'); setTimeout(() => {}, 300)",
      );
      // A REAL in-flight call, really cancelled client-side. The worker never
      // learns the client stopped listening, so it runs the process to
      // completion and commits its terminal record regardless.
      const abandoned = rawExecutePending(client, {
        executionId: "px-lost",
        kind: "process.exec",
        payload,
      });
      const abandonedSettled = abandoned.catch(() => null);
      // Cancel only once the claim is genuinely on disk, so the abandonment
      // lands mid-execution rather than before the worker has accepted it.
      await waitForState("px-lost", (state) => state === "STARTED" || state === "SUCCEEDED");
      abandoned.cancel();
      await abandonedSettled;

      // Wait for the REAL terminal record — the process genuinely ran and
      // committed even though nobody read the response.
      await waitForState("px-lost", (state) => state === "SUCCEEDED");
      assert.equal(
        await markerLines("lost-marker.txt"),
        1,
        "the abandoned call really did run the process",
      );

      // The retry the control plane would send: same id, same request.
      const retry = await rawExecute(client, {
        executionId: "px-lost",
        kind: "process.exec",
        payload,
      });
      assert.equal(retry.disposition, "EXECUTION_DISPOSITION_REPLAYED");
      assert.equal(retry.status, "EXECUTION_STATUS_SUCCEEDED");
      assert.equal(
        await markerLines("lost-marker.txt"),
        1,
        "the retry must NOT have run a second process",
      );
    } finally {
      client.close();
    }
  });

  it("the same executionId with a different program is a conflict, and nothing runs (§59)", async (t) => {
    if (!requireBinary(t)) return;
    const client = rawClient(`127.0.0.1:${port}`);
    try {
      await rawExecute(client, {
        executionId: "px-conflict",
        kind: "process.exec",
        payload: nodeScript("console.log('first')"),
      });
      const clash = await rawExecute(client, {
        executionId: "px-conflict",
        kind: "process.exec",
        payload: nodeScript("require('fs').writeFileSync('conflict-must-not-exist.txt', 'x')"),
      });
      assert.equal(clash.disposition, "EXECUTION_DISPOSITION_REFUSED");
      assert.equal(clash.error?.code, "EXECUTION_ID_CONFLICT");
      await assert.rejects(
        access(join(root, "conflict-must-not-exist.txt")),
        "a conflicting request must never execute",
      );
    } finally {
      client.close();
    }
  });

  it("50 duplicates of one id spawn exactly ONE real process (§73)", async (t) => {
    if (!requireBinary(t)) return;
    const client = rawClient(`127.0.0.1:${port}`);
    try {
      // A real hold so the 50 requests genuinely overlap inside the worker.
      const payload = nodeScript(
        "require('fs').appendFileSync('race-marker.txt', process.pid + '\\n'); setTimeout(() => {}, 400)",
      );
      const responses = await Promise.all(
        Array.from({ length: 50 }, () =>
          rawExecute(client, { executionId: "px-race", kind: "process.exec", payload }),
        ),
      );
      const dispatched = responses.filter((r) => r.disposition === "EXECUTION_DISPOSITION_NEW");
      assert.equal(dispatched.length, 1, "exactly one of 50 concurrent duplicates may dispatch");
      assert.equal(
        await markerLines("race-marker.txt"),
        1,
        "the real file must show exactly one process",
      );
    } finally {
      client.close();
    }
  });

  it("50 DISTINCT executions all run under the existing concurrency bound (§72)", async (t) => {
    if (!requireBinary(t)) return;
    const client = rawClient(`127.0.0.1:${port}`);
    try {
      const startedAt = Date.now();
      const responses = await Promise.all(
        Array.from({ length: 50 }, (_, i) =>
          rawExecute(client, {
            executionId: `px-conc-${i}`,
            kind: "process.exec",
            payload: nodeScript(`console.log(${i})`),
            timeoutMs: 60_000,
          }),
        ),
      );
      for (const [i, response] of responses.entries()) {
        assert.equal(response.status, "EXECUTION_STATUS_SUCCEEDED", response.error?.message);
        assert.equal(response.disposition, "EXECUTION_DISPOSITION_NEW");
        assert.equal(output(response).stdout.trim(), String(i));
      }
      // The worker is still healthy and its permits were all returned.
      const health = await adapter.health();
      assert.equal(health.activeExecutions, 0, "every concurrency permit must be returned");
       
      console.log(`  [perf] 50 concurrent distinct process.exec: ${Date.now() - startedAt}ms wall`);
    } finally {
      client.close();
    }
  });
});

/* --- the safety invariant this slice makes real (§57) ------------------- */

describe("EXECUTION_OUTCOME_UNKNOWN for a real killed process (§57)", () => {
  it("a real process killed mid-execution yields UNKNOWN_OUTCOME and is NEVER re-run", async (t) => {
    if (!requireBinary(t)) return;
    // The single most important property in the slice, proven end to end with
    // a REAL effect: the process writes a marker file and then sleeps. The
    // worker is SIGKILLed after the record is STARTED and before any terminal
    // state can be committed. On restart the same request must be answered
    // with EXECUTION_OUTCOME_UNKNOWN, and the marker must still show exactly
    // ONE effect — no automatic re-run.
    const client = rawClient(`127.0.0.1:${port}`);
    const payload = nodeScript(
      "require('fs').appendFileSync('crash-marker.txt', process.pid + '\\n'); setTimeout(() => {}, 30000)",
    );

    // Fire and deliberately do not await: the worker dies under it.
    const doomed = rawExecute(client, {
      executionId: "px-crash",
      kind: "process.exec",
      payload,
      timeoutMs: 60_000,
    }).catch(() => null);

    // Wait until the claim is genuinely on disk AND the effect has genuinely
    // happened, so the test is deterministic rather than racing the worker.
    const deadline = Date.now() + 20_000;
    for (;;) {
      const db = new DatabaseSync(storePath, { readOnly: true });
      const row = db
        .prepare("select state from execution_records where execution_id = ?")
        .get("px-crash") as { state: string } | undefined;
      db.close();
      const marked = await markerLines("crash-marker.txt");
      if (row?.state === "STARTED" && marked === 1) break;
      if (Date.now() > deadline)
        throw new Error("the worker never claimed px-crash or never ran the process");
      await new Promise((r) => setTimeout(r, 25));
    }

    // The effect has REALLY happened exactly once at this point.
    assert.equal(await markerLines("crash-marker.txt"), 1);

    await killWorker(server);
    server = null;
    await doomed;
    client.close();

    server = await startWorker(port);
    const afterRestart = rawClient(`127.0.0.1:${port}`);
    try {
      const answer = await rawExecute(afterRestart, {
        executionId: "px-crash",
        kind: "process.exec",
        payload,
        timeoutMs: 20_000,
      });
      assert.equal(answer.disposition, "EXECUTION_DISPOSITION_UNKNOWN_OUTCOME");
      assert.equal(answer.error?.code, "EXECUTION_OUTCOME_UNKNOWN");
      assert.match(answer.error?.message ?? "", /NON_IDEMPOTENT/);
      // The decisive assertion: the effect happened EXACTLY ONCE. A runtime
      // that re-ran the orphan would show two lines here.
      assert.equal(
        await markerLines("crash-marker.txt"),
        1,
        "the effect must NOT have run a second time",
      );
    } finally {
      afterRestart.close();
    }
  });

  it("a terminal process result survives SIGKILL + restart and REPLAYS (§58)", async (t) => {
    if (!requireBinary(t)) return;
    const client = rawClient(`127.0.0.1:${port}`);
    const payload = nodeScript(
      "require('fs').appendFileSync('restart-marker.txt', process.pid + '\\n')",
    );
    try {
      const first = await rawExecute(client, {
        executionId: "px-restart",
        kind: "process.exec",
        payload,
      });
      assert.equal(first.disposition, "EXECUTION_DISPOSITION_NEW");
      assert.equal(await markerLines("restart-marker.txt"), 1);
      client.close();

      await killWorker(server);
      server = null;
      server = await startWorker(port);

      const afterRestart = rawClient(`127.0.0.1:${port}`);
      try {
        const replayed = await rawExecute(afterRestart, {
          executionId: "px-restart",
          kind: "process.exec",
          payload,
        });
        assert.equal(
          replayed.disposition,
          "EXECUTION_DISPOSITION_REPLAYED",
          "the record must survive the restart",
        );
        assert.equal(
          await markerLines("restart-marker.txt"),
          1,
          "a restart must not re-run the process",
        );
      } finally {
        afterRestart.close();
      }
    } catch (err) {
      client.close();
      throw err;
    }
  });
});

/* --- performance, measured (§92/§93) ------------------------------------ */

describe("measured performance (§92)", () => {
  it("reports real spawn overhead and output-heavy latency", async (t) => {
    if (!requireBinary(t)) return;
    const client = rawClient(`127.0.0.1:${port}`);
    try {
      const samples: number[] = [];
      for (let i = 0; i < 10; i++) {
        const startedAt = Date.now();
        const response = await rawExecute(client, {
          executionId: `px-perf-${i}`,
          kind: "process.exec",
          payload: nodeScript("process.exit(0)"),
        });
        assert.equal(response.status, "EXECUTION_STATUS_SUCCEEDED");
        samples.push(Date.now() - startedAt);
      }
      samples.sort((a, b) => a - b);
       
      console.log(
        `  [perf] short node command over gRPC: min ${samples[0]}ms median ${samples[5]}ms max ${samples[samples.length - 1]}ms`,
      );
      // No claim about being fast — only that the bound is real and honoured.
      assert.ok(samples[samples.length - 1] < 30_000);
    } finally {
      client.close();
    }
  });

  it("output bounds really cap the worker's memory under a flood (§93)", async (t) => {
    if (!requireBinary(t)) return;
    // Measured, not theoretical: the worker's REAL resident set is read from
    // /proc before and after a process emits 80 MiB across both streams with a
    // 64 KiB retention limit. If the drain buffered everything, RSS would grow
    // by tens of megabytes.
    const client = rawClient(`127.0.0.1:${port}`);
    const rss = (): number => {
      const statm = readFileSync(`/proc/${server?.pid}/statm`, "utf8");
      // Field 2 is resident pages; 4 KiB pages on this platform.
      return Number(statm.split(" ")[1]) * 4096;
    };
    try {
      const before = rss();
      const source = [
        "const chunk = 'y'.repeat(65536);",
        "for (let i = 0; i < 640; i++) { process.stdout.write(chunk); process.stderr.write(chunk); }",
      ].join("");
      const startedAt = Date.now();
      const response = await rawExecute(client, {
        executionId: "px-mem",
        kind: "process.exec",
        payload: {
          program: "node",
          args: ["-e", source],
          stdoutLimitBytes: 65536,
          stderrLimitBytes: 65536,
        },
        timeoutMs: 120_000,
      });
      const elapsed = Date.now() - startedAt;
      assert.equal(response.status, "EXECUTION_STATUS_SUCCEEDED", response.error?.message);
      const result = output(response);
      assert.equal(
        result.stdoutBytes + result.stderrBytes,
        2 * 640 * 65536,
        "80 MiB really crossed the pipes",
      );
      const after = rss();
      const growthMb = (after - before) / (1024 * 1024);
       
      console.log(
        `  [perf] 80MiB across both pipes in ${elapsed}ms; worker RSS ${(before / 1048576).toFixed(1)}MB -> ${(after / 1048576).toFixed(1)}MB (+${growthMb.toFixed(1)}MB)`,
      );
      assert.ok(
        growthMb < 32,
        `worker RSS grew ${growthMb.toFixed(1)}MB while 80MiB was discarded — the bound is not capping memory`,
      );
    } finally {
      client.close();
    }
  });
});
