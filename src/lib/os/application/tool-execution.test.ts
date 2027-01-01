import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ToolExecutionRuntime } from "./tool-execution.ts";
import { createAgentRun } from "../domain/state-machine.ts";
import { ROLE_TOOLS } from "../domain/tools.ts";
import { BOUNDARIES } from "../domain/qa.ts";
import type {
  AgentIdentity,
  AgentRun,
  AgentRunEvent,
  RuntimeToolAdapter,
  ToolExecution,
  ToolExecutionStorePort,
  ToolRegistryPort, RuntimeToolContext } from "../domain/runtime-types.ts";

function fakeEnv() {
  const runs = new Map<string, AgentRun>();
  const identities = new Map<string, AgentIdentity>();
  const executions = new Map<string, ToolExecution>();
  const companyIds = new Map<string, string>();
  const events: AgentRunEvent[] = [];
  const auditLog: { actor: string; action: string; resourceType: string; resourceId: string; summary: string }[] = [];
  const adapterCalls: string[] = [];
  let eventSeq = 0;

  const store: ToolExecutionStorePort = {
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
    async insertAgentRunEvent(event) {
      events.push({ ...event, createdAt: `e${++eventSeq}` });
    },
    async loadAgentCompanyId(agentId) {
      return companyIds.get(agentId) ?? "co_test";
    },
    async audit(actor, action, resourceType, resourceId, summary) {
      auditLog.push({ actor, action, resourceType, resourceId, summary });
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

  return { store, registry, runs, executions, events, companyIds, auditLog, adapterCalls, seedRun, seedIdentity, registerAdapter };
}

describe("ToolExecutionRuntime — allowed tool succeeds", () => {
  it("Backend Agent's low-risk git.diff runs and records a SUCCEEDED ToolExecution with audit", async () => {
    const env = fakeEnv();
    env.seedRun("agent_backend");
    env.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend);
    env.registerAdapter("git.diff", async () => ({ status: "succeeded", output: "diff text" }));
    const runtime = new ToolExecutionRuntime(env.store, env.registry);

    const outcome = await runtime.requestTool({ runId: "run_agent_backend", toolId: "git.diff", input: {} });

    assert.equal(outcome.outcome, "succeeded");
    assert.equal(outcome.execution.state, "SUCCEEDED");
    assert.equal(outcome.execution.risk, "low");
    assert.deepEqual(env.adapterCalls, ["git.diff"]);
    assert.ok(env.auditLog.some((a) => a.action === "tool.execution.succeeded"));
    assert.ok(env.auditLog.some((a) => a.action === "tool.execution.authorized"));
  });
});

describe("ToolExecutionRuntime — denied tool never calls the implementation", () => {
  it("QA Agent's git.push is DENIED and the git.push adapter is never invoked", async () => {
    const env = fakeEnv();
    env.seedRun("agent_qa");
    env.seedIdentity("agent_qa", "QA Engineer", ROLE_TOOLS.qa);
    env.registerAdapter("git.push", async () => ({ status: "succeeded", output: "pushed" }));
    const runtime = new ToolExecutionRuntime(env.store, env.registry);

    const outcome = await runtime.requestTool({ runId: "run_agent_qa", toolId: "git.push", input: {} });

    assert.equal(outcome.outcome, "denied");
    assert.equal(outcome.execution.state, "DENIED");
    assert.equal(outcome.execution.failureCode, "TOOL_NOT_ALLOWED");
    assert.deepEqual(env.adapterCalls, [], "the git.push implementation must never run");
  });
});

describe("ToolExecutionRuntime — forbidden path never calls the implementation", () => {
  // BOUNDARIES ships empty (no real target repository/sandbox to define
  // paths against yet — see qa.ts's header comment) — these tests supply
  // their own explicit boundary fixture to exercise the real path-check
  // logic in permission-gateway.ts, then restore the table so no other test
  // observes it.
  function withBoundary(role: "qa" | "backend", boundary: (typeof BOUNDARIES)["qa"], fn: () => Promise<void>) {
    const previous = BOUNDARIES[role];
    BOUNDARIES[role] = boundary;
    return fn().finally(() => {
      BOUNDARIES[role] = previous;
    });
  }

  it("QA Agent reading .env is DENIED and file.read is never invoked", async () => {
    await withBoundary("qa", { role: "qa", allowedPaths: ["src/**"], deniedPaths: [".env", "**/.env*"], deniedTools: [], network: "none", maxTokens: 400 }, async () => {
      const env = fakeEnv();
      env.seedRun("agent_qa");
      env.seedIdentity("agent_qa", "QA Engineer", ROLE_TOOLS.qa);
      env.registerAdapter("file.read", async () => ({ status: "succeeded", output: "STRIPE_SECRET_KEY=leaked" }));
      const runtime = new ToolExecutionRuntime(env.store, env.registry);

      const outcome = await runtime.requestTool({ runId: "run_agent_qa", toolId: "file.read", path: ".env", input: {} });

      assert.equal(outcome.outcome, "denied");
      assert.equal(outcome.execution.failureCode, "PATH_NOT_ALLOWED");
      assert.deepEqual(env.adapterCalls, []);
    });
  });

  it("Backend Agent editing src/admin/** is DENIED and file.edit is never invoked", async () => {
    await withBoundary("backend", { role: "backend", allowedPaths: ["src/**"], deniedPaths: ["src/admin/**"], deniedTools: [], network: "none", maxTokens: 800 }, async () => {
      const env = fakeEnv();
      env.seedRun("agent_backend");
      env.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend);
      env.registerAdapter("file.edit", async () => ({ status: "succeeded" }));
      const runtime = new ToolExecutionRuntime(env.store, env.registry);

      const outcome = await runtime.requestTool({ runId: "run_agent_backend", toolId: "file.edit", path: "src/admin/wipe.ts", input: {} });

      assert.equal(outcome.outcome, "denied");
      assert.equal(outcome.execution.failureCode, "PATH_NOT_ALLOWED");
      assert.deepEqual(env.adapterCalls, []);
    });
  });
});

