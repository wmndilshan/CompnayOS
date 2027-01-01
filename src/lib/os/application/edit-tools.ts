import { z } from "zod";

import type { RuntimeToolAdapter, RuntimeToolContext, RuntimeToolResult, ToolRegistryPort } from "../domain/runtime-types.ts";
import type { Json } from "../domain/types.ts";
import type { ExecutionKind, ProcessExecOutput } from "../ports/execution-runtime.ts";
import type { CodeToolDeps } from "./code-tools.ts";
import { WORKTREE_ROOT_WORKSPACE_ID, type CodingWorkspace } from "./coding-workspace.ts";
import { analyzeOutput, describeReport } from "./diagnostics.ts";
import { RUNNABLE_WORKSPACE_STATES, excerpt } from "./developer-tools.ts";
import { developerToolExecutionId } from "./developer-tool-runtime.ts";

/* ---------------------------------------------------------------------------
 * Tools that change a run's worktree, and scripts.
 *
 * Every change goes through the worker's `code.edit`: all files or none, each
 * named with the hash that was read. ToolExecutionRuntime checked the path of
 * the request; a request that touches several files is checked here for each one
 * with `context.authorizePath`, which asks the same gateway.
 *
 * A script cannot write to the worktree (the SCRIPT profile). It may print a
 * change set, which then takes the same way as any other edit.
 *
 * file.delete needs an approval. A caller that passes `validate` stores its input
 * redacted, so the approved call then names no file and is refused.
 * ------------------------------------------------------------------------- */

const path = z.string().min(1).max(1_000);
const hash = z.string().regex(/^[0-9a-f]{64}$/, "expectHash is the hash that file.read reported");
const text = z.string().max(1024 * 1024);
const replacements = z
  .array(z.object({ old: text.min(1), new: text, line: z.number().int().min(1).optional() }).strict())
  .min(1)
  .max(5_000);
const changeSet = z
  .object({
    files: z
      .array(
        z.union([
          z.object({ path, create: text }).strict(),
          z.object({ path, expectHash: hash, replacements }).strict(),
        ]), // No deletion: that is file.delete, which asks a person first.
      )
      .min(1)
      .max(500),
  })
  .strict();
type FileChange = z.infer<typeof changeSet>["files"][number] | { path: string; expectHash: string; delete: true };
interface ChangeSet {
  files: FileChange[];
}

const INTERPRETERS = {
  javascript: { program: "node", args: ["--input-type=module", "-"] },
  python: { program: "python3", args: ["-I", "-"] },
  bash: { program: "bash", args: ["--noprofile", "--norc", "-s"] },
} as const;

class Refused extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** One tool call, bound to the run's own worktree. */
interface Call {
  context: RuntimeToolContext;
  workspace: CodingWorkspace;
  /** `step` tells apart the executions of one call, so a retry replays each. */
  run(step: string, kind: ExecutionKind, payload: Record<string, Json>, timeoutMs?: number): Promise<Record<string, Json>>;
}

async function applyChanges(call: Call, changes: ChangeSet): Promise<string> {
  for (const file of changes.files) {
    // Absent means nobody can check, which is a no.
    const refusal = call.context.authorizePath ? call.context.authorizePath(file.path) : "this runtime cannot check paths";
    if (refusal) throw new Refused("PATH_NOT_ALLOWED", `${file.path}: ${refusal} No file was changed.`);
  }
  const done = await call.run("apply", "code.edit", changes as unknown as Record<string, Json>);
  const files = done.files as unknown as { path: string; change: string; hash: string | null; linesBefore: number; linesAfter: number }[];
  return [
    `${files.length} files changed`,
    ...files.map((f) => `${f.path}: ${f.change}, ${f.linesBefore} -> ${f.linesAfter} lines${f.hash ? `, hash ${f.hash}` : ""}`),
  ].join("\n");
}

interface RenamePlan {
  refused?: string;
  definitions?: { path: string; line: number }[];
  edits: ChangeSet["files"];
  places: number;
  unresolved: [string, number][];
}

interface EditTool {
  input: z.ZodType;
  execute(call: Call, input: never): Promise<string>;
}

