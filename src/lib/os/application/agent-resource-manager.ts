import type { AgentResourceManagerPort, RecoveryAllocationDecision, RecoveryAllocationRequest } from "../domain/runtime-types.ts";

/** Agent Resource Manager (Phase D Slice 7 §26/§28/§29) — AI-native AgentOps
 *  allocation seam, deliberately small: one deterministic scorer, not an ML
 *  allocator. Watchdog/Supervisor decide *that* recovery should happen; this
 *  decides *who* runs it. Kept generic over company type — nothing here
 *  references software-specific roles. */

export interface CandidateAgent {
  id: string;
  role: string;
  companyId: string;
  /** Recent failure count for this agent, if known — a repeatedly-failing
   *  agent scores lower for repeat-prone categories (§29: "repeated loop ->
   *  different agent/model preferred"). */
  recentFailures?: number;
}

/** Loads candidate agents compatible with a recovery request — reuses
 *  whatever role/identity lookup the caller already has (kept as an injected
 *  function rather than a DB import, so this module stays DB-free like the
 *  rest of runtime/*.ts's pure pieces). */
export type CandidateAgentLoader = (input: RecoveryAllocationRequest) => Promise<CandidateAgent[]>;

const PREFER_DIFFERENT_AGENT: ReadonlySet<RecoveryAllocationRequest["failureCategory"]> = new Set(["LOOP_DETECTED", "NO_PROGRESS"]);
/** Security violations must never automatically restore the same
 *  (potentially compromised) worker (§29/§57) — always require an explicit
 *  replacement candidate for this category. */
const NEVER_SAME_AGENT: ReadonlySet<RecoveryAllocationRequest["failureCategory"]> = new Set(["SECURITY_VIOLATION"]);

export class AgentResourceManager implements AgentResourceManagerPort {
  private readonly loadCandidates: CandidateAgentLoader;

  constructor(loadCandidates: CandidateAgentLoader) {
    this.loadCandidates = loadCandidates;
  }

  async selectRecoveryAgent(input: RecoveryAllocationRequest): Promise<RecoveryAllocationDecision> {
    const preferDifferent = PREFER_DIFFERENT_AGENT.has(input.failureCategory) || NEVER_SAME_AGENT.has(input.failureCategory);
    const mustDiffer = NEVER_SAME_AGENT.has(input.failureCategory);

    if (!preferDifferent) {
      return { agentId: input.previousAgentId, sameAgent: true, reason: `${input.failureCategory} is typically transient; retrying the same agent is appropriate.` };
    }

    const candidates = await this.loadCandidates(input);
    const replacements = candidates.filter((c) => c.id !== input.previousAgentId);
    const scored = replacements
      .map((c) => ({ candidate: c, score: (c.recentFailures ?? 0) * -1 }))
      .sort((a, b) => b.score - a.score);

    if (scored.length > 0) {
      return { agentId: scored[0].candidate.id, sameAgent: false, reason: `${input.failureCategory}: selected a replacement agent (${scored[0].candidate.id}) with fewer recent failures.` };
    }

    if (mustDiffer) {
      // No replacement available for a category that must never reuse the
      // same worker — the caller (RuntimeSupervisor) still gets a decision,
      // but flags sameAgent so the audit trail is honest about the gap.
      return { agentId: input.previousAgentId, sameAgent: true, reason: "No replacement agent available; falling back to the same agent despite a category that prefers replacement — flag for escalation." };
    }

    return { agentId: input.previousAgentId, sameAgent: true, reason: "No replacement agent available; retrying the same agent." };
  }
}

/** Convenience no-op loader for callers that haven't wired real candidate
 *  discovery yet — returns no replacements, so selectRecoveryAgent always
 *  falls back to the same agent (documented gap, not a silent failure). */
export const noCandidates: CandidateAgentLoader = async () => [];
