//! How much one execution may write to the host's disk.
//!
//! Linux gives an ordinary user no quota for a directory. Three things together
//! bound what a program can take:
//!
//! 1. `RLIMIT_FSIZE`: no single file grows past the limit. Kernel-enforced.
//! 2. This guard: it looks at the free space every `TICK`. When that moved it
//!    stops the program, measures what it wrote, and lets it go on or asks for
//!    it to be killed. A program can pass the limit by what it writes in one
//!    `TICK` and `SMALLEST_STEP`; [`super::calls`] keeps it from taking space
//!    without writing. While others free as much as it uses, only the look every
//!    `MEASURE_EVERY` finds it.
//! 3. `FLOOR_BYTES`: below this much free space nothing starts, and what runs
//!    is killed, whoever used the space up. This also stops what neither the
//!    walk nor the open files show, such as a deleted file that is only mapped.

use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

const TICK: Duration = Duration::from_millis(10);
/// What the program may write between two measurements when little is left.
const SMALLEST_STEP: u64 = 8 * 1024 * 1024;
/// Measured at least this often, also when others free as much as we use.
const MEASURE_EVERY: Duration = Duration::from_secs(5);
pub const FLOOR_BYTES: u64 = 1024 * 1024 * 1024;
const FLOOR_FILES: u64 = 20_000;
/// Small files cost more than their bytes.
const PER_FILE: u64 = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Free {
    bytes: u64,
    /// `None` where the file system makes them as needed.
    files: Option<u64>,
}

fn free(path: &Path) -> std::io::Result<Free> {
    let s = nix::sys::statvfs::statvfs(path)?;
    Ok(Free {
        bytes: s.blocks_available() as u64 * s.fragment_size() as u64,
        files: (s.files() > 0).then(|| s.files_available() as u64),
    })
}

fn below_floor(free: Free) -> bool {
    free.bytes < FLOOR_BYTES || free.files.is_some_and(|f| f < FLOOR_FILES)
}

/// Bytes in files changed since `since`. The change time is set by the kernel;
/// a program cannot turn it back. Other file systems are not entered, so lent
/// dependencies do not count.
fn written(roots: &[PathBuf], since: i64) -> u64 {
    let mut total = 0;
    let mut open: Vec<(PathBuf, u64)> = roots
        .iter()
        .filter_map(|r| Some((r.clone(), std::fs::symlink_metadata(r).ok()?.dev())))
        .collect();
    while let Some((dir, device)) = open.pop() {
        for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            let Ok(meta) = entry.metadata() else { continue };
            if meta.dev() != device {
                continue;
            }
            if meta.is_dir() {
                open.push((entry.path(), device));
            }
            if meta.ctime() >= since {
                total += (meta.blocks() * 512).max(PER_FILE);
            }
        }
    }
    total
}

/// Bytes in files that were deleted while a member of the sandbox has them open.
fn deleted_but_open(roots: &[PathBuf], members: &Path) -> u64 {
    let devices: Vec<u64> = roots
        .iter()
        .filter_map(|r| Some(std::fs::metadata(r).ok()?.dev()))
        .collect();
    let mut seen = std::collections::HashMap::new();
    for pid in std::fs::read_to_string(members).unwrap_or_default().lines() {
        let open = std::fs::read_dir(format!("/proc/{pid}/fd"));
        for entry in open.into_iter().flatten().flatten() {
            let Ok(meta) = std::fs::metadata(entry.path()) else {
                continue;
            };
            if meta.is_file() && meta.nlink() == 0 && devices.contains(&meta.dev()) {
                seen.insert((meta.dev(), meta.ino()), meta.blocks() * 512);
            }
        }
    }
    seen.values().sum()
}

pub struct DiskGuard {
    /// A file that lists the processes to watch.
    members: Option<PathBuf>,
    roots: Vec<PathBuf>,
    limit: u64,
    since: i64,
}

impl DiskGuard {
    /// Fails when the disk is too full to start anything.
    pub fn start(
        roots: Vec<PathBuf>,
        limit: u64,
        members: Option<PathBuf>,
    ) -> Result<Self, String> {
        for root in &roots {
            let left = free(root).map_err(|e| format!("free space of the disk: {e}"))?;
            if below_floor(left) {
                return Err(format!(
                    "only {} MiB are free on the disk, and nothing runs below {} MiB",
                    left.bytes >> 20,
                    FLOOR_BYTES >> 20
                ));
            }
        }
        let since = SystemTime::UNIX_EPOCH.elapsed().unwrap_or_default();
        Ok(Self {
            members,
            roots,
            limit,
            since: since.as_secs() as i64,
        })
    }

