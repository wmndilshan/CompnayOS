//! System calls no sandboxed program may make, refused by the kernel (seccomp).
//!
//! `fallocate` takes gigabytes of the disk in one call that lasts microseconds,
//! so a guard that looks at the disk from time to time always comes too late.
//! Without it, space costs the time to write it. Programs know that a file
//! system may not offer it and write instead. `io_uring` can do the same
//! without a system call for it, so it is not offered either.

#[cfg(target_arch = "x86_64")]
const THIS_ARCH: u32 = 0xC000_003E;
#[cfg(target_arch = "aarch64")]
const THIS_ARCH: u32 = 0xC000_00B7;

const fn step(code: u32, jt: u8, jf: u8, k: u32) -> libc::sock_filter {
    libc::sock_filter {
        code: code as u16,
        jt,
        jf,
        k,
    }
}

const LOAD: u32 = libc::BPF_LD | libc::BPF_W | libc::BPF_ABS;
const SAME: u32 = libc::BPF_JMP | libc::BPF_JEQ | libc::BPF_K;
const AT_LEAST: u32 = libc::BPF_JMP | libc::BPF_JGE | libc::BPF_K;
const ANSWER: u32 = libc::BPF_RET | libc::BPF_K;

const fn refuse(errno: i32) -> u32 {
    libc::SECCOMP_RET_ERRNO | errno as u32
}

static FILTER: [libc::sock_filter; 10] = [
    step(LOAD, 0, 0, 4), // the architecture the call was made for
    step(SAME, 1, 0, THIS_ARCH),
    step(ANSWER, 0, 0, refuse(libc::ENOSYS)), // 32-bit numbers mean other calls
    step(LOAD, 0, 0, 0),                      // the number
    step(AT_LEAST, 4, 0, 0x4000_0000),        // x32: the same calls by other numbers
    step(SAME, 2, 0, libc::SYS_fallocate as u32),
    step(SAME, 2, 0, libc::SYS_io_uring_setup as u32),
    step(ANSWER, 0, 0, libc::SECCOMP_RET_ALLOW),
    step(ANSWER, 0, 0, refuse(libc::EOPNOTSUPP)),
    step(ANSWER, 0, 0, refuse(libc::ENOSYS)),
];

/// For the child, between `fork` and `exec`: two system calls, no memory taken.
/// Cannot be undone, and holds for everything the program starts.
pub fn refuse_bulk_allocation() -> Result<(), i32> {
    let program = libc::sock_fprog {
        len: FILTER.len() as u16,
        filter: FILTER.as_ptr().cast_mut(),
    };
    let errno = || unsafe { *libc::__errno_location() };
    unsafe {
        if libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 {
            return Err(errno());
        }
        if libc::prctl(libc::PR_SET_SECCOMP, libc::SECCOMP_MODE_FILTER, &program) != 0 {
            return Err(errno());
        }
    }
    Ok(())
}
