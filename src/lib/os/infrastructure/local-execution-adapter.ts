import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { canonicalizeWithinRoot, resolveWorkspacePath, WorkspaceRegistry } from "../application/execution-workspace.ts";
import { EXECUTION_PROTOCOL_VERSION, isExecutionKind } from "../ports/execution-runtime.ts";
import {
  CAPABILITY_IDEMPOTENCY,
  ExecutionRecordCorruptError,
  ExecutionStoreUnavailableError,
  isTerminalRecordState,
  requestFingerprint,
  safeToRerunAfterUnknownOutcome,
} from "./execution-record.ts";
import type {
  DispositionedResult,
  ExecutionRecord,
  ExecutionRecordStorePort,
} from "./execution-record.ts";
import type {
  ExecutionKind,
  ExecutionRequest,
  ExecutionResult,
  ExecutionRuntimeHealth,
  ExecutionRuntimePort,
  HashFilesEntry,
  HashFilesOutput,
  RepositoryScanError,
  RepositoryScanLargestFile,
  RepositoryScanOutput,
  RepositoryScanTopLevelEntry,
} from "../ports/execution-runtime.ts";
import type { Json } from "../domain/types.ts";

/* ---------------------------------------------------------------------------
 * LocalTsExecutionAdapter (Phase D Slice 9 §9; idempotency added in Slice 10
 * §24) — the in-process reference implementation of ExecutionRuntimePort. Real
 * work only: a real sha256 over real file bytes, a real timeout, a real
 * path-containment check, and — since Slice 10 — a real durable execution
 * record consulted before anything is dispatched.
 *
 * The local and Rust adapters deliberately enforce the SAME execution
 * guarantees (§24). If they diverged, "swap the adapter" would silently change
 * the system's safety properties, which is exactly the failure the port exists
 * to prevent.
 * ------------------------------------------------------------------------- */

export const LOCAL_ADAPTER_VERSION = "0.2.0";
export const DEFAULT_MAX_CONCURRENT_EXECUTIONS = 8;
const DEFAULT_TIMEOUT_MS = 30_000;

/* --- repository.scan bounds -------------------------------------------
 * These MUST match runtime-rs/src/capabilities/repository_scan.rs. A
 * cross-runtime contract test asserts the two adapters agree on the same
 * fixture, which is what keeps them from drifting apart silently. */
const REPO_SCAN_DEFAULT_MAX_DEPTH = 16;
const REPO_SCAN_HARD_MAX_DEPTH = 64;
const REPO_SCAN_DEFAULT_MAX_ENTRIES = 50_000;
const REPO_SCAN_HARD_MAX_ENTRIES = 200_000;
const REPO_SCAN_MAX_LARGEST = 20;
const REPO_SCAN_MAX_TOP_LEVEL = 200;
const REPO_SCAN_MAX_EXTENSIONS = 100;
const REPO_SCAN_MAX_ERRORS = 50;
const REPO_SCAN_STOP_CHECK_INTERVAL = 128;

/** Capability ids this adapter genuinely implements (Slice 13 §53/§54/§98).
 *
 *  `process.exec` is deliberately absent: process supervision lives in the
 *  Rust runtime only. Health reports exactly this list, so a caller checking
 *  capabilities before sending gets the truth rather than a promise followed
 *  by a refusal. */
const LOCAL_SUPPORTED_KINDS: readonly ExecutionKind[] = ["hash.files", "repository.scan", "test.delay"];

export interface LocalExecutionAdapterOptions {
  workspaces: WorkspaceRegistry;
  maxConcurrentExecutions?: number;
  /** Durable execution-record store (§24/§43). Required: an adapter without
   *  one cannot deduplicate, and this slice fails closed rather than running
   *  work unprotected (§46). */
  records: ExecutionRecordStorePort;
  /** Identifies this process's lifetime (§17). A STARTED record carrying a
   *  different id is one this process did not create — the crash case. */
  runtimeInstanceId: string;
}

