# Rust Execution Runtime

Phase D Slices 9-10. This document describes the execution boundary between the
CompanyOS TypeScript control plane and a replaceable execution runtime — today
either an in-process TypeScript adapter or a Rust gRPC worker.

The point of this slice is **not** that CompanyOS becomes a Rust application.
It is that Rust becomes a replaceable execution engine *beneath* CompanyOS, and
that the seam between them is explicit, typed, secure, testable, and swappable.

---

## 1. Architecture

```text
CompanyOS Control Plane — TypeScript
│
├── Workflow Engine
├── AgentRuntime
├── ToolExecution
├── Permission Gateway
├── Authority
├── Skills
├── Approvals
├── Background Jobs
└── Runtime Supervisor
          │
          ▼
  ExecutionRuntimePort
          │
     ┌────┴──────────┐
     ▼               ▼
Local TS         gRPC Adapter
adapter               │
                      ▼
                 Rust Runtime
                      │
             ┌────────┼─────────┐
             ▼        ▼         ▼
          Files     Process    Native
          / Git     Runtime    Workers
                (future)     (future)
```

Only the `Files` leaf exists today (`hash.files`). Process and native-worker
execution are future capabilities — they are drawn here to show the shape the
boundary was designed for, not to imply they are implemented.

---

## 2. TypeScript vs Rust responsibilities

The dividing line is **company logic vs execution implementation**.

| Concern | Owner | Notes |
| --- | --- | --- |
| Company, org, hierarchy, authority | TypeScript | Rust makes no governance decisions |
| Agent, AgentRun, Task, Mission | TypeScript | |
| Workflow definition + orchestration | TypeScript | |
| Mailbox, messages | TypeScript | |
| Skills, policy resolution, conflicts | TypeScript | Rust receives resolved parameters only |
| Permission Gateway | TypeScript | Rust never authorizes |
| Approval Runtime | TypeScript | |
| Audit | TypeScript | |
| BackgroundJob claim / lease / retry / dead-letter | TypeScript | Explicitly **not** moved (§20/§34) |
| Runtime Supervisor, Agent Resource Manager | TypeScript | |
| LLM / model providers | TypeScript | Behind `ChatModelPort`; Rust is infrastructure, not cognition (§17) |
| File hashing, traversal, CPU-bound work | Either adapter | This slice's `hash.files` |
| Bounded concurrency, deadline enforcement | Execution runtime | |
| Subprocess supervision | Rust | `process.exec`, Slice 13 — see §18. Supervised and policy-constrained, **not** a hostile-code sandbox (§18.12) |
| Future: git/worktree ops, real sandboxing (namespaces, seccomp, cgroups) | Rust | Not implemented |

**Rust cannot call arbitrary CompanyOS tools.** It receives an already
authorized execution request and can do nothing but run one registered
capability against one authorized workspace.

---

## 3. `ExecutionRuntimePort`

`src/lib/os/runtime/execution-runtime.ts`

```ts
interface ExecutionRuntimePort {
  readonly id: string;
  execute(request: ExecutionRequest): Promise<ExecutionResult>;
  cancel?(executionId: string): Promise<void>;
  health?(): Promise<ExecutionRuntimeHealth>;
}
```

Three verbs, deliberately. New work is a new **capability id**, never a new
method. Everything crossing the boundary is plain serializable JSON — no
callbacks, no Node handles, no closures, no framework state — which is what
makes "same request, different runtime" honest rather than aspirational.

### Request

```ts
interface ExecutionRequest {
  executionId: string;          // stable across transport retries
  kind: ExecutionKind;          // "hash.files" | "test.delay"
  workspaceId?: string;         // logical handle, resolved by the control plane
  payload: Record<string, Json>;
  timeoutMs?: number;           // real, enforced on both adapters
  metadata?: { agentRunId?; toolExecutionId?; backgroundJobId? };
}
```

There is deliberately **no** `resourceLimits` field for memory/CPU. Nothing in
this slice enforces such a limit, and a declared-but-ignored limit reads as a
guarantee the system does not provide. It arrives with the first capability
that actually spawns a process.

### Result

```ts
interface ExecutionResult {
  executionId: string;
  status: "SUCCEEDED" | "FAILED" | "CANCELLED" | "TIMED_OUT";
  output?: Record<string, Json>;
  error?: { code: ExecutionErrorCode; message: string };
  metrics?: { durationMs: number };   // measured values only
}
```

`peakMemoryBytes` is likewise absent: nothing samples it, and an unmeasured
gauge is fabricated telemetry.

---

## 4. gRPC boundary

`runtime-rs/proto/execution.proto` is the single source of truth. Rust compiles
it with prost/tonic at build time; the TypeScript adapter loads the same file at
runtime through `@grpc/proto-loader`. There is no generated TypeScript that can
drift from the contract, and no `protoc` requirement on the Node side.

```proto
service ExecutionRuntime {
  rpc Execute(ExecuteRequest) returns (ExecuteResponse);
  rpc Cancel(CancelRequest)   returns (CancelResponse);
  rpc Health(HealthRequest)   returns (HealthResponse);
}
```

Capability payloads travel as an opaque `payload_json` string, so adding a
capability does not require a proto change — each capability owns and validates
its own schema.

**Streaming is deliberately absent.** It will be added when a capability
actually produces incremental output (process stdout/stderr), not because gRPC
supports it.

### Protocol versioning

`protocol_version = 1`, asserted on every RPC. A mismatch is refused with a
typed `PROTOCOL_VERSION_MISMATCH` and **no execution runs**. A version of `0`
(unset) counts as a mismatch on `Execute`/`Cancel`, so an old or malformed
client is never silently accepted. `Health` tolerates `0` specifically so a
client can discover the server's version before committing to a request.

---

## 5. Capability registry (Slice 12)

Before Slice 12 the runtime dispatched with a `match kind { ... }` arm per
capability **plus** a second parallel const table declaring each one's
idempotency class. Two sources of truth for the same fact is the shape that
drifts: a capability could be added to dispatch and forgotten in the class
table, and only a hand-written test noticed.

Slice 12 replaced that with one source. `runtime-rs/src/capabilities/` holds:

```text
capabilities/
├── mod.rs              module docs; why the test seams ship in the release binary
├── types.rs            Capability trait, CapabilityDescriptor, CapabilityContext,
│                       CapabilityError, StopReason, IdempotencyClass
├── registry.rs         CapabilityRegistry + build() — THE registration point
├── code/               code.query@1        (PURE) parser, index, resolver, queries
├── hash_files.rs       hash.files@1        (PURE)
├── repository_scan.rs  repository.scan@1   (PURE)
└── test_seams.rs       test.delay@1, test.effect-counter@1
```

### 5.1 The three concepts

**`Capability`** — the one trait every executable capability implements:

```rust
#[tonic::async_trait]
pub trait Capability: Send + Sync {
    fn descriptor(&self) -> CapabilityDescriptor;
    async fn execute(&self, ctx: &CapabilityContext, input: serde_json::Value)
        -> Result<serde_json::Value, CapabilityError>;
}
```

`execute` takes raw JSON because the protocol keeps payloads opaque — a new
capability must not require a proto change. Each implementation immediately
deserializes into its **own typed input struct** and never indexes into the
`Value`, so a malformed payload is a typed `INVALID_INPUT`, never a panic.

**`CapabilityDescriptor`** — what a capability declares about itself. This is
the single authoritative source of capability metadata; Health, the
execution-record policy, fingerprinting and dispatch all read it, and none
keeps a second copy.

| Field | Meaning |
| --- | --- |
| `id` | Stable wire id (`hash.files`). A **runtime** capability id, not a CompanyOS tool id — see §5.5. |
| `version` | Semantic version of this capability's own contract and behaviour. Bumped when a result computed by an older version would be materially wrong to hand back for a request against the newer one. Not encoded in the id string. |
| `execution_class` | `PURE` / `IDEMPOTENT` / `NON_IDEMPOTENT` — **reuses Slice 10's classification**. Slice 12 deliberately introduced no second enum. |
| `description` | Human-readable; reported at startup. |
| `test_seam` | True for a capability that exists only to make a guarantee testable. Does not weaken anything — a seam runs under identical containment, timeout, cancellation and durable-record rules. |

**`CapabilityRegistry`** — a compile-time table built once at startup and
read-only thereafter. It is **not** a plugin system: every capability is a Rust
type linked into this binary, chosen in `registry::build()`. Nothing is loaded
from disk, no dynamic library is opened, and no code ever arrives in a payload.

- **Duplicate id → deterministic failure**, never a silent overwrite. A silent
  overwrite is the worst outcome here: two implementations would both look
  registered while only one ran, and which one would depend on link order.
- **Unknown id → typed `UNSUPPORTED_CAPABILITY`.** Exact match only: no prefix
  matching, no case folding, no "did you mean". `hash`, `hash.files.extra` and
  `HASH.FILES` are all simply unknown.
- **Deterministic ordering** (`BTreeMap`), so two Health responses agree when
  nothing has changed.

### 5.2 Startup validation

`main.rs` builds the registry *before* constructing the engine, so a duplicate
id or a malformed descriptor (empty id, version 0, empty description) is a
readable **startup failure** rather than a first-request surprise. An empty
registry is also refused — a runtime that can execute nothing must not claim to
be ready. Each registered capability is logged with its id, version, execution
class and seam flag, and `Health.capabilities` reports exactly what the registry
holds. Nothing about readiness is faked.

### 5.3 What is registered today

| Capability | Version | Class | Notes |
| --- | --- | --- | --- |
| `hash.files` | 1 | `PURE` | sha256 over workspace-scoped files |
| `repository.scan` | 1 | `PURE` | Bounded read-only structural inspection — see §5.6 |
| `code.query` | 1 | `PURE` | Symbols, references, search, context, impact and environment for one workspace — see §5.8 |
| `code.edit` | 1 | `NON_IDEMPOTENT` | Creates, changes or deletes files of one agent worktree, all of them or none — see §5.9 |
| `test.delay` | 1 | `PURE` (**test seam**) | A genuinely cancellable sleep, existing only to prove cancellation/timeout plumbing crosses the wire. It computes nothing and is unreachable from any tool, skill, workflow, or production job handler. |
| `test.effect-counter` | 1 | `NON_IDEMPOTENT` (**test seam**) | Atomically increments a counter in a workspace-scoped file — a real, observable side effect, existing solely to *prove* duplicate suppression: if dedup fails, the counter says so, and no assertion about response counts can paper over it. |

| `process.exec` | 1 | `NON_IDEMPOTENT` | Runs ONE allowlisted executable with structured argv under real process-group supervision — added in **Slice 13**, see §18 |
| `environment.prepare` | 1 | `NON_IDEMPOTENT` | Installs what a lock file names, for lending read-only — see §5.10 |
| `git.worktree.create` | 1 | `NON_IDEMPOTENT` | Creates one isolated detached worktree beneath the runtime-owned root — **Slice 14**, see §19 |
| `git.worktree.remove` | 1 | `NON_IDEMPOTENT` | Removes one worktree after four independent containment checks — **Slice 14** |
| `git.worktree.reconcile` | 1 | `PURE` | Reports the worktrees Git actually has, so an uncertain outcome is resolved by observation rather than by re-running an effect |
| `git.status` | 1 | `PURE` | Typed working-tree status of one worktree |
| `git.diff` | 1 | `PURE` | Typed diff + patch generation, including untracked files, without mutating the index |
| `git.patch.validate` | 1 | `PURE` | `git apply --check` against a worktree — validation only, never application |
| `git.branch.create` | 1 | `NON_IDEMPOTENT` | Puts an approved patch on a new local branch without touching a checkout |
| `git.branch.read` | 1 | `PURE` | One such branch: its commit and the files it changes, so that the control plane can publish it. At most 200 files and 2 MiB; refuses links, submodules and a branch that moved |

**Slice 12 added no effectful capability. Slice 13 added exactly one:**
`process.exec`. **Slice 14 added exactly two more:** the worktree
create/remove pair. `code.edit` came later. The effectful production surface is
therefore exactly `process.exec`, `environment.prepare`, `code.edit`, `git.worktree.create`,
`git.worktree.remove` and `git.branch.create` — an
enumerable list a test asserts against, so a new effectful capability requires
a deliberate, reviewed edit.

No git **write** to an existing branch or a remote, no network except to package registries (§5.10), no MCP, no deployment,
no email. There is no `git.push`, `git.commit`, `git.merge`, `git.resetHard`,
`git.clean`, `git.remote.setUrl` or `git.patch.apply` — and they are not
filtered out at runtime, they are *unrepresentable*: `GitCommand` is an enum
with no variant for them. Publishing to GitHub is the control plane's work
(`publisher.ts`): the worker has neither a network nor the token.

The test seams are **not** behind `#[cfg(test)]`, deliberately. The guarantees
they prove are only meaningful against the real release binary over a real
socket, which is what the TypeScript integration suites exercise; a seam that
vanished under `--release` would leave those guarantees asserted only against a
build nobody ships. Their unreachability is structural and stronger than a
compile flag: `EXECUTION_KINDS` in `execution-runtime.ts` does not contain
`test.effect-counter`, so no typed `ExecutionRequest` can name it. The only way
to reach one is a hand-built gRPC request in a test.

### 5.4 The common execution pipeline

`service.rs` is protocol translation; `execution.rs` is the orchestrator. A
capability implements **only** its own computation — it never reimplements
dedup, the SQLite record, semaphore admission, transport behaviour or timeout
policy, all of which stay centralized:

```text
protocol version check            service.rs
        │
        ▼
resolve capability descriptor     ← FIRST, and the ordering is load-bearing
        │
        ▼
request fingerprint (incl. version)
        │
        ▼
durable atomic claim              store.rs
        │
        ├── existing record? → replay / conflict / in-progress / unknown-outcome
        ▼
concurrency admission (semaphore)
        │
        ▼
capability.execute(ctx, input)    ← the ONLY capability-specific step
        │
        ▼
persist terminal record → response
```

**Why the descriptor is resolved first.** The descriptor carries the execution
class, and the execution class is what decides whether an orphaned `STARTED`
record left by a crashed predecessor may be re-run. Claiming before knowing the
class would mean deciding that question without the information in hand.
Resolving first also means an unknown capability is refused before any durable
row is written — a typo must not leave a record behind.

### 5.5 Tool vs Capability — deliberately not 1:1

A CompanyOS **ToolExecution id** and a Rust **capability id** are different
things at different layers, and forcing them to be 1:1 would be a mistake:

| | CompanyOS Tool | Rust Capability |
| --- | --- | --- |
| Layer | Control plane (TypeScript) | Execution substrate (Rust) |
| Answers | *May this happen?* | *How is this already-authorized work executed safely?* |
| Knows about | agents, runs, permissions, authority, approvals, skills, org policy | a workspace root, a deadline, a cancellation token |
| Governed by | `tool-execution.ts`, permission gateway, authority gate | nothing — governance already happened |

One tool may be implemented by several capabilities, several tools may share
one capability, and a tool may be backed by no Rust capability at all. The
registry is **not an alternate route around ToolExecution governance**:
authorization is decided in TypeScript before an `ExecuteRequest` is ever
constructed, and nothing in Rust can grant permission to anything.

### 5.6 Three distinct axes, never collapsed

These are constantly confused, so they are named apart and kept apart:

| Axis | Question | Scope | Owner |
| --- | --- | --- | --- |
| **Execution class** (`PURE`/`IDEMPOTENT`/`NON_IDEMPOTENT`) | *If we crashed mid-flight and cannot tell whether the effect happened, may we re-run?* | A property of the **capability**, fixed at compile time by its descriptor | `CapabilityDescriptor` |
| **Failure retryability** (`CapabilityError::retryable`) | *Could this exact failure plausibly succeed if the same request were attempted again?* | A property of **one failure occurrence** | The capability, per occurrence |
| **Transport retry** (Slice 11) | *Did the request reach the runtime at all?* | A property of the **call**, not the work | `ReconcilingExecutionRuntime` (TypeScript) |

They are genuinely independent: a PURE capability can produce a non-retryable
failure (a bad path), and a NON_IDEMPOTENT one can produce a retryable failure
(a busy resource). `retryable` is diagnostic signal logged for an operator — the
control plane's `executionFailureCategory` remains the single authority on job
retry policy, so this is not a second competing authority.

### 5.7 Capability versioning and the request fingerprint

The capability version **participates in the request fingerprint**. Replaying a
result computed by `foo@1` against a request for `foo@2` would silently hand a
caller an answer produced under materially different semantics; since the
version is bumped precisely when that would be wrong, folding it in turns a
silent mis-replay into an explicit `EXECUTION_ID_CONFLICT`.

**Backward compatibility is achieved, not assumed.** Every execution record
written by Slices 10 and 11 was fingerprinted with no version field at all, and
every capability that existed then is still at version 1. So **version 1
contributes nothing to the hash** — not an empty field, but no field at all, not
even a length prefix. A v1 byte stream is therefore exactly the pre-Slice-12
byte stream, and every historical `hash.files` record remains matchable,
replayable and non-conflicting. Version ≥ 2 appends its real bytes, so the
moment any capability is bumped its fingerprints diverge as intended, and can
never collide with a v1 stream because a v1 stream has no trailing field to
imitate.

This is pinned by a test against a **literal digest derived independently** of
the module (recomputed from the pre-Slice-12 wire format), plus an end-to-end
test that a `hash.files` record written and replayed across the refactor still
matches. `hash.files` was deliberately **not** bumped by the Slice 12 refactor:
the computation, output shape and semantics are byte-identical, so bumping
would have invalidated every stored record for no reason.

### `hash.files`

Payload `{ paths: string[], algorithm?: "sha256" }`, paths workspace-relative.
Output carries per-file digests plus one **order-independent aggregate**:
entries sorted by path, each folded in as `path\0digest\n`. That aggregate is
the single value TS/Rust parity is asserted on, so the two implementations
cannot silently drift.

Slice 12 moved this capability into the registry with **zero behavioural
change**: same algorithm, same 1 MiB streaming chunk, same aggregate
construction, same containment rules, same cancellation points, same output
field names.

### `repository.scan` (Slice 12)

Bounded, read-only structural inspection of a workspace subtree. Answers "what
does this tree look like?" without reading a single file's contents.

**Input** `{ path?, maxDepth?, includeHidden?, maxEntries? }` — all optional,
unknown fields refused (`deny_unknown_fields`), so a misspelled `maxDepth` is a
typed error rather than a silently-defaulted scan answering a different
question.

**Output** `{ root, files, directories, totalBytes, extensions, largestFiles,
topLevelEntries, truncated, errors, errorCount }`.

| Property | Guarantee |
| --- | --- |
| **Bounds** | depth ≤ 64, entries ≤ 200 000, ≤ 20 largest files, ≤ 200 top-level entries, ≤ 100 extensions, ≤ 50 errors. Defaults: depth 16, 50 000 entries. A caller may ask for less; it may not ask for an unbounded walk. |
| **Truncation** | `truncated` is **truthful**: set when the entry budget is spent, when the depth limit leaves a real subtree unvisited, or when any bounded list drops a candidate. Hitting the budget stops the **traversal**, not merely the report. |
| **Determinism** | Every list is totally ordered before it leaves (size desc then path asc for largest files; byte order elsewhere), so the same tree always produces byte-identical output. |
| **Memory** | Streaming accumulation — counters plus a fixed-size largest-files list. No full in-memory tree. Measured: **10.2 MB peak RSS** after scanning 4 000 files. |
| **Result size** | Bounded by the limits, not the tree: **2 356 bytes for 4 000 files** vs 1 528 bytes for 20. |
| **No git dependency** | `.git` is just another hidden directory. Trees with and without one behave identically. |
| **No subprocess** | No `find`, `du`, `ls` or `git ls-files`. Shelling out would smuggle an effectful process-spawn capability in under a PURE label. |
| **Symlinks** | Described via `symlink_metadata`, never followed — so a link cannot pull sizes in from outside the workspace or turn a bounded walk into a cyclic one. Reported as `kind: "other"`. |
| **Path security** | The **same** `workspace.rs` machinery `hash.files` uses. There is no second path-security implementation. |
| **Cancellation** | Cooperative, checked per directory and every 128 entries, so a cancel during a wide directory is still observed promptly. |
| **Filesystem errors** | One unreadable entry does not fail the scan; it is collected into a bounded `errors` list with a **coarse stable reason** (`permission-denied` / `not-found` / `unreadable`), never the raw OS message — which would embed the host's absolute directory layout. |

#### Hidden files and secrets

`includeHidden` defaults to **false**, and that default is a security decision,
not a convenience. Dotfiles are where secret-bearing material lives — `.env`,
`.npmrc`, `.aws/`, `.ssh/`, a `.git/config` with a tokenized remote. Excluding
them by default means the common call cannot accidentally enumerate them.

What `includeHidden = true` does and does not expose is the important part: it
causes hidden entries to be **counted** and, for a top-level entry or a largest
file, **named**. It never reads file **content** — this capability opens no file
at any point, for any input. So even with hidden files included, the value of a
secret inside `.env` cannot appear in the output, because nothing ever reads it.
The residual exposure is metadata: that a file named `.env` exists, and how
large it is. That is a real if small disclosure, which is why it is opt-in — and
why a canary test asserts a real secret **value** never appears in the response
or the execution-record store under **either** setting.

### 5.8 `code.query`: code intelligence

Input is `{ "op": …, … }`. On the shared worktree root it also needs
`worktreeId`, which the control plane sets from the run and an agent cannot
supply.

| `op` | Answers | Agent tool |
| --- | --- | --- |
| `symbols` | where a name is defined | `lsp.definition` |
| `references` | where it is used; `path` and `line` narrow it to one definition | `lsp.references` |
| `callers` | who calls it, up to 5 calls away | `code.callers` |
| `callees` | what it calls | `code.callees` |
| `implementations` | implementations and overrides | `code.implementations` |
| `search` | lines containing exact text | `search.grep` |
| `context` | the most relevant sections within a token budget | `rag.pack` |
| `outline` | what a file defines, imports and is imported by | `code.outline` |
| `impact` | dependent files and tests | `code.impact` |
| `read` | the text of an indexed file, with the hash an edit must name | `file.read` |
| `hover` | the type of a name | `lsp.hover` |
| `diagnostics` | errors in some files and in what imports them | `lsp.diagnostics` |
| `rename` | what a rename would change; changes nothing itself | `code.rename` |
| `environment` | package managers, commands, config files and services, each with its source file, plus which programs this worker may run and what confines them | `code.environment` |

**Freshness.** File change notifications say which paths to look at again, and a
full walk every 5 minutes catches what they miss. Two changes are seen only by
that walk: writes through a memory map, and writes through a hard link outside
the workspace. `context` also checks each file's hash before quoting it.

**Sharing.** Analysis is stored per content hash, so a second worktree, a rename
or a branch switch parses only content never seen before. Results are always
joined through the caller's own file list. One thing is shared: word-rarity
statistics used for ranking cover the whole index.

**Never read.** Hidden, git-ignored and secret-named files (the rule `git.diff`
uses, which includes `credentials.*` source files), files over 1 MiB, and
anything reached through a symlink. Tool results say how many were withheld.

**Certainty.** Every reference, caller and callee is labelled:

- `exact`: scopes, imports or a declared type lead to one definition.
- `likely`: it depends on something the code does not state, such as a call
  through a base class that a subclass may override.
- `possible`: only the name matches.

**Two ways to an answer.** The index alone does name binding with declared types.
It is always there, covers every language, and misses many members whose type is
only inferred. For TypeScript and JavaScript the worker can also ask the
TypeScript compiler, which `references`, `implementations`, and the first step of
`callers` and `impact` do for up to 5 definitions; `hover`, `rename` and
`diagnostics` need it. When it could not answer, the answer has
`compiler: { answered, skipped, reason }` and rests on the index instead.
`rename` never falls back: it refuses.

The compiler is on when `EXECUTION_RUNTIME_TYPESCRIPT` names the `lib` folder of a
TypeScript package that the operator chose. One runs per worktree, at most
`EXECUTION_RUNTIME_COMPILERS` (default 2) at once, each in the sandbox's
`LANGUAGE_SERVER` profile (1.5 GiB, no network, nothing of the repository
writable) and stopped after 5 idle minutes. It takes 2 to
9 seconds to load a repository, and up to half a minute when `node_modules` is not
in the disk cache. Questions that the index can answer wait 10 seconds for that at
most, then answer from the index and say so. When all compilers are taken they do
not wait at all. `hover`, `rename` and `diagnostics` need the compiler and wait up
to 25 seconds. It sees only the files the index lists. The exceptions are `package.json` and
`tsconfig*.json` files, which only steer how imports resolve, and dependencies:
the worktree's own `node_modules`, or else that of the repository the worktree
belongs to, if that repository is registered in `EXECUTION_RUNTIME_WORKSPACES` and
its git data names the worktree. Without dependencies, `diagnostics` reports
errors that are not there and says that imports have no types.

Python and Rust are bound by the index only; "no exact references" does not prove
that a member is unused there. Go is matched by name only. A name with more than
20 definitions is listed by spelling, and its callers and impact are not followed;
the answer says so.

`diagnostics` checks files that mention what the run changed first, then others
for 2 seconds, and reports how many it left out. `build.run` is the full check.

