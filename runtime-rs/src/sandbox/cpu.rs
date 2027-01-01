//! How much processor time sandboxes may use, each one and all together.
//!
//! `cpu.max` needs the `cpu` controller, which systemd does not hand to an
//! ordinary user. Two other files exist in every cgroup: `cpu.stat`, the time
//! the kernel has counted for the group and everything in it, and
//! `cgroup.freeze`, which stops all of it. A program can neither read past nor
//! refuse them, so this is enforced and not asked for. One thread looks at all
//! sandboxes and stops the ones that are ahead of their share.
//!
//! The limit holds on average. Between two looks (`TICK`) a group can get ahead
//! by what the cores can do in that time; it is then stopped until it is even.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock, Weak};
use std::time::{Duration, Instant};

const TICK: Duration = Duration::from_millis(5);
/// While no sandbox works. What starts to work meanwhile pays it back later.
const IDLE_TICK: Duration = Duration::from_millis(50);
/// Unused time is kept for this long, so that short pauses cost nothing.
const SAVED: f64 = 0.05;
/// The weight of the newest look in the estimate of what a sandbox wants.
const NEWEST: f64 = 0.05;

/// The cores that all sandboxes share. An operator's setting, or what leaves
/// half a core to the rest of the machine.
pub fn total_cores() -> f64 {
    static TOTAL: OnceLock<f64> = OnceLock::new();
    *TOTAL.get_or_init(|| {
        let cores = std::thread::available_parallelism().map_or(1, usize::from) as f64;
        std::env::var("EXECUTION_RUNTIME_CPU_CORES")
            .ok()
            .and_then(|v| v.trim().parse::<f64>().ok())
            .filter(|v| *v >= 0.1)
            .map_or((cores - 0.5).max(0.5), |v| v.min(cores))
    })
}

/// Processor time the kernel has counted for a group, in seconds.
pub fn used_seconds(group: &Path) -> std::io::Result<f64> {
    let stat = fs::read_to_string(group.join("cpu.stat"))?;
    stat.lines()
        .find_map(|l| l.strip_prefix("usage_usec ")?.trim().parse::<f64>().ok())
        .map(|us| us / 1e6)
        .ok_or_else(|| std::io::Error::other("cpu.stat has no usage_usec"))
}

/// Whether both files are there and can be used.
pub fn can_limit(group: &Path) -> bool {
    used_seconds(group).is_ok() && fs::write(group.join("cgroup.freeze"), b"0").is_ok()
}

/// Limits a sandbox for as long as this lives.
#[derive(Debug)]
pub struct CpuLimit(Arc<Group>);

#[derive(Debug)]
struct Group {
    path: PathBuf,
    /// Cores this one may use at most.
    cap: f64,
    now: Mutex<Account>,
}

#[derive(Debug, Clone, Copy)]
struct Account {
    used: f64,
    /// Seconds of processor time it may still use. Below zero it stands still.
    credit: f64,
    /// Cores it would use if nobody stopped it, as far as that shows.
    wants: f64,
    frozen: bool,
    /// Someone else wants it to stand still, whatever its credit.
    held: bool,
}

impl Group {
    /// Under the account's lock, so that two reasons to stop do not undo each other.
    fn settle(&self, account: &mut Account) {
        let stop = account.held || account.credit < 0.0;
        let value = if stop { b"1" } else { b"0" };
        if stop != account.frozen && fs::write(self.path.join("cgroup.freeze"), value).is_ok() {
            account.frozen = stop;
        }
    }
}

