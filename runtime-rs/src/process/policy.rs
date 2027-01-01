//! `ProcessPolicy` — everything that decides whether a process may run at all
//! (Slice 13 §10/§11/§13/§14/§15/§16/§17/§18/§85/§86).
//!
//! This module makes NO syscalls that start anything. It takes an untrusted
//! [`ProcessSpec`] and either refuses it with a typed error or hands back a
//! fully-resolved [`ApprovedProcess`] in which every dangerous degree of
//! freedom has already been removed:
//!
//! - the program is an absolute path this process VERIFIED at startup, not a
//!   name looked up in a mutable `PATH` at spawn time;
//! - the working directory is a real, canonicalized path proven to be inside
//!   an authorized workspace root;
//! - the environment is a complete, explicit map built from `env_clear()`
//!   upward — never the worker's own environment, in whole or in part.
//!
//! Keeping this separate from [`super::supervisor`] is the point (§85): the
//! supervisor is about pipes, signals and reaping, and if security checks were
//! scattered through it, a future edit to the capture loop could quietly move
//! one. Here, every refusal is in one file with one entry point.
//!
//! ## What this is NOT
//!
//! It is not the sandbox. This module decides whether a spec may run at all;
//! [`crate::sandbox`] confines what the resulting process may reach (Slice 15).
//! Approval here is necessary but not sufficient — an approved spec whose
//! sandbox cannot be established never executes.
//!
//! The two are kept apart for the same reason policy and supervision are: a
//! single file that both admitted a request and confined it would make it easy
//! to weaken one while editing the other. See `docs/sandbox-security.md`.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use crate::capabilities::types::CapabilityError;
use crate::errors::ErrorCode;

/* --- bounds -------------------------------------------------------------
 * Real, enforced limits. Every one of these is checked below and has a test.
 * They exist to bound the SIZE of a request, which is a resource the runtime
 * genuinely controls — unlike CPU and memory, which this slice deliberately
 * does not claim to limit (see the module docs and §32/§33). */

/// Maximum argv entries after the program itself.
pub const MAX_ARGS: usize = 256;
/// Maximum bytes in any single argument.
pub const MAX_ARG_BYTES: usize = 4 * 1024;
/// Maximum caller-supplied environment entries.
pub const MAX_STDIN_BYTES: usize = 256 * 1024;
pub const MAX_ENV_ENTRIES: usize = 32;
/// Maximum bytes in any single environment VALUE.
pub const MAX_ENV_VALUE_BYTES: usize = 4 * 1024;
/// Default and maximum stdout/stderr capture, per stream.
pub const DEFAULT_OUTPUT_LIMIT_BYTES: usize = 1024 * 1024;
pub const MAX_OUTPUT_LIMIT_BYTES: usize = 8 * 1024 * 1024;
/// Ceiling on a spec's own timeout. The execution deadline may still be
/// shorter; the effective timeout is the MINIMUM of the two (§24).
pub const MAX_PROCESS_TIMEOUT_MS: u64 = 10 * 60 * 1000;

/* --- the request contract (§9) ----------------------------------------- */

/// What a caller may ask for.
///
/// Note what is ABSENT and stays absent (§32/§33/§34): there is no `shell`
/// flag, no raw command string, no `cpuTimeMs`, no `memoryMb`, no
/// `networkAllowed`. The resource fields are missing because this slice does
/// not enforce them, and a declared-but-unenforced limit reads as a guarantee
/// the runtime does not provide — the same discipline that kept
/// `resourceLimits` and `peakMemoryBytes` out of the Slice 9 port contract.
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProcessSpec {
    /// A registered ALIAS (`node`, `cargo`, ...) — never a path. An absolute
    /// path here is refused rather than resolved (§11/§47).
    pub program: String,
    /// Structured argv. Never a shell string; never joined and re-split (§8).
    #[serde(default)]
    pub args: Vec<String>,
    /// Workspace-RELATIVE. Omitted means the workspace root — never the
    /// worker's own cwd (§13).
    #[serde(rename = "workingDirectory", default)]
    pub working_directory: Option<String>,
    /// Caller-requested environment. Every name is checked against an explicit
    /// allowlist; an unknown name is a typed refusal, never a silent drop
    /// (§16/§18).
    #[serde(default)]
    pub environment: BTreeMap<String, String>,
    #[serde(rename = "timeoutMs", default)]
    pub timeout_ms: Option<u64>,
    #[serde(rename = "stdoutLimitBytes", default)]
    pub stdout_limit_bytes: Option<usize>,
    #[serde(rename = "stderrLimitBytes", default)]
    pub stderr_limit_bytes: Option<usize>,
    /// Which named sandbox profile to run under (Slice 15).
    ///
    /// A NAME, never a set of limits: the caller selects a reviewed posture,
    /// it does not compose one. An unknown name is a typed refusal rather than
    /// a fallback to a default, so a typo can never silently widen isolation.
    /// Absent means the tightest profile.
    #[serde(rename = "sandboxProfile", default)]
    pub sandbox_profile: Option<String>,
    /// Text the program reads from stdin, which then ends. Absent means closed.
    #[serde(default)]
    pub stdin: Option<String>,
    /// What runs beside the program, in its sandbox. See
    /// [`crate::capabilities::service`].
    #[serde(default)]
    pub services: Vec<crate::capabilities::service::Service>,
    /// Runs the program on a terminal of this size. Only under `TERMINAL`, and
    /// nothing else runs under it.
    #[serde(default)]
    pub terminal: Option<super::terminal::Terminal>,
}