interface CancelState {
  cancelled: boolean;
  wake?: () => void;
}

export class LocalTsExecutionAdapter implements ExecutionRuntimePort {
  readonly id = "local-ts";
  private readonly workspaces: WorkspaceRegistry;
  private readonly capacity: number;
  private active = 0;
  /** Waiters parked because capacity is full — a queue, never an unbounded
   *  spawn (§29/§30). Durable jobs already provide the outer queue; this is
   *  only the in-process guard.
   *
   *  Note what this is NOT: it is not what prevents duplicate execution. The
   *  atomic store claim is (§48). */
  private readonly waiting: (() => void)[] = [];
  private readonly cancelStates = new Map<string, CancelState>();
  private readonly records: ExecutionRecordStorePort;
  private readonly runtimeInstanceId: string;

  constructor(options: LocalExecutionAdapterOptions) {
    this.workspaces = options.workspaces;
    this.capacity = options.maxConcurrentExecutions ?? DEFAULT_MAX_CONCURRENT_EXECUTIONS;
    this.records = options.records;
    this.runtimeInstanceId = options.runtimeInstanceId;
  }

  async health(): Promise<ExecutionRuntimeHealth> {
    // A real probe of the record store (§45). A runtime that cannot
    // deduplicate cannot safely accept work, so `ready` follows it rather than
    // being a constant `true`.
    const storeReady = await this.records.isReady().catch(() => false);
    return {
      ready: storeReady,
      activeExecutions: this.active,
      capacity: this.capacity,
      version: LOCAL_ADAPTER_VERSION,
      protocolVersion: EXECUTION_PROTOCOL_VERSION,
      // What this adapter can ACTUALLY serve, not the full capability
      // taxonomy (§98). Health must be truthful: a caller that checks
      // `capabilities` before sending must not be told this runtime handles
      // `process.exec` and then be refused.
      capabilities: [...LOCAL_SUPPORTED_KINDS],
      executionStoreReady: storeReady,
    };
  }

  /** Cancels an execution by id (§49). Returns only after signalling a live
   *  execution, if there is one. An id with a stored TERMINAL record is a
   *  deterministic no-op — the work is already over. */
  async cancel(executionId: string): Promise<void> {
    const state = this.cancelStates.get(executionId);
    if (!state) return;
    state.cancelled = true;
    state.wake?.();
  }

  /** The idempotency gate (§10/§11/§12/§13/§17/§48).
   *
   *  Order matters and is the whole design: the durable claim happens BEFORE
   *  the capacity wait and before any dispatch, so a duplicate never reaches
   *  the point where it could produce a second effect. */
  async execute(request: ExecutionRequest): Promise<DispositionedResult> {
    const startedAt = Date.now();

    if (!isExecutionKind(request.kind)) {
      return refused(request, "UNSUPPORTED_CAPABILITY", `Unsupported capability: ${request.kind}`, startedAt);
    }
    // `process.exec` (Slice 13 §53/§54) and the whole `git.*` family
    // (Slice 14) are RUST-ONLY. Refused here BEFORE the durable claim, so no
    // record is written for work this adapter can never perform.
    //
    // This is a deliberate asymmetry, not an omission, and the reasoning is
    // the same in both cases: these are exactly the kinds of code where two
    // independent implementations means two chances to get it subtly wrong,
    // and where the second one silently diverging is a SECURITY bug rather
    // than a parity bug.
    //
    // For `process.exec` that code is process supervision — process-group
    // creation, SIGTERM/SIGKILL escalation across a whole tree,
    // non-deadlocking concurrent pipe drainage, reaping.
    //
    // For the Git family it is the git hardening flag set, every entry of
    // which was derived from a MEASURED escalation against a real hostile
    // repository (see runtime-rs/src/capabilities/git/policy.rs). A
    // second implementation that merely looked equivalent — that used
    // `-c diff.external=` instead of the `--no-ext-diff` flag, say — would be
    // remotely exploitable while appearing correct in review.
    //
    // So there is one implementation, in Rust, and this adapter says so
    // plainly instead of falling back.
    if (!LOCAL_SUPPORTED_KINDS.includes(request.kind)) {
      return refused(
        request,
        "UNSUPPORTED_CAPABILITY",
        `Capability ${request.kind} is implemented only by the Rust execution runtime (EXECUTION_RUNTIME=rust-grpc); the local TypeScript adapter implements neither process supervision nor hardened Git invocation.`,
        startedAt,
      );
    }
    const idempotencyClass = CAPABILITY_IDEMPOTENCY[request.kind];
    const fingerprint = requestFingerprint(request);

    // Fail closed on a store problem — including for PURE capabilities (§46).
    // Bypassing protection for "safe" work would make the protection
    // conditional, and a capability reclassified later would silently inherit
    // an unprotected path nobody re-examined.
    let claim: Awaited<ReturnType<ExecutionRecordStorePort["claim"]>>;
    try {
      claim = await this.records.claim({
        executionId: request.executionId,
        capability: request.kind,
        requestFingerprint: fingerprint,
        protocolVersion: EXECUTION_PROTOCOL_VERSION,
        idempotencyClass,
      });
    } catch (err) {
      return this.refuseStore(request, err, startedAt);
    }

    if (!claim.claimed) {
      const decision = this.resolveExisting(request, claim.existing, fingerprint, startedAt);
      if (decision) return decision;
      // Falls through only for an orphaned STARTED record whose capability is
      // replay-safe: the row is re-owned and the work genuinely re-runs.
    }

    return this.runClaimed(request, startedAt);
  }

