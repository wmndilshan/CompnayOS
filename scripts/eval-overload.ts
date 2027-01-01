/** What happens when more heavy work is asked for than the machine can hold.
 *  Starts one worker and gives it many memory- and CPU-hungry programs at once,
 *  twice: the second time the worker has seen them before.
 *
 *  This can fill a machine. Run it in a virtual machine, not where you work.
 *
 *    node --experimental-strip-types scripts/eval-overload.ts <worker binary> [programs] [MB each] [CPU seconds each] */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GrpcRustExecutionAdapter } from "../src/lib/os/infrastructure/grpc-execution-adapter.ts";

const [binary, count = "8", megabytes = "400", seconds = "3"] = process.argv.slice(2);
if (!binary) throw new Error("Name the worker binary.");
const dir = mkdtempSync(join(tmpdir(), "overload-"));
const work = join(dir, "work");
mkdirSync(work);
writeFileSync(join(work, "heavy.mjs"), `const [mb, s] = process.argv.slice(2).map(Number);
const held = []; for (let i = 0; i < mb / 20; i++) { held.push(Buffer.alloc(20 << 20, i + 1)); await new Promise((r) => setTimeout(r, 20)); }
const until = process.cpuUsage().user + s * 1e6; let x = 0; while (process.cpuUsage().user < until) for (let i = 0; i < 1e6; i++) x += i;
console.log(held.length, x > 0);`);
const address = "127.0.0.1:59871";
const worker = spawn(binary, [], { env: { ...process.env, EXECUTION_RUNTIME_ADDR: address, EXECUTION_RUNTIME_WORKSPACES: `w=${work}`, EXECUTION_RUNTIME_STORE: join(dir, "records.sqlite3"), EXECUTION_RUNTIME_EMBEDDINGS: "" }, stdio: ["ignore", "ignore", "inherit"] });
for (let i = 0; i < 100 && !(await new Promise((r) => { const s = connect(59871, "127.0.0.1", () => { s.destroy(); r(true); }).on("error", () => r(false)); })); i++) await new Promise((r) => setTimeout(r, 100));
const adapter = new GrpcRustExecutionAdapter({ address });
const available = () => Number(/MemAvailable:\s+(\d+)/.exec(readFileSync("/proc/meminfo", "utf8"))![1]) / 1024;
const quantile = (v: number[], q: number) => [...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.floor(v.length * q))];

const start = Date.now();
for (const round of ["new to the worker", "seen before"]) {
  // How late a small timer fires: what a person at this machine would feel.
  const late: number[] = [];
  let least = available();
  let due = performance.now() + 20;
  const probe = setInterval(() => { const now = performance.now(); late.push(Math.max(0, now - due)); due = now + 20; }, 20);
  const memory = setInterval(() => (least = Math.min(least, available())), 200);
  const at = Date.now();
  const results = await Promise.all(Array.from({ length: Number(count) }, (_, i) =>
    adapter.execute({ executionId: `job-${start}-${round.length}-${i}`, kind: "process.exec", workspaceId: "w", timeoutMs: 60_000, payload: { program: "node", args: ["heavy.mjs", megabytes, seconds], sandboxProfile: "TEST", timeoutMs: 55_000 } })));
  clearInterval(probe);
  clearInterval(memory);
  const why = new Map<string, number>();
  for (const r of results) if (r.status !== "SUCCEEDED") { const k = `${r.error?.code ?? r.status}: ${(r.error?.message ?? "").slice(0, 110)}`; why.set(k, (why.get(k) ?? 0) + 1); }
  console.log(JSON.stringify({ round, asked: results.length, succeeded: results.filter((r) => r.status === "SUCCEEDED").length, seconds: (Date.now() - at) / 1000, leastFreeMB: Math.round(least), timerLateMs: { p95: Math.round(quantile(late, 0.95)), most: Math.round(Math.max(...late)) }, failures: Object.fromEntries(why) }));
}
adapter.close?.();
worker.kill("SIGTERM");
await new Promise((r) => worker.once("exit", r));
rmSync(dir, { recursive: true, force: true });
