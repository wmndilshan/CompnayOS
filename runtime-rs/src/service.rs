//! gRPC service layer — protocol translation only.
//!
//! Every RPC asserts the protocol version first (§15/§62): an incompatible
//! client is refused with `PROTOCOL_VERSION_MISMATCH` and NO execution runs.
//! Beyond that this layer decodes JSON payloads, delegates to the Engine, and
//! encodes the outcome. It contains no capability logic and no policy.

use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};

use tokio::sync::mpsc;
use tonic::{Request, Response, Status as TonicStatus};

use crate::errors::ErrorCode;
use crate::execution::{
    Disposition, Engine, ExecuteInput, Status, PROTOCOL_VERSION, RUNTIME_VERSION,
};
use crate::process::output::{Input, Position, Source};

/// A watch creates an entry before the id is known to be real.
const MAX_WATCHED_ID: usize = 512;
/// One paste. A longer one is sent in parts.
const MAX_INPUT: usize = 64 * 1024;

pub mod pb {
    tonic::include_proto!("companyos.execution.v1");
}

use pb::execution_runtime_server::ExecutionRuntime;
use pb::{
    CancelRequest, CancelResponse, ExecuteRequest, ExecuteResponse,
    ExecutionDisposition as PbDisposition, ExecutionError as PbError,
    ExecutionMetrics as PbMetrics, ExecutionStatus as PbStatus, HealthRequest, HealthResponse,
    InputRequest, InputResponse, OutputChunk, OutputSource, Resources, WatchRequest,
};

fn to_pb_disposition(disposition: Disposition) -> PbDisposition {
    match disposition {
        Disposition::New => PbDisposition::New,
        Disposition::Replayed => PbDisposition::Replayed,
        Disposition::InProgress => PbDisposition::InProgress,
        Disposition::UnknownOutcome => PbDisposition::UnknownOutcome,
        Disposition::Refused => PbDisposition::Refused,
    }
}

pub struct ExecutionRuntimeService {
    engine: Arc<Engine>,
}

impl ExecutionRuntimeService {
    pub fn new(engine: Arc<Engine>) -> Self {
        Self { engine }
    }
}

/// A version of 0 means "unset" on the wire; treat it as a mismatch rather
/// than as an implicit v1, so an old or malformed client is never silently
/// accepted.
fn check_protocol(version: u32) -> Option<String> {
    if version == PROTOCOL_VERSION {
        None
    } else {
        Some(format!(
            "protocol version mismatch: server speaks v{PROTOCOL_VERSION}, client sent v{version}"
        ))
    }
}

fn mismatch_response(execution_id: String, message: String) -> ExecuteResponse {
    ExecuteResponse {
        execution_id,
        status: PbStatus::Failed as i32,
        output_json: String::new(),
        error: Some(PbError {
            code: ErrorCode::ProtocolVersionMismatch.as_str().to_string(),
            message,
        }),
        metrics: None,
        disposition: PbDisposition::Refused as i32,
    }
}

/// Chunks on their way to one watcher. Its end is what tells `watch` to stop.
pub struct Watching(mpsc::Receiver<Result<OutputChunk, TonicStatus>>);

impl tonic::codegen::tokio_stream::Stream for Watching {
    type Item = Result<OutputChunk, TonicStatus>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        self.0.poll_recv(cx)
    }
}

