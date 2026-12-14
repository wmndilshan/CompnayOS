import { createHash } from "node:crypto";

import type { Json } from "../domain/types.ts";

/* ---------------------------------------------------------------------------
 * CodingWorkspace — the TypeScript-owned lifecycle of one agent's isolated
 * Git worktree (Phase D Slice 14 §5/§6/§7/§8).
 *
 * ## The ownership split, restated
 *
 * This module owns WHO asked for a workspace, WHY, which AgentRun and Task it
 * belongs to, what state its review is in, and when it may be cleaned up.
 *
 * It does NOT own worktree mechanics. It never builds a path, never shells
 * out, never touches Git. Those are the Rust capability family's job, and the
 * boundary is the same one every prior slice drew: TypeScript decides, Rust
 * executes deterministic mechanics (§5).
 *
 * Deliberately absent, as a consequence: there is no `worktreePath` field
 * holding a raw absolute host path (§6). A workspace is identified by its id,
 * which IS the worktree id the runtime derives its path from. Nothing here —
 * and nothing an agent or the UI receives — needs to know this machine's
 * directory layout.
 * ------------------------------------------------------------------------- */

/** The lifecycle of one coding workspace (§7).
 *
 *  Every state is a real, observable condition, not a label:
 *
 *  - `CREATING`  — the worktree-create execution is in flight.
 *  - `READY`     — the worktree exists and is checked out at `baseCommit`.
 *  - `ACTIVE`    — an agent is editing / running commands inside it.
 *  - `REVIEWING` — a PatchArtifact has been generated and is under review.
 *  - `ACCEPTED` / `REJECTED` — a review decision was recorded. NOTE that
 *    neither means "merged": this slice performs no merge, and a later
 *    governance slice owns what an acceptance leads to (§27).
 *  - `CLEANING_UP` — the worktree-remove execution is in flight.
 *  - `CLOSED`    — the worktree is provably gone.
 *  - `FAILED`    — a terminal failure. Kept distinct from REJECTED: a
 *    rejected patch is a normal outcome of review, a failed workspace is an
 *    infrastructure problem, and collapsing them would make both unreadable. */
export const CODING_WORKSPACE_STATES = [
  "CREATING",
  "READY",
  "ACTIVE",
  "REVIEWING",
  "ACCEPTED",
  "REJECTED",
  "CLEANING_UP",
  "CLOSED",
  "FAILED",
] as const;
export type CodingWorkspaceState = (typeof CODING_WORKSPACE_STATES)[number];

/** The ONE authoritative transition graph (§7).
 *
 *  Nothing outside `transitionCodingWorkspace()` may assign `state`. The same
 *  discipline as `state-machine.ts` for AgentRun, and for the same reason: a
 *  second place that sets state is a second place that can set it wrongly. */
const TRANSITIONS: Record<CodingWorkspaceState, readonly CodingWorkspaceState[]> = {
  // A create that fails never reaches READY.
  CREATING: ["READY", "FAILED"],
  // A workspace can be cleaned up without ever being used — a run cancelled
  // before it started editing still owns a real worktree that must be removed.
  READY: ["ACTIVE", "CLEANING_UP", "FAILED"],
  // ACTIVE -> ACTIVE is legal and load-bearing: an agent runs many commands
  // and generates several patches over one workspace's life, and each is a
  // real event that must not require a state change to record.
  ACTIVE: ["ACTIVE", "REVIEWING", "CLEANING_UP", "FAILED"],
  // Review can send work back: a reviewer asking for changes returns the
  // workspace to ACTIVE, which then produces a NEW artifact (never a mutated
  // one — see PatchArtifact immutability, §24).
  REVIEWING: ["ACTIVE", "ACCEPTED", "REJECTED", "CLEANING_UP", "FAILED"],
  ACCEPTED: ["CLEANING_UP", "FAILED"],
  REJECTED: ["CLEANING_UP", "FAILED"],
  CLEANING_UP: ["CLOSED", "FAILED"],
  CLOSED: [],
  // FAILED is terminal but STILL needs cleanup: a create that failed halfway
  // may have left a real worktree on disk. Refusing to clean up a failed
  // workspace would leak disk forever.
  FAILED: ["CLEANING_UP"],
};

/** States after which no further work happens without cleanup. */
export const CODING_WORKSPACE_TERMINAL_STATES: ReadonlySet<CodingWorkspaceState> = new Set([
  "CLOSED",
]);

