//! CompanyOS execution runtime — a replaceable execution engine beneath the
//! TypeScript control plane.
//!
//! This binary owns NO company logic. It does not know what an agent, a
//! workflow, an approval, a skill or a job is. It receives an already
//! authorized execution request over gRPC, runs one registered capability
//! under a bound on concurrency and a real deadline, and returns a typed
//! result. Governance stays in TypeScript (§2/§8/§19).
//!
//! ## Environment (§26)
//!
//! The runtime reads exactly these variables and nothing else:
//!
//!   EXECUTION_RUNTIME_ADDR       listen address (default 127.0.0.1:50151)
//!   EXECUTION_RUNTIME_TOKEN      what callers must present — see auth.rs
//!   EXECUTION_RUNTIME_WORKSPACES `id=/abs/path` pairs, comma-separated
//!   EXECUTION_RUNTIME_MAX_CONCURRENCY  permit count (default 8)
//!   EXECUTION_RUNTIME_STORE      path to the durable execution-record DB
//!   EXECUTION_RUNTIME_STORE_MODE `read-only` to open that DB without write
//!                                access (degraded/replica operation)
//!   EXECUTION_RUNTIME_STORE_DURABILITY  `full` (default) or `normal` — see
//!                                store::Durability for the measured cost and
//!                                exactly which failures each level survives
//!   EXECUTION_RUNTIME_PROCESS_EXEC  `off` to omit the process.exec capability
//!                                entirely (Slice 13)
//!   PATH                         read ONCE at startup, solely to resolve the
//!                                process.exec executable allowlist to real
//!                                absolute paths (§10/§47). It is never
//!                                consulted again, and a child process is
//!                                given a PATH built from the resolved
//!                                allowlist — never this one.
//!
//! It never reads XAI_API_KEY, DATABASE_URL, credential keys or a .env file,
//! and the ExecuteRequest carries no environment at all. A capability that
//! genuinely needs an environment value must declare it explicitly in its own
//! payload, and `process.exec` additionally checks every such name against an
//! explicit allowlist — nothing is inherited implicitly, and a subprocess is
//! built up from `env_clear()` rather than from this process's environment.

mod admission;
mod auth;
mod capabilities;
mod checkpoint;
mod errors;
mod execution;
mod fingerprint;
mod process;
mod sandbox;
mod service;
mod store;
mod workspace;

use std::path::PathBuf;
use std::sync::Arc;

use execution::{Engine, DEFAULT_MAX_CONCURRENT_EXECUTIONS, PROTOCOL_VERSION, RUNTIME_VERSION};
use service::pb::execution_runtime_server::ExecutionRuntimeServer;
use service::ExecutionRuntimeService;
use store::SqliteExecutionStore;
use workspace::WorkspaceRegistry;

