import { newId, isoNow } from "../domain/ids.ts";
import { redactForLog } from "../infrastructure/credentials.ts";
import { MESSAGE_PRIORITY_RANK } from "../domain/runtime-types.ts";
import type {
  AgentRun,
  MailboxStorePort,
  MessageAuthorizationPort,
  MessageDeliveryState,
  RuntimeMessage,
  RuntimeMessagePriority,
  RuntimeMessageType,
  RuntimeCheckpointKind,
} from "../domain/runtime-types.ts";

/** Thrown by send() when a MessageAuthorizationPort denies or escalates a
 *  gated message type (Phase D Slice 4.5 §17) — the message is never queued
 *  (Mailbox delivery semantics from Slice 4 are untouched; this is a send-time
 *  gate in front of them, not a change to them, per §19/§20). */
export class MessageAuthorizationError extends Error {
  readonly decision: "DENY" | "ESCALATE";
  constructor(decision: "DENY" | "ESCALATE", reason: string) {
    super(`Message not authorized (${decision}): ${reason}`);
    this.decision = decision;
    this.name = "MessageAuthorizationError";
  }
}

/** Mailbox: enqueue, prioritize, batch, and mark delivery/ack/handled for
 *  RuntimeMessages. Delivery timing is decided by the checkpoint processor
 *  (checkpoints.ts) — this module never decides *when* it is safe to interrupt
 *  a run, only *which* queued messages are eligible once a checkpoint says so
 *  (Phase D Slice 4 §36: no tool/control logic lives here). */

/** Which priorities may be delivered at each checkpoint kind (Phase D Slice 4 §38).
 *  Centralized here rather than scattered through call sites. */
const CHECKPOINT_ELIGIBLE_PRIORITIES: Record<RuntimeCheckpointKind, RuntimeMessagePriority[]> = {
  BEFORE_TOOL: ["URGENT", "HIGH"],
  AFTER_TOOL: ["URGENT", "HIGH", "NORMAL", "LOW"],
  CONTEXT_RESOLVED: ["URGENT", "HIGH", "NORMAL"],
  PLAN_COMPLETED: ["URGENT", "HIGH", "NORMAL"],
  PATCH_PREPARED: ["URGENT", "HIGH", "NORMAL"],
  TESTS_COMPLETED: ["URGENT", "HIGH", "NORMAL"],
  BEFORE_VALIDATION: ["URGENT", "HIGH"],
  VALIDATION_COMPLETED: ["URGENT", "HIGH", "NORMAL", "LOW"],
  BEFORE_COMPLETION: ["URGENT", "HIGH", "NORMAL", "LOW"],
};

/** Cap per checkpoint so a large backlog never gets dumped into context in one
 *  shot (Phase D Slice 4 §19). Excess messages simply stay QUEUED for the next
 *  eligible checkpoint. */
export const MAILBOX_BATCH_LIMIT = 5;

const RUN_SCOPED_NON_DELIVERABLE_STATES = new Set<AgentRun["state"]>(["COMPLETED", "FAILED", "CANCELLED"]);

/** Audit trails are a shared log surface, not the message itself — apply the
 *  same secret-masking used elsewhere (credentials.ts) to the excerpt we write
 *  there so a pasted token/password never lands in plain text in the audit log
 *  (Phase D Slice 4 §43). The stored RuntimeMessage.content is left untouched:
 *  the recipient still needs to read the real message. */
function redactedExcerpt(content: string, max = 120): string {
  const redacted = String(redactForLog(content));
  return redacted.length > max ? `${redacted.slice(0, max)}…` : redacted;
}

export class Mailbox {
  private readonly store: MailboxStorePort;
  /** Serializes deliverAtCheckpoint per run: it is a read-then-write over the
   *  queue (load candidates, then save each as DELIVERED), so two concurrent
   *  calls for the same run could otherwise both select and double-deliver the
   *  same message. A single agent run only ever has one checkpoint in flight
   *  at a time in practice, but this makes that guarantee explicit rather than
   *  relying on caller discipline. */
  private readonly deliveryLocks = new Map<string, Promise<unknown>>();
  /** Optional (Phase D Slice 4.5): when present, gates COMMAND/DELEGATION-type
   *  messages before they are ever queued. Absent, send() behaves exactly as
   *  Slice 4 left it — no regression to callers that predate hierarchy. */
  private readonly authorization: MessageAuthorizationPort | null;

  constructor(store: MailboxStorePort, authorization: MessageAuthorizationPort | null = null) {
    this.store = store;
    this.authorization = authorization;
  }

