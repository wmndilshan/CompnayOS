//! Named sandbox profiles (§6/§7/§37).
//!
//! ## Why named profiles rather than caller-supplied limits
//!
//! A caller that can request "memory: 64GB, network: allow" has not been
//! constrained by the sandbox; it has been handed the sandbox's controls. The
//! control plane selects a PROFILE by name, and the profile — compiled in,
//! reviewable in one place, unchangeable at runtime — decides the limits.
//!
//! This mirrors the discipline already established for the executable
//! allowlist in Slice 13: the caller names `node`, it does not supply a path.
//!
//! ## Only profiles with a real caller exist
//!
//! Every profile here is used. `ReadOnlyAnalysis` is what a
//! lint/inspect-shaped command gets; `Test` is what a command that must build
//! and write artefacts gets. A `Build` and a `PatchValidation` profile were
//! considered and deliberately NOT added: they would today be byte-identical
//! to `Test`, and a distinct name implying a distinct security posture that
//! does not exist is exactly the decorative surface this project forbids. They
//! arrive with Slice 16's real tools, if those tools genuinely need different
//! limits.

use std::path::PathBuf;
use std::str::FromStr;

use super::filesystem;
use super::types::{FilesystemPolicy, NetworkPolicy, SandboxPolicy};

/// The named security postures the control plane may select.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SandboxProfile {
    /// Inspection-shaped work: reading and analysing the workspace. Still
    /// granted workspace WRITE, because real analysers write caches and
    /// temporary files inside the tree they analyse, and denying that would
    /// mean the profile could not run real tools. The tight bound here is the
    /// process count.
    ReadOnlyAnalysis,
    /// Compilation and test execution: the demanding case. A test suite forks
    /// compilers and test binaries and legitimately uses substantial memory,
    /// so the limits are wider — but they are still limits, and they are still
    /// kernel-enforced.
    Test,
    /// A script an agent wrote. Reads the worktree and writes only to a folder
    /// of its own that is deleted afterwards, so that every change to the code
    /// goes through `code.edit` and its checks.
    Script,
    /// A long-lived compiler that only reads. The worker starts it for itself,
    /// so no process spec can name it.
    LanguageServer,
    /// A terminal that somebody types into. May do what a check may, with less
    /// memory, because it stays.
    Terminal,
}

