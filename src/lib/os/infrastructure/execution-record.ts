import { createHash } from "node:crypto";
import { EXECUTION_PROTOCOL_VERSION } from "../ports/execution-runtime.ts";
import type { ExecutionErrorCode, ExecutionKind, ExecutionRequest, ExecutionResult, ExecutionStatus } from "../ports/execution-runtime.ts";
import type { Json } from "../domain/types.ts";

/* ---------------------------------------------------------------------------
 * Durable execution records (Phase D Slice 10 §6/§9/§18/§24/§43).
 *
 * This module owns the *contract* — the record shape, the idempotency classes,
 * the fingerprint algorithm, and the store port. The durable implementation
 * lives in `execution-record-store.ts`; keeping them apart is what stops dedup
 * queries from being smeared across adapter methods (§43).
 *
 * These definitions are the TypeScript half of a pair. `runtime-rs/src/store.rs`
 * and `runtime-rs/src/fingerprint.rs` are the Rust half, and the two are meant
 * to be read side by side: same states, same classes, same fingerprint inputs
 * and — importantly — the same exclusions.
 *
 * This is durable execution DEDUPLICATION over an at-least-once transport. It
 * is deliberately never described as exactly-once (§51).
 * ------------------------------------------------------------------------- */

/** Record lifecycle (§14). Deliberately minimal — no secondary state machine
 *  beyond what an execution outcome already needs. */
export const EXECUTION_RECORD_STATES = ["STARTED", "SUCCEEDED", "FAILED", "CANCELLED", "TIMED_OUT"] as const;
export type ExecutionRecordState = (typeof EXECUTION_RECORD_STATES)[number];

export function isTerminalRecordState(state: ExecutionRecordState): boolean {
  return state !== "STARTED";
}

/** How safe a capability is to run again when the runtime cannot tell whether
 *  the first run took effect (§18). This one field decides what happens after a
 *  crash, so it is assigned conservatively — mislabelling something idempotent
 *  turns a crash into a duplicated effect.
 *
 *  - `PURE`           — no observable effect beyond the returned value.
 *  - `IDEMPOTENT`     — has an effect, but that effect carries a real
 *                       provider-side idempotency contract. **Nothing is
 *                       classified this way today** (§20); the variant exists
 *                       because the unknown-outcome policy is defined over all
 *                       three classes.
 *  - `NON_IDEMPOTENT` — has an effect with no such contract. An unknown
 *                       outcome must NEVER be re-run (§19). */
export const IDEMPOTENCY_CLASSES = ["PURE", "IDEMPOTENT", "NON_IDEMPOTENT"] as const;
export type IdempotencyClass = (typeof IDEMPOTENCY_CLASSES)[number];

/** Only PURE is auto-rerunnable today. IDEMPOTENT would qualify once a
 *  capability actually carries a provider-side contract; since none does, the
 *  conservative answer stands and is asserted in tests. */
export function safeToRerunAfterUnknownOutcome(idempotencyClass: IdempotencyClass): boolean {
  return idempotencyClass === "PURE";
}

/** Idempotency class per capability. Every id in `EXECUTION_KINDS` must appear
 *  here — the exhaustive `Record` type makes that a compile error rather than a
 *  runtime surprise, so a new capability cannot be added without a deliberate
 *  classification decision.
 *
 *  Note that `test.effect-counter` is absent: it is a Rust-side test seam and
 *  is deliberately NOT an `ExecutionKind`, so no TypeScript caller can name it
 *  (§22/§23). That is a structural guarantee, not a convention. */
