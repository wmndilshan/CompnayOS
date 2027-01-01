//! Resource enforcement via cgroup v2 — memory and process count.
//!
//! ## What is enforced, and what is deliberately absent (§16-§18, §50-§52)
//!
//! - `memory.max` — a real hard ceiling. An allocation past it invokes the
//!   cgroup OOM killer inside the cgroup. This is not RSS polling: the runtime
//!   never samples memory and never decides to kill anything. The kernel kills,
//!   and the runtime reads `memory.events`' `oom_kill` counter afterwards to
//!   classify the death correctly.
//! - `pids.max` — a real hard ceiling on tasks. `fork` past it returns EAGAIN
//!   in the *forking* process, in the kernel, before a task is created. A fork
//!   bomb inside the sandbox stops at the limit rather than being detected and
//!   cleaned up afterwards.
//! - **CPU quota is NOT implemented.** `cpu.max` requires the `cpu` controller
//!   to be delegated into the user's subtree, and systemd's shipped
//!   `user@.service` sets `Delegate=pids memory` — measured on this host, the
//!   delegated `cgroup.subtree_control` is exactly `memory pids`, and writing
//!   `+cpu` to it fails with EPERM because enabling a controller requires
//!   write access to the PARENT's `subtree_control`, which is root-owned.
//!   Rather than expose a `cpuTimeMs` field that a poller would have to fake,
//!   the field does not exist. `docs/sandbox-security.md` records the exact
//!   measurement and the one-line root change that would enable it.
//!
//! ## Why a cgroup per sandbox
//!
//! Limits must not be shared between concurrent sandboxes: one workspace's
//! memory bomb must not OOM another workspace's test run. Each sandbox creates
//! its own leaf cgroup, and the leaf is removed on teardown — verified by a
//! test that counts the directory before and after.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use super::types::SandboxError;

/// The installed unit's cgroup, relative to `user@<uid>.service`
/// (`runtime-rs/systemd/companyos-sandbox.service`).
const SANDBOX_UNIT_CGROUP: &str =
    "companyos.slice/companyos-sandbox.slice/companyos-sandbox.service";

/// Where this process's own cgroup lives, parsed from `/proc/self/cgroup`.
///
/// cgroup v2 puts exactly one line there, `0::<path>`, where `<path>` is
/// relative to the cgroup mount. Anything else means v1 or hybrid, which this
/// module does not support and says so rather than guessing.
fn current_cgroup_path() -> Result<PathBuf, io::Error> {
    let content = fs::read_to_string("/proc/self/cgroup")?;
    for line in content.lines() {
        if let Some(rest) = line.strip_prefix("0::") {
            let rel = rest.trim_start_matches('/');
            return Ok(Path::new(CGROUP_ROOT).join(rel));
        }
    }
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "no cgroup v2 (0::) line in /proc/self/cgroup; a v1 or hybrid hierarchy is not supported",
    ))
}

const CGROUP_ROOT: &str = "/sys/fs/cgroup";

/// The persistent, delegated sandbox subtree, when its unit is running.
///
/// Found by path rather than through `systemd-run`: a worker started without
/// the session's D-Bus variables could not reach systemd, and silently fell
/// back to `app.slice` — next to the user's own desktop applications.
///
/// The unit declares `Delegate=`, so systemd never rewrites
/// `cgroup.subtree_control` here and a live sandbox cannot lose its limits.
fn sandbox_unit_parent() -> Option<PathBuf> {
    let uid = unsafe { libc::getuid() };
    let dir = Path::new(CGROUP_ROOT)
        .join(format!("user.slice/user-{uid}.slice/user@{uid}.service"))
        .join(SANDBOX_UNIT_CGROUP);
    let controllers = enabled_controllers(&dir);
    let usable = ["memory", "pids"]
        .iter()
        .all(|c| controllers.iter().any(|have| have == c))
        && probe_writable(&dir);
    usable.then_some(dir)
}

