import type { Json } from "../domain/types.ts";
import type { JobFailureCategory } from "../domain/runtime-types.ts";

/* ---------------------------------------------------------------------------
 * ExecutionRuntimePort — the transport-neutral execution boundary (Phase D
 * Slice 9 §5). The control plane (workflows, agent runtime, governance,
 * background jobs) stays authoritative in TypeScript; everything below this
 * port is replaceable execution muscle — an in-process TS adapter today, a
 * Rust gRPC worker behind the identical interface tomorrow.
 *
 * Everything crossing this boundary is plain serializable JSON: no callbacks,
 * no Node handles, no closures, no framework state (§6). That is what makes
 * "same request, different runtime" honest rather than aspirational.
 * ------------------------------------------------------------------------- */

/** Wire/contract version. Bumped only on an incompatible change to the
 *  request/result shapes or capability semantics (§15). Both adapters and the
 *  Rust worker assert on this — a mismatch is refused, never guessed at. */
export const EXECUTION_PROTOCOL_VERSION = 1;

/** Capability ids implemented today. Deliberately tiny (§16/§23): a registry,
 *  not a 40-arm `switch`. Add an id here only when a real implementation
 *  exists on at least one adapter.
 *
 *  - `hash.files`  — content hash (sha256) over workspace-scoped files. Pure,
 *    non-effectful, trivially parity-checkable between runtimes.
 *  - `repository.scan` — bounded read-only structural inspection of a
 *    workspace subtree (Slice 12). Pure: it reads directory METADATA only and
 *    opens no file, so no file's contents can reach its output. Implemented on
 *    BOTH adapters against the same semantic contract (§53).
 *  - `process.exec` — runs ONE allowlisted executable with structured argv
 *    under real process-group supervision (Slice 13). NON_IDEMPOTENT: a
 *    process may write files, touch caches or reach the network, and the
 *    execution layer cannot prove otherwise. Implemented on the RUST adapter
 *    ONLY; the local TS adapter refuses it with a typed
 *    `UNSUPPORTED_CAPABILITY` rather than reimplementing process supervision a
 *    second time (§53/§54) — two independent implementations of signal
 *    escalation and process-group termination is two chances to get it wrong,
 *    and health/registry report the asymmetry truthfully rather than silently
 *    falling back.
 *
 *    It is deliberately NOT wired into any BackgroundJob or ToolExecution path
 *    (§50/§51/§75). It is reachable through `ExecutionRuntimePort` directly —
 *    for infrastructure and tests — and is not exposed as an unrestricted
 *    terminal tool an agent could drive with an arbitrary spec. A future
 *    constrained mapping (a `test.run`-shaped capability with a fixed argv
 *    template) is the intended product path.
 *  - `test.delay`  — TEST SEAM ONLY (§52). A cancellable/interruptible sleep
 *    that exists solely to prove cancellation and timeout plumbing end to
 *    end. It performs no work and produces no business output; it is never
 *    reachable from a tool, skill, workflow, or job handler.
 *  - The `git.*` family (Slice 14) — five narrow, TYPED Git operations, and
 *    deliberately not generic shell access to git. `git.worktree.create` and
 *    `git.worktree.remove` have real filesystem effects and are
 *    NON_IDEMPOTENT; `git.status`, `git.diff`, `git.patch.validate` and
 *    `git.worktree.reconcile` are genuinely read-only and PURE. Like
 *    `process.exec`, they are implemented on the RUST adapter ONLY — the local
 *    TS adapter refuses them with a typed `UNSUPPORTED_CAPABILITY`.
 *
 *    That asymmetry is a deliberate repeat of the Slice 13 decision, for a
 *    stronger reason here: the security of these capabilities rests on a
 *    specific, MEASURED set of git hardening flags (see
 *    `runtime-rs/src/capabilities/git/policy.rs`). Two independent
 *    implementations of that hardening would be two chances to get it subtly
 *    wrong, and the weaker one would be the one that mattered. One real
 *    implementation, with the asymmetry reported truthfully by health, is
 *    safer than two that must agree.
 *
 *    Note what is absent and stays absent: there is no `git.push`,
 *    `git.commit`, `git.merge`, `git.resetHard`, `git.clean`,
 *    `git.remote.setUrl` or `git.patch.apply`. Publishing an agent's work is
 *    merge-governance territory, and this slice deliberately cannot do it. */
