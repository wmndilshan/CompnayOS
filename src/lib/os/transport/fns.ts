import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { AUTHORITY_ACTIONS } from "../domain/runtime-types.ts";
import { authorityLevelOf, MEMBER_ROLES, roleCan } from "../domain/membership.ts";
import { checkServices } from "../application/developer-tools.ts";
import * as org from "../infrastructure/org-store.ts";
import { AccessError, callerMiddleware, companyScope, requireAccess, requireOrg, type Caller } from "./access.ts";

/* ---------------------------------------------------------------------------
 * Transport layer — createServerFn RPC. Every function resolves its caller from
 * the session (access.ts) and checks membership before it reads or writes. No
 * input names an actor: what a caller says about who they are is ignored.
 * ------------------------------------------------------------------------- */

const id = z.string().min(1).max(200);
const name = z.string().trim().min(1).max(200);
const slug = z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "Use lower-case letters, digits and dashes.");
const limit = z.number().int().min(1).max(500);
const reason = z.string().max(2000).optional();
const byId = z.object({ id });
const inCompany = z.object({ companyId: id.optional() }).default({});

const get = createServerFn({ method: "GET" }).middleware([callerMiddleware]);
const post = createServerFn({ method: "POST" }).middleware([callerMiddleware]);

/** Instance-wide rows belong to no company, so only a person who owns every
 *  organization here may see them. */
async function ownsInstance(caller: Caller): Promise<boolean> {
  const { ownsWholeInstance } = await import("../infrastructure/identity-store.ts");
  return ownsWholeInstance(caller.memberships);
}

/* --- Session, setup, members ------------------------------------------- */

export const getMe = get.handler(async ({ context }) => {
  const { needsSetup } = await import("../infrastructure/identity-store.ts");
  return {
    userId: context.caller.userId,
    memberships: [...context.caller.memberships].map(([organizationId, role]) => ({ organizationId, role })),
    needsSetup: context.caller.memberships.size === 0 && (await needsSetup()),
  };
});

/** Creates an organization owned by the caller. The first one on an
 *  installation needs the setup code; later ones need an existing owner. */
export const postOrganization = post
  .validator(z.object({ name, slug, setupCode: z.string().max(200).optional() }))
  .handler(async ({ data, context }) => {
    const identity = await import("../infrastructure/identity-store.ts");
    const isOwner = [...context.caller.memberships.values()].includes("owner");
    if (!isOwner) {
      if (!(await identity.needsSetup()) || !data.setupCode || !identity.setupCodeMatches(data.setupCode)) throw new AccessError(403);
      await identity.claimOwnerlessOrganizations(context.caller.userId);
    }
    const created = await org.createOrganization(data);
    await identity.addMember(created.id, context.caller.userId, "owner");
    return created;
  });

export const getMembers = get
  .validator(z.object({ organizationId: id }))
  .handler(async ({ data, context }) => {
    const { listMembers } = await import("../infrastructure/identity-store.ts");
    return listMembers(requireOrg(context.caller, data.organizationId, "manage"));
  });

export const postInvite = post
  .validator(z.object({ organizationId: id, role: z.enum(MEMBER_ROLES) }))
  .handler(async ({ data, context }) => {
    const { createInvite } = await import("../infrastructure/identity-store.ts");
    return createInvite(requireOrg(context.caller, data.organizationId, "govern"), data.role, context.caller.userId);
  });

export const postAcceptInvite = post
  .validator(z.object({ code: z.string().min(16).max(200) }))
  .handler(async ({ data, context }) => {
    const { acceptInvite } = await import("../infrastructure/identity-store.ts");
    const joined = await acceptInvite(data.code, context.caller.userId);
    if (!joined) throw new AccessError(403);
    return joined;
  });

export const postMemberRole = post
  .validator(z.object({ organizationId: id, userId: id, role: z.enum(MEMBER_ROLES).nullable() }))
  .handler(async ({ data, context }) => {
    const { setMemberRole } = await import("../infrastructure/identity-store.ts");
    return { ok: await setMemberRole(requireOrg(context.caller, data.organizationId, "govern"), data.userId, data.role, context.caller.userId) };
  });

/* --- Organizations and companies --------------------------------------- */

export const getOrganizations = get.handler(async ({ context }) => org.listOrganizations([...context.caller.memberships.keys()]));

export const getCompanies = get.handler(async ({ context }) => org.listCompanies(await companyScope(context.caller, undefined)));

export const getCompany = get.validator(byId).handler(async ({ data, context }) => org.loadCompany((await requireAccess(context.caller, "company", data.id, "read")).companyId));

export const postCompany = post
  .validator(z.object({ organizationId: id, name, slug, mission: z.string().max(4000).optional() }))
  .handler(async ({ data, context }) => {
    requireOrg(context.caller, data.organizationId, "manage");
    return org.createCompany({ ...data, actor: context.caller.userId });
  });

/* --- Departments, teams, agents, people -------------------------------- */

export const getDepartments = get.validator(inCompany).handler(async ({ data, context }) => org.listDepartments(await companyScope(context.caller, data.companyId)));

export const postDepartment = post
  .validator(z.object({ companyId: id, name }))
  .handler(async ({ data, context }) => {
    const { actorId } = await requireAccess(context.caller, "company", data.companyId, "manage");
    return org.createDepartment({ ...data, actor: actorId });
  });

export const getTeams = get.validator(inCompany).handler(async ({ data, context }) => org.listTeams(await companyScope(context.caller, data.companyId)));

export const postTeam = post
  .validator(z.object({ companyId: id, departmentId: id, name }))
  .handler(async ({ data, context }) => {
    const { actorId } = await requireAccess(context.caller, "company", data.companyId, "manage");
    if (!(await org.listDepartments([data.companyId])).some((d) => d.id === data.departmentId)) throw new AccessError(404);
    return org.createTeam({ ...data, actor: actorId });
  });

export const getAgents = get.validator(inCompany).handler(async ({ data, context }) => org.listAgents(await companyScope(context.caller, data.companyId)));

export const getAgent = get.validator(byId).handler(async ({ data, context }) => {
  await requireAccess(context.caller, "agent", data.id, "read");
  return org.loadAgent(data.id);
});

export const postAgent = post
  .validator(
    z.object({
      companyId: id,
      teamId: id.nullish(),
      managerId: id.nullish(),
      name,
      role: name,
      description: z.string().max(4000).optional(),
      authorityLevel: z.number().int().min(0).max(40).nullish(),
    }),
  )
  .handler(async ({ data, context }) => {
    const { actorId, role } = await requireAccess(context.caller, "company", data.companyId, "manage");
    // Nobody makes an agent that outranks them, and links stay inside the company.
    if ((data.authorityLevel ?? 0) > authorityLevelOf(role)) throw new AccessError(403);
    if (data.teamId && !(await org.listTeams([data.companyId])).some((t) => t.id === data.teamId)) throw new AccessError(404);
    if (data.managerId && !(await org.listAgents([data.companyId])).some((a) => a.id === data.managerId)) throw new AccessError(404);
    return org.createAgent({ ...data, actor: actorId });
  });

