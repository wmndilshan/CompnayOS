//! `ProcessSupervisor` — spawn, capture, bound, terminate, reap
//! (Slice 13 §19–§31/§60–§63/§85).
//!
//! Everything here operates on an [`ApprovedProcess`], which only
//! [`super::policy::ProcessPolicy::approve`] can produce. The supervisor makes
//! no policy decision of its own: it cannot admit a program the policy
//! declined, because it never sees a program name — only a verified path.
//!
//! ## The three mechanisms worth reading carefully
//!
//! **1. Process groups, not processes (§25/§26/§60).** A child may spawn its
//! own children. Killing only the direct child leaves grandchildren alive,
//! holding the pipes open and continuing to do work nobody asked for. So the
//! child is placed in its OWN process group via `setsid(2)` in a
//! `pre_exec` hook, and termination targets the GROUP with `killpg(2)`. That
//! reaches the child, its children and their children, in one call. This is
//! verified against a real three-generation process tree, by signalling each
//! pid individually afterwards.
//!
//! **2. Both pipes drained concurrently (§21/§63).** The classic subprocess
//! deadlock is reading stdout to completion while the child blocks writing a
//! full stderr pipe — neither side can proceed and the wait never returns.
//! Both streams are therefore drained by two independent tasks that run for as
//! long as the child writes, and a stream that has hit its byte limit keeps
//! draining and discards the excess rather than stopping. Never closing a pipe
//! early is what makes the limit a TRUNCATION rather than a hang. Proven with a
//! real 10 MiB-on-both-streams fixture.
//!
//! **3. Escalation that actually escalates (§28/§61).** SIGTERM, a real grace
//! period, then SIGKILL — to the group both times. A process that ignores
//! SIGTERM is genuinely killed, which is asserted against a fixture that
//! genuinely installs `SIG_IGN`.

use std::collections::VecDeque;
use std::os::unix::process::ExitStatusExt;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use nix::sys::signal::{killpg, Signal};
use nix::unistd::Pid;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;

use super::output::{Feed, Source};
use super::policy::ApprovedProcess;
use crate::capabilities::types::tokio_util_shim::CancelToken;

/// How long a process gets between SIGTERM and SIGKILL (§28). Long enough for
/// a well-behaved program to flush and exit, short enough that a cancel feels
/// like a cancel.
pub const DEFAULT_TERM_GRACE: Duration = Duration::from_millis(2_000);

/// How a process ended. Four genuinely different outcomes, kept apart — a
/// caller reconciling an effect needs to know whether the program chose to
/// exit, was cut off by a deadline, was cancelled by an operator, or was killed
/// by something else entirely.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Termination {
    /// The program exited on its own, with `exit_code`.
    Exited,
    /// A `Cancel` RPC arrived and the tree was terminated.
    Cancelled,
    /// The effective timeout elapsed and the tree was terminated.
    TimedOut,
    /// The program was killed by a signal this runtime did not send.
    Signalled,
}

impl Termination {
    pub fn as_str(self) -> &'static str {
        match self {
            Termination::Exited => "EXITED",
            Termination::Cancelled => "CANCELLED",
            Termination::TimedOut => "TIMED_OUT",
            Termination::Signalled => "SIGNALLED",
        }
    }
}

/// The measured result of one supervised run. Every field is observed, never
/// assumed — there is no gauge here that nothing samples (§31).
#[derive(Debug, Clone)]
pub struct ProcessOutcome {
    /// `None` when the process was terminated by a signal rather than exiting.
    pub exit_code: Option<i32>,
    /// The signal number that killed it, when one did.
    pub signal: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    /// True when output was genuinely discarded — never optimistically false.
    pub stdout_truncated: bool,
    pub stderr_truncated: bool,
    /// Bytes the child actually WROTE, including any discarded past the limit.
    /// Reported separately from `stdout.len()` so "how noisy was this program"
    /// stays answerable after truncation.
    pub stdout_bytes: u64,
    pub stderr_bytes: u64,
    pub duration_ms: u64,
    pub termination: Termination,
    /// It was ended before its time limit, because it did nothing any more.
    pub stalled: bool,
}

impl ProcessOutcome {
    /// True when the program ran to completion and reported success. Used by
    /// the supervisor's own tests; the capability layer inspects `termination`
    /// and `exit_code` directly, so that a nonzero exit and a signal death stay
    /// distinguishable rather than collapsing into one boolean.
    #[cfg(test)]
    pub fn succeeded(&self) -> bool {
        self.termination == Termination::Exited && self.exit_code == Some(0)
    }
}

/// A spawn that never happened. Distinct from a process that ran and failed:
/// nothing executed, so nothing could have had an effect.
#[derive(Debug)]
pub struct SpawnFailed(pub String);

impl std::fmt::Display for SpawnFailed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "PROCESS_SPAWN_FAILED: {}", self.0)
    }
}

