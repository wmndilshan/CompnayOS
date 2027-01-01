# Agentic Company OS — Architecture

Agentic Company OS is an AI-native software company control plane. Humans and agents are first-class actors. The platform organizes work as a company: departments, teams, roles, tasks, workflows, skills, approvals, and a browser development studio.

This V1 runs as a **single TanStack Start application** with a hexagonal core. Logical modules exist as packages of code, not as a fleet of microservices.

## System context

```mermaid
flowchart TB
  Users["Human founder / reviewers / operators"] --> UI["Web console"]
  UI -->|"RPC / polling"| CP["Control plane"]
  CP --> WF["Workflow engine"]
  CP --> RT["Agent runtime"]
  WF --> RT
  RT --> Tools["Tool registry + permission gateway"]
  Tools --> Exec["Execution adapters\n(Rust worker, MCP, A2A)"]
  CP --> DB["PostgreSQL"]
  RT --> DB
```

## Runtime mapping

The product architecture is independent of any one web framework. In this deployment:

| Product layer | V1 adapter |
|---|---|
| Web console | TanStack Start + React + AWS-inspired design system |
| Control plane | Application services over `createServerFn` |
| Workflow engine | In-process durable graph executor |
| Agent runtime | Model-driven loop on the durable `AgentRun` state machine; see [agent-runtime.md](agent-runtime.md) |
| Execution platform | Rust worker: git worktrees and OS sandbox |
| Data | PostgreSQL (Neon in production, PGLite in preview) |
| Auth | Better Auth sessions; organization memberships and roles are our own tables. See [security.md](security.md) |
| Realtime | TanStack Query polling for run state. SSE/WebSocket ports reserved. |
| Vectors | `VectorStorePort` with lexical search in V1 (no `pgvector` in preview) |

Next.js, Supabase, Inngest, LangGraph, and Docker remain **replaceable adapters**. Domain types do not import them.

## Hexagonal dependency rule

```
Domain  →  Application  →  Ports  ←  Infrastructure
                              ↑
                         Transport (RPC)
```

### Control-plane source map (`src/lib/os/`)

| Layer | Path | Responsibility |
|---|---|---|
| Domain | `domain/` | Pure types (`types.ts`, `runtime-types.ts`), catalogs (`skills`, `tools`, `qa`), state machines, hierarchy |
| Application | `application/` | Agent/tool/job/approval/health runtimes; `composition-root.ts` wires adapters |
| Ports | `ports/` | `ExecutionRuntimePort`, transport reconciler, tool registry contract |
| Infrastructure | `infrastructure/` | PGLite/`store.ts`, local + gRPC execution adapters, credentials, model providers |
| Transport | `transport/fns.ts` | `createServerFn` surface (routes use `@/lib/os/fns` shim) |

Execution muscle lives in `runtime-rs/` (Rust gRPC worker). It does not own governance.

Core logic must not import framework SDKs. Ports in V1:

- `AgentRepository`, `CompanyRepository`, `WorkflowRepository`
- `ModelProviderPort` (mock, OpenAI-compatible, Anthropic, Gemini) — streaming agent-run sessions
- `ChatModelPort` (`GrokChatModel`, `MockChatModel` in `infrastructure/model-provider.ts`) — one-shot chat completions for
  CR proposals, command cascades, workflow compilation, and live code/review coordination. Every call site
  that talks to a hosted model goes through this port; `model-provider.ts` is the only file allowed to call
  `api.x.ai` directly. Callers always check `available()` and hold a deterministic local fallback.
- `ExecutionRuntimePort` — local TS adapter or Rust gRPC worker (`runtime-rs`)
- `SandboxPort`
- `VectorStorePort`
- `ObjectStoragePort`
- `PermissionGateway`
- `LanguageServicePort`

## Three orchestration layers

Do not collapse these:

1. **React Flow** — visual workflow editing
2. **Workflow engine** — durable process execution, retries, approvals
3. **Agent runtime** — planning, tool selection, observation loop

```
React Flow canvas
    → WorkflowDefinition
    → Workflow engine
    → Agent node
    → Agent runtime graph
```

## Company model

```
Organization
 └── Company
      ├── Department → Team → (Human | Agent | External agent)
      ├── Projects → Repositories → Workspaces
      ├── Goals / Tasks
      ├── Workflows / Skills / Policies
      └── Budgets / Audit
```

## Agent run (vertical slice)

```
Task assigned
 → schedule agent
 → create AgentRun
 → resolve company, project, repo, skills, permissions
 → retrieve context
 → create worktree + sandbox
 → PLAN → READ → TOOL → PERMISSION → EXECUTE → OBSERVE
 → architecture proposal
 → human approval
 → isolated patch
 → tests + architecture validation
 → artifacts + audit
 → complete
```

Agents never stream partial source tokens into canonical files. Patches are isolated, validated, previewed, then applied atomically.

## Security

- No unrestricted host shell
- No ambient environment leakage into prompts
- MCP and A2A cannot bypass the permission gateway
- Production deploy, secret mutation, and destructive schema changes are CRITICAL and require approval
- Audit events never contain raw secrets
- Frontend visibility is not authorization

## V1 completeness vs later phases

Shipped and working: companies, projects, agents, tasks, workflows, mock runtime, architecture proposal, approval, Monaco diff, skills, messages, monitor, audit.

Reserved ports (interfaces exist, adapters are mock or deferred): live Docker sandbox, real git remotes, Yjs collaboration server, Inngest, LangGraph checkpointer, MCP network client, A2A vendor transport, OpenTelemetry exporter.
