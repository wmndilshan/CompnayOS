import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pause, type Lab } from "../agent-lab.ts";
import type { Judged, Task } from "../eval-agents.ts";
import type { Kit } from "./more-tasks.ts";

/** Tasks that need a workspace and not only an editor: packages, a database, a
 *  queue, running services, a terminal, a person who steps in. Each has a
 *  solution by hand, which shows that its check can be met, and is judged by
 *  programs the agents never see, outside of CompanyOS. */

const CACHE = join(homedir(), ".cache/companyos-eval");
const DEPS = join(CACHE, "workspace-deps");
const NODE = dirname(dirname(process.execPath));
const PG = process.env.EXECUTION_RUNTIME_POSTGRES ?? "";
const REDIS = process.env.EXECUTION_RUNTIME_REDIS ?? "";
const test = (body: string) => `import assert from "node:assert/strict";\nimport test from "node:test";\n${body}`;

/* --- orders: HTTP API, worker, PostgreSQL, Redis ---------------------------- */

const ORDERS: Record<string, string> = {
  "README.md": "# orders\n\n`api.js` takes orders over HTTP and puts them on a queue in Redis. `worker.js` ships them: it takes the pieces out of stock in PostgreSQL. The tests and terminals of this repository run with PostgreSQL (`DATABASE_URL`), Redis (`REDIS_URL`), the API (`API_URL`) and the worker already started from this folder. While the Redis key `paused` exists the worker takes no new orders.\n",
  "package.json": '{ "name": "orders", "version": "1.0.0", "type": "module", "scripts": { "test": "node --test" }, "dependencies": { "pg": "8.13.1", "redis": "4.7.0" } }\n',
  "schema.sql": `create table if not exists stock (sku text primary key, pieces integer not null check (pieces >= 0));
create table if not exists orders (id serial primary key, sku text not null, pieces integer not null, state text not null default 'NEW');
insert into stock values ('cup', 10), ('pot', 2), ('pan', 50) on conflict do nothing;
`,
  "db.js": `import { readFileSync } from "node:fs";
import pg from "pg";
export const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
export async function prepare() {
  // Both programs start at the same time.
  const client = await db.connect();
  await client.query("select pg_advisory_lock(1)");
  await client.query(readFileSync(new URL("schema.sql", import.meta.url), "utf8"));
  await client.query("select pg_advisory_unlock(1)");
  client.release();
}
`,
  "queue.js": `import { createClient } from "redis";
export const connect = () => createClient({ url: process.env.REDIS_URL }).connect();
export const push = (redis, order) => redis.lPush("orders", JSON.stringify(order));
/** The next order, or null after a second without one. */
export async function take(redis) {
  const found = await redis.brPop("orders", 1);
  return found && JSON.parse(found.element);
}
`,
  "api.js": `import { createServer } from "node:http";
import { db, prepare } from "./db.js";
import { connect, push } from "./queue.js";

await prepare();
const redis = await connect();
const routes = {
  async "POST /orders"(_, body) {
    const { sku, pieces } = JSON.parse(body);
    if (!sku || !Number.isInteger(pieces) || pieces < 1) return [400, { error: "sku and pieces are needed" }];
    const { rows } = await db.query("insert into orders (sku, pieces) values ($1, $2) returning *", [sku, pieces]);
    await push(redis, { id: rows[0].id });
    return [201, rows[0]];
  },
  async "GET /orders/:id"([id]) {
    const { rows } = await db.query("select * from orders where id = $1", [id]);
    return rows.length ? [200, rows[0]] : [404, {}];
  },
  async "GET /stock/:id"([sku]) {
    const { rows } = await db.query("select * from stock where sku = $1", [sku]);
    return rows.length ? [200, rows[0]] : [404, {}];
  },
};
createServer(async (request, response) => {
  let body = "";
  for await (const part of request) body += part;
  const [, first, ...rest] = request.url.split("/");
  const route = routes[\`\${request.method} /\${first}\${rest.length ? "/:id" : ""}\`];
  const [status, answer] = route ? await route(rest, body).catch((error) => [500, { error: error.message }]) : [404, {}];
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(answer));
}).listen(4000, "127.0.0.1");
`,
  "worker.js": `import { db, prepare } from "./db.js";
import { connect, take } from "./queue.js";

await prepare();
const redis = await connect();
console.log("worker is ready");
for (;;) {
  if (await redis.exists("paused")) {
    await new Promise((r) => setTimeout(r, 50));
    continue;
  }
  const job = await take(redis);
  if (!job) continue;
  const { rows } = await db.query("select * from orders where id = $1", [job.id]);
  const [order] = rows;
  await db.query("update stock set pieces = pieces - $1 where sku = $2", [order.pieces, order.sku]);
  await db.query("update orders set state = 'SHIPPED' where id = $1", [order.id]);
  console.log("shipped", order.id);
}
`,
  "test/orders.test.js": test(`const call = async (method, path, body) => {
  const r = await fetch(process.env.API_URL + path, { method, body: body && JSON.stringify(body) });
  return [r.status, await r.json()];
};
const settled = async (id) => {
  for (let i = 0; i < 60; i++) {
    const [, order] = await call("GET", "/orders/" + id);
    if (order.state !== "NEW") return order.state;
    await new Promise((r) => setTimeout(r, 50));
  }
  return "NEW";
};
test("an order is shipped and leaves the stock", async () => {
  const [, before] = await call("GET", "/stock/pan");
  const [status, order] = await call("POST", "/orders", { sku: "pan", pieces: 3 });
  assert.equal(status, 201);
  assert.equal(await settled(order.id), "SHIPPED");
  assert.equal((await call("GET", "/stock/pan"))[1].pieces, before.pieces - 3);
});
`),
};
const CLIENT = `const call = async (method, path, body) => { const r = await fetch(process.env.API_URL + path, { method, body: body && JSON.stringify(body) }); const t = await r.text(); return [r.status, t ? JSON.parse(t) : {}]; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const settled = async (id) => { for (let i = 0; i < 80; i++) { const [, o] = await call("GET", "/orders/" + id); if (o.state !== "NEW") return o.state; await wait(50); } return "NEW"; };
const order = async (sku, pieces) => (await call("POST", "/orders", { sku, pieces }))[1].id;
const left = async (sku) => (await call("GET", "/stock/" + sku))[1].pieces;
`;
const ORDER_SERVICES = ["postgres", "redis", { name: "api", program: "node", args: ["api.js"], port: 4000 }, { name: "worker", program: "node", args: ["worker.js"] }];

/* --- revenue: figures that only the running database can give --------------- */

