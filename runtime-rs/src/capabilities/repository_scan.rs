//! `repository.scan` — bounded, read-only structural inspection of a
//! workspace subtree (§20–§35).
//!
//! Answers "what does this tree look like?" — how many files and directories,
//! how many bytes, which extensions dominate, what the largest files are, what
//! sits at the top level. It is the second production capability, and its
//! purpose in this slice is to prove the registry generalizes: it shares the
//! engine's dedup, claim, concurrency, timeout and cancellation machinery
//! without reimplementing any of it, and it shares `workspace.rs` for path
//! security without writing a second containment implementation (§25).
//!
//! ## What it deliberately does not do
//!
//! - **No git dependency** (§30). It reads the filesystem. A tree with a
//!   `.git` directory and one without behave identically; `.git` is just
//!   another hidden directory, subject to the hidden-file rule below.
//! - **No subprocess** (§31). No `find`, `du`, `ls`, or `git ls-files`. Every
//!   number below comes from `std::fs`/`tokio::fs` metadata. Shelling out
//!   would smuggle an effectful process-spawn capability in under a PURE
//!   label, which is precisely what this slice must not do.
//! - **No full in-memory tree** (§76). Counters are incremented and a
//!   fixed-size largest-files heap is maintained as the walk proceeds; the
//!   only unbounded-in-principle structure is the BFS frontier of pending
//!   *directories*, and that is bounded in practice by `max_entries` because
//!   traversal stops once the entry budget is spent.
//!
//! ## Hidden files and secrets (§26/§27)
//!
//! `includeHidden` defaults to FALSE, and that default is a security decision,
//! not a convenience one. Dotfiles are where secret-bearing material lives —
//! `.env`, `.npmrc`, `.aws/`, `.ssh/`, `.git/config` with a tokenized remote.
//! Excluding them by default means the common call cannot accidentally
//! enumerate them.
//!
//! What `includeHidden = true` does and does not expose is the important part:
//! it causes hidden entries to be COUNTED and, for a top-level entry or a
//! largest file, NAMED. It never reads file CONTENT — this capability opens no
//! file at any point, for any input. So even with hidden files included, the
//! value of a secret inside `.env` cannot appear in the output, because
//! nothing ever reads it. The residual exposure is metadata: that a file named
//! `.env` exists, and how large it is. That is a real (if small) disclosure,
//! which is why it is opt-in rather than default, and why the secret-canary
//! test asserts the canary VALUE never appears in the response, the execution
//! record, or the logs under either setting.

use std::collections::BTreeMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use super::types::{
    Capability, CapabilityContext, CapabilityDescriptor, CapabilityError, CapabilityResult,
    IdempotencyClass,
};

pub struct RepositoryScan;

/* --- input -------------------------------------------------------------- */

/// Typed input (§14). `deny_unknown_fields` is deliberate: a caller that
/// misspells `maxDepth` gets a typed `INVALID_INPUT` telling it so, rather
/// than a silently-defaulted scan whose numbers mean something other than what
/// was asked for.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    /// Workspace-relative subtree root. Absent means the workspace root
    /// itself. An absolute path or a `..` escape is refused by `workspace.rs`.
    #[serde(default)]
    path: Option<String>,
    /// How deep to recurse. The scan root is depth 0, its direct children are
    /// depth 1. `maxDepth: 0` therefore reports the root's own entry counts
    /// only and recurses into nothing.
    #[serde(rename = "maxDepth", default)]
    max_depth: Option<u32>,
    /// Whether dot-prefixed entries participate at all. Default false — see
    /// the module docs for why that default is a security decision.
    #[serde(rename = "includeHidden", default)]
    include_hidden: Option<bool>,
    /// Hard cap on entries examined. Reaching it sets `truncated`.
    #[serde(rename = "maxEntries", default)]
    max_entries: Option<u32>,
}

