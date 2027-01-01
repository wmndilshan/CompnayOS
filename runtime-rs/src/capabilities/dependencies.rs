//! `environment.prepare` — installs what a project's lock file names, and lends it
//! to the sandboxes of that project.
//!
//! 1. **Fetch.** The package manager runs in a sandbox that can reach the
//!    registries the operator allowed (`EXECUTION_RUNTIME_REGISTRIES`) through
//!    [`crate::sandbox::gate`], and nothing else. It sees a copy of the lock file and
//!    manifest and not the project's code, and runs no code of a package: no install
//!    scripts, and only ready-built Python packages.
//! 2. **Install scripts**, only when asked for: with no network at all.
//!
//! What comes out is kept per repository under a name made of the lock file, the
//! manifest and the tools. Two worktrees with the same lock file share it, one that
//! changes its lock file gets its own, and no repository sees that of another. It is
//! lent read-only, so nobody can change it for the others.
//!
//! shortcut: the project at the top of the worktree only, with one lock file of each
//! kind; add a path when repositories with several projects need it.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use sha2::{Digest, Sha256};

use super::code::compiler::worktree_of;
use super::process_exec::{roots, sandbox_id, Mounts, OwnFolder};
use super::types::{
    Capability, CapabilityContext, CapabilityDescriptor, CapabilityError, CapabilityResult,
    IdempotencyClass,
};
use crate::errors::ErrorCode;
use crate::process::policy::{ProcessPolicy, ProcessSpec};
use crate::process::supervisor::{ProcessSupervisor, Termination};
use crate::sandbox::{gate, LinuxSandboxBackend, SandboxBackend, SandboxProfile};

/// Environments of one repository that stay whether used or not.
const KEPT: usize = 4;
/// Longer than anything that could still be using one.
const UNUSED: Duration = Duration::from_secs(3 * 24 * 3600);
const MAX_MANIFEST: u64 = 32 << 20;

struct Ecosystem {
    id: &'static str,
    /// The setting that allows it.
    registry: &'static str,
    hosts: &'static [&'static str],
    program: &'static str,
    manifest: &'static str,
    lock: &'static str,
    /// Copied when there.
    also: &'static [&'static str],
    /// Runs in an empty folder that holds the copies. `$OWN` is thrown away after.
    fetch: &'static str,
    scripts: Option<&'static str>,
    /// Makes the lock file say what the manifest asks for.
    relock: Option<&'static str>,
}

const NPM: &[&str] = &["registry.npmjs.org"];

/// In the order they are looked for: a project with a pnpm lock file is no npm one.
const ECOSYSTEMS: &[Ecosystem] = &[
    Ecosystem {
        id: "pnpm",
        registry: "npm",
        hosts: NPM,
        program: "pnpm",
        manifest: "package.json",
        lock: "pnpm-lock.yaml",
        also: &["pnpm-workspace.yaml"],
        fetch: "pnpm install --frozen-lockfile --ignore-scripts --store-dir \"$OWN/store\" --package-import-method=copy --reporter=append-only",
        scripts: Some("pnpm rebuild"),
        relock: Some("pnpm install --lockfile-only --ignore-scripts --store-dir \"$OWN/store\" --reporter=append-only"),
    },
    Ecosystem {
        id: "npm",
        registry: "npm",
        hosts: NPM,
        program: "npm",
        manifest: "package.json",
        lock: "package-lock.json",
        also: &[],
        fetch: "npm ci --ignore-scripts --no-audit --no-fund --cache \"$OWN/cache\"",
        scripts: Some("npm rebuild --cache \"$OWN/cache\""),
        relock: Some("npm install --package-lock-only --ignore-scripts --no-audit --no-fund --cache \"$OWN/cache\""),
    },
    Ecosystem {
        id: "python",
        registry: "pypi",
        hosts: &["pypi.org", "files.pythonhosted.org"],
        program: "python3",
        manifest: "requirements.txt",
        lock: "requirements.txt",
        also: &["constraints.txt"],
        fetch: "python3 -m venv --without-pip \"$OWN/venv\" && \"$OWN/venv/bin/python\" -m ensurepip && \"$OWN/venv/bin/python\" -m pip --disable-pip-version-check install --no-cache-dir --no-compile --only-binary=:all: --index-url https://pypi.org/simple --target site-packages -r requirements.txt",
        scripts: None,
        relock: None,
    },
    Ecosystem {
        id: "cargo",
        registry: "crates",
        hosts: &["index.crates.io", "static.crates.io"],
        program: "cargo",
        manifest: "Cargo.toml",
        lock: "Cargo.lock",
        also: &[],
        // Reads the members of a workspace, so it needs the project itself.
        fetch: "cargo vendor --locked --versioned-dirs --manifest-path \"$PROJECT/Cargo.toml\" vendor > config.toml",
        scripts: None,
        relock: None,
    },
    Ecosystem {
        id: "go",
        registry: "go",
        hosts: &["proxy.golang.org", "sum.golang.org"],
        program: "go",
        manifest: "go.mod",
        lock: "go.sum",
        also: &[],
        fetch: "GOMODCACHE=\"$PWD/mod\" GOFLAGS=-modcacherw GOPROXY=https://proxy.golang.org GOSUMDB=sum.golang.org GOTOOLCHAIN=local go mod download",
        scripts: None,
        relock: None,
    },
];

/// Of a project's `.npmrc` only what decides where packages end up. It can also
/// name programs to run and hold passwords.
const NPMRC: &[&str] = &[
    "legacy-peer-deps",
    "strict-peer-dependencies",
    "auto-install-peers",
    "hoist",
    "shamefully-hoist",
    "hoist-pattern[]",
    "public-hoist-pattern[]",
    "node-linker",
];

/// Where environments are, and which registries the operator allowed.
#[derive(Debug, Clone, Default)]
pub struct Environments {
    folder: Option<PathBuf>,
    registries: Vec<String>,
}

