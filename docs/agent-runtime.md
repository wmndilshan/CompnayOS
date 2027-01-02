# Agent runtime

## Autonomous runs

A person gives an agent an objective (`postStartAgentRun`); from there a model
works on it. The model proposes, the runtime decides.

```text
AgentDriver (agent-driver.ts)      every second: takes free runs under a lease, settles
   │                               approvals, tasks, crashed drivers and old worktrees
   ▼
AgentLoop.drive (agent-loop.ts)    checkpoint → limits → model call → tool calls → again
   │            │
   │            └─ AgentModelPort ─ model-gateway.ts: routes, fallback, rate, cost
   ▼
ToolExecutionRuntime               permission, authority, approval, idempotency, audit
   ▼
Rust worker                        sandboxed, in the run's own git worktree
```

- **State.** The run is an ordinary `AgentRun`. `agent_sessions`, `agent_session_messages` and `model_calls` hold the rest. A step is stored before it is acted on, so another process can go on from any point. Reasoning text from a provider is never stored.
- **Done** is not the model's word. On `finish`, the runtime runs the repository's lint, build and test commands itself, takes the patch, and sends the agent back if a check fails or changes files. After four refusals the run is blocked for a person.
- **Never twice.** A tool call keeps its id across restarts. One whose outcome is unknown is not repeated; the model is told to look.
- **Stops** (state `BLOCKED`, with the reason): a budget is used up (calls, tools, tokens, money, minutes, for the run and for the mission), the same result five times, eight failures in a row, three replies without an action, no model available, or the agent asks for help. A person can answer and resume, with more budget if needed.
- **People** can pause, cancel, take over, send a message, decide approvals and look at every patch while it runs. Taking over parks the run; it goes on when it is given back.
- **Alone or with a team.** An agent with reports decides after a short look: one connected change is done alone, large independent parts are given out. It is told what earlier work in the repository took. Whoever starts the work can fix this with `strategy` (`auto`, `solo`, `team`). No extra model call is made for the choice.
- **Missions.** Each task is a run in its own worktree. Someone who was given a task can split it again, three levels deep at most, and never to someone who waits for it. A part can have a budget (`budgetUsd`): it covers everything handed on below it, is never more than its giver has left, and is checked before every model call for all parts around a run. A part that has used it up ends as failed and the giver is told. The run page shows the parts on all levels with their state and cost; pausing any run pauses what works for it. A task of an agent who becomes unavailable goes to a colleague with the same role, together with the work so far.
- **Reviews** are arranged by the runtime, not by the model. Every part of a mission is reviewed by someone who had no part in it, and enters the coordinator's worktree only with an approval of exactly those bytes. Work of a single agent needs the same when `patch-risk.ts` finds a reason in the patch itself: access control, stored data, delivery, dependencies, fewer tests, much code, or no checks. `COMPANYOS_REVIEW=always` asks for it every time. A changed patch needs a new review. A review that breaks off is given to someone else once; if nobody can do it, a person decides. A rejected part of a mission goes back to its author once by itself, with the findings; after that the coordinator decides.
- **Knowledge.** An agent can propose a convention, a decision or a pitfall of the repository, with the evidence and the files it is about. A person confirms or retires it on the repositories page. Only confirmed entries are told to later runs. Colleagues in the same mission who start afterwards are told a proposal too, marked as unconfirmed. An entry says so when one of its files has changed since. Nothing an agent proposes changes a policy, a skill or an authority rule.
- **Load.** Programs wait for their place in the worker, which sets aside memory and cores before it starts one ([rust-execution-runtime.md §8](rust-execution-runtime.md)). A run has a priority (normal, urgent, first) that only changes the order. A run that could not get a place for ten minutes tries again later; that is not a failure of its work. The health page shows what the machine has promised and who waits.
- **Outages.** While the execution worker does not answer, a run waits up to 90 seconds without calling a model, then goes on or is blocked for a person. On SIGTERM the app gives its runs back, so that the next process takes them at once.
- **Delivery.** A person approves a patch, and then, as a separate step, can have it put on a local branch `companyos/<patch>`: one commit on the base that was checked, with the evidence in its message. No checkout and no existing branch is touched. The console says whether the repository has moved on and whether the change still fits.
- **Publishing** (`publisher.ts`) is a third, separate decision, for repositories where someone who may govern has set a GitHub repository, a target branch and a stored token. It puts exactly the approved commit on GitHub: the commit is made again there, and no branch names it unless its id is the approved one. Then it opens one pull request. Every step looks first at what is there, so after a lost answer the same request finds the work and does not repeat it. A branch that holds anything else is left alone. Changes to workflows need a confirmation of their own, because GitHub may run them with the repository's secrets.
- **Merging** is a fourth decision and off until someone allows it for the repository. It is refused while checks run or have failed, when a branch rule forbids it, and when the published branch no longer holds the approved commit. Having no checks at all and a target that moved on are warnings a person must accept one by one. Agents can do none of this.
- **Old runs.** With `COMPANYOS_KEEP_DAYS` set, the conversations of runs that ended longer ago are deleted; the run, its patches, its cost and the audit events stay. Nothing is deleted without the setting.
- **Models** are data (`model-catalogue.ts`, or `COMPANYOS_MODELS`): providers with an OpenAI-compatible API, prices, context sizes and routes by role and purpose.

The driver needs a process that stays alive. On hosting that only runs while a
request is open, start the app somewhere else and set `COMPANYOS_AGENT_DRIVER=off` there.

| Check | What it shows |
|---|---|
| `scripts/verify-agent-lifecycle.ts` | What the runtime guarantees, with a scripted model: control, recovery, limits, missions, refused lies. Nothing about real models. |
| `scripts/eval-agents.ts` | Real models on real tasks, judged by tests the agents never see. Costs a little money. |
| `scripts/eval-context.ts` | Whether the context tool returns the code that a task needs. |
| `scripts/eval-reviews.ts` | Whether reviewers find planted defects and let sound patches through. |
| `scripts/verify-publishing.ts` | Publishing and merging against a stand-in for GitHub that keeps a real repository. No proof of how GitHub itself behaves. |
| `scripts/verify-service.ts` | Checks with a PostgreSQL of their own. |
| `scripts/verify-workbench.ts` | Terminals, the Studio's functions, taking over and handing back, with a scripted model. |
| `scripts/verify-environment.ts` | A project with npm packages, PostgreSQL, Redis, an API and a worker, from preparing it to the local branch, through two crashes. Uses the npm registry. |
| `scripts/verify-postgres.ts`, `scripts/verify-backup.ts` | The control plane on a real PostgreSQL server; a backup, a lost database and the way back. |
| `scripts/eval-hostile-sessions.ts` | Bombs in terminals and services. **Only in a disposable virtual machine.** |
| `scripts/eval-overload.ts` | Many heavy programs at once. **Only in a disposable virtual machine.** |

## Backup and restore

```bash
node scripts/backup.mjs create  /backups/2027-01-01   # a new folder
node scripts/backup.mjs check   /backups/2027-01-01   # every file against its checksum
node scripts/backup.mjs restore /backups/2027-01-01   # only into an empty database
```

It takes the database the app uses (`DATABASE_URL` while the app runs, or
`COMPANYOS_DATA_DIR` with the app stopped) and the worker's records, if
`EXECUTION_RUNTIME_STORE` is set. After a restore everyone signs in again, and runs
that were under way wait for a person, because nobody knows what they did after the
backup was made.

Not in it, on purpose: the **credential key** (keep it somewhere else; without it the
stored credentials must be entered again) and the **git repositories**. Work in an
agent's worktree that was not yet taken as a patch is in neither.

## The workspace: terminals, packages, services and people

