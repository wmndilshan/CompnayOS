//! Execution engine: bounded concurrency, real timeouts, real cancellation.
//!
//! This is the layer that owns *how* work runs (§24/§29/§30/§52/§53). It owns
//! no business semantics: job claim, lease, retry and dead-letter all remain
//! in the TypeScript control plane (§20/§34).

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::sync::{Mutex, Semaphore};

use crate::admission::{Admission, Claimant, Refused};
use crate::capabilities::{
    registry::CapabilityRegistry, tokio_util_shim::CancelToken, CapabilityContext,
    CapabilityDescriptor,
};
use crate::errors::{ErrorCode, ExecutionError};
use crate::fingerprint::request_fingerprint;
use crate::process::output::OutputHub;
use crate::store::{
    ClaimOutcome, ExecutionRecord, ExecutionStore, RecordOutcome, RecordState, StoreError,
};
use crate::workspace::WorkspaceRegistry;

pub const PROTOCOL_VERSION: u32 = 1;
pub const RUNTIME_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const DEFAULT_MAX_CONCURRENT_EXECUTIONS: usize = 8;
const DEFAULT_TIMEOUT_MS: u64 = 30_000;
/// The longest wait for room. It comes before the time limit of the work itself;
/// the control plane waits this much longer for an answer.
const SESSIONS: usize = 8;
const LONGEST_WAIT: Duration = Duration::from_secs(600);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Succeeded,
    Failed,
    Cancelled,
    TimedOut,
}

/// What the idempotency layer did with this request (Phase D Slice 10 §26).
///
/// A typed disposition rather than an overloaded error string: the caller must
/// be able to distinguish "this ran now" from "this is the stored answer from
/// a previous run" from "the outcome is genuinely unknown and nothing was
/// re-run" without parsing prose.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Disposition {
    /// The capability actually ran during this request.
    New,
    /// A terminal record already existed; its stored result was returned and
    /// nothing was dispatched.
    Replayed,
    /// Another caller currently owns this executionId. Nothing was dispatched.
    InProgress,
    /// A STARTED record survives from an execution whose outcome cannot be
    /// determined (the process died mid-flight) and the capability's class
    /// forbids re-running it. Nothing was dispatched (§17/§19).
    UnknownOutcome,
    /// The request was refused before any dispatch — id conflict, store
    /// outage, corrupt record.
    Refused,
}

impl Disposition {
    pub fn as_str(self) -> &'static str {
        match self {
            Disposition::New => "NEW",
            Disposition::Replayed => "REPLAYED",
            Disposition::InProgress => "IN_PROGRESS",
            Disposition::UnknownOutcome => "UNKNOWN_OUTCOME",
            Disposition::Refused => "REFUSED",
        }
    }
}

pub struct Outcome {
    pub execution_id: String,
    pub status: Status,
    pub output: Option<serde_json::Value>,
    pub error: Option<ExecutionError>,
    pub duration_ms: u64,
    /// Part of it that was spent waiting for room.
    pub queued_ms: u64,
    pub disposition: Disposition,
}

pub struct ExecuteInput {
    pub execution_id: String,
    pub kind: String,
    pub workspace_id: String,
    pub payload: serde_json::Value,
    pub timeout_ms: u64,
    /// Whose turn it is when the machine has no room for everything.
    pub claimant: Claimant,
}

pub struct Engine {
    workspaces: Arc<WorkspaceRegistry>,
    /// Bounded concurrency (§29): permits, never unbounded spawn. Callers
    /// queue on the semaphore — durable jobs already provide the outer queue,
    /// so parking here is correct backpressure, not a dropped request (§30).
    ///
    /// Note what this is NOT: it is not what prevents duplicate execution. The
    /// atomic store claim is (§48). A semaphore can only serialize; it cannot
    /// tell two identical requests apart, and it forgets everything on restart.
    permits: Arc<Semaphore>,
    /// What stays open for long, such as a terminal, has places of its own, so
    /// that it never keeps a check waiting. Nobody waits for one.
    sessions: Arc<Semaphore>,
    capacity: usize,
    /// Without one, everything starts as soon as a permit is free.
    admission: Option<Arc<Admission>>,
    in_flight: Arc<Mutex<HashMap<String, CancelToken>>>,
    pub outputs: OutputHub,
    store: Arc<dyn ExecutionStore>,
    /// The capability table this engine dispatches through (Slice 12 §8).
    /// Built once at startup, read-only thereafter — the engine never mutates
    /// it and never consults a second source of capability metadata.
    registry: Arc<CapabilityRegistry>,
    /// Identifies THIS process's lifetime. A STARTED record stamped with this
    /// id belongs to a caller still running here (a concurrent duplicate); a
    /// STARTED record stamped with any other id outlived the process that
    /// created it, which is the crash case. Fresh per start, deliberately: a
    /// value reused across restarts would make an orphaned record look live.
    instance_id: String,
}

/// What an existing record means for the current request. Only `RerunSafely`
/// permits a dispatch.
enum ExistingDecision {
    Answer(Outcome),
    RerunSafely,
}

impl Engine {
    /// Builds an engine serving the capability set this binary ships,
    /// constructing the registry itself.
    ///
    /// `main` deliberately does NOT use this: it builds the registry first so
    /// a bad descriptor is a readable startup error rather than a panic, and
    /// passes it to `new_with_registry` (§81). This constructor exists for
    /// tests, which want an engine over the real shipped capability set
    /// without repeating that wiring. `build()` is a pure function over
    /// compile-time constants, so the `expect` can only fire on a programming
    /// error in `registry.rs` — which the registry suite asserts against.
    #[cfg(test)]
    pub fn new(
        workspaces: WorkspaceRegistry,
        capacity: usize,
        store: Arc<dyn ExecutionStore>,
        instance_id: impl Into<String>,
    ) -> Self {
        let registry = crate::capabilities::registry::build(Some(Arc::new(
            crate::process::test_support::fixture_policy(),
        )))
        .expect("the compiled-in capability registry must be valid");
        Self::new_with_registry(workspaces, capacity, store, instance_id, Arc::new(registry))
    }

    pub fn new_with_registry(
        workspaces: WorkspaceRegistry,
        capacity: usize,
        store: Arc<dyn ExecutionStore>,
        instance_id: impl Into<String>,
        registry: Arc<CapabilityRegistry>,
    ) -> Self {
        Self {
            workspaces: Arc::new(workspaces),
            permits: Arc::new(Semaphore::new(capacity)),
            sessions: Arc::new(Semaphore::new(SESSIONS)),
            capacity,
            admission: None,
            in_flight: Arc::new(Mutex::new(HashMap::new())),
            outputs: OutputHub::default(),
            store,
            registry,
            instance_id: instance_id.into(),
        }
    }

    /// Lets heavy work in only when the machine has room for it.
    pub fn with_admission(mut self, admission: Arc<Admission>) -> Self {
        self.admission = Some(admission);
        self
    }

    pub fn resources(&self) -> Option<crate::admission::Snapshot> {
        self.admission.as_ref().map(|a| a.snapshot())
    }

    pub fn capacity(&self) -> usize {
        self.capacity
    }

    /// A real probe of the execution store, for Health (§45). Not a constant.
    pub fn store_ready(&self) -> bool {
        self.store.is_ready()
    }

    /// Live count, derived from the semaphore rather than a separate counter
    /// that could drift — health must report measured state, not a guess (§31).
    pub fn active_executions(&self) -> usize {
        self.capacity
            .saturating_sub(self.permits.available_permits())
    }

    /// Exactly what the registry holds — Health reports the truth about this
    /// build, never a curated or hardcoded list (§80).
    pub fn capabilities(&self) -> Vec<String> {
        self.registry.ids()
    }