  /** Decides what an already-present record means. Returns null ONLY for the
   *  one case that permits a dispatch: an orphaned STARTED record belonging to
   *  a capability whose declared class makes re-running provably safe. */
  private resolveExisting(
    request: ExecutionRequest,
    record: ExecutionRecord,
    fingerprint: string,
    startedAt: number,
  ): DispositionedResult | null {
    // Different request, same id: never reuse the old result and never run the
    // new one (§11). Returning the stored answer would hand a caller a result
    // for an operation it did not ask for.
    if (record.requestFingerprint !== fingerprint) {
      return {
        executionId: request.executionId,
        status: "FAILED",
        error: {
          code: "EXECUTION_ID_CONFLICT",
          message: `executionId ${request.executionId} was already used for a different request (capability ${record.capability}).`,
        },
        metrics: { durationMs: Date.now() - startedAt },
        disposition: "REFUSED",
      };
    }

    if (isTerminalRecordState(record.state)) {
      return this.replay(request, record);
    }

    // STARTED. Either a caller in THIS process still owns it, or the record
    // outlived the process that created it.
    if (record.runtimeInstanceId === this.runtimeInstanceId) {
      // Concurrent duplicate (§12). A typed IN_PROGRESS rather than
      // wait/join: joining would hold this call open for the full remaining
      // duration of work whose deadline belongs to a different caller, and
      // would need a second in-process registry of pending promises that a
      // restart makes a lie anyway. A typed answer keeps the durable record
      // the single source of truth, and the caller already owns retry policy.
      return {
        executionId: request.executionId,
        status: "FAILED",
        error: { code: "EXECUTION_IN_PROGRESS", message: `Execution ${request.executionId} is already running.` },
        metrics: { durationMs: Date.now() - startedAt },
        disposition: "IN_PROGRESS",
      };
    }

    // The owner is gone: a previous process died between claiming and
    // committing a terminal state. Whether re-running is safe is decided by
    // the capability's declared class, never by optimism (§17/§19/§21).
    if (safeToRerunAfterUnknownOutcome(record.idempotencyClass)) return null;

    return {
      executionId: request.executionId,
      status: "FAILED",
      error: {
        code: "EXECUTION_OUTCOME_UNKNOWN",
        // The start timestamp is included deliberately: reconciling an unknown
        // outcome by hand means looking at whatever the effect touched, and
        // the window it happened in is the first thing an operator needs.
        message: `Execution ${request.executionId} started at ${record.startedAt} was interrupted before its outcome was recorded; capability ${record.capability} is ${record.idempotencyClass} and will not be re-run automatically.`,
      },
      metrics: { durationMs: Date.now() - startedAt },
      disposition: "UNKNOWN_OUTCOME",
    };
  }