impl SandboxProfile {
    /// The stable wire name, used in the process spec and in audit events.
    pub fn as_str(self) -> &'static str {
        match self {
            SandboxProfile::ReadOnlyAnalysis => "READ_ONLY_ANALYSIS",
            SandboxProfile::Test => "TEST",
            SandboxProfile::Script => "SCRIPT",
            SandboxProfile::LanguageServer => "LANGUAGE_SERVER",
            SandboxProfile::Terminal => "TERMINAL",
        }
    }

    /// The default when a spec names none.
    ///
    /// The TIGHTER profile, deliberately. A caller that forgets to choose gets
    /// more isolation than it asked for, never less — the direction a default
    /// must fail in.
    pub fn default_profile() -> Self {
        SandboxProfile::ReadOnlyAnalysis
    }

    /// Hard memory ceiling, enforced by `memory.max`.
    pub fn memory_max_bytes(self) -> Option<u64> {
        match self {
            // 512 MiB: comfortably above any linter or parser on a real
            // repository, far below what a memory bomb needs to hurt the host.
            SandboxProfile::ReadOnlyAnalysis | SandboxProfile::Script => Some(512 * 1024 * 1024),
            // 2 GiB: a real `cargo test` on a mid-sized crate graph peaks well
            // under this; rustc linking a large binary is the demanding case.
            SandboxProfile::Test => Some(2 * 1024 * 1024 * 1024),
            // Measured: 400 to 950 MB for repositories of 180 to 1,340 files.
            SandboxProfile::LanguageServer => Some(1536 * 1024 * 1024),
            SandboxProfile::Terminal => Some(1024 * 1024 * 1024),
        }
    }

    /// Hard task ceiling, enforced by `pids.max`.
    fn max_processes(self) -> Option<u32> {
        match self {
            // An analyser is one process plus a small worker pool. 64 leaves
            // room for a thread-per-core runtime on a large machine (threads
            // are tasks and count against pids.max) while stopping a fork bomb
            // almost immediately.
            SandboxProfile::ReadOnlyAnalysis | SandboxProfile::Script => Some(64),
            // A build genuinely fans out: cargo -> rustc -> ld, times the job
            // count, each multi-threaded. 512 is generous enough not to break
            // a real parallel build and still four orders of magnitude below
            // an unbounded fork.
            SandboxProfile::Test | SandboxProfile::Terminal => Some(512),
            SandboxProfile::LanguageServer => Some(64),
        }
    }

    /// What one execution may write to the disk.
    fn disk_max_bytes(self) -> Option<u64> {
        match self {
            SandboxProfile::ReadOnlyAnalysis | SandboxProfile::Script => Some(256 * 1024 * 1024),
            // Build output of a real project, coverage and test databases.
            SandboxProfile::Test | SandboxProfile::Terminal => Some(4 * 1024 * 1024 * 1024),
            SandboxProfile::LanguageServer => Some(256 * 1024 * 1024),
        }
    }

    /// Thousandths of a core. All sandboxes together stay below
    /// [`super::cpu::total_cores`], however many run.
    fn cpu_millis(self) -> Option<u32> {
        let total = (super::cpu::total_cores() * 1000.0) as u32;
        Some(match self {
            SandboxProfile::Test => total,
            _ => total.min(2000),
        })
    }

    /// Builds the concrete policy for one workspace root.
    ///
    /// `workspace_root` must already be an authorized, canonical root from
    /// [`crate::workspace`] — this function performs no path validation and
    /// deliberately has no way to reject a path. One path-security
    /// implementation, as established in Slice 12; the sandbox adds OS
    /// enforcement on top of a root that was already proven.
    #[cfg(test)]
    pub fn to_policy(
        self,
        workspace_root: PathBuf,
        toolchain_prefixes: &[PathBuf],
    ) -> SandboxPolicy {
        self.to_policy_with_extra_roots(workspace_root, toolchain_prefixes, Vec::new(), Vec::new())
    }

    /// The same, plus additional writable subtrees. See
    /// [`crate::sandbox::types::FilesystemPolicy::additional_writable_roots`]
    /// for why this exists and why it stays empty almost everywhere.
    pub fn to_policy_with_extra_roots(
        self,
        workspace_root: PathBuf,
        toolchain_prefixes: &[PathBuf],
        additional_writable_roots: Vec<PathBuf>,
        additional_readable_roots: Vec<PathBuf>,
    ) -> SandboxPolicy {
        // Grants keep their access level: dropping it here is what previously
        // turned /dev into read-only and broke every child that discards its
        // output through `Stdio::null()`.
        let readable_paths = filesystem::toolchain_read_paths(toolchain_prefixes);
        SandboxPolicy {
            filesystem: FilesystemPolicy {
                writable_root: workspace_root,
                additional_writable_roots,
                additional_readable_roots,
                read_only_mounts: Vec::new(),
                readable_paths,
            },
            // Every profile denies the network. There is no profile that
            // permits it, and the type cannot express permission.
            network: NetworkPolicy::Deny,
            memory_max_bytes: self.memory_max_bytes(),
            max_processes: self.max_processes(),
            disk_max_bytes: self.disk_max_bytes(),
            cpu_millis: self.cpu_millis(),
        }
    }
}

/// An unrecognised profile name. A typed refusal, never a fallback to a
/// default — silently substituting a profile for a misspelt one would let a
/// typo change a security posture.
#[derive(Debug, Clone)]
pub struct UnknownProfile(pub String);

impl std::fmt::Display for UnknownProfile {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{:?} is not a known sandbox profile (known: READ_ONLY_ANALYSIS, TEST, SCRIPT)",
            self.0
        )
    }
}