export const EXECUTION_KINDS = [
  "hash.files",
  "repository.scan",
  "process.exec",
  "git.worktree.create",
  "git.worktree.remove",
  "git.worktree.reconcile",
  "git.status",
  "git.diff",
  "git.patch.validate",
  // Commits an approved patch on a new branch. No checkout, no remote.
  "git.branch.create",
  // Reads that commit back, to build the same one at a code host.
  "git.branch.read",
  // Read-only code intelligence. Rust-only, like the Git family: one index,
  // not two implementations that must agree.
  "code.query",
  // Changes files of one agent worktree, all or none.
  "code.edit",
  // Fetches the packages a lock file names, for later sandboxes to read.
  "environment.prepare",
  "test.delay",
] as const;
export type ExecutionKind = (typeof EXECUTION_KINDS)[number];

export function isExecutionKind(value: string): value is ExecutionKind {
  return (EXECUTION_KINDS as readonly string[]).includes(value);
}

/** Correlation only — never authority. A runtime receives an ALREADY
 *  authorized request (§8): these ids let the control plane stitch an
 *  execution back to the run/tool/job that caused it, they do not grant the
 *  runtime permission to do anything. */
export interface ExecutionMetadata {
  agentRunId?: string;
  toolExecutionId?: string;
  backgroundJobId?: string;
  /** Whose turn comes first when the machine has no room for everything. */
  priority?: number;
  /** Whose work it is. Owners take turns. */
  owner?: string;
}

export interface ExecutionRequest {
  /** Caller-generated, stable across transport retries (§35/§37). */
  executionId: string;
  kind: ExecutionKind;
  /** Logical workspace handle. The control plane — never the agent, never
   *  Rust — maps this to an authorized filesystem root (§27). */
  workspaceId?: string;
  payload: Record<string, Json>;
  /** Real, enforced deadline on both adapters. Memory/CPU limits are
   *  deliberately ABSENT from this contract: no runtime here enforces them
   *  today, and a declared-but-ignored limit is worse than no limit — it
   *  reads as a guarantee the system does not provide. They belong here only
   *  when a capability that actually spawns a process implements them. */
  timeoutMs?: number;
  metadata?: ExecutionMetadata;
  /** Receives process output while the execution runs. A view only: an adapter
   *  may never call it, chunks can be lost (`droppedBytes`) or, after a
   *  transport retry, repeat. The result is the complete answer. */
  onOutput?: (chunk: ExecutionOutputChunk) => void;
}

export interface ExecutionOutputChunk {
  stream: "stdout" | "stderr";
  /** May end inside a line or a character. */
  data: Uint8Array;
  droppedBytes: number;
}

export type ExecutionStatus = "SUCCEEDED" | "FAILED" | "CANCELLED" | "TIMED_OUT";

/** Failure codes an adapter may return. Mapped into the EXISTING
 *  JobFailureCategory taxonomy by `executionFailureCategory` (§33) — this
 *  slice adds no competing retry enum. */