struct Watch {
    groups: Mutex<Vec<Weak<Group>>>,
    more: Condvar,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

impl CpuLimit {
    /// Fails when the limit could not be enforced.
    pub fn start(group: &Path, cores: f64) -> Result<Self, String> {
        type Started = (Arc<Watch>, std::thread::JoinHandle<()>);
        static WATCH: OnceLock<Result<Started, String>> = OnceLock::new();
        let (watch, thread) = WATCH
            .get_or_init(|| {
                let watch = Arc::new(Watch {
                    groups: Mutex::new(Vec::new()),
                    more: Condvar::new(),
                });
                let own = watch.clone();
                std::thread::Builder::new()
                    .name("cpu-limit".into())
                    .spawn(move || own.run())
                    .map(|thread| (watch, thread))
                    .map_err(|e| format!("the processor limit has no thread: {e}"))
            })
            .as_ref()
            .map_err(Clone::clone)?;
        if thread.is_finished() {
            return Err("the thread that limits processor time has ended".into());
        }
        if !can_limit(group) {
            return Err("the kernel offers no cpu.stat or cgroup.freeze here".into());
        }
        let group = Arc::new(Group {
            path: group.to_path_buf(),
            cap: cores,
            now: Mutex::new(Account {
                used: used_seconds(group).map_err(|e| e.to_string())?,
                credit: 0.0,
                wants: cores,
                frozen: false,
                held: false,
            }),
        });
        lock(&watch.groups).push(Arc::downgrade(&group));
        watch.more.notify_one();
        Ok(Self(group))
    }

    /// Stops everything in the sandbox until it is called with `false`.
    pub fn hold(&self, still: bool) {
        let mut account = lock(&self.0.now);
        account.held = still;
        self.0.settle(&mut account);
    }