  /** Rebuilds a response from a stored terminal record. CANCELLED, FAILED and
   *  TIMED_OUT replay exactly as faithfully as SUCCEEDED (§28/§29/§30) — a
   *  known terminal failure is an answer, not an invitation to try again. */
  private replay(request: ExecutionRequest, record: ExecutionRecord): DispositionedResult {
    const stored = record.result;
    return {
      executionId: request.executionId,
      status: record.state as Exclude<ExecutionRecord["state"], "STARTED">,
      ...(stored?.output ? { output: stored.output } : {}),
      ...(stored?.error ? { error: stored.error } : {}),
      // The ORIGINAL execution's measured duration, not the microseconds this
      // lookup took — the caller is being told about that run.
      metrics: { durationMs: stored?.durationMs ?? 0 },
      disposition: "REPLAYED",
    };
  }

  private refuseStore(request: ExecutionRequest, err: unknown, startedAt: number): DispositionedResult {
    const corrupt = err instanceof ExecutionRecordCorruptError;
    const unavailable = err instanceof ExecutionStoreUnavailableError;
    return {
      executionId: request.executionId,
      status: "FAILED",
      error: {
        code: corrupt ? "EXECUTION_RECORD_CORRUPT" : "EXECUTION_STORE_UNAVAILABLE",
        message:
          corrupt || unavailable
            ? (err as Error).message
            : `Execution store failed: ${err instanceof Error ? err.message : String(err)}`,
      },
      metrics: { durationMs: Date.now() - startedAt },
      disposition: "REFUSED",
    };
  }

  /** Runs a claimed execution and commits its terminal record. */
  private async runClaimed(request: ExecutionRequest, startedAt: number): Promise<DispositionedResult> {
    const state: CancelState = { cancelled: false };
    this.cancelStates.set(request.executionId, state);
    await this.acquire();

    let result: ExecutionResult;
    try {
      const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const work = this.dispatch(request, state);
      // Real timeout: the losing branch is abandoned, and the cancel flag is
      // flipped so a cooperative capability actually stops rather than
      // continuing to burn the process after the caller gave up (§24).
      result = await Promise.race([
        work,
        new Promise<ExecutionResult>((resolvePromise) => {
          const timer = setTimeout(() => {
            state.cancelled = true;
            state.wake?.();
            resolvePromise(failed(request, "TIMED_OUT", `Execution exceeded ${timeoutMs}ms.`));
          }, timeoutMs);
          void work.finally(() => clearTimeout(timer));
        }),
      ]);
    } catch (err) {
      result = failed(request, "INTERNAL", err instanceof Error ? err.message : "Execution threw.");
    } finally {
      this.cancelStates.delete(request.executionId);
      this.release();
    }

    const durationMs = Date.now() - startedAt;

    // Commit BEFORE responding: if this write fails the caller must not be
    // told the work succeeded, because a retry would then find no record and
    // run it again.
    try {
      await this.records.complete(request.executionId, result.status, {
        ...(result.output ? { output: result.output } : {}),
        ...(result.error ? { error: result.error } : {}),
        durationMs,
      });
    } catch (err) {
      return {
        executionId: request.executionId,
        status: "FAILED",
        error: {
          code: "EXECUTION_STORE_UNAVAILABLE",
          message: `Execution ran but its terminal record could not be committed: ${err instanceof Error ? err.message : String(err)}`,
        },
        metrics: { durationMs },
        disposition: "REFUSED",
      };
    }

    return { ...result, metrics: { durationMs }, disposition: "NEW" };
  }

