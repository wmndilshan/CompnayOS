import { z } from "zod";

import type { Json } from "../domain/types.ts";
import type { RuntimeToolAdapter, RuntimeToolResult, ToolRegistryPort } from "../domain/runtime-types.ts";
import type { ExecutionRuntimePort } from "../ports/execution-runtime.ts";
import { WORKTREE_ROOT_WORKSPACE_ID } from "./coding-workspace.ts";
import { RUNNABLE_WORKSPACE_STATES } from "./developer-tools.ts";
import { developerToolExecutionId, type CodingWorkspacePort } from "./developer-tool-runtime.ts";

/* ---------------------------------------------------------------------------
 * Read-only code tools (see edit-tools.ts for the others), served by the Rust `code.query` capability.
 *
 * Role, risk and approval were decided by ToolExecutionRuntime before this
 * runs. What is decided here is WHICH code is visible: the run's own worktree,
 * looked up by run id. No schema below has a workspace field, and each is
 * strict, so an agent cannot name another run's.
 *
 * Results are rendered as text, not JSON: a model reads them, and paths plus
 * line numbers cost far fewer tokens than repeated keys.
 * ------------------------------------------------------------------------- */

const name = z.string().trim().min(1).max(200);
const path = z.string().trim().min(1).max(1_000);
const limit = z.number().int().min(1).max(200).optional();
/** `Type.member` or a path narrows a name that several definitions share. */
const which = { name, path: path.optional(), line: z.number().int().min(1).optional() };

interface CodeTool {
  op: string;
  input: z.ZodType<Record<string, Json | undefined>>;
  render(answer: never): string;
}

interface Located {
  path: string;
  line: number;
  test?: boolean;
}

interface Found extends Located {
  name: string;
  kind?: string;
  container?: string | null;
}

type Certainty = "exact" | "likely" | "possible";

const titled = (s: Found) => `${s.kind ? `${s.kind} ` : ""}${s.container ? `${s.container}.` : ""}${s.name}`;
const at = (s: Found) => `${s.path}:${s.line}: ${titled(s)}${testTag(s)}`;
/** Only what is not certain is marked. */
const doubt = (certainty: Certainty) => (certainty === "exact" ? "" : ` (${certainty})`);
/** A name nobody defines and a definition nobody uses are different answers. */
const defined = (definitions: Found[], omitted = 0) =>
  definitions.length ? `Defined at ${definitions.map((d) => `${d.path}:${d.line}`).join(", ")}${omitted ? ` and ${omitted} more places` : ""}` : "No definition of that name is indexed.";

const testTag = (item: Located) => (item.test ? " (test)" : "");
const shown = (count: number, total: number, noun: string) =>
  total > count ? `${count} of ${total} ${noun} shown, narrow the request for the rest` : `${total} ${noun}`;

