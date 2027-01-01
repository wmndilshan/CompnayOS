//! Who may start heavy work on this machine, and when.
//!
//! Every program an agent starts goes through this one worker, so this is the
//! one place that knows what the machine has promised. Work is let in only when
//! what it is expected to need is free: free now, less what work that already
//! runs is still expected to take. Checking and promising happen under one
//! lock, so two requests can never be given the same memory.
//!
//! Nothing here is stored except what earlier runs used. A promise belongs to a
//! process of this worker, the kernel ends those with the worker, and a new
//! worker starts with nothing promised.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use tokio::sync::Notify;

use crate::capabilities::tokio_util_shim::CancelToken;

/// Left to the people at this machine and to everything that is not ours.
const KEEP_FREE: u64 = 512 << 20;
const MIB: u64 = 1 << 20;
/// Waiting this long is worth as much as one level of priority.
const PATIENCE: Duration = Duration::from_secs(30);
/// Who waited this long is not overtaken any more.
const OVERDUE: Duration = Duration::from_secs(60);
/// What others free is noticed this often.
const LOOK_AGAIN: Duration = Duration::from_millis(250);
/// Of the last seconds, the share in which something waited for memory.
const MEMORY_PRESSURE: f64 = 20.0;
/// Runs of one kind that the next estimate is made from.
const REMEMBERED: usize = 5;

/// What one piece of work is expected to need.
#[derive(Debug, Clone, PartialEq)]
pub struct Demand {
    /// The same for work that should need the same, such as one test command of
    /// one repository.
    pub kind: String,
    /// The limit the kernel enforces. Never more than this is set aside.
    pub memory_limit: u64,
    /// Stays after its work is done, such as a compiler: it counts for memory
    /// and never for the cores.
    pub background: bool,
    /// Set aside instead of an estimate, or 0: what somebody will do in a terminal
    /// is not known from the last one.
    pub set_aside: u64,
}

/// Who asks. Order only, never permission.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Claimant {
    /// 0 is normal, 1 urgent, 2 first.
    pub priority: u32,
    /// Work of one owner (a company) shares one turn.
    pub owner: String,
}

/// The machine as it is now.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Host {
    pub memory_total: u64,
    pub memory_available: u64,
    /// What the shared group of all sandboxes may still take.
    pub sandbox_available: u64,
    /// Percent of the last ten seconds in which something waited for memory.
    pub memory_pressure: f64,
    pub cores: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Estimate {
    memory: u64,
    cores: f64,
}

/// What the last runs of one kind used: memory at most, and cores on average.
pub type Usage = Vec<(u64, f64)>;

#[derive(Debug, Clone, PartialEq)]
pub enum Refused {
    Cancelled,
    /// In words, what was missing until the end.
    Busy(String),
}

struct Running {
    estimate: Estimate,
    owner: String,
    background: bool,
    /// Where its use can be read, once it has started.
    group: Option<PathBuf>,
}

struct Waiting {
    demand: Demand,
    claimant: Claimant,
    since: Instant,
}

#[derive(Default)]
struct State {
    next: u64,
    running: HashMap<u64, Running>,
    waiting: HashMap<u64, Waiting>,
    used: HashMap<String, Usage>,
}

type Probe = Box<dyn Fn() -> Host + Send + Sync>;
type Keep = Box<dyn Fn(&str, &Usage) + Send + Sync>;

pub struct Admission {
    state: Mutex<State>,
    changed: Notify,
    probe: Probe,
    keep: Keep,
}

/// What an operator can see of all this.
#[derive(Debug, Clone, PartialEq)]
pub struct Snapshot {
    pub host: Host,
    pub reserved_memory: u64,
    pub reserved_cores: f64,
    pub running: usize,
    pub waiting: usize,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

fn current(group: &Option<PathBuf>) -> u64 {
    let read = |g: &PathBuf| std::fs::read_to_string(g.join("memory.current")).ok();
    let value = group.as_ref().and_then(read);
    value.and_then(|v| v.trim().parse().ok()).unwrap_or(0)
}

impl State {
    /// A little more than the most of the last runs. What never ran is taken to
    /// need half of its limit, and two cores.
    fn estimate(&self, demand: &Demand, cores: f64) -> Estimate {
        let known = self.used.get(&demand.kind).filter(|u| !u.is_empty());
        // One that took all it could must not keep the next from being opened.
        let known = known.filter(|_| demand.set_aside == 0);
        let (memory, wanted) = known.map_or(
            (
                if demand.set_aside > 0 {
                    demand.set_aside
                } else {
                    demand.memory_limit / 2
                },
                2.0,
            ),
            |u| {
                u.iter().fold((0, 0.0f64), |(m, c), (memory, cores)| {
                    (m.max(memory + memory / 5 + 32 * MIB), c.max(*cores))
                })
            },
        );
        Estimate {
            memory: memory.min(demand.memory_limit),
            cores: if demand.background {
                0.0
            } else {
                wanted.clamp(0.1, cores)
            },
        }
    }

