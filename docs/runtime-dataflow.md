# Agent runtime — dataflow

Companion to `docs/agent-runtime.md`. This covers request/response and event
flows through the control plane (`src/lib/os/application`, `ports`,
`infrastructure`), not the product-level overview in `docs/dataflow.md`.

## Tool request flow (Slices 1–3)

```mermaid
sequenceDiagram
  participant Caller
  participant TXR as ToolExecutionRuntime
  participant PG as Permission Gateway
  participant CP as CheckpointProcessor
  participant Adapter as Tool Adapter

  Caller->>TXR: requestTool(runId, toolId, input)
  TXR->>TXR: load AgentRun, load AgentIdentity
  TXR->>TXR: VALIDATING (optional schema check)
  TXR->>PG: evaluateToolRequest(identity, toolId, path)
  PG-->>TXR: allow | deny | require-approval
  alt deny
    TXR-->>Caller: outcome: denied
  else require-approval
    TXR-->>Caller: outcome: waiting-for-approval
    Note over Caller: resumeAfterApproval() later
  else allow
    TXR->>CP: processCheckpoint(runId, BEFORE_TOOL)
    alt PAUSE / CANCEL / TAKEOVER pending and applicable
      CP-->>TXR: non-CONTINUE
      TXR-->>Caller: outcome: cancelled (tool never runs)
    else CONTINUE
      TXR->>Adapter: execute(context, input)
      Adapter-->>TXR: result
      TXR->>CP: processCheckpoint(runId, AFTER_TOOL)
      Note over CP: pending pause/cancel applies here if any
      TXR-->>Caller: outcome: succeeded | failed
    end
  end
```

## Checkpoint ordering: controls before mailbox (Slice 3 + 4)

The single most important ordering rule in the runtime: **a checkpoint always
resolves pending control requests first; the mailbox is only ever consulted on
the `CONTINUE` path.**

```mermaid
flowchart TD
  A[processCheckpoint(runId, kind)] --> B{Run terminal?}
  B -- yes --> B1[reject any pending control requests, return CONTINUE, no messages]
  B -- no --> C{Highest-priority pending control request?}
  C -- none --> D[Mailbox.deliverAtCheckpoint(run, kind)]
  D --> E[return CONTINUE with deliveredMessages]
  C -- found --> F{canTransition to its target state?}
  F -- no, not yet --> G[stays PENDING, return CONTINUE, no messages]
  F -- yes --> H[apply transition, mark request APPLIED]
  H --> I[return PAUSE / CANCEL / TAKEOVER — no messages]
```

Messages are never delivered alongside a non-CONTINUE decision, and a
not-yet-applicable pending control request still outranks messages even though it
didn't change state this time — it is not "resolved," just deferred.

## Message priority delivery (Slice 4)

Priorities: `URGENT(4) > HIGH(3) > NORMAL(2) > LOW(1)`. Eligibility varies by
checkpoint kind — e.g. only URGENT/HIGH may deliver at `BEFORE_TOOL` (a narrow
checkpoint, right before an effectful call), while `AFTER_TOOL`/
`VALIDATION_COMPLETED`/`BEFORE_COMPLETION` accept all four. Within one checkpoint,
delivery is priority-desc then FIFO, capped at `MAILBOX_BATCH_LIMIT` (5) — excess
stays `QUEUED` for the next eligible checkpoint.

Message delivery state machine:

```mermaid
stateDiagram-v2
  [*] --> QUEUED
  QUEUED --> DELIVERED : eligible at a checkpoint
  QUEUED --> CANCELLED
  DELIVERED --> ACKNOWLEDGED
  DELIVERED --> CANCELLED
  ACKNOWLEDGED --> HANDLED
  HANDLED --> [*]
  CANCELLED --> [*]
```

`acknowledge`/`markHandled`/`cancel` are idempotent; `acknowledge` requires
`DELIVERED`, `markHandled` requires `ACKNOWLEDGED` — QUEUED cannot jump straight
to HANDLED.

## Authority evaluation flow (Slice 4.5)

```mermaid
flowchart TD
  A[Actor issues an organizational action] --> B{Action authority-gated?}
  B -- no --MESSAGE/QUESTION/STATUS/etc--> Z[Proceed unchanged]
  B -- yes --COMMAND/DELEGATION/AGENT_PAUSE/etc--> C[Load actor + target OrganizationalActor]
  C --> D[Derive relationship: self/manager/direct-report/.../unrelated]
  D --> E[Walk policy stack: company -> department -> team -> role -> actor]
  E --> F{Any DENY anywhere?}
  F -- yes --> G[DENY — wins immediately, higher levels never silently widened]
  F -- no --> H{Any ALLOW found?}
  H -- yes --> I[ALLOW, with recorded policy source]
  H -- no --> J[Structural default: permissive messaging vs strict command/delegation]
  J --> K[ALLOW downward / DENY upward / ESCALATE cross-department]
```

### Authority vs the other gates

Six independent questions can all apply to the same run, and none of them
substitutes for another:

| Question | Answered by | Example |
|---|---|---|
| May this tool/role run this technical effect? | Permission Gateway (`permission-gateway.ts`) | Is `git.commit` allowed for a Backend Engineer, and does it need approval? |
| Is it currently safe to interrupt this run? | Safe checkpoints (`checkpoints.ts`) | Has the in-flight tool call actually finished? |
| May this actor direct that actor at all? | Authority Engine (`authority.ts`) | May a Backend Agent reassign a Finance task, regardless of tool permissions? |
| What rules govern this work? | Skill/Policy Runtime (`skill-runtime.ts`) | Must a Backend Agent's payment refactor keep the domain layer ORM-free, regardless of who authorized the task? |
| Has an authorized actor explicitly authorized this one action? | Approval Runtime (`approval-runtime.ts`) | Has someone with sufficient authority said "yes, run `git.commit` now," and is that decision still valid given everything else that's true right now? |
| Is this AgentRun itself still a going concern? | Watchdog + Runtime Supervisor (`watchdog.ts` / `runtime-supervisor.ts`) | Has this run made progress in the last 5 minutes, or is it silently looping on the same tool call? |

### Authority vs Mailbox

Authority controls **whether** a message may be sent at all (checked once, at
`Mailbox.send()`, before the message is ever queued). Mailbox controls **when** an
already-queued message is delivered (checked repeatedly, at each checkpoint). A
message that fails the authority check is never queued — it does not sit `QUEUED`
waiting for a checkpoint; `send()` throws `MessageAuthorizationError` and nothing
is persisted beyond the audit trail.

### Authority vs Runtime Controls

Same split: `CheckpointProcessor.requestControl()` (the entry point behind
`requestPause`/`requestCancel`/`requestTakeover`) now optionally checks authority
**before** creating a `RuntimeControlRequest` at all. If denied, no request is
created — checkpoint application logic (`processCheckpoint`) is completely
unchanged from Slice 3 and never sees a denied request.

### Delegation

`TASK_DELEGATE` is authority-gated the same way `COMMAND_SEND` is. Slice 4.5 only
implements the authority check and the `DELEGATION` message type's gating — it
does not build the parent-task → child-task → child-AgentRun pipeline described
as the eventual target in the Slice 4.5 prompt. That remains future work once the
Task API grows a real delegation seam.

### Escalation

`ESCALATE` is deliberately **not** authority-gated (it defaults to permissive,
alongside `MESSAGE_SEND`/`APPROVAL_REQUEST`) — anyone should be able to escalate
up their own manager chain without needing a policy grant. Escalation only
**routes** responsibility; it does not resolve the underlying blocker, conflict,
or approval. Existing governance (conflict resolution, approval decisions) remains
authoritative and untouched.

### Cross-department behavior

- Ordinary `MESSAGE`/`QUESTION`/`REQUEST`/`STATUS` across departments: allowed by
  default (informational collaboration should not require bureaucracy).
- `COMMAND`/`TASK_DELEGATE` across departments: `ESCALATE`, not a flat deny — the
  engine signals "this needs manager-level routing" rather than silently blocking
  or silently allowing cross-department command authority.
- An explicit company-level policy can still override either direction (deny-wins
  for narrowing, an explicit `allow` grant for widening a specific case).

## Skill / policy resolution flow (Slice 5)

```mermaid
flowchart TD
  A[AgentRun: PREPARING] --> B[RESOLVING_CONTEXT]
  B --> C[Load SkillPackages for company/project/repository/agent scope]
  C --> D[detectSkillConflicts unmodified]
  D --> E{Any conflict?}
  E -- no --> F[compileSkillContext] --> G[PLANNING]
  E -- yes --> H[Persist/reuse conflict by fingerprint]
  H --> I{Marked resolved by governance?}
  I -- no, for any conflict --> J[BLOCKED: blockedReason=SKILL_CONFLICT — no prompt, no model call, no tool execution]
  I -- yes, for all conflicts --> F
  J --> K[Governance resolves: CR / human / Raft / Paxos / PBFT]
  K --> L[reresolveBlocked: re-run steps C–E from scratch]
  L --> E
```

Two invariants this diagram is trying to make visually obvious:

- **The BLOCKED path never reaches "compile context."** A run with any open
  conflict never gets a prompt built that contains both contradictory rules —
  the runtime stops before that point, every time.
- **Re-resolution is not a status read.** `reresolveBlocked` re-enters the same
  detection algorithm at step C, not a shortcut that trusts `skill_conflicts.status`
  directly — a stale or unrelated status flip cannot unblock a run whose
  underlying skill set still reproduces the same fingerprint.

### Skill/Policy Runtime vs the other three gates

See the table above (Authority vs the other gates) for the full four-way
comparison. The two runtime rules specific to this gate:

- **Skill/Policy Runtime vs Authority**: orthogonal. A manager being authorized
  to command a report (Authority: ALLOW) says nothing about whether the
  resulting work satisfies company architecture policy — Authority never
  short-circuits a skill conflict, and skill resolution never checks who
  requested the run.
- **Skill/Policy Runtime vs Mailbox**: a `DECISION` message (Slice 4) is
  communication, not authority. Delivering one to a blocked agent's mailbox
  never itself flips `skill_conflicts.status` or unblocks the run — only an
  actual governance resolution, observed through `isConflictMarkedResolved`,
  does that.

## Approval dataflow (Slice 6)