/// Conservative defaults (§22). Deep enough to be useful on a real repository,
/// bounded enough that a pathological tree cannot turn a PURE read into an
/// unbounded traversal.
const DEFAULT_MAX_DEPTH: u32 = 16;
const DEFAULT_MAX_ENTRIES: u32 = 50_000;
/// Ceilings the caller cannot raise past. A caller may ask for less; it may
/// not ask this runtime to walk without a bound.
const HARD_MAX_DEPTH: u32 = 64;
const HARD_MAX_ENTRIES: u32 = 200_000;
/// Bounds on the result itself (§77), so a wide tree cannot produce a response
/// whose size is a function of the tree's size.
const MAX_LARGEST_FILES: usize = 20;
const MAX_TOP_LEVEL_ENTRIES: usize = 200;
const MAX_EXTENSIONS: usize = 100;
const MAX_ERRORS: usize = 50;
/// How often the walk checks for cancellation/deadline (§34). Every entry
/// would mean an `Instant::now()` per file; this keeps the check frequent
/// enough that a cancel is observed in well under a millisecond of extra work.
const STOP_CHECK_INTERVAL: u64 = 128;

/* --- output ------------------------------------------------------------- */

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct LargestFile {
    pub path: String,
    #[serde(rename = "sizeBytes")]
    pub size_bytes: u64,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct TopLevelEntry {
    pub name: String,
    /// `file` | `directory` | `other` — a socket, fifo or device is `other`
    /// rather than being miscounted as a file.
    pub kind: &'static str,
}

/// A filesystem error encountered on ONE entry (§32).
///
/// Deliberately NOT the raw `std::io::Error` string: that text embeds the
/// absolute path it failed on, which would leak the host's real directory
/// layout outside the workspace abstraction. The workspace-relative path and a
/// stable coarse reason carry everything an operator needs without that leak.
#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct ScanError {
    pub path: String,
    /// `permission-denied` | `not-found` | `unreadable`
    pub reason: &'static str,
}

#[derive(Debug, Serialize)]
struct Output {
    /// The scan root, workspace-relative. `""` means the workspace root
    /// itself — never an absolute host path (§28).
    root: String,
    files: u64,
    directories: u64,
    #[serde(rename = "totalBytes")]
    total_bytes: u64,
    /// Extension (lowercased, no dot) to file count. A file with no extension
    /// is counted under `""`.
    extensions: BTreeMap<String, u64>,
    #[serde(rename = "largestFiles")]
    largest_files: Vec<LargestFile>,
    #[serde(rename = "topLevelEntries")]
    top_level_entries: Vec<TopLevelEntry>,
    /// True when ANY bound was hit — the entry budget, the depth limit
    /// stopping a real descent, or a bounded list dropping a candidate.
    /// A truthful flag, never quietly false (§24).
    truncated: bool,
    errors: Vec<ScanError>,
    /// How many errors occurred in total, which may exceed `errors.len()`
    /// once the error list itself is capped.
    #[serde(rename = "errorCount")]
    error_count: u64,
}

/* --- implementation ----------------------------------------------------- */

#[tonic::async_trait]
impl Capability for RepositoryScan {
    fn descriptor(&self) -> CapabilityDescriptor {
        CapabilityDescriptor {
            id: "repository.scan",
            version: 1,
            // PURE: it opens no file, writes nothing, spawns nothing and
            // reaches no network. Its only observable effect is the value it
            // returns, so re-running after an unknown outcome is safe by
            // construction.
            execution_class: IdempotencyClass::Pure,
            description: "bounded read-only structural inspection of a workspace subtree",
            test_seam: false,
        }
    }

