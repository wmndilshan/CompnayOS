//! OS-enforced sandboxing for supervised process execution (Phase D Slice 15).
//!
//! ## What this closes
//!
//! Slice 13 shipped `process.exec` with a limitation stated plainly in its own
//! docs: "supervised and policy-constrained, but not yet a full hostile-code
//! sandbox". A program on the allowlist ran with this user's full ambient
//! authority — it could read any file the user could, write the main
//! repository checkout, reach another workspace, and open the network. Policy
//! decided WHICH program ran; nothing constrained what it could then do.
//!
//! This module makes those constraints real, at the kernel level:
//!
//! | Boundary | Mechanism | Enforced by |
//! |---|---|---|
//! | Filesystem | Landlock LSM (ABI 1-4) | kernel, inherited across `exec`, irreversible |
//! | Network | network namespace, no interfaces | kernel, no route for any protocol |
//! | Memory | cgroup v2 `memory.max` + `oom.group` | kernel OOM killer |
//! | Processes | cgroup v2 `pids.max` | kernel, `fork` returns EAGAIN |
//!
//! ## What is NOT here, and why
//!
//! - **CPU quota.** `cpu.max` needs the `cpu` controller delegated, and
//!   systemd ships `Delegate=pids memory`. Enabling it requires root. Rather
//!   than expose a `cpuTimeMs` field that nothing enforces, the field does not
//!   exist. The existing wall-clock timeout remains the real bound on runtime.
//! - **Seccomp syscall filtering.** Verified as out of scope for this slice:
//!   a policy tight enough to matter breaks real `node`/`cargo` workloads, and
//!   a policy loose enough not to breaks nothing an attacker cares about. The
//!   mechanisms above deny the RESOURCES a syscall would reach for, which is
//!   the property that actually matters here.
//! - **A network ALLOW profile.** No caller needs one, so [`NetworkPolicy`]
//!   cannot express it.
//!
//! See `docs/sandbox-security.md` for the measurements behind each decision
//! and the full threat model.

pub mod detect;
pub mod disk;
pub mod filesystem;

/// The adversarial matrix: real hostile processes, real kernel denials.
#[cfg(test)]
mod adversarial_tests;

/// The portable isolation vocabulary, the fail-closed reconciliation, and the
/// durable sandbox identity (Slice 16 Phases B, C and G).
///
/// ## Why `dead_code` is allowed here
///
/// Several items are exercised only by this crate's tests today: the
/// `Optional` requirement level, the `Unsupported` enforcement state, the
/// seams that report it, and the Phase G identity parser. `dead_code` is
/// therefore accurate about the shipped BINARY and wrong about the crate —
/// the same situation `PreparedSandbox::live_task_count` and
/// `ProcessSupervisor::run` already record this way.
///
/// These are not speculative surface. `Optional` and `Unsupported` are
/// reachable states of the reconciliation that [`isolation::IsolationPlan`]
/// must handle correctly for the fail-closed rule to be sound, and they are
/// precisely the states the Windows and macOS seams report. Deleting them
/// would leave those seams able to express only "fully capable" — the
/// fake-security outcome this slice exists to prevent.
#[allow(dead_code)]
pub mod isolation;
pub mod landlock;
pub mod linux;
pub mod network;
pub mod pidns;
pub mod policy;
pub mod resources;
/// Compile-safe backend boundaries for platforms this runtime does not isolate
/// on (Slice 16 Phase F). Both report every control UNSUPPORTED and refuse
/// every policy; see the module docs for why that is the whole point.
///
/// `dead_code` for the same reason as [`isolation`]: nothing in the Linux
/// binary constructs them, and the tests that prove they refuse do.
#[allow(dead_code)]
pub mod seams;
pub mod termination;
pub mod types;

// The names the rest of the runtime programs against. Re-exported here so a
// caller writes `crate::sandbox::SandboxProfile` rather than reaching into the
// module layout, which is free to change.
#[allow(unused_imports)]
pub use detect::{detect, HostSandboxSupport};
#[allow(unused_imports)]
pub use isolation::{
    Control, Enforcement, IsolationCapabilities, IsolationError, IsolationPlan,
    IsolationRequirements, ProcessIsolationBackend, Requirement,
};
pub use linux::{LinuxSandboxBackend, PreparedSandbox, SandboxBackend};
pub use policy::SandboxProfile;
#[allow(unused_imports)]
pub use policy::UnknownProfile;
#[allow(unused_imports)]
pub use termination::{SandboxTermination, TerminationEvidence};
#[allow(unused_imports)]
pub use types::{
    FilesystemPolicy, NetworkPolicy, SandboxCapabilities, SandboxError, SandboxPolicy,
};

#[cfg(test)]
pub use linux::UnavailableSandboxBackend;