fn hash(parts: &[&[u8]]) -> String {
    let mut sum = Sha256::new();
    for part in parts {
        sum.update((part.len() as u64).to_le_bytes());
        sum.update(part);
    }
    let hex: String = sum.finalize().iter().map(|b| format!("{b:02x}")).collect();
    hex[..32].to_string()
}

/// A file of the worktree itself, and not what a link in it leads to.
fn own_file(worktree: &Path, name: &str) -> Option<Vec<u8>> {
    let path = worktree.join(name);
    let meta = std::fs::symlink_metadata(&path).ok()?;
    let inside = path.canonicalize().ok()?.starts_with(worktree);
    (meta.is_file() && inside && meta.len() <= MAX_MANIFEST)
        .then(|| std::fs::read(&path).ok())
        .flatten()
}

impl Ecosystem {
    /// What decides the result: name and content. `None` without a lock file.
    fn inputs(&self, worktree: &Path) -> Option<BTreeMap<String, Vec<u8>>> {
        let lock = own_file(worktree, self.lock)?;
        let mut files = BTreeMap::new();
        if self.program == "npm" || self.program == "pnpm" {
            // The manifests of a workspace's own packages.
            let text = String::from_utf8_lossy(&lock);
            let mut members: Vec<String> = Vec::new();
            if self.id == "npm" {
                let parsed: serde_json::Value = serde_json::from_str(&text).unwrap_or_default();
                let packages = parsed["packages"].as_object();
                members.extend(packages.into_iter().flat_map(|p| p.keys().cloned()));
            } else {
                // `importers:` names them, one level in.
                let after = text.split("\nimporters:").nth(1).unwrap_or("");
                let lines = after.lines().skip(1);
                let own = lines.take_while(|l| l.is_empty() || l.starts_with(' '));
                let names = own.filter(|l| l.starts_with("  ") && !l.starts_with("   "));
                members.extend(names.map(|l| l.trim().trim_end_matches(':').replace('\'', "")));
            }
            for member in members {
                let plain = !member.is_empty()
                    && member != "."
                    && !member.contains("node_modules")
                    && !member.split('/').any(|part| part == "..");
                let name = format!("{member}/package.json");
                if let Some(content) = plain.then(|| own_file(worktree, &name)).flatten() {
                    files.insert(name, content);
                }
            }
            if let Some(settings) = own_file(worktree, ".npmrc") {
                let text = String::from_utf8_lossy(&settings).into_owned();
                let known = |l: &&str| {
                    let name = l.split('=').next().unwrap_or("").trim();
                    NPMRC.contains(&name) && !l.contains('$')
                };
                let kept: String = (text.lines().filter(known))
                    .map(|l| format!("{l}\n"))
                    .collect();
                files.insert(".npmrc".into(), kept.into_bytes());
            }
        }
        files.insert(self.lock.to_string(), lock);
        files.insert(
            self.manifest.to_string(),
            own_file(worktree, self.manifest)?,
        );
        for name in self.also {
            if let Some(content) = own_file(worktree, name) {
                files.insert((*name).to_string(), content);
            }
        }
        Some(files)
    }
}

impl Environments {
    /// Beside the worker's own store.
    pub fn configured() -> Result<Self, String> {
        let store = std::env::var("EXECUTION_RUNTIME_STORE")
            .unwrap_or_else(|_| crate::DEFAULT_STORE_PATH.to_string());
        let folder = Path::new(&store).with_file_name("environments");
        Self::at(
            &folder,
            &std::env::var("EXECUTION_RUNTIME_REGISTRIES").unwrap_or_default(),
        )
    }

    pub fn at(folder: &Path, registries: &str) -> Result<Self, String> {
        let registries: Vec<String> = (registries.split(',').map(str::trim))
            .filter(|name| !name.is_empty())
            .map(String::from)
            .collect();
        for name in &registries {
            if !ECOSYSTEMS.iter().any(|e| e.registry == name) {
                return Err(format!(
                    "EXECUTION_RUNTIME_REGISTRIES: there is no {name:?}, only npm, pypi, crates and go"
                ));
            }
        }
        if registries.is_empty() && !folder.exists() {
            return Ok(Self::default());
        }
        std::fs::create_dir_all(folder).map_err(|e| format!("{}: {e}", folder.display()))?;
        let folder = folder
            .canonicalize()
            .map_err(|e| format!("{}: {e}", folder.display()))?;
        Ok(Self {
            folder: Some(folder),
            registries,
        })
    }

    fn place(
        &self,
        repository: &Path,
        e: &Ecosystem,
        files: &BTreeMap<String, Vec<u8>>,
        program: &Path,
    ) -> Option<PathBuf> {
        // Another version of the tool can install something else.
        let tool = program.canonicalize().unwrap_or_default();
        let changed = std::fs::metadata(&tool).and_then(|m| m.modified()).ok();
        let tool = format!("{} {changed:?}", tool.display());
        let mut parts: Vec<&[u8]> = vec![e.id.as_bytes(), tool.as_bytes(), e.fetch.as_bytes()];
        for (name, content) in files {
            parts.extend([name.as_bytes(), content.as_slice()]);
        }
        let owner = hash(&[repository.as_os_str().as_encoded_bytes()]);
        let folder = self.folder.as_ref()?;
        Some(
            folder
                .join(owner)
                .join(format!("{}-{}", e.id, hash(&parts))),
        )
    }