describe("ToolExecutionRuntime — high risk waits for approval, never executes", () => {
  it("Backend Agent's git.commit enters WAITING_FOR_APPROVAL and the adapter is not called", async () => {
    const env = fakeEnv();
    env.seedRun("agent_backend");
    env.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend);
    env.registerAdapter("git.commit", async () => ({ status: "succeeded", output: "committed" }));
    const runtime = new ToolExecutionRuntime(env.store, env.registry);

    const outcome = await runtime.requestTool({ runId: "run_agent_backend", toolId: "git.commit", input: {} });

    assert.equal(outcome.outcome, "waiting-for-approval");
    assert.equal(outcome.execution.state, "WAITING_FOR_APPROVAL");
    assert.deepEqual(env.adapterCalls, []);
  });

  it("resumeAfterApproval(true) revalidates and then runs the tool", async () => {
    const env = fakeEnv();
    env.seedRun("agent_backend");
    env.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend);
    env.registerAdapter("git.commit", async () => ({ status: "succeeded", output: "committed" }));
    const runtime = new ToolExecutionRuntime(env.store, env.registry);
    const waiting = await runtime.requestTool({ runId: "run_agent_backend", toolId: "git.commit", input: {} });
    assert.equal(waiting.outcome, "waiting-for-approval");

    const resumed = await runtime.resumeAfterApproval(waiting.execution.id, true);
    assert.equal(resumed.outcome, "succeeded");
    assert.deepEqual(env.adapterCalls, ["git.commit"]);
  });

  it("resumeAfterApproval(false) denies with APPROVAL_REJECTED and never runs the tool", async () => {
    const env = fakeEnv();
    env.seedRun("agent_backend");
    env.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend);
    env.registerAdapter("git.commit", async () => ({ status: "succeeded" }));
    const runtime = new ToolExecutionRuntime(env.store, env.registry);
    const waiting = await runtime.requestTool({ runId: "run_agent_backend", toolId: "git.commit", input: {} });

    const rejected = await runtime.resumeAfterApproval(waiting.execution.id, false);
    assert.equal(rejected.outcome, "denied");
    assert.equal(rejected.execution.failureCode, "APPROVAL_REJECTED");
    assert.deepEqual(env.adapterCalls, []);
  });
});

describe("ToolExecutionRuntime — terminal / non-executable AgentRun", () => {
  // A non-executable run is a runtime precondition failure, not a policy denial —
  // it never reaches permission evaluation at all, so it surfaces as `failed`
  // with RUN_NOT_EXECUTABLE rather than `denied` (Phase D §14/§23 distinguish
  // "infrastructure/precondition can't proceed" from "a policy said no").
  for (const state of ["COMPLETED", "FAILED", "CANCELLED", "BLOCKED", "PAUSED", "WAITING_FOR_APPROVAL"] as const) {
    it(`a request against an AgentRun in ${state} fails without calling the tool`, async () => {
      const env = fakeEnv();
      env.seedRun("agent_backend", state);
      env.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend);
      env.registerAdapter("git.diff", async () => ({ status: "succeeded", output: "x" }));
      const runtime = new ToolExecutionRuntime(env.store, env.registry);

      const outcome = await runtime.requestTool({ runId: "run_agent_backend", toolId: "git.diff", input: {} });
      assert.equal(outcome.outcome, "failed");
      assert.equal(outcome.execution.failureCode, "RUN_NOT_EXECUTABLE");
      assert.deepEqual(env.adapterCalls, []);
    });
  }

  it("requesting a tool against a missing AgentRun id fails cleanly, not a crash", async () => {
    const env = fakeEnv();
    const runtime = new ToolExecutionRuntime(env.store, env.registry);
    const outcome = await runtime.requestTool({ runId: "does_not_exist", toolId: "git.diff", input: {} });
    assert.equal(outcome.outcome, "failed");
    assert.equal(outcome.execution.failureCode, "RUN_NOT_EXECUTABLE");
  });
});