  private async dispatch(request: ExecutionRequest, state: CancelState): Promise<ExecutionResult> {
    if (request.kind === "test.delay") return this.runDelay(request, state);
    if (request.kind === "repository.scan") return this.runRepositoryScan(request, state);
    return this.runHashFiles(request, state);
  }

  /* --- capability: hash.files --------------------------------------- */

  private async runHashFiles(request: ExecutionRequest, state: CancelState): Promise<ExecutionResult> {
    const root = this.rootFor(request);
    if (!root) {
      return failed(request, "WORKSPACE_NOT_FOUND", `Unknown workspaceId: ${request.workspaceId ?? "(none)"}`);
    }

    const rawPaths = request.payload.paths;
    if (!Array.isArray(rawPaths) || rawPaths.some((p) => typeof p !== "string")) {
      return failed(request, "INVALID_INPUT", "payload.paths must be an array of strings.");
    }
    const algorithm = (request.payload.algorithm as string | undefined) ?? "sha256";
    if (algorithm !== "sha256") {
      return failed(request, "INVALID_INPUT", `Unsupported algorithm: ${algorithm}`);
    }

    const entries: HashFilesEntry[] = [];
    let totalBytes = 0;
    for (const path of rawPaths as string[]) {
      if (state.cancelled) return cancelled(request);

      const resolved = resolveWorkspacePath(root, path);
      if (!resolved.ok) {
        return failed(request, "INVALID_PATH", `Path outside workspace or malformed: ${path} (${resolved.reason})`);
      }
      const real = await canonicalizeWithinRoot(root, resolved.absolutePath);
      if (!real) {
        return failed(request, "INVALID_PATH", `Path is not a readable file inside the workspace: ${path}`);
      }
      const info = await stat(real);
      if (!info.isFile()) {
        return failed(request, "INVALID_PATH", `Not a regular file: ${path}`);
      }
      const digest = await sha256File(real);
      entries.push({ path, sha256: digest, sizeBytes: info.size });
      totalBytes += info.size;
    }

    if (state.cancelled) return cancelled(request);

    const output: HashFilesOutput = {
      algorithm: "sha256",
      fileCount: entries.length,
      totalBytes,
      aggregateSha256: aggregateHash(entries),
      entries,
    };
    return { executionId: request.executionId, status: "SUCCEEDED", output: output as unknown as Record<string, Json> };
  }

  /* --- capability: repository.scan ----------------------------------- */

