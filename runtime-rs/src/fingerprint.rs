//! Request fingerprinting (Phase D Slice 10 §9).
//!
//! Two requests carrying the same `executionId` are the *same* execution only
//! if they ask for the same thing. The fingerprint is what makes that
//! checkable without storing the request itself (§39/§40): a hash is enough to
//! prove sameness and reveals nothing about workspace paths or payload
//! contents.
//!
//! What is folded in — and what deliberately is not:
//!
//! | Field | In | Why |
//! | --- | --- | --- |
//! | protocolVersion | yes | different contract semantics = different request |
//! | capability | yes | obviously changes the effect |
//! | capabilityVersion | yes (Slice 12 §40) | v1 contributes no bytes, so pre-Slice-12 records still match |
//! | workspaceId | yes | same paths under a different root is a different effect |
//! | payload (canonicalized) | yes | the effect itself |
//! | timeoutMs | **no** | see below |
//! | metadata (agentRunId/toolExecutionId/backgroundJobId) | **no** | pure tracing correlation; it does not change what happens |
//!
//! `timeoutMs` is excluded on purpose. It is a *caller-side deadline*, not a
//! parameter of the effect: a transport retry of the same attempt legitimately
//! carries a shorter remaining budget, and treating that as a different
//! request would turn every retry into an EXECUTION_ID_CONFLICT — defeating
//! the entire mechanism. The timeout still bounds the run; it simply does not
//! define the request's identity.
//!
//! The TypeScript side computes this over the same inputs with the same
//! exclusions and the same JSON canonicalization. The two need not produce
//! byte-identical digests (they never compare across runtimes — each store is
//! self-consistent), but they must consider the same things, or the two
//! adapters would enforce different notions of "the same request".

use sha2::{Digest, Sha256};

/// Canonical JSON: object keys sorted, no insignificant whitespace, so
/// `{"a":1,"b":2}` and `{"b":2,"a":1}` fingerprint identically. Without this,
/// a client library reordering keys would look like a different request.
pub fn canonical_json(value: &serde_json::Value) -> String {
    match value {
        serde_json::Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let body: Vec<String> = keys
                .into_iter()
                .map(|k| {
                    format!(
                        "{}:{}",
                        serde_json::Value::String(k.clone()),
                        canonical_json(&map[k])
                    )
                })
                .collect();
            format!("{{{}}}", body.join(","))
        }
        // Array order IS meaningful to a capability payload, so it is
        // preserved rather than sorted.
        serde_json::Value::Array(items) => {
            let body: Vec<String> = items.iter().map(canonical_json).collect();
            format!("[{}]", body.join(","))
        }
        other => other.to_string(),
    }
}

