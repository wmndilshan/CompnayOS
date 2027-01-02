/** An installation of an older version is used, stopped and updated in place, and
 *  then has to go on: on PostgreSQL if COMPANYOS_TEST_PG_BIN is set, otherwise on
 *  the embedded database.
 *
 *    git archive <revision> | tar -x -C <folder>     # an empty folder of your own
 *    ln -s "$PWD/node_modules" <folder>/node_modules
 *    cargo build --release --manifest-path <folder>/runtime-rs/Cargo.toml
 *    node --experimental-strip-types scripts/verify-upgrade.ts <folder>
 *
 *  The folder holds this version afterwards. */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { AppClient } from "./app-client.ts";
import type { Turn } from "./agent-lab.ts";
import { migrate } from "./test-postgres.ts";

const ROOT = resolve(import.meta.dirname, "..");
const old = resolve(process.argv[2] ?? "");
assert.notEqual(old, ROOT, "Name the folder with the older version.");
const migrations = (root: string) => readdirSync(join(root, "migrations")).length;
assert.ok(migrations(old) < migrations(ROOT), "The folder holds this version already, or one without an older schema.");
process.chdir(old); // the application is started from here, before and after
const { fakeModel, openLab, pause } = (await import(pathToFileURL(join(old, "scripts/agent-lab.ts")).href)) as typeof import("./agent-lab.ts");

const PORT = 8260;
const hash = (a: { last: string }) => /\b[0-9a-f]{16,64}\b/.exec(a.last)?.[0] ?? "";
let hold = true;
const model = await fakeModel(PORT + 5, (a): Turn => {
  const step = [["file_read", { path: "sum.js" }], ["file_edit", { path: "sum.js", expectHash: hash(a), replacements: [{ old: "a - b", new: "a + b" }] }]][a.turn] as [string, unknown] | undefined;
  return { calls: [step ?? ["finish", { summary: "Fixed the sign." }]], delayMs: a.objective.includes("[[late]]") && a.turn === 2 && hold ? 60_000 : 0 };
});
const lab = await openLab({
  port: PORT,
  env: { ...model.env, COMPANYOS_CREDENTIAL_KEY: "ab".repeat(32) },
  repositories: { sums: { files: { "sum.js": "export const sum = (a, b) => a - b;\n", "sum.test.js": 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { sum } from "./sum.js";\ntest("sum", () => assert.equal(sum(2, 3), 5));\n', "package.json": '{ "type": "module" }\n' }, commands: { "test.run": ["node", "--test"] } } },
  agents: [{ name: "Solo", role: "Backend Engineer" }],
});
const ended = (r: { state: string }) => ["COMPLETED", "FAILED", "BLOCKED", "CANCELLED"].includes(r.state);
const run = (objective: string) => lab.start({ agentId: lab.agents.Solo, repositoryId: lab.repositories.sums, objective, acceptance: "Tests pass." });
let app = lab.app;
const must = (name: string, data?: unknown): Promise<any> => app.must(name, data, lab.owner);

let failed = 0;
const check = async (name: string, body: () => Promise<string | void>) => {
  try { const note = await body(); console.log(`ok    ${name}${note ? ` (${note})` : ""}`); } catch (error) { failed++; console.log(`FAIL  ${name}\n      ${(error as Error).message.split("\n").slice(0, 12).join("\n      ")}`); }
};

try {
  const credential = await must("postCredential", { companyId: lab.companyId, name: "vault", provider: "github", kind: "token", fields: { token: "synthetic-token-123" } });
  const done = await run("Fix sum.");
  assert.equal((await lab.waitFor(done, ended, 180)).state, "COMPLETED");
  const patch = (await must("getRunWork", { id: done })).patches[0];
  const late = await run("[[late]] Fix sum.");
  const edited = async () => (await must("getAgentRun", { id: late })).toolExecutions.some((e: { toolId: string; state: string }) => e.toolId === "file.edit" && e.state === "SUCCEEDED");
  for (let i = 0; i < 150 && !(await edited()); i++) await pause(200);
  assert.ok(await edited(), "the second run never got to work");
  const seen = async () => ({
    patch: await must("getPatch", { id: patch.id }),
    run: (({ state, objective, startedAt }) => ({ state, objective, startedAt }))((await must("getAgentRun", { id: done })).run),
    agents: (await must("getAgents", {})).map((a: { id: string; name: string }) => [a.id, a.name]),
    audit: JSON.stringify(await must("getAuditLog", { limit: 50 })).match(/patch\.created/g)?.length,
  });
  const before = await seen();

  await lab.restartApp("SIGKILL", async () => {
    await lab.worker.stop("SIGKILL");
    const files = execFileSync("git", ["-C", ROOT, "ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
    const copied = spawnSync("rsync", ["-a", "--from0", "--files-from=-", `${ROOT}/`, `${old}/`], { input: files, encoding: "utf8" });
    assert.equal(copied.status, 0, copied.stderr);
    const binary = "runtime-rs/target/release/companyos-execution-runtime";
    copyFileSync(join(ROOT, binary), join(old, `${binary}.new`));
    renameSync(join(old, `${binary}.new`), join(old, binary));
    if (lab.postgres) console.log(`      ${migrate(lab.env.DATABASE_URL).trim().split("\n").at(-1)}`);
    await lab.worker.start();
  });
  hold = false;
  app = await AppClient.connect(`http://127.0.0.1:${PORT}`);

  await check("people, agents, runs, patches and the audit log are as they were", async () => {
    const now = await seen();
    // New fields may have come; what was there has to be the same.
    assert.partialDeepStrictEqual(now, before);
  });
  await check("the stored credential opens", async () => assert.equal((await must("postCredentialTest", { id: credential.id })).ok, true));
  await check("the run that was interrupted by the update ends well", async () => {
    const end = await lab.waitFor(late, ended, 120);
    assert.equal(end.state, "COMPLETED", JSON.stringify(end));
  });
  await check("an old repository permits nothing new until somebody says so", async () => {
    const mine = (await must("getRepositories", {})).find((r: { id: string }) => r.id === lab.repositories.sums);
    for (const rule of ["agentTerminals", "installs", "installScripts"]) assert.equal(mine.rules?.[rule] ?? mine[rule], false, `${rule}: ${JSON.stringify(mine)}`);
  });
  await check("new work runs", async () => {
    assert.equal((await lab.waitFor(await run("Fix sum again."), ended)).state, "COMPLETED");
  });
  if (lab.postgres)
    await check("the updated schema is that of a new installation", async () => {
      const pg = lab.postgres!;
      const schema = (url: string) => pg.run("pg_dump", ["-s", "--no-owner", url]).replace(/^\\(un)?restrict .*$/gm, "");
      const fresh = pg.create("fresh", false);
      migrate(fresh);
      assert.equal(schema(lab.env.DATABASE_URL), schema(fresh));
      assert.match(migrate(fresh), /up to date/);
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