export const getActors = get.validator(inCompany).handler(async ({ data, context }) => org.listActors(await companyScope(context.caller, data.companyId)));

/** A named person without an account: can be referred to, but holds no authority. */
export const postHumanActor = post
  .validator(z.object({ companyId: id, name }))
  .handler(async ({ data, context }) => {
    const { actorId } = await requireAccess(context.caller, "company", data.companyId, "manage");
    return org.createHumanActor({ ...data, actor: actorId });
  });

/* --- Audit --------------------------------------------------------------- */

export const getAuditLog = get
  .validator(z.object({ limit: limit.optional() }).default({}))
  .handler(async ({ data, context }) => org.loadAuditEvents(await companyScope(context.caller, undefined), await ownsInstance(context.caller), data.limit));

/* --- AgentRun (formal runtime) ------------------------------------------- */

export const getAgentRuns = get
  .validator(z.object({ agentId: id.optional(), limit: limit.optional() }).default({}))
  .handler(async ({ data, context }) => {
    const { loadAgentRunsForAgent, loadAgentRun } = await import("../application/composition-root.ts");
    if (data.agentId) {
      await requireAccess(context.caller, "agent", data.agentId, "read");
      return loadAgentRunsForAgent(data.agentId, data.limit ?? 25);
    }
    const { getSql } = await import("@/lib/db");
    const sql = await getSql();
    const rows = await sql`select r.id from agent_runs r join agents a on a.id = r.agent_id
      where a.company_id = any(${await companyScope(context.caller, undefined)}) order by r.created_at desc limit ${data.limit ?? 50}`;
    const runs = await Promise.all(rows.map((r) => loadAgentRun(String(r.id))));
    return runs.filter((r): r is NonNullable<typeof r> => r !== null);
  });

export const getAgentRun = get.validator(byId).handler(async ({ data, context }) => {
  await requireAccess(context.caller, "run", data.id, "read");
  const { loadAgentRun, loadAgentRunEvents, loadToolExecutionsForRun, loadControlRequestsForRun, getAgentHealth } = await import("../application/composition-root.ts");
  const [run, events, toolExecutionsRaw, controlRequests, health] = await Promise.all([
    loadAgentRun(data.id),
    loadAgentRunEvents(data.id),
    loadToolExecutionsForRun(data.id),
    loadControlRequestsForRun(data.id),
    getAgentHealth(data.id),
  ]);
  // ToolExecutionResult.output/evidence are `unknown` by design (adapter-
  // defined shape) — stringify for the serializable server-fn boundary,
  // the UI can JSON.parse if it needs structure.
  const toolExecutions = toolExecutionsRaw.map((t) => ({
    ...t,
    result: t.result ? { ...t.result, output: t.result.output === undefined ? undefined : JSON.stringify(t.result.output), evidence: t.result.evidence === undefined ? undefined : JSON.stringify(t.result.evidence) } : null,
  }));
  return { run, events, toolExecutions, controlRequests, health };
});

const text = (max: number) => z.string().trim().min(1).max(max);
const limits = z
  .object({
    modelCalls: z.number().int().min(1).max(5_000),
    toolCalls: z.number().int().min(1).max(20_000),
    tokens: z.number().int().min(1_000).max(200_000_000),
    costMicroUsd: z.number().int().min(1).max(100_000_000),
    activeMinutes: z.number().min(0.1).max(2_880),
  })
  .partial()
  .strict();

/** Gives an agent an objective. It starts within a second. */
export const postStartAgentRun = post
  .validator(z.object({ agentId: id, objective: text(20_000), acceptance: z.string().max(8_000).optional(), repositoryId: id.optional(), limits: limits.optional(), missionLimits: limits.optional(), strategy: z.enum(["auto", "solo", "team"]).optional(), priority: z.number().int().min(0).max(2).optional() }))
  .handler(async ({ data, context }) => {
    const { actorId, companyId } = await requireAccess(context.caller, "agent", data.agentId, "operate");
    if (data.repositoryId && (await requireAccess(context.caller, "repository", data.repositoryId, "operate")).companyId !== companyId) throw new AccessError(404);
    const { authorityGate } = await import("../application/composition-root.ts");
    if ((await authorityGate.authorizeAssignment({ assignerId: actorId, agentId: data.agentId })).decision !== "ALLOW") throw new AccessError(403);
    const { startWork } = await import("../application/agent-driver.ts");
    const { DEFAULT_MISSION_LIMITS } = await import("../application/agent-session.ts");
    return startWork({ ...data, companyId, startedBy: actorId, missionLimits: { ...DEFAULT_MISSION_LIMITS, ...data.missionLimits } });
  });

/** Pausing, cancelling and taking over reach the whole mission: whoever stops
 *  a coordinator does not expect its team to go on. */
async function control(caller: Caller, runId: string, type: "PAUSE" | "CANCEL" | "TAKEOVER", why: string | undefined) {
  const { actorId } = await requireAccess(caller, "run", runId, "operate");
  const { checkpointProcessor } = await import("../application/composition-root.ts");
  const { missionRuns } = await import("../application/agent-driver.ts");
  const first = await checkpointProcessor.requestControl(runId, type, actorId, why);
  if (first.status !== "REJECTED" && type !== "CANCEL") {
    for (const run of await missionRuns(runId)) if (run.id !== runId && !["COMPLETED", "FAILED", "CANCELLED"].includes(run.state)) await checkpointProcessor.requestControl(run.id, "PAUSE", actorId, why);
  }
  return first;
}
const controlInput = z.object({ runId: id, reason });
export const postCancelAgentRun = post.validator(controlInput).handler(({ data, context }) => control(context.caller, data.runId, "CANCEL", data.reason));
export const postPauseAgentRun = post.validator(controlInput).handler(({ data, context }) => control(context.caller, data.runId, "PAUSE", data.reason));
export const postTakeOverAgentRun = post.validator(controlInput).handler(({ data, context }) => control(context.caller, data.runId, "TAKEOVER", data.reason));

/** Lets a paused or blocked run go on, with a word to the agent and, if it ran
 *  out of budget, with more of it. */