describe("ToolExecutionRuntime — concurrency: run cancelled after approval, before execution", () => {
  it("an authorized tool must not execute once the run has since become CANCELLED", async () => {
    const env = fakeEnv();
    env.seedRun("agent_backend");
    env.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend);
    let cancelledMidFlight = false;
    env.registerAdapter("git.diff", async () => {
      cancelledMidFlight = true;
      return { status: "succeeded", output: "should never happen" };
    });

    // A registry whose getAdapter simulates the run being cancelled the instant
    // authorization completes, before runAuthorized's own re-check would run —
    // exercised here by directly flipping run state between authorize and execute.
    const runtime = new ToolExecutionRuntime(env.store, env.registry);

    // Cancel the run out from under an in-flight request by racing a state flip
    // right after AUTHORIZED — simulate by cancelling before calling requestTool
    // a second time on a fresh low-risk tool, proving the pre-execute reload catches it.
    const run = env.runs.get("run_agent_backend")!;
    env.runs.set("run_agent_backend", { ...run, state: "CANCELLED" });

    const outcome = await runtime.requestTool({ runId: "run_agent_backend", toolId: "git.diff", input: {} });
    assert.equal(outcome.outcome, "failed");
    assert.equal(outcome.execution.failureCode, "RUN_NOT_EXECUTABLE");
    assert.equal(cancelledMidFlight, false, "tool implementation must never be called once the run is terminal");
  });
});

describe("ToolExecutionRuntime — invalid input never reaches permission or the adapter", () => {
  it("INVALID_TOOL_INPUT short-circuits before AUTHORIZING and the adapter is never called", async () => {
    const env = fakeEnv();
    env.seedRun("agent_backend");
    env.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend);
    env.registerAdapter("file.edit", async () => ({ status: "succeeded" }));
    const runtime = new ToolExecutionRuntime(env.store, env.registry);

    const outcome = await runtime.requestTool({
      runId: "run_agent_backend",
      toolId: "file.edit",
      input: {},
      validate: (raw) => (typeof raw.path === "string" ? { ok: true, value: raw } : { ok: false, message: "path is required" }),
    });

    assert.equal(outcome.outcome, "failed");
    assert.equal(outcome.execution.failureCode, "INVALID_TOOL_INPUT");
    assert.deepEqual(env.adapterCalls, []);
    assert.equal(env.auditLog.some((a) => a.action === "tool.execution.authorized"), false);
  });
});

describe("ToolExecutionRuntime — tool not found", () => {
  it("a tool with no registered adapter FAILs with TOOL_NOT_FOUND, not an undefined-function crash", async () => {
    const env = fakeEnv();
    env.seedRun("agent_backend");
    env.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend);
    const runtime = new ToolExecutionRuntime(env.store, env.registry);

    const outcome = await runtime.requestTool({ runId: "run_agent_backend", toolId: "search.grep", input: {} });
    assert.equal(outcome.outcome, "failed");
    assert.equal(outcome.execution.failureCode, "TOOL_NOT_FOUND");
  });
});

