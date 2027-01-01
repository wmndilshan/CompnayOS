/** A small made-up project with four independent modules to write, and the
 *  tests that decide whether they were written correctly. The agents see
 *  FILES only. */
export const FILES: Record<string, string> = {
  "package.json": '{\n  "name": "backoffice-kit",\n  "version": "0.1.0",\n  "type": "module",\n  "scripts": { "test": "node --test" }\n}\n',
  "README.md": "# backoffice-kit\n\nSmall helpers for back-office jobs. No dependencies. `docs/spec.md` says what each module does; every module has its tests in `test/<module>.test.js`.\n",
  "src/index.js": 'export { slug } from "./slug.js";\n',
  "src/slug.js": '/** Lower-case words joined by hyphens, for use in URLs. */\nexport function slug(text) {\n  return text.normalize("NFKD").replace(/[\\u0300-\\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");\n}\n',
  "test/slug.test.js": 'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { slug } from "../src/index.js";\n\ntest("slug", () => {\n  assert.equal(slug("Crème Brûlée, please!"), "creme-brulee-please");\n});\n',
  "docs/spec.md": `# Modules

Every function is exported from its own module and again from \`src/index.js\`.
Wrong input throws a \`TypeError\` unless something else is said here.

## src/csv.js

\`parseCsv(text, options = {})\` returns an array of rows, each an array of strings.

- Fields are separated by \`options.separator\` (default \`,\`), rows by \`\\n\` or \`\\r\\n\`.
- A field in double quotes may hold separators, line breaks and doubled quotes (\`""\` is one quote).
- A line break at the very end of the text adds no row. An empty text gives \`[]\`.
- A quoted field that never ends throws a \`SyntaxError\`.
- With \`options.header\` true, the first row names the columns and every other row becomes an object. Missing fields become \`""\`. A row with more fields than the header throws a \`SyntaxError\`.

## src/cron.js

\`nextRun(expression, from)\` returns the first \`Date\` strictly after \`from\` that matches, in UTC, with seconds and milliseconds 0.

- Five fields separated by blanks: minute (0-59), hour (0-23), day of month (1-31), month (1-12), day of week (0-6, 0 is Sunday; 7 is Sunday too).
- A field is \`*\`, a number, a range \`a-b\`, a step \`*/n\` or \`a-b/n\`, or a list of these joined by commas.
- When both day of month and day of week are restricted (neither is \`*\`), a day matches if either does.
- An expression that can never match, such as \`0 0 31 2 *\`, returns \`null\`. \`0 0 29 2 *\` does match, in leap years.

## src/money.js

Amounts are whole cents, as \`bigint\`.

- \`parseMoney(text)\` reads \`"1,234.50"\`, \`"-0.05"\`, \`"12"\`, \`"7.5"\`. Thousands separators are optional, but must be correct when present. More than two decimals throw.
- \`formatMoney(cents)\` gives \`"1,234.50"\`, \`"-0.05"\`, \`"0.00"\`.
- \`allocate(cents, weights)\` splits an amount by an array of non-negative numbers. The parts always add up to \`cents\`. Each part is first rounded towards zero; the cents left over go one each to the parts with the largest remainders, the earlier part first on a tie. Negative amounts are split like the positive amount with the signs turned. No weights, or weights that add up to 0, throw a \`RangeError\`.

## src/ranges.js

\`satisfies(version, range)\` returns a boolean, for versions \`major.minor.patch\` with an optional pre-release (\`1.2.3-beta.2\`).

- A range is one or more comparator sets joined by \`||\`; a set is comparators joined by blanks, all of which must hold.
- Comparators: \`1.2.3\`, \`=1.2.3\`, \`>1.2.3\`, \`>=1.2.3\`, \`<1.2.3\`, \`<=1.2.3\`, \`^1.2.3\`, \`~1.2.3\`, \`*\`.
- \`^\` allows changes that keep the leftmost part that is not zero: \`^0.2.3\` is \`>=0.2.3 <0.3.0\`, \`^0.0.3\` is \`>=0.0.3 <0.0.4\`. \`~1.2.3\` is \`>=1.2.3 <1.3.0\`.
- Pre-releases compare as Semantic Versioning 2.0.0 says. A pre-release version satisfies a set only if one comparator of that set names a pre-release of the same major.minor.patch. \`*\` does not match pre-releases.
`,
};

