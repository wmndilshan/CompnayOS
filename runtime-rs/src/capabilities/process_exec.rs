//! `process.exec` — the first EFFECTFUL capability (Phase D Slice 13).
//!
//! This file is deliberately thin. It owns no security logic and no process
//! mechanics: [`crate::process::policy`] decides whether a spec may run, and
//! [`crate::process::supervisor`] runs it. What remains here is the narrow job
//! of a capability — parse a typed input, ask the policy, ask the supervisor,
//! and map the measured outcome to a typed result or a typed error.
//!
//! ## Why NON_IDEMPOTENT, permanently (§6/§7/§49)
//!
//! A subprocess may write files, mutate a cache, push to a network service or
//! spawn children that outlive it. The execution layer cannot inspect a
//! program's behaviour and cannot prove side-effect freedom for any real
//! binary — not even for one that "only reads", since it could be a build tool
//! whose cache write is invisible from here. So the class is NON_IDEMPOTENT
//! and it must never be softened for a particular allowlisted program.
//!
//! That is what makes `EXECUTION_OUTCOME_UNKNOWN` load-bearing rather than
//! theoretical: when this worker dies between claiming an execution and
//! committing its terminal record, a restarted worker finds a STARTED record
//! for a NON_IDEMPOTENT capability, refuses to re-run it, and hands the
//! control plane an explicit "I cannot tell you whether this happened". The
//! alternative — re-running — is a duplicated real-world effect.
//!
//! ## Three axes, again (§84)
//!
//! 1. **Execution class** — NON_IDEMPOTENT, a compile-time property of this
//!    capability, deciding crash-recovery behaviour.
//! 2. **Failure retryability** — per occurrence. A policy refusal is never
//!    retryable; a spawn failure from a transient resource shortage might be.
//! 3. **Transport retry** — Slice 11, TypeScript-side, "did the request
//!    arrive?". Nothing here participates in it.

use std::sync::Arc;
use std::time::{Duration, Instant};

use super::types::{
    Capability, CapabilityContext, CapabilityDescriptor, CapabilityError, CapabilityResult,
    IdempotencyClass,
};
use std::str::FromStr;

use crate::errors::ErrorCode;
use crate::process::policy::{ProcessPolicy, ProcessSpec};
use crate::process::supervisor::{ProcessSupervisor, Termination};
use crate::process::terminal;
use crate::sandbox::{LinuxSandboxBackend, SandboxBackend, SandboxProfile};

/// A cgroup-safe leaf name for one SANDBOX.
///
/// ## Why the executionId alone is not enough
///
/// One execution can build several sandboxes. A single git capability runs
/// `rev-parse`, then `status`, then `diff` — each a separate supervised
/// process with its own sandbox — and a name derived from the executionId
/// alone would collide on the second one, failing the whole execution with a
/// spurious SANDBOX_UNAVAILABLE. (It did exactly that, and the git suite
/// caught it.) So a monotonic counter distinguishes sandboxes WITHIN an
/// execution, while the executionId keeps them readable in `ls`.
///
/// The id is sanitised because a cgroup name may not contain `/` or a NUL and
/// an executionId is caller-influenced — this must never be able to name a
/// directory outside the delegated parent.
pub(crate) fn sandbox_id(execution_id: &str) -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    let n = SEQUENCE.fetch_add(1, Ordering::Relaxed);

    let safe: String = execution_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' {
                c
            } else {
                '_'
            }
        })
        .take(80)
        .collect();
    // The pid is included because two worker processes may share a delegated
    // cgroup parent, and their sequence counters are independent.
    format!("companyos-exec-{safe}-{}-{n}", std::process::id())
}

/// The HOME and TMPDIR of one execution, so that caches and temporary files
/// never become part of the work. For a script, the only place it may write
/// to. Deleted when the execution ends.
pub(super) struct OwnFolder(pub(super) std::path::PathBuf);

impl OwnFolder {
    pub(super) fn create() -> std::io::Result<Self> {
        use std::os::unix::fs::DirBuilderExt;
        let now = std::time::UNIX_EPOCH.elapsed().unwrap_or_default();
        // Short, because the path of a Unix socket may have 107 characters.
        let name = format!("cos-{:x}-{:x}", std::process::id(), now.as_nanos());
        let path = std::env::temp_dir().canonicalize()?.join(name);
        // Fails when the name is taken, so nobody can prepare it for us.
        std::fs::DirBuilder::new().mode(0o700).create(&path)?;
        std::fs::write(path.join(".hosts"), "127.0.0.1 localhost\n")?;
        Ok(Self(path))
    }

    /// `/etc/hosts` with nothing in it but `localhost`. The host's own file
    /// stays unreadable: it can name machines nobody here needs to know of.
    pub(super) fn hosts(&self) -> Option<(std::path::PathBuf, std::path::PathBuf)> {
        let target = std::path::PathBuf::from("/etc/hosts");
        target.exists().then(|| (self.0.join(".hosts"), target))
    }

    /// `/etc/passwd` with nobody in it but this process's own number, called
    /// `check`: `initdb` refuses to work for a user without a name. The host's
    /// own file stays unreadable.
    fn users(&self) -> std::io::Result<(std::path::PathBuf, std::path::PathBuf)> {
        let made = self.0.join(".passwd");
        // SAFETY: both only read this process's ids.
        let (uid, gid) = unsafe { (libc::geteuid(), libc::getegid()) };
        std::fs::write(&made, format!("check:x:{uid}:{gid}::/:/bin/sh\n"))?;
        Ok((made, std::path::PathBuf::from("/etc/passwd")))
    }
}

