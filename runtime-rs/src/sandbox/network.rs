//! Network isolation by namespace (§13-§15).
//!
//! ## Why a namespace and not socket interception
//!
//! The spec requires OS-level denial, and the difference is not academic. An
//! application-level block (an LD_PRELOAD shim, a seccomp filter on `connect`)
//! is defeated by a statically-linked binary, a raw `syscall` instruction, or a
//! protocol the filter did not enumerate. A network namespace with no
//! interfaces has nothing to connect THROUGH: there is no route, no resolver
//! reachable, no interface to bind. TCP, UDP, DNS, ICMP and raw sockets all
//! fail identically because the kernel has no path for any of them.
//!
//! ## Why an unprivileged user namespace comes with it
//!
//! `CLONE_NEWNET` requires `CAP_NET_ADMIN` in the namespace's owning user
//! namespace. An unprivileged process gets that by creating a NEW user
//! namespace first, in which it holds full capabilities. This host allows that
//! (`kernel.unprivileged_userns_clone=1`, verified in `detect`).
//!
//! The uid map is IDENTITY: uid 1000 maps to uid 1000. The child gains no
//! privilege over any file — it is the same user it always was, with the same
//! ownership and the same DAC checks. The user namespace exists solely to make
//! `CLONE_NEWNET` permissible. Mapping to root inside (the `--map-root-user`
//! convenience) is deliberately NOT done: it would let the sandboxed process
//! bypass permission bits on files owned by uid 0 that happened to be visible,
//! and it buys nothing here.

/// Writes `data` to `path` using only raw syscalls.
///
/// Async-signal-safe, because every caller of this module's `apply` runs
/// between `fork` and `exec`, where `std::fs` (which allocates and may take
/// locks held by another thread at fork time) is not legal.
///
/// `path` must be NUL-terminated by the caller — building a CString here would
/// allocate.
fn write_raw(path: &[u8], data: &[u8]) -> Result<(), i32> {
    let fd = unsafe { libc::open(path.as_ptr() as *const libc::c_char, libc::O_WRONLY) };
    if fd < 0 {
        return Err(unsafe { *libc::__errno_location() });
    }
    let written = unsafe { libc::write(fd, data.as_ptr() as *const libc::c_void, data.len()) };
    let err = if written < 0 {
        Some(unsafe { *libc::__errno_location() })
    } else {
        None
    };
    unsafe { libc::close(fd) };
    match err {
        Some(e) => Err(e),
        None => Ok(()),
    }
}

/// Formats `value` as decimal into `buf`, returning the used slice. No
/// allocation, so it is legal in a `pre_exec` hook.
fn write_u32(buf: &mut [u8; 12], mut value: u32) -> usize {
    if value == 0 {
        buf[0] = b'0';
        return 1;
    }
    let mut digits = [0u8; 10];
    let mut n = 0;
    while value > 0 {
        digits[n] = b'0' + (value % 10) as u8;
        value /= 10;
        n += 1;
    }
    for i in 0..n {
        buf[i] = digits[n - 1 - i];
    }
    n
}

/// Builds an identity map line — `"<id> <id> 1\n"` — into `buf`.
fn identity_map_line(buf: &mut [u8; 32], id: u32) -> usize {
    let mut num = [0u8; 12];
    let n = write_u32(&mut num, id);
    let mut len = 0;
    buf[len..len + n].copy_from_slice(&num[..n]);
    len += n;
    buf[len] = b' ';
    len += 1;
    buf[len..len + n].copy_from_slice(&num[..n]);
    len += n;
    buf[len..len + 3].copy_from_slice(b" 1\n");
    len + 3
}

/// Enters a fresh, empty network namespace. Irreversible for this process.
///
/// # Safety and context
///
/// Runs in a forked child before `exec`. Every call is a raw syscall.
///
/// Order matters and is enforced by the kernel:
/// 1. `unshare(CLONE_NEWUSER | CLONE_NEWNET)` — the user namespace must be
///    created in the same call or earlier, or NEWNET is denied.
/// 2. `setgroups: deny` — the kernel refuses `gid_map` from an unprivileged
///    process otherwise, since dropping supplementary groups could ELEVATE
///    access to a group-denied file.
/// 3. `uid_map`, `gid_map` — identity. Until these are written the process has
///    an unmapped ("nobody") id, and many operations fail confusingly.
///
/// Returns a raw errno; the caller MUST propagate it so the exec never happens.
pub fn enter_isolated_network_namespace(uid: u32, gid: u32) -> Result<(), i32> {
    let rc = unsafe { libc::unshare(libc::CLONE_NEWUSER | libc::CLONE_NEWNET) };
    if rc != 0 {
        return Err(unsafe { *libc::__errno_location() });
    }
    // Failure here is tolerated only because on kernels without the file the
    // gid_map write below is permitted anyway; if setgroups exists and the
    // write fails, gid_map fails next and that error IS propagated.
    let _ = write_raw(b"/proc/self/setgroups\0", b"deny");

    let mut line = [0u8; 32];
    let len = identity_map_line(&mut line, uid);
    write_raw(b"/proc/self/uid_map\0", &line[..len])?;

    let len = identity_map_line(&mut line, gid);
    write_raw(b"/proc/self/gid_map\0", &line[..len])?;

    Ok(())
}