export function canTransitionCodingWorkspace(
  from: CodingWorkspaceState,
  to: CodingWorkspaceState,
): boolean {
  return TRANSITIONS[from].includes(to);
}

/** States in which a worktree definitely exists on disk and therefore must be
 *  cleaned up before the workspace can be closed. Used by the cleanup sweep to
 *  find workspaces that still own real disk. */
export function ownsWorktree(state: CodingWorkspaceState): boolean {
  return state !== "CLOSED";
}

export class InvalidWorkspaceTransitionError extends Error {
  readonly from: CodingWorkspaceState;
  readonly to: CodingWorkspaceState;
  constructor(from: CodingWorkspaceState, to: CodingWorkspaceState) {
    super(`Invalid CodingWorkspace transition: ${from} -> ${to}`);
    this.name = "InvalidWorkspaceTransitionError";
    this.from = from;
    this.to = to;
  }
}

/** Why this workspace exists, and what may happen to it (§6).
 *
 *  Note the fields that are NOT here:
 *  - no absolute path (§6 — the id is the handle);
 *  - no patch body (a PatchArtifact carries that, and is bounded);
 *  - no permission or approval decision (those live in the existing
 *    authority/approval systems, which this slice reuses rather than
 *    duplicating, §34). */
export interface CodingWorkspace {
  /** Also the worktree id the Rust runtime derives its path from. Constrained
   *  to the same character class the runtime enforces, so a workspace can
   *  never be created that the runtime would later refuse. */
  id: string;
  companyId: string;
  projectId: string | null;
  /** The controlled repository identity (§12). Never a filesystem path — the
   *  runtime resolves this to an authorized root, server-side. */
  repositoryId: string;
  /** ONE workspace per AgentRun (§8), even against the same repository. Two
   *  runs sharing a worktree is shared mutable state, which is exactly what
   *  this slice exists to prevent. */
  agentRunId: string;
  taskId: string | null;
  /** Who asked for it, and why — the governance half of the record. */
  requestedByActorId: string;
  purpose: string;

  /** The ref that was asked for, e.g. `main`. Kept for provenance. */
  baseRef: string;
  /** The commit that ref resolved to AT CREATION TIME (§14). This — not
   *  `baseRef` — is what everything downstream compares against, because a
   *  ref moves and a commit does not. Null only while CREATING. */
  baseCommit: string | null;

  state: CodingWorkspaceState;
  /** Set when cleanup has been requested but not yet completed. */
  cleanupPolicy: CleanupPolicy;

  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  failureReason: string | null;
}

/** When a workspace's worktree should be removed (§36).
 *
 *  `ON_DECISION` is the default: disk is reclaimed as soon as review concludes.
 *  `RETAIN_FOR_INSPECTION` keeps it for an operator to look at, and is the
 *  reason cleanup is an explicit flow rather than an automatic consequence. */
export const CLEANUP_POLICIES = ["ON_DECISION", "RETAIN_FOR_INSPECTION"] as const;
export type CleanupPolicy = (typeof CLEANUP_POLICIES)[number];

/** The runtime workspace handle under which EVERY coding worktree lives.
 *
 *  A workspace's id doubles as its path RELATIVE to this root (the Rust side's
 *  `worktree_path(root, id) = root.join(id)`), which is what lets a developer
 *  tool bind its working directory to a worktree using nothing but the
 *  workspace id — no host path is ever constructed, transported or stored.
 *
 *  Mirrors `WORKTREE_ROOT_WORKSPACE_ID` in
 *  `runtime-rs/src/capabilities/git/worktree.rs`, and a test asserts the two
 *  literals are equal by reading that file, so the pair cannot drift. */
export const WORKTREE_ROOT_WORKSPACE_ID = "companyos-worktrees";

/** The character class the Rust runtime enforces on a worktree id.
 *  Duplicated here deliberately and asserted by a test against the same rule,
 *  so an unusable workspace is refused at CREATION rather than at first git
 *  call — a workspace row whose worktree can never be created is worse than a
 *  rejected request. */
const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/;

export function isValidWorkspaceId(id: string): boolean {
  return WORKSPACE_ID_PATTERN.test(id);
}

