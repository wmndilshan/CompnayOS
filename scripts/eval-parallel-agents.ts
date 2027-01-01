/**
 * Several agents, each in its own worktree, working through the real tool
 * gateway, worker and sandbox: one step after the other against `runPlan`.
 *
 *   node --experimental-strip-types scripts/eval-parallel-agents.ts [agents] [rounds]
 *   CPU=2 limits how much the plan runs at once; default all cores.
 *
 * Needs a release build of the worker (or WORKER=path) and a complete sandbox.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, cpus, freemem, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { createCodeToolRegistry } from "../src/lib/os/application/code-tools.ts";
import { WORKTREE_ROOT_WORKSPACE_ID, type CodingWorkspace } from "../src/lib/os/application/coding-workspace.ts";
import { createDeveloperToolRegistry } from "../src/lib/os/application/developer-tool-runtime.ts";
import { ToolExecutionRuntime } from "../src/lib/os/application/tool-execution.ts";
import { runPlan, toolStep, type Step } from "../src/lib/os/application/work-scheduler.ts";
import type { AgentRun, ToolExecution } from "../src/lib/os/domain/runtime-types.ts";
import { createAgentRun } from "../src/lib/os/domain/state-machine.ts";
import { ROLE_TOOLS } from "../src/lib/os/domain/tools.ts";
import { GrpcRustExecutionAdapter } from "../src/lib/os/infrastructure/grpc-execution-adapter.ts";

const ROOT = resolve(import.meta.dirname, "..");
const AGENTS = Number(process.argv[2] ?? 4);
const ROUNDS = Number(process.argv[3] ?? 3);
const base = mkdtempSync(join(tmpdir(), "companyos-parallel-"));
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=eval", "-c", "user.email=eval@example.invalid", ...args], { cwd, stdio: "ignore" });

// This repository's own domain layer, type-checked and tested for real.
const repo = join(base, "repo");
mkdirSync(join(repo, "src/lib/os"), { recursive: true });
mkdirSync(join(base, "trees"));
cpSync(join(ROOT, "src/lib/os/domain"), join(repo, "src/lib/os/domain"), { recursive: true });
cpSync(join(ROOT, "node_modules/typescript"), join(repo, "tools/typescript"), { recursive: true, dereference: true });
writeFileSync(join(repo, "package.json"), '{"type":"module","scripts":{"test":"node --test"}}');
writeFileSync(
  join(repo, "tsconfig.json"),
  JSON.stringify({
    compilerOptions: { target: "es2023", module: "nodenext", lib: ["es2023", "dom"], strict: true, skipLibCheck: true, types: [], outDir: "out", rewriteRelativeImportExtensions: true },
    include: ["src"],
    exclude: ["**/*.test.ts"],
  }),
);
const tests = execFileSync("git", ["ls-files", "src/lib/os/domain/*.test.ts"], { cwd: ROOT, encoding: "utf8" }).trim().split("\n");
git(repo, "init", "-q");
git(repo, "add", "-Af");
git(repo, "commit", "-qm", "base");
const runs = new Map<string, AgentRun>();
for (let n = 0; n < AGENTS; n++) {
  git(repo, "worktree", "add", "--detach", join(base, `trees/ws-${n}`));
  runs.set(`run-${n}`, { ...createAgentRun({ id: `run-${n}`, agentId: `agent-${n}` }), state: "EXECUTING" });
}

const address = `127.0.0.1:${40_000 + (process.pid % 20_000)}`;
const worker = spawn(process.env.WORKER ?? join(ROOT, "runtime-rs/target/release/companyos-execution-runtime"), [], {
  env: {
    PATH: process.env.PATH,
    EXECUTION_RUNTIME_ADDR: address,
    EXECUTION_RUNTIME_WORKSPACES: `${WORKTREE_ROOT_WORKSPACE_ID}=${join(base, "trees")}`,
    EXECUTION_RUNTIME_STORE: join(base, "store.sqlite3"),
    RUST_LOG: "error",
  },
  stdio: ["ignore", "ignore", "inherit"],
});
const execution = new GrpcRustExecutionAdapter({ address });