  /** Bounded read-only structural inspection of a workspace subtree (Slice 12).
   *
   *  This is the TypeScript half of a genuine two-runtime capability, not a
   *  simplified stand-in: the bounds, the defaults, the ordering rules, the
   *  hidden-file policy, the symlink handling and the output field names all
   *  match `runtime-rs/src/capabilities/repository_scan.rs`, and a
   *  cross-runtime contract test asserts the two agree on the same fixture.
   *
   *  Parity was chosen over "Rust only" because the security-critical part —
   *  path containment — is NOT duplicated here: `resolveWorkspacePath` plus
   *  `canonicalizeWithinRoot` in `execution-workspace.ts` is the same
   *  two-stage lexical-then-canonical check `hash.files` already uses on this
   *  adapter, and the mirror of what `workspace.rs` does on the Rust side.
   *  There is no second path-security implementation in either runtime.
   *
   *  Like the Rust implementation it opens NO file: only directory entries and
   *  their metadata are read, so no file's contents can reach the output. */
  private async runRepositoryScan(request: ExecutionRequest, state: CancelState): Promise<ExecutionResult> {
    const root = this.rootFor(request);
    if (!root) {
      return failed(request, "WORKSPACE_NOT_FOUND", `Unknown workspaceId: ${request.workspaceId ?? "(none)"}`);
    }

    const payload = request.payload as Record<string, Json>;
    // Unknown fields are refused rather than silently ignored, matching the
    // Rust side's `deny_unknown_fields`: a misspelled `maxDepth` must not
    // yield a defaulted scan whose numbers answer a different question.
    const known = new Set(["path", "maxDepth", "includeHidden", "maxEntries"]);
    for (const key of Object.keys(payload)) {
      if (!known.has(key)) return failed(request, "INVALID_INPUT", `Unknown field: ${key}`);
    }

    const rawPath = payload.path;
    if (rawPath !== undefined && typeof rawPath !== "string") {
      return failed(request, "INVALID_INPUT", "payload.path must be a string.");
    }
    const maxDepth = boundedInt(payload.maxDepth, REPO_SCAN_DEFAULT_MAX_DEPTH, REPO_SCAN_HARD_MAX_DEPTH);
    if (maxDepth === null) return failed(request, "INVALID_INPUT", "payload.maxDepth must be a non-negative integer.");
    const maxEntries = boundedInt(payload.maxEntries, REPO_SCAN_DEFAULT_MAX_ENTRIES, REPO_SCAN_HARD_MAX_ENTRIES);
    if (maxEntries === null || maxEntries === 0) {
      return failed(request, "INVALID_INPUT", "payload.maxEntries must be a positive integer.");
    }
    const rawHidden = payload.includeHidden;
    if (rawHidden !== undefined && typeof rawHidden !== "boolean") {
      return failed(request, "INVALID_INPUT", "payload.includeHidden must be a boolean.");
    }
    const includeHidden = rawHidden ?? false;

    // Resolve the scan root through the SAME containment machinery hash.files
    // uses: lexical first, then canonicalized so an in-workspace symlink
    // aimed outside is caught.
    const relativeRoot = (rawPath ?? "").trim();
    let scanRoot = root;
    if (relativeRoot !== "" && relativeRoot !== ".") {
      const resolved = resolveWorkspacePath(root, relativeRoot);
      if (!resolved.ok) {
        return failed(request, "INVALID_PATH", `Path outside workspace or malformed: ${relativeRoot} (${resolved.reason})`);
      }
      const real = await canonicalizeWithinRoot(root, resolved.absolutePath);
      if (!real) {
        return failed(request, "INVALID_PATH", `Path is not a readable directory inside the workspace: ${relativeRoot}`);
      }
      scanRoot = real;
    }
    const rootInfo = await stat(scanRoot).catch(() => null);
    if (!rootInfo?.isDirectory()) {
      return failed(request, "INVALID_PATH", `Not a directory: ${relativeRoot === "" ? "(workspace root)" : relativeRoot}`);
    }

    // Streaming accumulation, never a full in-memory tree: counters plus a
    // capped largest-files list maintained as the walk proceeds.
    const extensions: Record<string, number> = {};
    const largest: RepositoryScanLargestFile[] = [];
    const topLevel: RepositoryScanTopLevelEntry[] = [];
    const errors: RepositoryScanError[] = [];
    let files = 0;
    let directories = 0;
    let totalBytes = 0;
    let errorCount = 0;
    let truncated = false;
    let entriesSeen = 0;

    const recordError = (path: string, reason: RepositoryScanError["reason"]): void => {
      errorCount++;
      if (errors.length < REPO_SCAN_MAX_ERRORS) errors.push({ path, reason });
      else truncated = true;
    };

    const frontier: { dir: string; prefix: string; depth: number }[] = [
      { dir: scanRoot, prefix: "", depth: 0 },
    ];

    while (frontier.length > 0) {
      const { dir, prefix, depth } = frontier.pop()!;
      if (state.cancelled) return cancelled(request);

      let dirEntries;
      try {
        dirEntries = await readdir(dir, { withFileTypes: true });
      } catch (err) {
        recordError(prefix === "" ? "." : prefix, classifyFsError(err));
        continue;
      }

      for (const entry of dirEntries) {
        if (entriesSeen >= maxEntries) {
          // The budget stops the WORK, not just the report.
          truncated = true;
          return scanResult();
        }
        if (entriesSeen % REPO_SCAN_STOP_CHECK_INTERVAL === 0 && state.cancelled) return cancelled(request);

        const name = entry.name;
        if (!includeHidden && name.startsWith(".")) continue;

        entriesSeen++;
        const relative = prefix === "" ? name : `${prefix}/${name}`;
        const absolute = join(dir, name);

        // lstat, NOT stat: a symlink is described as what it is rather than
        // followed, so a link cannot pull sizes in from outside the workspace
        // or turn a bounded walk into a cyclic one.
        let info;
        try {
          info = await lstat(absolute);
        } catch (err) {
          recordError(relative, classifyFsError(err));
          continue;
        }

        const kind: RepositoryScanTopLevelEntry["kind"] = info.isDirectory()
          ? "directory"
          : info.isFile()
            ? "file"
            : "other";

        if (depth === 0) {
          if (topLevel.length < REPO_SCAN_MAX_TOP_LEVEL) topLevel.push({ name, kind });
          else truncated = true;
        }

        if (info.isDirectory()) {
          directories++;
          if (depth < maxDepth) frontier.push({ dir: absolute, prefix: relative, depth: depth + 1 });
          else truncated = true;
        } else if (info.isFile()) {
          files++;
          totalBytes += info.size;

          // A leading dot is the hidden marker, not an extension: `.env` has
          // no extension, `.env.local` has `local`.
          const dot = name.lastIndexOf(".");
          const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
          if (Object.keys(extensions).length < REPO_SCAN_MAX_EXTENSIONS || ext in extensions) {
            extensions[ext] = (extensions[ext] ?? 0) + 1;
          } else {
            truncated = true;
          }

          if (largest.length < REPO_SCAN_MAX_LARGEST || info.size > largest[largest.length - 1]!.sizeBytes) {
            largest.push({ path: relative, sizeBytes: info.size });
            // Total order: size descending, then path ascending, so equal
            // sizes never swap between runs.
            largest.sort((a, b) => b.sizeBytes - a.sizeBytes || byteCompare(a.path, b.path));
            largest.length = Math.min(largest.length, REPO_SCAN_MAX_LARGEST);
          }
        }
        // Anything else counts as a seen entry and appears in topLevelEntries
        // as `other`, but contributes to neither files nor bytes.
      }
    }

    return scanResult();

    function scanResult(): ExecutionResult {
      // Plain codepoint comparison, NOT localeCompare: localeCompare is
      // locale-dependent and case-folding, so it orders `escape-link` before
      // `Makefile` while Rust's byte ordering does the opposite. The
      // cross-runtime contract test caught exactly that divergence. Byte order
      // is the deterministic choice and is what `Ord for str` gives on the
      // Rust side.
      topLevel.sort((a, b) => byteCompare(a.name, b.name));
      errors.sort((a, b) => byteCompare(a.path, b.path) || byteCompare(a.reason, b.reason));
      // Key-sorted so the serialized object matches the Rust BTreeMap.
      const sortedExtensions: Record<string, number> = {};
      for (const key of Object.keys(extensions).sort()) sortedExtensions[key] = extensions[key]!;

      const output: RepositoryScanOutput = {
        root: relativeRoot === "." ? "" : relativeRoot,
        files,
        directories,
        totalBytes,
        extensions: sortedExtensions,
        largestFiles: largest,
        topLevelEntries: topLevel,
        truncated,
        errors,
        errorCount,
      };
      return {
        executionId: request.executionId,
        status: "SUCCEEDED",
        output: output as unknown as Record<string, Json>,
      };
    }
  }