export const EXECUTION_ERROR_CODES = [
  "INVALID_INPUT",
  "INVALID_PATH",
  "UNSUPPORTED_CAPABILITY",
  "WORKSPACE_NOT_FOUND",
  "RESOURCE_BUSY",
  "TIMED_OUT",
  "CANCELLED",
  "PROVIDER_UNAVAILABLE",
  "PROTOCOL_VERSION_MISMATCH",
  "INTERNAL",

  /* --- idempotency (Phase D Slice 10) ---------------------------------- */
  /** The executionId was already used for a DIFFERENT request (§11). Neither
   *  the old result nor a new execution is produced. */
  "EXECUTION_ID_CONFLICT",
  /** Another caller currently owns this executionId (§12). Nothing ran. */
  "EXECUTION_IN_PROGRESS",
  /** A previous run of this executionId was interrupted before its outcome was
   *  recorded, and its capability is not safe to re-run (§17/§19). */
  "EXECUTION_OUTCOME_UNKNOWN",
  /** The durable execution store could not be reached. Execution is refused
   *  rather than run unprotected (§46). */
  "EXECUTION_STORE_UNAVAILABLE",
  /** A stored execution record exists but cannot be decoded (§47). */
  "EXECUTION_RECORD_CORRUPT",

  /* --- sandbox (Phase D Slice 15) --------------------------------------
   * These three were enforced by the Rust worker from Slice 15 onward but were
   * never added to THIS union, so `executionFailureCategory` classified them
   * through its `default` and a caller matching on the union could not name
   * them at all. Slice 16's tool layer needs to tell "the kernel killed this
   * for using too much memory" apart from "the sandbox could not be
   * established", so they are declared here — the codes themselves are
   * unchanged, only now speakable. */

  /** Isolation could not be established, so NOTHING RAN. The fail-closed code:
   *  returned INSTEAD OF, never alongside, running a process unsandboxed. */
  "SANDBOX_UNAVAILABLE",
  /** The process was terminated by the kernel for exceeding its cgroup memory
   *  ceiling (`memory.max`). It really ran; it was really killed. */
  "MEMORY_LIMIT_EXCEEDED",
  /** The kernel refused a fork because the sandbox's `pids.max` was reached. */
  "PROCESS_LIMIT_EXCEEDED",
  /** The process wrote more than its profile allows, or the disk was nearly
   *  full. In the second case it may not have started. */
  "DISK_LIMIT_EXCEEDED",

  /* --- governed developer tools (Phase D Slice 16) --------------------- */
  /** A supervised process really RAN, was really measured, and exited with a
   *  non-zero code.
   *
   *  Kept distinct from `INVALID_INPUT` — which it previously shared —
   *  because the two mean opposite things. `INVALID_INPUT` says "the request
   *  was refused and nothing ran"; this says "your command ran and reported
   *  failure". A tool layer that cannot tell them apart cannot tell a red test
   *  suite from a denied sandbox, and must not guess.
   *
   *  The result still arrives with `status: "FAILED"` (Slice 13's rule is
   *  unchanged — a non-zero exit is never a success), but the measured
   *  `ProcessExecOutput` is carried in `output` alongside the error, so the
   *  evidence survives. */
  "PROCESS_EXIT_NONZERO",
] as const;
export type ExecutionErrorCode = (typeof EXECUTION_ERROR_CODES)[number];

export interface ExecutionError {
  code: ExecutionErrorCode;
  message: string;
}

/** Only measured values appear here. `peakMemoryBytes` is deliberately
 *  absent: nothing in this slice measures process memory, and reporting an
 *  unmeasured gauge would be fabricated telemetry (§31). It is added when
 *  something actually samples it. */
export interface ExecutionMetrics {
  durationMs: number;
  /** Part of it that was spent waiting for room on the machine. */
  queuedMs?: number;
}

export interface ExecutionResult {
  executionId: string;
  status: ExecutionStatus;
  output?: Record<string, Json>;
  error?: ExecutionError;
  metrics?: ExecutionMetrics;
}

/** The machine as the worker sees it, in bytes and cores. */
export interface MachineResources {
  memoryTotal: number;
  memoryAvailable: number;
  /** Percent of the last ten seconds in which something waited for memory. */
  memoryPressure: number;
  cores: number;
  memoryReserved: number;
  coresReserved: number;
  running: number;
  waiting: number;
}

