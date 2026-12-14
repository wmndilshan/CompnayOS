import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

import { classifyToolRisk, evaluatePermission } from "../domain/permissions.ts";
import { ROLE_TOOLS, TOOL_BY_ID } from "../domain/tools.ts";
import { WORKTREE_ROOT_WORKSPACE_ID, type CodingWorkspace } from "./coding-workspace.ts";
import { evaluateToolRequest } from "./permission-gateway.ts";
import {
  DEVELOPER_TOOLS,
  DEVELOPER_TOOL_IDS,
  DEVELOPER_TOOL_INPUT_SCHEMAS,
  SANDBOX_PROFILES,
  buildDeveloperToolResult,
  classifyProcessOutcome,
  developerToolAuditMetadata,
  excerpt,
  isCodeFault,
  isDeveloperToolId,
  isRetryableByNewAttempt,
  type DeveloperToolId,
  type RepositoryToolCommand,
} from "./developer-tools.ts";
import type { ProcessExecOutput } from "../ports/execution-runtime.ts";

/* ---------------------------------------------------------------------------
 * Slice 16 — the tool/ProcessSpec boundary, proven without a process.
 *
 * These are the FAST proofs: what a schema will accept, what a definition
 * puts in a spec, and what the existing permission/approval engine actually
 * decides for these three ids. The real sandboxed-process proofs live in
 * `grpc-developer-tools.test.ts`, which spawns the actual Rust worker.
 *
 * The division matters: a policy that is only ever checked end to end is a
 * policy nobody can read, and a policy that is only ever unit tested is a
 * policy that might not reach the kernel. Both suites exist.
 * ------------------------------------------------------------------------- */

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../../..");

function workspace(patch: Partial<CodingWorkspace> = {}): CodingWorkspace {
  return {
    id: "ws-alpha",
    companyId: "co-1",
    projectId: "proj-1",
    repositoryId: "repo-1",
    agentRunId: "run-1",
    taskId: "task-1",
    requestedByActorId: "agent-1",
    purpose: "slice 16",
    baseRef: "main",
    baseCommit: "a".repeat(40),
    state: "ACTIVE",
    cleanupPolicy: "ON_DECISION",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    closedAt: null,
    failureReason: null,
    ...patch,
  };
}

function command(patch: Partial<RepositoryToolCommand> = {}): RepositoryToolCommand {
  return {
    repositoryId: "repo-1",
    toolId: "test.run",
    program: "npm",
    args: ["test"],
    enabled: true,
    ...patch,
  };
}

function processOutput(patch: Partial<ProcessExecOutput> = {}): ProcessExecOutput {
  return {
    exitCode: 0,
    signal: null,
    stdout: "ok\n",
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    stdoutBytes: 3,
    stderrBytes: 0,
    durationMs: 12,
    termination: "EXITED",
    ...patch,
  };
}

/* --- §18: what an agent may say, and what it may not ------------------- */

describe("developer tool input schemas", () => {
  /** The heart of §2/§18. An agent asks for a TOOL; it does not describe a
   *  process. This enumerates every schema and asserts that no field by which
   *  a process could be described is accepted by ANY of them — so a future
   *  tool cannot quietly reintroduce one. */
  const FORBIDDEN_FIELDS = [
    "program",
    "args",
    "extraArgs",
    "command",
    "cmd",
    "shell",
    "env",
    "environment",
    "cwd",
    "workingDirectory",
    "sandboxProfile",
    "timeoutMs",
    "path",
    "workspaceId",
    "memoryMb",
    "cpuTimeMs",
    "network",
  ];

  for (const toolId of DEVELOPER_TOOL_IDS) {
    it(`${toolId} rejects every raw-process field`, () => {
      for (const field of FORBIDDEN_FIELDS) {
        const parsed = DEVELOPER_TOOL_INPUT_SCHEMAS[toolId].safeParse({ [field]: "x" });
        assert.equal(parsed.success, false, `${toolId} accepted ${field}`);
      }
    });

    it(`${toolId} accepts only an optional enumerated selector`, () => {
      assert.equal(DEVELOPER_TOOL_INPUT_SCHEMAS[toolId].safeParse({}).success, true);
      assert.equal(DEVELOPER_TOOL_INPUT_SCHEMAS[toolId].safeParse({ selector: "unit" }).success, true);
      // Shell metacharacters cannot even be NAMED as a selector — and even if
      // they could, a selector is a lookup key, never argv text.
      assert.equal(DEVELOPER_TOOL_INPUT_SCHEMAS[toolId].safeParse({ selector: "unit; rm -rf /" }).success, false);
      assert.equal(DEVELOPER_TOOL_INPUT_SCHEMAS[toolId].safeParse({ selector: "$(whoami)" }).success, false);
      assert.equal(DEVELOPER_TOOL_INPUT_SCHEMAS[toolId].safeParse({ selector: "../../etc" }).success, false);
    });
  }

  it("a valid selector alongside a smuggled field is still rejected whole", () => {
    // Not "the good field is kept and the bad one dropped" — the WHOLE input
    // is refused, so a caller never believes a field took effect.
    const parsed = DEVELOPER_TOOL_INPUT_SCHEMAS["test.run"].safeParse({ selector: "unit", program: "sh" });
    assert.equal(parsed.success, false);
  });
});