/// Finds a directory under which this uid may create leaf cgroups that
/// actually carry the `memory` and `pids` controllers.
///
/// Prefers [`sandbox_unit_parent`]. Otherwise walks UP from this process's own
/// cgroup — but only outside `user.slice` (a container, a system service).
/// Inside a login session the walk would end at `app.slice`, making sandboxes
/// siblings of the user's applications, so it refuses instead.
///
/// ## Why "writable" is not sufficient, and this walk keeps going
///
/// A candidate must satisfy TWO conditions, and the second one is what a naive
/// implementation gets wrong:
///
/// 1. A real child directory can be created in it.
/// 2. Its `cgroup.subtree_control` actually enables the controllers, so the
///    children get `memory.max` and `pids.max` interface files at all.
///
/// The process's own scope typically satisfies (1) and fails (2): its
/// `subtree_control` is empty, and it cannot be populated, because cgroup v2's
/// "no internal processes" rule forbids enabling controllers in a subtree of a
/// cgroup that holds live tasks — and the scope holds this very process.
/// Stopping at the first writable directory therefore yields a parent whose
/// children have no limit files, which reads as "this host cannot enforce
/// memory" on a host that enforces it perfectly well one level up.
///
/// So the walk continues past a writable-but-controllerless directory to the
/// delegated ancestor that really does enable them.
fn find_delegated_parent() -> Result<PathBuf, SandboxError> {
    let start = current_cgroup_path()
        .map_err(|e| SandboxError::Unavailable(format!("cgroup v2 not usable: {e}")))?;
    if let Some(unit) = sandbox_unit_parent() {
        if may_migrate(&start, &unit) {
            return Ok(unit);
        }
        return Err(SandboxError::Unavailable(
            "this worker was started from an SSH or console login, which the kernel does not \
             let move processes into companyos-sandbox.service; start it with \
             `systemd-run --user` (see docs/sandbox-security.md §13b)"
                .to_string(),
        ));
    }
    if is_login_session(&start) {
        return Err(SandboxError::Unavailable(
            "companyos-sandbox.service is not running; refusing to place sandboxes beside \
             the login session's own processes (see docs/sandbox-security.md §13b)"
                .to_string(),
        ));
    }

    // Remember the best controllerless-but-writable candidate. A host where no
    // ancestor enables controllers can still provide filesystem and network
    // isolation, and profiles requesting no resource limits still work there —
    // so this is a real fallback rather than a silent downgrade of a limit.
    let mut writable_without_controllers: Option<PathBuf> = None;

    let mut candidate: Option<&Path> = Some(start.as_path());
    while let Some(dir) = candidate {
        if !dir.starts_with(CGROUP_ROOT) || dir == Path::new(CGROUP_ROOT) {
            break;
        }
        if dir.is_dir() && probe_writable(dir) {
            let controllers = enabled_controllers(dir);
            let has_limits = controllers.iter().any(|c| c == "memory" || c == "pids");
            if has_limits {
                return Ok(dir.to_path_buf());
            }
            if writable_without_controllers.is_none() {
                writable_without_controllers = Some(dir.to_path_buf());
            }
        }
        candidate = dir.parent();
    }

    writable_without_controllers.ok_or_else(|| {
        SandboxError::Unavailable(
            "no delegated cgroup v2 subtree is writable by this uid; \
             a hard-sandbox host requires cgroup delegation (see docs/sandbox-security.md)"
                .to_string(),
        )
    })
}

/// Whether the kernel would let this uid move a process from `from` to `to`:
/// that takes write access to `cgroup.procs` of their nearest common ancestor.
/// Without this check a worker in `session-N.scope` reports a working sandbox
/// and then fails every spawn with EACCES.
fn may_migrate(from: &Path, to: &Path) -> bool {
    let common: PathBuf = from
        .components()
        .zip(to.components())
        .take_while(|(a, b)| a == b)
        .map(|(a, _)| a)
        .collect();
    fs::OpenOptions::new()
        .write(true)
        .open(common.join("cgroup.procs"))
        .is_ok()
}

fn is_login_session(cgroup: &Path) -> bool {
    cgroup.starts_with(Path::new(CGROUP_ROOT).join("user.slice"))
}

/// Creates and immediately removes a real child cgroup. The only honest test
/// of "can I create a cgroup here" is to create one.
fn probe_writable(dir: &Path) -> bool {
    let probe = dir.join(format!("companyos-probe-{}", std::process::id()));
    // A leftover from a previous crashed probe would make `create_dir` fail
    // with AlreadyExists and wrongly report the subtree unwritable.
    let _ = fs::remove_dir(&probe);
    match fs::create_dir(&probe) {
        Ok(()) => {
            let _ = fs::remove_dir(&probe);
            true
        }
        Err(_) => false,
    }
}

/// Which controllers a delegated subtree can actually apply to its children.
///
/// Reads `cgroup.subtree_control`, which is the authoritative answer: a
/// controller absent from it produces no interface files in the children, so a
/// limit for it cannot be written no matter what the root supports.
fn enabled_controllers(dir: &Path) -> Vec<String> {
    fs::read_to_string(dir.join("cgroup.subtree_control"))
        .map(|s| s.split_whitespace().map(str::to_string).collect())
        .unwrap_or_default()
}

/// What cgroup-backed enforcement this host really offers, established by
/// creating a real cgroup and writing real limits into it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct CgroupSupport {
    pub memory: bool,
    pub pids: bool,
    pub cpu: bool,
}