export interface ExecutionRuntimeHealth {
  /** Null when the runtime lets everything in. */
  resources?: MachineResources | null;
  ready: boolean;
  activeExecutions: number;
  capacity: number;
  version: string;
  protocolVersion: number;
  /** Capability ids this runtime can actually serve (§44) — the adapter
   *  checks this before sending, rather than discovering unsupported work by
   *  way of an error. */
  capabilities: string[];
  /** Result of a REAL round trip against the durable execution-record store
   *  (Slice 10 §45), never a constant. `ready` above follows it: a runtime
   *  that cannot deduplicate cannot safely accept work. */
  executionStoreReady?: boolean;
}

/** One boundary, three verbs (§5). Resist growing this: new work is a new
 *  capability id, not a new method.
 *
 *  Slice 10 note (§25): idempotency deliberately did NOT add a fourth verb.
 *  There is no `executeIdempotently()` — deduplication is part of what
 *  `execute` means, not a caller's opt-in. A caller that could opt out would
 *  eventually be a caller that forgot to opt in. */
export interface ExecutionRuntimePort {
  /** Adapter identity for logs/telemetry/UI — e.g. "local-ts", "rust-grpc". */
  readonly id: string;
  execute(request: ExecutionRequest): Promise<ExecutionResult>;
  cancel?(executionId: string): Promise<void>;
  health?(): Promise<ExecutionRuntimeHealth>;
  /** Types into a terminal, or changes its size. False when it is not there. */
  input?(executionId: string, input: TerminalInput): Promise<boolean>;
  /** Passes on the output that is kept and all that follows, until the execution
   *  ends. For a caller that did not start it, such as after a restart. */
  watch?(executionId: string, onOutput: NonNullable<ExecutionRequest["onOutput"]>, timeoutMs: number): Promise<void>;
}

export interface TerminalInput {
  data?: Uint8Array;
  size?: { cols: number; rows: number };
}

/* --- Failure mapping (§33) -------------------------------------------- */

/** Maps an execution failure into the EXISTING job retry taxonomy. Retry
 *  policy itself stays owned by BackgroundJob/RuntimeSupervisor (§34) — this
 *  only classifies, it never decides to retry. */
export function executionFailureCategory(code: ExecutionErrorCode): JobFailureCategory {
  switch (code) {
    case "TIMED_OUT":
      return "TIMEOUT";
    case "PROVIDER_UNAVAILABLE":
      return "PROVIDER_UNAVAILABLE";
    case "RESOURCE_BUSY":
      return "TRANSIENT";
    case "INVALID_INPUT":
    case "INVALID_PATH":
    case "UNSUPPORTED_CAPABILITY":
    case "WORKSPACE_NOT_FOUND":
    case "PROTOCOL_VERSION_MISMATCH":
      // Identical input can never succeed on retry — a config/contract fix is
      // required, not a timer.
      return "INVALID_INPUT";
    case "SANDBOX_UNAVAILABLE":
    case "MEMORY_LIMIT_EXCEEDED":
    case "PROCESS_LIMIT_EXCEEDED":
    case "DISK_LIMIT_EXCEEDED":
      // None of these become permissible by waiting. A host that cannot
      // isolate now will not a moment later; an identical workload under an
      // identical ceiling exhausts it identically. Re-running is exactly what
      // must not happen — a generic job retry would repeatedly re-OOM the host.
      return "INVALID_INPUT";
    case "PROCESS_EXIT_NONZERO":
      // The command ran and reported failure. Re-running the identical command
      // against the identical tree produces the identical failure, so this is
      // never a timer's problem — something must change first. Classified as
      // INVALID_INPUT for the same reason every other never-retryable failure
      // is: it is the existing taxonomy's "do not retry, fix something" bucket,
      // and this slice adds no competing retry enum.
      return "INVALID_INPUT";
    case "CANCELLED":
      return "TRANSIENT";
    case "INTERNAL":
      return "WORKER_CRASH";

    /* --- idempotency (Slice 10) --------------------------------------- */
    case "EXECUTION_IN_PROGRESS":
      // Another caller owns this exact execution right now. Waiting and asking
      // again is the correct response, which is what TRANSIENT means here.
      return "TRANSIENT";
    case "EXECUTION_STORE_UNAVAILABLE":
      // The runtime is degraded, not the request. Retrying the SAME
      // executionId once storage recovers is safe and correct.
      return "PROVIDER_UNAVAILABLE";
    case "EXECUTION_ID_CONFLICT":
      // Reusing an id for a different request is a caller bug. No amount of
      // retrying fixes it; a new executionId is required.
      return "INVALID_INPUT";
    case "EXECUTION_OUTCOME_UNKNOWN":
    case "EXECUTION_RECORD_CORRUPT":
      // Deliberately NOT retryable. Both mean "this runtime cannot tell you
      // whether the effect happened". Retrying is precisely the wrong move:
      // it risks the duplicate effect the whole slice exists to prevent. These
      // need reconciliation, so they are classified as terminal and surface to
      // an operator rather than being quietly re-attempted.
      return "INVALID_INPUT";
  }
}

