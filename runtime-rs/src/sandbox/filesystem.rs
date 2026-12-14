//! Which paths a sandboxed toolchain may read, and why each one is on the list.
//!
//! ## Measured, not guessed (§33)
//!
//! The list below was derived by tracing real invocations of the four
//! allowlisted programs (`strace -f -e trace=openat node -e ...`, and the same
//! for `git`, `npm`, `cargo`) and taking the union of the paths they opened
//! successfully. Nothing is on this list because it "seemed necessary": a path
//! is here because a real toolchain really opened it, and each entry carries
//! the reason.
//!
//! ## What is deliberately NOT granted
//!
//! - The user's `$HOME` as a whole. `~/.ssh`, `~/.aws`, `~/.npmrc`,
//!   `~/.git-credentials` and `~/.config` are the exact secrets this slice
//!   exists to protect, and the sandbox's HOME is a workspace-local directory
//!   instead (see [`sandbox_home`]).
//! - `/etc` as a whole. `/etc/passwd`, `/etc/shadow`, `/etc/ssh` and every
//!   credential a deployment drops there stay invisible. Only the handful of
//!   files the dynamic loader and TLS stack genuinely need are granted, each
//!   individually.
//! - `/proc` as a whole is granted read-only because the loader and every
//!   runtime requires `/proc/self/*`, and Landlock cannot express "only
//!   /proc/self". This is an accepted, documented residue: `/proc/<pid>` of
//!   other processes remains readable for processes owned by the same uid.
//!   `docs/sandbox-security.md` lists it as a known limitation rather than
//!   claiming it away.
//! - Any other workspace. A sandbox is granted exactly one writable root and
//!   no other workspace path appears in its ruleset at all, which is what makes
//!   two CodingWorkspaces mutually invisible.

use std::path::{Path, PathBuf};

/// How much access one grant confers.
///
/// Almost everything outside the workspace is read-only. The exception is
/// `/dev/null` and its siblings, which every process opens for WRITING when
/// its output is discarded — `Stdio::null()` does exactly that, so a
/// read-only `/dev` makes any child that redirects its output fail to spawn
/// with EACCES. That failure is indistinguishable from a resource limit at the
/// call site, which is precisely how it went unnoticed until a fork-limit test
/// reported `PermissionDenied` where it expected the kernel's pid ceiling.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GrantAccess {
    /// Read the contents, list the directory, execute a program from it.
    ReadExecute,
    /// The above plus writing to an EXISTING file. Creation, deletion and
    /// directory modification are still denied: this is for character devices
    /// that are written but never created.
    ReadWriteExisting,
}

/// A grant with the reason it exists. The reason is not decoration: it is what
/// lets a future reader delete an entry safely, and it is asserted on by a
/// test so the list cannot grow an unexplained member.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadGrant {
    pub path: PathBuf,
    pub reason: &'static str,
    pub access: GrantAccess,
}