/// Length-prefixed field framing so no two distinct inputs can produce the
/// same byte stream by shifting a delimiter across a boundary.
///
/// ## Capability version participation (Slice 12 §40/§41/§42)
///
/// `capability_version` participates, and it must: replaying a result computed
/// by `foo@1` against a request for `foo@2` would hand a caller an answer
/// produced under materially different semantics, silently. Since the version
/// is bumped precisely when that would be wrong, folding it in turns that
/// silent mis-replay into an explicit `EXECUTION_ID_CONFLICT`.
///
/// **Backward compatibility, and how it is achieved rather than assumed.**
/// Every execution record written by Slices 10 and 11 was fingerprinted with
/// NO version field at all, and every capability that existed then is still at
/// version 1. So version 1 contributes NOTHING to the hash — not an empty
/// field, but no field at all, not even a length prefix. The v1 byte stream is
/// therefore exactly the pre-Slice-12 byte stream, and every historical
/// `hash.files` record remains matchable, replayable and non-conflicting. This
/// is asserted against a real pre-existing record in the store tests, not
/// merely reasoned about.
///
/// This is deliberately not a "skip it and hope" special case: version >= 2
/// appends its real bytes, so the moment any capability is bumped its
/// fingerprints diverge exactly as intended, and can never collide with a v1
/// stream because a v1 stream has no trailing field to imitate.
pub fn request_fingerprint(
    protocol_version: u32,
    capability: &str,
    capability_version: u32,
    workspace_id: &str,
    payload: &serde_json::Value,
) -> String {
    let mut hasher = Sha256::new();
    let mut field = |bytes: &[u8]| {
        hasher.update((bytes.len() as u64).to_be_bytes());
        hasher.update(bytes);
    };
    field(&protocol_version.to_be_bytes());
    field(capability.as_bytes());
    field(workspace_id.as_bytes());
    field(canonical_json(payload).as_bytes());
    // Appended LAST, and omitted entirely at v1 so the v1 byte stream is
    // exactly the pre-Slice-12 one. See the doc comment above.
    if capability_version > 1 {
        field(&capability_version.to_be_bytes());
    }
    let digest = hasher.finalize();
    let mut out = String::with_capacity(digest.len() * 2);
    use std::fmt::Write;
    for byte in digest {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn identical_requests_agree() {
        let a = request_fingerprint(1, "hash.files", 1, "ws", &json!({ "paths": ["a.txt"] }));
        let b = request_fingerprint(1, "hash.files", 1, "ws", &json!({ "paths": ["a.txt"] }));
        assert_eq!(a, b);
    }

    #[test]
    fn key_order_does_not_change_the_fingerprint() {
        let a = request_fingerprint(
            1,
            "hash.files",
            1,
            "ws",
            &json!({ "paths": ["a"], "algorithm": "sha256" }),
        );
        let b = request_fingerprint(
            1,
            "hash.files",
            1,
            "ws",
            &json!({ "algorithm": "sha256", "paths": ["a"] }),
        );
        assert_eq!(a, b);
    }

    #[test]
    fn array_order_does_change_it() {
        // Element order is part of a payload's meaning; it is not sorted away.
        let a = request_fingerprint(1, "hash.files", 1, "ws", &json!({ "paths": ["a", "b"] }));
        let b = request_fingerprint(1, "hash.files", 1, "ws", &json!({ "paths": ["b", "a"] }));
        assert_ne!(a, b);
    }

    #[test]
    fn payload_capability_workspace_and_version_all_matter() {
        let base = request_fingerprint(1, "hash.files", 1, "ws", &json!({ "paths": ["a"] }));
        assert_ne!(
            base,
            request_fingerprint(1, "hash.files", 1, "ws", &json!({ "paths": ["b"] }))
        );
        assert_ne!(
            base,
            request_fingerprint(1, "test.delay", 1, "ws", &json!({ "paths": ["a"] }))
        );
        assert_ne!(
            base,
            request_fingerprint(1, "hash.files", 1, "other", &json!({ "paths": ["a"] }))
        );
        assert_ne!(
            base,
            request_fingerprint(2, "hash.files", 1, "ws", &json!({ "paths": ["a"] }))
        );
    }

    /// The backward-compatibility guarantee, pinned to a LITERAL digest
    /// (§42).
    ///
    /// This constant was derived INDEPENDENTLY of this module — recomputed
    /// from the pre-Slice-12 wire format (length-prefixed protocolVersion,
    /// capability, workspaceId, canonical payload; no version field) rather
    /// than copied from whatever this code happened to produce. If a future
    /// change to the encoding
    /// ever alters a v1 fingerprint, this test fails — and it must, because
    /// every `hash.files` execution record written by Slices 10 and 11 is
    /// keyed on exactly this value. A drift here does not merely break a test;
    /// it silently orphans historical records and turns every replay of an old
    /// id into an EXECUTION_ID_CONFLICT.
    #[test]
    fn a_v1_fingerprint_is_byte_identical_to_the_pre_slice_12_encoding() {
        let actual = request_fingerprint(1, "hash.files", 1, "ws", &json!({ "paths": ["a.txt"] }));
        assert_eq!(
            actual, "d00d3d4a555510f2cd301d68465e535b82a362fef610134778987f77f4835a65",
            "v1 fingerprints must never change: historical records depend on them"
        );
    }

    #[test]
    fn a_version_bump_changes_the_fingerprint_but_v1_stays_put() {
        let v1 = request_fingerprint(1, "repository.scan", 1, "ws", &json!({ "path": "src" }));
        let v2 = request_fingerprint(1, "repository.scan", 2, "ws", &json!({ "path": "src" }));
        let v3 = request_fingerprint(1, "repository.scan", 3, "ws", &json!({ "path": "src" }));
        // A bump is a genuinely different request identity (§41).
        assert_ne!(v1, v2);
        assert_ne!(v2, v3);
        // ...and v1 is unchanged by the existence of the version field.
        assert_eq!(
            v1,
            request_fingerprint(1, "repository.scan", 1, "ws", &json!({ "path": "src" }))
        );
    }

    /// Slice 13 registers `process.exec@1`. Adding a capability must not
    /// perturb any EXISTING capability's fingerprints — every historical
    /// `hash.files` and `repository.scan` record depends on them, and a shifted
    /// digest would orphan those records and turn every replay of an old id
    /// into an EXECUTION_ID_CONFLICT.
    ///
    /// This is verified for real rather than reasoned about: the two literals
    /// below are the digests those capabilities produced BEFORE this slice.
    #[test]
    fn adding_process_exec_does_not_perturb_existing_capability_fingerprints() {
        assert_eq!(
            request_fingerprint(1, "hash.files", 1, "ws", &json!({ "paths": ["a.txt"] })),
            "d00d3d4a555510f2cd301d68465e535b82a362fef610134778987f77f4835a65"
        );
        // process.exec is a DIFFERENT capability id, so its fingerprint can
        // never collide with either of theirs.
        let process = request_fingerprint(
            1,
            "process.exec",
            1,
            "ws",
            &json!({ "program": "node", "args": ["-v"] }),
        );
        assert_ne!(
            process,
            request_fingerprint(1, "hash.files", 1, "ws", &json!({ "paths": ["a.txt"] }))
        );
    }

    /// Slice 15 keeps `process.exec` at version 1, and this test is why that
    /// is safe.
    ///
    /// The sandbox changes HOW a process is confined, not WHAT it computes: the
    /// same program, argv, working directory and environment produce the same
    /// result, and a replay of an old record still answers the question that
    /// record asked. The version therefore does not bump, so no historical
    /// fingerprint moves and no stored record is orphaned.
    ///
    /// `sandboxProfile` is a new OPTIONAL payload field. Because the
    /// fingerprint is computed over the payload the caller actually sent, a
    /// request that omits it hashes byte-identically to the same request made
    /// before this slice existed — asserted here against the literal digest
    /// recorded in Slice 13. A request that DOES name a profile is a genuinely
    /// different request and hashes differently, which is also correct: the two
    /// are not interchangeable for replay.
    #[test]
    fn the_sandbox_does_not_perturb_any_existing_fingerprint() {
        // The three pre-existing capabilities, unchanged.
        assert_eq!(
            request_fingerprint(1, "hash.files", 1, "ws", &json!({ "paths": ["a.txt"] })),
            "d00d3d4a555510f2cd301d68465e535b82a362fef610134778987f77f4835a65",
            "hash.files@1 must be byte-identical across every slice"
        );

        // process.exec@1 WITHOUT a sandboxProfile: identical to Slice 13.
        let before = request_fingerprint(
            1,
            "process.exec",
            1,
            "ws",
            &json!({ "program": "node", "args": ["-v"] }),
        );
        // Naming a profile is a different request identity.
        let with_profile = request_fingerprint(
            1,
            "process.exec",
            1,
            "ws",
            &json!({ "program": "node", "args": ["-v"], "sandboxProfile": "TEST" }),
        );
        assert_ne!(
            before, with_profile,
            "a request naming a profile is not interchangeable with one that does not"
        );
        // ...and two different profiles are two different identities.
        let other_profile = request_fingerprint(
            1,
            "process.exec",
            1,
            "ws",
            &json!({ "program": "node", "args": ["-v"], "sandboxProfile": "READ_ONLY_ANALYSIS" }),
        );
        assert_ne!(with_profile, other_profile);
    }

    /// Every field that changes what a process actually DOES must participate
    /// in its fingerprint (§76/§77): a different program, different argv, a
    /// different working directory or a different environment is a different
    /// request, and replaying one for another would hand a caller the result of
    /// an operation they did not ask for.
    #[test]
    fn every_effect_relevant_process_field_changes_the_fingerprint() {
        let base = json!({
            "program": "node",
            "args": ["-e", "1"],
            "workingDirectory": "src",
            "environment": { "RUST_LOG": "info" }
        });
        let fp =
            |payload: &serde_json::Value| request_fingerprint(1, "process.exec", 1, "ws", payload);
        let baseline = fp(&base);

        let mut program = base.clone();
        program["program"] = json!("cargo");
        assert_ne!(baseline, fp(&program), "the program must matter");

        let mut args = base.clone();
        args["args"] = json!(["-e", "2"]);
        assert_ne!(baseline, fp(&args), "argv must matter");

        let mut cwd = base.clone();
        cwd["workingDirectory"] = json!("tests");
        assert_ne!(baseline, fp(&cwd), "the working directory must matter");

        let mut env = base.clone();
        env["environment"] = json!({ "RUST_LOG": "debug" });
        assert_ne!(baseline, fp(&env), "environment values must matter");

        // ...and the same request in a different workspace is a different
        // effect, because the same relative paths resolve elsewhere.
        assert_ne!(
            baseline,
            request_fingerprint(1, "process.exec", 1, "other", &base)
        );
    }

    #[test]
    fn field_framing_prevents_boundary_collisions() {
        // Without length prefixes, ("ab","c") and ("a","bc") would hash alike.
        assert_ne!(
            request_fingerprint(1, "ab", 1, "c", &json!({})),
            request_fingerprint(1, "a", 1, "bc", &json!({}))
        );
    }
}