export const postResumeAgentRun = post
  .validator(z.object({ runId: id, message: z.string().trim().max(8_000).optional(), limits: limits.optional(), missionLimits: limits.optional() }))
  .handler(async ({ data, context }) => {
    const { actorId } = await requireAccess(context.caller, "run", data.runId, "operate");
    const { agentRuntime, authorityGate, loadAgentRun, mailbox, workbench, workspaceManager } = await import("../application/composition-root.ts");
    const { agentDriver, missionRuns } = await import("../application/agent-driver.ts");
    const { sqlAgentSessionStore: sessions } = await import("../infrastructure/agent-session-store.ts");
    const { getSql } = await import("@/lib/db");
    const sql = await getSql();
    const target = await loadAgentRun(data.runId);
    if ((await authorityGate.authorizeControl({ requestedBy: actorId, targetAgentId: target!.agentId, action: "AGENT_PAUSE" })).decision !== "ALLOW") throw new AccessError(403);
    const resume = async (runId: string) => {
      let resumed = false;
      const free = await agentDriver().withLease(runId, async () => {
        const run = await loadAgentRun(runId);
        const session = await sessions.load(runId);
        if (!run || !session || !(run.state === "PAUSED" || (run.state === "BLOCKED" && run.blockedReason !== "SKILL_CONFLICT"))) return;
        const changed = await workbench.handBack(runId, actorId);
        if (changed.length) {
          // New content makes the reviews of the old one void, also before the agent hands in.
          await workspaceManager.capture(runId);
          await mailbox.send({ senderId: actorId, recipientId: run.agentId, agentRunId: runId, type: "MESSAGE", priority: "HIGH", content: `While you were stopped, a person worked in your worktree and changed:\n${changed.slice(0, 100).map((c) => `- ${c.path} (${c.change})`).join("\n")}${changed.length > 100 ? `\nand ${changed.length - 100} more; see git_status` : ""}\nRead these files again before you build on them. The changes are meant: keep them unless they contradict your objective, and then say so instead of undoing them.` });
        }
        // A pause that was asked for and not applied yet is overtaken by this.
        await sql`update runtime_control_requests set status = 'SUPERSEDED', applied_at = now() where run_id = ${runId} and status = 'PENDING' and type <> 'CANCEL'`;
        await sessions.save(runId, { rejectedCompletions: 0, limits: { ...session.limits, ...data.limits } });
        if (data.missionLimits) await sessions.save(session.missionRunId, { missionLimits: { ...(await sessions.load(session.missionRunId))!.missionLimits, ...data.missionLimits } });
        if (runId === data.runId && data.message) await mailbox.send({ senderId: actorId, recipientId: run.agentId, agentRunId: runId, type: "MESSAGE", priority: "HIGH", content: data.message });
        await agentRuntime.advanceAgentRun(run, { to: "EXECUTING", reason: "Resumed by a person", actor: actorId, step: "READING", patch: { metadata: { ...run.metadata, controlMode: "agent" } } });
        resumed = true;
      });
      return free && resumed;
    };
    const resumed = await resume(data.runId);
    if (resumed)
      for (const run of await missionRuns(data.runId)) {
        if (run.id === data.runId) continue;
        // A pause that has not taken effect yet would stop it after this.
        await sql`update runtime_control_requests set status = 'SUPERSEDED', applied_at = now() where run_id = ${run.id} and status = 'PENDING' and type <> 'CANCEL'`;
        if ((await loadAgentRun(run.id))?.state === "PAUSED") await resume(run.id);
      }
    return { resumed, state: (await loadAgentRun(data.runId))?.state ?? null };
  });

export const postRunMessage = post
  .validator(z.object({ runId: id, content: text(8_000) }))
  .handler(async ({ data, context }) => {
    const { actorId } = await requireAccess(context.caller, "run", data.runId, "operate");
    const { loadAgentRun, mailbox } = await import("../application/composition-root.ts");
    const run = await loadAgentRun(data.runId);
    return mailbox.send({ senderId: actorId, recipientId: run!.agentId, agentRunId: data.runId, type: "MESSAGE", priority: "HIGH", content: data.content });
  });

/** Everything a person needs to follow a run: what it wants, does, wrote and
 *  used. Null for runs without an objective. */
export const getRunWork = get.validator(byId).handler(async ({ data, context }) => {
  await requireAccess(context.caller, "run", data.id, "read");
  const { sqlAgentSessionStore: sessions } = await import("../infrastructure/agent-session-store.ts");
  const session = await sessions.load(data.id);
  if (!session) return null;
  const { agentDriver } = await import("../application/agent-driver.ts");
  const { tasksBelow } = await import("../infrastructure/mission-store.ts");
  const { loadPatch, loadReviews } = await import("../infrastructure/workspace-manager.ts");
  const { getSql } = await import("@/lib/db");
  const sql = await getSql();
  const [conversation, usage, missionUsage, missionSession, tasks, patches, models, mail] = await Promise.all([
    sessions.messages(data.id),
    sessions.usage(data.id),
    sessions.missionUsage(session.missionRunId),
    sessions.load(session.missionRunId),
    tasksBelow(data.id),
    sql`select id from patch_artifacts where agent_run_id = ${data.id} order by created_at desc limit 20`,
    sql`select model, outcome, count(*) as calls, sum(cost_micro_usd) as cost from model_calls where run_id = ${data.id} group by model, outcome order by model, outcome`,
    sql`select m.id, m.sender_id, coalesce(g.name, a.name) as sender, m.type, m.content, m.created_at from runtime_messages m
      left join agents g on g.id = m.sender_id left join actors a on a.id = m.sender_id
      where m.id like ${`rmsg_texec_${data.id.replace(/^arun_/, "").replace(/[_%]/g, (c) => `\\${c}`)}\\_%`} order by m.created_at`,
  ]);
  const agents = new Map((await org.listAgents([session.companyId])).map((a) => [a.id, a.name]));
  return {
    session: { ...session, missionLimits: missionSession?.missionLimits ?? session.missionLimits },
    live: agentDriver().live(data.id),
    conversation: conversation.slice(-200),
    usage,
    missionUsage,
    models: models.map((m) => ({ model: String(m.model), outcome: String(m.outcome), calls: Number(m.calls), costMicroUsd: Number(m.cost) })),
    tasks: tasks.map((t) => ({ ...t, agent: agents.get(t.agentId) ?? t.agentId })),
    patches: await Promise.all(patches.map(async (p) => ({ ...(await loadPatch(String(p.id)))!, reviews: await loadReviews(String(p.id)) }))),
    sent: mail.map((m) => ({ id: String(m.id), type: String(m.type), content: String(m.content) })),
  };
});

export const getPatch = get.validator(byId).handler(async ({ data, context }) => {
  await requireAccess(context.caller, "patch", data.id, "read");
  const { loadDelivery, loadPatch, loadPatchBody, loadReviews } = await import("../infrastructure/workspace-manager.ts");
  const { loadPublication } = await import("../infrastructure/publisher.ts");
  const patch = (await loadPatch(data.id))!;
  return { patch, body: await loadPatchBody(patch.patchSha256), reviews: await loadReviews(data.id), delivery: await loadDelivery(data.id), publication: await loadPublication(data.id) };
});

