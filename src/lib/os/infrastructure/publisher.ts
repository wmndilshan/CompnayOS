import { getSql } from "@/lib/db";
import type { GitBranchReadOutput } from "../ports/execution-runtime.ts";
import { openCredential } from "./credential-store.ts";
import { WorkspaceError, loadDelivery, loadPatch, type WorkspaceManager } from "./workspace-manager.ts";

/** Publishes an approved commit at GitHub, opens its pull request and, as a
 *  separate decision of a person, merges it.
 *
 *  There is no `git push`: the commit is built again through GitHub's API from
 *  its parts, and it must get the id of the approved commit before any branch
 *  names it. Every step first looks at what is there, so repeating one after a
 *  lost answer finds its effect instead of causing a second. */

export interface Publication {
  patchId: string;
  remote: string;
  baseBranch: string;
  branch: string;
  commit: string;
  state: "STARTED" | "PUSHED" | "OPEN" | "MERGING" | "MERGED" | "CLOSED";
  number: number | null;
  url: string | null;
  mergeCommit: string | null;
  problem: string | null;
}

/** What GitHub says now about a published change. */
export interface PublicationStatus {
  publication: Publication;
  checks: { name: string; state: "passed" | "failed" | "running" }[];
  behindBy: number;
  /** While one of these holds, the runtime does not merge. */
  blockers: string[];
  /** A person may merge in spite of these, by naming them. */
  warnings: string[];
}

interface Remote {
  remote: string;
  baseBranch: string;
  token: string;
  allowMerge: boolean;
}

const WEB = "https://github.com";
const MAX_ANSWER = 8 * 1024 * 1024;

function apiBase(): string {
  const base = process.env.COMPANYOS_GITHUB_API_URL?.trim().replace(/\/+$/, "") || "https://api.github.com";
  const url = new URL(base);
  if (url.protocol !== "https:" && !["127.0.0.1", "localhost"].includes(url.hostname)) throw new WorkspaceError("unavailable", "COMPANYOS_GITHUB_API_URL must be https.");
  return base;
}

/** The answer did not come or says nothing: the request may have worked. */
class Unknown extends WorkspaceError {
  constructor(what: string) {
    super("unavailable", `GitHub gave no clear answer to "${what}". It may have been done. Ask again: the runtime looks first and does nothing twice.`);
  }
}

class GitHub {
  private readonly to: Remote;
  constructor(to: Remote) {
    this.to = to;
  }

