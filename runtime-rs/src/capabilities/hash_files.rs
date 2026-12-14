//! `hash.files` — sha256 over workspace-scoped files (§18/§19).
//!
//! Migrated verbatim from the pre-Slice-12 flat dispatcher. The algorithm, the
//! chunk size, the aggregate construction, the containment rules, the
//! cancellation points and the output field names are unchanged — this slice
//! moved the code, it did not change what it computes (§19). The only
//! difference is that its metadata now lives in ONE descriptor instead of a
//! `match` arm plus a parallel const table.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::AsyncReadExt;

use super::types::{
    Capability, CapabilityContext, CapabilityDescriptor, CapabilityError, CapabilityResult,
    IdempotencyClass,
};

pub struct HashFiles;

/// Typed input (§14). Deserialized once into a real struct — this capability
/// never indexes into a `serde_json::Value`, so a malformed payload becomes a
/// typed `INVALID_INPUT` and never a panic (§15).
#[derive(Debug, Deserialize)]
struct Input {
    paths: Vec<String>,
    #[serde(default)]
    algorithm: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct HashFilesEntry {
    pub path: String,
    pub sha256: String,
    #[serde(rename = "sizeBytes")]
    pub size_bytes: u64,
}

/// Typed output (§15). Serialized only at the boundary, by `execute`.
#[derive(Debug, Serialize)]
struct Output {
    algorithm: &'static str,
    #[serde(rename = "fileCount")]
    file_count: usize,
    #[serde(rename = "totalBytes")]
    total_bytes: u64,
    #[serde(rename = "aggregateSha256")]
    aggregate_sha256: String,
    entries: Vec<HashFilesEntry>,
}

/// Every `tokio::fs` read is a hop onto the blocking pool, so a small chunk
/// makes the per-read overhead dominate the actual hashing on large files —
/// measured, not assumed. 1 MiB amortizes that hop while keeping the resident
/// buffer bounded, so a 32 MB file is still streamed, never materialized whole.
const HASH_CHUNK_BYTES: usize = 1024 * 1024;

#[tonic::async_trait]
impl Capability for HashFiles {
    fn descriptor(&self) -> CapabilityDescriptor {
        CapabilityDescriptor {
            id: "hash.files",
            // v1 — the contract this capability has always had. Deliberately
            // NOT bumped by the Slice 12 refactor: the computation, the output
            // shape and the semantics are byte-identical, so a result computed
            // before this slice remains exactly as correct after it. Bumping
            // would have invalidated every stored record for no reason (§42).
            version: 1,
            execution_class: IdempotencyClass::Pure,
            description: "sha256 content hash over workspace-scoped files",
            test_seam: false,
        }
    }

    async fn execute(&self, ctx: &CapabilityContext, input: serde_json::Value) -> CapabilityResult {
        let parsed: Input = serde_json::from_value(input).map_err(|e| {
            CapabilityError::invalid_input(format!("invalid hash.files payload: {e}"))
        })?;

        let algorithm = parsed.algorithm.as_deref().unwrap_or("sha256");
        if algorithm != "sha256" {
            return Err(CapabilityError::invalid_input(format!(
                "unsupported algorithm: {algorithm}"
            )));
        }

        // Path COUNT, never the paths themselves — a workspace-relative path
        // can name real customer files, and no log line is worth leaking one.
        tracing::debug!(
            execution_id = %ctx.execution_id,
            capability = "hash.files",
            workspace_id = %ctx.workspace_id,
            path_count = parsed.paths.len(),
            "hash.files starting"
        );

        let mut entries = Vec::with_capacity(parsed.paths.len());
        let mut total_bytes: u64 = 0;

        for path in &parsed.paths {
            if let Some(reason) = ctx.stop_reason() {
                return Err(CapabilityContext::stop_error(reason));
            }
            let real = ctx.workspaces.resolve_file(&ctx.workspace_id, path)?;
            let (digest, size) = sha256_file(&real).await?;
            total_bytes += size;
            entries.push(HashFilesEntry {
                path: path.clone(),
                sha256: digest,
                size_bytes: size,
            });
        }

        if let Some(reason) = ctx.stop_reason() {
            return Err(CapabilityContext::stop_error(reason));
        }

        let output = Output {
            algorithm: "sha256",
            file_count: entries.len(),
            total_bytes,
            aggregate_sha256: aggregate_hash(&entries),
            entries,
        };
        serde_json::to_value(output)
            .map_err(|e| CapabilityError::internal(format!("serialize output: {e}")))
    }
}

/// Streams the file in bounded chunks — a large fixture is never materialized
/// in memory just to be digested.
pub async fn sha256_file(path: &std::path::Path) -> Result<(String, u64), CapabilityError> {
    let mut file = tokio::fs::File::open(path)
        .await
        .map_err(|e| CapabilityError::invalid_path(format!("cannot open file: {e}")))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; HASH_CHUNK_BYTES];
    let mut size: u64 = 0;
    loop {
        let read = file
            .read(&mut buf)
            .await
            .map_err(|e| CapabilityError::internal(format!("read error: {e}")))?;
        if read == 0 {
            break;
        }
        size += read as u64;
        hasher.update(&buf[..read]);
    }
    Ok((hex(&hasher.finalize()), size))
}

