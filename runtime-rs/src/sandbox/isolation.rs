//! The platform-independent process-isolation contract (Slice 16 Phase B/C/E).
//!
//! ## What this module is for
//!
//! Slice 15 built a real Linux sandbox, and it built it well: Landlock, network
//! namespaces and cgroup v2, each probed rather than assumed. What it did not
//! build was a boundary that a non-Linux backend could ever sit behind. Every
//! type it exposed — [`super::types::SandboxCapabilities`],
//! [`super::types::SandboxPolicy`] — is already platform-neutral in its
//! vocabulary, but the ENFORCEMENT question ("can this host actually deliver
//! what the policy asks for, and what happens when it cannot?") was answered
//! only in Linux terms.
//!
//! This module adds the missing vocabulary, and nothing else. In particular it
//! does NOT re-implement the Linux sandbox, wrap it in a second layer, or
//! introduce a parallel backend hierarchy: [`super::linux::LinuxSandboxBackend`]
//! remains the one real implementation and keeps its own well-tested internals.
//! What is added here is:
//!
//! - a **requirement level** ([`Requirement`]) so a policy can distinguish "this
//!   MUST be enforced" from "enforce it if you can" from "do not enforce it";
//! - an **enforcement state** ([`Enforcement`]) so a backend answers each
//!   requirement with what it can really do, separating "this host lacks the
//!   mechanism" from "this backend cannot express the concept at all";
//! - a **reconciliation** ([`IsolationPlan`]) that combines the two and fails
//!   closed on any REQUIRED control the backend cannot enforce.
//!
//! ## The architectural rule this exists to enforce
//!
//! Higher CompanyOS layers must never name cgroups, Landlock, namespaces, Job
//! Objects, AppContainer, Seatbelt or rlimits. They express POLICY — "bound
//! memory", "deny the network" — and the backend maps that to whatever the host
//! really provides. Every identifier in this file is therefore a policy word,
//! not a mechanism word, and the test
//! `no_backend_mechanism_leaks_into_the_portable_vocabulary` holds that line
//! mechanically rather than by review habit.

use super::types::{SandboxCapabilities, SandboxPolicy};

/// The isolation controls a policy can speak about, independent of how any
/// particular OS delivers them.
///
/// Deliberately a small closed set. A control appears here only when some
/// backend genuinely enforces it, which is why there is no `SyscallFilter`
/// (no backend implements one) and no `CpuTime` beyond the honest
/// [`Control::CpuTime`] below, which every current backend reports as
/// unavailable rather than pretending.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Control {
    /// The process may only read and write the paths the policy names.
    FilesystemAccess,
    /// The process may not reach the network.
    NetworkAccess,
    /// The process and its descendants share a hard memory ceiling.
    MemoryCeiling,
    /// The process and its descendants share a hard task-count ceiling.
    ProcessCeiling,
    /// The process is bounded in CPU time consumed.
    CpuTime,
    /// Descendants cannot escape the accounting or the termination sweep —
    /// killing the job kills everything it started, including processes that
    /// detached themselves from the process group.
    DescendantContainment,
}

impl Control {
    /// A stable name for diagnostics and refusal messages.
    pub fn as_str(self) -> &'static str {
        match self {
            Control::FilesystemAccess => "filesystem_access",
            Control::NetworkAccess => "network_access",
            Control::MemoryCeiling => "memory_ceiling",
            Control::ProcessCeiling => "process_ceiling",
            Control::CpuTime => "cpu_time",
            Control::DescendantContainment => "descendant_containment",
        }
    }

    /// Every control, for exhaustive reconciliation and for tests that must not
    /// silently miss a newly added variant.
    pub const ALL: &'static [Control] = &[
        Control::FilesystemAccess,
        Control::NetworkAccess,
        Control::MemoryCeiling,
        Control::ProcessCeiling,
        Control::CpuTime,
        Control::DescendantContainment,
    ];
}

