/** Two agents change code whose tests need a real PostgreSQL. Each check gets
 *  its own, in its own sandbox, through the real app, database and worker. The
 *  model is scripted: this shows what the runtime does, not what a model can do.
 *
 *    EXECUTION_RUNTIME_POSTGRES=/usr/lib/postgresql/16/bin node --experimental-strip-types scripts/verify-service.ts */
import assert from "node:assert/strict";
import { cpSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fakeModel, openLab, type Turn } from "./agent-lab.ts";

const PORT = 8160;
const DRIVER = ["pg", "pg-connection-string", "pg-pool", "pg-protocol", "pg-types", "pg-int8", "postgres-array", "postgres-bytea", "postgres-date", "postgres-interval", "xtend", "pgpass", "split2"];
if (!process.env.EXECUTION_RUNTIME_POSTGRES) throw new Error("Set EXECUTION_RUNTIME_POSTGRES to the folder with initdb.");

const FILES: Record<string, string> = {
  "package.json": '{ "type": "module" }\n',
  "schema.sql": "create table stock (sku text primary key, amount integer not null);\n",
  // Loses updates: two sales read the same amount. Only a real server shows it.
  "stock.js": 'export async function sell(pool, sku, n) {\n  const { rows } = await pool.query("select amount from stock where sku = $1", [sku]);\n  if (rows[0].amount < n) return false;\n  await pool.query("update stock set amount = $2 where sku = $1", [sku, rows[0].amount - n]);\n  return true;\n}\n',
  "stock.test.js": `import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import pg from "pg";
import { sell } from "./stock.js";
test("twenty sales at once never sell more than there is", async () => {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
  const databases = (await pool.query("select datname from pg_database where not datistemplate order by 1")).rows.map((r) => r.datname);
  assert.deepEqual(databases, ["check", "postgres"]);
  assert.equal((await pool.query("select to_regclass('stock') t")).rows[0].t, null);
  await pool.query(readFileSync("schema.sql", "utf8"));
  await pool.query("insert into stock values ('a', 15)");
  const sold = (await Promise.all(Array.from({ length: 20 }, () => sell(pool, "a", 1)))).filter(Boolean).length;
  assert.equal(sold, 15);
  assert.equal((await pool.query("select amount from stock")).rows[0].amount, 0);
  await pool.end();
});
`,
};
const hash = (a: { last: string }) => /\b[0-9a-f]{16,64}\b/.exec(a.last)?.[0] ?? "";
const model = await fakeModel(PORT + 5, (a): Turn => {
  if (a.turn === 0) return { calls: [["test_run", {}], ["file_read", { path: "stock.js" }]] };
  if (a.turn === 1) return { calls: [["file_edit", { path: "stock.js", expectHash: hash(a), replacements: [{ old: FILES["stock.js"], new: 'export async function sell(pool, sku, n) {\n  const { rowCount } = await pool.query("update stock set amount = amount - $2 where sku = $1 and amount >= $2", [sku, n]);\n  return rowCount === 1;\n}\n' }] }]] };
  return { calls: [["finish", { summary: "The database decides whether enough is left." }]] };
});
const lab = await openLab({
  port: PORT,
  env: model.env,
  repositories: { stock: { files: FILES, commands: { "test.run": ["node", "--test"] } } },
  agents: [{ name: "One", role: "Backend Engineer" }, { name: "Two", role: "Backend Engineer" }],
});
let ok = false;
try {
  for (const name of DRIVER) cpSync(join("node_modules", name), join(lab.dir, "stock/node_modules", name), { recursive: true });
  const repositoryId = lab.repositories.stock;
  const command = { repositoryId, toolId: "test.run", program: "node", args: ["--test"] };
  assert.equal((await lab.app.call("postRepositoryCommand", { ...command, services: ["mysql"] }, { token: lab.owner }) as { ok: boolean }).ok, false, "an unknown service was accepted");
  await lab.must("postRepositoryCommand", { ...command, services: ["postgres"] });
  const shown = (await lab.must("getRepositories", {})).find((r: { id: string }) => r.id === repositoryId).commands[0];
  assert.deepEqual(shown.services, ["postgres"]);

  const at = Date.now();
  const runs = await Promise.all(["One", "Two"].map((a) => lab.start({ agentId: lab.agents[a], repositoryId, objective: `${a}: stop selling more than there is.`, acceptance: "Tests pass." })));
  const ends = await Promise.all(runs.map((id) => lab.waitFor(id, (r) => ["COMPLETED", "FAILED", "BLOCKED"].includes(r.state), 120)));
  for (const r of ends) assert.equal(r.state, "COMPLETED", `${r.blockedDetail ?? r.failureDetail}`);
  console.log(`ok    two agents, each check with its own PostgreSQL (${((Date.now() - at) / 1000).toFixed(1)} s)`);

  // The tests failed on the old code for the right reason, and passed after it.
  for (const objective of ["One", "Two"]) {
    const first = model.asked.find((a) => a.turn === 1 && a.objective.includes(objective))!;
    assert.match(JSON.stringify(first.messages), /not ok|✖|Expected values|failed/i);
    assert.doesNotMatch(JSON.stringify(first.messages), /did not start|ECONNREFUSED|Cannot find package/);
  }
  console.log("ok    the old code failed on the lost update, the new code passed");

  // By its folder: with COMPANYOS_TEST_PG_BIN the application has a server too.
  const programs = readdirSync("/proc").filter((p) => /^\d+$/.test(p)).map((p) => { try { return readFileSync(`/proc/${p}/cmdline`, "utf8"); } catch { return ""; } });
  assert.ok(!programs.some((c) => c.startsWith(realpathSync(process.env.EXECUTION_RUNTIME_POSTGRES!)) && /\/cos-[0-9a-f]+-[0-9a-f]+\/postgres/.test(c)), "a server was left running");
  console.log("ok    nothing is left running");
  ok = true;
} finally {
  await lab.close();
  model.close();
  if (ok) rmSync(lab.dir, { recursive: true, force: true });
  else console.log(`kept ${lab.dir}`);
}
