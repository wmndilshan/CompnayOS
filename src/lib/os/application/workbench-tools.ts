import { z } from "zod";

import type { RuntimeToolAdapter, RuntimeToolResult, ToolRegistryPort } from "../domain/runtime-types.ts";
import type { Workbench } from "../infrastructure/workbench.ts";
import { plainText } from "./terminal-output.ts";

/** A shell and package installs for agents. Both only where the repository
 *  allows them, which is checked here again at every call. */

const KEYS = { enter: "\r", "ctrl-c": "\x03", "ctrl-d": "\x04", tab: "\t", escape: "\x1b", up: "\x1b[A", down: "\x1b[B", left: "\x1b[D", right: "\x1b[C" } as const;
/** So long without output counts as "has answered". */
const QUIET_MS = 400;
const SHOWN_CHARS = 16_000;

export const WORKBENCH_TOOL_INPUTS: Record<string, z.ZodType> = {
  "terminal.exec": z
    .object({
      session: z.string().max(100).optional().describe("The id of an open terminal. Leave out to open one."),
      text: z.string().max(16_000).optional().describe("Typed as it is. Add `key: enter` to send it."),
      key: z.enum(Object.keys(KEYS) as [keyof typeof KEYS, ...(keyof typeof KEYS)[]]).optional().describe("Pressed after the text."),
      waitMs: z.number().int().min(0).max(120_000).optional().describe("How long to wait for output at most. 10 seconds when left out."),
      close: z.boolean().optional(),
    })
    .strict(),
  "package.install": z.object({ ecosystem: z.enum(["npm", "pnpm", "python", "cargo", "go"]), updateLockFile: z.boolean().optional() }).strict(),
};

type Bench = Pick<Workbench, "rules" | "workspace" | "openTerminal" | "terminal" | "output" | "type" | "closeTerminal" | "prepare">;

export function createWorkbenchToolRegistry(bench: Bench): ToolRegistryPort {
  /** How far each agent has read its terminals. */
  const readTo = new Map<string, number>();
  const failed = (code: string, message: string): RuntimeToolResult => ({ status: "failed", error: { code, message } });

  /** New output, once the program is quiet, has ended, or time is up. */
  const listen = async (id: string, waitMs: number) => {
    const first = readTo.get(id) ?? 0;
    const parts: Uint8Array[] = [];
    let from = first;
    let missed = 0;
    let closed = false;
    for (const until = Date.now() + waitMs; !closed; ) {
      const left = until - Date.now();
      const part = await bench.output(id, from, parts.length ? Math.min(QUIET_MS, Math.max(left, 0)) : Math.max(left, 0));
      missed += part.from - from;
      from = part.from + part.data.length;
      closed = part.closed;
      if (part.data.length) parts.push(part.data);
      if (!part.data.length || left <= 0) break;
    }
    readTo.set(id, from);
    let text = plainText(Buffer.concat(parts));
    if (text.length > SHOWN_CHARS) {
      missed += text.length - SHOWN_CHARS;
      text = text.slice(-SHOWN_CHARS);
    }
    return { text: `${missed ? `[${missed} earlier characters are not shown]\n` : ""}${text || "(nothing new was shown)"}`, closed };
  };

  const terminal: RuntimeToolAdapter = {
    async execute(context, raw) {
      const parsed = WORKBENCH_TOOL_INPUTS["terminal.exec"].safeParse(raw);
      if (!parsed.success) return failed("INVALID_INPUT", `Invalid terminal.exec input: ${parsed.error.issues[0]?.message}`);
      const input = parsed.data as { session?: string; text?: string; key?: keyof typeof KEYS; waitMs?: number; close?: boolean };
      const workspace = await bench.workspace(context.runId);
      if (!(await bench.rules(workspace.repositoryId)).agentTerminals) return failed("TOOL_NOT_CONFIGURED", "Terminals for agents are not allowed in this repository.");
      let id = input.session;
      if (id) {
        const session = await bench.terminal(id);
        if (!session || session.runId !== context.runId || !session.byAgent) return failed("INVALID_INPUT", `You have no terminal ${id}. Call this without \`session\` to open one.`);
        if (session.state === "CLOSED") return failed("TERMINAL_CLOSED", `Terminal ${id} has ended. ${session.outcome ?? ""}`);
      } else {
        id = await bench.openTerminal({ runId: context.runId, actorId: context.agentId, byAgent: true, cols: 120, rows: 40 });
        // What is typed before the shell is ready can be lost.
        const greeting = await listen(id, 120_000);
        if (greeting.closed) return failed("TERMINAL_CLOSED", `The terminal did not open. ${(await bench.terminal(id))?.outcome ?? ""}\n${greeting.text}`);
      }
      const typed = `${input.text ?? ""}${input.key ? KEYS[input.key] : ""}`;
      if (typed && !(await bench.type(id, { data: Buffer.from(typed) }))) return failed("TERMINAL_CLOSED", `Terminal ${id} takes no input any more.`);
      const shown = input.close && !typed ? { text: "", closed: false } : await listen(id, typed || input.session ? (input.waitMs ?? 10_000) : 0);
      if (input.close) await bench.closeTerminal(id);
      const ended = shown.closed || input.close;
      if (ended) readTo.delete(id);
      return { status: "succeeded", output: `Terminal ${id}${ended ? " (closed)" : ""}\n${shown.text}` };
    },
  };

  const install: RuntimeToolAdapter = {
    async execute(context, raw) {
      const parsed = WORKBENCH_TOOL_INPUTS["package.install"].safeParse(raw);
      if (!parsed.success) return failed("INVALID_INPUT", `Invalid package.install input: ${parsed.error.issues[0]?.message}`);
      try {
        const done = await bench.prepare(context.runId, context.agentId, parsed.data as { ecosystem: string });
        return { status: "succeeded", output: `${done.made.packages} packages for ${done.ecosystem} are ${done.reused ? "there already" : "installed"}. Your checks and terminals opened from now on use them.` };
      } catch (error) {
        return failed("INSTALL_FAILED", (error as Error).message);
      }
    },
  };

  return { getAdapter: (toolId) => (toolId === "terminal.exec" ? terminal : toolId === "package.install" ? install : null) };
}
