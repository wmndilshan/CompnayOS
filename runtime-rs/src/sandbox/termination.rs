//! Platform-independent termination classification (Slice 16 Phase E).
//!
//! ## The discipline this file encodes
//!
//! Slice 15 established a rule the whole runtime now depends on: a resource
//! limit is reported as hit only when the KERNEL says so. An exit code cannot
//! distinguish an OOM kill from a cancel from a timeout — all three arrive as
//! SIGKILL — so inferring from the exit status alone produces confident,
//! wrong answers. `memory.events`' `oom_kill` counter and `pids.events`' `max`
//! counter can distinguish them, and those counters are what this module reads.
//!
//! What was missing was a single classification with DEFINED PRECEDENCE. The
//! evidence is genuinely concurrent — a process can exceed its memory ceiling
//! in the same millisecond an operator cancels it — so "which one is reported"
//! must be a decision, not a race.
//!
//! ## The precedence, and why it is this order
//!
//! ```text
//! 1. SandboxPolicyDenied / SandboxUnavailable   (the child never ran)
//! 2. Cancelled                                   (an operator asked)
//! 3. TimedOut                                    (a deadline the runtime set)
//! 4. MemoryLimitExceeded                         (kernel evidence)
//! 5. ProcessLimitExceeded                        (kernel evidence)
//! 6. Signalled                                   (a signal nobody here sent)
//! 7. Exited                                      (the program chose)
//! ```
//!
//! **Why cancellation outranks OOM**, which is the one genuinely debatable
//! choice: cancellation is a statement about INTENT, and it is the only
//! outcome in the list that a human is waiting on an answer for. An operator
//! who cancels a job and is told "MEMORY_LIMIT_EXCEEDED" has been given a
//! plausible, actionable, and false explanation — they will go and raise a
//! memory limit that was not the problem. An operator who cancels a job that
//! was ALSO about to OOM and is told "CANCELLED" has been told the truth about
//! the thing they did; the OOM is still visible in the recorded counters and in
//! the audit log, so no evidence is destroyed by ranking it lower.
//!
//! The same reasoning puts timeout above the kernel limits and below
//! cancellation: a deadline is this runtime's own decision and it is the reason
//! the process stopped when it did, but an explicit human cancel is a stronger
//! statement than a policy default.
//!
//! Crucially, this ordering makes the result **independent of race timing**:
//! the same set of evidence always produces the same classification, whichever
//! order the events physically occurred in.
//!
//! Ranking memory above processes is not a judgement about severity — both are
//! real kernel evidence and both can be present at once — but a tiebreak that
//! has to be *some* fixed value to keep the function deterministic. Both
//! counters remain readable by the caller.

use crate::process::supervisor::Termination as SupervisorTermination;

/// How a sandboxed job ended, in terms no backend mechanism appears in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SandboxTermination {
    /// The program ran to completion and chose its own exit status.
    Exited { code: i32 },
    /// An explicit cancellation arrived and the job was terminated.
    Cancelled,
    /// The effective deadline elapsed and the job was terminated.
    TimedOut,
    /// The kernel killed the job for exceeding its memory ceiling. Reported
    /// only on real counter evidence.
    MemoryLimitExceeded,
    /// The kernel refused to create a task because the job's task ceiling was
    /// reached. Reported only on real counter evidence.
    ProcessLimitExceeded,
    /// The job was killed by a signal this runtime did not send.
    Signalled { signal: i32 },
    /// The policy required isolation this backend could not enforce, so no
    /// child was ever created.
    SandboxPolicyDenied,
    /// The sandbox could not be established for this host, so no child was ever
    /// created.
    SandboxUnavailable,
    /// The job ended without the runtime being able to determine how — the
    /// honest answer when the supervisor could not collect an exit status.
    RuntimeFailure,
}