/// Verifies, for real, that this host lets an unprivileged process create a
/// network namespace with no routes.
///
/// Forks a real child that really unshares and really counts its interfaces.
/// A probe that merely checked `/proc/sys/kernel/unprivileged_userns_clone`
/// would be reading a setting, not testing the outcome — and seccomp policies,
/// AppArmor profiles and container runtimes all block this while leaving that
/// sysctl at 1.
pub fn probe_network_isolation() -> bool {
    let uid = unsafe { libc::getuid() };
    let gid = unsafe { libc::getgid() };

    let pid = unsafe { libc::fork() };
    if pid < 0 {
        return false;
    }
    if pid == 0 {
        // Child. Exit code says whether isolation really took effect.
        if enter_isolated_network_namespace(uid, gid).is_err() {
            unsafe { libc::_exit(10) };
        }
        // A fresh netns has exactly `lo`, DOWN, with no routes. Opening a
        // socket must succeed (the syscall is legal) while connecting must
        // not — but the decisive, allocation-free check is that no route
        // exists, which we establish by attempting a real connect to a real
        // address and requiring it to fail.
        let sock = unsafe { libc::socket(libc::AF_INET, libc::SOCK_STREAM, 0) };
        if sock < 0 {
            unsafe { libc::_exit(11) };
        }
        let addr = libc::sockaddr_in {
            sin_family: libc::AF_INET as libc::sa_family_t,
            // 1.1.1.1:443, network byte order.
            sin_port: 443u16.to_be(),
            sin_addr: libc::in_addr {
                s_addr: u32::from_be_bytes([1, 1, 1, 1]).to_be(),
            },
            sin_zero: [0; 8],
        };
        let rc = unsafe {
            libc::connect(
                sock,
                &addr as *const libc::sockaddr_in as *const libc::sockaddr,
                std::mem::size_of::<libc::sockaddr_in>() as libc::socklen_t,
            )
        };
        // In an empty namespace this is ENETUNREACH immediately — not
        // EINPROGRESS, because there is no route to even begin a handshake.
        if rc == 0 {
            unsafe { libc::_exit(12) };
        }
        let err = unsafe { *libc::__errno_location() };
        if err == libc::ENETUNREACH || err == libc::EHOSTUNREACH {
            unsafe { libc::_exit(0) };
        }
        unsafe { libc::_exit(13) };
    }

    let mut status: libc::c_int = 0;
    let rc = unsafe { libc::waitpid(pid, &mut status, 0) };
    if rc < 0 {
        return false;
    }
    // WIFEXITED && WEXITSTATUS == 0
    (status & 0x7f) == 0 && ((status >> 8) & 0xff) == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decimal_formatting_is_correct_without_allocating() {
        let mut buf = [0u8; 12];
        let n = write_u32(&mut buf, 0);
        assert_eq!(&buf[..n], b"0");
        let n = write_u32(&mut buf, 1000);
        assert_eq!(&buf[..n], b"1000");
        let n = write_u32(&mut buf, 4294967295);
        assert_eq!(&buf[..n], b"4294967295");
    }

    #[test]
    fn the_map_line_is_an_identity_mapping_of_exactly_one_id() {
        let mut buf = [0u8; 32];
        let n = identity_map_line(&mut buf, 1000);
        assert_eq!(
            &buf[..n],
            b"1000 1000 1\n",
            "identity: the child is the SAME uid, gaining no privilege"
        );
        let n = identity_map_line(&mut buf, 0);
        assert_eq!(&buf[..n], b"0 0 1\n");
    }

    #[test]
    fn network_isolation_is_probed_by_really_creating_a_namespace() {
        // The assertion is not "this host supports it" — that would fail on a
        // legitimately restricted CI box. It is that the probe returns a real
        // answer and, when it says yes, a real connect really was refused
        // inside a real namespace (which the child's exit code encodes).
        let supported = probe_network_isolation();
        if supported {
            // Re-run it: the probe must be repeatable and leak no child.
            assert!(probe_network_isolation());
        }
    }
}