There is one workspace per run: its git worktree. The agent's tools, terminals, checks,
the Studio and the patch all work on that same folder, and who may change it is decided
in one place (`infrastructure/workbench.ts`).

- **Studio** (run page → Open studio): files, editor with definitions, references and errors from the worker's code index, terminals, checks, packages and a comparison with the base. It always shows the worktree as it is now. Saving names the content that was read; if someone changed the file meanwhile, the save is refused.
- **One writer at a time.** A person can look while the agent works, and change things only after taking the run over. Handing it back tells the agent which files changed. Checks and reviews from before a person's change do not count any more.
- **Terminals.** A real terminal (PTY) in the `TERMINAL` sandbox profile, without a network, with the services that the repository's tests have. At most three per run and twelve hours each. They survive a restart of the app, and the screen continues where it was; they end with the worker, and the console says so. Opening and closing are audited; **what is typed is not**.
- **Agents** get a terminal (`terminal.exec`) and may install packages (`package.install`) only where the repository allows it (console → Repositories → Also allowed). Both are off at first. What a shell changes is compared with what the agent was allowed to do: a deletion nobody approved, or a path outside its rights, stops the run from finishing.
- **Packages** come from the lock file, for npm, pnpm, Python, Cargo and Go, and only from registries the worker's operator allowed. See [rust-execution-runtime.md §5.10](rust-execution-runtime.md).
- **Services** for tests and terminals: PostgreSQL, Redis, and programs of the repository itself. They live and end with the sandbox that needs them.

**Limits.** Programs in a worktree can read every tracked file, so a secret that was
*committed* can be read there, although the file tools withhold it. Keep secrets out of
the repository. There is no graphical debugger; `node inspect` works in a terminal. Not
possible: code hosts other than GitHub, containers, and several projects with lock
files of their own in one repository.

## History of the runtime

This document describes the real runtime implementation under `src/lib/os/runtime/`,
built incrementally as Phase D, Slices 1–8. It supersedes the previous version of
this file, which described an aspirational LangGraph-shaped loop that was never the
actual implementation — the legacy scripted demo engine (`src/lib/os/store.ts`'s
`tickWorkflowRun`/payment-refactor flow) is separate and untouched by any of this.

Two runtimes coexist on purpose:

- **`src/lib/os/store.ts` + `engine.ts`-shaped demo flow** — the scripted, deterministic
  payment-refactor walkthrough (workflow nodes, `Agent.status`, `tasks`, `messages`,
  `approvals`). This is the product's demo/seed-data path and the primary regression
  scenario every slice must keep working.
- **`src/lib/os/runtime/`** — the new, formal runtime described below: `AgentRun` state
  machine, `ToolExecution` lifecycle, permission gateway, safe checkpoints, mailbox,
  an organizational hierarchy + authority engine (Slice 4.5), a skill/policy runtime
  that can block an `AgentRun` on an unresolved conflict (Slice 5), an approval
  runtime for explicit risky-action authorization (Slice 6), a Runtime Supervisor +
  Agent Health system that observes liveness/progress and recovers stuck runs
  (Slice 7), and (as of Slice 8) a durable background job runtime with worker
  leases, retry/backoff, and dead-lettering — the first real scheduler behind
  Slice 7's health sweep and Slice 6's approval expiry, both of which previously had
  no periodic trigger at all. This is real, tested, PGLite-verified infrastructure —
  not a redesign of the demo, an addition alongside it.

## Agent vs AgentRun

`Agent` (`agents` table, `AgentRecord` in `src/lib/os/types.ts`) is the persistent
identity: name, role, budget, team/manager, current status string. It does not carry
execution state machine semantics — `Agent.status` is a coarse display string
(`idle`, `planning`, `blocked`, ...) set by the legacy engine.

`AgentRun` (`runtime/types.ts`) is a single, formal execution attempt: one run of one
agent against one task/workflow node, with a real state machine, typed failure/block
reasons, and an append-only event log (`agent_run_events`). An agent can have many
AgentRuns over its lifetime (retries, parallel workflow nodes, child runs).

```mermaid
erDiagram
  AGENT ||--o{ AGENT_RUN : "has many"
  AGENT_RUN ||--o{ AGENT_RUN_EVENT : "emits"
  AGENT_RUN ||--o{ TOOL_EXECUTION : "requests"
  AGENT_RUN ||--o{ RUNTIME_CONTROL_REQUEST : "may receive"
  AGENT_RUN }o--|| ORGANIZATIONAL_ACTOR : "belongs to (via agent_id)"
```

## AgentRun state machine

States (`AGENT_RUN_STATES`, `runtime/state-machine.ts`):

```mermaid
stateDiagram-v2
  [*] --> CREATED
  CREATED --> QUEUED
  CREATED --> CANCELLED
  QUEUED --> PREPARING
  QUEUED --> CANCELLED
  PREPARING --> RESOLVING_CONTEXT
  PREPARING --> BLOCKED
  PREPARING --> FAILED
  PREPARING --> CANCELLED
  RESOLVING_CONTEXT --> PLANNING
  RESOLVING_CONTEXT --> BLOCKED
  RESOLVING_CONTEXT --> FAILED
  RESOLVING_CONTEXT --> CANCELLED
  PLANNING --> EXECUTING
  PLANNING --> WAITING_FOR_APPROVAL
  PLANNING --> BLOCKED
  PLANNING --> FAILED
  PLANNING --> CANCELLED
  EXECUTING --> VALIDATING
  EXECUTING --> WAITING_FOR_APPROVAL
  EXECUTING --> BLOCKED
  EXECUTING --> PAUSED
  EXECUTING --> FAILED
  EXECUTING --> CANCELLED
  VALIDATING --> COMPLETED
  VALIDATING --> EXECUTING
  VALIDATING --> WAITING_FOR_APPROVAL
  VALIDATING --> BLOCKED
  VALIDATING --> FAILED
  WAITING_FOR_APPROVAL --> EXECUTING
  WAITING_FOR_APPROVAL --> VALIDATING
  WAITING_FOR_APPROVAL --> CANCELLED
  WAITING_FOR_APPROVAL --> FAILED
  BLOCKED --> PREPARING
  BLOCKED --> RESOLVING_CONTEXT
  BLOCKED --> PLANNING
  BLOCKED --> EXECUTING
  BLOCKED --> CANCELLED
  BLOCKED --> BLOCKED
  PAUSED --> EXECUTING
  PAUSED --> CANCELLED
  COMPLETED --> [*]
  FAILED --> [*]
  CANCELLED --> [*]
```

Documented gap: `VALIDATING` has no direct edge to `CANCELLED` and `PAUSED` is only
reachable from `EXECUTING`. Both are known Slice 1/3 limitations, not bugs — a
pending PAUSE request evaluated while the run is outside `EXECUTING` simply stays
`PENDING` until a later checkpoint from a state that does allow it.

`BLOCKED → BLOCKED` (Slice 5) is a legal self-loop, not a no-op transition guard
bypass: it lets skill re-resolution update `blockedDetail`/`blockingConflictIds`
when some but not all open conflicts have cleared, without ever claiming the run
left `BLOCKED` when it didn't (§27 — a partially-resolved run must stay blocked).

`transitionAgentRun` is the only way to change `.state` — it validates via
`canTransition`, returns the next `AgentRun` plus a structured `AgentRunEvent`, and
callers persist both. `setAgentRunStep` sets the finer-grained `.step` (READING,
RUNNING_TOOL, ...) and only succeeds while `state === "EXECUTING"`.

## ToolExecution lifecycle

Every tool call an agent makes goes through `ToolExecutionRuntime.requestTool()`
(`runtime/tool-execution.ts`), which creates a `ToolExecution` row and drives it
through its own, separate state machine (`runtime/tool-state-machine.ts`):

