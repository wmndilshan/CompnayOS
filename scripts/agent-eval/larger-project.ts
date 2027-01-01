import { ACCEPTANCE as FOUR, FILES as SMALL } from "./modules-project.ts";

/** The made-up project with four further modules, each as large as the first
 *  four: work that can really be split. */
export const FILES: Record<string, string> = {
  ...SMALL,
  "docs/spec.md": `${SMALL["docs/spec.md"]}
## src/template.js

\`render(text, data)\` fills in a template and returns a string.

- \`{{name}}\` is replaced by the value, with \`& < > " '\` escaped as \`&amp; &lt; &gt; &quot; &#39;\`. \`{{{name}}}\` does not escape.
- \`a.b.0\` walks into objects and arrays, own properties only. A missing value, \`null\` and \`undefined\` give an empty string.
- \`{{#if name}}…{{else}}…{{/if}}\`: \`else\` is optional. False, 0, \`""\`, \`null\`, \`undefined\`, \`NaN\` and empty arrays count as false.
- \`{{#each name}}…{{/each}}\` repeats its body. Inside, \`this\` is the item, \`@index\` its position, and a name is looked up in the item first, then outside.
- Blocks can be nested. Blanks inside the braces do not matter.
- A block that is not closed, or closed by the wrong name, throws a \`SyntaxError\`.

## src/duration.js

- \`parseDuration(text)\` reads \`"1d 2h 30m 5s 250ms"\` as milliseconds. Every unit is optional but at least one is there; units appear in this order, at most once each; blanks between them are optional. The numbers are whole, except the last one, which may have decimals (\`"1.5h"\`). A leading \`-\` negates the whole.
- \`formatDuration(ms, { units = 2 } = {})\` gives the largest units that are not zero, at most \`units\` of them, starting from the largest: \`formatDuration(93784005)\` is \`"1d 2h"\`. What is left is cut off, not rounded. 0 gives \`"0ms"\`. Negative values start with \`-\`. A value that is not finite throws a \`RangeError\`.

## src/diff.js

- \`diffLines(before, after)\` returns an array of \`{ type: "same" | "removed" | "added", line }\` with as few removed and added lines as possible (longest common subsequence). Where lines are replaced, the removed ones come before the added ones. Lines are separated by \`\\n\`; an empty text has no lines.
- \`applyDiff(before, diff)\` returns the text after the change, and throws a \`RangeError\` if the diff does not fit \`before\`.
- \`diffStat(diff)\` returns \`{ added, removed }\`, the numbers of lines.

## src/query.js

\`compileFilter(text)\` returns a function that says whether an object matches.

- A comparison is \`field op value\`. Fields may be paths such as \`address.city\`. Operators: \`=\`, \`!=\`, \`<\`, \`<=\`, \`>\`, \`>=\`, and \`~\` (contains, without regard to case).
- Values are numbers, \`true\`, \`false\`, \`null\`, or text in double quotes, where \`\\"\` is a quote and \`\\\\\` a backslash.
- \`and\`, \`or\`, \`not\` and brackets combine them. \`not\` binds strongest, then \`and\`, then \`or\`. These words are recognised in any case.
- \`=\` and \`!=\` compare type and value; a missing field equals \`null\`. \`<\` and its like are false unless both sides are numbers or both are text. \`~\` is false unless the field is text.
- Anything that cannot be read throws a \`SyntaxError\` from \`compileFilter\`, not from the function it returns.
`,
};

