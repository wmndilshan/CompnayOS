/** What only a real PostgreSQL server can show: several processes at once. The
 *  embedded database has one connection, so nothing ever competes there.
 *
 *    COMPANYOS_TEST_PG_BIN=/usr/lib/postgresql/16/bin node --experimental-strip-types scripts/verify-postgres.ts
 *
 *  The application itself is checked on PostgreSQL by the other two scripts when
 *  COMPANYOS_TEST_PG_BIN is set: verify-trust-boundary.ts, verify-agent-lifecycle.ts. */
import assert from "node:assert/strict";
import pg from "pg";
import { migrate, openPostgres } from "./test-postgres.ts";

const server = openPostgres();
let failed = 0;
async function check(name: string, run: () => Promise<string | void>) {
  try {
    const note = await run();
    console.log(`ok    ${name}${note ? ` (${note})` : ""}`);
  } catch (error) {
    failed++;
    console.log(`FAIL  ${name}\n      ${(error as Error).message.split("\n").slice(0, 8).join("\n      ")}`);
  }
}

try {
  const url = server.create("main");
  const pool = new pg.Pool({ connectionString: url, max: 40 });
  pool.on("error", () => undefined); // the server is stopped hard further down
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows;
  console.log(`      ${(await q("select version() as v"))[0].v.split(" on ")[0]}`);

  await check("all migrations apply to an empty database, and a second time change nothing", async () => {
    assert.match(migrate(url), /up to date/);
    return `${(await q("select count(*)::int as n from _migrations"))[0].n} files`;
  });
  await check("a migration that fails leaves nothing behind", async () => {
    const before = (await q("select count(*)::int as n from information_schema.tables"))[0].n;
    const client = await pool.connect();
    await assert.rejects(async () => {
      await client.query("begin");
      try {
        await client.query("create table half_done (id int); select 1/0;");
      } finally {
        await client.query("rollback");
      }
    });
    client.release();
    assert.equal((await q("select count(*)::int as n from information_schema.tables"))[0].n, before);
  });

  await q("insert into organizations (id, name, slug) values ('o', 'O', 'o')");
  const company = async (id: string, runs: number, limits: Record<string, number> = { modelCalls: 100, tokens: 1e6, costMicroUsd: 1000 }) => {
    await q("insert into companies (id, organization_id, name, slug) values ($1, 'o', $1, $1)", [id]);
    for (let i = 0; i < runs; i++) {
      await q("insert into agents (id, company_id, actor_id, name, role, tools) values ($1, $2, $1, $1, 'backend', '[]')", [`${id}_a${i}`, id]);
      await q("insert into agent_runs (id, agent_id, state) values ($1, $2, 'EXECUTING')", [`${id}_r${i}`, `${id}_a${i}`]);
      await q("insert into agent_sessions (run_id, company_id, mission_run_id, objective, started_by, limits, mission_limits) values ($1, $2, $3, 'x', 'p', '{}', $4)", [`${id}_r${i}`, id, `${id}_r0`, JSON.stringify(limits)]);
    }
  };

  await check("thirty claims at once never give a company more drivers than it may have", async () => {
    await company("busy", 12);
    await company("quiet", 1);
    for (let round = 0; round < 15; round++) {
      await q("update agent_sessions set lease_token = null, lease_until = null");
      const got = (await Promise.all(Array.from({ length: 30 }, (_, i) => q("select claim_agent_run($1, 3, 30) as run", [`t${i}`])))).map((r) => r[0].run).filter(Boolean);
      assert.equal(new Set(got).size, got.length, "a run was given to two drivers");
      assert.deepEqual([got.filter((r) => r.startsWith("busy")).length, got.filter((r) => r.startsWith("quiet")).length], [3, 1]);
    }
  });
  await check("an urgent run comes first, and a long wait makes up for it", async () => {
    await q("update agent_sessions set lease_token = null, lease_until = null, updated_at = now()");
    await q("update agent_sessions set priority = 1 where run_id = 'busy_r7'");
    const next = async () => (await q("select claim_agent_run('x', 9, 30) as run"))[0].run;
    assert.equal(await next(), "busy_r7");
    await q("update agent_sessions set lease_until = null, updated_at = now() where run_id = 'busy_r7'");
    await q("update agent_sessions set updated_at = now() - interval '70 seconds' where run_id = 'busy_r3'");
    assert.equal(await next(), "busy_r3");
  });
  await check("a lease ends by itself when its driver dies", async () => {
    await q("update agent_sessions set lease_token = 'dead', lease_until = now() + interval '1 second' where company_id = 'quiet'");
    const again = () => q("select claim_agent_run('new', 99, 30) as run from generate_series(1, 20)").then((rows) => rows.some((r) => r.run === "quiet_r0"));
    assert.equal(await again(), false);
    await new Promise((r) => setTimeout(r, 1_100));
    await q("update agent_sessions set lease_until = null where company_id = 'busy'");
    assert.equal(await again(), true);
  });
  await check("calls of one mission made at once never promise more than its budget", async () => {
    await company("money", 10, { modelCalls: 100, tokens: 1e9, costMicroUsd: 1000 });
    for (let round = 0; round < 15; round++) {
      await q("delete from model_holds");
      const held = await Promise.all(Array.from({ length: 10 }, (_, i) => q("select hold_model_budget($1, 300, 10, 60) as ok", [`money_r${i}`])));
      assert.equal(held.filter((r) => r[0].ok).length, 3);
    }
    // A run that was interrupted takes its own place again, not a second one.
    const [{ run_id: again }] = await q("select run_id from model_holds limit 1");
    assert.equal((await q("select hold_model_budget($1, 300, 10, 60) as ok", [again]))[0].ok, true);
    assert.equal((await q("select sum(cost_micro_usd)::int as s from model_holds"))[0].s, 900);
    await q("update model_holds set expires_at = now() - interval '1 second'");
    assert.equal((await q("select hold_model_budget('money_r9', 900, 10, 60) as ok"))[0].ok, true, "what a dead process held counts for ever");
  });
  await check("old work is forgotten as a whole mission, and its results, decisions and costs stay", async () => {
    await company("old", 3);
    await company("half", 2);
    for (const id of ["old_r0", "old_r1", "old_r2", "half_r0", "half_r1"]) {
      await q("insert into agent_session_messages (run_id, seq, role, content) values ($1, 1, 'user', 'x')", [id]);
      await q("insert into tool_executions (id, run_id, agent_id, tool_id, risk, input, result) values ($1, $1, 'a', 'file.read', 'low', '{\"path\":1}', 'text')", [id]);
      await q("insert into model_calls (id, run_id, mission_run_id, company_id, provider, model, outcome, input_tokens, cached_tokens, output_tokens, cost_micro_usd, duration_ms) values ($1, $1, $1, 'old', 'p', 'm', 'ok', 1, 0, 1, 7, 1)", [id]);
    }
    await q("update agent_runs set state = 'COMPLETED', updated_at = now() - interval '40 days' where id like 'old_r%' or id = 'half_r0'");
    assert.equal((await q("select forget_old_runs(41, 50) as n"))[0].n, 0);
    await assert.rejects(q("select forget_old_runs(0, 50)"), /at least 1/);
    assert.equal((await q("select forget_old_runs(30, 2) as n"))[0].n, 2, "in portions");
    assert.equal((await q("select forget_old_runs(30, 50) as n"))[0].n, 1);
    assert.equal((await q("select forget_old_runs(30, 50) as n"))[0].n, 0, "once");
    assert.deepEqual((await q("select run_id from agent_session_messages order by 1")).map((r) => r.run_id), ["half_r0", "half_r1"], "a mission that is not over keeps everything");
    assert.deepEqual(await q("select result, input from tool_executions where id = 'old_r0'"), [{ result: null, input: '{"path":1}' }]);
    assert.equal((await q("select sum(cost_micro_usd)::int as n from model_calls"))[0].n, 35);
  });
  await check("what was committed survives a server that is killed, what was not is gone", async () => {
    const open = await pool.connect();
    open.on("error", () => undefined);
    await open.query("begin");
    await open.query("update agent_sessions set objective = 'half done' where run_id = 'quiet_r0'");
    await q("update agent_sessions set objective = 'done' where run_id = 'busy_r0'");
    server.crash();
    open.release(true);
    server.start();
    await new Promise((r) => setTimeout(r, 200)); // the pool finds out which connections are gone
    const after = async () => q("select objective from agent_sessions where run_id in ('busy_r0', 'quiet_r0') order by run_id");
    const rows = await after();
    assert.deepEqual(rows.map((r) => r.objective), ["done", "x"]);
  });
  await pool.end();
} finally {
  server.close();
}
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