/* --- Observability (§39) ---------------------------------------------- */

export const EXECUTION_RUNTIME_EVENTS = [
  "execution.runtime.requested",
  "execution.runtime.started",
  "execution.runtime.completed",
  "execution.runtime.failed",
  "execution.runtime.cancelled",
] as const;
export type ExecutionRuntimeEvent = (typeof EXECUTION_RUNTIME_EVENTS)[number];

export function executionEventForStatus(status: ExecutionStatus): ExecutionRuntimeEvent {
  if (status === "SUCCEEDED") return "execution.runtime.completed";
  if (status === "CANCELLED") return "execution.runtime.cancelled";
  return "execution.runtime.failed";
}

/* --- Capability payload shapes ---------------------------------------- */

/** hash.files payload. `paths` are workspace-RELATIVE by contract; an
 *  absolute path or a `..` segment is refused by both adapters (§28). */
export interface HashFilesPayload {
  paths: string[];
  algorithm?: "sha256";
}

export interface HashFilesEntry {
  path: string;
  sha256: string;
  sizeBytes: number;
}

/** Result of hash.files: per-file digests plus one order-independent
 *  aggregate over the set, so parity between runtimes is a single equality
 *  check rather than a list diff. */
export interface HashFilesOutput {
  algorithm: string;
  fileCount: number;
  totalBytes: number;
  aggregateSha256: string;
  entries: HashFilesEntry[];
}

/** repository.scan payload (Slice 12 §21).
 *
 *  `path` is workspace-RELATIVE by contract, subject to the same containment
 *  rules as hash.files. Every field is optional and every default is
 *  conservative — notably `includeHidden` defaults to FALSE, which is a
 *  security decision rather than a convenience one: dotfiles are where
 *  secret-bearing material lives (`.env`, `.npmrc`, `.aws/`, `.ssh/`). */
export interface RepositoryScanPayload {
  path?: string;
  /** Scan root is depth 0; its direct children are depth 1. */
  maxDepth?: number;
  includeHidden?: boolean;
  /** Entry budget. Reaching it stops traversal and sets `truncated`. */
  maxEntries?: number;
}

export interface RepositoryScanLargestFile {
  /** Relative to the SCAN root, not the workspace root. */
  path: string;
  sizeBytes: number;
}

export interface RepositoryScanTopLevelEntry {
  name: string;
  kind: "file" | "directory" | "other";
}

/** One filesystem error on a single entry. Carries a workspace-relative path
 *  and a coarse stable reason — never the raw OS message, which would embed
 *  the host's absolute directory layout. */
export interface RepositoryScanError {
  path: string;
  reason: "permission-denied" | "not-found" | "unreadable";
}

/** Result of repository.scan. Every list is BOUNDED and deterministically
 *  ordered, so the response size is a function of the limits rather than of
 *  the tree's size, and the same tree always produces the same bytes. */
