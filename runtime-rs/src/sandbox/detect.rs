//! Truthful capability detection (§24/§25).
//!
//! Every flag here is the result of really exercising the mechanism on this
//! machine: a real `landlock_create_ruleset`, a real forked child that really
//! unshares a network namespace and really fails to connect, a real cgroup
//! created with real limits written into it and then removed.
//!
//! Nothing is inferred from a kernel version, a sysctl, a config symbol or
//! from the fact that a backend was compiled in. Those are all things that can
//! be true while the mechanism is still blocked — by a seccomp policy, an
//! AppArmor profile, a container runtime, or a distribution that ships the
//! feature disabled. The only honest probe is the operation itself.
//!
//! Detection runs ONCE at startup and the result is cached, because probing
//! forks a process and creates a cgroup — doing that per execution would be a
//! real cost for an answer that cannot change while the worker lives.

use std::path::PathBuf;
use std::sync::OnceLock;

use super::landlock;
use super::network;
use super::resources;
use super::types::SandboxCapabilities;

/// Everything detection learned, including the cgroup parent to create leaves
/// under (absent when no delegated subtree exists).
#[derive(Debug, Clone)]
pub struct HostSandboxSupport {
    pub capabilities: SandboxCapabilities,
    pub cgroup_parent: Option<PathBuf>,
}

static DETECTED: OnceLock<HostSandboxSupport> = OnceLock::new();

/// Probes the host, once. Subsequent calls return the cached result.
pub fn detect() -> &'static HostSandboxSupport {
    DETECTED.get_or_init(probe_now)
}

fn probe_now() -> HostSandboxSupport {
    /* --- filesystem: Landlock ---------------------------------------- */
    // Two conditions, both required. The ABI query proves the syscall exists;
    // actually creating a ruleset proves the LSM is enabled rather than merely
    // compiled in (a kernel with landlock absent from `lsm=` returns a version
    // but refuses to create a ruleset).
    let landlock_abi = landlock::abi_version().unwrap_or(0);
    let filesystem_isolation = landlock_abi >= 1 && landlock::Ruleset::create(landlock_abi).is_ok();

    /* --- network: namespace ------------------------------------------- */
    let network_isolation = network::probe_network_isolation();

    /* --- resources: cgroup v2 ----------------------------------------- */
    let (cgroup_parent, cgroup) = match resources::probe_support() {
        Some((parent, support)) => (Some(parent), support),
        None => (None, resources::CgroupSupport::default()),
    };

    let capabilities = SandboxCapabilities {
        filesystem_isolation,
        network_isolation,
        memory_limit: cgroup.memory,
        process_limit: cgroup.pids,
        cpu_limit: cgroup.cpu,
        landlock_abi,
    };

    tracing::info!(
        filesystem_isolation,
        network_isolation,
        memory_limit = capabilities.memory_limit,
        process_limit = capabilities.process_limit,
        cpu_limit = capabilities.cpu_limit,
        landlock_abi,
        "sandbox host capabilities detected"
    );

    HostSandboxSupport {
        capabilities,
        cgroup_parent,
    }
}

/// A one-line human summary for health output and startup logs.
///
/// Deliberately enumerates each mechanism rather than collapsing to a
/// `sandboxed: true` boolean (§25): partial isolation reported as complete is
/// exactly the misinformation this slice exists to avoid.
pub fn summary(capabilities: SandboxCapabilities) -> String {
    fn mark(on: bool) -> &'static str {
        if on {
            "yes"
        } else {
            "no"
        }
    }
    format!(
        "filesystem={} (landlock abi {}) network={} memory={} processes={} cpu={}",
        mark(capabilities.filesystem_isolation),
        capabilities.landlock_abi,
        mark(capabilities.network_isolation),
        mark(capabilities.memory_limit),
        mark(capabilities.process_limit),
        mark(capabilities.cpu_limit),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detection_is_cached_and_stable() {
        let first = detect();
        let second = detect();
        assert_eq!(first.capabilities, second.capabilities);
        assert!(std::ptr::eq(first, second), "detection must run once");
    }

    #[test]
    fn a_reported_landlock_abi_is_consistent_with_the_filesystem_flag() {
        let support = detect();
        if support.capabilities.filesystem_isolation {
            assert!(
                support.capabilities.landlock_abi >= 1,
                "claiming filesystem isolation requires a real ABI"
            );
        }
    }

    #[test]
    fn a_reported_resource_limit_implies_a_cgroup_parent_was_found() {
        let support = detect();
        if support.capabilities.memory_limit || support.capabilities.process_limit {
            assert!(
                support.cgroup_parent.is_some(),
                "a limit cannot be enforced without somewhere to create the cgroup"
            );
        }
    }

    #[test]
    fn the_summary_names_every_mechanism_separately() {
        let s = summary(SandboxCapabilities {
            filesystem_isolation: true,
            network_isolation: true,
            memory_limit: true,
            process_limit: true,
            cpu_limit: false,
            landlock_abi: 4,
        });
        for key in ["filesystem", "network", "memory", "processes", "cpu"] {
            assert!(s.contains(key), "summary must name {key}");
        }
        assert!(
            !s.contains("sandboxed=true"),
            "no blanket boolean; partial isolation must never read as complete"
        );
        assert!(s.contains("cpu=no"), "an unavailable mechanism reports no");
    }

    #[test]
    fn detection_leaves_no_cgroup_residue() {
        let support = detect();
        let Some(parent) = &support.cgroup_parent else {
            return;
        };
        let leftovers: Vec<_> = std::fs::read_dir(parent)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| {
                e.file_name()
                    .to_string_lossy()
                    .starts_with("companyos-capprobe")
            })
            .collect();
        assert!(leftovers.is_empty(), "capability probes must clean up");
    }
}
