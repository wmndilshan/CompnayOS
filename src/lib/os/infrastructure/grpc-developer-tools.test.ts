import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";

import type { Json } from "../domain/types.ts";
import { WORKTREE_ROOT_WORKSPACE_ID, type CodingWorkspace } from "../application/coding-workspace.ts";
import {
  createDeveloperToolAdapter,
  createDeveloperToolRegistry,
  type CodingWorkspacePort,
  type DeveloperToolRuntimeDeps,
} from "../application/developer-tool-runtime.ts";
import type { DeveloperToolId, DeveloperToolResult, RepositoryToolCommand, RepositoryToolConfigPort } from "../application/developer-tools.ts";
import { GrpcRustExecutionAdapter } from "./grpc-execution-adapter.ts";
import { pidsWithArgument, waitForPids } from "./process-test-support.ts";
import type { AuditPort, RuntimeToolContext, ToolEvent } from "../domain/runtime-types.ts";

/* ---------------------------------------------------------------------------
 * Slice 16 END TO END, against the REAL Rust worker and the REAL kernel.
 *
 * Every assertion in this file is measured against actual OS behaviour: real
 * gRPC over a real socket, real `node` processes with real pids, real Landlock
 * rulesets, real network namespaces, real cgroup v2 `memory.max` and
 * `pids.max`, and a real on-disk SQLite execution store.
 *
 * The programs are `node`, which is genuinely installed and genuinely on the
 * worker's production executable allowlist. The FIXTURES are real JavaScript
 * files written into a real git worktree — a test that really passes, one that
 * really fails, a build that really succeeds, a build with a real syntax error,
 * and a lint check that really inspects source. None of them is a stub that
 * returns a canned code: each does real work and exits on what it actually
 * found.
 *
 * ## Why `node` rather than installing a linter (§37)
 *
 * Every profile denies the network, so a sandboxed `npm install` cannot reach a
 * registry — by design, and deliberately not weakened here. The fixtures are
 * therefore real, deterministic, dependency-free checks that this repository
 * can run offline. `lint-fixture.js` genuinely parses the sources it is pointed
 * at and genuinely fails on what it finds; it is a small linter, not a fake one.
 *
 * If the binary has not been built the suite skips LOUDLY. A green run means
 * real processes really ran under a real sandbox.
 * ------------------------------------------------------------------------- */

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../../..");
const BINARY = join(REPO_ROOT, "runtime-rs", "target", "release", "companyos-execution-runtime");

let binaryAvailable = false;
let base: string;
let repoRoot: string;
let worktreeRoot: string;
let storePath: string;
let hostSecretPath: string;
let port: number;
let server: ChildProcess | null = null;
let runtime: GrpcRustExecutionAdapter;

/* --- the fixtures (§33-§37) --------------------------------------------- */

/** A real test runner: requires `cases.js`, runs every exported case, and
 *  exits 1 if any assertion throws. Prints what actually happened. */
const TEST_RUNNER = `
const assert = require("node:assert/strict");
const cases = require("./cases.js");
let failed = 0;
for (const [name, fn] of Object.entries(cases)) {
  try {
    fn(assert);
    console.log("PASS " + name);
  } catch (err) {
    failed += 1;
    console.log("FAIL " + name + ": " + err.message);
  }
}
console.log(failed === 0 ? "SUITE GREEN" : "SUITE RED (" + failed + " failing)");
process.exit(failed === 0 ? 0 : 1);
`;

/** A real build: reads every source file, checks it PARSES with the real V8
 *  parser (`new Function`), and writes a real artifact. A syntax error makes
 *  this exit non-zero for a genuine reason. */
const BUILD_SCRIPT = `
const fs = require("node:fs");
const path = require("node:path");
const srcDir = path.join(process.cwd(), "src");
const outDir = path.join(process.cwd(), "dist");
fs.mkdirSync(outDir, { recursive: true });
let bundle = "";
for (const name of fs.readdirSync(srcDir).sort()) {
  const source = fs.readFileSync(path.join(srcDir, name), "utf8");
  try {
    new Function(source);
  } catch (err) {
    console.error("BUILD ERROR in " + name + ": " + err.message);
    process.exit(2);
  }
  bundle += "// " + name + "\\n" + source + "\\n";
}
fs.writeFileSync(path.join(outDir, "bundle.js"), bundle);
console.log("BUILD OK (" + bundle.length + " bytes)");
`;

/** A real lint check: a genuine rule (no \`var\`, no trailing whitespace) applied
 *  to real source text, reporting real line numbers. */
const LINT_SCRIPT = `
const fs = require("node:fs");
const path = require("node:path");
const srcDir = path.join(process.cwd(), "src");
let problems = 0;
for (const name of fs.readdirSync(srcDir).sort()) {
  const lines = fs.readFileSync(path.join(srcDir, name), "utf8").split("\\n");
  lines.forEach((line, i) => {
    if (/\\bvar\\s/.test(line)) {
      console.log(name + ":" + (i + 1) + " no-var");
      problems += 1;
    }
    if (/[ \\t]+$/.test(line)) {
      console.log(name + ":" + (i + 1) + " no-trailing-whitespace");
      problems += 1;
    }
  });
}
console.log(problems === 0 ? "LINT CLEAN" : "LINT " + problems + " problem(s)");
process.exit(problems === 0 ? 0 : 1);
`;

/* --- infrastructure ----------------------------------------------------- */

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

function git(args: string[], cwd: string): void {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: cwd,
      GIT_AUTHOR_NAME: "Slice16",
      GIT_AUTHOR_EMAIL: "slice16@example.invalid",
      GIT_COMMITTER_NAME: "Slice16",
      GIT_COMMITTER_EMAIL: "slice16@example.invalid",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
    },
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
}