#[tonic::async_trait]
impl ExecutionRuntime for ExecutionRuntimeService {
    async fn execute(
        &self,
        request: Request<ExecuteRequest>,
    ) -> Result<Response<ExecuteResponse>, TonicStatus> {
        let req = request.into_inner();

        if let Some(message) = check_protocol(req.protocol_version) {
            tracing::warn!(execution_id = %req.execution_id, "refused: {message}");
            // A typed refusal, not a transport error — the control plane maps
            // PROTOCOL_VERSION_MISMATCH to a non-retryable INVALID_INPUT.
            return Ok(Response::new(mismatch_response(req.execution_id, message)));
        }

        let payload: serde_json::Value = if req.payload_json.trim().is_empty() {
            serde_json::json!({})
        } else {
            match serde_json::from_str(&req.payload_json) {
                Ok(value) => value,
                Err(err) => {
                    return Ok(Response::new(ExecuteResponse {
                        execution_id: req.execution_id,
                        status: PbStatus::Failed as i32,
                        output_json: String::new(),
                        error: Some(PbError {
                            code: ErrorCode::InvalidInput.as_str().to_string(),
                            message: format!("payload_json is not valid JSON: {err}"),
                        }),
                        metrics: None,
                        disposition: PbDisposition::Refused as i32,
                    }));
                }
            }
        };

        tracing::info!(execution_id = %req.execution_id, kind = %req.kind, "execution requested");

        // The execution runs on its OWN task, detached from this RPC future.
        //
        // This is load-bearing, not a stylistic choice. tonic drops the
        // handler future when a client disconnects or cancels; if the
        // execution lived inside that future, a dropped connection would
        // abandon an already-CLAIMED execution mid-flight and leave its record
        // permanently STARTED under the LIVE instance id — a row that is
        // neither replayable nor recognizable as a crash orphan, so every
        // later retry of that id would be refused forever.
        //
        // Detaching means the semantics match the durable record: once a
        // request is accepted, it runs to a terminal record regardless of
        // whether anyone is still listening. That is exactly what makes the
        // lost-response retry path (§33) work — the caller re-sends the same
        // executionId and replays the result the abandoned call produced.
        // Cancelling an execution is a deliberate `Cancel` RPC, never an
        // accident of the transport.
        let asks = req.metadata.unwrap_or_default();
        let claimant = crate::admission::Claimant {
            priority: asks.priority,
            owner: asks.owner,
        };
        let engine = Arc::clone(&self.engine);
        let execution = tokio::spawn(async move {
            engine
                .execute(ExecuteInput {
                    execution_id: req.execution_id,
                    kind: req.kind,
                    workspace_id: req.workspace_id,
                    payload,
                    timeout_ms: req.timeout_ms,
                    claimant,
                })
                .await
        });

        let outcome = match execution.await {
            Ok(outcome) => outcome,
            // The task itself panicked. The record stays STARTED, which is the
            // truthful answer: this runtime genuinely does not know whether
            // the effect happened, and the unknown-outcome policy will govern
            // any retry of the id.
            Err(err) => {
                tracing::error!("execution task failed: {err}");
                return Err(TonicStatus::internal("execution task failed"));
            }
        };

        let status = match outcome.status {
            Status::Succeeded => PbStatus::Succeeded,
            Status::Failed => PbStatus::Failed,
            Status::Cancelled => PbStatus::Cancelled,
            Status::TimedOut => PbStatus::TimedOut,
        };

        Ok(Response::new(ExecuteResponse {
            execution_id: outcome.execution_id,
            status: status as i32,
            output_json: outcome.output.map(|v| v.to_string()).unwrap_or_default(),
            error: outcome.error.map(|e| PbError {
                code: e.code.as_str().to_string(),
                message: e.message,
            }),
            metrics: Some(PbMetrics {
                duration_ms: outcome.duration_ms,
                queued_ms: outcome.queued_ms,
            }),
            disposition: to_pb_disposition(outcome.disposition) as i32,
        }))
    }

    async fn cancel(
        &self,
        request: Request<CancelRequest>,
    ) -> Result<Response<CancelResponse>, TonicStatus> {
        let req = request.into_inner();
        if let Some(message) = check_protocol(req.protocol_version) {
            return Err(TonicStatus::failed_precondition(message));
        }
        let cancelled = self.engine.cancel(&req.execution_id).await;
        tracing::info!(execution_id = %req.execution_id, cancelled, "cancel requested");
        Ok(Response::new(CancelResponse { cancelled }))
    }

    type WatchStream = Watching;

    async fn watch(
        &self,
        request: Request<WatchRequest>,
    ) -> Result<Response<Watching>, TonicStatus> {
        let req = request.into_inner();
        if let Some(message) = check_protocol(req.protocol_version) {
            return Err(TonicStatus::failed_precondition(message));
        }
        if req.execution_id.is_empty() || req.execution_id.len() > MAX_WATCHED_ID {
            return Err(TonicStatus::invalid_argument(
                "execution_id is missing or too long",
            ));
        }
        let engine = Arc::clone(&self.engine);
        let feed = engine.outputs.feed(&req.execution_id);
        let (send, receive) = mpsc::channel(16);
        tokio::spawn(async move {
            let mut at = Position::default();
            loop {
                let chunk = tokio::select! {
                    chunk = feed.next(&mut at) => chunk,
                    () = send.closed() => None,
                };
                let Some(chunk) = chunk else { break };
                let source = match chunk.source {
                    Source::Stdout => OutputSource::Stdout,
                    Source::Stderr => OutputSource::Stderr,
                };
                let chunk = OutputChunk {
                    source: source as i32,
                    data: chunk.data,
                    dropped_bytes: chunk.dropped,
                };
                if send.send(Ok(chunk)).await.is_err() {
                    break;
                }
            }
            engine.outputs.leave(&req.execution_id, feed);
        });
        Ok(Response::new(Watching(receive)))
    }