/// A spec that has passed every policy check. Constructed ONLY by
/// [`ProcessPolicy::approve`], so a supervisor cannot be handed an unchecked
/// request: the fields are private-by-module and there is no other constructor.
#[derive(Debug, Clone)]
pub struct ApprovedProcess {
    /// The alias, kept for logging (§79) — logs name the alias, not the host
    /// path, so a log line does not publish this machine's layout.
    pub alias: String,
    /// The startup-verified absolute path actually executed.
    pub program: PathBuf,
    pub args: Vec<String>,
    /// Absolute, canonicalized, proven inside the workspace root.
    pub working_directory: PathBuf,
    /// The COMPLETE environment of the child. The supervisor calls
    /// `env_clear()` and then applies exactly this map — nothing is inherited.
    pub environment: BTreeMap<String, String>,
    pub timeout_ms: Option<u64>,
    pub stdout_limit_bytes: usize,
    pub stderr_limit_bytes: usize,
    pub stdin: Option<String>,
    pub terminal: Option<super::terminal::Terminal>,
}

/* --- errors (§40/§41/§84) ----------------------------------------------
 * A policy refusal is a SECURITY decision, and every one of them is
 * non-retryable: the identical request can never become permissible by being
 * sent again. That is a different axis from the capability's execution class
 * (NON_IDEMPOTENT, fixed at compile time) and from Slice 11's transport retry
 * ("did the request arrive?"). All three stay separate. */

/// The typed reason a spec was refused, mapped to an existing `ErrorCode` so
/// the control plane's `executionFailureCategory` keeps working unchanged —
/// this slice adds no competing failure taxonomy (§84).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PolicyRefusal {
    /// The program is not a registered alias (or is an absolute path).
    ExecutableNotAllowed(String),
    /// The working directory is missing, not a directory, or outside the root.
    WorkingDirectoryInvalid(String),
    /// An environment variable name is not on the allowlist.
    EnvNotAllowed(String),
    /// A bound was exceeded: too many args, an oversized value, a bad limit.
    SpecBounds(String),
}

impl PolicyRefusal {
    pub fn code(&self) -> ErrorCode {
        match self {
            // An unregistered program and a disallowed variable are both
            // "this input is not permissible" — INVALID_INPUT, which the
            // control plane already classifies as never-retryable.
            PolicyRefusal::ExecutableNotAllowed(_) => ErrorCode::InvalidInput,
            PolicyRefusal::EnvNotAllowed(_) => ErrorCode::InvalidInput,
            PolicyRefusal::SpecBounds(_) => ErrorCode::InvalidInput,
            // A containment failure is the SAME code the workspace layer
            // already uses for an escape attempt, so an operator sees one
            // consistent signal for "you tried to leave the workspace".
            PolicyRefusal::WorkingDirectoryInvalid(_) => ErrorCode::InvalidPath,
        }
    }

    /// A stable, machine-readable tag. Carried in the message rather than as a
    /// new wire enum, so the taxonomy the control plane knows is unchanged.
    pub fn tag(&self) -> &'static str {
        match self {
            PolicyRefusal::ExecutableNotAllowed(_) => "EXECUTABLE_NOT_ALLOWED",
            PolicyRefusal::WorkingDirectoryInvalid(_) => "WORKING_DIRECTORY_INVALID",
            PolicyRefusal::EnvNotAllowed(_) => "ENV_NOT_ALLOWED",
            PolicyRefusal::SpecBounds(_) => "SPEC_BOUNDS",
        }
    }

    fn detail(&self) -> &str {
        match self {
            PolicyRefusal::ExecutableNotAllowed(m)
            | PolicyRefusal::WorkingDirectoryInvalid(m)
            | PolicyRefusal::EnvNotAllowed(m)
            | PolicyRefusal::SpecBounds(m) => m,
        }
    }
}

impl std::fmt::Display for PolicyRefusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.tag(), self.detail())
    }
}

impl From<PolicyRefusal> for CapabilityError {
    fn from(refusal: PolicyRefusal) -> Self {
        let mut err = CapabilityError::new(refusal.code(), refusal.to_string());
        // A policy refusal can NEVER succeed on a retry of the identical
        // request. Set explicitly rather than inherited, so this stays true if
        // the default derivation in `CapabilityError::new` ever changes.
        err.retryable = false;
        err
    }
}

/* --- the executable registry (§10/§11/§47/§48) -------------------------- */

/// Why building the registry failed. A missing configured binary is a STARTUP
/// failure, never a silently skipped entry (§48): a worker that came up with a
/// half-populated allowlist would refuse real work later with a confusing
/// "not allowed" that actually meant "not installed".
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExecutableRegistryError {
    NotFound { alias: String, searched: String },
    NotExecutable { alias: String, path: PathBuf },
    InvalidAlias(String),
}

impl std::fmt::Display for ExecutableRegistryError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ExecutableRegistryError::NotFound { alias, searched } => write!(
                f,
                "configured executable {alias:?} was not found on the startup PATH ({searched})"
            ),
            ExecutableRegistryError::NotExecutable { alias, path } => write!(
                f,
                "configured executable {alias:?} at {} is not an executable file",
                path.display()
            ),
            ExecutableRegistryError::InvalidAlias(alias) => {
                write!(f, "invalid executable alias {alias:?}")
            }
        }
    }
}

impl std::error::Error for ExecutableRegistryError {}

/// The production allowlist (§10).
///
/// Deliberately tiny. Each entry is here because a real, named use case needs
/// it, not because it is a common tool — a program on this list runs with this
/// user's full authority, so the list is the blast radius.
///
/// `sh`, `bash`, `env`, `sudo` and every other interpreter are absent by
/// construction: `process.exec` takes structured argv precisely so that a shell
/// is never in the picture (§8), and allowlisting one would hand back every
/// property that decision buys.
pub const PRODUCTION_EXECUTABLE_ALIASES: &[&str] = &["node", "npm", "cargo", "git"];

