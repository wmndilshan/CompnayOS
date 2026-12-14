import { createServerFn } from "@tanstack/react-start";
import * as org from "../infrastructure/org-store.ts";

/* ---------------------------------------------------------------------------
 * Transport layer — createServerFn RPC. Handlers read/write real PGLite/Neon
 * rows via infrastructure stores and the application composition root.
 * No scripted demo engine or simulated output in this file.
 * ------------------------------------------------------------------------- */

/* --- Organizations --------------------------------------------------- */

export const getOrganizations = createServerFn({ method: "GET" }).handler(async () => org.listOrganizations());

export const postOrganization = createServerFn({ method: "POST" })
  .validator((d: unknown) => d as { name: string; slug: string })
  .handler(async ({ data }) => org.createOrganization(data));

/* --- Companies --------------------------------------------------- */

export const getCompanies = createServerFn({ method: "GET" }).handler(async () => org.listCompanies());

export const getCompany = createServerFn({ method: "GET" })
  .validator((d: unknown) => d as { id: string })
  .handler(async ({ data }) => org.loadCompany(data.id));

export const postCompany = createServerFn({ method: "POST" })
  .validator((d: unknown) => d as { organizationId: string; name: string; slug: string; mission?: string })
  .handler(async ({ data }) => org.createCompany(data));

/* --- Departments --------------------------------------------------- */

export const getDepartments = createServerFn({ method: "GET" })
  .validator((d: unknown) => (d ?? {}) as { companyId?: string })
  .handler(async ({ data }) => org.listDepartments(data?.companyId));

export const postDepartment = createServerFn({ method: "POST" })
  .validator((d: unknown) => d as { companyId: string; name: string })
  .handler(async ({ data }) => org.createDepartment(data));

/* --- Teams --------------------------------------------------- */

export const getTeams = createServerFn({ method: "GET" })
  .validator((d: unknown) => (d ?? {}) as { companyId?: string })
  .handler(async ({ data }) => org.listTeams(data?.companyId));

export const postTeam = createServerFn({ method: "POST" })
  .validator((d: unknown) => d as { companyId: string; departmentId: string; name: string })
  .handler(async ({ data }) => org.createTeam(data));

/* --- Agents + human actors --------------------------------------------------- */

export const getAgents = createServerFn({ method: "GET" })
  .validator((d: unknown) => (d ?? {}) as { companyId?: string })
  .handler(async ({ data }) => org.listAgents(data?.companyId));

export const getAgent = createServerFn({ method: "GET" })
  .validator((d: unknown) => d as { id: string })
  .handler(async ({ data }) => org.loadAgent(data.id));

export const postAgent = createServerFn({ method: "POST" })
  .validator((d: unknown) => d as { companyId: string; teamId?: string | null; managerId?: string | null; name: string; role: string; description?: string; authorityLevel?: number | null })
  .handler(async ({ data }) => org.createAgent(data));

export const getActors = createServerFn({ method: "GET" })
  .validator((d: unknown) => (d ?? {}) as { companyId?: string })
  .handler(async ({ data }) => org.listActors(data?.companyId));

export const postHumanActor = createServerFn({ method: "POST" })
  .validator((d: unknown) => d as { companyId: string; name: string })
  .handler(async ({ data }) => org.createHumanActor(data));

/* --- Audit --------------------------------------------------- */

export const getAuditLog = createServerFn({ method: "GET" })
  .validator((d: unknown) => (d ?? {}) as { limit?: number })
  .handler(async ({ data }) => org.loadAuditEvents(data?.limit));

/* --- AgentRun (formal runtime) --------------------------------------------------- */

export const getAgentRuns = createServerFn({ method: "GET" })
  .validator((d: unknown) => (d ?? {}) as { agentId?: string; limit?: number })
  .handler(async ({ data }) => {
    const { loadAgentRunsForAgent } = await import("../application/composition-root.ts");
    if (data?.agentId) return loadAgentRunsForAgent(data.agentId, data.limit ?? 25);
    const { getSql } = await import("@/lib/db");
    const sql = await getSql();
    const rows = await sql`select id from agent_runs order by created_at desc limit ${data?.limit ?? 50}`;
    const { loadAgentRun } = await import("../application/composition-root.ts");
    const runs = await Promise.all(rows.map((r) => loadAgentRun(String(r.id))));
    return runs.filter((r): r is NonNullable<typeof r> => r !== null);
  });

