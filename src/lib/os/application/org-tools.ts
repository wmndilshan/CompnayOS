import { z } from "zod";
import type { AuthorityDecision, RuntimeToolAdapter, RuntimeToolContext, ToolRegistryPort } from "../domain/runtime-types.ts";
import type { AgentSession } from "./agent-session.ts";
import type { Mailbox } from "./mailbox.ts";

/** Tools by which agents work together: messages, delegated tasks, reviews and
 *  integration. ToolExecutionRuntime has checked the role before any of these
 *  runs. Checked here is what depends on people and state: who may direct whom,
 *  that nobody reviews their own work, and that only reviewed bytes move on.
 *
 *  The sender is always the run's own agent. No input names it. */

export const TASKS_PER_MISSION = 40;
const id = z.string().min(1).max(200);

export const ORG_TOOL_INPUTS = {
  "message.send": z.object({ to: id.describe("A colleague's agent id, or `requester` for the person who started this work."), content: z.string().min(1).max(8_000), kind: z.enum(["MESSAGE", "QUESTION", "RESULT", "WARNING"]).default("MESSAGE") }).strict(),
  "task.assign": z
    .object({
      agentId: id,
      title: z.string().min(1).max(200),
      objective: z.string().min(1).max(12_000),
      acceptance: z.string().min(1).max(4_000).describe("How anyone can tell that it is done."),
      dependsOn: z.array(id).max(20).default([]),
      reviewOf: id.optional(),
      replaces: id.optional(),
      budgetUsd: z.number().positive().max(1_000).optional().describe("The most this part may cost in US dollars, with everything the agent hands on. Without it the part draws on what you have."),
    })
    .strict(),
  "task.list": z.object({}).strict(),
  "task.integrate": z.object({ taskIds: z.array(id).min(1).max(20) }).strict(),
  "review.submit": z.object({ verdict: z.enum(["APPROVED", "REJECTED"]), findings: z.string().min(1).max(12_000) }).strict(),
  "knowledge.propose": z
    .object({
      kind: z.enum(["convention", "decision", "pitfall"]),
      statement: z.string().trim().min(10).max(400).describe("One fact that holds for the whole repository and that its files do not state where one would look."),
      evidence: z.string().min(1).max(2_000).describe("What you saw that shows it: files and lines, or the output of a check."),
      paths: z.array(z.string().min(1).max(500)).min(1).max(10).describe("The files it is about."),
    })
    .strict(),
} as const;

export interface MissionTask {
  id: string;
  coordinatorRunId: string;
  title: string;
  objective: string;
  acceptance: string;
  agentId: string;
  dependsOn: string[];
  /** A task, or the coordinating run itself when its own patch is under review. */
  reviewOf: string | null;
  replaces: string | null;
  /** What it may cost with everything below it. Null: no limit of its own. */
  budgetMicroUsd: number | null;
  state: "PENDING" | "RUNNING" | "DONE" | "FAILED" | "REPLACED" | "CANCELLED";
  runId: string | null;
  /** The patch it made, or for a review the one it is about. */
  patchId: string | null;
  summary: string | null;
}

export interface Review {
  sha256: string;
  reviewer: string;
  reviewerActorId: string;
  verdict: "APPROVED" | "REJECTED";
  findings: string;
}

export interface OrgToolDeps {
  mailbox: Mailbox;
  loadSession(runId: string): Promise<AgentSession | null>;
  /** Someone of this company, by id. Null for everybody else. */
  colleague(companyId: string, actorId: string): Promise<{ id: string; type: "agent" | "human"; name: string; available: boolean } | null>;
  authorizeAssignment(input: { assignerId: string; agentId: string }): Promise<AuthorityDecision>;
  tasks(coordinatorRunId: string): Promise<MissionTask[]>;
  /** Agents whose work this run is part of, its own first: each waits for the one before. */
  chain(runId: string): Promise<string[]>;
  /** Tasks of the whole mission, on all levels. */
  missionTasks(missionRunId: string): Promise<number>;
  /** What the run can still promise to parts, in micro-dollars. */
  budgetLeft(runId: string): Promise<number>;
  taskOfRun(runId: string): Promise<MissionTask | null>;
  /** Adds the task unless one with this id exists. Marks the replaced one. */
  addTask(task: MissionTask): Promise<void>;
  patch(patchId: string): Promise<{ id: string; sha256: string; authorAgentId: string; status: string; files: { path: string }[] } | null>;
  reviews(patchId: string): Promise<Review[]>;
  addReview(review: { id: string; patchId: string; sha256: string; reviewerActorId: string; reviewerRunId: string; verdict: Review["verdict"]; findings: string }): Promise<void>;
  /** The content hash of a file in the run's worktree. Null when there is none to read. */
  fileHash(runId: string, path: string): Promise<string | null>;
  /** Keeps a fact for a person to confirm. False when it is known already. */
  proposeKnowledge(fact: { id: string; companyId: string; repositoryId: string; kind: "convention" | "decision" | "pitfall"; statement: string; evidence: string; files: { path: string; hash: string }[]; proposedBy: string; runId: string }): Promise<boolean>;
  /** Applies the patch to the run's worktree and returns how many files changed. */
  applyPatch(runId: string, sha256: string): Promise<number>;
}

