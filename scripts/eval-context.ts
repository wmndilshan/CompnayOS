/** Does the context tool return the code that a task needs? Uses the tasks in
 *  agent-eval/retrieval-tasks.ts, one question each, the task's own words.
 *
 *    node --experimental-strip-types scripts/eval-context.ts [folder with the checkouts] [--missed] [--set=dev] [--queries=file]
 *
 *  A needed place is "given" if the returned text holds its definition line, and
 *  "named" if the list of what had no room gives its file and lines. */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { GrpcRustExecutionAdapter } from "../src/lib/os/infrastructure/grpc-execution-adapter.ts";
import { RETRIEVAL } from "./agent-eval/retrieval-tasks.ts";

const args = process.argv.slice(2);
const root = resolve(args.find((a) => !a.startsWith("--")) ?? join(homedir(), ".cache/companyos-eval/repos"));
const chosen = RETRIEVAL.filter((r) => !args.some((a) => a.startsWith("--set=")) || args.includes(`--set=${r.set}`));
/** What a model added to each task: see agent-eval/expand-queries.ts. */
const queries = args.find((a) => a.startsWith("--queries="))?.slice(10);
const added: Record<string, string> = queries ? JSON.parse(readFileSync(queries, "utf8")) : {};
const total = new Map<string, { places: number; given: number; named: number; tasks: number; complete: number; tokens: number }>();

// One worker for each repository: word rarity is counted over everything a worker indexes.
await Promise.all(chosen.map(async ({ set, repository, tasks }, n) => {
  const store = mkdtempSync(join(tmpdir(), "context-eval-"));
  const address = `127.0.0.1:${9135 + n}`;
  const worker = spawn(process.env.WORKER ?? resolve(import.meta.dirname, "../runtime-rs/target/release/companyos-execution-runtime"), [], {
    env: { PATH: process.env.PATH, EXECUTION_RUNTIME_ADDR: address, EXECUTION_RUNTIME_WORKSPACES: `repo=${join(root, repository)}`, EXECUTION_RUNTIME_STORE: join(store, "s.sqlite3"), EXECUTION_RUNTIME_PROCESS_EXEC: "off", RUST_LOG: "error", EXECUTION_RUNTIME_EMBEDDINGS: process.env.EXECUTION_RUNTIME_EMBEDDINGS ?? "" },
    stdio: "ignore",
  });
  // A wrong task ends the script at once; its workers must not answer the next run.
  process.on("exit", () => worker.kill());
  const client = new GrpcRustExecutionAdapter({ address });
  let id = 0;
  try {
    while (!(await client.health().then((h) => h.ready, () => false))) await new Promise((r) => setTimeout(r, 50));
    for (const budgetTokens of [4_000, 8_000]) {
      for (const key of [`${set}, ${budgetTokens} tokens`, `  ${repository}, ${budgetTokens} tokens`]) total.set(key, total.get(key) ?? { places: 0, given: 0, named: 0, tasks: 0, complete: 0, tokens: 0 });
      for (const { task, needs } of tasks) {
        const r = await client.execute({ executionId: `c-${id++}`, kind: "code.query", workspaceId: "repo", payload: { op: "context", query: [task, added[`${repository}: ${task}`]].filter(Boolean).join("\n"), budgetTokens }, timeoutMs: 60_000 });
        if (r.status !== "SUCCEEDED") throw new Error(JSON.stringify(r.error));
        const { chunks, leftOut = [], estimatedTokens } = r.output as unknown as { chunks: { path: string; line: number; endLine: number; shown?: [number, number][] }[]; leftOut?: string[]; estimatedTokens: number };
        const named = leftOut.map((l) => /^(.*):(\d+)-(\d+) /.exec(l)!).map(([, path, line, endLine]) => ({ path, line: Number(line), endLine: Number(endLine) }));
        /** Of a shortened section only the lines that it shows count. */
        const text = chunks.flatMap(({ path, line, endLine, shown }) => (shown?.length ? shown.map(([a, b]) => ({ path, line: a, endLine: b })) : [{ path, line, endLine }]));
        const missing = (sections: typeof chunks) => needs.filter(([path, line]) => {
          const at = readFileSync(join(root, repository, path), "utf8").split("\n").findIndex((l) => l.startsWith(line)) + 1;
          if (!at) throw new Error(`${repository}: ${path} has no line that starts with ${line}`);
          return !sections.some((c) => c.path === path && c.line <= at && at <= c.endLine);
        });
        const [notGiven, nowhere] = [missing(text), missing([...chunks, ...named])];
        for (const key of [`${set}, ${budgetTokens} tokens`, `  ${repository}, ${budgetTokens} tokens`]) {
          const count = total.get(key)!;
          count.places += needs.length;
          count.given += needs.length - notGiven.length;
          count.named += needs.length - nowhere.length;
          count.tasks++;
          count.complete += Number(!nowhere.length);
          count.tokens += estimatedTokens;
        }
        if (nowhere.length && args.includes("--missed") && budgetTokens === 4_000) console.log(`${repository}: ${task}\n   missed ${nowhere.map(([p, l]) => `${p} ${l.trim().slice(0, 60)}`).join("; ")}\n   got ${chunks.map((c) => `${c.path}:${c.line}-${c.endLine}`).join(" ")}`);
      }
    }
  } finally {
    client.close();
    worker.kill();
    rmSync(store, { recursive: true, force: true });
  }
}));
const percent = (n: number, of: number) => `${Math.round((1000 * n) / of) / 10}%`;
for (const [key, c] of [...total].sort(([a], [b]) => Number(a.startsWith(" ")) - Number(b.startsWith(" ")) || a.localeCompare(b))) {
  console.log(`${key}: ${percent(c.given, c.places)} of ${c.places} needed places given as text, ${percent(c.named, c.places)} given or named with their lines; all of them in ${percent(c.complete, c.tasks)} of ${c.tasks} tasks; ${Math.round(c.tokens / c.tasks)} tokens of text`);
}
