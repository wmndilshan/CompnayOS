#!/usr/bin/env node
/** Backs up and restores what CompanyOS cannot make again: the database and,
 *  if EXECUTION_RUNTIME_STORE names it, the worker's record of what it ran.
 *
 *    node scripts/backup.mjs create  <new directory>
 *    node scripts/backup.mjs check   <backup>
 *    node scripts/backup.mjs restore <backup>     into an empty database
 *
 *  The database is the one the application uses: DATABASE_URL, backed up while it
 *  runs (needs pg_dump and pg_restore, looked for in COMPANYOS_PG_BIN and then in
 *  PATH), or the embedded one in COMPANYOS_DATA_DIR, with the application stopped.
 *
 *  Not in a backup, on purpose: the credential key, which would open everything
 *  else in it, and the git repositories, which have their own. It holds private
 *  data: keep it as safe as the database. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, copyFileSync, cpSync, createReadStream, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { backup as copySqlite, DatabaseSync } from "node:sqlite";

const fail = (why) => {
  throw new Error(why);
};
const env = (name) => process.env[name]?.trim() || null;
const url = env("DATABASE_URL");
const dataDir = env("COMPANYOS_DATA_DIR") && resolve(env("COMPANYOS_DATA_DIR"));
const store = env("EXECUTION_RUNTIME_STORE") && resolve(env("EXECUTION_RUNTIME_STORE"));

/** The password goes through the environment: arguments are visible to others. */
function pgTool(program, args) {
  const bin = env("COMPANYOS_PG_BIN");
  const at = new URL(url);
  const password = decodeURIComponent(at.password);
  at.password = "";
  try {
    execFileSync(bin ? join(bin, program) : program, [`--dbname=${at.href}`, ...args], { env: { ...process.env, ...(password ? { PGPASSWORD: password } : {}) }, stdio: ["ignore", "ignore", "pipe"] });
  } catch (error) {
    fail(error.code === "ENOENT" ? `${program} was not found. Install PostgreSQL's client programs or set COMPANYOS_PG_BIN.` : `${program}: ${String(error.stderr).trim().slice(0, 2_000)}`);
  }
}

/** PGlite has no lock of its own, and a copy of files in use is not a backup. */
function refuseWhileOpen(dir) {
  if (!existsSync("/proc/self/fd")) return console.warn("Make sure that the application is stopped. This system offers no way to check it.");
  for (const pid of readdirSync("/proc").filter((p) => /^\d+$/.test(p))) {
    let open = [];
    try {
      open = readdirSync(`/proc/${pid}/fd`).map((fd) => { try { return readlinkSync(`/proc/${pid}/fd/${fd}`); } catch { return ""; } });
    } catch {
      // Another user's process, or one that has just ended.
    }
    if (open.some((path) => path.startsWith(dir + sep))) fail(`Process ${pid} has the database in ${dir} open. Stop the application first.`);
  }
}

async function connect(dir = dataDir) {
  if (url) {
    const { default: pg } = await import("pg");
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    return { query: async (text, values) => (await client.query(text, values)).rows, close: () => client.end() };
  }
  const { PGlite } = await import("@electric-sql/pglite");
  const db = new PGlite({ dataDir: dir });
  await db.waitReady;
  return { query: async (text, values) => (await db.query(text, values)).rows, close: () => db.close() };
}

function files(dir, base = "") {
  return readdirSync(join(dir, base)).sort().flatMap((name) => {
    const path = join(base, name);
    const info = lstatSync(join(dir, path));
    if (info.isDirectory()) return files(dir, path);
    if (!info.isFile()) fail(`${path} is neither a file nor a directory.`);
    return [path];
  });
}
async function digest(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}
const flush = (path) => {
  const fd = openSync(path, "r");
  fsyncSync(fd);
  closeSync(fd);
};

/** What the restored database must hold again. */
async function contents(db) {
  const tables = (await db.query("select table_name as name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by 1")).map((r) => r.name);
  const rows = {};
  for (const name of tables) rows[name] = Number((await db.query(`select count(*) as n from "${name.replaceAll('"', '""')}"`))[0].n);
  return rows;
}

