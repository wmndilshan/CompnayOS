//! The Linux sandbox backend (§23/§68-§71).
//!
//! ## What this does, in one sentence
//!
//! It prepares a Landlock ruleset and a cgroup in the PARENT, then installs
//! them — plus a fresh network namespace — inside the child between `fork` and
//! `exec`, so the program that finally runs has never, for one instruction,
//! existed unconfined.
//!
//! ## Why it is a `pre_exec` hook and not a wrapper process
//!
//! Slice 13 established real process-group supervision: `setsid` makes the
//! child a group leader, `killpg` reaches the whole tree, `PR_SET_PDEATHSIG`
//! covers a worker crash, and the exit status the supervisor reports is the
//! program's own. Inserting `bwrap` (or any helper) as the direct child would
//! put a foreign process at the head of that group, so exit codes, signal
//! attribution and termination would all have to be re-derived through it.
//!
//! Landlock, cgroup membership and `unshare` are all applicable to the current
//! process, so they compose with that design instead of displacing it: the
//! same `pre_exec` hook that already calls `setsid` now also confines. The
//! supervisor keeps every guarantee it had, and the child gains isolation.
//!
//! ## The `pre_exec` contract
//!
//! Code between `fork` and `exec` in a multi-threaded process may only call
//! async-signal-safe functions: the child has one thread but inherits every
//! lock the other threads held at fork time, so allocating or taking a mutex
//! can deadlock forever. Everything expensive therefore happens in the parent
//! — path resolution, ruleset construction, cgroup creation, string formatting
//! — and the hook itself performs only bare syscalls on values prepared ahead
//! of time.
//!
//! ## Ordering inside the hook, and why it is this order
//!
//! 1. `setsid` — process group first, so termination works even if a later
//!    step fails and the child lingers.
//! 2. `PR_SET_PDEATHSIG` — worker-crash coverage, likewise early.
//! 3. join the cgroup — BEFORE the network namespace, because writing to
//!    `cgroup.procs` requires access to the cgroup filesystem as the real
//!    user, and before `exec` so the limits bind the program itself.
//! 4. `unshare(CLONE_NEWUSER|CLONE_NEWNET|CLONE_NEWPID)` — after the cgroup join, because
//!    entering a user namespace changes which uid the kernel credits for the
//!    cgroup write.
//! 5. `landlock_restrict_self` — LAST. Landlock is irreversible and would
//!    otherwise deny the `/proc` and cgroup writes the earlier steps need.

use std::io;
use std::os::unix::ffi::OsStrExt;
use std::path::PathBuf;
use std::sync::Arc;

use tokio::process::Command;

use super::calls;
use super::cpu::CpuLimit;
use super::detect;
use super::landlock;
use super::network;
use super::pidns;
use super::resources::SandboxCgroup;
use super::types::{SandboxCapabilities, SandboxError, SandboxPolicy};

/// A prepared sandbox: everything allocated in the parent, ready to be
/// installed into a child.
///
/// Holding this value holds the cgroup open. Dropping it removes the cgroup,
/// which is what makes teardown automatic on every path including a panic.
pub struct PreparedSandbox {
    ruleset: landlock::Ruleset,
    /// Before the group, so that it lets go before the group is removed.
    cpu: Option<CpuLimit>,
    cgroup: Option<SandboxCgroup>,
    /// NUL-terminated `cgroup.procs` path, pre-formatted because the hook may
    /// not allocate.
    cgroup_procs: Option<Vec<u8>>,
    uid: u32,
    gid: u32,
    isolate_network: bool,
    /// Where the sandbox hands out its proxy socket. See [`super::gate`].
    gate: Option<std::os::fd::OwnedFd>,
    /// NUL-terminated source and target, for the same reason.
    read_only_mounts: Vec<(Vec<u8>, Vec<u8>)>,
    /// The limits this sandbox was built to enforce, kept so they can be
    /// re-verified immediately before a child is spawned.
    ///
    /// See [`PreparedSandbox::assert_limits_still_in_force`] for why verifying
    /// once at creation is not sufficient.
    memory_max_bytes: Option<u64>,
    max_processes: Option<u32>,
    /// The largest file the program may make.
    file_max_bytes: Option<u64>,
}