/** A part may be split again, unless it starts from the work of others: its own
 *  parts would start without that. Nobody hands a review on. */
export const mayDelegate = (task: MissionTask) => !task.reviewOf && !task.dependsOn.length && !task.replaces;
export const MAX_DEPTH = 3;

class Refusal extends Error {}

/** The latest word of each reviewer about exactly these bytes decides: at least
 *  one approval from someone other than the author, and no standing rejection. */
export function reviewVerdict(patch: { sha256: string; authorAgentId: string }, reviews: Review[]): "approved" | "rejected" | "none" {
  const latest = new Map(reviews.filter((r) => r.sha256 === patch.sha256 && r.reviewerActorId !== patch.authorAgentId).map((r) => [r.reviewerActorId, r.verdict]));
  if ([...latest.values()].includes("REJECTED")) return "rejected";
  return latest.size ? "approved" : "none";
}

/** Every task that the given ones were built on, directly or not. */
export function coveredBy(taskIds: string[], tasks: ReadonlyMap<string, MissionTask>): Set<string> {
  const covered = new Set<string>();
  const visit = (taskId: string) => {
    for (const dependency of tasks.get(taskId)?.dependsOn ?? []) {
      if (covered.has(dependency)) continue;
      covered.add(dependency);
      visit(dependency);
    }
  };
  taskIds.forEach(visit);
  return covered;
}

type Inputs = { [K in keyof typeof ORG_TOOL_INPUTS]: z.output<(typeof ORG_TOOL_INPUTS)[K]> };
type Handlers = { [K in keyof Inputs]: (context: RuntimeToolContext & { toolExecutionId: string }, session: AgentSession, input: Inputs[K]) => Promise<string> };

