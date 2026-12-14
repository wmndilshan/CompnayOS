//! Landlock LSM bindings — filesystem confinement that survives `execve`.
//!
//! Landlock is the mechanism this runtime chose for filesystem isolation
//! (Slice 15 §8-§12) over a mount-namespace/bubblewrap approach, for one
//! structural reason: a Landlock ruleset is applied to the CURRENT process by
//! `restrict_self`, is inherited across `execve`, and can never be relaxed by
//! the restricted process or any of its descendants. That means it can be
//! applied inside the existing supervisor's `pre_exec` hook, between `fork`
//! and `exec`, with NO wrapper process inserted into the tree.
//!
//! That property is what preserves Slice 13 intact. `bwrap` would have become
//! the direct child, taking the process-group leadership that `setsid`
//! establishes and standing between the supervisor and the real program — so
//! `killpg`, `PR_SET_PDEATHSIG`, exit-code reporting and signal attribution
//! would all have had to be re-reasoned. Landlock adds confinement to the
//! process the supervisor already owns rather than replacing it.
//!
//! ## No `libc` wrapper exists for these
//!
//! glibc does not wrap the three Landlock syscalls, so they are issued with
//! `syscall(2)` against the stable numbers from the kernel UAPI. The structs
//! are the kernel's, laid out `#[repr(C)]` and versioned by the `size` argument
//! the kernel checks — which is precisely how the ABI is designed to be
//! extended, so this is the intended calling convention rather than a shortcut.

#![allow(non_camel_case_types)]

use std::io;
use std::os::unix::ffi::OsStrExt;
use std::path::Path;

// Syscall numbers (x86_64/aarch64 share these; they are architecture-independent
// in the sense that every arch that has Landlock uses these asm-generic slots).
const SYS_LANDLOCK_CREATE_RULESET: libc::c_long = 444;
const SYS_LANDLOCK_ADD_RULE: libc::c_long = 445;
const SYS_LANDLOCK_RESTRICT_SELF: libc::c_long = 446;

const LANDLOCK_CREATE_RULESET_VERSION: u32 = 1 << 0;
const LANDLOCK_RULE_PATH_BENEATH: libc::c_int = 1;

/* --- access rights, ABI 1..=4 -------------------------------------------
 * Grouped by the ABI that introduced them, because `handled_access_fs` must
 * only ever name rights the running kernel knows: naming a newer right on an
 * older kernel makes `landlock_create_ruleset` fail with EINVAL. The mask is
 * therefore assembled from the DETECTED abi, not from a compile-time constant. */

const EXECUTE: u64 = 1 << 0;
const WRITE_FILE: u64 = 1 << 1;
const READ_FILE: u64 = 1 << 2;
const READ_DIR: u64 = 1 << 3;
const REMOVE_DIR: u64 = 1 << 4;
const REMOVE_FILE: u64 = 1 << 5;
const MAKE_CHAR: u64 = 1 << 6;
const MAKE_DIR: u64 = 1 << 7;
const MAKE_REG: u64 = 1 << 8;
const MAKE_SOCK: u64 = 1 << 9;
const MAKE_FIFO: u64 = 1 << 10;
const MAKE_BLOCK: u64 = 1 << 11;
const MAKE_SYM: u64 = 1 << 12;
/// ABI 2. Governs linking/renaming ACROSS directories — without handling it,
/// a `rename` between two allowed subtrees is permitted but one that would
/// cross the sandbox boundary is already impossible (the outside path is not
/// in the ruleset at all), so handling it mainly closes hardlink games.
const REFER: u64 = 1 << 13;
/// ABI 3. Without handling TRUNCATE, a process holding a writable fd could
/// `ftruncate` a file it may not otherwise write. Inside the workspace that is
/// permitted anyway; the value is that the right is then *denied* everywhere
/// else rather than being unhandled and therefore always allowed.
const TRUNCATE: u64 = 1 << 14;

/// The rights a restricted process may exercise anywhere it is granted
/// read-only access to a DIRECTORY: read a file beneath it, list it, execute a
/// program from it.
pub const ACCESS_READ_EXECUTE: u64 = EXECUTE | READ_FILE | READ_DIR;

