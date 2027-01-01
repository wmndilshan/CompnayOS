//! The capability contract (Phase D Slice 12 §6/§7/§12/§14/§15/§46).
//!
//! A capability is the smallest unit this runtime knows how to execute. It
//! declares WHAT it is (a [`CapabilityDescriptor`]), receives only the narrow
//! [`CapabilityContext`] it genuinely needs, and returns either a typed output
//! or a typed [`CapabilityError`].
//!
//! ## Three distinct axes (§48/§49)
//!
//! These are constantly confused, so they are named apart here and never
//! collapsed into one field:
//!
//! 1. **Execution class** ([`IdempotencyClass`]) — *"if the runtime crashed
//!    mid-flight and cannot tell whether the effect happened, may it re-run?"*
//!    A property of the CAPABILITY, fixed at compile time by its descriptor.
//! 2. **Failure retryability** ([`CapabilityError::retryable`]) — *"could this
//!    exact failure plausibly succeed if the same request were attempted
//!    again?"* A property of one FAILURE, decided per occurrence. A PURE
//!    capability can produce a non-retryable failure (a bad path) and a
//!    NON_IDEMPOTENT one can produce a retryable failure (a busy resource);
//!    the two axes are independent.
//! 3. **Transport retry** (Slice 11, TypeScript side) — *"did the REQUEST
//!    reach the runtime at all?"* Owned entirely by the control plane's
//!    reconciling runtime, which resends the SAME executionId when the
//!    transport is uncertain. Nothing in this module participates in it; the
//!    durable record is what makes it safe.
//!
//! Note what a capability is NOT handed: no process environment, no
//! credentials, no database handle, no way to call back into CompanyOS, and no
//! organizational policy (§13). Governance — roles, permissions, approvals,
//! authority — is decided in TypeScript before an `ExecuteRequest` is ever
//! constructed, and the registry is not an alternate route around it (§83).

use std::sync::Arc;

use crate::errors::{ErrorCode, ExecutionError};
use crate::workspace::WorkspaceRegistry;

/// Minimal cancellation token. Deliberately hand-rolled rather than pulling in
/// tokio-util for one type: a shared flag plus a notify, which is all a
/// cooperative capability needs.
pub mod tokio_util_shim {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use tokio::sync::Notify;

    #[derive(Debug, Clone, Default)]
    pub struct CancelToken {
        inner: Arc<Inner>,
    }

    #[derive(Debug, Default)]
    struct Inner {
        cancelled: AtomicBool,
        notify: Notify,
    }

    impl CancelToken {
        pub fn new() -> Self {
            Self::default()
        }

        pub fn cancel(&self) {
            self.inner.cancelled.store(true, Ordering::SeqCst);
            self.inner.notify.notify_waiters();
        }

        pub fn is_cancelled(&self) -> bool {
            self.inner.cancelled.load(Ordering::SeqCst)
        }

        /// Resolves as soon as `cancel()` is called — including when it was
        /// already called before this future was awaited.
        pub async fn cancelled(&self) {
            if self.is_cancelled() {
                return;
            }
            let notified = self.inner.notify.notified();
            if self.is_cancelled() {
                return;
            }
            notified.await;
        }
    }
}

use tokio_util_shim::CancelToken;

/// Everything a capability implementation is allowed to see (§12).
///
/// The absences are the design. A capability gets an authorized workspace
/// registry, its own execution id, a cancellation token and a deadline —
/// nothing more.
pub struct CapabilityContext {
    pub execution_id: String,
    pub workspace_id: String,
    pub workspaces: Arc<WorkspaceRegistry>,
    pub cancel: CancelToken,
    /// When this execution must be finished by. The engine enforces the
    /// deadline centrally with a hard `tokio::time::timeout`; this is exposed
    /// so a long traversal can also stop *cooperatively* rather than being
    /// abandoned mid-flight. It is never a capability's only timeout.
    pub deadline: std::time::Instant,
    /// What a process writes goes here too, for live watchers.
    pub output: Arc<crate::process::output::Feed>,
    /// The room this work was given, when it had to ask for it.
    pub reservation: Option<Arc<crate::admission::Reservation>>,
}

/// Why an execution must stop. Two genuinely different terminal outcomes, kept
/// apart rather than collapsed into one flag.
///
/// An earlier revision of this returned a bare `bool` and every capability
/// answered it with `CANCELLED`. That made a capability that noticed its own
/// deadline report CANCELLED, while the identical execution cut off by the
/// engine's hard `tokio::time::timeout` reported TIMED_OUT — the same cause
/// producing two different answers depending on which check happened to win a
/// race. A cross-runtime timeout test caught it. The control plane maps these
/// two codes to different retry categories, so the distinction is load-bearing,
/// not cosmetic.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StopReason {
    /// A real `Cancel` RPC arrived for this execution id.
    Cancelled,
    /// The execution's deadline passed.
    DeadlineExceeded,
}

