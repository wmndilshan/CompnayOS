/** A whole CompanyOS of its own for checks that involve agents: worker, app,
 *  database, a company with agents, and a git repository to work on. */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, openSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { AppClient, startApp } from "./app-client.ts";
import { openPostgres, pgBin, type TestPostgres } from "./test-postgres.ts";

const ROOT = resolve(import.meta.dirname, "..");
const SETUP = "agent-lab-setup-code-012345";
export const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=lab", "-c", "user.email=lab@localhost", ...args], { cwd, encoding: "utf8", maxBuffer: 1e9, stdio: ["ignore", "pipe", "pipe"] });

export interface LabRepository {
  /** Files to write, or a function that fills the directory. */
  files: Record<string, string> | ((dir: string) => void);
  commands: Record<string, string[]>;
}
 
export interface Lab {
  dir: string;
  app: AppClient;
  owner: string;
  companyId: string;
  agents: Record<string, string>;
  repositories: Record<string, string>;
  must(name: string, data?: unknown): Promise<any>;
  /** Waits until `done` accepts the run, and fails after `seconds`. */
  waitFor(runId: string, done: (run: any) => boolean, seconds?: number): Promise<any>;
  start(input: Record<string, unknown>): Promise<string>;
  restartApp(signal: NodeJS.Signals, whileDown?: () => Promise<void>): Promise<void>;
  worker: { stop(signal: NodeJS.Signals): Promise<void>; start(): Promise<void> };
  close(): Promise<void>;
  /** What the application is started with, also the next time. */
  env: Record<string, string>;
  /** With COMPANYOS_TEST_PG_BIN the application runs on a real server. */
  postgres: TestPostgres | null;
}

export async function openLab(input: { port: number; env: Record<string, string>; repositories: Record<string, LabRepository>; agents: { name: string; role: string; manager?: string; level?: number }[]; dir?: string }): Promise<Lab> {
  const base = join(homedir(), ".cache/companyos-eval/labs");
  mkdirSync(base, { recursive: true });
  const dir = input.dir ?? mkdtempSync(join(base, "lab-"));
  mkdirSync(join(dir, "worktrees"), { recursive: true });
  for (const [name, repository] of Object.entries(input.repositories)) {
    const path = join(dir, name);
    mkdirSync(path, { recursive: true });
    if (typeof repository.files === "function") repository.files(path);
    else
      for (const [file, content] of Object.entries(repository.files)) {
        mkdirSync(dirname(join(path, file)), { recursive: true });
        writeFileSync(join(path, file), content);
      }
    git(path, "init", "-q");
    // Installed packages are lent to the sandbox from here and are not part of the work.
    writeFileSync(join(path, ".git/info/exclude"), "node_modules\n");
    git(path, "add", "-A", "-f", "--", ".", ":!node_modules");
    git(path, "commit", "-qm", "base");
  }

  const workerAddress = `127.0.0.1:${input.port + 1000}`;
  let child: ChildProcess;
  const worker = {
    async start() {
      const log = openSync(join(dir, "worker.log"), "a");
      child = spawn(join(ROOT, "runtime-rs/target/release/companyos-execution-runtime"), [], {
        env: {
          ...process.env,
          EXECUTION_RUNTIME_ADDR: workerAddress,
          EXECUTION_RUNTIME_WORKSPACES: [`companyos-worktrees=${join(dir, "worktrees")}`, ...Object.keys(input.repositories).map((n) => `${n}=${join(dir, n)}`)].join(","),
          EXECUTION_RUNTIME_STORE: join(dir, "records.sqlite3"),
          EXECUTION_RUNTIME_TYPESCRIPT: join(ROOT, "node_modules/typescript/lib"),
          EXECUTION_RUNTIME_SCRIPT_INTERPRETERS: "python3",
          EXECUTION_RUNTIME_EMBEDDINGS: process.env.EXECUTION_RUNTIME_EMBEDDINGS ?? "",
          RUST_LOG: "info",
        },
        stdio: ["ignore", log, log],
      });
      await pause(700);
      if (child.exitCode !== null) throw new Error(`The worker did not start. See ${dir}/worker.log`);
    },
    async stop(signal: NodeJS.Signals) {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const gone = new Promise((r) => child.once("exit", r));
      child.kill(signal);
      await gone;
    },
  };
  await worker.start();

  const postgres = pgBin ? openPostgres() : null;
  const env: Record<string, string> = { ...(postgres ? { DATABASE_URL: postgres.create("lab") } : {}), COMPANYOS_SETUP_CODE: SETUP, BETTER_AUTH_SECRET: randomBytes(32).toString("hex"), COMPANYOS_DATA_DIR: join(dir, "db"), EXECUTION_RUNTIME: "rust-grpc", EXECUTION_RUNTIME_ADDRESS: workerAddress, ...input.env };
  let server = await startApp(input.port, env, join(dir, "app.log"));
  const app = await AppClient.connect(server.base);
  let owner = await app.signUp("Owner");
  const must = (name: string, data?: unknown) => app.must(name, data, owner);
  const organization = await must("postOrganization", { name: "Lab", slug: "lab", setupCode: SETUP });
  const company = await must("postCompany", { organizationId: organization.id, name: "Lab Co", slug: "lab-co", mission: "Ship small, correct changes." });
  const agents: Record<string, string> = {};
  for (const a of input.agents) agents[a.name] = (await must("postAgent", { companyId: company.id, name: a.name, role: a.role, managerId: a.manager ? agents[a.manager] : undefined, authorityLevel: a.level })).id;
  const repositories: Record<string, string> = {};
  for (const [name, repository] of Object.entries(input.repositories)) {
    repositories[name] = (await must("postRepository", { companyId: company.id, name, workspaceId: name })).id;
    for (const [toolId, [program, ...args]] of Object.entries(repository.commands)) await must("postRepositoryCommand", { repositoryId: repositories[name], toolId, program, args });
  }

  return {
    dir, app, companyId: company.id, agents, repositories, must, worker,
    get owner() {
      return owner;
    },
    set owner(token) {
      owner = token;
    },
    async waitFor(runId, done, seconds = 60) {
      let run: any;
      for (const end = Date.now() + seconds * 1000; Date.now() < end; await pause(250)) {
        ({ run } = await must("getAgentRun", { id: runId }));
        if (done(run)) return run;
      }
      throw new Error(`Run ${runId} is ${run?.state} (${run?.blockedReason ?? run?.failureReason ?? run?.currentAction}: ${run?.blockedDetail ?? run?.failureDetail ?? ""}) after ${seconds} s`);
    },
    start: async (data) => (await must("postStartAgentRun", data)).id,
    async restartApp(signal, whileDown) {
      const gone = new Promise((r) => server.child.once("exit", r));
      server.child.kill(signal);
      await gone;
      await whileDown?.();
      server = await startApp(input.port, env, join(dir, "app.log"));
      await AppClient.connect(server.base); // the dev server learns its functions from this module
    },
    async close() {
      await server.stop();
      await worker.stop("SIGTERM");
      postgres?.close();
    },
    env,
    postgres,
  };
}

