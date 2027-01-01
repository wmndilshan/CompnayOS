import assert from "node:assert/strict";
import { test } from "node:test";
import { patchRisk } from "./patch-risk.ts";

const file = (path: string, lines: string[], head = "") => `diff --git a/${path} b/${path}\n${head}--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n${lines.join("\n")}\n`;

test("ordinary changes need no second pair of eyes", () => {
  for (const path of ["src/stock.js", "src/author.ts", "src/keyboard.ts", "lib/policyholder.ts", "src/signal.ts"]) assert.deepEqual(patchRisk(file(path, ["-a", "+b"]), 1), { level: "normal", reasons: [] }, path);
  assert.equal(patchRisk(file("test/auth.test.ts", ["+a"]), 1).level, "normal", "a new test of something sensitive is not sensitive");
});

test("sensitive places, lost tests, size and missing checks each need one", () => {
  for (const path of ["src/lib/auth/verify.ts", "src/login.ts", "migrations/0001_init.sql", ".github/workflows/ci.yml", "package.json", "Dockerfile", "config/Permissions.ts"]) assert.equal(patchRisk(file(path, ["+x"]), 1).level, "high", path);
  assert.match(patchRisk(file("test/a.test.ts", ["-assert(x)", "-assert(y)", "+ok()"]), 1).reasons[0], /tests lose 1 lines/);
  assert.match(patchRisk(file("src/a.ts", Array(1_001).fill("+x")), 1).reasons[0], /1001 lines/);
  assert.match(patchRisk(file("src/a.ts", ["+x"]), 0).reasons[0], /no automatic check/);
  assert.equal(patchRisk("diff --git a/src/auth.ts b/src/names.ts\nsimilarity index 100%\nrename from src/auth.ts\nrename to src/names.ts\n", 1).level, "high", "a rename away from a sensitive name");
});

test("text inside a change cannot pass for a header, nor hide one", () => {
  // A changed line never starts at column 0 without its sign, so these are content.
  assert.equal(patchRisk(file("src/a.ts", ["+diff --git a/src/auth.ts b/src/auth.ts", "+++ b/package.json"]), 1).level, "normal");
  assert.equal(patchRisk(`${file("src/a.ts", ["+@@ -1 +1 @@"])}${file("package.json", ["+x"])}`, 1).level, "high");
});
