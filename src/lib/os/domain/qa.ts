/** Path/tool boundary types and glob matching for the Permission Gateway.
 *  Real, generic infrastructure — kept from the deleted demo module because
 *  runtime/permission-gateway.ts genuinely depends on it. The `BOUNDARIES`
 *  table itself starts empty: no real target repository/sandbox exists in
 *  this deployment yet, so there is nothing honest to hardcode as "the"
 *  allowed/denied paths. Configure real boundaries per company/role once a
 *  real execution backend exists — an empty table means "no path
 *  restriction currently configured," which permission-gateway.ts already
 *  handles correctly (a role with no Boundary entry skips that check). */

export type AgentRole = "qa" | "backend" | "security" | "architect";

export interface Boundary {
  role: AgentRole;
  allowedPaths: string[];
  deniedPaths: string[];
  deniedTools: string[];
  network: "none";
  maxTokens: number;
}

export const BOUNDARIES: Partial<Record<AgentRole, Boundary>> = {};

export function matchGlob(path: string, glob: string): boolean {
  if (glob === path) return true;
  if (glob.startsWith("**/") && matchGlob(path, glob.slice(3))) return true;
  const re = new RegExp(
    `^${glob
      .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
      .replace(/\*\*/g, "::GLOBSTAR::")
      .replace(/\*/g, "[^/]*")
      .replace(/::GLOBSTAR::/g, ".*")}$`,
  );
  return re.test(path);
}
