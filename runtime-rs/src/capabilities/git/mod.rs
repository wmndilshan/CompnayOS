//! The Git capability family (Phase D Slice 14).
//!
//! Five narrow, typed capabilities — `git.worktree.create`,
//! `git.worktree.remove`, `git.status`, `git.diff`, `git.patch.validate` —
//! and deliberately nothing else. This is NOT generic shell access to git
//! (§9/§53): there is no capability that takes a command string, and
//! [`policy::GitCommand`] cannot even express `push`, `merge`, `reset`, `clean`
//! or `remote`. One more, `git.branch.create`, commits an approved patch on a
//! new local branch; see [`deliver`].
//!
//! ## Module split, and why
//!
//! - [`policy`] — WHAT git may be asked to do and with which hardening flags.
//!   Every configuration-directed code-execution vector is closed here, in one
//!   file, so a reviewer can see the complete mitigation set at once.
//! - [`runner`] — HOW git is invoked: through Slice 13's process supervisor,
//!   with structured argv and an environment built from nothing. The single
//!   git-invoking code path in the runtime.
//! - [`worktree`] — worktree create/remove, the two effectful capabilities.
//! - [`status`] — `git.status`, read-only.
//! - [`diff`] — `git.diff` and patch generation, read-only.
//! - [`deliver`] — `git.branch.create`, the only way to make a commit.
//! - [`patch`] — `git.patch.validate`, read-only.
//!
//! ## The boundary this slice does not cross
//!
//! Rust owns deterministic Git mechanics. It does not own who asked for a
//! workspace, why, whether it was approved, or what happens to the resulting
//! patch — all of that is TypeScript control-plane state, exactly as in every
//! prior slice. Nothing here reads a database or evaluates a permission.

pub mod deliver;
pub mod diff;
pub mod patch;
pub mod policy;
pub mod runner;
pub mod status;
pub mod worktree;

pub use runner::GitRunner;
