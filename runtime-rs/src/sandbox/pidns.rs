//! PID-namespace containment: a sandboxed program can only signal processes
//! inside its own sandbox.
//!
//! Without this, Landlock, the network namespace and the cgroup all hold, yet
//! `kill(-1, SIGKILL)` from inside a sandbox still reaches every process this
//! uid owns — the desktop session included.
//!
//! `unshare(CLONE_NEWPID)` moves only FUTURE children, so two small processes
//! stay between the worker and the program:
//!
//! ```text
//! worker → relay (session leader, the pid the supervisor knows)
//!            └─ init (pid 1 of the namespace; its death kills everything in it)
//!                 └─ the program
//! ```
//!
//! The program is not pid 1 itself because the kernel ignores default-action
//! signals sent to pid 1, which would break SIGTERM. Both helpers count towards
//! `pids.max`.
//!
//! Everything here runs between `fork` and `exec`, so only raw syscalls.

use libc::c_int;

fn errno() -> c_int {
    unsafe { *libc::__errno_location() }
}

/// `fork` without glibc's atfork handlers, which may take locks.
fn raw_fork() -> Result<libc::pid_t, c_int> {
    let pid = unsafe { libc::syscall(libc::SYS_clone, libc::SIGCHLD, 0, 0, 0, 0) };
    if pid < 0 {
        Err(errno())
    } else {
        Ok(pid as libc::pid_t)
    }
}

/// Blocks every signal and closes every descriptor except `keep`. Closing
/// matters: a helper holding the program's stdout would keep the supervisor's
/// drain from ever seeing EOF, and holding std's exec-error pipe would hang
/// `spawn`.
unsafe fn become_helper(keep: c_int) {
    let mut all: libc::sigset_t = std::mem::zeroed();
    libc::sigfillset(&mut all);
    libc::sigprocmask(libc::SIG_SETMASK, &all, std::ptr::null_mut());
    if keep > 0 {
        libc::syscall(libc::SYS_close_range, 0, keep - 1, 0);
    }
    libc::syscall(libc::SYS_close_range, keep + 1, c_int::MAX, 0);
}

unsafe fn wait_for(pid: libc::pid_t) -> c_int {
    let mut status = 0;
    loop {
        // -1: init must also reap orphans that were reparented to it.
        let reaped = libc::waitpid(-1, &mut status, 0);
        if reaped == pid {
            return status;
        }
        if reaped < 0 && errno() != libc::EINTR {
            return libc::SIGKILL;
        }
    }
}

/// Ends this process exactly as `status` says the program ended, so the
/// supervisor sees the program's own exit code or signal.
unsafe fn exit_like(status: c_int) -> ! {
    if libc::WIFSIGNALED(status) {
        let sig = libc::WTERMSIG(status);
        libc::signal(sig, libc::SIG_DFL);
        libc::kill(libc::getpid(), sig);
        let mut only: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut only);
        libc::sigaddset(&mut only, sig);
        libc::sigprocmask(libc::SIG_UNBLOCK, &only, std::ptr::null_mut());
        libc::_exit(128 + sig);
    }
    libc::_exit(libc::WEXITSTATUS(status))
}

/// Call after `unshare(CLONE_NEWPID)`. Returns only in the process that will
/// become the program; the relay and init never return.
pub fn continue_in_new_pid_namespace() -> Result<(), c_int> {
    let mut pipe = [0 as c_int; 2];
    unsafe {
        if libc::pipe2(pipe.as_mut_ptr(), libc::O_CLOEXEC) != 0 {
            return Err(errno());
        }
        let [status_in, status_out] = pipe;

        let init = raw_fork()?;
        if init > 0 {
            become_helper(status_in);
            let mut status: c_int = 0;
            let size = std::mem::size_of::<c_int>();
            let n = libc::read(status_in, (&raw mut status).cast(), size);
            wait_for(init);
            // No status means init was killed, which took the program with it.
            exit_like(if n == size as isize {
                status
            } else {
                libc::SIGKILL
            });
        }

        // The relay may die alone (`kill -9`, worker crash); the sandbox must
        // follow it. Parent-death signals are cleared by fork, so re-arm.
        if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL, 0, 0, 0) != 0 {
            return Err(errno());
        }
        let program = raw_fork()?;
        if program > 0 {
            become_helper(status_out);
            let status = wait_for(program);
            libc::write(
                status_out,
                (&raw const status).cast(),
                std::mem::size_of::<c_int>(),
            );
            libc::_exit(0);
        }
        Ok(())
    }
}
