/** Loses everything and gets it back: a running CompanyOS is backed up, goes on
 *  working, loses its database, its worker's records and its worktrees, and is
 *  restored. On PostgreSQL if COMPANYOS_TEST_PG_BIN is set, otherwise on the
 *  embedded database.
 *
 *    node --experimental-strip-types scripts/verify-backup.ts */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakeModel, openLab, pause, type Turn } from "./agent-lab.ts";
import { pgBin } from "./test-postgres.ts";

const PORT = 8170;
const SECRET = "sk-secret-in-the-vault-987654";
const hash = (a: { last: string }) => /\b[0-9a-f]{16,64}\b/.exec(a.last)?.[0] ?? "";
let hold = true;
const model = await fakeModel(PORT + 5, (a): Turn => {
  const late = a.objective.includes("[[late]]");
  const step = [["file_read", { path: "sum.js" }], ["file_edit", { path: "sum.js", expectHash: hash(a), replacements: [{ old: "a - b", new: "a + b" }] }]][a.turn] as [string, unknown] | undefined;
  return { calls: [step ?? ["finish", { summary: "Fixed the sign." }]], delayMs: late && a.turn === 2 && hold ? 15_000 : 0 };
});
const lab = await openLab({
  port: PORT,
  env: { ...model.env, COMPANYOS_CREDENTIAL_KEY: randomBytes(32).toString("hex") },
  repositories: { sums: { files: { "sum.js": "export const sum = (a, b) => a - b;\n", "sum.test.js": 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { sum } from "./sum.js";\ntest("sum", () => assert.equal(sum(2, 3), 5));\n', "package.json": '{ "type": "module" }\n' }, commands: { "test.run": ["node", "--test"] } } },
  agents: [{ name: "Solo", role: "Backend Engineer" }],
});
const backup = join(lab.dir, "backup");
const store = join(lab.dir, "records.sqlite3");
const database = (): Record<string, string> => (lab.postgres ? { DATABASE_URL: lab.env.DATABASE_URL, COMPANYOS_PG_BIN: pgBin! } : { COMPANYOS_DATA_DIR: lab.env.COMPANYOS_DATA_DIR });
const tool = (command: string, path: string, env = database()) => {
  const { DATABASE_URL: _u, COMPANYOS_DATA_DIR: _d, ...clean } = process.env;
  const r = spawnSync(process.execPath, [join(import.meta.dirname, "backup.mjs"), command, path], { env: { ...clean, EXECUTION_RUNTIME_STORE: store, ...env }, encoding: "utf8" });
  return { ok: r.status === 0, text: r.stdout + r.stderr };
};
const run = (objective: string) => lab.start({ agentId: lab.agents.Solo, repositoryId: lab.repositories.sums, objective, acceptance: "Tests pass." });
const ended = (r: { state: string }) => ["COMPLETED", "FAILED", "BLOCKED", "CANCELLED"].includes(r.state);

let failed = 0;
const check = async (name: string, body: () => Promise<void>) => {
  const at = Date.now();
  try { await body(); console.log(`ok    ${name} (${((Date.now() - at) / 1000).toFixed(1)} s)`); } catch (error) { failed++; console.log(`FAIL  ${name}\n      ${(error as Error).message.split("\n").slice(0, 12).join("\n      ")}`); }
};

try {
  const credential = await lab.must("postCredential", { companyId: lab.companyId, name: "vault", provider: "github", kind: "token", fields: { token: SECRET } });
  const done = await run("Fix sum.");
  assert.equal((await lab.waitFor(done, ended)).state, "COMPLETED");
  const patch = (await lab.must("getRunWork", { id: done })).patches[0];
  const before = await lab.must("getPatch", { id: patch.id });
  const late = await run("[[late]] Fix sum.");
  const edits = async () => (await lab.must("getAgentRun", { id: late })).toolExecutions.filter((e: { toolId: string; state: string }) => e.toolId === "file.edit" && e.state === "SUCCEEDED").length;
  for (let i = 0; i < 100 && !(await edits()); i++) await pause(200);

  await check(lab.postgres ? "a backup of the running server" : "a backup of the stopped application, and none while it runs", async () => {
    if (lab.postgres) { const r = tool("create", backup); assert.ok(r.ok, r.text); }
    else {
      assert.match(tool("create", backup).text, /Stop the application first/);
      assert.ok(!existsSync(backup));
      await lab.restartApp("SIGKILL", async () => { const r = tool("create", backup); assert.ok(r.ok, r.text); });
    }
    assert.match(tool("create", backup).text, /exists/, "a backup is never written over");
    assert.ok(tool("check", backup).ok);
    assert.equal(statSync(backup).mode & 0o077, 0, "others cannot read it");
    for (const f of readdirSync(backup, { recursive: true, withFileTypes: true })) if (f.isFile()) {
      const bytes = readFileSync(join(f.parentPath, f.name));
      assert.ok(!bytes.includes(SECRET) && !bytes.includes(lab.env.COMPANYOS_CREDENTIAL_KEY), `${f.name} holds a secret`);
    }
  });

  // After the backup the work goes on, and then all of it is lost.
  hold = false;
  await lab.must("postAgent", { companyId: lab.companyId, name: "Later", role: "QA" });

  await check("a damaged, incomplete or unwanted restore changes nothing", async () => {
    assert.match(tool("restore", backup).text, /not empty/);
    const victim = join(backup, lab.postgres ? "database.dump" : "database/PG_VERSION");
    const good = readFileSync(victim);
    const bad = Buffer.from(good);
    bad[bad.length >> 1] ^= 1;
    writeFileSync(victim, bad);
    assert.match(tool("check", backup).text, /is damaged/);
    writeFileSync(victim, good);
    writeFileSync(join(backup, "extra"), "");
    assert.match(tool("restore", backup).text, /Files were added/);
    rmSync(join(backup, "extra"));
    assert.ok(tool("check", backup).ok);
  });

  await check("everything is lost and comes back; what was unfinished waits for a person", async () => {
    await lab.restartApp("SIGKILL", async () => {
      await lab.worker.stop("SIGKILL");
      for (const f of readdirSync(lab.dir).filter((f) => f.startsWith("records.sqlite3"))) rmSync(join(lab.dir, f));
      rmSync(join(lab.dir, "worktrees"), { recursive: true });
      mkdirSync(join(lab.dir, "worktrees"));
      if (lab.postgres) lab.env.DATABASE_URL = lab.postgres.create("restored", false);
      else { rmSync(lab.env.COMPANYOS_DATA_DIR, { recursive: true }); lab.env.COMPANYOS_DATA_DIR = join(lab.dir, "db2"); }
      const r = tool("restore", backup);
      assert.ok(r.ok, r.text);
      assert.match(r.text, /1 unfinished runs wait/);
      assert.ok(existsSync(store));
      await lab.worker.start();
    });
    assert.equal(((await lab.app.call("getAgentRun", { id: done }, { token: lab.owner })) as { ok: boolean }).ok, false, "a session from the backup is not valid");
    lab.owner = await lab.app.signIn("Owner");
    assert.deepEqual((await lab.must("getPatch", { id: patch.id })).body, before.body);
    assert.equal((await lab.must("postCredentialTest", { id: credential.id })).ok, true, "the credential opens with the same key");
    assert.ok(!JSON.stringify(await lab.must("getAgents", {})).includes("Later"), "made after the backup");
    assert.match(JSON.stringify(await lab.must("getAuditLog", { limit: 50 })), /patch\.created/);
    await pause(3_000);
    const { run: held } = await lab.must("getAgentRun", { id: late });
    assert.equal(held.state, "BLOCKED");
    assert.match(held.blockedDetail, /Restored from the backup/);
  });

  await check("new work runs, and a held run ends well or says why it cannot", async () => {
    assert.equal((await lab.waitFor(await run("Fix sum again."), ended)).state, "COMPLETED");
    await lab.must("postResumeAgentRun", { runId: late });
    await pause(1_000);
    const end = await lab.waitFor(late, ended);
    console.log(`      the held run: ${end.state} ${end.blockedDetail ?? ""}`);
    assert.ok(end.state === "COMPLETED" || /worktree/i.test(end.blockedDetail ?? ""), JSON.stringify(end));
  });
} catch (error) {
  failed++;
  console.log(`FAIL  ${(error as Error).stack}`);
} finally {
  await lab.close();
  model.close();
  if (failed) console.log(`${failed} failed; kept ${lab.dir}`);
  else { rmSync(lab.dir, { recursive: true, force: true }); console.log("all passed"); }
}
process.exit(failed ? 1 : 0);