async function create(target) {
  if (!url && !dataDir) fail("Set DATABASE_URL or COMPANYOS_DATA_DIR. Without either, the database is in memory and there is nothing to back up.");
  const to = resolve(target);
  if (existsSync(to)) fail(`${to} exists. A backup goes into a new directory.`);
  if (!url && !existsSync(join(dataDir, "PG_VERSION"))) fail(`${dataDir} holds no database.`);
  const partial = `${to}.partial`;
  mkdirSync(dirname(to), { recursive: true });
  mkdirSync(partial, { mode: 0o700 }); // fails if an earlier one was interrupted
  try {
    if (url) pgTool("pg_dump", ["--format=custom", "--no-owner", "--no-privileges", `--file=${join(partial, "database.dump")}`]);
    else {
      refuseWhileOpen(dataDir);
      cpSync(dataDir, join(partial, "database"), { recursive: true, preserveTimestamps: true });
    }
    // Before the database, its records would miss calls that the database knows of;
    // after it, they know more, and a known call is never run again.
    if (store) {
      if (!existsSync(store)) fail(`EXECUTION_RUNTIME_STORE: ${store} does not exist.`);
      const source = new DatabaseSync(store, { readOnly: true });
      await copySqlite(source, join(partial, "worker-records.sqlite3"));
      source.close();
      sqliteIsSound(join(partial, "worker-records.sqlite3"));
    }
    const listed = [];
    for (const path of files(partial)) {
      flush(join(partial, path));
      listed.push({ path, sha256: await digest(join(partial, path)) });
    }
    const db = url ? await connect() : await connect(copyForReading(partial));
    const keys = (await db.query("select distinct key_id from credentials where key_id is not null")).map((r) => r.key_id);
    const migrations = (await db.query("select name from _migrations order by name")).map((r) => r.name);
    await db.close();
    writeFileSync(join(partial, "manifest.json"), JSON.stringify({ format: 1, createdAt: new Date().toISOString(), database: url ? "postgresql" : "embedded", files: listed, migrations, credentialKeys: keys }, null, 1), { mode: 0o600 });
    flush(join(partial, "manifest.json"));
    renameSync(partial, to);
    flush(dirname(to));
    console.log(`Backed up to ${to}: ${listed.length} files.${store ? "" : " The worker's records are not in it, because EXECUTION_RUNTIME_STORE is not set."}`);
    if (keys.length) console.log(`Its stored credentials open only with the credential key ${keys.join(", ")}, which is not in it. Keep that key somewhere else.`);
  } finally {
    rmSync(partial, { recursive: true, force: true });
    rmSync(`${partial}-read`, { recursive: true, force: true });
  }
}
/** Opening a database writes to it, so never the copy that is kept. */
function copyForReading(partial) {
  cpSync(join(partial, "database"), `${partial}-read`, { recursive: true });
  return `${partial}-read`;
}
function sqliteIsSound(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  const answer = Object.values(db.prepare("pragma integrity_check").get())[0];
  db.close();
  if (answer !== "ok") fail(`The worker's records are damaged: ${answer}`);
}

async function check(source) {
  const from = resolve(source);
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(from, "manifest.json"), "utf8"));
  } catch {
    fail(`${from} is not a complete backup.`);
  }
  if (manifest.format !== 1) fail(`This backup has the unknown format ${manifest.format}.`);
  const there = files(from).filter((path) => path !== "manifest.json");
  if (there.join("\n") !== manifest.files.map((f) => f.path).join("\n")) fail("Files were added to the backup or are missing from it.");
  for (const f of manifest.files) if ((await digest(join(from, f.path))) !== f.sha256) fail(`${f.path} is damaged.`);
  return { from, manifest };
}

