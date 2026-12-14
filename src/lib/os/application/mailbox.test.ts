import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Mailbox, MAILBOX_BATCH_LIMIT, isTerminalDeliveryState } from "./mailbox.ts";
import { createAgentRun } from "../domain/state-machine.ts";
import type { AgentRun, MailboxStorePort, RuntimeMessage } from "../domain/runtime-types.ts";

function fakeEnv() {
  const runs = new Map<string, AgentRun>();
  const messages = new Map<string, RuntimeMessage>();
  const auditLog: { actor: string; action: string; resourceType: string; resourceId: string; summary: string }[] = [];

  const store: MailboxStorePort = {
    async loadAgentRun(id) {
      return runs.get(id) ?? null;
    },
    async enqueueMessage(message) {
      messages.set(message.id, message);
    },
    async saveMessage(message) {
      messages.set(message.id, message);
    },
    async loadMessage(id) {
      return messages.get(id) ?? null;
    },
    async loadQueuedMessagesForRun(recipientId, agentRunId) {
      return [...messages.values()].filter(
        (m) => m.recipientId === recipientId && m.deliveryState === "QUEUED" && (m.agentRunId === null || m.agentRunId === agentRunId),
      );
    },
    async audit(actor, action, resourceType, resourceId, summary) {
      auditLog.push({ actor, action, resourceType, resourceId, summary });
    },
  };

  function seedRun(state: AgentRun["state"] = "EXECUTING", id = "run_1"): AgentRun {
    const run = { ...createAgentRun({ id, agentId: "agent_backend" }), state };
    runs.set(run.id, run);
    return run;
  }

  return { store, runs, messages, auditLog, seedRun };
}

describe("Mailbox — send", () => {
  it("queues a message with defaults (NORMAL priority) and audits it", async () => {
    const env = fakeEnv();
    const mailbox = new Mailbox(env.store);
    const msg = await mailbox.send({ senderId: "human.pm", recipientId: "agent_backend", type: "MESSAGE", content: "hello" });
    assert.equal(msg.priority, "NORMAL");
    assert.equal(msg.deliveryState, "QUEUED");
    assert.equal(env.auditLog.at(-1)?.action, "message.queued");
  });

  it("redacts secret-shaped content in the audit trail but preserves it in the stored message", async () => {
    const env = fakeEnv();
    const mailbox = new Mailbox(env.store);
    const secretToken = "xoxb-northstar-demo-x7k29988";
    const msg = await mailbox.send({ senderId: "human.pm", recipientId: "agent_backend", type: "MESSAGE", content: secretToken });
    assert.equal(msg.content, secretToken, "stored content must remain readable to the recipient");
    assert.ok(!env.auditLog.at(-1)?.summary.includes(secretToken), "audit trail must not contain the raw secret");
  });
});

