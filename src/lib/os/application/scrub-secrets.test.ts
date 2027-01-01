import assert from "node:assert/strict";
import { it } from "node:test";
import { ownSecrets, scrubSecrets } from "./scrub-secrets.ts";

it("removes this process's secrets and well-known formats, and leaves code alone", () => {
  const secrets = ownSecrets({ DEEPSEEK_API_KEY: "plain-looking-value", PATH: "/usr/bin:/usr/local/bin", SHORT_KEY: "abc" });
  assert.deepEqual(secrets, ["plain-looking-value"]);
  const fake = `ghp_${"a1".repeat(18)}`;
  const out = scrubSecrets(`x plain-looking-value y ${fake} postgres://app:hunter22@db/x\n-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----\nend`, secrets);
  for (const gone of ["plain-looking", fake, "hunter22", "MIIabc"]) assert.ok(!out.includes(gone), gone);
  assert.ok(out.endsWith("end"));
  const code = 'const task-key = monkey["sk-1"]; // http://host:80/a@b AIza';
  assert.equal(scrubSecrets(code, []), code);
});