try {
  for (let tries = 0; !(await execution.health().then((h) => h.ready, () => false)); tries++) {
    assert.ok(tries < 200, "worker did not start");
    await new Promise((r) => setTimeout(r, 100));
  }
  const executions = new Map<string, ToolExecution>();
  const workspaces = {
    loadWorkspaceForRun: async (id: string) =>
      ({ id: id.replace("run", "ws"), agentRunId: id, repositoryId: "repo", state: "ACTIVE" }) as CodingWorkspace,
  };
  const commands: Record<string, string[]> = {
    "test.run": ["--experimental-strip-types", "--test", ...tests],
    "build.run": ["tools/typescript/lib/tsc.js", "-p", "."],
  };
  const code = createCodeToolRegistry({ execution, workspaces });
  const developer = createDeveloperToolRegistry({
    execution,
    workspaces,
    audit: { audit: async () => {} },
    config: {
      loadCommand: async (repositoryId, toolId) =>
        commands[toolId] ? { repositoryId, toolId, program: "node", args: commands[toolId], enabled: true } : null,
    },
  });
  const tools = new ToolExecutionRuntime(
    {
      loadAgentRun: async (id) => runs.get(id) ?? null,
      saveAgentRun: async (run) => void runs.set(run.id, run),
      loadAgentIdentity: async (id) => ({ id, role: "Backend Engineer", tools: ROLE_TOOLS.backend }),
      insertToolExecution: async (e) => void executions.set(e.id, e),
      saveToolExecution: async (e) => void executions.set(e.id, e),
      loadToolExecution: async (id) => executions.get(id) ?? null,
      insertAgentRunEvent: async () => {},
      loadAgentCompanyId: async () => "co",
      audit: async () => {},
    },
    { getAdapter: (id) => code.getAdapter(id) ?? developer.getAdapter(id) },
  );

  const plan = () =>
    [...runs.keys()].flatMap((runId) => {
      const step = (id: string, toolId: string, input: Record<string, unknown>, after: string[] = []) =>
        toolStep(tools, `${runId} ${id}`, { runId, toolId, input }, { after: after.map((a) => `${runId} ${a}`) });
      return [
        step("environment", "code.environment", {}),
        step("context", "rag.pack", { query: "how does an agent run change state" }),
        step("callers", "code.callers", { name: "createAgentRun" }),
        step("impact", "code.impact", { path: "src/lib/os/domain/state-machine.ts" }),
        step("build", "build.run", {}, ["environment", "context", "callers", "impact"]),
        step("test", "test.run", {}, ["environment", "context", "callers", "impact"]),
      ];
    });
  const cpuMs = () => cpus().reduce((sum, c) => sum + c.times.user + c.times.nice + c.times.sys, 0);
  const measure = async (work: () => Promise<unknown>) => {
    let least = Infinity;
    const available = () => Number(/MemAvailable:\s+(\d+)/.exec(readFileSync("/proc/meminfo", "utf8"))![1]) / 1024;
    const before = available();
    const timer = setInterval(() => (least = Math.min(least, available())), 50);
    const [cpu, began] = [cpuMs(), performance.now()];
    await work();
    const seconds = (performance.now() - began) / 1000;
    clearInterval(timer);
    return { seconds: +seconds.toFixed(2), coresBusy: +((cpuMs() - cpu) / 1000 / seconds).toFixed(1), memoryMb: Math.round(before - least) };
  };
  const oneByOne = async (steps: Step<unknown>[]) => {
    for (const step of steps) await step.run(new AbortController().signal);
  };
  const capacity = { cpu: Number(process.env.CPU ?? availableParallelism()), memoryMb: Math.round(freemem() / 2 ** 20) };
  const planned = async (steps: Step<unknown>[]) => {
    for (const [id, result] of await runPlan(steps, { capacity })) assert.equal(result.status, "succeeded", `${id}: ${JSON.stringify(result)}`);
  };

  await oneByOne(plan()); // Neither side pays for the first index.
  const rows = [];
  for (let round = 0; round < ROUNDS; round++) {
    const sequential = await measure(() => oneByOne(plan()));
    const parallel = await measure(() => planned(plan()));
    rows.push({ sequential, parallel, speedup: +(sequential.seconds / parallel.seconds).toFixed(2) });
    console.log(JSON.stringify(rows.at(-1)));
  }
  const spent = new Map<string, number[]>();
  for (const e of executions.values()) spent.set(e.toolId, [...(spent.get(e.toolId) ?? []), Date.parse(e.updatedAt) - Date.parse(e.createdAt)]);
  console.log(JSON.stringify({ agents: AGENTS, steps: plan().length, capacity, medianSpeedup: rows.map((r) => r.speedup).sort((a, b) => a - b)[ROUNDS >> 1] }));
  for (const [id, ms] of spent) console.log(id, "median ms", ms.sort((a, b) => a - b)[ms.length >> 1]);
} finally {
  execution.close();
  worker.kill();
  await new Promise((r) => worker.once("exit", r));
  rmSync(base, { recursive: true, force: true });
}
