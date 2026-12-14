import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteExecutionRecordStore } from "./execution-record-store.ts";

/* ---------------------------------------------------------------------------
 * Test construction helper for the durable execution-record store.
 *
 * This is NOT a mock or an in-memory stand-in. It builds the SAME
 * `SqliteExecutionRecordStore` production uses, over a real SQLite file in a
 * real temp directory. The only thing it saves a test is choosing a path.
 *
 * A fake store here would be worse than useless: the properties this slice has
 * to prove — atomic claim, durability across restart, corruption refusal — are
 * properties of the real database, and a stub would assert them into existence
 * without ever testing them.
 * ------------------------------------------------------------------------- */

export interface TestRecordStore {
  store: SqliteExecutionRecordStore;
  /** The real on-disk database file, so a test can inspect or corrupt it. */
  path: string;
  runtimeInstanceId: string;
}

let counter = 0;

/** Creates a real file-backed store in a fresh temp directory. Pass an
 *  explicit `path` to share one database between two stores — that is how a
 *  restarted process is modelled. */
export function createTestRecordStore(options: { path?: string; runtimeInstanceId?: string; readOnly?: boolean } = {}): TestRecordStore {
  let owned: string | null = null;
  let path = options.path;
  if (!path) {
    owned = mkdtempSync(join(tmpdir(), "companyos-exec-records-"));
    path = join(owned, "execution-records.sqlite3");
    // Each caller creates its own temp directory, and nothing was removing
    // them — a full test run left dozens behind in /tmp. Registering the
    // removal at process exit keeps the store genuinely on-disk for the
    // lifetime of the test (which is the whole point of it) while making the
    // suite clean up after itself.
    trackForCleanup(owned);
  }
  const runtimeInstanceId = options.runtimeInstanceId ?? `test-instance-${process.pid}-${++counter}`;
  const store = new SqliteExecutionRecordStore({ path, runtimeInstanceId, ...(options.readOnly ? { readOnly: true } : {}) });
  return { store, path, runtimeInstanceId };
}

const created: string[] = [];
let cleanupRegistered = false;

function trackForCleanup(dir: string): void {
  created.push(dir);
  if (cleanupRegistered) return;
  cleanupRegistered = true;
  process.once("exit", () => {
    for (const entry of created) {
      // Best effort at exit: a directory that cannot be removed must never
      // fail the test run that created it.
      try {
        rmSync(entry, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  });
}