```mermaid
stateDiagram-v2
  [*] --> REQUESTED
  REQUESTED --> VALIDATING
  REQUESTED --> FAILED
  REQUESTED --> CANCELLED
  VALIDATING --> AUTHORIZING
  VALIDATING --> FAILED
  VALIDATING --> CANCELLED
  AUTHORIZING --> AUTHORIZED
  AUTHORIZING --> DENIED
  AUTHORIZING --> WAITING_FOR_APPROVAL
  AUTHORIZING --> FAILED
  AUTHORIZING --> CANCELLED
  WAITING_FOR_APPROVAL --> AUTHORIZED
  WAITING_FOR_APPROVAL --> DENIED
  WAITING_FOR_APPROVAL --> CANCELLED
  AUTHORIZED --> RUNNING
  AUTHORIZED --> FAILED
  AUTHORIZED --> CANCELLED
  RUNNING --> SUCCEEDED
  RUNNING --> FAILED
  RUNNING --> CANCELLED
  SUCCEEDED --> [*]
  DENIED --> [*]
  FAILED --> [*]
  CANCELLED --> [*]
```

A tool failure is **not** the same as a run failure — `ToolExecutionRuntime` is
deliberately separate from `AgentRuntime` so a failed `git.diff` doesn't
automatically fail the whole `AgentRun`; the caller decides what to do next.

## Permission Gateway

`evaluateToolRequest()` (`runtime/permission-gateway.ts`) answers: *may this
agent/role run this tool against this path, at this risk level?* Three layers,
in order:

1. **Tool allow-list**: `identity.tools` (the agent's own list) union `ROLE_TOOLS`
   (`tools.ts`, keyed by a fuzzy-matched canonical role).
2. **Boundaries**: `BOUNDARIES[role]` (`qa.ts`) — denied tools, denied/allowed path
   globs, for four boundary roles (qa, backend, security, architect).
3. **Risk-based approval**: `evaluatePermission()` (`permissions.ts`) — LOW/MEDIUM
   auto-allow, HIGH/CRITICAL require approval (`WAITING_FOR_APPROVAL` — see the
   Approval runtime section below for what actually resolves that wait as of
   Slice 6; Slices 2/3 left the wait itself real but nothing consumed it).

This is a **different question** from the Slice 4.5 Authority Engine and the
Slice 6 Approval runtime (both below): Permission Gateway asks "may this tool
run," Authority Engine asks "may this actor direct that actor," Approval asks
"has an authorized actor explicitly authorized this one concrete action." All
three apply where relevant; none subsumes another.

## Safe checkpoints, pause / cancel / takeover

`RuntimeControlRequest`s (PAUSE / CANCEL / TAKEOVER) are persisted independently of
`AgentRun.state` — "a human asked to pause" and "the run has actually paused" are
distinguishable and race-safe. `CheckpointProcessor.processCheckpoint(runId, kind)`
is the only place a pending request is evaluated and, if the current state allows
it, applied. It is only ever called from a named safe point
(`RUNTIME_CHECKPOINT_KINDS`: CONTEXT_RESOLVED, PLAN_COMPLETED, BEFORE_TOOL,
AFTER_TOOL, PATCH_PREPARED, TESTS_COMPLETED, BEFORE_VALIDATION,
VALIDATION_COMPLETED, BEFORE_COMPLETION) — never mid-atomic-operation. This is
cooperative interruption, not preemptive: a tool that is already `RUNNING` always
finishes; a pending pause only takes effect at the next `AFTER_TOOL` checkpoint.

Priority when multiple requests are pending: `CANCEL (3) > TAKEOVER (2) > PAUSE (1)`.
CANCEL supersedes any weaker pending request outright.

## Mailbox and message priority delivery

`Mailbox` (`runtime/mailbox.ts`) delivers `RuntimeMessage`s to an `AgentRun` at the
same safe checkpoints control requests use — deliberately reusing that mechanism
rather than inventing a second interrupt model. See `docs/runtime-dataflow.md` for
the full message state machine and checkpoint-priority-eligibility table.

**Control always outranks messages**: `processCheckpoint` only consults the mailbox
on the `CONTINUE` path, i.e. only once no pending PAUSE/CANCEL/TAKEOVER applies.

## Organizational hierarchy + authority engine (Slice 4.5)

Two new, deliberately separate modules:

- **`runtime/hierarchy.ts`** — pure org-graph traversal: manager chains, relationship
  classification (`self`, `manager`, `direct-report`, `ancestor-manager`,
  `descendant`, `same-team`, `same-department`, `cross-department`, `unrelated`),
  and structural validation (cycles, self-management, cross-company references).
  No DB access; callers load the actor set via `HierarchyStorePort`.
- **`runtime/authority.ts`** — `evaluateAuthority({actor, action, target, orgActors})`
  answers *may this actor issue this organizational command against this target?*
  Company → department → team → role → actor policy levels are walked with
  **deny-wins** inheritance: a lower level can never silently widen a higher level's
  explicit deny. Absent any configured policy, strict structural defaults apply —
  ordinary messaging stays permissive; command/delegation/control actions require
  either an explicit allow or a clear downward (manager → report) relationship.

This is intentionally **not** merged into the Permission Gateway — see
`docs/runtime-dataflow.md` for the full rationale, the reused org substrate
(`agents.manager_id`/`team_id`, `teams.department_id` — present since the very
first migration but unused until now), and the wiring into `Mailbox`/
`CheckpointProcessor` as optional dependencies (`AuthorityGate`, implementing the
narrow `MessageAuthorizationPort`/`ControlAuthorizationPort` seams).

## Skill / policy runtime (Slice 5)

`runtime/skill-runtime.ts`'s `SkillRuntime` answers a third, distinct question:
*what rules govern this work?* — separate from the Permission Gateway ("may this
tool run") and the Authority Engine ("may this actor direct that actor"). It does
not reimplement `lib/os/skills.ts`'s pure `detectSkillConflicts`/`compileSkillContext`
— it adapts their output into a runtime gate on `AgentRun`.

`AgentRuntime.resolveContext(runId, context)` drives `PREPARING → RESOLVING_CONTEXT`,
then:

1. Loads the applicable `SkillPackage`s for the run's resolved scope chain
   (company → project → repository → agent — the only scopes with real
   `skill_assignments` data; see `runtime/store.ts`'s `SKILL_SCOPE_PRIORITY`, which
   replaces `lib/os/skills.ts`'s dead, unused `SCOPE_RANK`/`scopeRank`).
2. Runs `detectSkillConflicts()` unmodified.
3. Persists/reuses each conflict by a deterministic fingerprint (skill ids + rule
   subject/scope pairing) in `skill_conflicts` — additive `run_id`/`fingerprint`/
   `resolution_source`/`resolved_at`/`higher_scope`/`lower_scope` columns
   (migration 0011), the same table `lib/os/store.ts`'s legacy demo seeding
   already writes to.
4. If any conflict is still open (governance has not recorded a resolution via
   `isConflictMarkedResolved`), the run transitions to `BLOCKED` with
   `blockedReason: "SKILL_CONFLICT"` and `blockingConflictIds` set — **no prompt
   is compiled, no model call happens, no tool executes**.
5. Otherwise `compileSkillContext()` runs and the run advances to `PLANNING` with
   `skillContextFingerprint`/`resolvedSkillIds` recorded.

`AgentRuntime.reresolveBlocked(runId, context)` is the resume path: it only accepts
a currently-`BLOCKED` run, re-runs the same resolution algorithm (never trusts a
stale DB status without re-deriving), and either stays `BLOCKED` (self-loop, if
some but not all conflicts cleared) or advances `BLOCKED → RESOLVING_CONTEXT →
PLANNING`. It deliberately does not touch `PAUSED` or terminal runs — those remain
the concern of runtime controls (Slice 3) and the state machine's own terminal
guard, respectively.

Conflict resolution is never invented by this module — it reuses whatever
governance already resolved the underlying `PolicyCase` (Raft/Paxos/PBFT via
`persistResolvedPolicies()`, a Change Request, or a human decision), read through
`isConflictMarkedResolved`. A `DECISION` mailbox message (Slice 4) is communication,
not authority — delivering one never unblocks a run on its own.

`ResolvedSkillContext` (the compiled, runtime-effective representation) is kept
structurally separate from `SKILL.md` source text: it stores applied skill ids,
effective rules, and a fingerprint, not a giant rendered prompt blob — enough to
explain/reproduce a decision without re-rendering it.

## Approval runtime (Slice 6)

A fourth, independent gate. Permission asks *is this action potentially
allowed*; Authority asks *who may direct/decide for whom*; Skill/Policy asks
*does this comply with applicable rules*; Approval asks *has an authorized
actor explicitly authorized this one concrete action*. None substitutes for
another — all four must independently pass before a high-risk tool executes.

`runtime/approval-runtime.ts`'s `ApprovalRuntime` owns the `ApprovalRequest`
lifecycle only (`PENDING → APPROVED | REJECTED | EXPIRED | CANCELLED`, terminal
once decided) — persisted in a new, small `runtime_approval_requests` table
(migration 0012), deliberately **not** the legacy `approval_requests` table
(owned by `lib/os/store.ts`'s scripted workflow/change-request demo: keyed by
`workflow_run_id`, `decided_by` hardcoded to the literal `"human.operator"`,
never linked to any `AgentRun`/`ToolExecution`). This mirrors the precedent set
by Slice 4's Mailbox (`runtime_messages`, distinct from the legacy `messages`
table).

An `ApprovalRequest` authorizes exactly the `ToolExecution` it names, once —
never a standing grant, never later or different input, enforced by a
deterministic `actionFingerprint` (tool id, path, redacted input summary, run
id, skill context fingerprint) recomputed at decision time. A fingerprint
mismatch denies the resume even after approval, without touching the approval
row itself (the human decision stays historically true — only the tool's
resume is blocked).

`ToolExecutionRuntime.requestTool()`'s `"require-approval"` branch now (when an
`ApprovalRuntime` is configured) creates a real `ApprovalRequest`, links
`ToolExecution.approvalId`, and — new in this slice — transitions the
**AgentRun itself** to `WAITING_FOR_APPROVAL` with `waitingApprovalId` set (both
fields existed since Slice 1/2 but were dead until now). `decideApproval()` is
the authority-gated entry point: it calls `ApprovalAuthorizationPort` (see
below), then re-runs the full revalidation chain before resuming anything —
never trusts the state captured when the request was created.

**Revalidation order** (`ToolExecutionRuntime.resumeAfterApprovalGranted`):
reload `AgentRun` → clear `WAITING_FOR_APPROVAL` (only now, so the run's own
executability check doesn't fail against its own waiting state) → re-check
`NON_EXECUTABLE_RUN_STATES` (catches an interleaved CANCEL) → **re-resolve
skills** (a conflict discovered only now still blocks — approval cannot
override it, exactly as Slice 5 already refuses to trust a stale conflict
status) → re-run the Permission Gateway (catches a role/tool-list change since
the request was made, but does not re-deny merely for being high-risk — that
question was already answered by the approval decision) → authorize the
`ToolExecution` → execute.

**Approval decision authority** is a new `AuthorityAction` (`APPROVAL_DECIDE`)
with its own structural default in `authority.ts`'s `evaluateApprovalAuthority`
— risk-tiered minimum `OrganizationalActor.authorityLevel` (LOW/MEDIUM: 0,
HIGH: 10, CRITICAL: 40) rather than relationship topology, since "may approve"
is not a command/direct relationship the way `COMMAND_SEND` is. Self-approval
is always denied structurally (approval is a check *by* someone else). An
explicit `APPROVAL_DECIDE` policy grant still overrides the default in either
direction, same deny-wins inheritance as every other authority action.

**Concurrency**: `ApprovalRuntimeStorePort.tryClaimPending()` is an atomic
conditional update (`WHERE status = 'PENDING'` in the real adapter, `RETURNING
*`) — two concurrent decisions on the same request race at the database, not
in application code; the loser's write affects zero rows and returns `null`
rather than silently overwriting the winner's decision. `AgentRuntime.cancelAgentRun`
and `CheckpointProcessor`'s CANCEL application both (optionally) cancel any
still-`PENDING` `ApprovalRequest` for the run, so a stray later decision can
never resume a tool for a run that no longer exists in an executable sense.

Rejection does not fail the whole `AgentRun` — the run returns to `EXECUTING`
so the agent may replan, ask again, or stop, matching the same "tool failure
is not run failure" philosophy `ToolExecutionRuntime` already applies. A
`DECISION` mailbox message never counts as an approval, mirroring the existing
rule that a mailbox message never resolves a skill conflict — only a real
`ApprovalRequest.status = APPROVED` through this module authorizes
continuation.

## Runtime Supervisor + Agent Health (Slice 7)

A fifth, orthogonal concern: Permission/Authority/Skill/Approval all answer
*may this specific effect happen*; Health/Supervision answers *is the AgentRun
itself still a going concern* — alive, progressing, not looping, within
budget — and if not, what deterministic recovery follows. Three roles, kept
deliberately separate (never one god-object):

- **Watchdog** (`runtime/watchdog.ts`, `assessHealth()`) — pure, DB-free
  observation + classification. Given an `AgentRun`, its current `AgentHealth`
  snapshot, a bounded recent-action window, and a `WatchdogPolicy`, it returns
  a `HealthAssessment` (`HEALTHY | DEGRADED | STALLED | LOOP_SUSPECTED |
  UNRESPONSIVE | RESOURCE_EXHAUSTED | CRASHED` + a typed reason code). It never
  calls a control/approval API and never mutates anything — an observation,
  not a decision.
- **RuntimeSupervisor** (`runtime/runtime-supervisor.ts`) — consumes a
  `HealthAssessment`, decides a `RecoveryAction` (`NONE | REQUEST_REPLAN |
  PAUSE | CANCEL | RESTART | REASSIGN | ESCALATE`), and coordinates
  intervention through the **existing** `CheckpointProcessor` (cooperative
  pause/cancel — see below) and `AgentRuntime.startAgentRun` (restart). It
  never mutates `AgentRun.state` directly and never invents a second control
  channel.
- **AgentResourceManagerPort** (`runtime/agent-resource-manager.ts`) — the
  allocation-only seam: same agent vs a replacement, via one deterministic
  scorer (`AgentResourceManager`). No model/compute allocation logic yet
  beyond this same-agent-vs-replacement decision; candidate discovery itself
  is a documented gap (wired to `noCandidates` in the composition root today).

**Heartbeat vs progress** (kept as two distinct timestamps on `AgentHealth`,
`lastHeartbeatAt`/`lastProgressAt`): a heartbeat means "this run is alive," a
progress signal means "this run did something meaningful" (`PROGRESS`,
`TOOL_COMPLETED`, `CHECKPOINT_REACHED` — never every log line/token, or loops
would read as healthy). A run can be alive-but-stalled (heartbeat healthy, no
progress for too long) — `STALLED`, distinct from `UNRESPONSIVE` (heartbeat
itself has gone silent).

**Loop detection** is deterministic, not LLM-based: the same action
fingerprint (`computeActionFingerprint()`, reused from Slice 6) repeated at
least `maxRepeatedActions` times in a bounded recent-action window, with no
progress signal newer than the oldest of those repeats. First loop suspicion
requests a replan (cheaper than a restart); only a persisting loop escalates
to cancel+restart.

**Governance/legitimate-wait exclusion** (`HEALTH_EXEMPT_RUN_STATES`):
`WAITING_FOR_APPROVAL`, `BLOCKED`, and `PAUSED` always assess `HEALTHY`/exempt
regardless of elapsed time — these are legitimate waits, not distress, and
`RuntimeSupervisor.handle()` re-derives this from a **freshly reloaded** run
(never the possibly-stale assessment) before acting, which is what actually
enforces the invariant under a race between assessment time and action time.

**Restart is never resume.** A restart always creates a genuine new `AgentRun`
via `AgentRuntime.startAgentRun({ parentRunId: oldRun.id, attempt: oldRun.attempt
+ 1, ... })` — the old run's own history (`createdAt`, events, failure reason)
is never rewritten; CANCEL is only cooperatively *requested* against it (Slice
3 semantics unchanged — it becomes `CANCELLED` at its own next safe
checkpoint, not synchronously with the supervisor's decision). Restarts are
bounded by `maxRestartAttempts` and a circuit breaker (recent recovery
attempts for the same task within a lookback window) — both escalate rather
than restart-forever.

**Concurrency**: two concurrent supervisor evaluations for the same run must
never both restart it. `AgentHealthStorePort.tryClaimRecovery()` is an atomic
conditional claim (a unique-PK insert on `agent_recovery_claims`, same pattern
as Slice 6's `tryClaimPending`) keyed on `runId::attempt::action` — not just
`runId::reasonCode`, so a run can still receive more than one *different*
intervention over its life (a replan, then later a cancel+restart if the loop
persists) while two concurrent evaluations of the *same* intervention can only
ever have one winner.

**Security violations** (`RuntimeSupervisor.handleSecurityViolation()`) get
dedicated, non-negotiable handling: request cancel, escalate, **never**
auto-restart — a compromised execution must not clone itself. This bypasses
the ordinary health-status decision tree entirely, since `SECURITY_VIOLATION`
is reported explicitly by a caller (e.g. a future Security Sentinel), not
derived by the Watchdog itself.

**A note on `"system"` and authority**: `RuntimeSupervisor`'s automated
interventions call `CheckpointProcessor.requestControl` with `requestedBy:
"system"` — the same privileged actor string `CheckpointProcessor` already
uses internally (e.g. rejecting stale pending requests). `checkpoints.ts`
exempts `"system"` from the Slice 4.5 `ControlAuthorizationPort` check for
exactly this reason: a supervisor intervention is a policy-driven, already-
decided action, not an external actor issuing a command that needs org-chart
authorization.

## Durable background jobs + worker leases (Slice 8)

The core invariant: **a worker process is disposable; a `BackgroundJob` row is
durable.** If the process executing a job dies mid-flight, the job itself must
not disappear — its lease simply expires and another worker reclaims it. This
closes a real gap Slice 7 left open: `HealthRuntime.assess()`/
`RuntimeSupervisor.handle()` and `ApprovalRuntime.expireIfPastDue()` both
existed with no periodic caller — nothing ever invoked them except an explicit
test or manual call. Slice 8 does not rewrite either module; it is the
scheduler they were both missing.

**State machine** (`runtime/job-state-machine.ts`, mirroring
`state-machine.ts`/`tool-state-machine.ts`'s exact pattern): `QUEUED → CLAIMED
→ RUNNING → SUCCEEDED`, with failure paths `RUNNING → RETRY_WAIT → QUEUED` and
`RUNNING → FAILED → DEAD_LETTER`, and `{QUEUED, CLAIMED, RETRY_WAIT} →
CANCELLED`. `SUCCEEDED`/`DEAD_LETTER`/`CANCELLED` are terminal.

**Atomic claiming** (`runtime/store.ts`'s `claimNextJob`): a two-step
select-then-conditional-update — the select picks the best candidate
(priority desc, `availableAt` asc, `createdAt` asc) among rows that are either
`QUEUED` and available now, or `CLAIMED`/`RUNNING` with an expired lease; the
UPDATE re-checks the same eligibility in its `WHERE` clause and bumps
`lease_token`. Two workers racing for the same row: only one UPDATE actually
matches, the loser retries against the next-best candidate. This mirrors
Slice 6/7's `tryClaimPending`/`tryClaimRecovery` precedent, adapted for
"claim the best of many rows" rather than "claim one known row."

**Lease token** (`leaseToken`, an incrementing integer): every successful
claim — whether a first-time `QUEUED` claim or a lease-expiry reclaim —
bumps it and consumes one execution `attempt` (a real bug was found and fixed
here during testing: the original design only incremented `attempt` on
reclaim, meaning `maxAttempts`/dead-lettering could never actually trigger
through the normal fail→retry cycle — fixed so every claim increments
`attempt` exactly once, and `completeJob`/`failJob` never touch it). All of
`renewLease`/`completeJob`/`failJob` reject unless the caller's `leaseToken`
still matches the persisted row — a stale worker whose lease was already
reclaimed can never complete or fail a job it no longer owns, even if it
doesn't know that yet (§37/§39 in the originating spec).

**Retry classification** (`runtime/job-retry.ts`) extends, not duplicates,
Slice 7's `RecoveryFailureCategory` with two job-specific categories
(`PROVIDER_UNAVAILABLE`, `WORKER_CRASH`). Retryable: `TRANSIENT`,
`RATE_LIMIT`, `TIMEOUT`, `PROVIDER_UNAVAILABLE`, `WORKER_CRASH`. Never
retryable: the same governance categories Slice 7 already refuses to
auto-retry (`SKILL_CONFLICT`, `PERMISSION_DENIED`, `APPROVAL_REJECTED`,
`INVALID_INPUT`), plus `SECURITY_VIOLATION`. Backoff is exponential with
bounded jitter (`computeBackoffMs`, an injectable random source for
deterministic tests) and honors a provider `Retry-After` hint when present
(bounded, never trusted unconditionally).

**Dead-lettering**: once `attempt >= maxAttempts` (or a non-retryable
category is hit on the very first attempt — invalid payload, permission
denied, etc.), the job becomes `DEAD_LETTER` and is never claimed again. Rows
are never deleted — they stay queryable for operator inspection.

**Idempotent enqueue**: `JobQueue.enqueue()` checks `idempotencyKey` first —
a duplicate key returns the *existing* job rather than creating a second row.
This prevents duplicate *logical* enqueue, not duplicate *execution*: at-least-
once delivery still means a job's handler can run more than once (lease
expiry, retry) — handlers must be idempotent or self-guard, the same
"contract, not a guarantee" every real job system makes.

**`agent.health.sweep`** (`runtime/job-handlers.ts`) is the first real
consumer of Slice 7's previously-uncalled `HealthRuntime.assess()`/
`RuntimeSupervisor.handle()`: it pages through active `AgentRun`s
(bounded batch size, cursor-paginated — enqueues a follow-up page rather than
scanning further in one job), re-assesses each, and hands any non-healthy
assessment to the unmodified `RuntimeSupervisor`. Exempt states
(`WAITING_FOR_APPROVAL`/`BLOCKED`/`PAUSED`) still come back `HEALTHY`/exempt
from the pure Watchdog and are never touched — verified via a live PGLite
probe and integration tests with **no manual supervisor call anywhere in the
test**, the slice's primary success criterion.

**`approval.expiry.sweep`** is the sweep Slice 6 explicitly deferred
(`ApprovalRuntime.expireIfPastDue` was always a lazy, on-read, single-id
check) — the handler just finds pending-and-expired rows and calls that same
unmodified method per row.

**Worker authority**: a `JobWorker` is infrastructure — it never bypasses
Permission/Authority/Skill/Approval. A job whose handler happens to touch the
agent runtime (like the health sweep, via `RuntimeSupervisor`) goes through
the exact same gated APIs any other caller would; the job layer schedules
execution, it never grants it.

**Future Rust compatibility**: `JobQueuePort`/`BackgroundJobHandler` are plain
serializable DTOs (no closures, no Node-only `EventEmitter`) so a future
`GrpcRustWorker` could implement the same contract without `BackgroundJob`,
retry policy, lease semantics, or the two real handlers changing — mirroring
Slice 7 §34's rule for `HealthSignal`/`HealthAssessment`. No gRPC exists yet;
this slice only proves the semantics in TypeScript.

**What this slice deliberately does not build**: no cron-expression parser
(`availableAt` is enough for delayed/scheduled jobs); no distributed lock
beyond a unique-PK "first insert wins" schedule-key row
(`runtime_job_schedules`); no in-process `setInterval` wiring a periodic
trigger — `enqueueScheduledSweeps()` exists and is idempotent per minute-
bucket, but nothing in this codebase currently calls it on a timer (a
deployment-level cron or an explicit operator action would); no workflow-engine
migration (the legacy scripted demo remains untouched).

## Audit / events

Every runtime module writes through the same `AuditPort.audit(actor, action,
resourceType, resourceId, summary)` (backed by `lib/os/store.ts`'s `audit()`,
visible on the Audit page). Structured events (`AgentRunEvent`,
`RuntimeControlRequest`, `RuntimeMessage` delivery states) are the source of truth;
audit rows are the human-readable trail layered on top. No hidden chain-of-thought
is ever written to either — message/audit content is structured operational text,
and secret-shaped values are masked via `redactForLog` before they reach an audit
summary (never before they reach the recipient of a real message).

## Execution runtime boundary (Phase D Slice 9)

Slice 8's note above — that the job contract was shaped so a future
`GrpcRustWorker` could implement it without domain changes — is now partly
realized, but at a *narrower* seam than that sentence anticipated. Rust does
**not** implement `JobQueuePort` and does not own the claim loop. Instead a new,
smaller port sits one level below the handler:

```text
BackgroundJob -> JobWorker -> handler -> ExecutionRuntimePort -> Local TS | Rust gRPC
```

`ExecutionRuntimePort` (`runtime/execution-runtime.ts`) is a three-verb,
capability-based boundary: `execute`, optional `cancel`, optional `health`.
Everything crossing it is plain serializable JSON. Two adapters implement it —
`LocalTsExecutionAdapter` (in-process, the default) and
`GrpcRustExecutionAdapter` (the worker in `runtime-rs/`) — and callers cannot
tell which one they hold.

**What this does not move.** Job claim, lease, renewal, retry classification,
backoff and dead-letter all remain exactly where Slice 8 put them, in
`JobWorker` and `job-retry.ts`, unchanged by this slice. So do
Permission/Authority/Skill/Approval/Audit. Rust receives an already authorized
request and can do nothing but run one registered capability against one
authorized workspace root; it makes no governance decision and cannot call back
into CompanyOS.

One job type crosses the boundary today: `workspace.hash`, backed by the
`hash.files` capability (sha256 over workspace-scoped files). Since Slice 12 a
second production capability, `repository.scan`, is registered and reachable
through the same port; it is not yet wired to a BackgroundJob type. Runtime failures
map into the **existing** `JobFailureCategory` taxonomy rather than a new one —
a worker outage becomes `PROVIDER_UNAVAILABLE`, which the existing retry policy
already treats as retryable, so an outage schedules `RETRY_WAIT` and a later
attempt succeeds once the worker is back.

Selection is `EXECUTION_RUNTIME=local|rust-grpc`, defaulting to `local`, so
ordinary development never depends on the Rust process. There is deliberately no
silent fallback from Rust to local — an outage must stay visible.

Full detail, including the gRPC contract, protocol versioning, workspace path
rules, secret isolation, concurrency model, and measured TS-vs-Rust performance:
**`docs/rust-execution-runtime.md`**.

## Execution idempotency (Phase D Slice 10)

Slice 9 closed with one gap open: at-least-once delivery plus a future effectful
capability could double-execute. Slice 10 closes it **before** any effectful
capability ships, so the mechanism is proven by a pure capability and a
clearly-labelled test seam rather than debugged against real side effects.

A **fourth** kind of idempotency now exists, and the four must not be confused:

| Level | Prevents | Owner |
| --- | --- | --- |
| `BackgroundJob.idempotencyKey` | duplicate *logical jobs* being enqueued | job queue |
| job lease + `leaseToken` | two workers *committing* the same job | `JobWorker` |
| `ToolExecution.id` + approval fingerprint | a tool running under a stale authorization | `ToolExecutionRuntime` |
| **`ExecutionRequest.executionId` + execution record** | duplicate *execution* at the native boundary | execution runtime |

Only the last one can answer "did the effect already happen?", because only that
layer knows whether a request ever crossed into effectful work.

**The contract.** Before dispatching anything, the runtime atomically claims the
`executionId` in a durable store. What it finds decides everything:

- **nothing** → claim it, run, commit a terminal record, respond `NEW`
- **terminal record, same request** → replay the stored result, `REPLAYED`,
  **no dispatch** — including for stored `FAILED`/`CANCELLED`/`TIMED_OUT`
- **same id, different request** → `EXECUTION_ID_CONFLICT`, no dispatch, and the
  old result is never handed back
- **STARTED, owner alive** → `IN_PROGRESS`, no dispatch
- **STARTED, owner gone (a crash)** → decided by the capability's declared
  idempotency class: `PURE` may safely re-run; `NON_IDEMPOTENT` returns
  `EXECUTION_OUTCOME_UNKNOWN` and is **never** re-run automatically

That last line is the point of the whole slice. `hash.files` is `PURE`.
Nothing is classified `IDEMPOTENT` — a capability earns that only with a real
provider-side idempotency key or an effect ledger, never casually.

**Both adapters enforce this identically.** The local TypeScript adapter has its
own durable record store (`execution-record-store.ts`, `node:sqlite`), not just
the Rust worker. If the two diverged, "swap the adapter" would silently change
the system's safety properties — the exact failure the port exists to prevent.

**Fail closed.** An unreachable or unwritable record store yields
`EXECUTION_STORE_UNAVAILABLE` and no dispatch, *including* for `PURE` work;
conditional protection is protection that a later reclassification silently
loses. `Health.executionStoreReady` comes from a real write probe, and `ready`
follows it.

**Job retry vs transport retry stay distinct.** `job:{jobId}:{attempt}` is
unchanged: the same attempt re-sent is the same executionId and replays; a real
terminal failure driving a retry increments the attempt and is a genuinely new
execution. `JobWorker` still owns claim, lease, renewal, retry and dead-letter
entirely — Slice 10 moved none of it. One honest limitation remained at the end
of Slice 10: the control plane did not distinguish a *transport* failure from a
*terminal* failure when deciding to increment `attempt`, so a lost response
produced a new attempt id rather than reusing the old one. **Slice 11 closes
that** — see the next section.

Never described as exactly-once — the correct phrase is **at-least-once delivery
with durable execution deduplication**.

## Execution attempt semantics (Phase D Slice 11)

Slice 10 made the runtime safe against duplicate delivery. Slice 11 stops the
control plane from *manufacturing* duplicates, by separating two events it had
been conflating:

> **"Did the operation fail?"** is a different question from
> **"Did I fail to hear the answer?"**

A network failure must never, by itself, grant permission to perform the same
real-world side effect again.

### Five concepts, deliberately kept apart

These are distinct in the code, the types, the tests and the audit trail — the
word "retry" alone is never used for all of them:

| Concept | Owner | What it is | Identity |
| --- | --- | --- | --- |
| `BackgroundJob` | `JobQueue` | the durable unit of work | `job.id` |
| **`JobAttempt`** | `JobWorker` | ONE *authorized* pass at that work | `job.attempt` |
| `ExecutionRequest` | the job handler | the message describing that pass | `executionId` |
| **`TransportAttempt`** | the adapter | ONE *network try* at delivering it | counted, never named |
| `ExecutionRecord` | the execution runtime | the durable outcome (Slice 10) | `executionId` |

```text
BackgroundJob J
    │
    ├── JobAttempt #1 ─── executionId = job:J:1
    │        ├── TransportAttempt 1
    │        ├── TransportAttempt 2      ← ALL share ONE executionId
    │        └── TransportAttempt 3
    │
    └── JobAttempt #2 ─── executionId = job:J:2   ← new id ONLY because the
                                                    JOB policy decided, never
                                                    because a socket did
```

`BackgroundJob.attempt` already *was* the logical attempt — `store.ts`'s
`claimNextJob` is the single place it moves, once per claim — so **no migration
was required**.

### Execution identity belongs to the attempt, not the worker

`deriveExecutionId({ jobId, logicalAttempt })` is the one authoritative
derivation. `workerId`, the process id and any random value are deliberately
**not** inputs: if Worker A's lease expires and Worker B takes over the same
logical attempt, B derives the same id and replays rather than re-executing. A
`randomUUID()` per network try would destroy Slice 10's dedup outright.

### What each outcome is allowed to do

| Transport outcome | Re-send same id? | Consumes a JobAttempt? |
| --- | --- | --- |
| `SUCCESS_RESPONSE` | — | no |
| `TERMINAL_EXECUTION_FAILURE` | no | yes → the **existing** job retry policy decides |
| `TRANSPORT_UNAVAILABLE` / `TRANSPORT_TIMEOUT` | **yes**, bounded | only once the budget is exhausted |
| `PROTOCOL_ERROR` / `EXECUTION_ID_CONFLICT` | no | yes, terminally |
| `EXECUTION_OUTCOME_UNKNOWN` | **no** | yes, terminally — hard stop |

An *execution* timeout (the runtime enforced its deadline) is a real answer and
consumes an attempt. A *transport* timeout (the caller stopped waiting) is not
an answer and must not.

### The hard stop

`EXECUTION_OUTCOME_UNKNOWN` routes the job to `DEAD_LETTER` — the **existing**
terminal attention state; no new state was invented — with `lastErrorCode`
recording why, so an operator can find these precisely. It stops by *policy*,
with attempts still remaining, because the alternative is returning to `QUEUED`,
which would increment the attempt, mint a new executionId, and perform the
effect a second time while the first one's status is still unknown.

For an *effectful* capability an exhausted transport budget is treated
identically, because it is indistinguishable from an unknown outcome. That
decision is driven by Slice 10's capability class (`PURE` / `IDEMPOTENT` /
`NON_IDEMPOTENT`), never by a capability id.

### What did not change

`JobWorker` still owns claim, lease, renewal, retry and dead-lettering
completely. The existing `leaseToken` check is still what rejects a stale
worker's completion, and the existing `job-retry.ts` retryability table is still
the single authority on what gets retried. Slice 11 added a classification in
front of them, not a replacement for them.

Full detail, configuration and the required dataflow diagrams are in §16 of
`docs/rust-execution-runtime.md`.


## Capability registry (Phase D Slice 12)

Slice 12 turned the Rust worker into an **extensible execution substrate**
without adding a single side effect. The dispatcher was a `hash.files`-shaped
`match` plus a parallel class table; it is now a `Capability` trait, a
`CapabilityDescriptor` and a `CapabilityRegistry` built once at startup.

**What this changes for the control plane: almost nothing, deliberately.**
Governance, job semantics, lease, retry, approvals and authority all stay
exactly where they were. The registry is an implementation detail *below* the
`ExecutionRuntimePort`, and it is **not** an alternate route around
`ToolExecution` governance — a request still only reaches it after every gate
has already passed.

**Tool vs Capability — not 1:1.** A CompanyOS ToolExecution id and a Rust
capability id are different things at different layers, and this matters for
future slices:

| | CompanyOS Tool | Rust Capability |
| --- | --- | --- |
| Answers | *May this happen?* | *How is authorized work executed safely?* |
| Knows | agents, permissions, authority, approvals, org policy | a workspace root, a deadline, a cancel token |

One tool may use several capabilities, several tools may share one, and a tool
may be backed by none. Do not assume a mapping.

**A fifth axis to keep apart.** Alongside the four idempotency levels above,
Slice 12 documents three *retry-shaped* axes that are routinely conflated:

- **execution class** (`PURE`/`IDEMPOTENT`/`NON_IDEMPOTENT`) — a property of the
  **capability**: may we re-run after an unknown outcome?
- **failure retryability** — a property of **one failure occurrence**; logged
  for operators, never a competing authority to `executionFailureCategory`.
- **transport retry** (Slice 11) — a property of the **call**: did the request
  arrive at all?

**`repository.scan`** is the new capability: bounded read-only structural
inspection of a workspace subtree, `PURE`, implemented on **both** adapters
against one semantic contract and cross-checked by a contract test. It opens no
file — only directory metadata is read — so no file's contents can reach its
output. Hidden entries are excluded by default because dotfiles are where
secrets live. See `docs/rust-execution-runtime.md` §5.6 for its full contract,
bounds and security model.

---

## Supervised process execution (Phase D Slice 13)

Slice 13 adds `process.exec` — the **first capability in this runtime with a
real side effect**. Everything before it computed over a workspace and returned
an answer. This one starts an operating-system process, which can write files,
mutate caches and reach the network. The full contract, policy tables, measured
numbers and security limitations are in `docs/rust-execution-runtime.md` §18;
the dataflows are in `docs/runtime-dataflow.md`. What matters at the agent-
runtime level is below.

### It is not reachable from any agent path — deliberately

`process.exec` is reachable through `ExecutionRuntimePort` for **infrastructure
and tests only**. In this slice it is:

- **not** registered as a `BackgroundJob` handler (`workspace.hash` remains the
  only job-backed execution);
- **not** wired into `tool-registry.ts` or backing any `ToolExecution`;
- **not** reachable from a skill, workflow, or agent run.

No agent can cause a process to run. The Permission → Approval → ToolExecution
governance chain is neither bypassed nor relocated into Rust, because nothing
product-facing reaches this capability. Wiring it to a real tool is a separate,
reviewed decision — the kind that needs a permission scope and an approval
policy designed for it, not one that inherits whatever a generic tool id has.

### What it enforces, and what it does not claim

Enforced, and tested against real processes and real signals: **which** program
runs (an allowlist of four aliases resolved once at worker startup — no shell,
ever, and structured argv only, never a command string); **where** it starts
(workspace containment reusing the same `workspace.rs` implementation every
other capability uses); **what environment** it sees (built from nothing, with
an explicit allowlist — a real canary test proves no secret in the worker's own
environment reaches a child); **how much output** it retains (real byte bounds
with real truncation, both pipes drained concurrently so a noisy program is
truncated rather than deadlocked); **how long** it lives (a real deadline that
terminates the whole process *group*, not just the direct child, via
SIGTERM → grace → SIGKILL).

Not enforced, and therefore **not offered as a contract field**: memory limits,
CPU limits, filesystem namespace isolation, network egress policy, and syscall
filtering. `memoryMb`, `cpuTimeMs` and `networkAllowed` are absent from the
payload rather than accepted-and-ignored, and sending one is a hard refusal.

**Stated plainly: `process.exec` is supervised and policy-constrained, but not
yet a full hostile-code sandbox.** An allowlisted program runs as this user with
this user's full ambient authority. The allowlist is the blast radius. This is
the reason the capability is not reachable from an agent path in this slice.

### Why this matters for `EXECUTION_OUTCOME_UNKNOWN`

The four idempotency levels documented for Slices 10–12 stay exactly as they
were. What changes is that the `NON_IDEMPOTENT` branch is no longer theoretical.

`process.exec` is `NON_IDEMPOTENT` permanently — the runtime cannot inspect a
program's behaviour and cannot prove side-effect freedom for any real binary, so
the class must never be softened for a particular allowlisted program. When the
Rust worker dies between claiming an execution and committing its terminal
record, a restarted worker finds an orphaned `STARTED` record, resolves the
capability's class **before** deciding anything, refuses to re-run it, and hands
the control plane an explicit `EXECUTION_OUTCOME_UNKNOWN`. Routed as a job, that
becomes `DEAD_LETTER` and a human reconciles it.

This is proven end to end with a real SIGKILL of a real worker mid-effect: the
marker file the process wrote still shows exactly one line after restart. The
alternative — re-running — would be a duplicated real-world effect, and that is
precisely the failure this substrate refuses to have.

## Isolated coding workspaces + patch artifacts (Phase D Slice 14)

An agent that writes code does **not** edit the main checkout. It gets a
`CodingWorkspace`: a TypeScript-owned lifecycle record backed by a real,
isolated Git worktree, whose output is an immutable, fingerprinted
`PatchArtifact` that flows into review — and never, in this slice, into a
branch, a remote, or a merge.

### Ownership split

TypeScript owns **who** asked for the workspace, **why**, which AgentRun and
Task it belongs to, its review status, and its cleanup policy. Rust owns the
deterministic Git mechanics: worktree creation and removal, status inspection,
diff generation, patch validation. The boundary is the one every prior slice
drew, and no organizational governance moved into Rust.

One consequence worth stating: `CodingWorkspace` has **no `worktreePath`
field**. The workspace id *is* the worktree id the runtime derives its path
from, so neither the database, nor an agent, nor the UI ever learns this
machine's directory layout.

### Lifecycle

```
CREATING ──▶ READY ──▶ ACTIVE ──▶ REVIEWING ──▶ ACCEPTED ──┐
    │          │         │  ▲         │                     ├──▶ CLEANING_UP ──▶ CLOSED
    │          │         │  └─────────┤         REJECTED ───┘         ▲
    ▼          ▼         ▼            ▼                               │
  FAILED ──────────────────────────────────────────────────────────────┘
```

One authoritative transition graph; nothing outside
`transitionCodingWorkspace()` assigns `state`, and every invalid transition is
rejected and tested exhaustively. Three edges are load-bearing and easy to get
wrong:

- `ACTIVE → ACTIVE` is legal: an agent runs many commands and produces several
  patches over one workspace's life, and each is a real event that must not
  require a state change to record.
- `REVIEWING → ACTIVE` is legal: a reviewer asking for changes sends work back,
  which then produces a **new** artifact — never a mutated one.
- `FAILED → CLEANING_UP` is legal: a create that failed halfway may have left a
  real worktree on disk, and refusing to clean up a failed workspace would leak
  disk forever.

`ACCEPTED` does **not** mean merged. This slice performs no merge; what an
acceptance leads to belongs to a later governance slice.

### Repository identity

An agent never supplies a filesystem path. A workspace names a `repositoryId`,
which resolves — server-side — to a runtime workspace id, which the runtime
resolves to an authorized root from its own startup configuration. The
`repositories` table (which already existed) gained exactly one column for
this; no parallel repository model was invented. The database stores no host
path, so a checkout can be relocated without a data migration, and an
unrecognised id fails closed with `WORKSPACE_NOT_FOUND`.

### PatchArtifact immutability

Once generated, a `PatchArtifact` is never edited. Further work produces a new
artifact (P2), leaving P1 exactly as reviewed — permanently. The record is
frozen at construction, so a mutation is both a TypeScript error and a runtime
one, and a status change returns a **new** object carrying the same body, hash
and base commit through unchanged. What a reviewer approved is byte-for-byte
what was proposed.

`patchSha256` is a real SHA-256 over the patch body, computed and persisted.
The patch **body** lives behind a storage ref rather than inline: an artifact
is listed, indexed and audited, and carrying megabytes through all of that is
what makes a store unusable.

### Stale-base detection

Every artifact pins the `baseCommit` it was generated against — resolved from
`baseRef` at workspace creation, because a ref moves and a commit does not. If
the repository's target moves past that commit, the artifact becomes `STALE`
and is never silently treated as still valid. An `APPROVED` patch **can** still
go stale; that transition is deliberately legal, and it is the entire point.
`STALE` is terminal: a stale patch is not re-approved, a new artifact is
generated against the new base.

`approvalFingerprint()` binds `repositoryId` + `baseCommit` + `patchSha256`, so
a later merge-governance slice can tie an approval to exactly one change
against exactly one base. It is defined now and deliberately gates nothing yet.

### Audit

High-level lifecycle events only — `coding.workspace.created/ready/active/
failed/cleanup_requested/closed` and `patch.review_started/approved/rejected` —
carrying artifact ids and fingerprints and **never** patch contents.

### What this slice deliberately cannot do

No `git push`, no `git commit`, no `git merge`, no autonomous deployment, and
no `git add`/`git commit`/`git push` capability for agents. These are not
filtered at runtime; the Rust command enum has no variant for them. Agent work
flows *isolated workspace → immutable patch → validation → governance*, and
integration into a branch is a later slice's concern.

## OS-enforced sandboxing (Phase D Slice 15)

Every prior slice's documentation carried the same honest limitation:

> Git/process execution is policy-constrained and supervised, but not yet
> OS-isolated against hostile code.

That is now closed for the filesystem, the network, memory and process count.
Code executing on behalf of an agent runs inside a kernel-enforced sandbox:
Landlock confines it to one writable root, a network namespace with no
interfaces denies all egress, and cgroup v2 imposes hard memory and task
ceilings. It cannot read host secrets, write the main checkout, reach another
CodingWorkspace's worktree, open a socket, exhaust memory, or fork without
bound — each proven by an adversarial test that really attempts the attack.

**What this means for agent governance.** The trust boundary has moved. Before,
CompanyOS could only promise that an agent would not be *asked* to do something
dangerous; the executable allowlist was the entire blast radius. Now it can
promise that code running in a CodingWorkspace **cannot escape it**, whatever
that code turns out to do. Permission, authority and approval remain the layers
that decide *whether* something runs; the sandbox is what makes a wrong answer
survivable.

**What is still not enforced**, and is not claimed: no CPU quota (the wall-clock
timeout is the only bound on runtime — `cpu.max` needs root-level cgroup
delegation), no kernel-enforced quota for the sum of written files (a watcher ends
the program instead), no syscall filtering, and `/proc` entries of other
same-uid processes remain visible. See
[`docs/sandbox-security.md`](./sandbox-security.md) for the full threat model
with per-claim evidence.

**Reachability is unchanged.** `process.exec` remains infrastructure/test-only
and is *not* agent-reachable. Sandboxing it does not promote it — the product
API stays constrained tools (`test.run`, `build.run`, `lint.run`), which is the
next slice's work. The agent-reachable surface today is still the narrow Git
family, which now runs sandboxed as defence in depth with Slice 14's hardening
fully intact.

**Fail-closed.** If isolation cannot be established, the process never starts
and the caller receives a typed, non-retryable `SANDBOX_UNAVAILABLE`. There is
no path that silently downgrades to an unsandboxed run.
