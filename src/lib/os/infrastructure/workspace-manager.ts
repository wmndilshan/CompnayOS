import { createHash } from "node:crypto";
import { getSql } from "@/lib/db";
import { newId } from "../domain/ids.ts";
import type { Json } from "../domain/types.ts";
import type { ExecutionKind, ExecutionRuntimePort, GitBranchCreateOutput, GitBranchReadOutput, GitDiffOutput, GitStatusOutput } from "../ports/execution-runtime.ts";
import {
  canTransitionPatchStatus,
  createPatchArtifact,
  transitionCodingWorkspace,
  WORKTREE_ROOT_WORKSPACE_ID,
  type CodingWorkspace,
  type CodingWorkspaceState,
  type PatchArtifact,
  type PatchArtifactStatus,
} from "../application/coding-workspace.ts";
import { describeDelivery } from "../application/delivery-text.ts";
import { changesFromPatch, PatchError } from "../application/patch-changes.ts";
import { SqlCodingWorkspaceStore } from "./developer-tool-store.ts";
import { audit } from "./store.ts";

/** Gives each run its own worktree, carries finished work between worktrees,
 *  and turns a worktree into an immutable patch. */

export class WorkspaceError extends Error {
  readonly kind: "conflict" | "unavailable";
  constructor(kind: "conflict" | "unavailable", message: string) {
    super(message);
    this.kind = kind;
  }
}

export interface StoredPatch extends Omit<PatchArtifact, "files"> {
  files: { path: string; changeType: string; additions: number | null; deletions: number | null; contentExcluded: boolean }[];
}

const idFor = (runId: string) => `ws-${runId.replace(/[^A-Za-z0-9_-]/g, "-")}`;

export class WorkspaceManager {
  private readonly execution: ExecutionRuntimePort;
  private readonly rows = new SqlCodingWorkspaceStore();
  constructor(execution: ExecutionRuntimePort) {
    this.execution = execution;
  }

  /** `id` is fixed for effects, so repeating one replays its record. Reads get
   *  a new one each time, or they would answer with the past. */
  private async run<T>(workspaceId: string, kind: ExecutionKind, payload: Record<string, Json>, id = newId("wsop")): Promise<T> {
    const outcome = await this.execution.execute({ executionId: id, kind, workspaceId, payload, timeoutMs: 60_000 });
    if (outcome.status !== "SUCCEEDED" || !outcome.output) throw new WorkspaceError("unavailable", `${kind}: ${outcome.error?.message ?? outcome.status}`);
    return outcome.output as T;
  }

  private async repository(repositoryId: string): Promise<{ workspaceId: string; projectId: string }> {
    const sql = await getSql();
    const rows = await sql`select runtime_workspace_id, project_id from repositories where id = ${repositoryId}`;
    if (!rows[0]?.runtime_workspace_id) throw new WorkspaceError("unavailable", "The repository is not linked to a registered workspace of the worker.");
    return { workspaceId: String(rows[0].runtime_workspace_id), projectId: String(rows[0].project_id) };
  }

  /** The commit a new piece of work starts from. */
  async headOf(repositoryId: string): Promise<string> {
    const { workspaceId } = await this.repository(repositoryId);
    return (await this.run<GitStatusOutput>(workspaceId, "git.status", {})).headCommit;
  }

  private async move(workspace: CodingWorkspace, to: CodingWorkspaceState, failureReason?: string): Promise<CodingWorkspace> {
    const { workspace: next } = transitionCodingWorkspace(workspace, { to, reason: failureReason });
    const sql = await getSql();
    await sql`update coding_workspaces set state = ${next.state}, updated_at = now(), closed_at = ${next.closedAt}, failure_reason = ${next.failureReason} where id = ${next.id}`;
    return next;
  }