/** Puts an approved patch on a new local branch. Separate from the approval, and
 *  it publishes and merges nothing: those are decisions of their own below. */
export const postDeliverPatch = post.validator(z.object({ patchId: id, sha256: z.string().length(64) })).handler(async ({ data, context }) => {
  const { actorId, companyId } = await requireAccess(context.caller, "patch", data.patchId, "manage");
  const { loadPatch } = await import("../infrastructure/workspace-manager.ts");
  const { workspaceManager } = await import("../application/composition-root.ts");
  if ((await loadPatch(data.patchId))!.patchSha256 !== data.sha256) throw new Error("This is not the patch you looked at. Load it again.");
  const delivery = await workspaceManager.deliver(data.patchId, companyId, actorId);
  await org.audit(companyId, actorId, "patch.delivered", "patch", data.patchId, `Patch ${data.patchId} (sha256 ${data.sha256.slice(0, 12)}) is commit ${delivery.commit?.slice(0, 12)} on ${delivery.branch}.`);
  return delivery;
});

/** Publishes the commit and opens a pull request. No tool of an agent leads
 *  here. The intent is on record before anything leaves. */
export const postPublishPatch = post.validator(z.object({ patchId: id, commit: z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/), automation: z.boolean().optional() })).handler(async ({ data, context }) => {
  const { actorId, companyId } = await requireAccess(context.caller, "patch", data.patchId, "manage");
  const { loadDelivery } = await import("../infrastructure/workspace-manager.ts");
  const { publish } = await import("../infrastructure/publisher.ts");
  const { workspaceManager } = await import("../application/composition-root.ts");
  if ((await loadDelivery(data.patchId))?.commit !== data.commit) throw new Error("This is not the commit you looked at. Load it again.");
  await org.audit(companyId, actorId, "patch.publish_requested", "patch", data.patchId, `Publishing commit ${data.commit.slice(0, 12)}${data.automation ? ", with its changes to workflows" : ""}.`);
  const published = await publish(workspaceManager, { patchId: data.patchId, companyId, actorId, automation: data.automation });
  await org.audit(companyId, actorId, "patch.published", "patch", data.patchId, `Commit ${published.commit.slice(0, 12)} is ${published.url} on ${published.branch}.`);
  return published;
});

export const getPublicationStatus = get.validator(byId).handler(async ({ data, context }) => {
  await requireAccess(context.caller, "patch", data.id, "read");
  return (await import("../infrastructure/publisher.ts")).publicationStatus(data.id);
});

/** `accept` repeats the warnings the person saw. A new one stops the merge. */
export const postMergePatch = post.validator(z.object({ patchId: id, accept: z.array(z.string().max(500)).max(10) })).handler(async ({ data, context }) => {
  const { actorId, companyId } = await requireAccess(context.caller, "patch", data.patchId, "manage");
  await org.audit(companyId, actorId, "patch.merge_requested", "patch", data.patchId, `Merge asked for${data.accept.length ? ` in spite of: ${data.accept.join(" ")}` : ""}.`);
  const merged = await (await import("../infrastructure/publisher.ts")).merge({ ...data, actorId });
  await org.audit(companyId, actorId, "patch.merged", "patch", data.patchId, `${merged.url} is merged as ${merged.mergeCommit?.slice(0, 12)}.`);
  return merged;
});

/** A person's decision about exactly the bytes they looked at. It publishes
 *  nothing: an approved patch is an artifact that a person can apply. */
export const postPatchDecision = post
  .validator(z.object({ patchId: id, sha256: z.string().length(64), approve: z.boolean(), findings: z.string().trim().max(12_000).optional() }))
  .handler(async ({ data, context }) => {
    const { actorId, companyId } = await requireAccess(context.caller, "patch", data.patchId, "manage");
    const { loadPatch, setPatchStatus } = await import("../infrastructure/workspace-manager.ts");
    const { addReview } = await import("../infrastructure/mission-store.ts");
    const { newId } = await import("../domain/ids.ts");
    const patch = (await loadPatch(data.patchId))!;
    if (patch.patchSha256 !== data.sha256) throw new Error("This is not the patch you looked at. Load it again.");
    await setPatchStatus(patch.id, "UNDER_REVIEW");
    if (!(await setPatchStatus(patch.id, data.approve ? "APPROVED" : "REJECTED"))) throw new Error(`The patch is ${(await loadPatch(patch.id))!.status} and cannot be decided any more.`);
    const verdict = data.approve ? "APPROVED" : "REJECTED";
    await addReview({ id: newId("rev"), patchId: patch.id, sha256: patch.patchSha256, reviewerActorId: actorId, reviewerRunId: null, verdict, findings: data.findings || "No remarks." });
    await org.audit(companyId, actorId, `patch.${verdict.toLowerCase()}`, "patch", patch.id, `${verdict} patch ${patch.id} (sha256 ${patch.patchSha256.slice(0, 12)}).`);
    return { status: verdict };
  });

export const getKnowledge = get.validator(byId).handler(async ({ data, context }) => {
  await requireAccess(context.caller, "repository", data.id, "read");
  return (await import("../infrastructure/knowledge-store.ts")).loadKnowledge(data.id);
});

/** Only a person turns what an agent proposed into something later runs are told. */
export const postKnowledgeDecision = post.validator(z.object({ id, from: z.enum(["PROPOSED", "CONFIRMED"]), to: z.enum(["CONFIRMED", "RETIRED"]) })).handler(async ({ data, context }) => {
  const { actorId, companyId } = await requireAccess(context.caller, "knowledge", data.id, "manage");
  const done = await (await import("../infrastructure/knowledge-store.ts")).decideKnowledge(data.id, data.from, data.to, actorId);
  if (done) await org.audit(companyId, actorId, `knowledge.${data.to.toLowerCase()}`, "knowledge", data.id, `${data.to} ${data.id}.`);
  return { ok: done };
});

/** An unavailable agent gets no work, and its mission tasks go to a colleague. */
export const postAgentAvailability = post
  .validator(z.object({ agentId: id, available: z.boolean() }))
  .handler(async ({ data, context }) => {
    const { actorId, companyId } = await requireAccess(context.caller, "agent", data.agentId, "manage");
    const { getSql } = await import("@/lib/db");
    const sql = await getSql();
    await sql`update agents set status = ${data.available ? "idle" : "unavailable"}, updated_at = now() where id = ${data.agentId}`;
    await org.audit(companyId, actorId, "agent.availability", "agent", data.agentId, data.available ? "Available again." : "Marked unavailable.");
    return { ok: true };
  });

/* --- Repositories --------------------------------------------------------- */