/// Probes cgroup support for real: creates a leaf, writes each limit, records
/// which writes the kernel accepted, and removes the leaf.
///
/// Returns `None` when no delegated subtree exists at all.
///
/// ## Why the result is cached, and why that is a correctness requirement
///
/// This probe is DESTRUCTIVE to shared state, in a way that is not obvious from
/// its signature: it creates a `companyos-capprobe-*` leaf under the sandbox
/// slice and then removes it. Removing it can leave the slice momentarily
/// EMPTY, and an empty systemd-managed slice is garbage-collected and
/// recreated with an empty `cgroup.subtree_control` — which disables the
/// `memory` and `pids` controllers for the whole subtree.
///
/// Disabling a controller destroys the corresponding interface files in every
/// EXISTING child. Measured on this host: a leaf holding `pids.max=12` loses
/// `pids.max`, `pids.peak` and `pids.events` entirely when the parent's `pids`
/// controller is toggled, and the limit reverts to unlimited. So one caller
/// merely PROBING could disarm a different, already-running sandbox — which is
/// exactly the defect that surfaced as an intermittent `pids.events == 0`, and
/// in its worse form as a fork loop reaching 200 children under a limit of 12.
///
/// Probing once removes the repeated destruction. The answer cannot change
/// while the process lives — a delegated subtree does not appear or disappear
/// underneath a running worker — so caching costs nothing and closes the race
/// at its source rather than compensating for it afterwards.
pub fn probe_support() -> Option<(PathBuf, CgroupSupport)> {
    static SUPPORT: OnceLock<Option<(PathBuf, CgroupSupport)>> = OnceLock::new();
    SUPPORT.get_or_init(probe_support_once).clone()
}

fn probe_support_once() -> Option<(PathBuf, CgroupSupport)> {
    let parent = find_delegated_parent().ok()?;
    let controllers = enabled_controllers(&parent);
    let leaf = parent.join(format!("companyos-capprobe-{}", std::process::id()));
    let _ = fs::remove_dir(&leaf);
    fs::create_dir(&leaf).ok()?;

    // Write a real limit for each controller. A controller listed in
    // subtree_control but whose write fails is reported as unsupported — the
    // write, not the listing, is the evidence.
    let support = CgroupSupport {
        memory: controllers.iter().any(|c| c == "memory")
            && fs::write(leaf.join("memory.max"), b"max").is_ok(),
        pids: controllers.iter().any(|c| c == "pids")
            && fs::write(leaf.join("pids.max"), b"max").is_ok(),
        cpu: controllers.iter().any(|c| c == "cpu")
            && fs::write(leaf.join("cpu.max"), b"max 100000").is_ok(),
    };

    let _ = fs::remove_dir(&leaf);
    Some((parent, support))
}

/// Removes sandbox cgroups left behind by a PREVIOUS worker that died without
/// running its destructors.
///
/// `Drop` handles every ordinary path — early return, panic, cancelled future.
/// It cannot handle `SIGKILL`, which is precisely what the crash-recovery tests
/// do to the worker on purpose, and what an OOM killer or a `kill -9` does in
/// production. Those leave an empty cgroup directory behind: harmless in
/// isolation, but unbounded accumulation over many crashes, and exactly the
/// residue category this slice must not introduce.
///
/// Runs once at startup, before any sandbox is created. Two safety rules:
///
/// - Only directories matching the runtime's own `companyos-` prefix are
///   considered, so nothing another tenant or another service created is ever
///   touched.
/// - A cgroup with live tasks is left ALONE. A second worker sharing this
///   delegated parent may legitimately be running sandboxes right now, and
///   killing its children would be far worse than leaking a directory.
///   `rmdir` on a non-empty cgroup fails harmlessly anyway; the explicit check
///   makes the intent reviewable rather than relying on that.
///
/// Returns how many were reclaimed, for the startup log.
pub fn reap_orphaned_cgroups(parent: &Path) -> usize {
    let Ok(entries) = fs::read_dir(parent) else {
        return 0;
    };
    let mut reclaimed = 0;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if !name.starts_with("companyos-") {
            continue;
        }
        // Live tasks mean a worker is actively using this. Leave it.
        let occupied = fs::read_to_string(path.join("cgroup.procs"))
            .map(|s| s.lines().any(|l| !l.trim().is_empty()))
            .unwrap_or(true);
        if occupied {
            continue;
        }

        // EMPTY IS NOT THE SAME AS ORPHANED — the distinction this check exists
        // to make, and getting it wrong was a real defect.
        //
        // A sandbox that was just created is legitimately empty: the leaf and
        // its limits are established BEFORE the child is spawned, precisely so
        // there is no window in which the process exists unlimited. Treating
        // "empty" as "abandoned" therefore deletes live sandboxes out from
        // under the worker that is about to use them.
        //
        // Measured consequence: the deleted leaf takes its `memory.max` and
        // `pids.max` with it, and the child — whose `cgroup.procs` write then
        // lands on a removed directory — runs with NO limits at all. This was
        // observed directly: a fork loop bounded at 12 reached 200 children,
        // and reads of the leaf returned ENOENT/ENODEV. It presented as an
        // intermittent `pids.events == 0`, which is why it was originally
        // mistaken for a counter-timing artifact.
        //
        // The owning worker's pid is encoded in the name, so the honest test
        // for "orphaned" is whether that worker is still alive. A name this
        // runtime cannot parse is left alone rather than guessed about.
        let owner_alive = owning_worker_is_alive(name);
        if owner_alive {
            continue;
        }

        if fs::remove_dir(&path).is_ok() {
            reclaimed += 1;
        }
    }
    reclaimed
}

