/**
 * Whole engineering tasks through the real gateway, worker and sandbox, judged
 * by a compiler the worker does not use.
 *
 *   CHECKER=<tsgo or tsc> node --experimental-strip-types scripts/eval-engineering-tasks.ts <checkout> [tsconfig] [tasks]
 *
 * <checkout> is a git checkout with its dependencies installed. It is only read:
 * agents work in git worktrees of a copy, which hold tracked files only. With
 * DEPS=off that copy has no dependencies either. The checker's copy has them.
 *
 *  rename    a symbol everywhere, against replacing the word in every file
 *  diagnose  which files a changed declaration breaks
 *  team      four agents rename in their own worktrees, then all is merged
 *
 * ONLY=team,rename runs some of them. No model takes part: each task is a fixed sequence of tool calls, so this
 * measures the tools and not an agent's judgement.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import ts from "typescript";

import { createCodeToolRegistry } from "../src/lib/os/application/code-tools.ts";
import { WORKTREE_ROOT_WORKSPACE_ID, type CodingWorkspace } from "../src/lib/os/application/coding-workspace.ts";
import { createEditToolRegistry } from "../src/lib/os/application/edit-tools.ts";
import { ToolExecutionRuntime } from "../src/lib/os/application/tool-execution.ts";
import type { AgentRun, ToolExecution } from "../src/lib/os/domain/runtime-types.ts";
import { createAgentRun } from "../src/lib/os/domain/state-machine.ts";
import { ROLE_TOOLS } from "../src/lib/os/domain/tools.ts";
import { GrpcRustExecutionAdapter } from "../src/lib/os/infrastructure/grpc-execution-adapter.ts";

const ROOT = resolve(import.meta.dirname, "..");
const CHECKOUT = resolve(process.argv[2] ?? "");
const CONFIG = process.argv[3] ?? "tsconfig.json";
const TASKS = Number(process.argv[4] ?? 12);
const CHECKER = process.env.CHECKER ?? join(ROOT, "node_modules/.bin/tsc");
const AGENTS = 4;
const wants = (section: string) => !process.env.ONLY || process.env.ONLY.split(",").includes(section);
const base = mkdtempSync(join(tmpdir(), "companyos-tasks-"));
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=eval", "-c", "user.email=eval@localhost", ...args], { cwd, encoding: "utf8", maxBuffer: 1e9, stdio: ["ignore", "pipe", "pipe"] });

function copy(name: string): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  execFileSync("sh", ["-c", 'git -C "$1" archive HEAD | tar -x -C "$2"', "sh", CHECKOUT, dir]);
  git(dir, "init", "-q");
  // As in the original, whose ignore rules may cover files it tracks.
  git(dir, "add", "-A", "-f");
  git(dir, "commit", "-qm", "base");
  return dir;
}

/* --- the judge ----------------------------------------------------------- */

const judge = copy("judge");
symlinkSync(join(CHECKOUT, "node_modules"), join(judge, "node_modules"));
function check(): string[] {
  const { stdout } = spawnSync(CHECKER, ["--noEmit", "--pretty", "false", "-p", CONFIG], { cwd: judge, encoding: "utf8", maxBuffer: 1e9 });
  // Without positions, which an edit moves.
  return stdout.split("\n").filter((l) => /: error TS/.test(l)).map((l) => l.replace(/\(\d+,\d+\)/, ""));
}
const before = check();
const reset = () => git(judge, "reset", "-q", "--hard", "HEAD");
function newErrors(): string[] {
  const left = [...before];
  return check().filter((e) => {
    const at = left.indexOf(e);
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  });
}
function applyToJudge(patch: string): boolean {
  if (!patch.trim()) return true;
  return spawnSync("git", ["apply", "--3way", "-"], { cwd: judge, input: patch }).status === 0;
}

/* --- what to rename: exported names and methods used in other files ------ */

