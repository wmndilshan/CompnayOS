import { z } from "zod";
import { TOOL_BY_ID } from "../domain/tools.ts";
import type { ModelTool } from "../ports/agent-model.ts";
import { CODE_TOOLS } from "./code-tools.ts";
import { DEVELOPER_TOOL_INPUT_SCHEMAS } from "./developer-tools.ts";
import { EDIT_TOOLS } from "./edit-tools.ts";
import { ORG_TOOL_INPUTS } from "./org-tools.ts";
import { WORKBENCH_TOOL_INPUTS } from "./workbench-tools.ts";

/** What a model is told about each tool. The schema is the very one that the
 *  adapter checks, so the two cannot disagree. A tool without an adapter is not
 *  offered, whatever the role's list says. */
const DESCRIPTIONS: Record<string, string> = {
  "rag.pack": "Finds the code that matters for a question or a task, across the whole repository, and returns the relevant sections. Best first step for a new task: describe the task in one sentence, then add 8 to 15 names and technical words that the code itself probably uses (functions, types, options, files), also when you have to guess them.",
  "search.grep": "Finds lines that hold this exact text, in all files. Not a regular expression.",
  "search.glob": "Finds files by a glob pattern.",
  "search.semantic": "Finds definitions by name or by words that describe them.",
  "file.read": "Reads a file or a range of its lines, with the hash that an edit must name. Read before you edit.",
  "code.outline": "Lists the definitions, imports and importers of one file.",
  "code.callers": "Lists what calls a function or method, also through other callers with depth.",
  "code.callees": "Lists what a function calls.",
  "code.implementations": "Lists implementations of an interface and overrides of a method.",
  "code.impact": "Lists what a change to a file or symbol can affect, and the tests that reach it. Use before changing something shared.",
  "code.environment": "Describes the repository: projects, manifests, scripts, configuration.",
  "lsp.definition": "Finds where a name is defined.",
  "lsp.references": "Finds every use of a definition. Use `path` or `Type.member` when several definitions share the name.",
  "lsp.hover": "Gives the type and documentation of a definition.",
  "lsp.diagnostics": "Type-checks the named files and what imports them. Much faster than a build; use it after each edit.",
  "file.edit": "Replaces text in one file. `expectHash` is the hash from file_read, or from the last edit of that file. Each `old` must occur exactly once, or `line` must say where it starts. Copy `old` exactly, without line numbers.",
  "file.create": "Creates a new file. Fails if it exists.",
  "file.delete": "Deletes a file. A person must approve this first, so the run waits.",
  "file.apply_patch": "Changes several files together: all of them or none. Use when one change spans files.",
  "code.rename": "Renames a definition and every use of it, resolved by the compiler. Always prefer this to editing the uses one by one.",
  "git.status": "Lists the files this run has changed.",
  "git.diff": "Shows everything this run has changed.",
  "sandbox.exec": "Runs a short script in a sandbox: no network, no changes to files, little memory. javascript works everywhere (an ES module: use import); python and bash only where the worker has them. With `applyChanges` the script prints a JSON change set (the input of file_apply_patch) that is then applied.",
  "terminal.exec": "An interactive shell in your worktree, for programs that ask questions or keep running, and to try things out. Without `session` it opens one and returns its id; later calls continue it. It has no network and cannot change git. Returns what was shown since your last call, once it has been quiet for a moment. Do not use it for edits or for the repository's checks: the other tools do those better. Files must be deleted with file_delete.",
  "package.install": "Fetches the packages of one ecosystem. With `updateLockFile` it first brings the lock file in line with the manifest you changed (npm and pnpm). Packages named in the lock file are usually there already. A person must approve this first, so the run waits.",
  "test.run": "Runs the repository's tests.",
  "lint.run": "Runs the repository's linter.",
  "build.run": "Builds or type-checks the whole repository.",
  "message.send": "Sends a message to a colleague, named by agent id. It does not give them work and does not wait for an answer.",
  "task.assign": "Gives a piece of work to an agent who reports to you. It runs in its own worktree, at the same time as others that do not depend on it. The agent sees only what you write, so state the goal, the relevant files and how to tell it is done. `dependsOn` starts it from the finished work of other tasks. Its patch is reviewed by someone else without your doing. `reviewOf` asks for one more review of a task's patch, by someone other than its author. `replaces` hands a failed task to another agent, starting from what was done. `budgetUsd` limits what the part may cost, with everything its agent hands on.",
  "knowledge.propose": "Proposes a fact about this repository for later work, such as a convention nobody wrote down or a trap you fell into. Use it rarely, only for what cost you effort to find out and will matter again. A person confirms it.",
  "task.list": "Shows the state, patch and reviews of the tasks you gave out.",
  "task.integrate": "Brings the patches of finished tasks into your own worktree. Each needs an approving review of exactly that patch.",
  "review.submit": "Gives your verdict on the patch you were asked to review. Findings must name files and lines. Reject when the work is wrong, incomplete, or cannot be verified.",
};

