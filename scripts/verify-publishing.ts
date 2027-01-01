/** Publishes agents' work through the real app, database and worker to a
 *  stand-in for GitHub's API. The stand-in keeps a real bare repository, so git
 *  itself decides whether the published commit is the approved one. It answers
 *  as GitHub documents it; it is no proof of how GitHub behaves.
 *
 *    node --experimental-strip-types scripts/verify-publishing.ts */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fakeModel, git, openLab, pause, type Turn } from "./agent-lab.ts";

const PORT = 8150;
const TOKEN = "ghp_stand_in_token_0123456789";

/* --- the stand-in ----------------------------------------------------------- */

interface Pull { number: number; head: string; base: string; title: string; body: string; state: "open" | "closed"; merged: boolean; mergeSha: string | null }
const host = {
  repository: "",
  pulls: [] as Pull[],
  checks: [] as { name: string; status: string; conclusion: string | null }[],
  requests: [] as string[],
  /** Does the work of the next request that matches, and never answers. */
  loseAnswerTo: null as RegExp | null,
  protectedRules: false,
};
const bare = (args: string[], input?: string, env: Record<string, string> = {}) => execFileSync("git", ["-C", host.repository, ...args], { input, encoding: "utf8", env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
const shaOf = (name: string) => { try { return bare(["rev-parse", "--verify", "--quiet", name]).trim(); } catch { return null; } };
const view = (p: Pull) => ({ number: p.number, state: p.state, merged: p.merged, draft: false, merge_commit_sha: p.mergeSha, head: { sha: shaOf(`refs/heads/${p.head}`), ref: p.head }, base: { ref: p.base }, mergeable: true, mergeable_state: host.protectedRules ? "blocked" : "clean" });

function answer(method: string, path: string, query: URLSearchParams, body: any): [number, unknown] {
  const is = (m: string, pattern: RegExp) => (m === method ? pattern.exec(path) : null);
  let m: RegExpExecArray | null;
  if ((m = is("GET", /^git\/ref\/heads\/(.+)$/))) { const sha = shaOf(`refs/heads/${m[1]}`); return sha ? [200, { object: { sha } }] : [404, { message: "Not Found" }]; }
  if ((m = is("GET", /^git\/commits\/(\w+)$/))) return shaOf(`${m[1]}^{commit}`) ? [200, { sha: m[1] }] : [404, { message: "Not Found" }];
  if (is("POST", /^git\/trees$/)) {
    const env = { GIT_INDEX_FILE: join(host.repository, `index-${Math.random()}`) };
    bare(["read-tree", body.base_tree], undefined, env);
    for (const f of body.tree) bare(["update-index", "--index-info"], f.sha === null ? `0 ${"0".repeat(40)}\t${f.path}\n` : `${f.mode} ${bare(["hash-object", "-w", "--stdin"], f.content).trim()}\t${f.path}\n`, env);
    return [201, { sha: bare(["write-tree"], undefined, env).trim() }];
  }
  if (is("POST", /^git\/commits$/)) {
    const who = (p: any, kind: string) => ({ [`GIT_${kind}_NAME`]: p.name, [`GIT_${kind}_EMAIL`]: p.email, [`GIT_${kind}_DATE`]: `${Date.parse(p.date) / 1000} +0000` });
    return [201, { sha: bare(["commit-tree", body.tree, ...body.parents.flatMap((p: string) => ["-p", p])], body.message, { ...who(body.author, "AUTHOR"), ...who(body.committer, "COMMITTER") }).trim() }];
  }
  if (is("POST", /^git\/refs$/)) {
    try { bare(["update-ref", body.ref, body.sha, "0".repeat(40)]); return [201, { ref: body.ref }]; } catch { return [422, { message: "Reference already exists" }]; }
  }
  if (is("GET", /^pulls$/)) return [200, host.pulls.filter((p) => `acme:${p.head}` === query.get("head")).map(view)];
  if (is("POST", /^pulls$/)) {
    if (host.pulls.some((p) => p.head === body.head && p.base === body.base && p.state === "open")) return [422, { message: "Validation Failed", errors: [{ message: `A pull request already exists for acme:${body.head}.` }] }];
    host.pulls.push({ number: host.pulls.length + 1, head: body.head, base: body.base, title: body.title, body: body.body, state: "open", merged: false, mergeSha: null });
    return [201, view(host.pulls.at(-1)!)];
  }
  if ((m = is("GET", /^pulls\/(\d+)$/))) return [200, view(host.pulls[Number(m[1]) - 1])];
  if (is("GET", /^commits\/\w+\/check-runs$/)) return [200, { total_count: host.checks.length, check_runs: host.checks }];
  if (is("GET", /^commits\/\w+\/status$/)) return [200, { total_count: 0, statuses: [] }];
  if ((m = is("GET", /^compare\/(.+)\.\.\.(\w+)$/))) return [200, { behind_by: Number(bare(["rev-list", "--count", `${m[2]}..refs/heads/${m[1]}`]).trim()) }];
  if ((m = is("PUT", /^pulls\/(\d+)\/merge$/))) {
    const p = host.pulls[Number(m[1]) - 1];
    const head = shaOf(`refs/heads/${p.head}`)!;
    if (p.merged) return [405, { message: "Pull Request is not mergeable" }];
    if (head !== body.sha) return [409, { message: "Head branch was modified. Review and try the merge again." }];
    const target = shaOf(`refs/heads/${p.base}`)!;
    p.mergeSha = bare(["commit-tree", `${head}^{tree}`, "-p", target, "-p", head, "-m", "merge"], undefined, { GIT_AUTHOR_NAME: "h", GIT_AUTHOR_EMAIL: "h@h", GIT_COMMITTER_NAME: "h", GIT_COMMITTER_EMAIL: "h@h" }).trim();
    bare(["update-ref", `refs/heads/${p.base}`, p.mergeSha, target]);
    Object.assign(p, { merged: true, state: "closed" });
    return [200, { merged: true, sha: p.mergeSha }];
  }
  return [404, { message: "Not Found" }];
}
const server = createServer(async (request, response) => {
  let raw = "";
  for await (const chunk of request) raw += chunk;
  const url = new URL(request.url!, "http://x");
  const path = decodeURIComponent(url.pathname.replace("/repos/acme/sums/", ""));
  const name = `${request.method} ${path}`;
  host.requests.push(name);
  if (request.headers.authorization !== `Bearer ${TOKEN}`) return void response.writeHead(401).end('{"message":"Bad credentials"}');
  const [status, data] = url.pathname.startsWith("/repos/acme/sums/") ? answer(request.method!, path, url.searchParams, raw ? JSON.parse(raw) : null) : [404, { message: "Not Found" }];
  if (host.loseAnswerTo?.test(name)) return void ((host.loseAnswerTo = null), request.socket.destroy());
  response.writeHead(status as number, { "content-type": "application/json" }).end(JSON.stringify(data));
});
await new Promise<void>((r) => server.listen(PORT + 7, "127.0.0.1", r));

/* --- the company ------------------------------------------------------------ */

const hash = (a: { last: string }) => /\b[0-9a-f]{16,64}\b/.exec(a.last)?.[0] ?? "";
const steps: ((a: { last: string; objective: string }) => [string, unknown])[] = [
  () => ["file_read", { path: "sum.js" }],
  (a) => ["file_edit", { path: "sum.js", expectHash: hash(a), replacements: [{ old: "a - b", new: "a + b" }] }],
  () => ["file_read", { path: "old.js" }],
  (a) => ["file_delete", { path: "old.js", expectHash: hash(a) }],
  (a) => ["file_create", a.objective.includes("[[workflow]]") ? { path: ".github/workflows/x.yml", content: "on: push\n" } : { path: "docs/naïve file.md", content: "Zwei Wörter – done.\n" }],
];
const model = await fakeModel(PORT + 5, (a): Turn => ({ calls: [steps[a.turn]?.(a) ?? ["finish", { summary: "Fixed the sign." }]] }));
const lab = await openLab({
  port: PORT,
  env: { ...model.env, COMPANYOS_GITHUB_API_URL: `http://127.0.0.1:${PORT + 7}`, COMPANYOS_MAX_ACTIVE_RUNS: "8" },
  repositories: { sums: { files: { "sum.js": "export const sum = (a, b) => a - b;\n", "old.js": "export const old = 1;\n", "sum.test.js": 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { sum } from "./sum.js";\ntest("sum", () => assert.equal(sum(2, 3), 5));\n', "package.json": '{ "type": "module" }\n' }, commands: { "test.run": ["node", "--test"] } } },
  agents: [{ name: "Solo", role: "Backend Engineer" }],
});
const repositoryId = lab.repositories.sums;
const local = join(lab.dir, "sums");
host.repository = join(lab.dir, "host.git");
git(lab.dir, "clone", "-q", "--bare", "sums", "host.git");
bare(["branch", "-M", "main"]);
const base = shaOf("main")!;

const call = (name: string, data: unknown, token = lab.owner) => lab.app.call(name, data, { token }) as Promise<{ ok: boolean; message?: string }>;
const refused = async (name: string, data: unknown, why: RegExp, token?: string) => {
  const r = await call(name, data, token);
  assert.equal(r.ok, false, `${name} was allowed`);
  assert.match(r.message ?? "", why);
};
/** A run whose patch is checked and, if asked, approved and on a local branch. */
async function work(objective: string, stop?: "proposed" | "approved") {
  const id = await lab.start({ agentId: lab.agents.Solo, repositoryId, objective, acceptance: "Tests pass." });
  const settled = (r: { state: string }) => ["COMPLETED", "FAILED", "BLOCKED", "CANCELLED"].includes(r.state);
  const asks = await lab.waitFor(id, (r) => settled(r) || r.state === "WAITING_FOR_APPROVAL");
  if (!settled(asks)) await lab.must("postRuntimeApprovalDecide", { requestId: asks.waitingApprovalId, approve: true }); // deleting a file
  const end = await lab.waitFor(id, settled);
  // A change to workflows waits for a person, who approves it below.
  assert.equal(end.state, objective.includes("[[workflow]]") ? "BLOCKED" : "COMPLETED", end.blockedDetail);
  const { patch } = await lab.must("getPatch", { id: (await lab.must("getRunWork", { id })).patches[0].id });
  const ask = { patchId: patch.id, sha256: patch.patchSha256 };
  if (stop === "proposed") return { ...ask, commit: base, branch: "" };
  await lab.must("postPatchDecision", { ...ask, approve: true });
  if (stop === "approved") return { ...ask, commit: base, branch: "" };
  return { ...ask, ...(await lab.must("postDeliverPatch", ask)) } as { patchId: string; sha256: string; commit: string; branch: string };
}
const publish = (w: { patchId: string; commit: string }, more = {}) => ({ patchId: w.patchId, commit: w.commit, ...more });
const writes = () => host.requests.filter((r) => !r.startsWith("GET")).length;

let failed = 0;
const check = async (name: string, body: () => Promise<void>) => {
  const at = Date.now();
  try { await body(); console.log(`ok    ${name} (${((Date.now() - at) / 1000).toFixed(1)} s)`); } catch (error) { failed++; console.log(`FAIL  ${name}\n      ${(error as Error).message.split("\n").slice(0, 12).join("\n      ")}`); }
};

try {
  const [proposed, approved, first, second, third, workflow] = await Promise.all([work("One. Fix sum.", "proposed"), work("Two. Fix sum.", "approved"), work("Three. Fix sum."), work("Four. Fix sum."), work("Five. Fix sum."), work("[[workflow]] Six. Fix sum.")]);

  await check("nothing is published without a place, an approval, a branch and the right to do it", async () => {
    await refused("postPublishPatch", publish(first), /Nobody has set where/);
    const wrong = await lab.must("postCredential", { companyId: lab.companyId, name: "other", provider: "elsewhere", kind: "token", fields: { token: TOKEN } });
    const remote = { repositoryId, remote: "acme/sums", baseBranch: "main", allowMerge: false };
    await refused("postRepositoryRemote", { ...remote, credentialId: wrong.id }, /provider is "github"/);
    const key = await lab.must("postCredential", { companyId: lab.companyId, name: "github", provider: "github", kind: "token", fields: { token: TOKEN } });
    for (const bad of [{ remote: "acme/../x" }, { remote: "acme" }, { remote: "https://evil.example/a/b" }, { remote: "acme/.." }, { baseBranch: "../main" }, { baseBranch: "companyos/x" }]) assert.equal((await call("postRepositoryRemote", { ...remote, credentialId: key.id, ...bad })).ok, false, JSON.stringify(bad));
    await lab.must("postRepositoryRemote", { ...remote, credentialId: key.id });
    await refused("postPublishPatch", publish(proposed), /not the commit you looked at/);
    await refused("postPublishPatch", publish(approved), /not the commit you looked at/);
    await refused("postPublishPatch", { ...publish(first), commit: "0".repeat(40) }, /not the commit you looked at/);
    const stranger = await lab.app.signUp("Stranger");
    await refused("postPublishPatch", publish(first), /Not found/, stranger);
    await refused("postMergePatch", { patchId: first.patchId, accept: [] }, /Not found/, stranger);
    await refused("postRepositoryRemote", { ...remote, credentialId: key.id }, /Not found/, stranger);
    assert.equal(writes(), 0, "GitHub was asked to change nothing");
  });

  await check("asked four times at once: one branch, one pull request, exactly the approved commit", async () => {
    const all = await Promise.all([1, 2, 3, 4].map(() => call("postPublishPatch", publish(first))));
    assert.ok(all.every((r) => r.ok), JSON.stringify(all.map((r) => r.message)));
    assert.equal(shaOf(`refs/heads/${first.branch}`), first.commit);
    assert.equal(host.pulls.filter((p) => p.head === first.branch).length, 1);
    assert.equal(bare(["show", `${first.commit}:docs/naïve file.md`]), "Zwei Wörter – done.\n");
    assert.equal(shaOf(`${first.commit}:old.js`), null, "the deleted file is gone there too");
    assert.equal(shaOf("main"), base, "the target branch did not move");
    assert.equal(git(local, "rev-parse", first.branch).trim(), first.commit);
    assert.match(host.pulls[0].body, /Reviewed-by: Owner/);
  });

  await check("every lost answer is found again instead of done twice", async () => {
    for (const lost of [/POST git\/trees/, /POST git\/commits/, /POST git\/refs/, /POST pulls/]) {
      host.loseAnswerTo = lost;
      await refused("postPublishPatch", publish(second), /no clear answer/);
      assert.equal(host.loseAnswerTo, null);
      assert.match((await lab.must("getPatch", { id: second.patchId })).publication.problem, /no clear answer/);
    }
    const done = await lab.must("postPublishPatch", publish(second));
    assert.equal(done.state, "OPEN");
    assert.equal(done.problem, null);
    assert.equal(shaOf(`refs/heads/${second.branch}`), second.commit);
    assert.equal(host.pulls.filter((p) => p.head === second.branch).length, 1);
  });

  await check("a branch someone else made there is left alone", async () => {
    bare(["update-ref", `refs/heads/${third.branch}`, base]);
    const before = writes();
    await refused("postPublishPatch", publish(third), /holds another commit/);
    assert.equal(writes(), before);
    assert.equal(shaOf(`refs/heads/${third.branch}`), base);
    bare(["update-ref", "-d", `refs/heads/${third.branch}`]);
    assert.equal((await lab.must("postPublishPatch", publish(third))).state, "OPEN");
  });

  await check("a change to workflows needs its own confirmation", async () => {
    const before = writes();
    await refused("postPublishPatch", publish(workflow), /can run with the repository's secrets/);
    assert.equal(writes(), before);
    assert.equal((await lab.must("postPublishPatch", publish(workflow, { automation: true }))).state, "OPEN");
  });

  const merge = (w: { patchId: string }, accept: string[] = []) => ({ patchId: w.patchId, accept });
  const key = (await lab.must("getCredentials", {})).find((c: { provider: string }) => c.provider === "github").id;
  await check("a merge waits for the setting, the checks, the branch rules and every warning", async () => {
    await refused("postMergePatch", merge(first, ["No check ran at GitHub."]), /switched off/);
    await lab.must("postRepositoryRemote", { repositoryId, remote: "acme/sums", baseBranch: "main", credentialId: key, allowMerge: true });
    await refused("postMergePatch", merge(first), /No check ran/);
    host.checks = [{ name: "ci", status: "in_progress", conclusion: null }];
    await refused("postMergePatch", merge(first), /Still running: ci/);
    host.checks = [{ name: "ci", status: "completed", conclusion: "failure" }];
    await refused("postMergePatch", merge(first), /Failed: ci/);
    host.checks = [{ name: "ci", status: "completed", conclusion: "success" }];
    host.protectedRules = true;
    await refused("postMergePatch", merge(first), /protected branch/);
    host.protectedRules = false;
    assert.equal(shaOf("main"), base);
  });

  await check("a merge whose answer is lost is found, not repeated", async () => {
    host.loseAnswerTo = /PUT pulls/;
    await refused("postMergePatch", merge(first), /no clear answer/);
    assert.equal((await lab.must("getPatch", { id: first.patchId })).publication.state, "MERGING");
    const puts = () => host.requests.filter((r) => r.startsWith("PUT")).length;
    const before = puts();
    const done = await Promise.all([1, 2, 3].map(() => lab.must("postMergePatch", merge(first))));
    assert.ok(done.every((d) => d.state === "MERGED" && d.mergeCommit === shaOf("main")));
    assert.equal(puts(), before);
  });

  await check("a target that moved on is a warning; a branch that changed after approval is refused", async () => {
    const status = await lab.must("getPublicationStatus", { id: second.patchId });
    assert.equal(status.behindBy, 2);
    await refused("postMergePatch", merge(second), /moved on by 2 commits/);
    bare(["update-ref", `refs/heads/${second.branch}`, base]);
    await refused("postMergePatch", merge(second, status.warnings), /no longer holds the approved commit/);
    assert.equal(host.pulls.find((p) => p.head === second.branch)!.merged, false);
  });

  await check("the record names who did what, and the token is nowhere in it", async () => {
    const audit = JSON.stringify(await lab.must("getAuditLog", { limit: 200 }));
    for (const action of ["patch.publish_requested", "patch.published", "patch.merge_requested", "patch.merged", "repository.remote_set"]) assert.ok(audit.includes(action), action);
    const everything = audit + JSON.stringify(await Promise.all([first, second, third].map((w) => lab.must("getPatch", { id: w.patchId }))));
    assert.ok(!everything.includes(TOKEN));
    for (const log of ["app.log", "worker.log"]) assert.ok(!execFileSync("cat", [join(lab.dir, log)], { encoding: "utf8" }).includes(TOKEN), log);
  });
} catch (error) {
  failed++;
  console.log(`FAIL  ${(error as Error).stack}`);
} finally {
  await lab.close();
  model.close();
  server.closeAllConnections();
  server.close();
  await pause(200);
  if (failed) console.log(`${failed} failed; kept ${lab.dir}`);
  else { rmSync(lab.dir, { recursive: true, force: true }); console.log("all passed"); }
}
process.exit(failed ? 1 : 0);
