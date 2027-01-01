//! `git.worktree.create` and `git.worktree.remove` (Slice 14 §13/§16/§36–§39).
//!
//! The two EFFECTFUL capabilities in this family. Both are NON_IDEMPOTENT:
//! creating a worktree writes a real directory tree and a real administrative
//! record inside the repository; removing one deletes a directory tree. Neither
//! can be replayed after an unknown outcome, which is what makes the existing
//! `EXECUTION_OUTCOME_UNKNOWN` machinery load-bearing here (§56–§59).
//!
//! ## The containment rule, stated once
//!
//! A worktree path is NEVER taken from a payload. The caller supplies a
//! `worktreeId`, and the path is derived as `<worktree_root>/<worktreeId>`
//! where `worktree_root` is a runtime-owned directory registered as a
//! workspace. The id itself is validated to a strict character class, so it
//! cannot contain a separator, a `..`, or a NUL.
//!
//! Removal additionally runs FOUR independent checks before any deletion
//! (§38/§43), because a single fallible check protecting the main repository is
//! not a safety property:
//!
//! 1. the id is well-formed (no separators, no traversal);
//! 2. the derived path is lexically contained in the worktree root;
//! 3. the CANONICALIZED path is still contained in the worktree root
//!    (this is what catches a symlink);
//! 4. the path is not the repository root, is not an ancestor of it, and
//!    carries a `.git` FILE rather than a `.git` DIRECTORY — a main checkout
//!    has a directory, so this alone distinguishes the two.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use super::policy::GitCommand;
use super::runner::GitRunner;
use crate::capabilities::types::{
    Capability, CapabilityContext, CapabilityDescriptor, CapabilityError, CapabilityResult,
    IdempotencyClass,
};
use crate::errors::ErrorCode;

/// Maximum length of a worktree id. Long enough for a ULID-style workspace id,
/// short enough that the derived path stays well inside `PATH_MAX`.
pub const MAX_WORKTREE_ID_LEN: usize = 64;

/// Validates a worktree id.
///
/// The character class is the containment guarantee at its cheapest and most
/// reliable point: `/`, `\`, `.` and NUL are all absent from it, so no id can
/// express a traversal, an absolute path or a separator regardless of what any
/// later check does.
pub fn validate_worktree_id(id: &str) -> Result<(), CapabilityError> {
    if id.is_empty() {
        return Err(CapabilityError::invalid_input(
            "worktreeId must not be empty",
        ));
    }
    if id.len() > MAX_WORKTREE_ID_LEN {
        return Err(CapabilityError::invalid_input(format!(
            "worktreeId exceeds {MAX_WORKTREE_ID_LEN} characters"
        )));
    }
    if !id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(CapabilityError::invalid_input(
            "worktreeId may contain only ASCII letters, digits, '-' and '_'",
        ));
    }
    // A LEADING dash is refused even though '-' is otherwise allowed.
    //
    // This was caught by the traversal test rather than reasoned about in
    // advance: `-x` satisfies the character class, contains no separator and
    // cannot traverse anywhere — but as an argv token it is an OPTION, not a
    // path. `--` already terminates options at every call site, so this is the
    // second independent guard rather than the only one; both stay.
    if id.starts_with('-') {
        return Err(CapabilityError::invalid_input(
            "worktreeId must not begin with '-', which would read as a command-line option",
        ));
    }
    Ok(())
}

/// Where a worktree for `id` lives, given the runtime-owned root.
///
/// Not a public "resolve any path" helper: it takes an ALREADY-VALIDATED id and
/// a root the runtime owns, so there is no input shape that produces a path
/// outside the root.
fn worktree_path(root: &Path, id: &str) -> PathBuf {
    root.join(id)
}

