import { canTransition } from "../domain/state-machine.ts";
import { transitionAgentRun } from "../domain/state-machine.ts";
import { newId, isoNow } from "../domain/ids.ts";
import type { Mailbox } from "./mailbox.ts";
import type { ApprovalRuntime } from "./approval-runtime.ts";
import { CONTROL_PRIORITY } from "../domain/runtime-types.ts";
import type {
  AgentRun,
  CheckpointDecision,
  ControlAuthorizationPort,
  ControlRequestType,
  ControlStorePort,
  RuntimeCheckpointKind,
  RuntimeControlRequest,
} from "../domain/runtime-types.ts";

const CONTROL_TYPE_TO_AUTHORITY_ACTION = {
  PAUSE: "AGENT_PAUSE",
  CANCEL: "AGENT_CANCEL",
  TAKEOVER: "AGENT_TAKEOVER",
} as const;

/** The checkpoint processor: the one place a pending pause/cancel/takeover request
 *  is actually evaluated and, if the current AgentRun state allows it, applied.
 *  Cooperative by construction — it is only ever invoked by runtime code that has
 *  already reached a safe point (before/after a tool call, between lifecycle
 *  stages), never mid-atomic-operation (Phase D Slice 3 §2/§61).
 *
 *  An optional Mailbox (Phase D Slice 4) is consulted only after control
 *  requests are resolved to CONTINUE — messages never outrank pause/cancel/
 *  takeover, and are never delivered alongside a non-CONTINUE outcome (§11/§13). */

function pickHighestPriority(requests: RuntimeControlRequest[]): RuntimeControlRequest | null {
  if (!requests.length) return null;
  return [...requests].sort((a, b) => CONTROL_PRIORITY[b.type] - CONTROL_PRIORITY[a.type])[0];
}

/** Target AgentRunState for a given control request type, given the graph only
 *  supports PAUSED from EXECUTING today (Phase D Slice 3 §9) — TAKEOVER reuses
 *  the same PAUSED state with a metadata marker rather than a new top-level state. */
function targetStateFor(type: ControlRequestType): AgentRun["state"] {
  if (type === "CANCEL") return "CANCELLED";
  return "PAUSED"; // PAUSE and TAKEOVER both land on PAUSED; distinguished by metadata.controlMode
}

export class CheckpointProcessor {
  private readonly store: ControlStorePort;
  private readonly mailbox: Mailbox | null;
  /** Optional (Phase D Slice 4.5 §31/§32): gates RuntimeControlRequest creation
   *  only — never checkpoint application, which remains exactly the cooperative
   *  Slice 3 mechanism. Absent, requestControl behaves exactly as Slice 3 left
   *  it (no regression to callers that predate hierarchy). */
  private readonly authorization: ControlAuthorizationPort | null;
  /** Optional (Phase D Slice 6 §21): when a pending CANCEL is applied here,
   *  any still-PENDING ApprovalRequest for this run is cancelled too — a
   *  stray later decision on an orphaned approval must never resume a tool
   *  for a run that no longer exists in an executable sense. Absent, CANCEL
   *  application behaves exactly as Slice 3 left it. */
  private readonly approvals: ApprovalRuntime | null;

  constructor(store: ControlStorePort, mailbox: Mailbox | null = null, authorization: ControlAuthorizationPort | null = null, approvals: ApprovalRuntime | null = null) {
    this.store = store;
    this.mailbox = mailbox;
    this.authorization = authorization;
    this.approvals = approvals;
  }