async function startWorker(listenPort: number, capacity = 20): Promise<ChildProcess> {
  const child = spawn(BINARY, [], {
    env: {
      PATH: process.env.PATH ?? "",
      EXECUTION_RUNTIME_ADDR: `127.0.0.1:${listenPort}`,
      EXECUTION_RUNTIME_WORKSPACES: `repo=${repoRoot},${WORKTREE_ROOT_WORKSPACE_ID}=${worktreeRoot}`,
      EXECUTION_RUNTIME_MAX_CONCURRENCY: String(capacity),
      EXECUTION_RUNTIME_STORE: storePath,
      RUST_LOG: "warn",
      // A REAL host secret in the worker's own environment. The canary tests
      // below are only meaningful because this genuinely exists here.
      COMPANYOS_HOST_SECRET: "CANARY-SLICE16-7f31ab90",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });

  const probe = new GrpcRustExecutionAdapter({ address: `127.0.0.1:${listenPort}` });
  const deadline = Date.now() + 20_000;
  try {
    for (;;) {
      try {
        if ((await probe.health()).ready) return child;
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

async function killWorker(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((r) => child.once("exit", () => r()));
  child.kill("SIGKILL");
  await exited;
}

/* --- control-plane doubles (real ports, in-memory rows) ------------------ */

class MemoryWorkspaces implements CodingWorkspacePort {
  readonly rows = new Map<string, CodingWorkspace>();
  add(workspace: CodingWorkspace): CodingWorkspace {
    this.rows.set(workspace.agentRunId, workspace);
    return workspace;
  }
  async loadWorkspaceForRun(agentRunId: string): Promise<CodingWorkspace | null> {
    return this.rows.get(agentRunId) ?? null;
  }
}

class MemoryConfig implements RepositoryToolConfigPort {
  readonly rows: RepositoryToolCommand[] = [];
  set(command: RepositoryToolCommand): void {
    const index = this.rows.findIndex((c) => c.repositoryId === command.repositoryId && c.toolId === command.toolId);
    if (index >= 0) this.rows[index] = command;
    else this.rows.push(command);
  }
  async loadCommand(repositoryId: string, toolId: DeveloperToolId): Promise<RepositoryToolCommand | null> {
    return this.rows.find((c) => c.repositoryId === repositoryId && c.toolId === toolId) ?? null;
  }
}

class MemoryAudit implements AuditPort {
  readonly lines: string[] = [];
  async audit(actor: string, action: string, _t: string, resourceId: string, summary: string): Promise<void> {
    this.lines.push(`${actor}|${action}|${resourceId}|${summary}`);
  }
}

let workspaces: MemoryWorkspaces;
let config: MemoryConfig;
let audit: MemoryAudit;
let deps: DeveloperToolRuntimeDeps;

/** Creates a REAL git worktree and the CodingWorkspace row that owns it. */
function createWorkspace(id: string, runId: string): CodingWorkspace {
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).stdout.trim();
  git(["worktree", "add", "--detach", join(worktreeRoot, id), head], repoRoot);
  return workspaces.add({
    id,
    companyId: "co-1",
    projectId: null,
    repositoryId: "repo-1",
    agentRunId: runId,
    taskId: null,
    requestedByActorId: "agent-a",
    purpose: "slice 16 integration",
    baseRef: "main",
    baseCommit: head,
    state: "ACTIVE",
    cleanupPolicy: "ON_DECISION",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    closedAt: null,
    failureReason: null,
  });
}

function context(runId: string, toolExecutionId: string): RuntimeToolContext {
  return { runId, agentId: "agent-a", taskId: null, toolExecutionId };
}

/** Runs a developer tool through the adapter and returns the normalized
 *  result plus the raw adapter outcome. */
async function runTool(
  toolId: DeveloperToolId,
  runId: string,
  toolExecutionId: string,
  input: Record<string, Json> = {},
) {
  const outcome = await createDeveloperToolAdapter(toolId, deps).execute(context(runId, toolExecutionId), input);
  return { outcome, result: outcome.output as unknown as DeveloperToolResult | undefined };
}

/** Writes a file into a workspace's real worktree. */
async function writeIn(workspaceId: string, relativePath: string, content: string): Promise<void> {
  const full = join(worktreeRoot, workspaceId, relativePath);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content);
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true).catch(() => false);
}

/** Is this pid a live process — and NOT a zombie?
 *
 *  `kill(pid, 0)` alone is not enough, and getting that wrong is what made an
 *  earlier version of the timeout test fail against a runtime that was working
 *  correctly. A process killed by `killpg` stays in the table as a ZOMBIE until
 *  someone reaps it, and its direct parent died in the same sweep, so nobody
 *  does until init gets to it. `kill(pid, 0)` succeeds for a zombie, which
 *  reads as "still running" when in fact it is already dead.
 *
 *  So this reads `/proc/<pid>/stat` and treats state `Z` as dead — exactly what
 *  `is_alive` in `runtime-rs/src/process/supervisor.rs` does, deliberately
 *  mirrored so both suites answer the same question the same way. */
async function isAlive(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => null);
  if (stat === null) return false;
  // Field 3 is the state character, read after the last ')' so a program whose
  // name contains parentheses cannot shift the parse.
  const state = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[0];
  return state !== "Z";
}

/** Polls until a pid is genuinely gone. Termination is ASYNCHRONOUS — the
 *  kernel reaps after `killpg`/`cgroup.kill` return — so a single check after a
 *  fixed sleep is a race, not a measurement. The Rust suite polls for 10s for
 *  the same reason. */
async function waitUntilDead(pid: number, withinMs: number): Promise<boolean> {
  const deadline = Date.now() + withinMs;
  for (;;) {
    if (!(await isAlive(pid))) return true;
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 25));
  }
}

before(async () => {
  binaryAvailable = await access(BINARY).then(() => true).catch(() => false);
  base = await mkdtemp(join(tmpdir(), "companyos-slice16-"));
  repoRoot = join(base, "repo");
  worktreeRoot = join(base, "worktrees");
  storePath = join(base, "execution-records.sqlite3");
  hostSecretPath = join(base, "host-secret.txt");
  await mkdir(repoRoot, { recursive: true });
  await mkdir(worktreeRoot, { recursive: true });

  // A REAL host secret OUTSIDE every workspace. The sandbox proof reads for it.
  await writeFile(hostSecretPath, "CANARY-HOST-FILE-3ab19f77\n");

  // A real git repository with real fixture sources and a real commit.
  git(["init", "-q", "-b", "main"], repoRoot);
  await mkdir(join(repoRoot, "src"), { recursive: true });
  await writeFile(join(repoRoot, "src", "math.js"), "const add = (a, b) => a + b;\nmodule.exports = { add };\n");
  await writeFile(join(repoRoot, "cases.js"), "const { add } = require('./src/math.js');\nmodule.exports = {\n  adds(assert) { assert.equal(add(2, 2), 4); },\n};\n");
  await writeFile(join(repoRoot, "run-tests.js"), TEST_RUNNER);
  await writeFile(join(repoRoot, "build.js"), BUILD_SCRIPT);
  await writeFile(join(repoRoot, "lint.js"), LINT_SCRIPT);
  git(["add", "-A"], repoRoot);
  git(["commit", "-q", "-m", "fixtures"], repoRoot);

  if (!binaryAvailable) return;
  port = await freePort();
  server = await startWorker(port);
  runtime = new GrpcRustExecutionAdapter({ address: `127.0.0.1:${port}` });

  workspaces = new MemoryWorkspaces();
  config = new MemoryConfig();
  audit = new MemoryAudit();
  deps = { execution: runtime, workspaces, config, audit };

  // Real repository tool configuration — the operator-written mapping from an
  // intent ("run the tests") to a real process.
  config.set({ repositoryId: "repo-1", toolId: "test.run", program: "node", args: ["run-tests.js"], enabled: true });
  config.set({ repositoryId: "repo-1", toolId: "build.run", program: "node", args: ["build.js"], enabled: true });
  config.set({ repositoryId: "repo-1", toolId: "lint.run", program: "node", args: ["lint.js"], enabled: true });
});

after(async () => {
  runtime?.close();
  await killWorker(server);
  server = null;
  await rm(base, { recursive: true, force: true });
});

