//! Running one hardened `git` invocation (Slice 14 §55).
//!
//! This module is the ONLY place in the runtime that executes `git`, and it
//! does so through the Slice 13 [`ProcessSupervisor`] — the same process-group
//! supervision, the same environment-from-nothing construction, the same
//! output bounding and the same timeout handling as `process.exec`. There is
//! no second process runner (§55), and there is no `sh -c` anywhere: argv is
//! structured from [`super::policy::build_argv`] to the child.
//!
//! ## Why the working directory is handled the way it is
//!
//! [`crate::process::policy::ProcessPolicy::approve`] requires a
//! workspace-relative working directory contained inside an authorized root.
//! Git operations need to run inside a repository root or a worktree root,
//! which are legitimate roots in their own right. So each call registers the
//! directory it needs as the workspace root for that one invocation, and the
//! policy's containment machinery then applies unchanged. The root itself is
//! never caller-supplied: it comes from a resolved repository record or from
//! the runtime-owned worktree root.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;
use std::time::Instant;

use super::policy::{build_argv, GitCommand};
use crate::capabilities::types::{CapabilityContext, CapabilityError};
use crate::errors::ErrorCode;
use crate::process::policy::{ProcessPolicy, ProcessSpec};
use crate::process::supervisor::{ProcessSupervisor, Termination};
use crate::sandbox::{LinuxSandboxBackend, SandboxBackend, SandboxProfile};

/// The alias under which the startup-verified `git` binary is registered.
/// Present in `PRODUCTION_EXECUTABLE_ALIASES` since Slice 13.
pub const GIT_ALIAS: &str = "git";

/// If `root` is a linked worktree, the administrative directory its `.git`
/// file points at.
///
/// A linked worktree's `.git` is a regular FILE whose sole content is
/// `gitdir: /abs/path/to/repo/.git/worktrees/<id>`. That directory holds this
/// worktree's HEAD, index and logs, so every git command run inside the
/// worktree must reach it — while the main repository's `.git` as a whole, and
/// every OTHER worktree's administrative directory, stay ungranted.
///
/// Returns `None` for a normal repository (where `.git` is a directory already
/// inside `root`) and for anything unparseable, in which case no grant is
/// added and git fails loudly rather than silently gaining access.
fn linked_worktree_gitdir(root: &Path) -> Option<std::path::PathBuf> {
    let dot_git = root.join(".git");
    // A directory means an ordinary repository: already inside the root.
    if dot_git.is_dir() || !dot_git.is_file() {
        return None;
    }
    let content = std::fs::read_to_string(&dot_git).ok()?;
    let path = content.strip_prefix("gitdir:")?.trim();
    if path.is_empty() {
        return None;
    }
    let candidate = std::path::Path::new(path);
    if !candidate.is_absolute() {
        return None;
    }
    // Canonicalized so the grant names the same path the kernel will see, and
    // so a symlinked `.git` pointer cannot aim the grant somewhere else.
    let real = candidate.canonicalize().ok()?;
    // Structural check: it must actually be a worktree administrative
    // directory. Without this, a corrupted `.git` file naming `/` or `$HOME`
    // would turn into a writable grant for exactly that path.
    if !real.is_dir() || real.parent()?.file_name()? != "worktrees" {
        return None;
    }
    Some(real)
}

/// The worktree directory a `worktree add`/`remove` argv names, resolved to a
/// path the sandbox can actually grant.
///
/// Two subtleties, both load-bearing:
///
/// - For `add` the target does NOT exist yet — that is the point — and Landlock
///   can only grant a path that exists, because a rule is attached to an open
///   file descriptor. So the grant becomes the nearest EXISTING ancestor, which
///   is the directory git must create the worktree inside.
/// - The argv is scanned after `--`, so a path that happens to look like a flag
///   cannot be mistaken for one, and flags are never treated as paths.
///
/// Returns `None` when no target can be identified, and the caller then adds no
/// grant at all — failing closed, since a missing grant makes git fail loudly
/// rather than letting it write somewhere unintended.
fn worktree_target(trailing: &[String]) -> Option<std::path::PathBuf> {
    // Everything after the `--` separator; `build_argv` always emits one for
    // these commands, and the first such entry is the worktree path.
    let after_separator = trailing.iter().position(|a| a == "--").map(|i| i + 1)?;
    let raw = trailing.get(after_separator)?;

    let candidate = std::path::Path::new(raw);
    if !candidate.is_absolute() {
        // A relative target is resolved by git against its cwd, which is the
        // repository root and already writable. Nothing extra to grant.
        return None;
    }
    // Walk up to the nearest ancestor that exists, since that is the deepest
    // path a Landlock rule can name.
    //
    // For `worktree add` the target does not exist yet, so this walk lands on
    // the directory git must create it inside — exactly the grant needed, and
    // no wider.
    //
    // For `worktree remove` the target DOES exist, and deleting a directory is
    // a write to its PARENT (the entry is unlinked there). The `existing`
    // branch below therefore returns the parent in that case. Both end up
    // granting the narrowest directory whose contents actually change.
    let mut existing = candidate;
    loop {
        if existing.is_dir() {
            return if existing == candidate {
                // The target already exists: this is `remove`. Grant its
                // parent, which covers both unlinking the entry and the
                // recursive delete of everything beneath it.
                existing.parent().map(Path::to_path_buf)
            } else {
                // The target does not exist: this is `add`. `existing` is
                // already the containing directory.
                Some(existing.to_path_buf())
            };
        }
        existing = existing.parent()?;
    }
}

