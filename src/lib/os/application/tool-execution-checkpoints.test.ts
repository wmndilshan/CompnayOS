import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CheckpointProcessor } from "./checkpoints.ts";
import { ToolExecutionRuntime } from "./tool-execution.ts";
import { createAgentRun } from "../domain/state-machine.ts";
import { ROLE_TOOLS } from "../domain/tools.ts";
import type {
  AgentIdentity,
  AgentRun,
  ControlStorePort,
  RuntimeControlRequest,
  RuntimeToolAdapter,
  ToolExecution,
  ToolExecutionStorePort,
  ToolRegistryPort,
} from "../domain/runtime-types.ts";

/** Shared fake backing both ToolExecutionStorePort and ControlStorePort — the two
 *  ports overlap enough (loadAgentRun/saveAgentRun/audit) that one in-memory map
 *  set correctly exercises the real BEFORE_TOOL/AFTER_TOOL checkpoint wiring. */
function fakeEnv() {
  const runs = new Map<string, AgentRun>();
  const identities = new Map<string, AgentIdentity>();
  const executions = new Map<string, ToolExecution>();
  const controlRequests = new Map<string, RuntimeControlRequest>();
  const auditLog: { actor: string; action: string; summary: string }[] = [];
  const adapterCalls: string[] = [];

  const toolStore: ToolExecutionStorePort = {
    async loadAgentRun(id) {
      return runs.get(id) ?? null;
    },
    async saveAgentRun(run) {
      runs.set(run.id, run);
    },
    async loadAgentIdentity(agentId) {
      return identities.get(agentId) ?? null;
    },
    async insertToolExecution(exec) {
      executions.set(exec.id, exec);
    },
    async saveToolExecution(exec) {
      executions.set(exec.id, exec);
    },
    async loadToolExecution(id) {
      return executions.get(id) ?? null;
    },
    async insertAgentRunEvent() {},
    async loadAgentCompanyId() {
      return "co_test";
    },
    async audit(actor, action, _resourceType, _resourceId, summary) {
      auditLog.push({ actor, action, summary });
    },
  };

  const controlStore: ControlStorePort = {
    async loadAgentRun(id) {
      return runs.get(id) ?? null;
    },
    async saveAgentRun(run) {
      runs.set(run.id, run);
    },
    async insertAgentRunEvent() {
      /* not needed for these tests */
    },
    async createControlRequest(r) {
      controlRequests.set(r.id, r);
    },
    async saveControlRequest(r) {
      controlRequests.set(r.id, r);
    },
    async loadPendingControlRequests(runId) {
      return [...controlRequests.values()].filter((r) => r.runId === runId && r.status === "PENDING");
    },
    async loadControlRequest(id) {
      return controlRequests.get(id) ?? null;
    },
    async audit(actor, action, _resourceType, _resourceId, summary) {
      auditLog.push({ actor, action, summary });
    },
  };

  function spyAdapter(id: string, impl: RuntimeToolAdapter["execute"]): RuntimeToolAdapter {
    return {
      async execute(ctx, inp) {
        adapterCalls.push(id);
        return impl(ctx, inp);
      },
    };
  }
  const adapters = new Map<string, RuntimeToolAdapter>();
  const registry: ToolRegistryPort = {
    getAdapter(toolId) {
      return adapters.get(toolId) ?? null;
    },
  };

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

  const checkpoints = new CheckpointProcessor(controlStore);
  const runtime = new ToolExecutionRuntime(toolStore, registry, checkpoints);

  return { runtime, checkpoints, runs, auditLog, adapterCalls, seedRun, seedIdentity, registerAdapter };
}

describe("ToolExecutionRuntime + CheckpointProcessor — BEFORE_TOOL prevents execution", () => {
  it("a pending cancel is honored at BEFORE_TOOL; the tool adapter is never invoked", async () => {
    const env = fakeEnv();
    env.seedRun("agent_backend");
    env.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend);
    env.registerAdapter("git.diff", async () => ({ status: "succeeded", output: "x" }));

    await env.checkpoints.requestCancel("run_agent_backend", "human.operator");
    const outcome = await env.runtime.requestTool({ runId: "run_agent_backend", toolId: "git.diff", input: {} });

    assert.equal(outcome.outcome, "cancelled");
    assert.deepEqual(env.adapterCalls, [], "tool must never execute once cancel is pending at BEFORE_TOOL");
    assert.equal(env.runs.get("run_agent_backend")?.state, "CANCELLED");
  });

  it("a pending pause is honored at BEFORE_TOOL; run becomes PAUSED and the tool never runs", async () => {
    const env = fakeEnv();
    env.seedRun("agent_backend");
    env.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend);
    env.registerAdapter("git.diff", async () => ({ status: "succeeded", output: "x" }));

    await env.checkpoints.requestPause("run_agent_backend", "human.operator");
    const outcome = await env.runtime.requestTool({ runId: "run_agent_backend", toolId: "git.diff", input: {} });

    assert.equal(outcome.outcome, "cancelled", "the specific tool call is cancelled even though the run is paused, not failed");
    assert.deepEqual(env.adapterCalls, []);
    assert.equal(env.runs.get("run_agent_backend")?.state, "PAUSED");
  });
});