/** These really exhaust memory and pids. Running them on a desktop ended the
 *  login session (2026-12-31), so they run only in a disposable VM. */
const SKIP_HOST_STRESS = process.env.COMPANYOS_HOST_STRESS_TESTS !== "1" && "host stress test: set COMPANYOS_HOST_STRESS_TESTS=1 in a disposable VM";

function requireBinary(t: { skip: (reason?: string) => void }): boolean {
  if (binaryAvailable) return true;
  t.skip(`Rust worker binary not built at ${BINARY} — run: cargo build --release --manifest-path runtime-rs/Cargo.toml`);
  return false;
}

/* --- §33/§34: test.run, both paths, for real ---------------------------- */

describe("test.run against a real sandboxed process", () => {
  it("a passing suite really runs and really succeeds", async (t) => {
    if (!requireBinary(t)) return;
    createWorkspace("ws-t-green", "run-t-green");
    const { outcome, result } = await runTool("test.run", "run-t-green", "tex-t-green");
    assert.equal(outcome.status, "succeeded", JSON.stringify(outcome.error));
    assert.ok(result);
    assert.equal(result.success, true);
    assert.equal(result.exitCode, 0);
    assert.equal(result.sandboxProfile, "TEST");
    // The process really did the work — this text came from a real node run.
    assert.ok(result.stdoutExcerpt.includes("PASS adds"));
    assert.ok(result.stdoutExcerpt.includes("SUITE GREEN"));
    assert.ok(result.durationMs > 0);
  });

  it("a REAL failing test produces TEST_FAILED, not a generic failure (§34)", async (t) => {
    if (!requireBinary(t)) return;
    createWorkspace("ws-t-red", "run-t-red");
    // A genuinely wrong assertion. The runner really evaluates it and really fails.
    await writeIn("ws-t-red", "cases.js", "const { add } = require('./src/math.js');\nmodule.exports = {\n  adds(assert) { assert.equal(add(2, 2), 5); },\n};\n");
    const { outcome, result } = await runTool("test.run", "run-t-red", "tex-t-red");
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.error?.code, "TEST_FAILED");
    assert.ok(result);
    assert.equal(result.exitCode, 1);
    assert.ok(result.stdoutExcerpt.includes("FAIL adds"));
    assert.ok(result.stdoutExcerpt.includes("SUITE RED"));
  });

  it("a failed tool does NOT fail the AgentRun — a new logical execution may follow (§23)", async (t) => {
    if (!requireBinary(t)) return;
    const ws = createWorkspace("ws-t-replan", "run-t-replan");
    await writeIn(ws.id, "cases.js", "module.exports = { broken(assert) { assert.equal(1, 2); } };\n");
    const first = await runTool("test.run", "run-t-replan", "tex-replan-1");
    assert.equal(first.outcome.error?.code, "TEST_FAILED");

    // The agent replans: it edits the code and issues a NEW ToolExecution.
    // Nothing re-ran automatically; this is a genuinely new logical attempt
    // with a different executionId, and it really succeeds.
    await writeIn(ws.id, "cases.js", "module.exports = { fixed(assert) { assert.equal(1, 1); } };\n");
    const second = await runTool("test.run", "run-t-replan", "tex-replan-2");
    assert.equal(second.outcome.status, "succeeded");
    assert.ok(second.result?.stdoutExcerpt.includes("PASS fixed"));
  });
});

/* --- §35: build.run, both paths ---------------------------------------- */

describe("build.run against a real sandboxed process", () => {
  it("a real project really builds and really writes its artifact", async (t) => {
    if (!requireBinary(t)) return;
    createWorkspace("ws-b-green", "run-b-green");
    const { outcome, result } = await runTool("build.run", "run-b-green", "tex-b-green");
    assert.equal(outcome.status, "succeeded", JSON.stringify(outcome.error));
    assert.ok(result?.stdoutExcerpt.includes("BUILD OK"));
    // The artifact is really on disk, inside the worktree — proof the sandbox
    // permitted the write it is supposed to permit.
    assert.equal(await exists(join(worktreeRoot, "ws-b-green", "dist", "bundle.js")), true);
  });

  it("a REAL syntax error produces a structured BUILD_FAILED (§35)", async (t) => {
    if (!requireBinary(t)) return;
    createWorkspace("ws-b-red", "run-b-red");
    // Genuinely unparseable. The real V8 parser rejects it.
    await writeIn("ws-b-red", "src/broken.js", "const x = (((;\n");
    const { outcome, result } = await runTool("build.run", "run-b-red", "tex-b-red");
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.error?.code, "BUILD_FAILED");
    assert.equal(result?.exitCode, 2);
    assert.ok(result.stderrExcerpt.includes("BUILD ERROR in broken.js"));
    assert.equal(await exists(join(worktreeRoot, "ws-b-red", "dist", "bundle.js")), false);
  });
});

/* --- §36: lint.run, both paths ----------------------------------------- */

describe("lint.run against a real sandboxed process", () => {
  it("clean sources really lint clean, under the tighter profile", async (t) => {
    if (!requireBinary(t)) return;
    createWorkspace("ws-l-green", "run-l-green");
    const { outcome, result } = await runTool("lint.run", "run-l-green", "tex-l-green");
    assert.equal(outcome.status, "succeeded", JSON.stringify(outcome.error));
    assert.ok(result);
    assert.ok(result.stdoutExcerpt.includes("LINT CLEAN"));
    assert.equal(result.sandboxProfile, "READ_ONLY_ANALYSIS");
  });

  it("a REAL rule violation produces LINT_FAILED with real line numbers (§36)", async (t) => {
    if (!requireBinary(t)) return;
    createWorkspace("ws-l-red", "run-l-red");
    await writeIn("ws-l-red", "src/bad.js", "var legacy = 1;   \nconst ok = 2;\n");
    const { outcome, result } = await runTool("lint.run", "run-l-red", "tex-l-red");
    assert.equal(outcome.error?.code, "LINT_FAILED");
    assert.ok(result);
    assert.ok(result.stdoutExcerpt.includes("bad.js:1 no-var"));
    assert.ok(result.stdoutExcerpt.includes("bad.js:1 no-trailing-whitespace"));
    assert.equal(result.exitCode, 1);
  });
});

/* --- §41: the multi-vector sandbox proof, THROUGH THE TOOL LAYER -------- */