  /* --- capability: test.delay (TEST SEAM, §52) ----------------------- */

  /** Exists only to prove cancellation/timeout plumbing across the port and
   *  the gRPC wire. It computes nothing and is not reachable from any tool,
   *  skill, workflow, or production job handler. */
  private async runDelay(request: ExecutionRequest, state: CancelState): Promise<ExecutionResult> {
    const ms = Number(request.payload.delayMs ?? 0);
    if (!Number.isFinite(ms) || ms < 0) {
      return failed(request, "INVALID_INPUT", "payload.delayMs must be a non-negative number.");
    }
    const interrupted = await new Promise<boolean>((resolvePromise) => {
      const timer = setTimeout(() => resolvePromise(false), ms);
      state.wake = () => {
        clearTimeout(timer);
        resolvePromise(true);
      };
    });
    state.wake = undefined;
    if (interrupted || state.cancelled) return cancelled(request);
    return { executionId: request.executionId, status: "SUCCEEDED", output: { delayedMs: ms } };
  }

  /* --- capacity ------------------------------------------------------ */

  private rootFor(request: ExecutionRequest): string | null {
    if (!request.workspaceId) return null;
    return this.workspaces.resolve(request.workspaceId);
  }

  private async acquire(): Promise<void> {
    if (this.active < this.capacity) {
      this.active++;
      return;
    }
    await new Promise<void>((resolvePromise) => this.waiting.push(resolvePromise));
    this.active++;
  }

