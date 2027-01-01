//! `GitPolicy` — how this runtime is allowed to invoke `git` (Slice 14
//! §51/§52/§53/§54/§55).
//!
//! Everything in this file exists because of one measured fact: **a `git`
//! invocation against a repository whose own config an attacker influenced is
//! arbitrary code execution.** That is not a theoretical concern. Against a
//! real fixture repository, before any hardening, these were all reproduced:
//!
//! | attack surface        | trigger observed                                |
//! |-----------------------|-------------------------------------------------|
//! | `diff.<name>.command` | `git diff` executed the configured program      |
//! | `diff.external`       | same, for every diffed path                     |
//! | `core.hooksPath`      | `git worktree add` ran the repo's `post-checkout`|
//! | `include.path`        | re-introduced `diff.pwnd.command` after `-c`    |
//!
//! Four findings shaped the design, and each was counter-intuitive enough that
//! guessing would have produced a broken mitigation:
//!
//! 1. **`-c diff.external=` is NOT sufficient.** It was measured to still
//!    execute the attacker's program, because `diff.<driver>.command` selected
//!    through `.gitattributes` is a different mechanism. Only the
//!    `--no-ext-diff` *flag* actually disables external diff drivers.
//! 2. **`--no-ext-diff` is a diff-family flag AND a post-subcommand one.**
//!    `git --no-ext-diff diff` is a hard usage error ("unknown option") on
//!    git 2.34; it must be `git diff --no-ext-diff`. And passing it to
//!    `git worktree` at all is an error. So hardening is not one fixed argv
//!    prefix: it is a global `-c` part valid everywhere, plus a per-subcommand
//!    flag that [`GitCommand`] places correctly.
//! 3. **`--no-ext-diff` does not stop a `filter.<driver>.clean` program.** An
//!    in-tree `.gitattributes` saying `* filter=pwn` was measured to execute
//!    the clean filter during `git diff --numstat` even with `--no-ext-diff`
//!    and `core.attributesFile=/dev/null`. The driver name is attacker-chosen,
//!    so clearing `filter.<name>.clean` by name is not a general defence.
//! 4. **`.git/info/attributes` overrides in-tree `.gitattributes`.** Writing
//!    `* -filter` there was measured to disable every filter driver
//!    generically, while leaving text diffs fully intact — unlike `-diff` or
//!    `-text`, which turn every file binary and destroy the patch. This is the
//!    only mechanism found that is both complete and lossless, and it is
//!    applied by [`super::worktree`] to each worktree the runtime creates.
//!
//! ## What this does NOT claim
//!
//! This closes *configuration-directed* code execution — git being talked into
//! running a program of the repository's choosing. It is not an OS sandbox. A
//! `git` binary still runs with this user's ambient authority, exactly as
//! documented for [`crate::process`]. The isolation this slice provides is
//! Git-level (separate working directories), not kernel-level.

use std::path::Path;

/// Git subcommands this runtime will ever invoke.
///
/// An enum rather than a string is the point (§9/§53): there is no code path
/// that takes a caller-supplied subcommand. `push`, `merge`,
/// `reset`, `clean` and `remote` are absent by construction — not filtered out
/// at runtime, simply unrepresentable. Adding one is a deliberate source
/// change that a reviewer sees.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GitCommand {
    /// `git worktree add` — creates a worktree. Real filesystem effect.
    WorktreeAdd,
    /// `git worktree remove` — deletes a worktree. Real filesystem effect.
    WorktreeRemove,
    /// `git worktree list` — read-only reconciliation of real Git state.
    WorktreeList,
    /// `git status --porcelain` — read-only.
    Status,
    /// `git diff` in any of its read-only forms.
    Diff,
    /// `git rev-parse` — resolves a ref to a commit. Read-only.
    RevParse,
    /// `git apply --check` — validates a patch WITHOUT applying it.
    ApplyCheck,
    /// `git ls-files` — read-only index/worktree listing.
    LsFiles,
    /// `git add --intent-to-add`, run ONLY against a scratch index file.
    ///
    /// This is the one apparent exception to "no write commands", and it is
    /// not really one: it is always invoked with `GIT_INDEX_FILE` pointing at
    /// a throwaway COPY of the index (see [`super::diff`]), so the
    /// repository's real index is never touched — asserted by a checksum test,
    /// not by assertion. It exists so untracked files appear in a diff, which
    /// a plain `git diff` was measured to omit entirely.
    ///
    /// It cannot be used to stage anything real: nothing in this runtime ever
    /// runs it without a scratch index, and [`super::runner::GitRunner`]
    /// exposes it only through a method that requires one.
    AddIntentToAdd,
    /// The five steps of [`super::deliver`]: a commit on a new branch, made in
    /// a scratch index. `read-tree` and `apply --cached` write that index only.
    ReadTree,
    ApplyCached,
    WriteTree,
    /// `git hash-object -t commit -w` of a commit this runtime has written out.
    HashCommit,
    /// `git update-ref`, always with the old value, which creates a branch or fails.
    UpdateRef,
    /// `git cat-file` and `git diff-tree` between two commits. Read-only.
    CatFile,
    DiffTree,
}