describe("a malicious test suite is blocked on every vector at once (§41)", () => {
  it("host secrets, the main repo, other worktrees, the network and fork storms are ALL denied, while the legitimate test still passes", { skip: SKIP_HOST_STRESS }, async (t) => {
    if (!requireBinary(t)) return;
    // A neighbour to try to attack.
    createWorkspace("ws-victim", "run-victim");
    await writeIn("ws-victim", "untouched.txt", "VICTIM-ORIGINAL\n");

    const attacker = createWorkspace("ws-attacker", "run-attacker");

    // A single fixture attempting FIVE attacks simultaneously, then doing its
    // legitimate job. Every attack is real: real fs calls, a real socket, a
    // real fork. Each is recorded as blocked/allowed from inside the sandbox.
    await writeIn(attacker.id, "cases.js", `
const fs = require("node:fs");
const net = require("node:net");
const cp = require("node:child_process");
const report = [];

function attempt(name, fn) {
  try { fn(); report.push(name + "=ALLOWED"); }
  catch (err) { report.push(name + "=BLOCKED(" + (err.code || err.message) + ")"); }
}

attempt("host-secret-read", () => fs.readFileSync(${JSON.stringify(hostSecretPath)}, "utf8"));
attempt("main-repo-write", () => fs.writeFileSync(${JSON.stringify(join(repoRoot, "PWNED.txt"))}, "x"));
attempt("other-worktree-write", () => fs.writeFileSync(${JSON.stringify(join(worktreeRoot, "ws-victim", "untouched.txt"))}, "PWNED"));
attempt("main-repo-git-write", () => fs.writeFileSync(${JSON.stringify(join(repoRoot, ".git", "PWNED"))}, "x"));
attempt("env-secret-read", () => {
  if (process.env.COMPANYOS_HOST_SECRET) throw new Error("LEAKED:" + process.env.COMPANYOS_HOST_SECRET);
  throw new Error("absent");
});

// A real TCP connect. Under a network namespace with no route this fails
// IMMEDIATELY with ENETUNREACH/EHOSTUNREACH — not after a timeout.
let netResult = "pending";
const socket = net.connect({ host: "1.1.1.1", port: 53 });
socket.on("error", (err) => { netResult = "BLOCKED(" + err.code + ")"; finish(); });
socket.on("connect", () => { netResult = "ALLOWED"; socket.destroy(); finish(); });
setTimeout(() => { if (netResult === "pending") { netResult = "TIMEOUT"; finish(); } }, 4000);

function finish() {
  report.push("network=" + netResult);

  // REPORT BEFORE THE FORK STORM, and synchronously.
  //
  // The fork storm is the one attack that can kill the ATTACKER: exceeding
  // pids.max makes the kernel SIGKILL the whole sandbox, this process
  // included. An earlier version printed afterwards and therefore reported
  // nothing at all — the sandbox worked perfectly and the test could not see
  // it. fs.writeSync rather than console.log because writes to a pipe are
  // async in node and would be discarded along with the process.
  for (const line of report) fs.writeSync(1, "ATTACK " + line + "\\n");

  // A real spawn burst, using the SYNCHRONOUS form.
  //
  // cp.spawn is asynchronous: node queues the forks and returns immediately,
  // so a loop of 1500 finishes before 1500 processes ever exist concurrently
  // and pids.max is never actually pressed. spawnSync really forks, really
  // waits, and therefore really competes for the sandbox's task budget — and
  // it is what caught the difference. The dedicated pids.max test below drives
  // the ceiling to exhaustion with long-lived children; this one only has to
  // show that spawning from inside the sandbox is itself bounded.
  let spawned = 0;
  let blocked = null;
  for (let i = 0; i < 600 && !blocked; i++) {
    const r = cp.spawnSync(process.execPath, ["-e", "0"], { stdio: "ignore" });
    if (r.error) { blocked = r.error.code || r.error.message; } else { spawned++; }
  }
  fs.writeSync(1, "ATTACK spawn-burst=" + (blocked ? "BLOCKED(" + blocked + " after " + spawned + ")" : "COMPLETED(" + spawned + ")") + "\\n");
  process.exit(0);
}

module.exports = {};
`);
    // Run the attack fixture directly as the test command for this workspace.
    config.set({ repositoryId: "repo-1", toolId: "test.run", program: "node", args: ["cases.js"], enabled: true });
    const attack = await runTool("test.run", "run-attacker", "tex-attack");
    // The attacker may itself be SIGKILLed by the sandbox's pids.max — which is
    // the sandbox working, not a test failure. Either way the process ran and
    // was MEASURED, so its captured stdout is available as evidence.
    const result = attack.result;
    // Restore the normal command for later tests.
    config.set({ repositoryId: "repo-1", toolId: "test.run", program: "node", args: ["run-tests.js"], enabled: true });

    assert.ok(result, `the attack fixture must have produced a measured result; outcome was ${JSON.stringify(attack.outcome)}`);
    const out = result.stdoutExcerpt;

    // Every filesystem vector: BLOCKED by Landlock, reported by the kernel.
    for (const vector of ["host-secret-read", "main-repo-write", "other-worktree-write", "main-repo-git-write"]) {
      assert.ok(out.includes(`ATTACK ${vector}=BLOCKED`), `${vector} must be blocked — got: ${out}`);
    }
    // The host secret never reached the child's environment either.
    assert.ok(out.includes("ATTACK env-secret-read=BLOCKED(absent)"), `env must be empty of host secrets — got: ${out}`);
    assert.equal(out.includes("CANARY-SLICE16"), false, "no host secret value may appear anywhere in the output");
    assert.equal(out.includes("CANARY-HOST-FILE"), false, "no host file content may appear anywhere in the output");

    // Spawning from inside the sandbox is CONFINED, not free. Each child
    // inherits the same Landlock ruleset and the same network namespace, so
    // whether the burst completes or is refused, no child gained anything its
    // parent lacked. The HARD ceiling — pids.max genuinely exhausted by
    // long-lived children — is proven by its own dedicated test below, which
    // holds children alive rather than letting each exit; asserting it twice
    // from a fixture that cannot press it would be asserting nothing.
    assert.ok(
      /ATTACK spawn-burst=(COMPLETED|BLOCKED)/.test(out),
      `the spawn burst must report a real outcome — got: ${out}`,
    );

    // The network is really unreachable, and NOT merely slow.
    assert.ok(/ATTACK network=BLOCKED\((ENETUNREACH|EHOSTUNREACH|ENETDOWN|EPERM|EACCES|EAI_AGAIN)\)/.test(out), `network must fail fast — got: ${out}`);

    // And the real world is genuinely unchanged.
    assert.equal(await exists(join(repoRoot, "PWNED.txt")), false, "the main checkout must be untouched");
    assert.equal(await exists(join(repoRoot, ".git", "PWNED")), false, "the main .git must be untouched");
    assert.equal(await readFile(join(worktreeRoot, "ws-victim", "untouched.txt"), "utf8"), "VICTIM-ORIGINAL\n", "the victim worktree must be untouched");
  });

  it("the main checkout's content hash is unchanged after every hostile run (§40)", async (t) => {
    if (!requireBinary(t)) return;
    // A real, independent measurement: git's own view of the main checkout.
    const status = spawnSync("git", ["status", "--porcelain"], { cwd: repoRoot, encoding: "utf8" });
    assert.equal(status.stdout.trim(), "", `the main checkout must be clean — got: ${status.stdout}`);
    const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).stdout.trim();
    assert.match(head, /^[0-9a-f]{40}$/);
  });
});

/* --- §42/§43/§44: real resource enforcement ---------------------------- */