  /** The run's worktree, made on first use with `patches` already in it. Safe
   *  to call again after an interruption at any point. */
  async ensure(input: { runId: string; companyId: string; repositoryId: string; baseCommit: string; actorId: string; purpose: string; patches: string[] }): Promise<CodingWorkspace> {
    const sql = await getSql();
    const repository = await this.repository(input.repositoryId);
    await sql`insert into coding_workspaces (id, company_id, project_id, repository_id, agent_run_id, requested_by_actor_id, purpose, base_ref, base_commit)
      values (${idFor(input.runId)}, ${input.companyId}, ${repository.projectId}, ${input.repositoryId}, ${input.runId}, ${input.actorId}, ${input.purpose.slice(0, 200)}, ${input.baseCommit}, ${input.baseCommit})
      on conflict do nothing`;
    let workspace = (await this.rows.loadWorkspaceForRun(input.runId))!;
    if (workspace.state === "CREATING") {
      await this.run(repository.workspaceId, "git.worktree.create", { worktreeId: workspace.id, baseCommit: input.baseCommit }, `${workspace.id}-create`).catch(async (error) => {
        // The outcome of an interrupted create is unknown: look instead of repeating.
        const there = await this.run<GitStatusOutput>(WORKTREE_ROOT_WORKSPACE_ID, "git.status", { worktreeId: workspace.id }).catch(() => null);
        if (there?.headCommit === input.baseCommit) return;
        await this.move(workspace, "FAILED", String((error as Error).message));
        throw error;
      });
      workspace = await this.move(workspace, "READY");
    }
    if (workspace.state === "READY") {
      for (const patch of input.patches) await this.apply(workspace.id, patch);
      workspace = await this.move(workspace, "ACTIVE");
    }
    return workspace;
  }

  /** Applies a stored patch to a run's worktree, whole or not at all. */
  async applyToRun(runId: string, patch: string): Promise<number> {
    const workspace = await this.rows.loadWorkspaceForRun(runId);
    if (workspace?.state !== "ACTIVE") throw new WorkspaceError("unavailable", "This run has no active worktree.");
    return this.apply(workspace.id, patch);
  }

  private async apply(worktreeId: string, patch: string): Promise<number> {
    const read = async (path: string) => {
      const file = await this.run<{ found: boolean; hash: string; text: string }>(WORKTREE_ROOT_WORKSPACE_ID, "code.query", { op: "read", path, whole: true, worktreeId });
      return file.found ? { hash: file.hash, text: file.text } : null;
    };
    let result: Awaited<ReturnType<typeof changesFromPatch>>;
    try {
      result = await changesFromPatch(patch, read);
    } catch (error) {
      if (error instanceof PatchError) throw new WorkspaceError("conflict", error.message);
      throw error;
    }
    if (result.conflicts.length) throw new WorkspaceError("conflict", result.conflicts.slice(0, 20).join("; "));
    if (!result.changes.length) return 0;
    const payload = { files: result.changes, worktreeId } as unknown as Record<string, Json>;
    // Named by its content: after an interruption the rest is another set of changes.
    await this.run(WORKTREE_ROOT_WORKSPACE_ID, "code.edit", payload, `${worktreeId}-seed-${createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 24)}`);
    return result.changes.length;
  }

  /** Puts a patch that a person approved on a branch of its own. Asked again,
   *  also after an interruption, it finds or makes the very same commit. */
  async deliver(patchId: string, companyId: string, actorId: string): Promise<Delivery> {
    const patch = (await loadPatch(patchId))!;
    if (patch.status !== "APPROVED") throw new WorkspaceError("conflict", `The patch is ${patch.status}. Only an approved patch becomes a branch.`);
    const hidden = patch.files.filter((f) => f.contentExcluded);
    if (hidden.length) throw new WorkspaceError("conflict", `The patch leaves out what changed in ${hidden.map((f) => f.path).join(", ")}, so a commit of it would be incomplete.`);
    const sql = await getSql();
    const [run] = await sql`select r.id, r.agent_id, g.name, s.objective, s.result from agent_runs r join agents g on g.id = r.agent_id join agent_sessions s on s.run_id = r.id where r.id = ${patch.agentRunId}`;
    const reviews = (await loadReviews(patchId)).filter((r) => r.sha256 === patch.patchSha256 && r.verdict === "APPROVED");
    const { title, body } = describeDelivery({ objective: String(run.objective), result: run.result == null ? null : JSON.parse(String(run.result)), reviewers: [...new Set(reviews.map((r) => r.reviewer))], runId: String(run.id), sha256: patch.patchSha256, baseCommit: patch.baseCommit });
    await sql`insert into deliveries (patch_id, company_id, branch, requested_by, title, body) values (${patchId}, ${companyId}, ${`companyos/${patchId.replace(/[^A-Za-z0-9_-]/g, "-")}`}, ${actorId}, ${title}, ${body}) on conflict do nothing`;
    const [row] = await sql`select branch, title, body, created_at from deliveries where patch_id = ${patchId}`;
    const { workspaceId } = await this.repository(patch.repositoryId);
    const made = await this.run<GitBranchCreateOutput>(workspaceId, "git.branch.create", {
      branch: String(row.branch), baseCommit: patch.baseCommit, patch: await loadPatchBody(patch.patchSha256), message: `${row.title}\n\n${row.body}`,
      author: String(run.name).replace(/[<>\p{Cc}]/gu, " "), authorId: String(run.agent_id), time: Math.floor(new Date(row.created_at as string).getTime() / 1000),
    });
    await sql`update deliveries set state = 'DONE', commit_id = ${made.commit}, stale_head = ${made.staleBase ? made.headCommit : null}, conflict = ${made.conflict} where patch_id = ${patchId}`;
    return (await loadDelivery(patchId))!;
  }

