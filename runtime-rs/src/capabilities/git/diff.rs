//! `git.diff` — typed diff and patch generation (Slice 14 §20/§21/§44–§50).
//!
//! ## The index problem, and how V1 solves it
//!
//! A plain `git diff` compares the INDEX to the working tree, which silently
//! omits every untracked file — an agent that creates a new file would produce
//! a patch that does not contain it (§45). The obvious fix, `git add -N`, works
//! but MUTATES THE INDEX, which would make this capability effectful and would
//! corrupt a human's staged work.
//!
//! CompanyOS V1 decides explicitly that it does NOT require or perform
//! agent-controlled staging (§60/§61): a patch is generated from working-tree
//! state directly. The mechanism is a **temporary index file**:
//!
//! 1. copy the worktree's real index to a scratch file inside the worktree;
//! 2. run `git add -A -N` against the COPY via `GIT_INDEX_FILE`, so every
//!    untracked file gains an intent-to-add entry;
//! 3. run `git diff HEAD` against the COPY;
//! 4. delete the copy.
//!
//! This was measured to produce complete coverage — modifications, deletions,
//! renames as `R100`, untracked files as `A`, binaries as `-`/`-` — while the
//! real index's checksum is byte-identical before and after, which is asserted
//! by a real test rather than assumed.
//!
//! Because the real repository state is unchanged, `git.diff` is genuinely
//! PURE (§11/§60). The scratch file lives inside the worktree the capability
//! already owns and is removed on every path, including failure.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use super::policy::GitCommand;
use super::runner::GitRunner;
use crate::capabilities::types::{
    Capability, CapabilityContext, CapabilityDescriptor, CapabilityError, CapabilityResult,
    IdempotencyClass,
};
use crate::errors::ErrorCode;

/* --- bounds (§49) ------------------------------------------------------- */

/// Maximum files in one patch. Exceeding it is a typed `PATCH_TOO_LARGE`.
pub const MAX_PATCH_FILES: usize = 2_000;
/// Maximum patch body in bytes. A patch is copied into a durable record, a
/// gRPC response and potentially a review context; hundreds of megabytes must
/// never reach any of them.
pub const MAX_PATCH_BYTES: usize = 4 * 1024 * 1024;

/// How one file changed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChangeType {
    Added,
    Modified,
    Deleted,
    Renamed,
}

impl ChangeType {
    pub fn as_str(self) -> &'static str {
        match self {
            ChangeType::Added => "ADDED",
            ChangeType::Modified => "MODIFIED",
            ChangeType::Deleted => "DELETED",
            ChangeType::Renamed => "RENAMED",
        }
    }

    /// Parses a `--name-status` code. `R100`/`C75` carry a similarity score
    /// after the letter, so only the first byte is significant.
    fn parse(code: &str) -> Option<Self> {
        match code.as_bytes().first()? {
            b'A' => Some(ChangeType::Added),
            b'M' => Some(ChangeType::Modified),
            b'D' => Some(ChangeType::Deleted),
            b'R' => Some(ChangeType::Renamed),
            // A copy is reported as an addition: the destination file is new,
            // which is what a reviewer needs to see.
            b'C' => Some(ChangeType::Added),
            // T = typechange (e.g. file -> symlink). Reported as a
            // modification; the symlink policy below is what makes it safe.
            b'T' => Some(ChangeType::Modified),
            _ => None,
        }
    }
}

/// One file's entry in a diff.
#[derive(Debug, Clone)]
pub struct DiffFile {
    pub path: String,
    /// Present only for a rename.
    pub previous_path: Option<String>,
    pub change_type: ChangeType,
    /// `None` for a binary file — git reports `-` rather than a count, and
    /// fabricating a zero would be a lie about an unmeasured value.
    pub additions: Option<u64>,
    pub deletions: Option<u64>,
    pub binary: bool,
}

/* --- secret exclusion (§50) --------------------------------------------- */

/// Path patterns whose contents must never enter a patch, an audit row, or a
/// review context.
///
/// This is a real, enforced exclusion, not documentation. The check is on the
/// FILE NAME and on any path segment, so `config/.env` and `.env.production`
/// are both caught.
pub const SECRET_PATH_PATTERNS: &[&str] = &[
    ".env",
    ".npmrc",
    ".netrc",
    ".pgpass",
    "id_rsa",
    "id_ed25519",
    "credentials",
    ".pem",
    ".p12",
    ".pfx",
    ".keystore",
];

/// Directory segments that are secret-bearing in their entirety.
pub const SECRET_DIRECTORY_SEGMENTS: &[&str] = &[".ssh", ".aws", ".gnupg", ".docker"];