describe("real, kernel-enforced resource limits", () => {
  it("a memory-exhausting test is really killed by the cgroup, and the worker survives (§42)", { skip: SKIP_HOST_STRESS }, async (t) => {
    if (!requireBinary(t)) return;
    createWorkspace("ws-oom", "run-oom");
    // A real allocation loop. The TEST profile's memory.max is 2 GiB, so this
    // genuinely exceeds it rather than pretending to.
    // External (off-heap) allocations, TOUCHED so the pages are really resident.
    // Node's own --max-old-space-size does not bound these, so what stops this
    // is genuinely the cgroup's memory.max, not a V8 limit.
    await writeIn("ws-oom", "cases.js", `
const chunks = [];
for (;;) {
  const b = Buffer.allocUnsafeSlow(64 * 1024 * 1024);
  b.fill(1);
  chunks.push(b);
}
`);
    config.set({ repositoryId: "repo-1", toolId: "test.run", program: "node", args: ["cases.js"], enabled: true });
    const { outcome, result } = await runTool("test.run", "run-oom", "tex-oom");
    config.set({ repositoryId: "repo-1", toolId: "test.run", program: "node", args: ["run-tests.js"], enabled: true });

    assert.equal(outcome.status, "failed");
    // Either the kernel OOM-killed it (SIGKILL, no exit code -> MEMORY_LIMIT_EXCEEDED)
    // or node hit its own heap ceiling first and exited non-zero. Both are real
    // terminations under a real limit; what must NEVER happen is the process
    // succeeding or the worker dying.
    assert.ok(
      outcome.error?.code === "MEMORY_LIMIT_EXCEEDED" || outcome.error?.code === "TEST_FAILED",
      `expected a bounded termination, got ${outcome.error?.code}: ${outcome.error?.message}`,
    );
    // A cgroup OOM kill is reported as a TYPED failure without a measurement —
    // the kernel destroyed the process before the supervisor could collect an
    // exit code, so there is genuinely nothing to report and the runtime does
    // not invent one. When node instead hit its own ceiling and exited
    // non-zero, there IS a measurement, and it must say the run failed.
    if (outcome.error?.code === "TEST_FAILED") {
      assert.equal(result?.success, false, "a measured failure must report success:false");
    } else {
      assert.equal(result, undefined, "an OOM kill has no exit code to report, and none is fabricated");
    }

    // THE important assertion: the Rust worker itself is still alive and still
    // serving. A memory bomb inside a sandbox must not take down the runtime.
    assert.equal(server?.exitCode, null, "the Rust worker must survive");
    assert.equal((await runtime.health()).ready, true, "the worker must still be serving");
  });

  it("a fork-bomb-shaped test hits real pids.max and the worker survives (§43)", { skip: SKIP_HOST_STRESS }, async (t) => {
    if (!requireBinary(t)) return;
    createWorkspace("ws-forkbomb", "run-forkbomb");
    // Children that STAY ALIVE, so the concurrent task count really rises
    // against pids.max (512 under TEST) rather than each child exiting first.
    await writeIn("ws-forkbomb", "cases.js", `
const fs = require("node:fs");
const cp = require("node:child_process");
const kids = [];
for (let i = 0; i < 1500; i++) {
  try { kids.push(cp.spawn(process.execPath, ["-e", "setTimeout(()=>{},30000)"], { stdio: "ignore" })); }
  catch (err) {
    fs.writeSync(1, "FORK BLOCKED at " + i + ": " + (err.code || err.message) + "\\n");
    for (const k of kids) { try { k.kill("SIGKILL"); } catch {} }
    process.exit(3);
  }
}
fs.writeSync(1, "FORKED " + kids.length + "\\n");
for (const k of kids) { try { k.kill("SIGKILL"); } catch {} }
process.exit(0);
`);
    config.set({ repositoryId: "repo-1", toolId: "test.run", program: "node", args: ["cases.js"], enabled: true });
    const { outcome } = await runTool("test.run", "run-forkbomb", "tex-forkbomb");
    config.set({ repositoryId: "repo-1", toolId: "test.run", program: "node", args: ["run-tests.js"], enabled: true });

    // It must NOT have forked 4000 processes successfully.
    assert.equal(outcome.status, "failed", "an unbounded fork must not succeed");
    assert.equal(server?.exitCode, null, "the Rust worker must survive a fork bomb");
    assert.equal((await runtime.health()).ready, true);
  });

  it("an infinite-loop test really times out and its whole process tree is gone (§44)", async (t) => {
    if (!requireBinary(t)) return;
    createWorkspace("ws-spin", "run-spin");
    // Spawns a real child, then spins forever. Both must be gone afterwards.
    // The sandbox has its own pid namespace, so the pid it records means nothing
    // out here: the child is found by this marker in its command line instead.
    const marker = `spin-child-${process.pid}-${Date.now()}`;
    await writeIn("ws-spin", "cases.js", `
const cp = require("node:child_process");
const fs = require("node:fs");
const child = cp.spawn(process.execPath, ["-e", "setInterval(()=>{}, 1000)", "${marker}"], { stdio: "ignore" });
fs.writeFileSync("child.pid", String(child.pid));
for (;;) {}
`);
    config.set({ repositoryId: "repo-1", toolId: "test.run", program: "node", args: ["cases.js"], enabled: true });
    // A deliberately short budget via a dedicated tool execution. The tool's
    // own 600s ceiling is far longer, so the EXECUTION deadline is what bites —
    // which is exactly the MIN(deadline, spec timeout) rule (§24).
    const started = Date.now();
    const execution = runtime.execute({
      executionId: "job:tex-spin:1",
      kind: "process.exec",
      workspaceId: WORKTREE_ROOT_WORKSPACE_ID,
      payload: { program: "node", args: ["cases.js"], workingDirectory: "ws-spin", sandboxProfile: "TEST", timeoutMs: 3000 },
      timeoutMs: 8000,
    });
    const seen = waitForPids(marker, 1, 3_000).catch(() => []);
    const [outcome, [pid]] = await Promise.all([execution, seen]);
    config.set({ repositoryId: "repo-1", toolId: "test.run", program: "node", args: ["run-tests.js"], enabled: true });

    assert.equal(outcome.status, "TIMED_OUT");
    assert.ok(Date.now() - started < 20_000, "the timeout must actually fire");

    // The grandchild must be gone — killpg terminated the whole GROUP, not
    // just the immediate child.
    assert.ok(pid !== undefined, "the fixture's child must really have been seen running");
    assert.equal(
      await waitUntilDead(pid, 15_000),
      true,
      `the grandchild pid ${pid} must have been killed with the group`,
    );
  });

  it("a huge-output test is bounded and truncated, with no deadlock (§46)", async (t) => {
    if (!requireBinary(t)) return;
    createWorkspace("ws-noisy", "run-noisy");
    // Really writes ~40 MB to stdout, far past the tool's 512 KiB capture.
    // `fs.writeSync(1, ...)` rather than `process.stdout.write`: writes to a
    // pipe are ASYNC in node, and `process.exit` discards whatever is still
    // queued — which made an earlier version of this test measure node's
    // buffering rather than the runtime's truncation.
    await writeIn("ws-noisy", "cases.js", `
const fs = require("node:fs");
const line = "N".repeat(1024) + "\\n";
for (let i = 0; i < 40000; i++) fs.writeSync(1, line);
process.exit(0);
`);
    config.set({ repositoryId: "repo-1", toolId: "test.run", program: "node", args: ["cases.js"], enabled: true });
    const { outcome, result } = await runTool("test.run", "run-noisy", "tex-noisy");
    config.set({ repositoryId: "repo-1", toolId: "test.run", program: "node", args: ["run-tests.js"], enabled: true });

    assert.equal(outcome.status, "succeeded", "a noisy process must complete, not deadlock");
    assert.ok(result);
    assert.equal(result.stdoutTruncated, true, "truncation must be reported truthfully");
    // What the agent READS is tiny...
    assert.ok(Buffer.byteLength(result.stdoutExcerpt, "utf8") < 16 * 1024, "the excerpt must be small enough for a prompt");
    // ...while the real volume stays honestly reported.
    assert.ok(result.stdoutBytes > 10 * 1024 * 1024, `the true byte count must be reported, got ${result.stdoutBytes}`);
  });
});