/* --- §5: ProcessSpec generation ---------------------------------------- */

describe("resolveProcessSpec", () => {
  it("binds the working directory to the workspace's own worktree, from the workspace id alone", () => {
    const ws = workspace({ id: "ws-bound" });
    const resolution = DEVELOPER_TOOLS["test.run"].resolveProcessSpec(ws, command(), {});
    assert.ok(resolution.ok);
    assert.equal(resolution.spec.workingDirectory, "ws-bound");
    assert.equal(resolution.spec.executionWorkspaceId, WORKTREE_ROOT_WORKSPACE_ID);
  });

  it("takes program and argv from configuration, never from input", () => {
    const resolution = DEVELOPER_TOOLS["test.run"].resolveProcessSpec(
      workspace(),
      command({ program: "cargo", args: ["test", "--locked"] }),
      {},
    );
    assert.ok(resolution.ok);
    assert.equal(resolution.spec.program, "cargo");
    assert.deepEqual(resolution.spec.args, ["test", "--locked"]);
  });

  it("never emits an environment key at all", () => {
    // Not an empty object — absent. The Rust supervisor builds the child's
    // environment from nothing plus its own fixed base; this layer contributes
    // none of it and must not imply that it could.
    const resolution = DEVELOPER_TOOLS["build.run"].resolveProcessSpec(workspace(), command({ toolId: "build.run", program: "npm", args: ["run", "build"] }), {});
    assert.ok(resolution.ok);
    assert.equal("environment" in resolution.spec, false);
  });

  it("a selector is a lookup into operator configuration, appended as configured argv", () => {
    const resolution = DEVELOPER_TOOLS["test.run"].resolveProcessSpec(
      workspace(),
      command({ selectors: { unit: ["--", "--testPathPattern=unit"] } }),
      { selector: "unit" },
    );
    assert.ok(resolution.ok);
    assert.deepEqual(resolution.spec.args, ["test", "--", "--testPathPattern=unit"]);
  });

  it("an unconfigured selector is refused, never silently ignored", () => {
    const resolution = DEVELOPER_TOOLS["test.run"].resolveProcessSpec(
      workspace(),
      command({ selectors: { unit: ["--unit"] } }),
      { selector: "integration" },
    );
    assert.equal(resolution.ok, false);
    assert.ok(!resolution.ok && resolution.refusal.code === "UNKNOWN_SELECTOR");
  });

  it("a repository with no configured command cannot run the tool — nothing is inferred", () => {
    const resolution = DEVELOPER_TOOLS["test.run"].resolveProcessSpec(workspace(), null, {});
    assert.equal(resolution.ok, false);
    assert.ok(!resolution.ok && resolution.refusal.code === "TOOL_NOT_CONFIGURED");
  });

  it("a disabled command is refused distinctly from an absent one", () => {
    const resolution = DEVELOPER_TOOLS["test.run"].resolveProcessSpec(workspace(), command({ enabled: false }), {});
    assert.ok(!resolution.ok && resolution.refusal.code === "TOOL_DISABLED");
  });

  it("configuration for another repository or another tool is refused, not trusted", () => {
    const wrongRepo = DEVELOPER_TOOLS["test.run"].resolveProcessSpec(workspace(), command({ repositoryId: "repo-other" }), {});
    assert.ok(!wrongRepo.ok && wrongRepo.refusal.code === "TOOL_NOT_CONFIGURED");
    const wrongTool = DEVELOPER_TOOLS["test.run"].resolveProcessSpec(workspace(), command({ toolId: "build.run" }), {});
    assert.ok(!wrongTool.ok && wrongTool.refusal.code === "TOOL_NOT_CONFIGURED");
  });

  it("a workspace that is not runnable is refused BEFORE any spec exists", () => {
    for (const state of ["CREATING", "CLEANING_UP", "CLOSED", "FAILED", "ACCEPTED", "REJECTED"] as const) {
      const resolution = DEVELOPER_TOOLS["test.run"].resolveProcessSpec(workspace({ state }), command(), {});
      assert.ok(!resolution.ok, `${state} should not be runnable`);
      assert.equal(resolution.refusal.code, "WORKSPACE_NOT_RUNNABLE");
    }
    for (const state of ["READY", "ACTIVE", "REVIEWING"] as const) {
      assert.ok(DEVELOPER_TOOLS["test.run"].resolveProcessSpec(workspace({ state }), command(), {}).ok, `${state} should be runnable`);
    }
  });

  it("is deterministic: identical inputs produce a byte-identical spec", () => {
    const a = DEVELOPER_TOOLS["lint.run"].resolveProcessSpec(workspace(), command({ toolId: "lint.run", program: "npm", args: ["run", "lint"] }), {});
    const b = DEVELOPER_TOOLS["lint.run"].resolveProcessSpec(workspace(), command({ toolId: "lint.run", program: "npm", args: ["run", "lint"] }), {});
    assert.equal(JSON.stringify(a), JSON.stringify(b));
  });
});