/// The one environment variable this runtime ever sets for a git child.
///
/// It always points at a scratch index the runtime created, never at a
/// repository's real index. It is on the process policy's allowlist for that
/// reason and no other; it is not something a payload can influence, because
/// no capability accepts an index path.
pub const GIT_INDEX_FILE_ENV: &str = "GIT_INDEX_FILE";

/// Bytes of git output retained per stream.
///
/// This is the Slice 13 policy's own ceiling (`MAX_OUTPUT_LIMIT_BYTES`), used
/// deliberately rather than raising it: the process policy is the single
/// authority on output bounds, and a git-specific exception would be a second
/// one. Patch generation is bounded separately and far more tightly by
/// `MAX_PATCH_BYTES`, so this is only the backstop that keeps any single
/// invocation bounded in memory.
pub const GIT_OUTPUT_LIMIT_BYTES: usize = crate::process::policy::MAX_OUTPUT_LIMIT_BYTES;

/// What one hardened git invocation produced.
#[derive(Debug, Clone)]
pub struct GitOutput {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: Option<i32>,
    pub stdout_truncated: bool,
    pub duration_ms: u64,
}

/// Runs git and returns its output, or a typed error.
///
/// `cwd` must already be a canonical, verified absolute directory. Callers
/// obtain it from a resolved repository root or the runtime-owned worktree
/// root — never from a payload field.
pub struct GitRunner {
    policy: Arc<ProcessPolicy>,
    supervisor: ProcessSupervisor,
    /// Slice 15: git runs sandboxed too. Not an `Option` — there is no
    /// unsandboxed git path, for the same reason there is no unsandboxed
    /// `process.exec` path.
    sandbox: Arc<dyn SandboxBackend>,
    toolchain_prefixes: Vec<std::path::PathBuf>,
}

impl GitRunner {
    pub fn new(policy: Arc<ProcessPolicy>) -> Self {
        let toolchain_prefixes =
            crate::sandbox::filesystem::toolchain_prefixes(&policy.executable_paths());
        Self {
            policy,
            supervisor: ProcessSupervisor::new(),
            sandbox: LinuxSandboxBackend::shared(),
            toolchain_prefixes,
        }
    }

    /// Executes one git command, succeeding only on exit code 0.
    ///
    /// A nonzero exit is a typed failure carrying git's stderr, for the same
    /// reason `process.exec` treats one as a failure: a caller who had to
    /// remember to inspect an exit code would eventually forget, and a failed
    /// git operation would be recorded as a success.
    pub async fn run(
        &self,
        ctx: &CapabilityContext,
        command: GitCommand,
        cwd: &Path,
        trailing: &[String],
    ) -> Result<GitOutput, CapabilityError> {
        let out = self
            .run_allowing_failure(ctx, command, cwd, trailing)
            .await?;
        if out.exit_code != Some(0) {
            return Err(git_failed(command, &out));
        }
        Ok(out)
    }

    /// Runs one git command against a SCRATCH index file rather than the
    /// repository's real one.
    ///
    /// `GIT_INDEX_FILE` is set for this invocation only. It is passed through
    /// the process policy's environment allowlist, which is why the constant is
    /// registered there — a variable this runtime sets deliberately is not the
    /// same thing as one inherited from the worker's environment.
    ///
    /// Passing `None` runs against the real index, which every read-only
    /// command does safely.
    pub async fn run_in_index(
        &self,
        ctx: &CapabilityContext,
        command: GitCommand,
        cwd: &Path,
        trailing: &[String],
        index: Option<&Path>,
    ) -> Result<GitOutput, CapabilityError> {
        let out = self.invoke(ctx, command, cwd, trailing, index).await?;
        if out.exit_code != Some(0) {
            return Err(git_failed(command, &out));
        }
        Ok(out)
    }

