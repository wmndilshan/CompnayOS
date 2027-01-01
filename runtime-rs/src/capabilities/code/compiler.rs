//! The TypeScript compiler as a supervised child, one per worktree.
//!
//! Tree-sitter plus name binding (`semantic.rs`) cannot follow inferred types,
//! which most member uses in TypeScript and JavaScript need. The compiler can,
//! at the price of seconds to start and hundreds of megabytes. So it starts with
//! the first question that needs it, few run at once, and an idle one ends.
//!
//! It runs `ts_server.js` in the same sandbox as any other program: no network,
//! the worktree readable only, memory bounded. Without that sandbox it does not
//! start. Every failure here means "answer without it, and say so".

use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::admission::{Admission, Demand};
use crate::sandbox::{PreparedSandbox, SandboxBackend, SandboxProfile};

const SERVER: &str = include_str!("ts_server.js");
/// Above this many source files only those a question touches are loaded.
const MAX_ROOTS: usize = 4_000;
const IDLE: Duration = Duration::from_secs(300);
/// One used this recently is not stopped to make room for another worktree.
const BUSY: Duration = Duration::from_secs(30);
/// The same for a question that nothing else can answer. Long enough for a
/// question to reach the compiler it was sent to.
const JUST_USED: Duration = Duration::from_millis(500);
/// No answer after this long: it is stuck, so it is killed.
const STUCK: Duration = Duration::from_secs(120);

/// Why there is no compiler answer.
pub type Unavailable = String;

pub struct Compilers {
    node: PathBuf,
    library: PathBuf,
    toolchain: Vec<PathBuf>,
    scratch: PathBuf,
    limit: usize,
    sandbox: Arc<dyn SandboxBackend>,
    /// Repositories whose `node_modules` their own worktrees may read.
    repositories: Vec<PathBuf>,
    admission: Option<Arc<Admission>>,
    running: Mutex<Vec<Arc<Compiler>>>,
}

struct Compiler {
    key: String,
    questions: Sender<Question>,
    state: Mutex<State>,
    /// Since when it works on its current question.
    working: Arc<Mutex<Option<Instant>>>,
    sandbox: Arc<PreparedSandbox>,
}

struct State {
    used: Instant,
    /// The listing it knows. Sent again only when it changed.
    files: Option<Arc<Vec<String>>>,
}

struct Question {
    line: String,
    reply: Sender<Result<Value, Unavailable>>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

impl Drop for Compiler {
    fn drop(&mut self) {
        self.sandbox.kill_all();
    }
}

impl Compilers {
    /// `library` is the `lib` folder of a TypeScript installation that the
    /// operator chose, never one found in a repository.
    pub fn new(
        node: PathBuf,
        library: &Path,
        toolchain: Vec<PathBuf>,
        scratch: PathBuf,
        limit: usize,
        sandbox: Arc<dyn SandboxBackend>,
        repositories: Vec<PathBuf>,
    ) -> Result<Self, Unavailable> {
        let library = library
            .canonicalize()
            .ok()
            .filter(|l| l.join("typescript.js").is_file())
            .ok_or("EXECUTION_RUNTIME_TYPESCRIPT is not the lib folder of a TypeScript package")?;
        // What a killed worker left behind.
        let _ = std::fs::remove_dir_all(&scratch);
        std::fs::create_dir_all(&scratch).map_err(|e| format!("scratch folder: {e}"))?;
        let scratch = scratch.canonicalize().map_err(|e| e.to_string())?;
        Ok(Self {
            node,
            library,
            toolchain,
            scratch,
            limit,
            sandbox,
            repositories,
            admission: None,
            running: Mutex::new(Vec::new()),
        })
    }

    /// Starts a compiler only when the machine has room for one.
    pub fn with_admission(mut self, admission: Arc<Admission>) -> Self {
        self.admission = Some(admission);
        self
    }

    /// Asks the compiler of one worktree. Gives up at `until` or when `stop`
    /// says so; the compiler then finishes for the next question.
    pub fn ask(
        &self,
        root: &Path,
        files: &Arc<Vec<String>>,
        mut question: Value,
        until: Instant,
        stop: &(dyn Fn() -> bool + Sync),
    ) -> Result<Value, Unavailable> {
        // The index can answer the others, so they do not queue.
        let must = matches!(
            question["op"].as_str(),
            Some("rename" | "hover" | "diagnostics")
        );
        let compiler = loop {
            match self.of(root, must)? {
                Some(compiler) => break compiler,
                None if must && Instant::now() < until && !stop() => {
                    std::thread::sleep(Duration::from_millis(50));
                }
                None => return Err("all compilers are busy with other worktrees".into()),
            }
        };
        let (reply, answer) = channel();
        {
            // Held while sending, so that listings arrive in order.
            let mut state = lock(&compiler.state);
            if state.files.as_ref().is_none_or(|known| known != files) {
                question["files"] = json!(**files);
                state.files = Some(files.clone());
            }
            state.used = Instant::now();
            let line = question.to_string();
            if compiler.questions.send(Question { line, reply }).is_err() {
                drop(state);
                self.forget(&compiler);
                return Err("the compiler stopped".into());
            }
        }
        loop {
            match answer.recv_timeout(Duration::from_millis(20)) {
                Ok(answer) => {
                    lock(&compiler.state).used = Instant::now();
                    return answer;
                }
                Err(RecvTimeoutError::Disconnected) => {
                    self.forget(&compiler);
                    return Err("the compiler stopped, most likely out of memory".into());
                }
                Err(RecvTimeoutError::Timeout) if stop() => return Err("stopped".into()),
                Err(RecvTimeoutError::Timeout) => {
                    if lock(&compiler.working).is_some_and(|since| since.elapsed() > STUCK) {
                        self.forget(&compiler);
                        return Err("the compiler hung and was stopped".into());
                    }
                    if Instant::now() >= until {
                        return Err("the compiler is still loading this repository".into());
                    }
                }
            }
        }
    }