    async fn input(
        &self,
        request: Request<InputRequest>,
    ) -> Result<Response<InputResponse>, TonicStatus> {
        let req = request.into_inner();
        if let Some(message) = check_protocol(req.protocol_version) {
            return Err(TonicStatus::failed_precondition(message));
        }
        if req.data.len() > MAX_INPUT {
            return Err(TonicStatus::invalid_argument("too much input at once"));
        }
        let send = |input| self.engine.outputs.send(&req.execution_id, input);
        let sized = match (u16::try_from(req.cols), u16::try_from(req.rows)) {
            (Ok(cols @ 1..), Ok(rows @ 1..)) => {
                send(Input::Size(crate::process::terminal::Size { cols, rows }))
            }
            _ => true,
        };
        let accepted = sized && (req.data.is_empty() || send(Input::Data(req.data)));
        Ok(Response::new(InputResponse { accepted }))
    }

    async fn health(
        &self,
        request: Request<HealthRequest>,
    ) -> Result<Response<HealthResponse>, TonicStatus> {
        let req = request.into_inner();
        // Health tolerates an unset version so a client can discover the
        // server's protocol version before committing to a request. A version
        // that is set and wrong is still refused.
        if req.protocol_version != 0 {
            if let Some(message) = check_protocol(req.protocol_version) {
                return Err(TonicStatus::failed_precondition(message));
            }
        }
        // A real probe of the store, not a constant (§45). A runtime that
        // cannot deduplicate cannot safely accept work, so `ready` follows it.
        let store_ready = self.engine.store_ready();
        Ok(Response::new(HealthResponse {
            ready: store_ready,
            execution_store_ready: store_ready,
            // Measured, not invented: derived from live semaphore permits.
            // No fabricated CPU/memory gauges here (§31).
            active_executions: self.engine.active_executions() as u32,
            capacity: self.engine.capacity() as u32,
            version: RUNTIME_VERSION.to_string(),
            protocol_version: PROTOCOL_VERSION,
            capabilities: self.engine.capabilities(),
            resources: self.engine.resources().map(|now| Resources {
                memory_total: now.host.memory_total,
                memory_available: now.host.memory_available,
                memory_pressure: now.host.memory_pressure,
                cores: now.host.cores,
                memory_reserved: now.reserved_memory,
                cores_reserved: now.reserved_cores,
                running: now.running as u32,
                waiting: now.waiting as u32,
            }),
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matching_version_passes() {
        assert!(check_protocol(PROTOCOL_VERSION).is_none());
    }

    #[test]
    fn unset_and_future_versions_are_refused() {
        assert!(check_protocol(0).is_some());
        assert!(check_protocol(99).is_some());
    }

    #[tokio::test]
    async fn execute_refuses_a_mismatched_version_without_running_anything() {
        let dir = tempfile::tempdir().unwrap();
        let mut registry = crate::workspace::WorkspaceRegistry::new();
        registry.register("ws", dir.path()).unwrap();
        let service = ExecutionRuntimeService::new(Arc::new(Engine::new(
            registry,
            4,
            Arc::new(crate::store::SqliteExecutionStore::open_in_memory("svc-test").unwrap()),
            "svc-test",
        )));

        let response = service
            .execute(Request::new(ExecuteRequest {
                protocol_version: 99,
                execution_id: "v-mismatch".into(),
                kind: "hash.files".into(),
                workspace_id: "ws".into(),
                payload_json: "{\"paths\":[\"a.txt\"]}".into(),
                timeout_ms: 5_000,
                metadata: None,
            }))
            .await
            .unwrap()
            .into_inner();

        assert_eq!(response.status, PbStatus::Failed as i32);
        assert_eq!(response.error.unwrap().code, "PROTOCOL_VERSION_MISMATCH");
        assert!(response.output_json.is_empty(), "no execution may have run");
    }

    #[tokio::test]
    async fn health_reports_measured_state() {
        let dir = tempfile::tempdir().unwrap();
        let mut registry = crate::workspace::WorkspaceRegistry::new();
        registry.register("ws", dir.path()).unwrap();
        let service = ExecutionRuntimeService::new(Arc::new(Engine::new(
            registry,
            6,
            Arc::new(crate::store::SqliteExecutionStore::open_in_memory("svc-test").unwrap()),
            "svc-test",
        )));
        let health = service
            .health(Request::new(HealthRequest {
                protocol_version: 0,
            }))
            .await
            .unwrap()
            .into_inner();
        assert!(health.ready);
        assert_eq!(health.capacity, 6);
        assert_eq!(health.active_executions, 0);
        assert_eq!(health.protocol_version, PROTOCOL_VERSION);
        assert!(health.capabilities.iter().any(|c| c == "hash.files"));
    }
}
