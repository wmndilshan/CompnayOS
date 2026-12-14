import type { PermissionDecision, RiskLevel } from "./types.ts";

export interface ToolRequest {
  tool: string;
  risk: RiskLevel;
  agentId: string;
  permissionProfile?: string;
}

const CRITICAL_TOOLS = new Set([
  "deploy.production",
  "secret.write",
  "credential.write",
  "db.migrate.destructive",
  "git.push.main",
]);

const HIGH_TOOLS = new Set([
  "shell.install",
  "db.migrate",
  "api.public.change",
  "git.commit",
  "git.push",
  "file.delete",
  "package.install",
  "approval.decide",
  "run.takeover",
]);

export function classifyToolRisk(tool: string, declared?: RiskLevel): RiskLevel {
  if (CRITICAL_TOOLS.has(tool)) return "critical";
  if (HIGH_TOOLS.has(tool)) return "high";
  if (declared) return declared;
  if (
    tool.startsWith("file.read") ||
    tool.startsWith("file.list") ||
    tool.startsWith("search.") ||
    tool.startsWith("rag.") ||
    tool.startsWith("swarm.") ||
    tool.startsWith("message.") ||
    tool.startsWith("lsp.") ||
    tool.startsWith("lint.") ||
    tool.startsWith("review.") ||
    tool.startsWith("browser.navigate") ||
    tool.startsWith("browser.screenshot") ||
    tool.startsWith("architecture.") ||
    tool.startsWith("consensus.vote") ||
    tool.startsWith("consensus.elect") ||
    tool.startsWith("consensus.heartbeat") ||
    tool.startsWith("paxos.learn") ||
    tool.startsWith("paxos.duel") ||
    tool.startsWith("bft.viewchange") ||
    tool.startsWith("policy.detect") ||
    tool.startsWith("git.status") ||
    tool.startsWith("git.diff") ||
    tool.startsWith("git.log") ||
    tool.startsWith("git.blame") ||
    tool.startsWith("git.branch") ||
    tool.startsWith("company.") ||
    tool.startsWith("search.web") ||
    tool.startsWith("credential.read") ||
    tool.startsWith("workflow.builder") ||
    tool.startsWith("qa.find") ||
    tool.startsWith("security.") ||
    tool.startsWith("skill.") ||
    tool.startsWith("test.verify") ||
    tool.startsWith("test.pbt")
  ) {
    return "low";
  }
  if (tool.startsWith("file.edit") || tool.startsWith("test.") || tool.startsWith("sandbox.") || tool.startsWith("qa.")) return "medium";
  if (tool.startsWith("mcp.")) return "high";
  return "medium";
}

export function evaluatePermission(req: ToolRequest): PermissionDecision {
  const risk = classifyToolRisk(req.tool, req.risk);

  if (risk === "low") {
    return { allowed: true, requiresApproval: false, risk, reason: "Read/search is permitted." };
  }
  if (risk === "medium") {
    return {
      allowed: true,
      requiresApproval: false,
      risk,
      reason: "Source edits and tests are allowed inside the assigned workspace.",
    };
  }
  if (risk === "high") {
    return {
      allowed: false,
      requiresApproval: true,
      risk,
      reason: "High-risk tool requires a human checkpoint before execution.",
    };
  }
  return {
    allowed: false,
    requiresApproval: true,
    risk,
    reason: "Critical operations cannot bypass approval.",
  };
}

export function canBypassApproval(role: string, risk: RiskLevel): boolean {
  if (risk === "critical") return false;
  if (risk === "high" && role === "ceo") return false;
  return false;
}