/// Whether the worker process that created a sandbox resource is still running.
///
/// Every name this runtime generates embeds the creating worker's pid — see
/// [`crate::sandbox::isolation::SandboxIdentity`], which is the parser this
/// shares so the two encodings cannot drift apart. Liveness is checked by
/// reading `/proc/<pid>`, which is the kernel's own answer.
///
/// ## The bias, and why it is this way round
///
/// Returns `true` — "assume alive, do not reclaim" — for any name that cannot
/// be attributed to a dead worker: an unparsable name, a name from a different
/// naming scheme, or a pid that still exists. Reclamation deletes a real kernel
/// object that may be enforcing a real limit, so the cost of wrongly reclaiming
/// is a sandbox silently losing its limits, while the cost of wrongly keeping
/// is one empty directory until the next startup. Those are not close.
fn owning_worker_is_alive(resource_name: &str) -> bool {
    // The anchor pins the slice open for its creating process; it follows the
    // same "is the owner alive" rule as any other resource.
    let pid = if let Some(rest) = resource_name.strip_prefix("companyos-anchor-") {
        rest.parse::<u32>().ok()
    } else {
        crate::sandbox::isolation::SandboxIdentity::parse(resource_name).map(|id| id.worker_pid)
    };

    match pid {
        // `/proc/<pid>` exists for exactly as long as the process does.
        Some(pid) => Path::new(&format!("/proc/{pid}")).exists(),
        // Not a name this runtime understands. Leave it alone.
        None => true,
    }
}

/// One sandbox's own leaf cgroup. Removed on `Drop`, so an early return, a
/// panic or a cancelled future cannot strand it.
#[derive(Debug)]
pub struct SandboxCgroup {
    path: PathBuf,
}

impl SandboxCgroup {
    /// Creates the leaf and writes the requested limits.
    ///
    /// Limits are written BEFORE any process joins, which is what makes them
    /// unbeatable: there is no window in which the child exists at an
    /// unlimited setting.
    pub fn create(
        parent: &Path,
        name: &str,
        memory_max_bytes: Option<u64>,
        max_processes: Option<u32>,
    ) -> Result<Self, SandboxError> {
        // `parent`'s OWN `cgroup.subtree_control` must list a controller before
        // a CHILD gets that controller's interface files (`memory.max`,
        // `pids.max`) at all. The delegated unit guarantees that; the walk-up
        // path used in containers does not.
        //
        // So the enable-write is re-asserted here, the whole sequence is
        // retried a bounded number of times, and — crucially —
        // `verify_limits` reads every limit BACK from the kernel before this
        // function reports success. That read-back is what makes the outcome
        // binary: either the limits are provably in force, or creation fails
        // and no child is ever spawned. A silently disarmed sandbox is not a
        // reachable state.
        let path = parent.join(name);
        let mut last_err = None;
        for attempt in 0..5 {
            if attempt > 0 {
                std::thread::sleep(std::time::Duration::from_millis(5 * attempt));
            }
            let already = enabled_controllers(parent);
            let need_memory = memory_max_bytes.is_some() && !already.iter().any(|c| c == "memory");
            let need_pids = max_processes.is_some() && !already.iter().any(|c| c == "pids");
            if need_memory || need_pids {
                let mut request = String::new();
                if need_memory {
                    request.push_str("+memory ");
                }
                if need_pids {
                    request.push_str("+pids ");
                }
                let _ = fs::write(
                    parent.join("cgroup.subtree_control"),
                    request.trim().as_bytes(),
                );
            }

            // A stale leaf under the same name would silently inherit
            // whatever limits it already had. Remove it (it can only be
            // empty, or the remove fails and so does creation).
            let _ = fs::remove_dir(&path);
            if let Err(e) = fs::create_dir(&path) {
                last_err = Some(SandboxError::SetupFailed(format!(
                    "could not create cgroup {}: {e}",
                    path.display()
                )));
                continue;
            }

            match Self::write_limits(&path, memory_max_bytes, max_processes) {
                // A successful write is not yet proof the limit is IN FORCE.
                // Read every limit back from the kernel and compare: if the
                // parent's `subtree_control` was rewritten between the write
                // and now, the interface file is silently reset to its default
                // (`max`) and the write's `Ok` says nothing. Verifying closes
                // the window that made a disarmed sandbox look established.
                Ok(()) => match Self::verify_limits(&path, memory_max_bytes, max_processes) {
                    Ok(()) => return Ok(Self { path }),
                    Err(e) => {
                        let _ = fs::remove_dir(&path);
                        last_err = Some(e);
                    }
                },
                Err(e) => {
                    let _ = fs::remove_dir(&path);
                    last_err = Some(e);
                }
            }
        }
        Err(last_err.unwrap_or_else(|| {
            SandboxError::SetupFailed(format!("could not create cgroup {}", path.display()))
        }))
    }