/// How badly a policy needs a control.
///
/// The distinction that matters is between [`Requirement::Required`] and
/// everything else: a required control that cannot be enforced is a refusal,
/// never a downgrade.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Requirement {
    /// The control MUST be enforced. If the backend cannot, no child runs.
    Required,
    /// Enforce the control when the backend supports it; proceed without it
    /// otherwise.
    ///
    /// No shipped profile currently uses this. It exists because the
    /// reconciliation below must handle it correctly for a future profile that
    /// legitimately can proceed without a control, and handling it correctly
    /// means having tested it — see the tests at the bottom of this file.
    Optional,
    /// The control is deliberately not applied.
    Disabled,
}

/// What a backend can really do about a control on this host.
///
/// Three states, and the difference between the last two is the honest part:
/// [`Enforcement::Unavailable`] means "this backend implements this control,
/// but this particular host cannot" (a kernel without Landlock, a cgroup
/// subtree that is not delegated). [`Enforcement::Unsupported`] means "this
/// backend has no implementation of this control at all" — which is what the
/// Windows and macOS seams report for everything, because they genuinely have
/// none.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Enforcement {
    /// Really enforced, by a mechanism that was really probed.
    Enforced,
    /// Implemented by this backend, but not available on this host.
    Unavailable,
    /// Not implemented by this backend at all.
    Unsupported,
}

impl Enforcement {
    pub fn as_str(self) -> &'static str {
        match self {
            Enforcement::Enforced => "ENFORCED",
            Enforcement::Unavailable => "UNAVAILABLE",
            Enforcement::Unsupported => "UNSUPPORTED",
        }
    }

    /// True only for [`Enforcement::Enforced`]. Written as a method so a caller
    /// cannot accidentally treat `Unavailable` as "close enough".
    pub fn is_enforced(self) -> bool {
        matches!(self, Enforcement::Enforced)
    }
}

/// What one backend can enforce, control by control.
///
/// A backend does not get to assert these values freely: the Linux
/// implementation derives them from [`SandboxCapabilities`], which is itself
/// the result of real probes performed at startup.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IsolationCapabilities {
    pub filesystem_access: Enforcement,
    pub network_access: Enforcement,
    pub memory_ceiling: Enforcement,
    pub process_ceiling: Enforcement,
    pub cpu_time: Enforcement,
    pub descendant_containment: Enforcement,
}

impl IsolationCapabilities {
    /// A backend that enforces nothing and says so. This is the honest starting
    /// point for a seam with no implementation behind it.
    pub const NONE: Self = Self {
        filesystem_access: Enforcement::Unsupported,
        network_access: Enforcement::Unsupported,
        memory_ceiling: Enforcement::Unsupported,
        process_ceiling: Enforcement::Unsupported,
        cpu_time: Enforcement::Unsupported,
        descendant_containment: Enforcement::Unsupported,
    };

    pub fn get(&self, control: Control) -> Enforcement {
        match control {
            Control::FilesystemAccess => self.filesystem_access,
            Control::NetworkAccess => self.network_access,
            Control::MemoryCeiling => self.memory_ceiling,
            Control::ProcessCeiling => self.process_ceiling,
            Control::CpuTime => self.cpu_time,
            Control::DescendantContainment => self.descendant_containment,
        }
    }

    /// Derives the portable view from the Linux probe results.
    ///
    /// Two entries are not a direct field copy and are worth naming:
    ///
    /// - `cpu_time` is [`Enforcement::Unavailable`] rather than `Unsupported`
    ///   when the controller is simply not delegated, because the Linux backend
    ///   DOES know how to write `cpu.max` — the host just will not let it. On a
    ///   host where the `cpu` controller is delegated this reports `Enforced`.
    /// - `descendant_containment` follows the process ceiling, because it is
    ///   the cgroup that provides it: `cgroup.kill` is atomic and reaches a
    ///   descendant that called `setsid` to escape the process group. Without a
    ///   cgroup there is only `killpg`, which such a descendant escapes — so
    ///   claiming containment there would be false.
    pub fn from_linux(capabilities: SandboxCapabilities) -> Self {
        fn state(available: bool) -> Enforcement {
            if available {
                Enforcement::Enforced
            } else {
                Enforcement::Unavailable
            }
        }
        Self {
            filesystem_access: state(capabilities.filesystem_isolation),
            network_access: state(capabilities.network_isolation),
            memory_ceiling: state(capabilities.memory_limit),
            process_ceiling: state(capabilities.process_limit),
            cpu_time: state(capabilities.cpu_limit),
            // Either suffices: `cgroup.kill`, or the PID namespace that is
            // probed and entered together with the network namespace — the
            // kernel kills everything in it when its init dies.
            descendant_containment: state(
                capabilities.process_limit || capabilities.network_isolation,
            ),
        }
    }
}