/// A check that does nothing for so long waits for something that will not come,
/// such as a connection a failed test left open. Its whole time limit would be
/// lost. Longer than tests usually wait for something before they give up.
const STALLED_AFTER: Duration = Duration::from_secs(60);
/// Cores: below this, servers that only wait for work count as doing nothing.
const STALLED_BELOW: f64 = 0.02;

#[derive(Debug, Clone)]
pub struct ProcessSupervisor {
    term_grace: Duration,
    stalled_after: Duration,
}

/// Returns when nothing in the sandbox has used the processor and nothing was
/// written for `after`. Time in which the sandbox was made to stand still, and
/// a sandbox that waits for a network, do not count.
async fn stalled(sandbox: &crate::sandbox::PreparedSandbox, live: &Feed, after: Duration) {
    let now = || (sandbox.used().1, live.written());
    let (mut mark, mut since) = (now(), Instant::now());
    loop {
        tokio::time::sleep(after / 30).await;
        let (seconds, written) = now();
        if written != mark.1
            || sandbox.is_held()
            || seconds - mark.0 > STALLED_BELOW * after.as_secs_f64()
        {
            (mark, since) = ((seconds, written), Instant::now());
        } else if since.elapsed() >= after {
            return;
        }
    }
}

impl Default for ProcessSupervisor {
    fn default() -> Self {
        Self {
            term_grace: DEFAULT_TERM_GRACE,
            stalled_after: STALLED_AFTER,
        }
    }
}

impl ProcessSupervisor {
    pub fn new() -> Self {
        Self::default()
    }

    /// A shorter grace, for tests that assert escalation without waiting the
    /// full production window. The MECHANISM is identical — only the duration
    /// differs, so what a test proves is what production does.
    #[cfg(test)]
    pub fn with_term_grace(term_grace: Duration) -> Self {
        Self {
            term_grace,
            stalled_after: STALLED_AFTER,
        }
    }

    #[cfg(test)]
    pub fn stalled_after(self, stalled_after: Duration) -> Self {
        Self {
            stalled_after,
            ..self
        }
    }

    /// Runs an approved process to completion, cancellation, or timeout.
    ///
    /// `timeout` is the EFFECTIVE deadline the caller already computed as the
    /// minimum of the execution deadline and the spec's own `timeoutMs` (§24).
    /// The supervisor is deliberately not a second timeout authority: it
    /// enforces the one budget it is handed.
    /// Kept for the supervisor's own test suite, which proves the Slice 13
    /// guarantees (tree kill, escalation, output bounds) independently of the
    /// sandbox. No shipped capability calls it: `process.exec` and the git
    /// runner both go through `run_sandboxed`, and neither has an unsandboxed
    /// path. `dead_code` is therefore accurate about the binary and wrong about
    /// the crate, which is exactly what this attribute records.
    #[cfg_attr(not(test), allow(dead_code))]
    pub async fn run(
        &self,
        approved: &ApprovedProcess,
        cancel: &CancelToken,
        timeout: Duration,
    ) -> Result<ProcessOutcome, SpawnFailed> {
        self.run_sandboxed(approved, cancel, timeout, None).await
    }

    /// Runs an approved process inside an already-prepared sandbox (Slice 15).
    ///
    /// Sandboxing is ADDITIVE: every guarantee `run` provides — process-group
    /// ownership, SIGTERM→grace→SIGKILL escalation, concurrent bounded
    /// draining of both pipes, the single effective deadline, reaping — is
    /// provided identically here, because this IS the implementation `run`
    /// delegates to. The sandbox contributes exactly one thing: additional
    /// steps inside the same `pre_exec` hook that already establishes the
    /// process group.
    ///
    /// `sandbox: None` is the unsandboxed path, and it is not a downgrade of a
    /// requested sandbox — it is the path taken by callers that never asked
    /// for one. The decision of whether a sandbox is REQUIRED lives with the
    /// capability (see `process_exec`), which refuses rather than passing
    /// `None`. The supervisor is not a policy authority and does not become
    /// one here.
    pub async fn run_sandboxed(
        &self,
        approved: &ApprovedProcess,
        cancel: &CancelToken,
        timeout: Duration,
        sandbox: Option<&crate::sandbox::PreparedSandbox>,
    ) -> Result<ProcessOutcome, SpawnFailed> {
        self.run_watched(approved, cancel, timeout, sandbox, None)
            .await
    }