    /// Cancels an execution by id (§49).
    ///
    /// Returns true only when a live execution was actually signalled. An id
    /// with a stored TERMINAL record is a deterministic no-op — the work is
    /// already over, and reporting "cancelled" for it would be a lie. An id
    /// nothing knows about is likewise a benign no-op, not an error.
    pub async fn cancel(&self, execution_id: &str) -> bool {
        {
            let map = self.in_flight.lock().await;
            if let Some(token) = map.get(execution_id) {
                token.cancel();
                return true;
            }
        }
        // Not live here. Consult the durable record so the answer is the same
        // after a restart as before one: a terminal execution is not
        // cancellable, and neither is an id that was never seen.
        match self.store.load(execution_id) {
            Ok(Some(record)) => {
                tracing::info!(
                    execution_id,
                    state = record.state.as_str(),
                    "cancel targeted an execution that is no longer live"
                );
                false
            }
            Ok(None) => false,
            Err(err) => {
                tracing::warn!(execution_id, "cancel could not consult the store: {err}");
                false
            }
        }
    }
    /// The idempotency gate (§10/§11/§12/§13/§17/§48).
    ///
    /// Order matters and is the whole design: the durable claim happens
    /// BEFORE the semaphore and before any capability dispatch. A duplicate
    /// therefore never reaches the point where it could produce a second
    /// effect, no matter how many callers arrive at once or how long they
    /// queue for capacity.
    pub async fn execute(&self, input: ExecuteInput) -> Outcome {
        let started = Instant::now();

        // STEP 1 — resolve the capability descriptor. This happens FIRST, and
        // the ordering is load-bearing rather than incidental (§17): the
        // descriptor carries the execution class, and the execution class is
        // what decides whether an orphaned STARTED record from a crashed
        // predecessor may be re-run. Claiming before knowing the class would
        // mean deciding that question with information not yet in hand.
        //
        // Resolving first also means an unknown capability is refused before
        // any durable row is written for it — a typo must not leave a record
        // behind (§11).
        let Some(descriptor) = self.registry.descriptor(&input.kind) else {
            tracing::warn!(
                execution_id = %input.execution_id,
                capability = %input.kind,
                disposition = Disposition::Refused.as_str(),
                "refused: no such capability is registered in this build"
            );
            return refuse(
                input.execution_id,
                Status::Failed,
                ErrorCode::UnsupportedCapability,
                format!("unsupported capability: {}", input.kind),
                started,
            );
        };
        let class = descriptor.execution_class;

        // STEP 2 — fingerprint the request, including the capability VERSION
        // (§40). See `fingerprint::request_fingerprint` for why the version
        // participates and how pre-Slice-12 records stay valid.
        let fingerprint = request_fingerprint(
            PROTOCOL_VERSION,
            &input.kind,
            descriptor.version,
            &input.workspace_id,
            &input.payload,
        );

        // Fail closed on a store outage — including for PURE capabilities
        // (§46). Bypassing protection for "safe" work would mean the
        // protection is conditional, and the first capability reclassified
        // later would inherit an unprotected path nobody re-examined.
        let claim = match self.store.claim(
            &input.execution_id,
            &input.kind,
            &fingerprint,
            PROTOCOL_VERSION,
            class,
        ) {
            Ok(outcome) => outcome,
            Err(err) => return self.refuse_store(input.execution_id, err, started),
        };

        if let ClaimOutcome::Existing(record) = claim {
            match self.resolve_existing(&input, *record, &fingerprint, started) {
                ExistingDecision::Answer(outcome) => return outcome,
                // An orphaned STARTED record for a replay-safe capability: the
                // row is re-owned (its state is already STARTED, which is what
                // `complete` updates from) and the work genuinely re-runs.
                ExistingDecision::RerunSafely => {}
            }
        }

        // This caller owns the execution. From here on, every exit path must
        // write a terminal record or explicitly release the claim.
        self.run_claimed(input, descriptor, started).await
    }

    /// Decides what an already-present record means for this request. Only one
    /// branch permits a dispatch, and only for a capability whose declared
    /// class makes re-running provably safe.
    fn resolve_existing(
        &self,
        input: &ExecuteInput,
        record: ExecutionRecord,
        fingerprint: &str,
        started: Instant,
    ) -> ExistingDecision {
        // Different request, same id: never reuse the old result and never run
        // the new one (§11). Silently returning the stored answer would give a
        // caller a result for an operation it did not ask for.
        if record.request_fingerprint != fingerprint {
            tracing::warn!(
                execution_id = %input.execution_id,
                capability = %input.kind,
                disposition = Disposition::Refused.as_str(),
                "execution id reused with a different request"
            );
            return ExistingDecision::Answer(Outcome {
                execution_id: input.execution_id.clone(),
                status: Status::Failed,
                output: None,
                error: Some(ExecutionError::new(
                    ErrorCode::ExecutionIdConflict,
                    format!(
                        "executionId {} was already used for a different request (capability {})",
                        input.execution_id, record.capability
                    ),
                )),
                duration_ms: started.elapsed().as_millis() as u64,
                queued_ms: 0,
                disposition: Disposition::Refused,
            });
        }

        // A record written by a build speaking a different protocol version
        // may carry semantics this build does not share, so its result is not
        // replayed and its execution is not re-run — the operator is told
        // instead. Unreachable today (the version is pinned at 1 and asserted
        // on every RPC), and deliberately handled anyway: this is exactly the
        // check whose absence would turn a future v2 rollout into silent
        // cross-version replay.
        if record.protocol_version != PROTOCOL_VERSION {
            return ExistingDecision::Answer(Outcome {
                execution_id: input.execution_id.clone(),
                status: Status::Failed,
                output: None,
                error: Some(ExecutionError::new(
                    ErrorCode::ExecutionRecordCorrupt,
                    format!(
                        "record for {} was written under protocol v{} but this runtime speaks v{PROTOCOL_VERSION}",
                        record.execution_id, record.protocol_version
                    ),
                )),
                duration_ms: started.elapsed().as_millis() as u64,
                queued_ms: 0,
                disposition: Disposition::Refused,
            });
        }

        if record.state.is_terminal() {
            return ExistingDecision::Answer(self.replay(input, record, started));
        }

        // STARTED. Either another caller in THIS process still owns it, or the
        // record outlived the process that created it.
        let owner_is_alive = record.runtime_instance_id == self.instance_id();
        if owner_is_alive {
            // Concurrent duplicate (§12). A typed IN_PROGRESS rather than
            // wait/join: joining would mean holding this RPC open for the full
            // remaining duration of work whose deadline belongs to a different
            // caller, and would need a second in-process registry of pending
            // futures that a restart makes a lie anyway. A typed answer keeps
            // the durable record the single source of truth, and the caller
            // already owns retry policy.
            tracing::info!(
                execution_id = %input.execution_id,
                capability = %input.kind,
                disposition = Disposition::InProgress.as_str(),
                "duplicate of an in-flight execution refused"
            );
            return ExistingDecision::Answer(Outcome {
                execution_id: input.execution_id.clone(),
                status: Status::Failed,
                output: None,
                error: Some(ExecutionError::new(
                    ErrorCode::ExecutionInProgress,
                    format!("execution {} is already running", input.execution_id),
                )),
                duration_ms: started.elapsed().as_millis() as u64,
                queued_ms: 0,
                disposition: Disposition::InProgress,
            });
        }

        // The owner is gone: a previous process died between claiming and
        // committing a terminal state. Whether re-running is safe is decided
        // by the capability's declared class, never by optimism (§17/§19/§21).
        if record
            .idempotency_class
            .safe_to_rerun_after_unknown_outcome()
        {
            tracing::info!(
                execution_id = %input.execution_id,
                capability = %input.kind,
                class = record.idempotency_class.as_str(),
                "re-running an orphaned STARTED record for a replay-safe capability"
            );
            // The row stays STARTED and is simply re-owned: `complete` updates
            // it from STARTED, so the re-run's terminal write lands normally.
            return ExistingDecision::RerunSafely;
        }

        tracing::warn!(
            execution_id = %input.execution_id,
            capability = %input.kind,
            class = record.idempotency_class.as_str(),
            disposition = Disposition::UnknownOutcome.as_str(),
            "refusing to re-run a non-idempotent execution with an unknown outcome"
        );
        ExistingDecision::Answer(Outcome {
            execution_id: input.execution_id.clone(),
            status: Status::Failed,
            output: None,
            error: Some(ExecutionError::new(
                ErrorCode::ExecutionOutcomeUnknown,
                // The start timestamp is included deliberately: reconciling an
                // unknown outcome by hand means going and looking at whatever
                // the effect touched, and the window it happened in is the
                // first thing an operator needs.
                format!(
                    "execution {} started at epoch-ms {} was interrupted before its outcome was recorded; capability {} is {} and will not be re-run automatically",
                    input.execution_id,
                    record.started_at_ms,
                    record.capability,
                    record.idempotency_class.as_str()
                ),
            )),
            duration_ms: started.elapsed().as_millis() as u64,
            queued_ms: 0,
            disposition: Disposition::UnknownOutcome,
        })
    }