export const getRepositories = get.validator(inCompany).handler(async ({ data, context }) => {
  const { getSql } = await import("@/lib/db");
  const { listRepositoryToolCommands } = await import("../infrastructure/developer-tool-store.ts");
  const sql = await getSql();
  const rows = await sql`select r.id, r.name, r.runtime_workspace_id, r.agent_terminals, r.installs, r.install_scripts, p.company_id, m.remote, m.base_branch, m.allow_merge from repositories r join projects p on p.id = r.project_id left join repository_remotes m on m.repository_id = r.id where p.company_id = any(${await companyScope(context.caller, data.companyId)}) order by r.name`;
  return Promise.all(
    rows.map(async (r) => ({
      id: String(r.id),
      companyId: String(r.company_id),
      name: String(r.name),
      workspaceId: r.runtime_workspace_id == null ? null : String(r.runtime_workspace_id),
      publishing: r.remote == null ? null : { remote: String(r.remote), baseBranch: String(r.base_branch), allowMerge: Boolean(r.allow_merge) },
      rules: { agentTerminals: Boolean(r.agent_terminals), installs: Boolean(r.installs), installScripts: Boolean(r.install_scripts) },
      commands: (await listRepositoryToolCommands(String(r.id))).map((c) => ({ toolId: c.toolId, command: [c.program, ...c.args].join(" "), services: [...(c.services ?? [])], enabled: c.enabled !== false })),
    })),
  );
});

/** Links a repository to a directory that the worker's operator registered.
 *  Worker directories belong to the installation, not to a company, so only a
 *  person who owns all of it may hand one out. */
export const postRepository = post
  .validator(z.object({ companyId: id, name, workspaceId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) }))
  .handler(async ({ data, context }) => {
    const { actorId } = await requireAccess(context.caller, "company", data.companyId, "govern");
    if (!(await ownsInstance(context.caller))) throw new AccessError(403);
    const { getSql } = await import("@/lib/db");
    const { newId } = await import("../domain/ids.ts");
    const sql = await getSql();
    const projectId = newId("proj");
    const repositoryId = newId("repo");
    await sql`insert into projects (id, company_id, name, slug) values (${projectId}, ${data.companyId}, ${data.name}, ${repositoryId.toLowerCase().replace(/_/g, "-")})`;
    await sql`insert into repositories (id, project_id, name, runtime_workspace_id) values (${repositoryId}, ${projectId}, ${data.name}, ${data.workspaceId})`;
    await org.audit(data.companyId, actorId, "repository.linked", "repository", repositoryId, `Repository "${data.name}" linked to workspace ${data.workspaceId}.`);
    return { id: repositoryId };
  });