/// The read-only rights valid on a REGULAR FILE.
///
/// `READ_DIR` is deliberately absent, and its absence is load-bearing. The
/// kernel rejects `landlock_add_rule` with EINVAL when a rule names a rule
/// that is meaningless for the object: a regular file can never be listed, so
/// granting `READ_DIR` on `/etc/ld.so.cache` is not a no-op — it fails the
/// whole call, and with it the whole sandbox.
///
/// This is exactly the bug the adversarial suite caught: every sandbox that
/// tried to grant a single-file path failed to build, cascading into every
/// test that provisions one. Splitting the mask by object type is the fix.
pub const ACCESS_READ_FILE_ONLY: u64 = EXECUTE | READ_FILE;

/// The correct read-only mask for whatever `path` actually is.
///
/// Resolved by asking the filesystem rather than by pattern-matching the path,
/// because `/etc/localtime` is a symlink to a file and `/etc/ssl/certs` is a
/// symlink to a directory — only a real `stat` distinguishes them, and
/// `Path::is_dir` follows symlinks, which is the behaviour wanted here since
/// Landlock resolves the target too.
pub fn read_access_for(path: &Path) -> u64 {
    if path.is_dir() {
        ACCESS_READ_EXECUTE
    } else {
        ACCESS_READ_FILE_ONLY
    }
}

/// The mask for one grant, honouring BOTH the object's type and the access the
/// grant declares.
///
/// `WRITE_FILE` permits writing an EXISTING file. It deliberately does not
/// carry `MAKE_REG`, `MAKE_DIR`, `REMOVE_FILE` or `REMOVE_DIR`, so a
/// write-granted `/dev` lets a process write `/dev/null` without letting it
/// create device nodes or delete anything there.
pub fn access_for_grant(path: &Path, access: super::filesystem::GrantAccess) -> u64 {
    let base = read_access_for(path);
    match access {
        super::filesystem::GrantAccess::ReadExecute => base,
        super::filesystem::GrantAccess::ReadWriteExisting => base | WRITE_FILE,
    }
}

/// Every right handled at a given ABI. Anything NOT in `handled_access_fs` is
/// unrestricted by Landlock, so this mask is the actual boundary of what the
/// sandbox controls — it is built as wide as the kernel allows.
pub fn handled_access_fs(abi: i32) -> u64 {
    let mut mask = EXECUTE
        | WRITE_FILE
        | READ_FILE
        | READ_DIR
        | REMOVE_DIR
        | REMOVE_FILE
        | MAKE_CHAR
        | MAKE_DIR
        | MAKE_REG
        | MAKE_SOCK
        | MAKE_FIFO
        | MAKE_BLOCK
        | MAKE_SYM;
    if abi >= 2 {
        mask |= REFER;
    }
    if abi >= 3 {
        mask |= TRUNCATE;
    }
    mask
}

/// The rights granted on the one writable subtree: everything handled at this
/// ABI. The workspace is the sandbox's own scratch space; inside it the
/// process is unconstrained, which is exactly the intended contract
/// ("can damage its assigned workspace if policy permits").
pub fn access_full(abi: i32) -> u64 {
    handled_access_fs(abi)
}

#[repr(C)]
struct landlock_ruleset_attr {
    handled_access_fs: u64,
    // ABI 4 adds handled_access_net. It is NOT included: the `size` argument
    // below is `size_of` this struct, and a kernel at ABI >= 4 accepts the
    // smaller ABI-1 struct and simply handles no network rights. Network
    // isolation here is done with a network NAMESPACE (which also covers UDP,
    // DNS and raw sockets) rather than Landlock's TCP-only rights, so there is
    // nothing to gain by widening this.
}

#[repr(C)]
struct landlock_path_beneath_attr {
    allowed_access: u64,
    parent_fd: libc::c_int,
}

/// Queries the kernel's Landlock ABI version.
///
/// Returns `Ok(abi)` for a supported kernel, or `Err` describing why not. A
/// missing syscall (ENOSYS) and a disabled LSM (EOPNOTSUPP) are both genuine
/// "unavailable" answers, and both are reported rather than papered over.
pub fn abi_version() -> Result<i32, io::Error> {
    let rc = unsafe {
        libc::syscall(
            SYS_LANDLOCK_CREATE_RULESET,
            std::ptr::null::<landlock_ruleset_attr>(),
            0usize,
            LANDLOCK_CREATE_RULESET_VERSION,
        )
    };
    if rc < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(rc as i32)
}

