/** Application composition root — the only module that wires concrete
 *  infrastructure (PGLite stores, execution adapters) into application
 *  services. Keeps runtime.ts / tool-execution.ts free of `@/lib/db` so they
 *  stay unit-testable without a database. */
import {
  pgliteRuntimeStore,
  pgliteToolExecutionStore,
  pgliteControlStore,
  pgliteMailboxStore,
  pgliteAuthorityStore,
  pgliteSkillRuntimeStore,
  pgliteApprovalStore,
  pgliteHealthStore,
  pgliteJobStore,
  loadSkillResolutionContext,
  listActiveAgentRuns,
  listExpiredPendingApprovals,
  tryClaimSchedule,
} from "../infrastructure/store.ts";
import { AgentRuntime } from "./runtime.ts";
import { ToolExecutionRuntime } from "./tool-execution.ts";
import { runtimeToolRegistry } from "../ports/tool-registry.ts";
import { CheckpointProcessor } from "./checkpoints.ts";
import { Mailbox } from "./mailbox.ts";
import { AuthorityGate } from "./authority-gate.ts";
import { SkillRuntime } from "./skill-runtime.ts";
import { ApprovalRuntime } from "./approval-runtime.ts";
import { HealthRuntime } from "./health-runtime.ts";
import { RuntimeSupervisor } from "./runtime-supervisor.ts";
import { AgentResourceManager, noCandidates } from "./agent-resource-manager.ts";
import { JobQueue } from "./job-queue.ts";
import { JobWorker } from "./job-worker.ts";
import { MapJobHandlerRegistry } from "./job-registry.ts";
import { createApprovalExpirySweepHandler, createHealthSweepHandler, createWorkspaceHashHandler, scheduleKeyForTick } from "./job-handlers.ts";
import { createExecutionRuntime, resolveExecutionRuntimeMode } from "../infrastructure/execution-runtime-selection.ts";

export const authorityGate = new AuthorityGate(pgliteAuthorityStore);
export const mailbox = new Mailbox(pgliteMailboxStore, authorityGate);
export const skillRuntime = new SkillRuntime(pgliteSkillRuntimeStore);
export const approvalRuntime = new ApprovalRuntime(pgliteApprovalStore, authorityGate);
export const checkpointProcessor = new CheckpointProcessor(pgliteControlStore, mailbox, authorityGate, approvalRuntime);
export const agentRuntime = new AgentRuntime(pgliteRuntimeStore, skillRuntime, approvalRuntime);
async function resolveSkillContextForRun(run: import("../domain/runtime-types.ts").AgentRun) {
  const context = await loadSkillResolutionContext(run);
  return context ? { ...context, taskHint: "" } : null;
}
export const healthRuntime = new HealthRuntime(pgliteHealthStore);
export const toolExecutionRuntime = new ToolExecutionRuntime(
  pgliteToolExecutionStore,
  runtimeToolRegistry,
  checkpointProcessor,
  approvalRuntime,
  skillRuntime,
  resolveSkillContextForRun,
  healthRuntime,
);
/** Candidate discovery is a documented gap (Phase D Slice 7 §26/§28): no
 *  real cross-agent candidate loader is wired yet, so reassignment always
 *  falls back to the same agent until a future slice connects this to real
 *  agent/team/skill discovery. */
export const agentResourceManager = new AgentResourceManager(noCandidates);
export const runtimeSupervisor = new RuntimeSupervisor(pgliteRuntimeStore, pgliteHealthStore, agentRuntime, checkpointProcessor, agentResourceManager);

/** Durable background jobs (Phase D Slice 8). jobQueue is the enqueue-side
 *  API; jobRegistry/jobWorker are the execution side. Registered handlers
 *  call straight into the existing, unmodified runtime modules above — the
 *  job layer schedules, it never grants authority (§55). */
/** ExecutionRuntimePort (Phase D Slice 9). EXECUTION_RUNTIME picks the
 *  adapter: `local` (default, in-process TypeScript) or `rust-grpc` (the
 *  worker in runtime-rs/). Nothing above this line knows which one it got —
 *  governance, permissions, skills, approvals, jobs and audit stay entirely
 *  in the control plane either way (§2/§8). */
export const executionRuntimeMode = resolveExecutionRuntimeMode();
export const executionRuntime = createExecutionRuntime();

export const jobQueue = new JobQueue(pgliteJobStore);
export const jobRegistry = new MapJobHandlerRegistry();
jobRegistry.register(
  createHealthSweepHandler({
    listActiveAgentRuns,
    loadAgentRun: pgliteRuntimeStore.loadAgentRun,
    healthRuntime,
    supervisor: runtimeSupervisor,
    enqueue: (input) => jobQueue.enqueue(input),
  }),
);
jobRegistry.register(
  createApprovalExpirySweepHandler({
    listExpiredPendingApprovals,
    approvalRuntime,
  }),
);
/** The one job type routed through ExecutionRuntimePort this slice (§20).
 *  JobWorker's claim/lease/retry/dead-letter semantics are untouched — only
 *  the body of this single handler crosses the execution boundary. */
jobRegistry.register(createWorkspaceHashHandler({ runtime: executionRuntime }));
export const jobWorker = new JobWorker("worker-ts-01", pgliteJobStore, jobRegistry);

/** Enqueues the next health-sweep / approval-expiry-sweep tick, idempotently
 *  per minute-bucket (Phase D Slice 8 §47/§48). This function performs no
 *  business logic itself — it only enqueues durable jobs; a host-level
 *  trigger (deployment cron, an interactive `setInterval` in a long-lived
 *  process, or a manually-invoked server function) calls this periodically.
 *  No such trigger is wired by this slice — see docs/agent-runtime.md's
 *  Slice 8 section for why an in-process timer is not assumed here. */