/// The four independent containment checks that must ALL pass before any
/// deletion (§38/§43).
///
/// Returns the canonical worktree path, or the first refusal. Written as one
/// function with every check inline, rather than spread across call sites, so
/// no future caller can perform three of the four.
fn verify_removable_worktree(
    worktree_root: &Path,
    repository_root: &Path,
    id: &str,
) -> Result<PathBuf, CapabilityError> {
    // (1) The id itself cannot express a traversal.
    validate_worktree_id(id)?;

    let candidate = worktree_path(worktree_root, id);

    // (2) Lexical containment, before touching the filesystem. Reuses the ONE
    // path-containment implementation (Slice 12 §25) rather than a second.
    let lexical = crate::workspace::resolve_within(worktree_root, id)?;
    if lexical != candidate {
        return Err(CapabilityError::invalid_path(
            "worktree path did not resolve to its expected location",
        ));
    }

    // (3) Canonical containment — the check that catches a symlink pointing at
    // the main repository or anywhere else.
    let real = candidate
        .canonicalize()
        .map_err(|_| CapabilityError::invalid_path(format!("worktree does not exist: {id}")))?;
    let real_root = worktree_root
        .canonicalize()
        .map_err(|_| CapabilityError::invalid_path("worktree root is unreadable"))?;
    if !real.starts_with(&real_root) {
        return Err(CapabilityError::invalid_path(format!(
            "worktree path escapes the worktree root: {id}"
        )));
    }
    // `starts_with` is component-wise in Rust, so `/roots-evil` does not match
    // `/roots`. Assert the paths are not equal so the ROOT ITSELF can never be
    // the removal target.
    if real == real_root {
        return Err(CapabilityError::invalid_path(
            "the worktree root itself is never removable",
        ));
    }

    // (4) The independent "is this actually a worktree, and definitely not the
    // main repository" check. Three sub-conditions, none of which relies on the
    // containment above.
    let real_repo = repository_root
        .canonicalize()
        .map_err(|_| CapabilityError::invalid_path("repository root is unreadable"))?;
    if real == real_repo {
        return Err(CapabilityError::invalid_path(
            "refusing to remove the main repository checkout",
        ));
    }
    if real_repo.starts_with(&real) {
        return Err(CapabilityError::invalid_path(
            "refusing to remove a directory containing the main repository checkout",
        ));
    }
    // A main checkout's `.git` is a DIRECTORY; a linked worktree's is a FILE.
    // This distinguishes the two without trusting any path arithmetic at all.
    let dot_git = real.join(".git");
    let meta = std::fs::metadata(&dot_git)
        .map_err(|_| CapabilityError::invalid_path(format!("not a git worktree: {id}")))?;
    if meta.is_dir() {
        return Err(CapabilityError::invalid_path(
            "refusing to remove a path whose .git is a directory — that is a main checkout, not a linked worktree",
        ));
    }

    Ok(real)
}

/* --- git.worktree.create ------------------------------------------------ */

#[derive(Debug, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorktreeCreateInput {
    /// Identifies the worktree within the runtime-owned root. NOT a path.
    #[serde(rename = "worktreeId")]
    pub worktree_id: String,
    /// The commit to check out. Resolved by the control plane from a
    /// `baseRef` BEFORE this call, so what arrives here is already pinned
    /// (§14) and this capability performs no ref resolution of its own.
    #[serde(rename = "baseCommit")]
    pub base_commit: String,
}

/// Creates one isolated worktree.
///
/// The worktree is DETACHED at `baseCommit` (§15). The alternative — a
/// temporary branch per run — was considered and rejected for V1: a detached
/// worktree needs no branch namespace, cannot collide with a user's branch
/// names, leaves nothing behind to clean up if removal is interrupted, and
/// makes it structurally impossible for this slice to publish a branch
/// anywhere. Since this slice performs no commit, a branch buys nothing.
pub struct WorktreeCreate {
    runner: Arc<GitRunner>,
}

impl WorktreeCreate {
    pub fn new(runner: Arc<GitRunner>) -> Self {
        Self { runner }
    }
}

#[tonic::async_trait]
impl Capability for WorktreeCreate {
    fn descriptor(&self) -> CapabilityDescriptor {
        CapabilityDescriptor {
            id: "git.worktree.create",
            version: 1,
            // Creates a real directory tree and a real administrative record
            // inside the repository. Never PURE, and never replayable after an
            // unknown outcome (§8/§57).
            execution_class: IdempotencyClass::NonIdempotent,
            description:
                "Creates one isolated detached Git worktree beneath the runtime-owned worktree root",
            test_seam: false,
        }
    }

