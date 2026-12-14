//! Test seams — REAL mechanisms that make execution guarantees provable.
//!
//! Neither of these is a fake flag pretending something happened. `test.delay`
//! genuinely sleeps and is genuinely interruptible; `test.effect-counter`
//! genuinely mutates a file on disk under an OS-level lock. That is the whole
//! point: a seam that only *reported* being cancelled, or only *claimed* to
//! have had an effect, would prove nothing about the machinery it exists to
//! test.
//!
//! They are compiled into the release binary because the guarantees they prove
//! (cancellation across a real gRPC wire, duplicate suppression against a real
//! external effect) are only meaningful against the real shipped binary — see
//! the `capabilities` module docs. Their unreachability from production is
//! structural: `EXECUTION_KINDS` in TypeScript does not name
//! `test.effect-counter`, so no typed `ExecutionRequest` can carry it, and
//! nothing in a tool, skill, workflow or job handler can reach it. They run
//! under exactly the same containment, timeout, cancellation and
//! durable-record rules as any production capability.

use serde::Deserialize;

use super::types::{
    Capability, CapabilityContext, CapabilityDescriptor, CapabilityError, CapabilityResult,
    IdempotencyClass,
};

/* --- test.delay --------------------------------------------------------- */

pub struct TestDelay;

#[derive(Debug, Deserialize)]
struct DelayInput {
    #[serde(rename = "delayMs")]
    delay_ms: u64,
}

#[tonic::async_trait]
impl Capability for TestDelay {
    fn descriptor(&self) -> CapabilityDescriptor {
        CapabilityDescriptor {
            id: "test.delay",
            version: 1,
            execution_class: IdempotencyClass::Pure,
            description: "TEST SEAM: a genuinely cancellable sleep",
            test_seam: true,
        }
    }

    async fn execute(&self, ctx: &CapabilityContext, input: serde_json::Value) -> CapabilityResult {
        let parsed: DelayInput = serde_json::from_value(input).map_err(|e| {
            CapabilityError::invalid_input(format!("invalid test.delay payload: {e}"))
        })?;

        tokio::select! {
            _ = tokio::time::sleep(std::time::Duration::from_millis(parsed.delay_ms)) => {
                Ok(serde_json::json!({ "delayedMs": parsed.delay_ms }))
            }
            _ = ctx.cancel.cancelled() => Err(CapabilityError::cancelled()),
        }
    }
}

/* --- test.effect-counter ------------------------------------------------ */

pub struct TestEffectCounter;

#[derive(Debug, Deserialize)]
struct EffectCounterInput {
    /// Workspace-relative path of the counter file. Subject to the exact same
    /// containment rules as every other path in this runtime.
    #[serde(rename = "counterPath")]
    counter_path: String,
    /// Optional real delay held BEFORE the increment, so a test can kill the
    /// process mid-execution deterministically instead of racing it.
    #[serde(rename = "holdMs", default)]
    hold_ms: u64,
}

#[tonic::async_trait]
impl Capability for TestEffectCounter {
    fn descriptor(&self) -> CapabilityDescriptor {
        CapabilityDescriptor {
            id: "test.effect-counter",
            version: 1,
            // A real, observable, external side effect with no provider-side
            // idempotency contract. If this ever flips to PURE the
            // unknown-outcome protection silently disappears for the one
            // capability that proves it works.
            execution_class: IdempotencyClass::NonIdempotent,
            description: "TEST SEAM: a real on-disk counter with a real side effect",
            test_seam: true,
        }
    }

    async fn execute(&self, ctx: &CapabilityContext, input: serde_json::Value) -> CapabilityResult {
        let parsed: EffectCounterInput = serde_json::from_value(input).map_err(|e| {
            CapabilityError::invalid_input(format!("invalid test.effect-counter payload: {e}"))
        })?;

        // Resolve against the workspace root with the same containment rules as
        // hash.files — a test seam does not get a weaker path policy.
        let root = ctx.workspaces.resolve_root(&ctx.workspace_id)?;
        let target = crate::workspace::resolve_writable_path(&root, &parsed.counter_path)?;

        if parsed.hold_ms > 0 {
            tokio::select! {
                _ = tokio::time::sleep(std::time::Duration::from_millis(parsed.hold_ms)) => {}
                _ = ctx.cancel.cancelled() => return Err(CapabilityError::cancelled()),
            }
        }

        let value = tokio::task::spawn_blocking(move || increment_counter(&target))
            .await
            .map_err(|e| CapabilityError::internal(format!("counter task failed: {e}")))??;

        Ok(serde_json::json!({ "counter": value }))
    }
}