/* --- A model that says what a test tells it to --------------------------- */

export interface Turn {
  text?: string;
  calls?: [name: string, input: unknown][];
  /** Answer with this HTTP status instead. */
  status?: number;
  delayMs?: number;
}
export interface Asked {
  model: string;
  system: string;
  messages: { role: string; content: string; tool_calls?: unknown[] }[];
  tools: string[];
  /** Assistant turns so far in this run. */
  turn: number;
  /** The last tool result or message. */
  last: string;
  /** The first message: objective and acceptance. */
  objective: string;
}

/** `script` decides every answer. Nothing here thinks: checks that use this
 *  show what the runtime does, and nothing about what a model can do. */
export async function fakeModel(port: number, script: (asked: Asked) => Turn): Promise<{ env: Record<string, string>; asked: Asked[]; close(): void }> {
  const asked: Asked[] = [];
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    const [system, ...messages] = body.messages;
    const now: Asked = { model: body.model, system: system.content, messages, tools: (body.tools ?? []).map((t: any) => t.function.name), turn: messages.filter((m: any) => m.role === "assistant").length, last: messages.at(-1).content, objective: messages[0].content };
    asked.push(now);
    const turn = script(now);
    if (turn.delayMs) await pause(turn.delayMs);
    if (turn.status) return void response.writeHead(turn.status).end("{}");
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta: unknown, finish: string | null = null) => response.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`);
    if (turn.text) send({ content: turn.text });
    turn.calls?.forEach(([name, input], index) => send({ tool_calls: [{ index, id: `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`, function: { name, arguments: typeof input === "string" ? input : JSON.stringify(input) } }] }));
    send({}, turn.calls?.length ? "tool_calls" : "stop");
    response.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: Math.ceil(raw.length / 4), completion_tokens: 50, total_tokens: Math.ceil(raw.length / 4) + 50 } })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  const model = (provider: string) => ({ provider, contextTokens: 200_000, price: { input: 1, cached: 0.1, output: 2 } });
  return {
    asked,
    close: () => (server.closeAllConnections(), server.close()),
    env: {
      FAKE_MODEL_KEY: "fake-key-for-the-lab",
      COMPANYOS_MODELS: JSON.stringify({
        providers: { fake: { baseUrl: `http://127.0.0.1:${port}`, keyVariable: "FAKE_MODEL_KEY", concurrency: 20, requestsPerMinute: 100_000 } },
        models: { "fake-a": model("fake"), "fake-b": model("fake") },
        routes: [{ models: ["fake-a", "fake-b"] }],
      }),
    },
  };
}