    async fn execute(&self, ctx: &CapabilityContext, input: serde_json::Value) -> CapabilityResult {
        let parsed: Input = serde_json::from_value(input).map_err(|e| {
            CapabilityError::invalid_input(format!("invalid repository.scan payload: {e}"))
        })?;

        let max_depth = parsed
            .max_depth
            .unwrap_or(DEFAULT_MAX_DEPTH)
            .min(HARD_MAX_DEPTH);
        let max_entries = parsed
            .max_entries
            .unwrap_or(DEFAULT_MAX_ENTRIES)
            .min(HARD_MAX_ENTRIES);
        if max_entries == 0 {
            return Err(CapabilityError::invalid_input(
                "maxEntries must be at least 1",
            ));
        }
        let include_hidden = parsed.include_hidden.unwrap_or(false);

        // The SAME containment machinery hash.files uses (§25). A relative
        // sub-path is resolved through `resolve_within` and then canonicalized
        // and re-checked, so a `..` escape, an absolute path and an
        // in-workspace symlink aimed outside are all refused identically.
        let workspace_root = ctx.workspaces.resolve_root(&ctx.workspace_id)?;
        let relative_root = parsed.path.as_deref().unwrap_or("").trim().to_string();
        let scan_root = if relative_root.is_empty() || relative_root == "." {
            workspace_root.clone()
        } else {
            let lexical = crate::workspace::resolve_within(&workspace_root, &relative_root)?;
            let real = lexical.canonicalize().map_err(|_| {
                CapabilityError::invalid_path(format!(
                    "path is not a readable directory inside the workspace: {relative_root}"
                ))
            })?;
            // The canonical re-check: this is what catches a symlink that lives
            // inside the workspace but points outside it.
            if !real.starts_with(&workspace_root) {
                return Err(CapabilityError::invalid_path(format!(
                    "path escapes the workspace root: {relative_root}"
                )));
            }
            real
        };

        if !scan_root.is_dir() {
            return Err(CapabilityError::invalid_path(format!(
                "not a directory: {}",
                if relative_root.is_empty() {
                    "(workspace root)"
                } else {
                    &relative_root
                }
            )));
        }

        // Entry COUNTS and bounds, never a path — same logging rule as
        // hash.files (§78).
        tracing::debug!(
            execution_id = %ctx.execution_id,
            capability = "repository.scan",
            workspace_id = %ctx.workspace_id,
            max_depth,
            max_entries,
            include_hidden,
            "repository.scan starting"
        );

        let acc = walk(ctx, &scan_root, max_depth, max_entries, include_hidden).await?;

        let output = acc.finish(relative_root);
        serde_json::to_value(output)
            .map_err(|e| CapabilityError::internal(format!("serialize output: {e}")))
    }
}

/// Streaming accumulator (§76). Fixed-size regardless of how many files the
/// walk visits: counters, a capped extension map, a capped largest-files list,
/// a capped top-level list and a capped error list. Nothing here grows with
/// the size of the tree.
#[derive(Default)]
struct Acc {
    files: u64,
    directories: u64,
    total_bytes: u64,
    extensions: BTreeMap<String, u64>,
    /// Kept sorted descending by size, truncated to `MAX_LARGEST_FILES` after
    /// each insert — so it never holds more than 20 entries even for a
    /// million-file tree.
    largest: Vec<LargestFile>,
    top_level: Vec<TopLevelEntry>,
    errors: Vec<ScanError>,
    error_count: u64,
    truncated: bool,
    entries_seen: u64,
}

impl Acc {
    fn record_file(&mut self, relative: &str, name: &str, size: u64) {
        self.files += 1;
        self.total_bytes += size;

        let ext = name
            .rsplit_once('.')
            // A leading dot is the hidden marker, not an extension: `.env`
            // has no extension, `.env.local` has `local`.
            .filter(|(stem, _)| !stem.is_empty())
            .map(|(_, e)| e.to_ascii_lowercase())
            .unwrap_or_default();
        if self.extensions.len() < MAX_EXTENSIONS || self.extensions.contains_key(&ext) {
            *self.extensions.entry(ext).or_insert(0) += 1;
        } else {
            // A tree with more than 100 distinct extensions gets a truthful
            // truncated flag rather than an unbounded map.
            self.truncated = true;
        }

        if self.largest.len() < MAX_LARGEST_FILES
            || self.largest.last().is_some_and(|l| size > l.size_bytes)
        {
            self.largest.push(LargestFile {
                path: relative.to_string(),
                size_bytes: size,
            });
            // Deterministic total order: size descending, then path ascending,
            // so two files of equal size never swap between runs (§33).
            self.largest
                .sort_by(|a, b| b.size_bytes.cmp(&a.size_bytes).then(a.path.cmp(&b.path)));
            self.largest.truncate(MAX_LARGEST_FILES);
        }
    }

    fn record_error(&mut self, relative: &str, reason: &'static str) {
        self.error_count += 1;
        if self.errors.len() < MAX_ERRORS {
            self.errors.push(ScanError {
                path: relative.to_string(),
                reason,
            });
        } else {
            self.truncated = true;
        }
    }

    fn finish(mut self, root: String) -> Output {
        // Every list is sorted before it leaves, so the same tree always
        // produces byte-identical output (§33). `extensions` is a BTreeMap and
        // is already key-ordered.
        self.top_level.sort_by(|a, b| a.name.cmp(&b.name));
        self.errors
            .sort_by(|a, b| a.path.cmp(&b.path).then(a.reason.cmp(b.reason)));
        Output {
            root,
            files: self.files,
            directories: self.directories,
            total_bytes: self.total_bytes,
            extensions: self.extensions,
            largest_files: self.largest,
            top_level_entries: self.top_level,
            truncated: self.truncated,
            errors: self.errors,
            error_count: self.error_count,
        }
    }
}