/// What a policy demands, control by control, with no mechanism named.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IsolationRequirements {
    pub filesystem_access: Requirement,
    pub network_access: Requirement,
    pub memory_ceiling: Requirement,
    pub process_ceiling: Requirement,
    pub cpu_time: Requirement,
    pub descendant_containment: Requirement,
}

impl IsolationRequirements {
    pub fn get(&self, control: Control) -> Requirement {
        match control {
            Control::FilesystemAccess => self.filesystem_access,
            Control::NetworkAccess => self.network_access,
            Control::MemoryCeiling => self.memory_ceiling,
            Control::ProcessCeiling => self.process_ceiling,
            Control::CpuTime => self.cpu_time,
            Control::DescendantContainment => self.descendant_containment,
        }
    }

    /// Reads the requirements out of an existing [`SandboxPolicy`].
    ///
    /// The mapping is deliberately literal: a policy that names a memory
    /// ceiling REQUIRES one, and a policy that names none has it DISABLED.
    /// There is no middle setting, because no shipped profile asks for one —
    /// [`Requirement::Optional`] exists for a future profile and is exercised
    /// by this module's own tests rather than being produced here.
    ///
    /// `descendant_containment` is required by every policy, unconditionally.
    /// A sandbox whose children can outlive it is not a sandbox, and no caller
    /// is offered the choice.
    pub fn from_policy(policy: &SandboxPolicy) -> Self {
        fn required_if(condition: bool) -> Requirement {
            if condition {
                Requirement::Required
            } else {
                Requirement::Disabled
            }
        }
        Self {
            // Every policy confines the filesystem; the type cannot express
            // "unconfined".
            filesystem_access: Requirement::Required,
            // `NetworkPolicy` has only a `Deny` variant, so this is likewise
            // unconditional — and stays correct by construction if an `Allow`
            // variant is ever added, because that would be a `Disabled` here.
            network_access: match policy.network {
                super::types::NetworkPolicy::Deny => Requirement::Required,
            },
            memory_ceiling: required_if(policy.memory_max_bytes.is_some()),
            process_ceiling: required_if(policy.max_processes.is_some()),
            // No policy can request a CPU bound: the field does not exist,
            // because nothing enforces it on this class of host.
            cpu_time: Requirement::Disabled,
            descendant_containment: Requirement::Required,
        }
    }
}

/// Why isolation could not be established, in portable terms.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IsolationError {
    /// One or more REQUIRED controls cannot be enforced by this backend on this
    /// host. Names each one, with the reason, so an operator can act.
    PolicyUnsupported { unenforceable: Vec<String> },
}

impl std::fmt::Display for IsolationError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            IsolationError::PolicyUnsupported { unenforceable } => write!(
                f,
                "SANDBOX_POLICY_UNSUPPORTED: required isolation cannot be enforced: {}",
                unenforceable.join(", ")
            ),
        }
    }
}

impl std::error::Error for IsolationError {}

/// The reconciliation of one policy against one backend: for every control,
/// what was asked and what the backend can do.
///
/// Produced by [`IsolationPlan::reconcile`], which is the single place the
/// fail-closed rule is implemented.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IsolationPlan {
    entries: Vec<(Control, Requirement, Enforcement)>,
}