    /// Promised and not yet taken. What was taken is missing in `Host` already.
    fn outstanding(&self) -> u64 {
        let all = self.running.values();
        all.map(|r| r.estimate.memory.saturating_sub(current(&r.group)))
            .sum()
    }

    /// Why this cannot start now, or `None` when it can.
    fn obstacle(&self, need: Estimate, host: Host) -> Option<String> {
        let promised = self.outstanding();
        let free = host
            .memory_available
            .saturating_sub(KEEP_FREE)
            .min(host.sandbox_available)
            .saturating_sub(promised);
        if need.memory > free {
            return Some(format!(
                "it needs about {} MiB of memory and {} MiB can be given",
                need.memory / MIB,
                free / MIB
            ));
        }
        let mut others = self.running.values().filter(|r| !r.background).peekable();
        // One at a time always fits the cores, and somebody has to go on.
        others.peek()?;
        if host.memory_pressure > MEMORY_PRESSURE {
            return Some("the machine is short of memory".into());
        }
        let busy: f64 = others.map(|r| r.estimate.cores).sum();
        (busy + need.cores > host.cores + 1e-9).then(|| {
            format!(
                "it needs about {:.1} cores and {:.1} of {:.1} are taken",
                need.cores, busy, host.cores
            )
        })
    }

    /// Whose turn it is. Earlier in the order comes first; a smaller one behind
    /// may use what the first cannot, until the first is overdue.
    fn turn(&self, host: Host) -> Option<u64> {
        let mine = |owner: &str| self.running.values().filter(|r| r.owner == owner).count();
        let mut order: Vec<_> = self.waiting.iter().collect();
        order.sort_by(|(a, x), (b, y)| {
            let worth = |w: &Waiting| {
                let level = w.claimant.priority.min(2);
                w.since.elapsed() + PATIENCE * level
            };
            let (x_level, y_level) = (
                worth(x).as_secs() / PATIENCE.as_secs(),
                worth(y).as_secs() / PATIENCE.as_secs(),
            );
            y_level
                .cmp(&x_level)
                .then_with(|| mine(&x.claimant.owner).cmp(&mine(&y.claimant.owner)))
                .then_with(|| a.cmp(b))
        });
        for (id, waiting) in order {
            let need = self.estimate(&waiting.demand, host.cores);
            if self.obstacle(need, host).is_none() {
                return Some(*id);
            }
            // Only while something runs that will make room for it.
            if waiting.since.elapsed() > OVERDUE && !self.running.is_empty() {
                return None;
            }
        }
        None
    }
}

/// Room that was promised to one piece of work, until this is dropped.
pub struct Reservation {
    admission: Arc<Admission>,
    id: u64,
    kind: String,
    began: Instant,
}

impl Reservation {
    /// Where the kernel counts what the work uses.
    pub fn watch(&self, group: PathBuf) {
        if let Some(r) = lock(&self.admission.state).running.get_mut(&self.id) {
            r.group = Some(group);
        }
    }

    /// Remembers what the work used, for the next of its kind.
    pub fn observe(&self, memory: u64, processor_seconds: f64) {
        if memory == 0 {
            return;
        }
        let cores = processor_seconds / self.began.elapsed().as_secs_f64().max(0.01);
        let usage = {
            let mut state = lock(&self.admission.state);
            let usage = state.used.entry(self.kind.clone()).or_default();
            usage.push((memory, cores));
            let old = usage.len().saturating_sub(REMEMBERED);
            usage.drain(..old);
            usage.clone()
        };
        (self.admission.keep)(&self.kind, &usage);
    }
}

impl Drop for Reservation {
    fn drop(&mut self) {
        lock(&self.admission.state).running.remove(&self.id);
        self.admission.changed.notify_waiters();
    }
}

/// Takes a place in the queue away again, however the waiting ends.
struct Place<'a>(&'a Admission, u64);