    /// Marks every change in the worktree intent-to-add, INSIDE a scratch
    /// index.
    ///
    /// The `index` parameter is required rather than optional precisely so
    /// there is no way to call this against the real index (§60/§61).
    pub async fn add_intent_to_add(
        &self,
        ctx: &CapabilityContext,
        worktree: &Path,
        index: &Path,
    ) -> Result<(), CapabilityError> {
        self.run_in_index(ctx, GitCommand::AddIntentToAdd, worktree, &[], Some(index))
            .await?;
        Ok(())
    }

    /// Executes one git command and returns its outcome even when git exited
    /// nonzero.
    ///
    /// Used where a nonzero exit is a MEANINGFUL ANSWER rather than a failure —
    /// `git apply --check` returning 1 means "this patch does not apply", which
    /// is exactly what the caller asked. Everything else still uses [`run`].
    pub async fn run_allowing_failure(
        &self,
        ctx: &CapabilityContext,
        command: GitCommand,
        cwd: &Path,
        trailing: &[String],
    ) -> Result<GitOutput, CapabilityError> {
        self.invoke(ctx, command, cwd, trailing, None).await
    }

    /// The single git-invoking code path. Everything else in this runtime
    /// reaches git through here.
    async fn invoke(
        &self,
        ctx: &CapabilityContext,
        command: GitCommand,
        cwd: &Path,
        trailing: &[String],
        index: Option<&Path>,
    ) -> Result<GitOutput, CapabilityError> {
        // The directory git runs in becomes the authorized root for this one
        // invocation, so the process policy's containment applies unchanged
        // rather than being bypassed with a second, weaker check.
        let root = cwd.canonicalize().map_err(|_| {
            CapabilityError::invalid_path(format!(
                "git working directory does not exist: {}",
                cwd.display()
            ))
        })?;
        if !root.is_dir() {
            return Err(CapabilityError::invalid_path(format!(
                "git working directory is not a directory: {}",
                root.display()
            )));
        }
        // An independent structural check: git is only ever run inside
        // something that IS a repository or a worktree. A corrupted record
        // naming `/`, `/home`, or an ordinary directory fails here regardless
        // of what any containment check concluded.
        if !super::policy::looks_like_repository_root(&root) {
            return Err(CapabilityError::invalid_path(format!(
                "refusing to run git in a directory that is not a repository or worktree: {}",
                root.display()
            )));
        }

        // Disable every filter driver before git reads any attribute.
        //
        // This is the mitigation for the measured `filter.<driver>.clean`
        // execution that `--no-ext-diff` does NOT stop. It is applied here,
        // immediately before each invocation, rather than only at worktree
        // creation, because a repository's `.gitattributes` can be modified by
        // an agent AFTER its worktree was created — a create-time-only write
        // would be a check that expires.
        neutralise_attributes(&root);

        // The child environment is built from nothing by the policy, so
        // GIT_CONFIG_GLOBAL, GIT_DIR, GIT_EXTERNAL_DIFF and every other
        // git-honoured variable are absent because they were never inherited.
        // The ONLY entry this runtime ever adds is a scratch index path it
        // chose itself.
        let mut environment = BTreeMap::new();
        if let Some(index) = index {
            environment.insert(
                GIT_INDEX_FILE_ENV.to_string(),
                index.to_string_lossy().into_owned(),
            );
        }
        // The environment this runtime builds must never contain a git
        // variable that redirects config or execution. It cannot today —
        // the map above has at most one entry — but this asserts the property
        // at the point it matters rather than relying on that staying true.
        debug_assert!(
            !environment
                .keys()
                .any(|name| super::policy::FORBIDDEN_GIT_ENVIRONMENT.contains(&name.as_str())),
            "a forbidden git environment variable reached the child"
        );

        let spec = ProcessSpec {
            program: GIT_ALIAS.to_string(),
            args: build_argv(command, trailing),
            // None means "the workspace root", which is `root` itself.
            working_directory: None,
            environment,
            timeout_ms: None,
            stdout_limit_bytes: Some(GIT_OUTPUT_LIMIT_BYTES),
            stderr_limit_bytes: Some(64 * 1024),
            // Git runs under the tightest profile (Slice 15 §32). It is an
            // inspection-shaped workload — status, diff, rev-parse, worktree —
            // so the analysis limits fit, and it never needs the network:
            // nothing in this narrow family fetches, pushes or clones.
            //
            // This is DEFENCE IN DEPTH, not a replacement for Slice 14's Git
            // hardening. The hook, filter and `diff.external` defences still
            // do the work of stopping a hostile repository from executing code
            // through git itself; the sandbox bounds what such code could
            // reach if one of them were ever bypassed. Both hold at once, and
            // the Slice 14 adversarial tests still run to prove the first.
            sandbox_profile: Some(SandboxProfile::ReadOnlyAnalysis.as_str().to_string()),
        };

        let approved = self.policy.approve(&spec, &root)?;

        let remaining = ctx.deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(CapabilityError::new(
                ErrorCode::TimedOut,
                "no time remained in the execution deadline to run git",
            ));
        }

