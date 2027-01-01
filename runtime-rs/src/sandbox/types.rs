//! The sandbox contract: what a policy may ask for, and what a backend can
//! actually deliver.
//!
//! ## The rule that shapes this file (Slice 15 §5/§16/§50)
//!
//! Every field in [`SandboxPolicy`] is enforced by a real kernel mechanism on
//! a host that reports the corresponding [`SandboxCapabilities`] flag. There
//! are no advisory fields, no "best effort" knobs, and no limits the runtime
//! merely records. A limit this type can express is a limit the kernel applies
//! — or the sandbox refuses to start.
//!
//! This is why `cpuTimeMs` is absent. The `cpu` controller is NOT delegated to
//! unprivileged users by systemd's default `Delegate=pids memory`, so on this
//! class of host a CPU *quota* cannot be written without root. Rather than
//! exposing a field that silently does nothing, the field does not exist. See
//! `docs/sandbox-security.md` for the measurement behind that decision.

use std::path::PathBuf;

/// What kernel enforcement this host genuinely provides, as measured by
/// [`crate::sandbox::detect`] — never assumed from the choice of backend.
///
/// A backend does not get to assert these. They are the result of real probes
/// (a real `landlock_create_ruleset` ABI query, a real child cgroup created
/// and written to, a real `unshare` in a real forked child), so a `true` here
/// means the mechanism was exercised on this machine during startup.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct SandboxCapabilities {
    /// Landlock is present at an ABI that supports the filesystem access
    /// rights this runtime needs, and a ruleset was really created.
    pub filesystem_isolation: bool,
    /// A network namespace can really be created unprivileged, and it really
    /// has no routes.
    pub network_isolation: bool,
    /// A cgroup v2 child can be created under this uid's delegated subtree and
    /// `memory.max` really accepted a write.
    pub memory_limit: bool,
    /// Same, for `pids.max`.
    pub process_limit: bool,
    /// The `cpu` controller is delegated AND `cpu.max` really accepted a write.
    /// On a default systemd host this is false — `Delegate=pids memory`.
    pub cpu_limit: bool,
    /// The Landlock ABI level actually reported by the kernel, or 0.
    pub landlock_abi: i32,
}

impl SandboxCapabilities {
    /// The floor required to run agent-reachable hostile code: the filesystem
    /// must be confined and the network must be closable. Resource limits are
    /// reported separately because a profile that requests none does not need
    /// them, and a profile that requests one is refused individually.
    pub fn supports_hard_isolation(self) -> bool {
        self.filesystem_isolation && self.network_isolation
    }
}

/// Network posture. Only `Deny` exists.
///
/// There is no `Allow` variant because this slice has no caller that needs
/// one: every profile below (analysis, test, patch validation) runs offline by
/// construction, and inventing an unused egress path would be a security
/// surface with no test behind it. When a real caller needs network access it
/// arrives with its own allowlist design; until then the type cannot express
/// permission.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NetworkPolicy {
    /// A network namespace with no interface but its own loopback: no routes,
    /// no DNS, no TCP, no UDP. Enforced by the kernel, not by intercepting
    /// socket calls in the process.
    Deny,
}

/// A filesystem view: exactly one writable subtree, plus the read-only paths a
/// toolchain genuinely needs to execute.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FilesystemPolicy {
    /// The primary writable subtree. This is always an already-validated
    /// workspace root from [`crate::workspace`] — the sandbox never resolves
    /// or re-validates a caller path; it enforces OS confinement on a root the
    /// existing path-containment code already proved.
    pub writable_root: PathBuf,
    /// Additional writable subtrees, used only where ONE root genuinely cannot
    /// express the operation.
    ///
    /// The motivating and currently only case is `git worktree add`. A
    /// worktree's `.git` is a FILE pointing back at
    /// `<repo>/.git/worktrees/<id>`, so creating one writes BOTH the new
    /// worktree directory and the main repository's administrative area — and
    /// the two are siblings, not nested. A single root cannot cover them, and
    /// widening to their common parent would grant far more than either.
    ///
    /// Empty for every other caller, including every git INSPECTION command.
    /// Each entry is a real grant a reviewer must be able to justify, which is
    /// why it is supplied by a named command rather than by anything a payload
    /// can influence.
    #[doc(alias = "worktree")]
    pub additional_writable_roots: Vec<PathBuf>,
    /// Additional READ-ONLY subtrees, for data the operation must read but
    /// must never modify.
    ///
    /// The motivating case is a git worktree again: commands run inside one
    /// read the MAIN repository's `.git` for `config`, `objects` and `refs`,
    /// while everything they write goes to their own linked administrative
    /// directory. Granting the main `.git` read-only expresses exactly that,
    /// where a writable grant would let a sandboxed worktree rewrite the
    /// repository every other workspace shares.
    pub additional_readable_roots: Vec<PathBuf>,
    /// Files or folders shown read-only at a second place: `(source, target)`.
    /// For a worktree's `node_modules`, which programs look for by walking up
    /// from their own files, and for `/etc/hosts`. Only this sandbox sees them.
    pub read_only_mounts: Vec<(PathBuf, PathBuf)>,
    /// Paths outside the workspace the sandbox may reach, each with the access
    /// it confers. Almost all are read-and-execute (interpreters, shared
    /// libraries, toolchain support files); `/dev` additionally permits
    /// writing to existing device nodes, because `Stdio::null()` opens
    /// `/dev/null` for writing. Deliberately a short explicit list rather than
    /// "/" — see [`crate::sandbox::filesystem::toolchain_read_paths`].
    pub readable_paths: Vec<crate::sandbox::filesystem::ReadGrant>,
}