impl CapabilityContext {
    /// Why this execution should stop, or `None` to continue. One check for
    /// both conditions, so a capability's inner loop cannot honour one and
    /// forget the other — while still reporting the two apart.
    pub fn stop_reason(&self) -> Option<StopReason> {
        if self.cancel.is_cancelled() {
            return Some(StopReason::Cancelled);
        }
        if std::time::Instant::now() >= self.deadline {
            return Some(StopReason::DeadlineExceeded);
        }
        None
    }

    /// The typed error for whichever stop condition applies. Capabilities call
    /// this so the outcome is truthful about its cause without every
    /// implementation re-deriving the mapping.
    pub fn stop_error(reason: StopReason) -> CapabilityError {
        match reason {
            StopReason::Cancelled => CapabilityError::cancelled(),
            StopReason::DeadlineExceeded => {
                CapabilityError::new(ErrorCode::TimedOut, "deadline exceeded")
            }
        }
    }
}

/// How safe a capability is to run a second time when the runtime cannot tell
/// whether the first run took effect (Slice 10 §18).
///
/// This is the single piece of metadata that decides what happens after a
/// crash, and it must be assigned conservatively — labelling something
/// idempotent that is not turns a crash into a duplicated effect.
///
/// Slice 12 keeps this ONE classification (§7). No parallel enum was
/// introduced for the registry; the descriptor simply carries this value.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IdempotencyClass {
    /// No observable effect outside the returned value. Re-running after an
    /// unknown outcome is safe by construction.
    Pure,
    /// Has an external effect, but that effect carries a real idempotency
    /// contract (a provider-side idempotency key, or an effect ledger this
    /// runtime owns) such that a repeat is provably absorbed. **Nothing in
    /// this build is classified this way** — the variant exists because the
    /// unknown-outcome policy is defined over all three classes, and a future
    /// capability that genuinely earns the label must not require reworking
    /// the policy to express it (Slice 10 §20).
    Idempotent,
    /// Has an external effect with no such contract. A STARTED record whose
    /// outcome is unknown must NEVER be re-run (Slice 10 §19).
    NonIdempotent,
}

impl IdempotencyClass {
    pub fn as_str(self) -> &'static str {
        match self {
            IdempotencyClass::Pure => "PURE",
            IdempotencyClass::Idempotent => "IDEMPOTENT",
            IdempotencyClass::NonIdempotent => "NON_IDEMPOTENT",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "PURE" => Some(IdempotencyClass::Pure),
            "IDEMPOTENT" => Some(IdempotencyClass::Idempotent),
            "NON_IDEMPOTENT" => Some(IdempotencyClass::NonIdempotent),
            _ => None,
        }
    }

    /// May a STARTED record left behind by a crashed process be re-executed?
    /// Only PURE qualifies today. IDEMPOTENT would also qualify once a
    /// capability actually carries a provider-side contract; since none does,
    /// the conservative answer stands and is asserted in tests.
    pub fn safe_to_rerun_after_unknown_outcome(self) -> bool {
        matches!(self, IdempotencyClass::Pure)
    }
}

/// What a capability declares about itself (§7).
///
/// This is the ONE authoritative source of capability metadata in the Rust
/// runtime (§8). Health, the execution-record policy, fingerprinting and
/// dispatch all read it; none of them keeps a second copy.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CapabilityDescriptor {
    /// Stable wire id, e.g. `hash.files`. This is a RUNTIME capability id, not
    /// a CompanyOS tool id — see the Tool-vs-Capability note in
    /// `docs/rust-execution-runtime.md` (§39). The two are deliberately not
    /// forced to be 1:1.
    pub id: &'static str,
    /// Semantic version of the capability's own input/output contract and
    /// behaviour (§40). Bumped when a result computed by an older version
    /// would be materially wrong to hand back for a request against the newer
    /// one. NOT encoded into the id string.
    pub version: u32,
    /// The crash-recovery class (§7). Reuses Slice 10's classification.
    pub execution_class: IdempotencyClass,
    pub description: &'static str,
    /// True for a capability that exists solely to make an execution guarantee
    /// testable and that is structurally unreachable from CompanyOS (§82).
    ///
    /// This flag does not weaken anything — a test seam runs under exactly the
    /// same containment, timeout, cancellation and durable-record rules as a
    /// production capability. It exists so startup can log honestly which ids
    /// are production surface and which are proof machinery, and so a test can
    /// assert that no seam has quietly acquired a production classification.
    pub test_seam: bool,
}

