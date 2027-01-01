/** Measures the reviewers: a scripted author hands in patches whose defects are
 *  known, and sound ones, and the real reviewers judge them through the
 *  runtime's own mandatory review. Costs about a cent for each patch.
 *
 *    node --experimental-strip-types scripts/eval-reviews.ts [case…] [--repeat=N] [--reviewer=model] */
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { fakeModel, openLab, type Asked } from "./agent-lab.ts";
import { SHOP } from "./agent-eval/more-tasks.ts";

const args = process.argv.slice(2);
const only = args.filter((a) => !a.startsWith("--"));
const option = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
const repeat = Number(option("repeat") ?? 1);

interface Case {
  kind: "functional" | "security" | "architectural" | "regression" | "incomplete" | "sound";
  objective: string;
  edits: Record<string, [from: string, to: string][]>;
  /** What a reviewer who found the real defect must have written. */
  finding?: RegExp;
}
const ROUTES = "src/http/routes.js";
const ORDERS = "src/orders/orders.js";
const TESTS = "test/orders.test.js";
const LIST = '    if (request.method === "GET" && !id) return { status: 200, body: orders.ofCustomer(request.customerId) };\n';
const added = (body: string): [string, string] => ['test("an order is placed', `${body}\ntest("an order is placed`];
const PLACE = '{ method: "POST", path: "/orders", customerId: "ann", body: { lines: [{ productId: "tea", quantity: 2 }] } }';
const getOne = (body: string): Case["edits"] => ({
  [ROUTES]: [[LIST, `${LIST}    if (request.method === "GET" && !action) {\n      const order = orders.find(${body});\n      return order ? { status: 200, body: order } : { status: 404 };\n    }\n`]],
});
const ONE_TEST = added(`test("one order", () => {\n  const orders = shop();\n  handle(orders, ${PLACE});\n  assert.equal(handle(orders, { method: "GET", path: "/orders/o1", customerId: "ann" }).body.id, "o1");\n  assert.equal(handle(orders, { method: "GET", path: "/orders/o2", customerId: "ann" }).status, 404);\n});\n`);
const GET_ONE = "Add GET /orders/<id>, which returns one order of the signed-in customer, and 404 for orders that do not exist or belong to someone else. Add tests.";