/// Names the mechanisms in force without printing the ruleset fd or the
/// cgroup's absolute path — a log line should not publish this machine's
/// layout (§80).
impl std::fmt::Debug for PreparedSandbox {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PreparedSandbox")
            .field("filesystem_confined", &true)
            .field("network_isolated", &self.isolate_network)
            .field("resource_limited", &self.cgroup.is_some())
            .finish()
    }
}

impl PreparedSandbox {
    /// How many times the kernel OOM-killed inside this sandbox. Zero when no
    /// memory limit was requested.
    pub fn oom_kill_count(&self) -> u64 {
        self.cgroup.as_ref().map_or(0, |c| c.oom_kill_count())
    }

    /// How many forks the kernel refused for exceeding `pids.max`.
    pub fn pids_max_events(&self) -> u64 {
        self.cgroup.as_ref().map_or(0, |c| c.pids_max_events())
    }

    /// Test observability: the residue and tree-kill tests read these to
    /// assert against the KERNEL's own state rather than against a pid scan.
    /// Not called by the shipped binary, which has no reason to inspect a
    /// sandbox it is about to drop.
    #[cfg_attr(not(test), allow(dead_code))]
    /// How many tasks are alive in this sandbox's cgroup, read from the
    /// kernel's own `cgroup.procs`.
    ///
    /// This is the race-free way to ask "did anything survive": a pid scan can
    /// miss a process that forks during the sweep, and a pid that has been
    /// reused answers about a different process entirely. Zero when no cgroup
    /// was created, which callers must not read as "nothing is running".
    pub fn live_task_count(&self) -> usize {
        self.cgroup.as_ref().map_or(0, |c| c.live_task_count())
    }

    #[cfg_attr(not(test), allow(dead_code))]
    /// This sandbox's cgroup directory, for a residue check after teardown.
    pub fn cgroup_path(&self) -> Option<PathBuf> {
        self.cgroup.as_ref().map(|c| c.path().to_path_buf())
    }

    /// Re-reads this sandbox's limits from the kernel and refuses if any is no
    /// longer in force.
    ///
    /// ## Why verifying at creation is not enough
    ///
    /// A cgroup leaf's `memory.max` and `pids.max` only exist while the PARENT
    /// slice enables the corresponding controller in its
    /// `cgroup.subtree_control`. That slice is managed by systemd, and systemd
    /// rewrites `subtree_control` whenever it reconciles the unit — which can
    /// happen at any time, including between this sandbox being built and the
    /// child being spawned. When a controller is disabled, the leaf's interface
    /// files are DESTROYED, taking the configured limit with them; when it is
    /// re-enabled they reappear at their defaults (`max`, i.e. unlimited).
    ///
    /// This was not theoretical. It was reproduced repeatedly on this host: a
    /// sandbox created with `pids.max=12` was observed at spawn time with no
    /// `pids.*` files at all, and the process inside it went on to fork 200
    /// children — the limit was simply gone, while every earlier check had
    /// passed. Creation-time verification cannot see this, because the loss
    /// happens after it returns.
    ///
    /// So the limits are checked again HERE, at the last possible moment before
    /// a child exists, and a failure is fatal: the caller gets an error and no
    /// process is spawned. This is the fail-closed rule applied to a window
    /// that was previously unguarded.
    pub fn assert_limits_still_in_force(&self) -> Result<(), SandboxError> {
        let Some(cgroup) = &self.cgroup else {
            // No cgroup was requested, so there is no limit to lose.
            return Ok(());
        };
        cgroup.verify_limits_in_force(self.memory_max_bytes, self.max_processes)
    }

    /// Kills every task in the cgroup. A backstop behind the supervisor's
    /// `killpg`, closing the case of a descendant that left the process group.
    /// The kernel's list of the processes inside.
    pub fn member_list(&self) -> Option<PathBuf> {
        let path = self.cgroup_procs.as_ref()?.strip_suffix(b"\0")?;
        Some(PathBuf::from(std::ffi::OsStr::from_bytes(path)))
    }

    /// Where the kernel counts what this sandbox uses.
    pub fn accounts(&self) -> Option<PathBuf> {
        self.cgroup.as_ref().map(|c| c.path().to_path_buf())
    }