  private release(): void {
    this.active--;
    const next = this.waiting.shift();
    next?.();
  }
}

/* --- shared helpers (also used by the parity tests) -------------------- */

/** Validates an optional non-negative integer bound and clamps it to a hard
 *  ceiling the caller may not raise past. Returns null for a value that is
 *  present but not a non-negative integer — a typed refusal, never a silent
 *  coercion that would answer a different question than the one asked. */
function boundedInt(raw: Json | undefined, fallback: number, ceiling: number): number | null {
  if (raw === undefined) return fallback;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) return null;
  return Math.min(raw, ceiling);
}

/** Coarse, stable filesystem error reasons. Deliberately NOT the raw message,
 *  which embeds the absolute host path it failed on and would leak the real
 *  directory layout outside the workspace abstraction. */
/** Codepoint (byte) ordering, matching Rust's `Ord for str`. `localeCompare`
 *  must not be used anywhere the two runtimes compare output: it is
 *  locale-dependent and case-folding, which makes the same tree serialize
 *  differently in two runtimes and even on two machines. */
function byteCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function classifyFsError(err: unknown): RepositoryScanError["reason"] {
  const code = (err as { code?: string } | null)?.code;
  if (code === "EACCES" || code === "EPERM") return "permission-denied";
  if (code === "ENOENT") return "not-found";
  return "unreadable";
}

/** Streams the file rather than reading it whole — a large fixture must not
 *  be materialized in memory just to be digested. */
export function sha256File(absolutePath: string): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const hash = createHash("sha256");
    const stream = createReadStream(absolutePath);
    stream.on("error", rejectPromise);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolvePromise(hash.digest("hex")));
  });
}

/** Order-independent aggregate: entries are sorted by path, then each
 *  `path\0digest\n` line is folded into one digest. Both runtimes must
 *  compute this identically — it is the single value parity is asserted on. */
export function aggregateHash(entries: readonly HashFilesEntry[]): string {
  const hash = createHash("sha256");
  for (const entry of [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    hash.update(`${entry.path}\0${entry.sha256}\n`);
  }
  return hash.digest("hex");
}

/** A refusal that never touched the store — the request was invalid before
 *  there was anything to claim. */
function refused(
  request: ExecutionRequest,
  code: Parameters<typeof makeError>[0],
  message: string,
  startedAt: number,
): DispositionedResult {
  return {
    executionId: request.executionId,
    status: "FAILED",
    error: makeError(code, message),
    metrics: { durationMs: Date.now() - startedAt },
    disposition: "REFUSED",
  };
}

function failed(request: ExecutionRequest, code: Parameters<typeof makeError>[0], message: string): ExecutionResult {
  const status = code === "TIMED_OUT" ? "TIMED_OUT" : "FAILED";
  return { executionId: request.executionId, status, error: makeError(code, message) };
}

function cancelled(request: ExecutionRequest): ExecutionResult {
  return { executionId: request.executionId, status: "CANCELLED", error: makeError("CANCELLED", "Execution cancelled.") };
}

function makeError(code: import("../ports/execution-runtime.ts").ExecutionErrorCode, message: string) {
  return { code, message };
}