export const getAgentRun = createServerFn({ method: "GET" })
  .validator((d: unknown) => d as { id: string })
  .handler(async ({ data }) => {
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

export const postStartAgentRun = createServerFn({ method: "POST" })
  .validator((d: unknown) => d as { agentId: string; taskId?: string | null; actor?: string })
  .handler(async ({ data }) => {
    const { agentRuntime } = await import("../application/composition-root.ts");
    return agentRuntime.startAgentRun({ agentId: data.agentId, taskId: data.taskId ?? null, actor: data.actor ?? "human.operator" });
  });

export const postCancelAgentRun = createServerFn({ method: "POST" })
  .validator((d: unknown) => d as { runId: string; requestedBy: string; reason?: string })
  .handler(async ({ data }) => {
    const { checkpointProcessor } = await import("../application/composition-root.ts");
    return checkpointProcessor.requestCancel(data.runId, data.requestedBy, data.reason);
  });

export const postPauseAgentRun = createServerFn({ method: "POST" })
  .validator((d: unknown) => d as { runId: string; requestedBy: string; reason?: string })
  .handler(async ({ data }) => {
    const { checkpointProcessor } = await import("../application/composition-root.ts");
    return checkpointProcessor.requestPause(data.runId, data.requestedBy, data.reason);
  });

/* --- Runtime approvals --------------------------------------------------- */

export const getRuntimeApprovals = createServerFn({ method: "GET" }).handler(async () => {
  const { loadApprovalRequest } = await import("../application/composition-root.ts");
  const { getSql } = await import("@/lib/db");
  const sql = await getSql();
  const rows = await sql`select id from runtime_approval_requests order by requested_at desc limit 100`;
  const requests = await Promise.all(rows.map((r) => loadApprovalRequest(String(r.id))));
  return requests.filter((r): r is NonNullable<typeof r> => r !== null);
});

export const postRuntimeApprovalDecide = createServerFn({ method: "POST" })
  .validator((d: unknown) => d as { requestId: string; deciderId: string; approve: boolean; decisionReason?: string })
  .handler(async ({ data }) => {
    const { toolExecutionRuntime } = await import("../application/composition-root.ts");
    const result = await toolExecutionRuntime.decideApproval({
      requestId: data.requestId,
      deciderId: data.deciderId,
      approve: data.approve,
      decisionReason: data.decisionReason ?? null,
    });
    return { authorized: result.authorized, status: result.request.status, outcome: result.outcome?.outcome ?? null };
  });

/* --- Agent health --------------------------------------------------- */

export const getRuntimeHealth = createServerFn({ method: "GET" }).handler(async () => {
  const { getSql } = await import("@/lib/db");
  const { loadAgentRun, getAgentHealth } = await import("../application/composition-root.ts");
  const sql = await getSql();
  const rows = await sql`select run_id from agent_health order by observed_at desc limit 100`;
  const results = await Promise.all(
    rows.map(async (r) => {
      const runId = String(r.run_id);
      const [run, health] = await Promise.all([loadAgentRun(runId), getAgentHealth(runId)]);
      return { runId, agentId: run?.agentId ?? null, state: run?.state ?? null, attempt: run?.attempt ?? null, health };
    }),
  );
  return results.filter((r): r is typeof r & { health: NonNullable<(typeof r)["health"]> } => r.health !== null);
});

/* --- Background jobs --------------------------------------------------- */

export const getJobs = createServerFn({ method: "GET" })
  .validator((d: unknown) => (d ?? {}) as { state?: import("../domain/runtime-types.ts").BackgroundJobState; limit?: number })
  .handler(async ({ data }) => {
    const { jobQueue } = await import("../application/composition-root.ts");
    if (data?.state) return jobQueue.listJobsByState(data.state, data.limit ?? 100);
    const { getSql } = await import("@/lib/db");
    const sql = await getSql();
    const rows = await sql`select id from runtime_jobs order by updated_at desc limit ${data?.limit ?? 100}`;
    const jobs = await Promise.all(rows.map((r) => jobQueue.loadJob(String(r.id))));
    return jobs.filter((j): j is NonNullable<typeof j> => j !== null);
  });

export const getJobCounts = createServerFn({ method: "GET" }).handler(async () => {
  const { jobQueue } = await import("../application/composition-root.ts");
  const states = ["QUEUED", "CLAIMED", "RUNNING", "RETRY_WAIT", "SUCCEEDED", "FAILED", "DEAD_LETTER", "CANCELLED"] as const;
  const counts = await Promise.all(states.map((s) => jobQueue.countJobsByState(s)));
  return Object.fromEntries(states.map((s, i) => [s, counts[i]]));
});

export const postCancelJob = createServerFn({ method: "POST" })
  .validator((d: unknown) => d as { id: string; actor: string; reason?: string })
  .handler(async ({ data }) => {
    const { jobQueue } = await import("../application/composition-root.ts");
    return jobQueue.cancelJob(data.id, data.actor, data.reason);
  });

export const postRunHealthSweep = createServerFn({ method: "POST" }).handler(async () => {
  const { enqueueScheduledSweeps, jobWorker } = await import("../application/composition-root.ts");
  await enqueueScheduledSweeps();
  const outcome = await jobWorker.runOnce();
  return outcome;
});

/* --- Authority policies --------------------------------------------------- */

export const getAuthorityPolicies = createServerFn({ method: "GET" })
  .validator((d: unknown) => d as { companyId: string })
  .handler(async ({ data }) => {
    const { loadAuthorityPolicies } = await import("../application/composition-root.ts");
    return loadAuthorityPolicies(data.companyId);
  });

export const postAuthorityPolicy = createServerFn({ method: "POST" })
  .validator(
    (d: unknown) =>
      d as {
        companyId: string;
        level: import("../domain/runtime-types.ts").AuthorityPolicyLevel;
        scopeId: string;
        action: import("../domain/runtime-types.ts").AuthorityAction;
        effect: "allow" | "deny";
      },
  )
  .handler(async ({ data }) => {
    const { createAuthorityPolicy } = await import("../application/composition-root.ts");
    await createAuthorityPolicy(data);
    return { ok: true };
  });

export const getOrgActors = createServerFn({ method: "GET" })
  .validator((d: unknown) => d as { companyId: string })
  .handler(async ({ data }) => {
    const { listOrgActorsForCompany } = await import("../application/composition-root.ts");
    return listOrgActorsForCompany(data.companyId);
  });

/* --- Model providers + credentials --------------------------------------------------- */

export const getProviders = createServerFn({ method: "GET" }).handler(async () => {
  const { GrokChatModel, DeepSeekChatModel, GeminiChatModel } = await import("../infrastructure/model-provider.ts");
  const providers = [new GrokChatModel(), new DeepSeekChatModel(), new GeminiChatModel()];
  return providers.map((p) => ({ id: p.id, available: p.available() }));
});

export const postTestProvider = createServerFn({ method: "POST" })
  .validator((d: unknown) => d as { id: "grok" | "deepseek" | "gemini" })
  .handler(async ({ data }) => {
    const { GrokChatModel, DeepSeekChatModel, GeminiChatModel } = await import("../infrastructure/model-provider.ts");
    const model = data.id === "grok" ? new GrokChatModel() : data.id === "deepseek" ? new DeepSeekChatModel() : new GeminiChatModel();
    if (!model.available()) return { ok: false, reason: "unavailable" as const };
    const result = await model.complete({ maxTokens: 16, temperature: 0, messages: [{ role: "user", content: "Reply with exactly: OK" }] });
    return result;
  });

export const getCredentials = createServerFn({ method: "GET" })
  .validator((d: unknown) => (d ?? {}) as { companyId?: string })
  .handler(async ({ data }) => {
    const { listCredentials } = await import("../infrastructure/credential-store.ts");
    return listCredentials(data?.companyId);
  });

export const postCredential = createServerFn({ method: "POST" })
  .validator((d: unknown) => d as { companyId: string; name: string; provider: string; kind: string; fields: Record<string, string> })
  .handler(async ({ data }) => {
    const { createCredential } = await import("../infrastructure/credential-store.ts");
    return createCredential(data);
  });

export const postCredentialDelete = createServerFn({ method: "POST" })
  .validator((d: unknown) => d as { id: string })
  .handler(async ({ data }) => {
    const { deleteCredential } = await import("../infrastructure/credential-store.ts");
    await deleteCredential(data.id);
    return { ok: true };
  });

export const postCredentialTest = createServerFn({ method: "POST" })
  .validator((d: unknown) => d as { id: string })
  .handler(async ({ data }) => {
    const { openCredential } = await import("../infrastructure/credential-store.ts");
    const fields = await openCredential(data.id);
    if (!fields) return { ok: false, reason: "not_found" as const };
    // A real check: the credential decrypts and has at least one field —
    // never a fake "always succeeds" response. Provider-specific live
    // verification (e.g. an actual API call) belongs to postTestProvider for
    // the three wired model providers; arbitrary credential kinds have no
    // universal live-check endpoint, so decryption + field presence is the
    // honest signal available here.
    return { ok: Object.keys(fields).length > 0, fieldNames: Object.keys(fields) };
  });
