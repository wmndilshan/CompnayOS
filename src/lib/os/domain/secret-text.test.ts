import assert from "node:assert/strict";
import { it } from "node:test";

import { hideSecrets, secretKinds, secretsAdded } from "./secret-text.ts";

// Made up, and put together here so that no scanner takes this file for a leak.
const AWS = `AKIA${"QX7ZP2M4".repeat(2)}`;
const GITHUB = `ghp_${"a1B2c3D4e5F6".repeat(3)}`;
const KEY = `-----BEGIN RSA PRIVATE ${"KEY"}-----\nMIIabc\ndef\n-----END RSA PRIVATE ${"KEY"}-----`;

it("hides credentials by their form and keeps the text around them", () => {
  for (const [text, secret] of [
    [`id = ${AWS}.`, AWS],
    [`{"t":"${GITHUB}"}`, GITHUB],
    [`before\n${KEY}\nafter`, "MIIabc"],
    ["DB_PASSWORD=hunter-two\nPORT=1", "hunter-two"],
    ["+export API_KEY='zx81-spectrum'", "zx81-spectrum"],
    ["url: postgres://app:s3cret@db/x", "s3cret"],
    [`const apiKey = "q9X2mT7vLr4KpZ8w";`, "q9X2mT7vLr4KpZ8w"],
  ]) {
    const hidden = hideSecrets(text);
    assert.ok(!hidden.includes(secret), hidden);
    assert.match(hidden, /\[hidden: /);
    assert.equal(hideSecrets(hidden), hidden, "a second time changes nothing");
  }
  assert.match(hideSecrets(`before\n${KEY}\nafter`), /^before\n\[hidden: private key\]\nafter$/);
  // The end of a key that was cut off is not there to find.
  assert.ok(!hideSecrets(KEY.slice(0, 40)).includes("MII"));
});

it("leaves ordinary code alone", () => {
  for (const text of [
    "const token = request.headers.authorization;",
    "TOKEN=process.env.TOKEN",
    "API_KEY=${API_KEY}",
    "MAX_TOKENS=16000000",
    "password: z.string().min(12)",
    'token: "abc.def-1"',
    'const secret = "correct-horse-battery"',
    "postgresql://check@127.0.0.1:5432/check",
    "https://example.com:8080/a@b",
    "sk-learn-and-other-long-names-here",
    `"integrity": "sha512-${"aB3/".repeat(20)}=="`,
  ])
    assert.equal(hideSecrets(text), text);
});

it("names the files in which a patch adds one", () => {
  const patch = (sign: string) => `diff --git a/x.js b/x.js\n--- a/x.js\n+++ b/x.js\n@@ -1 +1 @@\n${sign}const k = "${GITHUB}";\n`;
  assert.deepEqual(secretsAdded(patch("+")), [{ path: "x.js", kinds: ["access key"] }]);
  assert.deepEqual(secretsAdded(patch("-")), []);
  assert.deepEqual(secretKinds("nothing"), []);
});

it("is quick with long lines", () => {
  const at = performance.now();
  for (const c of ["a", "a-", "A_", "password=", "x://", "token: '"]) hideSecrets(c.repeat(200_000 / c.length));
  assert.ok(performance.now() - at < 1_000, `${performance.now() - at} ms`);
});