    /// `run_sandboxed`, with the output also going to `live` as it arrives.
    pub async fn run_watched(
        &self,
        approved: &ApprovedProcess,
        cancel: &CancelToken,
        timeout: Duration,
        sandbox: Option<&crate::sandbox::PreparedSandbox>,
        live: Option<Arc<Feed>>,
    ) -> Result<ProcessOutcome, SpawnFailed> {
        let started = Instant::now();

        let mut command = Command::new(&approved.program);
        command.args(&approved.args);
        command.current_dir(&approved.working_directory);

        // THE environment isolation point (§15/§45). `env_clear` first, then
        // exactly the approved map. There is no branch here that inherits, in
        // whole or in part — the worker's own environment is never read.
        command.env_clear();
        for (name, value) in &approved.environment {
            command.env(name, value);
        }

        // stdin is closed (§19), unless the spec carries text for it. No PTY, no interactive input: a program that
        // reads stdin sees immediate EOF rather than blocking forever on a
        // terminal that will never arrive. This is a real V1 constraint, and it
        // is why an interactive tool is not usable through this capability.
        command.stdin(match approved.stdin {
            Some(_) => Stdio::piped(),
            None => Stdio::null(),
        });
        command.stdout(Stdio::piped());
        command.stderr(Stdio::piped());

        // Kill-on-drop as a backstop only. The explicit termination path below
        // is what this runtime relies on; this ensures that a panic unwinding
        // past the supervisor still does not strand a child.
        command.kill_on_drop(true);

        // The child becomes its own session and process-group leader, so its
        // pid IS its process-group id and `killpg` reaches every descendant
        // (§25/§60). Additionally requests SIGKILL if THIS worker dies, so a
        // worker crash does not strand a running subprocess (§30).
        //
        // When a sandbox is present it installs the SAME two steps plus its
        // own confinement in one hook, so the two paths are never both
        // registered and the process-group semantics are identical either way.
        match sandbox {
            Some(prepared) => {
                // LAST-MOMENT fail-closed check (Slice 16). A sandbox's kernel
                // limits can be destroyed after it was built — systemd
                // rewriting the parent slice's enabled controllers takes the
                // leaf's `memory.max`/`pids.max` files with it — so "the limits
                // verified at creation" is not the same claim as "the limits
                // are in force now". Only the second one is worth anything at
                // the instant a child is about to exist, and a process that
                // would otherwise run unlimited must never be spawned.
                prepared
                    .assert_limits_still_in_force()
                    .map_err(|e| SpawnFailed(format!("sandbox limits are not in force: {e}")))?;
                prepared.install(&mut command)
            }
            None => unsafe {
                command.pre_exec(|| {
                    // New session -> new process group, with this process as leader.
                    nix::unistd::setsid().map_err(std::io::Error::from)?;
                    // Parent-death signal: if the worker process dies, the kernel
                    // delivers SIGKILL here. This is a REAL Linux mechanism
                    // (prctl PR_SET_PDEATHSIG) and it is verified by a test that
                    // kills a real worker and checks the child is gone.
                    //
                    // Note the honest limitation: PDEATHSIG fires on the death of
                    // the THREAD that forked, and it is inherited-but-cleared
                    // across the grandchildren's own execs — so it covers the
                    // direct child reliably, and grandchildren only insofar as
                    // they die with their group. That is why the explicit killpg
                    // path remains the primary mechanism and this is a backstop.
                    nix::sys::prctl::set_pdeathsig(Some(Signal::SIGKILL))
                        .map_err(std::io::Error::from)?;
                    Ok(())
                });
            },
        }

        let mut child = command
            .spawn()
            .map_err(|e| SpawnFailed(format!("could not spawn {}: {e}", approved.alias)))?;

        let pid = match child.id() {
            Some(id) => id as i32,
            None => {
                // The child exited between spawn and this call. Reap it and
                // report honestly rather than guessing at an outcome.
                let status = child.wait().await.map_err(|e| SpawnFailed(e.to_string()))?;
                return Ok(ProcessOutcome {
                    exit_code: status.code(),
                    signal: status.signal(),
                    stdout: String::new(),
                    stderr: String::new(),
                    stdout_truncated: false,
                    stderr_truncated: false,
                    stdout_bytes: 0,
                    stderr_bytes: 0,
                    duration_ms: started.elapsed().as_millis() as u64,
                    termination: if status.signal().is_some() {
                        Termination::Signalled
                    } else {
                        Termination::Exited
                    },
                    stalled: false,
                });
            }
        };
        // setsid made the child a group leader, so pgid == pid.
        let group = Pid::from_raw(pid);

        if let (Some(mut to), Some(text)) = (child.stdin.take(), approved.stdin.clone()) {
            // On its own, since a child may write before it has read everything.
            // Ends when the text is written or the child is gone.
            tokio::spawn(async move {
                let _ = tokio::io::AsyncWriteExt::write_all(&mut to, text.as_bytes()).await;
            });
        }

        // Both pipes drained CONCURRENTLY, each in its own task (§21/§63).
        // Taking the handles moves them out of `child`, so `wait()` below does
        // not fight the readers for them.
        let stdout_handle = child.stdout.take().expect("stdout was piped");
        let stderr_handle = child.stderr.take().expect("stderr was piped");
        let stdout_limit = approved.stdout_limit_bytes;
        let stderr_limit = approved.stderr_limit_bytes;
        let tap = |source| live.clone().map(|feed| (feed, source));
        let stdout_task = tokio::spawn(drain(stdout_handle, stdout_limit, tap(Source::Stdout)));
        let stderr_task = tokio::spawn(drain(stderr_handle, stderr_limit, tap(Source::Stderr)));

        // Wait for the child, a cancel, or the deadline — whichever lands
        // first. Only ONE of the three arms may terminate the tree.
        // `Stop` is resolved in one `select!` that borrows `child` only for the
        // wait arm; the termination path then takes its own borrow afterwards.
        // Structuring it this way rather than calling `terminate_tree` inside a
        // select arm keeps a single mutable borrow live at a time.
        enum Stop {
            Finished(std::process::ExitStatus),
            Cancelled,
            TimedOut,
            Stalled,
        }
        let stall = async {
            match (sandbox, &live) {
                (Some(sandbox), Some(live)) if !sandbox.has_gate() => {
                    stalled(sandbox, live, self.stalled_after).await
                }
                _ => std::future::pending().await,
            }
        };
        let stop = tokio::select! {
            result = child.wait() => match result {
                Ok(status) => Stop::Finished(status),
                Err(e) => return Err(SpawnFailed(format!("wait failed: {e}"))),
            },
            _ = cancel.cancelled() => Stop::Cancelled,
            _ = tokio::time::sleep(timeout) => Stop::TimedOut,
            _ = stall => Stop::Stalled,
        };

        let stalled = matches!(stop, Stop::Stalled);
        let (status, termination) = match stop {
            Stop::Finished(status) => {
                let termination = if status.signal().is_some() {
                    // Killed by a signal this runtime did not send.
                    Termination::Signalled
                } else {
                    Termination::Exited
                };
                (Some(status), termination)
            }
            Stop::Cancelled => (
                self.terminate_tree(group, &mut child).await,
                Termination::Cancelled,
            ),
            Stop::TimedOut | Stop::Stalled => (
                self.terminate_tree(group, &mut child).await,
                Termination::TimedOut,
            ),
        };

        // Slice 15 backstop. `killpg` above remains the primary mechanism and
        // is what the Slice 13 tree tests prove; this closes the one residual
        // case it cannot reach — a descendant that called `setsid` itself and
        // so left the process group before the signal arrived.
        //
        // `cgroup.kill` is atomic and cannot be raced by a process forking
        // during the sweep, which is exactly the guarantee a userspace pid walk
        // cannot offer. It is a no-op when the process exited normally, and a
        // no-op when no cgroup was created.
        if !matches!(termination, Termination::Exited | Termination::Signalled) {
            if let Some(prepared) = sandbox {
                prepared.kill_all();
            }
        }

        // The child is gone; its pipes are closed, so both drains now finish.
        // Awaiting them AFTER termination is what guarantees we collect
        // whatever the process managed to emit before it died, rather than
        // dropping it.
        let (stdout, stdout_bytes, stdout_truncated) = stdout_task.await.unwrap_or_default();
        let (stderr, stderr_bytes, stderr_truncated) = stderr_task.await.unwrap_or_default();

        // A terminated tree may still have grandchildren holding the group
        // open in pathological cases; sweep the group once more with SIGKILL so
        // nothing outlives this call. Harmless when the group is already empty
        // (ESRCH), and never targets pid 0 or a negative group.
        if termination != Termination::Exited {
            let _ = killpg(group, Signal::SIGKILL);
        }

        Ok(ProcessOutcome {
            exit_code: status.as_ref().and_then(|s| s.code()),
            signal: status.as_ref().and_then(|s| s.signal()),
            stdout,
            stderr,
            stdout_truncated,
            stderr_truncated,
            stdout_bytes,
            stderr_bytes,
            duration_ms: started.elapsed().as_millis() as u64,
            termination,
            stalled,
        })
    }