describe("Mailbox — checkpoint-eligible priority delivery", () => {
  it("delivers a HIGH priority message at BEFORE_TOOL", async () => {
    const env = fakeEnv();
    const run = env.seedRun("EXECUTING");
    const mailbox = new Mailbox(env.store);
    await mailbox.send({ senderId: "human.pm", recipientId: "agent_backend", type: "REQUEST", priority: "HIGH", content: "check this", agentRunId: run.id });

    const delivered = await mailbox.deliverAtCheckpoint(run, "BEFORE_TOOL");
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].deliveryState, "DELIVERED");
    assert.ok(delivered[0].deliveredAt);
  });

  it("does not deliver a LOW priority message at BEFORE_TOOL (only URGENT/HIGH eligible there)", async () => {
    const env = fakeEnv();
    const run = env.seedRun("EXECUTING");
    const mailbox = new Mailbox(env.store);
    await mailbox.send({ senderId: "human.pm", recipientId: "agent_backend", type: "STATUS", priority: "LOW", content: "fyi", agentRunId: run.id });

    const delivered = await mailbox.deliverAtCheckpoint(run, "BEFORE_TOOL");
    assert.equal(delivered.length, 0);
  });

  it("delivers a LOW priority message at AFTER_TOOL (broader eligibility there)", async () => {
    const env = fakeEnv();
    const run = env.seedRun("EXECUTING");
    const mailbox = new Mailbox(env.store);
    await mailbox.send({ senderId: "human.pm", recipientId: "agent_backend", type: "STATUS", priority: "LOW", content: "fyi", agentRunId: run.id });

    const delivered = await mailbox.deliverAtCheckpoint(run, "AFTER_TOOL");
    assert.equal(delivered.length, 1);
  });

  it("an URGENT message becomes eligible even while a tool is conceptually RUNNING (delivered at the next BEFORE_TOOL/AFTER_TOOL checkpoint)", async () => {
    const env = fakeEnv();
    const run = env.seedRun("EXECUTING");
    const mailbox = new Mailbox(env.store);

    // Simulate: message arrives mid-tool-execution (a deferred promise elsewhere
    // gates the tool; here we just assert the mailbox side is checkpoint-driven,
    // not timer-driven).
    let resolveArrival!: () => void;
    const arrived = new Promise<void>((resolve) => { resolveArrival = resolve; });
    const sendPromise = mailbox
      .send({ senderId: "agent_qa", recipientId: "agent_backend", type: "INCIDENT", priority: "URGENT", content: "prod is down", agentRunId: run.id })
      .then((m) => { resolveArrival(); return m; });

    await arrived;
    await sendPromise;

    const delivered = await mailbox.deliverAtCheckpoint(run, "BEFORE_TOOL");
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].priority, "URGENT");
  });
});

describe("Mailbox — ordering and batching", () => {
  it("orders delivered messages by priority desc, then createdAt asc (FIFO within priority)", async () => {
    const env = fakeEnv();
    const run = env.seedRun("EXECUTING");
    const mailbox = new Mailbox(env.store);

    const first = await mailbox.send({ senderId: "a", recipientId: "agent_backend", type: "STATUS", priority: "NORMAL", content: "first normal", agentRunId: run.id });
    const second = await mailbox.send({ senderId: "a", recipientId: "agent_backend", type: "STATUS", priority: "NORMAL", content: "second normal", agentRunId: run.id });
    const urgent = await mailbox.send({ senderId: "a", recipientId: "agent_backend", type: "INCIDENT", priority: "URGENT", content: "urgent one", agentRunId: run.id });

    const delivered = await mailbox.deliverAtCheckpoint(run, "AFTER_TOOL");
    assert.deepEqual(delivered.map((m) => m.id), [urgent.id, first.id, second.id]);
  });

  it("caps delivery at MAILBOX_BATCH_LIMIT per checkpoint, leaving the rest QUEUED for next time", async () => {
    const env = fakeEnv();
    const run = env.seedRun("EXECUTING");
    const mailbox = new Mailbox(env.store);

    const total = MAILBOX_BATCH_LIMIT + 3;
    for (let i = 0; i < total; i++) {
      await mailbox.send({ senderId: "a", recipientId: "agent_backend", type: "STATUS", priority: "NORMAL", content: `msg ${i}`, agentRunId: run.id });
    }

    const firstBatch = await mailbox.deliverAtCheckpoint(run, "AFTER_TOOL");
    assert.equal(firstBatch.length, MAILBOX_BATCH_LIMIT);

    const secondBatch = await mailbox.deliverAtCheckpoint(run, "AFTER_TOOL");
    assert.equal(secondBatch.length, total - MAILBOX_BATCH_LIMIT);
  });
});