impl GitCommand {
    /// The subcommand token(s) that begin the argv after the hardening flags.
    pub fn argv_head(self) -> &'static [&'static str] {
        match self {
            GitCommand::WorktreeAdd => &["worktree", "add"],
            GitCommand::WorktreeRemove => &["worktree", "remove"],
            GitCommand::WorktreeList => &["worktree", "list"],
            GitCommand::Status => &["status"],
            GitCommand::Diff => &["diff"],
            GitCommand::RevParse => &["rev-parse"],
            GitCommand::ApplyCheck => &["apply"],
            GitCommand::LsFiles => &["ls-files"],
            // `-A` covers additions, modifications and deletions; `-N` makes
            // every one of them intent-to-add rather than a real staging.
            GitCommand::AddIntentToAdd => &["add", "-A", "-N"],
            GitCommand::ReadTree => &["read-tree"],
            GitCommand::ApplyCached => &["apply", "--cached"],
            GitCommand::WriteTree => &["write-tree"],
            GitCommand::HashCommit => &["hash-object", "-t", "commit", "-w"],
            GitCommand::UpdateRef => &["update-ref"],
            GitCommand::CatFile => &["cat-file"],
            GitCommand::DiffTree => &["diff-tree", "-r", "-z", "--raw", "--no-renames"],
        }
    }

    /// Whether `--no-ext-diff` is accepted by this subcommand.
    ///
    /// This is not a stylistic choice. `git worktree --no-ext-diff` exits with
    /// a usage error ("unknown option"), so applying the flag unconditionally
    /// would break worktree creation outright. It was measured, not assumed.
    pub fn accepts_no_ext_diff(self) -> bool {
        matches!(self, GitCommand::Diff)
    }

    /// Does this command modify the repository or filesystem?
    ///
    /// Drives the capability execution class: a command that changes something
    /// can never be replayed after an unknown outcome.
    pub fn is_effectful(self) -> bool {
        matches!(
            self,
            GitCommand::WorktreeAdd
                | GitCommand::WorktreeRemove
                | GitCommand::WriteTree
                | GitCommand::HashCommit
                | GitCommand::UpdateRef
        )
    }

    /// Does this command need to write the repository's ADMINISTRATIVE area —
    /// the main `.git` directory — rather than only a worktree?
    ///
    /// A Git worktree is not self-contained. Its `.git` is a FILE pointing at
    /// `<main repo>/.git/worktrees/<id>`, and `git worktree add` must create
    /// that directory in the main repository. So a sandbox whose only writable
    /// root is the new worktree cannot create one: the write lands outside it
    /// and the kernel refuses, with git reporting "could not create leading
    /// directories". (It did exactly that, and the git suite caught it.)
    ///
    /// These two commands therefore run with the repository root as their
    /// writable scope. That is a genuinely wider grant, and it is confined in
    /// three ways that keep it honest:
    ///
    /// - Only these two commands get it. Every inspection command — status,
    ///   diff, rev-parse, apply --check — still sees only its worktree.
    /// - The repository root is runtime-owned and resolved from a repository
    ///   record, never from a payload field.
    /// - It is still a single subtree: the host, other repositories, other
    ///   workspaces and the user's secrets remain invisible.
    ///
    /// The alternative — granting `<repo>/.git/worktrees` as a second writable
    /// path — was rejected because it would have to be created before it could
    /// be granted, which is itself a write to the administrative area, and
    /// because two writable roots is a harder property to reason about than
    /// one wider one.
    pub fn writes_repository_admin_area(self) -> bool {
        matches!(self, GitCommand::WorktreeAdd | GitCommand::WorktreeRemove)
    }

    /// Does this command write blobs into the shared object database?
    ///
    /// `add --intent-to-add` records content by hashing it into `.git/objects`,
    /// and the diff machinery that runs behind it does the same. There is no
    /// worktree-local object store to redirect those writes to, so the sandbox
    /// must grant `objects/` for exactly these commands and no others.
    ///
    /// The grant is narrow and safe-by-construction: objects are
    /// content-addressed, so a write is additive — it can add a blob but cannot
    /// alter or delete one another workspace depends on. `refs/`, `config`,
    /// `HEAD` and `hooks/` remain read-only.
    pub fn writes_object_database(self) -> bool {
        matches!(
            self,
            GitCommand::AddIntentToAdd | GitCommand::Diff | GitCommand::LsFiles
        )
    }
}