/// An open Landlock ruleset, not yet enforced.
///
/// Deliberately built in the PARENT (before `fork`), so that a malformed
/// policy fails while a normal error path is still available. Only
/// [`Self::restrict_self_and_close`] runs in the child's `pre_exec` hook, and
/// that call is a single syscall on an already-validated fd.
pub struct Ruleset {
    fd: libc::c_int,
    abi: i32,
}

impl Ruleset {
    pub fn create(abi: i32) -> Result<Self, io::Error> {
        let attr = landlock_ruleset_attr {
            handled_access_fs: handled_access_fs(abi),
        };
        let fd = unsafe {
            libc::syscall(
                SYS_LANDLOCK_CREATE_RULESET,
                &attr as *const landlock_ruleset_attr,
                std::mem::size_of::<landlock_ruleset_attr>(),
                0u32,
            )
        };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self {
            fd: fd as libc::c_int,
            abi,
        })
    }

    /// Grants `access` on everything beneath `path`.
    ///
    /// A path that does not exist is reported as an error rather than skipped.
    /// Silently ignoring a missing grant is how a sandbox ends up denying a
    /// toolchain path and failing every real command with a confusing error —
    /// callers that legitimately tolerate absence (an optional toolchain
    /// directory) filter the list BEFORE building the ruleset, where the
    /// decision is visible.
    pub fn allow(&mut self, path: &Path, access: u64) -> Result<(), io::Error> {
        let c_path = std::ffi::CString::new(path.as_os_str().as_bytes())
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "path contains a NUL byte"))?;
        // O_PATH: we need a handle naming the directory, not access to its
        // contents — this works even for a directory the ruleset will later
        // make unreadable.
        let dir_fd = unsafe { libc::open(c_path.as_ptr(), libc::O_PATH | libc::O_CLOEXEC) };
        if dir_fd < 0 {
            return Err(io::Error::last_os_error());
        }
        let attr = landlock_path_beneath_attr {
            allowed_access: access & handled_access_fs(self.abi),
            parent_fd: dir_fd,
        };
        let rc = unsafe {
            libc::syscall(
                SYS_LANDLOCK_ADD_RULE,
                self.fd,
                LANDLOCK_RULE_PATH_BENEATH,
                &attr as *const landlock_path_beneath_attr,
                0u32,
            )
        };
        let err = if rc < 0 {
            Some(io::Error::last_os_error())
        } else {
            None
        };
        unsafe { libc::close(dir_fd) };
        match err {
            Some(e) => Err(e),
            None => Ok(()),
        }
    }

    /// The raw fd, for handing across `fork` into a `pre_exec` hook.
    pub fn raw_fd(&self) -> libc::c_int {
        self.fd
    }
}

impl Drop for Ruleset {
    fn drop(&mut self) {
        if self.fd >= 0 {
            unsafe { libc::close(self.fd) };
        }
    }
}