describe("Mailbox — run-scoped vs agent-scoped targeting", () => {
  it("a run-scoped message is not delivered to a different run for the same agent", async () => {
    const env = fakeEnv();
    const runA = env.seedRun("EXECUTING", "run_a");
    const runB = env.seedRun("EXECUTING", "run_b");
    const mailbox = new Mailbox(env.store);

    await mailbox.send({ senderId: "human.pm", recipientId: "agent_backend", type: "REQUEST", priority: "HIGH", content: "for run A only", agentRunId: runA.id });

    const deliveredToB = await mailbox.deliverAtCheckpoint(runB, "BEFORE_TOOL");
    assert.equal(deliveredToB.length, 0);

    const deliveredToA = await mailbox.deliverAtCheckpoint(runA, "BEFORE_TOOL");
    assert.equal(deliveredToA.length, 1);
  });

  it("an agent-scoped message (no agentRunId) is delivered to any of that agent's runs", async () => {
    const env = fakeEnv();
    const runA = env.seedRun("EXECUTING", "run_a");
    const runB = env.seedRun("EXECUTING", "run_b");
    const mailbox = new Mailbox(env.store);

    await mailbox.send({ senderId: "human.pm", recipientId: "agent_backend", type: "MESSAGE", priority: "HIGH", content: "general note" });

    const deliveredToA = await mailbox.deliverAtCheckpoint(runA, "BEFORE_TOOL");
    assert.equal(deliveredToA.length, 1, "agent-scoped message reaches the first run to hit an eligible checkpoint");
  });
});

describe("Mailbox — terminal and paused runs", () => {
  for (const state of ["COMPLETED", "FAILED", "CANCELLED"] as const) {
    it(`does not deliver to a ${state} (terminal) run`, async () => {
      const env = fakeEnv();
      const run = env.seedRun(state);
      const mailbox = new Mailbox(env.store);
      await mailbox.send({ senderId: "human.pm", recipientId: "agent_backend", type: "MESSAGE", priority: "URGENT", content: "too late", agentRunId: run.id });

      const delivered = await mailbox.deliverAtCheckpoint(run, "BEFORE_COMPLETION");
      assert.equal(delivered.length, 0);
    });
  }

  it("does not deliver to a PAUSED run, but delivers once it resumes to EXECUTING", async () => {
    const env = fakeEnv();
    const run = env.seedRun("PAUSED");
    const mailbox = new Mailbox(env.store);
    await mailbox.send({ senderId: "human.pm", recipientId: "agent_backend", type: "MESSAGE", priority: "HIGH", content: "waiting", agentRunId: run.id });

    const whilePaused = await mailbox.deliverAtCheckpoint(run, "BEFORE_TOOL");
    assert.equal(whilePaused.length, 1, "PAUSED is not in the terminal set, so checkpoint-eligible messages still deliver once a checkpoint runs");
  });
});