/** Where approved work is published. Who may set it decides where code goes. */
export const postRepositoryRemote = post
  .validator(z.object({ repositoryId: id, remote: z.string().regex(/^[A-Za-z0-9-]{1,39}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/), baseBranch: z.string().regex(/^(?!companyos\/)(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/), credentialId: id, allowMerge: z.boolean() }))
  .handler(async ({ data, context }) => {
    const { actorId, companyId } = await requireAccess(context.caller, "repository", data.repositoryId, "govern");
    await (await import("../infrastructure/publisher.ts")).setRemote({ ...data, companyId });
    await org.audit(companyId, actorId, "repository.remote_set", "repository", data.repositoryId, `Approved work goes to ${data.remote}, branch ${data.baseBranch}. Merging from here: ${data.allowMerge ? "on" : "off"}.`);
    return { ok: true };
  });

/** What `lint.run`, `test.run` and `build.run` start in this repository. No
 *  agent can change it. */
export const postRepositoryCommand = post
  .validator(z.object({ repositoryId: id, toolId: z.enum(["lint.run", "test.run", "build.run"]), program: z.string().min(1).max(500), args: z.array(z.string().max(2_000)).max(100), selectors: z.record(z.string().max(100), z.array(z.string().max(2_000)).max(50)).optional(), services: checkServices.optional(), enabled: z.boolean().optional() }))
  .handler(async ({ data, context }) => {
    const { actorId, companyId } = await requireAccess(context.caller, "repository", data.repositoryId, "govern");
    const { setRepositoryToolCommand } = await import("../infrastructure/developer-tool-store.ts");
    await setRepositoryToolCommand(data);
    await org.audit(companyId, actorId, "repository.command_set", "repository", data.repositoryId, `${data.toolId}: ${[data.program, ...data.args].join(" ").slice(0, 300)}`);
    return { ok: true };
  });

/** What agents and people may do in this repository beyond its checks. */
export const postRepositoryRules = post
  .validator(z.object({ repositoryId: id, agentTerminals: z.boolean(), installs: z.boolean(), installScripts: z.boolean() }))
  .handler(async ({ data, context }) => {
    const { actorId, companyId } = await requireAccess(context.caller, "repository", data.repositoryId, "govern");
    const { getSql } = await import("@/lib/db");
    await (await getSql())`update repositories set agent_terminals = ${data.agentTerminals}, installs = ${data.installs}, install_scripts = ${data.installs && data.installScripts} where id = ${data.repositoryId}`;
    await org.audit(companyId, actorId, "repository.rules_set", "repository", data.repositoryId, `Terminals for agents: ${data.agentTerminals ? "on" : "off"}. Installing packages: ${data.installs ? "on" : "off"}. Their install scripts: ${data.installs && data.installScripts ? "on" : "off"}.`);
    return { ok: true };
  });

/* --- Studio: a run's worktree, for people -------------------------------- */

const PARKED = ["PAUSED", "BLOCKED"];
const filePath = z.string().min(1).max(1_000);
const size = { cols: z.number().int().min(2).max(500), rows: z.number().int().min(2).max(300) };

/** Lets a person work in the worktree of a stopped run. Only who holds the run's
 *  lease may, so that neither its agent nor another person is at it. */
async function byHand<T>(caller: Caller, runId: string, work: (actorId: string) => Promise<T>): Promise<T> {
  const { actorId } = await requireAccess(caller, "run", runId, "operate");
  const { loadAgentRun, workbench } = await import("../application/composition-root.ts");
  const { agentDriver } = await import("../application/agent-driver.ts");
  let done: { value: T } | undefined;
  for (const until = Date.now() + 5_000; ; await new Promise((r) => setTimeout(r, 100))) {
    await agentDriver().withLease(runId, async () => {
      if (!PARKED.includes((await loadAgentRun(runId))!.state)) return;
      await workbench.begin(runId, actorId);
      done = { value: await work(actorId) };
    });
    if (done) break;
    const { state } = (await loadAgentRun(runId))!;
    if (!PARKED.includes(state)) throw new Error(`The run is ${state}. Take it over before you change its files.`);
    if (Date.now() > until) throw new Error("Somebody else is at work here at this moment. Try again.");
  }
  return done.value;
}

export const getStudio = get.validator(byId).handler(async ({ data, context }) => {
  const { role, companyId, actorId } = await requireAccess(context.caller, "run", data.id, "read");
  const { loadAgentRun, workbench, executionRuntime } = await import("../application/composition-root.ts");
  const { SqlCodingWorkspaceStore, listRepositoryToolCommands } = await import("../infrastructure/developer-tool-store.ts");
  const run = (await loadAgentRun(data.id))!;
  const workspace = await new SqlCodingWorkspaceStore().loadWorkspaceForRun(data.id);
  const there = workspace ? ["READY", "ACTIVE", "REVIEWING"].includes(workspace.state) : false;
  const names = new Map((await org.listActors([companyId])).map((a) => [a.id, a.name]));
  const status = there
    ? await executionRuntime.execute({ executionId: `bench_${crypto.randomUUID()}`, kind: "git.status", workspaceId: "companyos-worktrees", payload: { worktreeId: workspace!.id }, timeoutMs: 30_000 })
    : null;
  const output = status?.output as unknown as import("../ports/execution-runtime.ts").GitStatusOutput | undefined;
  return {
    state: run.state,
    agentId: run.agentId,
    workspace: workspace ? { id: workspace.id, state: workspace.state, baseCommit: workspace.baseCommit, there } : null,
    // Why the files cannot be shown, when they should be there.
    problem: there && !output ? (status?.error?.message ?? "The worker does not answer.") : null,
    editable: there && PARKED.includes(run.state) && roleCan(role, "operate"),
    changed: (output?.files ?? []).map((f) => ({ path: f.path, state: (f.unstaged ?? f.staged)! })),
    checks: workspace ? (await listRepositoryToolCommands(workspace.repositoryId)).filter((c) => c.enabled).map((c) => ({ toolId: c.toolId, selectors: Object.keys(c.selectors ?? {}), services: (c.services ?? []).map((s) => (typeof s === "string" ? s : s.name)) })) : [],
    rules: workspace ? await workbench.rules(workspace.repositoryId) : null,
    terminals: (await workbench.terminals(data.id)).map((t) => ({ ...t, by: names.get(t.openedBy) ?? t.openedBy, mine: t.openedBy === actorId })),
    interventions: (await workbench.interventions(data.id)).map((i) => ({ ...i, by: names.get(i.actorId) ?? i.actorId })),
  };
});

/** Questions about the code as it is in this run's worktree now. */
export const getStudioAnswer = get
  .validator(
    z.object({
      id,
      ask: z.union([
        z.object({ op: z.literal("files") }).strict(),
        z.object({ op: z.literal("read"), path: filePath, whole: z.literal(true) }).strict(),
        z.object({ op: z.literal("search"), text: z.string().min(3).max(500), limit: z.number().int().min(1).max(200).optional() }).strict(),
        z.object({ op: z.literal("symbols"), name: z.string().min(1).max(200), limit: z.number().int().min(1).max(200).optional() }).strict(),
        z.object({ op: z.literal("outline"), path: filePath }).strict(),
        z.object({ op: z.literal("diagnostics"), paths: z.array(filePath).min(1).max(20) }).strict(),
        z.object({ op: z.enum(["references", "implementations", "hover", "callers"]), name: z.string().min(1).max(200), path: filePath.optional(), line: z.number().int().min(1).optional() }).strict(),
      ]),
    }),
  )
  .handler(async ({ data, context }) => {
    await requireAccess(context.caller, "run", data.id, "read");
    const { workbench } = await import("../application/composition-root.ts");
    return JSON.stringify(await workbench.run(data.id, "code.query", data.ask));
  });

/** One file as it was at the commit the worktree began from, and as it is now. */
export const getStudioComparison = get.validator(z.object({ id, path: filePath })).handler(async ({ data, context }) => {
  await requireAccess(context.caller, "run", data.id, "read");
  const { workbench } = await import("../application/composition-root.ts");
  const { textBefore } = await import("../application/patch-changes.ts");
  const diff = await workbench.run<import("../ports/execution-runtime.ts").GitDiffOutput>(data.id, "git.diff", { includePatch: true });
  const now = await workbench.run<{ found: boolean; text?: string }>(data.id, "code.query", { op: "read", path: data.path, whole: true });
  if (diff.files.some((f) => f.path === data.path && f.contentExcluded)) throw new Error("The content of this file is withheld, because its name says that it holds secrets.");
  return { before: textBefore(diff.patch ?? "", data.path, now.text ?? ""), now: now.found ? now.text! : null };
});

const fileHash = z.string().regex(/^[0-9a-f]{64}$/);
const fileText = z.string().max(1024 * 1024);
export const postStudioEdit = post
  .validator(z.object({ id, edits: z.array(z.union([z.object({ path: filePath, create: fileText }).strict(), z.object({ path: filePath, expectHash: fileHash, text: fileText }).strict(), z.object({ path: filePath, expectHash: fileHash, delete: z.literal(true) }).strict()])).min(1).max(100) }))
  .handler(async ({ data, context }) => {
    const { workbench } = await import("../application/composition-root.ts");
    return byHand(context.caller, data.id, (actorId) => workbench.edit(data.id, actorId, data.edits));
  });

export const postStudioRename = post
  .validator(z.object({ id, name: z.string().min(1).max(200), path: filePath, line: z.number().int().min(1), newName: z.string().min(1).max(200), acceptUnresolved: z.boolean().optional() }))
  .handler(async ({ data: { id: runId, ...input }, context }) => {
    const { toolRegistry } = await import("../application/composition-root.ts");
    return byHand(context.caller, runId, async (actorId) => {
      const result = await toolRegistry.getAdapter("code.rename")!.execute({ runId, agentId: actorId, taskId: null, toolExecutionId: `hand_${crypto.randomUUID()}`, authorizePath: () => null }, input);
      await (await import("../infrastructure/store.ts")).audit(actorId, "workspace.renamed", "agent_run", runId, `${input.name} to ${input.newName}: ${result.status}.`);
      return { ok: result.status === "succeeded", text: String(result.output ?? result.error?.message ?? "") };
    });
  });

/** Runs one of the repository's checks for a person, as an agent would. */
export const postStudioCheck = post
  .validator(z.object({ id, toolId: z.enum(["lint.run", "test.run", "build.run"]), selector: z.string().max(64).optional() }))
  .handler(async ({ data, context }) => {
    const { toolRegistry, workbench } = await import("../application/composition-root.ts");
    const actorId = await byHand(context.caller, data.id, async (actor) => actor);
    return workbench.checked(data.id, async () => {
      const result = await toolRegistry.getAdapter(data.toolId)!.execute({ runId: data.id, agentId: actorId, taskId: null, toolExecutionId: `hand_${crypto.randomUUID()}` }, data.selector ? { selector: data.selector } : {});
      return { ok: result.status === "succeeded", error: result.error?.message ?? null, report: JSON.stringify(result.output ?? null) };
    });
  });

export const getStudioDependencies = get.validator(byId).handler(async ({ data, context }) => {
  await requireAccess(context.caller, "run", data.id, "read");
  const { workbench } = await import("../application/composition-root.ts");
  return JSON.stringify(await workbench.dependencies(data.id));
});

export const postStudioInstall = post
  .validator(z.object({ id, ecosystem: z.enum(["npm", "pnpm", "python", "cargo", "go"]), updateLockFile: z.boolean().optional() }))
  .handler(async ({ data, context }) => {
    const { workbench } = await import("../application/composition-root.ts");
    const actorId = await byHand(context.caller, data.id, async (actor) => actor);
    return workbench.checked(data.id, () => workbench.prepare(data.id, actorId, data));
  });

export const postTerminal = post.validator(z.object({ runId: id, ...size })).handler(async ({ data, context }) => {
  const { workbench } = await import("../application/composition-root.ts");
  return { id: await byHand(context.caller, data.runId, (actorId) => workbench.openTerminal({ ...data, actorId, byAgent: false })) };
});

/** Everyone who may see the run may watch its terminals. */
export const getTerminalOutput = get
  .validator(z.object({ id, from: z.number().int().min(0), waitMs: z.number().int().min(0).max(25_000).optional() }))
  .handler(async ({ data, context }) => {
    await requireAccess(context.caller, "terminal", data.id, "read");
    const { workbench } = await import("../application/composition-root.ts");
    const part = await workbench.output(data.id, data.from, data.waitMs ?? 0);
    return { from: part.from, to: part.from + part.data.length, data: Buffer.from(part.data).toString("base64"), closed: part.closed, outcome: part.closed ? ((await workbench.terminal(data.id))?.outcome ?? null) : null };
  });

/** Only who opened a terminal types in it, and only while the run is stopped. */
export const postTerminalInput = post
  .validator(z.object({ id, text: z.string().max(32_000).optional(), size: z.object(size).optional() }))
  .handler(async ({ data, context }) => {
    const { actorId } = await requireAccess(context.caller, "terminal", data.id, "operate");
    const { loadAgentRun, workbench } = await import("../application/composition-root.ts");
    const terminal = (await workbench.terminal(data.id))!;
    if (terminal.byAgent || terminal.openedBy !== actorId) throw new AccessError(403);
    if (!PARKED.includes((await loadAgentRun(terminal.runId))!.state)) throw new Error("The agent has the worktree again.");
    return { accepted: await workbench.type(data.id, { ...(data.text ? { data: Buffer.from(data.text, "utf8") } : {}), ...(data.size ? { size: data.size } : {}) }) };
  });

export const postTerminalClose = post.validator(byId).handler(async ({ data, context }) => {
  await requireAccess(context.caller, "terminal", data.id, "operate");
  const { workbench } = await import("../application/composition-root.ts");
  await workbench.closeTerminal(data.id);
  return { ok: true };
});

/* --- Runtime approvals --------------------------------------------------- */

export const getRuntimeApprovals = get.handler(async ({ context }) => {
  const { loadApprovalRequest } = await import("../application/composition-root.ts");
  const { loadToolExecution } = await import("../infrastructure/store.ts");
  const { getSql } = await import("@/lib/db");
  const sql = await getSql();
  const rows = await sql`select id from runtime_approval_requests where company_id = any(${await companyScope(context.caller, undefined)}) order by requested_at desc limit 100`;
  const requests = (await Promise.all(rows.map((r) => loadApprovalRequest(String(r.id))))).filter((r): r is NonNullable<typeof r> => r !== null);
  // With what the agent asked for, word for word: nobody should decide about a tool's name.
  return Promise.all(requests.map(async (r) => ({ ...r, input: JSON.stringify((r.toolExecutionId && (await loadToolExecution(r.toolExecutionId))?.input) || {}, null, 2) })));
});

export const postRuntimeApprovalDecide = post
  .validator(z.object({ requestId: id, approve: z.boolean(), decisionReason: reason }))
  .handler(async ({ data, context }) => {
    const { actorId } = await requireAccess(context.caller, "approval", data.requestId, "operate");
    const { approvalRuntime, loadApprovalRequest, loadAgentRun, toolExecutionRuntime } = await import("../application/composition-root.ts");
    const { sqlAgentSessionStore } = await import("../infrastructure/agent-session-store.ts");
    const request = (await loadApprovalRequest(data.requestId))!;
    if (await sqlAgentSessionStore.load(request.agentRunId)) {
      // The driver carries it out, because it alone may touch a run it may be driving.
      const decided = await approvalRuntime.decide({ requestId: request.id, deciderId: actorId, targetAgentId: (await loadAgentRun(request.agentRunId))!.agentId, approve: data.approve, decisionReason: data.decisionReason ?? null });
      return { authorized: decided.authorized, status: decided.request.status, outcome: null };
    }
    const result = await toolExecutionRuntime.decideApproval({ requestId: data.requestId, deciderId: actorId, approve: data.approve, decisionReason: data.decisionReason ?? null }, actorId);
    return { authorized: result.authorized, status: result.request.status, outcome: result.outcome?.outcome ?? null };
  });

/* --- Agent health --------------------------------------------------------- */

export const getRuntimeHealth = get.handler(async ({ context }) => {
  const { getSql } = await import("@/lib/db");
  const { loadAgentRun, getAgentHealth } = await import("../application/composition-root.ts");
  const sql = await getSql();
  const rows = await sql`select h.run_id from agent_health h join agent_runs r on r.id = h.run_id join agents a on a.id = r.agent_id
    where a.company_id = any(${await companyScope(context.caller, undefined)}) order by h.observed_at desc limit 100`;
  const results = await Promise.all(
    rows.map(async (r) => {
      const runId = String(r.run_id);
      const [run, health] = await Promise.all([loadAgentRun(runId), getAgentHealth(runId)]);
      return { runId, agentId: run?.agentId ?? null, state: run?.state ?? null, attempt: run?.attempt ?? null, health };
    }),
  );
  return results.filter((r): r is typeof r & { health: NonNullable<(typeof r)["health"]> } => r.health !== null);
});

/** What the worker's machine has, has promised, and who waits for it. */
export const getMachine = get.handler(async ({ context }) => {
  await requireSomewhere(context.caller, "read");
  const { executionRuntime } = await import("../application/composition-root.ts");
  return (await executionRuntime.health?.().catch(() => null))?.resources ?? null;
});

/* --- Background jobs ------------------------------------------------------ */

const JOB_STATES = ["QUEUED", "CLAIMED", "RUNNING", "RETRY_WAIT", "SUCCEEDED", "FAILED", "DEAD_LETTER", "CANCELLED"] as const;

/** A job belongs to the company named in its payload. */
async function visibleJobs(caller: Caller, max: number, state?: string) {
  const { getSql } = await import("@/lib/db");
  const sql = await getSql();
  return sql<{ id: string; state: string }>`select id, state from runtime_jobs
    where (payload::jsonb->>'companyId' = any(${await companyScope(caller, undefined)})
      or (payload::jsonb->>'companyId' is null and ${await ownsInstance(caller)}))
      and (${state ?? null}::text is null or state = ${state ?? null})
    order by updated_at desc limit ${max}`;
}

export const getJobs = get
  .validator(z.object({ state: z.enum(JOB_STATES).optional(), limit: limit.optional() }).default({}))
  .handler(async ({ data, context }) => {
    const { jobQueue } = await import("../application/composition-root.ts");
    const jobs = await Promise.all((await visibleJobs(context.caller, data.limit ?? 100, data.state)).map((r) => jobQueue.loadJob(r.id)));
    return jobs.filter((j): j is NonNullable<typeof j> => j !== null);
  });

export const getJobCounts = get.handler(async ({ context }) => {
  const counts = Object.fromEntries(JOB_STATES.map((s) => [s, 0]));
  // shortcut: counts the newest 10,000 jobs, count in SQL when there are more
  for (const job of await visibleJobs(context.caller, 10_000)) counts[job.state] += 1;
  return counts;
});

export const postCancelJob = post
  .validator(z.object({ id, reason }))
  .handler(async ({ data, context }) => {
    const { actorId } = await requireAccess(context.caller, "job", data.id, "manage");
    const { jobQueue } = await import("../application/composition-root.ts");
    return jobQueue.cancelJob(data.id, actorId, data.reason);
  });

export const postRunHealthSweep = post.handler(async ({ context }) => {
  if (!(await ownsInstance(context.caller))) throw new AccessError(403);
  const { enqueueScheduledSweeps, jobWorker } = await import("../application/composition-root.ts");
  await enqueueScheduledSweeps();
  return jobWorker.runOnce();
});

/* --- Authority policies --------------------------------------------------- */

export const getAuthorityPolicies = get.validator(z.object({ companyId: id })).handler(async ({ data, context }) => {
  await requireAccess(context.caller, "company", data.companyId, "read");
  const { loadAuthorityPolicies } = await import("../application/composition-root.ts");
  return loadAuthorityPolicies(data.companyId);
});

export const postAuthorityPolicy = post
  .validator(z.object({ companyId: id, level: z.enum(["company", "department", "team", "role", "actor"]), scopeId: id, action: z.enum(AUTHORITY_ACTIONS), effect: z.enum(["allow", "deny"]) }))
  .handler(async ({ data, context }) => {
    const { actorId } = await requireAccess(context.caller, "company", data.companyId, "govern");
    const { createAuthorityPolicy } = await import("../application/composition-root.ts");
    await createAuthorityPolicy(data);
    await org.audit(data.companyId, actorId, "authority.policy_created", "company", data.companyId, `${data.effect} ${data.action} for ${data.level} ${data.scopeId}.`);
    return { ok: true };
  });

export const getOrgActors = get.validator(z.object({ companyId: id })).handler(async ({ data, context }) => {
  await requireAccess(context.caller, "company", data.companyId, "read");
  const { listOrgActorsForCompany } = await import("../application/composition-root.ts");
  return listOrgActorsForCompany(data.companyId);
});

/* --- Model providers + credentials ---------------------------------------- */

async function requireSomewhere(caller: Caller, capability: "read" | "manage"): Promise<void> {
  if (![...caller.memberships.values()].some((role) => roleCan(role, capability))) throw new AccessError(403);
}

export const getProviders = get.handler(async ({ context }) => {
  await requireSomewhere(context.caller, "read");
  const { GrokChatModel, DeepSeekChatModel, GeminiChatModel } = await import("../infrastructure/model-provider.ts");
  const providers = [new GrokChatModel(), new DeepSeekChatModel(), new GeminiChatModel()];
  return providers.map((p) => ({ id: p.id, available: p.available() }));
});

export const postTestProvider = post
  .validator(z.object({ id: z.enum(["grok", "deepseek", "gemini"]) }))
  .handler(async ({ data, context }) => {
    await requireSomewhere(context.caller, "manage"); // a test is a paid call
    const { GrokChatModel, DeepSeekChatModel, GeminiChatModel } = await import("../infrastructure/model-provider.ts");
    const model = data.id === "grok" ? new GrokChatModel() : data.id === "deepseek" ? new DeepSeekChatModel() : new GeminiChatModel();
    if (!model.available()) return { ok: false, reason: "unavailable" as const };
    const result = await model.complete({ maxTokens: 16, temperature: 0, messages: [{ role: "user", content: "Reply with exactly: OK" }] });
    return result;
  });

export const getCredentials = get.validator(inCompany).handler(async ({ data, context }) => {
  const { listCredentials } = await import("../infrastructure/credential-store.ts");
  return listCredentials(await companyScope(context.caller, data.companyId, "manage"));
});

export const postCredential = post
  .validator(z.object({ companyId: id, name, provider: name, kind: name, fields: z.record(z.string().max(100), z.string().max(20_000)) }))
  .handler(async ({ data, context }) => {
    const { actorId } = await requireAccess(context.caller, "company", data.companyId, "manage");
    const { createCredential } = await import("../infrastructure/credential-store.ts");
    const created = await createCredential(data);
    await org.audit(data.companyId, actorId, "credential.created", "credential", created.id, `Credential "${data.name}" stored.`);
    return created;
  });

export const postCredentialDelete = post.validator(byId).handler(async ({ data, context }) => {
  const { actorId, companyId } = await requireAccess(context.caller, "credential", data.id, "manage");
  const { deleteCredential } = await import("../infrastructure/credential-store.ts");
  await deleteCredential(data.id);
  await org.audit(companyId, actorId, "credential.deleted", "credential", data.id, "Credential deleted.");
  return { ok: true };
});

export const postCredentialTest = post.validator(byId).handler(async ({ data, context }) => {
  await requireAccess(context.caller, "credential", data.id, "manage");
  const { openCredential } = await import("../infrastructure/credential-store.ts");
  const fields = await openCredential(data.id);
  if (!fields) return { ok: false, reason: "not_found" as const };
  // Decryption and field presence only: arbitrary credential kinds have no
  // universal live check. postTestProvider does one for the model providers.
  return { ok: Object.keys(fields).length > 0, fieldNames: Object.keys(fields) };
});