    /// Writes the requested limits into an already-created leaf. Split out
    /// from `create` so the retry loop above can distinguish "the leaf
    /// directory itself couldn't be made" from "the leaf exists but a limit
    /// write raced the parent's subtree_control" — both are retried the same
    /// way, but this is the half worth naming.
    fn write_limits(
        path: &Path,
        memory_max_bytes: Option<u64>,
        max_processes: Option<u32>,
    ) -> Result<(), SandboxError> {
        // Deliberately NOT a `Self { path }` — that type's `Drop` kills and
        // removes the cgroup, which must only ever happen for the ONE value
        // `create` hands back to its caller. A second, transient instance
        // here would be destroyed (killing/removing the just-created leaf)
        // the moment this function returns, before `create` ever got to
        // construct the real owning value. Plain path-joining avoids that
        // trap entirely.
        let write = |file: &str, value: &str| -> Result<(), SandboxError> {
            fs::write(path.join(file), value.as_bytes()).map_err(|e| {
                SandboxError::SetupFailed(format!(
                    "could not write {value:?} to {}: {e}",
                    path.join(file).display()
                ))
            })
        };

        if let Some(bytes) = memory_max_bytes {
            write("memory.max", &bytes.to_string())?;
            // Without this, the kernel OOM-kills only the largest task and
            // lets the rest of the sandbox continue in a half-dead state. With
            // it, the whole cgroup dies together, which is the only outcome a
            // caller can reason about.
            write("memory.oom.group", "1")?;
            // Swap would let a process exceed its RAM ceiling by paging rather
            // than being killed, turning a hard limit into a soft one.
            // Best-effort by design: on a host with swap accounting compiled
            // out the file is absent, and `memory.max` alone is still a real
            // ceiling on physical memory.
            let _ = fs::write(path.join("memory.swap.max"), b"0");
        }
        if let Some(count) = max_processes {
            write("pids.max", &count.to_string())?;
        }
        Ok(())
    }

    /// Reads every requested limit back from the kernel and confirms it holds
    /// the value that was asked for.
    ///
    /// ## Why a write returning `Ok` is not sufficient evidence
    ///
    /// `memory.max` and `pids.max` only exist in a leaf while the PARENT's
    /// `cgroup.subtree_control` enables the corresponding controller. When that
    /// controller is disabled and re-enabled — which systemd does whenever it
    /// reconciles the slice unit — the leaf's interface files are destroyed and
    /// recreated at their defaults, discarding whatever this runtime had
    /// written. The write itself succeeded; the limit is simply gone.
    ///
    /// That is not a cosmetic problem: a leaf whose `pids.max` has reverted to
    /// `max` is an UNLIMITED sandbox that still reports as established. Reading
    /// back is the only way to tell the two apart, so it is done on every
    /// creation, and a mismatch is a hard failure that the retry loop above
    /// re-attempts and, if it never holds, surfaces as a refusal rather than as
    /// a sandbox that quietly enforces nothing.
    /// Re-checks this leaf's limits against the kernel, for a caller that needs
    /// to know the limits are STILL in force rather than that they once were.
    ///
    /// See [`crate::sandbox::PreparedSandbox::assert_limits_still_in_force`]
    /// for why that distinction is load-bearing.
    pub fn verify_limits_in_force(
        &self,
        memory_max_bytes: Option<u64>,
        max_processes: Option<u32>,
    ) -> Result<(), SandboxError> {
        Self::verify_limits(&self.path, memory_max_bytes, max_processes)
    }

    fn verify_limits(
        path: &Path,
        memory_max_bytes: Option<u64>,
        max_processes: Option<u32>,
    ) -> Result<(), SandboxError> {
        let check = |file: &str, expected: String| -> Result<(), SandboxError> {
            let actual = fs::read_to_string(path.join(file))
                .map_err(|e| {
                    SandboxError::SetupFailed(format!(
                        "could not read back {}: {e}",
                        path.join(file).display()
                    ))
                })?
                .trim()
                .to_string();
            if actual == expected {
                Ok(())
            } else {
                Err(SandboxError::SetupFailed(format!(
                    "{} reads {actual:?} but {expected:?} was written; \
                     the limit is not in force",
                    path.join(file).display()
                )))
            }
        };

        if let Some(bytes) = memory_max_bytes {
            check("memory.max", bytes.to_string())?;
            check("memory.oom.group", "1".to_string())?;
        }
        if let Some(count) = max_processes {
            check("pids.max", count.to_string())?;
        }
        Ok(())
    }

