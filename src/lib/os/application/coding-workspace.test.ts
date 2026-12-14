import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  approvalFingerprint,
  canCleanupWorkspace,
  canTransitionCodingWorkspace,
  canTransitionPatchStatus,
  CODING_WORKSPACE_STATES,
  computePatchSha256,
  createPatchArtifact,
  InvalidPatchStatusTransitionError,
  InvalidWorkspaceTransitionError,
  isStaleAgainst,
  isValidWorkspaceId,
  ownsWorktree,
  transitionCodingWorkspace,
  withPatchStatus,
  type CodingWorkspace,
  type CodingWorkspaceState,
  type PatchFileSummary,
} from "./coding-workspace.ts";

function workspace(overrides: Partial<CodingWorkspace> = {}): CodingWorkspace {
  return {
    id: "ws_01",
    companyId: "co_1",
    projectId: "proj_1",
    repositoryId: "repo_1",
    agentRunId: "arun_1",
    taskId: "task_1",
    requestedByActorId: "actor_1",
    purpose: "fix the failing charge test",
    baseRef: "main",
    baseCommit: "a".repeat(40),
    state: "READY",
    cleanupPolicy: "ON_DECISION",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    closedAt: null,
    failureReason: null,
    ...overrides,
  };
}

const FILES: PatchFileSummary[] = [
  {
    path: "src/charge.ts",
    previousPath: null,
    changeType: "MODIFIED",
    additions: 3,
    deletions: 1,
    binary: false,
    contentExcluded: false,
  },
];

describe("CodingWorkspace state machine (§7)", () => {
  it("walks the whole happy path from creation to a closed workspace", () => {
    let ws = workspace({ state: "CREATING", baseCommit: null });
    const path: CodingWorkspaceState[] = [
      "READY",
      "ACTIVE",
      "REVIEWING",
      "ACCEPTED",
      "CLEANING_UP",
      "CLOSED",
    ];
    for (const to of path) {
      const result = transitionCodingWorkspace(ws, { to });
      assert.equal(result.workspace.state, to);
      ws = result.workspace;
    }
    assert.ok(ws.closedAt, "closing stamps a real timestamp");
    assert.equal(ownsWorktree(ws.state), false, "a CLOSED workspace owns no disk");
  });

  it("rejects every transition that is not on the graph", () => {
    // Exhaustive rather than a sample: for each state, assert that anything
    // NOT explicitly allowed genuinely throws.
    const allowed: Record<CodingWorkspaceState, CodingWorkspaceState[]> = {
      CREATING: ["READY", "FAILED"],
      READY: ["ACTIVE", "CLEANING_UP", "FAILED"],
      ACTIVE: ["ACTIVE", "REVIEWING", "CLEANING_UP", "FAILED"],
      REVIEWING: ["ACTIVE", "ACCEPTED", "REJECTED", "CLEANING_UP", "FAILED"],
      ACCEPTED: ["CLEANING_UP", "FAILED"],
      REJECTED: ["CLEANING_UP", "FAILED"],
      CLEANING_UP: ["CLOSED", "FAILED"],
      CLOSED: [],
      FAILED: ["CLEANING_UP"],
    };
    for (const from of CODING_WORKSPACE_STATES) {
      for (const to of CODING_WORKSPACE_STATES) {
        const expected = allowed[from].includes(to);
        assert.equal(
          canTransitionCodingWorkspace(from, to),
          expected,
          `${from} -> ${to} should be ${expected ? "allowed" : "refused"}`,
        );
        if (!expected) {
          assert.throws(
            () => transitionCodingWorkspace(workspace({ state: from }), { to }),
            InvalidWorkspaceTransitionError,
            `${from} -> ${to} must throw`,
          );
        }
      }
    }
  });

  it("never lets a workspace skip creation and appear ready", () => {
    // The specific bug this guards: a workspace whose worktree was never
    // created but which reports READY would hand an agent a path that does
    // not exist.
    assert.equal(canTransitionCodingWorkspace("CREATING", "ACTIVE"), false);
    assert.equal(canTransitionCodingWorkspace("CREATING", "REVIEWING"), false);
  });

  it("allows a FAILED workspace to still be cleaned up", () => {
    // A create that failed halfway may have left a real worktree on disk.
    // Refusing to clean up a failed workspace would leak disk forever.
    const failed = workspace({ state: "FAILED" });
    const result = transitionCodingWorkspace(failed, { to: "CLEANING_UP" });
    assert.equal(result.workspace.state, "CLEANING_UP");
    assert.equal(ownsWorktree("FAILED"), true);
  });

  it("records a failure reason and emits a lifecycle audit event", () => {
    const result = transitionCodingWorkspace(workspace({ state: "CREATING" }), {
      to: "FAILED",
      reason: "git worktree add exited 128",
    });
    assert.equal(result.workspace.failureReason, "git worktree add exited 128");
    assert.equal(result.event.type, "coding.workspace.failed");
    assert.equal(result.event.workspaceId, "ws_01");
    assert.equal(result.event.from, "CREATING");
    assert.equal(result.event.to, "FAILED");
  });

  it("emits the review-specific audit events for review outcomes", () => {
    const reviewing = transitionCodingWorkspace(workspace({ state: "ACTIVE" }), {
      to: "REVIEWING",
    });
    assert.equal(reviewing.event.type, "patch.review_started");
    assert.equal(
      transitionCodingWorkspace(reviewing.workspace, { to: "ACCEPTED" }).event.type,
      "patch.approved",
    );
    assert.equal(
      transitionCodingWorkspace(reviewing.workspace, { to: "REJECTED" }).event.type,
      "patch.rejected",
    );
  });

  it("lets review send work back to ACTIVE for a fresh attempt", () => {
    const back = transitionCodingWorkspace(workspace({ state: "REVIEWING" }), { to: "ACTIVE" });
    assert.equal(back.workspace.state, "ACTIVE");
  });
});

