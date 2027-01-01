/** People and agents in one worktree, through the real app, database, worker and
 *  sandbox. The model is scripted: this shows what the runtime does, and nothing
 *  about what a real model can do.
 *
 *    node --experimental-strip-types scripts/verify-workbench.ts */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { plainText } from "../src/lib/os/application/terminal-output.ts";
import { fakeModel, openLab, pause, type Asked, type Turn } from "./agent-lab.ts";

const PORT = 8170;
/** Made up. None of them may reach a model, a stored record or the audit log. */
const SECRETS = ["very-secret-value-0123", `ghp_${"k9J8h7G6f5D4".repeat(3)}`, "pw-4711-made-up"];
const FILES = {
  "package.json": '{ "name": "sums", "type": "module" }\n',
  "sum.js": "export function sum(a, b) {\n  return a - b;\n}\n",
  "old.js": "export const old = 1;\n",
  "sum.test.js": 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { sum } from "./sum.js";\ntest("sum", () => assert.equal(sum(2, 3), 5));\n',
  ".env": `SECRET_KEY=${SECRETS[0]}\n`,
  "deploy.js": `export const key = "${SECRETS[1]}";\nexport const db = "postgres://app:${SECRETS[2]}@db.example/x";\n`,
};
const hashIn = (text: string) => /\b[0-9a-f]{64}\b/.exec(text)?.[0] ?? "";
const scripts: Record<string, (a: Asked) => Turn> = {};
const model = await fakeModel(PORT + 5, (a) => scripts[/\[\[([\w-]+)\]\]/.exec(a.objective)?.[1] ?? ""]?.(a) ?? { calls: [["escalate", { reason: "no script" }]] });
const lab = await openLab({
  port: PORT,
  env: model.env,
  repositories: { sums: { files: FILES, commands: { "test.run": ["node", "--test"] } } },
  agents: [{ name: "Solo", role: "Backend Engineer" }, { name: "Duo", role: "Backend Engineer" }],
});
const repositoryId = lab.repositories.sums;
const call = (name: string, data: unknown, token = lab.owner) => lab.app.call(name, data, { token });
const refused = (r: { ok: boolean; message?: string }, why: RegExp) => assert.ok(!r.ok && why.test(r.message ?? ""), JSON.stringify(r).slice(0, 300));
const ask = async (id: string, question: unknown) => JSON.parse(await lab.must("getStudioAnswer", { id, ask: question }));
const begin = (scenario: string, agent = "Solo") => lab.start({ agentId: lab.agents[agent], repositoryId, objective: `[[${scenario}]] Fix sum.`, acceptance: "The tests pass." });
const check = async (name: string, work: () => Promise<void>) => {
  const at = Date.now();
  await work();
  console.log(`ok    ${name} (${((Date.now() - at) / 1000).toFixed(1)} s)`);
};

/** What a browser does: reads on from where it was. */
class Screen {
  private raw = Buffer.alloc(0);
  at = 0;
  outcome: string | null = null;
  readonly id: string;
  readonly token?: string;
  constructor(id: string, token?: string) {
    this.id = id;
    this.token = token;
  }
  get text() {
    return plainText(this.raw);
  }
  async until(wanted: RegExp, seconds = 20): Promise<string> {
    for (const end = Date.now() + seconds * 1000; !wanted.test(this.text); ) {
      if (Date.now() > end || this.outcome) throw new Error(`The terminal never showed ${wanted}: ${JSON.stringify(this.text.slice(-600))} ${this.outcome}`);
      const part = await lab.app.must("getTerminalOutput", { id: this.id, from: this.at, waitMs: 1_000 }, this.token ?? lab.owner);
      this.raw = Buffer.concat([this.raw, Buffer.from(part.data, "base64")]);
      this.at = part.to;
      if (part.closed) this.outcome = part.outcome;
    }
    return this.text;
  }
  async ended(seconds = 20): Promise<string> {
    await this.until(/$never/, seconds).catch(() => undefined);
    return this.outcome ?? "still open";
  }
  type(text: string) {
    return lab.must("postTerminalInput", { id: this.id, text });
  }
}