    /// Rebuilds a response from a stored terminal record. CANCELLED, FAILED
    /// and TIMED_OUT replay exactly as faithfully as SUCCEEDED (§28/§29/§30) —
    /// a known terminal failure is an answer, not an invitation to try again.
    fn replay(&self, input: &ExecuteInput, record: ExecutionRecord, started: Instant) -> Outcome {
        let status = match record.state {
            RecordState::Succeeded => Status::Succeeded,
            RecordState::Failed => Status::Failed,
            RecordState::Cancelled => Status::Cancelled,
            RecordState::TimedOut => Status::TimedOut,
            RecordState::Started => unreachable!("replay is only called for terminal records"),
        };

        let output = record
            .outcome
            .output_json
            .as_deref()
            .and_then(|body| serde_json::from_str::<serde_json::Value>(body).ok());
        // A stored output that will not parse is a corrupt record, not a
        // reason to re-run the capability.
        if record.outcome.output_json.is_some() && output.is_none() {
            return Outcome {
                execution_id: input.execution_id.clone(),
                status: Status::Failed,
                output: None,
                error: Some(ExecutionError::new(
                    ErrorCode::ExecutionRecordCorrupt,
                    format!(
                        "stored result for {} could not be decoded",
                        input.execution_id
                    ),
                )),
                duration_ms: started.elapsed().as_millis() as u64,
                queued_ms: 0,
                disposition: Disposition::Refused,
            };
        }

        let error = record.outcome.error_code.as_deref().map(|code| {
            ExecutionError::new(
                ErrorCode::parse(code).unwrap_or(ErrorCode::Internal),
                record
                    .outcome
                    .error_message
                    .clone()
                    .unwrap_or_else(|| "stored failure".to_string()),
            )
        });

        tracing::info!(
            execution_id = %input.execution_id,
            capability = %input.kind,
            disposition = Disposition::Replayed.as_str(),
            status = record.state.as_str(),
            duration_ms = record.outcome.duration_ms,
            // When the ORIGINAL execution finished. Without this a replay log
            // line is indistinguishable from a fresh one in an incident
            // timeline, which is precisely when it matters most.
            originally_completed_at_ms = record.completed_at_ms.unwrap_or(0),
            "replayed a stored terminal result"
        );

        Outcome {
            execution_id: input.execution_id.clone(),
            status,
            output,
            error,
            // The ORIGINAL execution's measured duration, not the microseconds
            // this lookup took — the caller is being told about that run.
            duration_ms: record.outcome.duration_ms,
            queued_ms: 0,
            disposition: Disposition::Replayed,
        }
    }

    /// Runs a claimed execution and commits its terminal record.
    ///
    /// The common pipeline (§16/§17). A capability implements ONLY its own
    /// computation; everything around it — the deadline, the concurrency
    /// permit, the cancellation token, the terminal record, the disposition —
    /// is owned here, once, for every capability. That is what makes adding a
    /// capability a matter of implementing one trait rather than remembering
    /// six invariants.
    async fn run_claimed(
        &self,
        input: ExecuteInput,
        descriptor: CapabilityDescriptor,
        started: Instant,
    ) -> Outcome {
        let cancel = CancelToken::new();
        {
            let mut map = self.in_flight.lock().await;
            map.insert(input.execution_id.clone(), cancel.clone());
        }

        let timeout = Duration::from_millis(if input.timeout_ms == 0 {
            DEFAULT_TIMEOUT_MS
        } else {
            input.timeout_ms
        });

        // Room first, then a permit: what waits for memory must not keep the small
        // work out. The time limit starts when the work can.
        let mut reservation = None;
        let demand = self.registry.get(&input.kind).and_then(|capability| {
            capability.demand(&input.payload, &input.workspace_id, &self.workspaces)
        });
        let mut session = None;
        if demand.as_ref().is_some_and(|d| d.background) {
            let Ok(place) = self.sessions.clone().try_acquire_owned() else {
                let _ = self.store.abandon_unstarted(&input.execution_id);
                let why = format!("{SESSIONS} terminals are open already: close one first");
                let error = ExecutionError::new(ErrorCode::ResourceBusy, why);
                return self
                    .finish_unrecorded(&input.execution_id, Status::Failed, error, started)
                    .await;
            };
            session = Some(place);
        }
        if let (Some(admission), Some(demand)) = (&self.admission, demand) {
            let claimant = input.claimant.clone();
            match admission
                .enter(demand, claimant, &cancel, LONGEST_WAIT)
                .await
            {
                Ok(room) => reservation = Some(Arc::new(room)),
                // Nothing has run, so nothing is recorded: the same request may come again.
                Err(refused) => {
                    let _ = self.store.abandon_unstarted(&input.execution_id);
                    let (status, error) = match refused {
                        Refused::Cancelled => (
                            Status::Cancelled,
                            ExecutionError::new(
                                ErrorCode::Cancelled,
                                "cancelled before it had started",
                            ),
                        ),
                        Refused::Busy(why) => (
                            Status::Failed,
                            ExecutionError::new(
                                ErrorCode::ResourceBusy,
                                format!(
                                    "nothing was started: the machine had no room for {} s, {why}",
                                    LONGEST_WAIT.as_secs()
                                ),
                            ),
                        ),
                    };
                    return self
                        .finish_unrecorded(&input.execution_id, status, error, started)
                        .await;
                }
            }
        }
        let queued = started.elapsed();
        let admitted = Instant::now();

        let outcome = {
            let place = async {
                match session {
                    Some(place) => Ok(place),
                    None => self.permits.clone().acquire_owned().await,
                }
            };
            let permit = match tokio::time::timeout(timeout, place).await {
                Ok(Ok(permit)) => permit,
                Ok(Err(_)) => {
                    // Semaphore closed — shutting down. The capability
                    // provably never ran, so the claim is released rather
                    // than left as a STARTED row that would later look
                    // like an unknown outcome and block the retry forever.
                    let _ = self.store.abandon_unstarted(&input.execution_id);
                    return self
                        .finish_unrecorded(
                            &input.execution_id,
                            Status::Failed,
                            ExecutionError::new(
                                ErrorCode::ResourceBusy,
                                "runtime is shutting down",
                            ),
                            started,
                        )
                        .await;
                }
                Err(_) => {
                    // Timed out WAITING for capacity — again, the
                    // capability never ran.
                    let _ = self.store.abandon_unstarted(&input.execution_id);
                    return self
                        .finish_unrecorded(
                            &input.execution_id,
                            Status::TimedOut,
                            ExecutionError::new(
                                ErrorCode::TimedOut,
                                format!(
                                    "timed out after {}ms waiting for capacity",
                                    timeout.as_millis()
                                ),
                            ),
                            started,
                        )
                        .await;
                }
            };

            let remaining = timeout.saturating_sub(admitted.elapsed());

            let ctx = CapabilityContext {
                execution_id: input.execution_id.clone(),
                workspace_id: input.workspace_id.clone(),
                workspaces: Arc::clone(&self.workspaces),
                cancel: cancel.clone(),
                // The capability's own view of the deadline, so a long
                // traversal can stop COOPERATIVELY. The hard
                // `tokio::time::timeout` below still enforces it regardless —
                // this is an addition to that enforcement, never a substitute
                // for it (a capability that ignored its deadline would still
                // be cut off).
                deadline: Instant::now() + remaining,
                output: self.outputs.feed(&input.execution_id),
                reservation: reservation.clone(),
            };

            // The registry lookup already succeeded in `execute`; re-fetching
            // by id here keeps the Arc<dyn Capability> out of the Outcome path
            // and cannot fail, because the registry is immutable after build.
            let Some(capability) = self.registry.get(&input.kind) else {
                unreachable!("descriptor resolved but capability absent: the registry is immutable")
            };
            let capability = Arc::clone(capability);

            let result =
                tokio::time::timeout(remaining, capability.execute(&ctx, input.payload)).await;
            drop(permit);

            // Central mapping from the capability's typed error to an
            // execution outcome (§47). A capability never constructs a gRPC
            // status and never picks a disposition — it returns a
            // CapabilityError and this is the only place that is interpreted.
            match result {
                Ok(Ok(value)) => (Status::Succeeded, Some(value), None),
                Ok(Err(err)) if err.code == ErrorCode::Cancelled => {
                    (Status::Cancelled, None, Some(err.into()))
                }
                // A capability that noticed its OWN deadline and stopped
                // cooperatively is a timeout, exactly as if the hard
                // `tokio::time::timeout` below had cut it off. Mapping this to
                // Failed would mean the same cause reported two different
                // statuses depending on which check won the race.
                Ok(Err(mut err)) if err.code == ErrorCode::TimedOut => {
                    let output = err.output.take();
                    (Status::TimedOut, output, Some(err.into()))
                }
                Ok(Err(err)) => {
                    // The capability's own honest opinion about whether THIS
                    // occurrence could plausibly succeed on a retry (§48).
                    // Logged rather than folded into the wire error, because
                    // the control plane's `executionFailureCategory` is what
                    // actually decides job retry policy — this is diagnostic
                    // signal for an operator reading logs, and deliberately
                    // not a second retry authority competing with it.
                    tracing::debug!(
                        execution_id = %input.execution_id,
                        capability = descriptor.id,
                        code = err.code.as_str(),
                        retryable = err.retryable,
                        "capability reported a failure"
                    );
                    // A failure MAY carry a measurement (Slice 16): an
                    // operation that really ran and really failed reports what
                    // was observed, while a refusal — which is every other
                    // failure — carries `None` and the outcome is unchanged.
                    // Status stays Failed either way; only the evidence
                    // survives that previously did not.
                    let measured = err.output.clone();
                    (Status::Failed, measured, Some(err.into()))
                }
                Err(_) => {
                    cancel.cancel();
                    (
                        Status::TimedOut,
                        None,
                        Some(ExecutionError::new(
                            ErrorCode::TimedOut,
                            format!("execution exceeded {}ms", timeout.as_millis()),
                        )),
                    )
                }
            }
        };

        drop(reservation);
        let mut done = self
            .finish(
                &input.execution_id,
                descriptor,
                outcome.0,
                outcome.1,
                outcome.2,
                started,
            )
            .await;
        done.queued_ms = queued.as_millis() as u64;
        done
    }