async function restore(source) {
  const { from, manifest } = await check(source);
  const known = new Set(readdirSync(new URL("../migrations/", import.meta.url)));
  const newer = manifest.migrations.filter((m) => !known.has(m));
  if (newer.length) fail(`The backup is from a newer version of CompanyOS (${newer.join(", ")}). Install that version first.`);
  if (manifest.database === "postgresql") {
    if (!url) fail("This backup is of a PostgreSQL database. Set DATABASE_URL to an empty one.");
    const db = await connect();
    const tables = Object.keys(await contents(db));
    await db.close();
    if (tables.length) fail(`The database in DATABASE_URL is not empty (${tables.length} tables). Nothing was changed. Restore into a new one.`);
    pgTool("pg_restore", ["--exit-on-error", "--single-transaction", "--no-owner", "--no-privileges", join(from, "database.dump")]);
  } else {
    if (url || !dataDir) fail("This backup is of an embedded database. Set COMPANYOS_DATA_DIR to a new directory, and leave DATABASE_URL unset.");
    if (existsSync(dataDir) && readdirSync(dataDir).length) fail(`${dataDir} is not empty. Nothing was changed. Restore into a new directory.`);
    const partial = `${dataDir}.partial`;
    rmSync(partial, { recursive: true, force: true });
    cpSync(join(from, "database"), partial, { recursive: true });
    if (existsSync(dataDir)) rmSync(dataDir, { recursive: true });
    renameSync(partial, dataDir);
  }
  if (store && manifest.files.some((f) => f.path === "worker-records.sqlite3")) {
    // The worker's own records, if they survived, know of everything since the backup.
    if (existsSync(store)) console.log(`${store} exists and was left as it is.`);
    else copyFileSync(join(from, "worker-records.sqlite3"), store, constants.COPYFILE_EXCL);
  }

  // What happened after the backup is not in it. A run that went on from here
  // by itself could do that again, so a person looks at each one first.
  const db = await connect();
  try {
    await db.query("begin");
    const why = `Restored from the backup of ${manifest.createdAt}. What this run did later is not on record. Look at its changes, and resume it if it should go on. Runs of its team need the same.`;
    const held = await db.query("update agent_runs set state = 'BLOCKED', blocked_reason = 'NEEDS_HUMAN', blocked_detail = $1, updated_at = now() where state in ('CREATED', 'QUEUED', 'PREPARING', 'RESOLVING_CONTEXT', 'PLANNING', 'EXECUTING', 'VALIDATING') returning id", [why]);
    await db.query("update agent_sessions set lease_token = null, lease_until = null where lease_token is not null");
    if ((await db.query("select to_regclass('model_holds') as t"))[0].t) await db.query("delete from model_holds");
    // Someone who was shut out after the backup must not come back with it.
    await db.query('delete from "session"');
    await db.query("insert into audit_events (id, actor_name, action, resource_type, summary) values ($1, 'operator', 'backup.restored', 'instance', $2)", [`audit_${createHash("sha256").update(String(Math.random())).digest("hex").slice(0, 16)}`, `Restored from the backup of ${manifest.createdAt}. ${held.length} unfinished runs wait for a person.`]);
    await db.query("commit");
    const rows = await contents(db);
    console.log(`Restored the backup of ${manifest.createdAt}: ${Object.keys(rows).length} tables, ${Object.values(rows).reduce((a, b) => a + b, 0)} rows. ${held.length} unfinished runs wait for a person. Everyone has to sign in again.`);
    if (manifest.credentialKeys.length) console.log(`Stored credentials need the credential key ${manifest.credentialKeys.join(", ")}.`);
  } finally {
    await db.close();
  }
}

const [command, path] = process.argv.slice(2);
try {
  if (!path || !["create", "check", "restore"].includes(command)) fail("Usage: node scripts/backup.mjs create|check|restore <directory>");
  if (command === "create") await create(path);
  if (command === "restore") await restore(path);
  if (command === "check") console.log(`Whole: the backup of ${(await check(path)).manifest.createdAt}.`);
} catch (error) {
  console.error(`Failed: ${error.message}`);
  process.exitCode = 1;
}