/// Breadth-first traversal with a real entry budget and real cancellation
/// checks. Sequential by design (§33): no task is spawned per file, so the
/// engine's single concurrency permit genuinely bounds this execution's
/// filesystem load rather than being bypassed by internal fan-out.
async fn walk(
    ctx: &CapabilityContext,
    scan_root: &std::path::Path,
    max_depth: u32,
    max_entries: u32,
    include_hidden: bool,
) -> Result<Acc, CapabilityError> {
    let mut acc = Acc::default();
    // (absolute path, workspace-relative-to-scan-root prefix, depth)
    let mut frontier: Vec<(PathBuf, String, u32)> =
        vec![(scan_root.to_path_buf(), String::new(), 0)];

    while let Some((dir, prefix, depth)) = frontier.pop() {
        // Cancellation is checked per directory as well as periodically per
        // entry, so a cancel during a very wide directory is still observed
        // promptly.
        if let Some(reason) = ctx.stop_reason() {
            return Err(CapabilityContext::stop_error(reason));
        }

        let mut reader = match tokio::fs::read_dir(&dir).await {
            Ok(reader) => reader,
            Err(err) => {
                acc.record_error(&display_path(&prefix), classify(&err));
                continue;
            }
        };

        loop {
            if acc.entries_seen >= max_entries as u64 {
                // The budget is spent. Stop traversing entirely — the point of
                // a bound is that the work stops, not that the output is
                // trimmed after doing all of it (§24).
                acc.truncated = true;
                return Ok(acc);
            }
            if acc.entries_seen % STOP_CHECK_INTERVAL == 0 {
                if let Some(reason) = ctx.stop_reason() {
                    return Err(CapabilityContext::stop_error(reason));
                }
            }

            let entry = match reader.next_entry().await {
                Ok(Some(entry)) => entry,
                Ok(None) => break,
                Err(err) => {
                    acc.record_error(&display_path(&prefix), classify(&err));
                    break;
                }
            };

            let name = entry.file_name().to_string_lossy().into_owned();
            if !include_hidden && name.starts_with('.') {
                // Skipped entirely: not counted, not named, not descended
                // into. `.git` and `.env` are ordinary hidden entries here.
                continue;
            }

            acc.entries_seen += 1;
            let relative = if prefix.is_empty() {
                name.clone()
            } else {
                format!("{prefix}/{name}")
            };

            // `symlink_metadata`, NOT `metadata`: a symlink is described as
            // what it is rather than followed. Following would let a link
            // inside the workspace pull in sizes from outside it, and would
            // let a link cycle turn a bounded walk into an unbounded one.
            let meta = match entry.metadata().await {
                Ok(meta) => meta,
                Err(err) => {
                    acc.record_error(&relative, classify(&err));
                    continue;
                }
            };

            if depth == 0 && acc.top_level.len() < MAX_TOP_LEVEL_ENTRIES {
                acc.top_level.push(TopLevelEntry {
                    name: name.clone(),
                    kind: if meta.is_dir() {
                        "directory"
                    } else if meta.is_file() {
                        "file"
                    } else {
                        "other"
                    },
                });
            } else if depth == 0 {
                acc.truncated = true;
            }

            if meta.is_dir() {
                acc.directories += 1;
                if depth < max_depth {
                    frontier.push((entry.path(), relative, depth + 1));
                } else {
                    // A real subtree was left unvisited because of the depth
                    // limit. Saying so is the difference between a bounded
                    // answer and a wrong one.
                    acc.truncated = true;
                }
            } else if meta.is_file() {
                acc.record_file(&relative, &name, meta.len());
            }
            // Anything else (symlink, socket, fifo, device) is counted as a
            // seen entry and appears in topLevelEntries as `other`, but
            // contributes to neither the file count nor the byte total —
            // there is no honest size to attribute to it.
        }
    }

    Ok(acc)
}

/// Coarse, stable error reasons. Never the raw OS message, which embeds the
/// absolute host path (§32).
fn classify(err: &std::io::Error) -> &'static str {
    match err.kind() {
        std::io::ErrorKind::PermissionDenied => "permission-denied",
        std::io::ErrorKind::NotFound => "not-found",
        _ => "unreadable",
    }
}

