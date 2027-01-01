import { ACCEPTANCE as EIGHT, FILES as LARGER } from "./larger-project.ts";

/** Eight more: sixteen modules that do not depend on each other. With eight, a
 *  team's planning and reviews took longer than it saved. */
export const FILES: Record<string, string> = {
  ...LARGER,
  "docs/spec.md": `${LARGER["docs/spec.md"]}
## src/ini.js

- \`parseIni(text)\` returns an object without a prototype. \`key = value\` lines before the first section are its own keys; \`[section]\` starts a section, which is an object without a prototype too. \`[a.b]\` is section \`b\` inside \`a\`. A section that comes again adds to the first.
- Blanks around keys, values and section names do not count. Empty lines and lines starting with \`;\` or \`#\` are skipped. A value may hold \`=\`.
- \`"…"\` keeps blanks inside; \`\\"\` and \`\\\\\` are the only escapes in it. Unquoted \`true\`, \`false\` and whole or decimal numbers become booleans and numbers.
- A key that comes again replaces the value. A line that is none of these, a section name that is empty or has an empty part, and a section whose name is taken by a value throw a \`SyntaxError\` that names the line number, counted from 1.

## src/lru.js

\`class Lru\` with \`new Lru({ max, ttl = Infinity, now = Date.now })\`.

- \`set(key, value)\` returns the cache. When more than \`max\` keys are held, the one used longest ago goes. \`get(key)\` returns the value or \`undefined\` and counts as a use; so does \`set\`. \`peek(key)\` and \`has(key)\` do not.
- An entry is gone once \`ttl\` milliseconds have passed since it was last set (at exactly \`ttl\` it is gone). Entries that are gone are dropped before one that is not has to go.
- \`size\` counts only what is not gone. \`delete(key)\` tells whether it was there and not gone. \`keys()\` is an array, the most recently used first.
- \`max\` must be a whole number of at least 1 and \`ttl\` a number above 0, else a \`RangeError\`.

## src/glob.js

\`matchGlob(pattern, path)\` returns a boolean. Paths use \`/\`.

- \`?\` is one character and \`*\` any number, neither a \`/\`. \`**\` as a whole part of the path stands for any number of parts, also none: \`a/**/b\` matches \`a/b\`; \`a/**\` matches \`a/x\` and \`a/x/y\`, not \`a\`. Elsewhere \`**\` is the same as \`*\`.
- \`[abc]\`, \`[a-z]\` and \`[!abc]\` are one character, never a \`/\`. \`{one,two*}\` is either; braces can be nested.
- \`*\`, \`?\`, \`**\` and \`[!…]\` do not match a \`.\` at the start of a part; only a literal one does.
- \`\\\` takes the next character literally. A \`[\` or \`{\` that is not closed throws a \`SyntaxError\`.

## src/wrap.js

\`wrapText(text, width, { indent = "", hanging = "" } = {})\` returns the text in lines of at most \`width\` characters, joined by \`\\n\`.

- Paragraphs are separated by one or more empty lines; in the result by exactly one. Inside a paragraph any blanks, line ends included, count as one space.
- The first line of each paragraph starts with \`indent\`, the others with \`hanging\`; both count towards the width. Each line takes as many words as fit.
- A word that does not fit on a line of its own is cut where the line is full. Characters are counted as code points, so that an emoji is never cut in two.
- No line ends with a blank. A text of blanks gives \`""\`. A \`width\` that leaves no room for one character after the longer of the two indents throws a \`RangeError\`.

## src/graph.js

A graph is an object whose keys are names and whose values are arrays of the names they depend on.

- \`order(graph)\` returns all names, also those that are only depended on, each after everything it depends on. Of the names that could come next, the alphabetically smallest comes first (by code unit).
- If there is a cycle it throws an \`Error\` with a property \`cycle\`: the names in order of dependency, starting with the smallest name in that cycle and without repeating it at the end. Any cycle will do. A name that depends on itself is a cycle of one.
- \`layers(graph)\` returns arrays of names that can be worked on at the same time: each name in the first layer possible, each layer sorted. It throws for a cycle as \`order\` does.
- \`affected(graph, names)\` returns, sorted, the given names and everything that depends on them, directly or not. It works with cycles. An unknown name throws a \`RangeError\`.

## src/intervals.js

An interval is \`[start, end)\`: an array of two numbers with \`start < end\`; the end does not belong to it. Anything else throws a \`RangeError\`. The arguments are never changed, and results are sorted, as few as possible, and neither overlap nor touch.

- \`merge(intervals)\` joins what overlaps or touches.
- \`subtract(from, what)\` is what is left of \`from\`.
- \`intersect(a, b)\` is what both cover.
- \`gaps(intervals, within)\` is what \`intervals\` leave free inside the one interval \`within\`.
- \`firstFree(intervals, length, from)\` is the smallest start, not before \`from\`, at which \`length\` is free.

## src/pointer.js

JSON Pointer as in RFC 6901: \`""\` is the whole document, \`"/a/0"\` a path, \`~1\` a \`/\` and \`~0\` a \`~\` in a name.

- \`getPointer(document, pointer)\` returns the value. What does not exist throws a \`RangeError\`. Only own properties count.
- \`setPointer(document, pointer, value)\` returns a changed copy; the document stays as it is, and parts that did not change are the same objects as before. It adds or replaces a property. In an array the index must exist or be the next one; \`-\` is the next one. The parent must exist, else a \`RangeError\`.
- \`removePointer(document, pointer)\` returns a copy without it; later items of an array move up. Removing what does not exist, or the whole document, throws a \`RangeError\`.
- A pointer that is not empty and does not start with \`/\`, or has a \`~\` not followed by 0 or 1, throws a \`SyntaxError\`. An array index is \`0\` or digits without a leading zero, else a \`RangeError\`.
- Setting \`__proto__\` makes an own property and never changes a prototype.

## src/limit.js

\`createLimit(size)\` returns a function \`limit(task, { priority = 0, signal } = {})\` that runs at most \`size\` tasks at once and returns a promise for the task's result.

- Waiting tasks start by priority, the highest first, and in order of arrival within one priority. A task may return a promise or a value; if it throws, its promise is rejected and the others go on.
- With an \`AbortSignal\`: if it is aborted before the task starts, the task never runs and the promise is rejected with the signal's reason, at once. A task that runs is left alone.
- \`limit.running\` and \`limit.waiting\` are numbers. \`limit.idle()\` is a promise that is fulfilled when nothing runs or waits, also if tasks failed.
- A \`size\` that is not a whole number of at least 1 throws a \`RangeError\`.
`,
};