describe("ToolExecutionRuntime + CheckpointProcessor — AFTER_TOOL applies a pending pause safely", () => {
  it("a pause requested while a tool is already RUNNING is applied only after it safely completes", async () => {
    const env = fakeEnv();
    env.seedRun("agent_backend");
    env.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend);

    let resolveTool!: () => void;
    const toolStarted = new Promise<void>((resolve) => {
      env.registerAdapter("git.diff", async () => {
        resolve();
        // Wait until the test explicitly lets the tool finish, simulating
        // "pause arrives while the tool is logically in flight" without flaky timers.
        await new Promise<void>((r) => {
          resolveTool = r;
        });
        return { status: "succeeded", output: "diff" };
      });
    });

    const requestPromise = env.runtime.requestTool({ runId: "run_agent_backend", toolId: "git.diff", input: {} });
    await toolStarted;

    // Pause requested while the tool is actively running.
    await env.checkpoints.requestPause("run_agent_backend", "human.operator");
    assert.equal(env.runs.get("run_agent_backend")?.state, "EXECUTING", "must not be paused mid-flight");

    resolveTool();
    const outcome = await requestPromise;

    assert.equal(outcome.outcome, "succeeded", "the in-flight tool call completes normally");
    assert.equal(env.runs.get("run_agent_backend")?.state, "PAUSED", "pause applies at the AFTER_TOOL checkpoint");
  });
});

describe("ToolExecutionRuntime + CheckpointProcessor — AgentRun.step wiring", () => {
  it("step becomes RUNNING_TOOL while the tool executes and is restored after", async () => {
    const env = fakeEnv();
    const run = env.seedRun("agent_backend");
    run.step = "READING";
    env.runs.set(run.id, run);
    env.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend);

    let stepDuringExecution: AgentRun["step"] | undefined;
    env.registerAdapter("git.diff", async () => {
      stepDuringExecution = env.runs.get("run_agent_backend")?.step;
      return { status: "succeeded", output: "x" };
    });

    await env.runtime.requestTool({ runId: "run_agent_backend", toolId: "git.diff", input: {} });

    assert.equal(stepDuringExecution, "RUNNING_TOOL");
    assert.equal(env.runs.get("run_agent_backend")?.step, "READING", "step is restored to its prior value after the tool finishes");
  });
});

describe("ToolExecutionRuntime without a CheckpointProcessor — unchanged Slice 2 behavior", () => {
  it("tool execution still works exactly as before when no checkpoint processor is supplied", async () => {
    const env = fakeEnv();
    env.seedRun("agent_backend");
    env.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend);
    env.registerAdapter("git.diff", async () => ({ status: "succeeded", output: "x" }));

    const bareRuntime = new (await import("./tool-execution.ts")).ToolExecutionRuntime(
      {
        loadAgentRun: async (id) => env.runs.get(id) ?? null,
        saveAgentRun: async (run) => {
          env.runs.set(run.id, run);
        },
        loadAgentIdentity: async (agentId) => (agentId === "agent_backend" ? { id: agentId, role: "Backend Engineer", tools: ROLE_TOOLS.backend } : null),
        insertToolExecution: async () => {},
        saveToolExecution: async () => {},
        loadToolExecution: async () => null,
        insertAgentRunEvent: async () => {},
        loadAgentCompanyId: async () => "co_test",
        audit: async () => {},
      },
      { getAdapter: (id) => (id === "git.diff" ? { execute: async () => ({ status: "succeeded", output: "x" }) } : null) },
    );

    const outcome = await bareRuntime.requestTool({ runId: "run_agent_backend", toolId: "git.diff", input: {} });
    assert.equal(outcome.outcome, "succeeded");
  });
});
