//! A program on a pseudo-terminal, for as long as somebody uses it.
//!
//! It differs from [`super::supervisor`] in three things: its three streams are one
//! terminal, it can be written to while it runs, and it ends when nobody has used
//! it for a while. Sandbox, cancellation and deadline are the same.
//!
//! The program leads a session of its own inside the sandbox, so Ctrl-C and job
//! control work. Shells ignore SIGTERM, so its end is the end of the whole group.

use std::fs::File;
use std::io::{Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::process::ExitStatusExt;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{sync_channel, Receiver};
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::process::Command;

use super::output::{Feed, Input, Source};
use super::policy::ApprovedProcess;
use super::supervisor::{ProcessOutcome, SpawnFailed, Termination};
use crate::capabilities::types::tokio_util_shim::CancelToken;
use crate::sandbox::PreparedSandbox;

/// Keystrokes and pastes that the program has not read yet.
const WAITING_INPUTS: usize = 256;

/// A terminal nobody has used for this long is closed.
const IDLE: Duration = Duration::from_secs(30 * 60);

/// What a request says about its terminal.
#[derive(Debug, Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Terminal {
    cols: u16,
    rows: u16,
    /// Closes it earlier than usual when nobody uses it.
    #[serde(default)]
    idle_ms: Option<u64>,
}

#[derive(Debug, Clone, Copy)]
pub struct Size {
    pub cols: u16,
    pub rows: u16,
}

impl Size {
    fn on_the_wire(self) -> libc::winsize {
        libc::winsize {
            ws_col: self.cols.clamp(2, 1000),
            ws_row: self.rows.clamp(1, 1000),
            ws_xpixel: 0,
            ws_ypixel: 0,
        }
    }
}

pub async fn run(
    approved: &ApprovedProcess,
    terminal: Terminal,
    cancel: &CancelToken,
    timeout: Duration,
    sandbox: &PreparedSandbox,
    live: &Arc<Feed>,
) -> Result<ProcessOutcome, SpawnFailed> {
    let failed = |what: &str, e: &dyn std::fmt::Display| SpawnFailed(format!("{what}: {e}"));
    let started = Instant::now();
    let Terminal { cols, rows, .. } = terminal;
    let size = Size { cols, rows };
    let idle = terminal
        .idle_ms
        .map_or(IDLE, |ms| IDLE.min(Duration::from_millis(ms)));
    let pty = nix::pty::openpty(Some(&size.on_the_wire()), None)
        .map_err(|e| failed("no pseudo-terminal", &e))?;
    let program_side = || {
        pty.slave
            .try_clone()
            .map_err(|e| failed("pseudo-terminal", &e))
    };

    let mut command = Command::new(&approved.program);
    command
        .args(&approved.args)
        .current_dir(&approved.working_directory)
        .env_clear()
        .envs(&approved.environment)
        .stdin(program_side()?)
        .stdout(program_side()?)
        .stderr(program_side()?)
        .kill_on_drop(true);
    sandbox
        .assert_limits_still_in_force()
        .map_err(|e| failed("sandbox limits are not in force", &e))?;
    sandbox.install_on_terminal(&mut command);
    let mut child = command
        .spawn()
        .map_err(|e| failed("could not start the terminal", &e))?;
    // Only the program may hold its side, or its end would not be noticed here.
    drop(command);
    drop(pty.slave);

    let screen = File::from(pty.master);
    let keyboard = screen
        .try_clone()
        .map_err(|e| failed("pseudo-terminal", &e))?;
    // Milliseconds from the start to the last sign of use.
    let used = Arc::new(AtomicU64::new(0));
    let written = Arc::new(AtomicU64::new(0));
    let (send, receive) = sync_channel(WAITING_INPUTS);
    live.accept_input(send);
    // Threads, because a terminal can only be read and written by waiting for it.
    let reader = {
        let (live, used, written) = (Arc::clone(live), Arc::clone(&used), Arc::clone(&written));
        tokio::task::spawn_blocking(move || show(screen, &live, &used, &written, started))
    };
    {
        let used = Arc::clone(&used);
        std::thread::spawn(move || type_in(keyboard, &receive, &used, started));
    }

    let idle_for = || {
        started
            .elapsed()
            .saturating_sub(Duration::from_millis(used.load(Ordering::Relaxed)))
    };
    let unused = async {
        while idle_for() < idle {
            tokio::time::sleep((idle - idle_for()).max(Duration::from_millis(10))).await;
        }
    };
    let (status, termination) = tokio::select! {
        status = child.wait() => {
            let status = status.map_err(|e| failed("wait failed", &e))?;
            let how = if status.signal().is_some() { Termination::Signalled } else { Termination::Exited };
            (Some(status), how)
        }
        () = cancel.cancelled() => (None, Termination::Cancelled),
        () = tokio::time::sleep(timeout) => (None, Termination::TimedOut),
        () = unused => (None, Termination::TimedOut),
    };
    live.refuse_input();
    // Also what the shell left in the background.
    sandbox.kill_all();
    let _ = child.kill().await;
    let _ = tokio::time::timeout(Duration::from_secs(2), reader).await;

    Ok(ProcessOutcome {
        stalled: false,
        exit_code: status.and_then(|s| s.code()),
        signal: status.and_then(|s| s.signal()),
        // Not kept: people type and see things in a terminal that belong in no record.
        stdout: String::new(),
        stderr: String::new(),
        stdout_truncated: written.load(Ordering::Relaxed) > 0,
        stderr_truncated: false,
        stdout_bytes: written.load(Ordering::Relaxed),
        stderr_bytes: 0,
        duration_ms: started.elapsed().as_millis() as u64,
        termination,
    })
}

fn touch(used: &AtomicU64, started: Instant) {
    used.store(started.elapsed().as_millis() as u64, Ordering::Relaxed);
}

fn show(mut screen: File, live: &Feed, used: &AtomicU64, written: &AtomicU64, started: Instant) {
    let mut buffer = [0u8; 16 * 1024];
    loop {
        match screen.read(&mut buffer) {
            Ok(n) if n > 0 => {
                touch(used, started);
                written.fetch_add(n as u64, Ordering::Relaxed);
                live.push(Source::Stdout, &buffer[..n]);
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            // EIO: nobody holds the other side any more.
            _ => return,
        }
    }
}

fn type_in(mut keyboard: File, inputs: &Receiver<Input>, used: &AtomicU64, started: Instant) {
    while let Ok(input) = inputs.recv() {
        touch(used, started);
        let done = match input {
            Input::Data(bytes) => keyboard.write_all(&bytes).is_ok(),
            Input::Size(size) => {
                let size = size.on_the_wire();
                // SAFETY: the descriptor is open and the kernel only reads `size`.
                unsafe { libc::ioctl(keyboard.as_raw_fd(), libc::TIOCSWINSZ, &raw const size) == 0 }
            }
        };
        if !done {
            return;
        }
    }
}