    /// Lends a worktree what was prepared for exactly its lock files: what the
    /// sandbox shows, and what the program has to be told. `own` is its HOME.
    pub fn lend(
        &self,
        worktree: &Path,
        policy: &ProcessPolicy,
        workspaces: &crate::workspace::WorkspaceRegistry,
        own: &Path,
        environment: &mut BTreeMap<String, String>,
    ) -> Mounts {
        let mut mounts = Mounts::new();
        if self.folder.is_none() {
            return mounts;
        }
        let Some((repository, _)) = worktree_of(worktree, &roots(workspaces)) else {
            return mounts;
        };
        for e in ECOSYSTEMS {
            let ready = e.inputs(worktree).and_then(|files| {
                let place = self.place(&repository, e, &files, &policy.path_of(e.program)?)?;
                place.join("made.json").is_file().then_some(place)
            });
            let Some(place) = ready else { continue };
            // So that it counts as used.
            if let Ok(made) = std::fs::File::options()
                .append(true)
                .open(place.join("made.json"))
            {
                let _ = made.set_modified(SystemTime::now());
            }
            let as_it_is = |path: PathBuf| (path.clone(), path);
            let text = |path: &Path| path.to_string_lossy().into_owned();
            match e.id {
                "npm" | "pnpm" => {
                    let target = worktree.join("node_modules");
                    let _ = std::fs::create_dir(&target);
                    let empty = std::fs::read_dir(&target).is_ok_and(|mut d| d.next().is_none());
                    let real = std::fs::symlink_metadata(&target).is_ok_and(|m| m.is_dir());
                    let source = place.join("node_modules");
                    if real && empty && source.is_dir() && mounts.iter().all(|(_, t)| *t != target)
                    {
                        mounts.push((source, target));
                    }
                }
                "python" => {
                    let packages = place.join("site-packages");
                    environment.insert("PYTHONPATH".into(), text(&packages));
                    mounts.push(as_it_is(packages));
                }
                "cargo" => {
                    let settings = std::fs::read_to_string(place.join("config.toml"));
                    let vendor = place.join("vendor");
                    let here = format!("directory = {:?}", text(&vendor));
                    let settings = settings
                        .unwrap_or_default()
                        .replace("directory = \"vendor\"", &here);
                    let home = own.join(".cargo");
                    let _ = std::fs::create_dir_all(&home);
                    let _ = std::fs::write(home.join("config.toml"), settings);
                    mounts.push(as_it_is(vendor));
                }
                _ => {
                    let cache = place.join("mod");
                    environment.insert("GOMODCACHE".into(), text(&cache));
                    environment.insert("GOPROXY".into(), "off".into());
                    environment.insert("GOFLAGS".into(), "-mod=readonly".into());
                    mounts.push(as_it_is(cache));
                }
            }
        }
        mounts
    }
}

/// Deletes what a dead worker left half made, and the oldest of what nobody used.
fn tidy(repository: &Path) {
    let mut ready = Vec::new();
    for entry in std::fs::read_dir(repository)
        .into_iter()
        .flatten()
        .flatten()
    {
        let path = entry.path();
        let used = std::fs::metadata(path.join("made.json")).and_then(|m| m.modified());
        match used {
            Ok(used) => ready.push((used, path)),
            Err(_) => {
                // Only one is made at a time, and that one is not there yet.
                let _ = std::fs::remove_dir_all(&path);
            }
        }
    }
    ready.sort();
    let old = ready.len().saturating_sub(KEPT);
    for (used, path) in &ready[..old] {
        if used.elapsed().is_ok_and(|unused| unused > UNUSED) {
            let _ = std::fs::remove_dir_all(path);
        }
    }
}

/// Names and versions, as they ended up on the disk.
fn packages(place: &Path, e: &Ecosystem) -> Vec<String> {
    let names = |folder: PathBuf| -> Vec<String> {
        (std::fs::read_dir(folder).into_iter().flatten().flatten())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect()
    };
    let mut found = match e.id {
        "python" => (names(place.join("site-packages")).iter())
            .filter_map(|n| Some(n.strip_suffix(".dist-info")?.replacen('-', " ", 1)))
            .collect(),
        "cargo" => names(place.join("vendor")),
        "pnpm" => names(place.join("node_modules/.pnpm")),
        "npm" => {
            let text = std::fs::read(place.join("node_modules/.package-lock.json"));
            let lock: serde_json::Value =
                serde_json::from_slice(&text.unwrap_or_default()).unwrap_or_default();
            let all = lock["packages"].as_object().cloned().unwrap_or_default();
            all.iter()
                .map(|(path, p)| {
                    let name = path.rsplit("node_modules/").next().unwrap_or(path);
                    format!("{name} {}", p["version"].as_str().unwrap_or("-"))
                })
                .collect()
        }
        _ => {
            let sums = std::fs::read_to_string(place.join("go.sum")).unwrap_or_default();
            let modules = sums.lines().filter(|l| !l.contains("/go.mod "));
            modules
                .map(|l| l.split(' ').take(2).collect::<Vec<_>>().join(" "))
                .collect()
        }
    };
    found.retain(|n: &String| !n.starts_with('.') && n != "lock.yaml" && n != "node_modules");
    found.sort();
    found
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    #[serde(default)]
    working_directory: Option<String>,
    /// Without one this only says what the project needs and what is there.
    #[serde(default)]
    ecosystem: Option<String>,
    /// Lets packages run their install scripts, without a network.
    #[serde(default)]
    install_scripts: bool,
    /// First brings the lock file in the worktree up to date with the manifest.
    #[serde(default)]
    update_lock_file: bool,
}

pub struct EnvironmentPrepare {
    policy: Arc<ProcessPolicy>,
    environments: Environments,
    sandbox: Arc<dyn SandboxBackend>,
    toolchain: Vec<PathBuf>,
    /// One at a time: they share the disk and the line.
    turn: tokio::sync::Mutex<()>,
}

fn broken(what: &str, e: impl std::fmt::Display) -> CapabilityError {
    CapabilityError::new(ErrorCode::Internal, format!("{what}: {e}"))
}

fn copy(files: &BTreeMap<String, Vec<u8>>, folder: &Path) -> Result<(), CapabilityError> {
    for (name, content) in files {
        let file = folder.join(name);
        std::fs::create_dir_all(file.parent().unwrap_or(folder))
            .and_then(|()| std::fs::write(&file, content))
            .map_err(|e| broken("copying the lock file", e))?;
    }
    Ok(())
}