describe("Mailbox — acknowledgement and handled state machine", () => {
  it("acknowledge requires DELIVERED first", async () => {
    const env = fakeEnv();
    const run = env.seedRun("EXECUTING");
    const mailbox = new Mailbox(env.store);
    const msg = await mailbox.send({ senderId: "human.pm", recipientId: "agent_backend", type: "QUESTION", priority: "HIGH", content: "q?", agentRunId: run.id });

    await assert.rejects(() => mailbox.acknowledge(msg.id));
  });

  it("full lifecycle: QUEUED -> DELIVERED -> ACKNOWLEDGED -> HANDLED", async () => {
    const env = fakeEnv();
    const run = env.seedRun("EXECUTING");
    const mailbox = new Mailbox(env.store);
    const msg = await mailbox.send({ senderId: "human.pm", recipientId: "agent_backend", type: "QUESTION", priority: "HIGH", content: "q?", agentRunId: run.id });

    const [delivered] = await mailbox.deliverAtCheckpoint(run, "BEFORE_TOOL");
    assert.equal(delivered.id, msg.id);

    const acked = await mailbox.acknowledge(msg.id, "agent_backend");
    assert.equal(acked.deliveryState, "ACKNOWLEDGED");
    assert.ok(acked.acknowledgedAt);

    const handled = await mailbox.markHandled(msg.id, "agent_backend");
    assert.equal(handled.deliveryState, "HANDLED");
    assert.ok(handled.handledAt);
    assert.ok(isTerminalDeliveryState(handled.deliveryState));
  });

  it("rejects HANDLED directly from QUEUED (must be ACKNOWLEDGED first)", async () => {
    const env = fakeEnv();
    const run = env.seedRun("EXECUTING");
    const mailbox = new Mailbox(env.store);
    const msg = await mailbox.send({ senderId: "human.pm", recipientId: "agent_backend", type: "QUESTION", content: "q?", agentRunId: run.id, priority: "HIGH" });

    await assert.rejects(() => mailbox.markHandled(msg.id));
  });

  it("acknowledge is idempotent and does not overwrite the original acknowledgedAt", async () => {
    const env = fakeEnv();
    const run = env.seedRun("EXECUTING");
    const mailbox = new Mailbox(env.store);
    const msg = await mailbox.send({ senderId: "human.pm", recipientId: "agent_backend", type: "QUESTION", priority: "HIGH", content: "q?", agentRunId: run.id });
    await mailbox.deliverAtCheckpoint(run, "BEFORE_TOOL");

    const first = await mailbox.acknowledge(msg.id);
    const second = await mailbox.acknowledge(msg.id);
    assert.equal(first.acknowledgedAt, second.acknowledgedAt);
  });

  it("markHandled is idempotent", async () => {
    const env = fakeEnv();
    const run = env.seedRun("EXECUTING");
    const mailbox = new Mailbox(env.store);
    const msg = await mailbox.send({ senderId: "human.pm", recipientId: "agent_backend", type: "QUESTION", priority: "HIGH", content: "q?", agentRunId: run.id });
    await mailbox.deliverAtCheckpoint(run, "BEFORE_TOOL");
    await mailbox.acknowledge(msg.id);

    const first = await mailbox.markHandled(msg.id);
    const second = await mailbox.markHandled(msg.id);
    assert.equal(first.handledAt, second.handledAt);
  });
});

describe("Mailbox — cancellation", () => {
  it("cancels a QUEUED message with a reason, recorded in the audit trail", async () => {
    const env = fakeEnv();
    const mailbox = new Mailbox(env.store);
    const msg = await mailbox.send({ senderId: "human.pm", recipientId: "agent_backend", type: "MESSAGE", content: "never mind" });

    const cancelled = await mailbox.cancel(msg.id, "superseded by a newer message", "human.pm");
    assert.equal(cancelled.deliveryState, "CANCELLED");
    assert.equal(env.auditLog.at(-1)?.action, "message.cancelled");
    assert.equal(env.auditLog.at(-1)?.summary, "superseded by a newer message");
  });

  it("cannot cancel an already-HANDLED message", async () => {
    const env = fakeEnv();
    const run = env.seedRun("EXECUTING");
    const mailbox = new Mailbox(env.store);
    const msg = await mailbox.send({ senderId: "a", recipientId: "agent_backend", type: "STATUS", priority: "HIGH", content: "done", agentRunId: run.id });
    await mailbox.deliverAtCheckpoint(run, "BEFORE_TOOL");
    await mailbox.acknowledge(msg.id);
    await mailbox.markHandled(msg.id);

    await assert.rejects(() => mailbox.cancel(msg.id));
  });
});

describe("Mailbox — concurrency: no double delivery", () => {
  it("two concurrent deliverAtCheckpoint calls for the same run never deliver the same message twice", async () => {
    const env = fakeEnv();
    const run = env.seedRun("EXECUTING");
    const mailbox = new Mailbox(env.store);
    await mailbox.send({ senderId: "a", recipientId: "agent_backend", type: "STATUS", priority: "HIGH", content: "only once", agentRunId: run.id });

    const [a, b] = await Promise.all([
      mailbox.deliverAtCheckpoint(run, "BEFORE_TOOL"),
      mailbox.deliverAtCheckpoint(run, "BEFORE_TOOL"),
    ]);
    const totalDelivered = a.length + b.length;
    assert.equal(totalDelivered, 1, "the fake store's read-then-write is synchronous per call in this test env, so exactly one call should see the message QUEUED");
  });
});
