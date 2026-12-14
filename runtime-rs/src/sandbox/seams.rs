//! Architecture seams for platforms this runtime does not yet isolate on
//! (Slice 16 Phase F).
//!
//! ## What these are, and what they are emphatically not
//!
//! These are module boundaries, not implementations. Each backend below
//! reports [`IsolationCapabilities::NONE`] — every control `UNSUPPORTED` — so
//! [`ProcessIsolationBackend::plan`] refuses every real policy, and no child
//! process can ever be created through them.
//!
//! That is the entire point. The alternative — a backend that returns success
//! and runs the program unconfined — is precisely the "fake security" this
//! project forbids, and it would be worse than having no backend at all,
//! because the runtime would report a sandbox that does not exist.
//!
//! There is no way to test a Windows or macOS isolation mechanism from a Linux
//! host, so nothing here claims one works. What CAN be tested from here, and is
//! tested below, is the property that actually matters today: that these
//! backends refuse, that they refuse for the honest reason, and that a
//! REQUIRED control can never be silently downgraded by routing through them.
//!
//! ## What a real implementation would map to
//!
//! Recorded so the seam names a concrete plan rather than an aspiration, and so
//! whoever implements it knows which control each mechanism is meant to satisfy.
//!
//! Windows:
//!
//! | Control | Mechanism |
//! |---|---|
//! | filesystem access | AppContainer profile + explicit ACLs |
//! | network access | AppContainer capability withheld (no `internetClient`) |
//! | memory ceiling | Job Object `JOBOBJECT_EXTENDED_LIMIT_INFORMATION` |
//! | process ceiling | Job Object `ActiveProcessLimit` |
//! | descendant containment | `TerminateJobObject` + `KILL_ON_JOB_CLOSE` |
//!
//! macOS:
//!
//! | Control | Mechanism |
//! |---|---|
//! | filesystem access | App Sandbox profile (Seatbelt) on a helper process |
//! | network access | sandbox profile denying `network*` |
//! | memory ceiling | `setrlimit(RLIMIT_AS)` on the helper |
//! | process ceiling | `setrlimit(RLIMIT_NPROC)` |
//! | descendant containment | process-group supervision + explicit sweep |
//!
//! Both tables are design notes. Neither is implemented, and the capability
//! reports below say so.

use super::isolation::{IsolationCapabilities, ProcessIsolationBackend};

/// The Windows seam. Enforces nothing and reports exactly that.
#[derive(Debug, Clone, Copy, Default)]
pub struct WindowsIsolationBackend;

impl ProcessIsolationBackend for WindowsIsolationBackend {
    fn backend_id(&self) -> &'static str {
        "windows"
    }

    fn isolation_capabilities(&self) -> IsolationCapabilities {
        // Every control UNSUPPORTED: there is no implementation behind this
        // name. `Unsupported` rather than `Unavailable` is the precise word —
        // the gap is in this runtime, not in the host.
        IsolationCapabilities::NONE
    }
}

/// The macOS seam. Enforces nothing and reports exactly that.
#[derive(Debug, Clone, Copy, Default)]
pub struct MacOsIsolationBackend;

impl ProcessIsolationBackend for MacOsIsolationBackend {
    fn backend_id(&self) -> &'static str {
        "macos"
    }

    fn isolation_capabilities(&self) -> IsolationCapabilities {
        IsolationCapabilities::NONE
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sandbox::isolation::{Control, Enforcement};
    use crate::sandbox::policy::SandboxProfile;

    fn seams() -> Vec<Box<dyn ProcessIsolationBackend>> {
        vec![
            Box::new(WindowsIsolationBackend),
            Box::new(MacOsIsolationBackend),
        ]
    }

    /// Phase H #14: the seams must never let a REQUIRED policy through. Every
    /// shipped profile requires filesystem and network isolation, so every
    /// shipped profile must be refused by both seams.
    #[test]
    fn an_unimplemented_backend_refuses_every_shipped_profile() {
        for backend in seams() {
            for profile in [SandboxProfile::ReadOnlyAnalysis, SandboxProfile::Test] {
                let policy = profile.to_policy(std::path::PathBuf::from("/w"), &[]);
                assert!(
                    backend.plan(&policy).is_err(),
                    "{} must refuse {} rather than producing a plan it cannot honour",
                    backend.backend_id(),
                    profile.as_str()
                );
            }
        }
    }

    /// The same, written so the refusal itself is inspected rather than merely
    /// required to exist.
    #[test]
    fn the_refusal_names_every_unenforceable_control_honestly() {
        for backend in seams() {
            let policy = SandboxProfile::Test.to_policy(std::path::PathBuf::from("/w"), &[]);
            let error = backend
                .plan(&policy)
                .expect_err("a backend with no implementation must refuse");
            let message = error.to_string();
            assert!(
                message.starts_with("SANDBOX_POLICY_UNSUPPORTED"),
                "{}: {message}",
                backend.backend_id()
            );
            // Every required control must be named, and each must be reported
            // as UNSUPPORTED — not UNAVAILABLE, which would wrongly blame the
            // host for a gap that is this runtime's.
            for control in [
                Control::FilesystemAccess,
                Control::NetworkAccess,
                Control::MemoryCeiling,
                Control::ProcessCeiling,
                Control::DescendantContainment,
            ] {
                assert!(
                    message.contains(&format!("{} (UNSUPPORTED)", control.as_str())),
                    "{} must report {} as UNSUPPORTED: {message}",
                    backend.backend_id(),
                    control.as_str()
                );
            }
        }
    }

    /// No seam may claim to enforce anything. This is the "no fake security"
    /// rule, checked mechanically across every control.
    #[test]
    fn no_seam_claims_to_enforce_any_control() {
        for backend in seams() {
            let capabilities = backend.isolation_capabilities();
            for &control in Control::ALL {
                assert_eq!(
                    capabilities.get(control),
                    Enforcement::Unsupported,
                    "{} must not claim to enforce {}",
                    backend.backend_id(),
                    control.as_str()
                );
            }
        }
    }

    /// Backend identifiers are recorded durably alongside executions, so they
    /// must be distinct and stable.
    #[test]
    fn every_backend_has_a_distinct_stable_identifier() {
        let ids: Vec<&str> = seams().iter().map(|b| b.backend_id()).collect();
        let mut unique = ids.clone();
        unique.sort_unstable();
        unique.dedup();
        assert_eq!(
            unique.len(),
            ids.len(),
            "backend ids must be unique: {ids:?}"
        );
    }
}