describe("workspace id validation (§12/§13)", () => {
  it("accepts ids the Rust runtime will also accept", () => {
    for (const id of ["ws_01", "a", "A-B_c9", "x".repeat(64)]) {
      assert.equal(isValidWorkspaceId(id), true, id);
    }
  });

  it("refuses ids that would traverse, escape, or read as an option", () => {
    // Each of these is refused by the RUST runtime too. Refusing at creation
    // means a workspace row whose worktree can never be created is impossible.
    for (const id of [
      "",
      "..",
      "../escape",
      "a/b",
      "/absolute",
      "a\0b",
      "-x",
      "-",
      "x".repeat(65),
      "a.b",
      "a b",
    ]) {
      assert.equal(isValidWorkspaceId(id), false, JSON.stringify(id));
    }
  });
});

describe("PatchArtifact immutability (§24)", () => {
  it("computes a real SHA-256 over the patch body", () => {
    // An independently-known vector: sha256("") is a well-published constant,
    // so this asserts a real hash rather than that two calls agree.
    assert.equal(
      computePatchSha256(""),
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    const patch = "diff --git a/x b/x\n";
    assert.equal(computePatchSha256(patch).length, 64);
    assert.equal(computePatchSha256(patch), computePatchSha256(patch));
    assert.notEqual(computePatchSha256(patch), computePatchSha256(patch + " "));
  });

  it("freezes the artifact so a mutation cannot silently succeed", () => {
    const artifact = createPatchArtifact({
      id: "patch_1",
      workspaceId: "ws_01",
      agentRunId: "arun_1",
      repositoryId: "repo_1",
      baseCommit: "a".repeat(40),
      files: FILES,
      patch: "diff --git a/x b/x\n",
      patchStorageRef: "patch/patch_1",
    });
    assert.throws(() => {
      (artifact as { patchSha256: string }).patchSha256 = "tampered";
    }, TypeError);
    assert.throws(() => {
      (artifact.files as PatchFileSummary[]).push(FILES[0]);
    }, TypeError);
  });

  it("produces a NEW artifact for further changes rather than mutating P1", () => {
    // THE immutability requirement (§24): what a reviewer approved must be
    // exactly what was reviewed, permanently.
    const p1 = createPatchArtifact({
      id: "patch_1",
      workspaceId: "ws_01",
      agentRunId: "arun_1",
      repositoryId: "repo_1",
      baseCommit: "a".repeat(40),
      files: FILES,
      patch: "first version\n",
      patchStorageRef: "patch/patch_1",
    });
    const p2 = createPatchArtifact({
      id: "patch_2",
      workspaceId: "ws_01",
      agentRunId: "arun_1",
      repositoryId: "repo_1",
      baseCommit: "a".repeat(40),
      files: FILES,
      patch: "second version\n",
      patchStorageRef: "patch/patch_2",
    });
    assert.notEqual(p1.id, p2.id);
    assert.notEqual(p1.patchSha256, p2.patchSha256);
    // P1 is untouched by P2's existence.
    assert.equal(p1.patchSha256, computePatchSha256("first version\n"));
    assert.equal(p1.patchStorageRef, "patch/patch_1");
  });

  it("carries the body, hash and base through a status change unchanged", () => {
    const p1 = createPatchArtifact({
      id: "patch_1",
      workspaceId: "ws_01",
      agentRunId: "arun_1",
      repositoryId: "repo_1",
      baseCommit: "a".repeat(40),
      files: FILES,
      patch: "body\n",
      patchStorageRef: "patch/patch_1",
    });
    const reviewed = withPatchStatus(p1, "UNDER_REVIEW");
    const approved = withPatchStatus(reviewed, "APPROVED");
    // An approved patch must be byte-for-byte what was proposed.
    assert.equal(approved.patchSha256, p1.patchSha256);
    assert.equal(approved.baseCommit, p1.baseCommit);
    assert.equal(approved.patchStorageRef, p1.patchStorageRef);
    // And the original object still says PROPOSED — nothing was mutated.
    assert.equal(p1.status, "PROPOSED");
  });

  it("refuses a status transition that would reopen a settled decision", () => {
    const p1 = withPatchStatus(
      withPatchStatus(
        createPatchArtifact({
          id: "p",
          workspaceId: "ws_01",
          agentRunId: "arun_1",
          repositoryId: "repo_1",
          baseCommit: "a".repeat(40),
          files: FILES,
          patch: "body\n",
          patchStorageRef: "ref",
        }),
        "UNDER_REVIEW",
      ),
      "APPROVED",
    );
    // An approved patch cannot go back under review, and a rejected one is
    // final — a new artifact is the only way forward.
    assert.throws(
      () => withPatchStatus(p1, "UNDER_REVIEW"),
      InvalidPatchStatusTransitionError,
    );
    assert.equal(canTransitionPatchStatus("REJECTED", "APPROVED"), false);
    assert.equal(canTransitionPatchStatus("STALE", "APPROVED"), false);
    // But an APPROVED patch CAN still go stale — that is the point.
    assert.equal(canTransitionPatchStatus("APPROVED", "STALE"), true);
  });
});

describe("stale-base detection (§25)", () => {
  const artifact = createPatchArtifact({
    id: "p",
    workspaceId: "ws_01",
    agentRunId: "arun_1",
    repositoryId: "repo_1",
    baseCommit: "a".repeat(40),
    files: FILES,
    patch: "body\n",
    patchStorageRef: "ref",
  });

  it("is fresh only when the base commit genuinely matches", () => {
    assert.equal(isStaleAgainst(artifact, "a".repeat(40)), false);
    assert.equal(isStaleAgainst(artifact, "b".repeat(40)), true);
    // An empty/unknown current commit is NOT quietly treated as a match.
    assert.equal(isStaleAgainst(artifact, ""), true);
  });

  it("stamps the moment staleness was detected and never un-stamps it", () => {
    const stale = withPatchStatus(artifact, "STALE", "2026-02-02T00:00:00.000Z");
    assert.equal(stale.status, "STALE");
    assert.equal(stale.staleDetectedAt, "2026-02-02T00:00:00.000Z");
    // The original is untouched.
    assert.equal(artifact.staleDetectedAt, null);
  });

  it("an approved patch that goes stale keeps its approval-time bytes", () => {
    // The specific danger (§25): silently treating a stale patch as still
    // valid. The status must change while the CONTENT does not.
    const approved = withPatchStatus(withPatchStatus(artifact, "UNDER_REVIEW"), "APPROVED");
    const stale = withPatchStatus(approved, "STALE");
    assert.equal(stale.patchSha256, approved.patchSha256);
    assert.equal(stale.status, "STALE");
  });
});

describe("approval fingerprint (§49)", () => {
  it("binds repository, base commit and patch hash together", () => {
    const base = {
      repositoryId: "repo_1",
      baseCommit: "a".repeat(40),
      patchSha256: "c".repeat(64),
    };
    const fingerprint = approvalFingerprint(base);
    assert.equal(fingerprint.length, 64);
    assert.equal(approvalFingerprint(base), fingerprint, "deterministic");

    // Changing ANY of the three changes the fingerprint — approving a patch
    // must not implicitly approve the same diff against a different base.
    assert.notEqual(approvalFingerprint({ ...base, repositoryId: "repo_2" }), fingerprint);
    assert.notEqual(approvalFingerprint({ ...base, baseCommit: "b".repeat(40) }), fingerprint);
    assert.notEqual(approvalFingerprint({ ...base, patchSha256: "d".repeat(64) }), fingerprint);
  });
});

describe("cleanup safety (§36/§37)", () => {
  it("allows cleanup when no execution is running in the workspace", () => {
    const result = canCleanupWorkspace(workspace({ state: "ACCEPTED" }), new Set(["ws_other"]));
    assert.equal(result.ok, true);
  });

  it("refuses cleanup while an execution is running inside the worktree", () => {
    // Removing a worktree out from under a live build is the exact failure
    // this check exists to prevent.
    const result = canCleanupWorkspace(workspace({ state: "ACCEPTED" }), new Set(["ws_01"]));
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.reason, "EXECUTION_RUNNING");
  });

  it("FAILS CLOSED when running executions cannot be determined", () => {
    // THE fail-closed requirement (§37). "I don't know" must never be
    // treated as "nothing is running" — that conflation is how a live build
    // gets its files deleted.
    const result = canCleanupWorkspace(workspace({ state: "ACCEPTED" }), null);
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.reason, "OWNERSHIP_UNPROVEN");
  });

  it("refuses to clean up a workspace that is already closed", () => {
    const result = canCleanupWorkspace(workspace({ state: "CLOSED" }), new Set());
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.reason, "ALREADY_CLOSED");
  });
});
