//! Execution error codes.
//!
//! These strings are the SAME set the TypeScript control plane already knows
//! (`ExecutionErrorCode` in `src/lib/os/runtime/execution-runtime.ts`). The
//! worker deliberately does not invent a parallel failure taxonomy (§33) — it
//! reports a code the control plane can map straight into its existing
//! `JobFailureCategory` retry classification.

use std::fmt;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorCode {
    InvalidInput,
    InvalidPath,
    UnsupportedCapability,
    WorkspaceNotFound,
    ResourceBusy,
    TimedOut,
    Cancelled,
    ProtocolVersionMismatch,
    Internal,

    /* --- idempotency (Phase D Slice 10) --------------------------------- */
    /// The executionId was already used for a *different* request (§11).
    /// Neither the old result nor a new execution is produced.
    ExecutionIdConflict,
    /// Another caller currently owns this executionId (§12). Nothing ran.
    ExecutionInProgress,
    /// A previous run of this executionId was interrupted before its outcome
    /// was recorded, and its capability is not safe to re-run (§17/§19).
    ExecutionOutcomeUnknown,
    /// The durable execution store could not be reached. Execution is refused
    /// rather than run unprotected (§46).
    ExecutionStoreUnavailable,
    /// A stored execution record exists but cannot be decoded (§47).
    ExecutionRecordCorrupt,

    /* --- sandbox (Phase D Slice 15) ------------------------------------- */
    /// Isolation could not be established, so NOTHING RAN. This is the
    /// fail-closed code: it is returned instead of, never alongside, running a
    /// process unsandboxed. Non-retryable — a host that cannot enforce
    /// isolation now will not be able to on the next attempt.
    SandboxUnavailable,
    /// The process was terminated by the kernel for exceeding its cgroup
    /// memory ceiling. Non-retryable by default: re-running an identical
    /// workload under an identical limit would OOM identically, and a generic
    /// job retry must not repeatedly re-OOM the host.
    MemoryLimitExceeded,
    /// The kernel refused a fork because the sandbox's `pids.max` was reached.
    /// Non-retryable for the same reason.
    ProcessLimitExceeded,
    /// The process wrote more to the disk than its profile allows, or the disk
    /// ran nearly full, and it was killed. Non-retryable for the same reason.
    DiskLimitExceeded,

    /* --- governed developer tools (Phase D Slice 16) -------------------- */
    /// A supervised process really ran, was really measured, and exited with a
    /// NON-ZERO code.
    ///
    /// Distinguished from `InvalidInput` — which it previously shared — because
    /// the two mean opposite things to a caller. `InvalidInput` says "this
    /// request was refused and NOTHING RAN"; this says "your command ran and
    /// reported failure". Collapsing them forces a tool layer to guess whether
    /// a red test suite was a broken build or a denied sandbox, and it guessed
    /// wrong — which is exactly how this code came to exist.
    ///
    /// Slice 13's rule is unchanged: this is still a FAILURE, never a success.
    /// The error carries the measured result in `CapabilityError::output` so
    /// the evidence survives.
    ///
    /// Non-retryable: a command that failed will fail identically if re-run
    /// with the same inputs.
    ProcessExitNonzero,
}

impl ErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            ErrorCode::InvalidInput => "INVALID_INPUT",
            ErrorCode::InvalidPath => "INVALID_PATH",
            ErrorCode::UnsupportedCapability => "UNSUPPORTED_CAPABILITY",
            ErrorCode::WorkspaceNotFound => "WORKSPACE_NOT_FOUND",
            ErrorCode::ResourceBusy => "RESOURCE_BUSY",
            ErrorCode::TimedOut => "TIMED_OUT",
            ErrorCode::Cancelled => "CANCELLED",
            ErrorCode::ProtocolVersionMismatch => "PROTOCOL_VERSION_MISMATCH",
            ErrorCode::Internal => "INTERNAL",
            ErrorCode::ExecutionIdConflict => "EXECUTION_ID_CONFLICT",
            ErrorCode::ExecutionInProgress => "EXECUTION_IN_PROGRESS",
            ErrorCode::ExecutionOutcomeUnknown => "EXECUTION_OUTCOME_UNKNOWN",
            ErrorCode::ExecutionStoreUnavailable => "EXECUTION_STORE_UNAVAILABLE",
            ErrorCode::ExecutionRecordCorrupt => "EXECUTION_RECORD_CORRUPT",
            ErrorCode::SandboxUnavailable => "SANDBOX_UNAVAILABLE",
            ErrorCode::MemoryLimitExceeded => "MEMORY_LIMIT_EXCEEDED",
            ErrorCode::ProcessLimitExceeded => "PROCESS_LIMIT_EXCEEDED",
            ErrorCode::DiskLimitExceeded => "DISK_LIMIT_EXCEEDED",
            ErrorCode::ProcessExitNonzero => "PROCESS_EXIT_NONZERO",
        }
    }

    /// Round-trips a persisted error code back into the enum. Used when
    /// replaying a stored failure; an unrecognized string becomes `Internal`
    /// rather than being passed through, matching the control plane's rule
    /// that its classification is exhaustive over known codes only.
    pub fn parse(value: &str) -> Option<Self> {
        const ALL: &[ErrorCode] = &[
            ErrorCode::InvalidInput,
            ErrorCode::InvalidPath,
            ErrorCode::UnsupportedCapability,
            ErrorCode::WorkspaceNotFound,
            ErrorCode::ResourceBusy,
            ErrorCode::TimedOut,
            ErrorCode::Cancelled,
            ErrorCode::ProtocolVersionMismatch,
            ErrorCode::Internal,
            ErrorCode::ExecutionIdConflict,
            ErrorCode::ExecutionInProgress,
            ErrorCode::ExecutionOutcomeUnknown,
            ErrorCode::ExecutionStoreUnavailable,
            ErrorCode::ExecutionRecordCorrupt,
            ErrorCode::SandboxUnavailable,
            ErrorCode::MemoryLimitExceeded,
            ErrorCode::ProcessLimitExceeded,
            ErrorCode::DiskLimitExceeded,
            ErrorCode::ProcessExitNonzero,
        ];
        ALL.iter().copied().find(|c| c.as_str() == value)
    }
}

impl fmt::Display for ErrorCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Clone)]
pub struct ExecutionError {
    pub code: ErrorCode,
    pub message: String,
}

impl ExecutionError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub fn invalid_input(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::InvalidInput, message)
    }

    pub fn invalid_path(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::InvalidPath, message)
    }
}

impl fmt::Display for ExecutionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for ExecutionError {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes_match_the_typescript_contract_strings() {
        // If one of these ever drifts, the control plane silently loses its
        // retry classification for that failure — assert them explicitly.
        assert_eq!(ErrorCode::InvalidPath.as_str(), "INVALID_PATH");
        assert_eq!(ErrorCode::TimedOut.as_str(), "TIMED_OUT");
        assert_eq!(
            ErrorCode::ProtocolVersionMismatch.as_str(),
            "PROTOCOL_VERSION_MISMATCH"
        );
        assert_eq!(ErrorCode::WorkspaceNotFound.as_str(), "WORKSPACE_NOT_FOUND");
        assert_eq!(
            ErrorCode::UnsupportedCapability.as_str(),
            "UNSUPPORTED_CAPABILITY"
        );
    }

    #[test]
    fn display_includes_code_and_message() {
        let err = ExecutionError::invalid_path("nope");
        assert_eq!(err.to_string(), "INVALID_PATH: nope");
    }
}