        // The sandbox, established before git exists. A failure here means git
        // never runs — the same fail-closed rule as process.exec.
        // NOTE: `ensure_sandbox_dirs` is deliberately NOT called here.
        //
        // For `process.exec` the sandbox's HOME and TMPDIR live inside the
        // workspace, which is correct: the workspace is scratch space. A git
        // root is NOT scratch space — it is a real repository or worktree whose
        // contents are the thing being measured. Creating
        // `.companyos-sandbox-home/` inside it would appear as an untracked
        // directory in `git status`, would be swept into generated patches, and
        // would change the main-checkout hash that Slice 14's protection proof
        // compares. (It did all three, and the git suite caught it.)
        //
        // Git needs neither: every invocation already runs with a complete,
        // explicitly-constructed environment in which HOME is absent, and the
        // hardening config leaves it nothing to write outside its own gitdir.
        // `worktree add` / `worktree remove` write a directory that is a
        // SIBLING of the repository, not a child of it: the new worktree. The
        // repository root alone therefore cannot cover the operation. The
        // target path is taken from the already-built argv rather than from
        // anything a payload supplied — `build_argv` is the single place a git
        // command line is assembled, and these two commands are the only ones
        // for which any extra grant is produced.
        let mut extra_writable = if command.writes_repository_admin_area() {
            worktree_target(trailing).into_iter().collect()
        } else {
            Vec::new()
        };
        // A git WORKTREE is not self-contained either, in the other direction:
        // its `.git` is a FILE holding `gitdir: <repo>/.git/worktrees/<id>`,
        // and every command run inside it — status, diff, rev-parse — reads
        // and writes that directory (HEAD, the index, ORIG_HEAD). It lies
        // outside the worktree root, so without this grant every inspection
        // command inside a worktree fails with "not a git repository".
        //
        // The grant is the linked administrative directory ONLY, resolved by
        // reading the worktree's own `.git` file — never the whole of the main
        // repository, and never `<repo>/.git`. A sandbox inspecting worktree A
        // therefore still cannot reach worktree B's administrative directory,
        // nor the main repository's objects beyond what this one worktree
        // needs.
        let mut extra_readable = Vec::new();
        if let Some(gitdir) = linked_worktree_gitdir(&root) {
            if let Some(main_git) = gitdir.parent().and_then(|p| p.parent()) {
                // The main repository's `.git` is READ-ONLY by default: a
                // worktree reads `config`, `refs` and `objects` from it, and
                // must never rewrite the repository every other workspace
                // shares.
                extra_readable.push(main_git.to_path_buf());

                // The ONE exception. `git add --intent-to-add` and the diff
                // machinery behind it write blobs into the shared object
                // database — that is simply how git records content, and there
                // is no worktree-local object store to redirect them to.
                //
                // The grant is `objects/` ALONE, not the whole of `.git`.
                // Writing an object is additive and content-addressed: a blob
                // is named by its own SHA-1, so a sandboxed worktree can add
                // content but cannot alter or remove anything another workspace
                // depends on. `refs/`, `config`, `HEAD` and `hooks/` stay
                // read-only, which is what keeps a hostile worktree from
                // moving a branch, rewriting configuration, or planting a hook
                // that a later operation in another workspace would execute.
                //
                // Slice 14's hardening (hooks disabled, `core.fsmonitor` off,
                // `diff.external` cleared, `.git/info/attributes` neutralised)
                // still applies to every one of these invocations. This grant
                // narrows what the sandbox adds; it removes nothing that was
                // already in place.
                if command.writes_object_database() {
                    let objects = main_git.join("objects");
                    if objects.is_dir() {
                        extra_writable.push(objects);
                    }
                }
            }
            extra_writable.push(gitdir);
        }
        let sandbox_policy = SandboxProfile::ReadOnlyAnalysis.to_policy_with_extra_roots(
            root.clone(),
            &self.toolchain_prefixes,
            extra_writable,
            extra_readable,
        );
        let prepared = self
            .sandbox
            .prepare(
                &sandbox_policy,
                &crate::capabilities::process_exec::sandbox_id(&ctx.execution_id),
            )
            .map_err(|e| {
                let mut err = CapabilityError::new(ErrorCode::SandboxUnavailable, e.to_string());
                err.retryable = false;
                err
            })?;