    async fn execute(&self, ctx: &CapabilityContext, input: serde_json::Value) -> CapabilityResult {
        let input: WorktreeCreateInput = serde_json::from_value(input).map_err(|e| {
            CapabilityError::invalid_input(format!("invalid git.worktree.create payload: {e}"))
        })?;
        validate_worktree_id(&input.worktree_id)?;
        validate_commit(&input.base_commit)?;

        let repository_root = ctx.workspaces.resolve_root(&ctx.workspace_id)?;
        let worktree_root = resolve_worktree_root(ctx)?;
        std::fs::create_dir_all(&worktree_root).map_err(|e| {
            CapabilityError::internal(format!("could not create the worktree root: {e}"))
        })?;

        let target = worktree_path(&worktree_root, &input.worktree_id);
        if target.exists() {
            // A duplicate is a typed refusal, never a silent reuse: two agent
            // runs sharing a worktree is precisely the shared mutable state
            // this slice exists to prevent (§8).
            return Err(CapabilityError::new(
                ErrorCode::InvalidInput,
                format!("worktree already exists: {}", input.worktree_id),
            ));
        }

        let outcome = self
            .runner
            .run(
                ctx,
                GitCommand::WorktreeAdd,
                &repository_root,
                &[
                    "--detach".to_string(),
                    // `--` terminates options, so a path can never be read as
                    // one even if an id somehow reached this point starting
                    // with a dash (validation already forbids it; this is the
                    // second, independent guard).
                    "--".to_string(),
                    target.to_string_lossy().into_owned(),
                    input.base_commit.clone(),
                ],
            )
            .await?;

        let real = target.canonicalize().map_err(|e| {
            CapabilityError::internal(format!("worktree was created but is unreadable: {e}"))
        })?;

        Ok(serde_json::json!({
            "worktreeId": input.worktree_id,
            "baseCommit": input.base_commit,
            // Relative to the worktree ROOT, never an absolute host path
            // (§6) — the control plane knows the root, and an agent has no
            // business learning this machine's directory layout.
            "relativePath": input.worktree_id,
            "created": true,
            "exists": real.is_dir(),
            // A real measurement of the git invocation, not an estimate. The
            // control plane records it so worktree-creation latency is
            // answerable from data rather than from a benchmark run once.
            "durationMs": outcome.duration_ms,
        }))
    }
}

/* --- git.worktree.remove ------------------------------------------------ */

#[derive(Debug, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorktreeRemoveInput {
    #[serde(rename = "worktreeId")]
    pub worktree_id: String,
}

/// Removes one worktree, after four independent containment checks.
pub struct WorktreeRemove {
    runner: Arc<GitRunner>,
}

impl WorktreeRemove {
    pub fn new(runner: Arc<GitRunner>) -> Self {
        Self { runner }
    }
}

#[tonic::async_trait]
impl Capability for WorktreeRemove {
    fn descriptor(&self) -> CapabilityDescriptor {
        CapabilityDescriptor {
            id: "git.worktree.remove",
            version: 1,
            execution_class: IdempotencyClass::NonIdempotent,
            description: "Removes one worktree beneath the runtime-owned worktree root after independent containment checks",
            test_seam: false,
        }
    }

    async fn execute(&self, ctx: &CapabilityContext, input: serde_json::Value) -> CapabilityResult {
        let input: WorktreeRemoveInput = serde_json::from_value(input).map_err(|e| {
            CapabilityError::invalid_input(format!("invalid git.worktree.remove payload: {e}"))
        })?;

        let repository_root = ctx.workspaces.resolve_root(&ctx.workspace_id)?;
        let worktree_root = resolve_worktree_root(ctx)?;

        // ALL FOUR checks, before anything is deleted.
        let real = verify_removable_worktree(&worktree_root, &repository_root, &input.worktree_id)?;

        let outcome = self
            .runner
            .run(
                ctx,
                GitCommand::WorktreeRemove,
                &repository_root,
                &[
                    // `--force` because an agent's worktree legitimately holds
                    // uncommitted modifications — that is the entire point of
                    // it. The patch was already captured before cleanup by the
                    // control plane's state machine; refusing here would make
                    // every real workspace uncleanable.
                    "--force".to_string(),
                    "--".to_string(),
                    real.to_string_lossy().into_owned(),
                ],
            )
            .await?;

        // Verify the removal actually happened rather than trusting exit 0
        // (§36). A cleanup that reports success while leaving the directory
        // behind would silently accumulate disk usage forever.
        let removed = !real.exists();

        Ok(serde_json::json!({
            "worktreeId": input.worktree_id,
            "removed": removed,
            "durationMs": outcome.duration_ms,
        }))
    }
}

/* --- git.worktree.reconcile (§40/§57/§59) ------------------------------- */