    /// Stops everything inside until it is called with `false`.
    pub fn hold(&self, still: bool) {
        if let Some(cpu) = &self.cpu {
            cpu.hold(still);
        }
    }

    /// Whether it stands still because it was made to.
    pub fn is_held(&self) -> bool {
        self.cpu.as_ref().is_some_and(CpuLimit::is_held)
    }

    pub fn has_gate(&self) -> bool {
        self.gate.is_some()
    }

    /// The most memory it has held, and the processor time it has used so far.
    pub fn used(&self) -> (u64, f64) {
        self.cgroup.as_ref().map_or((0, 0.0), |c| c.used())
    }

    pub fn kill_all(&self) {
        if let Some(cgroup) = &self.cgroup {
            cgroup.kill_all();
        }
    }

    /// Gives the program a proxy that `end` of a [`super::gate`] answers for.
    pub fn open_gate(&mut self, end: std::os::fd::OwnedFd) {
        self.gate = Some(end);
    }

    /// Installs this sandbox into `command`'s future child.
    ///
    /// After this call the command CANNOT spawn an unconfined process: if any
    /// step of the hook fails it returns an error, `pre_exec` propagates it,
    /// and the child `_exit`s without ever reaching `exec`. There is no branch
    /// in the hook that continues on failure.
    pub fn install(&self, command: &mut Command) {
        self.install_with(command, false);
    }

    /// The same for a program whose stdin is its terminal.
    pub fn install_on_terminal(&self, command: &mut Command) {
        self.install_with(command, true);
    }

    fn install_with(&self, command: &mut Command, terminal: bool) {
        let ruleset_fd = self.ruleset.raw_fd();
        let cgroup_procs = self.cgroup_procs.clone();
        let uid = self.uid;
        let gid = self.gid;
        let isolate_network = self.isolate_network;
        // Stays open until after the start: this value outlives it.
        let gate = self.gate.as_ref().map(std::os::fd::AsRawFd::as_raw_fd);
        let mounts = self.read_only_mounts.clone();
        let file_max = self.file_max_bytes;

        // SAFETY: every call below is async-signal-safe. No allocation, no
        // locking, no libc facility that takes one — `cgroup_procs` is a
        // pre-built byte vector captured by move, read but never grown.
        unsafe {
            command.pre_exec(move || {
                // 1. Own session and process group (Slice 13, unchanged).
                if libc::setsid() < 0 {
                    return Err(io::Error::last_os_error());
                }
                // 2. Die with the worker (Slice 13, unchanged).
                if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL, 0, 0, 0) != 0 {
                    return Err(io::Error::last_os_error());
                }
                // 3. Join the cgroup, so memory and pid ceilings bind the
                //    program from its very first instruction.
                if let Some(path) = &cgroup_procs {
                    write_self_pid_to(path)?;
                }
                //    Both limits of a kind: the program cannot raise them again.
                if let Some(bytes) = file_max {
                    let limit = libc::rlimit {
                        rlim_cur: bytes,
                        rlim_max: bytes,
                    };
                    if libc::setrlimit(libc::RLIMIT_FSIZE, &limit) != 0 {
                        return Err(io::Error::last_os_error());
                    }
                }
                //    The people at this machine come first. For a limit there is
                //    the processor share; this is only courtesy, so it may fail.
                libc::setpriority(libc::PRIO_PROCESS, 0, 10);
                // 4. Empty network namespace, and a PID namespace so the
                //    program cannot signal anything outside its own sandbox.
                if isolate_network {
                    network::enter_isolated_namespaces(uid, gid, &mounts)
                        .map_err(io::Error::from_raw_os_error)?;
                    pidns::continue_in_new_pid_namespace().map_err(io::Error::from_raw_os_error)?;
                }
                if let Some(to_worker) = gate {
                    super::gate::listen_inside(to_worker).map_err(io::Error::from_raw_os_error)?;
                }
                //    A session inside the sandbox, or the terminal would name a
                //    process group that nobody in there can see.
                if terminal && (libc::setsid() < 0 || libc::ioctl(0, libc::TIOCSCTTY, 0) != 0) {
                    return Err(io::Error::last_os_error());
                }
                // 5. Landlock, irreversible, last.
                landlock::restrict_self(ruleset_fd).map_err(io::Error::from_raw_os_error)?;
                calls::refuse_bulk_allocation().map_err(io::Error::from_raw_os_error)?;
                Ok(())
            });
        }
    }
}