  async requestControl(runId: string, type: ControlRequestType, requestedBy: string, reason?: string): Promise<RuntimeControlRequest> {
    const run = await this.store.loadAgentRun(runId);
    if (!run) throw new Error(`AgentRun ${runId} not found`);

    // "system" is the runtime's own privileged actor (used elsewhere in this
    // file for e.g. rejecting stale pending requests) — a RuntimeSupervisor
    // intervention (Phase D Slice 7 §15/§16) is a policy-driven, already-
    // authorized decision, not an external actor issuing a command, so it is
    // exempt from the authority check the way "system" already is elsewhere.
    if (this.authorization && requestedBy !== "system") {
      const decision = await this.authorization.authorizeControl({ requestedBy, targetAgentId: run.agentId, action: CONTROL_TYPE_TO_AUTHORITY_ACTION[type] });
      if (decision.decision !== "ALLOW") {
        const denied: RuntimeControlRequest = {
          id: newId("rctl"),
          runId,
          type,
          status: "REJECTED",
          requestedBy,
          reason: reason ?? null,
          requestedAt: isoNow(),
          appliedAt: isoNow(),
        };
        await this.store.createControlRequest(denied);
        await this.store.audit(
          requestedBy,
          `agent.run.${type.toLowerCase()}_rejected`,
          "agent_run",
          runId,
          `Not authorized: ${decision.decision}${decision.decision === "DENY" ? ` (${decision.reason})` : ""}.`,
        );
        return denied;
      }
    }

    const pending = await this.store.loadPendingControlRequests(runId);

    // Idempotency: an identical pending request already covers this — return it
    // rather than creating a duplicate (Phase D Slice 3 §11).
    const existing = pending.find((r) => r.type === type);
    if (existing) return existing;

    // CANCEL supersedes any pending PAUSE/TAKEOVER outright (Phase D Slice 3 §8/§12) —
    // mark the weaker request SUPERSEDED so it never independently applies later.
    if (type === "CANCEL") {
      for (const weaker of pending) {
        if (weaker.type !== "CANCEL") {
          await this.store.saveControlRequest({ ...weaker, status: "SUPERSEDED", appliedAt: isoNow() });
        }
      }
    } else if (pending.some((r) => r.type === "CANCEL")) {
      // A cancel is already pending; a later pause/takeover cannot outrank it.
      // Record it as rejected immediately rather than silently dropping the request.
      const rejected: RuntimeControlRequest = {
        id: newId("rctl"),
        runId,
        type,
        status: "REJECTED",
        requestedBy,
        reason: reason ?? null,
        requestedAt: isoNow(),
        appliedAt: isoNow(),
      };
      await this.store.createControlRequest(rejected);
      await this.store.audit(requestedBy, `agent.run.${type.toLowerCase()}_rejected`, "agent_run", runId, "A cancel is already pending; it outranks this request.");
      return rejected;
    }

    if (TERMINAL(run.state)) {
      const rejected: RuntimeControlRequest = {
        id: newId("rctl"),
        runId,
        type,
        status: "REJECTED",
        requestedBy,
        reason: reason ?? null,
        requestedAt: isoNow(),
        appliedAt: isoNow(),
      };
      await this.store.createControlRequest(rejected);
      await this.store.audit(requestedBy, `agent.run.${type.toLowerCase()}_rejected`, "agent_run", runId, `AgentRun is already ${run.state}; cannot ${type.toLowerCase()}.`);
      return rejected;
    }

    // Already in the requested target state (e.g. PAUSE against an already-PAUSED
    // run) — apply as an immediate no-op rather than leaving a request pending
    // forever with nothing left to transition into (Phase D Slice 3 §11).
    if (run.state === targetStateFor(type)) {
      const noop: RuntimeControlRequest = {
        id: newId("rctl"),
        runId,
        type,
        status: "APPLIED",
        requestedBy,
        reason: reason ?? null,
        requestedAt: isoNow(),
        appliedAt: isoNow(),
      };
      await this.store.createControlRequest(noop);
      await this.store.audit(requestedBy, `agent.run.${type.toLowerCase()}_applied`, "agent_run", runId, `AgentRun is already ${run.state}; no-op.`);
      return noop;
    }

    const request: RuntimeControlRequest = {
      id: newId("rctl"),
      runId,
      type,
      status: "PENDING",
      requestedBy,
      reason: reason ?? null,
      requestedAt: isoNow(),
      appliedAt: null,
    };
    await this.store.createControlRequest(request);
    await this.store.audit(requestedBy, `agent.run.${type.toLowerCase()}_requested`, "agent_run", runId, reason ?? `${type} requested.`);
    return request;
  }