  async call<T = any>(method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<{ status: number; data: T }> {
    const what = `${method} ${path.split("?")[0]}`;
    let res: Response;
    let text: string;
    try {
      res = await fetch(`${apiBase()}/repos/${this.to.remote}/${path}`, {
        method,
        redirect: "manual", // the token goes nowhere else
        signal: AbortSignal.timeout(30_000),
        headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "companyos", Authorization: `Bearer ${this.to.token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      text = await res.text();
    } catch {
      throw new Unknown(what);
    }
    if (res.status >= 500 || text.length > MAX_ANSWER) throw new Unknown(what);
    if (res.status >= 300 && res.status < 400) throw new WorkspaceError("conflict", `${this.to.remote} has moved. Set its new name.`);
    if (res.status === 401) throw new WorkspaceError("conflict", "GitHub does not accept the credential of this repository.");
    if (res.status === 429 || (res.status === 403 && /rate limit/i.test(text))) throw new WorkspaceError("unavailable", "GitHub's rate limit is reached. Try again later.");
    try {
      return { status: res.status, data: JSON.parse(text || "null") as T };
    } catch {
      throw new Unknown(what);
    }
  }

  /** For steps where only one status means success. */
  async must<T = any>(method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<T> {
    const { status, data } = await this.call<any>(method, path, body);
    if (status < 300) return data;
    throw new WorkspaceError("conflict", `GitHub refused "${method} ${path.split("?")[0]}" (${status}): ${said(data)}`);
  }
}

const said = (data: any) => [data?.message, ...(data?.errors ?? []).map((e: any) => e?.message)].filter((m) => typeof m === "string").join("; ").slice(0, 500) || "no reason given";
const ref = (branch: string) => branch.split("/").map(encodeURIComponent).join("/");

/* --- where a repository is published -------------------------------------- */

export async function setRemote(input: { repositoryId: string; companyId: string; remote: string; baseBranch: string; credentialId: string; allowMerge: boolean }): Promise<void> {
  const sql = await getSql();
  const [credential] = await sql`select provider from credentials where id = ${input.credentialId} and company_id = ${input.companyId}`;
  if (credential?.provider !== "github") throw new WorkspaceError("conflict", 'Choose a credential of this company whose provider is "github".');
  await sql`insert into repository_remotes (repository_id, remote, base_branch, credential_id, allow_merge) values (${input.repositoryId}, ${input.remote}, ${input.baseBranch}, ${input.credentialId}, ${input.allowMerge})
    on conflict (repository_id) do update set remote = excluded.remote, base_branch = excluded.base_branch, credential_id = excluded.credential_id, allow_merge = excluded.allow_merge, updated_at = now()`;
}

async function remoteOf(repositoryId: string): Promise<Remote> {
  const sql = await getSql();
  const [r] = await sql`select * from repository_remotes where repository_id = ${repositoryId}`;
  if (!r) throw new WorkspaceError("conflict", "Nobody has set where this repository is published.");
  const fields = r.credential_id ? await openCredential(String(r.credential_id)) : null;
  const token = Object.values(fields ?? {})[0]?.trim();
  if (!token) throw new WorkspaceError("conflict", "The credential for publishing this repository is gone. Set another.");
  return { remote: String(r.remote), baseBranch: String(r.base_branch), token, allowMerge: Boolean(r.allow_merge) };
}

/* --- what was published ----------------------------------------------------- */

export async function loadPublication(patchId: string): Promise<Publication | null> {
  const sql = await getSql();
  const [r] = await sql`select * from publications where patch_id = ${patchId}`;
  if (!r) return null;
  const text = (v: unknown) => (v == null ? null : String(v));
  const number = r.pr_number == null ? null : Number(r.pr_number);
  return { patchId, remote: String(r.remote), baseBranch: String(r.base_branch), branch: String(r.branch), commit: String(r.commit_id), state: r.state as Publication["state"], number, url: number ? `${WEB}/${r.remote}/pull/${number}` : null, mergeCommit: text(r.merge_commit), problem: text(r.problem) };
}

/** The approved patch, its commit and GitHub. What was approved is checked
 *  each time, because an approval can be withdrawn by newer work. */
async function prepared(patchId: string) {
  const patch = (await loadPatch(patchId))!;
  if (patch.status !== "APPROVED") throw new WorkspaceError("conflict", `The patch is ${patch.status}. Only an approved patch is published.`);
  const delivery = await loadDelivery(patchId);
  if (delivery?.state !== "DONE" || !delivery.commit) throw new WorkspaceError("conflict", "Make the branch first.");
  const remote = await remoteOf(patch.repositoryId);
  const published = await loadPublication(patchId);
  if (published) Object.assign(remote, { remote: published.remote, baseBranch: published.baseBranch });
  return { patch, delivery, commit: delivery.commit, remote, github: new GitHub(remote), published };
}

async function noting<T>(patchId: string, work: () => Promise<T>): Promise<T> {
  const sql = await getSql();
  try {
    const result = await work();
    await sql`update publications set problem = null where patch_id = ${patchId} and problem is not null`;
    return result;
  } catch (error) {
    await sql`update publications set problem = ${(error as Error).message.slice(0, 1_000)}, updated_at = now() where patch_id = ${patchId}`;
    throw error;
  }
}

const person = (line: string) => {
  const [, name, email, seconds] = /^(.*) <(.*)> (\d+) \+0000$/.exec(line) ?? [];
  return { name, email, date: new Date(Number(seconds) * 1000).toISOString().replace(".000Z", "Z") };
};

async function pushCommit(github: GitHub, remote: string, made: GitBranchReadOutput, branch: string): Promise<void> {
  const holds = async () => (await github.call("GET", `git/ref/heads/${ref(branch)}`)) as { status: number; data: any };
  const there = await holds();
  if (there.status === 200) {
    if (there.data.object?.sha === made.commit) return;
    throw new WorkspaceError("conflict", `${branch} exists at ${remote} and holds another commit.`);
  }
  if (there.status !== 404) throw new WorkspaceError("conflict", `GitHub refused to show ${branch} (${there.status}): ${said(there.data)}`);
  if ((await github.call("GET", `git/commits/${made.parent}`)).status !== 200)
    throw new WorkspaceError("conflict", `${remote} does not have the commit ${made.parent.slice(0, 12)} that this change was made on, or the credential may not read it. Push that commit first; the runtime publishes only the approved change.`);
  const tree = await github.must<any>("POST", "git/trees", { base_tree: made.parent, tree: made.files.map((f) => ({ path: f.path, type: "blob", ...(f.deleted ? { mode: "100644", sha: null } : { mode: f.mode, content: f.content }) })) });
  const at = made.raw.indexOf("\n\n");
  const header = (name: string) => made.raw.slice(0, at).split("\n").find((l) => l.startsWith(name))!.slice(name.length);
  const commit = await github.must<any>("POST", "git/commits", { message: made.raw.slice(at + 2), tree: tree.sha, parents: [made.parent], author: person(header("author ")), committer: person(header("committer ")) });
  // Nothing names the commit yet, so stopping here publishes nothing.
  if (commit.sha !== made.commit) throw new WorkspaceError("conflict", "GitHub built another commit than the approved one, so no branch was made. A changed file may not be UTF-8 text.");
  const created = await github.call<any>("POST", "git/refs", { ref: `refs/heads/${branch}`, sha: made.commit });
  if (created.status === 201) return;
  if (created.status === 422) {
    const now = await holds(); // someone asked at the same moment
    if (now.status === 200 && now.data.object?.sha === made.commit) return;
  }
  throw new WorkspaceError("conflict", `GitHub refused the branch (${created.status}): ${said(created.data)}`);
}

async function openPullRequest(github: GitHub, to: Remote, delivery: { branch: string; title: string; body: string }, commit: string): Promise<number> {
  const find = async () => {
    const found = await github.must<any[]>("GET", `pulls?state=all&head=${encodeURIComponent(`${to.remote.split("/")[0]}:${delivery.branch}`)}&per_page=10`);
    return found.find((p) => p.base?.ref === to.baseBranch && (p.head?.sha === commit || p.state === "open"))?.number as number | undefined;
  };
  const there = await find();
  if (there) return there;
  const made = await github.call<any>("POST", "pulls", { title: delivery.title, body: delivery.body, head: delivery.branch, base: to.baseBranch });
  if (made.status === 201) return Number(made.data.number);
  const now = made.status === 422 ? await find() : undefined;
  if (now) return now;
  throw new WorkspaceError("conflict", `The branch is published, but GitHub refused the pull request (${made.status}): ${said(made.data)}`);
}

/** Paths whose change makes the host run something as soon as it is pushed. */
const AUTOMATION = /^\.github\/(workflows|actions)\//i;

/** Publishes the commit on its own branch and opens the pull request. */
export async function publish(workspaces: WorkspaceManager, input: { patchId: string; companyId: string; actorId: string; automation?: boolean }): Promise<Publication> {
  const { patch, delivery, commit, remote, github, published } = await prepared(input.patchId);
  if (published && !["STARTED", "PUSHED"].includes(published.state)) return published;
  const automation = patch.files.filter((f) => AUTOMATION.test(f.path)).map((f) => f.path);
  if (automation.length && !input.automation) throw new WorkspaceError("conflict", `${automation.join(", ")} can run with the repository's secrets as soon as it is published. Confirm that separately.`);
  if (delivery.branch === remote.baseBranch) throw new WorkspaceError("conflict", "A change is never published on the branch it is meant for.");
  const sql = await getSql();
  await sql`insert into publications (patch_id, company_id, remote, base_branch, branch, commit_id, requested_by) values (${input.patchId}, ${input.companyId}, ${remote.remote}, ${remote.baseBranch}, ${delivery.branch}, ${commit}, ${input.actorId}) on conflict do nothing`;
  await noting(input.patchId, async () => {
    const made = await workspaces.branchCommit(patch.repositoryId, delivery.branch, commit);
    await pushCommit(github, remote.remote, made, delivery.branch);
    await sql`update publications set state = 'PUSHED', updated_at = now() where patch_id = ${input.patchId} and state = 'STARTED'`;
    const number = await openPullRequest(github, remote, delivery, commit);
    await sql`update publications set state = 'OPEN', pr_number = ${number}, updated_at = now() where patch_id = ${input.patchId} and state in ('STARTED', 'PUSHED')`;
  });
  return (await loadPublication(input.patchId))!;
}

/** Asks GitHub how the change stands, and records what has become of it. */
export async function publicationStatus(patchId: string): Promise<PublicationStatus> {
  const { remote, github, published, commit } = await prepared(patchId);
  if (!published?.number) throw new WorkspaceError("conflict", "There is no pull request yet.");
  const sql = await getSql();
  const [pull, runs, statuses, compared] = await Promise.all([
    github.must<any>("GET", `pulls/${published.number}`),
    github.must<any>("GET", `commits/${commit}/check-runs?per_page=100`),
    github.must<any>("GET", `commits/${commit}/status?per_page=100`),
    github.must<any>("GET", `compare/${ref(published.baseBranch)}...${commit}?per_page=1`),
  ]);
  const checks: PublicationStatus["checks"] = [
    ...(runs.check_runs ?? []).map((c: any) => ({ name: String(c.name), state: c.status !== "completed" ? "running" : ["success", "neutral", "skipped"].includes(c.conclusion) ? "passed" : "failed" })),
    ...(statuses.statuses ?? []).map((s: any) => ({ name: String(s.context), state: s.state === "success" ? "passed" : s.state === "pending" ? "running" : "failed" })),
  ];
  const blockers: string[] = [];
  const warnings: string[] = [];
  const names = (state: string) => checks.filter((c) => c.state === state).map((c) => c.name).join(", ");
  if (pull.head?.sha !== commit) blockers.push("The pull request no longer holds the approved commit.");
  if (pull.base?.ref !== published.baseBranch) blockers.push(`The pull request now aims at ${pull.base?.ref}.`);
  if (pull.draft) blockers.push("The pull request is a draft.");
  if (names("failed")) blockers.push(`Failed: ${names("failed")}.`);
  if (names("running")) blockers.push(`Still running: ${names("running")}.`);
  if ((runs.total_count ?? 0) > 100 || (statuses.total_count ?? 0) > 100) blockers.push("There are more checks than the runtime reads.");
  if (pull.mergeable === false) blockers.push("The change no longer fits its target.");
  else if (pull.mergeable == null) blockers.push("GitHub is still working out whether the change fits. Look again in a moment.");
  else if (pull.mergeable_state === "blocked") blockers.push("The rules of the protected branch are not met yet.");
  const behindBy = Number(compared.behind_by ?? 0);
  if (behindBy) warnings.push(`The target moved on by ${behindBy} ${behindBy === 1 ? "commit" : "commits"} since the change was checked.`);
  if (!checks.length) warnings.push("No check ran at GitHub.");
  const state = pull.merged ? "MERGED" : pull.state === "closed" ? "CLOSED" : "OPEN";
  // MERGING stays until GitHub shows its outcome, or someone asks again.
  await sql`update publications set state = ${state}, merge_commit = ${pull.merged ? String(pull.merge_commit_sha) : null}, updated_at = now() where patch_id = ${patchId} and state <> 'MERGED' and not (state = 'MERGING' and ${state} = 'OPEN')`;
  if (!remote.allowMerge) blockers.push("Merging from here is switched off for this repository.");
  return { publication: (await loadPublication(patchId))!, checks, behindBy, blockers: state === "OPEN" ? blockers : [], warnings: state === "OPEN" ? warnings : [] };
}

/** Merges what a person decided to merge, if it is still what was approved. */
export async function merge(input: { patchId: string; actorId: string; accept: string[] }): Promise<Publication> {
  const status = await publicationStatus(input.patchId);
  if (status.publication.state === "MERGED") return status.publication;
  if (status.publication.state === "CLOSED") throw new WorkspaceError("conflict", "The pull request is closed.");
  const open = [...status.blockers, ...status.warnings.filter((w) => !input.accept.includes(w))];
  if (open.length) throw new WorkspaceError("conflict", `Not merged. ${open.join(" ")}`);
  const { github, commit } = await prepared(input.patchId);
  const sql = await getSql();
  await sql`update publications set state = 'MERGING', merge_requested_by = ${input.actorId}, updated_at = now() where patch_id = ${input.patchId} and state in ('OPEN', 'MERGING')`;
  return noting(input.patchId, async () => {
    // `sha` makes GitHub refuse if the branch moved since the look above.
    const done = await github.call<any>("PUT", `pulls/${status.publication.number}/merge`, { sha: commit, merge_method: "merge" });
    if (done.status === 200 && done.data?.merged) await sql`update publications set state = 'MERGED', merge_commit = ${String(done.data.sha)}, updated_at = now() where patch_id = ${input.patchId}`;
    else {
      const pull = await github.must<any>("GET", `pulls/${status.publication.number}`);
      if (!pull.merged) {
        await sql`update publications set state = 'OPEN', updated_at = now() where patch_id = ${input.patchId} and state = 'MERGING'`;
        throw new WorkspaceError("conflict", `GitHub did not merge (${done.status}): ${said(done.data)}`);
      }
      await sql`update publications set state = 'MERGED', merge_commit = ${String(pull.merge_commit_sha)}, updated_at = now() where patch_id = ${input.patchId}`;
    }
    return (await loadPublication(input.patchId))!;
  });
}