/// A fully-specified sandbox request. Constructed only from a named
/// [`SandboxProfile`], never assembled field-by-field by a caller (§6/§37).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SandboxPolicy {
    pub filesystem: FilesystemPolicy,
    pub network: NetworkPolicy,
    /// Hard memory ceiling. `memory.max` in cgroup v2: an allocation past this
    /// triggers the cgroup OOM killer. `None` means the profile does not
    /// constrain memory and no cgroup memory limit is written.
    pub memory_max_bytes: Option<u64>,
    /// Hard ceiling on the number of tasks in the sandbox. `pids.max`: a
    /// `fork` past this fails with EAGAIN in the child, immediately, in the
    /// kernel. `None` means unconstrained.
    pub max_processes: Option<u32>,
    /// What one execution may write to the disk, and the size of any single
    /// file. See [`crate::sandbox::disk`].
    pub disk_max_bytes: Option<u64>,
}

impl SandboxPolicy {
    /// The capabilities this specific policy needs. A policy that requests no
    /// memory ceiling does not require `memory_limit` support, so a host
    /// missing an optional controller can still run profiles that never asked
    /// for it — while a profile that DID ask is refused rather than downgraded.
    pub fn required_capabilities(&self) -> RequiredCapabilities {
        RequiredCapabilities {
            filesystem_isolation: true,
            network_isolation: matches!(self.network, NetworkPolicy::Deny),
            memory_limit: self.memory_max_bytes.is_some(),
            process_limit: self.max_processes.is_some(),
        }
    }
}

/// What one policy demands of the host, used to produce a precise refusal
/// naming the missing mechanism rather than a generic "sandbox unavailable".
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RequiredCapabilities {
    pub filesystem_isolation: bool,
    pub network_isolation: bool,
    pub memory_limit: bool,
    pub process_limit: bool,
}

impl RequiredCapabilities {
    /// Returns the names of every mechanism this policy needs that the host
    /// does not provide. Empty means the policy is satisfiable.
    pub fn unmet_by(self, have: SandboxCapabilities) -> Vec<&'static str> {
        let mut missing = Vec::new();
        if self.filesystem_isolation && !have.filesystem_isolation {
            missing.push("filesystem_isolation");
        }
        if self.network_isolation && !have.network_isolation {
            missing.push("network_isolation");
        }
        if self.memory_limit && !have.memory_limit {
            missing.push("memory_limit");
        }
        if self.process_limit && !have.process_limit {
            missing.push("process_limit");
        }
        missing
    }
}

/// Why a sandbox could not be established. Every variant means the child
/// process NEVER STARTED — this type is never produced for a process that ran.
#[derive(Debug, Clone)]
pub enum SandboxError {
    /// The host lacks a mechanism this policy requires. Carries the mechanism
    /// names so an operator can act on it.
    Unavailable(String),
    /// The mechanism exists but failed to apply for this particular sandbox
    /// (a cgroup could not be created, a ruleset was rejected). Fail closed.
    SetupFailed(String),
}

impl std::fmt::Display for SandboxError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SandboxError::Unavailable(m) => write!(f, "SANDBOX_UNAVAILABLE: {m}"),
            SandboxError::SetupFailed(m) => write!(f, "SANDBOX_UNAVAILABLE: setup failed: {m}"),
        }
    }
}

impl std::error::Error for SandboxError {}

#[cfg(test)]
mod tests {
    use super::*;

    fn policy(mem: Option<u64>, procs: Option<u32>) -> SandboxPolicy {
        SandboxPolicy {
            filesystem: FilesystemPolicy {
                writable_root: PathBuf::from("/w"),
                additional_writable_roots: vec![],
                additional_readable_roots: vec![],
                read_only_mounts: vec![],
                readable_paths: vec![],
            },
            network: NetworkPolicy::Deny,
            memory_max_bytes: mem,
            max_processes: procs,
            disk_max_bytes: None,
        }
    }

    #[test]
    fn a_policy_requesting_no_resource_limits_needs_no_resource_controllers() {
        let need = policy(None, None).required_capabilities();
        assert!(!need.memory_limit);
        assert!(!need.process_limit);
        // ...but filesystem and network are never optional.
        assert!(need.filesystem_isolation);
        assert!(need.network_isolation);
    }

    #[test]
    fn a_policy_requesting_memory_is_refused_on_a_host_without_it() {
        let need = policy(Some(1024), None).required_capabilities();
        let have = SandboxCapabilities {
            filesystem_isolation: true,
            network_isolation: true,
            memory_limit: false,
            ..Default::default()
        };
        assert_eq!(need.unmet_by(have), vec!["memory_limit"]);
    }

    #[test]
    fn a_satisfiable_policy_reports_nothing_missing() {
        let need = policy(Some(1024), Some(8)).required_capabilities();
        let have = SandboxCapabilities {
            filesystem_isolation: true,
            network_isolation: true,
            memory_limit: true,
            process_limit: true,
            cpu_limit: false,
            landlock_abi: 4,
        };
        assert!(need.unmet_by(have).is_empty());
    }

    #[test]
    fn hard_isolation_requires_both_filesystem_and_network() {
        let fs_only = SandboxCapabilities {
            filesystem_isolation: true,
            ..Default::default()
        };
        assert!(!fs_only.supports_hard_isolation());
        let both = SandboxCapabilities {
            filesystem_isolation: true,
            network_isolation: true,
            ..Default::default()
        };
        assert!(both.supports_hard_isolation());
    }

    #[test]
    fn the_error_display_carries_the_typed_code() {
        assert!(SandboxError::Unavailable("landlock".into())
            .to_string()
            .starts_with("SANDBOX_UNAVAILABLE"));
        assert!(SandboxError::SetupFailed("cgroup".into())
            .to_string()
            .starts_with("SANDBOX_UNAVAILABLE"));
    }
}