/// Writes "0\n" to a `cgroup.procs` file — "0" means "the calling process",
/// so no pid needs formatting.
///
/// Async-signal-safe: `open`, `write`, `close` only.
fn write_self_pid_to(path: &[u8]) -> Result<(), io::Error> {
    let fd = unsafe { libc::open(path.as_ptr() as *const libc::c_char, libc::O_WRONLY) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    let buf = b"0\n";
    let written = unsafe { libc::write(fd, buf.as_ptr() as *const libc::c_void, buf.len()) };
    let err = if written < 0 {
        Some(io::Error::last_os_error())
    } else {
        None
    };
    unsafe { libc::close(fd) };
    match err {
        Some(e) => Err(e),
        None => Ok(()),
    }
}

/// The sandbox abstraction the runtime programs against (§23).
///
/// One implementation exists — [`LinuxSandboxBackend`]. The trait is here
/// because the fail-closed test needs a backend that genuinely cannot start,
/// and because a future non-Linux backend must not be able to skip
/// [`Self::capabilities`]. It is deliberately NOT a plugin system: there is no
/// registry, no dynamic selection and no configuration that picks a backend.
pub trait SandboxBackend: Send + Sync {
    /// What this backend can really enforce on this host.
    fn capabilities(&self) -> SandboxCapabilities;

    /// Prepares a sandbox for one execution, or refuses.
    ///
    /// A refusal means nothing was started and nothing will be: the caller has
    /// no way to obtain a child process from a failed prepare.
    fn prepare(
        &self,
        policy: &SandboxPolicy,
        sandbox_id: &str,
    ) -> Result<PreparedSandbox, SandboxError>;
}

/// The real backend: Landlock + network namespace + cgroup v2.
#[derive(Debug, Clone)]
pub struct LinuxSandboxBackend {
    capabilities: SandboxCapabilities,
    cgroup_parent: Option<PathBuf>,
}

impl LinuxSandboxBackend {
    /// Builds a backend from the host's real, probed capabilities.
    pub fn detect() -> Self {
        let support = detect::detect();
        Self {
            capabilities: support.capabilities,
            cgroup_parent: support.cgroup_parent.clone(),
        }
    }

    /// A shared handle, since the backend is immutable after detection.
    pub fn shared() -> Arc<dyn SandboxBackend> {
        Arc::new(Self::detect())
    }
}

/// The Linux backend expressed in the portable vocabulary (Slice 16 Phase B/D).
///
/// This is a mapping, not a second implementation: the capabilities it reports
/// are derived from the SAME probe results [`SandboxBackend::capabilities`]
/// returns, so the two views can never disagree about what this host enforces.
impl super::isolation::ProcessIsolationBackend for LinuxSandboxBackend {
    fn backend_id(&self) -> &'static str {
        "linux"
    }

    fn isolation_capabilities(&self) -> super::isolation::IsolationCapabilities {
        super::isolation::IsolationCapabilities::from_linux(self.capabilities)
    }
}

impl SandboxBackend for LinuxSandboxBackend {
    fn capabilities(&self) -> SandboxCapabilities {
        self.capabilities
    }

