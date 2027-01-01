# CompanyOS execution runtime (Rust)

Replaceable execution engine beneath the TypeScript control plane. This binary owns **no** company logic — it runs one authorized capability per request under concurrency and deadline bounds.

## Layout

```text
src/
  capabilities/   Registered capabilities (hash.files, code.query, code.edit, process.exec, git.*, …)
  process/        Process-group supervision + policy (allowlist, env, timeouts)
  sandbox/        OS isolation (Landlock, namespaces, cgroup memory/pids)
  service.rs      gRPC surface
  store.rs        Durable execution-record SQLite
proto/            execution.proto
systemd/          User unit that hosts sandbox cgroups; install it once per host
```

Governance, permissions, approvals, and jobs stay in `src/lib/os/` (TypeScript).

## Local state

- `data/` is **runtime state** (execution-record SQLite), not source — gitignored.
- `data/code-index.sqlite3` is a disposable cache; deleting it only costs a re-index.
- `target/` is Cargo output — gitignored.

## Safety

Sandbox and process modules apply real kernel isolation. Do not treat adversarial tests as a casual smoke check on a personal host. See `docs/sandbox-security.md` and `AGENTS.project.md`.