export const EDIT_TOOLS: Record<string, EditTool> = {
  "file.edit": {
    input: z.object({ path, expectHash: hash, replacements }).strict(),
    execute: (call, input: { path: string; expectHash: string; replacements: z.infer<typeof replacements> }) => applyChanges(call, { files: [input] }),
  },
  "file.create": {
    input: z.object({ path, content: text }).strict(),
    execute: (call, input: { path: string; content: string }) => applyChanges(call, { files: [{ path: input.path, create: input.content }] }),
  },
  "file.delete": {
    input: z.object({ path, expectHash: hash }).strict(),
    execute: (call, input: { path: string; expectHash: string }) => applyChanges(call, { files: [{ ...input, delete: true }] }),
  },
  "file.apply_patch": {
    input: changeSet,
    execute: applyChanges,
  },
  "code.rename": {
    input: z
      .object({
        name: z.string().trim().min(1).max(200),
        path: path.optional(),
        line: z.number().int().min(1).optional(),
        newName: z.string().min(1).max(200),
        /** Apply although some uses could not be resolved; they are listed. */
        acceptUnresolved: z.boolean().optional(),
      })
      .strict(),
    execute: async (call, { acceptUnresolved, ...input }: { acceptUnresolved?: boolean; name: string; newName: string }) => {
      const plan = (await call.run("plan", "code.query", { ...input, op: "rename" })) as unknown as RenamePlan;
      if (plan.refused) {
        const seen = (plan.definitions ?? []).map((d) => `${d.path}:${d.line}`).join(", ");
        throw new Refused("RENAME_REFUSED", `${plan.refused}${seen ? ` Definitions: ${seen}.` : ""} No file was changed.`);
      }
      const open = plan.unresolved.map(([file, line]) => `${file}:${line}`);
      if (open.length && !acceptUnresolved) {
        throw new Refused(
          "RENAME_UNCERTAIN",
          `${open.length} lines mention ${input.name} on a value without a known type: ${open.slice(0, 20).join(", ")}. Check them, then repeat with acceptUnresolved. No file was changed.`,
        );
      }
      const done = await applyChanges(call, { files: plan.edits });
      return [`Renamed ${plan.places} places`, done, ...(open.length ? [`Not changed, type unknown: ${open.slice(0, 50).join(", ")}`] : [])].join("\n");
    },
  },
  "git.status": {
    input: z.object({}).strict(),
    execute: async (call) => {
      const s = (await call.run("status", "git.status", {})) as unknown as { headCommit: string; files: { path: string; staged: string | null; unstaged: string | null }[] };
      return [`${s.files.length} changed files, HEAD is ${s.headCommit}`, ...s.files.map((f) => `${f.path}: ${f.unstaged ?? f.staged}`)].join("\n");
    },
  },
  "git.diff": {
    input: z.object({ includePatch: z.boolean().optional() }).strict(),
    execute: async (call, input: { includePatch?: boolean }) => {
      const d = (await call.run("diff", "git.diff", { includePatch: input.includePatch ?? true })) as unknown as {
        baseCommit: string;
        patch?: string;
        files: { path: string; changeType: string; additions: number | null; deletions: number | null; contentExcluded: boolean }[];
      };
      return [
        `${d.files.length} files differ from ${d.baseCommit}`,
        ...d.files.map((f) => `${f.path}: ${f.changeType} +${f.additions ?? "?"} -${f.deletions ?? "?"}${f.contentExcluded ? " (content withheld)" : ""}`),
        ...(d.patch ? [d.patch] : []),
      ].join("\n");
    },
  },
  "sandbox.exec": {
    input: z
      .object({
        language: z.enum(["javascript", "python", "bash"]),
        code: z.string().min(1).max(200_000),
        timeoutMs: z.number().int().min(100).max(120_000).optional(),
        /** Apply what the script prints: the input of file.apply_patch, as JSON. */
        applyChanges: z.boolean().optional(),
      })
      .strict(),
    execute: async (call, input: { language: keyof typeof INTERPRETERS; code: string; timeoutMs?: number; applyChanges?: boolean }) => {
      const timeoutMs = input.timeoutMs ?? 30_000;
      const { program, args } = INTERPRETERS[input.language];
      const limit = input.applyChanges ? 8 * 1024 * 1024 : 256 * 1024;
      const out = (await call.run(
        "script",
        "process.exec",
        { program, args: [...args], stdin: input.code, workingDirectory: call.workspace.id, sandboxProfile: "SCRIPT", timeoutMs, stdoutLimitBytes: limit, stderrLimitBytes: 256 * 1024 },
        timeoutMs,
      )) as unknown as ProcessExecOutput;
      if (!input.applyChanges) {
        const cut = out.stdoutTruncated || out.stderrTruncated ? "\nThe output was cut at its limit." : "";
        return `Exit 0 after ${out.durationMs}ms\n${excerpt(out.stdout, 32 * 1024)}${out.stderr ? `\nstderr:\n${excerpt(out.stderr)}` : ""}${cut}`;
      }
      let printed: unknown;
      try {
        if (out.stdoutTruncated) throw new Error("it is over 8 MiB");
        printed = JSON.parse(out.stdout);
      } catch (error) {
        throw new Refused("INVALID_CHANGES", `The script did not print one JSON change set: ${(error as Error).message}. No file was changed.`);
      }
      const changes = changeSet.safeParse(printed);
      if (!changes.success) throw new Refused("INVALID_CHANGES", `The printed change set is invalid: ${changes.error.issues[0]?.message}. No file was changed.`);
      return applyChanges(call, changes.data);
    },
  },
};

