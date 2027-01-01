import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { runPlan, toolStep, type Step } from "./work-scheduler.ts";
import type { ToolRequestInput, ToolRequestOutcome } from "./tool-execution.ts";

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const capacity = { cpu: 4, memoryMb: 1_000 };

/** Records what ran beside what. */
function recorder() {
  const log: string[] = [];
  let now = 0;
  let peak = 0;
  const step = (id: string, extra: Partial<Step<string>> = {}): Step<string> => ({
    id,
    async run() {
      log.push(id);
      peak = Math.max(peak, ++now);
      await pause(5);
      now--;
      return id;
    },
    ...extra,
  });
  return { log, step, peak: () => peak };
}

describe("runPlan", () => {
  it("respects order, runs the rest together, and starts the longest chain first", async () => {
    const { log, step, peak } = recorder();
    const results = await runPlan([step("lone"), step("a"), step("b", { after: ["a"] }), step("c", { after: ["b"] }), step("late", { priority: -1 }), step("first", { priority: 1 })], { capacity: { cpu: 2, memoryMb: 0 } });
    assert.deepEqual(log.slice(0, 2), ["first", "a"]);
    assert.ok(log.indexOf("a") < log.indexOf("b") && log.indexOf("b") < log.indexOf("c"));
    assert.ok(log.indexOf("lone") < log.indexOf("late"));
    assert.equal(peak(), 2);
    assert.ok([...results.values()].every((r) => r.status === "succeeded"));
  });

  it("keeps a failure to the steps that need it", async () => {
    const { log, step } = recorder();
    const broken = step("broken", { run: async () => Promise.reject(new Error("no")) });
    const settled: string[] = [];
    const results = await runPlan([step("x", { after: ["y"] }), step("y", { after: ["broken"] }), broken, step("other")], {
      capacity,
      onSettled: (id) => {
        settled.push(id);
        throw new Error("listener bug");
      },
    });
    assert.equal(results.get("broken")?.status, "failed");
    assert.deepEqual([results.get("y"), results.get("x")].map((r) => r?.status === "skipped" && r.because), ["broken", "y"]);
    assert.deepEqual(log, ["other"]);
    assert.equal(settled.length, 4);
  });

  it("holds back what does not fit, but never a step larger than the host", async () => {
    const { step, peak } = recorder();
    await runPlan(Array.from({ length: 6 }, (_, i) => step(`m${i}`, { cost: { cpu: 0.1, memoryMb: 400 } })), { capacity });
    assert.equal(peak(), 2);
    const big = await runPlan([step("big", { cost: { cpu: 64, memoryMb: 99_000 } })], { capacity });
    assert.equal(big.get("big")?.status, "succeeded");
  });

  it("gives a writer its turn alone, and lets others share only fresh reads", async () => {
    const { log, step } = recorder();
    const read = { sameAs: "q", uses: { tree: "read" } } as const;
    const results = await runPlan([step("r1", read), step("r2", read), step("w", { uses: { tree: "write" }, after: ["r1"] }), step("r3", { ...read, after: ["w"] }), step("elsewhere", { uses: { tree2: "write" } })], { capacity });
    assert.deepEqual(log.filter((id) => id !== "elsewhere"), ["r1", "w", "r3"]);
    const second = results.get("r2");
    assert.equal(second?.status === "succeeded" && second.sharedWith, "r1");
  });

  it("stops running steps and starts no more when cancelled", async () => {
    const control = new AbortController();
    const { log, step } = recorder();
    const stuck = step("stuck", { run: (signal) => new Promise((_, no) => signal.addEventListener("abort", () => no(new Error("stopped")))) });
    setTimeout(() => control.abort(), 10);
    const results = await runPlan([stuck, step("next", { after: ["stuck"] })], { capacity, signal: control.signal });
    assert.deepEqual([...results.values()].map((r) => r.status), ["cancelled", "cancelled"]);
    assert.deepEqual(log, []);
  });

  it("refuses a plan that could never finish", async () => {
    const { step } = recorder();
    await assert.rejects(runPlan([step("a", { after: ["b"] }), step("b", { after: ["a"] })], { capacity }), /circle/);
    await assert.rejects(runPlan([step("a", { after: ["gone"] })], { capacity }), /not in the plan/);
    await assert.rejects(runPlan([step("a"), step("a")], { capacity }), /same id/);
  });
});

describe("toolStep", () => {
  it("goes through requestTool, treats a denial as a failure, and cancels the running tool", async () => {
    const asked: ToolRequestInput[] = [];
    const cancelled: string[] = [];
    let release = () => {};
    const tools = {
      async requestTool(input: ToolRequestInput): Promise<ToolRequestOutcome> {
        asked.push(input);
        const execution = { id: `t-${input.toolId}`, toolId: input.toolId } as ToolRequestOutcome["execution"];
        if (input.toolId === "git.push") return { outcome: "denied", execution };
        input.onStart?.(execution.id);
        if (input.toolId === "test.run") {
          await new Promise<void>((r) => (release = r));
          return { outcome: "failed", execution };
        }
        return { outcome: "succeeded", execution };
      },
      async cancelTool(id: string) {
        cancelled.push(id);
        release();
        return true;
      },
    };
    const control = new AbortController();
    const find = { runId: "r", toolId: "lsp.definition", input: { name: "x" } };
    const results = await runPlan(
      [
        toolStep(tools, "find", find),
        toolStep(tools, "again", find),
        toolStep(tools, "push", { runId: "r2", toolId: "git.push", input: {} }),
        toolStep(tools, "test", { runId: "r", toolId: "test.run", input: {}, onStart: () => setTimeout(() => control.abort(), 5) }, { after: ["find"] }),
      ],
      { capacity, signal: control.signal },
    );
    assert.deepEqual([...results].map(([id, r]) => `${id} ${r.status}`).sort(), ["again succeeded", "find succeeded", "push failed", "test cancelled"]);
    assert.equal(asked.filter((a) => a.toolId === "lsp.definition").length, 1);
    assert.deepEqual(cancelled, ["t-test.run"]);
  });
});