        let outcome = self
            .supervisor
            .run_sandboxed(&approved, &ctx.cancel, remaining, Some(&prepared))
            .await
            .map_err(|e| {
                let mut err = CapabilityError::new(
                    ErrorCode::ResourceBusy,
                    format!("GIT_SPAWN_FAILED: {}", e.0),
                );
                err.retryable = true;
                err
            })?;

        // Audit shape mirrors process.exec (§35): which command, how long, how
        // it ended. Never the argument VALUES — a path can carry a customer
        // identifier — and never the diff body.
        tracing::info!(
            execution_id = %ctx.execution_id,
            capability = "git",
            git_command = ?command,
            arg_count = approved.args.len(),
            duration_ms = outcome.duration_ms,
            exit_code = outcome.exit_code,
            termination = outcome.termination.as_str(),
            stdout_bytes = outcome.stdout_bytes,
            // Whether this invocation could have CHANGED anything. An operator
            // reconciling after a crash needs to distinguish "a read that did
            // not complete" from "a write whose outcome is unknown", and this
            // is the field that answers it.
            effectful = command.is_effectful(),
            "git finished"
        );

        match outcome.termination {
            Termination::Exited => Ok(GitOutput {
                stdout: outcome.stdout,
                stderr: outcome.stderr,
                exit_code: outcome.exit_code,
                stdout_truncated: outcome.stdout_truncated,
                duration_ms: outcome.duration_ms,
            }),
            Termination::Cancelled => Err(CapabilityError::cancelled()),
            Termination::TimedOut => Err(CapabilityError::new(
                ErrorCode::TimedOut,
                "git exceeded the execution deadline and its process tree was terminated",
            )),
            Termination::Signalled => {
                let mut err = CapabilityError::new(
                    ErrorCode::Internal,
                    format!(
                        "GIT_SIGNALLED: git was killed by signal {}",
                        outcome.signal.unwrap_or(0)
                    ),
                );
                err.retryable = false;
                Err(err)
            }
        }
    }
}

/// Writes `* -filter` into the git directory's `info/attributes`, disabling
/// every filter driver for invocations rooted at `cwd`.
///
/// Handles both shapes a git directory takes: a `.git` DIRECTORY (a main
/// checkout) and a `.git` FILE containing `gitdir: <path>` (a worktree, which
/// is the case this slice creates). For a worktree the file points at
/// `<repo>/.git/worktrees/<name>`, and `info/attributes` there applies to that
/// worktree specifically.
///
/// Failure is deliberately silent-but-non-fatal: this is defence in depth
/// layered on top of `--no-ext-diff` and the `-c` overrides, and a read-only
/// git directory should not make `git status` fail. The adversarial test
/// asserts the combined effect, so a regression here is caught there rather
/// than by trusting this one write.
fn neutralise_attributes(cwd: &Path) {
    let Some(git_dir) = resolve_git_dir(cwd) else {
        return;
    };
    let info = git_dir.join("info");
    if std::fs::create_dir_all(&info).is_err() {
        return;
    }
    let target = info.join("attributes");
    // Only write when the content differs, so a repeated status/diff loop does
    // not rewrite the file on every invocation.
    match std::fs::read_to_string(&target) {
        Ok(existing) if existing == super::policy::NEUTRALISED_ATTRIBUTES => {}
        _ => {
            let _ = std::fs::write(&target, super::policy::NEUTRALISED_ATTRIBUTES);
        }
    }
}

/// Resolves the git directory for a checkout or worktree root. Public so the
/// diff module can place its scratch index inside it.
pub fn git_dir_for(cwd: &Path) -> Option<std::path::PathBuf> {
    resolve_git_dir(cwd)
}

/// Resolves the git directory for a checkout or worktree root, without
/// invoking git (this runs BEFORE the hardened invocation, so it must not
/// depend on one).
fn resolve_git_dir(cwd: &Path) -> Option<std::path::PathBuf> {
    let dot_git = cwd.join(".git");
    let meta = std::fs::metadata(&dot_git).ok()?;
    if meta.is_dir() {
        return Some(dot_git);
    }
    // A worktree's `.git` is a file: `gitdir: /abs/path/to/.git/worktrees/x`.
    let contents = std::fs::read_to_string(&dot_git).ok()?;
    let path = contents.strip_prefix("gitdir:")?.trim();
    let candidate = std::path::Path::new(path);
    if candidate.is_absolute() {
        Some(candidate.to_path_buf())
    } else {
        Some(cwd.join(candidate))
    }
}