    /// Returns when the program has written too much. Otherwise never. `hold`
    /// stops the program while it is measured, so that it cannot run ahead.
    pub async fn exceeded(&self, hold: &(dyn Fn(bool) + Sync)) -> String {
        /// Goes on also when this future is dropped in the middle.
        struct Held<'a>(&'a (dyn Fn(bool) + Sync));
        impl Drop for Held<'_> {
            fn drop(&mut self) {
                (self.0)(false);
            }
        }
        let look = || -> Vec<Free> { self.roots.iter().flat_map(|r| free(r)).collect() };
        let mut before = look();
        let mut measured = tokio::time::Instant::now();
        let mut pause = MEASURE_EVERY;
        let mut used = 0;
        loop {
            tokio::time::sleep(TICK).await;
            let now = look();
            if now.iter().any(|f| below_floor(*f)) {
                return "the disk is nearly full".to_string();
            }
            // Half of what is left each time: few stops while there is room, and
            // never far past the limit.
            let step = (self.limit.saturating_sub(used) / 2).max(SMALLEST_STEP);
            let moved = before.iter().zip(&now).any(|(b, n)| {
                b.bytes.saturating_sub(n.bytes) > step
                    || b.files.unwrap_or(0).saturating_sub(n.files.unwrap_or(0)) > step / PER_FILE
            });
            if !moved && measured.elapsed() < pause {
                continue;
            }
            let held = moved.then(|| {
                hold(true);
                Held(hold)
            });
            let (roots, since, members) = (self.roots.clone(), self.since, self.members.clone());
            let began = tokio::time::Instant::now();
            used = tokio::task::spawn_blocking(move || {
                written(&roots, since) + members.map_or(0, |m| deleted_but_open(&roots, &m))
            })
            .await
            .unwrap_or(0);
            if used > self.limit {
                return format!("it wrote more than {} MiB to the disk", self.limit >> 20);
            }
            // A large tree is looked through less often: at most a tenth of the time.
            pause = MEASURE_EVERY.max(began.elapsed() * 10);
            before = look();
            measured = tokio::time::Instant::now();
            drop(held);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn notices_what_was_written_and_ignores_what_was_there() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("old"), vec![1; 8 << 20]).unwrap();
        tokio::time::sleep(Duration::from_millis(1100)).await;
        let guard = DiskGuard::start(vec![dir.path().into()], 4 << 20, None).unwrap();
        assert_eq!(written(&guard.roots, guard.since), 0);
        std::fs::create_dir(dir.path().join("deep")).unwrap();
        std::fs::write(dir.path().join("deep/new"), vec![1; 6 << 20]).unwrap();
        let why = tokio::time::timeout(Duration::from_secs(8), guard.exceeded(&|_| ())).await;
        assert!(why.unwrap().contains("4 MiB"));
    }

    #[test]
    fn a_deleted_file_counts_once_while_it_is_open() {
        let dir = tempfile::tempdir().unwrap();
        let roots = [dir.path().to_path_buf()];
        let (members, path) = (dir.path().join("members"), dir.path().join("gone"));
        std::fs::write(&path, vec![1; 3 << 20]).unwrap();
        let open = || std::fs::File::open(&path).unwrap();
        let mut holder = std::process::Command::new("sleep")
            .arg("60")
            .stdin(open())
            .stdout(open())
            .spawn()
            .unwrap();
        std::fs::write(&members, format!("{}\n", holder.id())).unwrap();
        assert_eq!(deleted_but_open(&roots, &members), 0);
        std::fs::remove_file(&path).unwrap();
        let held = deleted_but_open(&roots, &members);
        holder.kill().unwrap();
        holder.wait().unwrap();
        assert!((3 << 20..4 << 20).contains(&held), "{held}");
    }

    #[test]
    fn many_empty_files_count() {
        let dir = tempfile::tempdir().unwrap();
        for i in 0..300 {
            std::fs::write(dir.path().join(i.to_string()), "").unwrap();
        }
        assert!(written(&[dir.path().into()], 0) >= 300 * PER_FILE);
    }

    #[test]
    fn a_full_disk_is_below_the_floor() {
        let of = |bytes, files| Free { bytes, files };
        assert!(below_floor(of(FLOOR_BYTES - 1, None)));
        assert!(below_floor(of(u64::MAX, Some(10))));
        assert!(!below_floor(of(FLOOR_BYTES, Some(FLOOR_FILES))));
    }
}