/// Increments the counter file, creating it at 1 if absent. Serialized across
/// processes by an exclusive `.lock` sibling created with `create_new`, retried
/// briefly — enough to make the concurrency assertions in the tests trustworthy
/// rather than probabilistic.
fn increment_counter(path: &std::path::Path) -> Result<u64, CapabilityError> {
    let lock_path = path.with_extension("lock");
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&lock_path)
        {
            Ok(_) => break,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                if std::time::Instant::now() > deadline {
                    return Err(CapabilityError::internal("counter lock timed out"));
                }
                std::thread::sleep(std::time::Duration::from_millis(2));
            }
            Err(e) => return Err(CapabilityError::internal(format!("counter lock: {e}"))),
        }
    }

    let result = (|| -> Result<u64, CapabilityError> {
        let current: u64 = match std::fs::read_to_string(path) {
            Ok(text) => text.trim().parse().unwrap_or(0),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => 0,
            Err(e) => return Err(CapabilityError::internal(format!("counter read: {e}"))),
        };
        let next = current + 1;
        std::fs::write(path, next.to_string())
            .map_err(|e| CapabilityError::internal(format!("counter write: {e}")))?;
        Ok(next)
    })();

    let _ = std::fs::remove_file(&lock_path);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capabilities::types::test_support::ctx_for;
    use crate::errors::ErrorCode;

    #[test]
    fn the_effect_seam_is_declared_non_idempotent_and_flagged_a_seam() {
        let d = TestEffectCounter.descriptor();
        assert_eq!(d.execution_class, IdempotencyClass::NonIdempotent);
        assert!(d.test_seam);
        assert!(!d.execution_class.safe_to_rerun_after_unknown_outcome());
        assert!(TestDelay.descriptor().test_seam);
    }

    #[tokio::test]
    async fn cancellation_actually_interrupts_the_delay() {
        let dir = tempfile::tempdir().unwrap();
        let (ctx, _guard) = ctx_for(dir.path());
        let token = ctx.cancel.clone();
        let started = std::time::Instant::now();
        let handle = tokio::spawn(async move {
            TestDelay
                .execute(&ctx, serde_json::json!({ "delayMs": 10_000 }))
                .await
        });
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        token.cancel();
        let err = handle.await.unwrap().unwrap_err();
        assert_eq!(err.code, ErrorCode::Cancelled);
        assert!(
            started.elapsed() < std::time::Duration::from_secs(5),
            "cancel must not wait out the sleep"
        );
    }

    #[tokio::test]
    async fn effect_counter_actually_increments_a_real_file() {
        let dir = tempfile::tempdir().unwrap();
        let (ctx, _guard) = ctx_for(dir.path());
        for expected in 1..=3u64 {
            let out = TestEffectCounter
                .execute(&ctx, serde_json::json!({ "counterPath": "counter.txt" }))
                .await
                .unwrap();
            assert_eq!(out["counter"], expected);
        }
        // Read the real file, not the response — the file is the effect.
        let raw = std::fs::read_to_string(dir.path().join("counter.txt")).unwrap();
        assert_eq!(raw.trim(), "3");
    }

    #[tokio::test]
    async fn effect_counter_refuses_a_path_outside_the_workspace() {
        let base = tempfile::tempdir().unwrap();
        let root = base.path().join("ws");
        std::fs::create_dir_all(&root).unwrap();
        let (ctx, _guard) = ctx_for(&root);
        let err = TestEffectCounter
            .execute(&ctx, serde_json::json!({ "counterPath": "../escape.txt" }))
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidPath);
        assert!(!base.path().join("escape.txt").exists());
    }
}