**Search by meaning.** With `EXECUTION_RUNTIME_EMBEDDINGS`, `context` also finds code
whose words differ from the question. The folder holds `model.safetensors` and
`tokenizer.json` of a static embedding model in the format of model2vec; measured is
[potion-code-16M-v2](https://huggingface.co/minishlab/potion-code-16M-v2) (MIT, 31 MB).
It runs inside the worker: no source code leaves the machine, and there is no second
index. The vectors are rows of the same database, keyed by content, so they follow
edits like everything else, and a search reads only those of its own workspace. They
are compared one by one. shortcut: that is linear in the size of a repository; above
about a million pieces of code an approximate index pays off. If the model cannot be
loaded, the worker says so in its log and searches by words.

**Storage.** `code-index.sqlite3` next to the execution store. It is a cache, so
deleting it only costs a re-index. As with every capability, results are also
kept in the execution store, which therefore holds excerpts of source code.

**Measuring it.** `node --experimental-strip-types
scripts/eval-code-intelligence.ts <repo>…` reports speed, accuracy against the
TypeScript compiler, and retrieval quality. `scripts/eval-parallel-agents.ts`
compares several agents working at once with the same steps one after another.
`scripts/eval-engineering-tasks.ts <checkout>` runs renames, broken builds and
team work through the governed tools and has another compiler judge the result.

### 5.9 `code.edit` and the tools that change a worktree

`file.edit`, `file.create`, `file.delete`, `file.apply_patch` and `code.rename` all
end in one capability, `code.edit`, which works on agent worktrees only.

- Each changed file is named with the hash that `file.read` reported. A file that
  changed meanwhile is refused, so an edit cannot apply twice or land on text
  nobody read.
- All files change or none. If a write fails, the ones before it are put back.
- `.git`, secret-named files, links, files with several hard links, and files over
  1 MiB are refused.
- `ToolExecutionRuntime` checks the path of the request. A tool that touches
  several files asks the same gateway about each through `authorizePath`, before
  anything is written.
- `file.delete` is high risk and waits for a person. `file.apply_patch` refuses
  deletions, so it cannot be used to avoid that.
- `code.rename` refuses while the name is used on a value of unknown type, in a
  string that is exactly the name, or in a class whose base cannot be seen. It
  lists those places; `acceptUnresolved` goes on without changing them.

**Scripts.** `sandbox.exec` runs a script from an agent under the `SCRIPT` profile:
it can read its worktree, and write only to a folder that is deleted afterwards.
With `applyChanges` the script prints a change set, which then goes through the
same checks as any other edit. JavaScript is always available; Python and Bash
only when the operator lists them in `EXECUTION_RUNTIME_SCRIPT_INTERPRETERS`
(`python3,bash`). PowerShell is not supported. A script can read tracked files
with secret-like names, as `test.run` can; its output is redacted like any other.

**Python projects.** With `python3` listed, `test.run` and the other configured
checks may use it too (`["python3", "-m", "pytest"]`). Packages come from the
repository's own `.venv`, which the worktree can read and never write; nothing is
installed for it. The interpreter is the one found when the worker started, not the
one in `.venv`, so both must be the same Python version. Bash stays scripts only.

**Programs that wait for nothing.** A test that leaves a connection open never ends, and
would cost its whole time limit. A program of a check that prints nothing and uses less
than 2% of a core for 60 seconds is stopped, with everything it started. The result is
`TIMED_OUT`, says so, and keeps the output, as every time limit now does. Terminals and
services may wait as long as they like. A check that really sleeps for a minute without a
word is stopped too; it can print something.

### 5.10 Terminals and `environment.prepare`

**Terminals** are `process.exec` with the program `shell`, the `TERMINAL` profile and a
`terminal` size (`process/terminal.rs`). Only a worktree of a registered repository can
have one. Keys and sizes come through the `Input` call, output through `Watch`, which
repeats what it still has and says how many bytes are gone. So a caller that was away
knows exactly what it missed. Terminals have eight places of their own and do not use up those of
other work. Each has 256 MiB set aside and may use more up to its limit. An earlier
terminal's use does not count, or one bomb would keep the next from opening.

**`environment.prepare`** (`capabilities/dependencies.rs`) installs what a lock file names.

1. The package manager runs in a sandbox that sees the manifest and the lock file, not
   the code. Its only way out is a proxy of the worker (`sandbox/gate.rs`) to the
   registries in `EXECUTION_RUNTIME_REGISTRIES`, port 443, no private addresses. No code
   of a package runs, and for Python only ready-built packages are taken.
2. Install scripts run only if the repository allows them, in a second step without any
   network. Changing that setting makes the environment anew.

The result is kept beside the store, per repository and lock file, and lent read-only. npm, pnpm up to 10, pip, Cargo and Go
work. pnpm 12 does not: it insists on a lock in `/tmp`, which the sandbox does not give.

**Limit:** the proxy does not look into the encrypted connection. It checks the host a
program asks for, not what it says inside. That is why no package code runs in step 1.

---

## 6. Workspace and path security

Agents never hand a runtime an absolute path. Both implementations
(`execution-workspace.ts`, `runtime-rs/src/workspace.rs`) apply the same
two-stage rule:

1. **Lexical** — reject empty paths, NUL bytes, absolute paths, and any `..`
   that climbs above the root. Component-folded, not substring-matched, so
   `a/../../b` is caught by depth. No filesystem access occurs.
2. **Canonical** — resolve symlinks and re-test containment. An in-workspace
   symlink aimed outside the workspace is exactly what stage 1 cannot see.

Containment uses an explicit separator guard, so `/ws-evil` never counts as
inside `/ws`. An unregistered `workspaceId` is a refusal, never a fallback to
cwd. Both are tested on both sides.

---

## 7. Environment and secret isolation

The Rust worker reads its own `EXECUTION_RUNTIME_*` variables (§11), `PATH` and
those that locate the user's systemd session. The main ones:

```text
EXECUTION_RUNTIME_ADDR              listen address (default 127.0.0.1:50151)
EXECUTION_RUNTIME_WORKSPACES        id=/abs/path pairs, comma-separated
EXECUTION_RUNTIME_MAX_CONCURRENCY   permit count (default 8)
EXECUTION_RUNTIME_TYPESCRIPT        lib folder of a TypeScript package; turns on compiler answers (§5.8)
EXECUTION_RUNTIME_EMBEDDINGS        folder of an embedding model; turns on search by meaning (§5.8)
EXECUTION_RUNTIME_COMPILERS         compilers at once (default 2), up to 1.5 GiB each
EXECUTION_RUNTIME_SCRIPT_INTERPRETERS   python3,bash for sandbox.exec; python3 for checks too (default none)
```

It never reads `XAI_API_KEY`, `DATABASE_URL`, a credential encryption key, or a
`.env` file. The `ExecutionRequest` carries **no environment channel at all** —
this is structural, not a runtime filter. A future capability needing an
environment value must declare it explicitly in its own payload; nothing is
inherited implicitly.

Logging never emits payloads or outputs. `hash.files` logs a path *count*, never
the paths — a workspace-relative path can name real customer files.

---

## 8. Concurrency, backpressure, cancellation, timeout

- **Concurrency** — a Tokio `Semaphore` with `maxConcurrentExecutions` permits
  (default 8). Never unbounded spawn. The local TS adapter implements the same
  bound with an explicit waiter queue.
- **Backpressure** — callers queue on the semaphore rather than being rejected.
  Durable BackgroundJobs already provide the outer queue, so parking here is
  correct backpressure. A request that ages out *waiting for capacity* reports
  `TIMED_OUT` against the caller's own deadline.
- **Admission** (`admission.rs`) — before a program starts, the worker sets aside
  the memory and the whole cores it is expected to need; checking and promising are
  one step under one lock. The estimate comes from the last five runs of the same
  command (the most memory plus a fifth), or is half of the limit and two cores for
  a command that never ran. 512 MiB always stay free for the rest of the machine,
  and nothing starts while the kernel reports memory pressure.
  Who waits is ordered by priority plus waiting time (30 s count as one level),
  then by the company with the fewest running programs, then by arrival; after 60 s
  nobody is overtaken any more. After 600 s the request ends as `RESOURCE_BUSY`,
  which means the program did not run. Priority is an order, never a permission.
  One worker on one machine is the only gate; two workers do not know each other.
- **Health** reports `activeExecutions` derived from live semaphore permits —
  measured, not a separate counter that could drift, and no invented CPU gauges.
- **Cancellation** is real. `Cancel` flips a shared token; `test.delay` selects
  on it and stops immediately. Verified end to end: a 20-second delay cancelled
  over gRPC returns `CANCELLED` in well under a second.
- **Timeout** is real. The losing branch is abandoned *and* the cancel token is
  flipped, so a cooperative capability actually stops instead of burning the
  process after the caller gave up.

---

## 9. Failure mapping

The runtime reports a code from the set the control plane already knows;
`executionFailureCategory()` maps it into the **existing** `JobFailureCategory`
taxonomy. This slice introduces no competing retry enum.

| Execution code | Job category | Retryable |
| --- | --- | --- |
| `TIMED_OUT` | `TIMEOUT` | yes |
| `PROVIDER_UNAVAILABLE` | `PROVIDER_UNAVAILABLE` | yes |
| `INTERNAL` | `WORKER_CRASH` | yes |
| `RESOURCE_BUSY` | `TRANSIENT` | yes |
| `CANCELLED` | `TRANSIENT` | yes |
| `INVALID_INPUT` | `INVALID_INPUT` | no |
| `INVALID_PATH` | `INVALID_INPUT` | no |
| `UNSUPPORTED_CAPABILITY` | `INVALID_INPUT` | no |
| `WORKSPACE_NOT_FOUND` | `INVALID_INPUT` | no |
| `PROTOCOL_VERSION_MISMATCH` | `INVALID_INPUT` | no |

An unrecognized code from a worker becomes `INTERNAL` — never passed through,
because the control plane's classification is exhaustive over known codes only.

gRPC transport status maps in too: `UNAVAILABLE` → `PROVIDER_UNAVAILABLE`,
`DEADLINE_EXCEEDED` → `TIMED_OUT`, `FAILED_PRECONDITION` →
`PROTOCOL_VERSION_MISMATCH`.

---

## 10. BackgroundJob integration

One job type crosses the boundary this slice: **`workspace.hash`**
(`createWorkspaceHashHandler` in `job-handlers.ts`).

```text
BackgroundJob -> JobWorker -> handler -> ExecutionRuntimePort -> Rust
```

The handler does **not** claim, lease, renew, retry, or dead-letter anything.
`JobWorker` still owns all of it, unchanged. The handler's entire job is to
translate one execution outcome into the `JobExecutionOutcome` vocabulary
`JobWorker` already understands. Swap `runtime` between adapters and the handler
code does not change at all — which is the point of the port.

### Idempotency and at-least-once

`executionId` is derived as `job:{jobId}:{attempt}` — deliberately not random.
If a response is lost in flight, the control plane may re-send that attempt, and
a stable id is what lets a runtime recognize the duplicate.

This is **at-least-once delivery with durable execution deduplication**. It is
not, and is nowhere claimed to be, exactly-once — an external side effect still
needs a provider-side idempotency contract of its own. Slice 10 closed the open
gap flagged here; see **§14** for the full model.

### Lease safety

Unchanged from Slice 8 and untouched here. If a Rust execution outlives the job
lease and another worker reclaims the job, the stale worker's
`completeJob`/`failJob` is rejected by the `leaseToken` check, and `JobWorker`
returns `lease_lost` without committing. Rust has no knowledge of leases and
cannot bypass this.

---

## 11. Configuration

```bash
EXECUTION_RUNTIME=local        # default — in-process TypeScript adapter
EXECUTION_RUNTIME=rust-grpc    # gRPC to the Rust worker

EXECUTION_RUNTIME_ADDRESS=127.0.0.1:50151
EXECUTION_RUNTIME_WORKSPACES=ws-main=/abs/path,ws-other=/abs/other
EXECUTION_RUNTIME_MAX_CONCURRENCY=8
EXECUTION_RUNTIME_CPU_CORES=3.5           # Rust only; cores all sandboxes share. Default: all less one half
EXECUTION_RUNTIME_POSTGRES=/usr/lib/postgresql/16/bin   # Rust only; optional, see §18.2
EXECUTION_RUNTIME_REDIS=/usr/bin/redis-server           # Rust only; optional, see §18.2
EXECUTION_RUNTIME_REGISTRIES=npm,pypi,crates,go         # Rust only; default none, see §5.10

# Durable execution records (Slice 10, §14). BOTH runtimes read these.
EXECUTION_RUNTIME_STORE=/abs/path/execution-records.sqlite3
EXECUTION_RUNTIME_STORE_DURABILITY=full   # full (default) | normal
EXECUTION_RUNTIME_STORE_MODE=read-only    # Rust only; degraded/replica mode
```

Opening the execution store is a **hard startup requirement**. A runtime that
cannot deduplicate must not come up pretending it can, so an unwritable path is
a startup failure rather than a silent downgrade to unprotected execution.

`EXECUTION_RUNTIME_STORE_DURABILITY` defaults to `full`, and an unrecognized
value also means `full` — a typo can never quietly weaken durability. See §14.9
for the measured cost of each level.

An unset or unrecognized `EXECUTION_RUNTIME` falls back to `local`: a typo must
not silently route work at a worker that may not be running. Ordinary
`npm run dev` never depends on the Rust process.

`EXECUTION_RUNTIME_WORKSPACES` uses the *same* spec string both runtimes parse,
so the two cannot disagree about which roots exist. Unset means no workspace is
reachable at all — the safe default.

### No silent fallback

There is deliberately **no** automatic fallback from `rust-grpc` to `local`. A
worker outage must be visible as a typed `PROVIDER_UNAVAILABLE` that the job
retry policy responds to — not hidden by quietly running the work elsewhere,
which would make an outage undetectable and, for a future effectful capability,
unsafe.

---

## 12. Build and run

```bash
# Rust worker (no system protoc needed — protoc is vendored via a build dep)
npm run runtime:rust:build      # cargo build --release
npm run runtime:rust            # cargo run --release
npm run runtime:rust:test       # cargo test

cargo fmt --check --manifest-path runtime-rs/Cargo.toml
cargo clippy --all-targets --manifest-path runtime-rs/Cargo.toml
```

The TypeScript build is unaffected: `npm run build` and `npm run dev` do not
compile or require Rust.

The gRPC integration tests spawn the **real** release binary. If it has not been
built they skip with an explicit reason rather than passing vacuously — a green
run means a Rust process really ran.

---

## 13. Performance evidence

Measured on this machine (no SHA-NI CPU extension), release build, real files,
median of repeated runs. See the slice report for full methodology.

| Fixture | TS median | Rust median | Winner |
| --- | --- | --- | --- |
| small (10 × 1 KB) | 3.07 ms | 3.50 ms | TS 1.14× |
| medium (100 × 64 KB) | 74.14 ms | 82.46 ms | TS 1.11× |
| large (4 × 32 MB) | 742.31 ms | 975.69 ms | TS 1.31× |

| Throughput (50 concurrent, medium fixture) | Total | req/s |
| --- | --- | --- |
| TypeScript | 2227 ms | 22.4 |
| Rust | 1183 ms | 42.3 |

### Slice 12 — registry dispatch and `repository.scan`

Measured against the **real release binary over real gRPC** (a real TCP socket,
a real on-disk SQLite record store, real filesystem fixtures). Wall-clock per
round trip, not synthetic timing.

| Measurement | Disposition | ms |
| --- | --- | --- |
| `hash.files` small (20 files, 40 KB) — first | `NEW` | 152.5 |
| `hash.files` small — durable replay | `REPLAYED` | 3.9 |
| `hash.files` medium (400 files, 800 KB) — first | `NEW` | 224.4 |
| `hash.files` medium — durable replay | `REPLAYED` | 6.3 |
| `repository.scan` small (20 files) — first | `NEW` | 92.5 |
| `repository.scan` small — durable replay | `REPLAYED` | 3.1 |
| `repository.scan` medium (4 000 files, 8 MB) — first | `NEW` | 165.4 |
| `repository.scan` medium — durable replay | `REPLAYED` | 3.5 |

**Durable replay is 25–47× faster than first execution**, which is the point of
the record: a replayed answer costs one indexed SQLite read, not the work.

**Registry dispatch adds no measurable cost.** A `BTreeMap` lookup on a
four-entry table is far below the noise floor of a gRPC round trip; the
Slice 11 → Slice 12 numbers for `hash.files` are unchanged within run-to-run
variance. Generalizing the dispatcher was free.

**`repository.scan` is bounded in memory and in result size**, verified rather
than asserted:

- **Peak worker RSS 10.2 MB** after scanning 4 000 files — streaming
  accumulation, not a full in-memory tree.
- **Result payload 2 356 bytes for 4 000 files**, versus 1 528 bytes for 20.
  The response grows with the *limits*, not with the tree.

---

**Honest reading:** for single-request hashing, TypeScript wins at every size.
Node's `crypto` uses OpenSSL's hand-optimized SHA-256; the pure-Rust `sha2`
crate does not match it on a CPU without SHA-NI, and the gRPC round trip adds
overhead a single in-process call does not pay.

Rust wins decisively (**~1.9×**) on *concurrent throughput*, which is the actual
reason to introduce it: predictable bounded concurrency and real process
supervision, not raw single-shot speed. Rust is not being adopted here because
TypeScript is slow.

### Idempotency overhead (Slice 10)

200 sequential round trips each, 1 KiB fixture, release build, real gRPC, real
SQLite at the default `synchronous=FULL`:

| Path | median | p95 |
| --- | --- | --- |
| first execution (claim + dispatch + durable terminal commit) | **91.98 ms** | 133.57 ms |
| replay (claim conflict + stored read, **no dispatch**) | **1.10 ms** | 1.97 ms |
| server-measured capability duration alone | 35 ms | — |

**Replay is ~83× faster than a first execution**, which is the expected shape:
it skips the capability entirely and does one indexed read.

**The first-execution cost is not hidden.** Slice 9's direct path was ~3.5 ms
for this fixture; Slice 10 is ~92 ms. Isolating the store shows exactly where it
goes — two `synchronous=FULL` writes on this disk cost ~61 ms (claim) + ~44 ms
(commit), i.e. the fsyncs dominate a 35 ms hash completely. That is the honest
price of a record that survives power loss, and it is why `NORMAL` (~0.05 ms for
both writes, still crash-safe, not power-safe) is exposed as a documented
operator choice rather than silently chosen for a better benchmark number.

For the workload this boundary actually serves — durable BackgroundJobs whose
retry horizon is seconds to minutes — ~90 ms per first execution is not the
bottleneck. If it ever becomes one, `NORMAL` is a one-variable change with a
clearly stated tradeoff.

---

## 14. Execution idempotency (Phase D Slice 10)

Slice 9 left one correctness gap open: an at-least-once transport plus a future
effectful capability could double-execute. `hash.files` was safe only because it
is pure. Slice 10 closes that gap **before** any effectful capability ships.

The rule the runtime must be able to answer, before any capability runs:

> "Have I already executed this exact operation?"
> And if the answer is uncertain: **do not execute it again blindly.**

### 14.1 The claim flow

```text
              ExecutionRequest
              executionId = X
                     │
                     ▼
          Execution Record Store          <- durable, atomic INSERT-if-absent
                     │
     ┌───────────────┼────────────────────────────┐
     │               │                            │
  absent      same fingerprint            different fingerprint
     │               │                            │
     │       ┌───────┴────────┐                   ▼
     │   terminal?        STARTED?          EXECUTION_ID_CONFLICT
     │       │                │             (no dispatch, old result
     ▼       ▼                │              NEVER reused)
   claim   replay        owner alive?
     │    (stored          │       │
     │     result)      yes│       │no
     │       │             ▼       ▼
     │       │      IN_PROGRESS   capability class?
     │       │      (no dispatch)  │        │
     │       │                 PURE│        │NON_IDEMPOTENT
     ▼       │                     ▼        ▼
 capability  │                 re-run   UNKNOWN_OUTCOME
     │       │                          (no dispatch)
     ▼       │
  effect / result
     │       │
     ▼       │
 persist terminal record   <- committed BEFORE the response is sent
     │       │
     └───┬───┘
         ▼
      response  (carries a typed disposition)
```

The **order is the design**: the durable claim happens before the concurrency
semaphore and before dispatch. A duplicate therefore never reaches the point
where it could produce a second effect, no matter how many callers arrive at
once or how long they queue for capacity.

The semaphore is explicitly **not** what prevents duplicate execution. It can
only serialize; it cannot tell two identical requests apart, and it forgets
everything on restart. The atomic store claim is what does the work.

### 14.2 Crash recovery, by capability class

```text
                   record = STARTED
                          │
                   process crash
                          │
                       restart
                          │
                          ▼
                 capability class?
                          │
              ┌───────────┴────────────┐
              ▼                        ▼
            PURE                 NON_IDEMPOTENT
              │                        │
        safe to re-run          EXECUTION_OUTCOME_UNKNOWN
              │                        │
      run, then commit          record stays STARTED;
        terminal record         reconciliation is a human
                                or domain-specific decision
```

An `IDEMPOTENT` class exists in the type but **nothing in this build claims it**.
A capability earns that label only when it carries a real provider-side
idempotency key or an effect ledger the runtime owns — never casually.

### 14.3 The execution record

`runtime-rs/src/store.rs` (Rust) and `src/lib/os/runtime/execution-record.ts`
(TypeScript) define the same record, and are meant to be read side by side.

| Field | Purpose |
| --- | --- |
| `executionId` | PRIMARY KEY — what the claim races on |
| `capability` | which capability ran |
| `requestFingerprint` | proves "same request" without storing the request |
| `state` | `STARTED` / `SUCCEEDED` / `FAILED` / `CANCELLED` / `TIMED_OUT` |
| result (output / error code / error message / durationMs) | enough to replay without re-running |
| `startedAt` / `completedAt` | reconciliation window for an unknown outcome |
| `runtimeInstanceId` | whose process claimed it — how an orphan is recognized |
| `protocolVersion` | a record from another contract version is never replayed |
| `idempotencyClass` | frozen at claim time; governs crash recovery |

Note what is **absent**: the request payload, any environment, any credential.
Only the fingerprint is kept (§39/§40 of the slice), so the table can prove
sameness without becoming an archive of what the requests contained.

### 14.4 Request fingerprint

```text
sha256(
  len-prefixed protocolVersion  (u32, big-endian)
  len-prefixed capability
  len-prefixed workspaceId
  len-prefixed canonical-JSON payload
)
```

Object keys are sorted; array order is preserved (element order is part of a
payload's meaning). Fields are length-prefixed so no two distinct inputs can
collide by shifting a delimiter across a boundary.

**Deliberately excluded: `timeoutMs` and all tracing metadata.** `timeoutMs` is
a caller-side deadline, not a parameter of the effect — a transport retry of the
same attempt legitimately carries a shorter remaining budget, and treating that
as a different request would turn *every* retry into an `EXECUTION_ID_CONFLICT`,
defeating the entire mechanism. `agentRunId`/`toolExecutionId`/`backgroundJobId`
are correlation only and change nothing about what happens.

The Rust and TypeScript implementations frame identical bytes, so they produce
identical digests. Only semantic equivalence was required; byte equality is a
free, testable bonus.

### 14.5 Dispositions

Every response carries a typed disposition rather than an overloaded error
string:

| Disposition | Meaning | Dispatched? |
| --- | --- | --- |
| `NEW` | the capability actually ran during this request | yes |
| `REPLAYED` | a terminal record existed; its stored result was returned | no |
| `IN_PROGRESS` | another caller currently owns this id | no |
| `UNKNOWN_OUTCOME` | interrupted before its outcome was recorded, class forbids re-running | no |
| `REFUSED` | id conflict, store outage, corrupt record | no |

`CANCELLED`, `FAILED` and `TIMED_OUT` replay exactly as faithfully as
`SUCCEEDED`. A known terminal failure is an answer, not an invitation to try
again — a caller that wants a genuine retry must mint a **new** executionId.

The concurrent-duplicate case returns a typed `IN_PROGRESS` rather than
wait/join. Joining would hold the RPC open for the full remaining duration of
work whose deadline belongs to a different caller, and would need a second
in-process registry of pending futures that a restart makes a lie anyway. A
typed answer keeps the durable record the single source of truth, and the caller
already owns retry policy.

### 14.6 Job attempt vs transport retry

These are different things and the distinction is preserved exactly:

```text
same job attempt, response lost      -> SAME executionId  -> REPLAYED
                                        (job:abc:1 re-sent)

real terminal failure drives a retry -> NEW executionId    -> NEW execution
                                        (job:abc:1 -> job:abc:2)
```

`JobWorker` still owns claim, lease, renewal, retry and dead-lettering
completely — Slice 10 changed none of it.

**The limitation Slice 10 flagged here is now CLOSED by Slice 11.** At the time
this section was written the control plane did not distinguish a *transport*
failure from a *terminal execution* failure when deciding whether to increment
`attempt`: a lost response surfaced as `PROVIDER_UNAVAILABLE`, which is
retryable, so `JobWorker` incremented the attempt and the next try used
`job:abc:2` — a genuinely new executionId, harmless only because `hash.files`
is `PURE`. See **§16** for how that is now separated, and for the transport
outcome classification, the bounded same-id reconciliation loop, and the
`EXECUTION_OUTCOME_UNKNOWN` hard stop that replace it.

### 14.7 Failure classification

| Code | Job category | Retryable | Why |
| --- | --- | --- | --- |
| `EXECUTION_IN_PROGRESS` | `TRANSIENT` | yes | someone else owns it now; ask again |
| `EXECUTION_STORE_UNAVAILABLE` | `PROVIDER_UNAVAILABLE` | yes | runtime degraded, request is fine |
| `EXECUTION_ID_CONFLICT` | `INVALID_INPUT` | no | caller bug; needs a new id |
| `EXECUTION_OUTCOME_UNKNOWN` | `INVALID_INPUT` | **no** | retrying risks the duplicate effect |
| `EXECUTION_RECORD_CORRUPT` | `INVALID_INPUT` | **no** | the runtime cannot say what happened |

The last two are deliberately non-retryable. Both mean "this runtime cannot tell
you whether the effect happened", and retrying is precisely the wrong move.

### 14.8 Store failures — fail closed

An unreachable or unwritable store yields `EXECUTION_STORE_UNAVAILABLE` and
**no dispatch**, including for `PURE` capabilities. Bypassing protection for
"safe" work would make the protection conditional, and a capability reclassified
later would silently inherit an unprotected path nobody re-examined.

A record that cannot be decoded yields `EXECUTION_RECORD_CORRUPT` and no
automatic re-run. Corruption and outage are distinguished, not conflated: a
corrupt row is not a transient condition worth retrying.

`Health` reports `execution_store_ready` from a **real write probe** (a
savepoint that is rolled back), not a constant, and `ready` follows it — a
runtime that cannot deduplicate cannot safely accept work.

### 14.9 Durability

Records live in SQLite (`rusqlite` on the Rust side, the Node 24 built-in
`node:sqlite` on the TypeScript side) in WAL mode.

PGLite was considered and rejected for this specific job: `src/lib/db.ts`
constructs it with **no `dataDir`**, which is an in-memory database. That is
correct for preview app data, rebuilt from `migrations/` every boot, but a store
whose entire purpose is surviving a process restart cannot be built on storage a
restart erases. It would have *looked* durable in review and silently not been.

`synchronous` is configurable via `EXECUTION_RUNTIME_STORE_DURABILITY` and
defaults to `FULL`. The tradeoff is real and measured on this machine:

| Level | claim | commit | Survives process crash | Survives power loss |
| --- | --- | --- | --- | --- |
| `FULL` (default) | ~61 ms | ~44 ms | yes | yes |
| `NORMAL` | ~0.03 ms | ~0.02 ms | yes | **no** |

A ~2000x difference, and it dominates a 35 ms `hash.files` execution entirely.
It is exposed as an explicit operator choice rather than hidden, and an
unrecognized value means `FULL` so a typo can never quietly weaken durability.

Two rules apply on the Rust side whatever the level. Records of `PURE`
capabilities are not flushed one by one, because losing one only means running a
read again. And a background thread moves the log into the database file, so a
commit does not pay for it. Past 256 MiB of log, writers wait for that thread. This
is not a hard cap: a first index of 70,000 files let the log reach 1 GB for a while.

### 14.10 Retention (built for `PURE` records only)

The Rust store deletes finished `PURE` records older than 24 hours when it
opens and every hour after that, and overwrites them on disk, because a query's
result quotes source code. Nothing else is swept; the rest of this section is still the plan.

Execution records cannot grow forever. This slice deliberately does **not** ship
a cleanup scheduler; the policy is stated here so the next slice implements a
decision rather than inventing one:

- **Terminal records** (`SUCCEEDED`/`FAILED`/`CANCELLED`/`TIMED_OUT`) protect
  against duplicate execution only for as long as a retry could plausibly
  arrive. A retention window of **30 days** comfortably exceeds any job's retry
  horizon while bounding growth. Configurable, not hard-coded, when built.
- **`STARTED` records whose owner is gone** must **never** be swept on a timer.
  For a `NON_IDEMPOTENT` capability that row *is* the unknown-outcome signal;
  deleting it would silently convert "we don't know" into "never happened" and
  re-enable the duplicate effect. They are resolved by reconciliation, or
  cleared explicitly by an operator who has checked the effect.
- Cleanup must be a bounded, resumable sweep (the same shape as the existing
  `agent.health.sweep`), never an unbounded `DELETE`.

At current volumes a record is a few hundred bytes; this is not urgent, and
saying so is more honest than shipping a sweeper nothing needs yet.

### 14.11 Single-host scope

SQLite makes the claim atomic **on one host**. Two workers sharing one database
file over a POSIX filesystem are also correct, because the atomicity lives in the
`PRIMARY KEY` + `ON CONFLICT DO NOTHING` statement rather than in any in-process
lock. Two workers on **different hosts** are not covered — that needs a shared
transactional store, which the `ExecutionStore` trait exists to accommodate as a
new implementation rather than a rewrite.

### 14.12 A real bug this slice found

Before Slice 10, tonic dropped the handler future whenever a client
disconnected. With a durable claim in place that became a genuine hole: a
dropped connection abandoned an already-claimed execution mid-flight, leaving a
record permanently `STARTED` under the **live** instance id — neither replayable
nor recognizable as a crash orphan, so every later retry of that id would be
refused forever.

The fix (`service.rs`): the execution runs on its own `tokio::spawn`ed task,
detached from the RPC future. Once a request is accepted it runs to a terminal
record regardless of whether anyone is still listening. Cancelling an execution
is now only ever a deliberate `Cancel` RPC, never an accident of the transport.
This is exactly what makes the lost-response retry path work.

---

## 16. Execution attempt semantics (Phase D Slice 11)

Slice 10 made the *runtime* safe against duplicate delivery. Slice 11 makes the
*control plane* stop manufacturing duplicates in the first place, by separating
two events that had been conflated:

> **"Did the operation fail?"** is not the same question as
> **"Did I fail to hear the answer?"**

A network failure must never, by itself, grant permission to perform the same
real-world side effect again.

### 16.1 The five concepts, kept apart

| Concept | Owner | What it is | Identity |
| --- | --- | --- | --- |
| `BackgroundJob` | `JobWorker` / `JobQueue` | the durable unit of work | `job.id` |
| **`JobAttempt`** | `JobWorker` | ONE *authorized* pass at that work | `job.attempt` |
| `ExecutionRequest` | the handler | the message describing that pass | `executionId` |
| **`TransportAttempt`** | the adapter | ONE *network try* at delivering it | none — counted, not named |
| `ExecutionRecord` | Rust / the local store | the durable record of the outcome | `executionId` |

```text
BackgroundJob J
    │
    ├── JobAttempt #1 ──── executionId = job:J:1
    │        ├── TransportAttempt 1
    │        ├── TransportAttempt 2      ← all three share ONE executionId
    │        └── TransportAttempt 3
    │
    └── JobAttempt #2 ──── executionId = job:J:2   ← a NEW id, only because
                                                     the JOB policy decided
```

`BackgroundJob.attempt` needed no schema change to serve as the logical
attempt: `store.ts`'s `claimNextJob` is already the single place it moves, and
it moves exactly once per claim. **No migration was added.**

### 16.2 Execution identity

`deriveExecutionId({ jobId, logicalAttempt })` in
`src/lib/os/runtime/execution-attempt.ts` is the one authoritative derivation.

Note what is **not** an input: `workerId`, the process id, the hostname, or any
random value. Identity belongs to the *logical attempt*, not to whoever is
carrying it. That is what makes the reclaim case correct — if Worker A's lease
expires and Worker B takes over the same logical attempt, B derives the same id
and therefore replays rather than re-executing.

A `crypto.randomUUID()` per transport try would destroy Slice 10's dedup
outright: every retry would look like a brand-new operation and, for an
effectful capability, would *be* one.

### 16.3 Transport outcome classification

`classifyTransportOutcome()` maps one adapter result into one of seven classes.
These are **not** new error codes — they are a classification *over* the
existing `ExecutionErrorCode` taxonomy, answering the one question the codes
alone cannot: *may this be re-sent, and does it consume a JobAttempt?*

| Class | Re-send same id? | Ends the JobAttempt? |
| --- | --- | --- |
| `SUCCESS_RESPONSE` | — | no |
| `TERMINAL_EXECUTION_FAILURE` | **no** | yes → existing job retry policy decides |
| `TRANSPORT_UNAVAILABLE` | **yes** | only once the budget is exhausted |
| `TRANSPORT_TIMEOUT` | **yes** | only once the budget is exhausted |
| `PROTOCOL_ERROR` | no | yes, terminally |
| `EXECUTION_ID_CONFLICT` | no | yes, terminally (a caller bug) |
| `EXECUTION_OUTCOME_UNKNOWN` | **no** | yes, terminally — see §16.6 |

**The `TIMED_OUT` split (the subtlest rule here).** The same error code means
two opposite things depending on whether the runtime actually answered:

```text
disposition NEW/REPLAYED + TIMED_OUT  →  the runtime enforced its own deadline
                                          and terminated the work.
                                          A real, durable, terminal answer.

no disposition          + TIMED_OUT  →  the CALLER's gRPC deadline blew with no
                                          response. The work may still be
                                          running. NOT an answer.
```

An *execution* timeout consumes a JobAttempt. A *transport* timeout does not.

> A correction found by running this against a genuinely dead worker: the
> adapter's `verify()` fails its Health probe before Execute is ever sent and
> truthfully reports `disposition: REFUSED` — because nothing ran. But
> `REFUSED` is ambiguous about *why*. Classifying on disposition alone read an
> unreachable worker as a terminal answer and skipped the retry entirely. The
> classifier therefore keys on the error **code** first, and consults the
> disposition only where the code genuinely needs it.

### 16.4 Bounded same-id reconciliation

`ReconcilingExecutionRuntime` (`execution-transport.ts`) wraps *any*
`ExecutionRuntimePort` — it is a port itself, so callers cannot tell it is
there, which is what keeps local/gRPC parity honest rather than adapter-specific.

It re-sends the **identical** `ExecutionRequest` — same executionId, same
payload, so the same fingerprint — and never anything else.

**Why re-send rather than a new `getExecution()` verb.** The slice spec offers
both. Re-send was chosen, for reasons that are properties of the code as it
stands:

1. Slice 10 already implements exactly this. A duplicate `execute()` against a
   terminal record returns `disposition: REPLAYED` with the original output,
   error and measured duration. `getExecution()` would be a second path to the
   same answer, to be kept in agreement forever.
2. Re-send is strictly more capable. If the reconnect happens *before* the
   runtime ever claimed the id, re-send executes the work; `getExecution()`
   would answer "no record" and the caller would fall back to `execute()`
   anyway.
3. It would need a protocol version bump and a new Rust RPC for no
   incompatible contract change.

The property that makes re-send safe is Rust-side and was built in Slice 10:
`service.rs` detaches execution onto its own tokio task, so a dropped client
connection can never abandon a claimed execution in a permanently `STARTED`
state. Without that, re-send would wedge.

Configuration (conservative defaults; an unparseable value falls back rather
than widening the budget):

```text
RUST_EXECUTION_TRANSPORT_MAX_ATTEMPTS   default 3   (bounded, max 10)
RUST_EXECUTION_TRANSPORT_BASE_DELAY_MS  default 200
RUST_EXECUTION_TRANSPORT_MAX_DELAY_MS   default 2000
RUST_EXECUTION_TRANSPORT_JITTER_RATIO   default 0.2
```

Three tries with sub-second backoff covers a worker restart or a dropped
connection. It deliberately does *not* cover a sustained outage — that is the
job retry policy's problem, at a minutes-scale backoff, not a socket loop's.

`EXECUTION_RUNTIME=local` uses `NO_TRANSPORT_RETRY_POLICY` (exactly one
attempt): an in-process call has no transport to lose, and retrying it would be
theatre. The *contract* is identical either way — a handler gets a transport
trace from both — so business semantics never depend on runtime selection.

### 16.5 Required dataflows

**Lost response → recovered on the same logical attempt:**

```text
BackgroundJob J
     │
     ▼
JobAttempt 1 ── executionId = job:J:1
     │
     ▼
TransportAttempt 1
     │
     ├── response received ──────────────► done
     │
     └── response LOST
              │
              ▼
       TransportAttempt 2   ── SAME executionId job:J:1
              │
              ▼
        Rust execution store
              │
              ▼
        terminal record found → REPLAY SUCCEEDED
              │
              ▼
        JobAttempt 1 succeeds     ← attempt NOT incremented
        actual side effects = 1
```

**Known terminal failure → a genuinely new logical attempt:**

```text
JobAttempt 1 ── executionId = job:J:1
     │
     ▼
known retryable FAILED   (the runtime ANSWERED)
     │
     ▼
existing job retry policy (job-retry.ts, untouched)
     │
     ▼
JobAttempt 2 ── executionId = job:J:2      ← X != Y
```

**Unknown outcome → no new attempt, ever:**

```text
JobAttempt 1 ── executionId = job:J:1
     │
     ▼
EXECUTION_OUTCOME_UNKNOWN
     │
     ▼
DEAD_LETTER  (lastErrorCode = EXECUTION_OUTCOME_UNKNOWN)
     │
     X
NO automatic job:J:2
```

### 16.6 The `EXECUTION_OUTCOME_UNKNOWN` hard stop

This is the most important invariant in the slice.

When the runtime cannot say whether the effect happened, the job is routed to
`DEAD_LETTER` — the **existing** terminal attention state. No new state was
invented: `BACKGROUND_JOB_STATES` already has exactly one state meaning
"stopped, needs a human", and a `NEEDS_RECONCILIATION` state would have needed
a migration, a state-machine edge and UI to express what `DEAD_LETTER` already
expresses. The distinguishing information — `lastErrorCode =
EXECUTION_OUTCOME_UNKNOWN` — is already persisted on the job row, so an
operator can find these precisely.

What must **not** happen is the job returning to `QUEUED`: the next claim would
increment `attempt`, mint a new executionId, and perform the side effect a
second time while the first one's status is still unknown.

This is enforced by *policy*, not by attempt exhaustion — the tests assert the
job dead-letters with attempts still remaining.

### 16.7 Capability class drives exhausted-transport handling

When the transport budget runs out with no answer, what happens next is decided
by the capability's **class** (Slice 10's `safeToRerunAfterUnknownOutcome`,
reused rather than re-derived), never by the capability id:

| Class | Exhausted transport → |
| --- | --- |
| `PURE` | retryable; the job policy's own backoff takes over and a new attempt is allowed |
| `IDEMPOTENT` | **hard stop** |
| `NON_IDEMPOTENT` | **hard stop** |

For an effectful capability, an exhausted budget is indistinguishable from
`EXECUTION_OUTCOME_UNKNOWN` — the runtime may have executed and persisted a
record nobody read — so it gets the same treatment.

### 16.8 Job lease safety

Unchanged, and deliberately so. `JobWorker` still owns claim, lease, renewal,
retry and dead-lettering; Slice 11 modified none of it. The existing
`leaseToken` check is what rejects a stale worker:

```text
Worker A owns job, sends job:J:1
        ↓
network uncertainty
        ↓
Worker A's lease expires
        ↓
Worker B claims (leaseToken bumped)
        ↓
Worker A finally gets its answer and calls completeJob(...oldToken)
        ↓
REJECTED — no stale mutation
```

`JobWorker` already renews leases on an interval and already flips its
cooperative cancel flag when a renewal fails, so no new heartbeat subsystem was
needed. The handler binds that same predicate into the reconciliation loop
(`withCancellation`), so a lost lease or an explicit cancel stops the retry
cycle and issues a real `ExecutionRuntimePort.cancel` rather than letting a
stale loop resurrect abandoned work.

### 16.9 Audit

Abnormal and recovery paths only — a clean first-try success emits nothing:

```text
execution.transport.retry
execution.transport.recovered
execution.transport.exhausted
execution.outcome.unknown
```

Each carries `executionId`, `jobId`, `logicalAttempt`, `transportAttempt` and a
typed `reason`. There is no field for a payload, an error body, an environment
or a credential — a structural guarantee, not a redaction pass.

### 16.10 Measured

Against the real Rust release binary over a real socket, with a real on-disk
record store:

| Scenario | Latency | Transport attempts | Logical attempts | Rust dispatches | Side effects |
| --- | --- | --- | --- | --- | --- |
| normal first-try | 84 ms median (78–143) | 1 | 1 | 1 | — |
| lost response + same-id recovery | 901 ms | 2 | **1** | **1** | **1** |
| unavailable → restart → recovery | 1137 ms | 4 | **1** | **1** | — |

The important number is not the latency. It is that the logical attempt count
and the actual-effect count both stay at 1.

---

## 14A. Capability registry diagrams (Slice 12)

### What exists today

Every box below is implemented, tested against the real release binary, and
PURE — no capability in this build has any external side effect.

```text
                    Rust Execution Runtime
                              │
                    CapabilityRegistry
                    (compile-time, read-only)
                              │
              ┌───────────────┼───────────────┐
              │               │               │
              ▼               ▼               ▼
      hash.files@1    repository.scan@1   test seams
         PURE               PURE          (structurally
              │               │           unreachable from
              └───────┬───────┘            CompanyOS)
                      │
                      ▼
            Workspace FS (read-only)
      two-stage containment: lexical + canonical
```

### Future branches — NOT IMPLEMENTED

The registry is designed so each of these could fit the same `Capability`
trait. **None of them exists.** They are drawn to show the shape the
abstraction anticipates, not work that has been done or started.

```text
                    CapabilityRegistry
                              │
        ┌─────────────────────┼─────────────────────┐
        │                     │                     │
        ▼                     ▼                     ▼
  Workspace FS        Supervised process       Adapters
  ┌──────────┐         ┌──────────────┐    ┌──────────────┐
  │hash.files│         │ process.exec │    │  git.diff    │
  │repo.scan │         │              │    │  mcp.call    │
  └──────────┘         └──────────────┘    └──────────────┘
    IMPLEMENTED          IMPLEMENTED        ✗ NOT IMPLEMENTED
    (Slices 9/12)        (Slice 13, §18)     needs: credential
                         supervised and      isolation, network
                         policy-constrained, egress policy, a
                         NOT a hostile-code  real effect ledger,
                         sandbox — §18.12    NON_IDEMPOTENT
                                             classification
```

Adding any of the remaining branches is a deliberate, reviewed change — not
something that "slides in" because the registry made it easy. A test asserts
that the production effectful surface is exactly `process.exec`.

### Domain agnosticism

Nothing in this substrate knows what kind of company uses it. There is no
software-company, accounting-company or any other domain concept in
`runtime-rs/` — no company pack, no vertical, no industry. A capability sees a
workspace root, a deadline and a cancellation token. Domain meaning lives
entirely in the TypeScript control plane, and must stay there.

---

## 18. `process.exec` — supervised process execution (Phase D Slice 13)

`process.exec` is the **first production capability with real side effects**.
Everything before it — `hash.files`, `repository.scan` — read a workspace and
computed. This one starts an operating-system process that can write files,
mutate caches, reach the network and spawn children of its own. The design
below exists because that difference is not incremental.

Source: `runtime-rs/src/process/policy.rs` (decides whether a process may run),
`runtime-rs/src/process/supervisor.rs` (runs an approved one), and
`runtime-rs/src/capabilities/process_exec.rs` (the thin capability that joins
them). The split is deliberate: every refusal lives in one file, and the
supervisor has no authority to admit anything the policy declined.

### 18.1 The pipeline

```text
 ToolExecution / infrastructure caller  (TypeScript control plane)
        │  ExecutionRuntimePort.execute({ executionId, kind: "process.exec", … })
        ▼
 ReconcilingExecutionRuntime ── transport retry & reconciliation (Slice 11)
        │
        ▼
 GrpcRustExecutionAdapter ─────────── gRPC ───────────┐
                                                      ▼
                                        Rust worker: ExecutionEngine
                                        · durable claim (SQLite, Slice 10)
                                        · fingerprint check
                                        · concurrency permit
                                                      │
                                                      ▼
                                            CapabilityRegistry
                                                      │ "process.exec"
                                                      ▼
                                              ProcessExec capability
                                                      │ ProcessSpec (typed,
                                                      │ deny_unknown_fields)
                                                      ▼
    ┌───────────────────── ProcessPolicy ──────────────────────┐
    │  program alias  → startup-verified absolute path         │
    │                   (absolute paths REFUSED, never resolved)│
    │  workingDirectory → workspace.rs containment             │
    │                   (lexical fold + canonicalized symlink)  │
    │  environment    → env_clear() base + explicit allowlist   │
    │                   (unknown name = typed REFUSAL)          │
    │  bounds         → argv count/size, env size, limits, time │
    └──────────────────────────┬───────────────────────────────┘
                               │ ApprovedProcess
                               │ (no other constructor exists)
                               ▼
    ┌──────────────────── ProcessSupervisor ───────────────────┐
    │  spawn: setsid() → own process GROUP; PR_SET_PDEATHSIG    │
    │  stdin: /dev/null   stdout/stderr: separate pipes         │
    │  drain: TWO concurrent tasks, never stop reading early    │
    │         → bounded retention, unbounded discard            │
    │  wait:  select { child exits | Cancel | deadline }        │
    │  stop:  killpg(SIGTERM) → grace → killpg(SIGKILL) → reap  │
    └──────────────────────────┬───────────────────────────────┘
                               ▼
                         ProcessOutcome
              exit_code · signal · stdout/stderr (+truncated,
              +bytes actually written) · duration · termination
                               │
                               ▼
                  terminal ExecutionRecord committed
```

### 18.2 `ProcessSpec` — the request contract

```ts
interface ProcessExecPayload {
  program: string;              // a registered ALIAS, never a path
  args?: string[];              // structured argv, never a shell string
  workingDirectory?: string;    // workspace-RELATIVE; omitted = workspace root
  environment?: Record<string, string>;  // allowlisted names only
  timeoutMs?: number;           // MIN(this, execution deadline) applies
  stdoutLimitBytes?: number;
  stderrLimitBytes?: number;
  sandboxProfile?: string;      // READ_ONLY_ANALYSIS (default), TEST, SCRIPT or TERMINAL
  stdin?: string;               // at most 256 KiB; absent = closed
  services?: Service[];         // "postgres", "redis" or a program; TEST and TERMINAL only
  terminal?: { cols, rows };    // only for the program `shell`, see §5.10
}
```

`services` is set per check by whoever may govern the repository (console →
Repositories), never by an agent. The check then finds an empty PostgreSQL in
`DATABASE_URL` and the `PG…` variables. It starts inside the check's own sandbox and
ends with it (`capabilities/service.rs`). The worker needs
`EXECUTION_RUNTIME_POSTGRES`, the folder with `initdb`; without it such a check is
refused. Redis works the same way (`EXECUTION_RUNTIME_REDIS`, `REDIS_URL`). A service can also
be a program of the repository, `{name, program, args, port}`: it starts after the
databases, and the check waits until its port answers. It takes the time to make a new database, on top of the check.

**What is absent is part of the contract.** There is no `shell` flag, no raw
command string, no `cpuTimeMs`, no `memoryMb`, no `networkAllowed`. The
limits belong to the profile (sandbox-security.md §8.2), so a caller cannot ask for more. The Rust side parses with
`deny_unknown_fields`, so sending any of them is a hard `INVALID_INPUT`
refusal, not a silently ignored field. That is asserted by a real test against
the real binary for all three names.

### 18.3 Capability class: `NON_IDEMPOTENT`, permanently

A subprocess may write files, mutate a cache, push to a network service, or
spawn children that outlive it. The execution layer cannot inspect a program's
behaviour and cannot prove side-effect freedom for any real binary — not even
one that "only reads", since it could be a build tool whose cache write is
invisible from here. The class is `NON_IDEMPOTENT` and must never be softened
for a particular allowlisted program.

This is what makes `EXECUTION_OUTCOME_UNKNOWN` (§14.2, §16.6) load-bearing
rather than theoretical — see §18.10.

### 18.4 Executable policy

```rust
pub const PRODUCTION_EXECUTABLE_ALIASES: &[&str] = &["node", "npm", "cargo", "git"];
```

- A caller names an **alias**, never a path. An absolute path, a relative path,
  or anything containing `/` is **refused rather than resolved** — accepting one
  would mean the caller, not the worker, chooses what executes.
- Aliases are resolved against `PATH` **exactly once, at worker startup**, each
  one canonicalized and verified to be a real executable file. A later mutation
  of `PATH` cannot change which binary a subsequent request runs, because no
  subsequent request performs a lookup.
- A configured binary that is missing is a **startup failure**, never a silently
  skipped entry: a worker with a half-populated allowlist would refuse real work
  later with a confusing "not allowed" that actually meant "not installed".
- `sh`, `bash`, `zsh`, `dash`, `env`, `sudo`, `python`, `perl`, `ruby`, `xargs`
  are absent **by construction**, and a test asserts they never appear.
  `process.exec` takes structured argv precisely so a shell is never in the
  picture; allowlisting an interpreter would hand back every property that buys.
  An operator can add `python3` and `bash`, but only the `SCRIPT` profile runs
  them, where the workspace cannot be written (§5.9).
- `EXECUTION_RUNTIME_PROCESS_EXEC=off` builds a worker that does not register
  the capability at all; a request naming it is then refused as
  `UNSUPPORTED_CAPABILITY` rather than half-configured.

### 18.5 Working-directory policy

Omitted (or `""`/`"."`) means the **workspace root** — never the worker's own
current directory, which would put a subprocess inside this repository's
checkout. Anything else is workspace-relative and goes through
`crate::workspace::resolve_within`, the **single** path-containment
implementation already used by `hash.files` and `repository.scan`. There is no
second copy of that logic.

Two stages, both required:

1. **Lexical** — the path is folded and must not escape the root.
2. **Canonical** — the resolved path is `canonicalize()`d and re-checked against
   the root. This is what catches an in-workspace symlink aimed outside, which
   the lexical stage cannot see.

Traversal (`../`, `a/../../../etc`), absolute paths (`/etc`), a symlink pointing
outside, and a path that is not a directory are all `INVALID_PATH` /
`WORKING_DIRECTORY_INVALID` refusals, **before anything spawns**.

### 18.6 Environment isolation

The child's environment is built **from nothing**: `env_clear()` followed by
exactly the base map plus the caller's allowlisted entries. The worker's own
environment is never consulted — no `std::env::vars()`, no selective forwarding
of "safe" variables, no `Command` default inheritance.

Base environment, and why each entry exists:

| Name | Value | Why |
| --- | --- | --- |
| `PATH` | The directories of the startup-verified allowlist, and nothing else | A child that re-execs a tool by name finds the binary this worker vetted |
| `HOME` | A new private folder, deleted afterwards | Not the worker's real `$HOME`, which holds `~/.ssh`, `~/.aws`, `~/.npmrc`, `~/.cargo/credentials`. Not unset either: tools then fall back to `/` or `getpwuid`, reaching the real home anyway |
| `TMPDIR` | The same folder | Scratch files stay out of the work and of a shared `/tmp` |
| `LANG` | `C.UTF-8` | Deterministic output regardless of host locale |

**The canary proof.** The integration suite starts the real worker with real
secret-shaped values in its own environment — `XAI_API_KEY`, `DATABASE_URL`,
`AWS_SECRET_ACCESS_KEY`, `COMPANYOS_SECRET_CANARY` — then runs a real `node`
child that prints its complete `process.env`. The test asserts byte-for-byte
that no canary **value** and no canary **name** appears, and that the child's
environment is exactly `HOME`, `LANG`, `PATH`, `TMPDIR`. The same proof runs at
the Rust unit level against the fixture binary.

### 18.7 Environment allowlist

```rust
pub const ALLOWED_ENVIRONMENT_NAMES: &[&str] = &[
    "CI", "LANG", "LC_ALL", "NO_COLOR", "NODE_ENV",
    "RUST_BACKTRACE", "RUST_LOG", "TERM", "TZ",
];
```

An unknown name is **refused, not dropped**. A silent drop would let a caller
believe a variable took effect when it did not, and the resulting failure would
be attributed to the program instead of to policy.

`PATH` is deliberately **not** caller-settable — allowing it would defeat
startup executable resolution entirely. `LD_PRELOAD`, `LD_LIBRARY_PATH` and
`NODE_OPTIONS` are likewise absent: they are code injection by another name. A
test asserts all four stay off the list.

### 18.8 stdin, stdout, stderr

**stdin is `/dev/null`** unless the spec carries text for it. No PTY, no
interactive input. A program that reads stdin sees immediate EOF rather than blocking forever on a terminal that will
never arrive. This is a real V1 constraint, and it is why an interactive tool is
not usable through this capability.

**stdout and stderr are captured separately and never merged.** Each has its own
byte limit (default 1 MiB, maximum 8 MiB per stream).

**Output limits are a truncation, never a hang.** Both pipes are drained by two
independent concurrent tasks. A stream that has reached its limit **keeps
reading and discards the excess**. This is the whole point: the classic
subprocess deadlock is reading stdout to completion while the child blocks
writing a full stderr pipe, and a drain that stopped early would reproduce it
exactly. Proven with a real program writing 10 MiB to **both** streams
simultaneously with a 64 KiB retention limit.

The result reports both what was kept and what was really written:
`stdout` / `stderr` (bounded), `stdoutTruncated` / `stderrTruncated` (truthful,
set only when bytes were genuinely discarded), and `stdoutBytes` / `stderrBytes`
(what the child actually emitted), so "how noisy was this program" stays
answerable after truncation.

**A truncated stream keeps its beginning and its end**, with a marker between
them, because compilers and test runners print the verdict last.

**Output can be followed live.** `Watch(execution_id)` streams chunks while
`Execute` is still running. It is a view: it holds at most 1 MiB per execution,
reports how many bytes a slow reader missed, and its failure never affects the
execution. The complete result still comes from `Execute`. The control plane
redacts live chunks as it does stored output.

**UTF-8 is lossy, deterministically.** A program's output is bytes, not text. A
runtime that panicked — or refused an otherwise-successful execution — because a
compiler emitted a stray `0x80` would be worse than one that substitutes
U+FFFD. Verified against real invalid byte sequences; the worker stays healthy.

### 18.9 Process groups, cancellation, timeout, escalation

**Process groups, not processes.** A child may spawn its own children. Killing
only the direct child leaves grandchildren alive, holding pipes open and
continuing work nobody asked for. So the child is placed in its **own process
group** via `setsid(2)` in a `pre_exec` hook, and every termination targets the
**group** with `killpg(2)`, which reaches the child, its children and their
children in one call.

`PR_SET_PDEATHSIG(SIGKILL)` is also set, so a worker crash does not strand a
running subprocess. Honest limitation: `PDEATHSIG` fires on the death of the
thread that forked and is cleared across a grandchild's own `exec`, so it covers
the direct child reliably and grandchildren only insofar as they die with their
group. The explicit `killpg` path remains the primary mechanism; this is a
backstop.

**Escalation:** `killpg(SIGTERM)` → a real grace period (2 s in production) →
`killpg(SIGKILL)` → reap. `SIGKILL` cannot be caught, blocked or ignored. A
final group sweep runs after any non-clean termination, so nothing outlives the
call.

**Timeout** is `MIN(execution deadline, spec.timeoutMs)`. The engine remains the
single timeout authority — its hard `tokio::time::timeout` still cuts the
execution off regardless. The inner budget exists so the process *tree* is
terminated deterministically, with output collected and the result reported as
`TIMED_OUT`, instead of the future being abandoned with a subprocess still
running. Taking the minimum is what avoids a second competing authority.

**Cancellation** is identical in mechanism, triggered by a real `Cancel` RPC,
and reported as `CANCELLED`.

Both are proven against a real three-generation process tree: the parent, its
child and its grandchild are each signalled individually afterwards (via
`kill(pid, 0)` plus a `/proc/<pid>/stat` check to exclude zombies) and all three
must be genuinely dead. A separate test drives a fixture that genuinely installs
`SIG_IGN` for `SIGTERM` and asserts the escalation really reaches `SIGKILL`.

### 18.10 Result and error model

| Outcome | Reported as |
| --- | --- |
| Exit 0 | `SUCCEEDED`, with the structured output above |
| Nonzero exit | **`FAILED`** — `PROCESS_EXIT_NONZERO`, carrying the code and a bounded stderr excerpt, `retryable: false` |
| Killed by a signal this runtime did not send | `FAILED` — `PROCESS_SIGNALLED`, with the signal number |
| `Cancel` RPC | `CANCELLED` |
| Deadline elapsed | `TIMED_OUT` |
| Spawn never happened | `RESOURCE_BUSY` — `PROCESS_SPAWN_FAILED`, `retryable: true` |
| Policy refusal | `INVALID_INPUT` / `INVALID_PATH`, `retryable: false`, **nothing ran** |

**A nonzero exit is a failure, not a success carrying a code.** This is an
explicit choice: a caller who had to inspect `output.exitCode` to discover a
build failed would eventually forget to, and a failed command would be recorded
as a successful execution. Reporting it as `FAILED` makes the control plane's
existing failure handling apply automatically. The evidence is not lost — stderr
travels in the error message, and the durable record stores the same failure so
a replay returns it verbatim.

A spawn that never happened is kept distinct from a process that ran and failed:
nothing executed, so nothing could have had an effect.

Every refusal maps onto an **existing** `ErrorCode`; this slice adds no
competing failure taxonomy. The machine-readable tag
(`EXECUTABLE_NOT_ALLOWED`, `WORKING_DIRECTORY_INVALID`, `ENV_NOT_ALLOWED`,
`SPEC_BOUNDS`) rides in the message.

### 18.11 Unknown outcome — the invariant this slice makes real

```text
  Execute(process.exec, id=X)
        │
        ▼
  ExecutionRecord(X) = STARTED   ◄── durably committed BEFORE the spawn
        │
        ▼
  real process starts, has a REAL EFFECT (writes a file)
        │
        ▼
  ✗ Rust worker SIGKILLed  ── terminal record never commits
        │
        │   the effect happened. Nobody recorded whether it did.
        ▼
  worker restarts against the SAME on-disk SQLite store
        │
        ▼
  Execute(process.exec, id=X)   ── the control plane's retry
        │
        ▼
  engine resolves the capability CLASS *first*:
        process.exec = NON_IDEMPOTENT
        │
        ├── PURE?  → safe to replay the work
        └── NON_IDEMPOTENT? ─────────────────────┐
                                                 ▼
                             disposition = UNKNOWN_OUTCOME
                             error = EXECUTION_OUTCOME_UNKNOWN
                             **NO AUTOMATIC RE-RUN**
                                                 │
                                                 ▼
                          BackgroundJob route → DEAD_LETTER
                                    (human reconciliation)
```

The ordering is load-bearing: the class is resolved **before** deciding whether
an orphaned `STARTED` record may be replayed.

This is proven end to end, not asserted. The integration test runs a real
`node` process that appends its pid to a marker file and then sleeps; it waits
until the record is genuinely `STARTED` **and** the marker genuinely exists,
SIGKILLs the real worker, restarts it against the same store, resubmits the same
`executionId`, and asserts `EXECUTION_DISPOSITION_UNKNOWN_OUTCOME` with error
`EXECUTION_OUTCOME_UNKNOWN`. The decisive assertion is the marker file: it
**appends**, so a wrongly re-run execution would show two lines. It shows one.

### 18.12 Security limitations — read this

> **Updated by Slice 15.** The limitation this section previously described —
> *"supervised and policy-constrained, but not yet a full hostile-code
> sandbox"* — has been closed for the filesystem, the network, memory and
> process count. What follows is the current, accurate position. The full
> treatment, including the threat model and the evidence for every claim, is in
> **[`docs/sandbox-security.md`](./sandbox-security.md)**.

`process.exec` now runs every child inside an OS-enforced sandbox. Sandboxing is
**additive** to everything Slice 13 established: the same `setsid` process
group, the same SIGTERM→grace→SIGKILL escalation, the same concurrent bounded
pipe draining, the same single effective deadline. The sandbox is applied inside
the *same* `pre_exec` hook that already created the process group, so no wrapper
process was inserted and no existing guarantee was re-derived.

What this runtime now genuinely enforces:

| Enforced | Mechanism | Since |
|---|---|---|
| **which** program runs | startup-verified allowlist, no shell, no path | 13 |
| **where** it starts | workspace containment (`workspace.rs`) | 13 |
| **what environment** it sees | built from nothing, explicit allowlist | 13 |
| **how much output** it retains | real byte bounds, real truncation | 13 |
| **how long** it may live | real deadline, real process-group termination | 13 |
| **how many** run at once | the existing concurrency semaphore | 13 |
| **what it may read/write** | **Landlock LSM** — one writable root, short read-only list | **15** |
| **whether it may reach the network** | **network namespace**, own loopback only, no routes | **15** |
| **how much memory** it may use | **cgroup v2 `memory.max`** + `oom.group` | **15** |
| **how many processes** it may spawn | **cgroup v2 `pids.max`** | **15** |

A sandboxed process cannot read `~/.ssh`/`~/.aws`/`.npmrc`, cannot read the
execution store or the CompanyOS database, cannot write the main checkout even
knowing its absolute path, cannot see or touch another CodingWorkspace's
worktree, cannot open a TCP connection or resolve DNS, cannot exceed its memory
ceiling without being OOM-killed by the kernel, and cannot fork past its pid
ceiling. Each of those is proven by an adversarial test that really attempts the
attack — see the threat-model table in `sandbox-security.md`.

What is still **not** enforced, and therefore still not claimed:

- ✗ **no CPU quota.** `cpu.max` requires the `cpu` controller to be delegated,
  and systemd ships `Delegate=pids memory`. The wall-clock timeout remains the
  only bound on runtime. This is why **`cpuTimeMs` is still absent from the
  contract** rather than present-and-ignored.
- ✗ **no kernel quota for the sum of written files.** A single file is bounded by
  the kernel; the sum is measured every 100 ms and ends the program (`sandbox/disk.rs`).
- ✗ **no `seccomp` syscall filtering.** Deliberately deferred: a policy tight
  enough to matter breaks real `node`/`cargo` workloads, and a loose one blocks
  nothing worth blocking.
- ✗ **no PID namespace** — `/proc` entries of other same-uid processes remain
  visible, because Landlock cannot scope a rule to `/proc/self` alone.
- ✗ **no user/uid separation** — the child runs as the worker's own user. The
  user namespace it enters is **identity-mapped** (uid 1000 → uid 1000) and
  grants no privilege; it exists solely to make `CLONE_NEWNET` permissible
  unprivileged.

The discipline behind `memoryMb`/`cpuTimeMs`/`networkAllowed` is unchanged and
is now visible in both directions: memory and network **became** enforceable, so
they are enforced and reported; CPU did not, so no field for it exists.

The executable allowlist is still the first line of defence and is still
deliberately four entries long — but it is no longer the *entire* blast radius,
because a program on it is now confined by the kernel as well as chosen by
policy.

**Fail-closed, always.** If isolation cannot be established, the child never
executes and the caller receives a typed, non-retryable `SANDBOX_UNAVAILABLE`.
There is no branch anywhere that substitutes an unsandboxed run for a requested
sandbox — proven by a test that asserts, via a marker file the fixture *would*
have created, that nothing ran.

### 18.13 Reachability — where `process.exec` may be called from

`process.exec` is reachable through `ExecutionRuntimePort` for infrastructure
and tests **only**. It is deliberately **not** wired into any product-facing
`BackgroundJob` handler or `ToolExecution` path in this slice. Only
`workspace.hash` remains registered as a job. Nothing in the governance path —
Permission, Approval, ToolExecution — is bypassed or moved into Rust, because
nothing product-facing reaches this capability yet.

### 18.14 Local TypeScript parity — the decision

`LocalTsExecutionAdapter` **refuses** `process.exec` with a typed
`UNSUPPORTED_CAPABILITY` error, and does not advertise it in health.

This is the deliberate choice, not an omission. Reimplementing process-group
supervision, TERM→KILL escalation, concurrent pipe draining and environment
isolation a second time in TypeScript would mean two implementations of a
security-critical mechanism that must agree exactly — and the one that drifted
would be the one nobody tested. A single Rust implementation with an honest
typed refusal on the other side is strictly safer than two.

A refused `process.exec` on the local adapter writes **no** durable execution
record: nothing ran, so nothing is recorded. And because health does not
advertise the capability, a caller is never told this runtime handles it and
then refused — there is no silent fallback.

### 18.15 The test fixture, and why it is safe

`runtime-rs/src/bin/process_fixture.rs` is a **real, separately-compiled
binary** with modes that really sleep, really fork a child that really forks a
grandchild, really install `SIG_IGN` for `SIGTERM`, really write megabytes to
both pipes at once, and really emit invalid UTF-8. It is not `#[cfg(test)]`,
because the guarantees it proves are only meaningful against real, separately
spawned OS processes driven by the real supervisor, and a `#[cfg(test)]` helper
cannot be a separate executable.

Its unreachability from production is **structural**, in the same way as the
Slice 12 capability seams:

- `ProcessPolicy::production()` never registers it under any alias;
- `ExecutableRegistry::register` and `ProcessPolicy::with_registry` — the only
  ways to name it — are `#[cfg(test)]` and **do not exist in a shipped binary**;
- `process.exec` refuses any program name that is not a registered alias,
  absolute paths included.

A test over the real wire confirms it: asking the release worker for
`program: "fixture"` returns `EXECUTABLE_NOT_ALLOWED`.

### 18.16 Measured

All figures from a real release binary over real gRPC on a real socket
(`src/lib/os/runtime/grpc-process-exec.test.ts`):

| Measurement | Result |
| --- | --- |
| Short `node` command, full round trip over gRPC | min 100 ms · median 109 ms · max 118 ms (n=10) |
| 50 concurrent distinct executions | 3 704 ms wall, all succeeded, every concurrency permit returned |
| 50 duplicates of one `executionId` | exactly **one** real process spawned |
| 80 MiB across both pipes, 64 KiB retention | 217 ms; worker RSS 7.5 MB → 7.8 MB (**+0.3 MB**) |
| 10 MiB on both streams simultaneously | truncated to the limit, no deadlock, byte counters exact |

The memory figure is the one that matters: 80 MiB crossed the pipes and was
discarded, and the worker's real resident set — read from `/proc/<pid>/statm`
before and after — grew by 0.3 MB. The output bound genuinely caps memory rather
than buffering and trimming afterwards.

Latency is dominated by `node`'s own interpreter startup, not by supervision.
No claim is made that this is fast; the claim is that the bounds are real and
honoured.

---

## 15. Roadmap

Deliberately out of scope for this slice, in rough order:

1. ~~`repository.scan`~~ — **done in Slice 12**, see §5.6. `diff.compute` and
   other non-effectful capabilities remain cheap to add now that the registry
   is a real abstraction rather than a `match`.
2. ~~**Transport-vs-job retry separation**~~ — **done in Slice 11**, see §16.
3. **Streaming** (`ExecuteStream` → `ExecutionEvent`) — when a capability
   actually produces stdout/stderr/progress incrementally.
4. ~~`process.exec`~~ — **done in Slice 13**, see §18: working-directory
   containment, environment allowlist, stdout/stderr limits, process-group
   termination and a written security-limitations section. Arbitrary shell
   execution remains explicitly out of scope, permanently.
5. **A real hostile-code sandbox for `process.exec`** — filesystem namespace
   isolation, network egress policy, `seccomp`, and memory/CPU cgroups. Until
   this exists, §18.12 stands: the capability is supervised and
   policy-constrained, not sandboxed.
6. **Memory/CPU limits** — add the contract fields only alongside real
   `RLIMIT_*`/cgroup enforcement, as part of the item above.
7. ~~**Git worktree + patch runtime**~~ — **done in Slice 14**, see §19.
8. **Rust-owned claim loop** — possible eventually; explicitly not now. First
   prove TS-claims → Rust-performs → TS-completes, which these slices do.
9. Wiring the port into `tool-registry.ts` so real tool ids can be backed by it.
10. **Execution-record retention sweep** — the policy is defined in §14.10; the
    sweeper itself is deliberately unbuilt.


---

## §19. The Git worktree + patch family (Slice 14)

Five narrow, **typed** Git capabilities plus a reconciliation reader. This is
deliberately *not* generic shell access to git: no capability takes a command
string, and the subcommand set is a Rust enum that cannot express a push, a
commit, a merge, a reset or a remote change.

### 19.1 Isolation model — and what it is not

An agent never edits the main checkout. Each agent run gets its own worktree,
created **detached** at a pinned commit beneath a runtime-owned root. A caller
supplies a `worktreeId`, never a path; the runtime derives
`<worktree_root>/<id>` and re-verifies containment with the same two-stage
lexical + canonical machinery `workspace.rs` already used.

The detached model was chosen over a temporary branch per run: it needs no
branch namespace, cannot collide with a user's branch names, leaves nothing
behind if a removal is interrupted, and makes it structurally impossible for
this slice to publish a branch anywhere. Since the slice performs no commit, a
branch buys nothing.

**Be precise about what this isolation is.** It is *Git-level* isolation —
separate working directories against one object store. On its own it stops an
agent from editing the main checkout *through CompanyOS*; on its own it would
not stop hostile code that has already been executed.

> **Updated by Slice 15.** Git-level isolation is now backed by OS-level
> isolation. Every git invocation runs inside a real sandbox under the
> `READ_ONLY_ANALYSIS` profile: Landlock filesystem confinement, a network
> namespace with no routes, and cgroup memory/pid ceilings. The two layers are
> independent and both hold — see §19.10.

### 19.2 Git configuration security — measured, not assumed

A `git` invocation against a repository whose config an attacker influenced is
arbitrary code execution. Against a real fixture repository, before hardening,
all of these were **reproduced**:

| vector | observed |
| --- | --- |
| `diff.<name>.command` via `.gitattributes` | `git diff` executed the program |
| `diff.external` | same, for every diffed path |
| `core.hooksPath` | **`git worktree add` ran the repo's `post-checkout`** |
| `filter.<name>.clean` | executed during `git diff --numstat` |
| `include.path` | re-introduced `diff.pwnd.command` after `-c` overrides |

Four findings shaped the mitigation, each counter-intuitive enough that
guessing would have produced a broken defence:

1. **`-c diff.external=` is NOT sufficient.** It was measured to still execute
   the attacker's program. Only the `--no-ext-diff` *flag* disables external
   diff drivers.
2. **`--no-ext-diff` is diff-family AND post-subcommand.**
   `git --no-ext-diff diff` is a usage error on git 2.34; it must be
   `git diff --no-ext-diff`. Passing it to `git worktree` is an error at all.
3. **`--no-ext-diff` does not stop a `clean` filter.** An in-tree
   `.gitattributes` saying `* filter=pwn` still executed it. The driver name
   is attacker-chosen, so clearing `filter.<name>.clean` by name is not a
   general defence.
4. **`.git/info/attributes` overrides in-tree `.gitattributes`.** Writing
   `* -filter` there disables every filter driver generically *while leaving
   text diffs fully intact* — unlike `-diff` or `-text`, which make every file
   binary and destroy the patch.

The resulting invocation applies, on every command: `--no-pager`,
`core.hooksPath=/dev/null`, `core.fsmonitor=false`,
`core.attributesFile=/dev/null`, `credential.helper=`, `core.askPass=`,
`core.sshCommand=`, `core.editor=false`, `protocol.ext.allow=never`,
`uploadpack.packObjectsHook=`; plus `--no-ext-diff` after the subcommand for
the diff family, plus a `* -filter` write to `.git/info/attributes` before
each invocation (not only at creation — a `.gitattributes` can be edited by an
agent *after* its worktree exists, so a create-time-only write would expire).

This is verified by an adversarial test with a booby-trapped fixture, **plus a
control test proving the same fixture really does fire when invoked
unhardened** — without the control, a passing adversarial test could merely
mean the fixture was inert.

`include.path` is *not* cleared, because `-c` cannot un-include an already
included file. It is neutralised instead by the fact that everything an
include could set is overridden by the `-c` values and by `--no-ext-diff`,
which takes precedence over any config — verified against a fixture whose
`include.path` re-declared `diff.pwnd.command`.

### 19.3 One process runner, reused

Every git invocation goes through Slice 13's `ProcessSupervisor`: structured
argv, no `sh -c` anywhere, environment built from nothing, process-group
supervision, output bounds, and the same deadline handling. There is no second
process runner, and `runner.rs` is the only place in the binary that executes
`git`.

The single environment variable this runtime ever sets for a git child is
`GIT_INDEX_FILE`, always pointing at a scratch index the runtime created (see
§19.4). Every other git-honoured variable — `GIT_CONFIG_GLOBAL`, `GIT_DIR`,
`GIT_EXTERNAL_DIFF`, `GIT_SSH_COMMAND` and the rest — is absent because it was
never inherited in the first place.

### 19.4 Why `git.diff` is honestly PURE

A plain `git diff` **silently omits every untracked file**, so an agent that
created a new file would produce a patch that did not contain it. The obvious
fix, `git add -N`, mutates the index — which would make the capability
effectful and would corrupt a human's staged work.

CompanyOS V1 decides explicitly that it does **not** require or perform
agent-controlled staging. A patch is generated from working-tree state via a
**temporary index**: copy the real index to a scratch file, run `git add -A -N`
and `git diff HEAD` against the *copy* through `GIT_INDEX_FILE`, delete the
copy. Measured to give complete coverage — modifications, deletions, renames as
`R100`, untracked as `A`, binaries as `-`/`-` — while the real index's bytes
are unchanged, which a checksum test asserts rather than assumes.

Binary files are recorded as metadata with `binary: true` and **no** line
counts (git reports `-`, and a fabricated zero would be a lie about an
unmeasured value). Their bytes are not carried: `--binary` is not passed, so
git emits only a marker. That is a documented V1 limitation, not an oversight.

Submodules are explicitly unsupported in V1; a nested repository's contents are
not absorbed into the parent's patch, and a test asserts that rather than
claiming support the slice does not have.

### 19.5 Cleanup safety

Removal runs **four independent checks** before any deletion, because a single
fallible check protecting the main repository is not a safety property:

1. the id is well-formed (strict character class — no separator, no `..`, no
   leading `-`);
2. the derived path is lexically contained in the worktree root;
3. the **canonicalized** path is still contained (this is what catches a
   symlink aimed at the main repository);
4. the path is not the repository root, is not an ancestor of it, and carries a
   `.git` **FILE** rather than a `.git` **DIRECTORY** — a main checkout has a
   directory, which distinguishes the two without trusting any path arithmetic.

Removal is additionally **verified** afterwards rather than inferred from a
zero exit code. The control plane refuses cleanup while any execution is
running in the workspace, and **fails closed**: if the set of running
executions cannot be determined, cleanup is refused rather than assuming none.

### 19.6 Crash recovery

`git.worktree.create` and `git.worktree.remove` are `NON_IDEMPOTENT`, so an
orphaned `STARTED` record is never re-run — a blind re-run of
`git worktree add` against an uncertain outcome is exactly the duplicated
effect the taxonomy exists to prevent.

Recovery is by **observation**: `git.worktree.reconcile` asks Git what
worktrees actually exist and reports them against what the control plane
believes, yielding `orphanedWorktreeIds` (in Git, not in the DB — a crashed
create) and `missingWorktreeIds` (in the DB, not in Git). It is `PURE`, so it
is freely repeatable during recovery. It deliberately reports **only**
worktrees beneath the runtime-owned root: a developer's own worktree elsewhere
is none of this runtime's business and must never look like an orphan to clean
up.

What is automated: the *detection*. What is not: the *decision*. Reconcile
reports the discrepancy; whether to clean up, escalate or wait is a
control-plane decision, and for V1 an operator makes it.

### 19.7 Secret exclusion

Files matching a secret-shaped path policy (`.env*`, `.npmrc`, `.netrc`,
`id_rsa`, `*.pem`, `.ssh/`, `.aws/`, `credentials`, …) have their **content**
withheld from the patch — but are still **reported** in the file summary,
because a reviewer must know a `.env` was touched even though they must not
receive its contents. Verified with a real `.env` holding a canary value, over
the real wire.

Symlinks cannot smuggle host file contents into a patch: git records a symlink
by its target *path*, never by following it. Asserted with a real symlink to a
real out-of-worktree file containing a canary.

### 19.8 Bounds

`MAX_PATCH_FILES` (2 000) and `MAX_PATCH_BYTES` (4 MiB); exceeding either is a
typed `PATCH_TOO_LARGE` failure rather than a response carrying hundreds of
megabytes into a durable record, a gRPC message and an audit row.

### 19.9 Measured performance

On the development machine, against a real repository: `git.worktree.create`
median **10 ms**, `git.worktree.remove` median **8 ms** over 10 samples. The
parallel-isolation proof runs 16 worktrees against one repository. These are
real measurements from a real test run, not estimates.

### 19.10 Sandboxed git (Slice 15)

Every git invocation now runs inside a real OS sandbox under the
`READ_ONLY_ANALYSIS` profile. This is **defence in depth, not a replacement**
for the hardening in §19.2: the `-c` overrides, the neutralised
`.git/info/attributes`, `--no-ext-diff` and the disabled hook path still do the
work of stopping a hostile repository from executing code *through git*. The
sandbox bounds what such code could reach if one of those defences were ever
bypassed. Both layers hold simultaneously, and Slice 14's full adversarial
suite still passes unchanged under the sandbox.

One observable improvement came out of running them together. The adversarial
fixture plants an `include.path` pointing at a config file in the repository
root. Previously git read that file and the `-c` overrides neutralised its
contents; now a command running inside a *worktree* cannot read the
repository's working tree at all, so git cannot open the include and aborts.
Both outcomes are secure; the second is strictly stronger — the hostile file is
not merely overridden, it is unreachable.

**Git worktrees need more than one writable root**, and getting this right
required care:

- A worktree's `.git` is a **file** containing `gitdir: <repo>/.git/worktrees/<id>`.
  Commands run inside the worktree read and write that directory (HEAD, index,
  logs), which lies *outside* the worktree root.
- `git worktree add` writes both the new worktree **and**
  `<repo>/.git/worktrees/<id>` — siblings, not nested.
- `add --intent-to-add`, `diff` and `ls-files` write blobs into the shared
  object database; there is no worktree-local object store to redirect them to.

So the git runner adds narrowly-scoped grants rather than widening to a common
parent: the linked administrative directory (read-write), the main `.git`
(**read-only**), and `.git/objects` (read-write, only for the three commands
that genuinely write blobs). Object writes are content-addressed and therefore
*additive* — a sandbox can add a blob but cannot alter or delete one another
workspace depends on, while `refs/`, `config`, `HEAD` and `hooks/` stay
read-only. That is what stops a hostile worktree from moving a branch,
rewriting configuration, or planting a hook another workspace would later run.

Unlike `process.exec`, git gets no `HOME` or `TMPDIR`.

---

## §20. The sandbox layer (Slice 15)

The full treatment — host capability measurements, mechanism selection and the
alternatives rejected, both architecture diagrams, the threat model with
evidence for every claim, deployment requirements and the honest limitation
list — is in **[`docs/sandbox-security.md`](./sandbox-security.md)**.

In brief:

| Boundary | Mechanism | Enforced by |
|---|---|---|
| Filesystem | Landlock LSM (ABI 1–4) | kernel; inherited across `exec`; irreversible |
| Network | network namespace, own loopback only | kernel; no route for any protocol |
| Memory | cgroup v2 `memory.max` + `oom.group` | kernel OOM killer |
| Processes | cgroup v2 `pids.max` | kernel; `fork` refused before a task exists |

Two named profiles exist, both with real callers and real tests:
`READ_ONLY_ANALYSIS` (512 MiB / 64 tasks, the default and the tighter of the
two) and `TEST` (2 GiB / 512 tasks). Every profile denies the network —
`NetworkPolicy` has no `Allow` variant, because no caller needs one and an
untested permission path is a security surface for nothing. A caller names a
**profile**, never a set of limits; an unknown name is a typed refusal rather
than a fallback, so a typo cannot change a security posture.

`process.exec` stays at **version 1**. The sandbox changes how a process is
confined, not what it computes, so the same program and argv still answer the
same question and a replay of an old record remains valid. `sandboxProfile` is
a new *optional* payload field, so a request that omits it fingerprints
byte-identically to the same request made before this slice — asserted against
the literal digest recorded in Slice 13.

Capability detection is **probed, never assumed**: a real `landlock_create_ruleset`,
a real forked child that really unshares a network namespace and really fails to
connect, a real cgroup created with real limits written into it and then removed.
The startup log reports each mechanism separately rather than as a blanket
`sandboxed: true`, because partial isolation announced as complete is precisely
the misinformation this slice exists to remove.
