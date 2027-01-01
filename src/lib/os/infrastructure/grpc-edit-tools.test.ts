import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";

import { createCodeToolRegistry } from "../application/code-tools.ts";
import { WORKTREE_ROOT_WORKSPACE_ID, type CodingWorkspace } from "../application/coding-workspace.ts";
import { createEditToolRegistry } from "../application/edit-tools.ts";
import { ToolExecutionRuntime } from "../application/tool-execution.ts";
import { BOUNDARIES } from "../domain/qa.ts";
import type { AgentRun, ToolExecution, ToolExecutionStorePort } from "../domain/runtime-types.ts";
import { createAgentRun } from "../domain/state-machine.ts";
import { ROLE_TOOLS } from "../domain/tools.ts";
import { GrpcRustExecutionAdapter } from "./grpc-execution-adapter.ts";

/* Edits, renames, compiler answers and scripts through ToolExecutionRuntime and
 * the real worker, on real files in two worktrees. */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const BINARY = join(ROOT, "runtime-rs/target/release/companyos-execution-runtime");
const TYPESCRIPT = join(ROOT, "node_modules/typescript/lib");
const skip = existsSync(BINARY) ? false : "run `npm run runtime:rust:build` first";

const FILES = {
  "src/money.ts": "export interface Money {\n  amount: number;\n}\nexport class Price implements Money {\n  amount = 1;\n  total() {\n    return this.amount;\n  }\n}\n",
  "src/cart.ts": 'import { Price as P } from "./money.ts";\nconst p = new P();\nexport const sum = () => p.total();\n',
  "src/other.ts": "export const total = (n: { total: number }) => n.total;\n",
  "src/loose.ts": "export const loose = (x: any) => x.grand();\nexport class Ledger {\n  grand() {\n    return 1;\n  }\n}\n",
};