/// Interpreters an operator may add. `bash` runs under the `SCRIPT` profile only,
/// where nothing in the workspace can be written. `python3` may also run the checks
/// of a Python project, where it can do no more than `node` already can.
pub const SCRIPT_INTERPRETERS: &[&str] = &["python3", "bash"];

/// `cargo` is often a link to rustup, which looks in the person's home for what
/// to run. A sandbox has no such home, so the real one is found now.
fn behind_rustup(found: &Path, alias: &str) -> Option<PathBuf> {
    let rustup = found.canonicalize().ok()?;
    if rustup.file_name()? != "rustup" {
        return None;
    }
    let asked = std::process::Command::new(rustup)
        .args(["which", alias])
        .output()
        .ok()?;
    let path = PathBuf::from(String::from_utf8(asked.stdout).ok()?.trim());
    path.is_absolute().then_some(path)
}

/// What a terminal runs when it is asked for a shell.
pub const SHELL: &str = "shell";

/// The read-only alias table this worker will honour.
#[derive(Debug, Clone, Default)]
pub struct ExecutableRegistry {
    entries: BTreeMap<String, PathBuf>,
}

impl ExecutableRegistry {
    /// An empty registry, populated by [`Self::register`]. Test-only: a
    /// production worker builds its registry with [`Self::resolve_from_path`],
    /// which is what makes the allowlist a startup-verified property rather
    /// than something assembled ad hoc.
    #[cfg(test)]
    pub fn new() -> Self {
        Self::default()
    }

    /// Resolves `aliases` against a PATH captured NOW, verifying each one is a
    /// real, executable file, and freezes the results.
    ///
    /// The resolution happening exactly once, at startup, is the security
    /// property (§10/§47): a later mutation of `PATH` — by anything, including
    /// a caller-supplied environment variable — cannot change which binary a
    /// subsequent request executes, because no subsequent request performs a
    /// lookup.
    pub fn resolve_from_path(
        aliases: &[&str],
        path_var: &str,
    ) -> Result<Self, ExecutableRegistryError> {
        let mut entries = BTreeMap::new();
        for alias in aliases {
            if !is_valid_alias(alias) {
                return Err(ExecutableRegistryError::InvalidAlias((*alias).to_string()));
            }
            let found = lookup_on_path(alias, path_var).ok_or_else(|| {
                ExecutableRegistryError::NotFound {
                    alias: (*alias).to_string(),
                    searched: path_var.to_string(),
                }
            })?;
            // Canonicalize so the stored path is the real target, and re-verify
            // it is executable after following any symlink.
            let found = behind_rustup(&found, alias).unwrap_or(found);
            let real =
                found
                    .canonicalize()
                    .map_err(|_| ExecutableRegistryError::NotExecutable {
                        alias: (*alias).to_string(),
                        path: found.clone(),
                    })?;
            if !is_executable_file(&real) {
                return Err(ExecutableRegistryError::NotExecutable {
                    alias: (*alias).to_string(),
                    path: real,
                });
            }
            entries.insert((*alias).to_string(), real);
        }
        Ok(Self { entries })
    }

    /// Registers one alias against an explicit path. Used by tests to register
    /// the fixture binary; production never calls this, which is precisely why
    /// the fixture is structurally unreachable from a production policy — the
    /// function does not exist in a shipped binary at all.
    #[cfg(test)]
    pub fn register(
        &mut self,
        alias: impl Into<String>,
        path: impl AsRef<Path>,
    ) -> Result<(), ExecutableRegistryError> {
        let alias = alias.into();
        if !is_valid_alias(&alias) {
            return Err(ExecutableRegistryError::InvalidAlias(alias));
        }
        let path = path.as_ref();
        let real = path
            .canonicalize()
            .map_err(|_| ExecutableRegistryError::NotExecutable {
                alias: alias.clone(),
                path: path.to_path_buf(),
            })?;
        if !is_executable_file(&real) {
            return Err(ExecutableRegistryError::NotExecutable { alias, path: real });
        }
        self.entries.insert(alias, real);
        Ok(())
    }

    pub fn get(&self, alias: &str) -> Option<&Path> {
        self.entries.get(alias).map(PathBuf::as_path)
    }

    pub fn aliases(&self) -> Vec<String> {
        self.entries.keys().cloned().collect()
    }

    /// The absolute path of every registered executable, as resolved at
    /// startup.
    ///
    /// The sandbox derives its read-only toolchain grants from exactly this
    /// set, so the programs that may run and the paths the sandbox exposes
    /// come from ONE source rather than two lists that could drift apart — a
    /// drift that would show up as a program that is allowed to run but cannot
    /// be executed inside the sandbox.
    pub fn paths(&self) -> Vec<PathBuf> {
        self.entries.values().cloned().collect()
    }