/* --- §14/§15/§16: sandbox profile mapping ------------------------------ */

describe("sandbox profile mapping", () => {
  it("maps each tool to its mandated profile", () => {
    assert.equal(DEVELOPER_TOOLS["lint.run"].sandboxProfile, "READ_ONLY_ANALYSIS");
    assert.equal(DEVELOPER_TOOLS["test.run"].sandboxProfile, "TEST");
    // build.run shares TEST deliberately — see the catalog's own note. The
    // point of asserting it is that the sharing is a DECISION, so a later
    // change to it has to change this line and be noticed.
    assert.equal(DEVELOPER_TOOLS["build.run"].sandboxProfile, "TEST");
  });

  it("an agent cannot weaken the sandbox profile, because the spec always carries the definition's", () => {
    for (const toolId of DEVELOPER_TOOL_IDS) {
      const definition = DEVELOPER_TOOLS[toolId];
      // Every input the schema accepts — there are only two shapes.
      for (const input of [{}, { selector: "unit" }]) {
        const resolution = definition.resolveProcessSpec(
          workspace(),
          command({ toolId, selectors: { unit: [] } }),
          input,
        );
        assert.ok(resolution.ok);
        assert.equal(resolution.spec.sandboxProfile, definition.sandboxProfile);
      }
    }
  });

  it("the TS profile list matches the Rust worker's, read from its source", () => {
    // Not a restatement: this READS runtime-rs/src/sandbox/policy.rs, so a
    // profile added or removed on the Rust side fails here rather than
    // producing a typed refusal at the worker in production.
    const rust = readFileSync(join(REPO_ROOT, "runtime-rs/src/sandbox/policy.rs"), "utf8");
    const names = [...rust.matchAll(/"([A-Z][A-Z_]+)" => Ok\(SandboxProfile::/g)].map((m) => m[1]);
    assert.deepEqual([...names].sort(), [...SANDBOX_PROFILES].sort());
  });

  it("the worktree root workspace id matches the Rust constant, read from its source", () => {
    const rust = readFileSync(join(REPO_ROOT, "runtime-rs/src/capabilities/git/worktree.rs"), "utf8");
    const match = /WORKTREE_ROOT_WORKSPACE_ID: &str = "([^"]+)"/.exec(rust);
    assert.ok(match, "the Rust constant should be findable");
    assert.equal(match[1], WORKTREE_ROOT_WORKSPACE_ID);
  });

  it("declares no CPU-shaped field anywhere, because CPU is not enforced on this host class", () => {
    const source = readFileSync(join(HERE, "developer-tools.ts"), "utf8");
    // The only permitted mention is the comment explaining the absence.
    const codeLines = source.split("\n").filter((line) => !line.trim().startsWith("*") && !line.trim().startsWith("//"));
    assert.equal(codeLines.some((line) => /cpuTimeMs|cpuMillis|cpuQuota/.test(line)), false);
  });
});

/* --- §11/§17: role permission and approval, via the EXISTING engine ----- */