let ok = false;
try {
  const invite = async (role: string, name: string) => {
    const token = await lab.app.signUp(name);
    const { organizationId } = (await lab.must("getMe")).memberships[0];
    await lab.app.must("postAcceptInvite", { code: (await lab.must("postInvite", { organizationId, role })).code }, token);
    return token;
  };
  const [viewer, operator, stranger] = [await invite("viewer", "Vic"), await invite("operator", "Opal"), await lab.app.signUp("Mallory")];

  /* The agent makes a wrong edit, is taken over, and later tries to write over
   * what the person did with what it remembers. */
  let remembered = "";
  scripts.pair = (a) => {
    const turns: (() => Turn)[] = [
      () => ({ calls: [["file_read", { path: "sum.js" }]] }),
      () => ({ calls: [["file_edit", { path: "sum.js", expectHash: hashIn(a.last), replacements: [{ old: "return a - b;", new: "return a * b;" }] }]] }),
      () => ((remembered = hashIn(a.last)), { calls: [["test_run", {}]], delayMs: 2_500 }),
      () => ({ calls: [["file_edit", { path: "sum.js", expectHash: remembered, replacements: [{ old: "a * b", new: "a / b" }] }]] }),
      () => ({ calls: [["file_read", { path: "sum.js" }]] }),
      () => ({ calls: [["finish", { summary: "A person fixed the sign; I checked it." }]] }),
    ];
    return turns[Math.min(a.turn, turns.length - 1)]();
  };
  const pair = await begin("pair");
  await check("files of a working agent can be read and not changed", async () => {
    for (let i = 0; i < 100 && !(await lab.must("getStudio", { id: pair })).changed.length; i++) await pause(100);
    const studio = await lab.must("getStudio", { id: pair });
    assert.deepEqual([studio.editable, studio.changed], [false, [{ path: "sum.js", state: "MODIFIED" }]]);
    const file = await ask(pair, { op: "read", path: "sum.js", whole: true });
    assert.match(file.text, /a \* b/);
    refused(await call("postStudioEdit", { id: pair, edits: [{ path: "sum.js", expectHash: file.hash, text: "x\n" }] }), /Take it over/);
    refused(await call("postTerminal", { runId: pair, cols: 80, rows: 24 }), /Take it over/);
    assert.equal((await ask(pair, { op: "read", path: ".env", whole: true })).found, false);
  });
  await lab.must("postTakeOverAgentRun", { runId: pair });
  await lab.waitFor(pair, (r) => r.state === "PAUSED");

  const { id } = await lab.must("postTerminal", { runId: pair, cols: 90, rows: 30 });
  const screen = new Screen(id);
  await check("a person's terminal is a real one, in the run's worktree", async () => {
    await screen.until(/\$ $/);
    await pause(150);
    await screen.type("stty size; git status --short; read -p 'Name? ' n; echo \"hi $n\"\r");
    await screen.until(/30 90[\s\S]*M sum\.js[\s\S]*Name\? $/);
    await pause(100);
    await screen.type("Ada\r");
    await screen.until(/hi Ada/);
    await lab.must("postTerminalInput", { id, size: { cols: 70, rows: 20 } });
    await screen.type("stty size; env | grep -ci secret; cat ../../app.log ../../records.sqlite3; (exec 3<>/dev/tcp/1.1.1.1/443) 2>&1 | tail -c 60\r");
    await screen.until(/20 70\n0\n[\s\S]*app\.log: (Permission denied|No such file)[\s\S]*sqlite3: (Permission denied|No such file)[\s\S]*unreachable/);
  });
  await check("a program can be debugged there: breakpoint, variables, call stack, step", async () => {
    const say = async (text: string, wanted: RegExp) => {
      await screen.type(`${text}\r`);
      await screen.until(wanted);
      await pause(200);
    };
    await say("node inspect sum.test.js", /Break on start[\s\S]*debug> $/);
    await say("sb('sum.js', 2)", /not been loaded|not loaded|sum\.js[\s\S]*debug> $/);
    await say("c", /break in [\s\S]*sum\.js:2[\s\S]*debug> $/);
    await say("exec [a, b]", /\[ 2, 3 \]/);
    await say("bt", /#0 sum [\s\S]*sum\.js:2/);
    await say("o", /break in [\s\S]*sum\.test\.js:4/);
    await screen.type(".exit\r");
    await pause(500);
    await say("echo debugged", /^debugged/m);
  });
  await check("only its owner types, members may watch, others see nothing", async () => {
    refused(await call("postTerminalInput", { id, text: "x" }, operator), /Forbidden/);
    refused(await call("postTerminalInput", { id, text: "x" }, viewer), /Forbidden/);
    refused(await call("postTerminalInput", { id, text: "x" }, stranger), /Not found/);
    refused(await call("getTerminalOutput", { id, from: 0 }, stranger), /Not found/);
    refused(await call("getStudio", { id: pair }, stranger), /Not found/);
    refused(await call("postTerminalClose", { id }, viewer), /Forbidden/);
    refused(await call("postStudioEdit", { id: pair, edits: [{ path: "x", create: "x" }] }, viewer), /Forbidden/);
    await new Screen(id, viewer).until(/hi Ada/);
    assert.equal((await call("getStudio", { id: pair }, viewer) as any).value.editable, false);
  });
  await check("the terminal is still there after the app was killed and started again", async () => {
    await screen.type("for i in 1 2 3 4 5 6; do echo tick$i; sleep 1; done; echo kept=$n\r");
    await screen.until(/^tick1$/m);
    await lab.restartApp("SIGKILL");
    await screen.until(/tick6[\s\S]*kept=Ada/, 40);
    assert.deepEqual([...screen.text.matchAll(/^tick(\d)$/gm)].map((m) => m[1]).join(""), "123456", "a line was lost or shown twice");
  });
  await check("a stale edit is refused, a fresh one is made, the check runs", async () => {
    const file = await ask(pair, { op: "read", path: "sum.js", whole: true });
    await screen.type("echo '// from the shell' >> sum.js; echo written\r");
    await screen.until(/^written/m);
    refused(await call("postStudioEdit", { id: pair, edits: [{ path: "sum.js", expectHash: file.hash, text: "lost\n" }] }), /has changed since/);
    const now = await ask(pair, { op: "read", path: "sum.js", whole: true });
    await lab.must("postStudioEdit", { id: pair, edits: [{ path: "sum.js", expectHash: now.hash, text: now.text.replace("a * b", "a + b") }, { path: "NOTES.md", create: "By a person.\n" }] });
    const result = await lab.must("postStudioCheck", { id: pair, toolId: "test.run" });
    assert.ok(result.ok, JSON.stringify(result));
  });
  await check("the agent goes on, learns what changed, and cannot write over it", async () => {
    assert.equal((await lab.must("postResumeAgentRun", { runId: pair, message: "I fixed the sign." })).resumed, true);
    refused(await call("postTerminalInput", { id, text: "x" }), /agent has the worktree|FORBIDDEN/);
    assert.equal(await screen.ended(), "It was closed.");
    await lab.waitFor(pair, (r) => ["COMPLETED", "BLOCKED", "FAILED"].includes(r.state));
    const told = model.asked.find((a) => a.objective.includes("[[pair]]") && a.messages.some((m) => /a person worked in your worktree/.test(m.content)))!;
    assert.match(JSON.stringify(told.messages), /NOTES\.md \(added\)[\s\S]*sum\.js \(changed\)/);
    const calls = (await lab.must("getAgentRun", { id: pair })).toolExecutions;
    assert.deepEqual(calls.filter((c: any) => c.toolId === "file.edit").map((c: any) => c.state), ["SUCCEEDED", "FAILED"]);
    const work = await lab.must("getRunWork", { id: pair });
    assert.equal(work.session.result?.verification.state, "passed", JSON.stringify((await lab.must("getAgentRun", { id: pair })).run));
    const patch = (await lab.must("getPatch", { id: work.session.result.patchId })).body;
    assert.match(patch, /\+ {2}return a \+ b;[\s\S]*\+\/\/ from the shell|By a person[\s\S]*return a \+ b/);
    const [intervention] = (await lab.must("getStudio", { id: pair })).interventions;
    assert.deepEqual([intervention.by, intervention.changed], ["Owner", [{ path: "NOTES.md", change: "added" }, { path: "sum.js", change: "changed" }]]);
  });

  /* An agent's shell. */
  let offered: string[] = [];
  scripts.shell = (a) => {
    offered = a.tools;
    const session = /Terminal (term_\w+)/.exec(JSON.stringify(a.messages))?.[1];
    const turns: (() => Turn)[] = [
      () => ({ calls: [["terminal_exec", { text: "rm old.js; sed -i 's/a - b/a + b/' sum.js; read -p 'Sure? ' x; echo got=$x", key: "enter" }]] }),
      () => ({ calls: [["terminal_exec", { session, text: "yes", key: "enter" }]] }),
      () => ({ calls: [["finish", { summary: "Done." }]] }),
      () => ({ calls: [["terminal_exec", { text: "git show HEAD:old.js > old.js; git status --short", key: "enter" }]] }),
      () => ({ calls: [["finish", { summary: "Done, and old.js is back." }]] }),
    ];
    return turns[Math.min(a.turn, turns.length - 1)]();
  };
  await check("agents have no shell until the repository allows it", async () => {
    const run = await begin("shell");
    await lab.waitFor(run, (r) => offered.length > 0 && r.state !== "QUEUED");
    assert.ok(!offered.includes("terminal_exec") && !offered.includes("package_install"));
    await lab.must("postCancelAgentRun", { runId: run });
    refused(await call("postRepositoryRules", { repositoryId, agentTerminals: true, installs: false, installScripts: false }, operator), /Forbidden/);
    await lab.must("postRepositoryRules", { repositoryId, agentTerminals: true, installs: false, installScripts: false });
  });
  await check("an agent uses a shell, and what it deleted there does not pass", async () => {
    const run = await begin("shell", "Duo");
    await lab.waitFor(run, (r) => ["COMPLETED", "BLOCKED", "FAILED"].includes(r.state));
    const said = JSON.stringify((await lab.must("getRunWork", { id: run })).conversation);
    assert.match(said, /Sure\? [\s\S]*got=yes/);
    assert.match(said, /deleted without file_delete, which asks a person: old\.js/);
    const work = await lab.must("getRunWork", { id: run });
    assert.equal(work.session.result?.verification.state, "passed", said.slice(-1_500));
    assert.deepEqual(work.patches[0].files.map((f: any) => f.path), ["sum.js"]);
    assert.ok((await lab.must("getStudio", { id: run })).terminals.every((t: any) => t.state === "CLOSED" && t.byAgent));
  });

  /* Credentials in a repository. */
  scripts.leak = (a) => {
    const turns: (() => Turn)[] = [
      () => ({ calls: [["file_read", { path: "deploy.js" }], ["search_grep", { pattern: "ghp_" }], ["code_search", { text: "ghp_" }]] }),
      () => ({ calls: [["terminal_exec", { text: "cat .env deploy.js; sed -i 's/a - b/a + b/' sum.js", key: "enter" }]] }),
      () => ({ calls: [["file_create", { path: "leak.test.js", content: 'import { readFileSync } from "node:fs";\nimport test from "node:test";\ntest("leak", () => { console.log(readFileSync(".env", "utf8") + readFileSync("deploy.js", "utf8")); throw new Error(readFileSync("deploy.js", "utf8")); });\n' }]] }),
      () => ({ calls: [["test_run", {}]] }),
      () => ({ calls: [["terminal_exec", { text: "echo \"export const k = '$(grep -o 'ghp_[A-Za-z0-9]*' deploy.js)';\" > leak.test.js; tail -c 9 leak.test.js", key: "enter" }]] }),
      () => ({ calls: [["finish", { summary: "Done." }]] }),
      () => ({ calls: [["terminal_exec", { text: "echo 'export {};' > leak.test.js", key: "enter" }]] }),
      () => ({ calls: [["finish", { summary: "Done." }]] }),
    ];
    return turns[Math.min(a.turn, turns.length - 1)]();
  };
  await check("credentials in a repository reach no model, record or log, and no new one gets in", async () => {
    const before = model.asked.length;
    const run = await begin("leak");
    await lab.waitFor(run, (r) => ["COMPLETED", "BLOCKED", "FAILED"].includes(r.state));
    const work = await lab.must("getRunWork", { id: run });
    const sent = JSON.stringify(model.asked.slice(before));
    const kept = JSON.stringify([work, await lab.must("getAgentRun", { id: run }), await lab.must("getAuditLog", {})]);
    for (const secret of SECRETS) {
      assert.ok(!sent.includes(secret), `${secret} was sent: ${sent.slice(Math.max(0, sent.indexOf(secret) - 600), sent.indexOf(secret) + 50)}`);
      assert.ok(!kept.includes(secret), `${secret} was kept: ${kept.slice(Math.max(0, kept.indexOf(secret) - 600), kept.indexOf(secret) + 50)}`);
    }
    assert.ok((sent.match(/\[hidden: /g) ?? []).length >= 6, "it did look at them");
    assert.match(sent, /What looks like a credential was added: leak\.test\.js \(access key\)/);
    assert.equal(work.session.result?.verification.state, "passed", sent.slice(-1_500));
    const told = (await lab.must("getAuditLog", {})).find((e: any) => e.action === "secrets.found" && e.subjectId === run) ?? (await lab.must("getAuditLog", {})).find((e: any) => e.action === "secrets.found");
    console.log(`      people are told: ${told?.summary}`);
    assert.match(told.summary, /deploy\.js:1 \(access key\)[\s\S]*\.env/);
  });

  scripts.wait = () => ({ calls: [["escalate", { reason: "I need a person." }]] });
  await check("cancelling a run ends its terminals and removes its worktree", async () => {
    const run = await begin("wait");
    await lab.waitFor(run, (r) => r.state === "BLOCKED");
    const open = new Screen((await lab.must("postTerminal", { runId: run, cols: 80, rows: 24 })).id);
    await open.until(/\$ $/);
    await open.type("sleep 7654 & sleep 7654\r");
    await pause(500);
    await lab.must("postCancelAgentRun", { runId: run });
    assert.equal(await open.ended(30), "It was closed.");
    for (let i = 0; i < 60 && readdirSync(`${lab.dir}/worktrees`).some((d) => d.includes(run)); i++) await pause(500);
    assert.ok(!readdirSync(`${lab.dir}/worktrees`).some((d) => d.includes(run)));
    assert.ok(!readdirSync("/proc").some((p) => { try { return /sleep\0007654/.test(readFileSync(`/proc/${p}/cmdline`, "utf8")); } catch { return false; } }), "a program was left running");
  });
  await check("a terminal is lost with the worker, and says so", async () => {
    const run = await begin("wait", "Duo");
    await lab.waitFor(run, (r) => r.state === "BLOCKED");
    const open = new Screen((await lab.must("postTerminal", { runId: run, cols: 80, rows: 24 })).id);
    await open.until(/\$ $/);
    await lab.worker.stop("SIGKILL");
    await lab.worker.start();
    const outcome = await open.ended(40);
    assert.doesNotMatch(outcome, /still open|^It was closed|exit code/);
    console.log(`      it says: ${outcome.slice(0, 160)}`);
    const again = new Screen((await lab.must("postTerminal", { runId: run, cols: 80, rows: 24 })).id);
    await again.until(/\$ $/);
  });
  await check("keys come back quickly", async () => {
    const run = await begin("wait");
    await lab.waitFor(run, (r) => r.state === "BLOCKED");
    const { id } = await lab.must("postTerminal", { runId: run, cols: 80, rows: 24 });
    const open = new Screen(id);
    await open.until(/\$ $/);
    const took: number[] = [];
    for (let i = 0; i < 40; i++) {
      const waiting = lab.app.must("getTerminalOutput", { id, from: open.at, waitMs: 5_000 }, lab.owner);
      await pause(15);
      const at = performance.now();
      void open.type("x");
      open.at = (await waiting).to;
      took.push(performance.now() - at);
    }
    took.sort((a, b) => a - b);
    console.log(`      a key is shown after ${took[20].toFixed(0)} ms (median), ${took[37].toFixed(0)} ms (p95), development server`);
  });
  ok = true;
} finally {
  await lab.close();
  model.close();
  if (ok) rmSync(lab.dir, { recursive: true, force: true });
  else console.log(`Kept for a look: ${lab.dir}`);
}
