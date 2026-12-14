import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CheckpointProcessor } from "./checkpoints.ts";
import { Mailbox } from "./mailbox.ts";
import { ToolExecutionRuntime } from "./tool-execution.ts";
import { createAgentRun } from "../domain/state-machine.ts";
import { ROLE_TOOLS } from "../domain/tools.ts";
import type {
  AgentIdentity,
  AgentRun,
  ControlStorePort,
  MailboxStorePort,
  RuntimeControlRequest,
  RuntimeMessage,
  RuntimeToolAdapter,
  ToolExecution,
  ToolExecutionStorePort,
  ToolRegistryPort,
} from "../domain/runtime-types.ts";

/** One shared in-memory backing store satisfying ControlStorePort, MailboxStorePort,
 *  and ToolExecutionStorePort at once — mirrors tool-execution-checkpoints.test.ts's
 *  approach, extended with the runtime_messages map for Slice 4. */
function fakeEnv() {
  const runs = new Map<string, AgentRun>();
  const identities = new Map<string, AgentIdentity>();
  const executions = new Map<string, ToolExecution>();
  const controlRequests = new Map<string, RuntimeControlRequest>();
  const messages = new Map<string, RuntimeMessage>();
  const auditLog: { actor: string; action: string; summary: string }[] = [];
  const adapterCalls: string[] = [];

  const toolStore: ToolExecutionStorePort = {
    async loadAgentRun(id) { return runs.get(id) ?? null; },
    async saveAgentRun(run) { runs.set(run.id, run); },
    async loadAgentIdentity(agentId) { return identities.get(agentId) ?? null; },
    async insertToolExecution(exec) { executions.set(exec.id, exec); },
    async saveToolExecution(exec) { executions.set(exec.id, exec); },
    async loadToolExecution(id) { return executions.get(id) ?? null; },
    async insertAgentRunEvent() {},
    async loadAgentCompanyId() { return "co_test"; },
    async audit(actor, action, _rt, _rid, summary) { auditLog.push({ actor, action, summary }); },
  };

  const controlStore: ControlStorePort = {
    async loadAgentRun(id) { return runs.get(id) ?? null; },
    async saveAgentRun(run) { runs.set(run.id, run); },
    async insertAgentRunEvent() {},
    async createControlRequest(r) { controlRequests.set(r.id, r); },
    async saveControlRequest(r) { controlRequests.set(r.id, r); },
    async loadPendingControlRequests(runId) {
      return [...controlRequests.values()].filter((r) => r.runId === runId && r.status === "PENDING");
    },
    async loadControlRequest(id) { return controlRequests.get(id) ?? null; },
    async audit(actor, action, _rt, _rid, summary) { auditLog.push({ actor, action, summary }); },
  };

  const mailboxStore: MailboxStorePort = {
    async loadAgentRun(id) { return runs.get(id) ?? null; },
    async enqueueMessage(m) { messages.set(m.id, m); },
    async saveMessage(m) { messages.set(m.id, m); },
    async loadMessage(id) { return messages.get(id) ?? null; },
    async loadQueuedMessagesForRun(recipientId, agentRunId) {
      return [...messages.values()].filter(
        (m) => m.recipientId === recipientId && m.deliveryState === "QUEUED" && (m.agentRunId === null || m.agentRunId === agentRunId),
      );
    },
    async audit(actor, action, _rt, _rid, summary) { auditLog.push({ actor, action, summary }); },
  };

  function spyAdapter(id: string, impl: RuntimeToolAdapter["execute"]): RuntimeToolAdapter {
    return { async execute(ctx, inp) { adapterCalls.push(id); return impl(ctx, inp); } };
  }
  const adapters = new Map<string, RuntimeToolAdapter>();
  const registry: ToolRegistryPort = { getAdapter: (toolId) => adapters.get(toolId) ?? null };

  function seedRun(agentId: string, state: AgentRun["state"] = "EXECUTING"): AgentRun {
    const run = { ...createAgentRun({ id: `run_${agentId}`, agentId }), state };
    runs.set(run.id, run);
    return run;
  }
  function seedIdentity(agentId: string, role: string, tools: string[]) {
    identities.set(agentId, { id: agentId, role, tools });
  }
  function registerAdapter(toolId: string, impl: RuntimeToolAdapter["execute"]) {
    adapters.set(toolId, spyAdapter(toolId, impl));
  }

  const mailbox = new Mailbox(mailboxStore);
  const checkpoints = new CheckpointProcessor(controlStore, mailbox);
  const runtime = new ToolExecutionRuntime(toolStore, registry, checkpoints);

  return { runtime, checkpoints, mailbox, runs, messages, auditLog, adapterCalls, seedRun, seedIdentity, registerAdapter };
}