const t = (body: string) => `import assert from "node:assert/strict";\nimport test from "node:test";\n${body}`;
export const ACCEPTANCE: Record<string, string> = {
  ...FOUR,
  "hidden/template.test.js": t(`import { render } from "../src/index.js";
test("template", () => {
  assert.equal(render("Hi {{ name }}!", { name: "<A & 'B'>" }), "Hi &lt;A &amp; &#39;B&#39;&gt;!");
  assert.equal(render("{{{x}}}{{y}}{{z}}", { x: "<b>", y: null }), "<b>");
  assert.equal(render("{{a.b.0}}", { a: { b: [0] } }), "0");
  assert.equal(render("{{constructor.name}}{{a.toString}}", { a: {} }), "");
  assert.equal(render("{{#if a}}yes{{else}}no{{/if}}", { a: [] }), "no");
  assert.equal(render("{{#if a}}{{#if b}}1{{else}}2{{/if}}{{else}}3{{/if}}", { a: 1, b: 0 }), "2");
  assert.equal(render("{{#each l}}{{@index}}:{{n}}{{u}};{{/each}}", { l: [{ n: 1 }, { n: 2, u: "x" }], u: "-" }), "0:1-;1:2x;");
  assert.equal(render("{{#each l}}{{#each this}}{{this}}{{/each}},{{/each}}", { l: [[1, 2], [3]] }), "12,3,");
  for (const bad of ["{{#if a}}", "{{#if a}}{{/each}}", "{{/if}}"]) assert.throws(() => render(bad, {}), SyntaxError, bad);
});
`),
  "hidden/duration.test.js": t(`import { formatDuration, parseDuration } from "../src/index.js";
test("duration", () => {
  assert.equal(parseDuration("1d 2h 30m 5s 250ms"), 95405250);
  assert.equal(parseDuration("2h30m"), 9000000);
  assert.equal(parseDuration("1.5h"), 5400000);
  assert.equal(parseDuration("-10s"), -10000);
  for (const bad of ["", "5", "1m 1h", "1h 1h", "1.5h 2m", "h", "1x"]) assert.throws(() => parseDuration(bad), TypeError, bad);
  assert.equal(formatDuration(93784005), "1d 2h");
  assert.equal(formatDuration(93784005, { units: 5 }), "1d 2h 3m 4s 5ms");
  assert.equal(formatDuration(3605000), "1h 5s");
  assert.equal(formatDuration(59999, { units: 1 }), "59s");
  assert.equal(formatDuration(0), "0ms");
  assert.equal(formatDuration(-1500), "-1s 500ms");
  assert.throws(() => formatDuration(Infinity), RangeError);
});
`),
  "hidden/diff.test.js": t(`import { applyDiff, diffLines, diffStat } from "../src/index.js";
const short = (d) => d.map((x) => ({ same: " ", removed: "-", added: "+" })[x.type] + x.line).join("|");
test("diff", () => {
  assert.equal(short(diffLines("a\\nb\\nc", "a\\nx\\nc")), " a|-b|+x| c");
  assert.equal(short(diffLines("", "a")), "+a");
  assert.deepEqual(diffLines("", ""), []);
  const [a, b] = ["a\\nb\\nc\\na\\nb\\nb\\na", "c\\nb\\na\\nb\\na\\nc"];
  const d = diffLines(a, b);
  assert.deepEqual(diffStat(d), { added: 2, removed: 3 });
  assert.equal(applyDiff(a, d), b);
  assert.equal(applyDiff("", diffLines("", "q\\nr")), "q\\nr");
  assert.equal(applyDiff("q", diffLines("q", "")), "");
  assert.throws(() => applyDiff("a\\nz", diffLines("a\\nb", "a")), RangeError);
  assert.throws(() => applyDiff("a\\nb\\nc", diffLines("a\\nb", "a")), RangeError);
});
`),
  "hidden/query.test.js": t(`import { compileFilter } from "../src/index.js";
const yes = (text, o) => compileFilter(text)(o);
test("query", () => {
  assert.equal(yes('age >= 18 and name ~ "ann"', { age: 18, name: "Joanna" }), true);
  assert.equal(yes('a = 1 or b = 1 and c = 1', { a: 1 }), true);
  assert.equal(yes('(a = 1 or b = 1) and c = 1', { a: 1 }), false);
  assert.equal(yes('not a = 1 and b = 2', { a: 2, b: 2 }), true);
  assert.equal(yes('NOT (a = 1 OR b = 2)', { a: 2, b: 2 }), false);
  assert.equal(yes('address.city = "K \\\\"q\\\\""', { address: { city: 'K "q"' } }), true);
  assert.equal(yes('a = "1"', { a: 1 }), false);
  assert.equal(yes('a.b = null', {}), true);
  assert.equal(yes('a != null', {}), false);
  assert.equal(yes('a < 5', { a: "1" }), false);
  assert.equal(yes('a < "b"', { a: "a" }), true);
  assert.equal(yes('a ~ "1"', { a: 11 }), false);
  assert.equal(yes('ok = true', { ok: true }), true);
  assert.equal(yes('a = -1.5', { a: -1.5 }), true);
  for (const bad of ["", "a", "a =", "a = 1 and", "(a = 1", 'a = "x', "a = 1 b = 2", "a = b"]) assert.throws(() => compileFilter(bad), SyntaxError, bad);
});
`),
};
