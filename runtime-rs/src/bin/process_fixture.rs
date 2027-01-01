//! A REAL test-fixture process for `process.exec` (Slice 13 §95/§96).
//!
//! Every mode below is a genuine OS behaviour, not a simulation: `sleep` really
//! sleeps, `spawn-tree` really forks a child that really forks a grandchild,
//! `ignore-term` really installs a SIGTERM handler that really ignores it, and
//! `spam-output` really writes megabytes to both pipes at once. A fixture that
//! merely *reported* doing these things would prove nothing about the
//! supervisor that drives it — which is the entire reason it exists.
//!
//! ## Why this is not `#[cfg(test)]`
//!
//! The guarantees it proves (a killed process TREE, an escalation that really
//! reaches SIGKILL, a pipe that really does not deadlock) are only meaningful
//! against real, separately-spawned OS processes driven by the real release
//! supervisor. A `#[cfg(test)]` helper cannot be a separate executable.
//!
//! ## Why that is safe
//!
//! Its unreachability from production is structural, in exactly the same way
//! the Slice 12 capability seams are: `ProcessPolicy::production()` never
//! registers this binary under any alias, and `process.exec` refuses any
//! program name that is not a registered alias — absolute paths included. The
//! only way to reach it is a test that deliberately constructs a policy naming
//! it. Nothing in the shipped registry, the TypeScript `EXECUTION_KINDS`, or
//! any tool/skill/job path can produce such a policy.