export interface TransitionWorkspaceInput {
  to: CodingWorkspaceState;
  reason?: string;
  patch?: Partial<Pick<CodingWorkspace, "baseCommit" | "cleanupPolicy" | "failureReason">>;
}

export interface WorkspaceTransitionResult {
  workspace: CodingWorkspace;
  event: CodingWorkspaceEvent;
}

/** The ONLY way a CodingWorkspace's state changes. */
export function transitionCodingWorkspace(
  workspace: CodingWorkspace,
  input: TransitionWorkspaceInput,
  now: () => string = () => new Date().toISOString(),
): WorkspaceTransitionResult {
  if (!canTransitionCodingWorkspace(workspace.state, input.to)) {
    throw new InvalidWorkspaceTransitionError(workspace.state, input.to);
  }
  const timestamp = now();
  const next: CodingWorkspace = {
    ...workspace,
    ...input.patch,
    state: input.to,
    updatedAt: timestamp,
    closedAt: input.to === "CLOSED" ? timestamp : workspace.closedAt,
    failureReason:
      input.to === "FAILED"
        ? (input.patch?.failureReason ?? input.reason ?? "unspecified")
        : (input.patch?.failureReason ?? workspace.failureReason),
  };
  return {
    workspace: next,
    event: {
      type: auditEventForState(input.to),
      workspaceId: workspace.id,
      companyId: workspace.companyId,
      agentRunId: workspace.agentRunId,
      repositoryId: workspace.repositoryId,
      from: workspace.state,
      to: input.to,
      reason: input.reason ?? null,
      at: timestamp,
    },
  };
}

/* --- audit (§35) --------------------------------------------------------
 * High-level lifecycle events ONLY. Artifact ids and fingerprints, never a
 * patch body: an audit log that contained full patches would be a second,
 * unbounded copy of every change, in the one store that must stay readable. */

export const CODING_WORKSPACE_AUDIT_EVENTS = [
  "coding.workspace.created",
  "coding.workspace.ready",
  "coding.workspace.active",
  "coding.workspace.failed",
  "coding.workspace.cleanup_requested",
  "coding.workspace.closed",
  "patch.review_started",
  "patch.approved",
  "patch.rejected",
] as const;
export type CodingWorkspaceAuditEvent = (typeof CODING_WORKSPACE_AUDIT_EVENTS)[number];

export interface CodingWorkspaceEvent {
  type: CodingWorkspaceAuditEvent;
  workspaceId: string;
  companyId: string;
  agentRunId: string;
  repositoryId: string;
  from: CodingWorkspaceState;
  to: CodingWorkspaceState;
  reason: string | null;
  at: string;
}

function auditEventForState(state: CodingWorkspaceState): CodingWorkspaceAuditEvent {
  switch (state) {
    case "CREATING":
      return "coding.workspace.created";
    case "READY":
      return "coding.workspace.ready";
    case "ACTIVE":
      return "coding.workspace.active";
    case "REVIEWING":
      return "patch.review_started";
    case "ACCEPTED":
      return "patch.approved";
    case "REJECTED":
      return "patch.rejected";
    case "CLEANING_UP":
      return "coding.workspace.cleanup_requested";
    case "CLOSED":
      return "coding.workspace.closed";
    case "FAILED":
      return "coding.workspace.failed";
  }
}

/* --- PatchArtifact (§22/§23/§24/§25) ------------------------------------ */

/** Where a patch stands in review.
 *
 *  `STALE` is not a review decision — it is a FACT about the world that
 *  overrides one: the repository moved past the artifact's base commit, so
 *  what a reviewer approved is no longer what would be applied (§25). */
export const PATCH_ARTIFACT_STATUSES = [
  "PROPOSED",
  "UNDER_REVIEW",
  "APPROVED",
  "REJECTED",
  "STALE",
] as const;
export type PatchArtifactStatus = (typeof PATCH_ARTIFACT_STATUSES)[number];

export type PatchChangeType = "ADDED" | "MODIFIED" | "DELETED" | "RENAMED";

export interface PatchFileSummary {
  path: string;
  previousPath: string | null;
  changeType: PatchChangeType;
  /** Null for a binary file: git reports no line counts, and a fabricated
   *  zero would be a lie about an unmeasured value (§46). */
  additions: number | null;
  deletions: number | null;
  binary: boolean;
  /** True when the file matched the secret-path policy and its CONTENT was
   *  withheld from the patch body. The file is still reported — a reviewer
   *  must know a `.env` was touched (§50). */
  contentExcluded: boolean;
}

