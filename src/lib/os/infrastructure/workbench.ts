import { getSql } from "@/lib/db";
import { newId } from "../domain/ids.ts";
import type { Json } from "../domain/types.ts";
import { WORKTREE_ROOT_WORKSPACE_ID, type CodingWorkspace } from "../application/coding-workspace.ts";
import { RUNNABLE_WORKSPACE_STATES } from "../application/developer-tools.ts";
import { compareFiles, type FileChange } from "../application/file-changes.ts";
import { TerminalOutput } from "../application/terminal-output.ts";
import type { ExecutionKind, ExecutionRequest, ExecutionResult, ExecutionRuntimePort, GitStatusOutput, ProcessExecOutput, TerminalInput } from "../ports/execution-runtime.ts";
import { secretKinds } from "../domain/secret-text.ts";
import { listRepositoryToolCommands, SqlCodingWorkspaceStore } from "./developer-tool-store.ts";
import { audit } from "./store.ts";

/** Everything that happens in a run's worktree beside its agent's tool calls:
 *  terminals, work by people, and installed packages. */

const TERMINAL_MS = 12 * 3_600_000;
const TERMINALS_PER_RUN = 3;
const PREPARE_MS = 15 * 60_000;
/** shortcut: the index passes over dot files, so these are looked for in the top
 *  folder only. Let the worker list them when deeper ones matter. */
const SECRET_FILES = [".env", ".env.local", ".env.production", ".netrc", ".aws/credentials"];
/** Text by which the worker's index finds candidates, which are then looked at. */
const SECRET_SIGNS = ["PRIVATE KEY-----", "AKIA", "ghp_", "github_pat_", "glpat-", "xoxb-", "sk_live_", "sk-", "AIza", "eyJ", "PASSWORD=", "SECRET=", "TOKEN=", "API_KEY="];
export const ENDED = ["COMPLETED", "FAILED", "CANCELLED"];

export interface TerminalRow {
  id: string;
  runId: string;
  openedBy: string;
  byAgent: boolean;
  state: "OPEN" | "CLOSED";
  outcome: string | null;
  shownBytes: number;
  openedAt: string;
  closedAt: string | null;
}

export interface RepositoryRules {
  agentTerminals: boolean;
  installs: boolean;
  installScripts: boolean;
}

export type PersonsEdit = { path: string; create: string } | { path: string; expectHash: string; text: string } | { path: string; expectHash: string; delete: true };

export interface Preparation {
  ecosystem: string;
  reused: boolean;
  made: { packages: number; registries: Record<string, number>; refused: Record<string, number>; durationMs: number; installScripts: boolean };
}

const rowOf = (r: Record<string, unknown>): TerminalRow => ({
  id: String(r.id),
  runId: String(r.run_id),
  openedBy: String(r.opened_by),
  byAgent: Boolean(r.by_agent),
  state: r.state as TerminalRow["state"],
  outcome: r.outcome == null ? null : String(r.outcome),
  shownBytes: Number(r.shown_bytes),
  openedAt: new Date(r.opened_at as string).toISOString(),
  closedAt: r.closed_at == null ? null : new Date(r.closed_at as string).toISOString(),
});

type Answer = ExecutionResult & { disposition?: string };
/** Nobody can say that a terminal has ended while the worker does not answer. */
const unheard = (r: Answer) => r.disposition === "UNKNOWN_OUTCOME" && r.error?.code === "PROVIDER_UNAVAILABLE";

function describeEnd(result: Answer): string {
  const output = result.output as unknown as ProcessExecOutput | undefined;
  if (output?.termination === "EXITED") return `The shell ended with exit code ${output.exitCode}.`;
  if (result.status === "CANCELLED") return "It was closed.";
  if (result.disposition === "UNKNOWN_OUTCOME") return "It was lost when the worker stopped.";
  return result.error?.message ?? `It ended as ${result.status}.`;
}

export class Workbench {
  private readonly execution: ExecutionRuntimePort;
  private readonly rows = new SqlCodingWorkspaceStore();
  /** Terminals this process listens to. Another process can listen to the same. */
  private readonly live = new Map<string, { output: TerminalOutput; ended: Promise<void>; typed: { lines: number; bytes: number } }>();
  /** Runs in which a person has a check running. */
  private readonly checking = new Set<string>();

  constructor(execution: ExecutionRuntimePort) {
    this.execution = execution;
  }