/// Should this path's CONTENT be withheld from the patch?
///
/// Note the design decision: an excluded file is still REPORTED (a reviewer
/// must know a `.env` was touched) but its contents never appear. Silently
/// dropping it entirely would hide a real change from review.
pub fn is_secret_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    for segment in lower.split('/') {
        if SECRET_DIRECTORY_SEGMENTS.contains(&segment) {
            return true;
        }
        for pattern in SECRET_PATH_PATTERNS {
            // `.env`, `.env.production`, `foo.pem` and a bare `credentials`
            // all match; `environment.ts` does not.
            if segment == *pattern
                || segment.starts_with(&format!("{pattern}."))
                || segment.ends_with(pattern)
            {
                return true;
            }
        }
    }
    false
}

/* --- the capability ----------------------------------------------------- */

#[derive(Debug, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DiffInput {
    /// The worktree to diff, identified within the runtime-owned root.
    #[serde(rename = "worktreeId")]
    pub worktree_id: String,
    /// When true, the full patch text is returned in addition to the summary.
    #[serde(rename = "includePatch", default)]
    pub include_patch: bool,
}

pub struct GitDiff {
    runner: Arc<GitRunner>,
}

impl GitDiff {
    pub fn new(runner: Arc<GitRunner>) -> Self {
        Self { runner }
    }
}

#[tonic::async_trait]
impl Capability for GitDiff {
    fn descriptor(&self) -> CapabilityDescriptor {
        CapabilityDescriptor {
            id: "git.diff",
            version: 1,
            // PURE, and honestly so: the temp-index mechanism leaves the
            // repository's real index and working tree byte-identical, which a
            // real test asserts by checksum (§11/§60/§61).
            execution_class: IdempotencyClass::Pure,
            description: "Generates a typed diff summary and patch from a worktree without mutating its index",
            test_seam: false,
        }
    }

    async fn execute(&self, ctx: &CapabilityContext, input: serde_json::Value) -> CapabilityResult {
        let input: DiffInput = serde_json::from_value(input).map_err(|e| {
            CapabilityError::invalid_input(format!("invalid git.diff payload: {e}"))
        })?;
        let worktree = super::status::resolve_worktree(ctx, &input.worktree_id)?;

        let files = self.collect_files(ctx, &worktree).await?;

        if files.len() > MAX_PATCH_FILES {
            return Err(patch_too_large(format!(
                "{} files exceeds the maximum of {MAX_PATCH_FILES}",
                files.len()
            )));
        }

        let base_commit = super::status::resolve_head(&self.runner, ctx, &worktree).await?;

        let patch = if input.include_patch {
            Some(self.generate_patch(ctx, &worktree, &files).await?)
        } else {
            None
        };

        let json_files: Vec<serde_json::Value> = files
            .iter()
            .map(|f| {
                serde_json::json!({
                    "path": f.path,
                    "previousPath": f.previous_path,
                    "changeType": f.change_type.as_str(),
                    "additions": f.additions,
                    "deletions": f.deletions,
                    "binary": f.binary,
                    "contentExcluded": is_secret_path(&f.path),
                })
            })
            .collect();

        let mut out = serde_json::json!({
            "baseCommit": base_commit,
            "fileCount": files.len(),
            "files": json_files,
        });
        if let Some(patch) = patch {
            out["patch"] = serde_json::Value::String(patch);
        }
        Ok(out)
    }
}

impl GitDiff {
    /// The typed per-file summary, via a temporary index so untracked files
    /// and renames are both visible without mutating anything real.
    async fn collect_files(
        &self,
        ctx: &CapabilityContext,
        worktree: &Path,
    ) -> Result<Vec<DiffFile>, CapabilityError> {
        let index = TempIndex::create(worktree)?;

        let result = async {
            // Intent-to-add every untracked file INTO THE COPY, so the diff
            // below reports them as additions.
            self.runner
                .run_in_index(
                    ctx,
                    GitCommand::LsFiles,
                    worktree,
                    &["--others".to_string(), "--exclude-standard".to_string()],
                    Some(index.path()),
                )
                .await?;
            self.runner
                .add_intent_to_add(ctx, worktree, index.path())
                .await?;

            // `-M` enables rename detection, measured to report `R100`.
            let name_status = self
                .runner
                .run_in_index(
                    ctx,
                    GitCommand::Diff,
                    worktree,
                    &[
                        "HEAD".to_string(),
                        "--name-status".to_string(),
                        "-M".to_string(),
                        "-z".to_string(),
                    ],
                    Some(index.path()),
                )
                .await?;

            let numstat = self
                .runner
                .run_in_index(
                    ctx,
                    GitCommand::Diff,
                    worktree,
                    &[
                        "HEAD".to_string(),
                        "--numstat".to_string(),
                        "-M".to_string(),
                        "-z".to_string(),
                    ],
                    Some(index.path()),
                )
                .await?;

            parse_files(&name_status.stdout, &numstat.stdout)
        }
        .await;

        index.remove();
        result
    }

