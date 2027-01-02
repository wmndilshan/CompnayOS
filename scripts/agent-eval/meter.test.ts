import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

import { openMeter, spentSoFar } from "./meter.ts";

it("counts what calls cost and refuses what could pass the limit, also after a new start", { timeout: 20_000 }, async (t) => {
  const keys: unknown[] = [];
  const provider = createServer((request, response) => {
    keys.push(request.headers.authorization);
    request.resume().on("end", () => response.end('data: {"choices":[]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":100,"prompt_tokens_details":{"cached_tokens":500}}}\n\ndata: [DONE]\n\n'));
  }).listen(8391, "127.0.0.1");
  let meter: Awaited<ReturnType<typeof openMeter>> | undefined;
  // Open servers would keep a failed test running.
  t.after(() => (meter?.close(), provider.closeAllConnections(), provider.close()));
  const ledger = join(mkdtempSync(join(tmpdir(), "meter-")), "ledger.jsonl");
  const open = (limitMicroUsd: number) => openMeter({ port: 8392, upstream: "http://127.0.0.1:8391", key: "real", ledger, limitMicroUsd, label: "test", forbidden: ["canary-123"] });
  const ask = async (model = "deepseek-flash", max_tokens = 1_000) => (await fetch("http://127.0.0.1:8392/chat/completions", { method: "POST", headers: { connection: "close" }, body: JSON.stringify({ model, max_tokens, messages: "canary-123" }) }).then(async (r) => (await r.text(), r))).status;
  // One call costs 500 * 0.3 + 500 * 0.006 + 100 * 1.2 = 273, and could cost about 1,213.
  meter = await open(1_600);
  assert.equal(await ask(), 200);
  assert.equal(spentSoFar(ledger), 273);
  assert.equal(await ask(), 200);
  assert.equal(await ask(), 402, "546 are spent and 1,213 more could be");
  assert.equal(await ask("another-model"), 402);
  assert.equal(meter.leaks.length, 4);
  meter.close();
  meter = await open(1_600);
  assert.equal(await ask(), 402, "a new start forgets nothing");
  assert.equal(meter.refused(), 1);
  meter.close();
  // Calls at the same time cannot pass the limit together.
  meter = await open(546 + 1_300);
  assert.deepEqual((await Promise.all([ask(), ask(), ask()])).sort(), [200, 402, 402]);
  meter.close();
  assert.deepEqual([...new Set(keys)], ["Bearer real"]);
  assert.equal(keys.length, 3);
});