interface Target { path: string; line: number; name: string; ask: string }
const sources = git(judge, "ls-files", "src", "source", "lib").split("\n").filter((f) => /\.tsx?$/.test(f) && !/\.(test|spec|d)\.tsx?$/.test(f));
const texts = new Map(git(judge, "ls-files").split("\n").filter((f) => /\.[cm]?[jt]sx?$/.test(f)).map((f) => [f, readFileSync(join(judge, f), "utf8")]));
const targets: Target[] = [];
for (const path of sources) {
  const file = ts.createSourceFile(path, texts.get(path) ?? "", ts.ScriptTarget.Latest, true);
  const add = (name: ts.Node | undefined, owner?: string) => {
    if (!name || !ts.isIdentifier(name) || name.text.length < 4) return;
    const word = new RegExp(`\\b${name.text}\\b`);
    if (![...texts].some(([other, text]) => other !== path && word.test(text))) return;
    targets.push({ path, line: file.getLineAndCharacterOfPosition(name.getStart()).line + 1, name: name.text, ask: owner ? `${owner}.${name.text}` : name.text });
  };
  for (const s of file.statements) {
    const exported = ts.canHaveModifiers(s) && ts.getModifiers(s)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (!exported) continue;
    if (ts.isFunctionDeclaration(s) || ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s)) add(s.name);
    if (ts.isClassDeclaration(s)) {
      add(s.name);
      for (const m of s.members) if (ts.isMethodDeclaration(m) && !m.modifiers?.some((x) => x.kind === ts.SyntaxKind.PrivateKeyword)) add(m.name, s.name?.text);
    }
  }
}
const sample = <T>(items: T[], count: number): T[] => Array.from({ length: Math.min(count, items.length) }, (_, i) => items[Math.floor((i * items.length) / Math.min(count, items.length))]);

/* --- the agents ---------------------------------------------------------- */

const trees = join(base, "trees");
const ids = Array.from({ length: AGENTS }, (_, i) => `a${i}`);
const repository = copy("repository");
const withDependencies = process.env.DEPS !== "off";
// Hard links: a link to the folder is refused, and copying it takes long.
if (withDependencies) execFileSync("cp", ["-al", join(CHECKOUT, "node_modules"), join(repository, "node_modules")]);
mkdirSync(trees);
const treeOf = new Map(ids.map((id) => [id, join(trees, `ws-${id}`)]));
for (const tree of treeOf.values()) git(repository, "worktree", "add", "-q", "--detach", tree);
const port = 40_000 + (process.pid % 20_000);
const worker = spawn(process.env.WORKER ?? join(ROOT, "runtime-rs/target/release/companyos-execution-runtime"), [], {
  env: {
    ...process.env,
    EXECUTION_RUNTIME_ADDR: `127.0.0.1:${port}`,
    EXECUTION_RUNTIME_WORKSPACES: `${WORKTREE_ROOT_WORKSPACE_ID}=${trees},repository=${repository}`,
    EXECUTION_RUNTIME_STORE: join(base, "store.sqlite3"),
    EXECUTION_RUNTIME_TYPESCRIPT: join(ROOT, "node_modules/typescript/lib"),
    EXECUTION_RUNTIME_COMPILERS: process.env.EXECUTION_RUNTIME_COMPILERS ?? String(AGENTS),
    RUST_LOG: "warn",
  },
  stdio: "ignore",
});
const execution = new GrpcRustExecutionAdapter({ address: `127.0.0.1:${port}` });
const executions = new Map<string, ToolExecution>();
const runs = new Map<string, AgentRun>(ids.map((id) => [id, { ...createAgentRun({ id, agentId: id }), state: "EXECUTING" }]));
const deps = { execution, workspaces: { loadWorkspaceForRun: async (id: string) => ({ id: `ws-${id}`, agentRunId: id, state: "ACTIVE" }) as CodingWorkspace } };
const [code, edit] = [createCodeToolRegistry(deps), createEditToolRegistry(deps)];
const tools = new ToolExecutionRuntime(
  {
    loadAgentRun: async (id) => runs.get(id) ?? null,
    saveAgentRun: async (run) => void runs.set(run.id, run),
    loadAgentIdentity: async (id) => ({ id, role: "Backend Engineer", tools: ROLE_TOOLS.backend }),
    insertToolExecution: async (e) => void executions.set(e.id, e),
    saveToolExecution: async (e) => void executions.set(e.id, e),
    loadToolExecution: async (id) => executions.get(id) ?? null,
    insertAgentRunEvent: async () => {},
    loadAgentCompanyId: async () => "eval",
    audit: async () => {},
  },
  { getAdapter: (id) => code.getAdapter(id) ?? edit.getAdapter(id) },
);
let [calls, characters] = [0, 0];
async function callTool(runId: string, toolId: string, input: Record<string, unknown>) {
  calls++;
  const { outcome, execution: e } = await tools.requestTool({ runId, toolId, input });
  const text = outcome === "succeeded" ? String(e.result?.output) : `${e.result?.error?.code}: ${e.result?.error?.message}`;
  characters += text.length;
  return { ok: outcome === "succeeded", text };
}
const rename = async (runId: string, t: Target) => {
  const got = await callTool(runId, "code.rename", { name: t.ask, path: t.path, line: t.line, newName: `${t.name}Renamed` });
  // What an engineer does with the list of uncertain places is judgement; here
  // the tool is told to go on, and the checker says whether that was right.
  if (!got.ok && got.text.startsWith("RENAME_UNCERTAIN")) return { ...(await callTool(runId, "code.rename", { name: t.ask, path: t.path, line: t.line, newName: `${t.name}Renamed`, acceptUnresolved: true })), uncertain: true };
  return { ...got, uncertain: false };
};
const patchOf = (id: string) => git(treeOf.get(id) ?? "", "diff", "HEAD");
const clean = (id: string) => git(treeOf.get(id) ?? "", "reset", "-q", "--hard", "HEAD");
const median = (n: number[]) => [...n].sort((a, b) => a - b)[Math.floor(n.length / 2)];

