/** A small shop of several parts (HTTP API, worker, PostgreSQL, Redis, packages
 *  from the real npm registry) is prepared, started, tested, changed by an agent
 *  and a person, interrupted, approved and put on a branch: through the real app,
 *  worker and sandbox. The model is scripted, so this shows what the runtime
 *  does and nothing about what a real model can do.
 *
 *    EXECUTION_RUNTIME_POSTGRES=/usr/lib/postgresql/16/bin EXECUTION_RUNTIME_REDIS=/usr/bin/redis-server \
 *      node --experimental-strip-types scripts/verify-environment.ts */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { plainText } from "../src/lib/os/application/terminal-output.ts";
import { fakeModel, git, openLab, pause, type Asked, type Turn } from "./agent-lab.ts";

const PORT = 8190;
for (const name of ["EXECUTION_RUNTIME_POSTGRES", "EXECUTION_RUNTIME_REDIS"]) if (!process.env[name]) throw new Error(`Set ${name}.`);
process.env.EXECUTION_RUNTIME_REGISTRIES = "npm";

const FILES: Record<string, string> = {
  "package.json": '{ "name": "shop", "version": "1.0.0", "type": "module", "dependencies": { "pg": "8.13.1", "redis": "4.7.0" } }\n',
  "schema.sql": "create table if not exists orders (id serial primary key, sku text not null, state text not null default 'NEW');\n",
  "api.js": `import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import pg from "pg";
import { createClient } from "redis";
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
await db.query(readFileSync("schema.sql", "utf8"));
const queue = await createClient({ url: process.env.REDIS_URL }).connect();
createServer(async (request, response) => {
  const url = new URL(request.url, "http://x");
  if (request.method === "POST") {
    const { rows } = await db.query("insert into orders (sku) values ($1) returning id", [url.searchParams.get("sku")]);
    await queue.lPush("orders", String(rows[0].id));
    return response.writeHead(201).end(String(rows[0].id));
  }
  const { rows } = await db.query("select state from orders where id = $1", [url.pathname.slice(1)]);
  response.writeHead(rows.length ? 200 : 404).end(rows[0]?.state ?? "");
}).listen(4000, "127.0.0.1");
`,
  // Takes from the wrong end of the wrong list: nothing is ever shipped.
  "worker.js": `import pg from "pg";
import { createClient } from "redis";
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const queue = await createClient({ url: process.env.REDIS_URL }).connect();
console.log("worker is ready");
for (;;) {
  const job = await queue.brPop("order", 0);
  await db.query("update orders set state = 'SHIPPED' where id = $1", [job.element]);
}
`,
  "shop.test.js": `import test from "node:test";
import assert from "node:assert/strict";
test("an order is shipped", async () => {
  const id = await (await fetch(process.env.API_URL + "/?sku=a", { method: "POST" })).text();
  let state;
  for (let i = 0; i < 40 && state !== "SHIPPED"; i++) {
    await new Promise((r) => setTimeout(r, 50));
    state = await (await fetch(process.env.API_URL + "/" + id)).text();
  }
  assert.equal(state, "SHIPPED");
});
`,
};
// The lock file comes from npm itself, in a folder of its own.
const base = join(homedir(), ".cache/companyos-eval/labs");
mkdirSync(base, { recursive: true });
const made = mkdtempSync(join(base, "lock-"));
writeFileSync(join(made, "package.json"), FILES["package.json"]);
execFileSync("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: made, stdio: "pipe" });
FILES["package-lock.json"] = readFileSync(join(made, "package-lock.json"), "utf8");
rmSync(made, { recursive: true });

const hash = (a: Asked) => /\b[0-9a-f]{64}\b/.exec(a.last)?.[0] ?? "";
let slow = true;
const model = await fakeModel(PORT + 5, (a): Turn => {
  const turns: (() => Turn)[] = [
    () => ({ calls: [["test_run", {}]] }),
    () => ({ calls: [["terminal_exec", { text: 'ls $TMPDIR/services; node -e \'fetch(process.env.API_URL + "/?sku=b", { method: "POST" }).then(async r => console.log("made order", r.status, await r.text()))\'', key: "enter" }]] }),
    () => ({ calls: [["file_read", { path: "worker.js" }]] }),
    () => ({ calls: [["file_edit", { path: "worker.js", expectHash: hash(a), replacements: [{ old: 'brPop("order", 0)', new: 'brPop("orders", 0)' }] }]] }),
    () => ((slow = false), { calls: [["escalate", { reason: "Should the worker log what it ships?" }]] }),
    () => ({ calls: [["finish", { summary: "The worker listens to the list that the API fills." }]] }),
  ];
  return turns[Math.min(a.turn, turns.length - 1)]();
});
const lab = await openLab({
  port: PORT,
  env: model.env,
  repositories: { shop: { files: FILES, commands: {} } },
  agents: [{ name: "Solo", role: "Backend Engineer" }],
});
const repositoryId = lab.repositories.shop;
const at = Date.now();
const say = (text: string) => console.log(`ok    ${text} (${((Date.now() - at) / 1000).toFixed(1)} s so far)`);
let ok = false;
try {
  const services = ["postgres", "redis", { name: "api", program: "node", args: ["api.js"], port: 4000 }, { name: "worker", program: "node", args: ["worker.js"] }];
  await lab.must("postRepositoryCommand", { repositoryId, toolId: "test.run", program: "node", args: ["--test"], services });
  await lab.must("postRepositoryRules", { repositoryId, agentTerminals: true, installs: true, installScripts: false });
  const run = await lab.start({ agentId: lab.agents.Solo, repositoryId, objective: "Orders are never shipped. Find out why and fix it.", acceptance: "The tests pass." });

  // The worker dies while the agent's first work in the sandbox is going on.
  const calls = async () => (await lab.must("getAgentRun", { id: run })).toolExecutions as { toolId: string; state: string; input: Record<string, unknown>; result: { output?: string; error?: { message: string } } | null }[];
  for (let i = 0; i < 200 && !(await calls()).some((c) => c.toolId === "test.run"); i++) await pause(100);
  const packages = (await lab.must("getAuditLog", {})).find((e: { action: string }) => e.action === "dependencies.prepared");
  assert.match(packages.summary, /npm: \d+ packages, from registry\.npmjs\.org/);
  say(`before the agent began: ${packages.summary}`);
  await pause(400);
  await lab.worker.stop("SIGKILL");
  await lab.worker.start();
  await lab.waitFor(run, (r) => r.state === "BLOCKED", 90);
  const seen = await calls();
  if (!seen.some((c) => c.toolId === "terminal.exec")) console.log(JSON.stringify([(await lab.must("getAgentRun", { id: run })).run, seen.map((c) => [c.toolId, c.state, c.result])]).slice(0, 4_000));
  const shell = JSON.stringify(seen.find((c) => c.toolId === "terminal.exec")?.result);
  assert.match(shell, /made order 201 \d/, shell);
  assert.match(shell, /api[\s\S]*worker/);
  say(`the worker was killed in the middle; the agent went on: ${seen.map((c) => `${c.toolId} ${c.state}`).join(", ")}`);

  // A person looks for themselves, with the same services, and adds a line.
  const text = async (id: string, wanted: RegExp) => {
    let raw = Buffer.alloc(0);
    for (const end = Date.now() + 30_000; ; ) {
      const part = await lab.must("getTerminalOutput", { id, from: raw.length, waitMs: 1_000 });
      raw = Buffer.concat([raw, Buffer.from(part.data, "base64")]);
      if (wanted.test(plainText(raw))) return plainText(raw);
      if (part.closed || Date.now() > end) throw new Error(`${wanted}: ${plainText(raw).slice(-800)} ${part.outcome}`);
    }
  };
  const opened = Date.now();
  const { id } = await lab.must("postTerminal", { runId: run, cols: 120, rows: 30 });
  await text(id, /\$ $/);
  const ready = Date.now() - opened;
  await pause(150);
  await lab.must("postTerminalInput", { id, text: "node --test 2>&1 | grep -E '^. (pass|fail)'; echo over\r" });
  assert.match(await text(id, /^over/m), /pass 1[\s\S]*fail 0/);
  const file = JSON.parse(await lab.must("getStudioAnswer", { id: run, ask: { op: "read", path: "worker.js", whole: true } }));
  await lab.must("postStudioEdit", { id: run, edits: [{ path: "worker.js", expectHash: file.hash, text: file.text.replace("  await db.query", '  console.log("shipping", job.element);\n  await db.query') }] });
  const check = await lab.must("postStudioCheck", { id: run, toolId: "test.run" });
  assert.ok(check.ok, check.report);
  say(`a person's terminal with PostgreSQL, Redis, API and worker was ready after ${ready} ms; their change passes`);

  await lab.must("postResumeAgentRun", { runId: run, message: "Yes, it should. I have added it." });
  await lab.restartApp("SIGKILL");
  await lab.waitFor(run, (r) => r.state === "COMPLETED", 90);
  const work = await lab.must("getRunWork", { id: run });
  assert.equal(work.session.result.verification.state, "passed");
  const [patch] = work.patches;
  const { body } = await lab.must("getPatch", { id: patch.id });
  assert.match(body, /\+ {2}const job = await queue\.brPop\("orders", 0\);[\s\S]*\+ {2}console\.log\("shipping"/);
  await lab.must("postPatchDecision", { patchId: patch.id, sha256: patch.patchSha256, approve: true });
  const delivery = await lab.must("postDeliverPatch", { patchId: patch.id, sha256: patch.patchSha256 });
  assert.match(git(join(lab.dir, "shop"), "show", `${delivery.branch}:worker.js`), /"orders"[\s\S]*shipping/);
  assert.equal(git(join(lab.dir, "shop"), "status", "--porcelain"), "");
  say(`the app was killed too; the work of both is verified, approved and on ${delivery.branch}`);

  await pause(1_000);
  const left = readdirSync("/proc").filter((p) => /^\d+$/.test(p)).map((p) => { try { return readFileSync(`/proc/${p}/cmdline`, "utf8").replaceAll("\0", " "); } catch { return ""; } }).filter((c) => /^node (api|worker)\.js|redis-server .*(cos-|127\.0\.0\.1)|\/cos-[0-9a-f]+-[0-9a-f]+\/postgres/.test(c));
  assert.deepEqual(left, []);
  say("no service is left running");
  assert.equal(slow, false);
  ok = true;
} finally {
  await lab.close();
  model.close();
  if (ok) rmSync(lab.dir, { recursive: true, force: true });
  else console.log(`Kept for a look: ${lab.dir}`);
}