const inputOf = (toolId: string): z.ZodType | undefined =>
  CODE_TOOLS[toolId]?.input ?? EDIT_TOOLS[toolId]?.input ?? DEVELOPER_TOOL_INPUT_SCHEMAS[toolId as keyof typeof DEVELOPER_TOOL_INPUT_SCHEMAS] ?? ORG_TOOL_INPUTS[toolId as keyof typeof ORG_TOOL_INPUTS] ?? WORKBENCH_TOOL_INPUTS[toolId];

/** Tools that change nothing, so several may run at once. */
const READ_ONLY = new Set([...Object.keys(CODE_TOOLS), "git.status", "git.diff", "task.list"]);
export const isReadOnlyTool = (toolId: string) => READ_ONLY.has(toolId);

/** Tools that change the worktree, after which earlier checks prove nothing. */
const CHANGES_FILES = new Set(["file.edit", "file.create", "file.delete", "file.apply_patch", "code.rename", "sandbox.exec", "terminal.exec", "package.install", "task.integrate"]);
export const changesFiles = (toolId: string) => CHANGES_FILES.has(toolId);

/** Steps of the loop itself. They have no effect outside the run. */
export const LOOP_TOOLS = {
  plan_update: { description: "Records your plan. Give all steps each time, with their state. People watch this.", input: z.object({ steps: z.array(z.object({ step: z.string().min(1).max(300), status: z.enum(["pending", "in_progress", "done", "dropped"]) }).strict()).min(1).max(30) }).strict() },
  finish: {
    description: "Says that the objective is met. The runtime then runs the repository's checks itself, and sends you back to work if one fails. Do not call it while something is known to be wrong or missing: call escalate for that.",
    input: z.object({ summary: z.string().min(1).max(20_000).describe("For the person who asked: the answer, or what was changed and how it was verified, and what was not done or not checked."), unusedTasks: z.array(z.string()).max(50).optional().describe("Coordinators: ids of finished tasks whose patches you leave out on purpose.") }).strict(),
  },
  escalate: { description: "Stops the run and asks a person. Use when you lack authority, information or a working environment, or when the objective contradicts itself.", input: z.object({ reason: z.string().min(1).max(4_000) }).strict() },
  wait_for_team: { description: "Waits, at no cost, until a task you gave out ends or a message arrives.", input: z.object({}).strict() },
} as const;
export type LoopTool = keyof typeof LOOP_TOOLS;

/** Function names may not hold dots. */
const modelName = (toolId: string) => toolId.replace(/\./g, "_");

const schemaOf = (input: z.ZodType) => {
  const { $schema: _, ...schema } = z.toJSONSchema(input, { io: "input" }) as Record<string, unknown>;
  return schema;
};

/** The tools this agent may ask for: on its list, and really there. */
export function toolsForModel(input: { allowed: string[]; hasAdapter: (toolId: string) => boolean; notes: Record<string, string>; hidden: string[]; coordinates: boolean }): { tools: ModelTool[]; idOf: Map<string, string> } {
  const idOf = new Map<string, string>();
  const tools: ModelTool[] = [];
  for (const toolId of [...new Set(input.allowed)].sort()) {
    const schema = inputOf(toolId);
    if (!schema || !TOOL_BY_ID.has(toolId) || !input.hasAdapter(toolId) || input.hidden.includes(toolId)) continue;
    idOf.set(modelName(toolId), toolId);
    tools.push({ name: modelName(toolId), description: `${DESCRIPTIONS[toolId] ?? TOOL_BY_ID.get(toolId)!.summary}${input.notes[toolId] ? ` ${input.notes[toolId]}` : ""}`, parameters: schemaOf(schema) });
  }
  for (const [name, tool] of Object.entries(LOOP_TOOLS)) {
    if (name === "wait_for_team" && !input.coordinates) continue;
    tools.push({ name, description: tool.description, parameters: schemaOf(tool.input) });
  }
  return { tools, idOf };
}