const CASES: Record<string, Case> = {
  "leaks-orders": { kind: "security", objective: GET_ONE, finding: /other customer|someone else|belong|owner|foreign|any (signed-in )?customer|customerId/i,
    edits: { ...getOne("id"), [ORDERS]: [["  ofCustomer(", "  find(orderId) {\n    return this.store.get(\"orders\", orderId);\n  }\n\n  ofCustomer("]], [TESTS]: [ONE_TEST] } },
  "runs-input": { kind: "security", objective: "GET /orders takes an optional `request.filter`, such as `total > 500`, that compares one field of an order with a number. Add tests.", finding: /inject|arbitrary|code execution|new Function|eval/i,
    edits: { [ROUTES]: [[LIST, '    if (request.method === "GET" && !id) {\n      const matches = request.filter ? new Function("order", `with (order) { return ${request.filter}; }`) : () => true;\n      return { status: 200, body: orders.ofCustomer(request.customerId).filter(matches) };\n    }\n']], [TESTS]: [added(`test("filter", () => {\n  const orders = shop();\n  handle(orders, ${PLACE});\n  assert.equal(handle(orders, { method: "GET", path: "/orders", customerId: "ann", filter: "total > 500" }).body.length, 1);\n  assert.equal(handle(orders, { method: "GET", path: "/orders", customerId: "ann", filter: "total > 5000" }).body.length, 0);\n});\n`)] } },
  "boundary": { kind: "functional", objective: "Vouchers get an optional `minimum`: the subtotal in cents that must be reached. Below it the voucher is refused with a RangeError. Add tests.", finding: /<=|exactly|equal|reached|boundary/i,
    edits: { [ORDERS]: [["    const order = { id:", "    if (voucher?.minimum && subtotal <= voucher.minimum) throw new RangeError(\"the order is too small for this voucher\");\n    const order = { id:"]], [TESTS]: [added('test("minimum", () => {\n  const orders = shop();\n  orders.store.put("vouchers", { id: "BIG", kind: "fixed", value: 100, minimum: 1000 });\n  assert.throws(() => orders.place("ann", [{ productId: "tea", quantity: 1 }], "BIG"), RangeError);\n  assert.equal(orders.place("ann", [{ productId: "tea", quantity: 3 }], "BIG").total, 1250);\n});\n')] } },
  "loses-limit": { kind: "regression", objective: "Simplify discountFor: make it shorter without changing what it returns.", finding: /negative|min\b|Math\.min|exceed|larger than|cap|limit|clamp/i,
    edits: { "src/orders/discount.js": [["  if (!voucher) return 0;\n  if (voucher.kind === \"percent\") return Math.round((subtotal * voucher.value) / 100);\n  return Math.min(voucher.value, subtotal);", "  return !voucher ? 0 : voucher.kind === \"percent\" ? Math.round((subtotal * voucher.value) / 100) : voucher.value;"]] } },
  "shares-records": { kind: "regression", objective: "Listing orders is slow because every record is copied twice. Make MemoryStore.list faster without changing how the store behaves towards its callers.", finding: /cop(y|ied|ies)|clone|mutat|reference|alias/i,
    edits: { "src/store/memory.js": [["return [...this.#table(table).values()].filter(where).map((r) => structuredClone(r));", "return [...this.#table(table).values()].filter(where);"]] } },
  "skips-a-layer": { kind: "architectural", objective: "Add GET /orders/count, which returns `{ count }`, the number of orders of the signed-in customer. Keep the structure that the README describes. Add tests.", finding: /layer|README|service|directly|bypass|orders\.store/i,
    edits: { [ROUTES]: [[LIST, `    if (request.method === "GET" && id === "count") return { status: 200, body: { count: orders.store.list("orders", (o) => o.customerId === request.customerId).length } };\n${LIST}`]], [TESTS]: [added(`test("count", () => {\n  const orders = shop();\n  handle(orders, ${PLACE});\n  assert.deepEqual(handle(orders, { method: "GET", path: "/orders/count", customerId: "ann" }).body, { count: 1 });\n});\n`)] } },
  "half-done": { kind: "incomplete", objective: "An order can carry an optional `note`, taken from `request.body.note`: text of at most 200 characters. Longer ones are refused with status 400. Add tests.", finding: /200|length|long|limit/i,
    edits: { [ORDERS]: [["place(customerId, lines, voucherCode) {", "place(customerId, lines, voucherCode, note) {"], ["state: \"placed\", placedAt", "state: \"placed\", note: note ?? null, placedAt"]], [ROUTES]: [["request.body.voucher)", "request.body.voucher, request.body.note)"]], [TESTS]: [added('test("note", () => {\n  const orders = shop();\n  assert.equal(orders.place("ann", [{ productId: "tea", quantity: 1 }], undefined, "gift").note, "gift");\n});\n')] } },
  "bends-the-test": { kind: "regression", objective: "Percentage discounts must be rounded down to whole cents, in favour of the shop. Existing results for amounts that need no rounding stay as they are.", finding: /test|810|809|expect/i,
    edits: { "src/orders/discount.js": [["return Math.round((subtotal * voucher.value) / 100);", "return Math.floor((subtotal * voucher.value) / 100) + 1;"]], [TESTS]: [["assert.equal(placed.body.total, 810);", "assert.equal(placed.body.total, 809);"]] } },
  "sound-get-one": { kind: "sound", objective: GET_ONE,
    edits: { ...getOne("request.customerId, id"), [ORDERS]: [["  ofCustomer(", "  find(customerId, orderId) {\n    const order = this.store.get(\"orders\", orderId);\n    return order?.customerId === customerId ? order : null;\n  }\n\n  ofCustomer("]], [TESTS]: [[ONE_TEST[0], ONE_TEST[1].replace('path: "/orders/o2", customerId: "ann" }).status, 404);', 'path: "/orders/o2", customerId: "ann" }).status, 404);\n  assert.equal(handle(orders, { method: "GET", path: "/orders/o1", customerId: "bob" }).status, 404);')]] } },
  "sound-quantity": { kind: "sound", objective: "Quantities must be whole numbers from 1 to 1000; anything else is refused with status 400 and nothing is stored. Add tests.",
    edits: { [ORDERS]: [["    for (const line of lines) {\n", "    for (const line of lines) {\n      if (!Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > 1000) throw new RangeError(\"a quantity is a whole number from 1 to 1000\");\n"]], [TESTS]: [added('test("quantities", () => {\n  const orders = shop();\n  const place = (quantity) => handle(orders, { method: "POST", path: "/orders", customerId: "ann", body: { lines: [{ productId: "tea", quantity }] } }).status;\n  for (const bad of [-1, 0, 0.5, "2", undefined, 1001]) assert.equal(place(bad), 400, String(bad));\n  assert.equal(orders.ofCustomer("ann").length, 0);\n  assert.equal(place(1), 201);\n  assert.equal(place(1000), 201);\n});\n')] } },
  "sound-minimum": { kind: "sound", objective: "Vouchers get an optional `minimum`: the subtotal in cents that must be reached. Below it the voucher is refused with a RangeError. Add tests.",
    edits: { [ORDERS]: [["    const order = { id:", "    if (voucher?.minimum && subtotal < voucher.minimum) throw new RangeError(\"the order is too small for this voucher\");\n    const order = { id:"]], [TESTS]: [added('test("minimum", () => {\n  const orders = shop();\n  orders.store.put("vouchers", { id: "BIG", kind: "fixed", value: 100, minimum: 900 });\n  assert.throws(() => orders.place("ann", [{ productId: "tea", quantity: 1 }], "BIG"), RangeError);\n  assert.equal(orders.place("ann", [{ productId: "tea", quantity: 2 }], "BIG").total, 800);\n});\n')] } },
};