describe("edit tools through the governed runtime", { skip }, () => {
  let base: string;
  let worker: ChildProcess;
  let runtime: GrpcRustExecutionAdapter;
  let tools: ToolExecutionRuntime;
  let sandbox = true;
  const executions = new Map<string, ToolExecution>();
  const file = (path: string, ws = "ws-a") => readFile(join(base, "trees", ws, path), "utf8");

  before(async () => {
    base = await mkdtemp(join(tmpdir(), "edit-tools-"));
    for (const ws of ["ws-a", "ws-b"]) {
      const dir = join(base, "trees", ws);
      await mkdir(join(dir, "src"), { recursive: true });
      for (const [path, text] of Object.entries(FILES)) await writeFile(join(dir, path), text);
      const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir });
      git("init", "-q");
      git("add", "-A");
      git("commit", "-qm", "base");
    }
    const port = await new Promise<number>((done) => {
      const probe = createServer().listen(0, "127.0.0.1", () => {
        const { port } = probe.address() as AddressInfo;
        probe.close(() => done(port));
      });
    });
    worker = spawn(BINARY, [], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? "",
        DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS ?? "",
        EXECUTION_RUNTIME_ADDR: `127.0.0.1:${port}`,
        EXECUTION_RUNTIME_WORKSPACES: `${WORKTREE_ROOT_WORKSPACE_ID}=${join(base, "trees")}`,
        EXECUTION_RUNTIME_STORE: join(base, "store.sqlite3"),
        EXECUTION_RUNTIME_TYPESCRIPT: TYPESCRIPT,
        EXECUTION_RUNTIME_COMPILERS: "1",
        EXECUTION_RUNTIME_SCRIPT_INTERPRETERS: "bash",
        RUST_LOG: "warn",
      },
      stdio: "ignore",
    });
    runtime = new GrpcRustExecutionAdapter({ address: `127.0.0.1:${port}` });
    for (let tries = 0; ; tries++) {
      if (await runtime.health().then((h) => h.ready, () => false)) break;
      assert.ok(tries < 200, "worker did not start");
      await new Promise((r) => setTimeout(r, 100));
    }
    const runs = new Map<string, AgentRun>(
      ["a", "b"].map((id) => [`run-${id}`, { ...createAgentRun({ id: `run-${id}`, agentId: id }), state: "EXECUTING" }]),
    );
    const store: ToolExecutionStorePort = {
      loadAgentRun: async (id) => runs.get(id) ?? null,
      saveAgentRun: async (run) => void runs.set(run.id, run),
      loadAgentIdentity: async (id) => ({ id, role: "Backend Engineer", tools: ROLE_TOOLS.backend }),
      insertToolExecution: async (e) => void executions.set(e.id, e),
      saveToolExecution: async (e) => void executions.set(e.id, e),
      loadToolExecution: async (id) => executions.get(id) ?? null,
      insertAgentRunEvent: async () => {},
      loadAgentCompanyId: async () => "co",
      audit: async () => {},
    };
    const deps = {
      execution: runtime,
      workspaces: { loadWorkspaceForRun: async (runId: string) => ({ id: runId.replace("run", "ws"), agentRunId: runId, state: "ACTIVE" }) as CodingWorkspace },
    };
    const [code, edit] = [createCodeToolRegistry(deps), createEditToolRegistry(deps)];
    tools = new ToolExecutionRuntime(store, { getAdapter: (id) => code.getAdapter(id) ?? edit.getAdapter(id) });
    const probe = await tools.requestTool({ runId: "run-b", toolId: "sandbox.exec", input: { language: "javascript", code: "1" } });
    sandbox = probe.outcome === "succeeded";
    if (!sandbox) console.error(`SKIPPING sandboxed cases: ${probe.execution.result?.error?.message}`);
  });

  after(async () => {
    runtime?.close();
    worker?.kill("SIGKILL");
    if (base) await rm(base, { recursive: true, force: true });
  });

  const call = async (toolId: string, input: Record<string, unknown>, runId = "run-a") => {
    const { outcome, execution } = await tools.requestTool({ runId, toolId, input });
    const result = executions.get(execution.id)?.result;
    return { outcome, id: execution.id, text: String(result?.output ?? ""), code: result?.error?.code, message: String(result?.error?.message ?? "") };
  };
  const ok = async (toolId: string, input: Record<string, unknown>, runId?: string) => {
    const got = await call(toolId, input, runId);
    assert.equal(got.outcome, "succeeded", got.message);
    return got.text;
  };
  const hashOf = async (path: string) => /hash ([0-9a-f]{64})/.exec(await ok("file.read", { path }))?.[1] ?? "";

  it("edits what was read, once, and only in the run's own worktree", async () => {
    const expectHash = await hashOf("src/other.ts");
    const edit = { path: "src/other.ts", expectHash, replacements: [{ old: "=> n.total", new: "=> n.total + 1" }] };
    assert.match(await ok("file.edit", edit), /src\/other\.ts: edited/);
    assert.match(await file("src/other.ts"), /n\.total \+ 1/);
    assert.equal(await file("src/other.ts", "ws-b"), FILES["src/other.ts"]);
    assert.match((await call("file.edit", edit)).message, /changed since it was read/);
    assert.match(await ok("search.grep", { text: "n.total + 1" }), /src\/other\.ts:1/);
    for (const path of ["../ws-b/src/other.ts", "/etc/hosts", ".git/hooks/pre-commit", ".env"]) {
      assert.equal((await call("file.create", { path, content: "x" })).outcome, "failed", path);
    }
    assert.match(await ok("git.status", {}), /src\/other\.ts: MODIFIED/);
    assert.match(await ok("rag.pack", { query: "sum the cart total" }), /Files changed in this worktree: src\/other\.ts$/m);
    assert.match(await ok("git.diff", {}), /\+export const total = .*n\.total \+ 1/);
  });

  it("checks every path of a change set against the agent's boundary", async () => {
    BOUNDARIES.backend = { allowedPaths: ["src/**"], deniedPaths: [], deniedTools: [] } as never;
    try {
      const files = [{ path: "src/new.ts", create: "1;\n" }, { path: "infra/x.ts", create: "1;\n" }];
      const refused = await call("file.apply_patch", { files });
      assert.equal(refused.code, "PATH_NOT_ALLOWED");
      await assert.rejects(file("src/new.ts"));
    } finally {
      delete BOUNDARIES.backend;
    }
    const direct = createEditToolRegistry({ execution: runtime, workspaces: { loadWorkspaceForRun: async () => ({ id: "ws-a", agentRunId: "x", state: "ACTIVE" }) as CodingWorkspace } });
    const got = await direct.getAdapter("file.create")?.execute({ runId: "x", agentId: "x", taskId: null, toolExecutionId: "x" }, { path: "src/new.ts", content: "" });
    assert.equal(got?.error?.code, "PATH_NOT_ALLOWED", "no way to check must mean no");
  });

  it("deletes only after an approval, and never inside a change set", async () => {
    await ok("file.create", { path: "src/gone.ts", content: "export {};\n" });
    const asked = await call("file.delete", { path: "src/gone.ts", expectHash: await hashOf("src/gone.ts") });
    assert.equal(asked.outcome, "waiting-for-approval");
    assert.equal(await file("src/gone.ts"), "export {};\n");
    assert.equal((await tools.resumeAfterApproval(asked.id, true)).outcome, "succeeded");
    await assert.rejects(file("src/gone.ts"));
    assert.equal((await call("file.apply_patch", { files: [{ path: "src/cart.ts", delete: true }] })).code, "INVALID_INPUT");
  });

  it("renames by meaning and refuses while a use is uncertain", async (t) => {
    if (!sandbox) return t.skip("no sandbox");
    assert.match(await ok("lsp.references", { name: "Price.total" }), /^1 references: 1 exact/);
    assert.match(await ok("lsp.hover", { name: "Price.total" }), /Price\.total\(\): number/);
    assert.match(await ok("code.implementations", { name: "Money" }), /src\/money\.ts:4: class Price/);
    await ok("code.rename", { name: "Price.total", newName: "grandTotal" });
    assert.match(await file("src/money.ts"), /grandTotal\(\) \{/);
    assert.match(await file("src/cart.ts"), /p\.grandTotal\(\)/);
    assert.match(await file("src/other.ts"), /export const total = \(n: \{ total: number/);
    assert.match(await ok("lsp.diagnostics", { paths: ["src/money.ts"] }), /^0 problems in 2 files/);
    // The other run's compiler still sees its own files.
    assert.match(await ok("lsp.hover", { name: "Price.total" }, "run-b"), /Price\.total\(\): number/);
    assert.match(await ok("lsp.references", { name: "Price.grandTotal" }, "run-b"), /No definition of that name/);

    const uncertain = await call("code.rename", { name: "Ledger.grand", newName: "whole" });
    assert.equal(uncertain.code, "RENAME_UNCERTAIN");
    assert.match(uncertain.message, /src\/loose\.ts:1/);
    assert.equal(await file("src/loose.ts"), FILES["src/loose.ts"]);

    // The answer follows an edit at once, and names what it broke elsewhere.
    const expectHash = await hashOf("src/money.ts");
    await ok("file.edit", { path: "src/money.ts", expectHash, replacements: [{ old: "grandTotal()", new: "sumUp()" }] });
    assert.match(await ok("lsp.diagnostics", { paths: ["src/money.ts"] }), /src\/cart\.ts:3: error TS2339/);
  });

  it("lets every worktree rename although there is one compiler for all", async (t) => {
    if (!sandbox) return t.skip("no sandbox");
    const done = await Promise.all(["run-a", "run-b"].map((run, i) => call("code.rename", { name: "Money", newName: `Cash${i}` }, run)));
    assert.deepEqual(done.map((d) => [d.outcome, d.message]), [["succeeded", ""], ["succeeded", ""]]);
    assert.match(await file("src/money.ts", "ws-b"), /implements Cash1/);
  });

  it("runs a script that can read the worktree and change nothing itself", async (t) => {
    if (!sandbox) return t.skip("no sandbox");
    const script = (code: string, more = {}) => call("sandbox.exec", { language: "javascript", code, ...more });
    const read = await script('import { readdirSync } from "node:fs"; console.log(readdirSync("src").length)');
    assert.match(read.text, /^Exit 0[^\n]*\n\d+/, read.message);
    for (const path of ["src/cart.ts", "new.txt", "../ws-b/src/cart.ts"]) {
      const wrote = await script(`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(path)}, "x")`);
      assert.match(wrote.message, /EACCES|EROFS|EPERM/, path);
    }
    assert.match((await script('import { readFileSync } from "node:fs"; readFileSync("../ws-b/src/cart.ts")')).message, /EACCES|EPERM/);
    assert.match((await script('await fetch("http://127.0.0.1:1")')).message, /fetch failed/);
    assert.match((await script('import { writeFileSync } from "node:fs"; writeFileSync(process.env.TMPDIR + "/x", "x")')).text, /^Exit 0/);

    const code = `import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
const files = readdirSync("src").map((n) => "src/" + n).filter((p) => p.endsWith("other.ts")).map((path) => {
  const text = readFileSync(path, "utf8");
  return { path, expectHash: createHash("sha256").update(text).digest("hex"), replacements: [{ old: "export const total", new: "export const amount" }] };
});
console.log(JSON.stringify({ files }));`;
    assert.match((await script(code, { applyChanges: true })).text, /^1 files changed/);
    assert.match(await file("src/other.ts"), /export const amount/);
    assert.equal((await script("console.log('no')", { applyChanges: true })).code, "INVALID_CHANGES");
  });

  it("offers only the interpreters the operator turned on", async (t) => {
    if (!sandbox) return t.skip("no sandbox");
    assert.match(await ok("sandbox.exec", { language: "bash", code: "wc -l < src/cart.ts" }), /\n3\n/);
    assert.match((await call("sandbox.exec", { language: "python", code: "print(1)" })).message, /not a registered executable/);
    assert.equal((await call("sandbox.exec", { language: "powershell", code: "1" })).code, "INVALID_INPUT");
    const outside = await runtime.execute({
      executionId: "bash-test-profile",
      kind: "process.exec",
      workspaceId: WORKTREE_ROOT_WORKSPACE_ID,
      payload: { program: "bash", args: ["-c", "true"], workingDirectory: "ws-a", sandboxProfile: "TEST" },
    });
    assert.match(outside.error?.message ?? "", /may not run under this sandbox profile/);
  });

  it("stops a script when its tool call is cancelled", async (t) => {
    if (!sandbox) return t.skip("no sandbox");
    const started = Date.now();
    let id = "";
    const running = tools.requestTool({ runId: "run-a", toolId: "sandbox.exec", input: { language: "javascript", code: "setTimeout(() => {}, 20000)", timeoutMs: 25_000 }, onStart: (e) => (id = e) });
    while (!id) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 500));
    await tools.cancelTool(id);
    assert.notEqual((await running).outcome, "succeeded");
    assert.ok(Date.now() - started < 10_000);
  });
});