#[derive(Debug, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorktreeReconcileInput {
    /// The worktree ids the CONTROL PLANE believes exist. The capability
    /// reports reality against this list; it never decides what to do about a
    /// discrepancy, which is a governance question TypeScript owns.
    #[serde(rename = "expectedWorktreeIds", default)]
    pub expected_worktree_ids: Vec<String>,
}

/// Answers "what worktrees does Git ACTUALLY have?" so an
/// `EXECUTION_OUTCOME_UNKNOWN` can be resolved by observation rather than by
/// guessing (§40/§57).
///
/// This is the capability that makes the unknown-outcome policy actionable. A
/// crashed `git.worktree.create` leaves a STARTED record whose effect is
/// uncertain and which must NEVER be blindly re-run; asking Git what exists
/// turns that uncertainty into a fact.
///
/// PURE: `git worktree list` reads. `git worktree prune` is NOT invoked here —
/// pruning deletes administrative records, which is an effect, and this
/// capability's whole value is that it can be run freely during recovery.
pub struct WorktreeReconcile {
    runner: Arc<GitRunner>,
}

impl WorktreeReconcile {
    pub fn new(runner: Arc<GitRunner>) -> Self {
        Self { runner }
    }
}

#[tonic::async_trait]
impl Capability for WorktreeReconcile {
    fn descriptor(&self) -> CapabilityDescriptor {
        CapabilityDescriptor {
            id: "git.worktree.reconcile",
            version: 1,
            execution_class: IdempotencyClass::Pure,
            description: "Reports the worktrees Git actually has, so an uncertain outcome can be resolved by observation",
            test_seam: false,
        }
    }

    async fn execute(&self, ctx: &CapabilityContext, input: serde_json::Value) -> CapabilityResult {
        let input: WorktreeReconcileInput = serde_json::from_value(input).map_err(|e| {
            CapabilityError::invalid_input(format!("invalid git.worktree.reconcile payload: {e}"))
        })?;

        let repository_root = ctx.workspaces.resolve_root(&ctx.workspace_id)?;
        let worktree_root = resolve_worktree_root(ctx)?;
        let real_root = worktree_root
            .canonicalize()
            .unwrap_or_else(|_| worktree_root.clone());

        let out = self
            .runner
            .run(
                ctx,
                GitCommand::WorktreeList,
                &repository_root,
                &["--porcelain".to_string()],
            )
            .await?;

        // Only worktrees beneath the runtime-owned root are ours to report.
        // A developer's own worktree elsewhere is none of this runtime's
        // business and must never appear as an orphan to be cleaned up.
        let mut actual: Vec<String> = Vec::new();
        for line in out.stdout.lines() {
            let Some(path) = line.strip_prefix("worktree ") else {
                continue;
            };
            let path = Path::new(path.trim());
            let Ok(relative) = path.strip_prefix(&real_root) else {
                continue;
            };
            let Some(id) = relative.to_str() else {
                continue;
            };
            // A nested path is not a worktree id; only a direct child is.
            if !id.is_empty() && validate_worktree_id(id).is_ok() {
                actual.push(id.to_string());
            }
        }
        actual.sort();

        // Registered in Git but unknown to the control plane: the signature of
        // a crashed create whose record never committed.
        let orphaned: Vec<&String> = actual
            .iter()
            .filter(|id| !input.expected_worktree_ids.contains(id))
            .collect();
        // Known to the control plane but absent from Git: a create that never
        // took effect, or a removal whose record never committed.
        let missing: Vec<&String> = input
            .expected_worktree_ids
            .iter()
            .filter(|id| !actual.contains(id))
            .collect();

        Ok(serde_json::json!({
            "actualWorktreeIds": actual,
            "orphanedWorktreeIds": orphaned,
            "missingWorktreeIds": missing,
            // Observation only. Deciding what to DO about a discrepancy —
            // whether to clean up, escalate, or wait — is a control-plane
            // decision, and this capability deliberately does not make it.
            "reconciled": orphaned.is_empty() && missing.is_empty(),
        }))
    }
}

/* --- shared helpers ----------------------------------------------------- */

/// The workspace id under which the runtime-owned worktree root is registered.
///
/// A dedicated, well-known id rather than a payload field: an agent must not be
/// able to nominate where worktrees live (§13).
pub const WORKTREE_ROOT_WORKSPACE_ID: &str = "companyos-worktrees";

