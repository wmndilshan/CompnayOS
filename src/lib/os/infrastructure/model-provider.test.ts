import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DeepSeekChatModel,
  extractJsonFromCompletion,
  GeminiChatModel,
  getChatModel,
  GrokChatModel,
  MockChatModel,
  setChatModel,
} from "./model-provider.ts";

describe("chat model port", () => {
  it("mock model is always unavailable and never calls out", async () => {
    const mock = new MockChatModel();
    assert.equal(mock.available(), false);
    const result = await mock.complete({ maxTokens: 10, temperature: 0, messages: [] });
    assert.deepEqual(result, { ok: false, reason: "unavailable" });
  });

  it("real Grok adapter reports unavailable without an API key, never fetches", async () => {
    const grok = new GrokChatModel("NOT_A_REAL_ENV_VAR_FOR_TEST");
    assert.equal(grok.available(), false);
    const result = await grok.complete({ maxTokens: 10, temperature: 0, messages: [] });
    assert.deepEqual(result, { ok: false, reason: "unavailable" });
  });

  it("real DeepSeek adapter reports unavailable without an API key, never fetches", async () => {
    const deepseek = new DeepSeekChatModel("NOT_A_REAL_ENV_VAR_FOR_TEST");
    assert.equal(deepseek.available(), false);
    const result = await deepseek.complete({ maxTokens: 10, temperature: 0, messages: [] });
    assert.deepEqual(result, { ok: false, reason: "unavailable" });
  });

  it("real Gemini adapter reports unavailable without an API key, never fetches", async () => {
    const gemini = new GeminiChatModel("NOT_A_REAL_ENV_VAR_FOR_TEST");
    assert.equal(gemini.available(), false);
    const result = await gemini.complete({ maxTokens: 10, temperature: 0, messages: [] });
    assert.deepEqual(result, { ok: false, reason: "unavailable" });
  });

  it("DeepSeek adapter becomes available once its env var is set", () => {
    const envVar = "TEST_DEEPSEEK_KEY_" + Date.now();
    process.env[envVar] = "sk-test";
    try {
      const deepseek = new DeepSeekChatModel(envVar);
      assert.equal(deepseek.available(), true);
    } finally {
      delete process.env[envVar];
    }
  });

  it("Gemini adapter becomes available once its env var is set", () => {
    const envVar = "TEST_GEMINI_KEY_" + Date.now();
    process.env[envVar] = "test-key";
    try {
      const gemini = new GeminiChatModel(envVar);
      assert.equal(gemini.available(), true);
    } finally {
      delete process.env[envVar];
    }
  });

  it("setChatModel/getChatModel is a live seam, not a snapshot", () => {
    const original = getChatModel();
    const stub = new MockChatModel();
    setChatModel(stub);
    assert.equal(getChatModel(), stub);
    setChatModel(original);
    assert.equal(getChatModel(), original);
  });

  it("extracts a bare JSON object", () => {
    assert.deepEqual(extractJsonFromCompletion('{"a":1}'), { a: 1 });
  });

  it("extracts JSON from a fenced code block", () => {
    const text = "Here is the plan:\n```json\n{\"a\":2,\"b\":[1,2]}\n```\nDone.";
    assert.deepEqual(extractJsonFromCompletion(text), { a: 2, b: [1, 2] });
  });

  it("throws when no JSON object is present", () => {
    assert.throws(() => extractJsonFromCompletion("no json here"));
  });
});