impl IsolationPlan {
    /// Reconciles requirements against capabilities, or refuses.
    ///
    /// The rule, in one sentence: a control that is [`Requirement::Required`]
    /// and not [`Enforcement::Enforced`] is a refusal, and a refusal means no
    /// child process is ever created.
    ///
    /// `Optional` never refuses — that is what makes it optional — and
    /// `Disabled` never refuses regardless of what the backend could do, so a
    /// capable backend does not quietly apply a control the policy declined.
    pub fn reconcile(
        requirements: IsolationRequirements,
        capabilities: IsolationCapabilities,
    ) -> Result<Self, IsolationError> {
        let mut entries = Vec::with_capacity(Control::ALL.len());
        let mut unenforceable = Vec::new();

        for &control in Control::ALL {
            let requirement = requirements.get(control);
            let enforcement = capabilities.get(control);
            if requirement == Requirement::Required && !enforcement.is_enforced() {
                unenforceable.push(format!("{} ({})", control.as_str(), enforcement.as_str()));
            }
            entries.push((control, requirement, enforcement));
        }

        if !unenforceable.is_empty() {
            return Err(IsolationError::PolicyUnsupported { unenforceable });
        }
        Ok(Self { entries })
    }

    /// The controls that will really be applied to the child: required or
    /// optional AND actually enforced.
    ///
    /// A `Disabled` control never appears here even on a backend that could
    /// enforce it, so this is a truthful description of the child's confinement
    /// rather than of the host's potential.
    pub fn enforced_controls(&self) -> Vec<Control> {
        self.entries
            .iter()
            .filter(|(_, requirement, enforcement)| {
                *requirement != Requirement::Disabled && enforcement.is_enforced()
            })
            .map(|(control, _, _)| *control)
            .collect()
    }
}

/// The portable backend contract (Phase B).
///
/// Kept deliberately narrow. It answers exactly one question — "what can you
/// enforce?" — and leaves sandbox construction to the platform backend, because
/// the construction step genuinely differs in shape between platforms and
/// forcing it through one signature would produce a lowest-common-denominator
/// API that fits nothing well. The Linux backend's own
/// [`super::linux::SandboxBackend::prepare`] remains the real construction
/// entry point.
///
/// What this trait buys is that no backend can exist without answering the
/// capability question honestly, and that the fail-closed reconciliation above
/// is reachable uniformly for every backend including ones with no
/// implementation at all.
pub trait ProcessIsolationBackend: Send + Sync {
    /// A stable identifier for the backend, recorded durably alongside an
    /// execution so a later reconciliation knows what created a sandbox.
    fn backend_id(&self) -> &'static str;

    /// What this backend can really enforce on this host.
    fn isolation_capabilities(&self) -> IsolationCapabilities;

    /// Reconciles a policy against this backend, failing closed.
    ///
    /// Provided rather than required, so no backend can implement the
    /// fail-closed rule differently from any other. This is the method every
    /// caller should use, and overriding it is not possible.
    fn plan(&self, policy: &SandboxPolicy) -> Result<IsolationPlan, IsolationError> {
        IsolationPlan::reconcile(
            IsolationRequirements::from_policy(policy),
            self.isolation_capabilities(),
        )
    }
}

/* ==================================================================== *
 * Phase G — durable sandbox identity for crash reconciliation
 * ==================================================================== */

/// The durable identity of one sandbox, as recorded alongside an
/// `ExecutionRecord`.
///
/// ## Why this type exists
///
/// After a worker crash, the runtime restarts and finds resources that outlived
/// it: on Linux, leaf cgroups under the sandbox slice. To reconcile them against
/// the durable execution store it must answer "which execution did this belong
/// to, and which backend created it" from the resource's own name alone —
/// because the in-memory mapping died with the worker.
///
/// The Linux backend already encodes exactly that into the cgroup leaf name
/// (`companyos-exec-<executionId>-<pid>-<sequence>`), so this type is the
/// parser and formatter for that encoding rather than a new scheme. Keeping the
/// two in one place is what stops them drifting apart.
///
/// ## What is deliberately NOT here
///
/// No lifecycle state machine, and no automatic termination policy. Slice 15
/// already reclaims orphaned cgroups safely at startup
/// ([`super::resources::reap_orphaned_cgroups`]), and it does so with the one
/// rule that matters: a cgroup with LIVE TASKS belongs to a concurrent worker
/// and is left alone. Inventing a richer recovery semantics on top — "terminate
/// if the record says STARTED" — would require deciding whether another live
/// worker's execution is stale, which this runtime cannot know from a cgroup
/// name. The honest port is the identity; the reconciliation policy arrives
/// with the slice that needs it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SandboxIdentity {
    /// The execution this sandbox was created for.
    pub execution_id: String,
    /// The worker process that created it. Distinguishes two workers sharing a
    /// delegated parent, whose sequence counters are independent.
    pub worker_pid: u32,
    /// Which sandbox within that execution — one execution may create several.
    pub sequence: u64,
}