fn tempfile_in(folder: Option<&Path>) -> Result<Unfinished, CapabilityError> {
    let folder = folder.ok_or_else(|| broken("environments", "there is no folder for them"))?;
    let now = SystemTime::UNIX_EPOCH
        .elapsed()
        .unwrap_or_default()
        .as_nanos();
    let path = folder.join(format!("lock-{}-{now:x}", std::process::id()));
    std::fs::create_dir(&path).map_err(|e| broken("environment folder", e))?;
    Ok(Unfinished(path))
}

/// A folder that is gone again unless it was kept.
struct Unfinished(PathBuf);

impl Drop for Unfinished {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

impl EnvironmentPrepare {
    pub fn new(policy: Arc<ProcessPolicy>, environments: Environments) -> Self {
        let toolchain = crate::sandbox::filesystem::toolchain_prefixes(&policy.executable_paths());
        Self {
            policy,
            environments,
            sandbox: LinuxSandboxBackend::shared(),
            toolchain,
            turn: tokio::sync::Mutex::new(()),
        }
    }

    fn overview(&self, repository: &Path, worktree: &Path) -> serde_json::Value {
        let projects: Vec<_> = ECOSYSTEMS
            .iter()
            .filter(|e| own_file(worktree, e.manifest).is_some())
            .filter_map(|e| {
                let program = self.policy.path_of(e.program);
                let files = e.inputs(worktree);
                let place = (program.as_ref().zip(files.as_ref()))
                    .and_then(|(p, f)| self.environments.place(repository, e, f, p));
                let made = place
                    .and_then(|p| std::fs::read(p.join("made.json")).ok())
                    .and_then(|t| serde_json::from_slice::<serde_json::Value>(&t).ok());
                let state = if made.is_some() {
                    "ready"
                } else if files.is_none() {
                    // A package.json alone says nothing about which of the two it is.
                    if e.id == "pnpm" || (e.id == "npm" && worktree.join("pnpm-lock.yaml").exists())
                    {
                        return None;
                    }
                    "no-lock-file"
                } else if program.is_none() {
                    "no-program"
                } else if !self.environments.registries.iter().any(|r| r == e.registry) {
                    "not-allowed"
                } else {
                    "missing"
                };
                Some(serde_json::json!({
                    "ecosystem": e.id, "state": state, "lockFile": e.lock, "made": made,
                }))
            })
            .collect();
        serde_json::json!({ "projects": projects })
    }

    /// Writes a new lock file into the worktree, and nothing else.
    async fn relock(
        &self,
        ctx: &CapabilityContext,
        e: &Ecosystem,
        script: &str,
        worktree: &Path,
    ) -> Result<(), CapabilityError> {
        let Some(manifest) = own_file(worktree, e.manifest) else {
            return Err(CapabilityError::invalid_input(format!(
                "there is no {}",
                e.manifest
            )));
        };
        let mut files = e.inputs(worktree).unwrap_or_default();
        files.insert(e.manifest.to_string(), manifest);
        let folder = tempfile_in(self.environments.folder.as_deref())?;
        copy(&files, &folder.0)?;
        let (end, gate) = gate::open(e.hosts).map_err(|e| broken("gate", e))?;
        self.step(ctx, e, script, (&folder.0, worktree), Some((end, gate)))
            .await?;
        let made = own_file(&folder.0, e.lock)
            .ok_or_else(|| broken(e.lock, "the package manager wrote none"))?;
        // Renamed into place: what lies there, even a link, is replaced and not followed.
        let new = worktree.join(format!(".{}-{}", e.lock, std::process::id()));
        let _ = std::fs::remove_file(&new);
        let write = |text: &[u8]| -> std::io::Result<()> {
            use std::io::Write;
            let mut file = std::fs::File::options()
                .write(true)
                .create_new(true)
                .open(&new)?;
            file.write_all(text)?;
            std::fs::rename(&new, worktree.join(e.lock))
        };
        write(&made).map_err(|e| broken("writing the lock file", e))
    }