    fn forget(&self, compiler: &Arc<Compiler>) {
        lock(&self.running).retain(|c| !Arc::ptr_eq(c, compiler));
        compiler.sandbox.kill_all();
    }

    /// `None` when all are taken. `must` also takes one that only just finished.
    fn of(&self, root: &Path, must: bool) -> Result<Option<Arc<Compiler>>, Unavailable> {
        let key = root.to_string_lossy();
        let mut running = lock(&self.running);
        // An idle one ends by itself; its channel then has no reader.
        running.retain(|c| lock(&c.state).used.elapsed() < IDLE);
        if let Some(known) = running.iter().find(|c| c.key == key) {
            return Ok(Some(known.clone()));
        }
        if running.len() >= self.limit {
            let oldest = running
                .iter()
                .enumerate()
                .filter(|(_, c)| !must || lock(&c.working).is_none())
                .map(|(at, c)| (lock(&c.state).used, at))
                .min();
            match oldest {
                Some((used, at)) if used.elapsed() > if must { JUST_USED } else { BUSY } => {
                    drop(running.remove(at))
                }
                _ => return Ok(None),
            }
        }
        let started = Arc::new(self.start(root, &key)?);
        running.push(started.clone());
        Ok(Some(started))
    }

    fn start(&self, root: &Path, key: &str) -> Result<Compiler, Unavailable> {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let number = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let home = self.scratch.join(number.to_string());
        std::fs::create_dir_all(&home).map_err(|e| e.to_string())?;
        let dependencies = dependencies_of(root, &self.repositories, "node_modules");
        let mut readable = vec![root.to_path_buf(), self.library.clone()];
        readable.extend(dependencies.clone());
        let policy = SandboxProfile::LanguageServer.to_policy_with_extra_roots(
            home.clone(),
            &self.toolchain,
            Vec::new(),
            readable,
        );
        let room = match &self.admission {
            Some(admission) => Some(
                admission
                    .enter_now(Demand {
                        kind: format!("typescript {}", repository_of(root).display()),
                        memory_limit: policy.memory_max_bytes.unwrap_or(0),
                        background: true,
                        set_aside: 0,
                    })
                    .map_err(|why| format!("no room for a compiler: {why}"))?,
            ),
            None => None,
        };
        let id = format!("companyos-exec-compiler-{}-{number}", std::process::id());
        let sandbox = self
            .sandbox
            .prepare(&policy, &id)
            .map_err(|e| format!("no sandbox for the compiler: {e}"))?;
        sandbox
            .assert_limits_still_in_force()
            .map_err(|e| format!("no sandbox for the compiler: {e}"))?;

        let mut command = tokio::process::Command::new(&self.node);
        command
            .args(["--max-old-space-size=1100", "-e", SERVER, "--"])
            .arg(&self.library)
            .arg(root)
            .arg(MAX_ROOTS.to_string())
            .arg(dependencies.unwrap_or_default())
            .current_dir(&home)
            .env_clear()
            .env("HOME", &home)
            .env("TMPDIR", &home)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        sandbox.install(&mut command);

        let sandbox = Arc::new(sandbox);
        let (questions, inbox) = channel();
        let held = sandbox.clone();
        let working = Arc::new(Mutex::new(None));
        let status = working.clone();
        let admission = self.admission.clone();
        if let (Some(room), Some(group)) = (&room, sandbox.accounts()) {
            room.watch(group);
        }
        std::thread::Builder::new()
            .name("typescript".into())
            .spawn(move || {
                let wanted = || admission.as_ref().is_some_and(|a| a.short_of_memory());
                serve(command, &inbox, &status, &wanted);
                if let Some(room) = room {
                    let (peak, seconds) = held.used();
                    room.observe(peak, seconds);
                }
                held.kill_all();
                let _ = std::fs::remove_dir_all(home);
            })
            .map_err(|e| e.to_string())?;
        Ok(Compiler {
            key: key.to_string(),
            questions,
            state: Mutex::new(State {
                used: Instant::now(),
                files: None,
            }),
            working,
            sandbox,
        })
    }
}

/// The repository that `root` is a worktree of, and what git keeps there about it.
///
/// An agent's programs can rewrite the worktree's `.git` file, so it only counts
/// when that repository, which they cannot write, names this worktree too.
pub(crate) fn worktree_of(root: &Path, repositories: &[PathBuf]) -> Option<(PathBuf, PathBuf)> {
    let link = root.join(".git");
    if !std::fs::symlink_metadata(&link).ok()?.is_file() {
        return None;
    }
    let text = std::fs::read_to_string(&link).ok()?;
    let admin = Path::new(text.strip_prefix("gitdir:")?.trim())
        .canonicalize()
        .ok()?;
    let repository = admin.ancestors().nth(3)?.to_path_buf();
    let back = std::fs::read_to_string(admin.join("gitdir")).ok()?;
    let ours = admin.parent() == Some(&repository.join(".git/worktrees"))
        && repositories.contains(&repository)
        && Path::new(back.trim()).canonicalize().ok()? == link.canonicalize().ok()?;
    ours.then_some((repository, admin))
}

/// The installed dependencies of the repository that `root` is a worktree of.
/// shortcut: the top `node_modules` only, add those of packages when npm or yarn
/// workspaces that do not hoist need it.
pub(crate) fn dependencies_of(
    root: &Path,
    repositories: &[PathBuf],
    folder: &str,
) -> Option<PathBuf> {
    let modules = worktree_of(root, repositories)?.0.join(folder);
    let there = std::fs::symlink_metadata(&modules).ok()?.is_dir();
    there.then_some(modules)
}

/// The repository a worktree belongs to, or the folder itself. Only a name.
pub(crate) fn repository_of(place: &Path) -> PathBuf {
    let link = std::fs::read_to_string(place.join(".git")).unwrap_or_default();
    link.strip_prefix("gitdir:")
        .and_then(|l| Path::new(l.trim()).ancestors().nth(3))
        .unwrap_or(place)
        .to_path_buf()
}

/// Runs the child on its own thread for as long as it lives: the kernel kills it
/// when the thread that started it ends (`PR_SET_PDEATHSIG`).
fn serve(
    mut command: tokio::process::Command,
    inbox: &Receiver<Question>,
    working: &Mutex<Option<Instant>>,
    wanted: &dyn Fn() -> bool,
) {
    let Ok(mut child) = command.as_std_mut().spawn() else {
        return;
    };
    let mut to = child.stdin.take().expect("stdin was piped");
    let mut from = BufReader::new(child.stdout.take().expect("stdout was piped"));
    let mut idle = Instant::now();
    loop {
        let Question { line, reply } = match inbox.recv_timeout(Duration::from_secs(1)) {
            Ok(question) => question,
            Err(RecvTimeoutError::Disconnected) => break,
            // It can be started again; what waits for its memory cannot go on without.
            Err(RecvTimeoutError::Timeout) => {
                if idle.elapsed() > IDLE || (idle.elapsed() > JUST_USED && wanted()) {
                    break;
                }
                continue;
            }
        };
        let mut answer = String::new();
        *lock(working) = Some(Instant::now());
        let sent = to.write_all(line.as_bytes()).and_then(|()| {
            to.write_all(b"\n")?;
            to.flush()?;
            from.read_line(&mut answer)
        });
        *lock(working) = None;
        if !matches!(sent, Ok(1..)) {
            break; // Dropping `reply` tells whoever waits.
        }
        let answer = match serde_json::from_str::<Value>(&answer) {
            Ok(mut a) if a.get("ok").is_some() => Ok(a["ok"].take()),
            Ok(a) => Err(a["error"].as_str().unwrap_or("no answer").to_string()),
            Err(e) => Err(format!("unreadable answer: {e}")),
        };
        let _ = reply.send(answer);
        idle = Instant::now();
    }
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_repository_that_names_the_worktree_lends_its_dependencies() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let make = |repository: &str, tree: &str| {
            let admin = base.join(repository).join(".git/worktrees").join(tree);
            std::fs::create_dir_all(&admin).unwrap();
            std::fs::create_dir_all(base.join(repository).join("node_modules")).unwrap();
            std::fs::create_dir_all(base.join(tree)).unwrap();
            let link = base.join(tree).join(".git");
            std::fs::write(admin.join("gitdir"), format!("{}\n", link.display())).unwrap();
            std::fs::write(&link, format!("gitdir: {}\n", admin.display())).unwrap();
        };
        make("mine", "a");
        make("other", "b");
        let all = [base.join("mine"), base.join("other")];
        let a = base.join("a");
        assert_eq!(
            dependencies_of(&a, &all, "node_modules"),
            Some(all[0].join("node_modules"))
        );
        assert_eq!(
            dependencies_of(&a, &all[1..], "node_modules"),
            None,
            "not registered"
        );
        // An agent points its worktree at someone else's repository.
        std::fs::copy(base.join("b/.git"), a.join(".git")).unwrap();
        assert_eq!(dependencies_of(&a, &all, "node_modules"), None);
        // Dependencies that are a link lead anywhere.
        std::fs::remove_dir(all[1].join("node_modules")).unwrap();
        std::os::unix::fs::symlink("/", all[1].join("node_modules")).unwrap();
        assert_eq!(dependencies_of(&base.join("b"), &all, "node_modules"), None);
    }
}