export interface RepositoryScanOutput {
  /** The scan root, workspace-relative. `""` is the workspace root itself —
   *  never an absolute host path. */
  root: string;
  files: number;
  directories: number;
  totalBytes: number;
  /** Lowercased extension (no dot) to file count; `""` for no extension. */
  extensions: Record<string, number>;
  largestFiles: RepositoryScanLargestFile[];
  topLevelEntries: RepositoryScanTopLevelEntry[];
  /** True when ANY bound was hit — the entry budget, the depth limit stopping
   *  a real descent, or a bounded list dropping a candidate. Truthful, never
   *  quietly false. */
  truncated: boolean;
  errors: RepositoryScanError[];
  /** Total errors, which may exceed `errors.length` once that list is capped. */
  errorCount: number;
}

/* --- process.exec (Slice 13 §9) ---------------------------------------- */

/** The `process.exec` payload.
 *
 *  Note what is ABSENT, and why the absences are the contract (§32/§33/§34):
 *
 *  - **No shell string and no `shell` flag.** argv is structured, always. A
 *    command is `{program, args}`; it is never joined into a string and never
 *    handed to `sh -c`. Shell metacharacters in an argument therefore stay
 *    literal, which is asserted against a real process.
 *  - **No `cpuTimeMs`, no `memoryMb`.** This slice enforces neither, and a
 *    declared-but-unenforced limit reads as a guarantee the runtime does not
 *    provide — the same discipline that kept `resourceLimits` and
 *    `peakMemoryBytes` out of the Slice 9 contract. They belong here when a
 *    real `RLIMIT_*` implementation exists to back them.
 *  - **No `networkAllowed`.** The runtime does not confine a subprocess's
 *    network access, so it does not offer a field implying it might.
 *
 *  The Rust side parses this with `deny_unknown_fields`, so passing any of the
 *  above is a hard refusal rather than a silently ignored field. */
/** A server the worker knows, or a program of the worktree that is started first
 *  and has to listen on `port`, when one is given, before the next begins. */
export type ExecutionService = "postgres" | "redis" | { name: string; program: string; args?: string[]; port?: number; environment?: Record<string, string> };

export interface ProcessExecPayload {
  /** A registered executable ALIAS resolved at worker startup — never a path.
   *  An absolute path is refused rather than resolved (§11/§47). */
  program: string;
  /** Structured argv, passed verbatim to the program. */
  args?: string[];
  /** Workspace-RELATIVE. Omitted means the workspace ROOT — never the Rust
   *  worker's own working directory (§13). Traversal, absolute paths and
   *  symlink escapes are all refused. */
  workingDirectory?: string;
  /** Caller-requested environment. Every name is checked against an explicit
   *  allowlist; an unknown name is REFUSED, never silently dropped (§16/§18).
   *  The child's environment is otherwise built from nothing: the worker's own
   *  environment is never inherited, in whole or in part. */
  environment?: Record<string, string>;
  /** What the worker runs beside the program, in the program's own sandbox. */
  services?: ExecutionService[];
  /** Runs the program on a terminal of this size. Only the `shell` may, with the
   *  TERMINAL profile; input comes through `ExecutionRuntimePort.input`. */
  terminal?: { cols: number; rows: number; idleMs?: number };
  /** The process's own budget. The EFFECTIVE timeout is the MINIMUM of this
   *  and the execution deadline (§24) — this never extends a deadline. */
  timeoutMs?: number;
  /** Bytes retained per stream. Output past the limit is discarded while the
   *  pipe keeps draining, so a noisy process is truncated, never deadlocked. */
  stdoutLimitBytes?: number;
  stderrLimitBytes?: number;
  /** Text the program reads from stdin, at most 256 KiB. Absent means closed. */
  stdin?: string;
  /** Which NAMED sandbox profile to run under (Slice 15). A name, never a set
   *  of limits: the control plane selects a reviewed posture, it does not
   *  compose one. An unknown name is a typed refusal at the worker, never a
   *  fallback to a default, so a typo cannot silently widen isolation. Absent
   *  means the tightest profile (`READ_ONLY_ANALYSIS`).
   *
   *  Present on the payload — rather than on `ExecutionRequest` — because the
   *  profile confines a PROCESS, and `process.exec` is the only capability that
   *  starts one. Putting it on the request would imply the other capabilities
   *  honour it, which they have no process to apply it to. */
  sandboxProfile?: string;
}