  /** The run's worktree, while it can be worked in. */
  async workspace(runId: string): Promise<CodingWorkspace> {
    const workspace = await this.rows.loadWorkspaceForRun(runId);
    if (!workspace || !RUNNABLE_WORKSPACE_STATES.has(workspace.state)) throw new Error(workspace ? "The worktree of this run is gone. Its patches are kept." : "This run has no worktree.");
    return workspace;
  }

  async run<T>(runId: string, kind: ExecutionKind, payload: Record<string, Json>, timeoutMs = 60_000): Promise<T> {
    const workspace = await this.workspace(runId);
    const bound: Record<string, Json> = kind === "environment.prepare" ? { workingDirectory: workspace.id } : { worktreeId: workspace.id };
    const done = await this.execution.execute({ executionId: newId("bench"), kind, workspaceId: WORKTREE_ROOT_WORKSPACE_ID, payload: { ...payload, ...bound }, timeoutMs, metadata: { agentRunId: runId } });
    if (done.status !== "SUCCEEDED" || !done.output) throw new Error(done.error?.message ?? `${kind} ended as ${done.status}.`);
    return done.output as T;
  }

  async rules(repositoryId: string): Promise<RepositoryRules> {
    const sql = await getSql();
    const [r] = await sql`select agent_terminals, installs, install_scripts from repositories where id = ${repositoryId}`;
    return { agentTerminals: Boolean(r?.agent_terminals), installs: Boolean(r?.installs), installScripts: Boolean(r?.install_scripts) };
  }

  /* --- Terminals ---------------------------------------------------------- */

  /** A shell in the run's worktree, in the sandbox of the worker, with the
   *  services that the repository's tests have. */
  async openTerminal(input: { runId: string; actorId: string; byAgent: boolean; cols: number; rows: number }): Promise<string> {
    const workspace = await this.workspace(input.runId);
    const sql = await getSql();
    const tests = (await listRepositoryToolCommands(workspace.repositoryId)).find((c) => c.toolId === "test.run");
    const id = newId("term");
    const payload = { program: "shell", workingDirectory: workspace.id, sandboxProfile: "TERMINAL", terminal: { cols: input.cols, rows: input.rows }, ...(tests?.services?.length ? { services: tests.services } : {}) };
    const made = await sql`insert into terminal_sessions (id, company_id, run_id, workspace_id, opened_by, by_agent, request)
      select ${id}, ${workspace.companyId}, ${input.runId}, ${workspace.id}, ${input.actorId}, ${input.byAgent}, ${JSON.stringify(payload)}
      where (select count(*) from terminal_sessions where run_id = ${input.runId} and state = 'OPEN') < ${TERMINALS_PER_RUN} returning id`;
    if (!made.length) throw new Error(`This run has ${TERMINALS_PER_RUN} open terminals. Close one first.`);
    await audit(input.actorId, "terminal.opened", "agent_run", input.runId, `Terminal ${id} in worktree ${workspace.id}.`);
    this.listen(id, input.runId, payload as unknown as Record<string, Json>);
    return id;
  }

  /** Starts the terminal, or finds it again: the worker runs each id once. */
  private listen(id: string, runId: string, payload: Record<string, Json>) {
    const known = this.live.get(id);
    if (known) return known;
    const output = new TerminalOutput();
    const typed = { lines: 0, bytes: 0 };
    const onOutput: ExecutionRequest["onOutput"] = (chunk) => output.push(chunk.data, chunk.droppedBytes);
    const follow = async () => {
      const ask = (listener?: ExecutionRequest["onOutput"]) => this.execution.execute({ executionId: id, kind: "process.exec", workspaceId: WORKTREE_ROOT_WORKSPACE_ID, payload, timeoutMs: TERMINAL_MS, metadata: { agentRunId: runId }, onOutput: listener }) as Promise<Answer>;
      let result = await ask(onOutput);
      while (result.disposition === "IN_PROGRESS" || unheard(result)) {
        if (!unheard(result)) {
          output.restart();
          await this.execution.watch?.(id, onOutput, TERMINAL_MS);
        }
        await new Promise((r) => setTimeout(r, unheard(result) ? 2_000 : 200)); // the record follows the last output
        result = await ask();
      }
      const sql = await getSql();
      const outcome = describeEnd(result);
      const closed = await sql`update terminal_sessions set state = 'CLOSED', outcome = ${outcome}, shown_bytes = ${output.end}, closed_at = now() where id = ${id} and state = 'OPEN' returning opened_by`;
      if (closed.length) await audit(String(closed[0].opened_by), "terminal.closed", "agent_run", runId, `Terminal ${id}: ${outcome.slice(0, 300)} ${typed.lines} lines (${typed.bytes} bytes) typed, ${output.end} bytes shown, as far as this process saw.`);
    };
    const ended = follow()
      .catch((error: Error) => console.error(`[workbench] terminal ${id}: ${error.message}`))
      .finally(() => {
        output.close();
        // Long enough for those who watch to read the end.
        setTimeout(() => this.live.delete(id), 60_000).unref();
      });
    const entry = { output, ended, typed };
    this.live.set(id, entry);
    return entry;
  }