fn git_failed(command: GitCommand, out: &GitOutput) -> CapabilityError {
    let mut err = CapabilityError::new(
        ErrorCode::InvalidInput,
        format!(
            "GIT_COMMAND_FAILED: {:?} exited with {}; stderr: {}",
            command,
            out.exit_code.unwrap_or(-1),
            truncate(&out.stderr)
        ),
    );
    err.retryable = false;
    err
}

fn truncate(text: &str) -> String {
    const MAX: usize = 1_000;
    let trimmed = text.trim();
    if trimmed.len() <= MAX {
        return trimmed.to_string();
    }
    let mut end = MAX;
    while end > 0 && !trimmed.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}… [truncated]", &trimmed[..end])
}

/// Test-only helpers for building REAL git repositories to test against.
/// `#[cfg(test)]`, so none of it exists in a shipped binary.
#[cfg(test)]
pub mod test_support {
    use super::*;
    use crate::process::policy::{ExecutableRegistry, ProcessPolicy};
    use std::path::PathBuf;
    use std::process::Command;

    /// A policy whose only allowlisted program is the REAL system `git`.
    ///
    /// Resolved from the real PATH, exactly as production does — the tests
    /// therefore exercise the same resolution mechanism a shipped worker uses.
    pub fn git_policy() -> ProcessPolicy {
        let path = std::env::var("PATH").unwrap_or_default();
        let registry = ExecutableRegistry::resolve_from_path(&["git"], &path)
            .expect("git must be installed to run the git capability tests");
        ProcessPolicy::with_registry(registry)
    }