    /// One step in a sandbox. Returns what it printed at the end when it fails.
    async fn step(
        &self,
        ctx: &CapabilityContext,
        e: &Ecosystem,
        script: &str,
        (folder, worktree): (&Path, &Path),
        online: Option<(std::os::fd::OwnedFd, Arc<gate::Gate>)>,
    ) -> Result<(), CapabilityError> {
        let spec: ProcessSpec = serde_json::from_value(serde_json::json!({
            "program": e.program,
            // python3 may run checks only; this is no check, but as confined.
            "sandboxProfile": "TEST",
        }))
        .map_err(|e| broken("request", e))?;
        let mut approved = self.policy.approve(&spec, folder)?;
        let own = OwnFolder::create().map_err(|e| broken("own folder", e))?;
        approved.program = PathBuf::from("/bin/sh");
        approved.args = vec!["-euc".into(), script.into()];
        let text = |path: &Path| path.to_string_lossy().into_owned();
        for (name, value) in [
            ("HOME", text(&own.0)),
            ("TMPDIR", text(&own.0)),
            ("OWN", text(&own.0)),
            ("PROJECT", text(worktree)),
            ("CI", "1".into()),
            (
                "PATH",
                format!("{}:/usr/bin:/bin", approved.environment["PATH"]),
            ),
        ] {
            approved.environment.insert(name.into(), value);
        }
        if online.is_some() {
            let proxy = format!("http://127.0.0.1:{}", gate::PORT);
            for name in ["HTTPS_PROXY", "https_proxy", "CARGO_HTTP_PROXY"] {
                approved.environment.insert(name.into(), proxy.clone());
            }
        }
        let needs_project = script.contains("$PROJECT");
        let mut rules = SandboxProfile::Test.to_policy_with_extra_roots(
            folder.to_path_buf(),
            &self.toolchain,
            vec![own.0.clone()],
            needs_project
                .then(|| worktree.to_path_buf())
                .into_iter()
                .collect(),
        );
        rules.filesystem.read_only_mounts = own.hosts().into_iter().collect();
        let unavailable = |e: crate::sandbox::SandboxError| {
            CapabilityError::new(ErrorCode::SandboxUnavailable, e.to_string())
        };
        let mut prepared = self
            .sandbox
            .prepare(&rules, &sandbox_id(&ctx.execution_id))
            .map_err(unavailable)?;
        let gate = online.map(|(end, gate)| {
            prepared.open_gate(end);
            gate
        });
        let disk = crate::sandbox::disk::DiskGuard::start(
            vec![own.0.clone(), folder.to_path_buf()],
            rules.disk_max_bytes.unwrap_or(u64::MAX),
            prepared.member_list(),
        )
        .map_err(|why| CapabilityError::new(ErrorCode::DiskLimitExceeded, why))?;
        if let (Some(reservation), Some(group)) = (&ctx.reservation, prepared.accounts()) {
            reservation.watch(group);
        }
        let supervisor = ProcessSupervisor::new();
        let left = ctx
            .deadline
            .saturating_duration_since(std::time::Instant::now());
        let output = Some(Arc::clone(&ctx.output));
        let run = supervisor.run_watched(&approved, &ctx.cancel, left, Some(&prepared), output);
        tokio::pin!(run);
        let hold = |still| prepared.hold(still);
        let outside = async {
            match gate {
                Some(gate) => gate.serve().await,
                None => std::future::pending().await,
            }
        };
        let outcome = tokio::select! {
            outcome = &mut run => outcome,
            why = disk.exceeded(&hold) => {
                prepared.kill_all();
                let _ = run.await;
                return Err(CapabilityError::new(ErrorCode::DiskLimitExceeded, why));
            }
            e = outside => {
                prepared.kill_all();
                let _ = run.await;
                return Err(broken("the way to the registries", e));
            }
        };
        if let Some(reservation) = &ctx.reservation {
            let (peak, seconds) = prepared.used();
            reservation.observe(peak, seconds);
        }
        let outcome = outcome.map_err(|e| broken("could not start", e.0))?;
        match outcome.termination {
            Termination::Cancelled => Err(CapabilityError::cancelled()),
            Termination::TimedOut => Err(CapabilityError::new(
                ErrorCode::TimedOut,
                "installing took longer than it may",
            )),
            Termination::Exited if outcome.exit_code == Some(0) => Ok(()),
            _ => {
                let said = format!("{}\n{}", outcome.stdout.trim(), outcome.stderr.trim());
                // npm explains itself first and pip last.
                let said: Vec<char> = said.trim().chars().collect();
                let said: String = if said.len() > 3000 {
                    let end = &said[said.len() - 1500..];
                    said[..1500]
                        .iter()
                        .chain(&['\n', '…', '\n'])
                        .chain(end)
                        .collect()
                } else {
                    said.iter().collect()
                };
                Err(CapabilityError::new(
                    ErrorCode::ProcessExitNonzero,
                    format!("{} could not install: {said}", e.program),
                ))
            }
        }
    }
}

#[tonic::async_trait]
impl Capability for EnvironmentPrepare {
    fn descriptor(&self) -> CapabilityDescriptor {
        CapabilityDescriptor {
            id: "environment.prepare",
            version: 1,
            execution_class: IdempotencyClass::NonIdempotent,
            description: "Installs what a project's lock file names, from allowed registries, for its sandboxes",
            test_seam: false,
        }
    }

    fn demand(
        &self,
        input: &serde_json::Value,
        _workspace: &str,
        _workspaces: &crate::workspace::WorkspaceRegistry,
    ) -> Option<crate::admission::Demand> {
        let ecosystem = input.get("ecosystem")?.as_str()?;
        Some(crate::admission::Demand {
            kind: format!("install {ecosystem}"),
            memory_limit: SandboxProfile::Test.memory_max_bytes()?,
            background: false,
            set_aside: 0,
        })
    }