try {
  while (!(await execution.health().then((h) => h.ready, () => false))) {
    assert.equal(worker.exitCode, null, "the worker did not start");
    await new Promise((r) => setTimeout(r, 50));
  }
  console.log(`${CHECKOUT}, dependencies ${withDependencies ? "available" : "absent"}: ${before.length} errors before any change, ${targets.length} names to choose from`);
  const chosen = sample(targets, TASKS);

  const result = { tasks: chosen.length, applied: 0, uncertain: 0, correct: 0, wrongWithoutWarning: 0, refused: [] as string[], wrong: [] as string[], wordCorrect: 0, ms: [] as number[], files: [] as number[] };
  if (wants("rename")) for (const t of chosen) {
    const started = performance.now();
    const got = await rename("a0", t);
    result.ms.push(Math.round(performance.now() - started));
    if (got.ok) {
      result.applied++;
      if (got.uncertain) result.uncertain++;
      const patch = patchOf("a0");
      result.files.push((patch.match(/^diff --git/gm) ?? []).length);
      assert.ok(applyToJudge(patch));
      const errors = newErrors();
      if (errors.length && !got.uncertain) result.wrongWithoutWarning++;
      if (errors.length) result.wrong.push(`${t.ask}${got.uncertain ? " (uncertain)" : ""}: ${errors.length}, ${errors[0]?.slice(0, 160)}`);
      else result.correct++;
      reset();
    } else result.refused.push(`${t.ask}: ${got.text.slice(0, 160)}`);
    clean("a0");
    const word = new RegExp(`(?<![\\w$])${t.name}(?![\\w$])`, "g");
    for (const [path, text] of texts) if (word.test(text)) writeFileSync(join(judge, path), text.replace(word, `${t.name}Renamed`));
    if (!newErrors().length) result.wordCorrect++;
    reset();
  }
  if (wants("rename")) console.log("rename", JSON.stringify({ ...result, ms: { median: median(result.ms), max: Math.max(...result.ms) }, files: { median: median(result.files), max: Math.max(...result.files) } }, null, 1));

  const found = { tasks: 0, brokenFiles: 0, named: 0, extra: 0, tasksThatBroke: 0, noticed: 0, ms: [] as number[], missed: [] as string[], extraFiles: [] as string[], unchecked: 0 };
  if (wants("diagnose")) for (const t of chosen) {
    const read = await callTool("a0", "file.read", { path: t.path });
    const old = (texts.get(t.path) ?? "").split("\n")[t.line - 1];
    const now = old.replace(new RegExp(`\\b${t.name}\\b`), `${t.name}Changed`);
    const edited = await callTool("a0", "file.edit", { path: t.path, expectHash: /hash ([0-9a-f]{64})/.exec(read.text)?.[1], replacements: [{ line: t.line, old, new: now }] });
    assert.ok(edited.ok, edited.text);
    const started = performance.now();
    const seen = await callTool("a0", "lsp.diagnostics", { paths: [t.path] });
    found.ms.push(Math.round(performance.now() - started));
    const named = new Set([...seen.text.matchAll(/^(\S+?):\d+: error/gm)].map((m) => m[1]));
    assert.ok(applyToJudge(patchOf("a0")));
    const broken = new Set(newErrors().map((e) => e.split(":")[0]));
    reset();
    clean("a0");
    found.tasks++;
    found.brokenFiles += broken.size;
    if (broken.size) found.tasksThatBroke++;
    if ([...broken].some((file) => named.has(file))) found.noticed++;
    for (const file of broken) if (named.has(file)) found.named++; else found.missed.push(`${t.ask}: ${file}`);
    for (const file of named) if (!broken.has(file)) { found.extra++; found.extraFiles.push(`${t.ask}: ${new RegExp(`^${file}:.*`, "m").exec(seen.text)?.[0].slice(0, 180)}`); }
    if (/files that depend on them were not checked/.test(seen.text)) found.unchecked++;
  }
  // Every task breaks something on purpose, so a judge that sees nothing is not
  // looking: a root tsconfig that only refers to others does that.
  if (wants("diagnose")) assert(found.tasksThatBroke > 0, "the checker found no error at all: name another tsconfig");
  if (wants("diagnose")) console.log("diagnose", JSON.stringify({ ...found, missed: found.missed.slice(0, 12), extraFiles: found.extraFiles.slice(0, 12), ms: { median: median(found.ms), max: Math.max(...found.ms) } }, null, 1));

  if (wants("team")) {
    const work = ids.map((id, i) => ({ id, targets: sample(targets, AGENTS * 2).filter((_, k) => k % AGENTS === i) }));
    // Both passes start with the compilers running, as they are in the middle of work.
    const agent = async ({ id, targets: mine }: (typeof work)[number]) => {
      let done = 0;
      for (const t of mine) {
        await callTool(id, "code.impact", { symbol: t.ask, path: t.path });
        if ((await rename(id, t)).ok) done++;
        await callTool(id, "lsp.diagnostics", { paths: [t.path] });
      }
      return done;
    };
    for (const { id, targets: mine } of work) await callTool(id, "lsp.hover", { name: mine[0].ask, path: mine[0].path });
    const timed = async (run: () => Promise<unknown>) => {
      const started = performance.now();
      await run();
      return Math.round(performance.now() - started);
    };
    const sequential = await timed(async () => { for (const w of work) await agent(w); });
    ids.forEach(clean);
    let finished = 0;
    const parallel = await timed(async () => { finished = (await Promise.all(work.map(agent))).reduce((a, b) => a + b, 0); });
    // One agent's work after the other's. Who conflicts repeats its own on what is there.
    let redone = 0;
    let merged = "";
    for (const w of work) {
      if (applyToJudge(patchOf(w.id))) {
        merged = git(judge, "diff", "HEAD");
        continue;
      }
      redone++;
      reset();
      clean(w.id);
      execFileSync("git", ["apply", "-"], { cwd: treeOf.get(w.id), input: merged });
      for (const t of w.targets) await rename(w.id, t);
      merged = patchOf(w.id);
      assert.ok(applyToJudge(merged));
    }
    console.log("team", JSON.stringify({
      agents: AGENTS, renames: finished, cores: availableParallelism(), sequentialMs: sequential, parallelMs: parallel, speedup: +(sequential / parallel).toFixed(2),
      mergedAtOnce: AGENTS - redone, repeatedOnMergedCode: redone, errorsAfterMerge: newErrors().slice(0, 5),
    }, null, 1));
  }
  console.log(JSON.stringify({ toolCalls: calls, tokensReturned: Math.round(characters / 4), modelCalls: 0 }));
} finally {
  execution.close();
  worker.kill();
  await new Promise((r) => (worker.exitCode === null && worker.signalCode === null ? worker.on("exit", r) : r(null)));
  rmSync(base, { recursive: true, force: true });
}
