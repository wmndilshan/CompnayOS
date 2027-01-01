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
cp .env.example .env   # see the comments in it
npm install
npm run dev            # control plane
```

The first person to create an organization needs the setup code: `COMPANYOS_SETUP_CODE`, or the one the server prints when it is not set.

Optional execution worker. On a desktop, first install its sandbox unit ([docs/sandbox-security.md §13b](docs/sandbox-security.md)); without it, tools that run programs are refused:

```bash
npm run runtime:rust:build
# Optional: type-aware references, renames and diagnostics for TypeScript/JavaScript
export EXECUTION_RUNTIME_TYPESCRIPT="$PWD/node_modules/typescript/lib"
# Optional: code search by meaning, on this machine (docs/rust-execution-runtime.md §5.8)
export EXECUTION_RUNTIME_EMBEDDINGS=/path/to/potion-code-16M-v2
# Optional: checks that need a PostgreSQL get one of their own (the folder with initdb)
export EXECUTION_RUNTIME_POSTGRES=/usr/lib/postgresql/16/bin
# Optional: the same for Redis, and installing packages from these registries
export EXECUTION_RUNTIME_REDIS=/usr/bin/redis-server
export EXECUTION_RUNTIME_REGISTRIES=npm,pypi,crates,go
npm run runtime:rust
```

To let agents work: add a provider key, register a repository (console → Repositories) with its test, lint and build commands, and give an agent an objective on its page. The worker must know the repository by the same name (`EXECUTION_RUNTIME_WORKSPACES`), and needs a workspace `companyos-worktrees`.

## Scripts

| Command | Purpose |
|---|---|
| `npm run dev` | Dev server |
| `npm run typecheck` | TypeScript check |
| `npm test` | All control-plane tests, including ones that start the Rust worker and run sandboxed processes (tests that exhaust memory or processes are off by default) |
| `node --experimental-strip-types scripts/verify-trust-boundary.ts` | Attacks a server of its own over HTTP |
| `node --experimental-strip-types scripts/verify-agent-lifecycle.ts` | Runs, recovery and missions with a scripted model |
| `node --experimental-strip-types scripts/verify-publishing.ts` | Pull requests and merges against a stand-in for GitHub |
| `node --experimental-strip-types scripts/verify-service.ts` | Checks with a temporary PostgreSQL |
| `node --experimental-strip-types scripts/verify-workbench.ts`, `verify-environment.ts` | Terminals, Studio, hand-back; a project with packages and services from start to finish |
| `node --experimental-strip-types scripts/verify-postgres.ts`, `verify-backup.ts` | Control plane on a real PostgreSQL; backup and restore |
| `node --experimental-strip-types scripts/verify-upgrade.ts <copy of an older version>` | Updates an old installation in place. Overwrites that copy |
| `node scripts/backup.mjs create\|check\|restore <folder>` | Backup and restore ([how](docs/agent-runtime.md#backup-and-restore)) |
| `node --experimental-strip-types scripts/eval-agents.ts` | Real models on real tasks (costs a little money) |
| `node --experimental-strip-types scripts/eval-reviews.ts` | Do reviewers find planted defects? (costs a little money) |
| `node --experimental-strip-types scripts/eval-holdout.ts` | Is the code that real commits changed found? |
| `npm run build` | Production build + migrate |
| `npm run runtime:rust` | Start Rust execution worker |
| `npm run runtime:rust:test` | Rust tests (includes isolation — use deliberately) |

## Documentation

| Doc | Topic |
|---|---|
| [docs/architecture.md](docs/architecture.md) | System map and hexagonal rules |
| [docs/dataflow.md](docs/dataflow.md) | Persistence vs streams |
| [docs/agent-runtime.md](docs/agent-runtime.md) | Autonomous runs, missions, run lifecycle |
| [docs/evaluation.md](docs/evaluation.md) | Measured results, missed targets, known gaps |
| [docs/runtime-dataflow.md](docs/runtime-dataflow.md) | Tool / permission / job flows |
| [docs/workflow-engine.md](docs/workflow-engine.md) | Workflow execution |
| [docs/rust-execution-runtime.md](docs/rust-execution-runtime.md) | TS ↔ Rust boundary |
| [docs/sandbox-security.md](docs/sandbox-security.md) | What isolation covers (and does not) |
| [docs/security.md](docs/security.md) | Authorization principles |
| [runtime-rs/README.md](runtime-rs/README.md) | Worker layout |

## Safety

`runtime-rs` applies real OS isolation (Landlock, user/network namespaces, cgroup memory/pids). Do not treat adversarial sandbox tests as a casual smoke check on a personal host. Read `docs/sandbox-security.md` before running the Rust isolation suite.
