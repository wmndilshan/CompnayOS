//! `git.status` — typed working-tree inspection (Slice 14 §19/§44).
//!
//! PURE, and genuinely so: `git status --porcelain=v1` reads the index and the
//! working tree and writes neither. (It can refresh the index's stat cache as
//! an optimisation, which changes no content; the byte-identical-checkout test
//! covers this by hashing FILE CONTENT rather than `.git` bookkeeping.)
//!
//! ## Staged vs unstaged
//!
//! Porcelain v1 reports two status characters per entry: index-vs-HEAD, then
//! worktree-vs-index. CompanyOS V1 does not perform agent-controlled staging
//! (§60/§61), so an agent's changes are always in the second position. Both are
//! nonetheless parsed and reported separately rather than collapsed, because a
//! repository a human also works in can legitimately have staged content, and
//! silently merging the two would misreport it.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use super::policy::GitCommand;
use super::runner::GitRunner;
use super::worktree::{validate_worktree_id, WORKTREE_ROOT_WORKSPACE_ID};
use crate::capabilities::types::{
    Capability, CapabilityContext, CapabilityDescriptor, CapabilityError, CapabilityResult,
    IdempotencyClass,
};
use crate::errors::ErrorCode;

/// How one file appears in `git status`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileState {
    Added,
    Modified,
    Deleted,
    Renamed,
    Untracked,
    /// A merge conflict. Reported honestly rather than mapped onto MODIFIED —
    /// a patch must never be generated from a conflicted tree.
    Conflicted,
}

impl FileState {
    pub fn as_str(self) -> &'static str {
        match self {
            FileState::Added => "ADDED",
            FileState::Modified => "MODIFIED",
            FileState::Deleted => "DELETED",
            FileState::Renamed => "RENAMED",
            FileState::Untracked => "UNTRACKED",
            FileState::Conflicted => "CONFLICTED",
        }
    }
}

#[derive(Debug, Clone)]
pub struct StatusEntry {
    pub path: String,
    pub previous_path: Option<String>,
    /// index-vs-HEAD.
    pub staged: Option<FileState>,
    /// worktree-vs-index. Where an agent's edits appear.
    pub unstaged: Option<FileState>,
}

#[derive(Debug, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StatusInput {
    /// Absent: the registered repository itself, which is how the control
    /// plane learns the commit that new worktrees start from.
    #[serde(rename = "worktreeId", default)]
    pub worktree_id: Option<String>,
}

pub struct GitStatus {
    runner: Arc<GitRunner>,
}

impl GitStatus {
    pub fn new(runner: Arc<GitRunner>) -> Self {
        Self { runner }
    }
}

#[tonic::async_trait]
impl Capability for GitStatus {
    fn descriptor(&self) -> CapabilityDescriptor {
        CapabilityDescriptor {
            id: "git.status",
            version: 1,
            execution_class: IdempotencyClass::Pure,
            description:
                "Reports the typed working-tree status of one worktree without modifying it",
            test_seam: false,
        }
    }

    async fn execute(&self, ctx: &CapabilityContext, input: serde_json::Value) -> CapabilityResult {
        let input: StatusInput = serde_json::from_value(input).map_err(|e| {
            CapabilityError::invalid_input(format!("invalid git.status payload: {e}"))
        })?;
        let worktree = match &input.worktree_id {
            Some(id) => resolve_worktree(ctx, id)?,
            None if ctx.workspace_id == super::worktree::WORKTREE_ROOT_WORKSPACE_ID => {
                return Err(CapabilityError::invalid_input("name a worktree"));
            }
            None => ctx.workspaces.resolve_root(&ctx.workspace_id)?,
        };

        let out = self
            .runner
            .run(
                ctx,
                GitCommand::Status,
                &worktree,
                &[
                    "--porcelain=v1".to_string(),
                    // Untracked files individually, not collapsed to a
                    // directory — a patch needs the files, not the folder.
                    "--untracked-files=all".to_string(),
                    // NUL-separated, so a path containing a newline or a quote
                    // survives intact instead of being C-quoted.
                    "-z".to_string(),
                ],
            )
            .await?;

        let entries = parse_status(&out.stdout);
        let head = resolve_head(&self.runner, ctx, &worktree).await?;

        let files: Vec<serde_json::Value> = entries
            .iter()
            .map(|e| {
                serde_json::json!({
                    "path": e.path,
                    "previousPath": e.previous_path,
                    "staged": e.staged.map(FileState::as_str),
                    "unstaged": e.unstaged.map(FileState::as_str),
                })
            })
            .collect();

        Ok(serde_json::json!({
            "worktreeId": input.worktree_id,
            "headCommit": head,
            // A genuine measurement, not a default: clean means git reported
            // no entries at all.
            "clean": entries.is_empty(),
            "fileCount": entries.len(),
            "files": files,
        }))
    }
}

