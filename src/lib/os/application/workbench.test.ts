import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { compareFiles } from "./file-changes.ts";
import { plainText, TerminalOutput } from "./terminal-output.ts";
import { createWorkbenchToolRegistry } from "./workbench-tools.ts";

const bytes = (text: string) => new TextEncoder().encode(text);
const textOf = (data: Uint8Array) => new TextDecoder().decode(data);

describe("terminal output", () => {
  it("gives a reader what follows the place it names", () => {
    const output = new TerminalOutput();
    output.push(bytes("hello "), 0);
    output.push(bytes("world"), 0);
    assert.deepEqual([output.read(0).from, textOf(output.read(0).data)], [0, "hello world"]);
    assert.equal(textOf(output.read(4).data), "o world");
    assert.equal(textOf(output.read(0, 3).data), "hel");
    assert.equal(output.read(11).data.length, 0);
  });

  it("keeps places when old output is dropped here or at the worker", () => {
    const output = new TerminalOutput(8);
    output.push(bytes("aaaaaa"), 0);
    output.push(bytes("bbbbbb"), 0);
    assert.deepEqual([output.read(0).from, textOf(output.read(0).data)], [6, "bbbbbb"]);
    output.push(bytes("cc"), 100);
    assert.deepEqual([output.read(12).from, textOf(output.read(12).data), output.end], [112, "cc", 114]);
  });

  it("never sends a reader back while the worker repeats what it kept", () => {
    const output = new TerminalOutput();
    output.push(bytes("0123456789"), 0);
    output.restart();
    assert.deepEqual([output.read(10).from, output.read(10).data.length], [10, 0]);
    output.push(bytes("0123"), 0);
    assert.equal(output.read(10).data.length, 0);
    output.push(bytes("456789ab"), 0);
    assert.equal(textOf(output.read(10).data), "ab");
  });

  it("wakes a waiting reader at new output and at the end", async () => {
    const output = new TerminalOutput();
    const first = output.after(0, 5_000);
    output.push(bytes("x"), 0);
    await first;
    const second = output.after(1, 5_000);
    output.close();
    await second;
    await new TerminalOutput().after(0, 20);
  });

  it("is plain text for a model", () => {
    assert.equal(plainText(bytes("\x1b]0;title\x07\x1b[1;32mok\x1b[0m done\r\n10%\r50%\r100%\r\nab\x08c\x1b(B\x07")), "ok done\n100%\nac");
  });
});

describe("what a person changed", () => {
  it("is told by content, also for files the agent had already changed", () => {
    assert.deepEqual(compareFiles({ a: "1", b: "2", c: "new 3", d: "4", e: "deleted", same: "s" }, { a: "9", c: "deleted", e: "5", n: "new 6", m: "7", x: "deleted", same: "s" }), [
      { path: "a", change: "changed" },
      { path: "b", change: "put back" },
      { path: "c", change: "deleted" },
      { path: "d", change: "put back" },
      { path: "e", change: "changed" },
      { path: "m", change: "changed" },
      { path: "n", change: "added" },
      { path: "x", change: "deleted" },
    ]);
    assert.deepEqual(compareFiles({ made: "new 1" }, {}), [{ path: "made", change: "deleted" }]);
  });
});

describe("an agent's terminal", () => {
  const bench = (allowed = true) => {
    const output = new TerminalOutput();
    const typed: string[] = [];
    let state: "OPEN" | "CLOSED" = "OPEN";
    return {
      typed,
      output,
      deps: {
        rules: async () => ({ agentTerminals: allowed, installs: allowed, installScripts: false }),
        workspace: async () => ({ repositoryId: "r" }) as never,
        openTerminal: async () => (output.push(bytes("$ "), 0), "term_1"),
        terminal: async (id: string) => (id === "term_1" ? { id, runId: "run", openedBy: "a", byAgent: true, state, outcome: null, shownBytes: 0, openedAt: "", closedAt: null } : id === "term_person" ? { id, runId: "run", openedBy: "p", byAgent: false, state: "OPEN" as const, outcome: null, shownBytes: 0, openedAt: "", closedAt: null } : null),
        output: async (_: string, from: number, waitMs: number) => {
          await output.after(from, waitMs);
          return { ...output.read(from), closed: output.closed };
        },
        type: async (_: string, input: { data?: Uint8Array }) => {
          typed.push(textOf(input.data!));
          output.push(bytes(`\x1b[1m${textOf(input.data!).trim()}\x1b[0m\r\nanswer\r\n$ `), 0);
          return true;
        },
        closeTerminal: async () => void (state = "CLOSED"),
        prepare: async () => {
          throw new Error("no registry");
        },
      },
    };
  };
  const context = { runId: "run", agentId: "a", taskId: null };

  it("opens, answers with what is new as plain text, and closes", async () => {
    const b = bench();
    const tool = createWorkbenchToolRegistry(b.deps).getAdapter("terminal.exec")!;
    const opened = await tool.execute(context, { text: "ls", key: "enter" });
    assert.equal(opened.output, "Terminal term_1\nls\nanswer\n$ ");
    assert.deepEqual(b.typed, ["ls\r"]);
    assert.equal((await tool.execute(context, { session: "term_1", key: "ctrl-c" })).output, "Terminal term_1\n\nanswer\n$ ");
    assert.match(String((await tool.execute(context, { session: "term_1", close: true })).output), /closed/);
    assert.equal((await tool.execute(context, { session: "term_1", text: "x" })).error?.code, "TERMINAL_CLOSED");
  });

  it("does not take the echo of a command for its answer, and says when something still runs", async () => {
    const b = bench();
    const say = (after: number, text: string) => setTimeout(() => b.output.push(bytes(text), 0), after);
    b.deps.type = async (_, input) => {
      const typed = textOf(input.data!);
      b.typed.push(typed);
      if (typed === "slow\r") (say(0, "slow\r\n"), say(700, "done\r\n$ "));
      else if (typed === "ask\r") say(0, "ask\r\nName? ");
      else say(0, typed);
      return true;
    };
    const tool = createWorkbenchToolRegistry(b.deps).getAdapter("terminal.exec")!;
    assert.equal((await tool.execute(context, { text: "slow", key: "enter" })).output, "Terminal term_1\nslow\ndone\n$ ");
    assert.equal((await tool.execute(context, { session: "term_1", text: "slow", key: "enter" })).output, "Terminal term_1\nslow\ndone\n$ ");
    assert.match(String((await tool.execute(context, { session: "term_1", text: "ask", key: "enter", waitMs: 600 })).output), /Name\? \n\[No prompt/);
    assert.match(String((await tool.execute(context, { session: "term_1", text: "Ann" })).output), /Ann\n\[Typed but not sent/);
  });

  it("is refused without the repository's permission, in another run and in a person's terminal", async () => {
    assert.equal((await createWorkbenchToolRegistry(bench(false).deps).getAdapter("terminal.exec")!.execute(context, {})).error?.code, "TOOL_NOT_CONFIGURED");
    const tool = createWorkbenchToolRegistry(bench().deps).getAdapter("terminal.exec")!;
    for (const [run, session] of [["other", "term_1"], ["run", "term_person"], ["run", "term_x"]]) assert.equal((await tool.execute({ ...context, runId: run }, { session, text: "x" })).error?.code, "INVALID_INPUT");
  });

  it("reports an install that failed", async () => {
    const result = await createWorkbenchToolRegistry(bench().deps).getAdapter("package.install")!.execute(context, { ecosystem: "npm" });
    assert.deepEqual(result.error, { code: "INSTALL_FAILED", message: "no registry" });
  });
});