impl Drop for Place<'_> {
    fn drop(&mut self) {
        lock(&self.0.state).waiting.remove(&self.1);
        self.0.changed.notify_waiters();
    }
}

impl Admission {
    pub fn new(probe: Probe, known: HashMap<String, Usage>, keep: Keep) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(State {
                used: known,
                ..State::default()
            }),
            changed: Notify::new(),
            probe,
            keep,
        })
    }

    /// Waits for room, at most `patience`. Nothing has started when it refuses.
    pub async fn enter(
        self: &Arc<Self>,
        demand: Demand,
        claimant: Claimant,
        cancel: &CancelToken,
        patience: Duration,
    ) -> Result<Reservation, Refused> {
        let until = tokio::time::Instant::now() + patience;
        let id = {
            let mut state = lock(&self.state);
            state.next += 1;
            let id = state.next;
            let since = Instant::now();
            state.waiting.insert(
                id,
                Waiting {
                    demand: demand.clone(),
                    claimant: claimant.clone(),
                    since,
                },
            );
            id
        };
        let _place = Place(self, id);
        loop {
            // Listening before looking: what changes in between is not missed.
            let changed = self.changed.notified();
            {
                let host = (self.probe)();
                let mut state = lock(&self.state);
                if state.turn(host) == Some(id) {
                    let estimate = state.estimate(&demand, host.cores);
                    state.waiting.remove(&id);
                    state.running.insert(
                        id,
                        Running {
                            estimate,
                            owner: claimant.owner,
                            background: demand.background,
                            group: None,
                        },
                    );
                    drop(state);
                    return Ok(Reservation {
                        admission: Arc::clone(self),
                        id,
                        kind: demand.kind,
                        began: Instant::now(),
                    });
                }
                if tokio::time::Instant::now() >= until {
                    let need = state.estimate(&demand, host.cores);
                    let why = state.obstacle(need, host);
                    return Err(Refused::Busy(
                        why.unwrap_or_else(|| "others were first".into()),
                    ));
                }
            }
            tokio::select! {
                () = cancel.cancelled() => return Err(Refused::Cancelled),
                () = changed => {}
                () = tokio::time::sleep(LOOK_AGAIN) => {}
            }
        }
    }

    /// Room for something that stays, now or not at all.
    pub fn enter_now(self: &Arc<Self>, demand: Demand) -> Result<Reservation, String> {
        let host = (self.probe)();
        let mut state = lock(&self.state);
        let estimate = state.estimate(&demand, host.cores);
        let need = Estimate {
            cores: 0.0,
            ..estimate
        };
        if let Some(why) = state.obstacle(need, host) {
            return Err(why);
        }
        state.next += 1;
        let id = state.next;
        state.running.insert(
            id,
            Running {
                estimate: need,
                owner: String::new(),
                background: demand.background,
                group: None,
            },
        );
        Ok(Reservation {
            admission: Arc::clone(self),
            id,
            kind: demand.kind,
            began: Instant::now(),
        })
    }

    /// Whether work waits for memory that something idle could give back.
    pub fn short_of_memory(&self) -> bool {
        let host = (self.probe)();
        let state = lock(&self.state);
        state.waiting.values().any(|w| {
            let need = Estimate {
                cores: 0.0,
                ..state.estimate(&w.demand, host.cores)
            };
            state.obstacle(need, host).is_some()
        })
    }

    pub fn snapshot(&self) -> Snapshot {
        let host = (self.probe)();
        let state = lock(&self.state);
        let running = state.running.values();
        Snapshot {
            host,
            reserved_memory: running.clone().map(|r| r.estimate.memory).sum(),
            reserved_cores: running.map(|r| r.estimate.cores).sum(),
            running: state.running.len(),
            waiting: state.waiting.len(),
        }
    }
}