```mermaid
flowchart TD
  A[AgentRun EXECUTING] --> B[ToolExecutionRuntime.requestTool]
  B --> C[Permission Gateway]
  C -->|allow| Z1[AUTHORIZED -> RUNNING]
  C -->|deny| Z2[DENIED]
  C -->|require-approval| D[ToolExecution WAITING_FOR_APPROVAL<br/>ApprovalRequest PENDING created<br/>AgentRun WAITING_FOR_APPROVAL]
  D --> E[decideApproval: Authority Engine — APPROVAL_DECIDE]
  E -->|DENY/ESCALATE| D
  E -->|ALLOW, reject| F1[ApprovalRequest REJECTED<br/>ToolExecution DENIED — APPROVAL_REJECTED<br/>AgentRun back to EXECUTING to replan]
  E -->|ALLOW, approve| G[tryClaimPending: atomic PENDING to APPROVED]
  G -->|lost race| D
  G -->|won race| H[Revalidation]
  H --> H1{AgentRun still executable?}
  H1 -->|no, e.g. CANCELLED| I1[deny: RUN_NOT_EXECUTABLE — tool never runs]
  H1 -->|yes| H2{Skill re-resolution: any open conflict?}
  H2 -->|yes| I2[AgentRun BLOCKED — SKILL_CONFLICT<br/>tool never runs]
  H2 -->|no| H3{Permission re-check: outright DENY?}
  H3 -->|yes, e.g. tool list changed| I3[ToolExecution DENIED — policy changed since approval]
  H3 -->|no| H4{Action fingerprint still matches?}
  H4 -->|no, input changed| I4[ToolExecution DENIED — fingerprint mismatch]
  H4 -->|yes| J[AUTHORIZED -> RUNNING<br/>AgentRun WAITING_FOR_APPROVAL -> EXECUTING]
  J --> K[Tool adapter present?]
  K -->|no| L1[ToolExecution FAILED — TOOL_NOT_FOUND<br/>approval stays APPROVED historically]
  K -->|yes| L2[SUCCEEDED / FAILED]
```

Three invariants this diagram makes visually explicit:

- **Approval is evidence of intent, not a bypass token.** Every path from
  "approved" still passes through AgentRun-executable, skill-conflict, and
  permission-changed checks before the tool runs — approval only answers "is
  the risk itself acceptable," never "is everything else still true."
- **Skill conflict wins over approval, unconditionally.** `H2` sits before
  `H3`/`H4` in revalidation order — an approved tool can still never run while
  any skill conflict discovered at resume time is open, exactly mirroring
  Slice 5's own BLOCKED semantics.
- **Cancel wins over approval.** `H1`'s executable check runs first — a
  CANCEL that landed while the approval was pending (via
  `CheckpointProcessor`'s CANCEL handling, which also cancels the pending
  `ApprovalRequest` itself) is caught here even before skill/permission
  revalidation.

### Approval vs the other gates

See "Authority vs the other gates" above for the full comparison table.
Two rules specific to this gate:

