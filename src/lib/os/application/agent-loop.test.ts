import assert from "node:assert/strict";
import { test } from "node:test";
import { clip, compactionPoint, timesSeen, unanswered } from "./agent-loop.ts";
import type { StoredMessage } from "./agent-session.ts";
import { limitReached } from "./agent-session.ts";
import { coveredBy, reviewVerdict, type MissionTask, type Review } from "./org-tools.ts";

const call = (id: string, name = "file_read", args = "{}") => ({ id, name, arguments: args });
const asks = (seq: number, ...calls: ReturnType<typeof call>[]): StoredMessage => ({ seq, role: "assistant", content: "", toolCalls: calls });
const answers = (seq: number, toolCallId: string, content: string): StoredMessage => ({ seq, role: "tool", content, toolCallId });

test("after an interruption only the calls without a result are carried out", () => {
  const two = asks(1, call("a"), call("b"));
  assert.equal(unanswered([{ seq: 0, role: "user", content: "go" }]), null);
  assert.equal(unanswered([two])?.from, 0);
  assert.equal(unanswered([two, answers(2, "a", "x")])?.from, 1);
  assert.equal(unanswered([two, answers(2, "a", "x"), answers(3, "b", "y")]), null);
});

test("a repeat is the same call with the same result, not one of the two", () => {
  const past = [asks(1, call("a", "test_run")), answers(2, "a", "red"), asks(3, call("b", "test_run")), answers(4, "b", "green")];
  assert.equal(timesSeen(past, call("c", "test_run"), "red"), 2);
  assert.equal(timesSeen(past, call("c", "test_run"), "blue"), 1);
  assert.equal(timesSeen(past, call("c", "lint_run"), "red"), 1);
});

test("old results are dropped only above the limit, and the point only moves forward", () => {
  const past = Array.from({ length: 10 }, (_, seq) => answers(seq, `c${seq}`, "x".repeat(3_500)));
  assert.equal(compactionPoint(past, 0, 100_000, 3_000), null);
  const at = compactionPoint(past, 0, 5_000, 3_000)!;
  assert.ok(at > 5 && at < 10, String(at));
  assert.equal(compactionPoint(past, at, 5_000, 3_000), null, "what is left fits");
});

test("a long result keeps its start and its end", () => {
  const cut = clip(`head${"-".repeat(1_000)}tail`, 100);
  assert.ok(cut.startsWith("head") && cut.endsWith("tail") && cut.length < 250);
  assert.equal(clip("short", 100), "short");
});

test("limits are reached at the number, not after it", () => {
  const limits = { modelCalls: 2, toolCalls: 9, tokens: 100, costMicroUsd: 9, activeMinutes: 9 };
  const usage = { modelCalls: 1, toolCalls: 0, inputTokens: 60, cachedTokens: 0, outputTokens: 39, costMicroUsd: 0, activeMs: 0 };
  assert.equal(limitReached(limits, usage), null);
  assert.match(limitReached(limits, { ...usage, outputTokens: 40 })!, /tokens/);
  assert.match(limitReached(limits, { ...usage, modelCalls: 2 })!, /model calls/);
});

test("a review counts for exactly the reviewed bytes, never from the author, and the latest word decides", () => {
  const patch = { sha256: "new", authorAgentId: "author" };
  const review = (reviewerActorId: string, verdict: Review["verdict"], sha256 = "new"): Review => ({ sha256, reviewer: "", reviewerActorId, verdict, findings: "" });
  assert.equal(reviewVerdict(patch, []), "none");
  assert.equal(reviewVerdict(patch, [review("author", "APPROVED")]), "none");
  assert.equal(reviewVerdict(patch, [review("quinn", "APPROVED", "old")]), "none");
  assert.equal(reviewVerdict(patch, [review("quinn", "REJECTED"), review("quinn", "APPROVED")]), "approved");
  assert.equal(reviewVerdict(patch, [review("quinn", "APPROVED"), review("dana", "REJECTED")]), "rejected");
});

test("a task built on others covers them all, also in a circle", () => {
  const tasks = new Map(Object.entries({ a: [], b: ["a"], c: ["b"], d: ["e"], e: ["d"] }).map(([id, dependsOn]) => [id, { id, dependsOn } as unknown as MissionTask]));
  assert.deepEqual([...coveredBy(["c"], tasks)].sort(), ["a", "b"]);
  assert.deepEqual([...coveredBy(["d"], tasks)].sort(), ["d", "e"]);
});