/// Candidate read-only paths, before filtering to those that exist.
///
/// `/usr`, `/lib`, `/lib64` and `/bin` cover the dynamic loader, libc, and the
/// system programs the toolchains exec. On a merged-`/usr` system `/lib` and
/// `/bin` are symlinks into `/usr`; granting both is harmless and keeps this
/// correct on unmerged systems.
fn candidate_read_paths(toolchain_paths: &[PathBuf]) -> Vec<ReadGrant> {
    let mut grants = vec![
        ReadGrant {
            path: PathBuf::from("/usr"),
            reason: "system libraries, the dynamic loader, and the allowlisted programs themselves",
            access: GrantAccess::ReadExecute,
        },
        ReadGrant {
            path: PathBuf::from("/lib"),
            reason: "libc and friends on an unmerged-/usr system",
            access: GrantAccess::ReadExecute,
        },
        ReadGrant {
            path: PathBuf::from("/lib64"),
            reason: "the 64-bit dynamic loader path baked into every ELF interpreter field",
            access: GrantAccess::ReadExecute,
        },
        ReadGrant {
            path: PathBuf::from("/bin"),
            reason: "system programs on an unmerged-/usr system",
            access: GrantAccess::ReadExecute,
        },
        ReadGrant {
            path: PathBuf::from("/etc/ld.so.cache"),
            reason: "the loader's library index; without it every dynamic exec fails",
            access: GrantAccess::ReadExecute,
        },
        ReadGrant {
            path: PathBuf::from("/etc/ld.so.conf"),
            reason: "loader search configuration, read when the cache is stale",
            access: GrantAccess::ReadExecute,
        },
        ReadGrant {
            path: PathBuf::from("/etc/ld.so.conf.d"),
            reason: "the include directory the loader config references",
            access: GrantAccess::ReadExecute,
        },
        ReadGrant {
            path: PathBuf::from("/etc/ssl"),
            // NOT just `/etc/ssl/certs`. Node opens `/etc/ssl/openssl.cnf`
            // during OpenSSL initialisation, before running a single line of
            // user code, and a denial there is fatal: the process exits 13 with
            // "OpenSSL configuration error" rather than degrading. Granting the
            // certs directory alone made every `node` invocation fail inside
            // the sandbox, which is how this was found.
            //
            // Widening to `/etc/ssl` is safe. It holds exactly `certs/`,
            // `openssl.cnf` and `private/` — and `private/` is mode 0710
            // root:ssl-cert, so DAC already denies this uid regardless of what
            // Landlock permits. Landlock can only ever subtract authority, so a
            // read grant cannot open a door the file mode keeps shut.
            reason: "CA bundle and openssl.cnf; node reads the latter during OpenSSL \
                     init and exits 13 if it cannot, even with no network in use",
            access: GrantAccess::ReadExecute,
        },
        ReadGrant {
            path: PathBuf::from("/etc/localtime"),
            reason: "timezone, read by every runtime that formats a date",
            access: GrantAccess::ReadExecute,
        },
        ReadGrant {
            path: PathBuf::from("/etc/nsswitch.conf"),
            reason: "glibc reads it during getpwuid; absence makes some tools warn or stall",
            access: GrantAccess::ReadExecute,
        },
        ReadGrant {
            path: PathBuf::from("/proc"),
            reason: "/proc/self is required by the loader and by every runtime's own \
                     introspection; Landlock cannot scope this to /proc/self alone",
            access: GrantAccess::ReadExecute,
        },
        ReadGrant {
            path: PathBuf::from("/dev"),
            reason: "/dev/null, /dev/urandom and /dev/zero. WRITE is required, not \
                     optional: Stdio::null() opens /dev/null O_WRONLY, so a read-only \
                     /dev makes every child that discards its output fail to spawn",
            access: GrantAccess::ReadWriteExisting,
        },
        ReadGrant {
            path: PathBuf::from("/sys/fs/cgroup"),
            reason: "runtimes size their heap and thread pool from cgroup limits; without \
                     it node misreads the memory ceiling it was just given",
            access: GrantAccess::ReadExecute,
        },
    ];
    for path in toolchain_paths {
        grants.push(ReadGrant {
            path: path.clone(),
            reason: "an allowlisted program's own installation prefix, resolved at startup",
            access: GrantAccess::ReadExecute,
        });
    }
    grants
}

/// The read-only grants that exist on THIS host.
///
/// A candidate that is absent is dropped rather than becoming an error,
/// because the list spans several distributions' layouts on purpose (`/lib64`
/// is absent on some, `/etc/ld.so.conf` on others) and a missing optional path
/// is not a security failure. This is the one place absence is tolerated, and
/// it is tolerated HERE — visibly, at list-construction time — rather than by
/// making the ruleset builder ignore errors, which would also swallow a
/// genuinely broken grant.
pub fn toolchain_read_paths(toolchain_paths: &[PathBuf]) -> Vec<ReadGrant> {
    candidate_read_paths(toolchain_paths)
        .into_iter()
        .filter(|g| g.path.exists())
        .collect()
}