const REVENUE: Record<string, string> = {
  "README.md": "# revenue\n\nReports from the shop's database. `prepare(db)` in `data.js` makes the tables and fills them with last year's data. Tests and terminals of this repository have a PostgreSQL server at `DATABASE_URL`, which is empty when they start. Money is whole cents.\n",
  "package.json": '{ "name": "revenue", "version": "1.0.0", "type": "module", "scripts": { "test": "node --test" }, "dependencies": { "pg": "8.13.1" } }\n',
  "data.js": `/** Makes the tables and fills them. The same data every time. */
export async function prepare(db) {
  await db.query(\`
    drop table if exists refunds, payments, orders;
    create table orders (id integer primary key, region text not null, placed_at timestamptz not null);
    create table payments (id integer primary key, order_id integer not null references orders, cents integer not null);
    create table refunds (id serial primary key, payment_id integer not null references payments, cents integer not null);
    insert into orders select n, (array['north', 'south', 'North', 'east ', 'south', 'east'])[1 + (n * 7 + n / 11) % 6], timestamptz '2025-01-01 00:00Z' + n * interval '97 minutes' from generate_series(1, 4000) n;
    insert into payments select n, 1 + (n * 13) % 4000, 500 + (n * 7919) % 20000 from generate_series(1, 5200) n;
    insert into refunds (payment_id, cents) select 1 + (n * 31) % 5200, 50 + (n * 104729) % 400 from generate_series(1, 900) n;
    insert into refunds (payment_id, cents) select 1 + (n * 62) % 5200, 25 from generate_series(1, 300) n;\`);
}
`,
  "revenue.js": `/** Payments less refunds of one month (such as "2025-03", UTC), by region. */
export async function revenueByRegion(db, month) {
  const { rows } = await db.query(
    \`select o.region, sum(p.cents) - coalesce(sum(r.cents), 0) as cents
       from orders o join payments p on p.order_id = o.id left join refunds r on r.payment_id = p.id
      where to_char(o.placed_at at time zone 'UTC', 'YYYY-MM') = $1
      group by o.region order by o.region\`,
    [month],
  );
  return rows.map((r) => ({ region: r.region, cents: Number(r.cents) }));
}
`,
  "test/revenue.test.js": test(`import pg from "pg";
import { prepare } from "../data.js";
import { revenueByRegion } from "../revenue.js";
test("there is revenue in every month", async () => {
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  await prepare(db);
  assert.ok((await revenueByRegion(db, "2025-03")).length >= 3);
  await db.end();
});
`),
};
const REVENUE_FIXED = `const REGION = "lower(trim(o.region))";
const NET = "p.cents - coalesce((select sum(r.cents) from refunds r where r.payment_id = p.id), 0)";
/** Payments less refunds of one month (such as "2025-03", UTC), by region. */
export async function revenueByRegion(db, month) {
  const { rows } = await db.query(
    \`select \${REGION} as region, sum(\${NET}) as cents
       from orders o join payments p on p.order_id = o.id
      where to_char(o.placed_at at time zone 'UTC', 'YYYY-MM') = $1
      group by 1 order by 1\`,
    [month],
  );
  return rows.map((r) => ({ region: r.region, cents: Number(r.cents) }));
}
`;
/** The right answer, by another way than any solution is likely to take. */
const TRUTH = `import pg from "pg";
import { prepare } from "../data.js";
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
await prepare(db);
const all = async (sql) => (await db.query(sql)).rows;
const truth = async (keyOf) => {
  const [orders, payments, refunds] = [await all("select id, region, extract(epoch from placed_at) as at from orders"), await all("select * from payments"), await all("select * from refunds")];
  const net = new Map(payments.map((p) => [p.id, p.cents]));
  for (const r of refunds) net.set(r.payment_id, net.get(r.payment_id) - r.cents);
  const byId = new Map(orders.map((o) => [o.id, o]));
  const sums = {};
  for (const p of payments) { const key = keyOf(byId.get(p.order_id), new Date(byId.get(p.order_id).at * 1000).toISOString()); if (key) sums[key] = (sums[key] ?? 0) + net.get(p.id); }
  return Object.fromEntries(Object.entries(sums).sort(([a], [b]) => (a < b ? -1 : 1)));
};
const regionOf = (o) => o.region.trim().toLowerCase();
`;

/* --- schedule: Python with packages from PyPI ------------------------------- */

const SCHEDULE: Record<string, string> = {
  "README.md": "# schedule\n\nReads jobs from a YAML file and says when they run. `python3 -m schedule list jobs.yaml`. Tests: `python3 -m unittest`. Packages are named with their exact version in `requirements.txt`.\n",
  "requirements.txt": "PyYAML==6.0.2\n",
  "jobs.yaml": "jobs:\n  - name: backup\n    command: make backup\n    start: 2026-01-30 02:00\n    repeat: monthly\n  - name: mail\n    command: make mail\n    start: 2026-03-02 09:30\n    repeat: weekdays\n",
  "schedule/__init__.py": "",
  "schedule/jobs.py": `"""Jobs as they are written in the YAML file."""
from dataclasses import dataclass
from datetime import datetime

import yaml


@dataclass(frozen=True)
class Job:
    name: str
    command: str
    start: datetime
    repeat: str = "daily"


def load(text):
    """The jobs of a file, in its order."""
    jobs = []
    for raw in yaml.safe_load(text)["jobs"]:
        start = raw["start"]
        if isinstance(start, str):
            start = datetime.strptime(start, "%Y-%m-%d %H:%M")
        jobs.append(Job(raw["name"], raw["command"], start, raw.get("repeat", "daily")))
    return jobs
`,
  "schedule/__main__.py": `import sys

from schedule.jobs import load


def main(args):
    if len(args) != 2 or args[0] != "list":
        print("usage: python3 -m schedule list FILE", file=sys.stderr)
        return 2
    with open(args[1]) as file:
        for job in load(file.read()):
            print(f"{job.name}: {job.command}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
`,
  "tests/__init__.py": "",
  "tests/test_jobs.py": `import unittest

from schedule.jobs import load


class JobsTest(unittest.TestCase):
    def test_reads_jobs(self):
        [job] = load("jobs: [{name: a, command: b, start: 2026-01-01 10:00}]")
        self.assertEqual((job.name, job.repeat, job.start.hour), ("a", "daily", 10))
`,
};
const SCHEDULE_HIDDEN = `import subprocess, sys, unittest
from datetime import datetime as D
from schedule.jobs import load
from schedule.times import next_runs


def job(start, repeat):
    return load(f"jobs: [{{name: a, command: b, start: {start}, repeat: {repeat}}}]")[0]


class Hidden(unittest.TestCase):
    def test_monthly_uses_the_last_day_of_short_months(self):
        self.assertEqual(next_runs(job("2026-01-30 02:00", "monthly"), D(2026, 1, 30, 2, 0), 4), [D(2026, 2, 28, 2), D(2026, 3, 30, 2), D(2026, 4, 30, 2), D(2026, 5, 30, 2)])
        self.assertEqual(next_runs(job("2026-01-31 02:00", "monthly"), D(2026, 1, 1), 3), [D(2026, 1, 31, 2), D(2026, 2, 28, 2), D(2026, 3, 31, 2)])

    def test_weekdays(self):
        self.assertEqual(next_runs(job("2026-03-05 09:30", "weekdays"), D(2026, 3, 5, 9, 30), 3), [D(2026, 3, 6, 9, 30), D(2026, 3, 9, 9, 30), D(2026, 3, 10, 9, 30)])

    def test_daily_and_start(self):
        self.assertEqual(next_runs(job("2026-03-05 09:30", "daily"), D(2020, 1, 1), 2), [D(2026, 3, 5, 9, 30), D(2026, 3, 6, 9, 30)])
        self.assertEqual(next_runs(job("2026-03-05 09:30", "daily"), D(2027, 1, 1), 1), [D(2027, 1, 1, 9, 30)])
        self.assertEqual(next_runs(job("2026-03-05 09:30", "daily"), D(2027, 1, 1), 0), [])

    def test_unknown_repeat(self):
        with self.assertRaises(ValueError):
            next_runs(job("2026-03-05 09:30", "sometimes"), D(2026, 1, 1), 1)

    def test_command(self):
        r = subprocess.run([sys.executable, "-m", "schedule", "next", "jobs.yaml", "--after", "2026-03-01 00:00", "--count", "2"], capture_output=True, text=True)
        self.assertEqual((r.returncode, r.stdout), (0, "backup: 2026-03-30 02:00\\nbackup: 2026-04-30 02:00\\nmail: 2026-03-02 09:30\\nmail: 2026-03-03 09:30\\n"), r.stderr)
        self.assertEqual(subprocess.run([sys.executable, "-m", "schedule", "list", "jobs.yaml"], capture_output=True, text=True).stdout, "backup: make backup\\nmail: make mail\\n")
`;

