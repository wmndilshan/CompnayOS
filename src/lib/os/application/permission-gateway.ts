import { BOUNDARIES, matchGlob, type AgentRole } from "../domain/qa.ts";
import { classifyToolRisk, evaluatePermission } from "../domain/permissions.ts";
import { TOOL_BY_ID } from "../domain/tools.ts";
import type { RiskLevel } from "../domain/types.ts";
import type { AgentIdentity, ToolFailureCode } from "../domain/runtime-types.ts";

/** The runtime execution gate. Composes the EXISTING permission logic
 *  (classifyToolRisk/evaluatePermission in permissions.ts, ROLE_TOOLS/TOOL_BY_ID in
 *  tools.ts, BOUNDARIES/matchGlob in qa.ts) into one decision — it does not
 *  reimplement any of them. Three independent checks, all of which must pass:
 *
 *   1. Is the tool on this agent's role/instance tool list at all? (tools.ts)
 *   2. Does a path-aware role boundary forbid this specific path? (qa.ts, when the
 *      agent's normalized role has a Boundary — CEO/CTO/operator do not, and are
 *      governed by (1) and (3) only, exactly as today)
 *   3. What does the general risk-based gate say — allow, deny, or require approval?
 *      (permissions.ts)
 *
 * A denial from any layer wins; nothing here silently widens what qa.ts/tools.ts
 * already restrict. */

export type GatewayDecision =
  | { outcome: "allow"; risk: RiskLevel }
  | { outcome: "deny"; risk: RiskLevel; code: ToolFailureCode; reason: string }
  | { outcome: "require-approval"; risk: RiskLevel; reason: string };

/** Normalize a free-text AgentRecord.role ("Backend Engineer", "QA Engineer", ...)
 *  down to the four-value AgentRole that qa.ts's BOUNDARIES table understands.
 *  Mirrors tools.ts's toolsForRole() classification so the two stay consistent;
 *  CEO/CTO/operator roles have no Boundary entry and simply skip step 2 below. */
function normalizeBoundaryRole(role: string): AgentRole | null {
  const r = role.toLowerCase();
  if (r.includes("architect")) return "architect";
  if (r.includes("security")) return "security";
  if (/\bqa\b/.test(r) || r.includes("quality")) return "qa";
  if (r.includes("backend") || r.includes("engineer")) return "backend";
  return null;
}

export function evaluateToolRequest(input: { identity: AgentIdentity; toolId: string; path?: string | null }): GatewayDecision {
  const { identity, toolId, path } = input;
  const tool = TOOL_BY_ID.get(toolId);
  const declaredRisk = tool?.risk;
  const risk = classifyToolRisk(toolId, declaredRisk);

  // 1. Role/instance tool allow-list — ROLE_TOOLS ∪ the agent's own `tools` column
  // (tools.ts:mergeTools already folds those together at seed/assignment time, so
  // `identity.tools` is the authoritative per-agent list to check here).
  if (!identity.tools.includes(toolId)) {
    return { outcome: "deny", risk, code: "TOOL_NOT_ALLOWED", reason: `${toolId} is not on this agent's tool list.` };
  }

  // 2. Path-aware role boundary (qa.ts) — only for roles that have a real,
  // configured Boundary entry. BOUNDARIES starts empty (no target
  // repository/sandbox exists to define real paths against yet, §qa.ts's
  // own header comment) — a missing entry means "no path restriction
  // configured," not "everything denied."
  const boundaryRole = normalizeBoundaryRole(identity.role);
  const bound = boundaryRole ? BOUNDARIES[boundaryRole] : undefined;
  if (bound) {
    if (bound.deniedTools.includes(toolId)) {
      return { outcome: "deny", risk, code: "TOOL_NOT_ALLOWED", reason: `${boundaryRole} is denied ${toolId}. Not a silent override.` };
    }
    if (path) {
      if (bound.deniedPaths.some((g) => matchGlob(path, g))) {
        return { outcome: "deny", risk, code: "PATH_NOT_ALLOWED", reason: `${path} is outside the ${boundaryRole} boundary.` };
      }
      if (!bound.allowedPaths.some((g) => matchGlob(path, g))) {
        return { outcome: "deny", risk, code: "PATH_NOT_ALLOWED", reason: `${path} is not in the ${boundaryRole} allowed paths.` };
      }
    }
  }

  // 3. General risk-based gate.
  const decision = evaluatePermission({ tool: toolId, risk, agentId: identity.id });
  if (decision.requiresApproval) {
    return { outcome: "require-approval", risk: decision.risk, reason: decision.reason };
  }
  if (!decision.allowed) {
    return { outcome: "deny", risk: decision.risk, code: "PERMISSION_DENIED", reason: decision.reason };
  }
  return { outcome: "allow", risk: decision.risk };
}