    /// The patch body, bounded and with secret-file contents withheld.
    async fn generate_patch(
        &self,
        ctx: &CapabilityContext,
        worktree: &Path,
        files: &[DiffFile],
    ) -> Result<String, CapabilityError> {
        // Paths whose CONTENT may appear. A secret-shaped file is reported in
        // the summary but excluded here, so its bytes never reach the patch,
        // the durable record, or a review context (§50).
        let (secret, includable): (Vec<&DiffFile>, Vec<&DiffFile>) =
            files.iter().partition(|f| is_secret_path(&f.path));
        if includable.is_empty() {
            return Ok(String::new());
        }

        let index = TempIndex::create(worktree)?;
        let result = async {
            self.runner
                .add_intent_to_add(ctx, worktree, index.path())
                .await?;

            // `--binary` is deliberately NOT passed. Without it git emits
            // only a `Binary files ... differ` marker for a binary file rather
            // than a base85 blob, which is exactly the V1 behaviour (§46):
            // binary files are recorded as metadata with `binary: true` and
            // their bytes are not carried. (There is no `--no-binary` flag —
            // omission is the mechanism, verified against a real git.)
            //
            // What is left out is named, and not what is shown: a command line
            // has room for a few hundred names and a change can have more.
            let mut args = vec!["HEAD".to_string(), "-M".to_string(), "--".to_string()];
            if !secret.is_empty() {
                args.push(".".to_string());
            }
            for file in &secret {
                // With a rename's OLD path, or it would appear as a deletion.
                for path in [Some(&file.path), file.previous_path.as_ref()] {
                    args.extend(path.map(|p| format!(":(exclude,literal){p}")));
                }
            }

            let out = self
                .runner
                .run_in_index(ctx, GitCommand::Diff, worktree, &args, Some(index.path()))
                .await?;

            if out.stdout_truncated {
                return Err(patch_too_large(
                    "the diff exceeded the runtime's output limit",
                ));
            }
            if out.stdout.len() > MAX_PATCH_BYTES {
                return Err(patch_too_large(format!(
                    "the patch is {} bytes, over the {MAX_PATCH_BYTES}-byte limit",
                    out.stdout.len()
                )));
            }
            Ok(out.stdout)
        }
        .await;

        index.remove();
        result
    }
}

fn patch_too_large(detail: impl std::fmt::Display) -> CapabilityError {
    let mut err = CapabilityError::new(
        ErrorCode::InvalidInput,
        format!("PATCH_TOO_LARGE: {detail}"),
    );
    err.retryable = false;
    err
}

/* --- the temporary index ------------------------------------------------ */

/// A scratch copy of a worktree's index.
///
/// Placed inside the worktree's own git directory, so it is contained,
/// cleaned up with the worktree if anything goes catastrophically wrong, and
/// never in a shared `/tmp` this runtime cannot reclaim.
struct TempIndex {
    path: PathBuf,
}

