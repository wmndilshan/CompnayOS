/** A PostgreSQL server of our own for checks: a new data directory, no network,
 *  only a socket, gone afterwards.
 *
 *  COMPANYOS_TEST_PG_BIN names the folder with initdb, pg_ctl and pg_dump. The
 *  packages need not be installed: `apt-get download` and `dpkg -x` are enough. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const pgBin = process.env.COMPANYOS_TEST_PG_BIN?.trim();

export interface TestPostgres {
  dir: string;
  url(database: string): string;
  /** Runs one of PostgreSQL's own programs. */
  run(program: string, args: string[]): string;
  create(database: string, migrated?: boolean): string;
  /** As in a power cut: no time to finish anything. */
  crash(): void;
  start(): void;
  close(): void;
}

export function migrate(url: string): string {
  return execFileSync(process.execPath, [resolve(import.meta.dirname, "migrate.mjs")], { env: { ...process.env, DATABASE_URL: url }, encoding: "utf8" });
}

export function openPostgres(): TestPostgres {
  if (!pgBin) throw new Error("COMPANYOS_TEST_PG_BIN is not set.");
  // In memory: nothing here has to outlive the machine, and its many flushes would
  // wait for a disk. Short, because the path of a socket may have 107 characters.
  const dir = mkdtempSync(join(existsSync("/dev/shm") ? "/dev/shm" : tmpdir(), "cos-pg-"));
  const run = (program: string, args: string[]) => execFileSync(join(pgBin, program), args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1e9 });
  const data = join(dir, "data");
  const url = (database: string) => `postgresql:///${database}?host=${encodeURIComponent(dir)}&user=lab`;
  run("initdb", ["-D", data, "-U", "lab", "-A", "trust", "-E", "UTF8", "--no-locale"]);
  // Its output goes to a file: a pipe would stay open as long as the server runs.
  const start = () => void execFileSync(join(pgBin, "pg_ctl"), ["-D", data, "-w", "-l", join(dir, "log"), "-o", `-k ${dir} -c listen_addresses='' -c max_connections=100`, "start"], { stdio: "ignore" });
  start();
  return {
    dir, url, run, start,
    create(database, migrated = true) {
      run("createdb", ["-h", dir, "-U", "lab", database]);
      if (migrated) migrate(url(database));
      return url(database);
    },
    crash: () => void run("pg_ctl", ["-D", data, "-m", "immediate", "-w", "stop"]),
    close() {
      try {
        run("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"]);
      } catch {
        // It is not running.
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