/// Reads the machine. `sandboxes` is the group that holds all of them.
pub fn read_host(sandboxes: Option<&std::path::Path>, cores: f64) -> Host {
    let text = std::fs::read_to_string("/proc/meminfo").unwrap_or_default();
    let meminfo = |name: &str| {
        let line = text.lines().find_map(|l| l.strip_prefix(name));
        let kib = line.and_then(|l| l.trim_start_matches(':').split_whitespace().next());
        kib.and_then(|v| v.parse::<u64>().ok()).unwrap_or(0) * 1024
    };
    let number = |file: &str| -> Option<u64> {
        let text = std::fs::read_to_string(sandboxes?.join(file)).ok()?;
        text.trim().parse().ok()
    };
    let sandbox_available = match (number("memory.max"), number("memory.current")) {
        (Some(most), Some(now)) => most.saturating_sub(now),
        _ => u64::MAX, // no common limit
    };
    let pressure = std::fs::read_to_string("/proc/pressure/memory").unwrap_or_default();
    Host {
        memory_total: meminfo("MemTotal"),
        memory_available: meminfo("MemAvailable"),
        sandbox_available,
        memory_pressure: pressure
            .lines()
            .find_map(|l| {
                l.strip_prefix("some avg10=")?
                    .split(' ')
                    .next()?
                    .parse()
                    .ok()
            })
            .unwrap_or(0.0),
        // Whole ones: a core shared by one job too many costs a little time, where
        // memory would cost the work. The limit on them all holds the exact total.
        cores: cores.ceil(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    const GIB: u64 = 1 << 30;

    fn host(available: u64) -> Host {
        Host {
            memory_total: 8 * GIB,
            memory_available: available,
            sandbox_available: u64::MAX,
            memory_pressure: 0.0,
            cores: 4.0,
        }
    }

    fn gate(host: Host, known: &[(&str, u64, f64)]) -> Arc<Admission> {
        let known = known
            .iter()
            .map(|(k, m, c)| (k.to_string(), vec![(*m, *c)]));
        Admission::new(Box::new(move || host), known.collect(), Box::new(|_, _| ()))
    }

    fn demand(kind: &str) -> Demand {
        Demand {
            kind: kind.into(),
            memory_limit: 2 * GIB,
            background: false,
            set_aside: 0,
        }
    }

    async fn enter(
        gate: &Arc<Admission>,
        kind: &str,
        owner: &str,
        ms: u64,
    ) -> Result<Reservation, Refused> {
        let claimant = Claimant {
            priority: 0,
            owner: owner.into(),
        };
        let patience = Duration::from_millis(ms);
        gate.enter(demand(kind), claimant, &CancelToken::new(), patience)
            .await
    }

    /// The reason this exists: everybody asks at once and sees the same free memory.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn many_at_once_are_never_promised_more_than_there_is() {
        // 3.5 GiB can be given, each takes 1 GiB: three at a time.
        let gate = gate(host(4 * GIB), &[]);
        let (now, most, done) = (AtomicU64::new(0), AtomicU64::new(0), AtomicU64::new(0));
        let all = Arc::new((now, most, done));
        let tasks: Vec<_> = (0..60)
            .map(|n| {
                let (gate, all) = (gate.clone(), all.clone());
                tokio::spawn(async move {
                    // No cores in the way: what is unknown counts two of them.
                    let kind = "new";
                    let held = enter(&gate, kind, &format!("o{}", n % 3), 20_000).await;
                    let held = held.expect("everybody gets a turn");
                    let now = all.0.fetch_add(1, Ordering::SeqCst) + 1;
                    all.1.fetch_max(now, Ordering::SeqCst);
                    tokio::time::sleep(Duration::from_millis(3)).await;
                    all.0.fetch_sub(1, Ordering::SeqCst);
                    all.2.fetch_add(1, Ordering::SeqCst);
                    drop(held);
                })
            })
            .collect();
        for task in tasks {
            task.await.unwrap();
        }
        assert_eq!(all.2.load(Ordering::SeqCst), 60);
        assert_eq!(all.1.load(Ordering::SeqCst), 2, "four cores, two for each");
        let after = gate.snapshot();
        assert_eq!(
            (after.running, after.waiting, after.reserved_memory),
            (0, 0, 0)
        );
    }

    #[tokio::test]
    async fn memory_promised_but_not_taken_yet_is_not_free() {
        let gate = gate(
            host(4 * GIB),
            &[("big", 2 * GIB, 0.5), ("small", 64 * MIB, 0.5)],
        );
        let first = enter(&gate, "big", "a", 10).await.unwrap();
        // The machine still shows all of it as free.
        let second = enter(&gate, "big", "a", 10).await;
        assert!(matches!(second, Err(Refused::Busy(why)) if why.contains("memory")));
        let _small = enter(&gate, "small", "a", 10).await.expect("there is room");
        drop(first);
        enter(&gate, "big", "a", 10).await.expect("it came back");
    }

    #[tokio::test]
    async fn nothing_starts_on_a_machine_without_memory_also_when_it_is_alone() {
        let gate = gate(host(KEEP_FREE + 100 * MIB), &[]);
        assert!(enter(&gate, "new", "a", 10).await.is_err());
        assert_eq!(gate.snapshot().waiting, 0, "it left the queue");
    }

    #[tokio::test]
    async fn the_next_estimate_comes_from_what_was_used() {
        let gate = gate(host(4 * GIB), &[]);
        let first = enter(&gate, "tests", "a", 10).await.unwrap();
        assert_eq!(gate.snapshot().reserved_memory, GIB);
        first.observe(100 * MIB, 0.0);
        drop(first);
        let _second = enter(&gate, "tests", "a", 10).await.unwrap();
        assert_eq!(gate.snapshot().reserved_memory, 152 * MIB);
    }

    #[test]
    fn one_bad_terminal_does_not_make_the_next_one_expensive() {
        let mut state = State::default();
        state.used.insert("shell".into(), vec![(2 * GIB, 4.0)]);
        let shell = Demand {
            set_aside: 256 * MIB,
            background: true,
            ..demand("shell")
        };
        assert_eq!(state.estimate(&shell, 4.0).memory, 256 * MIB);
    }

    #[tokio::test]
    async fn a_cancelled_one_leaves_the_queue_at_once() {
        let gate = gate(host(4 * GIB), &[]);
        let _a = enter(&gate, "x", "a", 10).await.unwrap();
        let _b = enter(&gate, "x", "a", 10).await.unwrap();
        let cancel = CancelToken::new();
        let (signal, queue) = (cancel.clone(), gate.clone());
        let waits = tokio::spawn(async move {
            let owner = Claimant::default();
            let long = Duration::from_secs(60);
            queue.enter(demand("x"), owner, &signal, long).await.err()
        });
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(gate.snapshot().waiting, 1);
        cancel.cancel();
        assert_eq!(waits.await.unwrap(), Some(Refused::Cancelled));
        assert_eq!(gate.snapshot().waiting, 0);
    }

    fn queue(entries: &[(u64, u32, &str, u64, &str)]) -> State {
        let mut state = State::default();
        state.used.insert("light".into(), vec![(MIB, 0.5)]);
        for (id, priority, owner, waited, kind) in entries {
            let since = Instant::now() - Duration::from_secs(*waited);
            let claimant = Claimant {
                priority: *priority,
                owner: owner.to_string(),
            };
            let demand = demand(kind);
            state.waiting.insert(
                *id,
                Waiting {
                    demand,
                    claimant,
                    since,
                },
            );
        }
        state
    }

    fn run(state: &mut State, id: u64, owner: &str, cores: f64) {
        let estimate = Estimate { memory: 0, cores };
        state.running.insert(
            id,
            Running {
                estimate,
                owner: owner.into(),
                background: false,
                group: None,
            },
        );
    }

    #[test]
    fn order_is_priority_then_who_has_less_then_who_came_first() {
        let roomy = host(8 * GIB);
        let turn = |s: &State| s.turn(roomy);
        assert_eq!(
            turn(&queue(&[(1, 0, "a", 0, "light"), (2, 0, "a", 0, "light")])),
            Some(1)
        );
        assert_eq!(
            turn(&queue(&[(1, 0, "a", 0, "light"), (2, 1, "a", 0, "light")])),
            Some(2)
        );
        let mut fair = queue(&[(1, 0, "a", 0, "light"), (2, 0, "b", 0, "light")]);
        run(&mut fair, 9, "a", 0.5);
        assert_eq!(turn(&fair), Some(2), "b has nothing running");
        // Waiting makes up for priority, so nobody waits for ever.
        let old = queue(&[(1, 0, "a", 65, "light"), (2, 1, "a", 0, "light")]);
        assert_eq!(turn(&old), Some(1));
    }

    #[test]
    fn a_small_one_passes_a_large_one_until_that_is_overdue() {
        let roomy = host(8 * GIB);
        let waits = |seconds| {
            let mut state = queue(&[(1, 0, "a", seconds, "unknown"), (2, 0, "a", 0, "light")]);
            run(&mut state, 9, "a", 3.0);
            state.turn(roomy)
        };
        assert_eq!(waits(1), Some(2));
        assert_eq!(
            waits(61),
            None,
            "what runs now makes room for the large one"
        );
    }
}
