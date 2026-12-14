import { GrpcRustExecutionAdapter } from "./grpc-execution-adapter.ts";
import { LocalTsExecutionAdapter } from "./local-execution-adapter.ts";
import { WorkspaceRegistry } from "../application/execution-workspace.ts";
import { SqliteExecutionRecordStore, parseStoreDurability } from "./execution-record-store.ts";
import { ReconcilingExecutionRuntime } from "../ports/execution-transport.ts";
import { NO_TRANSPORT_RETRY_POLICY, resolveTransportRetryPolicy } from "../application/execution-attempt.ts";
import type { ExecutionRuntimePort } from "../ports/execution-runtime.ts";

/* ---------------------------------------------------------------------------
 * Runtime selection (Phase D Slice 9 §42/§43). One env var picks which
 * adapter backs the port; the default is the in-process TypeScript adapter, so
 * ordinary `npm run dev` never depends on a Rust process being up (§64).
 *
 * There is deliberately NO silent fallback from rust-grpc to local-ts (§43).
 * A worker outage must be visible as a typed PROVIDER_UNAVAILABLE the job
 * retry policy responds to — not hidden by quietly running the work somewhere
 * else, which would make an outage undetectable and, for a future effectful
 * capability, unsafe.
 * ------------------------------------------------------------------------- */

export const EXECUTION_RUNTIME_MODES = ["local", "rust-grpc"] as const;
export type ExecutionRuntimeMode = (typeof EXECUTION_RUNTIME_MODES)[number];

export const DEFAULT_EXECUTION_RUNTIME_MODE: ExecutionRuntimeMode = "local";

/** Reads EXECUTION_RUNTIME the same bare-`process.env` way model-provider.ts
 *  reads XAI_API_KEY. An unset or unrecognized value falls back to `local` —
 *  a typo must not silently route work at a worker that may not be running. */
export function resolveExecutionRuntimeMode(env: NodeJS.ProcessEnv = process.env): ExecutionRuntimeMode {
  const raw = env.EXECUTION_RUNTIME?.trim();
  return (EXECUTION_RUNTIME_MODES as readonly string[]).includes(raw ?? "")
    ? (raw as ExecutionRuntimeMode)
    : DEFAULT_EXECUTION_RUNTIME_MODE;
}

/** Authorized workspace roots. Registered from EXECUTION_RUNTIME_WORKSPACES
 *  using the same `id=/abs/path,id2=/abs/path` spec the Rust worker parses, so
 *  both runtimes are configured from one string and cannot disagree about
 *  which roots exist. Unset means no workspace is reachable at all — that is
 *  the safe default, not a fallback to cwd. */
export function buildWorkspaceRegistry(env: NodeJS.ProcessEnv = process.env): WorkspaceRegistry {
  const registry = new WorkspaceRegistry();
  for (const entry of (env.EXECUTION_RUNTIME_WORKSPACES ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const separator = entry.indexOf("=");
    if (separator <= 0) continue;
    const id = entry.slice(0, separator).trim();
    const root = entry.slice(separator + 1).trim();
    if (!id || !root) continue;
    registry.register(id, root);
  }
  return registry;
}

/** Default on-disk location of the local adapter's durable execution-record
 *  store (Slice 10 §24). A real file path, never `:memory:` — the whole point
 *  of the store is to survive a process restart, and an in-memory one would
 *  quietly not. */
export const DEFAULT_LOCAL_EXECUTION_STORE_PATH = "runtime-rs/data/execution-records-local.sqlite3";

/** Identifies one process lifetime (§17). A STARTED record carrying a
 *  different id is one this process did not create — which is how a crashed
 *  predecessor's orphaned record is recognized. Built from the real pid and
 *  the real start time, so it is genuinely unique per run: pid reuse alone
 *  cannot collide because the timestamp differs. */
export function newRuntimeInstanceId(): string {
  return `${process.pid}-${Date.now()}`;
}

export function createExecutionRuntime(env: NodeJS.ProcessEnv = process.env): ExecutionRuntimePort {
  const mode = resolveExecutionRuntimeMode(env);
  if (mode === "rust-grpc") {
    // Wrapped in bounded same-id transport reconciliation (Slice 11 §13/§24).
    // The wrapper is a port itself, so callers cannot tell it is there — and
    // it never decides a logical attempt, only whether this caller heard the
    // answer to the one it already has.
    return new ReconcilingExecutionRuntime(new GrpcRustExecutionAdapter({ address: env.EXECUTION_RUNTIME_ADDRESS }), {
      policy: resolveTransportRetryPolicy(env),
    });
  }
  const maxConcurrent = Number(env.EXECUTION_RUNTIME_MAX_CONCURRENCY);
  // ONE id, shared by the store and the adapter. Two different values would
  // make every record this process writes look orphaned to itself, turning
  // ordinary concurrent duplicates into false unknown-outcome refusals.
  const runtimeInstanceId = newRuntimeInstanceId();
  // §23: the SAME contract applies in local mode — the handler receives a
  // ReconciledResult with a transport trace either way, so business semantics
  // do not depend on which runtime is selected. The policy is honest about
  // what local mode is, though: an in-process call has no transport to fail,
  // so NO_TRANSPORT_RETRY_POLICY performs exactly one attempt. Retrying an
  // in-process call would be theatre, not resilience.
  return new ReconcilingExecutionRuntime(
    new LocalTsExecutionAdapter({
      workspaces: buildWorkspaceRegistry(env),
      maxConcurrentExecutions: Number.isFinite(maxConcurrent) && maxConcurrent > 0 ? maxConcurrent : undefined,
      // Opening this can throw when the path is unwritable. That is deliberate
      // and is the fail-closed rule at startup (§46): a local runtime that
      // cannot deduplicate must not come up pretending it can.
      records: new SqliteExecutionRecordStore({
        path: env.EXECUTION_RUNTIME_STORE ?? DEFAULT_LOCAL_EXECUTION_STORE_PATH,
        runtimeInstanceId,
        // Defaults to FULL; an unrecognized value also means FULL, so a typo
        // can never quietly weaken durability.
        durability: parseStoreDurability(env.EXECUTION_RUNTIME_STORE_DURABILITY),
      }),
      runtimeInstanceId,
    }),
    { policy: NO_TRANSPORT_RETRY_POLICY },
  );
}