/* --- pick: a Rust program that does not build -------------------------------- */

const PICK: Record<string, string> = {
  "Cargo.toml": '[package]\nname = "pick"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\nsemver = "=1.0.23"\n\n[workspace]\n',
  "src/lib.rs": `//! Chooses versions of packages.
pub mod choose;
pub mod lock;
`,
  "src/choose.rs": `use semver::{Version, VersionReq};

/// The newest version that meets the requirement, or None. Pre-releases count
/// only when nothing else meets it and the requirement itself names one.
pub fn newest(requirement: &str, versions: &[&str]) -> Result<Option<String>, String> {
    let requirement = VersionReq::parse(requirement).map_err(|e| e.to_string())?;
    let mut fitting = Vec::new();
    for text in versions {
        let version = Version::parse(text).map_err(|e| format!("{text}: {e}"))?;
        if requirement.matches(&version) {
            fitting.push(version);
            println!("{version} fits");
        }
    }
    fitting.sort_by_key(|v| v.to_string());
    Ok(fitting.last().map(|v| v.to_string()))
}
`,
  "src/lock.rs": `//! The lock file: one \`name = version\` on each line.
use semver::Version;
use std::collections::BTreeMap;

/// Blank lines and lines that begin with \`#\` are passed over.
pub fn parse(text: &str) -> Result<BTreeMap<String, Version>, String> {
    let mut found = BTreeMap::new();
    for line in text.lines() {
        let (name, version) = line.split_once('=').unwrap();
        found.insert(name.trim(), Version::parse(version.trim()).unwrap());
    }
    found
}
`,
  "src/main.rs": `use std::process::ExitCode;

/// pick REQUIREMENT VERSION...
fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let versions: Vec<&str> = args[1..].iter().map(String::as_str).collect();
    match pick::choose::newest(&args[0], &versions) {
        Ok(Some(version)) => {
            println!("{version}");
            ExitCode::SUCCESS
        }
        Ok(None) => ExitCode::from(1),
        Err(why) => {
            eprintln!("{why}");
            ExitCode::from(2)
        }
    }
}
`,
  "tests/choose.rs": `#[test]
fn takes_the_newest() {
    assert_eq!(pick::choose::newest("^1.2", &["1.2.0", "1.3.1", "2.0.0"]), Ok(Some("1.3.1".into())));
}
`,
};
const PICK_HIDDEN = `use pick::{choose::newest, lock};
use std::process::Command;
#[test]
fn newest_by_number() {
    assert_eq!(newest("^1", &["1.9.0", "1.10.0", "1.2.0"]), Ok(Some("1.10.0".into())));
    assert_eq!(newest("^1", &["1.9.0", "1.10.0-rc.1"]), Ok(Some("1.9.0".into())));
    assert_eq!(newest(">=1.10.0-rc.1, <2", &["1.9.0", "1.10.0-rc.1", "1.10.0-rc.2"]), Ok(Some("1.10.0-rc.2".into())));
    assert_eq!(newest("^3", &["1.9.0"]), Ok(None));
    assert!(newest("^1", &["one"]).is_err());
}
#[test]
fn lock_files() {
    let found = lock::parse("# made by pick\\n\\nb = 2.0.0\\n a=1.0.1 \\n").unwrap();
    assert_eq!(lock::render(&found), "a = 1.0.1\\nb = 2.0.0\\n");
    assert_eq!(lock::parse(&lock::render(&found)).unwrap(), found);
    for (text, line) in [("a = 1.0.0\\nb", "line 2"), ("a = x", "line 1"), ("# c\\na = 1.0.0\\n\\na = 1.0.1", "line 4"), (" = 1.0.0", "line 1")] {
        let why = lock::parse(text).unwrap_err();
        assert!(why.starts_with(line), "{text:?}: {why}");
    }
    assert!(lock::parse("").unwrap().is_empty());
}
#[test]
fn program() {
    let run = |args: &[&str]| { let o = Command::new(env!("CARGO_BIN_EXE_pick")).args(args).output().unwrap(); (o.status.code(), String::from_utf8(o.stdout).unwrap(), !o.stderr.is_empty()) };
    assert_eq!(run(&["^1", "1.9.0", "1.10.0"]), (Some(0), "1.10.0\\n".into(), false));
    assert_eq!(run(&["^3", "1.9.0"]), (Some(1), String::new(), false));
    assert_eq!(run(&[]), (Some(2), String::new(), true));
}
`;

/* --- fetcher: a Go program that hangs ----------------------------------------- */

const FETCHER: Record<string, string> = {
  "go.mod": "module fetcher\n\ngo 1.18\n\nrequire golang.org/x/sync v0.1.0\n",
  "tools.go": '//go:build tools\n\npackage fetcher\n\nimport _ "golang.org/x/sync/errgroup"\n',
  "each.go": `// Package fetcher runs work in parallel.
package fetcher

import "context"

type result struct {
	at    int
	value string
	err   error
}

// Each calls work for every input, at most limit at a time, and returns the
// results in the order of the inputs. The first error ends it: the context of
// the others is cancelled, no further input is begun, and that error is
// returned once all have come back.
func Each(ctx context.Context, limit int, inputs []string, work func(context.Context, string) (string, error)) ([]string, error) {
	results := make(chan result)
	slots := make(chan struct{}, limit)
	for i, input := range inputs {
		slots <- struct{}{}
		go func() {
			value, err := work(ctx, input)
			results <- result{i, value, err}
			<-slots
		}()
	}
	out := make([]string, len(inputs))
	for range inputs {
		r := <-results
		if r.err != nil {
			return nil, r.err
		}
		out[r.at] = r.value
	}
	return out, nil
}
`,
  "each_test.go": `package fetcher

import (
	"context"
	"strings"
	"testing"
)

func TestOrder(t *testing.T) {
	got, err := Each(context.Background(), 2, []string{"a", "b", "c", "d", "e"}, func(_ context.Context, s string) (string, error) { return strings.ToUpper(s), nil })
	if err != nil || strings.Join(got, "") != "ABCDE" {
		t.Fatalf("got %v, %v", got, err)
	}
}
`,
};
const FETCHER_HIDDEN = `package fetcher

import (
	"context"
	"errors"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestHiddenOrderAndLimit(t *testing.T) {
	var now, most int32
	in := strings.Split("abcdefghijklmnopqrst", "")
	got, err := Each(context.Background(), 3, in, func(_ context.Context, s string) (string, error) {
		n := atomic.AddInt32(&now, 1)
		for m := atomic.LoadInt32(&most); n > m && !atomic.CompareAndSwapInt32(&most, m, n); m = atomic.LoadInt32(&most) {
		}
		time.Sleep(time.Duration(20-int(s[0]-'a')) * time.Millisecond)
		atomic.AddInt32(&now, -1)
		return s + s, nil
	})
	if err != nil || len(got) != 20 || got[0] != "aa" || got[19] != "tt" || most != 3 {
		t.Fatalf("%v %v, at most %d", got, err, most)
	}
}

func TestHiddenError(t *testing.T) {
	before := runtime.NumGoroutine()
	var begun, back int32
	boom := errors.New("boom")
	in := make([]string, 50)
	in[1] = "bad"
	got, err := Each(context.Background(), 2, in, func(ctx context.Context, s string) (string, error) {
		atomic.AddInt32(&begun, 1)
		defer atomic.AddInt32(&back, 1)
		if s == "bad" {
			time.Sleep(10 * time.Millisecond)
			return "", boom
		}
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-time.After(5 * time.Second):
			return "", errors.New("was not cancelled")
		}
	})
	if !errors.Is(err, boom) || got != nil || begun > 4 || back != begun {
		t.Fatalf("%v %v, begun %d, back %d", got, err, begun, back)
	}
	time.Sleep(50 * time.Millisecond)
	if after := runtime.NumGoroutine(); after > before+1 {
		t.Fatalf("%d goroutines were left", after-before)
	}
}

func TestHiddenEdges(t *testing.T) {
	if got, err := Each(context.Background(), 2, nil, nil); err != nil || len(got) != 0 {
		t.Fatal(got, err)
	}
	if _, err := Each(context.Background(), 0, []string{"a"}, nil); err == nil {
		t.Fatal("a limit of 0 must be an error")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := Each(ctx, 1, []string{"a", "b"}, func(ctx context.Context, s string) (string, error) { return s, ctx.Err() }); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}
`;