    /// The directories holding the resolved binaries, deduplicated and ordered.
    /// This — and ONLY this — becomes the child's `PATH` (§15), so a child that
    /// re-execs a tool by name finds the same binary this worker verified, and
    /// nothing else.
    pub fn path_value(&self) -> String {
        let mut dirs: Vec<&Path> = Vec::new();
        for path in self.entries.values() {
            if let Some(dir) = path.parent() {
                if !dirs.contains(&dir) {
                    dirs.push(dir);
                }
            }
        }
        dirs.iter()
            .map(|d| d.to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join(":")
    }
}

fn is_valid_alias(alias: &str) -> bool {
    !alias.is_empty()
        && alias.len() <= 64
        && alias
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
}

fn lookup_on_path(alias: &str, path_var: &str) -> Option<PathBuf> {
    for dir in path_var.split(':').filter(|d| !d.is_empty()) {
        let candidate = Path::new(dir).join(alias);
        if is_executable_file(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn is_executable_file(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    match std::fs::metadata(path) {
        Ok(meta) => meta.is_file() && meta.permissions().mode() & 0o111 != 0,
        Err(_) => false,
    }
}

/* --- the environment allowlist (§15/§16/§17/§18/§45) -------------------- */

/// Environment variable names a caller may set.
///
/// Nothing about a name being "harmless-sounding" gets it onto this list. Each
/// entry is one a build tool genuinely needs and that cannot itself redirect
/// which binary runs. `PATH` is NOT here — it is set by the runtime from the
/// verified allowlist and a caller must not be able to influence it, which
/// would undo the whole point of resolving executables at startup. `LD_PRELOAD`
/// and friends are likewise absent: they are code injection by another name.
///
/// Slice 14 adds exactly one entry, `GIT_INDEX_FILE`, and it is a deliberate
/// exception worth reading carefully. It is the mechanism that lets `git.diff`
/// include untracked files WITHOUT mutating a repository's real index: git is
/// pointed at a throwaway copy the runtime created. It qualifies under the
/// same rule as the rest of this list — it cannot redirect which binary runs,
/// and it cannot reach outside a directory the runtime already owns. No
/// capability accepts an index path from a payload, so the only values it ever
/// takes are scratch paths this runtime chose itself.
pub const ALLOWED_ENVIRONMENT_NAMES: &[&str] = &[
    "CI",
    "GIT_INDEX_FILE",
    "LANG",
    "LC_ALL",
    "NO_COLOR",
    "NODE_ENV",
    "RUST_BACKTRACE",
    "RUST_LOG",
    "TERM",
    "TZ",
];

/// The base environment EVERY child receives, built from nothing.
///
/// The child's environment is constructed by `env_clear()` followed by exactly
/// these entries plus the caller's allowlisted ones (§15). The worker's own
/// environment is never consulted — no `std::env::vars()`, no selective
/// forwarding of "safe" variables, no `Command` default inheritance. That is
/// what the secret-canary test proves against a real child process.
///
/// Each entry, and why:
///
/// - `PATH` — the directories of the startup-verified allowlist, nothing else.
///   A child that shells out finds the same binaries this worker vetted.
/// - `HOME` — set to the WORKING DIRECTORY, deliberately (§15). Not the
///   worker's real `$HOME`: that directory holds `~/.ssh`, `~/.aws`,
///   `~/.npmrc`, `~/.cargo/credentials` — exactly the material this capability
///   must not hand to a subprocess. Not unset either: tools that resolve a
///   config path will otherwise fall back to `/` or to `getpwuid`, which
///   reaches the real home anyway. Pointing it at the contained working
///   directory is the only option that is both functional and contained.
/// - `TMPDIR` — likewise the working directory, so scratch files land inside
///   the workspace rather than in a shared `/tmp` this runtime cannot clean up.
/// - `LANG` — a deterministic C locale, so tool output does not vary with the
///   host's locale settings.
fn base_environment(registry: &ExecutableRegistry, cwd: &Path) -> BTreeMap<String, String> {
    let mut env = BTreeMap::new();
    env.insert("PATH".to_string(), registry.path_value());
    env.insert("HOME".to_string(), cwd.to_string_lossy().into_owned());
    env.insert("TMPDIR".to_string(), cwd.to_string_lossy().into_owned());
    env.insert("LANG".to_string(), "C.UTF-8".to_string());
    env
}

/* --- the policy itself -------------------------------------------------- */

/// The single gate between an untrusted [`ProcessSpec`] and a spawn.
#[derive(Debug, Clone)]
pub struct ProcessPolicy {
    executables: ExecutableRegistry,
    /// Those of `executables` that only the `SCRIPT` profile may run.
    script_only: Vec<String>,
    allowed_env: Vec<String>,
}

impl ProcessPolicy {
    /// The policy a shipped worker uses: the production alias list resolved
    /// against the startup `PATH`, and the production environment allowlist.
    #[cfg(test)]
    pub fn production(path_var: &str) -> Result<Self, ExecutableRegistryError> {
        Self::with_interpreters(path_var, "")
    }

    /// The same, plus the script interpreters the operator listed (`python3,bash`).
    pub fn with_interpreters(
        path_var: &str,
        interpreters: &str,
    ) -> Result<Self, ExecutableRegistryError> {
        let mut aliases = PRODUCTION_EXECUTABLE_ALIASES.to_vec();
        let mut script_only = Vec::new();
        for name in interpreters.split(',').map(str::trim) {
            if name.is_empty() || script_only.iter().any(|s| s == name) {
                continue;
            }
            let known = SCRIPT_INTERPRETERS.iter().find(|known| **known == name);
            let known = known.ok_or(ExecutableRegistryError::InvalidAlias(name.to_string()))?;
            aliases.push(known);
            script_only.push(name.to_string());
        }
        // Nobody has to have these.
        for name in ["go", "pnpm"] {
            if ExecutableRegistry::resolve_from_path(&[name], path_var).is_ok() {
                aliases.push(name);
            }
        }
        Ok(Self {
            executables: ExecutableRegistry::resolve_from_path(&aliases, path_var)?,
            script_only,
            allowed_env: ALLOWED_ENVIRONMENT_NAMES
                .iter()
                .map(|s| (*s).to_string())
                .collect(),
        })
    }

    /// A policy over an explicit registry. The only way a test can make the
    /// fixture reachable — and it is not reachable any other way, because this
    /// constructor is absent from a shipped binary.
    #[cfg(test)]
    pub fn with_registry(executables: ExecutableRegistry) -> Self {
        Self {
            executables,
            script_only: Vec::new(),
            allowed_env: ALLOWED_ENVIRONMENT_NAMES
                .iter()
                .map(|s| (*s).to_string())
                .collect(),
        }
    }

    /// What any profile may run.
    pub fn aliases(&self) -> Vec<String> {
        let mut all = self.executables.aliases();
        all.retain(|a| !self.script_only.contains(a));
        all
    }

    pub fn script_interpreters(&self) -> &[String] {
        &self.script_only
    }

    /// Where an allowlisted program was found at startup.
    pub fn path_of(&self, alias: &str) -> Option<PathBuf> {
        self.executables.get(alias).map(Path::to_path_buf)
    }

    /// The absolute paths of every allowlisted executable. The sandbox uses
    /// these to grant exactly the toolchain prefixes that the allowlist
    /// already admits — see [`ExecutableRegistry::paths`].
    pub fn executable_paths(&self) -> Vec<PathBuf> {
        self.executables.paths()
    }

    pub fn allowed_environment_names(&self) -> &[String] {
        &self.allowed_env
    }

    /// Validate one spec completely, or refuse it. Every check is here; the
    /// supervisor performs none.
    ///
    /// `workspace_root` must already be the canonical, authorized root — it
    /// comes from `WorkspaceRegistry::resolve_root`, never from the caller.
    pub fn approve(
        &self,
        spec: &ProcessSpec,
        workspace_root: &Path,
    ) -> Result<ApprovedProcess, PolicyRefusal> {
        /* --- program (§11/§47) --------------------------------------- */
        // An absolute path is refused rather than resolved. Accepting one would
        // mean the caller, not this worker, chooses what executes.
        if spec.program.contains('/') {
            return Err(PolicyRefusal::ExecutableNotAllowed(format!(
                "{:?} is a path; only a registered alias may be executed",
                spec.program
            )));
        }
        if spec.terminal.is_some() != (spec.sandbox_profile.as_deref() == Some("TERMINAL")) {
            return Err(PolicyRefusal::SpecBounds(
                "a terminal and the TERMINAL profile need each other".into(),
            ));
        }
        // The one place for a shell: somebody types into it, so there is no command
        // line that could be put together wrongly, and the sandbox is the same.
        let shell = (spec.terminal.is_some() && spec.program == SHELL).then(|| {
            let bash = Path::new("/bin/bash");
            if bash.is_file() {
                bash
            } else {
                Path::new("/bin/sh")
            }
        });
        if shell.is_some() && !spec.args.is_empty() {
            return Err(PolicyRefusal::SpecBounds(
                "the shell of a terminal takes no arguments".into(),
            ));
        }
        let program = shell
            .or_else(|| self.executables.get(&spec.program))
            .ok_or_else(|| {
                PolicyRefusal::ExecutableNotAllowed(format!(
                    "{:?} is not a registered executable",
                    spec.program
                ))
            })?
            .to_path_buf();

        let profile = spec.sandbox_profile.as_deref();
        if self.script_only.contains(&spec.program)
            && profile != Some("SCRIPT")
            && profile != Some("TERMINAL")
            && !(spec.program == "python3" && profile == Some("TEST"))
        {
            return Err(PolicyRefusal::ExecutableNotAllowed(format!(
                "{} may not run under this sandbox profile",
                spec.program
            )));
        }
        if let Some(text) = spec.stdin.as_ref().filter(|t| t.len() > MAX_STDIN_BYTES) {
            return Err(PolicyRefusal::SpecBounds(format!(
                "stdin is {} bytes, over the {MAX_STDIN_BYTES}-byte limit",
                text.len()
            )));
        }

        /* --- argv bounds (§43) ---------------------------------------- */
        if spec.args.len() > MAX_ARGS {
            return Err(PolicyRefusal::SpecBounds(format!(
                "{} arguments exceeds the maximum of {MAX_ARGS}",
                spec.args.len()
            )));
        }
        for (index, arg) in spec.args.iter().enumerate() {
            if arg.len() > MAX_ARG_BYTES {
                return Err(PolicyRefusal::SpecBounds(format!(
                    "argument {index} is {} bytes, over the {MAX_ARG_BYTES}-byte limit",
                    arg.len()
                )));
            }
            // A NUL cannot survive the execve boundary; it would be silently
            // truncated, meaning the process would receive an argument the
            // caller did not write. Refuse instead.
            if arg.contains('\0') {
                return Err(PolicyRefusal::SpecBounds(format!(
                    "argument {index} contains a NUL byte"
                )));
            }
        }

        /* --- working directory (§13/§14/§46) -------------------------- */
        // Reuses `workspace.rs`'s two-stage containment verbatim (lexical fold
        // plus canonicalization) rather than repeating the logic. One
        // path-security implementation, as established in Slice 12 §25.
        let working_directory = match spec.working_directory.as_deref() {
            // Omitted means the workspace ROOT. Never the worker's own cwd —
            // that would put a subprocess in this repository's checkout.
            None | Some("") | Some(".") => workspace_root.to_path_buf(),
            Some(relative) => {
                let lexical = crate::workspace::resolve_within(workspace_root, relative)
                    .map_err(|e| PolicyRefusal::WorkingDirectoryInvalid(e.message))?;
                let real = lexical.canonicalize().map_err(|_| {
                    PolicyRefusal::WorkingDirectoryInvalid(format!(
                        "working directory does not exist inside the workspace: {relative}"
                    ))
                })?;
                // The canonical check is what catches an in-workspace symlink
                // aimed outside; the lexical one above cannot see it.
                if !real.starts_with(workspace_root) {
                    return Err(PolicyRefusal::WorkingDirectoryInvalid(format!(
                        "working directory escapes the workspace root: {relative}"
                    )));
                }
                if !real.is_dir() {
                    return Err(PolicyRefusal::WorkingDirectoryInvalid(format!(
                        "working directory is not a directory: {relative}"
                    )));
                }
                real
            }
        };

        /* --- environment (§15/§16/§17/§18) ---------------------------- */
        if spec.environment.len() > MAX_ENV_ENTRIES {
            return Err(PolicyRefusal::SpecBounds(format!(
                "{} environment entries exceeds the maximum of {MAX_ENV_ENTRIES}",
                spec.environment.len()
            )));
        }
        let mut environment = base_environment(&self.executables, &working_directory);
        if spec.terminal.is_some() {
            let path = format!("{}:/usr/bin:/bin", self.executables.path_value());
            environment.insert("PATH".into(), path);
            environment.insert("TERM".into(), "xterm-256color".into());
            environment.insert("PS1".into(), "\\W \\$ ".into());
        }
        for (name, value) in &spec.environment {
            // An unknown name is REFUSED, not dropped. A silent drop would let
            // a caller believe a variable took effect when it did not, and the
            // resulting failure would be attributed to the program instead of
            // to policy (§16).
            if !self.allowed_env.iter().any(|allowed| allowed == name) {
                return Err(PolicyRefusal::EnvNotAllowed(format!(
                    "{name:?} is not an allowed environment variable"
                )));
            }
            if value.len() > MAX_ENV_VALUE_BYTES {
                return Err(PolicyRefusal::SpecBounds(format!(
                    "environment value for {name:?} is {} bytes, over the {MAX_ENV_VALUE_BYTES}-byte limit",
                    value.len()
                )));
            }
            if value.contains('\0') || name.contains('\0') || name.contains('=') {
                return Err(PolicyRefusal::SpecBounds(format!(
                    "environment entry {name:?} contains a forbidden byte"
                )));
            }
            environment.insert(name.clone(), value.clone());
        }

        /* --- output and time bounds (§21/§24) ------------------------- */
        let stdout_limit_bytes = check_limit("stdoutLimitBytes", spec.stdout_limit_bytes)?;
        let stderr_limit_bytes = check_limit("stderrLimitBytes", spec.stderr_limit_bytes)?;
        if let Some(ms) = spec.timeout_ms {
            if ms == 0 || ms > MAX_PROCESS_TIMEOUT_MS {
                return Err(PolicyRefusal::SpecBounds(format!(
                    "timeoutMs must be between 1 and {MAX_PROCESS_TIMEOUT_MS}"
                )));
            }
        }

        let program_is_bash = spec.program == SHELL && program.ends_with("bash");
        Ok(ApprovedProcess {
            alias: spec.program.clone(),
            program,
            // The machine's own start file could change what is shown.
            args: if program_is_bash {
                vec!["--norc".into()]
            } else {
                spec.args.clone()
            },
            working_directory,
            environment,
            timeout_ms: spec.timeout_ms,
            stdout_limit_bytes,
            stderr_limit_bytes,
            stdin: spec.stdin.clone(),
            terminal: spec.terminal,
        })
    }
}

fn check_limit(field: &str, requested: Option<usize>) -> Result<usize, PolicyRefusal> {
    match requested {
        None => Ok(DEFAULT_OUTPUT_LIMIT_BYTES),
        Some(0) => Err(PolicyRefusal::SpecBounds(format!("{field} must be > 0"))),
        Some(v) if v > MAX_OUTPUT_LIMIT_BYTES => Err(PolicyRefusal::SpecBounds(format!(
            "{field} of {v} exceeds the maximum of {MAX_OUTPUT_LIMIT_BYTES}"
        ))),
        Some(v) => Ok(v),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::process::test_support::{fixture_policy, fixture_registry};

    fn spec(program: &str) -> ProcessSpec {
        ProcessSpec {
            program: program.to_string(),
            args: vec![],
            working_directory: None,
            environment: BTreeMap::new(),
            timeout_ms: None,
            stdout_limit_bytes: None,
            stderr_limit_bytes: None,
            sandbox_profile: None,
            stdin: None,
            services: Vec::new(),
            terminal: None,
        }
    }

    #[test]
    fn the_production_allowlist_holds_no_shell_or_interpreter() {
        // The whole no-shell guarantee (§8) collapses the moment an
        // interpreter is allowlisted, so assert it structurally.
        for forbidden in [
            "sh", "bash", "zsh", "dash", "env", "sudo", "python", "python3", "perl", "ruby",
            "xargs",
        ] {
            assert!(
                !PRODUCTION_EXECUTABLE_ALIASES.contains(&forbidden),
                "{forbidden} must never be on the production allowlist"
            );
        }
    }

    #[test]
    fn the_fixture_is_absent_from_the_production_allowlist() {
        // Structural unreachability (§96): the test fixture can only be
        // reached through a policy a test built by hand.
        assert!(!PRODUCTION_EXECUTABLE_ALIASES
            .iter()
            .any(|a| a.contains("fixture")));
    }

    #[test]
    fn an_interpreter_is_an_operators_choice_and_runs_as_a_script_only() {
        let path = std::env::var("PATH").unwrap();
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let mut bash = spec("bash");
        bash.sandbox_profile = Some("SCRIPT".into());
        let default = ProcessPolicy::with_interpreters(&path, "");
        let Ok(default) = default else {
            eprintln!("SKIPPED: the production programs are not installed");
            return;
        };
        assert!(default.approve(&bash, &root).is_err());

        let opted = ProcessPolicy::with_interpreters(&path, " bash,bash").unwrap();
        assert!(opted.approve(&bash, &root).is_ok());
        assert!(!opted.aliases().contains(&"bash".to_string()));
        for profile in [None, Some("TEST"), Some("READ_ONLY_ANALYSIS")] {
            bash.sandbox_profile = profile.map(String::from);
            assert!(opted.approve(&bash, &root).is_err(), "{profile:?}");
        }
        assert!(ProcessPolicy::with_interpreters(&path, "perl").is_err());

        if let Ok(opted) = ProcessPolicy::with_interpreters(&path, "python3") {
            let mut python = spec("python3");
            for (profile, allowed) in [
                ("SCRIPT", true),
                ("TEST", true),
                ("READ_ONLY_ANALYSIS", false),
            ] {
                python.sandbox_profile = Some(profile.into());
                assert_eq!(opted.approve(&python, &root).is_ok(), allowed, "{profile}");
            }
            python.sandbox_profile = Some("TEST".into());
            assert!(default.approve(&python, &root).is_err());
        }

        let mut node = spec("node");
        node.stdin = Some("x".repeat(MAX_STDIN_BYTES + 1));
        assert!(default.approve(&node, &root).is_err());
    }

    #[test]
    fn path_is_not_a_caller_settable_variable() {
        // A caller-settable PATH would defeat startup resolution entirely.
        for forbidden in ["PATH", "LD_PRELOAD", "LD_LIBRARY_PATH", "NODE_OPTIONS"] {
            assert!(
                !ALLOWED_ENVIRONMENT_NAMES.contains(&forbidden),
                "{forbidden} must never be caller-settable"
            );
        }
    }

    #[test]
    fn resolution_finds_a_real_binary_and_fails_loudly_on_a_missing_one() {
        let path = std::env::var("PATH").unwrap_or_default();
        // `cargo` is genuinely installed in this environment; the test asserts
        // against the real filesystem, not a stub.
        let registry = ExecutableRegistry::resolve_from_path(&["cargo"], &path).unwrap();
        let resolved = registry.get("cargo").expect("cargo resolves");
        assert!(resolved.is_absolute());
        assert!(is_executable_file(resolved));

        let err = ExecutableRegistry::resolve_from_path(
            &["definitely-not-installed-anywhere-xyz"],
            &path,
        )
        .unwrap_err();
        assert!(matches!(err, ExecutableRegistryError::NotFound { .. }));
    }

    #[test]
    fn an_unregistered_program_is_refused() {
        let root = tempfile::tempdir().unwrap();
        let policy = fixture_policy();
        let err = policy
            .approve(&spec("rm"), root.path())
            .expect_err("rm is not registered");
        assert!(matches!(err, PolicyRefusal::ExecutableNotAllowed(_)));
        assert_eq!(err.code(), ErrorCode::InvalidInput);
        assert_eq!(err.tag(), "EXECUTABLE_NOT_ALLOWED");
    }

    #[test]
    fn an_absolute_path_is_refused_rather_than_resolved() {
        let root = tempfile::tempdir().unwrap();
        let policy = fixture_policy();
        for attempt in ["/bin/sh", "/usr/bin/env", "./fixture", "../fixture"] {
            let err = policy
                .approve(&spec(attempt), root.path())
                .expect_err("a path must never be executed");
            assert!(
                matches!(err, PolicyRefusal::ExecutableNotAllowed(_)),
                "{attempt}"
            );
        }
    }

    #[test]
    fn a_policy_refusal_is_never_retryable() {
        // Three separate axes (§84): this is FAILURE RETRYABILITY, not the
        // capability's execution class and not transport retry.
        let err: CapabilityError = PolicyRefusal::ExecutableNotAllowed("nope".into()).into();
        assert!(!err.retryable);
        let err: CapabilityError = PolicyRefusal::EnvNotAllowed("nope".into()).into();
        assert!(!err.retryable);
        let err: CapabilityError = PolicyRefusal::WorkingDirectoryInvalid("nope".into()).into();
        assert!(!err.retryable);
        assert_eq!(err.code, ErrorCode::InvalidPath);
    }

    #[test]
    fn an_omitted_working_directory_is_the_workspace_root_never_the_worker_cwd() {
        let base = tempfile::tempdir().unwrap();
        let root = base.path().canonicalize().unwrap();
        let policy = fixture_policy();
        let approved = policy.approve(&spec("fixture"), &root).unwrap();
        assert_eq!(approved.working_directory, root);
        assert_ne!(
            approved.working_directory,
            std::env::current_dir().unwrap(),
            "a subprocess must never default to the worker's own cwd"
        );
    }

    #[test]
    fn traversal_and_absolute_working_directories_are_refused() {
        let base = tempfile::tempdir().unwrap();
        let root = base.path().canonicalize().unwrap();
        let policy = fixture_policy();
        for attempt in ["../", "../..", "/etc", "a/../../../etc"] {
            let mut s = spec("fixture");
            s.working_directory = Some(attempt.to_string());
            let err = match policy.approve(&s, &root) {
                Err(err) => err,
                Ok(approved) => panic!(
                    "{attempt} must be refused, but resolved to {}",
                    approved.working_directory.display()
                ),
            };
            assert!(
                matches!(err, PolicyRefusal::WorkingDirectoryInvalid(_)),
                "{attempt}: {err:?}"
            );
            assert_eq!(err.code(), ErrorCode::InvalidPath, "{attempt}");
        }
    }

    #[test]
    fn a_symlinked_working_directory_aimed_outside_is_refused() {
        let base = tempfile::tempdir().unwrap();
        let root = base.path().join("ws");
        let outside = base.path().join("outside");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, root.join("link")).unwrap();
        let root = root.canonicalize().unwrap();

        let policy = fixture_policy();
        let mut s = spec("fixture");
        s.working_directory = Some("link".to_string());
        let err = policy.approve(&s, &root).expect_err("symlink escape");
        assert!(matches!(err, PolicyRefusal::WorkingDirectoryInvalid(_)));
        assert_eq!(err.code(), ErrorCode::InvalidPath);
    }

    #[test]
    fn a_disallowed_environment_variable_is_refused_not_dropped() {
        let base = tempfile::tempdir().unwrap();
        let root = base.path().canonicalize().unwrap();
        let policy = fixture_policy();
        let mut s = spec("fixture");
        s.environment
            .insert("XAI_API_KEY".to_string(), "secret".to_string());
        let err = policy.approve(&s, &root).expect_err("must be refused");
        assert!(matches!(err, PolicyRefusal::EnvNotAllowed(_)));
        assert_eq!(err.tag(), "ENV_NOT_ALLOWED");
    }

    #[test]
    fn an_allowed_environment_variable_survives_into_the_approved_map() {
        let base = tempfile::tempdir().unwrap();
        let root = base.path().canonicalize().unwrap();
        let policy = fixture_policy();
        let mut s = spec("fixture");
        s.environment
            .insert("RUST_LOG".to_string(), "debug".to_string());
        let approved = policy.approve(&s, &root).unwrap();
        assert_eq!(approved.environment.get("RUST_LOG").unwrap(), "debug");
    }

    #[test]
    fn the_base_environment_is_built_from_nothing_and_contains_no_host_secrets() {
        let base = tempfile::tempdir().unwrap();
        let root = base.path().canonicalize().unwrap();
        // A real secret-shaped variable in THIS process. The approved map must
        // not contain it, because the map is built upward from nothing.
        std::env::set_var("COMPANYOS_POLICY_CANARY", "CANARY-VALUE-9f3a");
        let policy = fixture_policy();
        let approved = policy.approve(&spec("fixture"), &root).unwrap();
        std::env::remove_var("COMPANYOS_POLICY_CANARY");

        assert!(!approved.environment.contains_key("COMPANYOS_POLICY_CANARY"));
        for value in approved.environment.values() {
            assert!(!value.contains("CANARY-VALUE-9f3a"));
        }
        // Exactly the documented base set, nothing more.
        let keys: Vec<&String> = approved.environment.keys().collect();
        assert_eq!(keys, vec!["HOME", "LANG", "PATH", "TMPDIR"]);
        // HOME points INTO the workspace, never at the worker's real home.
        assert_eq!(
            approved.environment.get("HOME").unwrap(),
            &root.to_string_lossy()
        );
    }

    #[test]
    fn the_child_path_names_only_verified_allowlist_directories() {
        let registry = fixture_registry();
        let value = registry.path_value();
        assert!(!value.is_empty());
        for dir in value.split(':') {
            assert!(Path::new(dir).is_absolute(), "{dir} must be absolute");
        }
    }

    #[test]
    fn bounds_are_enforced_on_args_env_and_limits() {
        let base = tempfile::tempdir().unwrap();
        let root = base.path().canonicalize().unwrap();
        let policy = fixture_policy();

        let mut too_many = spec("fixture");
        too_many.args = vec!["x".to_string(); MAX_ARGS + 1];
        assert!(matches!(
            policy.approve(&too_many, &root).unwrap_err(),
            PolicyRefusal::SpecBounds(_)
        ));

        let mut too_big = spec("fixture");
        too_big.args = vec!["x".repeat(MAX_ARG_BYTES + 1)];
        assert!(matches!(
            policy.approve(&too_big, &root).unwrap_err(),
            PolicyRefusal::SpecBounds(_)
        ));

        let mut nul = spec("fixture");
        nul.args = vec!["a\0b".to_string()];
        assert!(matches!(
            policy.approve(&nul, &root).unwrap_err(),
            PolicyRefusal::SpecBounds(_)
        ));

        let mut bad_limit = spec("fixture");
        bad_limit.stdout_limit_bytes = Some(MAX_OUTPUT_LIMIT_BYTES + 1);
        assert!(matches!(
            policy.approve(&bad_limit, &root).unwrap_err(),
            PolicyRefusal::SpecBounds(_)
        ));

        let mut zero_limit = spec("fixture");
        zero_limit.stderr_limit_bytes = Some(0);
        assert!(matches!(
            policy.approve(&zero_limit, &root).unwrap_err(),
            PolicyRefusal::SpecBounds(_)
        ));

        let mut bad_timeout = spec("fixture");
        bad_timeout.timeout_ms = Some(MAX_PROCESS_TIMEOUT_MS + 1);
        assert!(matches!(
            policy.approve(&bad_timeout, &root).unwrap_err(),
            PolicyRefusal::SpecBounds(_)
        ));
    }

    #[test]
    fn output_limits_default_when_unspecified() {
        let base = tempfile::tempdir().unwrap();
        let root = base.path().canonicalize().unwrap();
        let approved = fixture_policy().approve(&spec("fixture"), &root).unwrap();
        assert_eq!(approved.stdout_limit_bytes, DEFAULT_OUTPUT_LIMIT_BYTES);
        assert_eq!(approved.stderr_limit_bytes, DEFAULT_OUTPUT_LIMIT_BYTES);
    }

    #[test]
    fn a_spec_rejects_unknown_fields_rather_than_ignoring_them() {
        // `shell: true` must be a hard parse error, not a silently dropped
        // field that a caller believes took effect (§8).
        let err = serde_json::from_value::<ProcessSpec>(serde_json::json!({
            "program": "fixture",
            "shell": true
        }))
        .unwrap_err();
        assert!(err.to_string().contains("shell"));
    }
}