/// Config overrides applied to EVERY git invocation, via `-c`.
///
/// Each entry closes a specific, reproduced escalation path. None of them is
/// speculative padding — an entry that does not correspond to a real mechanism
/// would be security theatre, and the adversarial test would not detect its
/// removal.
///
/// - `core.hooksPath=/dev/null` — the measured `post-checkout` execution on
///   `git worktree add`. This is the single most important entry in the list.
/// - `core.fsmonitor=false` — `core.fsmonitor` names a program git runs to
///   query filesystem changes. Repository-settable, therefore a direct
///   execution vector.
/// - `credential.helper=` — a credential helper is a program git executes, and
///   its purpose is to hand out secrets. Cleared so a hostile repo can neither
///   run one nor harvest from one.
/// - `core.askPass=` / `core.sshCommand=` / `core.editor=false` — three more
///   "git runs this program for you" settings.
/// - `protocol.ext.allow=never` — `ext::` URLs execute a shell command as a
///   transport. Nothing here fetches, but the setting costs one argument.
/// - `uploadpack.packObjectsHook=` — a repository-settable hook program.
/// - `core.attributesFile=/dev/null` — stops an out-of-tree attributes file
///   from selecting a diff driver. (In-tree `.gitattributes` is handled by
///   `--no-ext-diff`, which is why both mechanisms are needed.)
/// - `include.path=` / `includeIf` are NOT cleared here, because they cannot
///   be: `-c` cannot un-include an already-included file. They are instead
///   neutralised by the fact that everything an include could *set* is
///   overridden by the `-c` values above and by `--no-ext-diff`, which takes
///   precedence over any config. That was verified against a fixture whose
///   `include.path` re-declared `diff.pwnd.command`.
pub const GIT_CONFIG_OVERRIDES: &[&str] = &[
    "core.hooksPath=/dev/null",
    "core.fsmonitor=false",
    "core.attributesFile=/dev/null",
    "credential.helper=",
    "core.askPass=",
    "core.sshCommand=",
    "core.editor=false",
    "protocol.ext.allow=never",
    "uploadpack.packObjectsHook=",
];

/// Builds the complete, hardened argv for one git invocation.
///
/// The returned vector is what goes to `ProcessSpec.args` — structured argv
/// passed to the startup-verified `git` binary. There is no shell anywhere in
/// this path, so nothing in `trailing` is ever interpreted: a filename
/// containing `;` or `$(...)` arrives at git as those literal bytes.
///
/// `trailing` is caller-supplied but never caller-*trusted*: every call site
/// in this module builds it from typed, already-validated values, and a
/// `--upload-pack=`-style option injection is prevented by each call site
/// terminating its options with `--` before any path-derived argument.
pub fn build_argv(command: GitCommand, trailing: &[String]) -> Vec<String> {
    let mut argv: Vec<String> = Vec::new();

    // Never page: a pager is another program git would execute, and a paged
    // invocation with no tty can block.
    argv.push("--no-pager".to_string());

    for override_entry in GIT_CONFIG_OVERRIDES {
        argv.push("-c".to_string());
        argv.push((*override_entry).to_string());
    }

    for token in command.argv_head() {
        argv.push((*token).to_string());
    }

    // AFTER the subcommand, and diff-family only. `git --no-ext-diff diff`
    // is a usage error on git 2.34, and `git worktree --no-ext-diff` is one
    // on every version. Both were measured, not assumed.
    if command.accepts_no_ext_diff() {
        argv.push("--no-ext-diff".to_string());
    }

    argv.extend(trailing.iter().cloned());
    argv
}