    fn instance_id(&self) -> &str {
        &self.instance_id
    }

    fn refuse_store(&self, execution_id: String, err: StoreError, started: Instant) -> Outcome {
        let (code, message) = match err {
            StoreError::Unavailable(m) => (ErrorCode::ExecutionStoreUnavailable, m),
            StoreError::Corrupt(m) => (ErrorCode::ExecutionRecordCorrupt, m),
        };
        tracing::error!(
            execution_id = %execution_id,
            code = code.as_str(),
            disposition = Disposition::Refused.as_str(),
            "refusing execution: execution store problem"
        );
        Outcome {
            execution_id,
            status: Status::Failed,
            output: None,
            error: Some(ExecutionError::new(code, message)),
            duration_ms: started.elapsed().as_millis() as u64,
            queued_ms: 0,
            disposition: Disposition::Refused,
        }
    }

    /// Terminal path for a claimed execution: commits the record, then logs.
    async fn finish(
        &self,
        execution_id: &str,
        descriptor: CapabilityDescriptor,
        status: Status,
        output: Option<serde_json::Value>,
        error: Option<ExecutionError>,
        started: Instant,
    ) -> Outcome {
        let capability = descriptor.id;
        self.in_flight.lock().await.remove(execution_id);
        self.outputs.finish(execution_id);
        let duration_ms = started.elapsed().as_millis() as u64;

        let state = match status {
            Status::Succeeded => RecordState::Succeeded,
            Status::Failed => RecordState::Failed,
            Status::Cancelled => RecordState::Cancelled,
            Status::TimedOut => RecordState::TimedOut,
        };

        let record_outcome = RecordOutcome {
            output_json: output.as_ref().map(|v| v.to_string()),
            error_code: error.as_ref().map(|e| e.code.as_str().to_string()),
            error_message: error.as_ref().map(|e| e.message.clone()),
            duration_ms,
        };

        // Commit BEFORE responding: if this write fails, the caller must not
        // be told the work succeeded, because a retry would then find no
        // record and run it again.
        if let Err(err) = self.store.complete(execution_id, state, &record_outcome) {
            tracing::error!(
                execution_id,
                capability,
                "terminal record could not be committed: {err}"
            );
            return Outcome {
                execution_id: execution_id.to_string(),
                status: Status::Failed,
                output: None,
                error: Some(ExecutionError::new(
                    ErrorCode::ExecutionStoreUnavailable,
                    format!("execution ran but its terminal record could not be committed: {err}"),
                )),
                duration_ms,
                queued_ms: 0,
                disposition: Disposition::Refused,
            };
        }

        // Structured log: ids, capability, disposition, status, duration (§57).
        // Never payloads, never result bodies, never paths.
        log_terminal(
            execution_id,
            capability,
            descriptor.version,
            descriptor.execution_class.as_str(),
            Disposition::New,
            state.as_str(),
            duration_ms,
            error.as_ref().map(|e| e.code.as_str()),
        );

        Outcome {
            execution_id: execution_id.to_string(),
            status,
            output,
            error,
            duration_ms,
            queued_ms: 0,
            disposition: Disposition::New,
        }
    }

    /// Terminal path for a request whose capability never ran and whose claim
    /// has already been released. No record is written, deliberately.
    async fn finish_unrecorded(
        &self,
        execution_id: &str,
        status: Status,
        error: ExecutionError,
        started: Instant,
    ) -> Outcome {
        self.in_flight.lock().await.remove(execution_id);
        self.outputs.finish(execution_id);
        let duration_ms = started.elapsed().as_millis() as u64;
        tracing::warn!(
            execution_id,
            status = ?status,
            duration_ms,
            code = error.code.as_str(),
            "execution refused before dispatch"
        );
        Outcome {
            execution_id: execution_id.to_string(),
            status,
            output: None,
            error: Some(error),
            duration_ms,
            queued_ms: 0,
            disposition: Disposition::Refused,
        }
    }
}

/// A refusal that never touched the store — the request was invalid before
/// there was anything to claim.
fn refuse(
    execution_id: String,
    status: Status,
    code: ErrorCode,
    message: String,
    started: Instant,
) -> Outcome {
    Outcome {
        execution_id,
        status,
        output: None,
        error: Some(ExecutionError::new(code, message)),
        duration_ms: started.elapsed().as_millis() as u64,
        queued_ms: 0,
        disposition: Disposition::Refused,
    }
}