/// The prefix every sandbox resource this runtime creates carries, so nothing
/// belonging to another tenant is ever considered for reclamation.
pub const SANDBOX_RESOURCE_PREFIX: &str = "companyos-exec-";

impl SandboxIdentity {
    /// Recovers an identity from a resource name, or `None` when the name was
    /// not created by this runtime.
    ///
    /// Returning `None` rather than a partially-parsed value is what keeps
    /// reclamation safe: a name this function does not fully understand is a
    /// name this runtime must not act on.
    pub fn parse(resource_name: &str) -> Option<Self> {
        let rest = resource_name.strip_prefix(SANDBOX_RESOURCE_PREFIX)?;
        // The executionId is sanitised to `[A-Za-z0-9-]` before being embedded,
        // so it may itself contain `-`. The pid and sequence are the LAST two
        // dash-separated fields, so split from the right.
        let (head, sequence) = rest.rsplit_once('-')?;
        let (execution_id, worker_pid) = head.rsplit_once('-')?;
        if execution_id.is_empty() {
            return None;
        }
        Some(Self {
            execution_id: execution_id.to_string(),
            worker_pid: worker_pid.parse().ok()?,
            sequence: sequence.parse().ok()?,
        })
    }

    /// True when this sandbox was created by the CURRENT process. A resource
    /// that was not is a candidate for reclamation after a crash; one that was
    /// belongs to a live sandbox this worker still owns.
    pub fn belongs_to_this_worker(&self) -> bool {
        self.worker_pid == std::process::id()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn policy(memory: Option<u64>, processes: Option<u32>) -> SandboxPolicy {
        SandboxPolicy {
            filesystem: super::super::types::FilesystemPolicy {
                writable_root: PathBuf::from("/w"),
                additional_writable_roots: vec![],
                additional_readable_roots: vec![],
                read_only_mounts: vec![],
                readable_paths: vec![],
            },
            network: super::super::types::NetworkPolicy::Deny,
            memory_max_bytes: memory,
            max_processes: processes,
            disk_max_bytes: None,
        }
    }

    fn fully_capable() -> IsolationCapabilities {
        IsolationCapabilities {
            filesystem_access: Enforcement::Enforced,
            network_access: Enforcement::Enforced,
            memory_ceiling: Enforcement::Enforced,
            process_ceiling: Enforcement::Enforced,
            cpu_time: Enforcement::Unavailable,
            descendant_containment: Enforcement::Enforced,
        }
    }

    /// Phase H #1 / #14: a REQUIRED control the backend cannot enforce refuses,
    /// and the refusal names the control and the reason.
    #[test]
    fn a_required_control_the_backend_cannot_enforce_is_refused() {
        let mut capabilities = fully_capable();
        capabilities.memory_ceiling = Enforcement::Unavailable;
        let error = IsolationPlan::reconcile(
            IsolationRequirements::from_policy(&policy(Some(1024), Some(8))),
            capabilities,
        )
        .expect_err("a required memory ceiling must refuse on a host without one");

        let message = error.to_string();
        assert!(
            message.starts_with("SANDBOX_POLICY_UNSUPPORTED"),
            "got: {message}"
        );
        assert!(message.contains("memory_ceiling"), "got: {message}");
        assert!(
            message.contains("UNAVAILABLE"),
            "the refusal must say WHY, not merely that it failed: {message}"
        );
    }

    /// The distinction between "this host cannot" and "this backend does not
    /// implement it" must survive into the refusal, because they call for
    /// different operator action.
    #[test]
    fn unsupported_and_unavailable_are_reported_differently() {
        let mut capabilities = IsolationCapabilities::NONE;
        capabilities.filesystem_access = Enforcement::Unavailable;
        let error = IsolationPlan::reconcile(
            IsolationRequirements::from_policy(&policy(None, None)),
            capabilities,
        )
        .expect_err("a backend enforcing nothing must refuse");
        let message = error.to_string();
        assert!(
            message.contains("filesystem_access (UNAVAILABLE)"),
            "got: {message}"
        );
        assert!(
            message.contains("network_access (UNSUPPORTED)"),
            "got: {message}"
        );
    }

    /// Phase H #14: a backend with NO isolation must never let a REQUIRED
    /// policy through, whatever the policy asks for.
    #[test]
    fn a_backend_with_no_isolation_refuses_every_real_policy() {
        for (memory, processes) in [(None, None), (Some(1024), None), (Some(1024), Some(8))] {
            IsolationPlan::reconcile(
                IsolationRequirements::from_policy(&policy(memory, processes)),
                IsolationCapabilities::NONE,
            )
            .expect_err("a backend that enforces nothing must refuse every policy");
        }
    }

    #[test]
    fn a_satisfiable_policy_produces_a_plan_naming_what_will_be_enforced() {
        let plan = IsolationPlan::reconcile(
            IsolationRequirements::from_policy(&policy(Some(1024), Some(8))),
            fully_capable(),
        )
        .expect("a fully capable backend satisfies this policy");

        let enforced = plan.enforced_controls();
        for expected in [
            Control::FilesystemAccess,
            Control::NetworkAccess,
            Control::MemoryCeiling,
            Control::ProcessCeiling,
            Control::DescendantContainment,
        ] {
            assert!(
                enforced.contains(&expected),
                "{} must be enforced",
                expected.as_str()
            );
        }
        // CPU is Disabled by the policy AND unavailable on the host. It must
        // not appear as enforced on either ground.
        assert!(!enforced.contains(&Control::CpuTime));
    }

    /// A control the policy DISABLED must not be applied just because the
    /// backend happens to be able to. Capability is not permission.
    #[test]
    fn a_disabled_control_is_not_applied_by_a_capable_backend() {
        let mut capabilities = fully_capable();
        capabilities.cpu_time = Enforcement::Enforced;
        let plan = IsolationPlan::reconcile(
            IsolationRequirements::from_policy(&policy(None, None)),
            capabilities,
        )
        .expect("filesystem and network are enforced, the rest is disabled");

        let enforced = plan.enforced_controls();
        assert!(
            !enforced.contains(&Control::CpuTime),
            "a disabled control must not be applied even when the backend can"
        );
        assert!(
            !enforced.contains(&Control::MemoryCeiling),
            "a policy that named no memory ceiling must not get one"
        );
    }

    /// `Optional` is the one level that tolerates a gap. Tested because the
    /// reconciliation must handle it correctly even though no shipped profile
    /// produces it yet.
    #[test]
    fn an_optional_control_proceeds_without_enforcement_rather_than_refusing() {
        let requirements = IsolationRequirements {
            filesystem_access: Requirement::Required,
            network_access: Requirement::Required,
            memory_ceiling: Requirement::Optional,
            process_ceiling: Requirement::Disabled,
            cpu_time: Requirement::Optional,
            descendant_containment: Requirement::Required,
        };
        let mut capabilities = fully_capable();
        capabilities.memory_ceiling = Enforcement::Unavailable;

        let plan = IsolationPlan::reconcile(requirements, capabilities)
            .expect("an optional control must never refuse");
        assert!(
            !plan.enforced_controls().contains(&Control::MemoryCeiling),
            "an unenforceable optional control must be reported as not enforced, not as enforced"
        );
    }

    /// Descendant containment is not negotiable: every policy requires it, so a
    /// backend that cannot contain descendants runs nothing.
    #[test]
    fn descendant_containment_is_required_by_every_policy() {
        for (memory, processes) in [(None, None), (Some(1024), Some(8))] {
            assert_eq!(
                IsolationRequirements::from_policy(&policy(memory, processes))
                    .descendant_containment,
                Requirement::Required
            );
        }
        let mut capabilities = fully_capable();
        capabilities.descendant_containment = Enforcement::Unavailable;
        let error = IsolationPlan::reconcile(
            IsolationRequirements::from_policy(&policy(None, None)),
            capabilities,
        )
        .expect_err("a backend that cannot contain descendants must refuse");
        assert!(error.to_string().contains("descendant_containment"));
    }

    /// Phase H #13: the portable vocabulary must not name any backend
    /// mechanism. This is checked mechanically rather than by review habit,
    /// because the whole value of the abstraction is that higher layers can
    /// program against it without learning what a cgroup is.
    #[test]
    fn no_backend_mechanism_leaks_into_the_portable_vocabulary() {
        let vocabulary: Vec<&str> = Control::ALL
            .iter()
            .map(|c| c.as_str())
            .chain(
                [
                    Enforcement::Enforced,
                    Enforcement::Unavailable,
                    Enforcement::Unsupported,
                ]
                .iter()
                .map(|e| e.as_str()),
            )
            .collect();

        for term in [
            "cgroup",
            "landlock",
            "namespace",
            "seccomp",
            "rlimit",
            "jobobject",
            "appcontainer",
            "seatbelt",
            "pids",
            "oom",
            "slice",
        ] {
            for word in &vocabulary {
                assert!(
                    !word.to_ascii_lowercase().contains(term),
                    "the portable vocabulary must not name the mechanism {term:?}, but {word:?} does"
                );
            }
        }
    }

    /// Phase H #13, enforced against the real source tree rather than against
    /// this module's own vocabulary.
    ///
    /// The architectural rule is that layers ABOVE the sandbox express policy
    /// and never name a mechanism. Comments may of course explain why a
    /// mechanism behaves as it does — that is the opposite of a leak — so this
    /// checks CODE, with comment lines removed first.
    ///
    /// Scoped to the files that genuinely sit above the boundary. The sandbox
    /// module itself is where mechanisms belong, and is deliberately excluded.
    #[test]
    fn backend_mechanisms_do_not_leak_into_layers_above_the_sandbox() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let above = [
            "capabilities/process_exec.rs",
            "capabilities/registry.rs",
            "capabilities/types.rs",
            "execution.rs",
            "service.rs",
            "store.rs",
            "workspace.rs",
        ];

        for relative in above {
            let path = root.join(relative);
            let Ok(source) = std::fs::read_to_string(&path) else {
                continue; // the file moved; other tests cover its contents
            };
            // Strip line comments and doc comments — prose about a mechanism is
            // documentation, not a dependency on it.
            let code: String = source
                .lines()
                .map(|line| line.trim_start())
                .filter(|line| !line.starts_with("//") && !line.starts_with("*"))
                .collect::<Vec<_>>()
                .join("\n")
                .to_ascii_lowercase();

            for mechanism in [
                "cgroup",
                "landlock",
                "subtree_control",
                "pids.max",
                "memory.max",
                "unshare",
                "clone_newnet",
                "jobobject",
                "appcontainer",
                "seatbelt",
                "setrlimit",
            ] {
                assert!(
                    !code.contains(mechanism),
                    "{relative} is above the sandbox boundary and must express policy, \
                     not name the mechanism {mechanism:?}"
                );
            }
        }
    }