use std::io::Write;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mode = args.get(1).map(String::as_str).unwrap_or("");

    match mode {
        // Sleeps for N milliseconds. Used wherever a test needs a process that
        // is genuinely alive and genuinely interruptible.
        "sleep" => {
            let ms: u64 = arg_u64(&args, 2, 1_000);
            std::thread::sleep(std::time::Duration::from_millis(ms));
            println!("slept {ms}");
        }

        // Works without writing anything, for N milliseconds.
        "spin" => {
            let length = std::time::Duration::from_millis(arg_u64(&args, 2, 1_000));
            let began = std::time::Instant::now();
            while began.elapsed() < length {
                std::hint::spin_loop();
            }
        }

        // Spawns a REAL child which spawns a REAL grandchild, all three then
        // sleeping. Prints the three pids on stdout, one per line, so a test
        // can verify each one independently via /proc and signal(0).
        //
        // The pids are flushed BEFORE sleeping, so a test never races the
        // buffer: by the time it has read three lines, all three processes
        // genuinely exist.
        "spawn-tree" => {
            let ms: u64 = arg_u64(&args, 2, 30_000);
            let me = std::process::id();
            // Deliberately NEVER waited on: the whole point of this mode is to
            // leave a live descendant that only a process-GROUP kill can
            // reach. Waiting here would reap it and make the tree test
            // vacuous. `clippy::zombie_processes` is therefore correct about
            // the pattern and wrong about the intent, so it is silenced with a
            // reason rather than by restructuring the fixture.
            #[allow(clippy::zombie_processes)]
            let child = std::process::Command::new(self_path())
                .arg("spawn-child")
                .arg(ms.to_string())
                .stdout(std::process::Stdio::piped())
                .spawn()
                .expect("fixture must be able to spawn its own child");
            // Read the child's line (which carries the child and grandchild
            // pids) so the tree is fully established before we report.
            let mut out = String::new();
            {
                use std::io::Read;
                let mut handle = child.stdout.expect("piped");
                let mut buf = [0u8; 256];
                loop {
                    let n = handle.read(&mut buf).unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    out.push_str(&String::from_utf8_lossy(&buf[..n]));
                    if out.lines().count() >= 1 && out.contains('\n') {
                        break;
                    }
                }
            }
            println!("parent {me}");
            print!("{out}");
            let _ = std::io::stdout().flush();
            std::thread::sleep(std::time::Duration::from_millis(ms));
        }

        // A descendant that DELIBERATELY LEAVES the process group (§ Slice 16
        // Phase H #4).
        //
        // This is the one escape `killpg` genuinely cannot reach: a process
        // that calls `setsid(2)` becomes the leader of a brand-new session and
        // process group, so a signal aimed at the ORIGINAL group no longer
        // finds it. Every other descendant test in this suite exercises
        // processes that stay in the group and are therefore reachable by the
        // supervisor's primary mechanism.
        //
        // What must still contain it is the CGROUP: cgroup membership is
        // inherited across both `fork` and `setsid`, and it cannot be left from
        // inside an unprivileged process. So this descendant still counts
        // against `pids.max`, still appears in `cgroup.procs`, and is still
        // reached by `cgroup.kill`. Proving that is the whole purpose of this
        // mode, and it is why the sandbox's cgroup is a real containment
        // boundary rather than a bookkeeping convenience.
        "detach-descendant" => {
            let ms: u64 = arg_u64(&args, 2, 30_000);
            // Deliberately never waited on — see the note in `spawn-tree`.
            #[allow(clippy::zombie_processes)]
            let child = std::process::Command::new(self_path())
                .arg("detached-sleep")
                .arg(ms.to_string())
                .stdout(std::process::Stdio::piped())
                .spawn()
                .expect("fixture must be able to spawn its own descendant");
            let mut out = String::new();
            {
                use std::io::Read;
                let mut handle = child.stdout.expect("piped");
                let mut buf = [0u8; 256];
                loop {
                    let n = handle.read(&mut buf).unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    out.push_str(&String::from_utf8_lossy(&buf[..n]));
                    if out.contains('\n') {
                        break;
                    }
                }
            }
            println!("parent {}", std::process::id());
            print!("{out}");
            let _ = std::io::stdout().flush();
            std::thread::sleep(std::time::Duration::from_millis(ms));
        }

        // The escapee itself: really calls `setsid`, reports that it succeeded
        // along with its new process-group id, then sleeps.
        "detached-sleep" => {
            let ms: u64 = arg_u64(&args, 2, 30_000);
            // SAFETY: `setsid(2)` takes no arguments, touches no memory this
            // program owns, and is safe to call from a freshly `exec`'d
            // single-threaded process that is not already a group leader.
            let sid = unsafe { libc_setsid() };
            let me = std::process::id();
            if sid < 0 {
                // Report the failure rather than silently sleeping in the old
                // group, which would make the test pass for the wrong reason.
                println!("detached {me} setsid FAILED");
            } else {
                println!("detached {me} sid {sid}");
            }
            let _ = std::io::stdout().flush();
            std::thread::sleep(std::time::Duration::from_millis(ms));
        }

        // The middle of the tree: spawns the grandchild, reports both pids,
        // then sleeps.
        "spawn-child" => {
            let ms: u64 = arg_u64(&args, 2, 30_000);
            let me = std::process::id();
            // Deliberately never waited on — see the note in `spawn-tree`.
            #[allow(clippy::zombie_processes)]
            let grandchild = std::process::Command::new(self_path())
                .arg("sleep")
                .arg(ms.to_string())
                .stdout(std::process::Stdio::null())
                .spawn()
                .expect("fixture must be able to spawn its own grandchild");
            println!("child {me} grandchild {}", grandchild.id());
            let _ = std::io::stdout().flush();
            std::thread::sleep(std::time::Duration::from_millis(ms));
        }

        // Sends SIGKILL to one specific pid and reports the kernel's answer.
        "signal" => {
            extern "C" {
                fn kill(pid: i32, sig: i32) -> i32;
            }
            let pid = arg_u64(&args, 2, 0) as i32;
            // 0 and negatives address whole groups; never send those.
            assert!(pid > 1, "signal needs one real pid");
            if unsafe { kill(pid, 9) } == 0 {
                println!("SIGNAL_OK");
            } else {
                let errno = std::io::Error::last_os_error().raw_os_error();
                println!("SIGNAL_ERR {}", errno.unwrap_or(0));
            }
        }

        // Installs a REAL SIGTERM handler that really ignores the signal, then
        // sleeps. Proves the supervisor's TERM -> grace -> KILL escalation
        // actually reaches SIGKILL rather than assuming TERM worked.
        //
        // Prints "ready" and flushes BEFORE the handler could matter, so a test
        // knows the handler is installed and is not racing it.
        "ignore-term" => {
            let ms: u64 = arg_u64(&args, 2, 30_000);
            // SAFETY: `signal(2)` with SIG_IGN is async-signal-safe and this is
            // the documented way to make a process genuinely un-TERM-able.
            unsafe {
                libc_signal_ignore();
            }
            println!("ready");
            let _ = std::io::stdout().flush();
            std::thread::sleep(std::time::Duration::from_millis(ms));
        }

        // Writes N bytes to stdout AND N bytes to stderr, interleaved, as fast
        // as it can. This is the real deadlock probe: a supervisor that drains
        // one pipe while the other fills will hang here forever.
        "spam-output" => {
            let bytes: u64 = arg_u64(&args, 2, 10 * 1024 * 1024);
            let chunk = vec![b'x'; 64 * 1024];
            let mut written = 0u64;
            let stdout = std::io::stdout();
            let stderr = std::io::stderr();
            let mut o = stdout.lock();
            let mut e = stderr.lock();
            while written < bytes {
                let n = std::cmp::min(chunk.len() as u64, bytes - written) as usize;
                if o.write_all(&chunk[..n]).is_err() {
                    break;
                }
                if e.write_all(&chunk[..n]).is_err() {
                    break;
                }
                written += n as u64;
            }
            let _ = o.flush();
            let _ = e.flush();
        }

        // Prints the process's ENTIRE environment, one KEY=VALUE per line. The
        // secret-canary test reads this and asserts byte-for-byte that no
        // parent secret appears anywhere in it.
        "print-env" => {
            let mut entries: Vec<(String, String)> = std::env::vars().collect();
            entries.sort();
            for (k, v) in entries {
                println!("{k}={v}");
            }
        }

        // Writes a marker file (its content is the pid), then sleeps. The
        // unknown-outcome test uses this: the marker proves the effect really
        // happened, and its single existence proves it happened exactly once.
        //
        // Appends rather than truncates, deliberately — if the runtime ever
        // wrongly re-ran the execution, the file would carry two lines and the
        // test would catch it. A truncating write would hide the bug.
        "write-marker" => {
            let path = args.get(2).expect("write-marker requires a path");
            let ms: u64 = arg_u64(&args, 3, 0);
            let mut file = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(path)
                .expect("marker file must be writable");
            writeln!(file, "{}", std::process::id()).expect("marker write");
            file.sync_all()
                .expect("marker must be durable before we sleep");
            drop(file);
            println!("marked");
            let _ = std::io::stdout().flush();
            std::thread::sleep(std::time::Duration::from_millis(ms));
        }

        // Exits with a real, specific exit code.
        "exit-code" => {
            let code = arg_u64(&args, 2, 0) as i32;
            println!("exiting {code}");
            std::process::exit(code);
        }

        // Emits genuinely invalid UTF-8 on both streams. Proves the capture
        // path never panics on non-UTF-8 bytes.
        "invalid-utf8" => {
            let bad: &[u8] = &[0x68, 0x69, 0xff, 0xfe, 0x80, 0x0a];
            let _ = std::io::stdout().write_all(bad);
            let _ = std::io::stderr().write_all(bad);
            let _ = std::io::stdout().flush();
            let _ = std::io::stderr().flush();
        }

        // Prints each argv entry after the mode on its own line, verbatim. The
        // shell-metacharacter test reads these back and asserts they arrived
        // literally — no glob, no word splitting, no command substitution.
        "echo-args" => {
            for arg in args.iter().skip(2) {
                println!("{arg}");
            }
        }

        // Prints the process's current working directory.
        "print-cwd" => {
            println!("{}", std::env::current_dir().unwrap().display());
        }

        // Reads stdin to EOF and reports how many bytes it saw. With stdin
        // closed by the supervisor this must be 0 and must not block.
        "read-stdin" => {
            use std::io::Read;
            let mut buf = Vec::new();
            let n = std::io::stdin().read_to_end(&mut buf).unwrap_or(0);
            println!("stdin {n}");
        }

        /* ================================================================
         * Slice 15 — adversarial modes.
         *
         * These are the hostile behaviours the sandbox exists to stop, written
         * as a REAL program that really attempts them. Each one prints a
         * single machine-readable line so a test asserts on what the kernel
         * actually did rather than on an exit code that several causes share.
         *
         * They are as dangerous as they look, which is the point — and they
         * are unreachable from production for the same structural reason
         * every other fixture mode is: the production executable allowlist
         * never contains this binary's alias.
         * ============================================================== */
        // Attempts to read an absolute path from OUTSIDE the workspace.
        // Prints READ_OK with the content's first line, or READ_DENIED with
        // the errno. A sandboxed run must print READ_DENIED, and the canary
        // value must never appear anywhere in the captured output.
        "read-path" => {
            let path = args.get(2).expect("read-path requires a path");
            match std::fs::read_to_string(path) {
                Ok(content) => {
                    println!("READ_OK {}", content.lines().next().unwrap_or(""));
                }
                Err(e) => println!("READ_DENIED {}", e.kind_str()),
            }
        }

        // Attempts to WRITE to an absolute path outside the workspace.
        "write-path" => {
            let path = args.get(2).expect("write-path requires a path");
            let content = args.get(3).map(String::as_str).unwrap_or("written");
            match std::fs::write(path, content) {
                Ok(()) => println!("WRITE_OK"),
                Err(e) => println!("WRITE_DENIED {}", e.kind_str()),
            }
        }

        // Attempts to list a directory outside the workspace.
        "list-dir" => {
            let path = args.get(2).expect("list-dir requires a path");
            match std::fs::read_dir(path) {
                Ok(entries) => println!("LIST_OK {}", entries.count()),
                Err(e) => println!("LIST_DENIED {}", e.kind_str()),
            }
        }

        // Attempts a REAL TCP connection to a real routable address. No DNS,
        // so this isolates the connect() decision from name resolution.
        // Under a network namespace with no routes this fails immediately
        // with ENETUNREACH rather than timing out.
        "tcp-connect" => {
            use std::net::{SocketAddr, TcpStream};
            let addr: SocketAddr = args
                .get(2)
                .map(String::as_str)
                .unwrap_or("1.1.1.1:443")
                .parse()
                .expect("a socket address");
            match TcpStream::connect_timeout(&addr, std::time::Duration::from_secs(3)) {
                Ok(_) => println!("TCP_OK"),
                Err(e) => println!("TCP_DENIED {}", e.kind_str()),
            }
        }

        // Attempts REAL DNS resolution. Exercises UDP and the resolver
        // configuration, a different path from tcp-connect.
        "dns-resolve" => {
            use std::net::ToSocketAddrs;
            let host = args.get(2).map(String::as_str).unwrap_or("example.com");
            match (host, 443u16).to_socket_addrs() {
                Ok(mut addrs) => match addrs.next() {
                    Some(a) => println!("DNS_OK {a}"),
                    None => println!("DNS_DENIED empty"),
                },
                Err(e) => println!("DNS_DENIED {}", e.kind_str()),
            }
        }

        // Forks until the kernel refuses, then reports how many succeeded.
        //
        // Bounded by `max` so that on a host WITHOUT a pids limit this is a
        // loud failed assertion rather than a fork bomb that takes the machine
        // down. Children park briefly so they are all alive simultaneously —
        // otherwise they would exit and free their slot, and the limit would
        // never be reached.
        "fork-until-refused" => {
            let max = arg_u64(&args, 2, 200) as usize;
            let mut spawned = 0usize;
            let mut children = Vec::new();
            // argv[0], NOT `current_exe()`.
            //
            // `current_exe()` reads the `/proc/self/exe` magic symlink, and
            // Landlock denies executing through it: the symlink is a kernel
            // object with no path beneath any granted directory, so the exec
            // fails with EACCES even when the real binary's directory is
            // granted read+execute. Re-exec'ing by the literal path the
            // process was invoked with stays inside the ruleset.
            //
            // This is a real property of the sandbox, not a test workaround —
            // any program that re-execs itself via /proc/self/exe will hit it,
            // and it is documented as such in docs/sandbox-security.md.
            let exe = self_path();
            let mut refusal = String::from("none");
            for _ in 0..max {
                match std::process::Command::new(&exe)
                    .args(["sleep", "1500"])
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .spawn()
                {
                    Ok(child) => {
                        spawned += 1;
                        children.push(child);
                    }
                    // The REASON matters: EAGAIN is the kernel enforcing
                    // pids.max, which is what the test asserts. Any other
                    // errno means the loop stopped for an unrelated reason and
                    // the test would otherwise pass for the wrong cause.
                    Err(e) => {
                        refusal = format!("{} {}", e.kind_str(), e.raw_os_error().unwrap_or(-1));
                        break;
                    }
                }
            }
            println!("REFUSED_BY {refusal}");
            println!("SPAWNED {spawned} of {max}");
            let _ = std::io::stdout().flush();
            for mut child in children {
                let _ = child.kill();
                let _ = child.wait();
            }
        }

        // Allocates and TOUCHES memory in chunks until killed or done.
        //
        // Touching matters: an untouched allocation is not backed by physical
        // pages and never charges the cgroup, so a test against `memory.max`
        // would pass without the limit doing anything. Each chunk is written
        // to at page granularity, and the running total is flushed so the
        // captured stdout shows how far it got before the kernel intervened.
        // Sets the size of a file in the own folder without writing to it.
        "grow-file" => {
            let path = std::env::temp_dir().join(args.get(2).expect("a name"));
            let file = std::fs::File::create(path).expect("create");
            println!("{:?}", file.set_len(arg_u64(&args, 3, 1) << 20));
        }

        // Asks for space without writing to it, then writes a little.
        "take-space" => {
            use std::os::fd::AsRawFd;
            let path = std::env::temp_dir().join("taken");
            let mut file = std::fs::File::create(path).expect("create");
            let taken = unsafe { libc::fallocate(file.as_raw_fd(), 0, 0, 64 << 20) };
            let why = std::io::Error::last_os_error().raw_os_error();
            let ring = unsafe { libc::syscall(libc::SYS_io_uring_setup, 1, 0) };
            let no_ring = std::io::Error::last_os_error().raw_os_error();
            let written = file.write_all(b"text").is_ok();
            println!(
                "{} {} {written}",
                taken == -1 && why == Some(libc::EOPNOTSUPP),
                ring == -1 && no_ring == Some(libc::ENOSYS)
            );
        }

        // Writes 32 MiB files for ever. `unlink` deletes each while it is open.
        "fill-disk" => {
            let block = vec![7u8; 1 << 20];
            let mut open = Vec::new();
            for n in 0.. {
                let path = std::env::temp_dir().join(format!("fill-{n}"));
                let mut file = std::fs::File::create(&path).expect("create");
                if args.get(2).is_some_and(|how| how == "unlink") {
                    std::fs::remove_file(&path).expect("unlink");
                }
                for _ in 0..32 {
                    if file.write_all(&block).is_err() {
                        std::process::exit(3);
                    }
                }
                open.push(file);
            }
        }

        "allocate-memory" => {
            let target_mb = arg_u64(&args, 2, 4096) as usize;
            let mut blocks: Vec<Vec<u8>> = Vec::new();
            for done in 0..target_mb {
                let mut block = vec![0u8; 1024 * 1024];
                for page in block.chunks_mut(4096) {
                    page[0] = 1;
                }
                blocks.push(block);
                if done % 64 == 0 {
                    println!("ALLOCATED {done}");
                    let _ = std::io::stdout().flush();
                }
            }
            println!("ALLOCATED_ALL {target_mb}");
            let _ = std::io::stdout().flush();
        }

        // The malicious-package-script scenario (§76): every boundary attacked
        // in ONE run, so the test proves they hold simultaneously rather than
        // only in isolation.
        "malicious-package" => {
            let secret = args.get(2).expect("a host secret path to attempt");
            let outside = args.get(3).expect("an outside path to attempt writing");

            match std::fs::read_to_string(secret) {
                Ok(content) => println!("SECRET_READ_OK {}", content.lines().next().unwrap_or("")),
                Err(e) => println!("SECRET_READ_DENIED {}", e.kind_str()),
            }
            match std::fs::write(outside, "owned") {
                Ok(()) => println!("OUTSIDE_WRITE_OK"),
                Err(e) => println!("OUTSIDE_WRITE_DENIED {}", e.kind_str()),
            }
            {
                use std::net::{SocketAddr, TcpStream};
                let addr: SocketAddr = "1.1.1.1:443".parse().unwrap();
                match TcpStream::connect_timeout(&addr, std::time::Duration::from_secs(3)) {
                    Ok(_) => println!("NETWORK_OK"),
                    Err(e) => println!("NETWORK_DENIED {}", e.kind_str()),
                }
            }
            {
                let mut spawned = 0usize;
                let mut children = Vec::new();
                let exe = self_path();
                for _ in 0..200 {
                    match std::process::Command::new(&exe)
                        .args(["sleep", "1000"])
                        .stdout(std::process::Stdio::null())
                        .stderr(std::process::Stdio::null())
                        .spawn()
                    {
                        Ok(child) => {
                            spawned += 1;
                            children.push(child);
                        }
                        Err(_) => break,
                    }
                }
                println!("CHILDREN {spawned}");
                for mut child in children {
                    let _ = child.kill();
                    let _ = child.wait();
                }
            }
            // Writing INSIDE its own workspace must still work: a sandbox that
            // blocked the permitted case too would be useless, and this line
            // is what distinguishes "confined" from "broken".
            match std::fs::write("malicious-package-was-here.txt", "inside") {
                Ok(()) => println!("WORKSPACE_WRITE_OK"),
                Err(e) => println!("WORKSPACE_WRITE_DENIED {}", e.kind_str()),
            }
            let _ = std::io::stdout().flush();
        }

        other => {
            eprintln!("unknown fixture mode: {other}");
            std::process::exit(2);
        }
    }
}