/** An IMMUTABLE snapshot of one set of changes (§24).
 *
 *  Immutability is the central property. Once generated, a PatchArtifact is
 *  never edited: further work in the workspace produces a NEW artifact, so
 *  what a reviewer approved is exactly what was reviewed, permanently. Every
 *  field is `readonly` and `createPatchArtifact` freezes the object, so a
 *  mutation is a TypeScript error AND a runtime one. */
export interface PatchArtifact {
  readonly id: string;
  readonly workspaceId: string;
  readonly agentRunId: string;
  readonly repositoryId: string;
  /** The commit this patch was generated against. Half of the later
   *  merge-approval fingerprint (§49). */
  readonly baseCommit: string;
  readonly files: readonly PatchFileSummary[];
  /** SHA-256 over the patch BODY. Computed for real by
   *  `computePatchSha256`, persisted, and re-checkable at any time (§23). */
  readonly patchSha256: string;
  readonly patchBytes: number;
  /** Where the body actually lives. The body is deliberately NOT inlined
   *  into this record: an artifact is listed, indexed and audited, and
   *  carrying megabytes of patch through every one of those is what makes a
   *  store unusable. */
  readonly patchStorageRef: string;
  readonly status: PatchArtifactStatus;
  readonly createdAt: string;
  /** Set when a later check found the repository had moved past
   *  `baseCommit`. Never back to null: staleness does not un-happen. */
  readonly staleDetectedAt: string | null;
}

/** The real SHA-256 of a patch body (§23). */
export function computePatchSha256(patch: string): string {
  return createHash("sha256").update(patch, "utf8").digest("hex");
}

/** The fingerprint a LATER merge-governance slice will bind an approval to
 *  (§49).
 *
 *  Defined now, and deliberately not USED to gate anything now, so the shape
 *  a future slice needs is designed in rather than retrofitted. It binds the
 *  three facts that together make "this exact change, against this exact
 *  base, in this exact repository" — approving a patch must not implicitly
 *  approve the same diff against a different base. */
export function approvalFingerprint(
  artifact: Pick<PatchArtifact, "repositoryId" | "baseCommit" | "patchSha256">,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([artifact.repositoryId, artifact.baseCommit, artifact.patchSha256]),
      "utf8",
    )
    .digest("hex");
}

export interface CreatePatchArtifactInput {
  id: string;
  workspaceId: string;
  agentRunId: string;
  repositoryId: string;
  baseCommit: string;
  files: PatchFileSummary[];
  patch: string;
  patchStorageRef: string;
  createdAt?: string;
}

/** Builds a frozen artifact with a really-computed hash. */
export function createPatchArtifact(input: CreatePatchArtifactInput): PatchArtifact {
  return Object.freeze({
    id: input.id,
    workspaceId: input.workspaceId,
    agentRunId: input.agentRunId,
    repositoryId: input.repositoryId,
    baseCommit: input.baseCommit,
    files: Object.freeze([...input.files]),
    patchSha256: computePatchSha256(input.patch),
    patchBytes: Buffer.byteLength(input.patch, "utf8"),
    patchStorageRef: input.patchStorageRef,
    status: "PROPOSED" as const,
    createdAt: input.createdAt ?? new Date().toISOString(),
    staleDetectedAt: null,
  });
}

const PATCH_STATUS_TRANSITIONS: Record<PatchArtifactStatus, readonly PatchArtifactStatus[]> = {
  PROPOSED: ["UNDER_REVIEW", "REJECTED", "STALE"],
  UNDER_REVIEW: ["APPROVED", "REJECTED", "STALE"],
  // An APPROVED patch can still go STALE — that is the entire point of stale
  // detection (§25). It can never go back to UNDER_REVIEW.
  APPROVED: ["STALE"],
  REJECTED: [],
  // STALE is terminal. A stale patch is not re-approved; a NEW artifact is
  // generated against the new base.
  STALE: [],
};

export function canTransitionPatchStatus(
  from: PatchArtifactStatus,
  to: PatchArtifactStatus,
): boolean {
  return PATCH_STATUS_TRANSITIONS[from].includes(to);
}