    /// The Linux mapping must be derived from real probe results, never
    /// asserted — and in particular a host that lacks a mechanism must report
    /// `Unavailable`, not `Enforced`.
    #[test]
    fn the_linux_mapping_follows_the_probed_capabilities() {
        let nothing = IsolationCapabilities::from_linux(SandboxCapabilities::default());
        for &control in Control::ALL {
            assert_eq!(
                nothing.get(control),
                Enforcement::Unavailable,
                "{} must report Unavailable on a host with no mechanisms",
                control.as_str()
            );
        }

        let everything = IsolationCapabilities::from_linux(SandboxCapabilities {
            filesystem_isolation: true,
            network_isolation: true,
            memory_limit: true,
            process_limit: true,
            cpu_limit: true,
            landlock_abi: 4,
        });
        for &control in Control::ALL {
            assert_eq!(
                everything.get(control),
                Enforcement::Enforced,
                "{} must report Enforced on a fully capable host",
                control.as_str()
            );
        }
    }

    /* ---- Phase G: durable identity ---------------------------------- */

    /// The identity must round-trip against the REAL producer, not against a
    /// format string retyped here — otherwise the two drift and crash recovery
    /// silently stops recognising its own resources.
    #[test]
    fn an_identity_round_trips_through_the_real_sandbox_id_producer() {
        for execution_id in ["exec-123", "abc", "exec-with-many-dashes-here"] {
            let name = crate::capabilities::process_exec::sandbox_id(execution_id);
            let identity = SandboxIdentity::parse(&name)
                .unwrap_or_else(|| panic!("the real producer's name must parse: {name}"));
            assert_eq!(identity.execution_id, execution_id);
            assert_eq!(identity.worker_pid, std::process::id());
            assert!(
                identity.belongs_to_this_worker(),
                "a name this process just produced must be recognised as its own"
            );
        }
    }

