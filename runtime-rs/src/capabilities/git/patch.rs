//! `git.patch.validate` — does this patch apply, and to what? (Slice 14 §26).
//!
//! Validation ONLY. `git apply --check` reports whether a patch would apply
//! and changes nothing on disk, which is what makes this capability PURE.
//!
//! ## The boundary this file must not cross
//!
//! There is no `git.patch.apply`. A patch is never applied to the main
//! repository by this slice, and applying it anywhere is merge-governance
//! territory (§27). Validation runs against a WORKTREE — never the main
//! checkout — so even the read-only check cannot be pointed at it.

use std::sync::Arc;

use super::policy::GitCommand;
use super::runner::GitRunner;
use crate::capabilities::types::{
    Capability, CapabilityContext, CapabilityDescriptor, CapabilityError, CapabilityResult,
    IdempotencyClass,
};

/// Maximum patch this capability will accept for validation. Matches the
/// generation bound, so a patch this runtime produced can always be validated.
pub const MAX_VALIDATE_BYTES: usize = super::diff::MAX_PATCH_BYTES;

#[derive(Debug, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PatchValidateInput {
    /// The worktree to validate against. Never the main repository.
    #[serde(rename = "worktreeId")]
    pub worktree_id: String,
    /// The patch text, as produced by `git.diff`.
    pub patch: String,
    /// The commit the patch was generated against. When supplied, it is
    /// compared with the worktree's HEAD and a mismatch is reported as
    /// `staleBase` — the runtime's half of stale detection (§25). The
    /// authoritative staleness decision stays in the control plane, which
    /// knows where the repository's branch has since moved.
    #[serde(rename = "baseCommit", default)]
    pub base_commit: Option<String>,
}

pub struct GitPatchValidate {
    runner: Arc<GitRunner>,
}

impl GitPatchValidate {
    pub fn new(runner: Arc<GitRunner>) -> Self {
        Self { runner }
    }
}

#[tonic::async_trait]
impl Capability for GitPatchValidate {
    fn descriptor(&self) -> CapabilityDescriptor {
        CapabilityDescriptor {
            id: "git.patch.validate",
            version: 1,
            // `git apply --check` writes nothing. PURE is honest here.
            execution_class: IdempotencyClass::Pure,
            description: "Checks whether a patch would apply to a worktree, without applying it",
            test_seam: false,
        }
    }

    async fn execute(&self, ctx: &CapabilityContext, input: serde_json::Value) -> CapabilityResult {
        let input: PatchValidateInput = serde_json::from_value(input).map_err(|e| {
            CapabilityError::invalid_input(format!("invalid git.patch.validate payload: {e}"))
        })?;

        if input.patch.len() > MAX_VALIDATE_BYTES {
            return Err(CapabilityError::invalid_input(format!(
                "PATCH_TOO_LARGE: {} bytes exceeds the {MAX_VALIDATE_BYTES}-byte limit",
                input.patch.len()
            )));
        }

        let worktree = super::status::resolve_worktree(ctx, &input.worktree_id)?;
        let head = super::status::resolve_head(&self.runner, ctx, &worktree).await?;

        let stale_base = input
            .base_commit
            .as_ref()
            .map(|base| base != &head)
            .unwrap_or(false);

        // An empty patch applies trivially; `git apply` would reject it as
        // malformed input, which would be a confusing answer to "does this
        // no-op apply".
        if input.patch.trim().is_empty() {
            return Ok(serde_json::json!({
                "applies": true,
                "empty": true,
                "staleBase": stale_base,
                "headCommit": head,
                "reason": serde_json::Value::Null,
            }));
        }

        // The patch is written into the worktree's own git directory rather
        // than passed on stdin: the supervisor closes stdin by design (Slice
        // 13 §19), so there is no stdin to write to. The file is removed on
        // every path.
        let git_dir = super::runner::git_dir_for(&worktree)
            .ok_or_else(|| CapabilityError::invalid_path("not a git worktree"))?;
        let patch_path = git_dir.join(format!(
            "companyos-validate-{}-{}.patch",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::write(&patch_path, &input.patch).map_err(|e| {
            CapabilityError::internal(format!("could not stage the patch for validation: {e}"))
        })?;

        let outcome = self
            .runner
            .run_allowing_failure(
                ctx,
                GitCommand::ApplyCheck,
                &worktree,
                &[
                    // --check means "report only"; nothing is written.
                    "--check".to_string(),
                    "--".to_string(),
                    patch_path.to_string_lossy().into_owned(),
                ],
            )
            .await;

        let _ = std::fs::remove_file(&patch_path);
        let outcome = outcome?;

        // A nonzero exit here is a MEANINGFUL ANSWER ("it does not apply"),
        // not a failure — which is exactly why this call site uses
        // `run_allowing_failure` rather than `run`.
        let applies = outcome.exit_code == Some(0);

        Ok(serde_json::json!({
            "applies": applies,
            "empty": false,
            "staleBase": stale_base,
            "headCommit": head,
            "reason": if applies {
                serde_json::Value::Null
            } else {
                serde_json::Value::String(summarize(&outcome.stderr))
            },
        }))
    }
}

/// Keeps a rejection reason bounded — git can emit one line per hunk.
pub(super) fn summarize(stderr: &str) -> String {
    const MAX: usize = 500;
    let trimmed = stderr.trim();
    if trimmed.len() <= MAX {
        return trimmed.to_string();
    }
    let mut end = MAX;
    while end > 0 && !trimmed.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}… [truncated]", &trimmed[..end])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_descriptor_is_pure_and_the_family_has_no_apply_capability() {
        let runner = Arc::new(GitRunner::new(Arc::new(
            crate::capabilities::git::runner::test_support::git_policy(),
        )));
        let d = GitPatchValidate::new(runner).descriptor();
        assert_eq!(d.id, "git.patch.validate");
        assert_eq!(d.execution_class, IdempotencyClass::Pure);
        assert!(!d.test_seam);
        // The slice boundary: validation exists, application does not (§27).
        assert!(!d.id.contains("apply"));
        assert!(d.description.contains("without applying"));
    }
}