/// Parses `--porcelain=v1 -z` output.
///
/// The `-z` format is `XY<space>path\0`, and for a rename the ORIGINAL path
/// follows as its own NUL-terminated field.
pub fn parse_status(stdout: &str) -> Vec<StatusEntry> {
    let mut entries = Vec::new();
    let mut fields = stdout.split('\0');
    while let Some(record) = fields.next() {
        if record.len() < 4 {
            continue;
        }
        let bytes = record.as_bytes();
        let (x, y) = (bytes[0] as char, bytes[1] as char);
        let path = record[3..].to_string();

        // A rename's source path is the NEXT field, not part of this record.
        let previous_path = if x == 'R' || x == 'C' {
            fields.next().map(str::to_string)
        } else {
            None
        };

        // `??` is untracked; `UU`/`AA`/`DD` and friends are conflicts.
        if x == '?' && y == '?' {
            entries.push(StatusEntry {
                path,
                previous_path: None,
                staged: None,
                unstaged: Some(FileState::Untracked),
            });
            continue;
        }
        if is_conflict(x, y) {
            entries.push(StatusEntry {
                path,
                previous_path,
                staged: Some(FileState::Conflicted),
                unstaged: Some(FileState::Conflicted),
            });
            continue;
        }

        entries.push(StatusEntry {
            path,
            previous_path,
            staged: state_for(x),
            unstaged: state_for(y),
        });
    }
    entries.sort_by(|a, b| a.path.cmp(&b.path));
    entries
}

fn is_conflict(x: char, y: char) -> bool {
    matches!((x, y), ('U', _) | (_, 'U') | ('A', 'A') | ('D', 'D'))
}

fn state_for(code: char) -> Option<FileState> {
    match code {
        'A' => Some(FileState::Added),
        'M' => Some(FileState::Modified),
        'D' => Some(FileState::Deleted),
        'R' => Some(FileState::Renamed),
        'C' => Some(FileState::Added),
        'T' => Some(FileState::Modified),
        _ => None,
    }
}

/// Resolves a worktree id to its real, contained path.
///
/// Shared by `git.status`, `git.diff` and `git.patch.validate`, so all three
/// enforce the identical containment rather than each re-deriving it.
pub fn resolve_worktree(
    ctx: &CapabilityContext,
    worktree_id: &str,
) -> Result<PathBuf, CapabilityError> {
    validate_worktree_id(worktree_id)?;
    let root = ctx
        .workspaces
        .root(WORKTREE_ROOT_WORKSPACE_ID)
        .map(Path::to_path_buf)
        .ok_or_else(|| {
            CapabilityError::new(
                ErrorCode::WorkspaceNotFound,
                "the runtime-owned worktree root is not registered on this worker",
            )
        })?;
    // Lexical, then canonical — the same two-stage rule as everywhere else.
    let lexical = crate::workspace::resolve_within(&root, worktree_id)?;
    let real = lexical.canonicalize().map_err(|_| {
        CapabilityError::invalid_path(format!("worktree does not exist: {worktree_id}"))
    })?;
    let real_root = root
        .canonicalize()
        .map_err(|_| CapabilityError::invalid_path("worktree root is unreadable"))?;
    if !real.starts_with(&real_root) || real == real_root {
        return Err(CapabilityError::invalid_path(format!(
            "worktree path escapes the worktree root: {worktree_id}"
        )));
    }
    Ok(real)
}

/// The commit a worktree's HEAD points at.
pub async fn resolve_head(
    runner: &GitRunner,
    ctx: &CapabilityContext,
    worktree: &Path,
) -> Result<String, CapabilityError> {
    let out = runner
        .run(ctx, GitCommand::RevParse, worktree, &["HEAD".to_string()])
        .await?;
    Ok(out.stdout.trim().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn porcelain_output_parses_into_typed_entries() {
        // Real `--porcelain=v1 -z` shapes.
        let stdout = " M keep.txt\0 D del.txt\0?? new.txt\0A  staged.txt\0";
        let entries = parse_status(stdout);
        let by = |p: &str| entries.iter().find(|e| e.path == p).unwrap().clone();

        assert_eq!(by("keep.txt").unstaged, Some(FileState::Modified));
        assert_eq!(by("keep.txt").staged, None, "a space means unchanged");
        assert_eq!(by("del.txt").unstaged, Some(FileState::Deleted));
        assert_eq!(by("new.txt").unstaged, Some(FileState::Untracked));
        assert_eq!(
            by("staged.txt").staged,
            Some(FileState::Added),
            "staged and unstaged must stay distinguishable, not collapsed"
        );
    }

    #[test]
    fn a_rename_carries_its_original_path_from_the_following_field() {
        let stdout = "R  new.txt\0old.txt\0";
        let entries = parse_status(stdout);
        assert_eq!(entries.len(), 1, "the source path is not a second entry");
        assert_eq!(entries[0].path, "new.txt");
        assert_eq!(entries[0].previous_path.as_deref(), Some("old.txt"));
        assert_eq!(entries[0].staged, Some(FileState::Renamed));
    }

    #[test]
    fn a_conflict_is_reported_as_a_conflict_not_as_a_modification() {
        // A patch generated from a conflicted tree would contain conflict
        // markers, so this must never quietly become MODIFIED.
        for record in ["UU both.txt\0", "AA both.txt\0", "DD both.txt\0"] {
            let entries = parse_status(record);
            assert_eq!(entries[0].staged, Some(FileState::Conflicted), "{record}");
        }
    }

    #[test]
    fn a_clean_tree_produces_no_entries() {
        assert!(parse_status("").is_empty());
    }

    #[test]
    fn the_descriptor_is_pure_because_status_writes_nothing() {
        let runner = Arc::new(GitRunner::new(Arc::new(
            crate::capabilities::git::runner::test_support::git_policy(),
        )));
        let d = GitStatus::new(runner).descriptor();
        assert_eq!(d.execution_class, IdempotencyClass::Pure);
        assert!(d.execution_class.safe_to_rerun_after_unknown_outcome());
        assert!(!d.test_seam);
    }
}