  private async find(id: string) {
    const known = this.live.get(id);
    if (known) return known;
    const sql = await getSql();
    const [r] = await sql`select run_id, request, state from terminal_sessions where id = ${id}`;
    return r?.state === "OPEN" ? this.listen(id, String(r.run_id), JSON.parse(String(r.request))) : null;
  }

  async terminal(id: string): Promise<TerminalRow | null> {
    const sql = await getSql();
    const [r] = await sql`select * from terminal_sessions where id = ${id}`;
    return r ? rowOf(r) : null;
  }

  async terminals(runId: string): Promise<TerminalRow[]> {
    const sql = await getSql();
    return (await sql`select * from terminal_sessions where run_id = ${runId} order by opened_at desc limit 50`).map(rowOf);
  }

  /** What was shown after `from`, waiting for it up to `waitMs`. */
  async output(id: string, from: number, waitMs: number): Promise<{ from: number; data: Uint8Array; closed: boolean }> {
    const session = await this.find(id);
    if (!session) return { from, data: new Uint8Array(), closed: true };
    await session.output.after(from, waitMs);
    const part = session.output.read(from);
    return { ...part, closed: session.output.closed && part.from + part.data.length >= session.output.end };
  }

  async type(id: string, input: TerminalInput): Promise<boolean> {
    const taken = (await this.execution.input?.(id, input)) ?? false;
    // How much, never what: it can be a password.
    const typed = this.live.get(id)?.typed;
    if (taken && typed && "data" in input && input.data) {
      typed.bytes += input.data.length;
      typed.lines += input.data.filter((b) => b === 13).length;
    }
    return taken;
  }

  async closeTerminal(id: string): Promise<void> {
    const session = await this.find(id);
    if (!session) return;
    await this.execution.cancel?.(id);
    await Promise.race([session.ended, new Promise((r) => setTimeout(r, 10_000).unref())]);
  }

  async closeTerminals(runId: string, whose: "agent" | "people" | "all"): Promise<number> {
    const open = (await this.terminals(runId)).filter((t) => t.state === "OPEN" && (whose === "all" || t.byAgent === (whose === "agent")));
    await Promise.all(open.map((t) => this.closeTerminal(t.id)));
    return open.length;
  }

  /** Listens again to terminals that were open when this process started, and
   *  ends those of runs that are over. */
  async tend(): Promise<void> {
    const sql = await getSql();
    const open = await sql`select t.id, r.state from terminal_sessions t join agent_runs r on r.id = t.run_id where t.state = 'OPEN' limit 100`;
    for (const t of open) {
      if (ENDED.includes(String(t.state))) await this.closeTerminal(String(t.id));
      else await this.find(String(t.id));
    }
  }

  /* --- Work by people ----------------------------------------------------- */

  /** Undefined when one of them is not there or cannot be read. */
  private async hashes(runId: string, paths: string[]): Promise<{ path: string; sha256: string }[] | undefined> {
    const { id } = await this.workspace(runId);
    return (await this.execution.execute({ executionId: newId("bench"), kind: "hash.files", workspaceId: WORKTREE_ROOT_WORKSPACE_ID, payload: { paths: paths.map((p) => `${id}/${p}`) }, timeoutMs: 60_000 })).output?.entries as unknown as { path: string; sha256: string }[] | undefined;
  }

  /** Every file that differs from the base commit, by the hash of its content. */
  async snapshot(runId: string): Promise<Record<string, string>> {
    const { files } = await this.run<GitStatusOutput>(runId, "git.status", {});
    const found: Record<string, string> = {};
    const mark = new Map(files.map((f) => [f.path, (f.unstaged ?? f.staged) === "UNTRACKED" || f.staged === "ADDED" ? "new " : ""]));
    const there: string[] = [];
    for (const f of files) {
      if ((f.unstaged ?? f.staged) === "DELETED") found[f.path] = "deleted";
      else there.push(f.path);
      if (f.previousPath) found[f.previousPath] = "deleted";
    }
    if (!there.length) return found;
    const all = await this.hashes(runId, there);
    for (const [i, path] of there.entries()) {
      // One file that cannot be hashed, such as a link, must not hide the others.
      const sha = all ? all[i]?.sha256 : (await this.hashes(runId, [path]))?.[0]?.sha256;
      found[path] = `${mark.get(path) ?? ""}${sha ?? "unreadable"}`;
    }
    return found;
  }