export function createOrgToolRegistry(deps: OrgToolDeps): ToolRegistryPort {
  const handlers: Handlers = {
    async "message.send"(context, session, input) {
      const to = await deps.colleague(session.companyId, input.to === "requester" ? session.startedBy : input.to);
      if (!to) throw new Refusal("Nobody in this company has that id.");
      await deps.mailbox.send({ id: `rmsg_${context.toolExecutionId}`, senderId: context.agentId, recipientId: to.id, type: input.kind, content: input.content });
      return `Sent to ${to.name}.`;
    },

    async "task.assign"(context, session, input) {
      const taskId = `task_${context.toolExecutionId.replace(/^texec_/, "")}`;
      const tasks = await deps.tasks(context.runId);
      if (tasks.some((t) => t.id === taskId)) return `Task ${taskId} was given out.`; // repeated after an interruption
      const own = await deps.taskOfRun(context.runId);
      const chain = await deps.chain(context.runId);
      if (own && !mayDelegate(own)) throw new Refusal("This run is a review, or builds on the work of others, and cannot be split.");
      if (chain.length > MAX_DEPTH) throw new Refusal(`Work may be handed down ${MAX_DEPTH} times. Do this part yourself.`);
      if (chain.includes(input.agentId)) throw new Refusal("That agent waits for this work and cannot do a part of it.");
      if ((await deps.missionTasks(session.missionRunId)) >= TASKS_PER_MISSION) throw new Refusal(`A mission may have ${TASKS_PER_MISSION} tasks. Finish with what there is, or escalate.`);
      const agent = await deps.colleague(session.companyId, input.agentId);
      if (agent?.type !== "agent") throw new Refusal("No agent of this company has that id.");
      if (!agent.available) throw new Refusal(`${agent.name} is unavailable. Choose another agent.`);
      const allowed = await deps.authorizeAssignment({ assignerId: context.agentId, agentId: agent.id });
      if (allowed.decision !== "ALLOW") throw new Refusal(`You may not give work to ${agent.name}${allowed.decision === "DENY" ? ` (${allowed.reason})` : ""}. Only agents who report to you, or a policy, allow it.`);
      const byId = new Map(tasks.map((t) => [t.id, t]));
      for (const other of [...input.dependsOn, input.reviewOf, input.replaces]) if (other && !byId.has(other)) throw new Refusal(`There is no task ${other}.`);
      for (const dependency of input.dependsOn) if (["REPLACED", "CANCELLED", "FAILED"].includes(byId.get(dependency)!.state)) throw new Refusal(`Task ${dependency} is ${byId.get(dependency)!.state}, so work that depends on it can never start.`);
      const reviewed = input.reviewOf ? byId.get(input.reviewOf)! : null;
      if (reviewed?.agentId === agent.id) throw new Refusal(`${agent.name} did that work and cannot review it.`);
      if (reviewed?.reviewOf) throw new Refusal("That task is a review. Review the work, not the review.");
      if (input.replaces && byId.get(input.replaces)!.state !== "FAILED") throw new Refusal("Only a failed task can be replaced.");
      const budget = input.budgetUsd === undefined ? null : Math.floor(input.budgetUsd * 1e6);
      if (budget !== null) {
        const left = await deps.budgetLeft(context.runId);
        if (budget > left) throw new Refusal(`You have $${(Math.max(0, left) / 1e6).toFixed(4)} left that is not promised to other parts. Nobody can give out more than they have.`);
      }
      await deps.addTask({
        id: taskId,
        coordinatorRunId: context.runId,
        title: input.title,
        objective: input.objective,
        acceptance: input.acceptance,
        agentId: agent.id,
        dependsOn: [...new Set([...input.dependsOn, ...(reviewed ? [reviewed.id] : [])])],
        reviewOf: reviewed?.id ?? null,
        replaces: input.replaces ?? null,
        budgetMicroUsd: budget,
        state: "PENDING",
        runId: null,
        patchId: null,
        summary: null,
      });
      return `Task ${taskId} was given to ${agent.name}. It starts when the tasks it depends on are done.`;
    },

    async "task.list"(context) {
      const tasks = await deps.tasks(context.runId);
      const lines = await Promise.all(
        tasks.map(async (t) => {
          const patch = t.patchId ? await deps.patch(t.patchId) : null;
          const reviews = patch && !t.reviewOf ? await deps.reviews(patch.id) : [];
          return [
            `${t.id} [${t.state}] ${t.title} (agent ${t.agentId}${t.reviewOf ? `, review of ${t.reviewOf}` : ""}${t.dependsOn.length ? `, after ${t.dependsOn.join(", ")}` : ""}${t.budgetMicroUsd === null ? "" : `, at most $${(t.budgetMicroUsd / 1e6).toFixed(4)}`})`,
            ...(t.summary ? [`  Report: ${t.summary.slice(0, 1_500)}`] : []),
            ...(patch && !t.reviewOf ? [`  Patch of ${patch.files.length} files: ${patch.files.slice(0, 20).map((f) => f.path).join(", ")}. Review: ${reviewVerdict(patch, reviews)}`] : []),
            ...reviews.map((r) => `  ${r.verdict} by ${r.reviewer}: ${r.findings.slice(0, 1_500)}`),
          ].join("\n");
        }),
      );
      return lines.join("\n") || "No tasks were given out.";
    },

    async "task.integrate"(context, _session, input) {
      const tasks = new Map((await deps.tasks(context.runId)).map((t) => [t.id, t]));
      // Whoever names a task means the work that took its place.
      const current = (id: string): string => {
        const next = [...tasks.values()].find((t) => t.replaces === id);
        return next ? current(next.id) : id;
      };
      const wanted = input.taskIds.map(current);
      // Work built on another task holds that task's changes too.
      const covered = coveredBy(wanted, tasks);
      const ready: { task: MissionTask; sha256: string }[] = [];
      // All are checked before the first one is applied.
      for (const taskId of new Set(wanted.filter((t) => !covered.has(t)))) {
        const task = tasks.get(taskId);
        if (!task || task.reviewOf) throw new Refusal(`${taskId} is not a task of yours that produces work.`);
        const patch = task.state === "DONE" && task.patchId ? await deps.patch(task.patchId) : null;
        if (!patch) throw new Refusal(`${taskId} is ${task.state} and has no patch to integrate.`);
        const verdict = patch.status === "STALE" ? "none" : reviewVerdict(patch, await deps.reviews(patch.id));
        if (verdict !== "approved") throw new Refusal(verdict === "rejected" ? `A reviewer rejected the patch of ${taskId}. Have it reworked, then reviewed again.` : `Nobody has reviewed the current patch of ${taskId}. Assign a review first.`);
        ready.push({ task, sha256: patch.sha256 });
      }
      const done: string[] = [];
      for (const { task, sha256 } of ready) {
        try {
          done.push(`${task.id}: ${await deps.applyPatch(context.runId, sha256)} files changed`);
        } catch (error) {
          throw new Refusal(`${done.length ? `Integrated ${done.join("; ")}. ` : ""}${task.id} does not fit: ${(error as Error).message}. Assign a task that depends on both sides and settles it.`);
        }
      }
      return `${done.join("\n")}\nRun the repository's checks now: each patch passed alone, but not yet together.`;
    },

    async "knowledge.propose"(context, session, input) {
      if (!session.repositoryId) throw new Refusal("This work has no repository.");
      const files = await Promise.all(input.paths.map(async (path) => ({ path, hash: await deps.fileHash(context.runId, path) })));
      const missing = files.filter((f) => f.hash === null).map((f) => f.path);
      if (missing.length) throw new Refusal(`These files cannot be read: ${missing.join(", ")}.`);
      const isNew = await deps.proposeKnowledge({ id: `know_${context.toolExecutionId}`, companyId: session.companyId, repositoryId: session.repositoryId, kind: input.kind, statement: input.statement, evidence: input.evidence, files: files as { path: string; hash: string }[], proposedBy: context.agentId, runId: context.runId });
      return isNew ? "Kept as a proposal. Later runs are told once a person has confirmed it." : "This is known or was proposed already.";
    },

    async "review.submit"(context, _session, input) {
      const task = await deps.taskOfRun(context.runId);
      const patch = task?.reviewOf && task.patchId ? await deps.patch(task.patchId) : null;
      if (!patch) throw new Refusal("This run was not asked to review a patch.");
      if (patch.authorAgentId === context.agentId) throw new Refusal("You wrote this patch and cannot review it.");
      await deps.addReview({ id: `rev_${context.toolExecutionId}`, patchId: patch.id, sha256: patch.sha256, reviewerActorId: context.agentId, reviewerRunId: context.runId, verdict: input.verdict, findings: input.findings });
      return `Recorded: ${input.verdict} for patch ${patch.id} (sha256 ${patch.sha256.slice(0, 12)}).`;
    },
  };

  const adapters = new Map<string, RuntimeToolAdapter>(
    Object.entries(handlers).map(([toolId, handle]) => [
      toolId,
      {
        async execute(context, rawInput) {
          const failed = (code: string, message: string) => ({ status: "failed" as const, error: { code, message } });
          const parsed = ORG_TOOL_INPUTS[toolId as keyof Inputs].safeParse(rawInput);
          if (!parsed.success) return failed("INVALID_INPUT", `Invalid ${toolId} input: ${parsed.error.issues[0]?.path.join(".")} ${parsed.error.issues[0]?.message}`);
          const session = await deps.loadSession(context.runId);
          if (!session || !context.toolExecutionId) return failed("RUNTIME_UNAVAILABLE", `${toolId} works only inside an autonomous run.`);
          try {
            return { status: "succeeded", output: await (handle as (c: unknown, s: AgentSession, i: unknown) => Promise<string>)(context, session, parsed.data) };
          } catch (error) {
            if (error instanceof Refusal) return failed("REFUSED", error.message);
            throw error;
          }
        },
      },
    ]),
  );
  return { getAdapter: (toolId) => adapters.get(toolId) ?? null };
}
