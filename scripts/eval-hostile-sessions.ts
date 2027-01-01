/** What a hostile program in a terminal, or beside a check as a service, can do to
 *  its neighbours. One terminal keeps being typed into while another one runs a
 *  bomb; then the processor limit is compared with the kernel's own quota.
 *
 *  This can take a machine down. Run it in a virtual machine, not where you work.
 *  `calm` instead of the bombs tries the script itself.
 *
 *    node --experimental-strip-types scripts/eval-hostile-sessions.ts <worker binary> [calm] */
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GrpcRustExecutionAdapter } from "../src/lib/os/infrastructure/grpc-execution-adapter.ts";

const [binary, mode] = process.argv.slice(2);
if (!binary) throw new Error("Name the worker binary.");
const calm = mode === "calm";
const dir = mkdtempSync(join(tmpdir(), "hostile-"));
const work = join(dir, "work");
mkdirSync(work);
const tree = join(work, "trees/a");
const git = (...args: string[]) => execFileSync("git", ["-C", work, "-c", "user.name=t", "-c", "user.email=t@localhost", ...args]);
git("init", "-q");
git("commit", "-q", "--allow-empty", "-m", "start");
git("worktree", "add", "-q", "-b", "a", tree);
const address = "127.0.0.1:59872";
const ready = async () => { for (let i = 0; i < 100 && !(await new Promise((r) => { const s = connect(59872, "127.0.0.1", () => { s.destroy(); r(true); }).on("error", () => r(false)); })); i++) await new Promise((r) => setTimeout(r, 100)); };
const start = (extra: Record<string, string> = {}) => spawn(binary, [], { env: { ...process.env, EXECUTION_RUNTIME_ADDR: address, EXECUTION_RUNTIME_WORKSPACES: `w=${work}`, EXECUTION_RUNTIME_STORE: join(dir, "records.sqlite3"), EXECUTION_RUNTIME_EMBEDDINGS: "", ...extra }, stdio: ["ignore", "ignore", "inherit"] });
process.on("exit", () => worker.kill("SIGKILL"));
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const quantile = (v: number[], q: number) => [...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.floor(v.length * q))] ?? NaN;
const uid = process.getuid!();
const groups = `/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/companyos.slice/companyos-sandbox.slice/companyos-sandbox.service`;
const jobs = () => readdirSync(groups, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== "holder").map((e) => e.name);
const used = (path: string) => Number(/usage_usec (\d+)/.exec(readFileSync(join(path, "cpu.stat"), "utf8"))![1]) / 1e6;

let worker = start();
await ready();
const adapter = new GrpcRustExecutionAdapter({ address });
let n = 0;
function terminal() {
  const id = `term-${process.pid}-${n++}`;
  let text = "";
  const ended = adapter.execute({ executionId: id, kind: "process.exec", workspaceId: "w", timeoutMs: 120_000, payload: { program: "shell", workingDirectory: "trees/a", sandboxProfile: "TERMINAL", terminal: { cols: 100, rows: 30 } }, onOutput: (c) => (text = (text + Buffer.from(c.data as Uint8Array).toString()).slice(-4_000)) });
  const see = async (what: string, ms: number) => { const until = performance.now() + ms; while (!text.includes(what)) { if (performance.now() > until) return false; await pause(2); } return true; };
  return { id, ended, see, type: (line: string) => adapter.input(id, { data: Buffer.from(`${line}\n`) }), text: () => text, close: async () => { await adapter.cancel(id); return ended; } };
}