- **Approval vs Skill/Policy**: independent, and ordered — skill conflicts are
  re-checked *before* permission at resume (§53's revalidation order), so an
  approved-but-conflicted action is caught as `BLOCKED`, never silently run.
  Conversely, a skill conflict resolving does not itself approve anything —
  they are separate PENDING states that both must clear.
- **Approval vs Mailbox**: a `DECISION` message never counts as an approval,
  mirroring the rule that a `DECISION` message never resolves a skill
  conflict. Only `ApprovalRequest.status = APPROVED`, reached through
  `ApprovalRuntime.decide()`'s authority-gated, atomically-claimed write,
  authorizes continuation.

## Health + Supervisor dataflow (Slice 7)

```mermaid
flowchart TD
  A[AgentRun] --> B[Heartbeat]
  A --> C[Progress]
  A --> D["Tool / model activity"]
  B --> E[AgentHealth snapshot]
  C --> E
  D --> E
  E --> F[Watchdog: assessHealth]
  F --> G[HealthAssessment]
  G --> H[RuntimeSupervisor.handle]
  H -->|HEALTHY/DEGRADED| I1[Observe — no action]
  H -->|exempt: WAITING_FOR_APPROVAL/BLOCKED/PAUSED| I1
  H -->|LOOP_SUSPECTED, first time| I2[REQUEST_REPLAN]
  H -->|STALLED/UNRESPONSIVE/CRASHED/persisting loop| I3[CheckpointProcessor.requestCancel]
  I3 --> J[AgentResourceManager.selectRecoveryAgent]
  J -->|same agent| K1[same agentId]
  J -->|replacement| K2[different agentId]
  K1 --> L[AgentRuntime.startAgentRun — new AgentRun, parentRunId, attempt+1]
  K2 --> L
  L --> M{maxRestartAttempts / circuit breaker exceeded?}
  M -->|no| N[RESTART or REASSIGN]
  M -->|yes| O[ESCALATE — no new run]
```

Three invariants this diagram makes visually explicit:

- **Health-exempt states short-circuit before any status-based branch is
  reached.** `RuntimeSupervisor.handle()` reloads the run and re-checks
  `WAITING_FOR_APPROVAL`/`BLOCKED`/`PAUSED` itself — even a stale
  `HealthAssessment` computed before the run entered one of these states can
  never cause an intervention, because the fresh reload is what's actually
  trusted.
- **Restart is a new AgentRun, not a mutated one.** The arrow into
  `AgentRuntime.startAgentRun` never points back at the same run id — Run #1
  keeps its own terminal history exactly as it was; Run #2 is independent,
  linked only by `parentRunId`.
- **The circuit breaker and restart limit are the only two ways out of the
  restart loop besides recovery succeeding.** Nothing in this diagram loops
  forever — every path terminates in either a healthy run, a bounded number
  of restarts, or an escalation.

### Health vs the other gates

See "Authority vs the other gates" above for the full comparison table. The
distinguishing property of this gate: it is the only one that can *initiate*
action on its own schedule (a periodic sweep re-assessing a run), rather than
only reacting to an inbound request. Everything it does still routes through
the same `CheckpointProcessor`/`AgentRuntime` every other gate uses — there is
no second, parallel control channel.

- **Health vs Approval/Skill/Permission**: independent. A run stuck
  `WAITING_FOR_APPROVAL` or `BLOCKED` is never mistaken for distress — those
  are legitimate waits for a different gate to clear, not a health problem.
- **Health vs Runtime Controls**: a manual `CANCEL` (human-issued, via the
  same `CheckpointProcessor.requestCancel`) always wins over automatic
  recovery — `RuntimeSupervisor.handle()` reloads the run first, and a
  terminal state (including a manually-applied `CANCELLED`) is always treated
  as "nothing left to do," never resurrected.
- **Health vs Security**: `handleSecurityViolation()` is a separate entry
  point entirely, bypassing the ordinary health-status decision tree — cancel
  and escalate, never restart, regardless of what the Watchdog would
  otherwise have concluded.

## Background job dataflow (Slice 8)

```mermaid
flowchart TD
  A[Scheduler: enqueueScheduledSweeps] --> B["BackgroundJob: QUEUED (idempotent schedule key)"]
  B --> C[Job Queue — runtime_jobs table]
  C --> D1[Worker A]
  C --> D2[Worker B]
  D1 --> E1["claimNextJob — atomic: priority desc, availableAt asc"]
  D2 --> E2[claimNextJob]
  E1 -->|wins the race| F["CLAIMED, leaseToken+1, attempt+1"]
  E2 -->|loses, retries next candidate or returns null| C
  F --> G[RUNNING — handler.execute, lease renewed periodically]
  G -->|succeeded| H1[SUCCEEDED — lease cleared]
  G -->|retryable failure| H2["RETRY_WAIT — availableAt = now + backoff"]
  G -->|non-retryable or attempt >= maxAttempts| H3[DEAD_LETTER — never claimed again]
  G -->|worker crashes, no call at all| I[lease expires]
  H2 --> C
  I --> C
```

The one property this diagram exists to make visible: **every arrow back
into the Job Queue box is the same box** — a retried job, a reclaimed job
after a crash, and a fresh scheduled job all become an ordinary `QUEUED` (or
lease-expired `CLAIMED`/`RUNNING`) row, claimed by whichever worker polls
next. There is no separate "recovery path" data structure; recovery is just
the same claim logic finding the same kind of eligible row.

### Background jobs vs the content gates

The table under "Authority vs the other gates" above lists six questions
about whether/how a specific action may proceed. The job runtime answers a
different kind of question entirely — not "may this happen" but "did the
thing that was supposed to happen actually get durably attempted, and will
it still get attempted if the process running it disappears." A job handler
that touches the agent runtime (e.g. `agent.health.sweep` calling into
`RuntimeSupervisor`) still passes through every one of those six gates
exactly as any other caller would — the job layer's only job is scheduling
and durability, never authorization.

- **Jobs vs Health/Supervisor**: `agent.health.sweep` is the periodic trigger
  Slice 7 never had; it does not change what the Watchdog/Supervisor decide,
  only that they now get called on a schedule instead of only by an explicit
  test/caller.
- **Jobs vs Approval**: `approval.expiry.sweep` is the periodic trigger
  `ApprovalRuntime.expireIfPastDue` never had; the expiry decision itself is
  unchanged, still one lazy check per id.
- **Jobs vs everything else**: a job's own retry/backoff/dead-letter state
  machine is independent of `AgentRun`/`ToolExecution`/`ApprovalRequest`
  state — a `BackgroundJob` failing and retrying does not mean the
  `AgentRun` it may reference failed, and vice versa (§24 in the originating
  spec: "Job FAILED ≠ AgentRun FAILED automatically").

### Execution runtime vs the gates and the job layer

Slice 9 adds a third kind of question to the two above. The content gates ask
"may this happen"; the job runtime asks "will this durably get attempted";
`ExecutionRuntimePort` asks only **"where do the CPU cycles and file reads
physically happen"** — and nothing else.

```text
Agent
 ↓
ToolExecution
 ↓
Permission Gateway
 ↓
Skill / Policy
 ↓
Approval if needed
 ↓
ExecutionRuntimePort      <- authorization is already finished by this line
 ↓
Local TS adapter | Rust gRPC worker
 ↓
CapabilityRegistry        <- Slice 12: which capability, at which version
 ↓
Capability.execute()
```

The port sits strictly *below* every gate. A request only reaches it after the
control plane has already decided the action is permitted, so the runtime never
needs — and never gets — the authority to decide anything. It receives a
capability id, a logical `workspaceId`, a JSON payload and a deadline. It does
not receive credentials, environment, a database handle, or any way to call back
into CompanyOS.

- **Execution runtime vs job lease**: unrelated. A lease says "this worker still
  owns this job"; execution health says "the runtime is available to do work."
  If an execution outlives the lease and another worker reclaims the job, the
  stale worker's completion is still rejected by the Slice 8 `leaseToken` check
  — Rust has no knowledge of leases and cannot bypass that.
- **Execution runtime vs AgentHealth**: also unrelated. Three separate health
  concepts now exist (AgentHealth, job lease, execution-runtime health) and none
  substitutes for another.
- **Execution runtime vs retry**: the runtime classifies a failure; it never
  decides to retry. Retry stays owned by `BackgroundJob` and the existing
  backoff policy. The adapter does not independently re-send business
  operations.
- **Workspace resolution**: the control plane maps `workspaceId` to an
  authorized root. Agents never supply absolute paths, and both adapters reject
  traversal escapes and symlinks aimed outside the root before reading anything.

---

## Execution idempotency (Phase D Slice 10)

### The claim decision

Every execution passes this gate **before** the concurrency semaphore and
before any capability dispatch. That order is the design: a duplicate never
reaches the point where it could produce a second effect.

```mermaid
flowchart TD
  A[ExecutionRequest<br/>executionId = X] --> B[compute requestFingerprint<br/>protocolVersion + capability + workspaceId + canonical payload]
  B --> C{atomic claim in the<br/>durable execution store<br/>INSERT-if-absent}
  C -->|store unreachable| Z1[EXECUTION_STORE_UNAVAILABLE<br/>REFUSED — fail closed, no dispatch]
  C -->|row created| D[claimed: STARTED]
  C -->|row already exists| E{fingerprint matches?}

  E -->|no| Z2[EXECUTION_ID_CONFLICT<br/>REFUSED — no dispatch,<br/>old result NEVER reused]
  E -->|undecodable row| Z3[EXECUTION_RECORD_CORRUPT<br/>REFUSED — no auto re-run]
  E -->|yes| F{record terminal?}

  F -->|yes| G[REPLAYED — return stored<br/>SUCCEEDED / FAILED / CANCELLED / TIMED_OUT]
  F -->|no, STARTED| H{runtimeInstanceId<br/>== this process?}

  H -->|yes| I[EXECUTION_IN_PROGRESS<br/>IN_PROGRESS — no dispatch]
  H -->|no, owner is gone| J{idempotency class}

  J -->|PURE| K[safe to re-run]
  J -->|NON_IDEMPOTENT| L[EXECUTION_OUTCOME_UNKNOWN<br/>UNKNOWN_OUTCOME — no dispatch,<br/>record stays STARTED for reconciliation]

  D --> M[acquire semaphore permit]
  K --> M
  M --> N[dispatch capability]
  N --> O[effect / result]
  O --> P[commit terminal record<br/>BEFORE responding]
  P --> Q[NEW — respond with typed disposition]
```

Note the two arrows into `acquire semaphore permit`: the claim is what gates
duplicates, the semaphore only gates *capacity*. A semaphore cannot tell two
identical requests apart and forgets everything on restart.

### Crash recovery by capability class

```mermaid
flowchart TD
  A[record = STARTED] --> B[process crash<br/>SIGKILL / panic / OOM]
  B --> C[restart — new runtimeInstanceId]
  C --> D[same executionId resubmitted]
  D --> E{capability idempotency class}
  E -->|PURE| F[re-run is provably safe<br/>row is re-owned, work re-executes,<br/>terminal record committed]
  E -->|IDEMPOTENT| G[not claimed by anything in this build;<br/>would require a real provider-side<br/>idempotency key or an effect ledger]
  E -->|NON_IDEMPOTENT| H[EXECUTION_OUTCOME_UNKNOWN<br/>NEVER re-run automatically]
  H --> I[record stays STARTED —<br/>it IS the unknown-outcome signal.<br/>Resolved by reconciliation, never by a timer sweep.]
```

### How this relates to the other three idempotency levels

```text
BackgroundJob.idempotencyKey   -> no duplicate logical JOB is enqueued
job lease + leaseToken         -> no two workers COMMIT the same job
ToolExecution + approval fp    -> no tool runs under a STALE authorization
executionId + execution record -> no duplicate EXECUTION at the native boundary
```

Only the last can answer *"did the effect already happen?"*, because only that
layer sees a request cross into effectful work. The four are independent and
none substitutes for another.

- **Idempotency vs retry**: still separate. The runtime says what happened
  (`REPLAYED`, `IN_PROGRESS`, `UNKNOWN_OUTCOME`); `BackgroundJob` decides
  whether to try again. `EXECUTION_OUTCOME_UNKNOWN` and
  `EXECUTION_RECORD_CORRUPT` are classified **non-retryable** on purpose —
  retrying is exactly the wrong move when the runtime cannot say whether the
  effect happened.
- **Idempotency vs cancellation**: a `Cancel` RPC is a deliberate act. A dropped
  connection is not: since Slice 10 the execution runs on a task detached from
  the RPC future, so losing the caller never abandons a claimed execution
  mid-flight.
- **Idempotency vs the secret boundary**: the record store keeps
  `executionId`, capability, a one-way request fingerprint, status and result —
  never the request payload, never environment, never credentials.

## Execution attempt semantics (Phase D Slice 11)

Slice 10 proved the runtime deduplicates. Slice 11 makes the control plane stop
generating duplicates, by distinguishing a **JobAttempt** (one authorized pass
at the work) from a **TransportAttempt** (one network try at delivering it).

```text
BackgroundJob J
    │
    ├── JobAttempt #1 ─── executionId = job:J:1
    │        ├── TransportAttempt 1
    │        ├── TransportAttempt 2      ← ALL share ONE executionId
    │        └── TransportAttempt 3
    │
    └── JobAttempt #2 ─── executionId = job:J:2
```

### Lost response → recovered on the SAME logical attempt

```text
BackgroundJob J
     │
     ▼
JobAttempt 1  ── executionId = job:J:1
     │
     ▼
TransportAttempt 1
     │
     ├── response received ─────────────────► done
     │
     └── response LOST
              │
              ▼
       TransportAttempt 2   ── SAME executionId job:J:1
              │
              ▼
        execution record store
              │
              ▼
        terminal record found → REPLAY SUCCEEDED
              │
              ▼
        JobAttempt 1 succeeds
        attempt NOT incremented
        actual side effects = 1
```

### Known terminal failure → a genuinely NEW logical attempt

```text
JobAttempt 1 ── executionId = job:J:1
     │
     ▼
known retryable FAILED     (the runtime ANSWERED)
     │
     ▼
existing job retry policy (job-retry.ts, untouched)
     │
     ▼
JobAttempt 2 ── executionId = job:J:2      ← X != Y
```

### Unknown outcome → NO automatic new attempt, ever

```text
JobAttempt 1 ── executionId = job:J:1
     │
     ▼
EXECUTION_OUTCOME_UNKNOWN
     │
     ▼
DEAD_LETTER   (lastErrorCode = EXECUTION_OUTCOME_UNKNOWN,
               attempts still remaining — stopped by POLICY)
     │
     X
NO automatic job:J:2
```

### Ownership, unchanged

```text
JobWorker                 owns logical attempt, job lease, job retry policy
    │
    ▼
ExecutionRuntimePort      owns ONE execution identity
    │
    ▼
ReconcilingExecutionRuntime
                          owns bounded transport retry, SAME executionId
    │
    ▼
Rust / local adapter      owns durable dedup + the execution outcome
```

Notes:

- **Transport retry vs job retry**: a transport retry re-sends the *identical*
  request — same executionId, same payload, same fingerprint — so Slice 10
  replays it. A job retry is a new authorized pass and gets a new executionId.
  Only the second is a decision about the work.
- **The `TIMED_OUT` split**: the same error code means an *execution* timeout
  when the runtime answered (a real terminal answer) and a *transport* timeout
  when nobody answered (the caller stopped waiting). They have opposite retry
  semantics and are classified separately.
- **Cancellation during reconciliation**: the handler binds the job's existing
  cooperative cancel predicate — the one `JobWorker` already flips when a lease
  renewal fails — into the retry loop, so a cancel or a lost lease stops the
  loop and issues a real `cancel(executionId)` rather than letting a stale loop
  resurrect abandoned work.
- **Lease safety**: unchanged. Before a recovered result can complete a job, the
  existing `leaseToken` check still has to pass, so a stale worker whose lease
  expired during reconciliation is rejected.
- **Audit**: `execution.transport.retry` / `.recovered` / `.exhausted` and
  `execution.outcome.unknown`, carrying ids and a typed reason only — abnormal
  and recovery paths, never a clean first try.


---

## Capability dispatch (Phase D Slice 12)

Slice 12 generalized the Rust dispatcher from a `hash.files`-shaped `match`
into a real `Capability` trait + `CapabilityDescriptor` + `CapabilityRegistry`
abstraction, and added one new PURE capability (`repository.scan`) to prove the
generalization. **No effectful capability was added.**

### Where a capability sits in the flow

```text
TypeScript control plane
  ToolExecution → Permission → Skill/Policy → Approval
        │
        │  authorization is COMPLETE by this line
        ▼
  ExecutionRuntimePort  (executionId, kind, workspaceId, payload, timeout)
        │
        ▼  gRPC
  ┌─────────────────────────────────────────────────────┐
  │ Rust runtime — orchestration, owned centrally       │
  │                                                      │
  │  1. protocol version check                           │
  │  2. resolve CapabilityDescriptor  ← FIRST            │
  │  3. fingerprint (incl. capability version)           │
  │  4. durable atomic claim                             │
  │  5. concurrency admission                            │
  │  6. ─────► Capability.execute()  ← the ONLY          │
  │  7. persist terminal record        capability-       │
  │  8. response + disposition          specific step    │
  └─────────────────────────────────────────────────────┘
```

Steps 1–5 and 7–8 are identical for every capability, forever. A capability
author implements one trait method and inherits dedup, crash recovery,
bounded concurrency, real timeouts, cancellation and durable records — and
cannot opt out of any of them.

### Why step 2 precedes step 4

The descriptor carries the **execution class**, and the execution class is what
decides whether an orphaned `STARTED` record from a crashed predecessor may be
safely re-run. Claiming before resolving the descriptor would mean deciding
that question without the information in hand. Resolving first also means an
unknown capability is refused before any durable row is written — a typo must
not leave a record behind.

### What a capability can and cannot see

```text
GIVEN:                          NOT GIVEN:
  execution_id                    process environment
  workspace_id + authorized root  credentials / API keys
  cancellation token              database handle
  deadline                        any callback into CompanyOS
                                  roles, permissions, approvals
                                  organizational policy
```

Governance never leaks into capability code. A capability physically cannot
consult a permission, because it is handed nothing with which to do so.

### Three retry-shaped axes, kept apart

Confusing these is the classic way a system grows a duplicate effect:

```text
execution class      "may we re-run after an UNKNOWN outcome?"
                     property of the CAPABILITY (compile-time descriptor)
                          │
failure retryability "could THIS failure succeed on another try?"
                     property of ONE FAILURE (per occurrence, diagnostic)
                          │
transport retry      "did the REQUEST arrive at all?"
                     property of the CALL — Slice 11, TypeScript, same id
```

They are independent. A PURE capability can fail non-retryably (a bad path); a
NON_IDEMPOTENT one can fail retryably (a busy resource). Job retry policy stays
with `executionFailureCategory` in the control plane — the runtime's
`retryable` opinion is logged for operators, never a competing authority.

### Preserved from Slices 10–11

- `EXECUTION_OUTCOME_UNKNOWN` still hard-stops an orphaned `NON_IDEMPOTENT`
  `STARTED` record; nothing is re-run.
- Transport retry still re-sends the **same** `executionId` and is absorbed by
  the durable record as `REPLAYED`.
- The documented limitation still applies: a **PURE** capability whose transport
  retries are exhausted may still receive a **new logical attempt** at the job
  layer, with a new `executionId`. That is correct for PURE work (no external
  effect to duplicate) and remains deliberately unavailable to
  `NON_IDEMPOTENT` capabilities. Slice 12 did not change this.

---

## Supervised process execution (Phase D Slice 13)

`process.exec` is the first capability in this runtime whose execution has a
**real side effect on the world**. Every dataflow before it moved information;
this one starts an operating-system process. The full contract, policy tables
and security limitations live in `docs/rust-execution-runtime.md` §18 — what
follows is where it sits in the flows this document describes.

### Where it sits

```text
 infrastructure / test caller
        │  (NOT a ToolExecution and NOT a BackgroundJob — see "Reachability")
        ▼
 ExecutionRuntimePort.execute({ kind: "process.exec", executionId, payload })
        │
        ▼
 ReconcilingExecutionRuntime ──── transport retry, same executionId (Slice 11)
        │
        ▼
 GrpcRustExecutionAdapter ─── gRPC ──► Rust ExecutionEngine
                                          │ durable claim → STARTED (Slice 10)
                                          │ fingerprint match  (Slice 10)
                                          │ concurrency permit (Slice 9)
                                          ▼
                                     CapabilityRegistry (Slice 12)
                                          │
                                          ▼
                                     ProcessExec capability
                                          │
              ┌───────────────────────────┴───────────────────────────┐
              ▼                                                       ▼
        ProcessPolicy                                          ProcessSupervisor
   ─ program: alias → startup-verified path                ─ setsid(): own group
     (a path is REFUSED, never resolved)                   ─ stdin = /dev/null
   ─ workingDirectory: workspace.rs containment            ─ 2 concurrent drains
     (lexical fold + canonical symlink check)                bounded retention,
   ─ environment: env_clear() + explicit allowlist           unbounded discard
     (unknown name = typed REFUSAL, never a drop)          ─ select { exit |
   ─ bounds: argv, env, output limits, timeout               Cancel | deadline }
              │                                            ─ killpg TERM
              │  ApprovedProcess                             → grace → KILL
              └───────────────────────────┬──────────────────► reap
                                          ▼
                                    ProcessOutcome
                                          │
                                          ▼
                            terminal ExecutionRecord committed
```

The **ordering** is the same one Slice 12 established and Slice 13 depends on:
the durable claim happens **before** the capability runs, and the capability's
execution class is resolved **before** any decision about replaying an orphaned
record. That ordering is what makes the next flow correct.

### Crash with an effect in flight → `EXECUTION_OUTCOME_UNKNOWN`

This is the flow the whole slice exists to make real. It is the Slice 11
"unknown outcome" branch, now with an irreversible effect behind it.

```text
  Execute(process.exec, id=X)
        │
        ▼
  ExecutionRecord(X) = STARTED         ── durably on disk BEFORE the spawn
        │
        ▼
  real OS process starts and HAS A REAL EFFECT (writes a file)
        │
        ▼
  ✗ Rust worker SIGKILLed              ── terminal record never commits
        │
        │    the effect happened; nothing recorded that it did
        ▼
  worker restarts against the SAME SQLite store
        │
        ▼
  Execute(process.exec, id=X)          ── the control plane's retry
        │
        ▼
  resolve capability class FIRST:  process.exec = NON_IDEMPOTENT
        │
        ├─ PURE            → replaying the work is safe
        └─ NON_IDEMPOTENT  → ✗ STOP
                             disposition = UNKNOWN_OUTCOME
                             error       = EXECUTION_OUTCOME_UNKNOWN
                             **NO automatic re-run, ever**
                                    │
                                    ▼
                    (were this routed as a BackgroundJob)
                              DEAD_LETTER → human reconciliation
```

Proven end to end against the real release binary with a real SIGKILL: the
process appends its pid to a marker file, the worker is killed mid-execution,
and after restart the same `executionId` returns `UNKNOWN_OUTCOME` while the
marker still shows **exactly one** line. A runtime that re-ran the orphan would
show two.

### Lost response → `REPLAYED`, with no second process

The Slice 11 transport-uncertainty flow, unchanged in shape, now verified with a
real effect: the RPC is genuinely abandoned client-side while the worker — which
detaches an accepted execution from its RPC future — really runs the process to
completion and really commits its terminal record. The control plane's retry of
the **same** `executionId` returns `REPLAYED` from the durable record, and the
marker file still shows one line. Only a deliberate `Cancel` RPC cancels an
execution; a dropped connection never does.

### Reachability — deliberately not wired into the product flows

`process.exec` is reachable through `ExecutionRuntimePort` for **infrastructure
and tests only**. It is not registered as a `BackgroundJob` handler and not
wired into any `ToolExecution` path; `workspace.hash` remains the only job-backed
execution. Nothing in the Permission → Approval → ToolExecution governance chain
is bypassed or relocated into Rust, because no product path can reach this
capability yet.

The local TypeScript adapter refuses `process.exec` with a typed
`UNSUPPORTED_CAPABILITY` and does not advertise it in health — a single Rust
implementation of security-critical process supervision, rather than two that
must agree and one that will drift.

### What it does not add

No new failure taxonomy: every refusal maps onto an existing `ErrorCode`
(`INVALID_INPUT`, `INVALID_PATH`, `TIMED_OUT`, `CANCELLED`, `RESOURCE_BUSY`),
with a machine-readable tag in the message. No new idempotency axis: the three
kept apart above — execution class, failure retryability, transport retry —
remain exactly three. And no claim of exactly-once execution: at-least-once with
durable duplicate suppression, plus an honest `UNKNOWN` when the runtime cannot
tell, is what this substrate provides.

## Sandboxed execution (Phase D Slice 15)

Slice 13 supervised a process. Slice 15 confines it. The dataflow is additive —
no stage was removed, and one was inserted between policy approval and the
supervisor.

```
 ExecuteRequest {capability: "process.exec", payload, executionId}
        │
        ▼
 ┌──────────────────┐  duplicate executionId? → durable replay, no second process
 │ ExecutionRecord  │  orphaned STARTED + NON_IDEMPOTENT? → EXECUTION_OUTCOME_UNKNOWN
 │    (Slice 10)    │  (both unchanged by sandboxing)
 └────────┬─────────┘
          ▼
 ┌──────────────────┐  alias → verified absolute path; argv bounds; cwd
 │  ProcessPolicy   │  containment; env from nothing + allowlist; output bounds
 │   (Slice 13)     │  → ApprovedProcess, or a typed refusal and NOTHING RUNS
 └────────┬─────────┘
          ▼
 ┌──────────────────┐  payload names a PROFILE, never limits
 │  SandboxProfile  │  absent → the TIGHTER profile, never the wider one
 │   (Slice 15)     │  unknown name → typed refusal, never a fallback
 └────────┬─────────┘
          ▼
 ┌───────────────────────────────────────────────────────────┐
 │  LinuxSandboxBackend::prepare       (all work in PARENT)  │
 │    · host cannot enforce a required mechanism?            │
 │        → SANDBOX_UNAVAILABLE, non-retryable, NOTHING RUNS │
 │    · Landlock ruleset built                               │
 │    · cgroup leaf created, memory.max + pids.max written   │
 │      BEFORE any task joins — no unlimited window exists   │
 └────────┬──────────────────────────────────────────────────┘
          ▼
 ┌───────────────────────────────────────────────────────────┐
 │  ProcessSupervisor::run_sandboxed                         │
 │    fork → pre_exec:  setsid · PDEATHSIG · join cgroup ·   │
 │                      unshare(NEWUSER|NEWNET) · landlock   │
 │           any failure → _exit, execve NEVER reached       │
 │    → execve                                               │
 │                                                           │
 │    both pipes drained concurrently under byte bounds      │
 │    cancel / timeout → killpg(TERM) → grace → killpg(KILL) │
 │                       → cgroup.kill (atomic backstop)     │
 └────────┬──────────────────────────────────────────────────┘
          ▼
 ProcessOutcome ─── kernel counters read, not inferred:
          │           memory.events oom_kill > 0 → MEMORY_LIMIT_EXCEEDED
          │           pids.events max            → reported, not fatal
          ▼
 ExecutionRecord terminal write → response
```

**Three retry axes stay separate**, as established in Slices 11 and 12 and
reaffirmed here:

| Axis | Question | Owner |
|---|---|---|
| Execution class | *may this be re-run after an unknown outcome?* | compile-time capability property |
| Transport retry | *did the request arrive?* | TypeScript control plane (Slice 11) |
| Failure retryability | *can this same request ever succeed?* | per-occurrence, Rust-side |

`SANDBOX_UNAVAILABLE`, `MEMORY_LIMIT_EXCEEDED` and `PROCESS_LIMIT_EXCEEDED` are
all **non-retryable** on the third axis. A host that cannot isolate now will not
on the next attempt, and an identical workload under an identical limit fails
identically — letting generic job retry repeatedly re-OOM the host is exactly
what this classification prevents. The Runtime Supervisor may *observe* these
for health classification; it does not duplicate enforcement.

Sandbox teardown is tied to value lifetime: dropping the prepared sandbox kills
any surviving task via `cgroup.kill` and removes the cgroup, so an early return,
a panic or a cancelled future cannot strand one. Verified by tests that assert
zero residue via the kernel's own `cgroup.procs`, and that repeated sandboxes do
not accumulate directories.

Full mechanism detail, threat model and deployment requirements:
[`docs/sandbox-security.md`](./sandbox-security.md).