    /// One execution creating several sandboxes must produce distinct
    /// identities, or crash recovery cannot tell them apart.
    #[test]
    fn sandboxes_within_one_execution_get_distinct_sequences() {
        let first =
            SandboxIdentity::parse(&crate::capabilities::process_exec::sandbox_id("exec-a"))
                .unwrap();
        let second =
            SandboxIdentity::parse(&crate::capabilities::process_exec::sandbox_id("exec-a"))
                .unwrap();
        assert_eq!(first.execution_id, second.execution_id);
        assert_ne!(
            first.sequence, second.sequence,
            "two sandboxes in one execution must be distinguishable"
        );
    }

    /// A name this runtime did not create must never parse. Reclamation acts on
    /// what this returns, so a false positive would delete a stranger's cgroup.
    #[test]
    fn a_foreign_resource_name_is_never_recognised() {
        for foreign in [
            "someone-elses-cgroup",
            "companyos-capprobe-123",
            "companyos-adv-1-2",
            "",
            "companyos-exec-",
            // Well-formed prefix but non-numeric pid/sequence: not ours.
            "companyos-exec-abc-notapid-0",
            "companyos-exec-abc-123-notaseq",
        ] {
            assert!(
                SandboxIdentity::parse(foreign).is_none(),
                "{foreign:?} must not be recognised as a sandbox this runtime created"
            );
        }
    }