/// The one place a terminal execution is logged (§57): executionId,
/// capability, disposition, status, duration and an error CODE. No payload, no
/// result body, no path — a workspace-relative path can name real customer
/// files and nothing here is worth leaking one.
#[allow(clippy::too_many_arguments)]
fn log_terminal(
    execution_id: &str,
    capability: &str,
    capability_version: u32,
    execution_class: &str,
    disposition: Disposition,
    status: &str,
    duration_ms: u64,
    code: Option<&str>,
) {
    match status {
        "SUCCEEDED" | "CANCELLED" => tracing::info!(
            execution_id,
            capability,
            capability_version,
            execution_class,
            disposition = disposition.as_str(),
            status,
            duration_ms,
            "execution finished"
        ),
        _ => tracing::warn!(
            execution_id,
            capability,
            disposition = disposition.as_str(),
            status,
            duration_ms,
            code = code.unwrap_or("INTERNAL"),
            "execution finished"
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::SqliteExecutionStore;

    fn engine_for(root: &std::path::Path, capacity: usize) -> Engine {
        let mut registry = WorkspaceRegistry::new();
        registry.register("ws", root).unwrap();
        Engine::new(
            registry,
            capacity,
            Arc::new(SqliteExecutionStore::open_in_memory("test-instance").unwrap()),
            "test-instance",
        )
    }

    fn input(id: &str, kind: &str, payload: serde_json::Value, timeout_ms: u64) -> ExecuteInput {
        ExecuteInput {
            execution_id: id.into(),
            kind: kind.into(),
            workspace_id: "ws".into(),
            payload,
            timeout_ms,
            claimant: Claimant::default(),
        }
    }

    #[tokio::test]
    async fn executes_hash_files_successfully() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), b"hello world\n").unwrap();
        let engine = engine_for(dir.path(), 4);
        let out = engine
            .execute(input(
                "e1",
                "hash.files",
                serde_json::json!({ "paths": ["a.txt"] }),
                5_000,
            ))
            .await;
        assert_eq!(out.status, Status::Succeeded);
        assert_eq!(
            out.output.unwrap()["entries"][0]["sha256"],
            "a948904f2f0f479b8f8197694b30184b0d2ed1c1cd2a1ec0fb85d299a192a447"
        );
    }

    #[tokio::test]
    async fn timeout_maps_to_timed_out() {
        let dir = tempfile::tempdir().unwrap();
        let engine = engine_for(dir.path(), 4);
        let out = engine
            .execute(input(
                "e2",
                "test.delay",
                serde_json::json!({ "delayMs": 5_000 }),
                40,
            ))
            .await;
        assert_eq!(out.status, Status::TimedOut);
        assert_eq!(out.error.unwrap().code, ErrorCode::TimedOut);
        assert!(
            out.duration_ms < 4_000,
            "the timeout must actually abandon the work"
        );
    }

    #[tokio::test]
    async fn cancel_stops_an_in_flight_execution() {
        let dir = tempfile::tempdir().unwrap();
        let engine = Arc::new(engine_for(dir.path(), 4));
        let runner = Arc::clone(&engine);
        let handle = tokio::spawn(async move {
            runner
                .execute(input(
                    "e3",
                    "test.delay",
                    serde_json::json!({ "delayMs": 10_000 }),
                    30_000,
                ))
                .await
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(engine.cancel("e3").await);
        let out = handle.await.unwrap();
        assert_eq!(out.status, Status::Cancelled);
        assert!(out.duration_ms < 5_000);
    }

    #[tokio::test]
    async fn cancelling_an_unknown_id_is_a_noop() {
        let dir = tempfile::tempdir().unwrap();
        let engine = engine_for(dir.path(), 4);
        assert!(!engine.cancel("never-existed").await);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn fifty_concurrent_executions_are_bounded_and_uncorrupted() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), b"alpha").unwrap();
        std::fs::write(dir.path().join("b.txt"), b"beta").unwrap();
        let capacity = 4;
        let engine = Arc::new(engine_for(dir.path(), capacity));

        // Sample the live in-flight count while the burst runs — the bound is
        // proven by observation, not asserted by construction.
        let sampler_engine = Arc::clone(&engine);
        let peak = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let peak_writer = Arc::clone(&peak);
        let sampler = tokio::spawn(async move {
            for _ in 0..400 {
                let active = sampler_engine.active_executions();
                peak_writer.fetch_max(active, std::sync::atomic::Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        });

        let mut handles = Vec::new();
        for i in 0..50 {
            let e = Arc::clone(&engine);
            handles.push(tokio::spawn(async move {
                e.execute(input(
                    &format!("p{i}"),
                    "hash.files",
                    serde_json::json!({ "paths": ["a.txt", "b.txt"] }),
                    30_000,
                ))
                .await
            }));
        }

        let mut aggregates = std::collections::HashSet::new();
        for (i, handle) in handles.into_iter().enumerate() {
            let out = handle.await.unwrap();
            assert_eq!(out.status, Status::Succeeded);
            assert_eq!(
                out.execution_id,
                format!("p{i}"),
                "results must not be transposed"
            );
            aggregates.insert(
                out.output.unwrap()["aggregateSha256"]
                    .as_str()
                    .unwrap()
                    .to_string(),
            );
        }
        sampler.abort();

        assert_eq!(aggregates.len(), 1, "all 50 runs must agree on the digest");
        let observed = peak.load(std::sync::atomic::Ordering::SeqCst);
        assert!(
            observed <= capacity,
            "observed {observed} concurrent executions, capacity is {capacity}"
        );
        assert_eq!(
            engine.active_executions(),
            0,
            "all permits must be returned"
        );
    }

    #[tokio::test]
    async fn path_escape_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("ws");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(dir.path().join("secret.txt"), b"nope").unwrap();
        let engine = engine_for(&root, 4);
        let out = engine
            .execute(input(
                "e4",
                "hash.files",
                serde_json::json!({ "paths": ["../secret.txt"] }),
                5_000,
            ))
            .await;
        assert_eq!(out.status, Status::Failed);
        assert_eq!(out.error.unwrap().code, ErrorCode::InvalidPath);
    }

    #[tokio::test]
    async fn unsupported_capability_is_refused_without_running() {
        let dir = tempfile::tempdir().unwrap();
        let engine = engine_for(dir.path(), 4);
        // `process.exec` became a REAL capability in Slice 13, so this asserts
        // against an id that is genuinely unregistered in every build.
        let out = engine
            .execute(input("e5", "git.commit", serde_json::json!({}), 5_000))
            .await;
        assert_eq!(out.status, Status::Failed);
        assert_eq!(out.error.unwrap().code, ErrorCode::UnsupportedCapability);
    }

    /* --- process.exec through the full engine (Slice 13) --------------- */

    /// A real process, run through the real engine, with a real durable
    /// record — and then a duplicate, which must REPLAY rather than spawn a
    /// second process. The marker file is the authority: it counts real
    /// effects, not responses.
    #[tokio::test]
    async fn a_duplicate_process_exec_replays_and_spawns_no_second_process() {
        let dir = tempfile::tempdir().unwrap();
        let engine = engine_for(dir.path(), 4);
        let payload = serde_json::json!({
            "program": "fixture",
            "args": ["write-marker", "effect.txt"]
        });
        let first = engine
            .execute(input("p-dup", "process.exec", payload.clone(), 30_000))
            .await;
        assert_eq!(first.status, Status::Succeeded);
        assert_eq!(first.disposition, Disposition::New);

        for _ in 0..5 {
            let again = engine
                .execute(input("p-dup", "process.exec", payload.clone(), 30_000))
                .await;
            assert_eq!(again.disposition, Disposition::Replayed);
        }
        // The REAL file is the proof: one line means one process ran.
        let body = std::fs::read_to_string(dir.path().join("effect.txt")).unwrap();
        assert_eq!(
            body.lines().count(),
            1,
            "five duplicates must not have spawned a second process"
        );
    }

    /// The safety invariant this slice makes real (§57). An orphaned STARTED
    /// record for `process.exec` must NEVER be re-run — its class forbids it,
    /// and the answer is an explicit EXECUTION_OUTCOME_UNKNOWN.
    #[tokio::test]
    async fn an_orphaned_process_exec_record_is_never_re_run() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("exec.sqlite3");
        let payload = serde_json::json!({
            "program": "fixture",
            "args": ["write-marker", "orphan.txt"]
        });

        // Model the crash exactly: a previous process claimed the id, the
        // effect happened, and the terminal record was never committed.
        {
            let dead = SqliteExecutionStore::open(&db, "dead-instance").unwrap();
            let registry = crate::capabilities::registry::build(Some(Arc::new(
                crate::process::test_support::fixture_policy(),
            )))
            .unwrap();
            let descriptor = registry.descriptor("process.exec").unwrap();
            assert_eq!(
                descriptor.execution_class,
                crate::capabilities::IdempotencyClass::NonIdempotent
            );
            let fp = request_fingerprint(
                PROTOCOL_VERSION,
                "process.exec",
                descriptor.version,
                "ws",
                &payload,
            );
            dead.claim(
                "p-orphan",
                "process.exec",
                &fp,
                PROTOCOL_VERSION,
                descriptor.execution_class,
            )
            .unwrap();
        }
        // The effect the dead process had, written by hand because the dead
        // process is gone — one line, exactly as one real run would leave.
        std::fs::write(dir.path().join("orphan.txt"), "12345\n").unwrap();

        let engine = engine_on(dir.path(), &db, "live-instance", 4);
        let out = engine
            .execute(input("p-orphan", "process.exec", payload, 30_000))
            .await;
        assert_eq!(out.disposition, Disposition::UnknownOutcome);
        assert_eq!(
            out.error.unwrap().code,
            ErrorCode::ExecutionOutcomeUnknown,
            "a NON_IDEMPOTENT orphan must never be re-run automatically"
        );
        // The effect happened EXACTLY ONCE: no second process was spawned.
        let body = std::fs::read_to_string(dir.path().join("orphan.txt")).unwrap();
        assert_eq!(body.lines().count(), 1);
    }

    /// Same executionId, different program: refused outright, and no process
    /// runs (§58).
    #[tokio::test]
    async fn an_execution_id_conflict_refuses_without_running_a_process() {
        let dir = tempfile::tempdir().unwrap();
        let engine = engine_for(dir.path(), 4);
        let first = engine
            .execute(input(
                "p-conflict",
                "process.exec",
                serde_json::json!({ "program": "fixture", "args": ["exit-code", "0"] }),
                30_000,
            ))
            .await;
        assert_eq!(first.status, Status::Succeeded);

        let clash = engine
            .execute(input(
                "p-conflict",
                "process.exec",
                serde_json::json!({
                    "program": "fixture",
                    "args": ["write-marker", "must-not-exist.txt"]
                }),
                30_000,
            ))
            .await;
        assert_eq!(clash.disposition, Disposition::Refused);
        assert_eq!(clash.error.unwrap().code, ErrorCode::ExecutionIdConflict);
        assert!(
            !dir.path().join("must-not-exist.txt").exists(),
            "a conflicting request must never execute"
        );
    }

    /// The engine's own deadline still bounds a process even when the spec
    /// asks for longer — the effective timeout is the MINIMUM of the two
    /// (§24), and the engine remains the single timeout authority.
    #[tokio::test]
    async fn the_engine_deadline_bounds_a_process_that_asked_for_longer() {
        let dir = tempfile::tempdir().unwrap();
        let engine = engine_for(dir.path(), 4);
        let started = Instant::now();
        let out = engine
            .execute(input(
                "p-deadline",
                "process.exec",
                serde_json::json!({
                    "program": "fixture",
                    "args": ["sleep", "60000"],
                    "timeoutMs": 50_000
                }),
                1_500,
            ))
            .await;
        assert_eq!(out.status, Status::TimedOut);
        assert!(
            started.elapsed() < Duration::from_secs(20),
            "the engine's 1.5s deadline must win over the spec's 50s"
        );
    }

    /// A nonzero exit is a terminal FAILURE, and it replays as that failure
    /// rather than re-running the command (§82).
    #[tokio::test]
    async fn a_nonzero_exit_is_terminal_and_replays_as_a_failure() {
        let dir = tempfile::tempdir().unwrap();
        let engine = engine_for(dir.path(), 4);
        let payload = serde_json::json!({ "program": "fixture", "args": ["exit-code", "7"] });
        let first = engine
            .execute(input("p-fail", "process.exec", payload.clone(), 30_000))
            .await;
        assert_eq!(first.status, Status::Failed);
        assert!(first
            .error
            .as_ref()
            .unwrap()
            .message
            .contains("PROCESS_EXIT_NONZERO"));

        let second = engine
            .execute(input("p-fail", "process.exec", payload, 30_000))
            .await;
        assert_eq!(second.disposition, Disposition::Replayed);
        assert_eq!(second.status, Status::Failed);
    }

    /// Open terminals never keep a check waiting, and there are only so many.
    #[tokio::test]
    async fn terminals_have_places_of_their_own() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), "a").unwrap();
        let engine = engine_for(dir.path(), 1);
        let mut taken = Vec::new();
        for _ in 0..SESSIONS {
            taken.push(engine.sessions.clone().try_acquire_owned().unwrap());
        }
        let small = serde_json::json!({ "paths": ["a.txt"] });
        let small = engine.execute(input("s", "hash.files", small, 1_000)).await;
        assert_eq!(small.status, Status::Succeeded);
        let shell = serde_json::json!({ "program": "shell", "sandboxProfile": "TERMINAL", "terminal": {"cols": 80, "rows": 24} });
        let refused = engine
            .execute(input("t", "process.exec", shell.clone(), 1_000))
            .await;
        assert_eq!(refused.error.unwrap().code, ErrorCode::ResourceBusy);
        // Nothing was recorded, so the same request may come again.
        taken.clear();
        let again = engine
            .execute(input("t", "process.exec", shell, 1_000))
            .await;
        assert!(again.error.unwrap().message.contains("only in a worktree"));
    }

    /// Heavy work waits for room without using up its time limit, and can be
    /// called off. Small work is not held up by it.
    #[tokio::test]
    async fn heavy_work_waits_for_room_and_small_work_does_not() {
        use std::sync::atomic::{AtomicU64, Ordering};
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), "a").unwrap();
        let free = Arc::new(AtomicU64::new(0));
        let machine = free.clone();
        let admission = Admission::new(
            Box::new(move || crate::admission::Host {
                memory_total: 8 << 30,
                memory_available: machine.load(Ordering::SeqCst),
                sandbox_available: u64::MAX,
                memory_pressure: 0.0,
                cores: 4.0,
            }),
            HashMap::new(),
            Box::new(|_, _| ()),
        );
        let engine = Arc::new(engine_for(dir.path(), 1).with_admission(admission));
        let start = |id: &'static str| {
            let engine = engine.clone();
            let run = serde_json::json!({ "program": "fixture", "args": ["sleep", "10"] });
            tokio::spawn(async move { engine.execute(input(id, "process.exec", run, 1_000)).await })
        };
        let called_off = start("called-off");
        let waits = start("waits");
        tokio::time::sleep(Duration::from_millis(1_200)).await;
        let small = serde_json::json!({ "paths": ["a.txt"] });
        let small = engine
            .execute(input("small", "hash.files", small, 1_000))
            .await;
        assert_eq!(small.status, Status::Succeeded, "the only permit is free");
        assert_eq!(engine.resources().unwrap().waiting, 2);

        assert!(engine.cancel("called-off").await);
        let called_off = called_off.await.unwrap();
        assert_eq!(called_off.status, Status::Cancelled);
        assert_eq!(called_off.disposition, Disposition::Refused, "it never ran");

        free.store(4 << 30, Ordering::SeqCst);
        let done = waits.await.unwrap();
        assert_ne!(done.status, Status::TimedOut, "{:?}", done.error);
        assert!(done.queued_ms >= 1_000, "{}", done.queued_ms);
        // The same id again: what never ran may be asked for once more.
        let again = start("called-off").await.unwrap();
        assert_eq!(again.disposition, Disposition::New);
    }

    /// 50 distinct real processes through the engine at once, bounded by the
    /// EXISTING semaphore — this capability adds no second concurrency
    /// mechanism (§72).
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn fifty_distinct_process_executions_run_under_the_existing_bound() {
        let dir = tempfile::tempdir().unwrap();
        let engine = Arc::new(engine_for(dir.path(), 4));
        let mut handles = Vec::new();
        for i in 0..50 {
            let engine = Arc::clone(&engine);
            handles.push(tokio::spawn(async move {
                engine
                    .execute(input(
                        &format!("p-conc-{i}"),
                        "process.exec",
                        serde_json::json!({
                            "program": "fixture",
                            "args": ["echo-args", &format!("run-{i}")]
                        }),
                        30_000,
                    ))
                    .await
            }));
        }
        for (i, handle) in handles.into_iter().enumerate() {
            let out = handle.await.unwrap();
            assert_eq!(out.status, Status::Succeeded, "run {i}");
            assert_eq!(out.disposition, Disposition::New);
            assert_eq!(
                out.output.unwrap()["stdout"].as_str().unwrap().trim(),
                format!("run-{i}")
            );
        }
        assert_eq!(
            engine.active_executions(),
            0,
            "every permit must be returned"
        );
    }

    /// 50 duplicates of the SAME id: exactly one real process, the rest
    /// replayed or refused as in-flight — never a second effect (§73).
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn fifty_duplicates_of_one_id_produce_exactly_one_process() {
        let dir = tempfile::tempdir().unwrap();
        let engine = Arc::new(engine_for(dir.path(), 8));
        let payload = serde_json::json!({
            "program": "fixture",
            "args": ["write-marker", "once.txt", "300"]
        });
        let mut handles = Vec::new();
        for _ in 0..50 {
            let engine = Arc::clone(&engine);
            let payload = payload.clone();
            handles.push(tokio::spawn(async move {
                engine
                    .execute(input("p-once", "process.exec", payload, 30_000))
                    .await
            }));
        }
        let mut new = 0;
        for handle in handles {
            let out = handle.await.unwrap();
            match out.disposition {
                Disposition::New => new += 1,
                Disposition::Replayed | Disposition::InProgress => {}
                other => panic!("unexpected disposition {other:?}"),
            }
        }
        assert_eq!(new, 1, "exactly one caller may own the execution");
        // The REAL file is the authority.
        let body = std::fs::read_to_string(dir.path().join("once.txt")).unwrap();
        assert_eq!(body.lines().count(), 1, "exactly one real process ran");
    }

    /* --- idempotency (Phase D Slice 10) ------------------------------- */

    /// An engine over a real file-backed store, so a second engine can be
    /// opened over the same file to model a restarted process.
    fn engine_on(
        root: &std::path::Path,
        db: &std::path::Path,
        instance: &str,
        capacity: usize,
    ) -> Engine {
        let mut registry = WorkspaceRegistry::new();
        registry.register("ws", root).unwrap();
        Engine::new(
            registry,
            capacity,
            Arc::new(SqliteExecutionStore::open(db, instance).unwrap()),
            instance,
        )
    }

    fn counter_input(id: &str, path: &str, hold_ms: u64) -> ExecuteInput {
        input(
            id,
            "test.effect-counter",
            serde_json::json!({ "counterPath": path, "holdMs": hold_ms }),
            30_000,
        )
    }

    fn counter_value(root: &std::path::Path, name: &str) -> u64 {
        std::fs::read_to_string(root.join(name))
            .map(|s| s.trim().parse().unwrap_or(0))
            .unwrap_or(0)
    }

    #[tokio::test]
    async fn first_execution_is_new_and_a_duplicate_replays_without_dispatching() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), b"hello world\n").unwrap();
        let engine = engine_for(dir.path(), 4);
        let req = || {
            input(
                "dup",
                "hash.files",
                serde_json::json!({ "paths": ["a.txt"] }),
                5_000,
            )
        };

        let first = engine.execute(req()).await;
        assert_eq!(first.disposition, Disposition::New);
        assert_eq!(first.status, Status::Succeeded);
        let digest = first.output.clone().unwrap()["aggregateSha256"]
            .as_str()
            .unwrap()
            .to_string();

        let second = engine.execute(req()).await;
        assert_eq!(second.disposition, Disposition::Replayed);
        assert_eq!(second.status, Status::Succeeded);
        assert_eq!(
            second.output.unwrap()["aggregateSha256"].as_str().unwrap(),
            digest,
            "a replay must return the ORIGINAL result byte for byte"
        );
    }

    #[tokio::test]
    async fn a_duplicate_of_an_effectful_execution_produces_no_second_effect() {
        let dir = tempfile::tempdir().unwrap();
        let engine = engine_for(dir.path(), 4);

        let first = engine.execute(counter_input("fx", "c.txt", 0)).await;
        assert_eq!(first.disposition, Disposition::New);
        assert_eq!(first.output.unwrap()["counter"], 1);

        for _ in 0..5 {
            let again = engine.execute(counter_input("fx", "c.txt", 0)).await;
            assert_eq!(again.disposition, Disposition::Replayed);
            assert_eq!(again.output.unwrap()["counter"], 1);
        }

        // The real file is the authority, not the responses.
        assert_eq!(
            counter_value(dir.path(), "c.txt"),
            1,
            "five duplicates must not have incremented the counter"
        );
    }

    #[tokio::test]
    async fn same_id_with_a_different_payload_is_a_conflict_and_never_dispatches() {
        let dir = tempfile::tempdir().unwrap();
        let engine = engine_for(dir.path(), 4);

        engine.execute(counter_input("conflict", "c.txt", 0)).await;
        assert_eq!(counter_value(dir.path(), "c.txt"), 1);

        let clash = engine
            .execute(counter_input("conflict", "other.txt", 0))
            .await;
        assert_eq!(clash.disposition, Disposition::Refused);
        assert_eq!(clash.error.unwrap().code, ErrorCode::ExecutionIdConflict);
        assert!(
            clash.output.is_none(),
            "a conflict must never hand back the old result"
        );
        assert_eq!(
            counter_value(dir.path(), "other.txt"),
            0,
            "the conflicting request must not have run"
        );
        assert_eq!(counter_value(dir.path(), "c.txt"), 1);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 8)]
    async fn fifty_concurrent_duplicates_produce_exactly_one_effect() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("exec.sqlite3");
        let root = dir.path().join("ws");
        std::fs::create_dir_all(&root).unwrap();
        let engine = Arc::new(engine_on(&root, &db, "inst", 8));

        let mut handles = Vec::new();
        for _ in 0..50 {
            let e = Arc::clone(&engine);
            // A real hold, so the requests genuinely overlap rather than
            // finishing one after another faster than they are spawned.
            handles.push(tokio::spawn(async move {
                e.execute(counter_input("race", "c.txt", 120)).await
            }));
        }

        let mut new = 0;
        let mut other = 0;
        for handle in handles {
            match handle.await.unwrap().disposition {
                Disposition::New => new += 1,
                Disposition::Replayed | Disposition::InProgress => other += 1,
                d => panic!("unexpected disposition {d:?}"),
            }
        }

        assert_eq!(new, 1, "exactly one of 50 duplicates may dispatch");
        assert_eq!(other, 49);
        assert_eq!(
            counter_value(&root, "c.txt"),
            1,
            "the real counter file must show exactly one effect"
        );
    }

    #[tokio::test]
    async fn a_terminal_failure_replays_as_that_failure_and_is_not_rerun() {
        let dir = tempfile::tempdir().unwrap();
        let engine = engine_for(dir.path(), 4);
        let req = || {
            input(
                "failing",
                "hash.files",
                serde_json::json!({ "paths": ["does-not-exist.txt"] }),
                5_000,
            )
        };

        let first = engine.execute(req()).await;
        assert_eq!(first.disposition, Disposition::New);
        assert_eq!(first.status, Status::Failed);
        assert_eq!(first.error.unwrap().code, ErrorCode::InvalidPath);

        let second = engine.execute(req()).await;
        assert_eq!(second.disposition, Disposition::Replayed);
        assert_eq!(second.status, Status::Failed);
        assert_eq!(
            second.error.unwrap().code,
            ErrorCode::InvalidPath,
            "a known terminal failure replays; it is not retried under the same id"
        );
    }

    #[tokio::test]
    async fn a_cancelled_execution_replays_as_cancelled() {
        let dir = tempfile::tempdir().unwrap();
        let engine = Arc::new(engine_for(dir.path(), 4));
        let runner = Arc::clone(&engine);
        let handle = tokio::spawn(async move {
            runner
                .execute(input(
                    "cx",
                    "test.delay",
                    serde_json::json!({ "delayMs": 10_000 }),
                    30_000,
                ))
                .await
        });
        tokio::time::sleep(Duration::from_millis(60)).await;
        assert!(engine.cancel("cx").await);
        let first = handle.await.unwrap();
        assert_eq!(first.status, Status::Cancelled);
        assert_eq!(first.disposition, Disposition::New);

        let second = engine
            .execute(input(
                "cx",
                "test.delay",
                serde_json::json!({ "delayMs": 10_000 }),
                30_000,
            ))
            .await;
        assert_eq!(second.disposition, Disposition::Replayed);
        assert_eq!(
            second.status,
            Status::Cancelled,
            "a cancelled execution must not silently restart on a duplicate"
        );
    }

    #[tokio::test]
    async fn a_timed_out_execution_replays_as_timed_out() {
        let dir = tempfile::tempdir().unwrap();
        let engine = engine_for(dir.path(), 4);
        let req = || {
            input(
                "tx",
                "test.delay",
                serde_json::json!({ "delayMs": 5_000 }),
                60,
            )
        };

        let first = engine.execute(req()).await;
        assert_eq!(first.status, Status::TimedOut);
        assert_eq!(first.disposition, Disposition::New);

        let second = engine.execute(req()).await;
        assert_eq!(second.disposition, Disposition::Replayed);
        assert_eq!(second.status, Status::TimedOut);
    }

    #[tokio::test]
    async fn a_terminal_result_survives_a_new_engine_over_the_same_store() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("ws");
        std::fs::create_dir_all(&root).unwrap();
        let db = dir.path().join("exec.sqlite3");

        {
            let first = engine_on(&root, &db, "inst-a", 4);
            let out = first.execute(counter_input("restart", "c.txt", 0)).await;
            assert_eq!(out.disposition, Disposition::New);
        }
        assert_eq!(counter_value(&root, "c.txt"), 1);

        // A different engine, a different instance id — a restarted process.
        let second = engine_on(&root, &db, "inst-b", 4);
        let out = second.execute(counter_input("restart", "c.txt", 0)).await;
        assert_eq!(out.disposition, Disposition::Replayed);
        assert_eq!(out.output.unwrap()["counter"], 1);
        assert_eq!(
            counter_value(&root, "c.txt"),
            1,
            "restart must not re-run the effect"
        );
    }

    /// The single most important property in this slice: a NON_IDEMPOTENT
    /// execution whose outcome was never recorded is NEVER re-run.
    #[tokio::test]
    async fn an_orphaned_non_idempotent_record_yields_unknown_outcome() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("ws");
        std::fs::create_dir_all(&root).unwrap();
        let db = dir.path().join("exec.sqlite3");

        // Model the crash exactly: the previous process claimed the id and the
        // effect happened, but the terminal record was never committed. This
        // is written directly through the store, which is precisely the state
        // a `kill -9` between claim and commit leaves behind.
        {
            let dead = SqliteExecutionStore::open(&db, "dead-instance").unwrap();
            // The class comes from the registry descriptor — the same single
            // source the engine itself reads, never a second hardcoded copy.
            let descriptor = crate::capabilities::registry::build(None)
                .unwrap()
                .descriptor("test.effect-counter")
                .unwrap();
            let class = descriptor.execution_class;
            let fp = request_fingerprint(
                PROTOCOL_VERSION,
                "test.effect-counter",
                descriptor.version,
                "ws",
                &serde_json::json!({ "counterPath": "c.txt", "holdMs": 0 }),
            );
            dead.claim(
                "orphan",
                "test.effect-counter",
                &fp,
                PROTOCOL_VERSION,
                class,
            )
            .unwrap();
        }
        std::fs::write(root.join("c.txt"), "1").unwrap();

        let engine = engine_on(&root, &db, "live-instance", 4);
        let out = engine.execute(counter_input("orphan", "c.txt", 0)).await;

        assert_eq!(out.disposition, Disposition::UnknownOutcome);
        assert_eq!(
            out.error.unwrap().code,
            ErrorCode::ExecutionOutcomeUnknown,
            "an unknown-outcome effect must be reported, never retried"
        );
        assert_eq!(
            counter_value(&root, "c.txt"),
            1,
            "the effect must NOT have happened a second time"
        );
    }

    /// The mirror case: a PURE capability's orphaned record IS safe to re-run,
    /// and the policy says so via capability metadata rather than by accident.
    #[tokio::test]
    async fn an_orphaned_pure_record_is_safely_re_executed() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("ws");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("a.txt"), b"hello world\n").unwrap();
        let db = dir.path().join("exec.sqlite3");

        let payload = serde_json::json!({ "paths": ["a.txt"] });
        {
            let dead = SqliteExecutionStore::open(&db, "dead-instance").unwrap();
            let fp = request_fingerprint(PROTOCOL_VERSION, "hash.files", 1, "ws", &payload);
            dead.claim(
                "pure-orphan",
                "hash.files",
                &fp,
                PROTOCOL_VERSION,
                crate::capabilities::IdempotencyClass::Pure,
            )
            .unwrap();
        }

        let engine = engine_on(&root, &db, "live-instance", 4);
        let out = engine
            .execute(input("pure-orphan", "hash.files", payload, 5_000))
            .await;
        assert_eq!(out.disposition, Disposition::New);
        assert_eq!(out.status, Status::Succeeded);
        assert_eq!(
            out.output.unwrap()["entries"][0]["sha256"],
            "a948904f2f0f479b8f8197694b30184b0d2ed1c1cd2a1ec0fb85d299a192a447"
        );

        // And the re-run's terminal record is now committed, so the NEXT
        // duplicate replays rather than re-running forever.
        let again = engine
            .execute(input(
                "pure-orphan",
                "hash.files",
                serde_json::json!({ "paths": ["a.txt"] }),
                5_000,
            ))
            .await;
        assert_eq!(again.disposition, Disposition::Replayed);
    }

    #[tokio::test]
    async fn an_unreachable_store_fails_closed_without_dispatching() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("ws");
        std::fs::create_dir_all(&root).unwrap();

        // A genuinely unwritable store — the real degraded state a read-only
        // replica or a volume remounted `ro` after an I/O error produces. The
        // SQLite write is refused by SQLite itself; nothing is injected.
        let db = dir.path().join("exec.sqlite3");
        drop(SqliteExecutionStore::open(&db, "setup").unwrap()); // create the schema
        let mut registry = WorkspaceRegistry::new();
        registry.register("ws", &root).unwrap();
        let engine = Engine::new(
            registry,
            4,
            Arc::new(SqliteExecutionStore::open_read_only(&db, "inst").unwrap()),
            "inst",
        );

        assert!(
            !engine.store_ready(),
            "a store that cannot be written must not report ready"
        );

        let out = engine
            .execute(counter_input("store-down", "c.txt", 0))
            .await;

        assert_eq!(out.disposition, Disposition::Refused);
        let code = out.error.unwrap().code;
        assert!(
            code == ErrorCode::ExecutionStoreUnavailable
                || code == ErrorCode::ExecutionRecordCorrupt,
            "expected a typed store failure, got {code}"
        );
        assert_eq!(
            counter_value(&root, "c.txt"),
            0,
            "no capability may run while the store is unusable"
        );
    }

    #[tokio::test]
    async fn a_corrupt_record_is_refused_rather_than_re_executed() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("ws");
        std::fs::create_dir_all(&root).unwrap();
        let db = dir.path().join("exec.sqlite3");

        let engine = engine_on(&root, &db, "inst", 4);
        engine.execute(counter_input("corrupt", "c.txt", 0)).await;
        assert_eq!(counter_value(&root, "c.txt"), 1);

        // Corrupt the real row in the real database file.
        {
            let raw = rusqlite::Connection::open(&db).unwrap();
            raw.execute(
                "update execution_records set state = 'NOT_A_STATE' where execution_id = 'corrupt'",
                [],
            )
            .unwrap();
        }

        let out = engine.execute(counter_input("corrupt", "c.txt", 0)).await;
        assert_eq!(out.disposition, Disposition::Refused);
        assert_eq!(out.error.unwrap().code, ErrorCode::ExecutionRecordCorrupt);
        assert_eq!(
            counter_value(&root, "c.txt"),
            1,
            "a corrupt record must not cause a re-execution"
        );
    }

    #[tokio::test]
    async fn cancelling_a_completed_execution_is_a_deterministic_no_op() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), b"x").unwrap();
        let engine = engine_for(dir.path(), 4);
        engine
            .execute(input(
                "done",
                "hash.files",
                serde_json::json!({ "paths": ["a.txt"] }),
                5_000,
            ))
            .await;
        assert!(
            !engine.cancel("done").await,
            "a terminal execution is not cancellable"
        );
        assert!(!engine.cancel("never-existed").await);
    }

    #[tokio::test]
    async fn the_store_is_claimed_before_the_capability_runs() {
        // With capacity 1 and a long-held first execution, a SECOND, DIFFERENT
        // id would queue on the semaphore. A DUPLICATE id must be answered
        // immediately instead — proving the claim is consulted before the
        // permit, not after it (§48).
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("ws");
        std::fs::create_dir_all(&root).unwrap();
        let db = dir.path().join("exec.sqlite3");
        let engine = Arc::new(engine_on(&root, &db, "inst", 1));

        let runner = Arc::clone(&engine);
        let held =
            tokio::spawn(async move { runner.execute(counter_input("held", "c.txt", 600)).await });
        tokio::time::sleep(Duration::from_millis(100)).await;

        let started = Instant::now();
        let dup = engine.execute(counter_input("held", "c.txt", 600)).await;
        let elapsed = started.elapsed();

        assert_eq!(dup.disposition, Disposition::InProgress);
        assert!(
            elapsed < Duration::from_millis(300),
            "the duplicate answered in {elapsed:?}; it must not have waited on the semaphore"
        );
        assert_eq!(held.await.unwrap().disposition, Disposition::New);
        assert_eq!(counter_value(&root, "c.txt"), 1);
    }
}