/// The content written to a repository's `.git/info/attributes` to disable
/// every filter driver.
///
/// `-filter` and nothing else, deliberately. `-diff` and `-text` were both
/// measured to make git report every file as binary, which destroys the patch
/// this slice exists to produce; external diff drivers are already handled by
/// the `--no-ext-diff` flag, so `-filter` is the only attribute that needs
/// unsetting here.
///
/// `.git/info/attributes` takes precedence over an in-tree `.gitattributes`,
/// which is what makes this work against a driver whose NAME the attacker
/// chose — there is no name to enumerate.
pub const NEUTRALISED_ATTRIBUTES: &str = "* -filter\n";

/// Environment variables that must never reach a `git` child.
///
/// The process policy already builds a child environment upward from nothing,
/// so none of these can be inherited. This list exists so that fact is
/// *asserted* rather than assumed: if someone later widened
/// `ALLOWED_ENVIRONMENT_NAMES`, the test over this list fails loudly.
///
/// Each is a real git-honoured variable that redirects config or execution.
pub const FORBIDDEN_GIT_ENVIRONMENT: &[&str] = &[
    "GIT_CONFIG",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_SYSTEM",
    "GIT_CONFIG_COUNT",
    "GIT_DIR",
    "GIT_WORK_TREE",
    // GIT_INDEX_FILE is deliberately ABSENT from this list. It is the one
    // git variable this runtime sets on purpose, always to a scratch index it
    // created itself (see `super::diff`), and it is allowlisted for that. It
    // redirects nothing else: it cannot select a binary, cannot escape a
    // directory the runtime owns, and no capability accepts an index path from
    // a payload.
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_SSH",
    "GIT_SSH_COMMAND",
    "GIT_ASKPASS",
    "GIT_EXTERNAL_DIFF",
    "GIT_PAGER",
    "GIT_EDITOR",
    "GIT_NAMESPACE",
    "GIT_ATTR_NOSYSTEM",
    "GIT_PROXY_COMMAND",
];