    /// The absolute path of `cgroup.procs`, resolved in the PARENT so the
    /// `pre_exec` hook only has to open and write a fixed byte string.
    pub fn procs_file(&self) -> PathBuf {
        self.path.join("cgroup.procs")
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// How many times the kernel OOM-killed something in this cgroup.
    ///
    /// This is the REAL signal that a memory limit was hit, read from
    /// `memory.events`. The alternative — inferring OOM from a SIGKILL exit —
    /// cannot distinguish a memory kill from a cancel or a timeout, which is
    /// exactly the misclassification this avoids.
    pub fn oom_kill_count(&self) -> u64 {
        let Ok(content) = fs::read_to_string(self.path.join("memory.events")) else {
            return 0;
        };
        for line in content.lines() {
            if let Some(value) = line.strip_prefix("oom_kill ") {
                return value.trim().parse().unwrap_or(0);
            }
        }
        0
    }

    /// How many `fork`/`clone` attempts the kernel refused because `pids.max`
    /// was reached, from `pids.events`. Again a real counter, not an inference.
    pub fn pids_max_events(&self) -> u64 {
        let Ok(content) = fs::read_to_string(self.path.join("pids.events")) else {
            return 0;
        };
        for line in content.lines() {
            if let Some(value) = line.strip_prefix("max ") {
                return value.trim().parse().unwrap_or(0);
            }
        }
        0
    }

    /// How many processes are in this cgroup right now, from `cgroup.procs`.
    ///
    /// The kernel's own membership list: unlike a `/proc` scan it cannot miss
    /// a process that forked mid-read, and it cannot be confused by pid reuse.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn live_task_count(&self) -> usize {
        fs::read_to_string(self.path.join("cgroup.procs"))
            .map(|s| s.lines().filter(|l| !l.trim().is_empty()).count())
            .unwrap_or(0)
    }

    /// Kills every task in the cgroup with one write.
    ///
    /// `cgroup.kill` is atomic and cannot be raced by a process forking during
    /// the sweep — the property a userspace pid-walk cannot provide. It is a
    /// BACKSTOP to the supervisor's `killpg`, not a replacement: the supervisor
    /// remains the authority on termination, and this closes the residual case
    /// of a descendant that left the process group.
    pub fn kill_all(&self) {
        let _ = fs::write(self.path.join("cgroup.kill"), b"1");
    }
}