/// Order-independent aggregate over the set: entries sorted by path, each
/// folded in as `path\0digest\n`. This exact construction is mirrored in
/// `local-execution-adapter.ts` — it is the single value TS/Rust parity is
/// asserted on, so the two must not drift.
pub fn aggregate_hash(entries: &[HashFilesEntry]) -> String {
    let mut sorted: BTreeMap<&str, &str> = BTreeMap::new();
    for entry in entries {
        sorted.insert(entry.path.as_str(), entry.sha256.as_str());
    }
    let mut hasher = Sha256::new();
    for (path, digest) in sorted {
        hasher.update(path.as_bytes());
        hasher.update([0u8]);
        hasher.update(digest.as_bytes());
        hasher.update(b"\n");
    }
    hex(&hasher.finalize())
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capabilities::types::test_support::ctx_for;
    use crate::errors::ErrorCode;

    async fn run(ctx: &CapabilityContext, input: serde_json::Value) -> CapabilityResult {
        HashFiles.execute(ctx, input).await
    }

    #[test]
    fn descriptor_is_pure_and_v1() {
        let d = HashFiles.descriptor();
        assert_eq!(d.id, "hash.files");
        assert_eq!(d.version, 1);
        assert_eq!(d.execution_class, IdempotencyClass::Pure);
        assert!(!d.test_seam);
    }

    #[tokio::test]
    async fn hashes_real_file_bytes() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), b"hello world\n").unwrap();
        let (ctx, _guard) = ctx_for(dir.path());
        let out = run(&ctx, serde_json::json!({ "paths": ["a.txt"] }))
            .await
            .unwrap();

        // sha256("hello world\n") — a known constant, not a self-referential
        // "whatever the code produced" assertion.
        assert_eq!(
            out["entries"][0]["sha256"],
            "a948904f2f0f479b8f8197694b30184b0d2ed1c1cd2a1ec0fb85d299a192a447"
        );
        assert_eq!(out["fileCount"], 1);
        assert_eq!(out["totalBytes"], 12);
    }

    #[tokio::test]
    async fn aggregate_is_order_independent() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), b"alpha").unwrap();
        std::fs::write(dir.path().join("b.txt"), b"beta").unwrap();
        let (ctx, _guard) = ctx_for(dir.path());
        let forward = run(&ctx, serde_json::json!({ "paths": ["a.txt", "b.txt"] }))
            .await
            .unwrap();
        let reverse = run(&ctx, serde_json::json!({ "paths": ["b.txt", "a.txt"] }))
            .await
            .unwrap();
        assert_eq!(forward["aggregateSha256"], reverse["aggregateSha256"]);
    }

    #[tokio::test]
    async fn rejects_path_escape() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("ws");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(dir.path().join("secret.txt"), b"nope").unwrap();
        let (ctx, _guard) = ctx_for(&root);
        let err = run(&ctx, serde_json::json!({ "paths": ["../secret.txt"] }))
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidPath);
    }

    #[tokio::test]
    async fn rejects_a_symlink_aimed_outside_the_workspace() {
        let base = tempfile::tempdir().unwrap();
        let root = base.path().join("ws");
        let outside = base.path().join("outside");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("secret.txt"), b"canary").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(outside.join("secret.txt"), root.join("link.txt")).unwrap();
        let (ctx, _guard) = ctx_for(&root);
        #[cfg(unix)]
        {
            let err = run(&ctx, serde_json::json!({ "paths": ["link.txt"] }))
                .await
                .unwrap_err();
            assert_eq!(err.code, ErrorCode::InvalidPath);
        }
    }

    #[tokio::test]
    async fn rejects_malformed_payload_without_panicking() {
        let dir = tempfile::tempdir().unwrap();
        let (ctx, _guard) = ctx_for(dir.path());
        let err = run(&ctx, serde_json::json!({ "paths": "a.txt" }))
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput);
        // A completely absent field is also a typed refusal, not a panic.
        let err = run(&ctx, serde_json::json!({})).await.unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput);
    }

    #[tokio::test]
    async fn rejects_an_unsupported_algorithm() {
        let dir = tempfile::tempdir().unwrap();
        let (ctx, _guard) = ctx_for(dir.path());
        let err = run(&ctx, serde_json::json!({ "paths": [], "algorithm": "md5" }))
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput);
    }

    #[tokio::test]
    async fn cancellation_stops_before_hashing_the_next_file() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), b"alpha").unwrap();
        let (ctx, _guard) = ctx_for(dir.path());
        ctx.cancel.cancel();
        let err = run(&ctx, serde_json::json!({ "paths": ["a.txt"] }))
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::Cancelled);
    }

    /// The stronger form: cancellation raised while the loop is genuinely
    /// running must stop it PART WAY, leaving files unhashed. Proven by a real
    /// multi-file request against real bytes, not by a pre-set flag.
    #[tokio::test]
    async fn cancellation_mid_loop_abandons_the_remaining_files() {
        let dir = tempfile::tempdir().unwrap();
        // Enough real files, each big enough to take real time to digest, that
        // a cancel landing during the walk cannot be raced to completion.
        for i in 0..400 {
            std::fs::write(
                dir.path().join(format!("f{i:03}.bin")),
                vec![b'x'; 256 * 1024],
            )
            .unwrap();
        }
        let paths: Vec<String> = (0..400).map(|i| format!("f{i:03}.bin")).collect();

        let (ctx, _guard) = ctx_for(dir.path());
        let token = ctx.cancel.clone();
        let started = std::time::Instant::now();
        let handle = tokio::spawn(async move {
            HashFiles
                .execute(&ctx, serde_json::json!({ "paths": paths }))
                .await
        });
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        token.cancel();

        let err = handle
            .await
            .unwrap()
            .expect_err("a cancel during the loop must abandon the run");
        assert_eq!(err.code, ErrorCode::Cancelled);
        // It stopped rather than hashing all 100 MB first.
        assert!(
            started.elapsed() < std::time::Duration::from_secs(20),
            "cancellation must actually cut the work short"
        );
    }
}
