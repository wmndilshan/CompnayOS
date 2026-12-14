import { newId } from "./ids.ts";
import { transitionAgentRun, type TransitionInput } from "./state-machine.ts";
import type { AgentRun, AgentRunEvent } from "./runtime-types.ts";

/** Shared persist+event+audit helper for an AgentRun transition, factored out
 *  of AgentRuntime so ToolExecutionRuntime (Phase D Slice 6) can drive the
 *  same WAITING_FOR_APPROVAL transitions without depending on the whole
 *  AgentRuntime class — both modules call transitionAgentRun (the one
 *  authoritative transition function) and persist identically. */

interface AgentRunTransitionStore {
  saveAgentRun(run: AgentRun): Promise<void>;
  insertAgentRunEvent(event: Omit<AgentRunEvent, "createdAt"> & { id: string }): Promise<void>;
  audit(actor: string, action: string, resourceType: string, resourceId: string, summary: string): Promise<void>;
}

function auditSummaryFor(from: AgentRun["state"] | null, to: AgentRun["state"], reason: string | null): string {
  const base = from ? `AgentRun ${from} → ${to}` : `AgentRun created (${to})`;
  return reason ? `${base}: ${reason}` : base;
}

export async function advanceAgentRunWith(store: AgentRunTransitionStore, run: AgentRun, input: TransitionInput): Promise<AgentRun> {
  const { run: next, event } = transitionAgentRun(run, input);
  await store.saveAgentRun(next);
  await store.insertAgentRunEvent({
    id: newId("arev"),
    runId: event.runId,
    agentId: event.agentId,
    type: event.type,
    fromState: event.fromState,
    toState: event.toState,
    reason: event.reason,
    actor: event.actor,
  });
  await store.audit(input.actor ?? "system", `agent.run.${input.to.toLowerCase()}`, "agent_run", run.id, auditSummaryFor(event.fromState, event.toState, event.reason));
  return next;
}