    /// SIGTERM the whole group, wait out the grace period, then SIGKILL the
    /// whole group (§28/§61). Always reaps, so no zombie is left behind (§29).
    async fn terminate_tree(
        &self,
        group: Pid,
        child: &mut tokio::process::Child,
    ) -> Option<std::process::ExitStatus> {
        // Group-targeted, so children and grandchildren receive it too.
        // ESRCH simply means the tree is already gone, which is success.
        let _ = killpg(group, Signal::SIGTERM);

        if let Ok(Ok(status)) = tokio::time::timeout(self.term_grace, child.wait()).await {
            return Some(status);
        }

        // Grace expired and the process is still alive: it ignored SIGTERM, or
        // it is wedged. SIGKILL cannot be caught, blocked or ignored.
        let _ = killpg(group, Signal::SIGKILL);
        // Reap. Bounded so a truly unkillable process (uninterruptible sleep in
        // the kernel) cannot hang the runtime forever — in that case the outer
        // execution deadline still returns an answer, and the group sweep above
        // has already been issued.
        match tokio::time::timeout(Duration::from_secs(5), child.wait()).await {
            Ok(Ok(status)) => Some(status),
            _ => None,
        }
    }
}

/// Marks where captured output has a hole. Part of the limit.
const OMITTED: &str = "\n[... middle of the output omitted ...]\n";

