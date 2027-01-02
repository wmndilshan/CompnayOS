/** Retrieval on questions nobody here wrote: the subject of a real commit is the
 *  question, the source files it changed are what has to be found. For
 *  repositories and commits that the search was never adjusted to. Do not adjust
 *  it to them either: then this measures nothing any more.
 *
 *    EXECUTION_RUNTIME_EMBEDDINGS=… node --experimental-strip-types scripts/eval-holdout.ts [folder with clones that have a history]
 *
 *  The code searched is today's, in which a later commit may have moved things. */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { GrpcRustExecutionAdapter } from "../src/lib/os/infrastructure/grpc-execution-adapter.ts";

const root = resolve(process.argv[2] ?? join(homedir(), ".cache/companyos-eval/holdout"));
const PER_REPOSITORY = 30;
const SOURCE = /\.(js|ts|py|go|rs)$/;
const NO_SOURCE = /(^|\/)(tests?|testdata|__tests__|docs?|examples?|benchmarks?)\/|[._]test\.|_tests?\./;
const DULL = /^(merge|bump|release|v?\d|revert|update (changelog|readme|dep)|prep|chore|ci|docs?|test|style|lint|typo|fix typo|doc:|deps?|build)|changelog|readme|typo|version|lint|clippy/i;

let id = 0;
const all = { questions: 0, files: 0, given: 0, named: 0, any: 0 };
for (const [n, name] of readdirSync(root).sort().entries()) {
  const git = (...args: string[]) => execFileSync("git", ["-C", join(root, name), ...args], { encoding: "utf8", maxBuffer: 1e9 });
  const tasks = git("log", "--no-merges", "--diff-filter=M", "--name-only", "--format=%x00%s").split("\0").slice(1).flatMap((entry) => {
    const [subject, , ...paths] = entry.trimEnd().split("\n");
    const needs = paths.filter((p) => SOURCE.test(p) && !NO_SOURCE.test(p));
    return needs.length && needs.length <= 2 && subject.length >= 25 && !DULL.test(subject) && needs.every((p) => existsSync(join(root, name, p))) ? [{ subject: subject.replace(/\s*\(#\d+\)|#\d+/g, ""), needs }] : [];
  });
  const step = Math.max(1, tasks.length / PER_REPOSITORY);
  const chosen = Array.from({ length: Math.min(PER_REPOSITORY, tasks.length) }, (_, i) => tasks[Math.floor(i * step)]);
  const address = `127.0.0.1:${9260 + n}`;
  const worker = spawn(process.env.WORKER ?? resolve(import.meta.dirname, "../runtime-rs/target/release/companyos-execution-runtime"), [], {
    env: { PATH: process.env.PATH, EXECUTION_RUNTIME_ADDR: address, EXECUTION_RUNTIME_WORKSPACES: `repo=${join(root, name)}`, EXECUTION_RUNTIME_STORE: join(mkdtempSync(join(tmpdir(), "holdout-")), "s.sqlite3"), EXECUTION_RUNTIME_PROCESS_EXEC: "off", RUST_LOG: "error", EXECUTION_RUNTIME_EMBEDDINGS: process.env.EXECUTION_RUNTIME_EMBEDDINGS ?? "" },
    stdio: "ignore",
  });
  const client = new GrpcRustExecutionAdapter({ address });
  const count = { questions: 0, files: 0, given: 0, named: 0, any: 0 };
  try {
    while (!(await client.health().then((h) => h.ready, () => false))) await new Promise((r) => setTimeout(r, 50));
    for (const { subject, needs } of chosen) {
      const r = await client.execute({ executionId: `h-${id++}`, kind: "code.query", workspaceId: "repo", payload: { op: "context", query: subject, budgetTokens: 4_000 }, timeoutMs: 60_000 });
      if (r.status !== "SUCCEEDED") throw new Error(JSON.stringify(r.error));
      const { chunks, leftOut = [] } = r.output as unknown as { chunks: { path: string }[]; leftOut?: string[] };
      const given = needs.filter((p) => chunks.some((c) => c.path === p));
      const named = needs.filter((p) => given.includes(p) || leftOut.some((l) => l.startsWith(`${p}:`)));
      if (process.argv.includes("--missed") && !named.length) console.log(`   ${name}: ${subject} -> ${needs.join(", ")}`);
      count.questions++;
      count.files += needs.length;
      count.given += given.length;
      count.named += named.length;
      count.any += Number(named.length > 0);
    }
  } finally {
    client.close();
    worker.kill();
  }
  const show = (label: string, c: typeof count) => console.log(`${label}: ${c.questions} commits; of ${c.files} changed files ${((100 * c.given) / c.files).toFixed(1)}% given as text, ${((100 * c.named) / c.files).toFixed(1)}% given or named; at least one in ${((100 * c.any) / c.questions).toFixed(1)}%`);
  show(name, count);
  for (const key of Object.keys(all) as (keyof typeof all)[]) all[key] += count[key];
  if (n === readdirSync(root).length - 1) show("all", all);
}
process.exit(0);