  requestPause(runId: string, requestedBy: string, reason?: string) {
    return this.requestControl(runId, "PAUSE", requestedBy, reason);
  }
  requestCancel(runId: string, requestedBy: string, reason?: string) {
    return this.requestControl(runId, "CANCEL", requestedBy, reason);
  }
  requestTakeover(runId: string, requestedBy: string, reason?: string) {
    return this.requestControl(runId, "TAKEOVER", requestedBy, reason);
  }

  /** Called by runtime code at a safe checkpoint. Reloads the run fresh, picks the
   *  highest-priority pending request, and applies it only if the current state
   *  actually supports that transition — otherwise the request stays PENDING for
   *  the next checkpoint (Phase D Slice 3 §9's documented PAUSED-from-EXECUTING-only
   *  limitation is preserved here rather than papered over). */
  async processCheckpoint(runId: string, kind: RuntimeCheckpointKind): Promise<CheckpointDecision> {
    const run = await this.store.loadAgentRun(runId);
    if (!run) return { action: "CONTINUE", deliveredMessages: [] };

    if (TERMINAL(run.state)) {
      // A terminal transition raced ahead of any pending control — resolve any
      // still-pending requests as rejected so they don't linger forever (Phase D
      // Slice 3 §31/§32: terminal state wins, history is not rewritten).
      const pending = await this.store.loadPendingControlRequests(runId);
      for (const p of pending) {
        await this.store.saveControlRequest({ ...p, status: "REJECTED", appliedAt: isoNow() });
        await this.store.audit("system", `agent.run.${p.type.toLowerCase()}_rejected`, "agent_run", runId, `Run reached ${run.state} before the request could apply.`);
      }
      return { action: "CONTINUE", deliveredMessages: [] };
    }

    const pending = await this.store.loadPendingControlRequests(runId);
    const winner = pickHighestPriority(pending);
    if (!winner) return { action: "CONTINUE", deliveredMessages: await this.deliverMessages(run, kind) };

    const target = targetStateFor(winner.type);
    if (!canTransition(run.state, target)) {
      // Not resolvable from this state yet (e.g. a pending PAUSE evaluated while
      // still RESOLVING_CONTEXT — the graph only allows PAUSED from EXECUTING).
      // Leave it PENDING; a later checkpoint from a state that does allow it will
      // apply it. This is a documented limitation, not a silent drop.
      // A pending-but-not-yet-applicable control request still outranks messages
      // (Phase D Slice 4 §11) — no mailbox delivery here either.
      return { action: "CONTINUE", deliveredMessages: [] };
    }

    const { run: next } = transitionAgentRun(run, {
      to: target,
      reason: winner.reason ?? `${winner.type} applied at ${kind}`,
      actor: winner.requestedBy,
      patch: winner.type === "TAKEOVER" ? { metadata: { ...run.metadata, controlMode: "human" } } : undefined,
    });
    await this.store.saveAgentRun(next);
    await this.store.insertAgentRunEvent({
      id: newId("arev"),
      runId,
      agentId: run.agentId,
      type: "agent.run.state_changed",
      fromState: run.state,
      toState: target,
      reason: winner.reason,
      actor: winner.requestedBy,
    });
    await this.store.saveControlRequest({ ...winner, status: "APPLIED", appliedAt: isoNow() });
    await this.store.audit(winner.requestedBy, `agent.run.${winner.type.toLowerCase()}_applied`, "agent_run", runId, `${winner.type} applied at ${kind} checkpoint.`);
    await this.store.audit("system", "agent.run.checkpoint", "agent_run", runId, `Checkpoint ${kind}: ${winner.type} applied.`);

    if (winner.type === "CANCEL" && this.approvals) {
      await this.approvals.cancelPendingForRun(runId, "system");
    }

    const action = winner.type === "CANCEL" ? "CANCEL" : winner.type === "TAKEOVER" ? "TAKEOVER" : "PAUSE";
    return { action, requestId: winner.id } as CheckpointDecision;
  }

  private async deliverMessages(run: AgentRun, kind: RuntimeCheckpointKind) {
    if (!this.mailbox) return [];
    return this.mailbox.deliverAtCheckpoint(run, kind);
  }
}

function TERMINAL(state: AgentRun["state"]): boolean {
  return state === "COMPLETED" || state === "FAILED" || state === "CANCELLED";
}