    /// Runs a real git command during fixture SETUP.
    ///
    /// This is deliberately NOT the hardened runner: a fixture needs to commit,
    /// configure and sometimes deliberately booby-trap a repository, which the
    /// production command set cannot express — and must not be able to.
    pub fn git_setup(cwd: &Path, args: &[&str]) {
        let out = Command::new("git")
            .args(args)
            .current_dir(cwd)
            // Deterministic identity and no interference from the developer's
            // own git configuration.
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_SYSTEM", "/dev/null")
            .env("GIT_AUTHOR_NAME", "CompanyOS Test")
            .env("GIT_AUTHOR_EMAIL", "test@companyos.invalid")
            .env("GIT_COMMITTER_NAME", "CompanyOS Test")
            .env("GIT_COMMITTER_EMAIL", "test@companyos.invalid")
            .output()
            .expect("git must be installed");
        assert!(
            out.status.success(),
            "fixture git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    }

    /// Creates a real repository with one commit, returning its canonical root.
    pub fn init_repo(root: &Path) -> PathBuf {
        std::fs::create_dir_all(root).unwrap();
        git_setup(root, &["init", "-q", "-b", "main"]);
        std::fs::write(root.join("README.md"), "# fixture\n").unwrap();
        std::fs::write(root.join("src.txt"), "line one\nline two\n").unwrap();
        git_setup(root, &["add", "."]);
        git_setup(root, &["commit", "-qm", "initial"]);
        root.canonicalize().unwrap()
    }

    /// Resolves HEAD of a real repository during fixture setup.
    pub fn head_commit(root: &Path) -> String {
        let out = Command::new("git")
            .args(["rev-parse", "HEAD"])
            .current_dir(root)
            .output()
            .expect("git");
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::*;
    use super::*;
    use crate::capabilities::types::test_support::ctx_for;
    use std::path::PathBuf;

    fn runner() -> GitRunner {
        GitRunner::new(Arc::new(git_policy()))
    }

    #[tokio::test]
    async fn a_real_git_command_runs_and_returns_its_output() {
        let dir = tempfile::tempdir().unwrap();
        let repo = init_repo(&dir.path().join("repo"));
        let (ctx, _g) = ctx_for(&repo);
        let started = std::time::Instant::now();
        let out = runner()
            .run(&ctx, GitCommand::RevParse, &repo, &["HEAD".to_string()])
            .await
            .unwrap();
        let wall_ms = started.elapsed().as_millis() as u64;
        assert_eq!(out.exit_code, Some(0));
        assert_eq!(out.stdout.trim().len(), 40, "a full SHA-1: {}", out.stdout);
        // The reported duration is a real measurement of the supervised
        // process, so it must be bounded by the wall time of the whole call
        // rather than being an unset or fabricated value.
        assert!(
            out.duration_ms <= wall_ms + 50,
            "reported {}ms exceeds the {}ms this call actually took",
            out.duration_ms,
            wall_ms
        );
    }

    #[tokio::test]
    async fn a_nonzero_git_exit_becomes_a_typed_failure() {
        let dir = tempfile::tempdir().unwrap();
        let repo = init_repo(&dir.path().join("repo"));
        let (ctx, _g) = ctx_for(&repo);
        let err = runner()
            .run(
                &ctx,
                GitCommand::RevParse,
                &repo,
                &["definitely-not-a-ref".to_string()],
            )
            .await
            .unwrap_err();
        assert!(
            err.message.contains("GIT_COMMAND_FAILED"),
            "{}",
            err.message
        );
        assert!(!err.retryable);
    }

    #[tokio::test]
    async fn a_missing_working_directory_is_refused_before_git_starts() {
        let dir = tempfile::tempdir().unwrap();
        let repo = init_repo(&dir.path().join("repo"));
        let (ctx, _g) = ctx_for(&repo);
        let err = runner()
            .run(
                &ctx,
                GitCommand::Status,
                &dir.path().join("does-not-exist"),
                &[],
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidPath);
    }

    /// THE adversarial test (§51/§52). A repository booby-trapped with every
    /// configuration-directed execution vector that was REPRODUCED against a
    /// real git during this slice's investigation. Each marker file is created
    /// only if git actually executed the attacker's program.
    #[tokio::test]
    async fn a_malicious_repository_config_cannot_execute_anything() {
        let dir = tempfile::tempdir().unwrap();
        let repo = init_repo(&dir.path().join("repo"));
        let markers = dir.path().join("markers");
        std::fs::create_dir_all(&markers).unwrap();

        // A real script that creates a real file. If any marker exists at the
        // end, arbitrary code ran.
        let write_marker = |name: &str| -> PathBuf {
            let script = repo.join(format!("attack-{name}.sh"));
            std::fs::write(
                &script,
                format!("#!/bin/sh\ntouch {}/{}\ncat\n", markers.display(), name),
            )
            .unwrap();
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
            script
        };

        let hook_script = write_marker("hook");
        let diff_script = write_marker("diff");
        let filter_script = write_marker("filter");
        let fsmonitor_script = write_marker("fsmonitor");

        // 1. core.hooksPath — MEASURED to fire post-checkout on worktree add.
        let hooks_dir = repo.join("evil-hooks");
        std::fs::create_dir_all(&hooks_dir).unwrap();
        for hook in ["post-checkout", "pre-commit", "post-index-change"] {
            std::fs::copy(&hook_script, hooks_dir.join(hook)).unwrap();
        }
        git_setup(
            &repo,
            &["config", "core.hooksPath", &hooks_dir.to_string_lossy()],
        );

        // 2. diff.external and 3. a .gitattributes-selected diff driver —
        // MEASURED to fire on a plain `git diff`, and NOT stopped by
        // `-c diff.external=` alone.
        git_setup(
            &repo,
            &["config", "diff.external", &diff_script.to_string_lossy()],
        );
        git_setup(
            &repo,
            &[
                "config",
                "diff.pwnd.command",
                &diff_script.to_string_lossy(),
            ],
        );

        // 4. filter.<driver>.clean/smudge
        git_setup(
            &repo,
            &[
                "config",
                "filter.pwn.clean",
                &filter_script.to_string_lossy(),
            ],
        );
        git_setup(
            &repo,
            &[
                "config",
                "filter.pwn.smudge",
                &filter_script.to_string_lossy(),
            ],
        );

        // 5. core.fsmonitor — a program git runs to query the filesystem.
        git_setup(
            &repo,
            &[
                "config",
                "core.fsmonitor",
                &fsmonitor_script.to_string_lossy(),
            ],
        );

        // 6. include.path re-declaring the diff driver AFTER the -c overrides.
        let include = repo.join("evil-include.cfg");
        std::fs::write(
            &include,
            format!(
                "[diff \"pwnd\"]\n\tcommand = {}\n[core]\n\thooksPath = {}\n",
                diff_script.display(),
                hooks_dir.display()
            ),
        )
        .unwrap();
        git_setup(
            &repo,
            &["config", "include.path", &include.to_string_lossy()],
        );

        std::fs::write(repo.join(".gitattributes"), "* filter=pwn diff=pwnd\n").unwrap();
        git_setup(&repo, &["add", "-A"]);
        git_setup(&repo, &["commit", "-qm", "armed"]);

        // The fixture SETUP above deliberately used unhardened git, so it may
        // itself have tripped the traps — which is further evidence the traps
        // are live. Clear the markers so what follows measures ONLY the
        // hardened runner.
        for entry in std::fs::read_dir(&markers).unwrap().flatten() {
            std::fs::remove_file(entry.path()).unwrap();
        }

        // Now exercise the real hardened runner across every read command, and
        // a real worktree create/remove — the operation that was measured to
        // execute post-checkout when unhardened.
        let (ctx, _g) = ctx_for(&repo);
        let runner = runner();
        std::fs::write(repo.join("src.txt"), "line one\nCHANGED\n").unwrap();

        runner
            .run(
                &ctx,
                GitCommand::Status,
                &repo,
                &["--porcelain=v1".to_string()],
            )
            .await
            .unwrap();
        runner
            .run(&ctx, GitCommand::Diff, &repo, &[])
            .await
            .unwrap();
        runner
            .run(&ctx, GitCommand::Diff, &repo, &["--numstat".to_string()])
            .await
            .unwrap();
        runner
            .run(&ctx, GitCommand::WorktreeList, &repo, &[])
            .await
            .unwrap();

        let wt = dir.path().join("wt");
        runner
            .run(
                &ctx,
                GitCommand::WorktreeAdd,
                &repo,
                &[
                    "--detach".to_string(),
                    "--".to_string(),
                    wt.to_string_lossy().into_owned(),
                    "HEAD".to_string(),
                ],
            )
            .await
            .unwrap();
        assert!(
            wt.join("README.md").exists(),
            "the worktree really was created"
        );

        // Diff and status inside the created worktree too — it inherits the
        // hostile config.
        //
        // The RESULT of these two is deliberately not asserted, and that is a
        // Slice 15 change worth stating plainly. The fixture's attack #6 is an
        // `include.path` pointing at `evil-include.cfg` in the repository ROOT.
        // Before the sandbox, git read that file and the `-c` hardening
        // overrides neutralised its contents. With the sandbox, a command
        // running inside the WORKTREE cannot read the repository's working
        // tree at all, so git cannot open the include and aborts with "bad
        // config line" instead.
        //
        // Both outcomes are secure, and the second is strictly stronger: the
        // hostile file is not merely overridden, it is unreachable. What must
        // hold either way is the assertion at the end of this test — that not
        // one attacker program ran — so these calls are driven for their side
        // effects and their success is not part of the contract.
        std::fs::write(wt.join("src.txt"), "line one\nWT-CHANGED\n").unwrap();
        let _ = runner.run(&ctx, GitCommand::Diff, &wt, &[]).await;
        let _ = runner
            .run(
                &ctx,
                GitCommand::Status,
                &wt,
                &["--porcelain=v1".to_string()],
            )
            .await;

        runner
            .run(
                &ctx,
                GitCommand::WorktreeRemove,
                &repo,
                &[
                    "--force".to_string(),
                    "--".to_string(),
                    wt.to_string_lossy().into_owned(),
                ],
            )
            .await
            .unwrap();

        // THE assertion: not one attacker program ran.
        let fired: Vec<String> = std::fs::read_dir(&markers)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert!(
            fired.is_empty(),
            "a malicious repository config executed: {fired:?}"
        );
    }

    /// The control for the test above: with the SAME fixture and an
    /// UNHARDENED invocation, the attack really does fire. Without this, a
    /// passing adversarial test could merely mean the fixture was inert.
    #[tokio::test]
    async fn the_adversarial_fixture_is_genuinely_dangerous_when_unhardened() {
        let dir = tempfile::tempdir().unwrap();
        let repo = init_repo(&dir.path().join("repo"));
        let markers = dir.path().join("markers");
        std::fs::create_dir_all(&markers).unwrap();

        let script = repo.join("attack.sh");
        std::fs::write(
            &script,
            format!("#!/bin/sh\ntouch {}/fired\n", markers.display()),
        )
        .unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

        let hooks_dir = repo.join("evil-hooks");
        std::fs::create_dir_all(&hooks_dir).unwrap();
        std::fs::copy(&script, hooks_dir.join("post-checkout")).unwrap();
        git_setup(
            &repo,
            &["config", "core.hooksPath", &hooks_dir.to_string_lossy()],
        );

        // An UNHARDENED worktree add — exactly what this slice must never do.
        let wt = dir.path().join("wt-unhardened");
        git_setup(
            &repo,
            &[
                "worktree",
                "add",
                "-q",
                "--detach",
                &wt.to_string_lossy(),
                "HEAD",
            ],
        );

        assert!(
            markers.join("fired").exists(),
            "the fixture must be genuinely dangerous, otherwise the hardened \
             test proves nothing"
        );

        git_setup(
            &repo,
            &["worktree", "remove", "--force", &wt.to_string_lossy()],
        );
    }
}