impl Drop for SandboxCgroup {
    fn drop(&mut self) {
        // A cgroup with live tasks cannot be removed, and leaving one behind is
        // the residue this slice must not create. Kill first, then remove.
        self.kill_all();
        // The kernel removes tasks asynchronously after `cgroup.kill`; a few
        // short retries cover that window without blocking teardown for long.
        for _ in 0..50 {
            if fs::remove_dir(&self.path).is_ok() {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
        // Still present: report it rather than failing silently, so a leak is
        // visible in logs instead of only in a later `ls`.
        if self.path.exists() {
            tracing::warn!(
                cgroup = %self.path.display(),
                "sandbox cgroup could not be removed; this is a resource leak"
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Regression test for the desktop logouts: sandboxes must never be
    /// created beside the login session's own scopes, whatever environment the
    /// worker was started with.
    #[test]
    fn a_login_session_never_hosts_sandboxes_outside_the_dedicated_unit() {
        for session in [
            "user.slice/user-1000.slice/user@1000.service/app.slice/app-x.scope",
            "user.slice/user-1000.slice/session-3.scope",
        ] {
            assert!(is_login_session(&Path::new(CGROUP_ROOT).join(session)));
        }
        assert!(!is_login_session(
            &Path::new(CGROUP_ROOT).join("system.slice/worker.service")
        ));

        let in_session = current_cgroup_path().is_ok_and(|p| is_login_session(&p));
        match find_delegated_parent() {
            Ok(parent) if in_session => assert!(parent.ends_with(SANDBOX_UNIT_CGROUP)),
            Err(e) if in_session => assert!(e.to_string().contains("companyos-sandbox.service")),
            _ => {}
        }
    }

    /// A created leaf must genuinely hold its limits, and repeated probing for
    /// the parent — the exact operation that used to disarm live sandboxes —
    /// must not silently revert them.
    #[test]
    fn a_process_cannot_be_moved_out_of_a_console_or_ssh_login() {
        if unsafe { libc::getuid() } == 0 {
            return;
        }
        let user = Path::new(CGROUP_ROOT).join("user.slice/user-4242.slice");
        assert!(!may_migrate(
            &user.join("session-3.scope"),
            &user.join("user@4242.service").join(SANDBOX_UNIT_CGROUP),
        ));
    }

    #[test]
    fn a_live_leafs_limits_survive_repeated_parent_probing() {
        let Some((parent, support)) = probe_support() else {
            return;
        };
        if !support.pids {
            return;
        }
        let cg = SandboxCgroup::create(&parent, "companyos-test-survives-probe", None, Some(11))
            .expect("a leaf with a pid limit");

        for _ in 0..5 {
            let _ = find_delegated_parent();
        }

        let pids = fs::read_to_string(cg.path().join("pids.max"))
            .expect("pids.max must still exist after repeated probing");
        assert_eq!(
            pids.trim(),
            "11",
            "probing for the cgroup parent must never reset a live sandbox's pids.max \
             back to unlimited — that is a real loss of enforcement, not a cosmetic reset"
        );
    }

    /// `create` must not report success for a leaf whose limits are not
    /// actually in force. The read-back is what makes the outcome binary.
    #[test]
    fn creation_verifies_the_limits_it_wrote_rather_than_trusting_the_write() {
        let Some((parent, support)) = probe_support() else {
            return;
        };
        if !support.memory || !support.pids {
            return;
        }
        let cg = SandboxCgroup::create(
            &parent,
            "companyos-test-verified",
            Some(48 * 1024 * 1024),
            Some(7),
        )
        .expect("a leaf whose limits verify");

        // `create` returning Ok is now a claim that these exact values are
        // live in the kernel. Confirm the claim independently.
        assert!(
            SandboxCgroup::verify_limits(cg.path(), Some(48 * 1024 * 1024), Some(7)).is_ok(),
            "a successfully created leaf must verify against the limits it was given"
        );
        // And verification must genuinely compare, not merely check existence:
        // a different expected value has to fail.
        assert!(
            SandboxCgroup::verify_limits(cg.path(), None, Some(9999)).is_err(),
            "verification must reject a limit the kernel does not actually hold"
        );
    }

    #[test]
    fn the_current_cgroup_is_parsed_as_an_absolute_path_under_the_v2_mount() {
        match current_cgroup_path() {
            Ok(p) => assert!(
                p.starts_with(CGROUP_ROOT),
                "{} must be under {CGROUP_ROOT}",
                p.display()
            ),
            Err(e) => assert_eq!(
                e.kind(),
                io::ErrorKind::Unsupported,
                "the only tolerated failure is an honest 'not cgroup v2'"
            ),
        }
    }

    #[test]
    fn probing_support_leaves_no_cgroup_behind() {
        let Some((parent, _)) = probe_support() else {
            return;
        };
        let leftover = parent.join(format!("companyos-capprobe-{}", std::process::id()));
        assert!(
            !leftover.exists(),
            "the capability probe must remove its own cgroup"
        );
    }

    #[test]
    fn a_created_cgroup_really_holds_the_limits_it_was_given() {
        let Some((parent, support)) = probe_support() else {
            return;
        };
        if !support.memory || !support.pids {
            return;
        }
        let cg = SandboxCgroup::create(
            &parent,
            "companyos-test-limits",
            Some(64 * 1024 * 1024),
            Some(9),
        )
        .expect("a leaf cgroup with limits");

        // Read the limits BACK from the kernel — the write returning Ok is not
        // proof the value was accepted as given.
        let mem = fs::read_to_string(cg.path().join("memory.max")).unwrap();
        assert_eq!(mem.trim(), (64 * 1024 * 1024u64).to_string());
        let pids = fs::read_to_string(cg.path().join("pids.max")).unwrap();
        assert_eq!(pids.trim(), "9");
        let oomg = fs::read_to_string(cg.path().join("memory.oom.group")).unwrap();
        assert_eq!(oomg.trim(), "1", "the whole cgroup must die together");

        let path = cg.path().to_path_buf();
        drop(cg);
        assert!(!path.exists(), "Drop must remove the cgroup — no residue");
    }

    #[test]
    fn a_fresh_cgroup_reports_no_oom_and_no_pids_events() {
        let Some((parent, support)) = probe_support() else {
            return;
        };
        if !support.memory || !support.pids {
            return;
        }
        let cg = SandboxCgroup::create(
            &parent,
            "companyos-test-counters",
            Some(64 * 1024 * 1024),
            Some(9),
        )
        .expect("leaf");
        assert_eq!(cg.oom_kill_count(), 0);
        assert_eq!(cg.pids_max_events(), 0);
    }

    #[test]
    fn orphaned_cgroups_are_reclaimed_but_occupied_and_foreign_ones_are_not() {
        let Some((parent, support)) = probe_support() else {
            return;
        };
        if !support.memory {
            return;
        }

        // An orphan: ours by name, empty, left by a worker that is genuinely
        // GONE. The name carries a pid, and reclamation now turns on whether
        // that worker is still alive — so the pid here must be one that does
        // not exist, which is what makes this a real orphan rather than a live
        // sandbox that merely has not spawned its child yet.
        //
        // pid 0 is never a real userspace process, so `/proc/0` never exists.
        let orphan = SandboxCgroup::create(
            &parent,
            "companyos-exec-testorphan-0-0",
            Some(32 * 1024 * 1024),
            None,
        )
        .expect("orphan");
        let orphan_path = orphan.path().to_path_buf();
        std::mem::forget(orphan);
        assert!(orphan_path.exists());

        // A foreign cgroup: not ours by name. Must survive untouched.
        let foreign = parent.join("someone-elses-cgroup");
        let _ = fs::remove_dir(&foreign);
        let foreign_exists = fs::create_dir(&foreign).is_ok();

        reap_orphaned_cgroups(&parent);

        // The property is that the ORPHAN IS GONE — deliberately not that the
        // returned count is nonzero. Other tests in this binary share this
        // delegated parent and drop their own sandboxes concurrently, so the
        // count is a sum over whatever else happened to be reclaimable at that
        // instant; asserting on it makes this test fail for reasons that have
        // nothing to do with reclamation being correct.
        assert!(!orphan_path.exists(), "the orphaned cgroup was not removed");
        if foreign_exists {
            assert!(
                foreign.exists(),
                "a cgroup this runtime did not create must never be removed"
            );
            let _ = fs::remove_dir(&foreign);
        }
    }

    /// Regression test for the defect that produced `pids.events == 0` and, in
    /// its worse form, a fork loop reaching 200 children under a limit of 12.
    ///
    /// A sandbox is created — with its limits established — BEFORE its child is
    /// spawned, so for a real interval it is a legitimately EMPTY cgroup owned
    /// by a live worker. Reclamation used to treat empty as abandoned and
    /// delete it, taking `memory.max` and `pids.max` with it and leaving the
    /// child to run unconstrained.
    ///
    /// Reaping must therefore leave it completely alone, and — the part that
    /// actually matters — its limits must still be in force afterwards.
    #[test]
    fn reaping_never_removes_a_live_workers_sandbox_that_has_not_spawned_yet() {
        let Some((parent, support)) = probe_support() else {
            return;
        };
        if !support.pids {
            return;
        }

        // A sandbox owned by THIS process, which is unambiguously alive, and
        // deliberately empty — exactly the state between `create` and `spawn`.
        let name = format!("companyos-exec-liveworker-{}-0", std::process::id());
        let live = SandboxCgroup::create(&parent, &name, None, Some(13)).expect("a live sandbox");
        assert_eq!(
            live.live_task_count(),
            0,
            "the window under test is an EMPTY cgroup"
        );

        let reclaimed = reap_orphaned_cgroups(&parent);

        assert!(
            live.path().exists(),
            "reaping deleted a live worker's sandbox ({reclaimed} reclaimed); \
             the child would then have run with no limits at all"
        );
        // The decisive assertion: not merely that the directory survived, but
        // that the LIMIT survived with it.
        let pids = fs::read_to_string(live.path().join("pids.max"))
            .expect("pids.max must still exist after reaping");
        assert_eq!(
            pids.trim(),
            "13",
            "the limit must still be in force after an unrelated reap"
        );
    }

    /// The liveness rule itself, at the unit level: a dead owner is
    /// reclaimable, a live one is not, and an unrecognised name is left alone.
    #[test]
    fn reclamation_liveness_is_decided_by_the_owning_workers_pid() {
        // This process is alive by construction.
        assert!(owning_worker_is_alive(&format!(
            "companyos-exec-x-{}-0",
            std::process::id()
        )));
        assert!(owning_worker_is_alive(&format!(
            "companyos-anchor-{}",
            std::process::id()
        )));

        // pid 0 is never a userspace process.
        assert!(!owning_worker_is_alive("companyos-exec-x-0-0"));
        assert!(!owning_worker_is_alive("companyos-anchor-0"));

        // Unparsable names are never reclaimed — the safe direction.
        for unknown in [
            "someone-elses-cgroup",
            "companyos-adv-123-456789",
            "companyos-capprobe-1",
        ] {
            assert!(
                owning_worker_is_alive(unknown),
                "{unknown:?} must be left alone rather than guessed about"
            );
        }
    }

    #[test]
    fn creating_over_a_stale_leaf_of_the_same_name_succeeds() {
        let Some((parent, support)) = probe_support() else {
            return;
        };
        if !support.memory {
            return;
        }
        let name = "companyos-test-stale";
        let first =
            SandboxCgroup::create(&parent, name, Some(32 * 1024 * 1024), None).expect("first");
        // Forget it WITHOUT running Drop, simulating a hard crash that left a
        // leaf behind with an old limit still written into it.
        let path = first.path().to_path_buf();
        std::mem::forget(first);
        assert!(path.exists());

        let second = SandboxCgroup::create(&parent, name, Some(16 * 1024 * 1024), None)
            .expect("a stale leaf must not block a new sandbox");
        let mem = fs::read_to_string(second.path().join("memory.max")).unwrap();
        assert_eq!(
            mem.trim(),
            (16 * 1024 * 1024u64).to_string(),
            "the NEW limit must be in force, not the stale one"
        );
        drop(second);
        assert!(!path.exists());
    }
}
