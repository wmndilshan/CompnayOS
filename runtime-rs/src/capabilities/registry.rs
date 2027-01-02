//! The capability registry (§8/§9/§10/§11/§80/§81).
//!
//! A compile-time set of capability implementations, built ONCE at startup and
//! read-only thereafter. There is no runtime mutation, no dynamic loading, and
//! no fuzzy matching: a request either names a registered id exactly or is
//! refused with a typed `UNSUPPORTED_CAPABILITY` (§11).
//!
//! Registration fails deterministically on a duplicate id rather than silently
//! overwriting (§10). A silent overwrite is the worst possible outcome here:
//! two implementations would both look registered while only one ran, and the
//! one that ran would depend on link order.

use std::collections::BTreeMap;
use std::sync::Arc;

use super::types::{Capability, CapabilityDescriptor};

/// A registry construction failure. Surfaced at startup, never at first
/// request (§81) — a runtime whose capability table is wrong must not accept
/// work and discover the problem later under load.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RegistryError {
    /// Two capabilities claim the same id.
    DuplicateId(String),
    /// A descriptor is structurally invalid (empty id, version 0).
    InvalidDescriptor { id: String, reason: String },
}

impl std::fmt::Display for RegistryError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            RegistryError::DuplicateId(id) => {
                write!(f, "duplicate capability id registered: {id}")
            }
            RegistryError::InvalidDescriptor { id, reason } => {
                write!(f, "invalid capability descriptor for {id:?}: {reason}")
            }
        }
    }
}

impl std::error::Error for RegistryError {}

/// The read-only capability table.
///
/// `BTreeMap` rather than `HashMap` so `ids()` is deterministically ordered
/// without a sort at every call — Health reports this list, and a list whose
/// order changed per process start would make two health responses look
/// different when nothing had changed.
/// `Debug` is derived over the ids only — the trait objects have no useful
/// debug form, and a test that fails on a duplicate registration needs to see
/// which ids were present.
#[derive(Default)]
pub struct CapabilityRegistry {
    entries: BTreeMap<&'static str, Arc<dyn Capability>>,
}

impl std::fmt::Debug for CapabilityRegistry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CapabilityRegistry")
            .field("ids", &self.entries.keys().collect::<Vec<_>>())
            .finish()
    }
}

