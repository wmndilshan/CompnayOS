import { getSql } from "@/lib/db";

import { newId, isoNow } from "../domain/ids.ts";
import type { CodingWorkspace, CodingWorkspaceState, CleanupPolicy } from "../application/coding-workspace.ts";
import type { CodingWorkspacePort } from "../application/developer-tool-runtime.ts";
import {
  DEVELOPER_TOOL_IDS,
  isDeveloperToolId,
  type CheckService,
  type DeveloperToolId,
  type RepositoryToolCommand,
  type RepositoryToolConfigPort,
} from "../application/developer-tools.ts";

/* ---------------------------------------------------------------------------
 * Durable adapters for the Slice 16 ports.
 *
 * Two small classes, both reading tables that already exist (`repositories`,
 * `coding_workspaces`) plus the one this slice adds. Neither contains any
 * decision: resolution rules live in `developer-tools.ts`, and these only
 * fetch rows. That split is what lets the in-memory test doubles and these
 * production adapters be interchangeable without either drifting into a
 * different policy.
 * ------------------------------------------------------------------------- */

/** Parses the JSON argv column into a real string array.
 *
 *  A malformed or non-string-array value is NOT coerced and NOT defaulted: it
 *  throws, so a corrupt configuration row surfaces as an error rather than
 *  quietly executing `program` with no arguments — which for `npm` would be a
 *  completely different command from `npm test`. */
function parseArgs(raw: string, context: string): string[] {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(`${context}: args is not valid JSON.`);
  }
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    throw new Error(`${context}: args must be a JSON array of strings.`);
  }
  return value as string[];
}

/** Same discipline for the selector menu. */
function parseSelectors(raw: string, context: string): Record<string, string[]> {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(`${context}: selectors is not valid JSON.`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${context}: selectors must be a JSON object.`);
  }
  const out: Record<string, string[]> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!Array.isArray(entry) || !entry.every((a) => typeof a === "string")) {
      throw new Error(`${context}: selector ${key} must map to an array of strings.`);
    }
    out[key] = entry as string[];
  }
  return out;
}

interface CommandRow {
  repository_id: string;
  tool_id: string;
  program: string;
  args: string;
  selectors: string;
  services: string;
  enabled: boolean;
}

/** Reads repository tool configuration from `repository_tool_commands`. */
export class SqlRepositoryToolConfigStore implements RepositoryToolConfigPort {
  async loadCommand(
    repositoryId: string,
    toolId: DeveloperToolId,
  ): Promise<RepositoryToolCommand | null> {
    const sql = await getSql();
    const rows = (await sql`
      select repository_id, tool_id, program, args, selectors, services, enabled
      from repository_tool_commands
      where repository_id = ${repositoryId} and tool_id = ${toolId}
    `) as unknown as CommandRow[];
    const row = rows[0];
    if (!row) return null;
    // A row whose tool_id is not a known developer tool is configuration for a
    // tool this build does not implement. Refuse it rather than returning a
    // command the caller will then run under a definition that does not match.
    if (!isDeveloperToolId(row.tool_id)) return null;

    const context = `repository_tool_commands ${repositoryId}/${row.tool_id}`;
    return {
      repositoryId: row.repository_id,
      toolId: row.tool_id,
      program: row.program,
      args: parseArgs(row.args, context),
      selectors: parseSelectors(row.selectors, context),
      services: parseArgs(row.services, context) as CheckService[],
      enabled: Boolean(row.enabled),
    };
  }
}

/** Writes one repository's command for one tool. Operator-facing; deliberately
 *  NOT reachable from any agent path — there is no tool id that calls it. */
export async function setRepositoryToolCommand(input: {
  repositoryId: string;
  toolId: DeveloperToolId;
  program: string;
  args: string[];
  selectors?: Record<string, string[]>;
  services?: readonly CheckService[];
  enabled?: boolean;
}): Promise<void> {
  if (!isDeveloperToolId(input.toolId)) {
    throw new Error(`${input.toolId} is not a developer tool (known: ${DEVELOPER_TOOL_IDS.join(", ")}).`);
  }
  const sql = await getSql();
  const args = JSON.stringify(input.args);
  const selectors = JSON.stringify(input.selectors ?? {});
  const enabled = input.enabled ?? true;
  await sql`
    insert into repository_tool_commands (id, repository_id, tool_id, program, args, selectors, services, enabled, updated_at)
    values (${newId("rtc")}, ${input.repositoryId}, ${input.toolId}, ${input.program}, ${args}, ${selectors}, ${JSON.stringify(input.services ?? [])}, ${enabled}, ${isoNow()})
    on conflict (repository_id, tool_id) do update set
      program = excluded.program,
      args = excluded.args,
      selectors = excluded.selectors,
      services = excluded.services,
      enabled = excluded.enabled,
      updated_at = excluded.updated_at
  `;
}

/** Lists every configured command for a repository. Operator/UI read path. */
export async function listRepositoryToolCommands(repositoryId: string): Promise<RepositoryToolCommand[]> {
  const sql = await getSql();
  const rows = (await sql`
    select repository_id, tool_id, program, args, selectors, services, enabled
    from repository_tool_commands
    where repository_id = ${repositoryId}
    order by tool_id
  `) as unknown as CommandRow[];
  return rows.filter((row) => isDeveloperToolId(row.tool_id)).map((row) => ({
    repositoryId: row.repository_id,
    toolId: row.tool_id as DeveloperToolId,
    program: row.program,
    args: parseArgs(row.args, `repository_tool_commands ${repositoryId}/${row.tool_id}`),
    selectors: parseSelectors(row.selectors, `repository_tool_commands ${repositoryId}/${row.tool_id}`),
    services: parseArgs(row.services, `repository_tool_commands ${repositoryId}/${row.tool_id}`) as CheckService[],
    enabled: Boolean(row.enabled),
  }));
}

interface WorkspaceRow {
  id: string;
  company_id: string;
  project_id: string | null;
  repository_id: string;
  agent_run_id: string;
  task_id: string | null;
  requested_by_actor_id: string;
  purpose: string;
  base_ref: string;
  base_commit: string | null;
  state: string;
  cleanup_policy: string;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  failure_reason: string | null;
}

/** Resolves the ONE workspace an AgentRun owns (§12).
 *
 *  The query is keyed by `agent_run_id`, on which Slice 14 placed a UNIQUE
 *  constraint. That constraint — not a convention, not a check in application
 *  code — is what makes cross-workspace targeting structurally impossible:
 *  there is exactly one row for a run, or none, and no input field anywhere
 *  above lets a caller ask for a different one. */
export class SqlCodingWorkspaceStore implements CodingWorkspacePort {
  async loadWorkspaceForRun(agentRunId: string): Promise<CodingWorkspace | null> {
    const sql = await getSql();
    const rows = (await sql`
      select * from coding_workspaces where agent_run_id = ${agentRunId}
    `) as unknown as WorkspaceRow[];
    const row = rows[0];
    if (!row) return null;
    return {
      id: row.id,
      companyId: row.company_id,
      projectId: row.project_id,
      repositoryId: row.repository_id,
      agentRunId: row.agent_run_id,
      taskId: row.task_id,
      requestedByActorId: row.requested_by_actor_id,
      purpose: row.purpose,
      baseRef: row.base_ref,
      baseCommit: row.base_commit,
      state: row.state as CodingWorkspaceState,
      cleanupPolicy: row.cleanup_policy as CleanupPolicy,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      closedAt: row.closed_at,
      failureReason: row.failure_reason,
    };
  }
}