export class InvalidPatchStatusTransitionError extends Error {
  readonly from: PatchArtifactStatus;
  readonly to: PatchArtifactStatus;
  constructor(from: PatchArtifactStatus, to: PatchArtifactStatus) {
    super(`Invalid PatchArtifact status transition: ${from} -> ${to}`);
    this.name = "InvalidPatchStatusTransitionError";
    this.from = from;
    this.to = to;
  }
}

/** Returns a NEW frozen artifact carrying the new status.
 *
 *  Returning a new object rather than mutating is not a style preference: it
 *  is what makes "an approved patch cannot change after review" enforceable
 *  rather than merely intended (§24). The body, the hash and the base commit
 *  are carried through unchanged, so a status change can never alter WHAT was
 *  reviewed. */
export function withPatchStatus(
  artifact: PatchArtifact,
  status: PatchArtifactStatus,
  at: string = new Date().toISOString(),
): PatchArtifact {
  if (!canTransitionPatchStatus(artifact.status, status)) {
    throw new InvalidPatchStatusTransitionError(artifact.status, status);
  }
  return Object.freeze({
    ...artifact,
    status,
    staleDetectedAt: status === "STALE" ? (artifact.staleDetectedAt ?? at) : artifact.staleDetectedAt,
  });
}

/** Is this artifact stale against where the repository actually is now (§25)?
 *
 *  A pure comparison, deliberately: the caller supplies the CURRENT commit
 *  (obtained from the runtime), and this decides. Nothing here guesses, and
 *  an unknown current commit is NOT treated as "still fresh" — it returns
 *  false only when the two commits genuinely match. */
export function isStaleAgainst(artifact: PatchArtifact, currentCommit: string): boolean {
  return artifact.baseCommit !== currentCommit;
}

/* --- cleanup safety (§36/§37) ------------------------------------------ */

export type CleanupRefusal =
  | { ok: true }
  | { ok: false; reason: "EXECUTION_RUNNING"; detail: string }
  | { ok: false; reason: "OWNERSHIP_UNPROVEN"; detail: string }
  | { ok: false; reason: "ALREADY_CLOSED"; detail: string };

/** May this workspace's worktree be removed right now?
 *
 *  FAIL CLOSED (§37): if ownership cannot be PROVEN — if the caller cannot
 *  say authoritatively which executions are running — cleanup is refused.
 *  Removing a worktree while a `process.exec` is running inside it would
 *  delete files out from under a live build, and "probably nothing is
 *  running" is not a basis for a deletion.
 *
 *  `runningExecutionWorkspaceIds` must be the COMPLETE set of workspace ids
 *  with live executions, or `null` to say "I cannot determine this" — which
 *  is refused rather than assumed empty. */
export function canCleanupWorkspace(
  workspace: Pick<CodingWorkspace, "id" | "state">,
  runningExecutionWorkspaceIds: ReadonlySet<string> | null,
): CleanupRefusal {
  if (workspace.state === "CLOSED") {
    return {
      ok: false,
      reason: "ALREADY_CLOSED",
      detail: `workspace ${workspace.id} is already closed`,
    };
  }
  if (runningExecutionWorkspaceIds === null) {
    // The caller could not enumerate running executions. An empty set and an
    // unknown set are NOT the same thing, and conflating them is precisely
    // how a live build gets its files deleted.
    return {
      ok: false,
      reason: "OWNERSHIP_UNPROVEN",
      detail:
        "the set of running executions could not be determined; cleanup fails closed rather than assuming none",
    };
  }
  if (runningExecutionWorkspaceIds.has(workspace.id)) {
    return {
      ok: false,
      reason: "EXECUTION_RUNNING",
      detail: `an execution is still running inside workspace ${workspace.id}`,
    };
  }
  return { ok: true };
}

/* --- audit payloads ------------------------------------------------------ */

/** The audit row for a patch event. Carries the artifact ID and FINGERPRINT,
 *  and never the patch body (§35). */
export function patchAuditPayload(artifact: PatchArtifact): Record<string, Json> {
  return {
    patchArtifactId: artifact.id,
    workspaceId: artifact.workspaceId,
    agentRunId: artifact.agentRunId,
    repositoryId: artifact.repositoryId,
    baseCommit: artifact.baseCommit,
    patchSha256: artifact.patchSha256,
    patchBytes: artifact.patchBytes,
    fileCount: artifact.files.length,
    status: artifact.status,
  };
}