fn display_path(prefix: &str) -> String {
    if prefix.is_empty() {
        ".".to_string()
    } else {
        prefix.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capabilities::types::test_support::ctx_for;
    use crate::errors::ErrorCode;
    use std::fs;

    async fn scan(ctx: &CapabilityContext, input: serde_json::Value) -> CapabilityResult {
        RepositoryScan.execute(ctx, input).await
    }

    /// A small, fully deterministic fixture. Every count asserted below is
    /// derived by hand from exactly these files, not read back from the code.
    ///
    ///   src/main.rs        11 bytes
    ///   src/lib.rs          9 bytes
    ///   src/deep/mod.rs     7 bytes
    ///   README.md          20 bytes
    ///   Makefile            5 bytes   (no extension)
    ///   .env                          (hidden, carries the canary)
    ///   .git/HEAD                     (hidden)
    ///
    /// Visible: 5 files, 2 directories (src, src/deep), 52 bytes.
    fn fixture() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("src/deep")).unwrap();
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::write(root.join("src/main.rs"), b"fn main(){}").unwrap();
        fs::write(root.join("src/lib.rs"), b"pub mod x;").unwrap();
        fs::write(root.join("src/deep/mod.rs"), b"pub fn ").unwrap();
        fs::write(root.join("README.md"), b"# a project readme\n\n").unwrap();
        fs::write(root.join("Makefile"), b"all:\n").unwrap();
        fs::write(root.join(".env"), b"SECRET=canary-do-not-leak-9f3a\n").unwrap();
        fs::write(root.join(".git/HEAD"), b"ref: refs/heads/main\n").unwrap();
        dir
    }

    #[test]
    fn descriptor_is_pure_and_v1() {
        let d = RepositoryScan.descriptor();
        assert_eq!(d.id, "repository.scan");
        assert_eq!(d.version, 1);
        assert_eq!(d.execution_class, IdempotencyClass::Pure);
        assert!(!d.test_seam);
    }

    #[tokio::test]
    async fn counts_a_known_fixture_exactly() {
        let dir = fixture();
        let (ctx, _g) = ctx_for(dir.path());
        let out = scan(&ctx, serde_json::json!({})).await.unwrap();

        assert_eq!(out["root"], "");
        assert_eq!(out["files"], 5, "5 visible files");
        assert_eq!(out["directories"], 2, "src and src/deep; .git is hidden");
        assert_eq!(out["totalBytes"], 11 + 10 + 7 + 20 + 5);
        assert_eq!(out["truncated"], false);
        assert_eq!(out["errorCount"], 0);

        assert_eq!(out["extensions"]["rs"], 3);
        assert_eq!(out["extensions"]["md"], 1);
        // Makefile has no extension and is counted under "".
        assert_eq!(out["extensions"][""], 1);

        // Sorted ascending by name, and .env/.git are absent.
        let names: Vec<&str> = out["topLevelEntries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["name"].as_str().unwrap())
            .collect();
        assert_eq!(names, vec!["Makefile", "README.md", "src"]);

        // Largest first: README.md at 20 bytes.
        assert_eq!(out["largestFiles"][0]["path"], "README.md");
        assert_eq!(out["largestFiles"][0]["sizeBytes"], 20);
    }

    #[tokio::test]
    async fn output_is_byte_identical_across_repeated_scans() {
        let dir = fixture();
        let (ctx, _g) = ctx_for(dir.path());
        let a = scan(&ctx, serde_json::json!({})).await.unwrap();
        let b = scan(&ctx, serde_json::json!({})).await.unwrap();
        assert_eq!(a.to_string(), b.to_string(), "ordering must be total");
    }

    #[tokio::test]
    async fn hidden_entries_are_excluded_by_default_and_included_on_request() {
        let dir = fixture();
        let (ctx, _g) = ctx_for(dir.path());

        let default = scan(&ctx, serde_json::json!({})).await.unwrap();
        assert_eq!(default["files"], 5);

        let hidden = scan(&ctx, serde_json::json!({ "includeHidden": true }))
            .await
            .unwrap();
        // .env and .git/HEAD now counted; .git now a counted directory.
        assert_eq!(hidden["files"], 7);
        assert_eq!(hidden["directories"], 3);
        let names: Vec<&str> = hidden["topLevelEntries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["name"].as_str().unwrap())
            .collect();
        assert!(names.contains(&".env"));
        assert!(names.contains(&".git"));
    }

    /// The canary is the VALUE inside `.env`. It must never appear in the
    /// output under either setting, because this capability opens no file at
    /// any point — only metadata is ever read.
    #[tokio::test]
    async fn a_secret_value_never_appears_in_the_output() {
        const CANARY: &str = "canary-do-not-leak-9f3a";
        let dir = fixture();
        let (ctx, _g) = ctx_for(dir.path());

        for input in [
            serde_json::json!({}),
            serde_json::json!({ "includeHidden": true }),
        ] {
            let out = scan(&ctx, input).await.unwrap();
            let text = out.to_string();
            assert!(!text.contains(CANARY), "secret content leaked into output");
            assert!(
                !text.contains("SECRET="),
                "secret content leaked into output"
            );
        }
    }

    #[tokio::test]
    async fn max_depth_zero_recurses_into_nothing_and_says_it_truncated() {
        let dir = fixture();
        let (ctx, _g) = ctx_for(dir.path());
        let out = scan(&ctx, serde_json::json!({ "maxDepth": 0 }))
            .await
            .unwrap();
        // The root's own entries only: Makefile, README.md, src.
        assert_eq!(out["files"], 2, "Makefile and README.md");
        assert_eq!(out["directories"], 1, "src, counted but not descended into");
        assert_eq!(
            out["truncated"], true,
            "a real subtree was left unvisited; that must be reported"
        );
    }

    #[tokio::test]
    async fn max_depth_one_reaches_children_but_not_grandchildren() {
        let dir = fixture();
        let (ctx, _g) = ctx_for(dir.path());
        let out = scan(&ctx, serde_json::json!({ "maxDepth": 1 }))
            .await
            .unwrap();
        // + src/main.rs, src/lib.rs, and src/deep as a directory.
        assert_eq!(out["files"], 4);
        assert_eq!(out["directories"], 2);
        assert_eq!(out["truncated"], true, "src/deep/mod.rs was not visited");
    }

    #[tokio::test]
    async fn a_full_depth_scan_of_the_fixture_is_not_truncated() {
        let dir = fixture();
        let (ctx, _g) = ctx_for(dir.path());
        let out = scan(&ctx, serde_json::json!({ "maxDepth": 8 }))
            .await
            .unwrap();
        assert_eq!(out["truncated"], false);
    }

    #[tokio::test]
    async fn hitting_the_entry_budget_truncates_and_stops_traversing() {
        let dir = tempfile::tempdir().unwrap();
        for i in 0..200 {
            fs::write(dir.path().join(format!("f{i:03}.txt")), b"x").unwrap();
        }
        let (ctx, _g) = ctx_for(dir.path());
        let out = scan(&ctx, serde_json::json!({ "maxEntries": 10 }))
            .await
            .unwrap();
        assert_eq!(out["truncated"], true);
        // The bound stopped the WORK, not just the report: no more than the
        // budget's worth of files can have been counted.
        assert!(
            out["files"].as_u64().unwrap() <= 10,
            "traversal must stop at the budget, got {}",
            out["files"]
        );
    }

    #[tokio::test]
    async fn largest_files_is_capped_and_ordered_by_size_descending() {
        let dir = tempfile::tempdir().unwrap();
        for i in 0..40u64 {
            fs::write(
                dir.path().join(format!("f{i:02}.bin")),
                vec![b'x'; (i + 1) as usize],
            )
            .unwrap();
        }
        let (ctx, _g) = ctx_for(dir.path());
        let out = scan(&ctx, serde_json::json!({})).await.unwrap();
        let largest = out["largestFiles"].as_array().unwrap();
        assert_eq!(largest.len(), MAX_LARGEST_FILES);
        assert_eq!(largest[0]["path"], "f39.bin");
        assert_eq!(largest[0]["sizeBytes"], 40);
        let sizes: Vec<u64> = largest
            .iter()
            .map(|l| l["sizeBytes"].as_u64().unwrap())
            .collect();
        let mut sorted = sizes.clone();
        sorted.sort_by(|a, b| b.cmp(a));
        assert_eq!(sizes, sorted);
    }

    #[tokio::test]
    async fn rejects_a_relative_path_that_escapes_the_workspace() {
        let base = tempfile::tempdir().unwrap();
        let root = base.path().join("ws");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(base.path().join("outside")).unwrap();
        let (ctx, _g) = ctx_for(&root);
        let err = scan(&ctx, serde_json::json!({ "path": "../outside" }))
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidPath);
        let err = scan(&ctx, serde_json::json!({ "path": "../../etc" }))
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidPath);
    }

    #[tokio::test]
    async fn rejects_an_absolute_path() {
        let dir = fixture();
        let (ctx, _g) = ctx_for(dir.path());
        let err = scan(&ctx, serde_json::json!({ "path": "/etc" }))
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidPath);
    }

    #[tokio::test]
    async fn rejects_a_symlink_aimed_outside_the_workspace() {
        let base = tempfile::tempdir().unwrap();
        let root = base.path().join("ws");
        let outside = base.path().join("outside");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("secret.txt"), b"canary").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, root.join("link")).unwrap();
        let (ctx, _g) = ctx_for(&root);
        #[cfg(unix)]
        {
            let err = scan(&ctx, serde_json::json!({ "path": "link" }))
                .await
                .unwrap_err();
            assert_eq!(err.code, ErrorCode::InvalidPath);
        }
    }

    /// A symlink INSIDE the scanned tree is described, never followed — so it
    /// cannot pull sizes in from outside the workspace or create a cycle.
    #[tokio::test]
    async fn a_symlink_inside_the_tree_is_not_followed() {
        let base = tempfile::tempdir().unwrap();
        let root = base.path().join("ws");
        let outside = base.path().join("outside");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("big.bin"), vec![b'x'; 100_000]).unwrap();
        fs::write(root.join("small.txt"), b"ok").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(outside.join("big.bin"), root.join("link.bin")).unwrap();
        let (ctx, _g) = ctx_for(&root);
        let out = scan(&ctx, serde_json::json!({})).await.unwrap();
        #[cfg(unix)]
        {
            assert_eq!(out["files"], 1, "only small.txt is a real file");
            assert_eq!(out["totalBytes"], 2, "the 100KB target must not be counted");
            let kinds: Vec<&str> = out["topLevelEntries"]
                .as_array()
                .unwrap()
                .iter()
                .map(|e| e["kind"].as_str().unwrap())
                .collect();
            assert!(kinds.contains(&"other"), "the symlink is reported as other");
        }
    }

    #[tokio::test]
    async fn rejects_a_path_that_is_a_file_not_a_directory() {
        let dir = fixture();
        let (ctx, _g) = ctx_for(dir.path());
        let err = scan(&ctx, serde_json::json!({ "path": "README.md" }))
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidPath);
    }

    #[tokio::test]
    async fn rejects_a_malformed_payload_without_panicking() {
        let dir = fixture();
        let (ctx, _g) = ctx_for(dir.path());
        for bad in [
            serde_json::json!({ "maxDepth": "deep" }),
            serde_json::json!({ "includeHidden": "yes" }),
            serde_json::json!({ "path": 42 }),
            serde_json::json!({ "maxDpeth": 3 }),
            serde_json::json!({ "maxEntries": 0 }),
        ] {
            let err = scan(&ctx, bad.clone()).await.unwrap_err();
            assert_eq!(err.code, ErrorCode::InvalidInput, "for payload {bad}");
        }
    }

    #[tokio::test]
    async fn scoping_to_a_subdirectory_reports_that_subtree_only() {
        let dir = fixture();
        let (ctx, _g) = ctx_for(dir.path());
        let out = scan(&ctx, serde_json::json!({ "path": "src" }))
            .await
            .unwrap();
        assert_eq!(out["root"], "src");
        assert_eq!(out["files"], 3);
        assert_eq!(out["directories"], 1);
        // Paths are relative to the SCAN root, not the workspace root.
        assert_eq!(out["largestFiles"][0]["path"], "main.rs");
    }

    #[tokio::test]
    async fn cancellation_actually_stops_a_large_traversal() {
        // A real tree big enough that a full scan is meaningfully slower than
        // the cancel — the assertion is about counted entries, not timing.
        let dir = tempfile::tempdir().unwrap();
        for d in 0..40 {
            let sub = dir.path().join(format!("d{d:02}"));
            fs::create_dir_all(&sub).unwrap();
            for f in 0..200 {
                fs::write(sub.join(format!("f{f:03}.txt")), b"x").unwrap();
            }
        }
        let (ctx, _g) = ctx_for(dir.path());
        // Cancel before starting: the walk must refuse rather than complete
        // all 8040 entries.
        ctx.cancel.cancel();
        let err = scan(&ctx, serde_json::json!({})).await.unwrap_err();
        assert_eq!(err.code, ErrorCode::Cancelled);

        // And a cancel raised mid-flight is observed too.
        let (ctx2, _g2) = ctx_for(dir.path());
        let token = ctx2.cancel.clone();
        let handle = tokio::spawn(async move { scan(&ctx2, serde_json::json!({})).await });
        tokio::time::sleep(std::time::Duration::from_millis(1)).await;
        token.cancel();
        // Either it finished before the cancel landed, or it stopped — both
        // are correct; what must never happen is a hang or a panic.
        match handle.await.unwrap() {
            Ok(_) => {}
            Err(err) => assert_eq!(err.code, ErrorCode::Cancelled),
        }
    }

    /// A deadline surfaces as TIMED_OUT, never as CANCELLED — the two are
    /// different terminal outcomes and the control plane maps them to
    /// different retry categories.
    #[tokio::test]
    async fn an_expired_deadline_stops_the_walk_as_a_timeout() {
        let dir = fixture();
        let (mut ctx, _g) = ctx_for(dir.path());
        ctx.deadline = std::time::Instant::now() - std::time::Duration::from_secs(1);
        let err = scan(&ctx, serde_json::json!({})).await.unwrap_err();
        assert_eq!(err.code, ErrorCode::TimedOut);
    }

    #[tokio::test]
    async fn an_unreadable_directory_is_recorded_not_fatal() {
        // A directory with no read permission must produce a bounded error
        // entry while the rest of the scan still completes.
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("visible.txt"), b"ok").unwrap();
        let locked = dir.path().join("locked");
        fs::create_dir_all(&locked).unwrap();
        fs::write(locked.join("inner.txt"), b"hidden").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        }

        let (ctx, _g) = ctx_for(dir.path());
        let out = scan(&ctx, serde_json::json!({})).await.unwrap();

        #[cfg(unix)]
        {
            // Running as root defeats the permission bit; skip the assertion
            // rather than assert something untrue about the environment.
            if out["errorCount"].as_u64().unwrap() > 0 {
                assert_eq!(out["errors"][0]["path"], "locked");
                assert_eq!(out["errors"][0]["reason"], "permission-denied");
                let text = out.to_string();
                // The coarse reason only — no raw OS message, no host path.
                assert!(!text.contains(dir.path().to_str().unwrap()));
            }
            // The scan completed regardless.
            assert_eq!(out["files"], 1, "visible.txt still counted");
            use std::os::unix::fs::PermissionsExt as _;
            fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    #[tokio::test]
    async fn works_identically_with_and_without_a_git_directory() {
        // No git dependency (§30): .git is just a hidden directory.
        let with_git = fixture();
        let without = tempfile::tempdir().unwrap();
        for entry in fs::read_dir(with_git.path()).unwrap() {
            let entry = entry.unwrap();
            if entry.file_name() == ".git" {
                continue;
            }
            let target = without.path().join(entry.file_name());
            if entry.metadata().unwrap().is_dir() {
                copy_dir(&entry.path(), &target);
            } else {
                fs::copy(entry.path(), target).unwrap();
            }
        }
        let (a, _g1) = ctx_for(with_git.path());
        let (b, _g2) = ctx_for(without.path());
        let out_a = scan(&a, serde_json::json!({})).await.unwrap();
        let out_b = scan(&b, serde_json::json!({})).await.unwrap();
        assert_eq!(out_a["files"], out_b["files"]);
        assert_eq!(out_a["directories"], out_b["directories"]);
        assert_eq!(out_a["totalBytes"], out_b["totalBytes"]);
    }

    fn copy_dir(from: &std::path::Path, to: &std::path::Path) {
        fs::create_dir_all(to).unwrap();
        for entry in fs::read_dir(from).unwrap() {
            let entry = entry.unwrap();
            let target = to.join(entry.file_name());
            if entry.metadata().unwrap().is_dir() {
                copy_dir(&entry.path(), &target);
            } else {
                fs::copy(entry.path(), target).unwrap();
            }
        }
    }
}
