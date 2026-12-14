import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  containsPlaintextLeak,
  generateWrappingKey,
  last4Of,
  maskSecret,
  openFields,
  redactForLog,
  sealFields,
  wrappingKeyFromHex,
} from "./credentials.ts";

describe("credential vault", () => {
  it("round-trips sealed fields and never puts plaintext in the log shape", () => {
    const key = wrappingKeyFromHex(generateWrappingKey());
    const fields = { botToken: "xoxb-northstar-demo-x7k2", extra: "keep" };
    const sealed = sealFields(fields, key);
    assert.equal(sealed.last4, "x7k2");
    assert.ok(!sealed.ciphertext.includes("xoxb"));
    const opened = openFields(sealed, key);
    assert.deepEqual(opened, fields);
    assert.equal(maskSecret(fields.botToken), "••••x7k2");
    assert.equal(last4Of(fields.botToken), "x7k2");
  });

  it("redacts secret-looking keys and reports leaks", () => {
    const leaked = redactForLog({ botToken: "xoxb-northstar-demo-x7k2", channel: "#eng" }) as Record<string, string>;
    assert.equal(leaked.channel, "#eng");
    assert.match(String(leaked.botToken), /••••/);
    assert.equal(leaked.botToken.includes("xoxb-northstar-demo-x7k2"), false);
    assert.equal(containsPlaintextLeak("posted via Slack ••••x7k2", ["xoxb-northstar-demo-x7k2"]), false);
    assert.equal(containsPlaintextLeak("token xoxb-northstar-demo-x7k2", ["xoxb-northstar-demo-x7k2"]), true);
  });

  it("seals and opens a second, independent field set", () => {
    const key = wrappingKeyFromHex(generateWrappingKey());
    const sealed = sealFields({ apiKey: "rk_test_northstar_ab12" }, key);
    const opened = openFields(sealed, key);
    assert.equal(opened.apiKey, "rk_test_northstar_ab12");
    assert.equal(maskSecret("rk_test_northstar_ab12"), "••••ab12");
  });
});