const executionIds = (toolExecutionId: string) => (step: string) => developerToolExecutionId(`${toolExecutionId}.${step}`);

function createEditToolAdapter(toolId: string, tool: EditTool, deps: CodeToolDeps): RuntimeToolAdapter {
  /** The step a tool call is at, which is what cancelling it must reach. */
  const active = new Map<string, string>();
  return {
    async execute(context, rawInput): Promise<RuntimeToolResult> {
      const failed = (code: string, message: string): RuntimeToolResult => ({ status: "failed", error: { code, message } });
      const parsed = tool.input.safeParse(rawInput);
      if (!parsed.success) return failed("INVALID_INPUT", `Invalid ${toolId} input: ${parsed.error.issues[0]?.message ?? "rejected"}`);
      const id = context.toolExecutionId;
      if (!id) return failed("RUNTIME_UNAVAILABLE", `${toolId} requires a ToolExecution identity.`);
      const workspace = await deps.workspaces.loadWorkspaceForRun(context.runId);
      if (!workspace || workspace.agentRunId !== context.runId || !RUNNABLE_WORKSPACE_STATES.has(workspace.state)) {
        return failed("WORKSPACE_NOT_RUNNABLE", `AgentRun ${context.runId} has no ready CodingWorkspace.`);
      }
      const call: Call = {
        context,
        workspace,
        run: async (step, kind, payload, timeoutMs = 60_000) => {
          active.set(id, step);
          const outcome = await deps.execution.execute({
            executionId: executionIds(id)(step),
            kind,
            workspaceId: WORKTREE_ROOT_WORKSPACE_ID,
            // A process is bound by its working directory, all else by this id.
            payload: kind === "process.exec" ? payload : { ...payload, worktreeId: workspace.id },
            timeoutMs,
            metadata: { agentRunId: context.runId, toolExecutionId: id },
          });
          if (outcome.status === "SUCCEEDED" && outcome.output) return outcome.output;
          const output = outcome.output as unknown as ProcessExecOutput | undefined;
          const evidence = output?.stderr || output?.stdout ? `\n${describeReport(analyzeOutput(output))}\n${excerpt(output.stderr || output.stdout)}` : "";
          throw new Refused(outcome.error?.code ?? outcome.status, `${toolId} failed: ${outcome.error?.message ?? outcome.status}${evidence}`);
        },
      };
      try {
        return { status: "succeeded", output: await tool.execute(call, parsed.data as never) };
      } catch (error) {
        if (error instanceof Refused) return failed(error.code, error.message);
        throw error;
      } finally {
        active.delete(id);
      }
    },
    async cancel(toolExecutionId) {
      const step = active.get(toolExecutionId);
      if (step) await deps.execution.cancel?.(executionIds(toolExecutionId)(step));
    },
  };
}

export function createEditToolRegistry(deps: CodeToolDeps): ToolRegistryPort {
  const adapters = new Map(Object.entries(EDIT_TOOLS).map(([id, tool]) => [id, createEditToolAdapter(id, tool, deps)]));
  return { getAdapter: (toolId) => adapters.get(toolId) ?? null };
}
