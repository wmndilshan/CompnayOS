/** Shared primitive types for the control plane: permissions, skills, tools,
 *  and (via `runtime-types.ts`) the formal agent runtime. */

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

export type RiskLevel = "low" | "medium" | "high" | "critical";

export type SkillMode = "advisory" | "enforce" | "migrate" | "autonomous";

export interface PermissionDecision {
  allowed: boolean;
  requiresApproval: boolean;
  risk: RiskLevel;
  reason: string;
}