impl SandboxTermination {
    /// A stable wire name for audit records and durable storage.
    pub fn as_str(self) -> &'static str {
        match self {
            SandboxTermination::Exited { .. } => "EXITED",
            SandboxTermination::Cancelled => "CANCELLED",
            SandboxTermination::TimedOut => "TIMED_OUT",
            SandboxTermination::MemoryLimitExceeded => "MEMORY_LIMIT_EXCEEDED",
            SandboxTermination::ProcessLimitExceeded => "PROCESS_LIMIT_EXCEEDED",
            SandboxTermination::Signalled { .. } => "SIGNALLED",
            SandboxTermination::SandboxPolicyDenied => "SANDBOX_POLICY_DENIED",
            SandboxTermination::SandboxUnavailable => "SANDBOX_UNAVAILABLE",
            SandboxTermination::RuntimeFailure => "RUNTIME_FAILURE",
        }
    }

    /// Classifies a real sandbox setup failure.
    ///
    /// The two variants are genuinely different facts about the host, and they
    /// call for different operator action:
    ///
    /// - [`SandboxTermination::SandboxPolicyDenied`] — the host HAS the
    ///   mechanisms but this policy asked for something it cannot deliver, or a
    ///   specific mechanism refused to apply for this particular sandbox. The
    ///   policy or the workspace is the thing to look at.
    /// - [`SandboxTermination::SandboxUnavailable`] — the host lacks a required
    ///   mechanism outright. The HOST is the thing to look at, and no policy
    ///   change will help.
    ///
    /// Both mean no child was created, which is why both answer true to
    /// [`Self::nothing_executed`].
    pub fn from_setup_failure(error: &super::types::SandboxError) -> Self {
        match error {
            // The host cannot provide a mechanism this policy requires.
            super::types::SandboxError::Unavailable(_) => SandboxTermination::SandboxUnavailable,
            // The mechanism exists but would not apply to THIS sandbox — an
            // ungrantable path, a cgroup whose limits did not verify.
            super::types::SandboxError::SetupFailed(_) => SandboxTermination::SandboxPolicyDenied,
        }
    }

    /// True when no child process was ever created, so nothing can have had an
    /// effect.
    ///
    /// ## Why this has no caller in the shipped binary yet
    ///
    /// Today `execution.rs` decides replay safety from the capability's
    /// declared `IdempotencyClass` BEFORE dispatching, which is the right place
    /// for it: the decision must be made for an orphaned record whose outcome
    /// is by definition unknown, so an outcome-derived predicate cannot answer
    /// it. This predicate answers the narrower, genuinely useful question a
    /// future reconciliation will need — "did this particular failed execution
    /// have an effect?" — for which a refusal is provably safe to re-run even
    /// for a NON_IDEMPOTENT capability.
    ///
    /// It is kept because the distinction it draws is real and tested, and
    /// because deriving it later from an error STRING would be exactly the kind
    /// of inference this module exists to replace. `dead_code` is accurate
    /// about the binary and wrong about the crate.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn nothing_executed(self) -> bool {
        matches!(
            self,
            SandboxTermination::SandboxPolicyDenied | SandboxTermination::SandboxUnavailable
        )
    }
}

/// Everything observed about how one job ended, before classification.
///
/// Assembled by the caller from sources it already has: the supervisor's own
/// termination state, the exit status, and the sandbox's kernel counters. This
/// type deliberately holds only EVIDENCE — it has no field a caller could set
/// to assert a conclusion directly.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TerminationEvidence {
    /// What the supervisor observed: whether it cancelled, timed out, saw a
    /// clean exit, or saw a foreign signal.
    pub supervisor: SupervisorTermination,
    /// The exit code, when the process exited rather than being signalled.
    pub exit_code: Option<i32>,
    /// The signal that killed it, when one did.
    pub signal: Option<i32>,
    /// `memory.events`' `oom_kill` counter, read from the job's own cgroup
    /// AFTER the process was reaped. Nonzero is proof the kernel OOM-killed
    /// inside this job and nothing else.
    pub oom_kills: u64,
    /// `pids.events`' `max` counter — how many times the kernel refused to
    /// create a task in this job because the ceiling was reached.
    pub pids_refusals: u64,
}