export const CAPABILITY_IDEMPOTENCY: Record<ExecutionKind, IdempotencyClass> = {
  "hash.files": "PURE",
  // Reads directory metadata only; opens no file, writes nothing, spawns
  // nothing. Re-running after an unknown outcome is safe by construction.
  "repository.scan": "PURE",
  // A subprocess may write files, mutate a cache, reach the network or spawn
  // children. The execution layer cannot inspect a program's behaviour and
  // cannot prove side-effect freedom for any real binary, so this is
  // NON_IDEMPOTENT permanently — never softened per allowlisted program.
  //
  // This is what makes EXECUTION_OUTCOME_UNKNOWN load-bearing rather than
  // theoretical: an orphaned STARTED process.exec record is never re-run
  // automatically, because the alternative is a duplicated real-world effect.
  "process.exec": "NON_IDEMPOTENT",
  "environment.prepare": "NON_IDEMPOTENT",

  /* --- the Git family (Slice 14 §11/§60/§61) --------------------------- */

  // Creates a real directory tree and a real administrative record inside the
  // repository; removing one deletes a directory tree. Neither can be replayed
  // after an unknown outcome — a blind re-run of `git worktree add` against an
  // uncertain outcome is exactly the duplicated effect this taxonomy prevents
  // (§57). Recovery goes through `git.worktree.reconcile`, which OBSERVES real
  // Git state rather than guessing.
  "git.worktree.create": "NON_IDEMPOTENT",
  "git.worktree.remove": "NON_IDEMPOTENT",

  // `git worktree list` reads. This is what makes recovery from an unknown
  // outcome possible at all: it must be freely repeatable, or it is useless
  // during recovery.
  "git.worktree.reconcile": "PURE",

  // `git status --porcelain` reads the index and working tree and writes
  // neither.
  "git.status": "PURE",

  // PURE, and honestly so. The naive implementation would NOT be: including
  // untracked files in a diff requires an intent-to-add, which normally
  // mutates the index. The Rust implementation instead copies the index to a
  // scratch file and points git at the copy via GIT_INDEX_FILE, leaving the
  // real index byte-identical — which a checksum test asserts rather than
  // assumes. CompanyOS V1 explicitly does not perform agent-controlled
  // staging, which is what makes that approach correct rather than a
  // workaround.
  "git.diff": "PURE",

  // `git apply --check` reports whether a patch would apply and writes
  // nothing. There is deliberately no `git.patch.apply` at any class.
  "git.patch.validate": "PURE",
  "git.branch.create": "NON_IDEMPOTENT",
  "git.branch.read": "PURE",

  // Reads the workspace; its index is a disposable cache outside it.
  "code.query": "PURE",
  "code.edit": "NON_IDEMPOTENT",

  "test.delay": "PURE",
};

/** What the idempotency layer did with a request (§26). A typed value, not an
 *  overloaded error string: a caller must be able to tell "this ran now" from
 *  "this is the stored answer" from "the outcome is genuinely unknown and
 *  nothing was re-run". */
export const EXECUTION_DISPOSITIONS = ["NEW", "REPLAYED", "IN_PROGRESS", "UNKNOWN_OUTCOME", "REFUSED"] as const;
export type ExecutionDisposition = (typeof EXECUTION_DISPOSITIONS)[number];

/** An ExecutionResult plus what the idempotency layer did with the request.
 *  `disposition` is purely additive: a caller that only reads `status`,
 *  `output` and `error` is unaffected, which is why `ExecutionRuntimePort`
 *  keeps its three verbs unchanged (§25). Both adapters return this. */
export interface DispositionedResult extends ExecutionResult {
  disposition: ExecutionDisposition;
}

/** One durable execution record (§6).
 *
 *  Note what is NOT here: the request payload, any environment, any credential.
 *  Only the request's *fingerprint* is kept (§39/§40), so the store can prove
 *  "same request" without becoming an archive of what the requests contained. */
export interface ExecutionRecord {
  executionId: string;
  capability: string;
  requestFingerprint: string;
  state: ExecutionRecordState;
  /** Terminal result, present only once the record is terminal. */
  result?: {
    output?: Record<string, Json>;
    error?: { code: ExecutionErrorCode; message: string };
    durationMs: number;
  };
  startedAt: string;
  completedAt?: string;
  /** Which runtime process instance created the record. A STARTED record
   *  carrying a different instance id than the live runtime is one whose owner
   *  is gone — that is how a crashed predecessor's orphan is recognized. */
  runtimeInstanceId: string;
  protocolVersion: number;
  idempotencyClass: IdempotencyClass;
}

/** Largest persisted result body (§16). A larger result is still executed and
 *  still returned to *this* caller; only the replay copy is elided, and a
 *  replay then says so rather than silently re-running the capability. */
export const MAX_PERSISTED_OUTPUT_BYTES = 256 * 1024;