/// Enforces `ruleset_fd` on the CALLING process, irreversibly.
///
/// # Safety and context
///
/// Called from a `pre_exec` hook — i.e. in the forked child, before `exec`,
/// where only async-signal-safe operations are legal. Both calls here are
/// bare syscalls with no allocation, no locking and no libc state: `prctl`
/// and `landlock_restrict_self`.
///
/// `PR_SET_NO_NEW_PRIVS` is mandatory: the kernel refuses `restrict_self`
/// without it. It is also independently valuable, since it neutralises setuid
/// binaries reachable inside the sandbox.
///
/// Returns a raw errno on failure so the caller can turn it into an
/// `io::Error` — the child MUST fail the exec rather than continue
/// unconfined, which is what the `?` at the call site guarantees.
pub fn restrict_self(ruleset_fd: libc::c_int) -> Result<(), i32> {
    let rc = unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) };
    if rc != 0 {
        return Err(unsafe { *libc::__errno_location() });
    }
    let rc = unsafe { libc::syscall(SYS_LANDLOCK_RESTRICT_SELF, ruleset_fd, 0u32) };
    if rc != 0 {
        return Err(unsafe { *libc::__errno_location() });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_abi_probe_returns_a_real_version_on_this_host_or_a_real_errno() {
        // Not asserted to be Ok: the point of this probe is that it tells the
        // truth on whatever kernel runs it. What IS asserted is that a
        // success is a plausible ABI and a failure is a real OS error.
        match abi_version() {
            Ok(abi) => assert!(abi >= 1, "a supported kernel reports ABI >= 1, got {abi}"),
            Err(e) => assert!(
                e.raw_os_error().is_some(),
                "a real errno, not a synthetic error"
            ),
        }
    }

    #[test]
    fn handled_rights_widen_with_the_abi_and_never_narrow() {
        let a1 = handled_access_fs(1);
        let a2 = handled_access_fs(2);
        let a3 = handled_access_fs(3);
        assert_eq!(a1 & a2, a1, "ABI 2 is a superset of ABI 1");
        assert_eq!(a2 & a3, a2, "ABI 3 is a superset of ABI 2");
        assert_eq!(a2 & REFER, REFER, "ABI 2 adds REFER");
        assert_eq!(a1 & REFER, 0, "ABI 1 must not name REFER");
        assert_eq!(a3 & TRUNCATE, TRUNCATE, "ABI 3 adds TRUNCATE");
        assert_eq!(a2 & TRUNCATE, 0, "ABI 2 must not name TRUNCATE");
    }

    #[test]
    fn read_execute_grants_no_write_right() {
        const WRITE_RIGHTS: u64 = WRITE_FILE | MAKE_REG | MAKE_DIR | REMOVE_FILE | REMOVE_DIR;
        assert_eq!(
            ACCESS_READ_EXECUTE & WRITE_RIGHTS,
            0,
            "the read-only grant must not carry any write right"
        );
    }

    #[test]
    fn a_ruleset_can_be_created_and_a_real_path_granted() {
        let Ok(abi) = abi_version() else {
            // Honest skip: on a kernel without Landlock there is nothing to
            // assert here, and the detect module reports the absence.
            return;
        };
        let mut rs = Ruleset::create(abi).expect("a ruleset on a Landlock kernel");
        rs.allow(Path::new("/usr"), ACCESS_READ_EXECUTE)
            .expect("/usr is grantable");
        assert!(rs.raw_fd() >= 0);
    }

    #[test]
    fn a_regular_file_can_be_granted_read_access() {
        // The regression test for the EINVAL bug: granting a single FILE must
        // succeed. With the directory mask it failed with os error 22 and took
        // every sandbox on the host down with it.
        let Ok(abi) = abi_version() else { return };
        let mut rs = Ruleset::create(abi).expect("ruleset");
        let file = Path::new("/etc/ld.so.cache");
        if file.exists() {
            rs.allow(file, read_access_for(file))
                .expect("a regular file must be grantable");
        }
        // ...and the mask chosen for it carries no directory-only right.
        assert_eq!(ACCESS_READ_FILE_ONLY & READ_DIR, 0);
    }

    #[test]
    fn the_read_mask_matches_the_object_type() {
        assert_eq!(read_access_for(Path::new("/usr")), ACCESS_READ_EXECUTE);
        let file = Path::new("/etc/ld.so.cache");
        if file.is_file() {
            assert_eq!(read_access_for(file), ACCESS_READ_FILE_ONLY);
            assert_eq!(
                read_access_for(file) & READ_DIR,
                0,
                "a file cannot be listed"
            );
        }
        // A symlink to a directory resolves as a directory.
        let certs = Path::new("/etc/ssl/certs");
        if certs.is_dir() {
            assert_eq!(read_access_for(certs), ACCESS_READ_EXECUTE);
        }
    }

    #[test]
    fn granting_a_path_that_does_not_exist_is_an_error_not_a_silent_skip() {
        let Ok(abi) = abi_version() else { return };
        let mut rs = Ruleset::create(abi).expect("ruleset");
        let err = rs
            .allow(
                Path::new("/nonexistent-companyos-sandbox-probe"),
                ACCESS_READ_EXECUTE,
            )
            .expect_err("a missing path must not be silently ignored");
        assert_eq!(err.kind(), std::io::ErrorKind::NotFound);
    }
}