    pub fn is_held(&self) -> bool {
        lock(&self.0.now).held
    }
}

/// Cores for each, given `(wants, cap)`. Who wants little leaves the rest to
/// the others; nobody gets more than an equal part of what is left.
fn shares(total: f64, all: &[(f64, f64)]) -> Vec<f64> {
    let mut order: Vec<usize> = (0..all.len()).collect();
    order.sort_by(|a, b| all[*a].0.total_cmp(&all[*b].0));
    let mut left = total;
    let mut given = vec![0.0; all.len()];
    for (done, i) in order.into_iter().enumerate() {
        let (wants, cap) = all[i];
        given[i] = (left / (all.len() - done) as f64).min(cap);
        // A little more than it wants, so that wanting more can show.
        left -= (wants * 1.1).min(given[i]);
    }
    given
}

impl Watch {
    fn run(&self) {
        let mut last = Instant::now();
        loop {
            let groups: Vec<Arc<Group>> = {
                let mut known = lock(&self.groups);
                known.retain(|g| g.strong_count() > 0);
                if known.is_empty() {
                    known = self.more.wait(known).unwrap_or_else(|e| e.into_inner());
                    last = Instant::now();
                }
                known.iter().filter_map(Weak::upgrade).collect()
            };
            let now = Instant::now();
            let busy = look(&groups, (now - last).as_secs_f64(), total_cores());
            last = now;
            drop(groups);
            std::thread::sleep(if busy { TICK } else { IDLE_TICK });
        }
    }
}

/// Books what was used in the last `seconds`, then stops or wakes each group.
fn look(groups: &[Arc<Group>], seconds: f64, total: f64) -> bool {
    let wishes: Vec<_> = groups.iter().map(|g| (lock(&g.now).wants, g.cap)).collect();
    let mut busy = false;
    for (group, share) in groups.iter().zip(shares(total, &wishes)) {
        let mut account = lock(&group.now);
        let used = match used_seconds(&group.path) {
            Ok(used) => used,
            // Gone with its sandbox. If it is still there, it must not go on unwatched.
            Err(_) => {
                let _ = fs::write(group.path.join("cgroup.kill"), b"1");
                continue;
            }
        };
        let spent = (used - account.used).max(0.0);
        account.used = used;
        account.credit = (account.credit + share * seconds - spent).min(share * SAVED);
        if account.frozen {
            account.wants = group.cap; // it was stopped, so it wants more than it got
        } else if seconds > 0.0 {
            let weight = (NEWEST * seconds / TICK.as_secs_f64()).min(1.0);
            account.wants += (spent / seconds - account.wants) * weight;
        }
        busy |= account.frozen || spent > seconds * 0.02;
        group.settle(&mut account);
    }
    busy
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_one_leaves_goes_to_the_others_and_never_past_a_cap() {
        let near = |a: Vec<f64>, b: &[f64]| {
            assert!(
                a.iter().zip(b).all(|(a, b)| (a - b).abs() < 1e-9),
                "{a:?} is not {b:?}"
            )
        };
        near(
            shares(3.0, &[(9.0, 9.0), (9.0, 9.0), (9.0, 9.0)]),
            &[1.0; 3],
        );
        near(
            shares(3.0, &[(0.0, 2.0), (9.0, 2.0), (9.0, 2.0)]),
            &[1.0, 1.5, 1.5],
        );
        near(shares(4.0, &[(9.0, 1.0), (9.0, 2.5)]), &[1.0, 2.5]);
        near(shares(3.5, &[(9.0, 2.0)]), &[2.0]);
        assert!(shares(1.0, &[]).is_empty());
    }

    /// Real programs that want everything, in real cgroups: one alone is held
    /// to its cap, several together to the total.
    #[test]
    fn busy_programs_get_their_cap_and_together_no_more_than_the_total() {
        use crate::sandbox::resources::{probe_support, SandboxCgroup};
        let Some((parent, support)) = probe_support() else {
            return;
        };
        if !support.cpu {
            return;
        }
        let spin = |n: usize| {
            let name = format!("companyos-test-cpu-{}-{n}", std::process::id());
            let group = SandboxCgroup::create(&parent, &name, None, Some(32)).expect("a group");
            let children: Vec<_> = (0..2)
                .map(|_| {
                    let mut child = std::process::Command::new("sh")
                        .args(["-c", "read _; while :; do :; done"])
                        .stdin(std::process::Stdio::piped())
                        .spawn()
                        .expect("a shell");
                    fs::write(group.procs_file(), child.id().to_string()).expect("joins");
                    use std::io::Write;
                    child.stdin.take().unwrap().write_all(b"\n").unwrap();
                    child
                })
                .collect();
            (group, children)
        };
        // Its own accounts and its own loop: other tests use the shared one.
        let measure = |caps: &[f64], total: f64| -> Vec<f64> {
            let mut running: Vec<_> = caps.iter().enumerate().map(|(n, _)| spin(n)).collect();
            let groups: Vec<Arc<Group>> = running
                .iter()
                .zip(caps)
                .map(|((g, _), cap)| {
                    Arc::new(Group {
                        path: g.path().to_path_buf(),
                        cap: *cap,
                        now: Mutex::new(Account {
                            used: used_seconds(g.path()).unwrap(),
                            credit: 0.0,
                            wants: *cap,
                            frozen: false,
                            held: false,
                        }),
                    })
                })
                .collect();
            let before: Vec<f64> = groups.iter().map(|g| lock(&g.now).used).collect();
            let began = Instant::now();
            let mut last = began;
            while began.elapsed() < Duration::from_millis(1_500) {
                std::thread::sleep(TICK);
                let now = Instant::now();
                look(&groups, (now - last).as_secs_f64(), total);
                last = now;
            }
            let seconds = began.elapsed().as_secs_f64();
            let rates = groups
                .iter()
                .zip(before)
                .map(|(g, b)| (used_seconds(&g.path).unwrap() - b) / seconds)
                .collect();
            for (group, children) in &mut running {
                group.kill_all();
                children.iter_mut().for_each(|c| drop(c.wait()));
            }
            rates
        };
        let alone = measure(&[0.5], 4.0);
        assert!(alone[0] < 0.6, "{alone:?} cores under a cap of 0.5");
        let together: f64 = measure(&[1.0, 1.0, 1.0], 0.9).iter().sum();
        assert!(together < 1.05, "{together} cores under a total of 0.9");
    }
}