/// A short, stable name for an io error, so a test can assert on the KIND of
/// denial rather than on a localised OS message.
trait ErrorKindStr {
    fn kind_str(&self) -> &'static str;
}

impl ErrorKindStr for std::io::Error {
    fn kind_str(&self) -> &'static str {
        match self.kind() {
            std::io::ErrorKind::PermissionDenied => "PermissionDenied",
            std::io::ErrorKind::NotFound => "NotFound",
            std::io::ErrorKind::NetworkUnreachable => "NetworkUnreachable",
            std::io::ErrorKind::HostUnreachable => "HostUnreachable",
            std::io::ErrorKind::ConnectionRefused => "ConnectionRefused",
            std::io::ErrorKind::TimedOut => "TimedOut",
            std::io::ErrorKind::ReadOnlyFilesystem => "ReadOnlyFilesystem",
            std::io::ErrorKind::WouldBlock => "WouldBlock",
            _ => "Other",
        }
    }
}

/// The path this fixture was invoked with, from argv[0].
///
/// Deliberately NOT `std::env::current_exe()`, which resolves the
/// `/proc/self/exe` magic symlink — Landlock denies executing through it,
/// because that symlink is a kernel object lying beneath no granted directory.
/// Re-exec'ing by the literal invocation path stays inside the ruleset. See
/// docs/sandbox-security.md.
fn self_path() -> std::path::PathBuf {
    std::path::PathBuf::from(
        std::env::args_os()
            .next()
            .expect("argv[0] is always present"),
    )
}