/// The directories that must be readable for the allowlisted executables to
/// run, derived from where they actually live.
///
/// `node` under nvm and `cargo` under rustup both live beneath `$HOME`, which
/// is otherwise entirely denied. Granting the whole of `$HOME` to reach them
/// would defeat the point, so the grant is the toolchain's own prefix: for
/// `/home/u/.config/nvm/versions/node/v24/bin/node` the grant is
/// `/home/u/.config/nvm/versions/node/v24` — the `bin` directory's parent,
/// which is where `lib/node_modules` and the rest of the installation sit.
pub fn toolchain_prefixes(executables: &[PathBuf]) -> Vec<PathBuf> {
    let mut prefixes: Vec<PathBuf> = Vec::new();
    for exe in executables {
        // Resolve symlinks first: `~/.cargo/bin/cargo` is often a shim, and
        // the real toolchain lives somewhere else entirely.
        let real = exe.canonicalize().unwrap_or_else(|_| exe.clone());
        let Some(bin_dir) = real.parent() else {
            continue;
        };
        // The installation prefix is the parent of `bin`, when the executable
        // is in a `bin` directory. Otherwise the containing directory is the
        // narrowest safe grant.
        let prefix = if bin_dir.file_name().is_some_and(|n| n == "bin") {
            bin_dir.parent().unwrap_or(bin_dir)
        } else {
            bin_dir
        };
        // Never widen to a home directory or the filesystem root: that would
        // silently undo the whole point of a narrow grant. A toolchain
        // installed directly in `$HOME/bin` yields `$HOME`, which is refused
        // here and falls back to the bin directory itself.
        let prefix = if is_too_broad(prefix) {
            bin_dir
        } else {
            prefix
        };
        let prefix = prefix.to_path_buf();
        if !prefixes.contains(&prefix) {
            prefixes.push(prefix);
        }
    }
    prefixes
}

/// Paths that must never become a read grant because they would expose the
/// user's whole account or the whole machine.
fn is_too_broad(path: &Path) -> bool {
    // `Path::components` yields RootDir as its first element for an absolute
    // path, so `/home/someuser` is three components, not two. Counting the
    // NAMED components is what makes this correspond to directory depth.
    let named = path
        .components()
        .filter(|c| matches!(c, std::path::Component::Normal(_)))
        .count();
    // Depth 0 is `/`. Depth 1 is a top-level directory such as `/opt` or
    // `/home`. Depth 2 is where a user account lives (`/home/someuser`) — and
    // also where a system prefix legitimately lives (`/usr/local`), but the
    // grant only ever falls back one level to the executable's own `bin`
    // directory, which is never worse than the alternative.
    if named <= 2 {
        return true;
    }
    if let Ok(home) = std::env::var("HOME") {
        if !home.is_empty() && path == Path::new(&home) {
            return true;
        }
    }
    false
}

/// The HOME a sandboxed process is given: a directory INSIDE its own writable
/// workspace root (§35).
///
/// The real `$HOME` is never granted, so a tool that writes `~/.npm` or
/// `~/.cargo/registry` writes into the workspace instead of into the user's
/// account — and a tool that reads `~/.ssh/id_rsa` finds nothing there at all.
/// Because it lives under the writable root, it needs no separate grant and is
/// removed with the workspace.
pub fn sandbox_home(workspace_root: &Path) -> PathBuf {
    workspace_root.join(".companyos-sandbox-home")
}

/// The TMPDIR a sandboxed process is given: also workspace-local (§34).
///
/// A shared `/tmp` is a cross-workspace channel — one sandbox could read
/// another's temporary files, or plant one. A workspace-local temp directory
/// removes that channel entirely, and it costs nothing because the workspace
/// is already writable.
pub fn sandbox_tmpdir(workspace_root: &Path) -> PathBuf {
    workspace_root.join(".companyos-sandbox-tmp")
}

