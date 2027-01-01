//! Supervised process execution (Phase D Slice 13).
//!
//! Two focused modules, deliberately not one (§85/§86):
//!
//! - [`policy`] decides WHETHER a process may run — executable allowlist,
//!   working-directory containment, environment construction, size bounds. It
//!   starts nothing.
//! - [`supervisor`] runs an already-approved process — spawn into its own
//!   process group, drain both pipes concurrently under hard byte limits,
//!   enforce the deadline, terminate the whole tree, and reap.
//!
//! The split is the safety property. If the security checks lived inside the
//! capture loop, a future edit to pipe handling could move one without anyone
//! noticing; here, every refusal is in one file, and the supervisor has no
//! authority to admit anything the policy declined.
//!
//! ## What this module is, and is not
//!
//! These two modules decide WHICH program runs, WHERE it starts, WHAT
//! environment it sees, HOW MUCH output it may produce and HOW LONG it may
//! live. They do NOT confine what the program may then reach — that is
//! [`crate::sandbox`]'s job (Slice 15), applied inside the very same
//! `pre_exec` hook this module's supervisor uses to create the process group.
//!
//! Read together, the current position is: a program on the allowlist runs
//! confined by Landlock to one writable root, in a network namespace with no
//! routes, under cgroup v2 memory and pid ceilings. It cannot read host
//! secrets, write the main checkout, reach another workspace, or open a socket.
//!
//! Still NOT enforced, and deliberately exposed by no field: CPU quota (the
//! wall-clock timeout here is the only bound on runtime), disk quota, and
//! syscall filtering. See `docs/sandbox-security.md` for the threat model with
//! per-claim evidence, and §18.12 of `docs/rust-execution-runtime.md`.
//!
//! One invariant worth stating plainly: **nothing in this module may run a
//! process unsandboxed on behalf of a capability.** `run` exists for this
//! module's own tests, which prove the supervision guarantees independently;
//! every shipped capability calls `run_sandboxed`, and a sandbox that cannot be
//! established means the child never executes.

pub mod output;
pub mod policy;
pub mod supervisor;

/// Fixtures shared by the process test modules. `#[cfg(test)]`, so none of this
/// exists in a shipped binary — and the fixture alias it registers therefore
/// cannot appear in any policy a shipped binary can construct.
#[cfg(test)]
pub mod test_support {
    use super::policy::{ExecutableRegistry, ProcessPolicy};
    use std::path::PathBuf;

    /// The REAL fixture binary, built by cargo alongside the worker.
    ///
    /// Located relative to the current test executable rather than by a
    /// hardcoded profile name, so it is found under both `debug` and
    /// `release`. If it is missing the tests fail loudly rather than skipping:
    /// a silently skipped process-supervision suite would be worse than none.
    pub fn fixture_binary() -> PathBuf {
        let mut dir = std::env::current_exe().expect("test executable path");
        // .../target/<profile>/deps/<test-bin>  ->  .../target/<profile>
        dir.pop();
        if dir.ends_with("deps") {
            dir.pop();
        }
        let path = dir.join("companyos-process-fixture");
        assert!(
            path.exists(),
            "the process fixture binary is missing at {}; run: cargo build --bins",
            path.display()
        );
        path
    }

    /// A registry containing ONLY the fixture, under the alias `fixture`.
    pub fn fixture_registry() -> ExecutableRegistry {
        let mut registry = ExecutableRegistry::new();
        registry
            .register("fixture", fixture_binary())
            .expect("the fixture binary must be registerable");
        registry
    }

    pub fn fixture_policy() -> ProcessPolicy {
        ProcessPolicy::with_registry(fixture_registry())
    }
}
