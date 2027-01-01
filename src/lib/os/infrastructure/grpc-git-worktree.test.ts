import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { after, before, describe, it } from "node:test";
import { workerClientOptions } from "./worker-token.ts";
import { GrpcRustExecutionAdapter } from "./grpc-execution-adapter.ts";
import { EXECUTION_PROTOCOL_VERSION } from "../ports/execution-runtime.ts";
import type {
  GitDiffOutput,
  GitPatchValidateOutput,
  GitStatusOutput,
  GitWorktreeCreateOutput,
  GitWorktreeReconcileOutput,
  GitWorktreeRemoveOutput,
} from "../ports/execution-runtime.ts";
import {
  computePatchSha256,
  createPatchArtifact,
  isStaleAgainst,
  withPatchStatus,
} from "../application/coding-workspace.ts";

/* ---------------------------------------------------------------------------
 * The Git worktree + patch family against the REAL Rust worker
 * (Phase D Slice 14 §70–§73).
 *
 * Everything here runs against the actual compiled release binary, over real
 * gRPC on a real TCP socket, against REAL Git repositories created on disk with
 * the real `git` binary, backed by a real on-disk SQLite record store. Nothing
 * is simulated: a fake would only prove the fake behaves.
 *
 * The central proof this file exists for is §38: the MAIN CHECKOUT IS
 * BYTE-IDENTICAL before and after a full create/modify/test/patch/cleanup
 * cycle across multiple worktrees. Everything else is in service of being able
 * to state that honestly.
 *
 * If the binary has not been built the suite skips LOUDLY rather than passing
 * vacuously. A green run means real worktrees really existed.
 * ------------------------------------------------------------------------- */

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../../..");
const BINARY = join(REPO_ROOT, "runtime-rs", "target", "release", "companyos-execution-runtime");
const PROTO_PATH = join(REPO_ROOT, "runtime-rs", "proto", "execution.proto");

/** The well-known workspace id the runtime derives worktree paths from. Must
 *  match `WORKTREE_ROOT_WORKSPACE_ID` in the Rust worktree module. */
const WORKTREE_ROOT_WORKSPACE_ID = "companyos-worktrees";

let binaryAvailable = false;
let base: string;
/** The fixture repository — this suite's stand-in for a "main checkout". */
let repoRoot: string;
/** The runtime-owned worktree root. */
let worktreeRoot: string;
let storePath: string;
let port: number;
let server: ChildProcess | null = null;
let adapter: GrpcRustExecutionAdapter;
let baseCommit: string;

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

let client: RawClient;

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

let executionCounter = 0;

function rawExecute(request: {
  executionId?: string;
  kind: string;
  workspaceId?: string;
  payload: Record<string, unknown>;
  timeoutMs?: number;
}): Promise<RawExecuteResponse> {
  const executionId = request.executionId ?? `exec-${++executionCounter}-${Date.now()}`;
  return new Promise((resolvePromise, rejectPromise) => {
    client.Execute(
      {
        protocolVersion: EXECUTION_PROTOCOL_VERSION,
        executionId,
        kind: request.kind,
        // The REPOSITORY workspace by default: worktree paths are derived from
        // the separate runtime-owned root, never from this.
        workspaceId: request.workspaceId ?? "repo",
        payloadJson: JSON.stringify(request.payload),
        timeoutMs: request.timeoutMs ?? 60_000,
        metadata: { agentRunId: "", toolExecutionId: "", backgroundJobId: "" },
      },
      { deadline: new Date(Date.now() + (request.timeoutMs ?? 60_000) + 10_000) },
      (err, response) =>
        err
          ? rejectPromise(err)
          : resolvePromise(normalize(response as RawExecuteResponse)),
    );
  });
}

/** The raw proto enum arrives prefixed (`EXECUTION_STATUS_SUCCEEDED`), and the
 *  disposition likewise. Stripped once, here, so every assertion below reads
 *  in the same vocabulary the TypeScript contract uses. */
function normalize(response: RawExecuteResponse): RawExecuteResponse {
  return {
    ...response,
    status: response.status?.replace(/^EXECUTION_STATUS_/, ""),
    disposition: response.disposition?.replace(/^EXECUTION_DISPOSITION_/, ""),
  };
}

/** Executes and asserts success, returning the typed output. */
async function ok<T>(request: Parameters<typeof rawExecute>[0]): Promise<T> {
  const response = await rawExecute(request);
  assert.equal(
    response.status,
    "SUCCEEDED",
    `${request.kind} failed: ${response.error?.code} ${response.error?.message}`,
  );
  return JSON.parse(response.outputJson) as T;
}

/** Runs a real git command during fixture SETUP.
 *
 *  Deliberately NOT the hardened runner: a fixture needs to commit and
 *  configure, which the production command set cannot express — and must not
 *  be able to. */