export const CODE_TOOLS: Record<string, CodeTool> = {
  "search.grep": {
    op: "search",
    input: z
      .object({ text: z.string().min(3).max(500), pathPrefix: path.optional(), caseSensitive: z.boolean().optional(), limit })
      .strict(),
    render: (a: { matches: (Located & { text: string })[]; truncated: boolean }) =>
      [
        `${a.matches.length} matching lines${a.truncated ? ", more exist: narrow the request" : ""}`,
        ...a.matches.map((m) => `${m.path}:${m.line}: ${m.text}`),
      ].join("\n"),
  },
  "lsp.definition": {
    op: "symbols",
    input: z.object({ ...which, limit }).strict(),
    render: (a: { total: number; symbols: (Located & { name: string; kind: string; endLine: number; container: string | null })[] }) =>
      [
        shown(a.symbols.length, a.total, "definitions"),
        ...a.symbols.map((s) => `${s.path}:${s.line}-${s.endLine}: ${s.kind} ${s.container ? `${s.container}.` : ""}${s.name}${testTag(s)}`),
      ].join("\n"),
  },
  "lsp.references": {
    op: "references",
    input: z.object({ ...which, limit }).strict(),
    render: (a: {
      total: number;
      counts: Partial<Record<Certainty, number>>;
      basis: string;
      definitions: Found[];
      definitionsOmitted: number;
      references: (Located & { text: string; within: string | null; certainty: Certainty })[];
    }) =>
      [
        `${shown(a.references.length, a.total, "references")}: ${a.counts.exact ?? 0} exact, ${a.counts.likely ?? 0} likely, ${a.counts.possible ?? 0} possible. Basis: ${a.basis}`,
        defined(a.definitions, a.definitionsOmitted),
        ...a.references.map((r) => `${r.path}:${r.line}:${r.within ? ` in ${r.within}` : ""}${doubt(r.certainty)}${testTag(r)}: ${r.text}`),
      ].join("\n"),
  },
  "lsp.hover": {
    op: "hover",
    input: z.object(which).strict(),
    render: (a: { refused?: string; type?: string; documentation?: string; definition?: Found; definitions?: Found[] }) =>
      a.refused
        ? `${a.refused} ${defined(a.definitions ?? [])}`
        : [`${a.definition?.path}:${a.definition?.line}`, a.type, ...(a.documentation ? [a.documentation] : [])].join("\n"),
  },
  "lsp.diagnostics": {
    op: "diagnostics",
    input: z.object({ paths: z.array(path).min(1).max(50) }).strict(),
    render: (a: {
      refused?: string;
      checked: string[];
      notChecked: number;
      unresolvedImports: number;
      options: string;
      diagnostics: { path: string; line: number; code: string; severity: string; message: string }[];
    }) =>
      a.refused
        ? `Not checked: ${a.refused}`
        : [
            `${a.diagnostics.length} problems in ${a.checked.length} files (those named and what imports them). Options: ${a.options}`,
            ...(a.notChecked ? [`${a.notChecked} files that depend on them were not checked: too many, or not loaded.`] : []),
            ...(a.unresolvedImports ? [`${a.unresolvedImports} imports have no types here, so problems in code that uses them can be missed or false.`] : []),
            ...a.diagnostics.map((d) => `${d.path}:${d.line}: ${d.severity} ${d.code}: ${d.message}`),
          ].join("\n"),
  },
  "file.read": {
    op: "read",
    input: z.object({ path, line: z.number().int().min(1).optional(), endLine: z.number().int().min(1).optional() }).strict(),
    render: (a: { path: string; found: boolean; hash: string; totalLines: number; line: number; endLine: number; text: string }) =>
      a.found
        ? `${a.path} lines ${a.line}-${a.endLine} of ${a.totalLines}, hash ${a.hash}\n${a.text}`
        : `${a.path} cannot be read: it is missing, ignored, hidden, withheld as a secret, not text, or over 1 MiB.`,
  },
  "code.callers": {
    op: "callers",
    input: z.object({ ...which, depth: z.number().int().min(1).max(5).optional(), limit }).strict(),
    render: (a: {
      ambiguous?: string | null;
      total: number;
      truncated: boolean;
      definitions: Found[];
      definitionsOmitted: number;
      callers: { path: string; symbol: string; line: number; depth: number; certainty: Certainty; test: boolean }[];
    }) =>
      [
        a.ambiguous ?? `${a.truncated ? "at least " : ""}${a.total} callers`,
        defined(a.definitions, a.definitionsOmitted),
        ...a.callers.map((c) => `${c.path}:${c.line}: ${c.symbol || "top level"}${c.depth > 1 ? ` (${c.depth} calls away)` : ""}${doubt(c.certainty)}${testTag(c)}`),
      ].join("\n"),
  },
  "code.callees": {
    op: "callees",
    input: z.object(which).strict(),
    render: (a: { definitions: Found[]; basis: string; callees: { from: string; name: string; line: number; certainty: Certainty; targets: Found[] }[] }) =>
      [
        `${a.callees.length} calls. Basis: ${a.basis}`,
        defined(a.definitions),
        ...a.callees.map((c) => `line ${c.line}: ${c.name}${doubt(c.certainty)} -> ${c.targets.map((t) => `${t.path}:${t.line}`).join(", ")}`),
      ].join("\n"),
  },
  "code.implementations": {
    op: "implementations",
    input: z.object(which).strict(),
    render: (a: { definitions: Found[]; basis: string; implementations: Found[] }) =>
      [`${a.implementations.length} implementations or overrides. Basis: ${a.basis}`, defined(a.definitions), ...a.implementations.map(at)].join("\n"),
  },
  "rag.pack": {
    op: "context",
    input: z.object({ query: z.string().trim().min(1).max(4_000), budgetTokens: z.number().int().min(200).max(24_000).optional() }).strict(),
    render: (a: {
      chunks: (Located & { endLine: number; reasons: string[]; text: string })[];
      estimatedTokens: number;
      considered: number;
      staleSkipped: number;
      relatedTests: string[];
      leftOut: string[];
      alsoRelevant: string[];
    }) =>
      [
        `${a.chunks.length} of ${a.considered} candidate sections, about ${a.estimatedTokens} tokens`,
        ...(a.staleSkipped ? [`${a.staleSkipped} sections skipped: the file changed while reading`] : []),
        ...(a.relatedTests.length ? [`Related tests: ${a.relatedTests.join(", ")}`] : []),
        ...(a.leftOut?.length ? [`No room for these sections, best first; read the ones you need by their lines:\n${a.leftOut.map((l) => `  ${l}`).join("\n")}`] : []),
        ...(a.alsoRelevant.length ? [`Ranked but left out by the budget: ${a.alsoRelevant.join(", ")}`] : []),
        ...a.chunks.map((c) => `\n--- ${c.path}:${c.line}-${c.endLine} (matched by ${c.reasons.join(", ")})\n${c.text.trimEnd()}`),
      ].join("\n"),
  },
  "code.outline": {
    op: "outline",
    input: z.object({ path }).strict(),
    render: (a: {
      path: string;
      indexed: boolean;
      language: string;
      symbols: { name: string; kind: string; line: number; endLine: number; container: string | null }[];
      imports: string[] | null;
      importedBy: string[] | null;
    }) =>
      a.indexed
        ? [
            `${a.path} (${a.language})`,
            `Imports: ${a.imports?.join(", ") ?? "none resolved in this workspace"}`,
            `Imported by: ${a.importedBy?.join(", ") ?? "none found"}`,
            ...a.symbols.map((s) => `${s.line}-${s.endLine}: ${s.kind} ${s.container ? `${s.container}.` : ""}${s.name}`),
          ].join("\n")
        : `${a.path} is not indexed: it is missing, ignored, hidden, withheld as a secret, or over 1 MiB.`,
  },
  "code.impact": {
    op: "impact",
    input: z
      .object({ path: path.optional(), symbol: name.optional() })
      .strict()
      .refine((v) => v.path !== undefined || v.symbol !== undefined, "give a path, a symbol or both"),
    render: (a: {
      seeds: string[];
      totalDependents: number;
      totalTests: number;
      dependents: { path: string; distance: number }[];
      tests: { path: string; distance: number }[];
      basis: string;
      /** Only when a symbol was given: what its uses reach, not just its file. */
      affected?: { path: string; symbol: string; line: number; depth: number; certainty: Certainty }[];
      affectedTruncated?: boolean;
      affectedTests?: string[];
      ambiguous?: string | null;
    }) =>
      a.seeds.length === 0
        ? "Nothing indexed matches that path or symbol, so its impact is unknown."
        : [
            ...(a.ambiguous ? [a.ambiguous] : []),
            ...(a.affected && !a.ambiguous
              ? [
                  `${a.affectedTruncated ? "At least " : ""}${a.affected.length} places use it, directly or through others:`,
                  ...a.affected.map((d) => `${d.path}:${d.line}: ${d.symbol || "top level"} (depth ${d.depth})${doubt(d.certainty)}`),
                  `Tests that reach it: ${a.affectedTests?.join(", ") || "none found"}`,
                ]
              : []),
            `Files behind ${a.seeds.join(", ")}. Basis: ${a.basis}`,
            `${shown(a.dependents.length, a.totalDependents, "dependent files")}:`,
            ...a.dependents.map((d) => `${d.path} (distance ${d.distance})`),
            `${shown(a.tests.length, a.totalTests, "dependent tests")}:`,
            ...a.tests.map((d) => `${d.path} (distance ${d.distance})`),
          ].join("\n"),
  },
  "code.environment": {
    op: "environment",
    input: z.object({}).strict(),
    render: (a: { projects: Json[]; fileCounts: Record<string, number>; unreadableManifests: string[]; truncated: boolean; configFiles: string[]; services: { name: string; file: string }[]; execution: Json }) =>
      [
        `File counts: ${Object.entries(a.fileCounts).map(([k, v]) => `${k} ${v}`).join(", ")}`,
        ...(a.unreadableManifests.length ? [`Unreadable manifests: ${a.unreadableManifests.join(", ")}`] : []),
        ...a.projects.map((p) => `Project: ${JSON.stringify(p)}`),
        ...(a.services.length ? [`Services: ${a.services.map((s) => `${s.name} (${s.file})`).join(", ")}`] : []),
        ...(a.configFiles.length ? [`Config files: ${a.configFiles.join(", ")}`] : []),
        `This worker can run: ${JSON.stringify(a.execution)}`,
        ...(a.truncated ? ["More projects or config files exist than are listed."] : []),
      ].join("\n"),
  },
};