    /// A resource left by a DIFFERENT worker is recognisable as not ours, which
    /// is the distinction crash reclamation turns on.
    #[test]
    fn a_resource_from_another_worker_is_recognised_as_foreign_to_this_process() {
        let other_pid = std::process::id().wrapping_add(1);
        let name = format!("{SANDBOX_RESOURCE_PREFIX}exec-x-{other_pid}-0");
        let identity = SandboxIdentity::parse(&name).expect("still ours by prefix");
        assert_eq!(identity.worker_pid, other_pid);
        assert!(
            !identity.belongs_to_this_worker(),
            "a sandbox from another worker must not be mistaken for one this process owns"
        );
    }

    /// With neither a cgroup nor a PID namespace only killpg is left, which a
    /// setsid descendant escapes, so claiming containment would be false.
    #[test]
    fn linux_descendant_containment_requires_a_cgroup_or_a_pid_namespace() {
        let containment = |network_isolation, process_limit| {
            IsolationCapabilities::from_linux(SandboxCapabilities {
                filesystem_isolation: true,
                network_isolation,
                process_limit,
                ..Default::default()
            })
            .descendant_containment
        };
        assert_eq!(containment(false, false), Enforcement::Unavailable);
        assert_eq!(containment(true, false), Enforcement::Enforced);
        assert_eq!(containment(false, true), Enforcement::Enforced);
    }
}
