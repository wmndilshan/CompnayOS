import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { OutputAnalyzer, analyzeOutput, type Diagnostic } from "./diagnostics.ts";

/* The samples are real output of each tool, shortened. */

const brief = (d: Diagnostic) => `${d.severity} ${d.path ?? "?"}:${d.line ?? "?"}:${d.column ?? "?"} ${d.code ?? "-"} ${d.message}`;
const read = (stdout: string) => {
  const { diagnostics, tests } = analyzeOutput({ stdout, stderr: "" });
  return { found: diagnostics.map(brief), tests };
};

describe("diagnostics from tool output", () => {
  it("reads compilers and linters", () => {
    assert.deepEqual(read("src/bad.ts(1,7): error TS2322: Type 'string' is not assignable.\n").found, ["error src/bad.ts:1:7 TS2322 Type 'string' is not assignable."]);
    assert.deepEqual(read("\u001b[96msrc/bad.ts\u001b[0m:\u001b[93m2\u001b[0m:\u001b[93m1\u001b[0m - \u001b[91merror\u001b[0m\u001b[90m TS2304: \u001b[0mCannot find name 'foo'.\n").found, [
      "error src/bad.ts:2:1 TS2304 Cannot find name 'foo'.",
    ]);
    assert.deepEqual(
      read(
        "error[E0308]: mismatched types\n --> bad.rs:1:26\n  |\n1 | fn main() {\n\nwarning: unused variable: `x`\n --> bad.rs:1:17\n  |\n\nerror: aborting due to 1 previous error; 1 warning emitted\n",
      ).found,
      ["error bad.rs:1:26 E0308 mismatched types", "warning bad.rs:1:17 - unused variable: `x`"],
    );
    assert.deepEqual(read("\n/w/lint.js\n  1:5  error    'a' is assigned a value but never used  no-unused-vars\n  2:1  warning  Unexpected var                          no-var\n\n✖ 2 problems (1 error, 1 warning)\n"), {
      found: ["error /w/lint.js:1:5 no-unused-vars 'a' is assigned a value but never used", "warning /w/lint.js:2:1 no-var Unexpected var"],
      tests: null,
    });
    assert.deepEqual(read("main.go:4:2: undefined: foo\nmain.c:3:5: warning: unused\napp.py:3: error: Missing return\n").found, [
      "error main.go:4:2 - undefined: foo",
      "warning main.c:3:5 - unused",
      "error app.py:3:? - Missing return",
    ]);
  });

  it("reads test runners, trusting their own totals", () => {
    const node = "✔ adds (0.5ms)\n✖ breaks (1.0ms)\n﹣ later (0.1ms) # SKIP\nℹ pass 1\nℹ fail 1\nℹ skipped 1\n\n✖ failing tests:\n\ntest at src/t.test.mjs:2:22\n✖ breaks (1.0ms)\n  AssertionError: 1 == 2\n      at Test.run (node:internal/test:1:2)\n";
    assert.deepEqual(read(node), { found: ["error src/t.test.mjs:2:22 breaks Test failed"], tests: { passed: 1, failed: 1, skipped: 1 } });
    const cargo =
      "test good ... ok\ntest bad ... FAILED\ntest later ... ignored\n\nthread 'bad' (12) panicked at t.rs:4:12:\nassertion failed\n\ntest result: FAILED. 1 passed; 1 failed; 1 ignored; 0 measured\ntest result: ok. 4 passed; 0 failed; 0 ignored; 0 measured\n";
    assert.deepEqual(read(cargo), { found: ["error ?:?:? bad Test failed", "error t.rs:4:12 - Panicked"], tests: { passed: 5, failed: 1, skipped: 1 } });
    assert.deepEqual(read("FAILED tests/test_a.py::test_x - assert 1 == 2\n======= 1 failed, 3 passed in 0.12s =======\n"), {
      found: ["error ?:?:? tests/test_a.py::test_x Test failed"],
      tests: { passed: 3, failed: 1, skipped: 0 },
    });
  });

  it("reports a problem as soon as its line is complete, however it is cut", () => {
    const text = "é ok\nsrc/a.ts(1,2): error TS1005: 'é' expected.\n";
    const bytes = new TextEncoder().encode(text);
    const analyzer = new OutputAnalyzer();
    const events = [...bytes].flatMap((byte) => analyzer.push("stderr", Uint8Array.of(byte)));
    assert.deepEqual(events.map((e) => e.type), ["line", "line", "diagnostic"]);
    assert.equal(analyzer.finish().report.diagnostics[0].message, "'é' expected.");
  });

  it("invents nothing and stays bounded", () => {
    const plain = "listening on localhost:3000\n    at run (file.ts:3:5)\nhttp://a.io:80/x.js\n12:30:01 done\nok then\n";
    assert.deepEqual(read(plain), { found: [], tests: null });
    const many = analyzeOutput({ stdout: Array.from({ length: 150 }, (_, i) => `a.ts(${i},1): error TS1: x\n`).join(""), stderr: "x".repeat(1_000_000) });
    assert.equal(many.diagnostics.length, 100);
    assert.equal(many.diagnosticsOmitted, 50);
  });
});