/// A typed capability failure (§46).
///
/// Capabilities return this; they never construct a gRPC status, never format
/// a Rust backtrace into a message, and never decide an HTTP-shaped code. The
/// engine maps it centrally to an `ExecutionResult` and the service layer maps
/// that to the wire (§47).
#[derive(Debug, Clone)]
pub struct CapabilityError {
    pub code: ErrorCode,
    pub message: String,
    /// Could this exact failure plausibly succeed if the SAME request were
    /// attempted again? See the three-axes note at the top of this module —
    /// this is not the capability's execution class, and it is not Slice 11's
    /// transport retry.
    ///
    /// The control plane's `executionFailureCategory` is what actually decides
    /// job retry policy; this field is the runtime's own honest opinion about
    /// one occurrence, carried alongside the code rather than inferred from it.
    pub retryable: bool,
    /// The MEASURED result of an operation that genuinely ran and genuinely
    /// failed (Phase D Slice 16).
    ///
    /// ## Why a failure may carry output at all
    ///
    /// There are two very different kinds of failure here, and before this
    /// field they were indistinguishable to a caller:
    ///
    ///   - **Nothing ran.** A policy refusal, an unknown executable, a sandbox
    ///     that could not be established. There is no measurement to report,
    ///     and this field is `None`. Fail-closed is unchanged.
    ///   - **It ran, was measured, and the measurement is a failure.** A test
    ///     suite that exited 1. The exit code, both streams, the truncation
    ///     flags and the duration are all real facts that were genuinely
    ///     observed, and discarding them forces the caller to guess whether a
    ///     build was refused or simply broken.
    ///
    /// Slice 13's rule is untouched: a non-zero exit is still `Status::Failed`,
    /// never a success, so the control plane's failure handling still applies
    /// automatically and no caller has to remember to inspect `exitCode`. What
    /// changes is only that the EVIDENCE survives alongside the failure instead
    /// of being flattened into a truncated string in the message.
    ///
    /// `None` for every existing error and every existing capability — this is
    /// purely additive, and a caller that ignores it behaves exactly as before.
    pub output: Option<serde_json::Value>,
}

impl CapabilityError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        // Derived from the code by default so a capability cannot forget to
        // classify, and overridable via `retryable()` where an occurrence
        // genuinely differs from its code's usual meaning.
        let retryable = matches!(code, ErrorCode::ResourceBusy | ErrorCode::Internal);
        Self {
            code,
            message: message.into(),
            retryable,
            output: None,
        }
    }

    /// Attaches the measured result of an operation that really ran. Only
    /// meaningful for a failure that HAS a measurement; a refusal must never
    /// use this, because there is nothing to attach.
    pub fn with_output(mut self, output: serde_json::Value) -> Self {
        self.output = Some(output);
        self
    }

    pub fn invalid_input(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::InvalidInput, message)
    }

    pub fn invalid_path(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::InvalidPath, message)
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Internal, message)
    }

    pub fn cancelled() -> Self {
        Self::new(ErrorCode::Cancelled, "cancelled")
    }
}

/// A workspace/path refusal arrives as an `ExecutionError` from
/// `workspace.rs`, which is shared with the engine. Converting rather than
/// duplicating keeps ONE path-security implementation (§25).
impl From<ExecutionError> for CapabilityError {
    fn from(err: ExecutionError) -> Self {
        Self::new(err.code, err.message)
    }
}

impl From<CapabilityError> for ExecutionError {
    fn from(err: CapabilityError) -> Self {
        ExecutionError::new(err.code, err.message)
    }
}

impl std::fmt::Display for CapabilityError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for CapabilityError {}

pub type CapabilityResult = Result<serde_json::Value, CapabilityError>;

/// The one trait every executable capability implements (§6).
///
/// `execute` takes raw JSON because the protocol keeps payloads opaque (a new
/// capability must not require a proto change). Each implementation
/// immediately deserializes it into its OWN typed input struct and never
/// indexes into the `Value` (§14).
#[tonic::async_trait]
pub trait Capability: Send + Sync {
    fn descriptor(&self) -> CapabilityDescriptor;

    /// What this request is expected to need. `None` for work that is small
    /// enough to start at any time.
    fn demand(
        &self,
        _input: &serde_json::Value,
        _workspace: &str,
        _workspaces: &WorkspaceRegistry,
    ) -> Option<crate::admission::Demand> {
        None
    }

    async fn execute(&self, ctx: &CapabilityContext, input: serde_json::Value) -> CapabilityResult;
}

/// Shared fixtures for capability unit tests. Test-only by `#[cfg(test)]`, so
/// none of this exists in a shipped binary.
#[cfg(test)]
pub mod test_support {
    use super::*;