const t = (body: string) => `import assert from "node:assert/strict";\nimport test from "node:test";\n${body}`;
export const ACCEPTANCE: Record<string, string> = {
  ...EIGHT,
  "hidden/ini.test.js": t(`import { parseIni } from "../src/index.js";
const plain = (x) => JSON.parse(JSON.stringify(x));
test("ini", () => {
  assert.deepEqual(plain(parseIni("a = 1\\r\\nb=x = y\\n; no\\n# no\\n\\n[ s ]\\nc = true\\nd = -2.5\\n[s.t]\\ne = \\" q \\\\\\" \\\\\\\\ \\"\\n[s]\\nf = 1.2.3\\nc = false"))
    , { a: 1, b: "x = y", s: { c: false, d: -2.5, t: { e: ' q " \\\\ ' }, f: "1.2.3" } });
  assert.deepEqual(plain(parseIni('a = "1"\\nb = "true"')), { a: "1", b: "true" });
  assert.equal(Object.getPrototypeOf(parseIni("")), null);
  assert.equal(Object.getPrototypeOf(parseIni("[a]").a), null);
  assert.equal(parseIni("__proto__ = 5")["__proto__"], 5);
  for (const [bad, line] of [["a = 1\\nwhat", 2], ["[]", 1], ["\\n\\n[a..b]", 3], ["a = 1\\n[a]", 2], ["[a]\\nb = 2\\n[a.b]", 3]])
    assert.throws(() => parseIni(bad), (e) => e instanceof SyntaxError && e.message.includes(String(line)), bad);
});
`),
  "hidden/lru.test.js": t(`import { Lru } from "../src/index.js";
test("lru", () => {
  let at = 0;
  const c = new Lru({ max: 2, ttl: 10, now: () => at });
  assert.equal(c.set("a", 1), c);
  c.set("b", 2); c.get("a"); c.set("c", 3);
  assert.deepEqual(c.keys(), ["c", "a"]);
  assert.equal(c.get("b"), undefined);
  c.peek("a"); c.has("a");
  c.set("d", 4);
  assert.deepEqual(c.keys(), ["d", "c"]);
  at = 9; c.get("c"); assert.equal(c.has("c"), true);
  at = 10; assert.equal(c.has("c"), false); assert.equal(c.size, 0); assert.equal(c.delete("c"), false); assert.equal(c.peek("d"), undefined);
  at = 20; c.set("x", 1); at = 25; c.set("y", 2); c.get("x"); at = 30; c.set("z", 3);
  assert.deepEqual(c.keys(), ["z", "y"]);
  assert.equal(c.delete("z"), true); assert.equal(c.size, 1);
  const u = new Lru({ max: 3 }); u.set("k", undefined); assert.equal(u.has("k"), true);
  for (const o of [{ max: 0 }, { max: 1.5 }, { max: 1, ttl: 0 }, { max: 1, ttl: NaN }]) assert.throws(() => new Lru(o), RangeError);
});
`),
  "hidden/glob.test.js": t(`import { matchGlob } from "../src/index.js";
test("glob", () => {
  for (const [p, s, yes] of [
    ["*.js", "a.js", true], ["*.js", "a/b.js", false], ["?.js", "ab.js", false], ["a/**/b", "a/b", true], ["a/**/b", "a/x/y/b", true], ["a/**", "a", false],
    ["a/**", "a/x/y", true], ["**/c", "c", true], ["**", "a/b/c", true], ["a**c", "a/c", false], ["a**c", "abbc", true], ["[a-c]x", "bx", true], ["[!a-c]x", "bx", false], ["a[!b]c", "a/c", false],
    ["{one,two*}.ts", "twofold.ts", true], ["{a,{b,c}d}", "cd", true], ["{a,{b,c}d}", "bc", false], ["*", ".env", false], [".*", ".env", true], ["**/x", ".git/x", false], ["a/?b", "a/.b", false], ["a*", "a.b", true],
    ["\\\\*", "*", true], ["\\\\*", "a", false], ["a+b(c)", "a+b(c)", true], ["a.b", "axb", false], ["**", "a/.b/c", false], ["{.,_}x", ".x", true],
  ]) assert.equal(matchGlob(p, s), yes, p + " " + s);
  for (const bad of ["[a", "{a,b", "a{b"]) assert.throws(() => matchGlob(bad, "a"), SyntaxError, bad);
});
`),
  "hidden/wrap.test.js": t(`import { wrapText } from "../src/index.js";
test("wrap", () => {
  assert.equal(wrapText("the quick  brown\\nfox", 9), "the quick\\nbrown fox");
  assert.equal(wrapText("a b\\n\\n \\n\\nc", 5), "a b\\n\\nc");
  assert.equal(wrapText("aa bb cc", 6, { indent: "- ", hanging: "  " }), "- aa\\n  bb\\n  cc");
  assert.equal(wrapText("abcdefgh ij", 3), "abc\\ndef\\ngh\\nij");
  assert.equal(wrapText("x abcdef", 3), "x\\nabc\\ndef");
  assert.equal(wrapText("😀😀😀", 2), "😀😀\\n😀");
  assert.equal(wrapText(" \\n ", 5), "");
  assert.throws(() => wrapText("a", 2, { hanging: "  " }), RangeError);
  assert.throws(() => wrapText("a", 0), RangeError);
});
`),
  "hidden/graph.test.js": t(`import { affected, layers, order } from "../src/index.js";
test("graph", () => {
  const g = { app: ["lib", "ui"], ui: ["lib"], lib: ["base"], tool: [] };
  assert.deepEqual(order(g), ["base", "lib", "tool", "ui", "app"]);
  assert.deepEqual(layers(g), [["base", "tool"], ["lib"], ["ui"], ["app"]]);
  assert.deepEqual(affected(g, ["ui"]), ["app", "ui"]);
  assert.deepEqual(affected(g, ["base"]), ["app", "base", "lib", "ui"]);
  assert.deepEqual(order({}), []);
  for (const f of [order, layers]) {
    assert.throws(() => f({ x: ["c"], c: ["b"], b: ["d"], d: ["c"] }), (e) => { assert.deepEqual(e.cycle, ["b", "d", "c"]); return true; });
    assert.throws(() => f({ a: ["a"] }), (e) => { assert.deepEqual(e.cycle, ["a"]); return true; });
  }
  assert.deepEqual(affected({ a: ["b"], b: ["a"], c: [] }, ["a"]), ["a", "b"]);
  assert.throws(() => affected(g, ["no"]), RangeError);
  assert.deepEqual(order({ constructor: ["toString"] }), ["toString", "constructor"]);
});
`),
  "hidden/intervals.test.js": t(`import { firstFree, gaps, intersect, merge, subtract } from "../src/index.js";
test("intervals", () => {
  const given = [[5, 7], [1, 3], [3, 4], [6, 9]];
  assert.deepEqual(merge(given), [[1, 4], [5, 9]]);
  assert.deepEqual(given, [[5, 7], [1, 3], [3, 4], [6, 9]]);
  assert.deepEqual(subtract([[0, 10]], [[2, 3], [5, 12]]), [[0, 2], [3, 5]]);
  assert.deepEqual(subtract([[0, 2], [2, 4]], []), [[0, 4]]);
  assert.deepEqual(intersect([[0, 5], [6, 9]], [[4, 7]]), [[4, 5], [6, 7]]);
  assert.deepEqual(intersect([[0, 5]], [[5, 7]]), []);
  assert.deepEqual(gaps([[-5, 1], [3, 4], [8, 20]], [0, 10]), [[1, 3], [4, 8]]);
  assert.deepEqual(gaps([], [0, 1]), [[0, 1]]);
  assert.equal(firstFree([[0, 2], [3, 6]], 2, 0), 6);
  assert.equal(firstFree([[0, 2], [3, 6]], 1, 0), 2);
  assert.equal(firstFree([[2, 3]], 1, -1), -1);
  assert.equal(firstFree([[0, 10]], 1, 4), 10);
  for (const bad of [[[1, 1]], [[2, 1]], [[NaN, 1]], [[1]], [["a", "b"]]]) assert.throws(() => merge(bad), RangeError);
});
`),
  "hidden/pointer.test.js": t(`import { getPointer, removePointer, setPointer } from "../src/index.js";
test("pointer", () => {
  const d = { a: [1, { b: 2 }], "x/y": 3, "m~n": 4, "": 5, same: {} };
  assert.equal(getPointer(d, ""), d); assert.equal(getPointer(d, "/a/1/b"), 2); assert.equal(getPointer(d, "/x~1y"), 3); assert.equal(getPointer(d, "/m~0n"), 4); assert.equal(getPointer(d, "/"), 5);
  assert.equal(getPointer({ "~1": 6 }, "/~01"), 6);
  const c = setPointer(d, "/a/1/b", 9);
  assert.equal(c.a[1].b, 9); assert.equal(d.a[1].b, 2); assert.equal(c.same, d.same); assert.ok(Array.isArray(c.a));
  assert.deepEqual(setPointer([1], "/-", 2), [1, 2]); assert.deepEqual(setPointer([1], "/1", 2), [1, 2]); assert.deepEqual(setPointer([1], "/0", 2), [2]); assert.equal(setPointer(d, "", 7), 7);
  assert.deepEqual(removePointer([1, 2, 3], "/0"), [2, 3]); assert.deepEqual(removePointer({ a: 1, b: 2 }, "/a"), { b: 2 });
  for (const f of [() => getPointer(d, "/no"), () => getPointer(d, "/toString"), () => getPointer(d, "/a/01"), () => getPointer(d, "/a/-"), () => getPointer(d, "/a/length"), () => setPointer([1], "/3", 0), () => setPointer({}, "/a/b", 0), () => removePointer(d, "/no"), () => removePointer(d, ""), () => removePointer([1], "/1")]) assert.throws(f, RangeError);
  for (const bad of ["a", "/~2", "/~"]) assert.throws(() => getPointer(d, bad), SyntaxError, bad);
  const p = setPointer({}, "/__proto__", { bad: 1 }); assert.equal(p.bad, undefined); assert.ok(Object.hasOwn(p, "__proto__"));
});
`),
  "hidden/limit.test.js": t(`import { createLimit } from "../src/index.js";
const tick = () => new Promise((r) => setImmediate(r));
test("limit", async () => {
  const limit = createLimit(2); const log = []; const open = {};
  const job = (n) => () => { log.push(n); return new Promise((r) => (open[n] = r)); };
  const a = limit(job("a")), b = limit(job("b")), c = limit(job("c")), d = limit(job("d"), { priority: 5 });
  await tick(); assert.deepEqual(log, ["a", "b"]); assert.equal(limit.running, 2); assert.equal(limit.waiting, 2);
  const stop = new AbortController(); const e = limit(job("e"), { signal: stop.signal, priority: 9 });
  stop.abort(new Error("gone")); await assert.rejects(e, /gone/); assert.equal(limit.waiting, 2);
  open.a("A"); assert.equal(await a, "A"); await tick(); assert.deepEqual(log, ["a", "b", "d"]);
  let idle = false; const quiet = limit.idle().then(() => (idle = true));
  open.b(); open.d(); await b; await d; await tick(); assert.equal(idle, false); open.c(); await c; await quiet; assert.equal(limit.running, 0);
  await assert.rejects(limit(() => { throw new Error("x"); }), /x/); assert.equal(await limit(() => 5), 5); await limit.idle();
  await assert.rejects(limit(() => 1, { signal: AbortSignal.abort(new Error("early")) }), /early/);
  for (const bad of [0, 1.5, "2"]) assert.throws(() => createLimit(bad), RangeError);
});
`),
};