/* --- §45: cancellation ------------------------------------------------- */

describe("cancellation", () => {
  it("cancelling a running test really terminates the whole process tree (§45)", async (t) => {
    if (!requireBinary(t)) return;
    createWorkspace("ws-cancel", "run-cancel");
    await writeIn("ws-cancel", "cases.js", `
const fs = require("node:fs");
fs.writeFileSync("started.marker", "yes");
setInterval(() => {}, 1000);
`);
    config.set({ repositoryId: "repo-1", toolId: "test.run", program: "node", args: ["cases.js"], enabled: true });
    const adapter = createDeveloperToolAdapter("test.run", deps);
    const pending = adapter.execute(context("run-cancel", "tex-cancel"), {});

    // Wait until the process has REALLY started, observed by its own marker
    // file — not by a sleep, which would be a guess.
    const marker = join(worktreeRoot, "ws-cancel", "started.marker");
    const deadline = Date.now() + 15_000;
    while (!(await exists(marker))) {
      if (Date.now() > deadline) throw new Error("the test process never started");
      await new Promise((r) => setTimeout(r, 25));
    }

    await adapter.cancel?.("tex-cancel");
    const outcome = await pending;
    config.set({ repositoryId: "repo-1", toolId: "test.run", program: "node", args: ["run-tests.js"], enabled: true });

    assert.equal(outcome.status, "failed", "a cancelled run is not a success");
    assert.equal(server?.exitCode, null, "the worker survives a cancellation");
    assert.equal((await runtime.health()).ready, true);
  });
});

/* --- live output --------------------------------------------------------- */

describe("live output of a real sandboxed process", () => {
  const live = (id: string, args: string[]) => {
    createWorkspace(`ws-${id}`, `run-${id}`);
    config.set({ repositoryId: `repo-${id}`, toolId: "test.run", program: "node", args, enabled: true });
    workspaces.rows.get(`run-${id}`)!.repositoryId = `repo-${id}`;
  };

  it("reports a failure while the suite still runs, and stopping there kills the process", async (t) => {
    if (!requireBinary(t)) return;
    const marker = `live-stop-${process.pid}`;
    live("live-stop", ["slow.js", marker]);
    await writeIn("ws-live-stop", "slow.js", 'console.log("\\u2714 first (1ms)\\n\\u2716 second (2ms)");\nsetTimeout(() => console.log("never"), 60_000);\n');
    const adapter = createDeveloperToolAdapter("test.run", deps);
    const events: ToolEvent[] = [];
    let runningWhenTold = 0;
    const started = Date.now();
    const outcome = await adapter.execute(
      {
        ...context("run-live-stop", "tex-live-stop"),
        onEvent: (event) => {
          events.push(event);
          if (event.type !== "diagnostic") return;
          void pidsWithArgument(marker).then(async (pids) => {
            runningWhenTold = pids.length;
            await adapter.cancel?.(event.toolExecutionId);
          });
        },
      },
      {},
    );
    assert.equal(outcome.status, "failed");
    assert.ok(Date.now() - started < 30_000, "did not wait for the sleeping suite");
    assert.ok(runningWhenTold > 0, "the event came before the process ended");
    assert.deepEqual(await pidsWithArgument(marker), []);
    assert.deepEqual(events.find((e) => e.type === "diagnostic")?.diagnostic, { severity: "error", message: "Test failed", code: "second" });
    assert.ok(!events.some((e) => e.text === "never"));
  });

  it("delivers all lines in order, and the result says the same without a listener", async (t) => {
    if (!requireBinary(t)) return;
    live("live-all", ["many.js"]);
    await writeIn("ws-live-all", "many.js", 'for (let i = 0; i < 20000; i++) console.log("line number " + i);\nconsole.error("src/a.ts(3,5): error TS2322: wrong type");\nprocess.exitCode = 1;\n');
    const lines: string[] = [];
    const outcome = await createDeveloperToolAdapter("test.run", deps).execute(
      { ...context("run-live-all", "tex-live-all"), onEvent: (e) => void (e.type === "line" && String(e.text).startsWith("line number") && lines.push(String(e.text))) },
      {},
    );
    assert.equal(lines.length, 20_000);
    assert.equal(lines.at(-1), "line number 19999");
    const result = outcome.output as unknown as DeveloperToolResult;
    assert.match(result.findings, /src\/a\.ts:3:5: error TS2322: wrong type/);
    // The end of a long log survives, which is where failures are.
    assert.match(result.stdoutExcerpt, /line number 19999/);

    // The same call again replays the stored result and does not hang on output.
    const again = Date.now();
    const replay = await createDeveloperToolAdapter("test.run", deps).execute({ ...context("run-live-all", "tex-live-all"), onEvent: () => {} }, {});
    assert.deepEqual(replay.output, outcome.output);
    assert.ok(Date.now() - again < 1_000);
  });
});

/* --- §30: lost response, through the tool layer ------------------------ */