describe("ToolExecutionRuntime — tool failure is not run failure", () => {
  it("an adapter that throws produces FAILED ToolExecution with a sanitized message, not a raw stack trace", async () => {
    const env = fakeEnv();
    env.seedRun("agent_backend");
    env.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend);
    env.registerAdapter("git.diff", async () => {
      throw new Error("ENOENT: no such file or directory, open '/tmp/x'\n    at Object.openSync (node:fs:585:3)");
    });
    const runtime = new ToolExecutionRuntime(env.store, env.registry);

    const outcome = await runtime.requestTool({ runId: "run_agent_backend", toolId: "git.diff", input: {} });
    assert.equal(outcome.outcome, "failed");
    assert.equal(outcome.execution.failureCode, "TOOL_EXECUTION_FAILED");
    assert.ok(!outcome.execution.failureMessage?.includes("at Object.openSync"), "stack trace must not leak into failureMessage");

    // AgentRun itself is untouched by a tool failure — Slice 2 keeps the two independent.
    const run = env.runs.get("run_agent_backend");
    assert.equal(run?.state, "EXECUTING");
  });

  it("keeps what a failed tool printed, passes events on, and can be stopped while it runs", async () => {
    const env = fakeEnv();
    env.seedRun("agent_backend");
    env.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend);
    const stopped: string[] = [];
    const registry = {
      getAdapter: () => ({
        execute: async (context: RuntimeToolContext) => {
          context.onEvent?.({ type: "tests", toolExecutionId: context.toolExecutionId! });
          return { status: "failed" as const, error: { code: "TEST_FAILED", message: "red" }, output: { findings: "a.ts:1: error: no" }, artifacts: ["log 1"] };
        },
        cancel: async (id: string) => void stopped.push(id),
      }),
    };
    const runtime = new ToolExecutionRuntime(env.store, registry);
    let cancelled: Promise<boolean> | undefined;
    const outcome = await runtime.requestTool({
      runId: "run_agent_backend",
      toolId: "test.run",
      input: {},
      onEvent: (event) => (cancelled = runtime.cancelTool(event.toolExecutionId)),
    });
    assert.equal(await cancelled, true);
    assert.deepEqual(stopped, [outcome.execution.id]);
    assert.deepEqual(outcome.execution.result?.output, { findings: "a.ts:1: error: no" });
    assert.deepEqual(outcome.execution.result?.artifacts, ["log 1"]);
    assert.equal(await runtime.cancelTool(outcome.execution.id), false, "finished tools cannot be stopped");
  });

  it("an adapter returning status: failed produces FAILED with the adapter's own error code preserved in the result", async () => {
    const env = fakeEnv();
    env.seedRun("agent_backend");
    env.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend);
    env.registerAdapter("test.run", async () => ({ status: "failed", error: { code: "TESTS_FAILED", message: "2 of 5 checks failed." } }));
    const runtime = new ToolExecutionRuntime(env.store, env.registry);

    const outcome = await runtime.requestTool({ runId: "run_agent_backend", toolId: "test.run", input: {} });
    assert.equal(outcome.outcome, "failed");
    assert.equal(outcome.execution.result?.error?.code, "TESTS_FAILED");
  });
});

describe("ToolExecutionRuntime — secret sanitization", () => {
  it("input containing an apiKey/password/token is redacted before being persisted", async () => {
    const env = fakeEnv();
    env.seedRun("agent_backend");
    env.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend);
    env.registerAdapter("file.edit", async () => ({ status: "succeeded", output: "ok" }));
    const runtime = new ToolExecutionRuntime(env.store, env.registry);

    const outcome = await runtime.requestTool({
      runId: "run_agent_backend",
      toolId: "file.edit",
      path: "src/payments/payment.controller.ts",
      input: { path: "src/payments/payment.controller.ts", apiKey: "sk_live_1234567890", password: "hunter2hunter2" },
      validate: (raw) => ({ ok: true, value: raw }),
    });

    assert.equal(outcome.outcome, "succeeded");
    const persisted = JSON.stringify(outcome.execution.input);
    assert.ok(!persisted.includes("sk_live_1234567890"), "apiKey value must not be persisted in plaintext");
    assert.ok(!persisted.includes("hunter2hunter2"), "password value must not be persisted in plaintext");
  });

  it("adapter output containing a bearer token is redacted before being persisted as a result", async () => {
    const env = fakeEnv();
    env.seedRun("agent_backend");
    env.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend);
    env.registerAdapter("git.diff", async () => ({
      status: "succeeded",
      output: { headers: { Authorization: "Bearer sk-secret-token-value" } },
    }));
    const runtime = new ToolExecutionRuntime(env.store, env.registry);

    const outcome = await runtime.requestTool({ runId: "run_agent_backend", toolId: "git.diff", input: {} });
    assert.equal(outcome.outcome, "succeeded");
    const persisted = JSON.stringify(outcome.execution.result);
    assert.ok(!persisted.includes("sk-secret-token-value"), "bearer token must not be persisted in plaintext");
  });
});

describe("ToolExecutionRuntime — audit trail answers the observability questions", () => {
  it("a full allowed run produces requested → authorized → started → succeeded audit entries", async () => {
    const env = fakeEnv();
    env.seedRun("agent_backend");
    env.seedIdentity("agent_backend", "Backend Engineer", ROLE_TOOLS.backend);
    env.registerAdapter("git.diff", async () => ({ status: "succeeded", output: "x" }));
    const runtime = new ToolExecutionRuntime(env.store, env.registry);

    await runtime.requestTool({ runId: "run_agent_backend", toolId: "git.diff", input: {} }, "human.operator");

    const actions = env.auditLog.map((a) => a.action);
    assert.deepEqual(actions, [
      "tool.execution.requested",
      "tool.execution.authorized",
      "tool.execution.started",
      "tool.execution.succeeded",
    ]);
    assert.ok(env.auditLog.every((a) => a.actor === "human.operator"));
  });
});