describe("role permission and approval, decided by the existing engine", () => {
  function identity(role: string, tools: string[]) {
    return { id: `agent-${role}`, role, tools };
  }

  it("all three tools are in the catalog with a risk the existing classifier agrees with", () => {
    for (const toolId of DEVELOPER_TOOL_IDS) {
      const entry = TOOL_BY_ID.get(toolId);
      assert.ok(entry, `${toolId} must be in the catalog`);
      assert.equal(classifyToolRisk(toolId, entry.risk), DEVELOPER_TOOLS[toolId].risk);
    }
  });

  it("the existing approval engine requires NO approval for any of the three", () => {
    // The honest, observed answer — not an assertion invented by this slice.
    // Low and medium risk are both allowed outright; the approval gate is
    // reserved for high/critical, which is where commit/push will land.
    for (const toolId of DEVELOPER_TOOL_IDS) {
      const decision = evaluatePermission({ tool: toolId, risk: DEVELOPER_TOOLS[toolId].risk, agentId: "a" });
      assert.equal(decision.allowed, true, `${toolId} should be allowed`);
      assert.equal(decision.requiresApproval, false, `${toolId} should need no approval`);
    }
  });

  it("a backend agent may run all three", () => {
    const backend = identity("Backend Engineer", ROLE_TOOLS.backend);
    for (const toolId of DEVELOPER_TOOL_IDS) {
      assert.equal(evaluateToolRequest({ identity: backend, toolId }).outcome, "allow", toolId);
    }
  });

  it("a QA agent is DENIED build.run by the existing role model (§38)", () => {
    const qa = identity("QA Engineer", ROLE_TOOLS.qa);
    const decision = evaluateToolRequest({ identity: qa, toolId: "build.run" });
    assert.equal(decision.outcome, "deny");
    assert.equal(decision.outcome === "deny" && decision.code, "TOOL_NOT_ALLOWED");
    // ...while the tool it IS granted still works, so the denial is policy, not
    // a broken fixture.
    assert.equal(evaluateToolRequest({ identity: qa, toolId: "test.run" }).outcome, "allow");
  });

  it("process.exec is on NO role's tool list and is therefore unreachable by every role (§53)", () => {
    for (const [role, tools] of Object.entries(ROLE_TOOLS)) {
      assert.equal(tools.includes("process.exec"), false, `${role} must not have process.exec`);
      const decision = evaluateToolRequest({ identity: identity(role, tools), toolId: "process.exec" });
      assert.equal(decision.outcome, "deny", `${role} must be denied process.exec`);
    }
  });

  it("no generic shell/terminal tool is reachable either (§53)", () => {
    // `terminal.exec` and `sandbox.exec` exist as catalog LABELS with no
    // runtime adapter. What matters for this slice is that the developer-tool
    // registry never binds them — asserted in the runtime suite — and that
    // this slice added no new generic executor.
    for (const forbidden of ["process.exec", "shell.exec", "terminal.run"]) {
      assert.equal(isDeveloperToolId(forbidden), false);
    }
  });
});

/* --- §19/§20: the result model and error taxonomy ---------------------- */

describe("result model and error classification", () => {
  it("a zero exit is success", () => {
    const { success, failureCode } = classifyProcessOutcome(DEVELOPER_TOOLS["test.run"], processOutput());
    assert.equal(success, true);
    assert.equal(failureCode, null);
  });

  it("a non-zero exit maps to the TOOL'S OWN failure code, never a generic one", () => {
    assert.equal(classifyProcessOutcome(DEVELOPER_TOOLS["test.run"], processOutput({ exitCode: 1 })).failureCode, "TEST_FAILED");
    assert.equal(classifyProcessOutcome(DEVELOPER_TOOLS["build.run"], processOutput({ exitCode: 2 })).failureCode, "BUILD_FAILED");
    assert.equal(classifyProcessOutcome(DEVELOPER_TOOLS["lint.run"], processOutput({ exitCode: 1 })).failureCode, "LINT_FAILED");
  });

  it("a timeout is a timeout, not a test failure", () => {
    const { failureCode } = classifyProcessOutcome(DEVELOPER_TOOLS["test.run"], processOutput({ termination: "TIMED_OUT", exitCode: null, signal: 9 }));
    assert.equal(failureCode, "TIMEOUT");
  });

  it("a SIGKILL with no exit code is the cgroup OOM killer, not a test failure", () => {
    const { failureCode } = classifyProcessOutcome(DEVELOPER_TOOLS["test.run"], processOutput({ termination: "SIGNALLED", exitCode: null, signal: 9 }));
    assert.equal(failureCode, "MEMORY_LIMIT_EXCEEDED");
  });

  it("distinguishes code faults from infrastructure faults", () => {
    for (const code of ["TEST_FAILED", "BUILD_FAILED", "LINT_FAILED"] as const) {
      assert.equal(isCodeFault(code), true, code);
    }
    for (const code of ["SANDBOX_DENIED", "RUNTIME_UNAVAILABLE", "TIMEOUT", "MEMORY_LIMIT_EXCEEDED", "EXECUTION_OUTCOME_UNKNOWN"] as const) {
      assert.equal(isCodeFault(code), false, code);
    }
  });

  it("a failed test is terminal — re-running the identical work is never the answer (§21)", () => {
    assert.equal(isRetryableByNewAttempt("TEST_FAILED"), false);
    assert.equal(isRetryableByNewAttempt("BUILD_FAILED"), false);
    assert.equal(isRetryableByNewAttempt("LINT_FAILED"), false);
  });

  it("an unknown outcome is NEVER retryable (§31)", () => {
    assert.equal(isRetryableByNewAttempt("EXECUTION_OUTCOME_UNKNOWN"), false);
  });

  it("infrastructure failures may be re-attempted", () => {
    assert.equal(isRetryableByNewAttempt("SANDBOX_DENIED"), true);
    assert.equal(isRetryableByNewAttempt("RUNTIME_UNAVAILABLE"), true);
  });
});