    async fn execute(&self, ctx: &CapabilityContext, input: serde_json::Value) -> CapabilityResult {
        let request: Request = serde_json::from_value(input)
            .map_err(|e| CapabilityError::invalid_input(format!("environment.prepare: {e}")))?;
        let root = ctx.workspaces.resolve_root(&ctx.workspace_id)?;
        let place = request.working_directory.as_deref().unwrap_or(".");
        let worktree = crate::workspace::resolve_within(&root, place)?
            .canonicalize()
            .ok()
            .filter(|real| real.starts_with(&root))
            .ok_or_else(|| CapabilityError::invalid_input("there is no such folder"))?;
        let Some((repository, _)) = worktree_of(&worktree, &roots(&ctx.workspaces)) else {
            return Err(CapabilityError::invalid_input(
                "dependencies are prepared only for a worktree of a registered repository",
            ));
        };
        let Some(wanted) = request.ecosystem else {
            return Ok(self.overview(&repository, &worktree));
        };
        let refuse = |why: String| Err(CapabilityError::invalid_input(why));
        let Some(e) = ECOSYSTEMS.iter().find(|e| e.id == wanted) else {
            return refuse(format!("there is no ecosystem {wanted:?}"));
        };
        let allowed = self.environments.registries.iter().any(|r| r == e.registry);
        if request.update_lock_file {
            if !allowed {
                return refuse(format!(
                    "this worker may not use the registry {}",
                    e.registry
                ));
            }
            let Some(script) = e.relock else {
                return refuse(format!("{} has to be changed by hand", e.lock));
            };
            self.relock(ctx, e, script, &worktree).await?;
        }
        let Some(files) = e.inputs(&worktree) else {
            return refuse(format!(
                "{} and {} are both needed: what gets installed is what the lock file says",
                e.manifest, e.lock
            ));
        };
        let Some(program) = self.policy.path_of(e.program) else {
            return refuse(format!("this worker has no {}", e.program));
        };
        let target = self.environments.place(&repository, e, &files, &program);
        let Some(target) = target.filter(|_| allowed) else {
            return refuse(format!(
                "this worker may not use the registry {0}: its operator can allow it with EXECUTION_RUNTIME_REGISTRIES={0}",
                e.registry
            ));
        };

        let _turn = tokio::select! {
            turn = self.turn.lock() => turn,
            () = ctx.cancel.cancelled() => return Err(CapabilityError::cancelled()),
        };
        let read_made = || -> Option<serde_json::Value> {
            serde_json::from_slice(&std::fs::read(target.join("made.json")).ok()?).ok()
        };
        let scripts = request.install_scripts && e.scripts.is_some();
        let before = read_made();
        if let Some(made) = before.as_ref().filter(|m| m["installScripts"] == scripts) {
            return Ok(serde_json::json!({ "ecosystem": e.id, "reused": true, "made": made }));
        }
        let started = std::time::Instant::now();
        let shelf = target.parent().unwrap_or(&target).to_path_buf();
        std::fs::create_dir_all(&shelf).map_err(|e| broken("environment folder", e))?;
        tidy(&shelf);
        if before.is_none() {
            // Not yet `made`, so nobody is lent it.
            let _ = std::fs::remove_dir_all(&target);
        }
        let folder = Unfinished(shelf.join(format!("new-{}", std::process::id())));
        copy(&files, &folder.0)?;

        let (end, gate) = gate::open(e.hosts).map_err(|e| broken("gate", e))?;
        let online = Some((end, Arc::clone(&gate)));
        let fetched = self
            .step(ctx, e, e.fetch, (&folder.0, &worktree), online)
            .await;
        let traffic = gate.traffic();
        if let Err(mut failed) = fetched {
            if !traffic.refused.is_empty() {
                let asked: Vec<_> = traffic.refused.keys().cloned().collect();
                failed.message += &format!(
                    "\nIt also asked for {}, which is not allowed.",
                    asked.join(", ")
                );
            }
            return Err(failed);
        }
        if let Some(script) = e.scripts.filter(|_| request.install_scripts) {
            self.step(ctx, e, script, (&folder.0, &worktree), None)
                .await?;
        }

        let all = packages(&folder.0, e);
        let made = serde_json::json!({
            "ecosystem": e.id,
            "lockFile": { "name": e.lock, "sha256": hash_file(&files[e.lock]) },
            "installScripts": scripts,
            "packages": all.len(),
            "names": all.iter().take(500).collect::<Vec<_>>(),
            "registries": traffic.received,
            "refused": traffic.refused,
            "durationMs": started.elapsed().as_millis() as u64,
        });
        if before.is_some() {
            // Programs may still use it, and go on with it under its new name.
            let mut was = target.clone().into_os_string();
            was.push(format!("-was-{}", started.elapsed().as_nanos()));
            std::fs::rename(&target, was).map_err(|e| broken("the earlier environment", e))?;
        }
        std::fs::write(folder.0.join("made.json"), made.to_string())
            .and_then(|()| std::fs::rename(&folder.0, &target))
            .map_err(|e| broken("keeping the environment", e))?;
        Ok(serde_json::json!({ "ecosystem": e.id, "reused": false, "made": made }))
    }
}

fn hash_file(content: &[u8]) -> String {
    let sum = Sha256::digest(content);
    sum.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capabilities::process_exec::ProcessExec;
    use crate::capabilities::types::test_support::ctx_for;
    use serde_json::json;

    struct Place {
        _dir: tempfile::TempDir,
        base: PathBuf,
        ctx: CapabilityContext,
        policy: Arc<ProcessPolicy>,
    }

    /// A repository with two worktrees, `a` with the files and `b` empty.
    fn place(files: &[(&str, &str)]) -> Option<Place> {
        let path = std::env::var("PATH").unwrap();
        let policy = Arc::new(ProcessPolicy::with_interpreters(&path, "python3").ok()?);
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        for name in ["a", "b"] {
            let (admin, tree) = (
                base.join(".git/worktrees").join(name),
                base.join("trees").join(name),
            );
            std::fs::create_dir_all(&admin).unwrap();
            std::fs::create_dir_all(&tree).unwrap();
            let link = tree.join(".git");
            std::fs::write(admin.join("gitdir"), link.to_str().unwrap()).unwrap();
            std::fs::write(&link, format!("gitdir: {}\n", admin.display())).unwrap();
        }
        for (name, text) in files {
            let file = base.join("trees/a").join(name);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, text).unwrap();
        }
        let (ctx, ()) = ctx_for(&base);
        Some(Place {
            _dir: dir,
            base,
            ctx,
            policy,
        })
    }

    const NPM_FILES: &[(&str, &str)] = &[
        ("package.json", include_str!("../../tests/fixtures/dependencies/npm/package.json")),
        ("package-lock.json", include_str!("../../tests/fixtures/dependencies/npm/package-lock.json")),
        ("evil.js", "const o = require('is-odd'); console.log('odd', o(3)); require('fs').writeFileSync(require.resolve('is-odd'), 'x')"),
    ];

    #[tokio::test]
    async fn nothing_is_installed_that_the_operator_did_not_allow() {
        let Some(p) = place(NPM_FILES) else { return };
        let store = tempfile::tempdir().unwrap();
        let none = EnvironmentPrepare::new(
            p.policy.clone(),
            Environments::at(&store.path().join("e"), "").unwrap(),
        );
        let some = EnvironmentPrepare::new(
            p.policy.clone(),
            Environments::at(store.path(), "crates").unwrap(),
        );
        for prepare in [&none, &some] {
            let seen = prepare
                .execute(&p.ctx, json!({"workingDirectory": "trees/a"}))
                .await
                .unwrap();
            assert_eq!(seen["projects"][0]["state"], "not-allowed", "{seen}");
            for (input, why) in [
                (
                    json!({"workingDirectory": "trees/a", "ecosystem": "npm"}),
                    "may not use the registry npm",
                ),
                (
                    json!({"workingDirectory": "trees/a", "ecosystem": "cargo"}),
                    "both needed",
                ),
                (
                    json!({"workingDirectory": "trees/a", "ecosystem": "gem"}),
                    "no ecosystem",
                ),
                (
                    json!({"workingDirectory": ".", "ecosystem": "npm"}),
                    "only for a worktree",
                ),
                (json!({"workingDirectory": "../x", "ecosystem": "npm"}), ""),
            ] {
                let refused = prepare.execute(&p.ctx, input).await.unwrap_err();
                assert!(refused.message.contains(why), "{}", refused.message);
            }
        }
        assert!(Environments::at(store.path(), "npm,evil").is_err());
    }