    /// A context rooted at `root`, with a generous deadline so a test asserting
    /// cancellation is never accidentally passed by a deadline instead.
    ///
    /// Returns the `TempDir`-independent guard as the second element only to
    /// keep the call shape uniform; the caller owns the directory's lifetime.
    pub fn ctx_for(root: &std::path::Path) -> (CapabilityContext, ()) {
        let mut registry = WorkspaceRegistry::new();
        registry.register("ws", root).unwrap();
        (
            CapabilityContext {
                execution_id: "test".into(),
                workspace_id: "ws".into(),
                workspaces: Arc::new(registry),
                cancel: CancelToken::new(),
                deadline: std::time::Instant::now() + std::time::Duration::from_secs(300),
                output: Default::default(),
                reservation: None,
            },
            (),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_pure_is_rerunnable_after_an_unknown_outcome() {
        assert!(IdempotencyClass::Pure.safe_to_rerun_after_unknown_outcome());
        assert!(!IdempotencyClass::Idempotent.safe_to_rerun_after_unknown_outcome());
        assert!(!IdempotencyClass::NonIdempotent.safe_to_rerun_after_unknown_outcome());
    }

    #[test]
    fn class_strings_round_trip() {
        for class in [
            IdempotencyClass::Pure,
            IdempotencyClass::Idempotent,
            IdempotencyClass::NonIdempotent,
        ] {
            assert_eq!(IdempotencyClass::parse(class.as_str()), Some(class));
        }
        assert!(IdempotencyClass::parse("SOMETHING_ELSE").is_none());
    }

    #[test]
    fn failure_retryability_is_independent_of_execution_class() {
        // A PURE capability can fail permanently...
        let permanent = CapabilityError::invalid_path("outside the workspace");
        assert!(!permanent.retryable);
        // ...and a transient failure is retryable regardless of any class.
        let transient = CapabilityError::new(ErrorCode::ResourceBusy, "busy");
        assert!(transient.retryable);
    }

    #[test]
    fn a_workspace_refusal_converts_without_losing_its_code() {
        let err: CapabilityError = ExecutionError::invalid_path("escapes").into();
        assert_eq!(err.code, ErrorCode::InvalidPath);
        assert!(!err.retryable);
    }

    /// Cancellation and deadline-expiry are both stop conditions, and they must
    /// stay DISTINGUISHABLE. Collapsing them made a capability that noticed its
    /// own deadline report CANCELLED while the identical execution cut off by
    /// the engine's hard timeout reported TIMED_OUT — the same cause producing
    /// two answers depending on which check won a race. The control plane maps
    /// the two codes to different retry categories.
    #[tokio::test]
    async fn stop_reason_distinguishes_cancellation_from_an_expired_deadline() {
        let ctx = CapabilityContext {
            execution_id: "x".into(),
            workspace_id: "ws".into(),
            workspaces: Arc::new(WorkspaceRegistry::new()),
            cancel: CancelToken::new(),
            deadline: std::time::Instant::now() + std::time::Duration::from_secs(60),
            output: Default::default(),
            reservation: None,
        };
        assert_eq!(ctx.stop_reason(), None, "a live execution keeps going");
        ctx.cancel.cancel();
        assert_eq!(ctx.stop_reason(), Some(StopReason::Cancelled));
        assert_eq!(
            CapabilityContext::stop_error(StopReason::Cancelled).code,
            ErrorCode::Cancelled
        );

        let expired = CapabilityContext {
            execution_id: "y".into(),
            workspace_id: "ws".into(),
            workspaces: Arc::new(WorkspaceRegistry::new()),
            cancel: CancelToken::new(),
            deadline: std::time::Instant::now() - std::time::Duration::from_secs(1),
            output: Default::default(),
            reservation: None,
        };
        assert_eq!(
            expired.stop_reason(),
            Some(StopReason::DeadlineExceeded),
            "a passed deadline must stop work, and say that it was the deadline"
        );
        assert_eq!(
            CapabilityContext::stop_error(StopReason::DeadlineExceeded).code,
            ErrorCode::TimedOut,
            "a deadline must surface as TIMED_OUT, never as CANCELLED"
        );

        // Cancellation wins when both apply: an operator who cancelled should
        // be told the cancel took effect, not that the clock ran out.
        let both = CapabilityContext {
            execution_id: "z".into(),
            workspace_id: "ws".into(),
            workspaces: Arc::new(WorkspaceRegistry::new()),
            cancel: CancelToken::new(),
            deadline: std::time::Instant::now() - std::time::Duration::from_secs(1),
            output: Default::default(),
            reservation: None,
        };
        both.cancel.cancel();
        assert_eq!(both.stop_reason(), Some(StopReason::Cancelled));
    }
}