  private async withRunLock<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    const prior = this.deliveryLocks.get(runId) ?? Promise.resolve();
    const run = prior.then(fn, fn);
    this.deliveryLocks.set(
      runId,
      run.catch(() => {}),
    );
    return run;
  }

  async send(input: {
    /** Given by a sender that may repeat itself after an interruption: the same
     *  id is sent once. */
    id?: string;
    senderId: string;
    recipientId: string;
    type: RuntimeMessageType;
    priority?: RuntimeMessagePriority;
    content: string;
    taskId?: string | null;
    agentRunId?: string | null;
    parentMessageId?: string | null;
  }): Promise<RuntimeMessage> {
    const sent = input.id ? await this.store.loadMessage(input.id) : null;
    if (sent) return sent;
    // Send-time authorization gate (Phase D Slice 4.5 §17): only COMMAND/
    // DELEGATION-shaped messages are checked (MESSAGE_TYPE_TO_AUTHORITY_ACTION);
    // everything else is unaffected, matching Slice 4's original permissiveness.
    if (this.authorization) {
      const decision = await this.authorization.authorizeMessage({ senderId: input.senderId, recipientId: input.recipientId, type: input.type });
      if (decision && decision.decision !== "ALLOW") {
        await this.store.audit(
          input.senderId,
          "message.authorization_denied",
          "runtime_message",
          input.recipientId,
          `${input.type} from ${input.senderId} to ${input.recipientId} was not queued: ${decision.decision}${decision.decision === "DENY" ? ` (${decision.reason})` : ""}.`,
        );
        throw new MessageAuthorizationError(decision.decision, decision.decision === "DENY" ? decision.reason : "requires manager routing");
      }
    }

    const message: RuntimeMessage = {
      id: input.id ?? newId("rmsg"),
      senderId: input.senderId,
      recipientId: input.recipientId,
      type: input.type,
      priority: input.priority ?? "NORMAL",
      content: input.content,
      taskId: input.taskId ?? null,
      agentRunId: input.agentRunId ?? null,
      parentMessageId: input.parentMessageId ?? null,
      deliveryState: "QUEUED",
      createdAt: isoNow(),
      deliveredAt: null,
      acknowledgedAt: null,
      handledAt: null,
    };
    await this.store.enqueueMessage(message);
    await this.store.audit(
      input.senderId,
      "message.queued",
      "runtime_message",
      message.id,
      `${input.type} (${message.priority}) queued for ${input.recipientId}${input.agentRunId ? ` on run ${input.agentRunId}` : ""}: ${redactedExcerpt(message.content)}`,
    );
    return message;
  }

  /** Select and mark-delivered the eligible queued messages for one run at one
   *  checkpoint kind. Called by CheckpointProcessor only after control requests
   *  have been evaluated and found no PAUSE/CANCEL/TAKEOVER to apply — a
   *  non-CONTINUE outcome never reaches here (Phase D Slice 4 §11/§13). */
  async deliverAtCheckpoint(run: AgentRun, kind: RuntimeCheckpointKind): Promise<RuntimeMessage[]> {
    if (RUN_SCOPED_NON_DELIVERABLE_STATES.has(run.state)) return [];

    return this.withRunLock(run.id, async () => {
      const eligible = CHECKPOINT_ELIGIBLE_PRIORITIES[kind];
      const candidates = await this.store.loadQueuedMessagesForRun(run.agentId, run.id);
      const deliverable = candidates
        .filter((m) => eligible.includes(m.priority))
        .sort((a, b) => {
          const byPriority = MESSAGE_PRIORITY_RANK[b.priority] - MESSAGE_PRIORITY_RANK[a.priority];
          if (byPriority !== 0) return byPriority;
          return a.createdAt.localeCompare(b.createdAt); // FIFO within the same priority
        })
        .slice(0, MAILBOX_BATCH_LIMIT);

      const delivered: RuntimeMessage[] = [];
      for (const m of deliverable) {
        const next: RuntimeMessage = { ...m, deliveryState: "DELIVERED", deliveredAt: isoNow() };
        await this.store.saveMessage(next);
        await this.store.audit(
          "system",
          "message.delivered",
          "runtime_message",
          next.id,
          `${next.type} (${next.priority}) delivered to ${next.recipientId} at ${kind}.`,
        );
        delivered.push(next);
      }
      return delivered;
    });
  }

  async acknowledge(messageId: string, actor?: string): Promise<RuntimeMessage> {
    const message = await this.requireMessage(messageId);
    if (message.deliveryState === "ACKNOWLEDGED" || message.deliveryState === "HANDLED") return message; // idempotent
    if (message.deliveryState !== "DELIVERED") {
      throw new Error(`Cannot acknowledge message ${messageId}: not yet DELIVERED (state=${message.deliveryState})`);
    }
    const next: RuntimeMessage = { ...message, deliveryState: "ACKNOWLEDGED", acknowledgedAt: isoNow() };
    await this.store.saveMessage(next);
    await this.store.audit(actor ?? "system", "message.acknowledged", "runtime_message", next.id, `${next.type} acknowledged by ${next.recipientId}.`);
    return next;
  }

  async markHandled(messageId: string, actor?: string): Promise<RuntimeMessage> {
    const message = await this.requireMessage(messageId);
    if (message.deliveryState === "HANDLED") return message; // idempotent
    if (message.deliveryState !== "ACKNOWLEDGED") {
      throw new Error(`Cannot mark message ${messageId} handled: not yet ACKNOWLEDGED (state=${message.deliveryState})`);
    }
    const next: RuntimeMessage = { ...message, deliveryState: "HANDLED", handledAt: isoNow() };
    await this.store.saveMessage(next);
    await this.store.audit(actor ?? "system", "message.handled", "runtime_message", next.id, `${next.type} handled by ${next.recipientId}.`);
    return next;
  }

  async cancel(messageId: string, reason?: string, actor?: string): Promise<RuntimeMessage> {
    const message = await this.requireMessage(messageId);
    if (message.deliveryState === "CANCELLED") return message; // idempotent
    if (message.deliveryState !== "QUEUED" && message.deliveryState !== "DELIVERED") {
      throw new Error(`Cannot cancel message ${messageId}: already ${message.deliveryState}`);
    }
    const next: RuntimeMessage = { ...message, deliveryState: "CANCELLED" };
    await this.store.saveMessage(next);
    await this.store.audit(actor ?? "system", "message.cancelled", "runtime_message", next.id, reason ?? `${next.type} cancelled.`);
    return next;
  }

  private async requireMessage(id: string): Promise<RuntimeMessage> {
    const message = await this.store.loadMessage(id);
    if (!message) throw new Error(`RuntimeMessage ${id} not found`);
    return message;
  }
}

export function isTerminalDeliveryState(state: MessageDeliveryState): boolean {
  return state === "HANDLED" || state === "CANCELLED";
}