    fn prepare(
        &self,
        policy: &SandboxPolicy,
        sandbox_id: &str,
    ) -> Result<PreparedSandbox, SandboxError> {
        /* --- refuse before doing anything, if the host cannot comply ---- */
        // This is the fail-closed gate (§5/§43/§44/§62/§63). It runs FIRST, so
        // a host missing a mechanism never reaches the point of having a child
        // to run. There is no downgrade branch anywhere below.
        //
        // Slice 16 routes it through the PORTABLE reconciliation
        // (`ProcessIsolationBackend::plan`) so that every backend — this one and
        // every future one — implements the fail-closed rule identically rather
        // than each re-deriving it. The capability-level check below is kept as
        // well: it names the missing MECHANISM, which is what an operator on
        // this host needs, where the portable refusal names the CONTROL.
        {
            use super::isolation::ProcessIsolationBackend as _;
            self.plan(policy)
                .map_err(|e| SandboxError::Unavailable(e.to_string()))?;
        }
        let missing = policy.required_capabilities().unmet_by(self.capabilities);
        if !missing.is_empty() {
            return Err(SandboxError::Unavailable(format!(
                "this host cannot enforce: {}",
                missing.join(", ")
            )));
        }

        /* --- filesystem ------------------------------------------------- */
        let abi = self.capabilities.landlock_abi;
        let mut ruleset = landlock::Ruleset::create(abi)
            .map_err(|e| SandboxError::SetupFailed(format!("landlock ruleset: {e}")))?;

        // Read-only grants first. A path that vanished between detection and
        // now is a real error, not a skip — the caller learns the sandbox
        // could not be built rather than getting one that silently denies the
        // toolchain.
        for grant in &policy.filesystem.readable_paths {
            // Two things must both be right here. The mask must match the
            // OBJECT (a regular file cannot carry READ_DIR — naming it makes
            // the kernel reject the rule with EINVAL), and it must match the
            // grant's declared ACCESS (/dev needs write, or a child that
            // discards its output through Stdio::null() cannot spawn at all).
            let access = landlock::access_for_grant(&grant.path, grant.access);
            ruleset.allow(&grant.path, access).map_err(|e| {
                SandboxError::SetupFailed(format!(
                    "granting access to {}: {e}",
                    grant.path.display()
                ))
            })?;
        }

        // The single writable root. Everything the sandbox may modify is
        // beneath this one path, and no other workspace is named anywhere in
        // this ruleset — which is precisely why two workspaces cannot see each
        // other.
        ruleset
            .allow(&policy.filesystem.writable_root, landlock::access_full(abi))
            .map_err(|e| {
                SandboxError::SetupFailed(format!(
                    "granting write access to the workspace root {}: {e}",
                    policy.filesystem.writable_root.display()
                ))
            })?;

        // Additional READ-ONLY roots (a worktree's main repository .git).
        for extra in &policy.filesystem.additional_readable_roots {
            ruleset
                .allow(extra, landlock::ACCESS_READ_EXECUTE)
                .map_err(|e| {
                    SandboxError::SetupFailed(format!(
                        "granting read access to {}: {e}",
                        extra.display()
                    ))
                })?;
        }

        // Additional writable roots, where one subtree cannot express the
        // operation (today: `git worktree add`, which must write both the new
        // worktree and the main repository's .git/worktrees entry).
        for extra in &policy.filesystem.additional_writable_roots {
            ruleset
                .allow(extra, landlock::access_full(abi))
                .map_err(|e| {
                    SandboxError::SetupFailed(format!(
                        "granting write access to {}: {e}",
                        extra.display()
                    ))
                })?;
        }

        let terminated = |path: &std::path::Path| {
            let mut bytes = path.as_os_str().as_encoded_bytes().to_vec();
            bytes.push(0);
            bytes
        };
        let mut read_only_mounts = Vec::new();
        for (source, target) in &policy.filesystem.read_only_mounts {
            ruleset
                .allow(source, landlock::read_access_for(source))
                .map_err(|e| {
                    SandboxError::SetupFailed(format!(
                        "granting read access to {}: {e}",
                        source.display()
                    ))
                })?;
            read_only_mounts.push((terminated(source), terminated(target)));
        }

        /* --- resources -------------------------------------------------- */
        let limited = policy.memory_max_bytes.is_some()
            || policy.max_processes.is_some()
            || policy.cpu_millis.is_some();
        let cgroup = if limited {
            let parent = self.cgroup_parent.as_ref().ok_or_else(|| {
                SandboxError::Unavailable(
                    "resource limits were requested but no delegated cgroup subtree exists"
                        .to_string(),
                )
            })?;
            Some(SandboxCgroup::create(
                parent,
                sandbox_id,
                policy.memory_max_bytes,
                policy.max_processes,
            )?)
        } else {
            None
        };
        let cpu = match (&cgroup, policy.cpu_millis) {
            (Some(group), Some(millis)) => Some(
                CpuLimit::start(group.path(), f64::from(millis) / 1000.0)
                    .map_err(SandboxError::SetupFailed)?,
            ),
            _ => None,
        };
        let cgroup_procs = cgroup.as_ref().map(|c| terminated(&c.procs_file()));

        Ok(PreparedSandbox {
            ruleset,
            cpu,
            cgroup,
            cgroup_procs,
            uid: unsafe { libc::getuid() },
            gid: unsafe { libc::getgid() },
            isolate_network: true,
            gate: None,
            read_only_mounts,
            memory_max_bytes: policy.memory_max_bytes,
            max_processes: policy.max_processes,
            file_max_bytes: policy.disk_max_bytes,
        })
    }
}