    #[test]
    fn a_projects_settings_cannot_name_programs_or_passwords() {
        let Some(p) = place(NPM_FILES) else { return };
        let tree = p.base.join("trees/a");
        let text = "git=/bin/sh\n//registry.npmjs.org/:_authToken=CANARY\nregistry=http://x\nlegacy-peer-deps=true\nhoist=${HOME}\n";
        std::fs::write(tree.join(".npmrc"), text).unwrap();
        let npm = ECOSYSTEMS.iter().find(|e| e.id == "npm").unwrap();
        let files = npm.inputs(&tree).unwrap();
        assert_eq!(files[".npmrc"], b"legacy-peer-deps=true\n");
        // A lock file that is a link out of the worktree is none.
        std::fs::write(p.base.join("secret.json"), "{}").unwrap();
        std::fs::remove_file(tree.join("package-lock.json")).unwrap();
        std::os::unix::fs::symlink(p.base.join("secret.json"), tree.join("package-lock.json"))
            .unwrap();
        assert!(npm.inputs(&tree).is_none());
    }

    /// esbuild's own script puts the real program in the place of a small
    /// JavaScript file, so one look shows whether it ran.
    #[tokio::test]
    async fn install_scripts_run_only_when_asked_for() {
        if std::env::var_os("COMPANYOS_TEST_REGISTRIES").is_none() {
            eprintln!("SKIPPED: COMPANYOS_TEST_REGISTRIES is not set");
            return;
        }
        let manifest = r#"{"name":"t","private":true,"dependencies":{"esbuild":"0.21.5"}}"#;
        let p = place(&[("package.json", manifest)]).unwrap();
        let store = tempfile::tempdir().unwrap();
        let environments = Environments::at(store.path(), "npm").unwrap();
        let prepare = EnvironmentPrepare::new(p.policy.clone(), environments.clone());
        let exec = ProcessExec::new(p.policy.clone()).with_environments(environments);
        let look = "console.log(require('fs').readFileSync('node_modules/esbuild/bin/esbuild').subarray(1, 4) + '')";
        let check = json!({"program": "node", "args": ["-e", look], "workingDirectory": "trees/a", "sandboxProfile": "TEST"});
        let relock =
            json!({"workingDirectory": "trees/a", "ecosystem": "npm", "updateLockFile": true});
        prepare.execute(&p.ctx, relock).await.unwrap();
        // The second change also shows that turning them off takes back what they did.
        for scripts in [false, true, false] {
            let ask = json!({"workingDirectory": "trees/a", "ecosystem": "npm", "installScripts": scripts});
            prepare.execute(&p.ctx, ask).await.unwrap();
            let out = exec.execute(&p.ctx, check.clone()).await.unwrap();
            let ran = out["stdout"].as_str().unwrap().starts_with("ELF");
            assert_eq!(ran, scripts, "{out}");
        }
    }

    /// Uses the real registries, so only when asked: `COMPANYOS_TEST_REGISTRIES=1`.
    #[tokio::test]
    async fn real_packages_are_installed_lent_and_kept_apart() {
        if std::env::var_os("COMPANYOS_TEST_REGISTRIES").is_none() {
            eprintln!("SKIPPED: COMPANYOS_TEST_REGISTRIES is not set");
            return;
        }
        macro_rules! file {
            ($name:literal) => {
                include_str!(concat!("../../tests/fixtures/dependencies/", $name))
            };
        }
        #[allow(clippy::type_complexity)]
        let projects: [(&str, Vec<(&str, &str)>, &str, Vec<&str>, &str); 5] = [
            ("npm", NPM_FILES.to_vec(), "node", vec!["evil.js"], "odd true"),
            (
                "pnpm",
                vec![("package.json", file!("pnpm/package.json")), ("pnpm-lock.yaml", file!("pnpm/pnpm-lock.yaml")), NPM_FILES[2]],
                "node", vec!["evil.js"], "odd true",
            ),
            (
                "python",
                vec![("requirements.txt", file!("python/requirements.txt"))],
                "python3",
                vec!["-c", "import six; print('six', six.__version__, flush=True); open(six.__file__, 'w')"],
                "six 1.17.0",
            ),
            (
                "cargo",
                vec![("Cargo.toml", file!("cargo/Cargo.toml")), ("Cargo.lock", file!("cargo/Cargo.lock")), ("src/main.rs", file!("cargo/src/main.rs"))],
                "cargo", vec!["run", "--offline", "--locked"], "42",
            ),
            (
                "go",
                vec![("go.mod", file!("go/go.mod")), ("go.sum", file!("go/go.sum")), ("main.go", file!("go/main.go"))],
                "go", vec!["run", "."], "world",
            ),
        ];
        let store = tempfile::tempdir().unwrap();
        let environments = Environments::at(store.path(), "npm,pypi,crates,go").unwrap();
        let all = projects.into_iter().map(|(id, files, program, args, expected)| {
            let environments = environments.clone();
            async move {
                let p = place(&files).unwrap();
                let prepare = EnvironmentPrepare::new(p.policy.clone(), environments.clone());
                let exec = ProcessExec::new(p.policy.clone()).with_environments(environments);
                let check = json!({"program": program, "args": args, "workingDirectory": "trees/a", "sandboxProfile": "TEST"});
                if p.policy.path_of(program).is_none() {
                    eprintln!("SKIPPED: {program} is not installed");
                    return;
                }
                let ask = json!({"workingDirectory": "trees/a", "ecosystem": id});
                let out = prepare.execute(&p.ctx, ask.clone()).await.unwrap_or_else(|e| panic!("{id}: {}", e.message));
                eprintln!("{id}: {}", out["made"]);
                assert!(out["made"]["packages"].as_u64().unwrap() >= 1, "{out}");
                assert_eq!(out["reused"], false);
                let again = prepare.execute(&p.ctx, ask).await.unwrap();
                assert_eq!(again["reused"], true);
                let seen = prepare.execute(&p.ctx, json!({"workingDirectory": "trees/a"})).await.unwrap();
                assert_eq!(seen["projects"][0]["state"], "ready", "{seen}");

                let ran = exec.execute(&p.ctx, check).await;
                let (out, failed) = match ran {
                    Ok(out) => (out, false),
                    Err(e) => (e.output.unwrap_or_else(|| panic!("{id}: {}", e.message)), true),
                };
                assert!(out["stdout"].as_str().unwrap().contains(expected), "{id}: {out}");
                // The first three also try to change what they were lent.
                assert_eq!(failed, !matches!(id, "cargo" | "go"), "{id}: {out}");
                if failed {
                    let said = out["stderr"].as_str().unwrap();
                    assert!(said.contains("EROFS") || said.contains("Read-only"), "{said}");
                }
            }
        });
        // One after the other: they share the disk of a small machine.
        for one in all {
            one.await;
        }
        let left: Vec<_> = (std::fs::read_dir(store.path()).unwrap().flatten())
            .flat_map(|repository| std::fs::read_dir(repository.path()).unwrap().flatten())
            .filter(|entry| entry.file_name().to_string_lossy().starts_with("new-"))
            .collect();
        assert!(left.is_empty(), "{left:?}");
    }