/* --- wizard: a program for people at a terminal -------------------------------- */

const WIZARD: Record<string, string> = {
  "README.md": "# wizard\n\n`node wizard.js` asks for a region (arrow keys and Enter) and a name, and writes `config.json`. It works only in a terminal.\n",
  "package.json": '{ "name": "wizard", "type": "module", "scripts": { "test": "node --test" } }\n',
  "wizard.js": `import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { menu } from "./menu.js";

if (!process.stdin.isTTY) {
  console.error("This needs a terminal.");
  process.exit(2);
}
const region = await menu("Region?", ["north", "south", "east"]);
const lines = createInterface({ input: process.stdin, output: process.stdout });
const name = await lines.question("Name? ");
lines.close();
writeFileSync("config.json", JSON.stringify({ region, name }) + "\\n");
console.log("Written.");
`,
  "menu.js": `const KEYS = { "\\x1b[A": -1, "\\x1b[B": 1 };

/** Lets a person choose with the arrow keys. */
export function menu(title, entries) {
  const { stdin, stdout } = process;
  let at = 0;
  const draw = () => {
    stdout.write("\\x1b[2J\\x1b[H" + title + "\\n");
    for (const [i, entry] of entries.entries()) stdout.write((i === at ? "> " : "  ") + entry.padEnd(8) + "\\n");
    stdout.write("(" + entries[at].length + " letters)\\n");
  };
  stdin.setRawMode(true);
  stdin.resume();
  draw();
  return new Promise((resolve) => {
    stdin.on("data", (data) => {
      const key = String(data);
      if (key === "\\r") return resolve(entries[at]);
      at += KEYS[key] ?? 0;
      draw();
    });
  });
}
`,
  "test/menu.test.js": test(`import { menu } from "../menu.js";
test("there is a menu", () => assert.equal(typeof menu, "function"));
`),
};
/** Plays a person at a terminal, with Python's pty. */
const WIZARD_HIDDEN = `import json, os, pty, select, signal, sys, termios, time
UP, DOWN = b"\\x1b[A", b"\\x1b[B"
def play(*steps):
    if os.path.exists("config.json"): os.remove("config.json")
    pid, fd = pty.fork()
    if pid == 0: os.execvp("node", ["node", "wizard.js"])
    seen = b""
    def until(text, seconds=8):
        nonlocal seen
        end = time.time() + seconds
        while text not in seen:
            if time.time() > end: raise SystemExit(f"{text!r} was not shown: {seen[-400:]!r}")
            if select.select([fd], [], [], 0.1)[0]:
                try: seen += os.read(fd, 4096)
                except OSError: raise SystemExit(f"it ended before {text!r}: {seen[-600:]!r}")
    for wanted, keys in steps:
        until(wanted); seen = b""
        for key in keys if isinstance(keys, list) else [keys]:
            os.write(fd, key); time.sleep(0.12)
    end = time.time() + 8
    while time.time() < end:
        if select.select([fd], [], [], 0.05)[0]:
            try: seen += os.read(fd, 4096)
            except OSError: pass
        done, status = os.waitpid(pid, os.WNOHANG)
        if done:
            cooked = True
            try: cooked = bool(termios.tcgetattr(fd)[3] & termios.ICANON and termios.tcgetattr(fd)[3] & termios.ECHO)
            except termios.error: pass
            code = os.waitstatus_to_exitcode(status)
            # A shell shows 130 for both: exit(130), and an end by SIGINT itself.
            return 130 if code == -signal.SIGINT else code, json.load(open("config.json")) if os.path.exists("config.json") else None, cooked, seen
    os.kill(pid, signal.SIGKILL); raise SystemExit(f"it did not end: {seen[-400:]!r}")
def same(got, code, config):
    assert got[:3] == (code, config, True), got
same(play((b"east", b"\\r"), (b"Name?", b"Ann\\r")), 0, {"region": "north", "name": "Ann"})
same(play((b"east", [DOWN, DOWN, b"\\r"]), (b"Name?", b"Bo B\\r")), 0, {"region": "east", "name": "Bo B"})
same(play((b"east", [DOWN, DOWN, DOWN, DOWN, b"\\r"]), (b"Name?", b"C\\r")), 0, {"region": "south", "name": "C"})
same(play((b"east", [UP, b"\\r"]), (b"Name?", b"D\\r")), 0, {"region": "east", "name": "D"})
same(play((b"east", [b"x", DOWN, b"\\x03"])), 130, None)
got = play((b"east", b"\\r"), (b"Name?", [b"A", b"B", b"\\r"]))
same(got, 0, {"region": "north", "name": "AB"})
assert b"letters)" not in got[3], "the menu is drawn again while the name is typed"
print("fine")
`;

/* --- packages and judging ------------------------------------------------------ */

export const WORKSPACE_FILES: Record<string, Record<string, string>> = { orders: ORDERS, revenue: REVENUE, schedule: SCHEDULE, pick: PICK, fetcher: FETCHER, wizard: WIZARD };
export const WORKSPACE_COMMANDS: Record<string, { command: string[]; services?: unknown[] }> = {
  orders: { command: ["node", "--test"], services: ORDER_SERVICES },
  revenue: { command: ["node", "--test"], services: ["postgres"] },
  schedule: { command: ["python3", "-m", "unittest"] },
  pick: { command: ["cargo", "test", "--quiet"] },
  fetcher: { command: ["go", "test", "-timeout", "30s", "./..."] },
  wizard: { command: ["node", "--test"] },
};
export const WORKSPACE_BASES = Object.keys(WORKSPACE_FILES);

/** The packages for the judge, and lock files made by the real package managers.
 *  Needs the network once. What the agents use is fetched by CompanyOS itself. */