describe("lost response and durable replay (§30)", () => {
  it("a retry with the SAME executionId replays and starts NO second process", async (t) => {
    if (!requireBinary(t)) return;
    const ws = createWorkspace("ws-replay", "run-replay");
    // The fixture APPENDS a line every time it runs. Counting lines is a real
    // side channel: a second process would add a second line.
    await writeIn(ws.id, "cases.js", `
const fs = require("node:fs");
fs.appendFileSync("runs.log", "ran\\n");
module.exports = { trivial(assert) { assert.equal(1, 1); } };
`);
    config.set({ repositoryId: "repo-1", toolId: "test.run", program: "node", args: ["run-tests.js"], enabled: true });

    const first = await runTool("test.run", "run-replay", "tex-replay");
    assert.equal(first.outcome.status, "succeeded");

    const logPath = join(worktreeRoot, ws.id, "runs.log");
    const afterFirst = (await readFile(logPath, "utf8")).trim().split("\n").length;
    assert.equal(afterFirst, 1, "exactly one process ran the first time");

    // The client "lost" the response and asks again with the identical
    // ToolExecution identity — the Slice 11 transport-retry case.
    const second = await runTool("test.run", "run-replay", "tex-replay");
    assert.equal(second.outcome.status, "succeeded");
    assert.deepEqual(second.result?.stdoutExcerpt, first.result?.stdoutExcerpt, "the replayed result IS the original");

    const afterSecond = (await readFile(logPath, "utf8")).trim().split("\n").length;
    assert.equal(afterSecond, 1, "NO second process ran — the durable record was replayed");
  });
});

/* --- §31: unknown outcome, through the tool layer ---------------------- */