impl CapabilityRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Adds one capability. Validates its descriptor and refuses a duplicate
    /// id. Consumes and returns `self` so `build()` reads as a declaration.
    pub fn register(
        mut self,
        capability: Arc<dyn Capability>,
    ) -> Result<Self, (Self, RegistryError)> {
        let descriptor = capability.descriptor();
        if let Err(err) = validate(&descriptor) {
            return Err((self, err));
        }
        if self.entries.contains_key(descriptor.id) {
            return Err((self, RegistryError::DuplicateId(descriptor.id.to_string())));
        }
        self.entries.insert(descriptor.id, capability);
        Ok(self)
    }

    /// Exact-match lookup. No prefix matching, no case folding, no "did you
    /// mean" — an unknown id is unknown (§11).
    pub fn get(&self, id: &str) -> Option<&Arc<dyn Capability>> {
        self.entries.get(id)
    }

    /// The descriptor for an id, without cloning the implementation. This is
    /// what the engine resolves BEFORE its durable claim, because the
    /// execution class it carries is what decides whether an orphaned STARTED
    /// record may be re-run (§17).
    pub fn descriptor(&self, id: &str) -> Option<CapabilityDescriptor> {
        self.entries.get(id).map(|c| c.descriptor())
    }

    /// Registered ids, deterministically ordered. Reported verbatim by Health
    /// (§80) — it is the truth about this build, never a curated list.
    pub fn ids(&self) -> Vec<String> {
        self.entries.keys().map(|id| id.to_string()).collect()
    }

    pub fn descriptors(&self) -> Vec<CapabilityDescriptor> {
        self.entries.values().map(|c| c.descriptor()).collect()
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

/// Structural validation of one descriptor (§81). Cheap, exhaustive over the
/// fields that have a meaningful invariant, and run at registration so a bad
/// descriptor is a startup failure.
fn validate(descriptor: &CapabilityDescriptor) -> Result<(), RegistryError> {
    if descriptor.id.trim().is_empty() {
        return Err(RegistryError::InvalidDescriptor {
            id: descriptor.id.to_string(),
            reason: "id must not be empty".into(),
        });
    }
    if descriptor.id.trim() != descriptor.id {
        return Err(RegistryError::InvalidDescriptor {
            id: descriptor.id.to_string(),
            reason: "id must not carry surrounding whitespace".into(),
        });
    }
    // Version 0 would be indistinguishable from "unset" once it participates
    // in the fingerprint (§40), so it is refused rather than defaulted.
    if descriptor.version == 0 {
        return Err(RegistryError::InvalidDescriptor {
            id: descriptor.id.to_string(),
            reason: "version must be >= 1".into(),
        });
    }
    if descriptor.description.trim().is_empty() {
        return Err(RegistryError::InvalidDescriptor {
            id: descriptor.id.to_string(),
            reason: "description must not be empty".into(),
        });
    }
    Ok(())
}

/// Builds the registry this binary serves (§8).
///
/// This function IS the registration point — the complete, auditable list of
/// what this build can execute. Adding a capability means adding a line here
/// and nothing else; there is no second table to keep in step.
///
/// Note what is absent and stays absent (§20/§85): no git write, no network,
/// no MCP, no deployment, no email, no dynamic plugin.
///
/// Slice 13 adds exactly ONE effectful capability, `process.exec`, and it takes
/// the worker's `ProcessPolicy` as a constructor argument rather than building
/// its own. That is deliberate: the executable allowlist is a property of the
/// WORKER, established once at startup, and nothing downstream of this call can
/// widen it. A build with no process policy (`None`) simply does not register
/// the capability, and a request naming it is refused as unsupported — which is
/// how a worker running without a resolvable allowlist stays safe rather than
/// half-configured.
pub fn build(
    process_policy: Option<Arc<crate::process::policy::ProcessPolicy>>,
) -> Result<CapabilityRegistry, RegistryError> {
    let registry = CapabilityRegistry::new();
    let registry = registry
        .register(Arc::new(super::hash_files::HashFiles))
        .map_err(|(_, e)| e)?;
    let registry = registry
        .register(Arc::new(super::repository_scan::RepositoryScan))
        .map_err(|(_, e)| e)?;
    // Slice 14's Git family shares the SAME process policy as `process.exec`,
    // for the same reason: the executable allowlist (which includes `git`) is
    // a property of the worker, resolved once at startup. A worker with no
    // resolvable policy registers neither, so a request naming one is refused
    // as unsupported rather than reaching a half-configured runtime.
    // Writes files of one agent worktree, starts nothing, so it needs no policy.
    #[cfg(target_os = "linux")]
    let registry = registry
        .register(Arc::new(super::code::edit::CodeEdit::new()))
        .map_err(|(_, e)| e)?;
    let registry = match process_policy {
        Some(policy) => {
            let offer = super::service::Offer::configured().map_err(|reason| {
                RegistryError::InvalidDescriptor {
                    id: "process.exec".into(),
                    reason,
                }
            })?;
            let environments =
                super::dependencies::Environments::configured().map_err(|reason| {
                    RegistryError::InvalidDescriptor {
                        id: "environment.prepare".into(),
                        reason,
                    }
                })?;
            let registry = registry
                .register(Arc::new(super::dependencies::EnvironmentPrepare::new(
                    policy.clone(),
                    environments.clone(),
                )))
                .map_err(|(_, e)| e)?
                .register(Arc::new(
                    super::process_exec::ProcessExec::new(policy.clone())
                        .with_services(offer)
                        .with_environments(environments),
                ))
                .map_err(|(_, e)| e)?;

            // ONE runner shared by all of them, so there is exactly
            // one git-invoking code path in the process (§55).
            let git = Arc::new(super::git::GitRunner::new(policy));
            let registry = registry
                .register(Arc::new(super::git::worktree::WorktreeCreate::new(
                    git.clone(),
                )))
                .map_err(|(_, e)| e)?;
            let registry = registry
                .register(Arc::new(super::git::worktree::WorktreeRemove::new(
                    git.clone(),
                )))
                .map_err(|(_, e)| e)?;
            let registry = registry
                .register(Arc::new(super::git::worktree::WorktreeReconcile::new(
                    git.clone(),
                )))
                .map_err(|(_, e)| e)?;
            let registry = registry
                .register(Arc::new(super::git::status::GitStatus::new(git.clone())))
                .map_err(|(_, e)| e)?;
            let registry = registry
                .register(Arc::new(super::git::diff::GitDiff::new(git.clone())))
                .map_err(|(_, e)| e)?;
            let registry = registry
                .register(Arc::new(super::git::deliver::BranchCreate::new(
                    git.clone(),
                )))
                .map_err(|(_, e)| e)?;
            registry
                .register(Arc::new(super::git::deliver::BranchRead::new(git.clone())))
                .map_err(|(_, e)| e)?
                .register(Arc::new(super::git::patch::GitPatchValidate::new(git)))
                .map_err(|(_, e)| e)?
        }
        None => registry,
    };
    // Test seams. Real mechanisms, same rules as everything above, structurally
    // unreachable from CompanyOS — see the module docs for why they are not
    // behind `#[cfg(test)]`.
    let registry = registry
        .register(Arc::new(super::test_seams::TestDelay))
        .map_err(|(_, e)| e)?;
    let registry = registry
        .register(Arc::new(super::test_seams::TestEffectCounter))
        .map_err(|(_, e)| e)?;
    Ok(registry)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capabilities::types::{CapabilityContext, CapabilityResult, IdempotencyClass};

    /// A minimal REAL `Capability` implementation used to construct registry
    /// scenarios the four shipped capabilities cannot express — a duplicate
    /// id, a version-0 descriptor, an empty id. It is not a stand-in for a
    /// production capability and asserts nothing about capability behaviour;
    /// it exists so the REGISTRY's own invariants can be tested against
    /// descriptors that must never exist in a real build. `#[cfg(test)]`, so
    /// it is absent from every shipped binary.
    struct DescriptorFixture(CapabilityDescriptor);

    #[tonic::async_trait]
    impl Capability for DescriptorFixture {
        fn descriptor(&self) -> CapabilityDescriptor {
            self.0
        }
        async fn execute(
            &self,
            _ctx: &CapabilityContext,
            _input: serde_json::Value,
        ) -> CapabilityResult {
            Ok(serde_json::json!({}))
        }
    }

    fn descriptor(id: &'static str) -> CapabilityDescriptor {
        CapabilityDescriptor {
            id,
            version: 1,
            execution_class: IdempotencyClass::Pure,
            description: "fixture",
            test_seam: false,
        }
    }

    /// The registry a shipped worker builds, with a real process policy.
    fn real_registry() -> CapabilityRegistry {
        build(Some(Arc::new(
            crate::process::test_support::fixture_policy(),
        )))
        .expect("the shipped registry must build")
    }

    #[test]
    fn the_real_registry_builds_and_lists_what_this_binary_serves() {
        let registry = real_registry();
        let ids = registry.ids();
        assert!(ids.contains(&"hash.files".to_string()));
        assert!(ids.contains(&"repository.scan".to_string()));
        assert!(ids.contains(&"process.exec".to_string()));
        // Deterministic order, so two Health responses agree.
        let mut sorted = ids.clone();
        sorted.sort();
        assert_eq!(ids, sorted);
    }

    #[test]
    fn the_pure_capabilities_stay_pure_and_versioned() {
        let registry = real_registry();
        for id in ["hash.files", "repository.scan"] {
            let d = registry.descriptor(id).expect("must be registered");
            assert_eq!(d.execution_class, IdempotencyClass::Pure, "{id}");
            assert!(d.version >= 1, "{id}");
            assert!(!d.test_seam, "{id} is production surface");
        }
    }

    /// The effectful production capabilities are an EXPLICIT, closed list.
    /// Anything else effectful appearing here must be a deliberate, reviewed
    /// change — not something that slid in.
    ///
    /// Slice 13 contributed `process.exec`; Slice 14 adds the two worktree
    /// capabilities, which genuinely write to the filesystem. The other three
    /// Git capabilities are read-only and must stay PURE.
    ///
    /// `code.edit` changes files of one agent worktree and nothing else.
    /// `environment.prepare` adds a folder of installed packages to the worker's own
    /// store and nothing to a repository.
    /// `git.branch.create` adds one commit and one new `companyos/` branch to a
    /// repository, for a patch a person approved; it cannot move a branch.
    const EFFECTFUL_PRODUCTION_CAPABILITIES: &[&str] = &[
        "process.exec",
        "git.worktree.create",
        "git.worktree.remove",
        "git.branch.create",
        "code.edit",
        "environment.prepare",
    ];

    #[test]
    fn only_the_declared_capabilities_are_effectful() {
        let registry = real_registry();
        for id in ["git.commit", "http.request", "mcp.call", "deploy.run"] {
            assert!(registry.get(id).is_none(), "{id} must not be registered");
        }
        for id in EFFECTFUL_PRODUCTION_CAPABILITIES {
            let d = registry
                .descriptor(id)
                .unwrap_or_else(|| panic!("{id} must be registered when a policy is supplied"));
            assert_eq!(d.execution_class, IdempotencyClass::NonIdempotent, "{id}");
            assert!(!d.test_seam, "{id} is production surface");
        }

        for d in registry.descriptors() {
            if d.execution_class != IdempotencyClass::Pure {
                assert!(
                    d.test_seam || EFFECTFUL_PRODUCTION_CAPABILITIES.contains(&d.id),
                    "{} is effectful but is neither a seam nor a declared effectful capability",
                    d.id
                );
            }
        }
    }

    /// The Slice 14 boundary (§10), asserted structurally: the Git family
    /// exists, and the capabilities that would let an agent publish work do
    /// not. Those belong to a later governance slice.
    #[test]
    fn the_git_family_is_registered_and_carries_no_write_to_a_remote() {
        let registry = real_registry();
        for id in [
            "git.worktree.create",
            "git.worktree.remove",
            "git.worktree.reconcile",
            "git.status",
            "git.diff",
            "git.patch.validate",
        ] {
            assert!(registry.get(id).is_some(), "{id} must be registered");
        }
        for forbidden in [
            "git.push",
            "git.commit",
            "git.merge",
            "git.resetHard",
            "git.clean",
            "git.remote.setUrl",
            "git.patch.apply",
            "git.add",
        ] {
            assert!(
                registry.get(forbidden).is_none(),
                "{forbidden} must NOT exist in this slice"
            );
        }
    }

    /// The read-only Git capabilities must stay PURE — and that is only
    /// honest because `git.diff` uses a scratch index (see its module docs).
    #[test]
    fn the_read_only_git_capabilities_are_pure() {
        let registry = real_registry();
        for id in [
            "git.status",
            "git.diff",
            "git.patch.validate",
            "git.worktree.reconcile",
        ] {
            let d = registry.descriptor(id).expect("registered");
            assert_eq!(d.execution_class, IdempotencyClass::Pure, "{id}");
            assert!(
                d.execution_class.safe_to_rerun_after_unknown_outcome(),
                "{id}"
            );
        }
    }

    /// A worker with no resolvable executable allowlist does not register
    /// process.exec at all, so a request naming it is refused as unsupported
    /// rather than reaching a half-configured policy.
    #[test]
    fn without_a_process_policy_the_capability_is_simply_absent() {
        let registry = build(None).unwrap();
        assert!(registry.get("process.exec").is_none());
        assert!(registry.get("hash.files").is_some());
    }

    #[test]
    fn a_duplicate_id_fails_registration_instead_of_overwriting() {
        let registry = CapabilityRegistry::new()
            .register(Arc::new(DescriptorFixture(descriptor("a.b"))))
            .expect("first registration succeeds");
        let err = registry
            .register(Arc::new(DescriptorFixture(descriptor("a.b"))))
            .expect_err("a duplicate id must fail")
            .1;
        assert_eq!(err, RegistryError::DuplicateId("a.b".to_string()));
    }

    #[test]
    fn an_unknown_id_is_none_never_a_fuzzy_match() {
        let registry = CapabilityRegistry::new()
            .register(Arc::new(DescriptorFixture(descriptor("hash.files"))))
            .unwrap();
        assert!(registry.get("hash.files").is_some());
        // No prefix, substring, case or "did you mean" matching.
        assert!(registry.get("hash").is_none());
        assert!(registry.get("hash.files.extra").is_none());
        assert!(registry.get("HASH.FILES").is_none());
        assert!(registry.get("").is_none());
        assert!(registry.descriptor("nope").is_none());
    }

    #[test]
    fn an_invalid_descriptor_is_refused_at_registration() {
        let mut bad = descriptor("x.y");
        bad.version = 0;
        assert!(matches!(
            CapabilityRegistry::new()
                .register(Arc::new(DescriptorFixture(bad)))
                .expect_err("version 0 must be refused")
                .1,
            RegistryError::InvalidDescriptor { .. }
        ));

        let empty = CapabilityDescriptor {
            id: "",
            version: 1,
            execution_class: IdempotencyClass::Pure,
            description: "fixture",
            test_seam: false,
        };
        assert!(matches!(
            CapabilityRegistry::new()
                .register(Arc::new(DescriptorFixture(empty)))
                .expect_err("an empty id must be refused")
                .1,
            RegistryError::InvalidDescriptor { .. }
        ));
    }

    #[test]
    fn registry_reports_its_size_honestly() {
        let empty = CapabilityRegistry::new();
        assert!(empty.is_empty());
        assert_eq!(empty.len(), 0);
        let one = empty
            .register(Arc::new(DescriptorFixture(descriptor("a.b"))))
            .unwrap();
        assert_eq!(one.len(), 1);
        assert!(!one.is_empty());
    }
}