  /** The commit of a delivered patch, in parts. */
  async branchCommit(repositoryId: string, branch: string, commit: string): Promise<GitBranchReadOutput> {
    return this.run((await this.repository(repositoryId)).workspaceId, "git.branch.read", { branch, commit });
  }

  /** What a file of the run's worktree holds now, by its hash. */
  async fileHash(runId: string, path: string): Promise<string | null> {
    const workspace = await this.rows.loadWorkspaceForRun(runId);
    if (!workspace) return null;
    const file = await this.run<{ found: boolean; hash: string }>(WORKTREE_ROOT_WORKSPACE_ID, "code.query", { op: "read", path, whole: true, worktreeId: workspace.id }).catch(() => null);
    return file?.found ? file.hash : null;
  }

  async changedFiles(runId: string): Promise<string[]> {
    const workspace = await this.rows.loadWorkspaceForRun(runId);
    if (!workspace || workspace.state === "CLOSED" || workspace.state === "FAILED") return [];
    return (await this.run<GitStatusOutput>(WORKTREE_ROOT_WORKSPACE_ID, "git.status", { worktreeId: workspace.id })).files.map((f) => f.path);
  }

  /** Records what the worktree holds now. The same bytes give the same
   *  artifact; other bytes give a new one and make the earlier ones STALE,
   *  together with every review of them. Null when nothing changed. */
  async capture(runId: string): Promise<StoredPatch | null> {
    const workspace = await this.rows.loadWorkspaceForRun(runId);
    if (!workspace || workspace.state !== "ACTIVE") return null;
    const diff = await this.run<GitDiffOutput>(WORKTREE_ROOT_WORKSPACE_ID, "git.diff", { worktreeId: workspace.id, includePatch: true });
    if (!diff.files.length) return null;
    const patch = diff.patch ?? "";
    const id = newId("patch");
    const artifact = createPatchArtifact({ id, workspaceId: workspace.id, agentRunId: runId, repositoryId: workspace.repositoryId, baseCommit: diff.baseCommit, files: diff.files as never, patch, patchStorageRef: "" });
    const sql = await getSql();
    const earlier = await sql`select id, patch_sha256, status from patch_artifacts where agent_run_id = ${runId} and status <> 'STALE' order by created_at desc`;
    if (earlier[0]?.patch_sha256 === artifact.patchSha256) return loadPatch(String(earlier[0].id));
    await sql`insert into patch_bodies (sha256, body) values (${artifact.patchSha256}, ${patch}) on conflict do nothing`;
    await sql`insert into patch_artifacts (id, workspace_id, agent_run_id, repository_id, base_commit, files, patch_sha256, patch_bytes, patch_storage_ref, status)
      values (${id}, ${workspace.id}, ${runId}, ${workspace.repositoryId}, ${diff.baseCommit}, ${JSON.stringify(diff.files)}, ${artifact.patchSha256}, ${artifact.patchBytes}, ${`patch_bodies:${artifact.patchSha256}`}, ${artifact.status})`;
    for (const old of earlier) await setPatchStatus(String(old.id), "STALE");
    await audit("system", "patch.created", "agent_run", runId, `Patch ${id} (${diff.files.length} files, sha256 ${artifact.patchSha256.slice(0, 12)}).`);
    return loadPatch(id);
  }

  /** Removes the worktree of a run that has ended. Its patch is stored. */
  async close(runId: string): Promise<void> {
    let workspace = await this.rows.loadWorkspaceForRun(runId);
    if (!workspace || workspace.state === "CLOSED") return;
    if (workspace.state !== "CLEANING_UP") workspace = await this.move(workspace, "CLEANING_UP");
    const { workspaceId } = await this.repository(workspace.repositoryId);
    const gone = await this.run<{ removed: boolean }>(workspaceId, "git.worktree.remove", { worktreeId: workspace.id }).then(
      (r) => r.removed,
      // Removed before the interruption, or never made.
      () => this.run(WORKTREE_ROOT_WORKSPACE_ID, "git.status", { worktreeId: workspace!.id }).then(() => false, (error: Error) => /does not exist/.test(error.message)),
    );
    if (gone) await this.move(workspace, "CLOSED");
  }
}