impl FromStr for SandboxProfile {
    type Err = UnknownProfile;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "READ_ONLY_ANALYSIS" => Ok(SandboxProfile::ReadOnlyAnalysis),
            "TEST" => Ok(SandboxProfile::Test),
            "SCRIPT" => Ok(SandboxProfile::Script),
            "TERMINAL" => Ok(SandboxProfile::Terminal),
            other => Err(UnknownProfile(other.to_string())),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL: &[SandboxProfile] = &[
        SandboxProfile::ReadOnlyAnalysis,
        SandboxProfile::Test,
        SandboxProfile::Script,
        SandboxProfile::LanguageServer,
        SandboxProfile::Terminal,
    ];

    #[test]
    fn every_profile_denies_the_network() {
        for profile in ALL {
            let policy = profile.to_policy(PathBuf::from("/w"), &[]);
            assert_eq!(
                policy.network,
                NetworkPolicy::Deny,
                "{} must deny the network",
                profile.as_str()
            );
        }
    }

    #[test]
    fn every_profile_bounds_memory_and_process_count() {
        for profile in ALL {
            let policy = profile.to_policy(PathBuf::from("/w"), &[]);
            assert!(
                policy.memory_max_bytes.is_some(),
                "{} must bound memory",
                profile.as_str()
            );
            assert!(
                policy.max_processes.is_some(),
                "{} must bound the process count",
                profile.as_str()
            );
        }
    }

    #[test]
    fn the_default_profile_is_the_tightest_one() {
        let default = SandboxProfile::default_profile().to_policy(PathBuf::from("/w"), &[]);
        for profile in ALL {
            let other = profile.to_policy(PathBuf::from("/w"), &[]);
            assert!(
                default.memory_max_bytes <= other.memory_max_bytes,
                "the default must not be looser on memory than {}",
                profile.as_str()
            );
            assert!(
                default.max_processes <= other.max_processes,
                "the default must not be looser on processes than {}",
                profile.as_str()
            );
        }
    }

    #[test]
    fn a_profile_grants_exactly_one_writable_root() {
        let policy = SandboxProfile::Test.to_policy(PathBuf::from("/workspaces/a"), &[]);
        assert_eq!(
            policy.filesystem.writable_root,
            PathBuf::from("/workspaces/a")
        );
        // No other workspace may appear anywhere in the readable set either.
        for grant in &policy.filesystem.readable_paths {
            assert!(
                !grant.path.starts_with("/workspaces"),
                "{} leaks another workspace into the ruleset",
                grant.path.display()
            );
        }
    }

    #[test]
    fn names_round_trip_and_an_unknown_name_is_refused() {
        assert!(
            SandboxProfile::from_str("LANGUAGE_SERVER").is_err(),
            "a caller must not be able to ask for it"
        );
        for profile in &ALL[..2] {
            assert_eq!(
                SandboxProfile::from_str(profile.as_str()).unwrap(),
                *profile
            );
        }
        let err = SandboxProfile::from_str("BUILD").expect_err("BUILD is not defined");
        assert!(err.to_string().contains("BUILD"));
        // Critically: it does NOT silently become the default.
        assert!(
            SandboxProfile::from_str("read_only_analysis").is_err(),
            "case-sensitive"
        );
        assert!(SandboxProfile::from_str("").is_err());
    }

    #[test]
    fn the_test_profile_is_wider_than_analysis_but_still_bounded() {
        let analysis = SandboxProfile::ReadOnlyAnalysis.to_policy(PathBuf::from("/w"), &[]);
        let test = SandboxProfile::Test.to_policy(PathBuf::from("/w"), &[]);
        assert!(test.memory_max_bytes > analysis.memory_max_bytes);
        assert!(test.max_processes > analysis.max_processes);
        // "Wider" must never mean "unbounded".
        assert!(test.memory_max_bytes.unwrap() < 8 * 1024 * 1024 * 1024);
        assert!(test.max_processes.unwrap() < 4096);
    }

    #[test]
    fn a_profile_always_requires_filesystem_and_network_isolation() {
        for profile in ALL {
            let need = profile
                .to_policy(PathBuf::from("/w"), &[])
                .required_capabilities();
            assert!(need.filesystem_isolation);
            assert!(need.network_isolation);
            assert!(need.memory_limit);
            assert!(need.process_limit);
        }
    }
}