/** How a supervised process ended. Four genuinely different outcomes: someone
 *  reconciling an effect needs to know whether the program chose to exit, was
 *  cut off by a deadline, was cancelled, or was killed by something else. */
export type ProcessTermination = "EXITED" | "CANCELLED" | "TIMED_OUT" | "SIGNALLED";

/** Result of a `process.exec` that ran to a clean exit.
 *
 *  A NONZERO exit is NOT returned here: it is a FAILED execution carrying
 *  `PROCESS_EXIT_NONZERO` (§41/§82). That is deliberate — a caller who had to
 *  inspect `exitCode` to discover a build failed would eventually forget to,
 *  and a failed command would be recorded as a successful execution. */
export interface ProcessExecOutput {
  exitCode: number | null;
  /** The signal that killed it, when one did. */
  signal: number | null;
  stdout: string;
  stderr: string;
  /** Truthful, never optimistically false — set only when bytes were really
   *  discarded. */
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  /** What the child actually WROTE, including bytes discarded past the limit,
   *  so "how noisy was this" stays answerable after truncation. */
  stdoutBytes: number;
  stderrBytes: number;
  durationMs: number;
  termination: ProcessTermination;
}

/* --- the Git family (Slice 14 §9/§19/§20/§21/§26) ----------------------- */

/** `git.worktree.create`.
 *
 *  Note what is ABSENT and stays absent (§13): there is no path field. A
 *  caller supplies an ID, and the runtime derives the path beneath a root it
 *  owns. An agent therefore cannot nominate where a worktree lives, which is
 *  what makes containment a property of the design rather than of a check.
 *
 *  `baseCommit` is a full 40-character SHA, already resolved from a `baseRef`
 *  by the control plane (§14). The runtime refuses anything else — including
 *  `HEAD`, a branch name or an abbreviated SHA — because the pinned value is
 *  what gets persisted and later compared for staleness, and a revision
 *  expression would resolve differently at different times. */
export interface GitWorktreeCreatePayload {
  worktreeId: string;
  baseCommit: string;
}

export interface GitWorktreeCreateOutput {
  worktreeId: string;
  baseCommit: string;
  /** Relative to the runtime-owned worktree root — never an absolute host
   *  path (§6). */
  relativePath: string;
  created: boolean;
  exists: boolean;
  durationMs: number;
}

export interface GitWorktreeRemovePayload {
  worktreeId: string;
}

export interface GitWorktreeRemoveOutput {
  worktreeId: string;
  /** VERIFIED after the fact, not inferred from a zero exit code (§36). A
   *  cleanup that reported success while leaving the directory behind would
   *  accumulate disk forever. */
  removed: boolean;
  durationMs: number;
}

/** `git.worktree.reconcile` — the recovery capability (§40/§57).
 *
 *  Answers "what worktrees does Git ACTUALLY have?", so an
 *  `EXECUTION_OUTCOME_UNKNOWN` from a crashed create or remove can be resolved
 *  by OBSERVATION rather than by re-running an effectful operation. */
export interface GitWorktreeReconcilePayload {
  /** What the control plane believes exists. */
  expectedWorktreeIds: string[];
}

export interface GitWorktreeReconcileOutput {
  /** What Git really has, beneath the runtime-owned root only. A developer's
   *  own worktree elsewhere is deliberately not reported — it is none of this
   *  runtime's business and must never look like an orphan to clean up. */
  actualWorktreeIds: string[];
  /** In Git but not in the control plane: the signature of a crashed create
   *  whose record never committed. */
  orphanedWorktreeIds: string[];
  /** In the control plane but not in Git: a create that never took effect, or
   *  a removal whose record never committed. */
  missingWorktreeIds: string[];
  reconciled: boolean;
}

/** How a file appears in `git.status`. `CONFLICTED` is reported honestly
 *  rather than mapped onto MODIFIED — a patch must never be generated from a
 *  conflicted tree. */