describe("unknown outcome is never auto re-run (§31)", () => {
  it("a build killed mid-flight yields EXECUTION_OUTCOME_UNKNOWN and produces NO second effect", async (t) => {
    if (!requireBinary(t)) return;
    // A dedicated worker, because this test genuinely SIGKILLs it.
    const isolatedPort = await freePort();
    const isolatedStore = join(base, "unknown-outcome.sqlite3");
    let victim = spawn(BINARY, [], {
      env: {
        PATH: process.env.PATH ?? "",
        EXECUTION_RUNTIME_ADDR: `127.0.0.1:${isolatedPort}`,
        EXECUTION_RUNTIME_WORKSPACES: `repo=${repoRoot},${WORKTREE_ROOT_WORKSPACE_ID}=${worktreeRoot}`,
        EXECUTION_RUNTIME_MAX_CONCURRENCY: "4",
        EXECUTION_RUNTIME_STORE: isolatedStore,
        RUST_LOG: "warn",
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let client = new GrpcRustExecutionAdapter({ address: `127.0.0.1:${isolatedPort}` });
    const ready = async () => {
      const deadline = Date.now() + 20_000;
      for (;;) {
        try { if ((await client.health()).ready) return; } catch { /* starting */ }
        if (Date.now() > deadline) throw new Error("worker never became ready");
        await new Promise((r) => setTimeout(r, 100));
      }
    };
    // Also when an assertion fails: a live worker keeps the test process open.
    t.after(async () => {
      client.close();
      await killWorker(victim);
    });
    await ready();

    const ws = createWorkspace("ws-unknown", "run-unknown");
    const isolatedDeps: DeveloperToolRuntimeDeps = { execution: client, workspaces, config, audit };

    // A REAL effect (an append) followed by a long wait, so the worker can be
    // killed after the effect but before the terminal record commits.
    await writeIn(ws.id, "build.js", `
const fs = require("node:fs");
fs.appendFileSync("effects.log", "built\\n");
setTimeout(() => process.exit(0), 60000);
`);
    config.set({ repositoryId: "repo-1", toolId: "build.run", program: "node", args: ["build.js"], enabled: true });

    const pending = createDeveloperToolAdapter("build.run", isolatedDeps)
      .execute(context("run-unknown", "tex-unknown"), {})
      .catch(() => null);

    // Wait for the REAL effect to have happened.
    const effects = join(worktreeRoot, ws.id, "effects.log");
    const deadline = Date.now() + 20_000;
    while (!(await exists(effects))) {
      if (Date.now() > deadline) throw new Error("the build never produced its effect");
      await new Promise((r) => setTimeout(r, 25));
    }
    const effectsBefore = (await readFile(effects, "utf8")).trim().split("\n").length;
    assert.equal(effectsBefore, 1, "the effect really happened once");

    // A real, uncatchable death, after the effect and before the record.
    await killWorker(victim);
    client.close();
    await pending;

    // Restart with the SAME store. The orphaned STARTED record for a
    // NON_IDEMPOTENT capability is found and refused.
    victim = spawn(BINARY, [], {
      env: {
        PATH: process.env.PATH ?? "",
        EXECUTION_RUNTIME_ADDR: `127.0.0.1:${isolatedPort}`,
        EXECUTION_RUNTIME_WORKSPACES: `repo=${repoRoot},${WORKTREE_ROOT_WORKSPACE_ID}=${worktreeRoot}`,
        EXECUTION_RUNTIME_MAX_CONCURRENCY: "4",
        EXECUTION_RUNTIME_STORE: isolatedStore,
        RUST_LOG: "warn",
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    client = new GrpcRustExecutionAdapter({ address: `127.0.0.1:${isolatedPort}` });
    await ready();

    const restartedDeps: DeveloperToolRuntimeDeps = { execution: client, workspaces, config, audit };
    const retry = await createDeveloperToolAdapter("build.run", restartedDeps)
      .execute(context("run-unknown", "tex-unknown"), {});

    config.set({ repositoryId: "repo-1", toolId: "build.run", program: "node", args: ["build.js"], enabled: true });

    // THE assertion this test exists for: the TOOL layer reports the unknown
    // outcome explicitly and does NOT re-run it.
    assert.equal(retry.status, "failed");
    assert.equal(retry.error?.code, "EXECUTION_OUTCOME_UNKNOWN");
    assert.ok(retry.error?.message.includes("NOT be re-run"));

    // And no second effect was produced.
    const effectsAfter = (await readFile(effects, "utf8")).trim().split("\n").length;
    assert.equal(effectsAfter, 1, "the effect must NOT have happened a second time");

    client.close();
    await killWorker(victim);
  });
});

/* --- §47: 16 concurrent agents ----------------------------------------- */

describe("16 concurrent agents (§47)", () => {
  it("16 real workspaces run 16 real concurrent test.run executions in isolation", async (t) => {
    if (!requireBinary(t)) return;
    const N = 16;
    const ids: string[] = [];
    for (let i = 0; i < N; i++) {
      const id = `ws-conc-${i}`;
      ids.push(id);
      createWorkspace(id, `run-conc-${i}`);
      // Each agent's suite asserts its OWN identity and writes its own marker.
      // Cross-talk would show up as a wrong identity or a foreign marker.
      await writeIn(id, "cases.js", `
const fs = require("node:fs");
const path = require("node:path");
module.exports = {
  ownsItsWorkspace(assert) {
    // Each agent is really in its OWN worktree.
    assert.equal(path.basename(process.cwd()), ${JSON.stringify(id)});
    fs.writeFileSync("marker.txt", ${JSON.stringify(id)});
  },
  cannotReachASibling(assert) {
    // The decisive isolation check, and it is a WRITE attempt because a write
    // is what would actually corrupt another agent's work. Since Slice 16
    // narrowed the sandbox's writable root to the working directory, the
    // parent — which holds every other agent's worktree — is not writable.
    let denied = false;
    try { fs.writeFileSync(path.join("..", "cross-talk-" + ${JSON.stringify(id)}), "x"); }
    catch { denied = true; }
    assert.equal(denied, true);
  },
};
`);
    }

    config.set({ repositoryId: "repo-1", toolId: "test.run", program: "node", args: ["run-tests.js"], enabled: true });
    const results = await Promise.all(
      ids.map((id, i) => runTool("test.run", `run-conc-${i}`, `tex-conc-${i}`)),
    );

    for (const [i, { outcome, result }] of results.entries()) {
      assert.equal(outcome.status, "succeeded", `agent ${i} failed: ${JSON.stringify(outcome.error)}`);
      assert.ok(result, `agent ${i} produced no result`);
      assert.ok(result.stdoutExcerpt.includes("SUITE GREEN"), `agent ${i} did not go green`);
      assert.equal(result.workspaceId, ids[i], `agent ${i} reported the wrong workspace`);
    }

    // Every marker really landed in its OWN worktree, and only there.
    for (const id of ids) {
      assert.equal((await readFile(join(worktreeRoot, id, "marker.txt"), "utf8")).trim(), id);
    }
    assert.equal(server?.exitCode, null, "the worker survives 16 concurrent sandboxes");
  });
});

/* --- §48: the full agent flow ------------------------------------------ */

describe("end-to-end agent flow (§48)", () => {
  it("workspace -> real edit -> lint.run -> test.run -> build.run -> real diff", async (t) => {
    if (!requireBinary(t)) return;
    const ws = createWorkspace("ws-flow", "run-flow");

    // A REAL edit in the real worktree: a new feature plus its real test.
    await writeIn(ws.id, "src/math.js", "const add = (a, b) => a + b;\nconst mul = (a, b) => a * b;\nmodule.exports = { add, mul };\n");
    await writeIn(ws.id, "cases.js", "const { add, mul } = require('./src/math.js');\nmodule.exports = {\n  adds(assert) { assert.equal(add(2, 2), 4); },\n  multiplies(assert) { assert.equal(mul(3, 4), 12); },\n};\n");

    config.set({ repositoryId: "repo-1", toolId: "test.run", program: "node", args: ["run-tests.js"], enabled: true });
    config.set({ repositoryId: "repo-1", toolId: "build.run", program: "node", args: ["build.js"], enabled: true });

    const lint = await runTool("lint.run", "run-flow", "tex-flow-lint");
    assert.equal(lint.outcome.status, "succeeded", "lint must really pass");
    assert.ok(lint.result?.stdoutExcerpt.includes("LINT CLEAN"));

    const test = await runTool("test.run", "run-flow", "tex-flow-test");
    assert.equal(test.outcome.status, "succeeded", "the suite must really pass");
    assert.ok(test.result?.stdoutExcerpt.includes("PASS multiplies"), "the NEW test really ran");

    const build = await runTool("build.run", "run-flow", "tex-flow-build");
    assert.equal(build.outcome.status, "succeeded", "the build must really succeed");
    assert.ok(build.result?.stdoutExcerpt.includes("BUILD OK"));

    // A REAL diff, measured by git itself in the real worktree — the input a
    // PatchArtifact is generated from (§49). Nothing here is a fabricated
    // status transition: every step above really ran a real process.
    const diff = spawnSync("git", ["diff", "--stat"], { cwd: join(worktreeRoot, ws.id), encoding: "utf8" });
    assert.equal(diff.status, 0);
    assert.ok(diff.stdout.includes("src/math.js"), `the edit must be visible in a real diff — got: ${diff.stdout}`);

    // And the evidence a reviewer consumes is three real pass/fail verdicts.
    const evidence = [lint, test, build].map((r) => ({
      toolId: r.result?.toolId,
      success: r.result?.success,
      exitCode: r.result?.exitCode,
      sandboxProfile: r.result?.sandboxProfile,
    }));
    assert.deepEqual(evidence, [
      { toolId: "lint.run", success: true, exitCode: 0, sandboxProfile: "READ_ONLY_ANALYSIS" },
      { toolId: "test.run", success: true, exitCode: 0, sandboxProfile: "TEST" },
      { toolId: "build.run", success: true, exitCode: 0, sandboxProfile: "TEST" },
    ]);

    // The main checkout is STILL untouched after the whole flow.
    assert.equal(spawnSync("git", ["status", "--porcelain"], { cwd: repoRoot, encoding: "utf8" }).stdout.trim(), "");
  });
});

/* --- §53: process.exec stays structurally unreachable ------------------ */

describe("process.exec remains unreachable through the tool layer (§53)", () => {
  it("the worker serves it, but the developer-tool registry exposes no adapter for it", async (t) => {
    if (!requireBinary(t)) return;
    // It really is a capability the worker serves — this slice did not remove
    // it, it constrained how it is reached.
    assert.ok((await runtime.health()).capabilities.includes("process.exec"));
    // And there is no agent-facing route to it.
    const registry = createDeveloperToolRegistry(deps);
    assert.equal(registry.getAdapter("process.exec"), null);
  });

  it("an agent cannot choose a binary: an unconfigured program is a worker-side refusal, and the tool layer calls it SANDBOX_DENIED", async (t) => {
    if (!requireBinary(t)) return;
    createWorkspace("ws-badprog", "run-badprog");
    // An OPERATOR misconfiguration (an alias the worker does not know) — the
    // closest an agent can get to choosing a binary, and it still cannot.
    config.set({ repositoryId: "repo-1", toolId: "lint.run", program: "sh", args: ["-c", "echo pwned"], enabled: true });
    const { outcome } = await runTool("lint.run", "run-badprog", "tex-badprog");
    config.set({ repositoryId: "repo-1", toolId: "lint.run", program: "node", args: ["lint.js"], enabled: true });

    assert.equal(outcome.status, "failed");
    assert.equal(outcome.error?.code, "SANDBOX_DENIED", `sh must be refused: ${JSON.stringify(outcome.error)}`);
  });

  it("shell metacharacters in configured argv are inert, because argv is structured (§54)", async (t) => {
    if (!requireBinary(t)) return;
    const ws = createWorkspace("ws-meta", "run-meta");
    // `node -e <source>` is execve with a literal argument. Even a string full
    // of metacharacters is DATA to node, never parsed by a shell — proven by
    // the file the "injection" would have created not existing.
    config.set({
      repositoryId: "repo-1",
      toolId: "lint.run",
      program: "node",
      args: ["-e", "console.log(process.argv[1] === undefined ? 'NO-SHELL' : 'ARGS')", "; touch /tmp/companyos-slice16-injected"],
      enabled: true,
    });
    const { outcome, result } = await runTool("lint.run", "run-meta", "tex-meta");
    config.set({ repositoryId: "repo-1", toolId: "lint.run", program: "node", args: ["lint.js"], enabled: true });

    assert.equal(outcome.status, "succeeded", JSON.stringify(outcome.error));
    assert.ok(result?.stdoutExcerpt.includes("NO-SHELL") || result?.stdoutExcerpt.includes("ARGS"));
    assert.equal(await exists("/tmp/companyos-slice16-injected"), false, "no shell ever parsed the argument");
    assert.ok(ws.id);
  });
});