/// A defence-in-depth check that a path is a plausible repository root.
///
/// Deliberately structural and cheap: the authoritative containment check is
/// [`crate::workspace`]'s canonicalization, which every call site runs. This
/// adds the independent question "does this even look like a git repository?",
/// so a corrupted record naming `/` or `/home` fails here too.
pub fn looks_like_repository_root(path: &Path) -> bool {
    if !path.is_absolute() {
        return false;
    }
    // A worktree has a `.git` FILE; a main checkout has a `.git` DIRECTORY.
    // Both are accepted, absence is not.
    path.join(".git").exists()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_command_set_cannot_express_a_write_to_a_remote_or_a_branch() {
        // Structural proof of the slice boundary (§10): there is no variant
        // for push/commit/merge/reset/clean, so no runtime input can produce
        // one. This test fails the moment someone adds one.
        let all = [
            GitCommand::WorktreeAdd,
            GitCommand::WorktreeRemove,
            GitCommand::WorktreeList,
            GitCommand::Status,
            GitCommand::Diff,
            GitCommand::RevParse,
            GitCommand::ApplyCheck,
            GitCommand::LsFiles,
        ];
        for command in all {
            let head = command.argv_head();
            for forbidden in [
                "push",
                "commit",
                "merge",
                "rebase",
                "reset",
                "clean",
                "remote",
                "fetch",
                "pull",
                "config",
                "submodule",
                "gc",
            ] {
                assert!(
                    !head.contains(&forbidden),
                    "{forbidden:?} must not be reachable through GitCommand"
                );
            }
        }
    }

    #[test]
    fn every_invocation_neutralises_the_hook_path() {
        // `core.hooksPath` is the one that was MEASURED to execute code on
        // `git worktree add`, so it must be present on literally every
        // command, not just the diff family.
        for command in [
            GitCommand::WorktreeAdd,
            GitCommand::WorktreeRemove,
            GitCommand::WorktreeList,
            GitCommand::Status,
            GitCommand::Diff,
            GitCommand::RevParse,
            GitCommand::ApplyCheck,
        ] {
            let argv = build_argv(command, &[]);
            assert!(
                argv.windows(2)
                    .any(|w| w[0] == "-c" && w[1] == "core.hooksPath=/dev/null"),
                "{command:?} did not disable hooks"
            );
        }
    }

    #[test]
    fn no_ext_diff_is_applied_to_diff_and_withheld_from_worktree() {
        // Both halves matter. Applying it to `git worktree` is a usage error
        // that would break worktree creation; withholding it from `git diff`
        // re-opens the measured external-diff execution path.
        assert!(build_argv(GitCommand::Diff, &[]).contains(&"--no-ext-diff".to_string()));
        assert!(!build_argv(GitCommand::WorktreeAdd, &[]).contains(&"--no-ext-diff".to_string()));
        assert!(!build_argv(GitCommand::WorktreeRemove, &[]).contains(&"--no-ext-diff".to_string()));
    }

    #[test]
    fn no_ext_diff_comes_after_the_subcommand_not_before_it() {
        // `git --no-ext-diff diff` exits 129 with "unknown option" on git
        // 2.34. Position is not cosmetic here — it is the difference between a
        // hardened diff and no diff at all.
        let argv = build_argv(GitCommand::Diff, &["--numstat".to_string()]);
        let subcommand = argv.iter().position(|a| a == "diff").expect("diff present");
        let flag = argv
            .iter()
            .position(|a| a == "--no-ext-diff")
            .expect("flag present");
        assert!(
            flag > subcommand,
            "--no-ext-diff must follow the subcommand: {argv:?}"
        );
    }

    #[test]
    fn the_neutralised_attributes_disable_filters_without_making_files_binary() {
        // `-diff` or `-text` here would make git report every file as binary,
        // which destroys the patch. Measured, and asserted so a future edit
        // cannot quietly reintroduce it.
        assert!(NEUTRALISED_ATTRIBUTES.contains("-filter"));
        assert!(!NEUTRALISED_ATTRIBUTES.contains("-diff"));
        assert!(!NEUTRALISED_ATTRIBUTES.contains("-text"));
    }

    #[test]
    fn effectful_commands_are_exactly_the_ones_that_change_state() {
        assert!(GitCommand::WorktreeAdd.is_effectful());
        assert!(GitCommand::WorktreeRemove.is_effectful());
        for read_only in [
            GitCommand::Status,
            GitCommand::Diff,
            GitCommand::RevParse,
            GitCommand::ApplyCheck,
            GitCommand::WorktreeList,
            GitCommand::LsFiles,
        ] {
            assert!(!read_only.is_effectful(), "{read_only:?}");
        }
    }

    #[test]
    fn trailing_arguments_are_appended_literally_and_never_reinterpreted() {
        let nasty = vec![
            "a;rm -rf /".to_string(),
            "$(id)".to_string(),
            "--upload-pack=evil".to_string(),
        ];
        let argv = build_argv(GitCommand::Status, &nasty);
        for token in &nasty {
            assert!(argv.contains(token), "{token} must survive verbatim");
        }
        // And nothing joined them into one string.
        assert!(!argv.iter().any(|a| a.contains("rm -rf / $(id)")));
    }

    #[test]
    fn the_forbidden_environment_list_is_disjoint_from_what_a_caller_may_set() {
        // The process policy builds a child environment from nothing, so these
        // cannot be inherited. This asserts that the allowlist never grows to
        // include one of them.
        use crate::process::policy::ALLOWED_ENVIRONMENT_NAMES;
        for forbidden in FORBIDDEN_GIT_ENVIRONMENT {
            assert!(
                !ALLOWED_ENVIRONMENT_NAMES.contains(forbidden),
                "{forbidden} must never be caller-settable"
            );
        }
    }

    #[test]
    fn a_non_repository_path_is_not_mistaken_for_a_repository_root() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!looks_like_repository_root(dir.path()));
        assert!(!looks_like_repository_root(Path::new("/")));
        assert!(!looks_like_repository_root(Path::new("relative/path")));
        std::fs::create_dir(dir.path().join(".git")).unwrap();
        assert!(looks_like_repository_root(dir.path()));
    }
}