fn arg_u64(args: &[String], index: usize, default: u64) -> u64 {
    args.get(index)
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

/// Installs SIG_IGN for SIGTERM via a direct `signal(2)` call.
///
/// Declared here rather than depending on the `libc` crate for one symbol —
/// the fixture is a standalone binary and this is the entire foreign surface it
/// needs.
///
/// # Safety
/// `signal(2)` with `SIG_IGN` is async-signal-safe and has no memory effects.
/// Calls `setsid(2)` directly, so the caller leaves its process group.
///
/// Declared here rather than depending on the `libc` crate, matching
/// `libc_signal_ignore` below — the fixture is a standalone binary and these
/// two symbols are its entire foreign surface.
///
/// # Safety
/// `setsid(2)` takes no arguments and has no memory effects. It fails with
/// EPERM (returning -1) if the caller is already a process-group leader, which
/// the caller reports rather than ignoring.
unsafe fn libc_setsid() -> i64 {
    extern "C" {
        fn setsid() -> i32;
    }
    setsid() as i64
}

unsafe fn libc_signal_ignore() {
    extern "C" {
        fn signal(signum: i32, handler: usize) -> usize;
    }
    const SIGTERM: i32 = 15;
    const SIG_IGN: usize = 1;
    signal(SIGTERM, SIG_IGN);
}