export interface CodeToolDeps {
  execution: ExecutionRuntimePort;
  workspaces: CodingWorkspacePort;
}

function failure(code: string, message: string): RuntimeToolResult {
  return { status: "failed", error: { code, message } };
}

/** The names on the lines this run changed. None when git cannot say: they only
 *  decide what is checked first. */
async function touchedNames(deps: CodeToolDeps, worktreeId: string, toolExecutionId: string): Promise<string[]> {
  const outcome = await deps.execution
    .execute({
      executionId: developerToolExecutionId(`${toolExecutionId}.touched`),
      kind: "git.diff",
      workspaceId: WORKTREE_ROOT_WORKSPACE_ID,
      payload: { worktreeId, includePatch: true },
      timeoutMs: 10_000,
    })
    .catch(() => null);
  return namesChangedBy(String(outcome?.output?.patch ?? ""));
}

/** Names that appear or disappear in a patch, and names declared on a changed
 *  line: `run(a)` turned into `run(a, b)` concerns whoever mentions `run`. */
export function namesChangedBy(patch: string): string[] {
  const lines = (sign: string) => patch.split("\n").filter((l) => l.startsWith(sign) && !l.startsWith(`${sign.repeat(3)} `)).map((l) => l.slice(1));
  const words = (text: string[]) => new Set(text.join("\n").match(/[A-Za-z_$][\w$]{2,}/g) ?? []);
  const [old, now] = [lines("-"), lines("+")];
  const [before, after] = [words(old), words(now)];
  const declared = [...old, ...now].flatMap((l) => /^\s*(?:(?:export|default|declare|abstract|public|protected|private|static|readonly|override|async|function|class|interface|type|enum|const|let|var|get|set)\s+)*\*?([A-Za-z_$][\w$]{2,})\s*[<(:=?{]/.exec(l)?.[1] ?? []);
  return [...new Set([...declared, ...[...before].filter((w) => !after.has(w)), ...[...after].filter((w) => !before.has(w))])].slice(0, 200);
}

/** What this run has already changed, which is context for whatever it does next. */
async function changedFiles(deps: CodeToolDeps, worktreeId: string, toolExecutionId: string): Promise<string> {
  const outcome = await deps.execution
    .execute({
      executionId: developerToolExecutionId(`${toolExecutionId}.changes`),
      kind: "git.status",
      workspaceId: WORKTREE_ROOT_WORKSPACE_ID,
      payload: { worktreeId },
      timeoutMs: 10_000,
    })
    .catch(() => null);
  if (outcome?.status !== "SUCCEEDED" || !outcome.output) return "Files changed in this worktree: unknown, git.status failed";
  const files = (outcome.output.files as unknown as { path: string }[]).map((f) => f.path);
  return `Files changed in this worktree: ${files.slice(0, 30).join(", ") || "none"}${files.length > 30 ? ` and ${files.length - 30} more` : ""}`;
}

function createCodeToolAdapter(toolId: string, tool: CodeTool, deps: CodeToolDeps): RuntimeToolAdapter {
  return {
    async execute(context, rawInput) {
      const parsed = tool.input.safeParse(rawInput);
      if (!parsed.success) {
        return failure("INVALID_INPUT", `Invalid ${toolId} input: ${parsed.error.issues[0]?.message ?? "rejected"}`);
      }
      if (!context.toolExecutionId) {
        return failure("RUNTIME_UNAVAILABLE", `${toolId} requires a ToolExecution identity.`);
      }
      const workspace = await deps.workspaces.loadWorkspaceForRun(context.runId);
      if (!workspace || workspace.agentRunId !== context.runId || !RUNNABLE_WORKSPACE_STATES.has(workspace.state)) {
        return failure("WORKSPACE_NOT_RUNNABLE", `AgentRun ${context.runId} has no ready CodingWorkspace to read.`);
      }
      const touched: Record<string, Json> = toolId === "lsp.diagnostics" ? { touched: await touchedNames(deps, workspace.id, context.toolExecutionId) } : {};
      const changes = toolId === "rag.pack" ? changedFiles(deps, workspace.id, context.toolExecutionId) : null;
      const outcome = await deps.execution.execute({
        executionId: developerToolExecutionId(context.toolExecutionId),
        kind: "code.query",
        workspaceId: WORKTREE_ROOT_WORKSPACE_ID,
        // The control plane's values come last, so no input can replace them.
        payload: { ...(parsed.data as Record<string, Json>), ...touched, op: tool.op, worktreeId: workspace.id },
        timeoutMs: 60_000,
        metadata: { agentRunId: context.runId, toolExecutionId: context.toolExecutionId },
      });
      if (outcome.status !== "SUCCEEDED" || !outcome.output) {
        return failure(outcome.error?.code ?? outcome.status, `${toolId} failed: ${outcome.error?.message ?? outcome.status}`);
      }
      // What the index could not see, so "0 found" is never read as "does not exist".
      const index = outcome.output.index as { withheld: number; truncated: boolean };
      const compiler = outcome.output.compiler as { answered: number; skipped: number; reason?: string } | undefined;
      const gaps = [
        ...(compiler?.skipped ? [`Note: the compiler answered for ${compiler.answered} of ${compiler.answered + compiler.skipped} definitions (${compiler.reason}). The rest is matched by name and import.`] : []),
        ...(index.withheld ? [`Note: ${index.withheld} files with secret-like names (such as credentials.*) are not searched.`] : []),
        ...(index.truncated ? ["WARNING: the workspace exceeds the file limit, so results are incomplete."] : []),
      ];
      return { status: "succeeded", output: [tool.render(outcome.output as never), ...(changes ? [await changes] : []), ...gaps].join("\n") };
    },
    async cancel(toolExecutionId) {
      await deps.execution.cancel?.(developerToolExecutionId(toolExecutionId));
    },
  };
}

/** Null for every other tool, which ToolExecutionRuntime reports as
 *  TOOL_NOT_FOUND rather than simulating a result. */
export function createCodeToolRegistry(deps: CodeToolDeps): ToolRegistryPort {
  const adapters = new Map(Object.entries(CODE_TOOLS).map(([id, tool]) => [id, createCodeToolAdapter(id, tool, deps)]));
  return { getAdapter: (toolId) => adapters.get(toolId) ?? null };
}