  /** A person begins to change the worktree of a stopped run. From here on its
   *  agent will be told what is different. */
  async begin(runId: string, actorId: string): Promise<void> {
    const sql = await getSql();
    if ((await sql`select 1 from interventions where run_id = ${runId} and ended_at is null`).length) return;
    await this.closeTerminals(runId, "agent");
    await sql`insert into interventions (id, run_id, actor_id, before) values (${newId("iv")}, ${runId}, ${actorId}, ${JSON.stringify(await this.snapshot(runId))}) on conflict do nothing`;
    await audit(actorId, "workspace.taken_over", "agent_run", runId, "A person works in the worktree of this run.");
  }

  /** What people have changed since they began. */
  async pending(runId: string): Promise<{ actorId: string; changed: FileChange[] } | null> {
    const sql = await getSql();
    const [open] = await sql`select actor_id, before from interventions where run_id = ${runId} and ended_at is null`;
    return open ? { actorId: String(open.actor_id), changed: compareFiles(JSON.parse(String(open.before)), await this.snapshot(runId)) } : null;
  }

  /** The agent goes on. Nobody but the agent works there afterwards. */
  async handBack(runId: string, actorId: string): Promise<FileChange[]> {
    if (this.checking.has(runId)) throw new Error("A check that a person started is still running. Wait for it or cancel it first.");
    await this.closeTerminals(runId, "people");
    const pending = await this.pending(runId);
    if (!pending) return [];
    const sql = await getSql();
    await sql`update interventions set ended_at = now(), changed = ${JSON.stringify(pending.changed)} where run_id = ${runId} and ended_at is null`;
    await audit(actorId, "workspace.handed_back", "agent_run", runId, pending.changed.length ? `Changed by people: ${pending.changed.map((c) => `${c.path} (${c.change})`).join(", ").slice(0, 1_500)}` : "People changed nothing.");
    return pending.changed;
  }

  async interventions(runId: string): Promise<{ id: string; actorId: string; startedAt: string; endedAt: string | null; changed: FileChange[] }[]> {
    const sql = await getSql();
    const rows = await sql`select * from interventions where run_id = ${runId} order by started_at desc limit 50`;
    return rows.map((r) => ({ id: String(r.id), actorId: String(r.actor_id), startedAt: new Date(r.started_at as string).toISOString(), endedAt: r.ended_at == null ? null : new Date(r.ended_at as string).toISOString(), changed: JSON.parse(String(r.changed ?? "[]")) }));
  }

  /** Files as a person left them in the editor. All of them or none, and none
   *  whose content is no longer what the person had read. */
  async edit(runId: string, actorId: string, edits: PersonsEdit[]): Promise<{ path: string; hash: string | null }[]> {
    const files = await Promise.all(
      edits.map(async (edit) => {
        if (!("text" in edit)) return edit;
        const now = await this.run<{ found: boolean; hash: string; text: string }>(runId, "code.query", { op: "read", path: edit.path, whole: true });
        if (!now.found || now.hash !== edit.expectHash) throw new Error(`${edit.path} has changed since you opened it. Look at what is there now and try again.`);
        if (!now.text) throw new Error(`${edit.path} is empty. Delete it and create it with content.`);
        return { path: edit.path, expectHash: edit.expectHash, replacements: [{ old: now.text, new: edit.text }] };
      }),
    );
    const done = await this.run<{ files: { path: string; hash: string | null }[] }>(runId, "code.edit", { files } as unknown as Record<string, Json>);
    await audit(actorId, "workspace.edited", "agent_run", runId, done.files.map((f) => f.path).join(", ").slice(0, 1_500));
    return done.files.map(({ path, hash }) => ({ path, hash }));
  }

  /** Runs something of a person's that the agent must not overlap with. */
  async checked<T>(runId: string, work: () => Promise<T>): Promise<T> {
    if (this.checking.has(runId)) throw new Error("Another check of this run is still going on.");
    this.checking.add(runId);
    try {
      return await work();
    } finally {
      this.checking.delete(runId);
    }
  }