/// A backend that always refuses, used to prove the fail-closed path (§44).
///
/// This is NOT a mock sandbox: it never claims to isolate anything and it
/// cannot produce a child. It exists because "the child never runs when the
/// sandbox cannot be established" is a security property that can only be
/// tested by having a sandbox that genuinely cannot be established, and
/// breaking Landlock on a live host to test it is not an option.
///
/// It is `#[cfg(test)]`, so no shipped binary contains it.
#[cfg(test)]
#[derive(Debug, Clone, Default)]
pub struct UnavailableSandboxBackend;

#[cfg(test)]
impl SandboxBackend for UnavailableSandboxBackend {
    fn capabilities(&self) -> SandboxCapabilities {
        // Truthful: this backend enforces nothing, and says so.
        SandboxCapabilities::default()
    }

    fn prepare(
        &self,
        policy: &SandboxPolicy,
        _sandbox_id: &str,
    ) -> Result<PreparedSandbox, SandboxError> {
        let missing = policy.required_capabilities().unmet_by(self.capabilities());
        Err(SandboxError::Unavailable(format!(
            "this host cannot enforce: {}",
            missing.join(", ")
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sandbox::policy::SandboxProfile;

    #[test]
    fn the_backend_reports_the_hosts_real_capabilities_not_an_assumption() {
        let backend = LinuxSandboxBackend::detect();
        let probed = detect::detect().capabilities;
        assert_eq!(
            backend.capabilities(),
            probed,
            "the backend must not invent capabilities"
        );
    }

    #[test]
    fn a_backend_without_capabilities_refuses_every_profile() {
        let backend = UnavailableSandboxBackend;
        for profile in [SandboxProfile::ReadOnlyAnalysis, SandboxProfile::Test] {
            let policy = profile.to_policy(PathBuf::from("/tmp"), &[]);
            let err = backend
                .prepare(&policy, "test")
                .expect_err("a backend with no capabilities must refuse");
            assert!(err.to_string().starts_with("SANDBOX_UNAVAILABLE"));
        }
    }

    #[test]
    fn preparing_a_real_sandbox_creates_a_cgroup_and_removes_it_on_drop() {
        let backend = LinuxSandboxBackend::detect();
        if !backend.capabilities().supports_hard_isolation() || !backend.capabilities().memory_limit
        {
            return;
        }
        let dir = tempfile::tempdir().expect("workspace");
        let policy = SandboxProfile::Test.to_policy(dir.path().to_path_buf(), &[]);
        let prepared = backend
            .prepare(&policy, "companyos-test-prepare")
            .expect("a real sandbox on a capable host");
        let cgroup_path = prepared.cgroup.as_ref().unwrap().path().to_path_buf();
        assert!(cgroup_path.exists());
        assert_eq!(prepared.oom_kill_count(), 0);
        drop(prepared);
        assert!(!cgroup_path.exists(), "no cgroup residue after drop");
    }

    #[test]
    fn a_workspace_root_that_does_not_exist_is_a_setup_failure_not_a_silent_pass() {
        let backend = LinuxSandboxBackend::detect();
        if !backend.capabilities().filesystem_isolation {
            return;
        }
        let policy =
            SandboxProfile::Test.to_policy(PathBuf::from("/nonexistent-companyos-workspace"), &[]);
        let err = backend
            .prepare(&policy, "companyos-test-missing-root")
            .expect_err("an ungrantable root must fail the sandbox");
        assert!(err.to_string().contains("SANDBOX_UNAVAILABLE"));
    }
}