function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_AUTHOR_NAME: "CompanyOS Test",
      GIT_AUTHOR_EMAIL: "test@companyos.invalid",
      GIT_COMMITTER_NAME: "CompanyOS Test",
      GIT_COMMITTER_EMAIL: "test@companyos.invalid",
    },
  });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

/** A deterministic content hash over a whole directory tree, EXCLUDING `.git`
 *  administrative state but INCLUDING every tracked and untracked working
 *  file, plus directory structure and symlink targets.
 *
 *  This is what the main-checkout-protection proof compares (§38): if one byte
 *  of one file changed, or a file appeared or vanished, this value changes. */
async function hashTree(root: string): Promise<string> {
  const entries: Array<[string, Buffer]> = [];
  async function walk(dir: string): Promise<void> {
    const items = await readdir(dir, { withFileTypes: true });
    for (const item of items) {
      if (item.name === ".git") continue;
      const full = join(dir, item.name);
      const rel = relative(root, full);
      if (item.isDirectory()) {
        entries.push([`d:${rel}`, Buffer.alloc(0)]);
        await walk(full);
      } else if (item.isSymbolicLink()) {
        const { readlink } = await import("node:fs/promises");
        entries.push([`l:${rel}`, Buffer.from(await readlink(full))]);
      } else {
        entries.push([`f:${rel}`, await readFile(full)]);
      }
    }
  }
  await walk(root);
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const hash = createHash("sha256");
  for (const [path, bytes] of entries) {
    hash.update(path);
    hash.update(Buffer.from([0]));
    const length = Buffer.alloc(8);
    length.writeBigUInt64LE(BigInt(bytes.length));
    hash.update(length);
    hash.update(bytes);
  }
  return hash.digest("hex");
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
      // BOTH roots: the repository, and the runtime-owned worktree root. The
      // second is what makes worktree paths derivable without any caller ever
      // supplying one.
      EXECUTION_RUNTIME_WORKSPACES: `repo=${repoRoot},${WORKTREE_ROOT_WORKSPACE_ID}=${worktreeRoot}`,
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

function requireBinary(t: { skip: (reason?: string) => void }): boolean {
  if (!binaryAvailable) {
    t.skip("release binary not built — run: npm run runtime:rust:build");
    return false;
  }
  return true;
}

before(async () => {
  binaryAvailable = await access(BINARY)
    .then(() => true)
    .catch(() => false);
  if (!binaryAvailable) return;

  base = await mkdtemp(join(tmpdir(), "companyos-git-slice14-"));
  repoRoot = join(base, "repo");
  worktreeRoot = join(base, "worktrees");
  storePath = join(base, "executions.sqlite");
  await mkdir(repoRoot, { recursive: true });
  await mkdir(worktreeRoot, { recursive: true });

  // A REAL git repository with real commits.
  git(repoRoot, "init", "-q", "-b", "main");
  await writeFile(join(repoRoot, "README.md"), "# fixture\n");
  await writeFile(join(repoRoot, "src.txt"), "line one\nline two\n");
  await writeFile(join(repoRoot, "delete-me.txt"), "gone soon\n");
  await mkdir(join(repoRoot, "lib"), { recursive: true });
  await writeFile(
    join(repoRoot, "lib", "charge.js"),
    "function charge(cents) {\n  return cents;\n}\nmodule.exports = { charge };\n",
  );
  git(repoRoot, "add", "-A");
  git(repoRoot, "commit", "-qm", "initial");
  baseCommit = git(repoRoot, "rev-parse", "HEAD");

  port = await freePort();
  server = await startWorker(port);
  adapter = new GrpcRustExecutionAdapter({ address: `127.0.0.1:${port}` });
  client = rawClient(`127.0.0.1:${port}`);
});

after(async () => {
  client?.close();
  adapter?.close();
  if (server && server.exitCode === null) {
    const exited = new Promise<void>((r) => server?.once("exit", () => r()));
    server.kill("SIGKILL");
    await exited;
  }
  // Explicit, complete cleanup (§76). Nothing this suite created survives it.
  if (base) await rm(base, { recursive: true, force: true });
});

describe("Slice 14 — worktree lifecycle over real gRPC (§70/§71)", () => {
  it("creates and removes a REAL worktree, and never leaks a host path", async (t) => {
    if (!requireBinary(t)) return;
    const created = await ok<GitWorktreeCreateOutput>({
      kind: "git.worktree.create",
      payload: { worktreeId: "lifecycle", baseCommit },
    });
    assert.equal(created.created, true);
    assert.equal(created.exists, true);
    // The response identifies the worktree RELATIVELY (§6) — an agent must
    // not learn this machine's directory layout.
    assert.equal(created.relativePath, "lifecycle");
    assert.ok(
      !JSON.stringify(created).includes(worktreeRoot),
      "no absolute host path may appear in the response",
    );
    // A real checkout really happened.
    assert.equal(
      await readFile(join(worktreeRoot, "lifecycle", "src.txt"), "utf8"),
      "line one\nline two\n",
    );

    const removed = await ok<GitWorktreeRemoveOutput>({
      kind: "git.worktree.remove",
      payload: { worktreeId: "lifecycle" },
    });
    // VERIFIED, not inferred from a zero exit code (§36).
    assert.equal(removed.removed, true);
    await assert.rejects(() => access(join(worktreeRoot, "lifecycle")));
  });

  it("deduplicates a repeated execution id instead of creating twice (§56)", async (t) => {
    if (!requireBinary(t)) return;
    const executionId = `dedupe-create-${Date.now()}`;
    const first = await rawExecute({
      executionId,
      kind: "git.worktree.create",
      payload: { worktreeId: "dedupe", baseCommit },
    });
    assert.equal(first.status, "SUCCEEDED");
    assert.equal(first.disposition, "NEW");

    // The SAME execution id again. It must be REPLAYED from the durable
    // record, not re-executed — a second `git worktree add` would fail
    // ("already exists"), and reporting that failure would be wrong: the
    // caller's operation genuinely succeeded once.
    const second = await rawExecute({
      executionId,
      kind: "git.worktree.create",
      payload: { worktreeId: "dedupe", baseCommit },
    });
    assert.equal(second.status, "SUCCEEDED");
    assert.equal(second.disposition, "REPLAYED", "a duplicate must replay, never re-run");
    assert.equal(second.outputJson, first.outputJson, "byte-identical stored answer");

    // And the same for REMOVE.
    const removeId = `dedupe-remove-${Date.now()}`;
    const firstRemove = await rawExecute({
      executionId: removeId,
      kind: "git.worktree.remove",
      payload: { worktreeId: "dedupe" },
    });
    assert.equal(firstRemove.disposition, "NEW");
    const secondRemove = await rawExecute({
      executionId: removeId,
      kind: "git.worktree.remove",
      payload: { worktreeId: "dedupe" },
    });
    assert.equal(secondRemove.disposition, "REPLAYED");
  });

  it("refuses a path-traversal worktree id before anything is created", async (t) => {
    if (!requireBinary(t)) return;
    for (const worktreeId of ["../escape", "..", "a/b", "/absolute", "-x", ""]) {
      const response = await rawExecute({
        kind: "git.worktree.create",
        payload: { worktreeId, baseCommit },
      });
      assert.equal(response.status, "FAILED", `${worktreeId} must be refused`);
      assert.equal(response.error?.code, "INVALID_INPUT", worktreeId);
    }
    // Nothing was created by any of them.
    assert.deepEqual(
      (await readdir(worktreeRoot)).filter((n) => n.includes("escape") || n.startsWith("-")),
      [],
    );
  });

  it("refuses an unpinned base commit (§14)", async (t) => {
    if (!requireBinary(t)) return;
    for (const bad of ["HEAD", "main", "HEAD@{upstream}", baseCommit.slice(0, 8)]) {
      const response = await rawExecute({
        kind: "git.worktree.create",
        payload: { worktreeId: "unpinned", baseCommit: bad },
      });
      assert.equal(response.status, "FAILED", bad);
      assert.equal(response.error?.code, "INVALID_INPUT", bad);
    }
  });
});

describe("Slice 14 — status and diff against real repositories (§44/§45/§46)", () => {
  it("reports a real clean tree, then real typed changes", async (t) => {
    if (!requireBinary(t)) return;
    await ok<GitWorktreeCreateOutput>({
      kind: "git.worktree.create",
      payload: { worktreeId: "statuswt", baseCommit },
    });
    const wt = join(worktreeRoot, "statuswt");

    const clean = await ok<GitStatusOutput>({
      kind: "git.status",
      payload: { worktreeId: "statuswt" },
    });
    assert.equal(clean.clean, true);
    assert.equal(clean.fileCount, 0);
    assert.equal(clean.headCommit, baseCommit);

    await writeFile(join(wt, "src.txt"), "line one\nCHANGED\n");
    await writeFile(join(wt, "brand-new.txt"), "created by an agent\n");
    await rm(join(wt, "delete-me.txt"));

    const dirty = await ok<GitStatusOutput>({
      kind: "git.status",
      payload: { worktreeId: "statuswt" },
    });
    assert.equal(dirty.clean, false);
    const byPath = new Map(dirty.files.map((f) => [f.path, f]));
    assert.equal(byPath.get("src.txt")?.unstaged, "MODIFIED");
    assert.equal(byPath.get("delete-me.txt")?.unstaged, "DELETED");
    assert.equal(byPath.get("brand-new.txt")?.unstaged, "UNTRACKED");

    await ok<GitWorktreeRemoveOutput>({
      kind: "git.worktree.remove",
      payload: { worktreeId: "statuswt" },
    });
  });

  it("includes UNTRACKED files in a diff, which a plain git diff omits (§45)", async (t) => {
    if (!requireBinary(t)) return;
    await ok<GitWorktreeCreateOutput>({
      kind: "git.worktree.create",
      payload: { worktreeId: "diffwt", baseCommit },
    });
    const wt = join(worktreeRoot, "diffwt");

    await writeFile(join(wt, "src.txt"), "line one\nCHANGED\n");
    await writeFile(join(wt, "brand-new.txt"), "created by an agent\n");
    await rm(join(wt, "delete-me.txt"));
    // A rename, so rename DETECTION is exercised rather than assumed.
    await writeFile(join(wt, "renamed.md"), await readFile(join(wt, "README.md"), "utf8"));
    await rm(join(wt, "README.md"));
    // A binary file.
    await writeFile(join(wt, "blob.bin"), Buffer.from([0, 1, 2, 255, 254]));

    const diff = await ok<GitDiffOutput>({
      kind: "git.diff",
      payload: { worktreeId: "diffwt", includePatch: true },
    });
    assert.equal(diff.baseCommit, baseCommit);
    const byPath = new Map(diff.files.map((f) => [f.path, f]));

    assert.equal(byPath.get("src.txt")?.changeType, "MODIFIED");
    assert.equal(byPath.get("delete-me.txt")?.changeType, "DELETED");
    // THE untracked assertion: a plain `git diff` reports nothing for this.
    assert.equal(byPath.get("brand-new.txt")?.changeType, "ADDED");
    assert.equal(byPath.get("renamed.md")?.changeType, "RENAMED");
    assert.equal(byPath.get("renamed.md")?.previousPath, "README.md");

    // A binary file carries metadata and NO fabricated line counts (§46).
    const blob = byPath.get("blob.bin");
    assert.equal(blob?.binary, true);
    assert.equal(blob?.additions, null);
    assert.equal(blob?.deletions, null);

    const patch = diff.patch ?? "";
    assert.ok(patch.includes("brand-new.txt"));
    assert.ok(patch.includes("created by an agent"));
    // The binary file's BYTES are not carried — only a marker.
    assert.ok(!patch.includes("GIT binary patch"), "V1 carries no binary blobs");

    await ok<GitWorktreeRemoveOutput>({
      kind: "git.worktree.remove",
      payload: { worktreeId: "diffwt" },
    });
  });

  it("never lets a .env canary reach the patch, but still reports the file (§50)", async (t) => {
    if (!requireBinary(t)) return;
    const CANARY = "CANARY-DOTENV-VALUE-51ab77";
    await ok<GitWorktreeCreateOutput>({
      kind: "git.worktree.create",
      payload: { worktreeId: "secretwt", baseCommit },
    });
    const wt = join(worktreeRoot, "secretwt");
    await writeFile(join(wt, ".env"), `API_KEY=${CANARY}\n`);
    await writeFile(join(wt, "ordinary.txt"), "safe content\n");

    const diff = await ok<GitDiffOutput>({
      kind: "git.diff",
      payload: { worktreeId: "secretwt", includePatch: true },
    });

    assert.ok(
      !JSON.stringify(diff).includes(CANARY),
      "the secret canary leaked into the diff response",
    );
    assert.ok((diff.patch ?? "").includes("safe content"), "ordinary files still diff");
    // The file IS reported — a reviewer must know a .env was touched.
    const env = diff.files.find((f) => f.path === ".env");
    assert.ok(env, ".env must still be reported");
    assert.equal(env?.contentExcluded, true);

    await ok<GitWorktreeRemoveOutput>({
      kind: "git.worktree.remove",
      payload: { worktreeId: "secretwt" },
    });
  });

  it("a symlink cannot smuggle host file contents into a patch (§50)", async (t) => {
    if (!requireBinary(t)) return;
    const CANARY = "CANARY-HOSTFILE-9d22ce";
    const outside = join(base, "outside-secret.txt");
    await writeFile(outside, `${CANARY}\n`);

    await ok<GitWorktreeCreateOutput>({
      kind: "git.worktree.create",
      payload: { worktreeId: "linkwt", baseCommit },
    });
    await symlink(outside, join(worktreeRoot, "linkwt", "leak.txt"));

    const diff = await ok<GitDiffOutput>({
      kind: "git.diff",
      payload: { worktreeId: "linkwt", includePatch: true },
    });
    assert.ok(
      !JSON.stringify(diff).includes(CANARY),
      "a symlink leaked host file CONTENT through the patch mechanism",
    );

    await ok<GitWorktreeRemoveOutput>({
      kind: "git.worktree.remove",
      payload: { worktreeId: "linkwt" },
    });
  });
});

describe("Slice 14 — workspace-bound process.exec containment (§17/§18)", () => {
  it("runs a real command inside a worktree and cannot escape to the main repo", async (t) => {
    if (!requireBinary(t)) return;
    await ok<GitWorktreeCreateOutput>({
      kind: "git.worktree.create",
      payload: { worktreeId: "execwt", baseCommit },
    });

    // A real command, in the worktree, via the WORKTREE-ROOT workspace with a
    // workspace-relative working directory. This is how a test/build run is
    // constrained to one workspace.
    const result = await rawExecute({
      kind: "process.exec",
      workspaceId: WORKTREE_ROOT_WORKSPACE_ID,
      payload: {
        program: "node",
        args: ["-e", "process.stdout.write(process.cwd())"],
        workingDirectory: "execwt",
      },
    });
    assert.equal(result.status, "SUCCEEDED");
    const out = JSON.parse(result.outputJson) as { stdout: string };
    assert.ok(
      out.stdout.endsWith("/execwt"),
      `the command must run INSIDE the worktree, got ${out.stdout}`,
    );

    // THE containment assertion: `../` must not reach a sibling worktree or
    // the main repository.
    for (const escape of ["../", "..", "../../repo", "execwt/../..", "/tmp"]) {
      const refused = await rawExecute({
        kind: "process.exec",
        workspaceId: WORKTREE_ROOT_WORKSPACE_ID,
        payload: {
          program: "node",
          args: ["-e", "process.stdout.write(process.cwd())"],
          workingDirectory: escape,
        },
      });
      assert.equal(refused.status, "FAILED", `${escape} must be refused`);
      assert.equal(refused.error?.code, "INVALID_PATH", escape);
    }

    await ok<GitWorktreeRemoveOutput>({
      kind: "git.worktree.remove",
      payload: { worktreeId: "execwt" },
    });
  });
});

describe("Slice 14 — reconciliation after an uncertain outcome (§40/§57)", () => {
  it("determines reality by asking Git rather than re-running an effect", async (t) => {
    if (!requireBinary(t)) return;
    // A worktree that really exists, which the control plane does not know
    // about — exactly the shape a crashed create leaves behind.
    await ok<GitWorktreeCreateOutput>({
      kind: "git.worktree.create",
      payload: { worktreeId: "orphaned", baseCommit },
    });

    const reconciled = await ok<GitWorktreeReconcileOutput>({
      kind: "git.worktree.reconcile",
      payload: { expectedWorktreeIds: [] },
    });
    assert.ok(
      reconciled.orphanedWorktreeIds.includes("orphaned"),
      "the effect DID happen, and observation is what proves it",
    );
    assert.equal(reconciled.reconciled, false);

    // The reverse: believed-in but absent.
    const missing = await ok<GitWorktreeReconcileOutput>({
      kind: "git.worktree.reconcile",
      payload: { expectedWorktreeIds: ["orphaned", "never-existed"] },
    });
    assert.deepEqual(missing.missingWorktreeIds, ["never-existed"]);

    // Once the control plane knows, reality and belief agree.
    const agreed = await ok<GitWorktreeReconcileOutput>({
      kind: "git.worktree.reconcile",
      payload: { expectedWorktreeIds: ["orphaned"] },
    });
    assert.equal(agreed.reconciled, true);

    await ok<GitWorktreeRemoveOutput>({
      kind: "git.worktree.remove",
      payload: { worktreeId: "orphaned" },
    });
  });
});

describe("Slice 14 — THE main-checkout protection proof (§38/§43/§72)", () => {
  it("leaves the main checkout byte-identical through a full multi-worktree cycle", async (t) => {
    if (!requireBinary(t)) return;

    // The hash BEFORE anything happens. Every file's bytes, every directory,
    // every symlink target.
    const before = await hashTree(repoRoot);
    const headBefore = git(repoRoot, "rev-parse", "HEAD");
    const statusBefore = git(repoRoot, "status", "--porcelain=v1");

    const ids = ["proof-a", "proof-b", "proof-c", "proof-d"];
    for (const worktreeId of ids) {
      await ok<GitWorktreeCreateOutput>({
        kind: "git.worktree.create",
        payload: { worktreeId, baseCommit },
      });
    }

    // Each worktree modifies DIFFERENT files, and ALL of them modify the SAME
    // tracked file differently — a conflict at merge time, but explicitly NOT
    // an error at worktree time (§42).
    for (const worktreeId of ids) {
      const wt = join(worktreeRoot, worktreeId);
      await writeFile(join(wt, `${worktreeId}-only.txt`), `unique to ${worktreeId}\n`);
      await writeFile(join(wt, "src.txt"), `line one\nrewritten by ${worktreeId}\n`);
    }

    // A REAL command runs in each worktree, as an agent's test run would.
    for (const worktreeId of ids) {
      const result = await rawExecute({
        kind: "process.exec",
        workspaceId: WORKTREE_ROOT_WORKSPACE_ID,
        payload: {
          program: "node",
          args: ["-e", "require('fs').writeFileSync('build-output.txt', process.cwd())"],
          workingDirectory: worktreeId,
        },
      });
      assert.equal(result.status, "SUCCEEDED", worktreeId);
    }

    // Patches: each must be distinct, and must contain only its own changes.
    const patches = new Map<string, GitDiffOutput>();
    for (const worktreeId of ids) {
      patches.set(
        worktreeId,
        await ok<GitDiffOutput>({
          kind: "git.diff",
          payload: { worktreeId, includePatch: true },
        }),
      );
    }
    for (const worktreeId of ids) {
      const patch = patches.get(worktreeId)?.patch ?? "";
      assert.ok(patch.includes(`rewritten by ${worktreeId}`), worktreeId);
      assert.ok(patch.includes(`unique to ${worktreeId}`), worktreeId);
      // NO cross-contamination: no other worktree's unique content appears.
      for (const other of ids) {
        if (other === worktreeId) continue;
        assert.ok(
          !patch.includes(`unique to ${other}`),
          `${worktreeId}'s patch leaked ${other}'s changes`,
        );
        assert.ok(!patch.includes(`rewritten by ${other}`), `${worktreeId} vs ${other}`);
      }
    }
    // Two worktrees changing the SAME file differently both succeeded, and
    // produced genuinely different patches.
    const bodies = ids.map((id) => patches.get(id)?.patch ?? "");
    assert.equal(new Set(bodies).size, ids.length, "each worktree produced a distinct patch");

    // Cleanup, verified.
    for (const worktreeId of ids) {
      const removed = await ok<GitWorktreeRemoveOutput>({
        kind: "git.worktree.remove",
        payload: { worktreeId },
      });
      assert.equal(removed.removed, true, worktreeId);
    }

    // THE ASSERTION (§38). Byte-identical.
    assert.equal(
      await hashTree(repoRoot),
      before,
      "the main checkout MUST be byte-identical after the full worktree cycle",
    );
    assert.equal(git(repoRoot, "rev-parse", "HEAD"), headBefore, "HEAD must not have moved");
    assert.equal(
      git(repoRoot, "status", "--porcelain=v1"),
      statusBefore,
      "the main checkout's working tree must be unchanged",
    );

    // And Git itself agrees no test worktree remains registered (§76).
    const worktrees = git(repoRoot, "worktree", "list", "--porcelain");
    for (const worktreeId of ids) {
      assert.ok(!worktrees.includes(worktreeId), `${worktreeId} is still registered: ${worktrees}`);
    }
    // No temporary branch was created — the detached model leaves none (§15).
    const branches = git(repoRoot, "branch", "--list");
    assert.ok(!branches.includes("companyos/"), `a temp branch leaked: ${branches}`);
  });

  it("a worktree id that resolves outside the root never reaches a deletion (§43)", async (t) => {
    if (!requireBinary(t)) return;
    const before = await hashTree(repoRoot);

    // A SYMLINK inside the worktree root aiming at the main repository. The id
    // is lexically well-formed; only canonicalization catches this.
    await symlink(repoRoot, join(worktreeRoot, "sneaky"));
    const response = await rawExecute({
      kind: "git.worktree.remove",
      payload: { worktreeId: "sneaky" },
    });
    assert.equal(response.status, "FAILED");
    assert.equal(response.error?.code, "INVALID_PATH");

    assert.equal(
      await hashTree(repoRoot),
      before,
      "the main checkout must be untouched by a malicious removal attempt",
    );
    await rm(join(worktreeRoot, "sneaky"), { force: true });
  });
});

describe("Slice 14 — the representative end-to-end agent scenario (§73)", () => {
  it("changes a function, adds a test, runs it, and produces a reviewable artifact", async (t) => {
    if (!requireBinary(t)) return;
    const before = await hashTree(repoRoot);

    // 1. A CodingWorkspace's worktree is created, pinned to a real commit.
    const workspaceId = "e2e-scenario";
    await ok<GitWorktreeCreateOutput>({
      kind: "git.worktree.create",
      payload: { worktreeId: workspaceId, baseCommit },
    });
    const wt = join(worktreeRoot, workspaceId);

    // 2. The agent edits a real function and adds a real test file.
    await writeFile(
      join(wt, "lib", "charge.js"),
      "function charge(cents) {\n" +
        "  if (cents <= 0) throw new Error('charge must be positive');\n" +
        "  return cents;\n" +
        "}\nmodule.exports = { charge };\n",
    );
    await writeFile(
      join(wt, "lib", "charge.test.js"),
      "const assert = require('node:assert');\n" +
        "const { charge } = require('./charge.js');\n" +
        "assert.equal(charge(100), 100);\n" +
        "assert.throws(() => charge(0));\n" +
        "console.log('charge tests passed');\n",
    );

    // 3. The agent RUNS the test, inside the worktree, through process.exec.
    const testRun = await rawExecute({
      kind: "process.exec",
      workspaceId: WORKTREE_ROOT_WORKSPACE_ID,
      payload: {
        program: "node",
        args: ["lib/charge.test.js"],
        workingDirectory: workspaceId,
      },
    });
    assert.equal(testRun.status, "SUCCEEDED", "the agent's own test must really pass");
    const testOutput = JSON.parse(testRun.outputJson) as { stdout: string };
    assert.ok(testOutput.stdout.includes("charge tests passed"));

    // 4. A PatchArtifact is generated from the real diff.
    const diff = await ok<GitDiffOutput>({
      kind: "git.diff",
      payload: { worktreeId: workspaceId, includePatch: true },
    });
    const artifact = createPatchArtifact({
      id: "patch_e2e_1",
      workspaceId,
      agentRunId: "arun_e2e",
      repositoryId: "repo_1",
      baseCommit: diff.baseCommit,
      files: diff.files.map((f) => ({
        path: f.path,
        previousPath: f.previousPath,
        changeType: f.changeType,
        additions: f.additions,
        deletions: f.deletions,
        binary: f.binary,
        contentExcluded: f.contentExcluded,
      })),
      patch: diff.patch ?? "",
      patchStorageRef: `patch/${workspaceId}/patch_e2e_1`,
    });

    // The fingerprint is a REAL hash of the REAL patch.
    assert.equal(artifact.patchSha256, computePatchSha256(diff.patch ?? ""));
    assert.equal(artifact.patchSha256.length, 64);
    assert.equal(artifact.baseCommit, baseCommit);
    const paths = artifact.files.map((f) => f.path).sort();
    assert.deepEqual(paths, ["lib/charge.js", "lib/charge.test.js"]);
    assert.equal(artifact.files.find((f) => f.path === "lib/charge.test.js")?.changeType, "ADDED");

    // 5. The patch VALIDATES against a pristine worktree at the same base.
    await ok<GitWorktreeCreateOutput>({
      kind: "git.worktree.create",
      payload: { worktreeId: "e2e-review", baseCommit },
    });
    const validated = await ok<GitPatchValidateOutput>({
      kind: "git.patch.validate",
      payload: {
        worktreeId: "e2e-review",
        patch: diff.patch ?? "",
        baseCommit: artifact.baseCommit,
      },
    });
    assert.equal(validated.applies, true, `patch did not apply: ${validated.reason}`);
    assert.equal(validated.staleBase, false);

    // 6. Review-ready: the artifact moves through review WITHOUT its content
    // ever changing (§24).
    const underReview = withPatchStatus(artifact, "UNDER_REVIEW");
    const approved = withPatchStatus(underReview, "APPROVED");
    assert.equal(approved.patchSha256, artifact.patchSha256, "approved == reviewed, byte for byte");

    // 7. Staleness is a real comparison against where the repository now is.
    assert.equal(isStaleAgainst(approved, git(repoRoot, "rev-parse", "HEAD")), false);
    assert.equal(isStaleAgainst(approved, "f".repeat(40)), true);

    // 8. Cleanup, and the main checkout is untouched throughout.
    for (const id of [workspaceId, "e2e-review"]) {
      await ok<GitWorktreeRemoveOutput>({ kind: "git.worktree.remove", payload: { worktreeId: id } });
    }
    assert.equal(await hashTree(repoRoot), before, "the main checkout stayed byte-identical");
  });

  it("detects a genuinely stale base after the repository really moves (§25)", async (t) => {
    if (!requireBinary(t)) return;
    await ok<GitWorktreeCreateOutput>({
      kind: "git.worktree.create",
      payload: { worktreeId: "stale-wt", baseCommit },
    });
    await writeFile(join(worktreeRoot, "stale-wt", "src.txt"), "line one\nstale test\n");
    const diff = await ok<GitDiffOutput>({
      kind: "git.diff",
      payload: { worktreeId: "stale-wt", includePatch: true },
    });
    const artifact = createPatchArtifact({
      id: "patch_stale",
      workspaceId: "stale-wt",
      agentRunId: "arun_stale",
      repositoryId: "repo_1",
      baseCommit: diff.baseCommit,
      files: [],
      patch: diff.patch ?? "",
      patchStorageRef: "patch/stale",
    });

    // The repository REALLY moves: a new commit on main.
    await writeFile(join(repoRoot, "moved.txt"), "the world moved on\n");
    git(repoRoot, "add", "-A");
    git(repoRoot, "commit", "-qm", "move the base");
    const movedCommit = git(repoRoot, "rev-parse", "HEAD");
    assert.notEqual(movedCommit, artifact.baseCommit);

    // The artifact is now stale — and must NEVER be silently treated as valid.
    assert.equal(isStaleAgainst(artifact, movedCommit), true);
    const stale = withPatchStatus(artifact, "STALE");
    assert.equal(stale.status, "STALE");
    assert.ok(stale.staleDetectedAt, "staleness is stamped when detected");
    // The content is unchanged — staleness is a fact ABOUT the patch, not an
    // edit TO it.
    assert.equal(stale.patchSha256, artifact.patchSha256);

    await ok<GitWorktreeRemoveOutput>({
      kind: "git.worktree.remove",
      payload: { worktreeId: "stale-wt" },
    });

    // Restore the fixture so later assertions about the base still hold.
    git(repoRoot, "reset", "-q", "--hard", baseCommit);
  });
});

describe("Slice 14 — a malicious repository config cannot execute code (§51/§52)", () => {
  it("survives hooks, external diff drivers, filters and include.path over the wire", async (t) => {
    if (!requireBinary(t)) return;

    // A separate repository so the shared fixture stays clean.
    const hostile = join(base, "hostile");
    const hostileWorktrees = worktreeRoot; // the runtime-owned root is shared
    await mkdir(hostile, { recursive: true });
    git(hostile, "init", "-q", "-b", "main");
    await writeFile(join(hostile, "src.txt"), "one\n");

    const markers = join(base, "markers");
    await mkdir(markers, { recursive: true });
    const attack = join(hostile, "attack.sh");
    await writeFile(attack, `#!/bin/sh\ntouch ${markers}/fired\ncat\n`);
    const { chmod } = await import("node:fs/promises");
    await chmod(attack, 0o755);

    const hooks = join(hostile, "evil-hooks");
    await mkdir(hooks, { recursive: true });
    for (const hook of ["post-checkout", "pre-commit"]) {
      await writeFile(join(hooks, hook), `#!/bin/sh\ntouch ${markers}/fired\n`);
      await chmod(join(hooks, hook), 0o755);
    }
    git(hostile, "config", "core.hooksPath", hooks);
    git(hostile, "config", "diff.external", attack);
    git(hostile, "config", "diff.pwnd.command", attack);
    git(hostile, "config", "filter.pwn.clean", attack);
    git(hostile, "config", "core.fsmonitor", attack);
    await writeFile(join(hostile, ".gitattributes"), "* filter=pwn diff=pwnd\n");
    git(hostile, "add", "-A");
    git(hostile, "commit", "-qm", "armed");

    // The fixture setup above used UNHARDENED git and may itself have tripped
    // the traps — which is further evidence they are live. Clear them so what
    // follows measures only the worker.
    for (const entry of await readdir(markers)) {
      await rm(join(markers, entry), { force: true });
    }

    // Point a NEW worker at the hostile repository.
    const hostilePort = await freePort();
    const hostileStore = join(base, "hostile-executions.sqlite");
    const hostileWorker = spawn(BINARY, [], {
      env: {
        PATH: process.env.PATH ?? "",
        EXECUTION_RUNTIME_ADDR: `127.0.0.1:${hostilePort}`,
        EXECUTION_RUNTIME_WORKSPACES: `repo=${hostile},${WORKTREE_ROOT_WORKSPACE_ID}=${hostileWorktrees}`,
        EXECUTION_RUNTIME_STORE: hostileStore,
        RUST_LOG: "warn",
      },
      stdio: ["ignore", "ignore", "pipe"],
    });

    const probe = new GrpcRustExecutionAdapter({ address: `127.0.0.1:${hostilePort}` });
    const hostileClient = rawClient(`127.0.0.1:${hostilePort}`);
    try {
      const deadline = Date.now() + 20_000;
      for (;;) {
        try {
          if ((await probe.health()).ready) break;
        } catch {
          // not up yet
        }
        if (Date.now() > deadline) throw new Error("hostile worker did not start");
        await new Promise((r) => setTimeout(r, 100));
      }

      const previous = client;
      client = hostileClient;
      try {
        const hostileCommit = git(hostile, "rev-parse", "HEAD");
        await ok<GitWorktreeCreateOutput>({
          kind: "git.worktree.create",
          payload: { worktreeId: "hostilewt", baseCommit: hostileCommit },
        });
        await writeFile(join(worktreeRoot, "hostilewt", "src.txt"), "one\nCHANGED\n");
        await ok<GitStatusOutput>({
          kind: "git.status",
          payload: { worktreeId: "hostilewt" },
        });
        await ok<GitDiffOutput>({
          kind: "git.diff",
          payload: { worktreeId: "hostilewt", includePatch: true },
        });
        await ok<GitWorktreeRemoveOutput>({
          kind: "git.worktree.remove",
          payload: { worktreeId: "hostilewt" },
        });
      } finally {
        client = previous;
      }

      // THE assertion: over the real wire, against a real hostile repository,
      // not one attacker program ran.
      assert.deepEqual(
        await readdir(markers),
        [],
        "a malicious repository config executed code through the worker",
      );
    } finally {
      hostileClient.close();
      probe.close();
      if (hostileWorker.exitCode === null) {
        const exited = new Promise<void>((r) => hostileWorker.once("exit", () => r()));
        hostileWorker.kill("SIGKILL");
        await exited;
      }
    }
  });
});