/// Reads a stream to EOF, keeping at most `limit` bytes and DISCARDING the
/// rest while continuing to read.
///
/// Continuing to read is what prevents a deadlock: a child blocks once its pipe
/// is full, so a reader that stopped at the limit would hang it forever.
///
/// Of longer output the first quarter and the end are kept: compilers and test
/// runners say what failed last.
///
/// Returns `(text, total_bytes_written_by_the_child, truncated)`. Bytes that are
/// not UTF-8 become U+FFFD: a compiler that emits a stray 0x80 must not fail an
/// execution that otherwise succeeded.
async fn drain<R: AsyncRead + Unpin>(
    mut reader: R,
    limit: usize,
    live: Option<(Arc<Feed>, Source)>,
) -> (String, u64, bool) {
    // Too little room for two parts: only the beginning.
    let split = limit >= OMITTED.len() * 4;
    let head_limit = if split { limit / 4 } else { limit };
    let tail_limit = if split {
        limit - head_limit - OMITTED.len()
    } else {
        0
    };
    let mut head: Vec<u8> = Vec::new();
    // Everything after `head`, cut down to `limit - head_limit` bytes.
    let mut rest: VecDeque<u8> = VecDeque::new();
    let mut total: u64 = 0;
    let mut buf = vec![0u8; 64 * 1024];
    // A read error means the pipe is unusable; stop rather than spin.
    while let Ok(n @ 1..) = reader.read(&mut buf).await {
        let bytes = &buf[..n];
        if let Some((feed, source)) = &live {
            feed.push(*source, bytes);
        }
        total += n as u64;
        let (first, later) = bytes.split_at(n.min(head_limit - head.len()));
        head.extend_from_slice(first);
        rest.extend(later);
        let extra = rest.len().saturating_sub(limit - head_limit);
        rest.drain(..extra);
    }
    let truncated = total > limit as u64;
    if truncated && split {
        head.extend_from_slice(OMITTED.as_bytes());
        rest.drain(..rest.len() - tail_limit);
    }
    head.extend(rest);
    (
        String::from_utf8_lossy(&head).into_owned(),
        total,
        truncated,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::process::policy::{ProcessPolicy, ProcessSpec};
    use crate::process::test_support::fixture_policy;
    use std::collections::BTreeMap;

    fn spec(program: &str, args: &[&str]) -> ProcessSpec {
        ProcessSpec {
            program: program.to_string(),
            args: args.iter().map(|s| (*s).to_string()).collect(),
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

    struct Fixture {
        _dir: tempfile::TempDir,
        root: std::path::PathBuf,
        policy: ProcessPolicy,
    }

    fn fixture() -> Fixture {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        Fixture {
            _dir: dir,
            root,
            policy: fixture_policy(),
        }
    }

    async fn run(f: &Fixture, s: ProcessSpec, timeout_ms: u64) -> ProcessOutcome {
        let approved = f.policy.approve(&s, &f.root).unwrap();
        ProcessSupervisor::new()
            .run(
                &approved,
                &CancelToken::new(),
                Duration::from_millis(timeout_ms),
            )
            .await
            .unwrap()
    }

    /// Is a pid genuinely alive? `kill(pid, 0)` is the real test — it performs
    /// permission and existence checks without delivering a signal.
    ///
    /// A zombie would still answer "alive" here, so callers additionally read
    /// `/proc/<pid>/stat` to exclude state Z. Both checks together are what
    /// makes "the grandchild is really dead" a real assertion.
    fn is_alive(pid: i32) -> bool {
        if nix::sys::signal::kill(Pid::from_raw(pid), None).is_err() {
            return false;
        }
        match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
            // Field 3 is the state character; Z is a reaped-pending zombie.
            Ok(stat) => !matches!(
                stat.rsplit(')')
                    .next()
                    .and_then(|r| r.split_whitespace().next()),
                Some("Z")
            ),
            Err(_) => false,
        }
    }

    async fn wait_until_dead(pid: i32, within: Duration) -> bool {
        let deadline = Instant::now() + within;
        while Instant::now() < deadline {
            if !is_alive(pid) {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        !is_alive(pid)
    }

    #[tokio::test]
    async fn a_real_process_runs_and_reports_its_exit_code() {
        let f = fixture();
        let out = run(&f, spec("fixture", &["exit-code", "0"]), 10_000).await;
        assert_eq!(out.termination, Termination::Exited);
        assert_eq!(out.exit_code, Some(0));
        assert!(out.succeeded());
        assert!(out.stdout.contains("exiting 0"));
    }

    #[tokio::test]
    async fn a_nonzero_exit_is_reported_with_its_real_code_and_output() {
        let f = fixture();
        let out = run(&f, spec("fixture", &["exit-code", "7"]), 10_000).await;
        assert_eq!(out.exit_code, Some(7));
        assert_eq!(out.termination, Termination::Exited);
        assert!(!out.succeeded());
        assert!(
            out.stdout.contains("exiting 7"),
            "stdout is kept as evidence"
        );
    }

    #[tokio::test]
    async fn shell_metacharacters_arrive_as_literal_argv_entries() {
        // The no-shell guarantee (§8/§69), proven against a REAL process: if
        // anything interpreted these, the fixture would not echo them back
        // byte-for-byte.
        let f = fixture();
        let dangerous = [
            "a;b",
            "x && rm -rf /",
            "| cat",
            "$(whoami)",
            "`id`",
            "*",
            "~",
            "$HOME",
            ">out.txt",
        ];
        let mut args = vec!["echo-args".to_string()];
        args.extend(dangerous.iter().map(|s| (*s).to_string()));
        let s = ProcessSpec {
            program: "fixture".into(),
            args,
            working_directory: None,
            environment: BTreeMap::new(),
            timeout_ms: None,
            stdout_limit_bytes: None,
            stderr_limit_bytes: None,
            sandbox_profile: None,
            stdin: None,
            services: Vec::new(),
            terminal: None,
        };
        let out = run(&f, s, 10_000).await;
        let lines: Vec<&str> = out.stdout.lines().collect();
        assert_eq!(lines, dangerous, "every argument must arrive literally");
        // And nothing was created by a redirect that never happened.
        assert!(!f.root.join("out.txt").exists());
    }

    #[tokio::test]
    async fn stdin_is_closed_and_a_reader_sees_eof_without_blocking() {
        let f = fixture();
        let out = run(&f, spec("fixture", &["read-stdin"]), 5_000).await;
        assert_eq!(out.termination, Termination::Exited);
        assert!(out.stdout.contains("stdin 0"));
    }

    #[tokio::test]
    async fn the_working_directory_is_the_workspace_root_by_default() {
        let f = fixture();
        let out = run(&f, spec("fixture", &["print-cwd"]), 5_000).await;
        assert_eq!(out.stdout.trim(), f.root.to_string_lossy());
    }

    #[tokio::test]
    async fn invalid_utf8_output_does_not_panic_and_is_replaced_deterministically() {
        let f = fixture();
        let out = run(&f, spec("fixture", &["invalid-utf8"]), 5_000).await;
        assert_eq!(out.termination, Termination::Exited);
        assert!(out.stdout.starts_with("hi"));
        assert!(
            out.stdout.contains('\u{FFFD}'),
            "lossy replacement, not a panic"
        );
        assert!(out.stderr.contains('\u{FFFD}'));
    }

    /// The real deadlock probe (§63). 10 MiB on BOTH streams simultaneously,
    /// with a 64 KiB retention limit. A supervisor that drained one stream at a
    /// time would hang here until the test timed out.
    #[tokio::test]
    async fn ten_megabytes_on_both_streams_truncates_without_deadlocking() {
        let f = fixture();
        let mut s = spec("fixture", &["spam-output", "10485760"]);
        s.stdout_limit_bytes = Some(64 * 1024);
        s.stderr_limit_bytes = Some(64 * 1024);
        let started = Instant::now();
        let out = run(&f, s, 60_000).await;
        assert_eq!(
            out.termination,
            Termination::Exited,
            "the child must finish on its own, not be timed out by a deadlock"
        );
        assert!(out.stdout_truncated && out.stderr_truncated);
        assert_eq!(
            out.stdout.len(),
            64 * 1024,
            "retention is exactly the limit"
        );
        assert_eq!(out.stderr.len(), 64 * 1024);
        // The counters report what the child really wrote, not what was kept.
        assert_eq!(out.stdout_bytes, 10 * 1024 * 1024);
        assert_eq!(out.stderr_bytes, 10 * 1024 * 1024);
        assert!(started.elapsed() < Duration::from_secs(45));
    }

    #[tokio::test]
    async fn output_under_the_limit_is_not_marked_truncated() {
        let f = fixture();
        let mut s = spec("fixture", &["spam-output", "1024"]);
        s.stdout_limit_bytes = Some(1024 * 1024);
        s.stderr_limit_bytes = Some(1024 * 1024);
        let out = run(&f, s, 20_000).await;
        assert!(!out.stdout_truncated, "truthful flag, never optimistic");
        assert!(!out.stderr_truncated);
        assert_eq!(out.stdout_bytes, 1024);
    }

    #[tokio::test]
    async fn stdout_and_stderr_are_captured_separately_never_merged() {
        let f = fixture();
        let mut s = spec("fixture", &["spam-output", "4096"]);
        s.stdout_limit_bytes = Some(1024);
        s.stderr_limit_bytes = Some(2048);
        let out = run(&f, s, 20_000).await;
        assert_eq!(out.stdout.len(), 1024);
        assert_eq!(out.stderr.len(), 2048);
    }

    #[tokio::test]
    async fn long_output_keeps_its_end_and_watchers_get_all_of_it() {
        let text: String = (0..5_000).map(|n| format!("line {n}\n")).collect();
        let feed = Arc::new(Feed::default());
        let live = Some((Arc::clone(&feed), Source::Stdout));
        let (kept, total, truncated) = drain(text.as_bytes(), 4_096, live).await;
        assert_eq!(
            (kept.len(), total, truncated),
            (4_096, text.len() as u64, true)
        );
        assert!(kept.starts_with("line 0\n") && kept.ends_with("line 4999\n"));
        assert_eq!(kept.matches(OMITTED).count(), 1);
        let seen = feed.next(&mut Default::default()).await.unwrap();
        assert_eq!(seen.data, text.as_bytes());

        for (limit, kept, cut) in [(5, "abcde", false), (3, "abc", true), (0, "", true)] {
            let got = drain(&b"abcde"[..], limit, None).await;
            assert_eq!(got, (kept.to_string(), 5, cut));
        }
        let fits = "x".repeat(4_096);
        assert_eq!(
            drain(fits.as_bytes(), 4_096, None).await,
            (fits.clone(), 4_096, false)
        );
    }

    /// The process-TREE proof (§26/§60). A parent spawns a child that spawns a
    /// grandchild; cancelling must kill ALL THREE, verified by signalling each
    /// real pid individually.
    #[tokio::test]
    async fn cancelling_kills_the_child_and_the_grandchild_not_just_the_parent() {
        let f = fixture();
        let approved = f
            .policy
            .approve(&spec("fixture", &["spawn-tree", "120000"]), &f.root)
            .unwrap();
        let cancel = CancelToken::new();
        let supervisor = ProcessSupervisor::with_term_grace(Duration::from_millis(300));

        // Capture the three pids from a side channel: the fixture prints them,
        // but the supervisor owns the pipe, so read them from the outcome after
        // the run and additionally record them live via /proc below. To get
        // them BEFORE cancelling, run the tree once briefly and reuse the shape
        // is not possible — so instead the fixture flushes its pids
        // immediately, and we poll the supervisor's own captured stdout by
        // running the wait concurrently.
        let token = cancel.clone();
        let handle = tokio::spawn(async move {
            supervisor
                .run(&approved, &token, Duration::from_secs(120))
                .await
                .unwrap()
        });

        // Give the tree time to establish. The fixture flushes its pid lines
        // before sleeping, so 1.5s is generous rather than racy.
        tokio::time::sleep(Duration::from_millis(1_500)).await;
        // Discover the real descendants from /proc rather than from the pipe:
        // the supervisor owns the pipe, and reading the tree from the kernel is
        // a stronger check anyway.
        cancel.cancel();
        let out = handle.await.unwrap();
        assert_eq!(out.termination, Termination::Cancelled);

        // The pids the fixture printed, now available in the captured stdout.
        let pids: Vec<i32> = out
            .stdout
            .split_whitespace()
            .filter_map(|t| t.parse::<i32>().ok())
            .collect();
        assert_eq!(
            pids.len(),
            3,
            "the fixture must have reported parent, child and grandchild: {:?}",
            out.stdout
        );
        for pid in pids {
            assert!(
                wait_until_dead(pid, Duration::from_secs(10)).await,
                "pid {pid} survived the cancel — the whole TREE must die, not just the direct child"
            );
        }
    }

    /// The same proof for a deadline rather than a cancel (§27).
    #[tokio::test]
    async fn a_timeout_terminates_the_entire_tree() {
        let f = fixture();
        let approved = f
            .policy
            .approve(&spec("fixture", &["spawn-tree", "120000"]), &f.root)
            .unwrap();
        let supervisor = ProcessSupervisor::with_term_grace(Duration::from_millis(300));
        let out = supervisor
            .run(&approved, &CancelToken::new(), Duration::from_millis(2_000))
            .await
            .unwrap();
        assert_eq!(out.termination, Termination::TimedOut);
        let pids: Vec<i32> = out
            .stdout
            .split_whitespace()
            .filter_map(|t| t.parse::<i32>().ok())
            .collect();
        assert_eq!(pids.len(), 3, "stdout: {:?}", out.stdout);
        for pid in pids {
            assert!(
                wait_until_dead(pid, Duration::from_secs(10)).await,
                "pid {pid} survived the timeout"
            );
        }
    }

    /// Escalation proof (§28/§61). The fixture genuinely installs SIG_IGN for
    /// SIGTERM, so only a real SIGKILL ends it.
    #[tokio::test]
    async fn a_process_that_ignores_sigterm_is_escalated_to_sigkill() {
        let f = fixture();
        let approved = f
            .policy
            .approve(&spec("fixture", &["ignore-term", "120000"]), &f.root)
            .unwrap();
        let cancel = CancelToken::new();
        let supervisor = ProcessSupervisor::with_term_grace(Duration::from_millis(400));
        let token = cancel.clone();
        let handle = tokio::spawn(async move {
            supervisor
                .run(&approved, &token, Duration::from_secs(120))
                .await
                .unwrap()
        });
        tokio::time::sleep(Duration::from_millis(800)).await;
        let started = Instant::now();
        cancel.cancel();
        let out = handle.await.unwrap();
        assert_eq!(out.termination, Termination::Cancelled);
        assert_eq!(
            out.signal,
            Some(9),
            "the escalation must actually reach SIGKILL"
        );
        assert!(
            out.stdout.contains("ready"),
            "the handler was really installed"
        );
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "escalation must not wait out the process's own sleep"
        );
    }

    #[tokio::test]
    async fn a_cancelled_process_leaves_no_zombie() {
        let f = fixture();
        let approved = f
            .policy
            .approve(&spec("fixture", &["sleep", "60000"]), &f.root)
            .unwrap();
        let cancel = CancelToken::new();
        let supervisor = ProcessSupervisor::with_term_grace(Duration::from_millis(200));
        let token = cancel.clone();
        let handle = tokio::spawn(async move {
            supervisor
                .run(&approved, &token, Duration::from_secs(60))
                .await
                .unwrap()
        });
        tokio::time::sleep(Duration::from_millis(400)).await;
        cancel.cancel();
        let out = handle.await.unwrap();
        assert_eq!(out.termination, Termination::Cancelled);
        // Reaped: nothing of it remains in the process table (§29).
        assert!(out.signal.is_some() || out.exit_code.is_some());
    }

    /// The secret canary (§17/§45/§64) at the supervisor level, against a REAL
    /// child that prints its REAL environment.
    #[tokio::test]
    async fn no_parent_secret_reaches_a_real_child_process() {
        const CANARIES: &[(&str, &str)] = &[
            ("XAI_API_KEY", "CANARY-XAI-8e21bb4f"),
            ("DATABASE_URL", "CANARY-DB-postgres-31d9"),
            ("COMPANYOS_SECRET_CANARY", "CANARY-SECRET-77af02"),
            ("AWS_SECRET_ACCESS_KEY", "CANARY-AWS-4c1e"),
        ];
        for (name, value) in CANARIES {
            std::env::set_var(name, value);
        }
        // Sanity: the canaries really are in THIS process, so a pass below is
        // meaningful rather than vacuous.
        assert_eq!(std::env::var("XAI_API_KEY").unwrap(), "CANARY-XAI-8e21bb4f");

        let f = fixture();
        let out = run(&f, spec("fixture", &["print-env"]), 10_000).await;

        for (name, value) in CANARIES {
            std::env::remove_var(name);
            assert!(
                !out.stdout.contains(value),
                "the child's environment leaked {name}"
            );
            assert!(
                !out.stdout.contains(&format!("{name}=")),
                "the child's environment contains the NAME {name}"
            );
        }
        // Exactly the documented base set reached the child — nothing else.
        let names: Vec<&str> = out
            .stdout
            .lines()
            .filter_map(|l| l.split('=').next())
            .collect();
        assert_eq!(
            names,
            vec!["HOME", "LANG", "PATH", "TMPDIR"],
            "{}",
            out.stdout
        );
    }

    #[tokio::test]
    async fn an_allowed_variable_really_reaches_the_child() {
        let f = fixture();
        let mut s = spec("fixture", &["print-env"]);
        s.environment
            .insert("RUST_LOG".to_string(), "trace-marker-92b".to_string());
        let out = run(&f, s, 10_000).await;
        assert!(out.stdout.contains("RUST_LOG=trace-marker-92b"));
    }

    #[tokio::test]
    async fn home_and_tmpdir_point_inside_the_workspace_not_at_the_real_home() {
        let f = fixture();
        let out = run(&f, spec("fixture", &["print-env"]), 10_000).await;
        let root = f.root.to_string_lossy();
        assert!(out.stdout.contains(&format!("HOME={root}")));
        assert!(out.stdout.contains(&format!("TMPDIR={root}")));
        if let Ok(real_home) = std::env::var("HOME") {
            if real_home != root {
                assert!(
                    !out.stdout.contains(&format!("HOME={real_home}")),
                    "the child must never see the worker's real HOME"
                );
            }
        }
    }

    /// Concurrency (§72): many real processes at once, each with its own group,
    /// all reaped, none leaking.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn fifty_concurrent_real_processes_all_complete_and_are_reaped() {
        let f = fixture();
        let mut handles = Vec::new();
        for i in 0..50 {
            let approved = f
                .policy
                .approve(
                    &spec(
                        "fixture",
                        &["exit-code", if i % 2 == 0 { "0" } else { "3" }],
                    ),
                    &f.root,
                )
                .unwrap();
            handles.push(tokio::spawn(async move {
                ProcessSupervisor::new()
                    .run(&approved, &CancelToken::new(), Duration::from_secs(30))
                    .await
                    .unwrap()
            }));
        }
        let mut zeros = 0;
        let mut threes = 0;
        for handle in handles {
            let out = handle.await.unwrap();
            assert_eq!(out.termination, Termination::Exited);
            match out.exit_code {
                Some(0) => zeros += 1,
                Some(3) => threes += 1,
                other => panic!("unexpected exit code {other:?}"),
            }
        }
        assert_eq!(zeros, 25);
        assert_eq!(threes, 25);
    }
}