  /** When people last changed something here. Checks from before prove nothing. */
  async lastChangeByPeople(runId: string): Promise<string | null> {
    return (await this.interventions(runId)).find((i) => i.changed.length)?.endedAt ?? null;
  }

  /** Files a run deleted although nobody allowed it. `file.delete` asks a person;
   *  a shell or a test can delete without asking. */
  async unapprovedDeletions(runId: string, deleted: string[]): Promise<string[]> {
    if (!deleted.length) return [];
    const sql = await getSql();
    const mission = await sql`select m.run_id from agent_sessions s join agent_sessions m on m.mission_run_id = s.mission_run_id where s.run_id = ${runId}`;
    const runs = mission.map((m) => String(m.run_id));
    const approved = await sql`select distinct path from tool_executions where run_id = any(${runs}) and tool_id = 'file.delete' and state = 'SUCCEEDED'`;
    const byPeople = await sql`select changed from interventions where run_id = any(${runs}) and changed is not null`;
    const fine = new Set([...approved.map((a) => String(a.path)), ...byPeople.flatMap((i) => (JSON.parse(String(i.changed)) as FileChange[]).filter((c) => c.change === "deleted").map((c) => c.path))]);
    return deleted.filter((path) => !fine.has(path));
  }

  /** Tells people, at the start of a mission, where its repository seems to hold
   *  credentials. Agents do not see them in files or output, but a program they
   *  run can read them. Never a reason not to work. */
  async reportSecrets(runId: string): Promise<void> {
    type Found = { matches?: { path: string; line: number; text: string }[]; index?: { withheld?: number } };
    const places: string[] = [];
    let withheld = 0;
    try {
      for (const text of SECRET_SIGNS) {
        const found = await this.run<Found>(runId, "code.query", { op: "search", text, caseSensitive: true, limit: 50 });
        withheld = found.index?.withheld ?? withheld;
        for (const m of found.matches ?? []) for (const kind of secretKinds(m.text)) places.push(`${m.path}:${m.line} (${kind})`);
      }
    } catch (error) {
      return void (await audit("system", "secrets.not_checked", "agent_run", runId, (error as Error).message.slice(0, 300)));
    }
    for (const path of SECRET_FILES) if (await this.hashes(runId, [path])) places.push(path);
    if (withheld) places.push(`${withheld} ${withheld === 1 ? "file" : "files"} named like credentials, whose content agents are not shown`);
    if (places.length) await audit("system", "secrets.found", "agent_run", runId, `This repository seems to hold credentials: ${[...new Set(places)].join("; ").slice(0, 1_500)}. Replace them, and take them out of the repository.`);
  }

  /* --- Packages ------------------------------------------------------------ */

  /** What the worktree's projects need and whether it is there. */
  async dependencies(runId: string): Promise<{ ecosystem: string; state: string; lockFile: string | null; made: Json }[]> {
    return (await this.run<{ projects: never[] }>(runId, "environment.prepare", {})).projects;
  }

  async prepare(runId: string, actorId: string, input: { ecosystem: string; updateLockFile?: boolean }): Promise<Preparation> {
    const workspace = await this.workspace(runId);
    const rules = await this.rules(workspace.repositoryId);
    if (!rules.installs) throw new Error("Installing packages is not allowed in this repository. Somebody who governs it can allow it on the repositories page.");
    const done = await this.run<Preparation>(runId, "environment.prepare", { ecosystem: input.ecosystem, installScripts: rules.installScripts, updateLockFile: input.updateLockFile ?? false }, PREPARE_MS);
    await audit(actorId, "dependencies.prepared", "agent_run", runId, `${done.ecosystem}: ${done.made.packages} packages${done.reused ? ", already there" : `, from ${Object.keys(done.made.registries).join(", ") || "no registry"}`}${Object.keys(done.made.refused).length ? `. Refused: ${Object.keys(done.made.refused).join(", ").slice(0, 300)}` : ""}.`);
    return done;
  }

  /** Before an agent starts: what its lock files name, when the repository allows
   *  it. A failure is no reason not to work; the checks will show what is missing. */
  async prepareMissing(runId: string): Promise<void> {
    const workspace = await this.workspace(runId);
    if (!(await this.rules(workspace.repositoryId)).installs) return;
    for (const project of await this.dependencies(runId).catch(() => [])) {
      if (project.state !== "missing") continue;
      await this.prepare(runId, "system", { ecosystem: project.ecosystem }).catch((error: Error) => audit("system", "dependencies.failed", "agent_run", runId, `${project.ecosystem}: ${error.message.slice(0, 1_500)}`));
    }
  }
}