export async function enqueueScheduledSweeps(now: Date = new Date()): Promise<void> {
  const healthKey = scheduleKeyForTick("agent.health.sweep", now);
  if (await tryClaimSchedule(healthKey, "agent.health.sweep")) {
    await jobQueue.enqueue({ type: "agent.health.sweep", payload: {}, priority: "LOW", idempotencyKey: healthKey });
  }
  const approvalKey = scheduleKeyForTick("approval.expiry.sweep", now);
  if (await tryClaimSchedule(approvalKey, "approval.expiry.sweep")) {
    await jobQueue.enqueue({ type: "approval.expiry.sweep", payload: {}, priority: "LOW", idempotencyKey: approvalKey });
  }
}

export * from "../domain/runtime-types.ts";
export { AgentRuntime } from "./runtime.ts";
export { ToolExecutionRuntime } from "./tool-execution.ts";
export { CheckpointProcessor } from "./checkpoints.ts";
export { Mailbox, MessageAuthorizationError, isTerminalDeliveryState, MAILBOX_BATCH_LIMIT } from "./mailbox.ts";
export { AuthorityGate } from "./authority-gate.ts";
export { evaluateAuthority } from "./authority.ts";
export { SkillRuntime, fingerprintConflict } from "./skill-runtime.ts";
export { ApprovalRuntime, computeActionFingerprint } from "./approval-runtime.ts";
export { assessHealth } from "./watchdog.ts";
export { HealthRuntime } from "./health-runtime.ts";
export { RuntimeSupervisor, DEFAULT_SUPERVISOR_POLICY } from "./runtime-supervisor.ts";
export { AgentResourceManager, noCandidates } from "./agent-resource-manager.ts";
export { JobQueue } from "./job-queue.ts";
export { JobWorker, DEFAULT_JOB_WORKER_OPTIONS } from "./job-worker.ts";
export { MapJobHandlerRegistry } from "./job-registry.ts";
export { createHealthSweepHandler, createApprovalExpirySweepHandler, createWorkspaceHashHandler, scheduleKeyForTick } from "./job-handlers.ts";
export * from "../ports/execution-runtime.ts";
export { LocalTsExecutionAdapter, aggregateHash, sha256File } from "../infrastructure/local-execution-adapter.ts";
export { GrpcRustExecutionAdapter, DEFAULT_RUST_RUNTIME_ADDRESS, transportErrorCode } from "../infrastructure/grpc-execution-adapter.ts";
export { WorkspaceRegistry, resolveWorkspacePath, isWithinRoot, canonicalizeWithinRoot } from "./execution-workspace.ts";
export {
  createExecutionRuntime,
  buildWorkspaceRegistry,
  resolveExecutionRuntimeMode,
  EXECUTION_RUNTIME_MODES,
  DEFAULT_EXECUTION_RUNTIME_MODE,
} from "../infrastructure/execution-runtime-selection.ts";
export {
  deriveExecutionId,
  parseExecutionId,
  classifyTransportOutcome,
  isTransportRetryable,
  endsLogicalAttempt,
  jobOutcomeForTransport,
  hasTransportTrace,
  computeTransportBackoffMs,
  resolveTransportRetryPolicy,
  formatTransportAudit,
  TRANSPORT_OUTCOME_CLASSES,
  EXECUTION_TRANSPORT_EVENTS,
  DEFAULT_TRANSPORT_RETRY_POLICY,
  NO_TRANSPORT_RETRY_POLICY,
} from "./execution-attempt.ts";
export type {
  TransportOutcomeClass,
  ExecutionTransportEvent,
  ExecutionTransportRetryPolicy,
  TransportTrace,
  ReconciledResult,
  JobOutcomeDecision,
} from "./execution-attempt.ts";
export { ReconcilingExecutionRuntime } from "../ports/execution-transport.ts";
export { computeBackoffMs, computeRetryDelayMs, isRetryableCategory, DEFAULT_BACKOFF_POLICY } from "./job-retry.ts";
export { canTransitionJob, isJobTerminal, createBackgroundJob, transitionJob } from "../domain/job-state-machine.ts";
export {
  deriveRelationship,
  isAncestorManager,
  isDescendant,
  isDirectReport,
  managerChain,
  relationshipFromTargetPerspective,
  validateOrgGraph,
} from "../domain/hierarchy.ts";
export { evaluateToolRequest } from "./permission-gateway.ts";
export { canTransition, createAgentRun, isTerminal, setAgentRunStep, transitionAgentRun } from "../domain/state-machine.ts";
export { canTransitionTool, isToolExecutionTerminal, transitionToolExecution } from "../domain/tool-state-machine.ts";
export {
  loadAgentRun,
  loadAgentRunEvents,
  loadAgentRunsForAgent,
  loadAgentRunsForTask,
  loadChildRuns,
  loadToolExecutionsForRun,
  loadControlRequestsForRun,
  loadMessage,
  loadOrgActor,
  listOrgActorsForCompany,
  loadAuthorityPolicies,
  createAuthorityPolicy,
  loadConflictsForRun,
  loadConflict,
  loadSkillResolutionContext,
  loadApprovalRequest,
  listPendingApprovalsForRun,
  getAgentHealth,
  countRecentRecoveryAttempts,
  listActiveAgentRuns,
  listExpiredPendingApprovals,
  loadJob,
  listJobsByState,
  countJobsByState,
} from "../infrastructure/store.ts";
