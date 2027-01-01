import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";

import { createCodeToolRegistry, namesChangedBy } from "../application/code-tools.ts";
import { WORKTREE_ROOT_WORKSPACE_ID, type CodingWorkspace } from "../application/coding-workspace.ts";
import { ToolExecutionRuntime } from "../application/tool-execution.ts";
import type { AgentIdentity, AgentRun, ToolExecution, ToolExecutionStorePort } from "../domain/runtime-types.ts";
import { createAgentRun } from "../domain/state-machine.ts";
import { ROLE_TOOLS } from "../domain/tools.ts";
import { GrpcRustExecutionAdapter } from "./grpc-execution-adapter.ts";

/* The whole governed path against the real worker: ToolExecutionRuntime (role
 * and state checks, audit, stored result), the code tool adapter, real gRPC,
 * the real index, real files. Only the database rows are in memory. */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const BINARY = join(ROOT, "runtime-rs/target/release/companyos-execution-runtime");
const skip = existsSync(BINARY) ? false : "run `npm run runtime:rust:build` first";

it("names what a patch changed, and not every word on its lines", () => {
  const patch = "--- a/x.ts\n+++ b/x.ts\n@@\n const keep = 1;\n-  total(options: Options): number {\n+  total(options: Options, extra: Money): number {\n-export const gone = options;\n";
  assert.deepEqual(namesChangedBy(patch), ["total", "gone", "export", "const", "extra", "Money"]);
  assert.deepEqual(namesChangedBy(""), []);
});