/* --- §19: output bounding ---------------------------------------------- */

describe("output bounding", () => {
  it("keeps the TAIL of a long stream, where the failure is", () => {
    const long = "pass\n".repeat(50_000) + "FAILURE HERE\n";
    const kept = excerpt(long, 1024);
    assert.ok(kept.includes("FAILURE HERE"), "the excerpt must keep the end");
    assert.ok(Buffer.byteLength(kept, "utf8") < 1024 + 128, "and must be bounded");
    assert.ok(kept.includes("earlier bytes omitted"), "and must say it truncated");
  });

  it("leaves a short stream untouched", () => {
    assert.equal(excerpt("short\n", 1024), "short\n");
  });

  it("a result carries a bounded excerpt while reporting the TRUE byte count", () => {
    const huge = "x".repeat(200_000);
    const result = buildDeveloperToolResult({
      definition: DEVELOPER_TOOLS["test.run"],
      workspaceId: "ws-1",
      sandboxProfile: "TEST",
      output: processOutput({ stdout: huge, stdoutBytes: 5_000_000, stdoutTruncated: true, exitCode: 1 }),
    });
    assert.ok(Buffer.byteLength(result.stdoutExcerpt, "utf8") < 16 * 1024, "the excerpt is what reaches an LLM");
    assert.equal(result.stdoutBytes, 5_000_000, "while the real volume stays reportable");
    assert.equal(result.stdoutTruncated, true);
    assert.equal(result.failureCode, "TEST_FAILED");
  });
});

/* --- §25: audit metadata ----------------------------------------------- */

describe("audit metadata", () => {
  it("names the workspace, tool and profile — and never the argv", () => {
    const meta = developerToolAuditMetadata({ toolId: "test.run", workspaceId: "ws-1", sandboxProfile: "TEST" });
    assert.deepEqual(meta, { toolId: "test.run", workspaceId: "ws-1", sandboxProfile: "TEST" });
    const serialized = JSON.stringify(meta);
    for (const leak of ["program", "args", "npm", "cargo", "node"]) {
      assert.equal(serialized.includes(leak), false, `audit metadata must not carry ${leak}`);
    }
  });
});

/* --- §53: the catalog is closed ---------------------------------------- */

describe("the developer tool catalog is closed", () => {
  it("contains exactly three tools", () => {
    assert.deepEqual([...DEVELOPER_TOOL_IDS].sort(), ["build.run", "lint.run", "test.run"]);
    assert.equal(Object.keys(DEVELOPER_TOOLS).length, 3);
  });

  it("is frozen, so no runtime code can add a fourth", () => {
    assert.equal(Object.isFrozen(DEVELOPER_TOOLS), true);
    assert.throws(() => {
      (DEVELOPER_TOOLS as Record<string, unknown>)["shell.run"] = {};
    });
  });

  it("every tool declares a real profile, a bounded timeout and a bounded output limit", () => {
    for (const toolId of DEVELOPER_TOOL_IDS) {
      const d = DEVELOPER_TOOLS[toolId as DeveloperToolId];
      assert.ok(SANDBOX_PROFILES.includes(d.sandboxProfile));
      assert.ok(d.timeoutMs > 0 && d.timeoutMs <= 10 * 60 * 1000, `${toolId} timeout must be within the worker's ceiling`);
      assert.ok(d.outputLimitBytes > 0 && d.outputLimitBytes <= 8 * 1024 * 1024);
    }
  });
});