/* --- request fingerprint (§9) ------------------------------------------ */

/** Canonical JSON: object keys sorted, no insignificant whitespace, so
 *  `{"a":1,"b":2}` and `{"b":2,"a":1}` fingerprint identically. Array order is
 *  preserved — element order is part of a payload's meaning. Mirrors
 *  `canonical_json` in `runtime-rs/src/fingerprint.rs`. */
export function canonicalJson(value: Json | undefined): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v as Json)).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, Json>)[k])}`).join(",")}}`;
}

/** Fingerprints the parts of a request that define *what happens* (§9).
 *
 *  In:  protocolVersion, capability, workspaceId, canonical payload.
 *  Out: `timeoutMs` and every `metadata` field.
 *
 *  `timeoutMs` is excluded deliberately. It is a caller-side deadline, not a
 *  parameter of the effect: a transport retry of the same attempt legitimately
 *  carries a shorter remaining budget, and treating that as a different request
 *  would turn every retry into an EXECUTION_ID_CONFLICT — defeating the whole
 *  mechanism. Metadata (agentRunId/toolExecutionId/backgroundJobId) is pure
 *  tracing correlation and changes nothing about the work.
 *
 *  Fields are length-prefixed so no two distinct inputs can collide by shifting
 *  a delimiter across a boundary. The Rust side considers the same inputs with
 *  the same exclusions; the digests are never compared across runtimes (each
 *  store is self-consistent), but the two must agree on what "the same request"
 *  means or the adapters would enforce different contracts. */
export function requestFingerprint(request: Pick<ExecutionRequest, "kind" | "workspaceId" | "payload">, protocolVersion: number = EXECUTION_PROTOCOL_VERSION): string {
  const hash = createHash("sha256");
  /** Length-prefixed, exactly as `runtime-rs/src/fingerprint.rs` frames it:
   *  an 8-byte big-endian length followed by the bytes. */
  const field = (bytes: Buffer) => {
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(bytes.length));
    hash.update(length);
    hash.update(bytes);
  };
  const version = Buffer.alloc(4);
  version.writeUInt32BE(protocolVersion);
  field(version);
  field(Buffer.from(request.kind, "utf8"));
  field(Buffer.from(request.workspaceId ?? "", "utf8"));
  field(Buffer.from(canonicalJson((request.payload ?? {}) as Json), "utf8"));
  return hash.digest("hex");
}

/* --- store port (§43) --------------------------------------------------- */

/** What an atomic claim attempt observed. Exactly one concurrent caller can
 *  ever be `claimed` (§13). */
export type ExecutionClaim = { claimed: true } | { claimed: false; existing: ExecutionRecord };

/** Store failures, mapped by the caller into typed execution errors (§46/§47).
 *  An unreachable store is never "assume it's fine". */
export class ExecutionStoreUnavailableError extends Error {
  readonly kind = "UNAVAILABLE";
}
export class ExecutionRecordCorruptError extends Error {
  readonly kind = "CORRUPT";
}

/** The persistence seam (§43). The adapter talks to this, so a swap of backing
 *  storage is a new implementation rather than a rewrite of the adapter. */
export interface ExecutionRecordStorePort {
  claim(input: {
    executionId: string;
    capability: string;
    requestFingerprint: string;
    protocolVersion: number;
    idempotencyClass: IdempotencyClass;
  }): Promise<ExecutionClaim>;
  load(executionId: string): Promise<ExecutionRecord | null>;
  complete(executionId: string, state: Exclude<ExecutionRecordState, "STARTED">, result: NonNullable<ExecutionRecord["result"]>): Promise<void>;
  /** Releases a claim whose capability provably never ran, so a later retry is
   *  not wedged behind a STARTED row nothing will ever finish. */
  abandonUnstarted(executionId: string): Promise<void>;
  /** A real round trip against the storage — never a cached constant (§45). */
  isReady(): Promise<boolean>;
}

/* --- helpers shared by the adapter -------------------------------------- */

export function recordStateForStatus(status: ExecutionStatus): Exclude<ExecutionRecordState, "STARTED"> {
  return status;
}

export function statusForRecordState(state: Exclude<ExecutionRecordState, "STARTED">): ExecutionStatus {
  return state;
}