impl TerminationEvidence {
    /// Classifies one job's end, deterministically.
    ///
    /// See the module documentation for the precedence and the reasoning
    /// behind it. The important property is that this function is a pure
    /// function of the evidence: the same evidence always yields the same
    /// answer, regardless of the order the underlying events occurred in.
    pub fn classify(self) -> SandboxTermination {
        // 2. Explicit cancellation. Above every kernel limit, deliberately —
        //    see the module docs. The counters are not discarded; they remain
        //    readable and are still logged.
        if self.supervisor == SupervisorTermination::Cancelled {
            return SandboxTermination::Cancelled;
        }
        // 3. The runtime's own deadline.
        if self.supervisor == SupervisorTermination::TimedOut {
            return SandboxTermination::TimedOut;
        }
        // 4/5. Kernel evidence, and ONLY kernel evidence. A suspicious exit
        //      code never reaches these branches.
        if self.oom_kills > 0 {
            return SandboxTermination::MemoryLimitExceeded;
        }
        // A refused fork is only a TERMINATION when it actually ended the job.
        // A well-written program can handle EPERM from a refused fork and carry
        // on to a clean exit — reporting that as ProcessLimitExceeded would be
        // wrong, so the counter alone is not sufficient: the process must also
        // have died by signal rather than exiting on its own terms.
        if self.pids_refusals > 0 && self.signal.is_some() {
            return SandboxTermination::ProcessLimitExceeded;
        }
        // 6/7. What the supervisor saw, with the exit status it collected.
        match (self.supervisor, self.exit_code, self.signal) {
            (SupervisorTermination::Exited, Some(code), _) => SandboxTermination::Exited { code },
            (_, _, Some(signal)) => SandboxTermination::Signalled { signal },
            // Exited, but no code and no signal: the supervisor could not
            // collect a status. Saying so beats inventing a zero.
            _ => SandboxTermination::RuntimeFailure,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn evidence(supervisor: SupervisorTermination) -> TerminationEvidence {
        TerminationEvidence {
            supervisor,
            exit_code: None,
            signal: None,
            oom_kills: 0,
            pids_refusals: 0,
        }
    }

    /// Phase H #7.
    #[test]
    fn a_clean_exit_is_classified_as_exited_with_its_own_code() {
        for code in [0, 1, 42, 127] {
            let mut e = evidence(SupervisorTermination::Exited);
            e.exit_code = Some(code);
            assert_eq!(e.classify(), SandboxTermination::Exited { code });
        }
    }

    /// Phase H #8: OOM comes from the counter, never from the exit status.
    #[test]
    fn oom_is_classified_from_kernel_evidence_not_from_the_exit_status() {
        // A SIGKILL with NO oom evidence must NOT be reported as an OOM, even
        // though a real OOM looks exactly like this from the exit status alone.
        let mut without = evidence(SupervisorTermination::Signalled);
        without.signal = Some(9);
        assert_eq!(
            without.classify(),
            SandboxTermination::Signalled { signal: 9 },
            "a SIGKILL with no kernel evidence must not be guessed to be an OOM"
        );

        // The same exit status, plus the counter, IS an OOM.
        let mut with = without;
        with.oom_kills = 1;
        assert_eq!(with.classify(), SandboxTermination::MemoryLimitExceeded);
    }

    /// Phase H #9: likewise for the process ceiling.
    #[test]
    fn process_limit_exhaustion_is_classified_from_kernel_evidence() {
        let mut e = evidence(SupervisorTermination::Signalled);
        e.signal = Some(9);
        e.pids_refusals = 3;
        assert_eq!(e.classify(), SandboxTermination::ProcessLimitExceeded);
    }

    /// A refused fork that the program HANDLED is not a termination. This is
    /// the case that makes `pids_refusals > 0` insufficient on its own, and it
    /// is a real scenario — the adversarial fixture does exactly this.
    #[test]
    fn a_handled_fork_refusal_does_not_turn_a_clean_exit_into_a_limit_failure() {
        let mut e = evidence(SupervisorTermination::Exited);
        e.exit_code = Some(0);
        e.pids_refusals = 7;
        assert_eq!(
            e.classify(),
            SandboxTermination::Exited { code: 0 },
            "a program that handled a refused fork and exited cleanly must be reported as \
             having exited cleanly; the refusal count is still available separately"
        );
    }

    /// The precedence rule the module documentation commits to, asserted
    /// directly: cancellation wins over concurrent kernel evidence, and the
    /// result does not depend on which physically happened first.
    #[test]
    fn cancellation_outranks_a_concurrent_memory_kill() {
        let mut e = evidence(SupervisorTermination::Cancelled);
        e.signal = Some(9);
        e.oom_kills = 1;
        e.pids_refusals = 1;
        assert_eq!(
            e.classify(),
            SandboxTermination::Cancelled,
            "an operator who cancelled a job must be told it was cancelled, not handed a \
             plausible but wrong memory-limit explanation"
        );
    }

    #[test]
    fn a_timeout_outranks_kernel_evidence_but_not_cancellation() {
        let mut timed_out = evidence(SupervisorTermination::TimedOut);
        timed_out.signal = Some(9);
        timed_out.oom_kills = 1;
        assert_eq!(timed_out.classify(), SandboxTermination::TimedOut);

        let mut cancelled = timed_out;
        cancelled.supervisor = SupervisorTermination::Cancelled;
        assert_eq!(cancelled.classify(), SandboxTermination::Cancelled);
    }

    /// Determinism is the whole point of having a precedence: every combination
    /// of evidence must classify the same way every time it is evaluated.
    #[test]
    fn classification_is_a_pure_function_of_the_evidence() {
        let supervisors = [
            SupervisorTermination::Exited,
            SupervisorTermination::Cancelled,
            SupervisorTermination::TimedOut,
            SupervisorTermination::Signalled,
        ];
        for supervisor in supervisors {
            for oom in [0, 1] {
                for pids in [0, 1] {
                    for signal in [None, Some(9)] {
                        let e = TerminationEvidence {
                            supervisor,
                            exit_code: Some(0),
                            signal,
                            oom_kills: oom,
                            pids_refusals: pids,
                        };
                        // Evaluated repeatedly, it must never disagree with
                        // itself — there is no clock, no counter re-read and no
                        // ambient state in the classification.
                        let first = e.classify();
                        for _ in 0..8 {
                            assert_eq!(e.classify(), first);
                        }
                    }
                }
            }
        }
    }

    /// Memory ranks above processes when BOTH counters fired — a fixed tiebreak
    /// rather than an accident of evaluation order.
    #[test]
    fn memory_outranks_the_process_ceiling_when_both_fired() {
        let mut e = evidence(SupervisorTermination::Signalled);
        e.signal = Some(9);
        e.oom_kills = 1;
        e.pids_refusals = 1;
        assert_eq!(e.classify(), SandboxTermination::MemoryLimitExceeded);
    }

    /// The two "nothing ran" outcomes must be distinguishable from every
    /// outcome in which a process really executed, because the durable
    /// execution layer decides replay safety on exactly that question.
    #[test]
    fn only_the_refusal_outcomes_report_that_nothing_executed() {
        for refused in [
            SandboxTermination::SandboxPolicyDenied,
            SandboxTermination::SandboxUnavailable,
        ] {
            assert!(refused.nothing_executed(), "{}", refused.as_str());
        }
        for ran in [
            SandboxTermination::Exited { code: 0 },
            SandboxTermination::Cancelled,
            SandboxTermination::TimedOut,
            SandboxTermination::MemoryLimitExceeded,
            SandboxTermination::ProcessLimitExceeded,
            SandboxTermination::Signalled { signal: 9 },
            SandboxTermination::RuntimeFailure,
        ] {
            assert!(
                !ran.nothing_executed(),
                "{} describes a process that really ran",
                ran.as_str()
            );
        }
    }

    /// The two refusal variants must be produced from REAL sandbox errors, and
    /// must stay distinguishable — a host that lacks a mechanism and a policy
    /// that could not be applied call for different operator action.
    #[test]
    fn a_real_setup_failure_is_classified_into_the_right_refusal() {
        use crate::sandbox::types::SandboxError;

        assert_eq!(
            SandboxTermination::from_setup_failure(&SandboxError::Unavailable(
                "filesystem_isolation".into()
            )),
            SandboxTermination::SandboxUnavailable,
            "a missing host mechanism is the host's problem, not the policy's"
        );
        assert_eq!(
            SandboxTermination::from_setup_failure(&SandboxError::SetupFailed(
                "could not create cgroup".into()
            )),
            SandboxTermination::SandboxPolicyDenied,
            "a mechanism that exists but would not apply to THIS sandbox is a policy denial"
        );

        // Whatever the cause, nothing ran.
        for error in [
            SandboxError::Unavailable("x".into()),
            SandboxError::SetupFailed("y".into()),
        ] {
            assert!(
                SandboxTermination::from_setup_failure(&error).nothing_executed(),
                "a sandbox that could not be established never produced a child"
            );
        }
    }

    /// A supervisor result with neither a code nor a signal is a genuine
    /// unknown, and must say so rather than inventing a successful exit.
    #[test]
    fn an_uncollectable_status_is_a_runtime_failure_not_an_invented_zero() {
        assert_eq!(
            evidence(SupervisorTermination::Exited).classify(),
            SandboxTermination::RuntimeFailure
        );
    }

    /// Every variant needs a distinct stable name; a collision would make two
    /// different outcomes indistinguishable in the audit record.
    #[test]
    fn every_termination_has_a_distinct_stable_name() {
        let names = [
            SandboxTermination::Exited { code: 0 }.as_str(),
            SandboxTermination::Cancelled.as_str(),
            SandboxTermination::TimedOut.as_str(),
            SandboxTermination::MemoryLimitExceeded.as_str(),
            SandboxTermination::ProcessLimitExceeded.as_str(),
            SandboxTermination::Signalled { signal: 9 }.as_str(),
            SandboxTermination::SandboxPolicyDenied.as_str(),
            SandboxTermination::SandboxUnavailable.as_str(),
            SandboxTermination::RuntimeFailure.as_str(),
        ];
        let mut unique: Vec<&str> = names.to_vec();
        unique.sort_unstable();
        unique.dedup();
        assert_eq!(
            unique.len(),
            names.len(),
            "termination names must be unique"
        );
    }
}