export type GitFileState =
  | "ADDED"
  | "MODIFIED"
  | "DELETED"
  | "RENAMED"
  | "UNTRACKED"
  | "CONFLICTED";

/** Staged and unstaged are kept SEPARATE rather than collapsed (§19).
 *  CompanyOS V1 performs no agent-controlled staging, so an agent's changes
 *  are always unstaged — but a repository a human also works in can
 *  legitimately have staged content, and merging the two would misreport it. */
export interface GitStatusFile {
  path: string;
  previousPath: string | null;
  /** index-vs-HEAD. */
  staged: GitFileState | null;
  /** worktree-vs-index. Where an agent's edits appear. */
  unstaged: GitFileState | null;
}

export interface GitStatusPayload {
  worktreeId: string;
}

export interface GitStatusOutput {
  worktreeId: string;
  headCommit: string;
  /** A genuine measurement: clean means git reported no entries at all. */
  clean: boolean;
  fileCount: number;
  files: GitStatusFile[];
}

export type GitChangeType = "ADDED" | "MODIFIED" | "DELETED" | "RENAMED";

export interface GitDiffFile {
  path: string;
  previousPath: string | null;
  changeType: GitChangeType;
  /** Null for a binary file. Git reports `-` rather than a count, and a
   *  fabricated zero would be a lie about an unmeasured value (§46). */
  additions: number | null;
  deletions: number | null;
  binary: boolean;
  /** True when the file matched the secret-path policy and its CONTENT was
   *  withheld from the patch. The file is still REPORTED — a reviewer must
   *  know a `.env` was touched, they just must not receive its contents
   *  (§50). */
  contentExcluded: boolean;
}

/** `git.diff`.
 *
 *  The result INCLUDES untracked files, which a plain `git diff` was measured
 *  to omit entirely (§45). The runtime achieves that without mutating the
 *  repository's index — see the Rust module docs — which is what keeps this
 *  capability honestly PURE. */
export interface GitDiffPayload {
  worktreeId: string;
  /** When false, only the typed summary is returned. A caller that needs
   *  counts and file names should not pay for the patch body. */
  includePatch?: boolean;
}

export interface GitDiffOutput {
  baseCommit: string;
  fileCount: number;
  files: GitDiffFile[];
  /** Present only when `includePatch` was true. Bounded: exceeding the file
   *  or byte limit is a typed `PATCH_TOO_LARGE` failure, never a response
   *  carrying hundreds of megabytes. */
  patch?: string;
}

/** `git.branch.create`. `conflict` says why the patch no longer fits the
 *  checkout, when that has moved on from the base. */
export interface GitBranchCreateOutput {
  branch: string;
  commit: string;
  created: boolean;
  headCommit: string;
  staleBase: boolean;
  conflict: string | null;
}

/** `git.branch.read`. `raw` is the commit object as git stores it. */
export interface GitBranchReadOutput {
  commit: string;
  tree: string;
  parent: string;
  raw: string;
  files: ({ path: string; deleted: true } | { path: string; mode: "100644" | "100755"; content: string; deleted?: undefined })[];
}

/** `git.patch.validate` — validation ONLY.
 *
 *  There is deliberately no `git.patch.apply` (§27). `git apply --check`
 *  reports whether a patch WOULD apply and writes nothing, and it runs against
 *  a WORKTREE, never the main checkout. */
export interface GitPatchValidatePayload {
  worktreeId: string;
  patch: string;
  /** When supplied, compared with the worktree's HEAD; a mismatch is reported
   *  as `staleBase`. The AUTHORITATIVE staleness decision stays in the control
   *  plane, which knows where the repository's branch has since moved (§25). */
  baseCommit?: string;
}

export interface GitPatchValidateOutput {
  applies: boolean;
  empty: boolean;
  staleBase: boolean;
  headCommit: string;
  /** Git's own reason when the patch does not apply; null when it does. */
  reason: string | null;
}