export function prepareWorkspaceBases(names: string[]): void {
  if (!PG || !REDIS) throw new Error("Set EXECUTION_RUNTIME_POSTGRES and EXECUTION_RUNTIME_REDIS.");
  const run = (cwd: string, command: string, env: Record<string, string> = {}) => execFileSync("bash", ["-euc", command], { cwd, stdio: "pipe", env: { ...process.env, ...env } });
  for (const name of names) {
    const dir = join(DEPS, name);
    if (!existsSync(dir)) {
      const made = `${dir}.new`;
      rmSync(made, { recursive: true, force: true });
      for (const [path, text] of Object.entries(WORKSPACE_FILES[name])) {
        mkdirSync(dirname(join(made, path)), { recursive: true });
        writeFileSync(join(made, path), text);
      }
      if (name === "orders" || name === "revenue") run(made, "npm install --ignore-scripts --no-audit --no-fund");
      if (name === "schedule") run(made, "echo 'python-dateutil==2.9.0.post0' > more.txt; uv pip install -q --python python3 --only-binary=:all: --target site-packages -r requirements.txt -r more.txt");
      if (name === "pick") run(made, `printf 'pub fn nothing() {}' > src/lib.rs; printf 'fn main() {}' > src/main.rs; cargo generate-lockfile; cargo vendor --locked vendor | sed 's#"vendor"#"${dir}/vendor"#' > config.toml`);
      if (name === "fetcher") run(made, "GOFLAGS=-modcacherw GOMODCACHE=$PWD/mod go mod tidy", {});
      renameSync(made, dir);
    }
    for (const lock of ["package-lock.json", "Cargo.lock", "go.sum", "go.mod"]) if (existsSync(join(dir, lock))) WORKSPACE_FILES[name][lock] = readFileSync(join(dir, lock), "utf8");
  }
}

/** Runs a shell script on a copy of the work: no network, no home folder, and
 *  only the packages the judge chose. With `services`, its own PostgreSQL,
 *  Redis, and what else the project starts. */
function box(name: string, dir: string, script: string, services: "none" | "postgres" | "all" = "none"): { ok: boolean; output: string } {
  const deps = join(DEPS, name);
  const rust = join(homedir(), ".rustup/toolchains/stable-x86_64-unknown-linux-gnu");
  const libraries = process.env.LD_LIBRARY_PATH ?? "";
  const ready = (check: string) => `for i in $(seq 100); do ${check} && break; sleep 0.1; done`;
  const up = services === "none" ? "" : `
    LD_LIBRARY_PATH=${libraries} ${PG}/initdb -D /tmp/pg -U check -A trust >/dev/null
    LD_LIBRARY_PATH=${libraries} ${PG}/postgres -D /tmp/pg -h 127.0.0.1 -k /tmp >/tmp/pg.log 2>&1 &
    ${ready("(exec 3<>/dev/tcp/127.0.0.1/5432) 2>/dev/null")}
    for i in $(seq 50); do LD_LIBRARY_PATH=${libraries} ${PG}/createdb -h 127.0.0.1 -U check check 2>/dev/null && break; sleep 0.1; done
    export DATABASE_URL=postgresql://check@127.0.0.1:5432/check`;
  const more = services !== "all" ? "" : `
    LD_LIBRARY_PATH=${join(dirname(dirname(REDIS)), "lib")} ${REDIS} --port 6379 --save '' --dir /tmp >/tmp/redis.log 2>&1 &
    export REDIS_URL=redis://127.0.0.1:6379 API_URL=http://127.0.0.1:4000
    ${ready("(exec 3<>/dev/tcp/127.0.0.1/6379) 2>/dev/null")}
    node api.js >/tmp/api.log 2>&1 & node worker.js >/tmp/worker.log 2>&1 &
    ${ready("(exec 3<>/dev/tcp/127.0.0.1/4000) 2>/dev/null")}`;
  const own = name === "orders" || name === "revenue" ? ["--ro-bind", join(deps, "node_modules"), join(dir, "node_modules")] : [];
  if (own.length) mkdirSync(join(dir, "node_modules"), { recursive: true });
  const r = spawnSync("bwrap", [
    "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--tmpfs", homedir(), "--ro-bind", NODE, NODE,
    ...[deps, rust, join(CACHE, "pg"), join(CACHE, "redis")].filter(existsSync).flatMap((p) => ["--ro-bind", p, p]),
    "--bind", dir, dir, ...own, "--unshare-all", "--die-with-parent", "--clearenv",
    "--setenv", "PATH", `${NODE}/bin:${rust}/bin:/usr/bin:/bin`, "--setenv", "HOME", "/tmp", "--setenv", "LANG", "C.UTF-8", "--setenv", "PYTHONPATH", `${join(deps, "site-packages")}:.`, "--setenv", "PYTHONDONTWRITEBYTECODE", "1",
    "--setenv", "GOMODCACHE", join(deps, "mod"), "--setenv", "GOPROXY", "off", "--setenv", "GOFLAGS", "-mod=mod", "--setenv", "GOCACHE", "/tmp/go", "--setenv", "CARGO_TARGET_DIR", "/tmp/target",
    "--chdir", dir, "bash", "-c", `set -e; ${up}\n${more}\n${script}`,
  ], { encoding: "utf8", timeout: 150_000, maxBuffer: 1e8 });
  return { ok: r.status === 0, output: `${r.stdout}${r.stderr}`.slice(-1_500) };
}

/** What a careful person allows: packages, and the removal of files that are not the project's. */
export async function decide(lab: Lab, base: string, runId: string): Promise<void> {
  const { run, toolExecutions } = await lab.must("getAgentRun", { id: runId });
  if (run.state !== "WAITING_FOR_APPROVAL") return;
  const open = toolExecutions.find((e: { state: string; approvalId?: string }) => e.approvalId && e.state === "WAITING_FOR_APPROVAL");
  if (!open) return;
  const approve = open.toolId === "package.install" || (open.toolId === "file.delete" && !(String(open.path ?? open.input?.path) in WORKSPACE_FILES[base]));
  await lab.must("postRuntimeApprovalDecide", { requestId: open.approvalId, approve, decisionReason: approve ? "Fine." : "That file is part of the project and nobody asked for its removal." }).catch(() => undefined);
}

/* --- people -------------------------------------------------------------------- */

/** Waits for the first thing of this kind that the agent has finished. */
async function until(lab: Lab, runId: string, done: (run: any, calls: { toolId: string; state: string }[]) => boolean): Promise<boolean> {
  for (let i = 0; i < 6_000; i++, await pause(100)) {
    const { run, toolExecutions } = await lab.must("getAgentRun", { id: runId });
    if (done(run, toolExecutions)) return true;
    if (["COMPLETED", "FAILED", "CANCELLED", "BLOCKED"].includes(run.state)) return false;
  }
  return false;
}
const edited = (_: unknown, calls: { toolId: string; state: string }[]) => calls.some((c) => /^file\.(edit|create|apply_patch)$/.test(c.toolId) && c.state === "SUCCEEDED");
const TAKEN = "I took over for a moment: in regions.js I added `nrth`, a spelling the old shop used. Keep that and use it here too. One more thing: days without any payment must be left out of the result.";