const t = (body: string) => `import assert from "node:assert/strict";\nimport test from "node:test";\n${body}`;
export const ACCEPTANCE: Record<string, string> = {
  "hidden/csv.test.js": t(`import { parseCsv } from "../src/index.js";
test("csv", () => {
  assert.deepEqual(parseCsv(""), []);
  assert.deepEqual(parseCsv("a,b\\r\\n1,\\n"), [["a", "b"], ["1", ""]]);
  assert.deepEqual(parseCsv('"a,1","b\\n""x"""'), [["a,1", 'b\\n"x"']]);
  assert.deepEqual(parseCsv("a;b", { separator: ";" }), [["a", "b"]]);
  assert.deepEqual(parseCsv("n,m\\n1,2\\n3\\n", { header: true }).map((r) => ({ ...r })), [{ n: "1", m: "2" }, { n: "3", m: "" }]);
  assert.throws(() => parseCsv("a\\n1,2", { header: true }), SyntaxError);
  assert.throws(() => parseCsv('"abc'), SyntaxError);
  assert.throws(() => parseCsv(5), TypeError);
});
`),
  "hidden/cron.test.js": t(`import { nextRun } from "../src/index.js";
const next = (e, from) => nextRun(e, new Date(from))?.toISOString() ?? null;
test("cron", () => {
  assert.equal(next("*/15 * * * *", "2026-01-01T00:00:00Z"), "2026-01-01T00:15:00.000Z");
  assert.equal(next("*/15 * * * *", "2026-01-01T00:14:59.999Z"), "2026-01-01T00:15:00.000Z");
  assert.equal(next("30 9 * * 1-5", "2026-01-02T09:30:00Z"), "2026-01-05T09:30:00.000Z");
  assert.equal(next("0 0 29 2 *", "2026-01-01T00:00:00Z"), "2028-02-29T00:00:00.000Z");
  assert.equal(next("0 0 31 2 *", "2026-01-01T00:00:00Z"), null);
  assert.equal(next("0 0 13 * 5", "2026-02-01T00:00:00Z"), "2026-02-06T00:00:00.000Z");
  assert.equal(next("0 0 * * 7", "2026-01-01T00:00:00Z"), "2026-01-04T00:00:00.000Z");
  assert.equal(next("5,10-20/5 23 31 12 *", "2026-12-31T23:10:00Z"), "2026-12-31T23:15:00.000Z");
  assert.throws(() => next("60 * * * *", "2026-01-01T00:00:00Z"), TypeError);
  assert.throws(() => next("* * * *", "2026-01-01T00:00:00Z"), TypeError);
});
`),
  "hidden/money.test.js": t(`import { allocate, formatMoney, parseMoney } from "../src/index.js";
test("money", () => {
  assert.equal(parseMoney("1,234.50"), 123450n);
  assert.equal(parseMoney("-0.05"), -5n);
  assert.equal(parseMoney("7.5"), 750n);
  assert.equal(parseMoney("1234567.89"), 123456789n);
  for (const bad of ["1,23.00", "1.234", "", "abc", "12,3456"]) assert.throws(() => parseMoney(bad), TypeError, bad);
  assert.equal(formatMoney(123450n), "1,234.50");
  assert.equal(formatMoney(-5n), "-0.05");
  assert.equal(formatMoney(0n), "0.00");
  assert.equal(formatMoney(-123456789012n), "-1,234,567,890.12");
  assert.deepEqual(allocate(100n, [1, 1, 1]), [34n, 33n, 33n]);
  assert.deepEqual(allocate(-100n, [1, 1, 1]), [-34n, -33n, -33n]);
  assert.deepEqual(allocate(5n, [0, 1, 1]), [0n, 3n, 2n]);
  assert.deepEqual(allocate(10n, [1, 2, 4]), [1n, 3n, 6n]);
  assert.throws(() => allocate(5n, []), RangeError);
  assert.throws(() => allocate(5n, [0, 0]), RangeError);
});
`),
  "hidden/ranges.test.js": t(`import { satisfies } from "../src/index.js";
test("ranges", () => {
  for (const [v, r, yes] of [
    ["1.2.3", "1.2.3", true], ["1.2.4", "=1.2.3", false], ["1.9.0", "^1.2.3", true], ["2.0.0", "^1.2.3", false],
    ["0.2.9", "^0.2.3", true], ["0.3.0", "^0.2.3", false], ["0.0.4", "^0.0.3", false], ["1.2.9", "~1.2.3", true], ["1.3.0", "~1.2.3", false],
    ["1.5.0", ">=1.0.0 <2.0.0", true], ["3.1.0", "^1.0.0 || ^3.0.0", true], ["10.0.0", ">9.0.0", true],
    ["1.2.3-beta.2", ">=1.2.3-beta.1", true], ["1.2.3-beta.10", ">1.2.3-beta.9", true], ["1.2.4-beta.1", ">=1.2.3-beta.1", false],
    ["1.2.3-beta", ">1.0.0", false], ["1.2.3-beta", "*", false], ["1.2.3", "*", true], ["1.2.3", ">1.2.3-beta", true], ["1.2.3-alpha", "<1.2.3-alpha.1", true], ["1.2.3-1", "<1.2.3-a", true],
  ]) assert.equal(satisfies(v, r), yes, v + " " + r);
  assert.throws(() => satisfies("1.2", "*"), TypeError);
});
`),
  "hidden/slug.test.js": t(`import { slug } from "../src/index.js";\ntest("slug stays", () => assert.equal(slug("A b"), "a-b"));\n`),
};