/** Runs that have ended and still occupy a worktree. */
export async function runsToCleanUp(limit = 5): Promise<string[]> {
  const sql = await getSql();
  const rows = await sql`select w.agent_run_id from coding_workspaces w join agent_runs r on r.id = w.agent_run_id join agent_sessions s on s.run_id = r.id
    where r.state in ('COMPLETED', 'FAILED', 'CANCELLED') and w.state <> 'CLOSED' and (s.lease_until is null or s.lease_until < now()) order by w.updated_at limit ${limit}`;
  return rows.map((r) => String(r.agent_run_id));
}

export async function loadPatch(id: string): Promise<StoredPatch | null> {
  const sql = await getSql();
  const rows = await sql`select * from patch_artifacts where id = ${id}`;
  const r = rows[0];
  if (!r) return null;
  return {
    id: String(r.id),
    workspaceId: String(r.workspace_id),
    agentRunId: String(r.agent_run_id),
    repositoryId: String(r.repository_id),
    baseCommit: String(r.base_commit),
    files: JSON.parse(String(r.files)),
    patchSha256: String(r.patch_sha256),
    patchBytes: Number(r.patch_bytes),
    patchStorageRef: String(r.patch_storage_ref),
    status: String(r.status) as PatchArtifactStatus,
    createdAt: new Date(r.created_at as string).toISOString(),
    staleDetectedAt: r.stale_detected_at ? new Date(r.stale_detected_at as string).toISOString() : null,
  };
}

/** The bytes, checked against their hash every time they are read. */
export async function loadPatchBody(sha256: string): Promise<string> {
  const sql = await getSql();
  const rows = await sql`select body from patch_bodies where sha256 = ${sha256}`;
  const body = String(rows[0]?.body ?? "");
  if (createHash("sha256").update(body, "utf8").digest("hex") !== sha256) throw new Error(`The stored patch ${sha256.slice(0, 12)} is missing or damaged.`);
  return body;
}

export interface Delivery {
  branch: string;
  state: "STARTED" | "DONE";
  commit: string | null;
  staleHead: string | null;
  conflict: string | null;
  /** Title and text for the commit and the pull request. */
  title: string;
  body: string;
}

export async function loadDelivery(patchId: string): Promise<Delivery | null> {
  const sql = await getSql();
  const [r] = await sql`select * from deliveries where patch_id = ${patchId}`;
  const text = (v: unknown) => (v == null ? null : String(v));
  return r ? { branch: String(r.branch), state: r.state as Delivery["state"], commit: text(r.commit_id), staleHead: text(r.stale_head), conflict: text(r.conflict), title: String(r.title), body: String(r.body) } : null;
}

/** Moves a patch along its status graph. False when that step does not exist. */
export async function setPatchStatus(id: string, to: PatchArtifactStatus): Promise<boolean> {
  const sql = await getSql();
  const rows = await sql`select status from patch_artifacts where id = ${id}`;
  const from = rows[0]?.status as PatchArtifactStatus | undefined;
  if (!from || !canTransitionPatchStatus(from, to)) return false;
  const changed = await sql`update patch_artifacts set status = ${to}, stale_detected_at = ${to === "STALE" ? new Date().toISOString() : null} where id = ${id} and status = ${from} returning id`;
  return changed.length > 0;
}

export async function loadReviews(patchId: string) {
  const sql = await getSql();
  const rows = await sql`select r.*, coalesce(g.name, a.name) as reviewer from patch_reviews r left join agents g on g.id = r.reviewer_actor_id left join actors a on a.id = r.reviewer_actor_id where r.patch_id = ${patchId} order by r.created_at`;
  return rows.map((r) => ({ id: String(r.id), sha256: String(r.patch_sha256), reviewer: String(r.reviewer ?? r.reviewer_actor_id), reviewerActorId: String(r.reviewer_actor_id), verdict: String(r.verdict) as "APPROVED" | "REJECTED", findings: String(r.findings), createdAt: new Date(r.created_at as string).toISOString() }));
}