const bombs: [string, string][] = calm
  ? [["calm", "sleep 1"]]
  : [
      ["fork bomb", "b() { b | b & }; b"],
      ["memory", "while :; do node -e 'const a=[];for(;;)a.push(Buffer.alloc(5e7,1))'; done"],
      ["disk", "while :; do cat /dev/zero > big; done"],
      ["processors", "for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16; do while :; do :; done & done"],
      ["output", "yes aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
    ];
const neighbour = terminal();
void neighbour.ended.then((r) => console.log("neighbour ended:", r.error?.code ?? r.status, r.error?.message ?? "", neighbour.text().slice(-200)));
if (!(await neighbour.see("$", 15_000))) throw new Error("The first terminal did not open.");
let failed = false;
async function beside(name: string, said: () => string, ran: (processes: number, big: number) => boolean, run: () => Promise<() => Promise<{ status: string; error?: { code: string } | null }>>) {
  const end = await run();
  const late: number[] = [];
  let big = 0, processes = 0;
  const until = Date.now() + 6_000;
  for (let i = 0; Date.now() < until; i++) {
    const at = performance.now();
    await neighbour.type(`echo $((${n * 1000 + i}+1000000))`);
    if (!(await neighbour.see(String(n * 1000 + i + 1_000_000), 5_000))) { late.push(Infinity); break; }
    late.push(performance.now() - at);
    await pause(30);
    if (existsSync(join(tree, "big"))) big = Math.max(big, Math.round(statSync(join(tree, "big")).size / 1e6));
    for (const j of jobs()) processes = Math.max(processes, Number(readFileSync(join(groups, j, "pids.current"), "utf8")));
  }
  const how = await end();
  if (["INVALID_INPUT", "INTERNAL"].includes(how.error?.code ?? "")) throw new Error(JSON.stringify(how.error));
  await pause(300);
  rmSync(join(tree, "big"), { force: true });
  const left = jobs().length;
  const good = Number.isFinite(quantile(late, 1)) && left === 1 && ran(processes, big) && worker.exitCode === null;
  failed ||= !good;
  console.log(JSON.stringify({ good, name, ended: how.error?.code ?? how.status, neighbourEchoMs: { lines: late.length, p50: +quantile(late, 0.5).toFixed(1), p95: +quantile(late, 0.95).toFixed(1), most: +quantile(late, 1).toFixed(1) }, mostProcesses: processes, writtenMB: big, said: said().slice(-160), sandboxesLeft: left }));
}
for (const [name, line] of bombs)
  { const t = terminal(); await beside(`terminal: ${name}`, t.text, (processes, big) => processes > 3 && (name !== "disk" || big > 0) || calm, async () => { if (!(await t.see("$", 20_000))) throw new Error(`No terminal for: ${name}`); await t.type(line); return t.close; }); }
for (const [name, line] of calm ? [] : bombs.slice(0, 2))
  await beside(`service: ${name}`, () => "", (processes) => processes > 5, async () => {
    const id = `service-${process.pid}-${n++}`;
    const ended = adapter.execute({ executionId: id, kind: "process.exec", workspaceId: "w", timeoutMs: 30_000, payload: { program: "node", args: ["-e", "setTimeout(()=>{},20000)"], workingDirectory: "trees/a", sandboxProfile: "TEST", timeoutMs: 25_000, services: [{ name: "bad", program: "node", args: ["-e", name === "memory" ? "const a=[];for(;;)a.push(Buffer.alloc(5e7,1))" : "const{spawn}=require('child_process');const s=process.argv[1]||'';for(;;)try{spawn(process.execPath,['-e','setInterval(()=>{},1e3)'])}catch{}"] }] } });
    return async () => { await adapter.cancel(id); return ended; };
  });
await neighbour.close();
worker.kill("SIGTERM");
await new Promise((r) => worker.once("exit", r));

/* One core for two endless loops: by this worker, and by the kernel's quota. */
async function measure(path: string) {
  const windows: number[] = [];
  const from = used(path), at = performance.now();
  let last = from, then = at;
  while (performance.now() - at < 8_000) {
    await pause(100);
    const now = performance.now(), u = used(path);
    windows.push((u - last) / ((now - then) / 1e3));
    last = u; then = now;
  }
  return { cores: +((last - from) / ((then - at) / 1e3)).toFixed(3), in100ms: { p5: +quantile(windows, 0.05).toFixed(2), p95: +quantile(windows, 0.95).toFixed(2), most: +quantile(windows, 1).toFixed(2) } };
}
worker = start({ EXECUTION_RUNTIME_CPU_CORES: "1" });
await ready();
const t = terminal();
await t.see("$", 5_000);
await t.type("(while :; do :; done) & (while :; do :; done) &");
await pause(1_000);
console.log(JSON.stringify({ limit: "this worker, 1 core", ...(await measure(join(groups, jobs()[0]))) }));
await t.close();
worker.kill("SIGTERM");
await new Promise((r) => worker.once("exit", r));
if (!calm) {
  const g = "/sys/fs/cgroup/quota-test";
  const root = (line: string) => execFileSync("sudo", ["sh", "-c", line]);
  root(`echo +cpu > /sys/fs/cgroup/cgroup.subtree_control; mkdir -p ${g}; echo '100000 100000' > ${g}/cpu.max`);
  const loops = [1, 2].map(() => spawn("sh", ["-c", "sleep 0.5; while :; do :; done"]));
  for (const l of loops) root(`echo ${l.pid} > ${g}/cgroup.procs`);
  await pause(1_500);
  console.log(JSON.stringify({ limit: "cpu.max, 1 core", ...(await measure(g)) }));
  loops.forEach((l) => l.kill("SIGKILL"));
}
adapter.close?.();
rmSync(dir, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