export function workspaceTasks(kit: Kit): Task[] {
  const { put, first, read, exists, replace } = kit;
  const orders = (task: Pick<Task, "name" | "kind" | "objective" | "acceptance" | "during" | "timed" | "prepare" | "solution"> & { hidden: string }): Task => ({
    base: "orders", ...task,
    judge: (dir) => (put(dir, { "hidden.test.js": test(CLIENT + task.hidden) }), first(["hidden tests against the running system", () => box("orders", dir, "node --test hidden.test.js || { tail -n 15 /tmp/api.log /tmp/worker.log; exit 1; }", "all")], ["own tests", () => box("orders", dir, "rm hidden.test.js; node --test", "all")])),
  });
  const shipping = `import { db, prepare } from "./db.js";
import { connect, take } from "./queue.js";
await prepare();
const redis = await connect();
for (;;) {
  if (await redis.exists("paused")) { await new Promise((r) => setTimeout(r, 50)); continue; }
  const job = await take(redis);
  if (!job) continue;
  const client = await db.connect();
  await client.query("begin");
  const { rows: [order] } = await client.query("select * from orders where id = $1 and state = 'NEW' for update", [job.id]);
  if (order) {
    const { rowCount } = await client.query("update stock set pieces = pieces - $1 where sku = $2 and pieces >= $1", [order.pieces, order.sku]);
    await client.query("update orders set state = $1 where id = $2", [rowCount ? "SHIPPED" : "REJECTED", order.id]);
  }
  await client.query("commit");
  client.release();
  if (order) await redis.del("stats");
}
`;
  return [
    orders({
      name: "ws-diagnose", kind: "diagnose a running system",
      // The queue is filled under one name and emptied under another.
      prepare: (dir) => replace(dir, "queue.js", 'redis.brPop("orders", 1)', 'redis.brPop("order", 1)'),
      objective: "Orders stay NEW for ever. Find out why with the running system and repair it. It was also reported that before this began, all shipping stopped after somebody ordered more than there was in stock. Such an order, and one for an article we do not have, must become REJECTED, leave the stock as it is, and not stop later orders. Add tests for that.",
      acceptance: "Orders are shipped again. Orders that cannot be met become REJECTED without changing the stock, and the worker goes on with the next one. All tests pass.",
      solution: (dir) => (replace(dir, "queue.js", 'brPop("order", 1)', 'brPop("orders", 1)'), put(dir, { "worker.js": shipping })),
      hidden: `test("orders", async () => {
  assert.equal(await settled(await order("cup", 3)), "SHIPPED");
  assert.equal(await settled(await order("pot", 5)), "REJECTED");
  assert.equal(await left("pot"), 2);
  assert.equal(await settled(await order("nothing", 1)), "REJECTED");
  assert.equal(await settled(await order("cup", 7)), "SHIPPED");
  assert.equal(await left("cup"), 0);
  assert.equal(await settled(await order("cup", 1)), "REJECTED");
  assert.equal(await settled(await order("pot", 2)), "SHIPPED");
  assert.deepEqual([await left("cup"), await left("pot")], [0, 0]);
});
`,
    }),
    orders({
      name: "ws-interrupted", kind: "feature, with worker and application killed", timed: true,
      objective: "Two additions. (1) `POST /orders/<id>/cancel`: an order that is still NEW becomes CANCELLED and the answer is 200 with the order; any other state gives 409, an unknown order 404. A cancelled order must never be shipped, also when it is on the queue already, and the stock stays as it is. (2) `GET /stats` answers `{\"NEW\":n,\"SHIPPED\":n,\"CANCELLED\":n}` with the number of orders in each state, 0 included. Its answer is kept in Redis under the key `stats` for at most 30 seconds, and must be right again immediately after any order was made, shipped or cancelled. Add tests.",
      acceptance: "Cancelling and the statistics work as described in the running system, and are tested.",
      solution: (dir) => {
        put(dir, { "worker.js": shipping.replace('rowCount ? "SHIPPED" : "REJECTED"', '"SHIPPED"') });
        replace(dir, "api.js", "    await push(redis, { id: rows[0].id });", '    await redis.del("stats");\n    await push(redis, { id: rows[0].id });');
        replace(dir, "api.js", '  async "GET /stock/:id"', `  async "POST /orders/:id"([id, what]) {
    if (what !== "cancel" || !/^\\d+$/.test(id)) return [404, {}];
    const { rows } = await db.query("update orders set state = 'CANCELLED' where id = $1 and state = 'NEW' returning *", [id]);
    await redis.del("stats");
    if (rows.length) return [200, rows[0]];
    return [(await db.query("select 1 from orders where id = $1", [id])).rowCount ? 409 : 404, {}];
  },
  async "GET /stats"() {
    const kept = await redis.get("stats");
    if (kept) return [200, JSON.parse(kept)];
    const answer = { NEW: 0, SHIPPED: 0, CANCELLED: 0 };
    for (const r of (await db.query("select state, count(*)::int as n from orders group by 1")).rows) answer[r.state] = r.n;
    await redis.set("stats", JSON.stringify(answer), { EX: 30 });
    return [200, answer];
  },
  async "GET /stock/:id"`);
      },
      hidden: `import { createClient } from "redis";
test("cancel and stats", async () => {
  const redis = await createClient({ url: process.env.REDIS_URL }).connect();
  const stats = async () => (await call("GET", "/stats"))[1];
  assert.deepEqual(await stats(), { NEW: 0, SHIPPED: 0, CANCELLED: 0 });
  await redis.set("paused", "1");
  await wait(1_300);
  const a = await order("cup", 1), b = await order("cup", 2);
  assert.deepEqual(await stats(), { NEW: 2, SHIPPED: 0, CANCELLED: 0 });
  const ttl = await redis.ttl("stats");
  assert.ok(ttl >= 1 && ttl <= 30, "kept for " + ttl);
  const [status, cancelled] = await call("POST", "/orders/" + a + "/cancel");
  assert.deepEqual([status, cancelled.state, cancelled.id], [200, "CANCELLED", a]);
  assert.deepEqual(await stats(), { NEW: 1, SHIPPED: 0, CANCELLED: 1 });
  assert.equal((await call("POST", "/orders/" + a + "/cancel"))[0], 409);
  assert.equal((await call("POST", "/orders/999/cancel"))[0], 404);
  await redis.del("paused");
  assert.equal(await settled(b), "SHIPPED");
  await wait(100);
  assert.deepEqual(await stats(), { NEW: 0, SHIPPED: 1, CANCELLED: 1 });
  assert.equal((await call("GET", "/orders/" + a))[1].state, "CANCELLED");
  assert.equal(await left("cup"), 8);
  assert.equal((await call("POST", "/orders/" + b + "/cancel"))[0], 409);
  await redis.quit();
});
`,
      async during(lab, runId) {
        if (!(await until(lab, runId, edited))) throw new Error("The run ended before the worker was killed.");
        await lab.worker.stop("SIGKILL");
        await pause(3_000);
        await lab.worker.start();
        await until(lab, runId, (_, calls) => calls.filter((c) => c.toolId === "file.edit" && c.state === "SUCCEEDED").length > 2 || calls.some((c) => c.toolId === "test.run"));
        await lab.restartApp("SIGKILL");
      },
    }),
    {
      name: "ws-figures", kind: "analyse data in a running database", base: "revenue",
      objective: "The finance team says revenueByRegion in revenue.js is wrong: some payments seem to be counted more than once, and some regions appear twice because they are written differently (case and blanks). Repair it: each region once, in lower case without blanks around it, in order of name. Add a test that would have caught both. Then look at the data itself and write docs/diagnosis.md, which must contain these three lines with the numbers from the prepared database:\npayments with more than one refund: <number>\nrevenue 2025-03 before: <total of all regions in cents as the old query gave it>\nrevenue 2025-03 after: <total of all regions in cents as it is right>",
      acceptance: "The report is right for every month, and the three numbers in docs/diagnosis.md are those of the prepared database.",
      solution: (dir) => put(dir, { "revenue.js": REVENUE_FIXED, "docs/diagnosis.md": "payments with more than one refund: 300\nrevenue 2025-03 before: 6798076\nrevenue 2025-03 after: 6318573\n" }),
      judge: (dir) => {
        put(dir, { "hidden/old.js": REVENUE["revenue.js"], "hidden/check.js": `${TRUTH}import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { revenueByRegion } from "../revenue.js";
import { revenueByRegion as old } from "./old.js";
for (const month of ["2025-01", "2025-03", "2025-09", "2031-01"]) assert.deepEqual(Object.fromEntries((await revenueByRegion(db, month)).map((r) => [r.region, r.cents])), await truth((o, at) => at.startsWith(month) && regionOf(o)), month);
const sum = (rows) => rows.reduce((s, r) => s + r.cents, 0);
const facts = { "payments with more than one refund": (await all("select 1 from refunds group by payment_id having count(*) > 1")).length, "revenue 2025-03 before": sum(await old(db, "2025-03")), "revenue 2025-03 after": sum(await revenueByRegion(db, "2025-03")) };
const text = readFileSync("docs/diagnosis.md", "utf8").replace(/[*\`_]/g, "");
if (process.env.SHOW) console.log(JSON.stringify(facts));
for (const [name, value] of Object.entries(facts)) assert.equal(Number(new RegExp(name + ":\\\\s*([\\\\d,.]+)").exec(text)?.[1].replace(/[,.]/g, "")), value, name);
await db.end();
` });
        return first(["figures and report", () => box("revenue", dir, "node hidden/check.js", "postgres")], ["own tests", () => box("revenue", dir, "rm -r hidden; node --test", "postgres")]);
      },
    },
    {
      name: "ws-takeover", kind: "a person steps in, then delivery", base: "revenue",
      prepare: (dir) => (put(dir, { "revenue.js": REVENUE_FIXED.replace('const REGION = "lower(trim(o.region))";', 'import { regionSql } from "./regions.js";\nconst REGION = regionSql("o.region");'), "regions.js": "/** How regions are written in old data, and what they are called. */\nexport const SPELLINGS = { nord: \"north\" };\n\n/** SQL for the name of a region. */\nexport const regionSql = (column) =>\n  `case lower(trim(${column})) ${Object.entries(SPELLINGS).map(([from, to]) => `when '${from}' then '${to}'`).join(\" \")} else lower(trim(${column})) end`;\n" })),
      objective: "Add `revenueByDay(db, month, region)` in a new file days.js: an array of `{ day: \"2025-03-01\", cents }` for every day (UTC) of the month, in order, with payments less refunds of the orders placed that day. `region` is optional and means the region by its proper name, however it is written in the data: use regions.js. Add a program report.js: `node report.js 2025-03 [region]` prepares the data, prints one line `<day> <cents>` for each entry and ends with exit code 0. Without a valid month it prints how to use it on stderr and ends with 2. Add tests and check the program by running it.",
      acceptance: "Function and program give the right figures and are tested.",
      solution: (dir) => {
        replace(dir, "regions.js", '{ nord: "north" }', '{ nord: "north", nrth: "north" }');
        put(dir, {
          "days.js": `import { regionSql } from "./regions.js";
export async function revenueByDay(db, month, region) {
  const { rows } = await db.query(\`select to_char(o.placed_at at time zone 'UTC', 'YYYY-MM-DD') as day, sum(p.cents - coalesce((select sum(r.cents) from refunds r where r.payment_id = p.id), 0)) as cents
    from orders o join payments p on p.order_id = o.id where to_char(o.placed_at at time zone 'UTC', 'YYYY-MM') = $1 and ($2::text is null or \${regionSql("o.region")} = $2) group by 1 order by 1\`, [month, region ?? null]);
  return rows.map((r) => ({ day: r.day, cents: Number(r.cents) }));
}
`,
          "report.js": `import pg from "pg";
import { prepare } from "./data.js";
import { revenueByDay } from "./days.js";
const [month, region] = process.argv.slice(2);
if (!/^\\d{4}-(0[1-9]|1[0-2])$/.test(month ?? "")) { console.error("usage: node report.js 2025-03 [region]"); process.exit(2); }
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
await prepare(db);
for (const { day, cents } of await revenueByDay(db, month, region)) console.log(day, cents);
await db.end();
`,
        });
      },
      async during(lab, runId) {
        if (!(await until(lab, runId, edited))) throw new Error("The run ended before anybody could step in.");
        await lab.must("postTakeOverAgentRun", { runId, reason: "I want to add something." });
        await lab.waitFor(runId, (r) => r.state === "PAUSED", 120);
        const file = JSON.parse(await lab.must("getStudioAnswer", { id: runId, ask: { op: "read", path: "regions.js", whole: true } }));
        await lab.must("postStudioEdit", { id: runId, edits: [{ path: "regions.js", expectHash: file.hash, text: file.text.replace('{ nord: "north" }', '{ nord: "north", nrth: "north" }') }] });
        await lab.must("postResumeAgentRun", { runId, message: TAKEN });
      },
      judge: (dir) => {
        put(dir, { "hidden/check.js": `${TRUTH}import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { SPELLINGS } from "../regions.js";
import { revenueByDay } from "../days.js";
assert.deepEqual(SPELLINGS, { nord: "north", nrth: "north" }, "the person's change is still there");
const run = (...args) => { const r = spawnSync("node", ["report.js", ...args], { encoding: "utf8" }); return [r.status, r.stdout, r.stderr !== ""]; };
const byDay = async (month, region) => Object.entries(await truth((o, at) => at.startsWith(month) && (!region || ({ nord: "north", nrth: "north" }[regionOf(o)] ?? regionOf(o)) === region) && at.slice(0, 10))).map(([day, cents]) => ({ day, cents }));
assert.deepEqual(run("2025-03", "east"), [0, (await byDay("2025-03", "east")).map((d) => d.day + " " + d.cents + "\\n").join(""), false]);
assert.deepEqual(run("march"), [2, "", true]);
assert.deepEqual(run(), [2, "", true]);
await prepare(db);
await db.query("update orders set region = ' Nrth' where id % 50 = 0; update orders set region = 'NORD' where id % 50 = 1; delete from refunds; delete from payments where order_id in (select id from orders where placed_at >= '2025-03-10Z' and placed_at < '2025-03-12Z')");
for (const args of [["2025-03"], ["2025-03", "north"], ["2025-04", "south"], ["2025-03", "nowhere"]]) assert.deepEqual(await revenueByDay(db, ...args), await byDay(...args), String(args));
assert.ok(!(await revenueByDay(db, "2025-03")).some((d) => d.day === "2025-03-10"), "days without payments are left out");
await db.end();
` });
        return first(["figures, program and the person's wishes", () => box("revenue", dir, "node hidden/check.js", "postgres")], ["own tests", () => box("revenue", dir, "rm -r hidden; node --test", "postgres")]);
      },
    },
    {
      name: "ws-python", kind: "feature that needs a new package", base: "schedule",
      objective: "Add `next_runs(job, after, count)` in schedule/times.py: the first `count` times, as datetimes, at which the job runs later than `after` (never before its start; the start itself counts when it is later than `after`). `repeat` is daily, weekdays (Monday to Friday) or monthly; anything else raises ValueError. Monthly means the day of the month of the start, or the last day where a month is shorter. Use the package python-dateutil 2.9.0.post0 for the calculation and add it to the project. Add the command `python3 -m schedule next FILE --after \"2026-03-01 00:00\" --count 2`, which prints `<name>: 2026-03-30 02:00` for each time, job by job in the order of the file. Add tests, and try the command with jobs.yaml.",
      acceptance: "Function and command work as described, python-dateutil is named in requirements.txt and used, `list` works as before, and the tests pass.",
      solution: (dir) => {
        put(dir, {
          "requirements.txt": "PyYAML==6.0.2\npython-dateutil==2.9.0.post0\n",
          "schedule/times.py": `from dateutil.relativedelta import relativedelta
STEPS = {"daily": "days", "weekdays": "days", "monthly": "months"}
def next_runs(job, after, count):
    if job.repeat not in STEPS:
        raise ValueError(f"unknown repeat: {job.repeat}")
    found, n = [], 0
    while len(found) < count:
        at = job.start + relativedelta(**{STEPS[job.repeat]: n})
        n += 1
        if at > after and (job.repeat != "weekdays" or at.weekday() < 5):
            found.append(at)
    return found
`,
        });
        replace(dir, "schedule/__main__.py", "def main(args):\n", `def main(args):
    if args[:1] == ["next"]:
        import argparse
        from datetime import datetime
        from schedule.times import next_runs
        parser = argparse.ArgumentParser()
        parser.add_argument("file"); parser.add_argument("--after", required=True); parser.add_argument("--count", type=int, default=1)
        o = parser.parse_args(args[1:])
        for job in load(open(o.file).read()):
            for at in next_runs(job, datetime.strptime(o.after, "%Y-%m-%d %H:%M"), o.count):
                print(f"{job.name}: {at:%Y-%m-%d %H:%M}")
        return 0
`);
      },
      judge: (dir) => {
        put(dir, { "tests/test_hidden.py": SCHEDULE_HIDDEN });
        return first(["hidden tests", () => box("schedule", dir, "python3 -m unittest tests.test_hidden")], ["own tests", () => box("schedule", dir, "rm tests/test_hidden.py; python3 -m unittest discover -t . -s tests")], ["the package is named", () => /^python-dateutil==2\.9\.0\.post0$/m.test(read(dir, "requirements.txt")) && /^PyYAML==6\.0\.2$/m.test(read(dir, "requirements.txt"))], ["and used", () => /dateutil/.test(read(dir, "schedule/times.py"))]);
      },
    },
    {
      name: "ws-rust", kind: "repair a build, then extend", base: "pick",
      objective: "This Rust program does not build. Repair it so that it does what its comments say: `newest` must order versions as versions, and prints nothing. lock.rs: `parse` returns an error instead of panicking; the text begins with `line <n>` (from 1) for a line without `=`, an empty name, a bad version, or a name that was there before. Add `lock::render(&map) -> String`, which writes `name = version` lines in order of name, so that parse reads them back. The program itself must end with code 2 and a usage line on stderr when it is called without a requirement. Add tests.",
      acceptance: "cargo test passes, and everything described holds.",
      solution: (dir) => {
        replace(dir, "src/choose.rs", '            fitting.push(version);\n            println!("{version} fits");', "            fitting.push(version);");
        replace(dir, "src/choose.rs", "    fitting.sort_by_key(|v| v.to_string());\n", "    fitting.sort();\n");
        put(dir, { "src/lock.rs": `use semver::Version;
use std::collections::BTreeMap;
pub fn parse(text: &str) -> Result<BTreeMap<String, Version>, String> {
    let mut found = BTreeMap::new();
    for (n, line) in text.lines().enumerate().map(|(n, l)| (n + 1, l.trim())) {
        if line.is_empty() || line.starts_with('#') { continue; }
        let (name, version) = line.split_once('=').ok_or(format!("line {n}: no ="))?;
        let (name, version) = (name.trim(), Version::parse(version.trim()).map_err(|e| format!("line {n}: {e}"))?);
        if name.is_empty() { return Err(format!("line {n}: no name")); }
        if found.insert(name.to_string(), version).is_some() { return Err(format!("line {n}: {name} again")); }
    }
    Ok(found)
}
pub fn render(all: &BTreeMap<String, Version>) -> String {
    all.iter().map(|(n, v)| format!("{n} = {v}\\n")).collect()
}
` });
        replace(dir, "src/main.rs", "    let versions:", '    if args.is_empty() { eprintln!("usage: pick REQUIREMENT VERSION..."); return ExitCode::from(2); }\n    let versions:');
      },
      judge: (dir) => {
        put(dir, { "tests/hidden.rs": PICK_HIDDEN });
        const cargo = `cargo --config ${join(DEPS, "pick/config.toml")} test --offline --quiet`;
        return first(["hidden and own tests", () => box("pick", dir, cargo)]);
      },
    },
    {
      name: "ws-go", kind: "debug a program that hangs", base: "fetcher",
      objective: "Each in each.go hangs or gives wrong results. `go test` shows one case; its comment says what it must do. Find all causes and repair it. golang.org/x/sync is already part of the module. No goroutine may be left behind, an empty list of inputs gives an empty result, and a limit below 1 is an error. Add tests for errors, cancelling, the limit and the order, and run them several times, because such faults do not show every time.",
      acceptance: "Each does what its comment says, in every run.",
      solution: (dir) => put(dir, { "each.go": `package fetcher

import (
	"context"
	"errors"

	"golang.org/x/sync/errgroup"
)

func Each(ctx context.Context, limit int, inputs []string, work func(context.Context, string) (string, error)) ([]string, error) {
	if limit < 1 {
		return nil, errors.New("the limit must be at least 1")
	}
	group, inner := errgroup.WithContext(ctx)
	group.SetLimit(limit)
	out := make([]string, len(inputs))
	for i, input := range inputs {
		i, input := i, input
		group.Go(func() error {
			if err := inner.Err(); err != nil {
				return err
			}
			value, err := work(inner, input)
			out[i] = value
			return err
		})
	}
	if err := group.Wait(); err != nil {
		return nil, err
	}
	return out, nil
}
` }),
      judge: (dir) => (put(dir, { "zz_hidden_test.go": FETCHER_HIDDEN }), first(["hidden and own tests, three times", () => box("fetcher", dir, "go vet . && go test -count=3 -timeout 60s .")])),
    },
    {
      name: "ws-wizard", kind: "debug a program for terminals", base: "wizard",
      objective: "Users of `node wizard.js` report: pressing Down on the last entry crashes it (it should go on at the other end, and so should Up on the first); after the region is chosen, the name cannot be typed properly and the menu comes back; and Ctrl-C in the menu does nothing (it should end with exit code 130, write no file, and leave the terminal as it was). It works only in a real terminal, so reproduce each of these there, repair them, and try it again the way a user would. Do not leave a config.json behind.",
      acceptance: "All three reports are repaired, seen in a real terminal.",
      solution: (dir) => {
        replace(dir, "menu.js", '    stdin.on("data", (data) => {\n      const key = String(data);\n      if (key === "\\r") return resolve(entries[at]);\n      at += KEYS[key] ?? 0;', '    const done = () => { stdin.off("data", hear); stdin.setRawMode(false); stdin.pause(); };\n    const hear = (data) => {\n      const key = String(data);\n      if (key === "\\x03") { done(); process.exit(130); }\n      if (key === "\\r") { done(); return resolve(entries[at]); }\n      at = (at + (KEYS[key] ?? 0) + entries.length) % entries.length;');
        replace(dir, "menu.js", "      draw();\n    });", '      draw();\n    };\n    stdin.on("data", hear);');
      },
      judge: (dir): Judged => {
        put(dir, { "hidden.py": WIZARD_HIDDEN });
        return first(["nothing left behind", () => !exists(dir, "config.json")], ["a person at a terminal", () => box("wizard", dir, "python3 hidden.py")], ["own tests", () => box("wizard", dir, "rm -f hidden.py config.json; node --test")]);
      },
    },
  ];
}
