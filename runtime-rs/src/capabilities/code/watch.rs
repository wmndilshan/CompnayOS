//! Tells which paths of a workspace may have changed, so that a query does not
//! have to look at every file.
//!
//! The kernel queues an event before the system call that caused it returns, so
//! draining the queue at the start of a query covers everything written before
//! that query. Not covered: writes through a shared memory map and through a hard
//! link outside the workspace. The periodic full walk in `index` catches those.

use std::collections::{BTreeSet, HashMap};
use std::ffi::OsStr;
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use nix::sys::inotify::{AddWatchFlags, InitFlags, Inotify, WatchDescriptor};

pub enum Changes {
    Paths(BTreeSet<String>),
    /// Events were lost or the ignore rules changed: walk everything.
    Everything,
}

/// How many directories this worker watches, over all workspaces.
#[derive(Clone)]
pub struct Budget {
    used: Arc<AtomicUsize>,
    limit: usize,
}

impl Budget {
    /// A quarter of the user's allowance: their editor needs watches too, and
    /// running it dry would break programs that have nothing to do with us.
    pub fn of_this_host() -> Self {
        let allowed = std::fs::read_to_string("/proc/sys/fs/inotify/max_user_watches")
            .ok()
            .and_then(|text| text.trim().parse::<usize>().ok())
            .unwrap_or(0);
        Self::limited_to(allowed / 4)
    }

    pub fn limited_to(limit: usize) -> Self {
        Self {
            used: Arc::default(),
            limit,
        }
    }
}

pub struct Watcher {
    inotify: Inotify,
    device: u64,
    directories: HashMap<WatchDescriptor, String>,
    budget: Budget,
}

impl Watcher {
    /// `None` where events cannot be relied on, such as a network file system.
    pub fn new(root: &Path, budget: &Budget) -> Option<Self> {
        use nix::sys::statfs;
        let kind = statfs::statfs(root).ok()?.filesystem_type();
        // shortcut: overlayfs is left out because it was not tested, add it when
        // workspaces live inside a container image.
        let local = [
            statfs::EXT4_SUPER_MAGIC,
            statfs::BTRFS_SUPER_MAGIC,
            statfs::XFS_SUPER_MAGIC,
            statfs::TMPFS_MAGIC,
        ];
        if !local.contains(&kind) {
            return None;
        }
        Some(Self {
            inotify: Inotify::init(InitFlags::IN_NONBLOCK | InitFlags::IN_CLOEXEC).ok()?,
            device: std::fs::metadata(root).ok()?.dev(),
            directories: HashMap::new(),
            budget: budget.clone(),
        })
    }

    /// Must be called BEFORE the directory is listed, so that a file created in
    /// between is seen by the listing, by an event, or by both.
    pub fn add(&mut self, root: &Path, directory: &str) -> bool {
        let path = root.join(directory);
        // Another file system may be mounted here; see `new`.
        if !std::fs::symlink_metadata(&path).is_ok_and(|m| m.is_dir() && m.dev() == self.device) {
            return false;
        }
        let flags = AddWatchFlags::IN_CREATE
            | AddWatchFlags::IN_MODIFY
            | AddWatchFlags::IN_ATTRIB
            | AddWatchFlags::IN_DELETE
            | AddWatchFlags::IN_MOVED_FROM
            | AddWatchFlags::IN_MOVED_TO
            | AddWatchFlags::IN_ONLYDIR
            | AddWatchFlags::IN_DONT_FOLLOW;
        let Ok(id) = self.inotify.add_watch(&path, flags) else {
            return false;
        };
        // A renamed directory keeps its watch; this updates the name.
        if self.directories.insert(id, directory.to_string()).is_none()
            && self.budget.used.fetch_add(1, Ordering::Relaxed) >= self.budget.limit
        {
            return false;
        }
        true
    }

    pub fn changes(&mut self) -> Changes {
        let mut paths = BTreeSet::new();
        let mut everything = false;
        loop {
            let events = match self.inotify.read_events() {
                Ok(events) => events,
                Err(nix::errno::Errno::EAGAIN) => break,
                Err(nix::errno::Errno::EINTR) => continue,
                Err(_) => return Changes::Everything,
            };
            for event in events {
                if event.mask.contains(AddWatchFlags::IN_Q_OVERFLOW) {
                    everything = true;
                } else if event.mask.contains(AddWatchFlags::IN_IGNORED) {
                    if self.directories.remove(&event.wd).is_some() {
                        self.budget.used.fetch_sub(1, Ordering::Relaxed);
                    }
                } else if let Some(name) = event.name.as_deref() {
                    if matches!(name.to_str(), Some(".gitignore" | ".ignore")) {
                        everything = true;
                    } else if !is_skipped(name) {
                        let (Some(directory), Some(name)) =
                            (self.directories.get(&event.wd), name.to_str())
                        else {
                            continue;
                        };
                        paths.insert(if directory.is_empty() {
                            name.to_string()
                        } else {
                            format!("{directory}/{name}")
                        });
                    }
                }
            }
        }
        if everything {
            return Changes::Everything;
        }
        Changes::Paths(paths)
    }
}

impl Drop for Watcher {
    fn drop(&mut self) {
        self.budget
            .used
            .fetch_sub(self.directories.len(), Ordering::Relaxed);
    }
}

/// Names no walk ever enters. Hidden files stay out: that is where secrets and
/// tool state live.
pub fn is_skipped(name: &OsStr) -> bool {
    name.as_encoded_bytes().starts_with(b".") || name == "node_modules" || name == "target"
}
