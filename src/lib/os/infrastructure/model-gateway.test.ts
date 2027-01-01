import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { after, before, beforeEach, test } from "node:test";
import type { AddressInfo } from "node:net";
import type { ModelAttempt, ModelRequest } from "../ports/agent-model.ts";
import { ModelGateway } from "./model-gateway.ts";

/** A provider that answers from a script. No real model is asked here. */
type Answer = { status?: number; headers?: Record<string, string>; chunks?: unknown[]; cut?: boolean };
let answers: Answer[] = [];
let seen: { url: string; key: string; body: { model: string; messages: Record<string, unknown>[] } }[] = [];
let server: Server;
let base = "";

before(async () => {
  server = createServer((req, res) => {
    let text = "";
    req.on("data", (d) => (text += d));
    req.on("end", () => {
      seen.push({ url: req.url!, key: String(req.headers.authorization), body: JSON.parse(text) });
      const answer = answers.shift() ?? { status: 500 };
      res.writeHead(answer.status ?? 200, { "content-type": "text/event-stream", ...answer.headers });
      for (const chunk of answer.chunks ?? []) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      if (answer.cut) res.destroy();
      else res.end(answer.status ? "no" : "data: [DONE]\n\n");
    });
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());
beforeEach(() => ((answers = []), (seen = [])));

const price = { input: 1, cached: 0.1, output: 2 };
const gateway = (env: Record<string, string> = {}) =>
  new ModelGateway({
    KEY_A: "secret-a",
    KEY_B: "secret-b",
    COMPANYOS_MODELS: JSON.stringify({
      providers: { a: { baseUrl: `${base}/a`, keyVariable: "KEY_A" }, gemini: { baseUrl: `${base}/b`, keyVariable: "KEY_B" } },
      models: { "model-a": { provider: "a", contextTokens: 10_000, price }, "model-b": { provider: "gemini", contextTokens: 10_000, price } },
      routes: [{ role: "qa", models: ["model-b"] }, { models: ["model-a", "model-b"] }],
    }),
    ...env,
  });
const request = (over: Partial<ModelRequest> = {}): ModelRequest => ({ messages: [{ role: "user", content: "hi" }], tools: [], maxOutputTokens: 100, models: ["model-a", "model-b"], signal: new AbortController().signal, ...over });
const text = (content: string) => [{ choices: [{ delta: { content } }] }, { choices: [{ delta: {}, finish_reason: "stop" }] }, { choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 130, prompt_tokens_details: { cached_tokens: 40 } } }];

test("joins a tool call that arrives in pieces and prices the hidden reasoning", async () => {
  answers = [{
    chunks: [
      { choices: [{ delta: { reasoning_content: "hm" } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "file_read", arguments: '{"pa' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a"}' } }] } }] },
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      { choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 130, prompt_tokens_details: { cached_tokens: 40 } } },
    ],
  }];
  const attempts: ModelAttempt[] = [];
  const reply = await gateway().complete(request(), (a) => void attempts.push(a));
  assert.deepEqual(reply.message.toolCalls, [{ id: "c1", name: "file_read", arguments: '{"path":"a"}' }]);
  // 60 fresh + 40 cached + 30 output (10 shown, 20 of reasoning)
  assert.deepEqual(reply.usage, { inputTokens: 100, cachedTokens: 40, outputTokens: 30, costMicroUsd: 124 });
  assert.deepEqual(attempts.map((a) => [a.model, a.outcome]), [["model-a", "ok"]]);
});

test("asks again after a passing failure, then moves to the next model with that model's own key", async () => {
  const retry = { "retry-after": "0.01" };
  answers = [{ status: 429, headers: retry }, { status: 503 }, { cut: true, chunks: [{ choices: [{ delta: { content: "ha" } }] }] }, { chunks: text("fine") }];
  const attempts: ModelAttempt[] = [];
  const reply = await gateway().complete(request(), (a) => void attempts.push(a));
  assert.equal(reply.message.content, "fine");
  assert.deepEqual(attempts.map((a) => `${a.model} ${a.outcome}`), ["model-a rate_limited", "model-a unavailable", "model-a unavailable", "model-b ok"]);
  assert.deepEqual(seen.map((s) => s.key), ["Bearer secret-a", "Bearer secret-a", "Bearer secret-a", "Bearer secret-b"]);
});

test("cuts off hidden reasoning that has run away, bills it, and asks for less", async () => {
  const long = { choices: [{ delta: { reasoning_content: "x".repeat(25_000) } }] };
  answers = [{ chunks: [long] }, { chunks: [long, ...text("fine")] }]; // asked for less, it may think as long as it needs
  const attempts: ModelAttempt[] = [];
  const reply = await gateway().complete(request(), (x) => void attempts.push(x));
  assert.equal(reply.message.content, "fine");
  assert.deepEqual(attempts.map((x) => `${x.model} ${x.outcome}`), ["model-a overthought", "model-a ok"]);
  assert.ok(attempts[0].usage.outputTokens > 7_000);
  assert.deepEqual(seen.map((s) => (s.body as { reasoning_effort?: string }).reasoning_effort), [undefined, "low"]);
});

test("leaves a failing model alone for a while, but uses it when nothing else is left", async () => {
  const g = gateway();
  answers = [{ status: 401 }, { chunks: text("one") }, { chunks: text("two") }, { chunks: text("three") }, { status: 401 }, { status: 401 }, { status: 401 }, { chunks: text("four") }];
  for (const models of [["model-a", "model-b"], ["model-a", "model-b"], ["model-a"]]) await g.complete(request({ models }), () => {});
  assert.deepEqual(seen.map((s) => s.body.model), ["model-a", "model-b", "model-b", "model-a"]);
  await assert.rejects(g.complete(request(), () => {})); // both refuse and rest now
  await assert.rejects(g.complete(request({ models: ["model-a"] }), () => {}));
  assert.equal((await g.complete(request(), () => {})).message.content, "four");
});

test("does not repeat a request that was refused", async () => {
  answers = [{ status: 401 }, { status: 400 }];
  await assert.rejects(gateway().complete(request(), () => {}), { kind: "invalid_request" });
  assert.equal(seen.length, 2);
});

test("one provider's private data is not sent to another", async () => {
  answers = [{ chunks: text("ok") }];
  await gateway().complete(
    request({ models: ["model-b"], messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "", toolCalls: [{ id: "c", name: "x", arguments: "{}" }], opaque: { provider: "a", data: { reasoning: "private thoughts" } } }, { role: "tool", toolCallId: "c", content: "r" }] }),
    () => {},
  );
  const sent = JSON.stringify(seen[0].body);
  assert.ok(!sent.includes("private thoughts"));
  assert.ok(sent.includes("skip_thought_signature_validator"));
});

test("a cancelled call stops and is not tried again", async () => {
  const control = new AbortController();
  answers = [{ status: 429, headers: { "retry-after": "30" } }];
  const call = gateway().complete(request({ signal: control.signal }), () => control.abort());
  await assert.rejects(call, { kind: "cancelled" });
  assert.equal(seen.length, 1);
});

test("routes by role and offers only models that have a key", () => {
  assert.deepEqual(gateway().modelsFor("QA Engineer", "task"), ["model-b"]);
  assert.deepEqual(gateway({ KEY_B: "" }).modelsFor("backend", "task"), ["model-a"]);
});

test("less reasoning is asked for only when the caller wants it", async () => {
  answers = [{ chunks: text("ok") }, { chunks: text("ok") }];
  await gateway().complete(request(), () => {});
  await gateway().complete(request({ thinkLess: true }), () => {});
  assert.deepEqual(seen.map((s) => (s.body as { reasoning_effort?: string }).reasoning_effort), [undefined, "low"]);
});