const DEFAULT_ADDR: &str = "127.0.0.1:50151";
const DEFAULT_STORE_PATH: &str = "runtime-rs/data/execution-records.sqlite3";

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();

    let addr = std::env::var("EXECUTION_RUNTIME_ADDR").unwrap_or_else(|_| DEFAULT_ADDR.to_string());
    let addr: std::net::SocketAddr = addr.parse()?;
    let authenticator = auth::establish(addr)?;
    let capacity = std::env::var("EXECUTION_RUNTIME_MAX_CONCURRENCY")
        .ok()
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|v| *v > 0)
        .unwrap_or(DEFAULT_MAX_CONCURRENT_EXECUTIONS);

    let workspaces =
        parse_workspaces(std::env::var("EXECUTION_RUNTIME_WORKSPACES").unwrap_or_default())?;

    // Slice 14: the runtime-owned worktree root is registered like any other
    // workspace, under the well-known id `companyos-worktrees`. It is
    // deliberately NOT a separate configuration mechanism — one registry of
    // authorized roots keeps one containment implementation.
    //
    // Its absence is reported at STARTUP rather than discovered at first
    // request, because a worker without it will refuse every git.worktree.*
    // call, and an operator should learn that from a log line at boot rather
    // than from a confusing WORKSPACE_NOT_FOUND under load.
    match workspaces.root(capabilities::git::worktree::WORKTREE_ROOT_WORKSPACE_ID) {
        Some(root) => tracing::info!(
            worktree_root = %root.display(),
            "the runtime-owned worktree root is registered; the git.worktree.* capabilities are usable"
        ),
        None => tracing::warn!(
            workspace_id = capabilities::git::worktree::WORKTREE_ROOT_WORKSPACE_ID,
            "no worktree root is registered — git.worktree.create/remove will refuse every request \
             with WORKSPACE_NOT_FOUND. Register one via EXECUTION_RUNTIME_WORKSPACES."
        ),
    }

    // The durable execution-record store. Opening it is a hard startup
    // requirement: a runtime that cannot deduplicate must not accept work at
    // all (§46 — fail closed), so a bad path is a startup failure rather than
    // a silent downgrade to unprotected execution.
    let store_path = PathBuf::from(
        std::env::var("EXECUTION_RUNTIME_STORE").unwrap_or_else(|_| DEFAULT_STORE_PATH.to_string()),
    );
    if let Some(parent) = store_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }

    // A fresh id per process start. A STARTED record carrying a DIFFERENT id
    // is one this process did not create, which is precisely how a crashed
    // predecessor's orphaned record is recognized. Built from the OS pid plus
    // the start timestamp: real values, unique per run, and pid reuse alone
    // cannot collide because the timestamp differs.
    let instance_id = format!("{}-{}", std::process::id(), store::now_ms());

    // EXECUTION_RUNTIME_STORE_MODE=read-only opens the record store without
    // write access. That is not a crippled mode for its own sake: it is how a
    // worker is brought up against a read-only replica or a volume remounted
    // `ro` after an I/O error. Such a worker can serve Health and report
    // honestly that it is NOT ready, and it refuses every execution rather
    // than running work it cannot deduplicate (§46).
    let read_only = std::env::var("EXECUTION_RUNTIME_STORE_MODE")
        .map(|v| v.trim().eq_ignore_ascii_case("read-only"))
        .unwrap_or(false);
    // Durability defaults to FULL. See `store::Durability` for the measured
    // cost of each level and exactly which failures each one survives — this
    // is an operator's informed choice, never a silent default.
    let durability = store::Durability::parse(
        &std::env::var("EXECUTION_RUNTIME_STORE_DURABILITY").unwrap_or_default(),
    );
    let store: Arc<SqliteExecutionStore> = Arc::new(if read_only {
        SqliteExecutionStore::open_read_only(&store_path, instance_id.clone())?
    } else {
        SqliteExecutionStore::open_with(&store_path, instance_id.clone(), durability)?
    });

    // The process.exec executable allowlist, resolved ONCE, here, against the
    // PATH this process started with (Slice 13 §10/§47/§48).
    //
    // Doing it at startup is the security property: no later mutation of PATH
    // — by anything, including a caller-supplied environment variable — can
    // change which binary a request executes, because no request performs a
    // lookup. A configured-but-missing binary is a startup FAILURE with a
    // readable message, never a silently skipped entry that would later surface
    // as a confusing "not allowed" actually meaning "not installed" (§48).
    //
    // EXECUTION_RUNTIME_PROCESS_EXEC=off omits the capability entirely; a
    // worker built that way refuses `process.exec` as UNSUPPORTED_CAPABILITY
    // and Health reports the absence truthfully (§52/§98).
    let admission = {
        let sandboxes = sandbox::detect().cgroup_parent.clone();
        let keep = Arc::clone(&store);
        admission::Admission::new(
            Box::new(move || {
                admission::read_host(sandboxes.as_deref(), sandbox::cpu::total_cores())
            }),
            store.known_usage(),
            Box::new(move |kind, usage| keep.keep_usage(kind, usage)),
        )
    };

    let process_exec_enabled = std::env::var("EXECUTION_RUNTIME_PROCESS_EXEC")
        .map(|v| !v.trim().eq_ignore_ascii_case("off"))
        .unwrap_or(true);
    let process_policy = if process_exec_enabled {
        let path_var = std::env::var("PATH").unwrap_or_default();
        let policy = process::policy::ProcessPolicy::with_interpreters(
            &path_var,
            &std::env::var("EXECUTION_RUNTIME_SCRIPT_INTERPRETERS").unwrap_or_default(),
        )?;
        tracing::info!(
            aliases = ?policy.aliases(),
            script_interpreters = ?policy.script_interpreters(),
            allowed_environment = ?policy.allowed_environment_names(),
            "process.exec executable allowlist resolved at startup"
        );
        Some(std::sync::Arc::new(policy))
    } else {
        tracing::warn!("EXECUTION_RUNTIME_PROCESS_EXEC=off — process.exec is not registered");
        None
    };

    // Startup validation of the capability table (§80/§81). Building it here
    // rather than inside the Engine means a duplicate id or a malformed
    // descriptor is a startup FAILURE with a readable message — the runtime
    // never comes up half-configured and discovers the problem on a request.
    #[cfg(target_os = "linux")]
    let execution = {
        let have = sandbox::linux::LinuxSandboxBackend::shared().capabilities();
        serde_json::json!({
            "programs": process_policy.as_ref().map(|p| p.aliases()).unwrap_or_default(),
            "scriptInterpreters": process_policy.as_ref().map(|p| p.script_interpreters()).unwrap_or_default(),
            "network": "denied",
            "enforced": {
                "filesystem": have.filesystem_isolation, "network": have.network_isolation,
                "memory": have.memory_limit, "processes": have.process_limit, "cpu": have.cpu_limit,
            },
        })
    };
    #[cfg(target_os = "linux")]
    let compilers = {
        let roots = workspaces.ids().into_iter();
        let roots = roots.filter_map(|id| workspaces.root(&id).map(PathBuf::from));
        start_compilers(process_policy.as_deref(), &store_path, roots.collect())
            .map(|c| c.with_admission(Arc::clone(&admission)))
    };
    let registry = capabilities::registry::build(process_policy)?;
    // The index is a cache, so failing to open it costs code.query and nothing
    // else; Health then reports the capability as absent.
    #[cfg(target_os = "linux")]
    let registry = if read_only {
        registry
    } else {
        // Without a model, search by words still works.
        let embedder = std::env::var_os("EXECUTION_RUNTIME_EMBEDDINGS")
            .filter(|folder| !folder.is_empty())
            .and_then(|folder| {
                capabilities::code::embed::Embedder::load(folder.as_ref())
                    .map_err(|error| tracing::warn!(%error, "search by meaning is off"))
                    .ok()
            });
        match capabilities::code::index::CodeIndex::open_with(
            &store_path.with_file_name("code-index.sqlite3"),
            capabilities::code::watch::Budget::of_this_host(),
            embedder,
        ) {
            Ok(index) => registry
                .register(std::sync::Arc::new(capabilities::code::CodeQuery::new(
                    index, execution, compilers,
                )))
                .map_err(|(_, error)| error)?,
            Err(error) => {
                tracing::warn!(%error, "code.query is not registered");
                registry
            }
        }
    };
    let registry = std::sync::Arc::new(registry);
    if registry.is_empty() {
        return Err("capability registry is empty: this runtime can execute nothing".into());
    }
    for descriptor in registry.descriptors() {
        tracing::info!(
            capability = descriptor.id,
            version = descriptor.version,
            execution_class = descriptor.execution_class.as_str(),
            test_seam = descriptor.test_seam,
            "capability registered"
        );
    }

    /* --- sandbox capability report (Slice 15 §24/§25) -------------------
     * Probed for real at startup — a real Landlock ruleset, a real forked
     * child in a real network namespace, a real cgroup with real limits
     * written into it. Reported mechanism by mechanism rather than as a single
     * `sandboxed: true`, because partial isolation announced as complete is
     * precisely the misinformation this slice exists to remove.
     *
     * A host missing a mechanism is NOT refused here: capabilities that never
     * request one still work, and a capability that does request one is
     * refused individually at `prepare` time with SANDBOX_UNAVAILABLE. The
     * startup log is what tells an operator which of those they are running. */
    let sandbox_support = sandbox::detect();
    let sandbox_capabilities = sandbox_support.capabilities;
    capabilities::process_exec::remove_orphaned_folders(&std::env::temp_dir());

    // Reclaim cgroups a PREVIOUS worker left behind by dying without running
    // its destructors. `Drop` covers every ordinary path but cannot survive
    // SIGKILL — which the crash-recovery tests do deliberately, and which an
    // OOM killer does in production. Only this runtime's own prefix is
    // considered, and a cgroup with live tasks is left alone in case a second
    // worker shares this delegated parent.
    if let Some(parent) = &sandbox_support.cgroup_parent {
        let reclaimed = sandbox::resources::reap_orphaned_cgroups(parent);
        if reclaimed > 0 {
            tracing::info!(
                reclaimed,
                "reclaimed sandbox cgroups orphaned by a previous worker"
            );
        }
    }
    if !(sandbox_capabilities.memory_limit && sandbox_capabilities.process_limit) {
        tracing::warn!(
            "memory and process limits are NOT available: process.exec and every git.* \
             capability will refuse. On a desktop or login session, install \
             companyos-sandbox.service (docs/sandbox-security.md §13b)"
        );
    }
    if sandbox_capabilities.supports_hard_isolation() {
        tracing::info!(
            sandbox = %sandbox::detect::summary(sandbox_capabilities),
            "sandbox isolation available"
        );
    } else {
        // Deliberately a WARNING, and deliberately not fatal. Effectful
        // capabilities will refuse rather than run unconfined, so the danger
        // is not silent execution — it is an operator believing isolation is
        // in force when it is not.
        tracing::warn!(
            sandbox = %sandbox::detect::summary(sandbox_capabilities),
            "hard sandbox isolation is NOT available on this host; \
             capabilities requiring it will refuse with SANDBOX_UNAVAILABLE \
             rather than run unsandboxed (see docs/sandbox-security.md)"
        );
    }

    tracing::info!(
        %addr,
        capacity,
        registered_capabilities = registry.len(),
        version = RUNTIME_VERSION,
        protocol_version = PROTOCOL_VERSION,
        workspaces = ?workspaces.ids(),
        store = %store_path.display(),
        store_read_only = read_only,
        store_durability = ?durability,
        %instance_id,
        "execution runtime starting"
    );

    if !read_only {
        let store = Arc::clone(&store);
        tokio::spawn(async move {
            let mut hourly = tokio::time::interval(std::time::Duration::from_secs(3600));
            loop {
                hourly.tick().await;
                let store = Arc::clone(&store);
                let expired = tokio::task::spawn_blocking(move || store.expire_old_results());
                if let Ok(Err(error)) = expired.await {
                    tracing::warn!(%error, "old query results were not deleted, trying again in an hour");
                }
            }
        });
    }

    let engine = Arc::new(
        Engine::new_with_registry(workspaces, capacity, store, instance_id, registry)
            .with_admission(admission),
    );
    let service = ExecutionRuntimeService::new(Arc::clone(&engine));

    tonic::transport::Server::builder()
        .add_service(ExecutionRuntimeServer::with_interceptor(
            service,
            authenticator,
        ))
        .serve_with_shutdown(addr, async {
            let _ = tokio::signal::ctrl_c().await;
            tracing::info!("shutdown signal received");
        })
        .await?;

    Ok(())
}