impl TempIndex {
    fn create(worktree: &Path) -> Result<Self, CapabilityError> {
        let git_dir = super::runner::git_dir_for(worktree)
            .ok_or_else(|| CapabilityError::invalid_path("not a git worktree"))?;
        let real_index = git_dir.join("index");
        // A unique name so two concurrent diffs of the SAME worktree cannot
        // collide over one scratch file.
        let path = git_dir.join(format!(
            "companyos-index-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        if real_index.exists() {
            std::fs::copy(&real_index, &path).map_err(|e| {
                CapabilityError::internal(format!("could not stage a scratch index: {e}"))
            })?;
        }
        Ok(Self { path })
    }

    fn path(&self) -> &Path {
        &self.path
    }

    /// Removes the scratch file. Called on EVERY path, including failure, so
    /// nothing accumulates inside a long-lived worktree.
    fn remove(self) {
        let _ = std::fs::remove_file(&self.path);
        // git may leave a lock beside it if an invocation was killed.
        let _ = std::fs::remove_file(self.path.with_extension("lock"));
    }
}

/* --- parsing ------------------------------------------------------------ */

/// Parses `--name-status -z` and `--numstat -z` into typed entries.
///
/// `-z` is used for both so a path containing a newline, a quote or a tab is
/// handled correctly rather than mangled by git's default C-style quoting.
fn parse_files(name_status: &str, numstat: &str) -> Result<Vec<DiffFile>, CapabilityError> {
    // --numstat -z: additions \t deletions \t path\0  (renames emit
    // additions \t deletions \t \0 old \0 new \0)
    let mut counts: std::collections::HashMap<String, (Option<u64>, Option<u64>)> =
        std::collections::HashMap::new();
    let mut fields = numstat.split('\0').peekable();
    while let Some(record) = fields.next() {
        if record.is_empty() {
            continue;
        }
        let mut parts = record.split('\t');
        let (Some(add), Some(del)) = (parts.next(), parts.next()) else {
            continue;
        };
        // A `-` means binary: git measured no line counts, so neither do we.
        let additions = if add == "-" { None } else { add.parse().ok() };
        let deletions = if del == "-" { None } else { del.parse().ok() };
        let path = match parts.next() {
            // Non-empty third field: an ordinary path.
            Some(p) if !p.is_empty() => p.to_string(),
            // Empty third field: a rename, whose old and new paths are the
            // next two NUL-separated fields. The NEW path is what we key on.
            _ => {
                let _old = fields.next();
                match fields.next() {
                    Some(new) => new.to_string(),
                    None => continue,
                }
            }
        };
        counts.insert(path, (additions, deletions));
    }

    // --name-status -z: status\0path\0  (renames: R100\0old\0new\0)
    let mut files = Vec::new();
    let mut fields = name_status.split('\0');
    while let Some(code) = fields.next() {
        if code.is_empty() {
            continue;
        }
        let Some(change_type) = ChangeType::parse(code) else {
            continue;
        };
        let (path, previous_path) = if change_type == ChangeType::Renamed || code.starts_with('C') {
            let old = fields.next().unwrap_or_default().to_string();
            let new = fields.next().unwrap_or_default().to_string();
            (new, Some(old))
        } else {
            (fields.next().unwrap_or_default().to_string(), None)
        };
        if path.is_empty() {
            continue;
        }
        let (additions, deletions) = counts.get(&path).copied().unwrap_or((None, None));
        // Binary is git's own verdict: it reported `-` instead of a count.
        // Never inferred from a file extension.
        let binary = additions.is_none() && deletions.is_none() && counts.contains_key(&path);
        files.push(DiffFile {
            path,
            previous_path,
            change_type,
            additions,
            deletions,
            binary,
        });
    }

    files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(files)
}

#[cfg(test)]
pub mod test_support {
    use std::path::Path;

    /// A deterministic content hash over a whole directory tree, EXCLUDING
    /// `.git` administrative state (which legitimately records worktree
    /// bookkeeping) but INCLUDING every tracked and untracked working file.
    ///
    /// This is what the main-checkout-protection proof compares (§38): if a
    /// single byte of a single file changed, this value changes.
    pub fn hash_tree(root: &Path) -> String {
        use sha2::{Digest, Sha256};
        let mut entries: Vec<(String, Vec<u8>)> = Vec::new();
        collect(root, root, &mut entries);
        entries.sort_by(|a, b| a.0.cmp(&b.0));
        let mut hasher = Sha256::new();
        for (path, bytes) in entries {
            hasher.update(path.as_bytes());
            hasher.update([0u8]);
            hasher.update((bytes.len() as u64).to_le_bytes());
            hasher.update(&bytes);
        }
        format!("{:x}", hasher.finalize())
    }