describe("CheckpointProcessor + Mailbox — CONTINUE carries deliveredMessages", () => {
  it("a CONTINUE decision with no pending control request delivers eligible queued messages", async () => {
    const env = fakeEnv();
    const run = env.seedRun("agent_backend");
    await env.mailbox.send({ senderId: "human.pm", recipientId: "agent_backend", type: "REQUEST", priority: "HIGH", content: "please check X", agentRunId: run.id });

    const decision = await env.checkpoints.processCheckpoint(run.id, "BEFORE_TOOL");
    assert.equal(decision.action, "CONTINUE");
    if (decision.action === "CONTINUE") {
      assert.equal(decision.deliveredMessages.length, 1);
      assert.equal(decision.deliveredMessages[0].priority, "HIGH");
    }
  });

  it("a CONTINUE decision with no queued messages returns an empty deliveredMessages array", async () => {
    const env = fakeEnv();
    const run = env.seedRun("agent_backend");
    const decision = await env.checkpoints.processCheckpoint(run.id, "AFTER_TOOL");
    assert.equal(decision.action, "CONTINUE");
    if (decision.action === "CONTINUE") assert.deepEqual(decision.deliveredMessages, []);
  });
});

describe("CheckpointProcessor + Mailbox — control requests outrank messages", () => {
  it("a pending CANCEL wins over a queued URGENT message at the same checkpoint", async () => {
    const env = fakeEnv();
    const run = env.seedRun("agent_backend");
    await env.mailbox.send({ senderId: "human.pm", recipientId: "agent_backend", type: "INCIDENT", priority: "URGENT", content: "fire!", agentRunId: run.id });
    await env.checkpoints.requestCancel(run.id, "human.operator");

    const decision = await env.checkpoints.processCheckpoint(run.id, "BEFORE_TOOL");
    assert.equal(decision.action, "CANCEL");
    assert.equal(env.runs.get(run.id)?.state, "CANCELLED");

    // The message must remain QUEUED — control pre-empted delivery entirely.
    const stillQueued = [...env.messages.values()][0];
    assert.equal(stillQueued.deliveryState, "QUEUED");
  });

  it("a pending PAUSE wins over a queued HIGH message", async () => {
    const env = fakeEnv();
    const run = env.seedRun("agent_backend");
    await env.mailbox.send({ senderId: "human.pm", recipientId: "agent_backend", type: "REQUEST", priority: "HIGH", content: "please review", agentRunId: run.id });
    await env.checkpoints.requestPause(run.id, "human.operator");

    const decision = await env.checkpoints.processCheckpoint(run.id, "AFTER_TOOL");
    assert.equal(decision.action, "PAUSE");
    assert.equal([...env.messages.values()][0].deliveryState, "QUEUED");
  });
});

describe("ToolExecutionRuntime + CheckpointProcessor + Mailbox — URGENT message during a RUNNING tool", () => {
  it("a message queued while a tool is in flight is not delivered until the AFTER_TOOL checkpoint safely runs", async () => {
    const env = fakeEnv();
    const run = env.seedRun("agent_backend");
    env.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend);

    let resolveTool!: () => void;
    const toolStarted = new Promise<void>((resolve) => {
      env.registerAdapter("git.diff", async () => {
        resolve();
        await new Promise<void>((r) => { resolveTool = r; });
        return { status: "succeeded", output: "diff" };
      });
    });

    const requestPromise = env.runtime.requestTool({ runId: run.id, toolId: "git.diff", input: {} });
    await toolStarted;

    // URGENT message arrives while the tool is actively running.
    await env.mailbox.send({ senderId: "agent_qa", recipientId: "agent_backend", type: "INCIDENT", priority: "URGENT", content: "stop and look", agentRunId: run.id });
    assert.equal(env.messages.size, 1);
    assert.equal([...env.messages.values()][0].deliveryState, "QUEUED", "must not be delivered mid-flight");

    resolveTool();
    const outcome = await requestPromise;
    assert.equal(outcome.outcome, "succeeded", "the in-flight tool call completes normally, unaffected by the queued message");

    // ToolExecutionRuntime itself calls processCheckpoint("AFTER_TOOL") once the
    // tool settles, which is exactly where a message queued mid-flight becomes
    // deliverable — verify it was actually delivered by then, not before.
    const delivered = [...env.messages.values()][0];
    assert.equal(delivered.deliveryState, "DELIVERED");
    assert.equal(delivered.priority, "URGENT");
  });
});