/// Parses `id=/abs/path,id2=/abs/path2`. An unparseable or unreadable entry is
/// a startup failure, not a silently skipped workspace — a runtime that
/// half-registered its roots would fail requests in a confusing way later.
fn parse_workspaces(spec: String) -> Result<WorkspaceRegistry, Box<dyn std::error::Error>> {
    let mut registry = WorkspaceRegistry::new();
    for entry in spec.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        let (id, path) = entry
            .split_once('=')
            .ok_or_else(|| format!("malformed workspace spec (expected id=/abs/path): {entry}"))?;
        registry.register(id.trim(), path.trim())?;
    }
    Ok(registry)
}

/// Type-aware answers need a TypeScript the operator chose, `node`, and the
/// sandbox. Without one of them `code.query` answers from its own index.
#[cfg(target_os = "linux")]
fn start_compilers(
    policy: Option<&process::policy::ProcessPolicy>,
    store: &std::path::Path,
    repositories: Vec<PathBuf>,
) -> Option<capabilities::code::compiler::Compilers> {
    let library = std::env::var("EXECUTION_RUNTIME_TYPESCRIPT").ok()?;
    let limit = std::env::var("EXECUTION_RUNTIME_COMPILERS")
        .ok()
        .and_then(|n| n.parse().ok())
        .unwrap_or(2);
    let policy = policy?;
    let node = policy.path_of("node")?;
    let toolchain = sandbox::filesystem::toolchain_prefixes(&policy.executable_paths());
    let started = capabilities::code::compiler::Compilers::new(
        node,
        library.as_ref(),
        toolchain,
        store.with_file_name("compiler-scratch"),
        limit,
        sandbox::linux::LinuxSandboxBackend::shared(),
        repositories,
    );
    started
        .inspect_err(|error| tracing::warn!(%error, "TypeScript answers are off"))
        .ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_multiple_workspaces() {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let spec = format!("one={},two={}", a.path().display(), b.path().display());
        let registry = parse_workspaces(spec).unwrap();
        assert_eq!(registry.ids(), vec!["one".to_string(), "two".to_string()]);
    }

    #[test]
    fn empty_spec_registers_nothing() {
        let registry = parse_workspaces(String::new()).unwrap();
        assert!(registry.ids().is_empty());
    }

    #[test]
    fn malformed_spec_fails_startup() {
        assert!(parse_workspaces("no-equals-sign".to_string()).is_err());
    }

    #[test]
    fn relative_workspace_root_is_refused() {
        assert!(parse_workspaces("id=relative/path".to_string()).is_err());
    }
}