describe("code tools through the governed runtime", { skip }, () => {
  let base: string;
  let worker: ChildProcess;
  let runtime: GrpcRustExecutionAdapter;
  let tools: ToolExecutionRuntime;
  const audits: string[] = [];
  const executions = new Map<string, ToolExecution>();

  const write = async (path: string, text: string) => {
    await mkdir(dirname(join(base, "trees", path)), { recursive: true });
    await writeFile(join(base, "trees", path), text);
  };

  before(async () => {
    base = await mkdtemp(join(tmpdir(), "code-tools-"));
    for (const id of ["ws-a", "ws-b"]) {
      await write(`${id}/src/tax.ts`, "export function addTax(n: number) {\n  return n * 1.2;\n}\n");
      await write(`${id}/src/cart.ts`, 'import { addTax } from "./tax.ts";\nexport const total = () => addTax(3);\n');
      await write(`${id}/src/cart.test.ts`, 'import { total } from "./cart.ts";\ntotal();\n');
    }
    await write("ws-b/src/credentials.ts", "export const hiddenName = 1;\n");
    await write("ws-b/src/private.ts", "export const onlyInB = 1;\n");

    const port = await new Promise<number>((done) => {
      const probe = createServer().listen(0, "127.0.0.1", () => {
        const { port } = probe.address() as AddressInfo;
        probe.close(() => done(port));
      });
    });
    worker = spawn(BINARY, [], {
      env: {
        PATH: process.env.PATH ?? "",
        EXECUTION_RUNTIME_ADDR: `127.0.0.1:${port}`,
        EXECUTION_RUNTIME_WORKSPACES: `${WORKTREE_ROOT_WORKSPACE_ID}=${join(base, "trees")}`,
        EXECUTION_RUNTIME_STORE: join(base, "store.sqlite3"),
        EXECUTION_RUNTIME_PROCESS_EXEC: "off",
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

    const runs = new Map<string, AgentRun>();
    const identities = new Map<string, AgentIdentity>();
    for (const [agentId, role, granted] of [
      ["a", "Backend Engineer", ROLE_TOOLS.backend],
      ["b", "Backend Engineer", ROLE_TOOLS.backend],
      ["ceo", "CEO", ROLE_TOOLS.ceo],
    ] as const) {
      runs.set(`run-${agentId}`, { ...createAgentRun({ id: `run-${agentId}`, agentId }), state: "EXECUTING" });
      identities.set(agentId, { id: agentId, role, tools: granted });
    }
    const store: ToolExecutionStorePort = {
      loadAgentRun: async (id) => runs.get(id) ?? null,
      saveAgentRun: async (run) => void runs.set(run.id, run),
      loadAgentIdentity: async (id) => identities.get(id) ?? null,
      insertToolExecution: async (e) => void executions.set(e.id, e),
      saveToolExecution: async (e) => void executions.set(e.id, e),
      loadToolExecution: async (id) => executions.get(id) ?? null,
      insertAgentRunEvent: async () => {},
      loadAgentCompanyId: async () => "co",
      audit: async (_actor, action) => void audits.push(action),
    };
    tools = new ToolExecutionRuntime(
      store,
      createCodeToolRegistry({
        execution: runtime,
        workspaces: {
          loadWorkspaceForRun: async (runId) =>
            runId === "run-ceo" ? null : ({ id: runId.replace("run", "ws"), agentRunId: runId, state: "ACTIVE" } as CodingWorkspace),
        },
      }),
    );
  });

  after(async () => {
    runtime?.close();
    worker?.kill("SIGKILL");
    if (base) await rm(base, { recursive: true, force: true });
  });

  const call = (runId: string, toolId: string, input: Record<string, unknown>) => tools.requestTool({ runId, toolId, input });
  const text = async (runId: string, toolId: string, input: Record<string, unknown>) => {
    const outcome = await call(runId, toolId, input);
    assert.equal(outcome.outcome, "succeeded", JSON.stringify(outcome));
    // What the agent gets is what was stored, after redaction.
    return String(executions.get(outcome.execution.id)?.result?.output);
  };

  it("answers an agent's find, read, impact and re-check workflow on its own worktree", async () => {
    assert.match(await text("run-a", "rag.pack", { query: "how is tax added to a cart" }), /--- src\/tax\.ts:1-3 [^\n]*\nexport function addTax/);
    assert.match(await text("run-a", "lsp.definition", { name: "addTax" }), /src\/tax\.ts:1-3: function addTax/);
    assert.match(await text("run-a", "lsp.references", { name: "addTax" }), /src\/cart\.ts:2: in total: export const total/);
    assert.match(await text("run-a", "lsp.references", { name: "addTax", path: "src/tax.ts" }), /^2 references: 2 exact, 0 likely, 0 possible/);
    assert.match(await text("run-a", "code.callers", { name: "addTax", depth: 2 }), /src\/cart\.ts:2: total\n[\s\S]*src\/cart\.test\.ts:2: top level \(2 calls away\) \(test\)/);
    assert.match(await text("run-a", "code.callees", { name: "total" }), /line 2: addTax -> src\/tax\.ts:1/);
    assert.match(await text("run-a", "code.implementations", { name: "gone" }), /^0 implementations[^\n]*\nNo definition of that name is indexed/);
    assert.match(await text("run-a", "code.impact", { symbol: "addTax" }), /Tests that reach it: src\/cart\.test\.ts/);
    const impact = await text("run-a", "code.impact", { path: "src/tax.ts" });
    assert.match(impact, /src\/cart\.ts \(distance 1\)[\s\S]*src\/cart\.test\.ts \(distance 2\)/);
    assert.match(await text("run-a", "code.outline", { path: "src/cart.ts" }), /Imports: src\/tax\.ts/);
    assert.match(await text("run-a", "search.grep", { text: "n * 1.2" }), /src\/tax\.ts:2:/);
    assert.match(await text("run-a", "code.environment", {}), /typescript 3[\s\S]*This worker can run: \{"enforced"/);
    await write("ws-b/src/tax-table.ts", `export function taxTable() {\n${"  // tax total cart addTax\n".repeat(29)}}\n`);
    assert.match(await text("run-b", "rag.pack", { query: "tax total cart addTax", budgetTokens: 200 }), /Ranked but left out by the budget: src\//);

    // The agent edits its worktree; only its own next answer changes.
    await write("ws-a/src/tax.ts", "export function applyTax(n: number) {\n  return n * 1.3;\n}\n");
    assert.match(await text("run-a", "lsp.definition", { name: "addTax" }), /^0 definitions/);
    assert.match(await text("run-a", "lsp.definition", { name: "applyTax" }), /src\/tax\.ts:1-3/);
    assert.match(await text("run-b", "lsp.definition", { name: "addTax" }), /src\/tax\.ts:1-3/);
    assert.ok(audits.includes("tool.execution.authorized") && audits.includes("tool.execution.succeeded"));
  });

  it("never lets a run reach another run's worktree", async () => {
    for (const [toolId, input] of [
      ["lsp.definition", { name: "onlyInB" }],
      ["search.grep", { text: "onlyInB" }],
      ["rag.pack", { query: "onlyInB" }],
      ["code.impact", { path: "../ws-b/src/private.ts" }],
      ["code.outline", { path: "../ws-b/src/private.ts" }],
    ] as const) {
      assert.doesNotMatch(await text("run-a", toolId, input), /export const onlyInB|constant onlyInB/);
    }
    for (const smuggled of [{ worktreeId: "ws-b" }, { workspaceId: "ws-b" }, { op: "context" }]) {
      const outcome = await call("run-a", "lsp.definition", { name: "onlyInB", ...smuggled });
      assert.equal(outcome.outcome, "failed", JSON.stringify(smuggled));
    }
  });

  it("says when files were withheld instead of reporting a plain zero", async () => {
    assert.match(await text("run-b", "lsp.definition", { name: "hiddenName" }), /^0 definitions\nNote: 1 files with secret-like names/);
  });

  it("refuses a role without the tool and a run without a workspace", async () => {
    assert.equal((await call("run-ceo", "search.grep", { text: "addTax" })).outcome, "denied");
    const direct = createCodeToolRegistry({ execution: runtime, workspaces: { loadWorkspaceForRun: async () => null } });
    const result = await direct.getAdapter("search.grep")?.execute({ runId: "x", agentId: "x", taskId: null, toolExecutionId: "x" }, { text: "addTax" });
    assert.equal(result?.error?.code, "WORKSPACE_NOT_RUNNABLE");
    assert.equal(direct.getAdapter("process.exec"), null);
    assert.equal(direct.getAdapter("test.run"), null);
  });
});
