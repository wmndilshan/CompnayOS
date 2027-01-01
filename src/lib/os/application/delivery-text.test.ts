import assert from "node:assert/strict";
import { test } from "node:test";
import { describeDelivery } from "./delivery-text.ts";

const base = { reviewers: ["Quinn"], runId: "arun_1", sha256: "ab", baseCommit: "cd" };
test("the title is one short line, and nothing claims a check that did not run", () => {
  const d = describeDelivery({ ...base, objective: "\nFix sum. It subtracts.\nMore.", result: { summary: "Fixed.", patchId: "p", verification: { state: "passed", checks: [{ toolId: "test.run", toolExecutionId: "t" }] } } });
  assert.equal(d.title, "Fix sum");
  assert.match(d.body, /test\.run passed on exactly this change/);
  assert.match(d.body, /Reviewed-by: Quinn$/);
  const unfinished = describeDelivery({ ...base, objective: "word ".repeat(40), result: null });
  assert.ok(unfinished.title.length <= 72 && unfinished.title.endsWith("…"));
  assert.match(unfinished.body, /did not finish[^]*none ran/);
});