/// Creates the sandbox-local HOME and TMPDIR if absent.
///
/// Called in the parent before spawning, so a failure is a normal error rather
/// than a dead child.
pub fn ensure_sandbox_dirs(workspace_root: &Path) -> Result<(), std::io::Error> {
    std::fs::create_dir_all(sandbox_home(workspace_root))?;
    std::fs::create_dir_all(sandbox_tmpdir(workspace_root))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_read_grant_carries_a_non_empty_reason() {
        for grant in candidate_read_paths(&[PathBuf::from("/usr/local/x")]) {
            assert!(
                grant.reason.len() > 20,
                "{} has no real justification",
                grant.path.display()
            );
        }
    }

    #[test]
    fn the_users_home_and_etc_are_never_granted_wholesale() {
        let grants = candidate_read_paths(&[]);
        for grant in &grants {
            assert_ne!(
                grant.path,
                Path::new("/etc"),
                "/etc must never be granted whole"
            );
            assert_ne!(grant.path, Path::new("/"), "/ must never be granted");
            assert_ne!(
                grant.path,
                Path::new("/home"),
                "/home must never be granted"
            );
            if let Ok(home) = std::env::var("HOME") {
                assert_ne!(
                    grant.path,
                    Path::new(&home),
                    "the real HOME must never be granted"
                );
            }
        }
        // The /etc entries that DO exist are individual files or narrow dirs.
        let etc: Vec<_> = grants
            .iter()
            .filter(|g| g.path.starts_with("/etc"))
            .collect();
        assert!(!etc.is_empty(), "some /etc paths are genuinely needed");
        for grant in etc {
            assert!(
                grant.path.components().count() > 2,
                "{} is not a narrow enough /etc grant",
                grant.path.display()
            );
        }
    }

    #[test]
    fn resolved_grants_all_exist_on_this_host() {
        for grant in toolchain_read_paths(&[]) {
            assert!(
                grant.path.exists(),
                "{} was returned but does not exist",
                grant.path.display()
            );
        }
    }

    #[test]
    fn a_toolchain_prefix_is_the_parent_of_bin_not_the_home_directory() {
        let exe = PathBuf::from("/opt/toolchains/node-v24/bin/node");
        let prefixes = toolchain_prefixes(&[exe]);
        assert_eq!(prefixes, vec![PathBuf::from("/opt/toolchains/node-v24")]);
    }

    #[test]
    fn a_toolchain_directly_in_a_home_directory_does_not_widen_the_grant_to_home() {
        // `/home/u/bin/node` must NOT yield `/home/u`.
        let exe = PathBuf::from("/home/someuser/bin/node");
        let prefixes = toolchain_prefixes(&[exe]);
        assert_eq!(
            prefixes,
            vec![PathBuf::from("/home/someuser/bin")],
            "the grant must stay at bin/ rather than expanding to the whole account"
        );
    }

    #[test]
    fn a_toolchain_at_the_filesystem_root_does_not_grant_slash() {
        let prefixes = toolchain_prefixes(&[PathBuf::from("/bin/git")]);
        for p in &prefixes {
            assert_ne!(p, Path::new("/"));
        }
    }

    #[test]
    fn duplicate_executables_from_one_prefix_produce_one_grant() {
        let prefixes = toolchain_prefixes(&[
            PathBuf::from("/opt/tc/bin/node"),
            PathBuf::from("/opt/tc/bin/npm"),
        ]);
        assert_eq!(prefixes.len(), 1);
    }

    #[test]
    fn sandbox_home_and_tmp_live_inside_the_writable_root() {
        let root = Path::new("/workspaces/w1");
        assert!(sandbox_home(root).starts_with(root));
        assert!(sandbox_tmpdir(root).starts_with(root));
        assert_ne!(sandbox_home(root), sandbox_tmpdir(root));
    }

    #[test]
    fn sandbox_dirs_are_really_created() {
        let dir = tempfile::tempdir().expect("tempdir");
        ensure_sandbox_dirs(dir.path()).expect("create");
        assert!(sandbox_home(dir.path()).is_dir());
        assert!(sandbox_tmpdir(dir.path()).is_dir());
    }
}