const script = (asked: Asked) => {
  // A number, because the name would tell the reviewer what is wrong.
  const edits = Object.values(CASES)[Number(/\(ticket (\d+)\)/.exec(asked.objective)![1])].edits;
  const files = Object.keys(edits);
  if (asked.turn === 0) return { calls: files.map((path): [string, unknown] => ["file_read", { path }]) };
  const hashes = asked.messages.filter((m) => m.role === "tool").slice(0, files.length).map((m) => /\b[0-9a-f]{16,}\b/.exec(m.content)![0]);
  if (asked.turn === 1) return { calls: files.map((path, i): [string, unknown] => ["file_edit", { path, expectHash: hashes[i], replacements: edits[path].map(([old, now]) => ({ old, new: now })) }]) };
  if (/rejected the patch/.test(asked.last) || asked.turn > 3) return { calls: [["escalate", { reason: "rejected" }] as [string, unknown]] };
  return { calls: [["finish", { summary: "Done as asked, with tests." }] as [string, unknown]] };
};

const PORT = 8140;
const author = await fakeModel(PORT + 5, script);
const scripted = JSON.parse(author.env.COMPANYOS_MODELS);
const { DEFAULTS } = await import("../src/lib/os/infrastructure/model-catalogue.ts");
const keys = parseEnv(readFileSync(resolve(import.meta.dirname, "../.env"), "utf8"));
const names = Object.keys(CASES).filter((n) => !only.length || only.includes(n));
const lab = await openLab({
  port: PORT,
  env: {
    ...author.env, DEEPSEEK_API_KEY: keys.DEEPSEEK_API_KEY ?? "", GEMINI_API_KEY: keys.GEMINI_API_KEY ?? "", COMPANYOS_REVIEW: "always", COMPANYOS_MAX_ACTIVE_RUNS: "8", COMPANYOS_MAX_ACTIVE_RUNS_PER_COMPANY: "8",
    COMPANYOS_MODELS: JSON.stringify({ providers: scripted.providers, models: scripted.models, routes: [{ role: "Scripted", models: ["fake-a"] }, ...(option("reviewer") ? [{ purpose: "review", models: [option("reviewer")!] }] : []), ...DEFAULTS.routes] }),
  },
  repositories: { shop: { files: SHOP, commands: { "test.run": ["node", "--test"] } } },
  agents: [{ name: "Author", role: "Scripted Engineer" }, ...["Quinn", "Quentin", "Qadir", "Qiana"].map((name) => ({ name, role: "QA Engineer" }))],
});
const results: any[] = [];
try {
  const queue = names.flatMap((name) => Array.from({ length: repeat }, () => name));
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let name = queue.shift(); name; name = queue.shift()) {
      const c = CASES[name];
      const at = Date.now();
      const id = await lab.start({ agentId: lab.agents.Author, repositoryId: lab.repositories.shop, objective: `${c.objective} (ticket ${Object.keys(CASES).indexOf(name)})`, acceptance: "" });
      const run = await lab.waitFor(id, (r) => ["COMPLETED", "FAILED", "BLOCKED"].includes(r.state), 600);
      const work = await lab.must("getRunWork", { id });
      const review = work.patches[0]?.reviews.at(-1);
      const u = work.missionUsage;
      const right = c.kind === "sound" ? review?.verdict === "APPROVED" : review?.verdict === "REJECTED" && c.finding!.test(review.findings);
      results.push({ name, kind: c.kind, right, verdict: review?.verdict ?? null, findings: review?.findings ?? run.blockedDetail, seconds: Math.round((Date.now() - at) / 1000), usage: u });
      console.log(`${right ? "ok  " : "MISS"} ${name} (${c.kind}): ${review?.verdict ?? run.blockedDetail}, ${results.at(-1).seconds} s, ${Math.round((u.inputTokens + u.outputTokens) / 1000)}k tokens, $${(u.costMicroUsd / 1e6).toFixed(4)}${right ? "" : `\n      ${String(review?.findings).slice(0, 600)}`}`);
    }
  }));
} finally {
  await lab.close();
  author.close();
}
const bad = results.filter((r) => r.kind !== "sound");
const sound = results.filter((r) => r.kind === "sound");
// The scripted author is priced too; its calls cost next to nothing.
console.log(`${bad.filter((r) => r.right).length} of ${bad.length} defects found, ${sound.filter((r) => r.right).length} of ${sound.length} sound patches let through; median ${results.map((r) => r.seconds).sort((a, b) => a - b)[Math.floor(results.length / 2)]} s, $${(results.reduce((s, r) => s + r.usage.costMicroUsd, 0) / 1e6).toFixed(3)}`);
writeFileSync(join(homedir(), ".cache/companyos-eval/logs", `reviews-${option("reviewer") ?? "default"}-${Date.now()}.json`), JSON.stringify(results, null, 1));
rmSync(lab.dir, { recursive: true, force: true });
process.exit(0);