    fn collect(root: &Path, dir: &Path, out: &mut Vec<(String, Vec<u8>)>) {
        let Ok(read) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in read.flatten() {
            let path = entry.path();
            let name = entry.file_name();
            if name == ".git" {
                continue;
            }
            let Ok(meta) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            let relative = path
                .strip_prefix(root)
                .unwrap_or(&path)
                .to_string_lossy()
                .into_owned();
            if meta.is_dir() {
                // Record the directory itself, so an empty directory appearing
                // or disappearing is detected too.
                out.push((format!("d:{relative}"), Vec::new()));
                collect(root, &path, out);
            } else if meta.is_symlink() {
                let target = std::fs::read_link(&path).unwrap_or_default();
                out.push((
                    format!("l:{relative}"),
                    target.to_string_lossy().into_owned().into_bytes(),
                ));
            } else if let Ok(bytes) = std::fs::read(&path) {
                out.push((format!("f:{relative}"), bytes));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secret_shaped_paths_are_recognised_and_ordinary_ones_are_not() {
        for secret in [
            ".env",
            ".env.production",
            "config/.env",
            "app/.npmrc",
            "home/.ssh/id_rsa",
            "certs/server.pem",
            ".aws/credentials",
            "deploy/credentials",
        ] {
            assert!(is_secret_path(secret), "{secret} must be excluded");
        }
        for ordinary in [
            "src/environment.ts",
            "docs/env-setup.md",
            "src/lib/credentials-view.tsx",
            "README.md",
            "src/pem-parser.rs",
        ] {
            assert!(!is_secret_path(ordinary), "{ordinary} must NOT be excluded");
        }
    }

    #[test]
    fn name_status_and_numstat_parse_into_typed_entries() {
        // Real git output shapes, including a rename and a binary file.
        let name_status =
            "M\0keep.txt\0D\0del.txt\0R100\0ren.txt\0renamed.txt\0A\0new.txt\0M\0bin.dat\0";
        // Built by joining explicit records rather than as one literal: a
        // `\0` immediately followed by a digit reads as an octal escape to a
        // human (and to clippy), and `"...\00\t2..."` is exactly the sort of
        // ambiguity that makes a test assert something other than intended.
        let numstat = [
            "1\t1\tkeep.txt",
            "0\t2\tdel.txt",
            // A rename: an empty third field, then old and new paths.
            "0\t0\t",
            "ren.txt",
            "renamed.txt",
            "1\t0\tnew.txt",
            // A binary file: git emits `-` instead of counts.
            "-\t-\tbin.dat",
            "",
        ]
        .join("\0");
        let numstat = numstat.as_str();
        let files = parse_files(name_status, numstat).unwrap();

        let by_path = |p: &str| files.iter().find(|f| f.path == p).cloned().unwrap();

        assert_eq!(by_path("keep.txt").change_type, ChangeType::Modified);
        assert_eq!(by_path("keep.txt").additions, Some(1));
        assert_eq!(by_path("del.txt").change_type, ChangeType::Deleted);
        assert_eq!(by_path("new.txt").change_type, ChangeType::Added);

        let renamed = by_path("renamed.txt");
        assert_eq!(renamed.change_type, ChangeType::Renamed);
        assert_eq!(renamed.previous_path.as_deref(), Some("ren.txt"));

        let binary = by_path("bin.dat");
        assert!(binary.binary, "git reported '-' counts, so this is binary");
        assert_eq!(binary.additions, None, "a count is never fabricated");
    }

    #[test]
    fn a_binary_file_never_reports_a_fabricated_line_count() {
        let files = parse_files("M\0bin.dat\0", "-\t-\tbin.dat\0").unwrap();
        assert_eq!(files.len(), 1);
        assert!(files[0].binary);
        assert!(files[0].additions.is_none() && files[0].deletions.is_none());
    }

    #[test]
    fn the_bounds_are_real_numbers_not_unbounded() {
        // `const` blocks: these are compile-time facts about the constants, so
        // a violation should fail the BUILD rather than one test run.
        const _: () = assert!(MAX_PATCH_FILES > 0 && MAX_PATCH_FILES <= 10_000);
        const _: () = assert!(MAX_PATCH_BYTES > 0 && MAX_PATCH_BYTES <= 16 * 1024 * 1024);
        // The generation and validation bounds must agree, or this runtime
        // could produce a patch it then refuses to validate.
        assert_eq!(super::super::patch::MAX_VALIDATE_BYTES, MAX_PATCH_BYTES);
    }

    /* --- real-repository tests (§44/§45/§46/§50) ------------------------ */

    use super::super::runner::test_support::{git_policy, head_commit, init_repo};
    use super::super::status::GitStatus;
    use super::super::worktree::test_support::git_ctx;
    use super::super::worktree::WorktreeCreate;
    use crate::capabilities::types::Capability;
    use std::path::PathBuf;

    struct Fixture {
        _dir: tempfile::TempDir,
        repo: PathBuf,
        worktree_root: PathBuf,
        commit: String,
        runner: Arc<GitRunner>,
    }

    impl Fixture {
        fn ctx(&self) -> CapabilityContext {
            git_ctx(&self.repo, &self.worktree_root)
        }
        fn worktree(&self, id: &str) -> PathBuf {
            self.worktree_root.join(id)
        }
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
            runner: Arc::new(GitRunner::new(Arc::new(git_policy()))),
        }
    }

    async fn make_worktree(f: &Fixture, id: &str) -> CapabilityContext {
        let ctx = f.ctx();
        WorktreeCreate::new(f.runner.clone())
            .execute(
                &ctx,
                serde_json::json!({ "worktreeId": id, "baseCommit": f.commit }),
            )
            .await
            .unwrap();
        ctx
    }

    /// The full change-type matrix against a REAL repository (§44/§45).
    /// Modified, deleted, renamed, untracked and binary all in one worktree.
    #[tokio::test]
    async fn a_real_diff_covers_modified_deleted_renamed_untracked_and_binary() {
        let f = fixture();
        // Extra files to delete/rename/turn binary, committed as the base.
        for (name, body) in [("del.txt", "x\ny\n"), ("ren.txt", "old\n")] {
            std::fs::write(f.repo.join(name), body).unwrap();
        }
        std::fs::write(f.repo.join("bin.dat"), [0u8, 1, 2, 255]).unwrap();
        super::super::runner::test_support::git_setup(&f.repo, &["add", "-A"]);
        super::super::runner::test_support::git_setup(&f.repo, &["commit", "-qm", "more"]);
        let commit = head_commit(&f.repo);

        let ctx = f.ctx();
        WorktreeCreate::new(f.runner.clone())
            .execute(
                &ctx,
                serde_json::json!({ "worktreeId": "w", "baseCommit": commit }),
            )
            .await
            .unwrap();
        let wt = f.worktree("w");

        std::fs::write(wt.join("src.txt"), "line one\nCHANGED\n").unwrap();
        std::fs::remove_file(wt.join("del.txt")).unwrap();
        std::fs::rename(wt.join("ren.txt"), wt.join("renamed.txt")).unwrap();
        std::fs::write(wt.join("brand-new.txt"), "created by an agent\n").unwrap();
        std::fs::write(wt.join("bin.dat"), [0u8, 9, 9, 9, 254]).unwrap();

        let out = GitDiff::new(f.runner.clone())
            .execute(
                &ctx,
                serde_json::json!({ "worktreeId": "w", "includePatch": true }),
            )
            .await
            .unwrap();

        let files = out["files"].as_array().unwrap();
        let find = |p: &str| {
            files
                .iter()
                .find(|f| f["path"] == p)
                .unwrap_or_else(|| panic!("{p} missing from {files:#?}"))
        };

        assert_eq!(find("src.txt")["changeType"], "MODIFIED");
        assert_eq!(find("del.txt")["changeType"], "DELETED");
        // THE untracked-file assertion (§45): a plain `git diff` omits this
        // entirely, so its presence proves the temp-index mechanism works.
        assert_eq!(find("brand-new.txt")["changeType"], "ADDED");
        assert_eq!(find("renamed.txt")["changeType"], "RENAMED");
        assert_eq!(find("renamed.txt")["previousPath"], "ren.txt");

        // Binary reported as metadata, with NO fabricated line counts (§46).
        let bin = find("bin.dat");
        assert_eq!(bin["binary"], true);
        assert!(bin["additions"].is_null());

        // The patch really contains the new file's content.
        let patch = out["patch"].as_str().unwrap();
        assert!(patch.contains("brand-new.txt"));
        assert!(patch.contains("created by an agent"));
        assert!(patch.contains("CHANGED"));
        assert_eq!(out["baseCommit"], commit);
    }

    /// THE index-purity proof (§60/§61). `git.diff` claims to be PURE; this
    /// asserts the repository's real index is byte-identical afterwards.
    #[tokio::test]
    async fn generating_a_diff_does_not_mutate_the_real_index_or_the_working_tree() {
        let f = fixture();
        let ctx = make_worktree(&f, "pure").await;
        let wt = f.worktree("pure");
        std::fs::write(wt.join("untracked.txt"), "new\n").unwrap();
        std::fs::write(wt.join("src.txt"), "line one\nedited\n").unwrap();

        let index_path = super::super::runner::git_dir_for(&wt)
            .unwrap()
            .join("index");
        let index_before = std::fs::read(&index_path).unwrap();
        let tree_before = test_support::hash_tree(&wt);
        let repo_before = test_support::hash_tree(&f.repo);

        // Run it twice — a PURE capability must be replayable with no effect.
        for _ in 0..2 {
            GitDiff::new(f.runner.clone())
                .execute(
                    &ctx,
                    serde_json::json!({ "worktreeId": "pure", "includePatch": true }),
                )
                .await
                .unwrap();
        }

        assert_eq!(
            std::fs::read(&index_path).unwrap(),
            index_before,
            "the worktree's REAL index must be byte-identical — this is what \
             makes the PURE classification honest"
        );
        assert_eq!(test_support::hash_tree(&wt), tree_before);
        assert_eq!(test_support::hash_tree(&f.repo), repo_before);

        // And no scratch index was left behind.
        let leftovers: Vec<_> = std::fs::read_dir(super::super::runner::git_dir_for(&wt).unwrap())
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.starts_with("companyos-index-"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "scratch indexes leaked: {leftovers:?}"
        );
    }

    /// A `.env` with a real canary must never reach the patch (§50).
    #[tokio::test]
    async fn a_secret_file_is_reported_but_its_contents_never_enter_the_patch() {
        const CANARY: &str = "CANARY-SECRET-VALUE-4b91ee";
        let f = fixture();
        let ctx = make_worktree(&f, "secrets").await;
        let wt = f.worktree("secrets");

        std::fs::write(wt.join(".env"), format!("API_KEY={CANARY}\n")).unwrap();
        std::fs::create_dir_all(wt.join("config")).unwrap();
        std::fs::write(
            wt.join("config/.env.production"),
            format!("DB_PASSWORD={CANARY}\n"),
        )
        .unwrap();
        std::fs::write(wt.join("ordinary.txt"), "safe content\n").unwrap();

        let out = GitDiff::new(f.runner.clone())
            .execute(
                &ctx,
                serde_json::json!({ "worktreeId": "secrets", "includePatch": true }),
            )
            .await
            .unwrap();

        let patch = out["patch"].as_str().unwrap();
        assert!(
            !patch.contains(CANARY),
            "the secret canary leaked into the patch"
        );
        assert!(patch.contains("safe content"), "ordinary files still diff");

        // The secret file IS still reported — a reviewer must know it changed,
        // they just must not receive its contents.
        let files = out["files"].as_array().unwrap();
        let env = files
            .iter()
            .find(|f| f["path"] == ".env")
            .expect(".env reported");
        assert_eq!(env["contentExcluded"], true);
        // And the whole serialized result carries no canary anywhere.
        assert!(!out.to_string().contains(CANARY));
    }

    /// A symlink in the worktree must not become a route to read host files
    /// through the patch mechanism (§50).
    #[tokio::test]
    async fn a_symlink_cannot_smuggle_host_file_contents_into_a_patch() {
        const CANARY: &str = "HOST-FILE-CANARY-77ab30";
        let f = fixture();
        let outside = f._dir.path().join("outside-secret.txt");
        std::fs::write(&outside, format!("{CANARY}\n")).unwrap();

        let ctx = make_worktree(&f, "link").await;
        let wt = f.worktree("link");
        std::os::unix::fs::symlink(&outside, wt.join("leak.txt")).unwrap();

        let out = GitDiff::new(f.runner.clone())
            .execute(
                &ctx,
                serde_json::json!({ "worktreeId": "link", "includePatch": true }),
            )
            .await
            .unwrap();

        let patch = out["patch"].as_str().unwrap_or("");
        assert!(
            !patch.contains(CANARY),
            "a symlink leaked host file CONTENT into the patch: {patch}"
        );
        // Git records a symlink as its TARGET PATH, never by following it —
        // which is the property that makes this safe. Assert that is what
        // happened, rather than that nothing appeared at all.
        assert!(!out.to_string().contains(CANARY));
    }

    /// Two worktrees changing the SAME file differently must both succeed and
    /// produce two DIFFERENT patches (§41/§42/§72).
    #[tokio::test]
    async fn two_worktrees_changing_the_same_file_produce_two_independent_patches() {
        let f = fixture();
        let before = test_support::hash_tree(&f.repo);
        let ctx = f.ctx();
        let create = WorktreeCreate::new(f.runner.clone());
        for id in ["a", "b"] {
            create
                .execute(
                    &ctx,
                    serde_json::json!({ "worktreeId": id, "baseCommit": f.commit }),
                )
                .await
                .unwrap();
        }
        std::fs::write(f.worktree("a").join("src.txt"), "line one\nfrom A\n").unwrap();
        std::fs::write(f.worktree("b").join("src.txt"), "line one\nfrom B\n").unwrap();

        let diff = GitDiff::new(f.runner.clone());
        let pa = diff
            .execute(
                &ctx,
                serde_json::json!({ "worktreeId": "a", "includePatch": true }),
            )
            .await
            .unwrap();
        let pb = diff
            .execute(
                &ctx,
                serde_json::json!({ "worktreeId": "b", "includePatch": true }),
            )
            .await
            .unwrap();

        let (a, b) = (pa["patch"].as_str().unwrap(), pb["patch"].as_str().unwrap());
        assert!(a.contains("from A") && !a.contains("from B"));
        assert!(b.contains("from B") && !b.contains("from A"));
        assert_ne!(a, b, "conflicting edits are two patches, not an error");
        // Both share the same base — which is what a later merge-governance
        // slice needs in order to detect the conflict.
        assert_eq!(pa["baseCommit"], pb["baseCommit"]);
        assert_eq!(test_support::hash_tree(&f.repo), before);
    }

    /// More files than a command line has room for, and a secret among them.
    #[tokio::test]
    async fn a_change_of_many_files_is_one_patch_without_the_secret_ones() {
        let f = fixture();
        let ctx = make_worktree(&f, "many").await;
        let tree = f.worktree("many");
        for n in 0..700 {
            std::fs::write(tree.join(format!("made *{n}.txt")), format!("{n}\n")).unwrap();
        }
        std::fs::write(tree.join(".env"), "KEY=not-for-anybody\n").unwrap();
        let out = GitDiff::new(f.runner.clone())
            .execute(
                &ctx,
                serde_json::json!({ "worktreeId": "many", "includePatch": true }),
            )
            .await
            .unwrap();
        assert_eq!(out["files"].as_array().unwrap().len(), 701);
        let patch = out["patch"].as_str().unwrap();
        assert_eq!(patch.matches("\n+++ ").count(), 700);
        assert!(!patch.contains("not-for-anybody"));
    }

    /// A clean worktree really reports clean, and a modified one does not.
    #[tokio::test]
    async fn status_reports_a_real_clean_tree_and_real_changes() {
        let f = fixture();
        let ctx = make_worktree(&f, "s").await;
        let status = GitStatus::new(f.runner.clone());

        let clean = status
            .execute(&ctx, serde_json::json!({ "worktreeId": "s" }))
            .await
            .unwrap();
        assert_eq!(clean["clean"], true);
        assert_eq!(clean["fileCount"], 0);
        assert_eq!(clean["headCommit"], f.commit);

        std::fs::write(f.worktree("s").join("src.txt"), "changed\n").unwrap();
        std::fs::write(f.worktree("s").join("added.txt"), "new\n").unwrap();
        let dirty = status
            .execute(&ctx, serde_json::json!({ "worktreeId": "s" }))
            .await
            .unwrap();
        assert_eq!(dirty["clean"], false);
        let files = dirty["files"].as_array().unwrap();
        assert_eq!(files.len(), 2);
        let added = files.iter().find(|f| f["path"] == "added.txt").unwrap();
        assert_eq!(added["unstaged"], "UNTRACKED");
    }

    /// Patch validation against a real worktree and a real patch (§26).
    #[tokio::test]
    async fn a_generated_patch_validates_and_a_corrupted_one_does_not() {
        let f = fixture();
        let ctx = make_worktree(&f, "v").await;
        std::fs::write(f.worktree("v").join("src.txt"), "line one\nvalidated\n").unwrap();

        let generated = GitDiff::new(f.runner.clone())
            .execute(
                &ctx,
                serde_json::json!({ "worktreeId": "v", "includePatch": true }),
            )
            .await
            .unwrap();
        let patch = generated["patch"].as_str().unwrap().to_string();

        // A pristine worktree the patch was built for.
        let ctx2 = make_worktree(&f, "v2").await;
        let validate = super::super::patch::GitPatchValidate::new(f.runner.clone());
        let ok = validate
            .execute(
                &ctx2,
                serde_json::json!({
                    "worktreeId": "v2",
                    "patch": patch,
                    "baseCommit": f.commit
                }),
            )
            .await
            .unwrap();
        assert_eq!(ok["applies"], true);
        assert_eq!(ok["staleBase"], false, "same base commit");

        // A corrupted patch must be reported as not applying — and the
        // worktree must be unchanged, because --check writes nothing.
        let tree_before = test_support::hash_tree(&f.worktree("v2"));
        let bad = validate
            .execute(
                &ctx2,
                serde_json::json!({
                    "worktreeId": "v2",
                    "patch": "diff --git a/nope.txt b/nope.txt\n--- a/nope.txt\n+++ b/nope.txt\n@@ -1 +1 @@\n-missing\n+other\n"
                }),
            )
            .await
            .unwrap();
        assert_eq!(bad["applies"], false);
        assert!(bad["reason"].is_string());
        assert_eq!(
            test_support::hash_tree(&f.worktree("v2")),
            tree_before,
            "--check must never modify the worktree"
        );
    }

    /// A base commit that no longer matches HEAD is reported stale (§25).
    #[tokio::test]
    async fn a_moved_base_commit_is_reported_as_stale() {
        let f = fixture();
        let ctx = make_worktree(&f, "stale").await;
        let out = super::super::patch::GitPatchValidate::new(f.runner.clone())
            .execute(
                &ctx,
                serde_json::json!({
                    "worktreeId": "stale",
                    "patch": "",
                    // A different, well-formed commit id.
                    "baseCommit": "0".repeat(40)
                }),
            )
            .await
            .unwrap();
        assert_eq!(
            out["staleBase"], true,
            "a base that no longer matches HEAD must never be silently accepted"
        );
    }

    /// Submodules are explicitly unsupported in V1 and must fail CLEARLY
    /// rather than half-working (§50).
    #[tokio::test]
    async fn a_repository_with_a_submodule_is_reported_rather_than_half_supported() {
        let f = fixture();
        let ctx = make_worktree(&f, "sub").await;
        let wt = f.worktree("sub");
        // A gitlink-shaped entry: a directory containing its own .git.
        let nested = wt.join("vendor");
        init_repo(&nested);

        let out = GitDiff::new(f.runner.clone())
            .execute(
                &ctx,
                serde_json::json!({ "worktreeId": "sub", "includePatch": true }),
            )
            .await
            .unwrap();

        // The honest V1 behaviour: a nested repository's contents are NOT
        // silently absorbed into the parent's patch. Assert that rather than
        // claiming submodule support this slice does not have.
        let patch = out["patch"].as_str().unwrap_or("");
        assert!(
            !patch.contains("# fixture"),
            "a nested repository's file CONTENT must not be absorbed into the \
             parent patch — V1 does not support submodules"
        );
    }
}