/// Deletes what a killed worker left behind. The name holds the worker's pid;
/// a folder of someone else, or of a worker that still runs, stays.
pub fn remove_orphaned_folders(temp: &std::path::Path) {
    use std::os::unix::fs::MetadataExt;
    let me = unsafe { libc::getuid() };
    for entry in std::fs::read_dir(temp).into_iter().flatten().flatten() {
        let name = entry.file_name();
        let owner = (name.to_str())
            .and_then(|n| n.strip_prefix("cos-")?.split_once('-'))
            .and_then(|(pid, _)| u32::from_str_radix(pid, 16).ok());
        let Some(pid) = owner else { continue };
        let mine = entry.metadata().is_ok_and(|m| m.is_dir() && m.uid() == me);
        if mine && !std::path::Path::new(&format!("/proc/{pid}")).exists() {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

impl Drop for OwnFolder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// What is shown somewhere else than it is: source and target.
pub(super) type Mounts = Vec<(std::path::PathBuf, std::path::PathBuf)>;

pub(super) fn roots(workspaces: &crate::workspace::WorkspaceRegistry) -> Vec<std::path::PathBuf> {
    let ids = workspaces.ids();
    let roots = ids.iter().filter_map(|id| workspaces.root(id));
    roots.map(std::path::Path::to_path_buf).collect()
}

/// The installed dependencies a worktree borrows from its repository, and where
/// its programs look for them. Nothing when it has its own.
fn lent_dependencies(
    worktree: &std::path::Path,
    folder: &str,
    workspaces: &crate::workspace::WorkspaceRegistry,
) -> Option<(std::path::PathBuf, std::path::PathBuf)> {
    let source =
        crate::capabilities::code::compiler::dependencies_of(worktree, &roots(workspaces), folder)?;
    let target = worktree.join(folder);
    // Git does not see an empty folder, so this leaves no trace in a patch.
    let _ = std::fs::create_dir(&target);
    let own = std::fs::symlink_metadata(&target).ok()?;
    (own.is_dir() && std::fs::read_dir(&target).ok()?.next().is_none()).then_some((source, target))
}

/// Lets a terminal look at the history with git, and not change it: commits and
/// branches are made where they can be reviewed.
///
/// Of the repository's git folder only what is needed for that, and its settings
/// without anything but the format: an address in there can hold a password.
fn readable_git(
    worktree: &std::path::Path,
    workspaces: &crate::workspace::WorkspaceRegistry,
    own: &std::path::Path,
) -> std::io::Result<Option<Mounts>> {
    let found = crate::capabilities::code::compiler::worktree_of(worktree, &roots(workspaces));
    let Some((repository, admin)) = found else {
        return Ok(None);
    };
    let git = repository.join(".git");
    let parts = ["HEAD", "objects", "refs", "packed-refs", "shallow", "info"];
    let mut mounts: Mounts = (parts.iter().map(|part| git.join(part)))
        .chain([admin.clone(), worktree.join(".git")])
        .filter(|path| path.exists())
        .map(|path| (path.clone(), path))
        .collect();

    let mut kept = String::new();
    let mut section = String::new();
    for line in std::fs::read_to_string(git.join("config"))?.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            section = line.to_ascii_lowercase();
            if section == "[core]" || section == "[extensions]" {
                kept += &format!("{section}\n");
            }
            continue;
        }
        let name = line.split('=').next().unwrap_or("").trim();
        let name = name.to_ascii_lowercase();
        let format = match section.as_str() {
            "[core]" => [
                "repositoryformatversion",
                "filemode",
                "bare",
                "ignorecase",
                "symlinks",
            ]
            .contains(&name.as_str()),
            "[extensions]" => ["objectformat", "refstorage"].contains(&name.as_str()),
            _ => false,
        };
        if format {
            kept += &format!("{line}\n");
        }
    }
    let config = own.join(".gitconfig-repository");
    std::fs::write(&config, kept)?;
    mounts.push((config.clone(), git.join("config")));
    let more = admin.join("config.worktree");
    if more.exists() {
        mounts.push((config, more));
    }
    Ok(Some(mounts))
}

/// Where the packages of a Python virtual environment are. Its own `python` is
/// never run: only programs found at startup are.
fn python_packages(venv: &std::path::Path) -> Option<std::path::PathBuf> {
    std::fs::read_dir(venv.join("lib"))
        .ok()?
        .flatten()
        .map(|e| e.path().join("site-packages"))
        .find(|p| p.is_dir())
}

/// The capability. Holds the policy resolved at startup — the executable
/// allowlist is a property of the WORKER, established once, not something a
/// request can influence (§10/§47).
pub struct ProcessExec {
    policy: Arc<ProcessPolicy>,
    supervisor: ProcessSupervisor,
    /// The sandbox backend. Not an `Option`: `process.exec` has no unsandboxed
    /// path, so there is no value this field can hold that permits one.
    sandbox: Arc<dyn SandboxBackend>,
    /// The toolchain installation prefixes the sandbox must make readable,
    /// derived ONCE at startup from the same resolved allowlist the policy
    /// uses. Computing it per-execution would let a mid-flight PATH change
    /// alter the sandbox's shape.
    toolchain_prefixes: Vec<std::path::PathBuf>,
    offer: super::service::Offer,
    environments: super::dependencies::Environments,
}

impl ProcessExec {
    /// Lets checks ask for a temporary PostgreSQL or Redis.
    pub fn with_services(mut self, offer: super::service::Offer) -> Self {
        self.offer = offer;
        self
    }

    /// Lends its programs what `environment.prepare` has installed.
    pub fn with_environments(mut self, from: super::dependencies::Environments) -> Self {
        self.environments = from;
        self
    }

    pub fn new(policy: Arc<ProcessPolicy>) -> Self {
        Self::with_backend(policy, LinuxSandboxBackend::shared())
    }

    /// The real constructor. Takes the backend explicitly so a test can supply
    /// one that genuinely cannot start a sandbox and assert the fail-closed
    /// path — see `no_silent_downgrade` below.
    pub fn with_backend(policy: Arc<ProcessPolicy>, sandbox: Arc<dyn SandboxBackend>) -> Self {
        let toolchain_prefixes =
            crate::sandbox::filesystem::toolchain_prefixes(&policy.executable_paths());
        Self {
            policy,
            supervisor: ProcessSupervisor::new(),
            sandbox,
            toolchain_prefixes,
            offer: Default::default(),
            environments: Default::default(),
        }
    }

    /// Same capability with a shorter TERM->KILL grace, for tests that assert
    /// escalation. The mechanism is identical; only the duration differs.
    #[cfg(test)]
    pub fn with_term_grace(policy: Arc<ProcessPolicy>, grace: Duration) -> Self {
        let toolchain_prefixes =
            crate::sandbox::filesystem::toolchain_prefixes(&policy.executable_paths());
        Self {
            policy,
            supervisor: ProcessSupervisor::with_term_grace(grace),
            sandbox: LinuxSandboxBackend::shared(),
            toolchain_prefixes,
            offer: Default::default(),
            environments: Default::default(),
        }
    }
}

#[tonic::async_trait]
impl Capability for ProcessExec {
    fn descriptor(&self) -> CapabilityDescriptor {
        CapabilityDescriptor {
            id: "process.exec",
            // Version 1. Per the Slice 12 fingerprint discipline, v1
            // contributes no bytes to the request fingerprint, so registering
            // it cannot perturb any existing hash.files@1 or
            // repository.scan@1 fingerprint — verified in the fingerprint
            // tests, not merely reasoned about.
            //
            // ## Why Slice 16 did NOT bump this
            //
            // Slice 16 adds a `sandboxTermination` field to the result. The
            // bump rule is precise: bump when replaying a result computed under
            // the old semantics against a new request would hand the caller a
            // materially different answer. That is not the case here. The
            // addition is purely additive — every pre-existing field keeps its
            // exact meaning and value, and the new field is advisory — so a
            // replayed v1 result remains fully correct, merely without the new
            // field. Bumping would invalidate every historical record's
            // fingerprint in exchange for no safety property at all, which is
            // the opposite of what the rule is for.
            version: 1,
            execution_class: IdempotencyClass::NonIdempotent,
            description: "Runs one allowlisted executable with structured argv under real process-group supervision",
            test_seam: false,
        }
    }

    fn demand(
        &self,
        input: &serde_json::Value,
        workspace: &str,
        workspaces: &crate::workspace::WorkspaceRegistry,
    ) -> Option<crate::admission::Demand> {
        // What is not a valid request is refused when it is carried out.
        let spec: ProcessSpec = serde_json::from_value(input.clone()).ok()?;
        let profile = spec
            .sandbox_profile
            .as_deref()
            .map_or(Some(SandboxProfile::default_profile()), |name| {
                SandboxProfile::from_str(name).ok()
            })?;
        let root = workspaces.root(workspace)?;
        let place = root.join(spec.working_directory.as_deref().unwrap_or("."));
        // Worktrees of one repository count as one.
        let repository = crate::capabilities::code::compiler::repository_of(&place);
        // Hashed, because arguments can hold what should not be stored.
        use sha2::Digest;
        let same = format!(
            "{}\0{}\0{}\0{:?}{}",
            repository.display(),
            profile.as_str(),
            spec.program,
            spec.args,
            serde_json::to_string(&spec.services).unwrap_or_default()
        );
        Some(crate::admission::Demand {
            kind: sha2::Sha256::digest(same)
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect(),
            memory_limit: profile.memory_max_bytes()?,
            background: spec.terminal.is_some(),
            set_aside: if spec.terminal.is_some() {
                256 << 20
            } else {
                0
            },
        })
    }

    async fn execute(&self, ctx: &CapabilityContext, input: serde_json::Value) -> CapabilityResult {
        let spec: ProcessSpec = serde_json::from_value(input).map_err(|e| {
            // `deny_unknown_fields` means `{"shell": true}` or a stray
            // `memoryMb` lands here as a hard refusal rather than being
            // silently ignored — a caller must never believe an unenforced
            // field took effect (§32/§33).
            CapabilityError::invalid_input(format!("invalid process.exec payload: {e}"))
        })?;

        // The authorized root, resolved by the workspace registry. The caller
        // supplies a workspace ID, never a path (§13/§46).
        let root = ctx.workspaces.resolve_root(&ctx.workspace_id)?;
        let mut approved = self.policy.approve(&spec, &root)?;

        // Effective timeout (§24) = MIN(the engine's remaining deadline, this
        // spec's own timeoutMs). The engine remains the single timeout
        // authority — its hard `tokio::time::timeout` still cuts this
        // execution off regardless. This inner budget exists so the process
        // TREE is terminated deterministically, with output collected and the
        // result reported as TIMED_OUT, instead of the whole future being
        // abandoned with a subprocess still running. A second competing
        // authority is exactly what is avoided by taking the minimum.
        let remaining = ctx.deadline.saturating_duration_since(Instant::now());
        let effective = match approved.timeout_ms {
            Some(ms) => remaining.min(Duration::from_millis(ms)),
            None => remaining,
        };
        if effective.is_zero() {
            return Err(CapabilityError::new(
                ErrorCode::TimedOut,
                "no time remained in the execution deadline to start a process",
            ));
        }

        /* --- the sandbox (Slice 15) -------------------------------------
         * Established BEFORE the process exists, and a failure here means no
         * process is ever created. There is no `else` branch that runs the
         * program unsandboxed: `prepare` either yields a sandbox or returns,
         * and the only call that can start a child takes one. */
        let profile = match spec.sandbox_profile.as_deref() {
            // An absent profile takes the TIGHTEST one rather than the widest.
            None => SandboxProfile::default_profile(),
            Some(name) => SandboxProfile::from_str(name)
                .map_err(|e| CapabilityError::invalid_input(e.to_string()))?,
        };
        // THE WRITABLE ROOT IS THE APPROVED WORKING DIRECTORY, NOT THE
        // WORKSPACE ROOT (Phase D Slice 16).
        //
        // ## The bug this fixes
        //
        // Until Slice 16 every `process.exec` caller ran AT its workspace root,
        // so "the root" and "where the process runs" were the same directory
        // and granting the root was granting exactly what was needed.
        //
        // Slice 16's developer tools broke that assumption for the first time:
        // every coding worktree is a SUBDIRECTORY of one shared
        // `companyos-worktrees` root, and each agent runs in its own. Granting
        // the workspace root therefore granted write access to EVERY OTHER
        // AGENT'S WORKTREE — which a real adversarial test caught, with a
        // sandboxed `test.run` successfully overwriting a sibling agent's file.
        //
        // `approved.working_directory` is already absolute, already
        // canonicalized, and already PROVEN to be inside `root` by
        // `ProcessPolicy::approve` — so narrowing to it can only ever tighten
        // the grant, never widen it. A process that runs at the root still gets
        // the root; one that runs in a subdirectory gets only that subdirectory.
        let id = sandbox_id(&ctx.execution_id);
        let own = OwnFolder::create()
            .map_err(|e| CapabilityError::new(ErrorCode::Internal, format!("own folder: {e}")))?;
        for name in ["HOME", "TMPDIR"] {
            let own = own.0.to_string_lossy().into_owned();
            approved.environment.insert(name.to_string(), own);
        }
        let worktree = approved.working_directory.clone();
        // What was installed for exactly this lock file comes before what the
        // repository happens to have.
        let installed = self.environments.lend(
            &worktree,
            &self.policy,
            &ctx.workspaces,
            &own.0,
            &mut approved.environment,
        );
        let modules = worktree.join("node_modules");
        let mut lent = Vec::new();
        if installed.iter().all(|(_, target)| *target != modules) {
            lent.push(lent_dependencies(
                &worktree,
                "node_modules",
                &ctx.workspaces,
            ));
        }
        let mut git = None;
        if approved.terminal.is_some() {
            // Only where an agent works. The repository itself is the person's own.
            let inside = |e: std::io::Error| {
                CapabilityError::new(ErrorCode::Internal, format!("preparing git: {e}"))
            };
            git = readable_git(&worktree, &ctx.workspaces, &own.0).map_err(inside)?;
            if git.is_none() {
                return Err(CapabilityError::invalid_input(
                    "a terminal opens only in a worktree of a registered repository",
                ));
            }
            let quiet = ("GIT_OPTIONAL_LOCKS".to_string(), "0".to_string());
            approved.environment.extend([quiet]);
        }
        if approved.alias == "python3" || approved.terminal.is_some() {
            let installed = approved.environment.contains_key("PYTHONPATH");
            let venv = (!installed)
                .then(|| lent_dependencies(&worktree, ".venv", &ctx.workspaces))
                .flatten();
            let source = venv.as_ref().map(|(source, _)| source.clone());
            let packages = python_packages(&source.clone().unwrap_or(worktree.join(".venv")));
            if let Some(packages) = packages.filter(|_| !installed) {
                // Named as the program sees it: under the worktree.
                let seen =
                    match source.and_then(|s| Some(packages.strip_prefix(s).ok()?.to_path_buf())) {
                        Some(inside) => worktree.join(".venv").join(inside),
                        None => packages,
                    };
                let seen = seen.to_string_lossy().into_owned();
                approved.environment.insert("PYTHONPATH".into(), seen);
            }
            // Compiled files would end up in the agent's patch.
            let on = "1".to_string();
            approved
                .environment
                .insert("PYTHONDONTWRITEBYTECODE".into(), on);
            lent.push(venv);
        }
        let services = super::service::add(
            &spec.services,
            &self.offer,
            &self.policy,
            profile,
            &mut approved,
        )?;
        let (writable_root, also_writable, mut readable) = match profile {
            SandboxProfile::Script => (own.0.clone(), vec![], vec![worktree]),
            _ => (worktree, vec![own.0.clone()], vec![]),
        };
        readable.extend(services);
        let mut written_to = vec![own.0.clone()];
        if writable_root != own.0 {
            written_to.push(writable_root.clone());
        }
        let mut sandbox_policy = profile.to_policy_with_extra_roots(
            writable_root.clone(),
            &self.toolchain_prefixes,
            also_writable,
            readable,
        );
        sandbox_policy.filesystem.read_only_mounts =
            (installed.into_iter().chain(lent.into_iter().flatten()))
                .chain(own.hosts())
                .collect();
        if let Some(mounts) = git {
            sandbox_policy.filesystem.read_only_mounts.extend(mounts);
        }
        if !spec.services.is_empty() || approved.terminal.is_some() {
            let users = own.users().map_err(|e| {
                CapabilityError::new(ErrorCode::Internal, format!("preparing the service: {e}"))
            })?;
            sandbox_policy.filesystem.read_only_mounts.push(users);
        }
        let prepared = self.sandbox.prepare(&sandbox_policy, &id).map_err(|e| {
            // SANDBOX_UNAVAILABLE, and deliberately NOT retryable: a host
            // that cannot enforce isolation will not be able to a moment
            // later, and retrying would only repeat the refusal. This is
            // the third, separate axis from Slice 11's transport retry and
            // Slice 12's execution class.
            //
            // Slice 16 Phase E: the refusal carries its portable
            // classification too. Both variants mean NOTHING EXECUTED —
            // `SandboxTermination::nothing_executed()` is true for exactly
            // these two — which is the distinction the durable-execution
            // layer needs to decide whether an interrupted NON_IDEMPOTENT
            // execution is safe to replay. A refusal that cannot be told
            // apart from a process that ran and died would have to be
            // treated as possibly-effectful forever.
            let classified = crate::sandbox::SandboxTermination::from_setup_failure(&e);
            let mut err = CapabilityError::new(ErrorCode::SandboxUnavailable, e.to_string());
            err.retryable = false;
            err.with_output(serde_json::json!({
                "sandboxTermination": classified.as_str(),
                "sandboxProfile": profile.as_str(),
            }))
        })?;

        let disk = crate::sandbox::disk::DiskGuard::start(
            written_to,
            sandbox_policy.disk_max_bytes.unwrap_or(u64::MAX),
            prepared.member_list(),
        )
        .map_err(|why| CapabilityError::new(ErrorCode::DiskLimitExceeded, why))?;
        if let (Some(reservation), Some(group)) = (&ctx.reservation, prepared.accounts()) {
            reservation.watch(group);
        }
        let run = async {
            let (cancel, output) = (&ctx.cancel, &ctx.output);
            if let Some(size) = approved.terminal {
                return terminal::run(&approved, size, cancel, effective, &prepared, output).await;
            }
            let output = Some(Arc::clone(output));
            self.supervisor
                .run_watched(&approved, cancel, effective, Some(&prepared), output)
                .await
        };
        tokio::pin!(run);
        let hold = |still| prepared.hold(still);
        let mut too_much = None;
        let outcome = tokio::select! {
            outcome = &mut run => outcome,
            why = disk.exceeded(&hold) => {
                too_much = Some(why);
                prepared.kill_all();
                run.await
            }
        };
        if let Some(reservation) = &ctx.reservation {
            let (peak, seconds) = prepared.used();
            reservation.observe(peak, seconds);
        }
        let outcome = outcome.map_err(|e| {
            // A spawn that never happened. Distinct from a process that
            // ran and failed: nothing executed, so nothing could have had
            // an effect. Marked retryable because the usual causes (fd
            // exhaustion, transient ENOMEM) genuinely can clear.
            let mut err = CapabilityError::new(
                ErrorCode::ResourceBusy,
                format!("PROCESS_SPAWN_FAILED: {}", e.0),
            );
            err.retryable = true;
            err
        })?;

        // A cancellation in the same moment stays a cancellation. A single file
        // at its limit ends in SIGXFSZ, or in an error the program reports itself.
        if outcome.termination == crate::process::supervisor::Termination::Signalled {
            if outcome.signal == Some(libc::SIGXFSZ) {
                too_much = Some("one of its files grew too large".to_string());
            }
            if let Some(why) = too_much {
                tracing::warn!(execution_id = %ctx.execution_id, sandbox_profile = profile.as_str(), resource_limit_code = "DISK_LIMIT_EXCEEDED", %why, "sandbox terminated");
                return Err(CapabilityError::new(
                    ErrorCode::DiskLimitExceeded,
                    format!("the process was terminated: {why}"),
                ));
            }
        }

        /* --- resource-limit classification (Slice 15 §38/§39) -----------
         * Read from the KERNEL's own counters rather than inferred from the
         * exit signal. A SIGKILL alone cannot distinguish an OOM from a cancel
         * or a timeout; `memory.events`' oom_kill counter can, and it is the
         * only honest way to report MEMORY_LIMIT_EXCEEDED.
         *
         * Both codes are non-retryable: an identical workload under an
         * identical limit fails identically, and letting generic job retry
         * re-OOM the host repeatedly is exactly the behaviour §39 forbids. */
        let oom_kills = prepared.oom_kill_count();
        let pids_refusals = prepared.pids_max_events();

        // Slice 16 Phase E: one classification, with DEFINED PRECEDENCE, rather
        // than a chain of ad-hoc checks whose answer depended on which
        // condition happened to be tested first. `TerminationEvidence` holds
        // only observations — the supervisor's own state and the kernel's own
        // counters — and `classify` is a pure function of them, so the same
        // evidence always yields the same outcome regardless of the order the
        // underlying events physically occurred in.
        //
        // See `sandbox::termination` for the precedence and, in particular, for
        // why an explicit cancellation outranks a concurrent OOM.
        let classified = crate::sandbox::TerminationEvidence {
            supervisor: outcome.termination,
            exit_code: outcome.exit_code,
            signal: outcome.signal,
            oom_kills,
            pids_refusals,
        }
        .classify();

        if classified == crate::sandbox::SandboxTermination::MemoryLimitExceeded {
            tracing::warn!(
                execution_id = %ctx.execution_id,
                sandbox_profile = profile.as_str(),
                resource_limit_code = "MEMORY_LIMIT_EXCEEDED",
                oom_kills,
                "sandbox terminated by the kernel memory limit"
            );
            let mut err = CapabilityError::new(
                ErrorCode::MemoryLimitExceeded,
                format!(
                    "the process exceeded the {} profile's memory limit and was terminated by the kernel",
                    profile.as_str()
                ),
            );
            err.retryable = false;
            return Err(err);
        }

        // Structured audit (§79/§80/§81). Note what is absent, deliberately:
        // no argument VALUES (they can carry secrets, tokens, customer
        // identifiers), no environment values, and no stdout/stderr body. What
        // is present is what an operator actually needs to reason about an
        // incident: which program, how many arguments, where, for how long, how
        // it ended, and how much it emitted.
        tracing::info!(
            execution_id = %ctx.execution_id,
            capability = "process.exec",
            // The ALIAS, not the resolved absolute path: a log line should not
            // publish this host's directory layout.
            program = %approved.alias,
            arg_count = approved.args.len(),
            // Workspace-RELATIVE, so the host's real root never appears.
            working_directory = %approved
                .working_directory
                .strip_prefix(&root)
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_default(),
            duration_ms = outcome.duration_ms,
            exit_code = outcome.exit_code,
            termination = outcome.termination.as_str(),
            stdout_bytes = outcome.stdout_bytes,
            stderr_bytes = outcome.stderr_bytes,
            stdout_truncated = outcome.stdout_truncated,
            stderr_truncated = outcome.stderr_truncated,
            // Slice 15 fields: which posture ran, and whether the kernel had to
            // intervene. `pids_refusals > 0` is NOT by itself a failure — a
            // well-written program may handle a refused fork and continue — so
            // it is reported rather than turned into an error.
            sandbox_profile = profile.as_str(),
            sandbox_pids_refusals = pids_refusals,
            "process finished"
        );

        let result = serde_json::json!({
            "exitCode": outcome.exit_code,
            "signal": outcome.signal,
            "stdout": outcome.stdout,
            "stderr": outcome.stderr,
            "stdoutTruncated": outcome.stdout_truncated,
            "stderrTruncated": outcome.stderr_truncated,
            "stdoutBytes": outcome.stdout_bytes,
            "stderrBytes": outcome.stderr_bytes,
            "durationMs": outcome.duration_ms,
            "termination": outcome.termination.as_str(),
            // The portable, precedence-resolved classification (Slice 16 Phase
            // E). Reported ALONGSIDE `termination` rather than replacing it:
            // the supervisor's own view stays available unchanged, so no
            // existing consumer's meaning shifts underneath it, while a caller
            // that wants the resource-limit-aware answer has one that is
            // defined rather than inferred.
            "sandboxTermination": classified.as_str(),
            "sandboxProfile": profile.as_str(),
            // Surfaced so a caller can tell "my build was slow" from "my build
            // kept hitting the process ceiling", which are very different
            // problems with the same symptom.
            "sandboxProcessLimitRefusals": pids_refusals,
        });

        match outcome.termination {
            Termination::Exited if outcome.exit_code == Some(0) => Ok(result),
            // `exit` in a shell hands on what its last command said.
            Termination::Exited if approved.terminal.is_some() => Ok(result),

            // A NONZERO EXIT IS A FAILURE (§41/§82) — an explicit choice, not
            // an accident. A caller that had to inspect `output.exitCode` to
            // discover a build failed would eventually forget to, and a failed
            // command would be recorded as a successful execution. Reporting it
            // as FAILED makes the control plane's existing failure handling
            // apply automatically.
            //
            // The evidence is not lost: stdout and stderr are carried in the
            // error message's structured companion below and, more importantly,
            // the durable record stores this same failure so a replay returns
            // it verbatim.
            Termination::Exited => {
                let mut err = CapabilityError::new(
                    // A DISTINCT code (Slice 16). Previously this was
                    // `InvalidInput`, which the control plane classifies as
                    // "the request was refused and nothing ran" — the opposite
                    // of what actually happened. A governed developer tool
                    // reading that could not tell a red test suite from a
                    // denied sandbox, so the two now have different codes.
                    // The STATUS is still Failed, exactly as Slice 13 decided.
                    ErrorCode::ProcessExitNonzero,
                    format!(
                        "PROCESS_EXIT_NONZERO: {} exited with code {}; stderr: {}",
                        approved.alias,
                        outcome.exit_code.unwrap_or(-1),
                        truncate_for_message(&outcome.stderr)
                    ),
                );
                // A command that failed will fail identically if re-run with
                // the same inputs. Retrying is the control plane's decision,
                // but this runtime's honest opinion is "no".
                err.retryable = false;
                // The evidence survives the failure. Everything in `result` was
                // genuinely measured on a process that genuinely ran, so a
                // caller can report the real exit code and the real output
                // instead of parsing them back out of an error string.
                Err(err.with_output(result))
            }

            // Killed by a signal this runtime did not send (an OOM killer, an
            // operator's `kill`). Reported apart from a clean exit because the
            // two mean very different things to someone reconciling an effect.
            Termination::Signalled => {
                let mut err = CapabilityError::new(
                    ErrorCode::Internal,
                    format!(
                        "PROCESS_SIGNALLED: {} was killed by signal {}",
                        approved.alias,
                        outcome.signal.unwrap_or(0)
                    ),
                );
                err.retryable = false;
                // A signalled process RAN and was MEASURED (Slice 16). Whatever
                // it wrote before the signal arrived is real evidence, and it is
                // often the only evidence there is: a sandbox that SIGKILLs a
                // fork bomb leaves nothing else to explain what happened. The
                // status stays Failed; only the measurement now survives.
                Err(err.with_output(result))
            }

            // Both map onto the codes the engine already understands, so the
            // existing status mapping (CANCELLED / TIMED_OUT) applies without
            // this capability inventing a parallel taxonomy.
            Termination::Cancelled => Err(CapabilityError::cancelled()),
            Termination::TimedOut => Err(CapabilityError::new(
                ErrorCode::TimedOut,
                if outcome.stalled {
                    format!(
                        "{} did nothing for a while and was stopped after {} s: something keeps it waiting, such as a connection, server or timer that is still open, or a lock",
                        approved.alias,
                        outcome.duration_ms / 1_000
                    )
                } else {
                    format!(
                        "process {} exceeded its effective timeout of {}ms and its process tree was terminated",
                        approved.alias,
                        effective.as_millis()
                    )
                },
            )
            // What it printed shows how far it got.
            .with_output(result)),
        }
    }
}

/// Keeps an error message bounded. The full stderr may be megabytes; an error
/// string that large would be copied into the durable record, the gRPC
/// response and every log line.
fn truncate_for_message(text: &str) -> String {
    const MAX: usize = 2_000;
    let trimmed = text.trim();
    if trimmed.len() <= MAX {
        return trimmed.to_string();
    }
    // Slice on a char boundary so a multi-byte sequence is never split.
    let mut end = MAX;
    while end > 0 && !trimmed.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}… [truncated]", &trimmed[..end])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capabilities::types::test_support::ctx_for;
    use crate::process::output::Input;
    use crate::process::test_support::fixture_policy;

    fn capability() -> ProcessExec {
        ProcessExec::with_term_grace(Arc::new(fixture_policy()), Duration::from_millis(300))
    }

    #[test]
    fn the_descriptor_is_non_idempotent_and_is_not_a_test_seam() {
        let d = capability().descriptor();
        assert_eq!(d.id, "process.exec");
        assert_eq!(d.version, 1);
        assert_eq!(
            d.execution_class,
            IdempotencyClass::NonIdempotent,
            "a process may have any effect; this must never be PURE"
        );
        assert!(
            !d.execution_class.safe_to_rerun_after_unknown_outcome(),
            "an orphaned STARTED process.exec record must never be re-run"
        );
        assert!(!d.test_seam, "process.exec is production surface");
    }

    #[tokio::test]
    async fn a_successful_process_returns_structured_output() {
        let dir = tempfile::tempdir().unwrap();
        let (ctx, _g) = ctx_for(dir.path());
        let out = capability()
            .execute(
                &ctx,
                serde_json::json!({ "program": "fixture", "args": ["exit-code", "0"] }),
            )
            .await
            .unwrap();
        assert_eq!(out["exitCode"], 0);
        assert_eq!(out["termination"], "EXITED");
        assert_eq!(out["stdoutTruncated"], false);
        assert!(out["stdout"].as_str().unwrap().contains("exiting 0"));
    }

    #[tokio::test]
    async fn home_and_tmpdir_are_outside_the_work_and_gone_afterwards() {
        let dir = tempfile::tempdir().unwrap();
        let (ctx, _g) = ctx_for(dir.path());
        let run = |args: Vec<String>| {
            let ctx = &ctx;
            async move {
                capability()
                    .execute(
                        ctx,
                        serde_json::json!({ "program": "fixture", "args": args }),
                    )
                    .await
                    .unwrap()["stdout"]
                    .as_str()
                    .unwrap()
                    .to_string()
            }
        };
        let seen = run(vec!["print-env".into()]).await;
        let folder = |name: &str| {
            let line = seen
                .lines()
                .find_map(|l| l.split(&format!("{name}=")).nth(1));
            line.unwrap_or_else(|| panic!("{name} missing in {seen}"))
                .to_string()
        };
        assert_eq!(folder("HOME"), folder("TMPDIR"));
        assert!(!folder("TMPDIR").starts_with(dir.path().to_str().unwrap()));
        assert!(!std::path::Path::new(&folder("TMPDIR")).exists());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
        let hosts = run(vec!["read-path".into(), "/etc/hosts".into()]).await;
        assert!(hosts.contains("127.0.0.1 localhost"), "{hosts}");
    }

    #[tokio::test]
    async fn a_service_is_only_what_the_operator_offers_and_only_for_checks() {
        let dir = tempfile::tempdir().unwrap();
        let (ctx, _g) = ctx_for(dir.path());
        let policy = ProcessPolicy::with_interpreters(&std::env::var("PATH").unwrap(), "");
        let Ok(policy) = policy else {
            eprintln!("SKIPPED: a production program is not installed");
            return;
        };
        let exec = ProcessExec::new(Arc::new(policy));
        for (services, profile, why) in [
            (vec!["postgres"], "TEST", "EXECUTION_RUNTIME_POSTGRES"),
            (vec!["postgres"], "SCRIPT", "only a check"),
            (vec!["redis"], "TEST", "EXECUTION_RUNTIME_REDIS"),
            (vec!["mysql"], "TEST", "no service"),
        ] {
            let input = serde_json::json!({ "program": "node", "args": ["--version"], "sandboxProfile": profile, "services": services });
            let refused = exec.execute(&ctx, input).await.unwrap_err();
            assert!(refused.message.contains(why), "{}", refused.message);
        }
    }

    #[tokio::test]
    async fn python_checks_use_the_repositorys_virtual_environment() {
        let path = std::env::var("PATH").unwrap();
        let Ok(policy) = ProcessPolicy::with_interpreters(&path, "python3") else {
            eprintln!("SKIPPED: python3 or a production program is not installed");
            return;
        };
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let (admin, tree) = (base.join(".git/worktrees/a"), base.join("trees/a"));
        let packages = base.join(".venv/lib/python3.99/site-packages");
        for folder in [&admin, &tree, &packages] {
            std::fs::create_dir_all(folder).unwrap();
        }
        let link = tree.join(".git");
        std::fs::write(admin.join("gitdir"), link.to_str().unwrap()).unwrap();
        std::fs::write(&link, format!("gitdir: {}\n", admin.display())).unwrap();
        std::fs::write(packages.join("lent.py"), "WORD = 'from the venv'\n").unwrap();
        std::fs::write(tree.join("own.py"), "").unwrap();
        let (ctx, _g) = ctx_for(&base);
        let code = "import lent, own; print(lent.WORD); open(lent.__file__, 'w')";
        let failed = ProcessExec::new(Arc::new(policy))
            .execute(
                &ctx,
                serde_json::json!({
                    "program": "python3", "args": ["-c", code],
                    "workingDirectory": "trees/a", "sandboxProfile": "TEST",
                }),
            )
            .await
            .expect_err("the lent packages must not be writable");
        let out = failed.output.unwrap();
        assert!(
            out["stdout"].as_str().unwrap().contains("from the venv"),
            "{out}"
        );
        assert!(
            out["stderr"].as_str().unwrap().contains("Read-only"),
            "{out}"
        );
        assert!(!tree.join("__pycache__").exists());
    }

    /// Needs a Redis: `COMPANYOS_TEST_REDIS`, the server itself.
    #[tokio::test]
    async fn several_services_work_together_and_nobody_else_sees_them() {
        let Ok(redis) = std::env::var("COMPANYOS_TEST_REDIS") else {
            eprintln!("SKIPPED: COMPANYOS_TEST_REDIS is not set");
            return;
        };
        let offer = super::super::service::Offer::at(None, Some(redis.as_ref())).unwrap();
        let exec = with_programs().with_services(offer);
        let dir = tempfile::tempdir().unwrap();
        let api = r#"
            const net = require('net');
            require('http').createServer((q, r) => {
              const c = net.connect(6379, '127.0.0.1');
              c.write(q.url === '/add' ? 'LPUSH jobs one\r\n' : 'GET done\r\n');
              c.once('data', d => { c.end(); r.end(process.env.GREETING + String(d)); });
            }).listen(8080, '127.0.0.1');
            console.log('the api is up');"#;
        let worker = r#"
            const c = require('net').connect(6379, '127.0.0.1');
            c.write('BRPOP jobs 0\r\n');
            c.once('data', () => c.write('SET done yes-it-is\r\n'));
            console.log('the worker waits');"#;
        let check = r#"
            const get = async p => (await fetch(process.env.API_URL + p)).text();
            (async () => {
              await get('/add');
              for (let i = 0; i < 100; i++) {
                const seen = await get('/done');
                if (seen.includes('yes-it-is')) { console.log(seen); process.exit(+process.argv[2]); }
                await new Promise(r => setTimeout(r, 20));
              }
              process.exit(9);
            })();"#;
        for (file, text) in [("api.js", api), ("worker.js", worker), ("check.js", check)] {
            std::fs::write(dir.path().join(file), text).unwrap();
        }
        let (ctx, ()) = ctx_for(dir.path());
        let input = |code: &str, api: &str| {
            serde_json::json!({
                "program": "node", "args": ["check.js", code], "sandboxProfile": "TEST",
                "timeoutMs": 20000,
                "services": ["redis",
                    {"name": "api", "program": "node", "args": [api], "port": 8080,
                     "environment": {"GREETING": "it's ok; $(id) "}},
                    {"name": "worker", "program": "node", "args": ["worker.js"]}],
            })
        };
        // Two at once use the same ports and do not meet.
        let (one, two) = tokio::join!(
            exec.execute(&ctx, input("0", "api.js")),
            exec.execute(&ctx, input("0", "api.js"))
        );
        for out in [one, two] {
            let out = out.unwrap();
            let seen = out["stdout"].as_str().unwrap();
            assert!(seen.contains("it's ok; $(id) "), "{out}");
        }
        assert!(std::net::TcpStream::connect("127.0.0.1:8080").is_err());

        // What the services said is there when the check fails.
        let failed = exec.execute(&ctx, input("3", "api.js")).await.unwrap_err();
        let out = failed.output.unwrap();
        assert_eq!(out["exitCode"], 3);
        let said = out["stderr"].as_str().unwrap();
        assert!(
            said.contains("the api is up") && said.contains("the worker waits"),
            "{said}"
        );

        let broken = exec
            .execute(&ctx, input("0", "missing.js"))
            .await
            .unwrap_err();
        let out = broken.output.unwrap();
        assert_eq!(out["exitCode"], 125);
        let said = out["stderr"].as_str().unwrap();
        assert!(said.contains("The service api did not start"), "{said}");
        assert!(said.contains("Cannot find module"), "{said}");
    }

    #[tokio::test]
    async fn a_service_cannot_be_used_to_run_what_is_not_allowed() {
        let dir = tempfile::tempdir().unwrap();
        let (ctx, ()) = ctx_for(dir.path());
        let exec = with_programs();
        for (service, why) in [
            (
                serde_json::json!({"name": "a;id", "program": "node"}),
                "cannot be the name",
            ),
            (
                serde_json::json!({"name": "redis", "program": "node"}),
                "cannot be the name",
            ),
            (
                serde_json::json!({"name": "a", "program": "sh"}),
                "not an allowed program",
            ),
            (
                serde_json::json!({"name": "a", "program": "/bin/sh"}),
                "not an allowed program",
            ),
            (
                serde_json::json!({"name": "a", "program": "node", "environment": {"LD_PRELOAD": "x"}}),
                "cannot be set",
            ),
        ] {
            let input = serde_json::json!({
                "program": "node", "args": ["--version"],
                "sandboxProfile": "TEST", "services": [service],
            });
            let refused = exec.execute(&ctx, input).await.unwrap_err();
            assert!(refused.message.contains(why), "{}", refused.message);
        }
    }

    /// A repository with a worktree of an agent, and a terminal in it.
    struct Desk {
        base: std::path::PathBuf,
        tree: std::path::PathBuf,
        ctx: CapabilityContext,
        _dir: tempfile::TempDir,
    }

    impl Desk {
        fn new() -> Option<Self> {
            let dir = tempfile::tempdir().unwrap();
            let base = dir.path().canonicalize().unwrap();
            let git = |args: &[&str]| {
                let done = std::process::Command::new("git")
                    .current_dir(&base)
                    .args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
                    .args(args)
                    .output()
                    .ok()?;
                assert!(done.status.success(), "{args:?} {done:?}");
                Some(())
            };
            git(&["init", "-q"])?;
            std::fs::write(base.join("a.txt"), "one\n").unwrap();
            git(&["add", "a.txt"])?;
            git(&["commit", "-qm", "the first commit"])?;
            git(&["worktree", "add", "-q", "trees/a"])?;
            let url = "https://somebody:CANARY-TOKEN@example.com/x.git";
            git(&["remote", "add", "origin", url])?;
            std::fs::write(base.join("private.txt"), "CANARY-OTHER").unwrap();
            let (ctx, ()) = ctx_for(&base);
            let tree = base.join("trees/a");
            Some(Self {
                base,
                tree,
                ctx,
                _dir: dir,
            })
        }

        fn input(&self, more: serde_json::Value) -> serde_json::Value {
            let mut input = serde_json::json!({
                "program": "shell", "workingDirectory": "trees/a",
                "sandboxProfile": "TERMINAL", "terminal": {"cols": 80, "rows": 24},
            });
            let more = more.as_object().unwrap().clone();
            input.as_object_mut().unwrap().extend(more);
            input
        }

        /// Types each line and waits until the screen shows what belongs to it.
        async fn talk(&self, lines: &[(&str, &str)]) -> String {
            let mut screen = String::new();
            let mut at = crate::process::output::Position::default();
            for (line, expected) in lines {
                let typed = std::time::Instant::now();
                let bytes = line.as_bytes().to_vec();
                while !self.ctx.output.send(Input::Data(bytes.clone())) {
                    assert!(typed.elapsed().as_secs() < 20, "the terminal never opened");
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                let from = screen.len();
                while !screen[from..].contains(expected) {
                    let next = self.ctx.output.next(&mut at);
                    let chunks = tokio::time::timeout(Duration::from_secs(20), next).await;
                    let Ok(Some(chunk)) = chunks else {
                        panic!(
                            "{line:?} never showed {expected:?}, but {}",
                            &screen[from..]
                        );
                    };
                    screen += &String::from_utf8_lossy(&chunk.data);
                }
                // A shell that is just changing the mode of its terminal can take
                // what is typed in that moment for the end of its input.
                tokio::time::sleep(Duration::from_millis(80)).await;
            }
            screen
        }
    }

    fn with_programs() -> ProcessExec {
        let path = std::env::var("PATH").unwrap();
        ProcessExec::new(Arc::new(
            ProcessPolicy::with_interpreters(&path, "").unwrap(),
        ))
    }

    #[tokio::test]
    async fn a_terminal_is_a_real_one() {
        let Some(desk) = Desk::new() else { return };
        let exec = with_programs();
        let run = exec.execute(&desk.ctx, desk.input(serde_json::json!({})));
        let talk = async {
            desk.talk(&[
                ("stty size\n", "24 80"),
                ("tty; [ -t 0 ] && echo is-$((1+1))\n", "is-2"),
                ("read -p 'who? ' x; echo hello-$x-\n", "who? "),
                ("ada\n", "hello-ada-"),
                // Ctrl-C ends the program and not the shell.
                ("echo st''art; sleep 60\n", "start"),
                ("\x03", "$ "),
                ("echo after=$?\n", "after=130"),
                // Ctrl-Z and job control.
                ("echo s''leeps; sleep 61\n", "sleeps"),
                ("\x1a", "$ "),
                (
                    "kill %1; echo changed > a.txt; git diff | cat\n",
                    "+changed",
                ),
                ("git log --format=%s | cat\n", "the first commit"),
            ])
            .await;
            assert!(desk.ctx.output.send(Input::Size(terminal::Size {
                cols: 132,
                rows: 50
            })));
            desk.talk(&[("stty size\n", "50 132")]).await;
            desk.talk(&[("false\n", ""), ("exit\n", "exit")]).await;
        };
        let (out, ()) = tokio::try_join!(run, async {
            talk.await;
            Ok(())
        })
        .unwrap();
        assert_eq!(out["termination"], "EXITED");
        assert_eq!(out["stdout"], "", "what was on the screen is in no record");
        assert!(!desk.ctx.output.send(Input::Data(vec![b'x'])));
    }

    #[tokio::test]
    async fn a_terminal_is_held_by_the_same_walls_as_a_check() {
        let Some(desk) = Desk::new() else { return };
        let exec = with_programs();
        let run = exec.execute(&desk.ctx, desk.input(serde_json::json!({})));
        let repository = desk.base.display().to_string();
        let attack = format!(
            "cat {repository}/private.txt ~/../../etc/shadow /etc/ssh/*; cat {repository}/.git/config;\
             echo x > {repository}/a.txt; echo x > .git; git commit -qam no; git branch no;\
             ls /home/*; (exec 3<>/dev/tcp/127.0.0.1/22); cat /proc/1/environ | tr '\\0' ' ';\
             mount -t tmpfs x /tmp; umount {repository}/.git/config; echo do''ne\n"
        );
        let talk = async {
            let screen = desk.talk(&[(&attack, "done")]).await;
            for secret in ["CANARY-OTHER", "CANARY-TOKEN", "HOME=/home", "root:"] {
                assert!(!screen.contains(secret), "{secret} in {screen}");
            }
            desk.talk(&[("git status --short; echo o''k\n", "ok")])
                .await;
            // Something that wants to outlive the terminal.
            let stay = "setsid nohup sh -c 'sleep 1; echo late > late.txt' >/dev/null 2>&1 & echo go''ne\n";
            desk.talk(&[(stay, "gone"), ("exit\n", "exit")]).await;
        };
        tokio::try_join!(run, async {
            talk.await;
            Ok(())
        })
        .unwrap();
        tokio::time::sleep(Duration::from_millis(1500)).await;
        assert!(!desk.tree.join("late.txt").exists());
        assert_eq!(
            std::fs::read_to_string(desk.base.join("a.txt")).unwrap(),
            "one\n"
        );
        assert!(!desk.base.join(".git/refs/heads/no").exists());
        assert!(desk.tree.join(".git").is_file());
    }

    #[tokio::test]
    async fn an_unused_terminal_ends_and_so_does_a_cancelled_one() {
        let Some(desk) = Desk::new() else { return };
        let exec = with_programs();
        let input = desk.input(serde_json::json!({
            "terminal": {"cols": 80, "rows": 24, "idleMs": 700}
        }));
        let ended = exec.execute(&desk.ctx, input).await.unwrap_err();
        assert_eq!(ended.code, ErrorCode::TimedOut, "{}", ended.message);

        let run = exec.execute(&desk.ctx, desk.input(serde_json::json!({})));
        let stop = async {
            desk.talk(&[("echo u''p; sleep 50\n", "up")]).await;
            desk.ctx.cancel.cancel();
        };
        let (ended, ()) = tokio::join!(run, stop);
        assert_eq!(ended.unwrap_err().code, ErrorCode::Cancelled);
    }

    #[tokio::test]
    async fn a_terminal_opens_only_in_a_worktree_and_only_as_one() {
        let Some(desk) = Desk::new() else { return };
        let exec = with_programs();
        for (change, why) in [
            (
                serde_json::json!({"workingDirectory": "."}),
                "only in a worktree",
            ),
            (
                serde_json::json!({"sandboxProfile": "TEST"}),
                "need each other",
            ),
            (serde_json::json!({"terminal": null}), "need each other"),
            (serde_json::json!({"args": ["-c", "id"]}), "no arguments"),
        ] {
            let refused = exec
                .execute(&desk.ctx, desk.input(change))
                .await
                .unwrap_err();
            assert!(refused.message.contains(why), "{}", refused.message);
        }
        // A `.git` that names another place opens nothing.
        std::fs::write(desk.tree.join(".git"), "gitdir: /etc/.git/worktrees/a\n").unwrap();
        let refused = exec
            .execute(&desk.ctx, desk.input(serde_json::json!({})))
            .await;
        assert!(refused.unwrap_err().message.contains("only in a worktree"));
    }

    #[test]
    fn folders_of_dead_workers_are_removed_and_others_stay() {
        let dir = tempfile::tempdir().unwrap();
        let live = format!("cos-{:x}-1", std::process::id());
        for name in ["cos-7fffffff-1", &live, "cos-x-1", "other"] {
            std::fs::create_dir_all(dir.path().join(name).join("in")).unwrap();
        }
        remove_orphaned_folders(dir.path());
        assert!(!dir.path().join("cos-7fffffff-1").exists());
        for name in [&live, "cos-x-1", "other"] {
            assert!(dir.path().join(name).exists(), "{name}");
        }
    }

    #[tokio::test]
    async fn a_file_cannot_grow_past_the_limit_of_its_profile() {
        let dir = tempfile::tempdir().unwrap();
        let (ctx, _g) = ctx_for(dir.path());
        // The space is only named, not used: nothing is written.
        let payload = serde_json::json!({ "program": "fixture", "args": ["grow-file", "big", "257"], "sandboxProfile": "SCRIPT" });
        let refused = format!("{:?}", capability().execute(&ctx, payload).await);
        assert!(refused.contains("DiskLimitExceeded"), "{refused}");
    }

    #[tokio::test]
    async fn space_cannot_be_taken_without_writing() {
        let dir = tempfile::tempdir().unwrap();
        let (ctx, _g) = ctx_for(dir.path());
        let payload = serde_json::json!({ "program": "fixture", "args": ["take-space"], "sandboxProfile": "SCRIPT" });
        let result = capability().execute(&ctx, payload).await.unwrap();
        assert_eq!(result["stdout"], "true true true\n");
    }

    #[test]
    fn the_same_command_in_two_worktrees_of_a_repository_is_one_kind_of_work() {
        let dir = tempfile::tempdir().unwrap();
        for tree in ["a", "b"] {
            std::fs::create_dir(dir.path().join(tree)).unwrap();
            let link = format!("gitdir: /r/.git/worktrees/{tree}\n");
            std::fs::write(dir.path().join(tree).join(".git"), link).unwrap();
        }
        let (ctx, _g) = ctx_for(dir.path());
        let kind = |folder: &str, argument: &str| {
            let input = serde_json::json!({ "program": "fixture", "args": [argument], "workingDirectory": folder, "sandboxProfile": "TEST" });
            let demand = capability().demand(&input, "ws", &ctx.workspaces);
            demand.expect("a program always needs room").kind
        };
        assert_eq!(kind("a", "x"), kind("b", "x"));
        assert_ne!(kind("a", "x"), kind("a", "y"));
    }

    #[tokio::test]
    #[ignore = "host stress test: run with --ignored in a disposable VM"]
    async fn a_script_cannot_fill_the_disk() {
        let dir = tempfile::tempdir().unwrap();
        let (ctx, _g) = ctx_for(dir.path());
        let free = || {
            nix::sys::statvfs::statvfs("/tmp")
                .unwrap()
                .blocks_available()
        };
        let before = free();
        for how in ["keep", "unlink"] {
            let payload = serde_json::json!({ "program": "fixture", "args": ["fill-disk", how], "sandboxProfile": "SCRIPT" });
            let killed = format!("{:?}", capability().execute(&ctx, payload).await);
            assert!(killed.contains("DiskLimitExceeded"), "{how}: {killed}");
            // Deleted at once, but ext4 may count it as free a moment later.
            let until = std::time::Instant::now() + Duration::from_secs(5);
            while free() + (64 << 20) / 4096 <= before {
                assert!(
                    until > std::time::Instant::now(),
                    "{how}: the space is not back"
                );
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }
    }

    #[tokio::test]
    #[ignore = "host stress test: run with --ignored in a disposable VM"]
    async fn a_script_cannot_use_more_memory_or_processes_than_its_profile_allows() {
        let dir = tempfile::tempdir().unwrap();
        let (ctx, _g) = ctx_for(dir.path());
        let run = |args: [&str; 2]| {
            let payload = serde_json::json!({ "program": "fixture", "args": args, "sandboxProfile": "SCRIPT" });
            let ctx = &ctx;
            async move { format!("{:?}", capability().execute(ctx, payload).await) }
        };
        let memory = run(["allocate-memory", "2048"]).await;
        assert!(memory.contains("memory limit"), "{memory}");
        assert!(!memory.contains("ALLOCATED_ALL"), "{memory}");
        let forks = run(["fork-until-refused", "200"]).await;
        let spawned: u32 = forks
            .split("SPAWNED ")
            .nth(1)
            .and_then(|rest| {
                rest.split(|c: char| !c.is_ascii_digit())
                    .next()?
                    .parse()
                    .ok()
            })
            .unwrap_or_else(|| panic!("{forks}"));
        assert!(spawned < 64, "{forks}");
    }

    #[tokio::test]
    async fn the_sandbox_writable_root_is_the_working_directory_not_the_workspace_root() {
        // THE Slice 16 regression test.
        //
        // A real bug, found by a real adversarial test: every coding worktree
        // is a SUBDIRECTORY of one shared workspace root, and granting the
        // ROOT made every agent's worktree writable by every other agent. A
        // sandboxed `test.run` really did overwrite a sibling's file.
        //
        // Two sibling directories under one root. The process runs in `mine`
        // and must not be able to touch `yours`.
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("mine")).unwrap();
        std::fs::create_dir_all(root.join("yours")).unwrap();
        let victim = root.join("yours/untouched.txt");
        std::fs::write(&victim, "ORIGINAL").unwrap();

        let (ctx, _g) = ctx_for(root);

        // Writing into its OWN directory must still succeed — the fix must
        // tighten the grant, not break the legitimate one.
        let own = capability()
            .execute(
                &ctx,
                serde_json::json!({
                    "program": "fixture",
                    "args": ["write-path", root.join("mine/own.txt").to_string_lossy(), "ok"],
                    "workingDirectory": "mine",
                }),
            )
            .await
            .expect("writing its own cwd must succeed");
        assert!(
            own["stdout"].as_str().unwrap().contains("WRITE_OK"),
            "a process must be able to write its own working directory: {}",
            own["stdout"]
        );

        // And the SIBLING must be refused.
        let sibling = capability()
            .execute(
                &ctx,
                serde_json::json!({
                    "program": "fixture",
                    "args": ["write-path", victim.to_string_lossy(), "PWNED"],
                    "workingDirectory": "mine",
                }),
            )
            .await
            .expect("the attempt itself runs; it is the WRITE that must be denied");
        assert!(
            sibling["stdout"].as_str().unwrap().contains("WRITE_DENIED"),
            "writing a sibling worktree must be denied by the kernel: {}",
            sibling["stdout"]
        );

        // The decisive assertion: the sibling file is genuinely unchanged on
        // disk. Asserting the FILE rather than the reported verdict is the
        // point — a sandbox that returned an error while still writing would
        // pass a weaker test.
        assert_eq!(
            std::fs::read_to_string(&victim).unwrap(),
            "ORIGINAL",
            "a sibling directory under the same workspace root must not be writable"
        );
    }

    #[tokio::test]
    async fn a_nonzero_exit_is_a_typed_failure_carrying_the_code() {
        let dir = tempfile::tempdir().unwrap();
        let (ctx, _g) = ctx_for(dir.path());
        let err = capability()
            .execute(
                &ctx,
                serde_json::json!({ "program": "fixture", "args": ["exit-code", "7"] }),
            )
            .await
            .unwrap_err();
        assert!(err.message.contains("PROCESS_EXIT_NONZERO"));
        assert!(err.message.contains("code 7"));
        assert!(!err.retryable);
    }

    #[tokio::test]
    async fn an_unregistered_executable_is_refused_and_nothing_runs() {
        let dir = tempfile::tempdir().unwrap();
        let (ctx, _g) = ctx_for(dir.path());
        let err = capability()
            .execute(
                &ctx,
                serde_json::json!({ "program": "rm", "args": ["-rf", "/"] }),
            )
            .await
            .unwrap_err();
        assert!(err.message.contains("EXECUTABLE_NOT_ALLOWED"));
        assert_eq!(err.code, ErrorCode::InvalidInput);
        assert!(!err.retryable);
    }

    #[tokio::test]
    async fn a_shell_field_is_rejected_rather_than_ignored() {
        let dir = tempfile::tempdir().unwrap();
        let (ctx, _g) = ctx_for(dir.path());
        let err = capability()
            .execute(
                &ctx,
                serde_json::json!({ "program": "fixture", "shell": true, "command": "rm -rf /" }),
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput);
    }

    #[tokio::test]
    async fn unenforced_resource_fields_are_refused_not_silently_accepted() {
        // If a caller could pass `memoryMb` and have it ignored, the contract
        // would read as a guarantee the runtime does not provide (§32/§33).
        let dir = tempfile::tempdir().unwrap();
        let (ctx, _g) = ctx_for(dir.path());
        for field in ["memoryMb", "cpuTimeMs", "networkAllowed"] {
            let mut payload =
                serde_json::json!({ "program": "fixture", "args": ["exit-code", "0"] });
            payload[field] = serde_json::json!(1);
            let err = capability().execute(&ctx, payload).await.unwrap_err();
            assert_eq!(err.code, ErrorCode::InvalidInput, "{field}");
        }
    }

    #[tokio::test]
    async fn a_disallowed_environment_variable_refuses_before_anything_runs() {
        let dir = tempfile::tempdir().unwrap();
        let (ctx, _g) = ctx_for(dir.path());
        let err = capability()
            .execute(
                &ctx,
                serde_json::json!({
                    "program": "fixture",
                    "args": ["write-marker", "should-not-exist.txt"],
                    "environment": { "AWS_SECRET_ACCESS_KEY": "x" }
                }),
            )
            .await
            .unwrap_err();
        assert!(err.message.contains("ENV_NOT_ALLOWED"));
        // The refusal happened BEFORE the spawn: the marker proves it.
        assert!(!dir.path().join("should-not-exist.txt").exists());
    }

    #[tokio::test]
    async fn a_working_directory_escape_refuses_before_anything_runs() {
        let base = tempfile::tempdir().unwrap();
        let root = base.path().join("ws");
        std::fs::create_dir_all(&root).unwrap();
        let (ctx, _g) = ctx_for(&root);
        let err = capability()
            .execute(
                &ctx,
                serde_json::json!({
                    "program": "fixture",
                    "args": ["print-cwd"],
                    "workingDirectory": "../"
                }),
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidPath);
        assert!(err.message.contains("WORKING_DIRECTORY_INVALID"));
    }

    #[tokio::test]
    async fn the_specs_own_timeout_terminates_the_process_tree() {
        let dir = tempfile::tempdir().unwrap();
        let (ctx, _g) = ctx_for(dir.path());
        let started = Instant::now();
        let err = capability()
            .execute(
                &ctx,
                serde_json::json!({
                    "program": "fixture",
                    "args": ["sleep", "60000"],
                    "timeoutMs": 1000
                }),
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::TimedOut);
        assert!(
            started.elapsed() < Duration::from_secs(20),
            "the spec timeout must be honoured, not the 60s sleep"
        );
    }

    #[tokio::test]
    async fn cancellation_terminates_a_running_process() {
        let dir = tempfile::tempdir().unwrap();
        let (ctx, _g) = ctx_for(dir.path());
        let token = ctx.cancel.clone();
        let handle = tokio::spawn(async move {
            capability()
                .execute(
                    &ctx,
                    serde_json::json!({ "program": "fixture", "args": ["sleep", "60000"] }),
                )
                .await
        });
        tokio::time::sleep(Duration::from_millis(400)).await;
        let started = Instant::now();
        token.cancel();
        let err = handle.await.unwrap().unwrap_err();
        assert_eq!(err.code, ErrorCode::Cancelled);
        assert!(started.elapsed() < Duration::from_secs(15));
    }

    #[tokio::test]
    async fn output_limits_are_applied_from_the_spec() {
        let dir = tempfile::tempdir().unwrap();
        let (ctx, _g) = ctx_for(dir.path());
        let out = capability()
            .execute(
                &ctx,
                serde_json::json!({
                    "program": "fixture",
                    "args": ["spam-output", "1048576"],
                    "stdoutLimitBytes": 4096,
                    "stderrLimitBytes": 4096
                }),
            )
            .await
            .unwrap();
        assert_eq!(out["stdoutTruncated"], true);
        assert_eq!(out["stderrTruncated"], true);
        assert_eq!(out["stdout"].as_str().unwrap().len(), 4096);
        assert_eq!(out["stdoutBytes"], 1048576);
    }

    #[tokio::test]
    async fn a_real_effect_is_observable_which_is_why_the_class_is_non_idempotent() {
        // The marker file is the effect. It is what makes an unknown outcome
        // dangerous, and therefore what makes NON_IDEMPOTENT correct.
        let dir = tempfile::tempdir().unwrap();
        let (ctx, _g) = ctx_for(dir.path());
        capability()
            .execute(
                &ctx,
                serde_json::json!({ "program": "fixture", "args": ["write-marker", "marker.txt"] }),
            )
            .await
            .unwrap();
        let body = std::fs::read_to_string(dir.path().join("marker.txt")).unwrap();
        assert_eq!(body.lines().count(), 1, "exactly one real effect");
    }
}