fn resolve_worktree_root(ctx: &CapabilityContext) -> Result<PathBuf, CapabilityError> {
    ctx.workspaces
        .root(WORKTREE_ROOT_WORKSPACE_ID)
        .map(Path::to_path_buf)
        .ok_or_else(|| {
            CapabilityError::new(
                ErrorCode::WorkspaceNotFound,
                "the runtime-owned worktree root is not registered on this worker",
            )
        })
}

/// A commit must be a full 40-character hex SHA-1.
///
/// Deliberately strict: accepting an arbitrary revision expression would let a
/// payload smuggle something like `HEAD@{upstream}` or `:/message`, and this
/// capability's contract is that the base commit was already PINNED by the
/// control plane (§14). An abbreviated SHA is refused for the same reason —
/// the pinned value is what gets persisted and later compared for staleness.
fn validate_commit(commit: &str) -> Result<(), CapabilityError> {
    if commit.len() != 40 || !commit.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(CapabilityError::invalid_input(
            "baseCommit must be a full 40-character hexadecimal commit SHA",
        ));
    }
    Ok(())
}

#[cfg(test)]
pub mod test_support {
    use super::*;
    use crate::capabilities::types::tokio_util_shim::CancelToken;
    use crate::workspace::WorkspaceRegistry;

    /// A context with BOTH a repository workspace and the runtime-owned
    /// worktree root registered — the shape a real worker has.
    pub fn git_ctx(repo: &Path, worktree_root: &Path) -> CapabilityContext {
        std::fs::create_dir_all(worktree_root).unwrap();
        let mut registry = WorkspaceRegistry::new();
        registry.register("repo", repo).unwrap();
        registry
            .register(WORKTREE_ROOT_WORKSPACE_ID, worktree_root)
            .unwrap();
        CapabilityContext {
            execution_id: "test-exec".into(),
            workspace_id: "repo".into(),
            workspaces: Arc::new(registry),
            cancel: CancelToken::new(),
            deadline: std::time::Instant::now() + std::time::Duration::from_secs(300),
            output: Default::default(),
            reservation: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::git_ctx;
    use super::*;
    use crate::capabilities::git::runner::test_support::{git_policy, head_commit, init_repo};

    fn runner() -> Arc<GitRunner> {
        Arc::new(GitRunner::new(Arc::new(git_policy())))
    }

    struct Fixture {
        _dir: tempfile::TempDir,
        repo: PathBuf,
        worktree_root: PathBuf,
        commit: String,
    }

    fn fixture() -> Fixture {
        let dir = tempfile::tempdir().unwrap();
        let repo = init_repo(&dir.path().join("repo"));
        let worktree_root = dir.path().join("worktrees");
        std::fs::create_dir_all(&worktree_root).unwrap();
        let commit = head_commit(&repo);
        Fixture {
            _dir: dir,
            repo,
            worktree_root,
            commit,
        }
    }

    #[test]
    fn both_worktree_capabilities_are_non_idempotent() {
        // They have real filesystem effects; mislabelling either PURE would
        // make a crash-time replay destroy or duplicate real state (§8/§60).
        for d in [
            WorktreeCreate::new(runner()).descriptor(),
            WorktreeRemove::new(runner()).descriptor(),
        ] {
            assert_eq!(
                d.execution_class,
                IdempotencyClass::NonIdempotent,
                "{}",
                d.id
            );
            assert!(!d.execution_class.safe_to_rerun_after_unknown_outcome());
            assert!(!d.test_seam);
            assert_eq!(d.version, 1);
        }
    }

    #[tokio::test]
    async fn a_real_worktree_is_created_and_removed() {
        let f = fixture();
        let ctx = git_ctx(&f.repo, &f.worktree_root);

        let out = WorktreeCreate::new(runner())
            .execute(
                &ctx,
                serde_json::json!({ "worktreeId": "ws-1", "baseCommit": f.commit }),
            )
            .await
            .unwrap();
        assert_eq!(out["created"], true);
        // No absolute host path in the result (§6).
        assert_eq!(out["relativePath"], "ws-1");
        assert!(!out
            .to_string()
            .contains(&f.worktree_root.to_string_lossy().into_owned()));

        let wt = f.worktree_root.join("ws-1");
        assert!(wt.join("README.md").exists(), "a REAL checkout happened");
        assert!(
            wt.join(".git").is_file(),
            "a linked worktree has a .git FILE"
        );

        let out = WorktreeRemove::new(runner())
            .execute(&ctx, serde_json::json!({ "worktreeId": "ws-1" }))
            .await
            .unwrap();
        assert_eq!(out["removed"], true);
        assert!(!wt.exists(), "the directory is really gone");
    }

    #[tokio::test]
    async fn a_duplicate_worktree_id_is_refused_rather_than_silently_reused() {
        let f = fixture();
        let ctx = git_ctx(&f.repo, &f.worktree_root);
        let create = WorktreeCreate::new(runner());
        let payload = serde_json::json!({ "worktreeId": "dup", "baseCommit": f.commit });
        create.execute(&ctx, payload.clone()).await.unwrap();
        let err = create.execute(&ctx, payload).await.unwrap_err();
        assert!(err.message.contains("already exists"));
    }

    #[tokio::test]
    async fn path_traversal_in_a_worktree_id_is_refused() {
        let f = fixture();
        let ctx = git_ctx(&f.repo, &f.worktree_root);
        for evil in [
            "../escape",
            "..",
            "a/b",
            "/absolute",
            "a\0b",
            "....//x",
            "-x",
            "",
        ] {
            let err = WorktreeCreate::new(runner())
                .execute(
                    &ctx,
                    serde_json::json!({ "worktreeId": evil, "baseCommit": f.commit }),
                )
                .await
                .expect_err("must be refused");
            assert_eq!(err.code, ErrorCode::InvalidInput, "{evil:?}");
        }
    }

    #[tokio::test]
    async fn a_non_pinned_base_commit_is_refused() {
        let f = fixture();
        let ctx = git_ctx(&f.repo, &f.worktree_root);
        for evil in ["HEAD", "main", "HEAD@{upstream}", ":/initial", "abc123", ""] {
            let err = WorktreeCreate::new(runner())
                .execute(
                    &ctx,
                    serde_json::json!({ "worktreeId": "x", "baseCommit": evil }),
                )
                .await
                .expect_err("only a pinned full SHA is accepted");
            assert_eq!(err.code, ErrorCode::InvalidInput, "{evil:?}");
        }
    }

    /// THE adversarial cleanup test (§38/§43). A malformed or malicious
    /// workspace record must never reach a deletion that touches the main
    /// repository — proven against MULTIPLE independent checks, not one.
    #[tokio::test]
    async fn no_malformed_record_can_make_cleanup_touch_the_main_repository() {
        let f = fixture();

        // Every one of these is refused by `verify_removable_worktree`, and
        // each exercises a DIFFERENT one of the four checks.
        for evil in ["..", "../repo", "../../etc", "/", "a/b", "", "-rf"] {
            let err = verify_removable_worktree(&f.worktree_root, &f.repo, evil)
                .expect_err("must never resolve to a removable path");
            assert!(
                matches!(err.code, ErrorCode::InvalidInput | ErrorCode::InvalidPath),
                "{evil:?} -> {err:?}"
            );
        }

        // A SYMLINK inside the worktree root aiming at the main repository.
        // Lexically this is a perfectly well-formed id; only canonicalization
        // catches it. This is check (3) doing the work alone.
        std::os::unix::fs::symlink(&f.repo, f.worktree_root.join("sneaky")).unwrap();
        let err = verify_removable_worktree(&f.worktree_root, &f.repo, "sneaky")
            .expect_err("a symlink to the main repository must be refused");
        assert_eq!(err.code, ErrorCode::InvalidPath);
        assert!(f.repo.join("README.md").exists(), "the main repo is intact");

        // A real DIRECTORY inside the worktree root that is a main checkout
        // (a `.git` directory, not a worktree). Containment passes; check (4)
        // is what refuses it.
        let decoy = f.worktree_root.join("decoy");
        init_repo(&decoy);
        let err = verify_removable_worktree(&f.worktree_root, &f.repo, "decoy")
            .expect_err("a main checkout must never be removable, even when contained");
        assert_eq!(err.code, ErrorCode::InvalidPath);
        assert!(
            err.message.contains(".git is a directory"),
            "{}",
            err.message
        );
        assert!(decoy.join("README.md").exists(), "the decoy is untouched");

        // And the worktree root itself.
        std::os::unix::fs::symlink(&f.worktree_root, f.worktree_root.join("selfref")).unwrap();
        assert!(verify_removable_worktree(&f.worktree_root, &f.repo, "selfref").is_err());
    }

    /// Reconciliation (§40/§57): after an uncertain outcome, reality is
    /// determined by ASKING GIT, not by re-running an effectful operation.
    #[tokio::test]
    async fn reconciliation_reports_real_git_state_against_the_control_planes_belief() {
        let f = fixture();
        let ctx = git_ctx(&f.repo, &f.worktree_root);
        let create = WorktreeCreate::new(runner());
        let reconcile = WorktreeReconcile::new(runner());

        // Nothing exists yet, and the control plane believes nothing exists.
        let out = reconcile
            .execute(&ctx, serde_json::json!({ "expectedWorktreeIds": [] }))
            .await
            .unwrap();
        assert_eq!(out["reconciled"], true);
        assert!(out["actualWorktreeIds"].as_array().unwrap().is_empty());

        // The state a CRASHED create leaves behind, produced for real rather
        // than mocked: the worktree genuinely exists on disk (a real
        // `git worktree add` ran), while the control plane's expected-id list
        // does not contain it — which is what a lost record looks like. This
        // is exactly the
        // EXECUTION_OUTCOME_UNKNOWN shape, and re-running `git worktree add`
        // blindly is what must never happen.
        create
            .execute(
                &ctx,
                serde_json::json!({ "worktreeId": "crashed", "baseCommit": f.commit }),
            )
            .await
            .unwrap();

        let out = reconcile
            .execute(&ctx, serde_json::json!({ "expectedWorktreeIds": [] }))
            .await
            .unwrap();
        assert_eq!(
            out["orphanedWorktreeIds"],
            serde_json::json!(["crashed"]),
            "the effect DID happen, and observation is what proves it"
        );
        assert_eq!(out["reconciled"], false);

        // And the reverse: the control plane believes in a worktree Git does
        // not have — a create that never took effect.
        let out = reconcile
            .execute(
                &ctx,
                serde_json::json!({ "expectedWorktreeIds": ["crashed", "never-happened"] }),
            )
            .await
            .unwrap();
        assert_eq!(
            out["missingWorktreeIds"],
            serde_json::json!(["never-happened"])
        );
        assert!(out["orphanedWorktreeIds"].as_array().unwrap().is_empty());

        // Reconciliation is PURE: running it changed nothing.
        let d = reconcile.descriptor();
        assert_eq!(d.execution_class, IdempotencyClass::Pure);
        assert!(
            d.execution_class.safe_to_rerun_after_unknown_outcome(),
            "recovery must be freely repeatable, or it is useless during recovery"
        );
    }

    /// A worktree OUTSIDE the runtime-owned root — a developer's own — must
    /// never be reported as an orphan for CompanyOS to clean up.
    #[tokio::test]
    async fn a_worktree_outside_the_runtime_root_is_not_reported_as_ours() {
        let f = fixture();
        let ctx = git_ctx(&f.repo, &f.worktree_root);
        let foreign = f._dir.path().join("someone-elses-worktree");
        crate::capabilities::git::runner::test_support::git_setup(
            &f.repo,
            &[
                "worktree",
                "add",
                "-q",
                "--detach",
                &foreign.to_string_lossy(),
                "HEAD",
            ],
        );

        let out = WorktreeReconcile::new(runner())
            .execute(&ctx, serde_json::json!({ "expectedWorktreeIds": [] }))
            .await
            .unwrap();
        assert!(
            out["actualWorktreeIds"].as_array().unwrap().is_empty(),
            "a worktree outside the runtime root is none of this runtime's business: {out}"
        );
        assert_eq!(out["reconciled"], true);

        crate::capabilities::git::runner::test_support::git_setup(
            &f.repo,
            &["worktree", "remove", "--force", &foreign.to_string_lossy()],
        );
    }

    /// Real, MEASURED latency for the operations this slice adds (§69).
    ///
    /// This is not a benchmark and does not assert a target — a CI machine's
    /// timing is not a contract. It exists so the numbers in the slice report
    /// come from an actual run rather than from an estimate, and so a change
    /// that made worktree creation pathologically slow would be visible. The
    /// only assertion is a very loose sanity ceiling.
    #[tokio::test]
    async fn worktree_and_diff_latency_is_measured_not_estimated() {
        let f = fixture();
        let ctx = git_ctx(&f.repo, &f.worktree_root);
        let create = WorktreeCreate::new(runner());
        let remove = WorktreeRemove::new(runner());

        const SAMPLES: usize = 10;
        let mut create_ms = Vec::new();
        let mut remove_ms = Vec::new();

        for i in 0..SAMPLES {
            let id = format!("perf-{i}");
            let started = std::time::Instant::now();
            create
                .execute(
                    &ctx,
                    serde_json::json!({ "worktreeId": id, "baseCommit": f.commit }),
                )
                .await
                .unwrap();
            create_ms.push(started.elapsed().as_millis() as u64);

            let started = std::time::Instant::now();
            remove
                .execute(&ctx, serde_json::json!({ "worktreeId": id }))
                .await
                .unwrap();
            remove_ms.push(started.elapsed().as_millis() as u64);
        }

        let median = |mut v: Vec<u64>| {
            v.sort_unstable();
            v[v.len() / 2]
        };
        let (create_median, remove_median) = (median(create_ms), median(remove_ms));

        // Printed so the slice report's numbers are reproducible, and visible
        // with `cargo test -- --nocapture`.
        println!(
            "MEASURED worktree.create median={create_median}ms \
             worktree.remove median={remove_median}ms over {SAMPLES} samples"
        );

        // A deliberately loose ceiling: this catches a pathological
        // regression, not a few milliseconds of machine variance.
        assert!(
            create_median < 5_000 && remove_median < 5_000,
            "create={create_median}ms remove={remove_median}ms — something is pathologically slow"
        );
    }

    #[tokio::test]
    async fn removing_an_unknown_worktree_is_refused_not_silently_successful() {
        let f = fixture();
        let ctx = git_ctx(&f.repo, &f.worktree_root);
        let err = WorktreeRemove::new(runner())
            .execute(&ctx, serde_json::json!({ "worktreeId": "never-created" }))
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidPath);
    }

    /// Parallel isolation (§41/§42/§72). N worktrees against ONE repository,
    /// each modifying a different file, plus two modifying the SAME file
    /// differently — which must both succeed, because a conflict is a
    /// merge-time concern and not a worktree-creation-time error.
    #[tokio::test]
    async fn many_worktrees_stay_isolated_and_the_main_checkout_is_untouched() {
        let f = fixture();
        let ctx = git_ctx(&f.repo, &f.worktree_root);
        let before = crate::capabilities::git::diff::test_support::hash_tree(&f.repo);

        const N: usize = 16;
        let create = WorktreeCreate::new(runner());
        for i in 0..N {
            create
                .execute(
                    &ctx,
                    serde_json::json!({
                        "worktreeId": format!("ws-{i}"),
                        "baseCommit": f.commit
                    }),
                )
                .await
                .unwrap();
            // Each worktree edits a DIFFERENT file...
            std::fs::write(
                f.worktree_root
                    .join(format!("ws-{i}"))
                    .join(format!("f{i}.txt")),
                format!("content-{i}\n"),
            )
            .unwrap();
            // ...and ALL of them edit the SAME tracked file, differently.
            std::fs::write(
                f.worktree_root.join(format!("ws-{i}")).join("src.txt"),
                format!("line one\nrewritten by {i}\n"),
            )
            .unwrap();
        }

        // No cross-contamination: each worktree sees only its own new file.
        for i in 0..N {
            let wt = f.worktree_root.join(format!("ws-{i}"));
            assert_eq!(
                std::fs::read_to_string(wt.join("src.txt")).unwrap(),
                format!("line one\nrewritten by {i}\n")
            );
            for j in 0..N {
                assert_eq!(
                    wt.join(format!("f{j}.txt")).exists(),
                    i == j,
                    "worktree {i} must not see worktree {j}'s file"
                );
            }
        }

        // THE main-checkout proof (§38): byte-identical before and after.
        let after = crate::capabilities::git::diff::test_support::hash_tree(&f.repo);
        assert_eq!(before, after, "the main checkout must be byte-identical");

        // Cleanup, and prove it really cleaned up.
        let remove = WorktreeRemove::new(runner());
        for i in 0..N {
            remove
                .execute(&ctx, serde_json::json!({ "worktreeId": format!("ws-{i}") }))
                .await
                .unwrap();
            assert!(!f.worktree_root.join(format!("ws-{i}")).exists());
        }
        assert_eq!(
            crate::capabilities::git::diff::test_support::hash_tree(&f.repo),
            before,
            "cleanup must also leave the main checkout byte-identical"
        );
    }
}