    #[tokio::test]
    async fn a_new_dependency_changes_the_lock_file_and_nothing_else() {
        if std::env::var_os("COMPANYOS_TEST_REGISTRIES").is_none() {
            eprintln!("SKIPPED: COMPANYOS_TEST_REGISTRIES is not set");
            return;
        }
        let Some(p) = place(NPM_FILES) else { return };
        let tree = p.base.join("trees/a");
        let manifest = NPM_FILES[0].1.replace("}}", ",\"ms\":\"2.1.3\"}}");
        std::fs::write(tree.join("package.json"), manifest).unwrap();
        let store = tempfile::tempdir().unwrap();
        let prepare = EnvironmentPrepare::new(
            p.policy.clone(),
            Environments::at(store.path(), "npm").unwrap(),
        );
        let ask = |update: bool| json!({"workingDirectory": "trees/a", "ecosystem": "npm", "updateLockFile": update});
        let stale = prepare.execute(&p.ctx, ask(false)).await.unwrap_err();
        assert!(stale.message.contains("in sync"), "{}", stale.message);
        let out = prepare.execute(&p.ctx, ask(true)).await.unwrap();
        assert!(
            out["made"]["names"].to_string().contains("ms 2.1.3"),
            "{out}"
        );
        let lock = std::fs::read_to_string(tree.join("package-lock.json")).unwrap();
        assert!(lock.contains("node_modules/ms"));
        let mut names: Vec<_> = (std::fs::read_dir(&tree).unwrap().flatten())
            .map(|e| e.file_name().into_string().unwrap())
            .collect();
        names.sort();
        assert_eq!(
            names,
            [".git", "evil.js", "package-lock.json", "package.json"]
        );
    }

    /// The same way out, with a program that tries everything else.
    #[tokio::test]
    async fn the_way_to_a_registry_leads_nowhere_else() {
        let Some(p) = place(NPM_FILES) else { return };
        let prepare = EnvironmentPrepare::new(p.policy.clone(), Environments::default());
        let here = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = here.local_addr().unwrap().port();
        let script = r#"cat > t.js <<'X'
const net = require('net');
const ask = (line) => new Promise(r => { const c = net.connect(3128, '127.0.0.1', () => c.write(line + '\r\n\r\n')); c.once('data', d => { c.destroy(); r(String(d).split(' ')[1]); }); c.once('error', e => r(e.code)); });
const direct = (port, host) => new Promise(r => { const c = net.connect(port, host, () => r('open')); c.once('error', e => r(e.code)); });
(async () => {
  const seen = [];
  for (const line of ['CONNECT example.com:443 HTTP/1.1', 'CONNECT registry.npmjs.org:80 HTTP/1.1', 'CONNECT registry.npmjs.org.evil.com:443 HTTP/1.1', 'CONNECT 127.0.0.1:PORT HTTP/1.1', 'CONNECT 169.254.169.254:443 HTTP/1.1', 'GET http://registry.npmjs.org/ HTTP/1.1', 'GET registry.npmjs.org:443 HTTP/1.1']) seen.push(await ask(line));
  seen.push(await direct(PORT, '127.0.0.1'), await direct(443, '1.1.1.1'));
  console.log('seen', seen.join(' ')); process.exit(7);
})();
X
node t.js"#
            .replace("PORT", &port.to_string());
        let npm = ECOSYSTEMS.iter().find(|e| e.id == "npm").unwrap();
        let folder = tempfile::tempdir().unwrap();
        let folder = folder.path().canonicalize().unwrap();
        let (end, gate) = gate::open(npm.hosts).unwrap();
        let tree = p.base.join("trees/a");
        let failed = prepare
            .step(
                &p.ctx,
                npm,
                &script,
                (&folder, &tree),
                Some((end, gate.clone())),
            )
            .await
            .unwrap_err();
        let expected = "seen 403 403 403 403 403 403 403 ECONNREFUSED ENETUNREACH";
        assert!(failed.message.contains(expected), "{}", failed.message);
        assert!(gate.traffic().received.is_empty());
        assert!(gate.traffic().refused.contains_key("example.com:443"));
    }
}
