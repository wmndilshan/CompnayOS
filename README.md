# CompanyOS

AI-native software company control plane. Humans and agents are first-class actors in one organization model — departments, teams, roles, skills, workflows, approvals, jobs, and a browser console — with a hard execution boundary for sandboxed work.

## Architecture

```text
src/lib/os/
  domain/            Pure types, catalogs, state machines
  application/       Use-cases + composition root
  ports/             Execution and tool contracts
  infrastructure/    Stores, local/gRPC adapters, model providers
  transport/         createServerFn RPC (@/lib/os/fns)

runtime-rs/          Rust execution worker
  sandbox/           Landlock, namespaces, cgroup limits
  process/           Supervised process execution
  capabilities/      hash.files, process.exec, git.*, …

migrations/          PostgreSQL schema
docs/                Architecture and security notes
```

```text
UI / routes  →  transport  →  application  →  ports  ←  infrastructure
                                                      ↓
                                               runtime-rs (gRPC)
```

Governance (permissions, authority, approvals, jobs) stays in TypeScript. The Rust worker runs only authorized capabilities.

## Stack

| Layer | Technology |
|---|---|
| Control plane | TanStack Start, React, TypeScript |
| Data | PostgreSQL (Neon / PGLite) |
| Execution | Rust gRPC worker (`runtime-rs`) |
| Console | `src/routes/_console` |

## Quick start

```bash
cp .env.example .env   # add keys only if you need live providers
npm install
npm run dev            # control plane
```

Optional execution worker:

```bash
npm run runtime:rust:build
npm run runtime:rust
```

## Scripts

| Command | Purpose |
|---|---|
| `npm run dev` | Dev server |
| `npm run typecheck` | TypeScript check |
| `npm test` | Control-plane unit tests |
| `npm run build` | Production build + migrate |
| `npm run runtime:rust` | Start Rust execution worker |
| `npm run runtime:rust:test` | Rust tests (includes isolation — use deliberately) |

## Documentation

| Doc | Topic |
|---|---|
| [docs/architecture.md](docs/architecture.md) | System map and hexagonal rules |
| [docs/dataflow.md](docs/dataflow.md) | Persistence vs streams |
| [docs/agent-runtime.md](docs/agent-runtime.md) | Agent run lifecycle |
| [docs/runtime-dataflow.md](docs/runtime-dataflow.md) | Tool / permission / job flows |
| [docs/workflow-engine.md](docs/workflow-engine.md) | Workflow execution |
| [docs/rust-execution-runtime.md](docs/rust-execution-runtime.md) | TS ↔ Rust boundary |
| [docs/sandbox-security.md](docs/sandbox-security.md) | What isolation covers (and does not) |
| [docs/security.md](docs/security.md) | Authorization principles |
| [runtime-rs/README.md](runtime-rs/README.md) | Worker layout |

## Safety

`runtime-rs` applies real OS isolation (Landlock, user/network namespaces, cgroup memory/pids). Do not treat adversarial sandbox tests as a casual smoke check on a personal host. Read `docs/sandbox-security.md` before running the Rust isolation suite.
