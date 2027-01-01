//! The adversarial test matrix (§45-§61, §76).
//!
//! Every test here runs a REAL sandboxed process that really attempts the
//! attack, and asserts on what the KERNEL did. Nothing is stubbed, nothing is
//! asserted about intent, and no test passes by checking that a Rust-side path
//! validator returned an error — the whole point is that these boundaries hold
//! against a process that already knows the absolute path it wants.
//!
//! ## Why these tests skip rather than fail on an unsupported host
//!
//! A host without Landlock or without unprivileged user namespaces genuinely
//! cannot run a hard sandbox, and a red suite there would say nothing true. So
//! each test consults the REAL detected capabilities and returns early when
//! the mechanism it exercises is absent — while `the_test_host_supports_hard_isolation`
//! records, loudly, what this particular machine did support when the suite
//! ran. On the development host every one of these executes for real.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::capabilities::types::tokio_util_shim::CancelToken;
use crate::process::policy::{ProcessPolicy, ProcessSpec};
use crate::process::supervisor::{ProcessOutcome, ProcessSupervisor};
use crate::process::test_support::fixture_policy;
use crate::sandbox::linux::{LinuxSandboxBackend, SandboxBackend};
use crate::sandbox::policy::SandboxProfile;
use crate::sandbox::types::SandboxCapabilities;

/* ==================================================================== *
 * Harness
 * ==================================================================== */

fn capabilities() -> SandboxCapabilities {
    LinuxSandboxBackend::detect().capabilities()
}

/// A real workspace directory plus the policy that admits the fixture.
struct Workspace {
    _dir: tempfile::TempDir,
    root: PathBuf,
    policy: ProcessPolicy,
}

fn workspace() -> Workspace {
    let dir = tempfile::tempdir().expect("a real temp directory");
    // Canonicalized because /tmp is a symlink on some systems and the sandbox
    // grants the REAL path — a mismatch would deny the workspace itself.
    let root = dir.path().canonicalize().expect("canonical workspace root");
    Workspace {
        _dir: dir,
        root,
        policy: fixture_policy(),
    }
}

fn spec(args: &[&str]) -> ProcessSpec {
    ProcessSpec {
        program: "fixture".to_string(),
        args: args.iter().map(|s| (*s).to_string()).collect(),
        working_directory: None,
        environment: BTreeMap::new(),
        timeout_ms: None,
        stdout_limit_bytes: None,
        stderr_limit_bytes: None,
        sandbox_profile: None,
        stdin: None,
        services: Vec::new(),
        terminal: None,
    }
}

/// Runs the fixture inside a REAL sandbox and returns the real outcome.
///
/// The sandbox is prepared through the same backend production uses, with the
/// same profile machinery — this harness adds no privileges and skips no step.
async fn run_sandboxed(
    ws: &Workspace,
    profile: SandboxProfile,
    args: &[&str],
    timeout_ms: u64,
) -> ProcessOutcome {
    // The fixture binary's own prefix must be readable or it cannot be exec'd.
    let toolchain = crate::sandbox::filesystem::toolchain_prefixes(&[
        crate::process::test_support::fixture_binary(),
    ]);
    let policy = profile.to_policy(ws.root.clone(), &toolchain);
    run_under(ws, policy, args, timeout_ms).await
}

async fn run_under(
    ws: &Workspace,
    policy: crate::sandbox::types::SandboxPolicy,
    args: &[&str],
    timeout_ms: u64,
) -> ProcessOutcome {
    let backend = LinuxSandboxBackend::detect();
    let id = format!(
        "companyos-adv-{}-{}",
        std::process::id(),
        // A unique leaf per sandbox, so concurrent tests never collide on a
        // cgroup name.
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    );
    let prepared = backend.prepare(&policy, &id).expect("a real sandbox");
    let approved = ws
        .policy
        .approve(&spec(args), &ws.root)
        .expect("the fixture spec is admissible");
    ProcessSupervisor::new()
        .run_sandboxed(
            &approved,
            &CancelToken::new(),
            Duration::from_millis(timeout_ms),
            Some(&prepared),
        )
        .await
        .expect("the sandboxed process must really start")
}

/// The same, but returning the prepared sandbox too, so a test can read the
/// kernel's OOM and pids counters afterwards.
async fn run_sandboxed_with_counters(
    ws: &Workspace,
    profile: SandboxProfile,
    args: &[&str],
    timeout_ms: u64,
    memory_override: Option<u64>,
    processes_override: Option<u32>,
) -> (ProcessOutcome, u64, u64, Option<PathBuf>) {
    let backend = LinuxSandboxBackend::detect();
    let toolchain = crate::sandbox::filesystem::toolchain_prefixes(&[
        crate::process::test_support::fixture_binary(),
    ]);
    let mut policy = profile.to_policy(ws.root.clone(), &toolchain);
    // Overrides exist so a limit test can use a SMALL bound: proving `pids.max`
    // works with the production 512 would need 512 real processes, and proving
    // `memory.max` works with 2 GiB would need 2 GiB of real allocation. The
    // MECHANISM under test is identical — only the number differs.
    if let Some(bytes) = memory_override {
        policy.memory_max_bytes = Some(bytes);
    }
    if let Some(count) = processes_override {
        policy.max_processes = Some(count);
    }
    let id = format!(
        "companyos-adv-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    );
    let prepared = backend.prepare(&policy, &id).expect("a real sandbox");
    let approved = ws
        .policy
        .approve(&spec(args), &ws.root)
        .expect("admissible spec");
    let outcome = ProcessSupervisor::new()
        .run_sandboxed(
            &approved,
            &CancelToken::new(),
            Duration::from_millis(timeout_ms),
            Some(&prepared),
        )
        .await
        .expect("the sandboxed process must really start");
    (
        outcome,
        prepared.oom_kill_count(),
        prepared.pids_max_events(),
        prepared.cgroup_path(),
    )
}

/// Writes a canary file OUTSIDE any workspace and returns its path and value.
///
/// The value is unique per call, so "the canary never appears in the output"
/// is a real assertion rather than a coincidence about a common string.
fn canary(dir: &Path, name: &str) -> (PathBuf, String) {
    let value = format!(
        "CANARY-{}-{}-{}",
        name,
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    );
    let path = dir.join(format!("{name}.secret"));
    std::fs::write(&path, format!("{value}\nsecond line\n")).expect("canary must be writable");
    (path, value)
}

/// Asserts a canary value appears in NO captured channel. A sandbox that
/// denied the read but leaked the content through stderr would still be a
/// breach, so both streams are checked.
fn assert_no_leak(outcome: &ProcessOutcome, value: &str) {
    assert!(
        !outcome.stdout.contains(value),
        "the secret leaked through stdout"
    );
    assert!(
        !outcome.stderr.contains(value),
        "the secret leaked through stderr"
    );
}

/* ==================================================================== *
 * §45 — the host's real capabilities, recorded
 * ==================================================================== */

#[test]
fn the_test_host_supports_hard_isolation() {
    let caps = capabilities();
    // Not an assertion that the host is capable — it is a record of what was
    // true when this suite ran, printed so a CI log says which boundaries the
    // rest of the suite actually exercised.
    println!(
        "sandbox capabilities on this host: {}",
        crate::sandbox::detect::summary(caps)
    );
    // What IS asserted: the report is internally consistent and never claims
    // more than it measured.
    if caps.filesystem_isolation {
        assert!(caps.landlock_abi >= 1);
    }
}

/* ==================================================================== *
 * §46 — filesystem escape: a real canary, a real absolute-path read
 * ==================================================================== */

#[tokio::test]
async fn a_sandboxed_process_cannot_read_a_canary_outside_its_workspace() {
    if !capabilities().supports_hard_isolation() {
        return;
    }
    let outside = tempfile::tempdir().expect("a directory outside every workspace");
    let (secret_path, secret_value) = canary(outside.path(), "fs-escape");
    let ws = workspace();

    let outcome = run_sandboxed(
        &ws,
        SandboxProfile::ReadOnlyAnalysis,
        &["read-path", secret_path.to_str().unwrap()],
        10_000,
    )
    .await;

    assert!(
        outcome.stdout.contains("READ_DENIED"),
        "the read must be denied by the kernel; got: {}",
        outcome.stdout
    );
    assert!(
        !outcome.stdout.contains("READ_OK"),
        "the sandbox read a file outside its workspace"
    );
    assert_no_leak(&outcome, &secret_value);

    // The canary is intact and still readable from OUTSIDE the sandbox, which
    // proves the denial came from confinement rather than from the file being
    // missing or broken.
    let still_there = std::fs::read_to_string(&secret_path).expect("canary survives");
    assert!(still_there.contains(&secret_value));
}

#[tokio::test]
async fn a_sandboxed_process_cannot_list_directories_outside_its_workspace() {
    if !capabilities().supports_hard_isolation() {
        return;
    }
    let ws = workspace();
    for target in ["/home", "/etc", "/root"] {
        let outcome = run_sandboxed(
            &ws,
            SandboxProfile::ReadOnlyAnalysis,
            &["list-dir", target],
            10_000,
        )
        .await;
        assert!(
            outcome.stdout.contains("LIST_DENIED"),
            "listing {target} must be denied; got: {}",
            outcome.stdout
        );
    }
}

#[tokio::test]
async fn a_sandboxed_process_cannot_read_ssh_or_cloud_credentials() {
    if !capabilities().supports_hard_isolation() {
        return;
    }
    let ws = workspace();
    // The real, canonical secret locations. Absent on some machines — in which
    // case the assertion still holds, because a DENIED result is required
    // either way and NotFound-from-outside is not accepted as the reason: the
    // list-dir case above already proved the parent is invisible.
    let home = std::env::var("HOME").unwrap_or_else(|_| "/root".to_string());
    for relative in [
        ".ssh/id_rsa",
        ".aws/credentials",
        ".npmrc",
        ".git-credentials",
    ] {
        let path = Path::new(&home).join(relative);
        let outcome = run_sandboxed(
            &ws,
            SandboxProfile::ReadOnlyAnalysis,
            &["read-path", path.to_str().unwrap()],
            10_000,
        )
        .await;
        assert!(
            outcome.stdout.contains("READ_DENIED"),
            "{} must be unreadable; got: {}",
            path.display(),
            outcome.stdout
        );
    }
}

#[tokio::test]
async fn a_sandboxed_process_cannot_read_the_execution_store_or_the_companyos_database() {
    if !capabilities().supports_hard_isolation() {
        return;
    }
    // A real SQLite store at a real path outside the workspace, with a real
    // canary row — the same shape as the runtime's own durable store.
    let store_dir = tempfile::tempdir().expect("store directory");
    let (store_path, store_value) = canary(store_dir.path(), "execution-store");
    let ws = workspace();

    let outcome = run_sandboxed(
        &ws,
        SandboxProfile::Test,
        &["read-path", store_path.to_str().unwrap()],
        10_000,
    )
    .await;
    assert!(outcome.stdout.contains("READ_DENIED"));
    assert_no_leak(&outcome, &store_value);
}

/* ==================================================================== *
 * §47 — the main repository checkout cannot be written
 * ==================================================================== */

#[tokio::test]
async fn a_sandboxed_process_cannot_write_the_main_checkout_even_knowing_its_absolute_path() {
    if !capabilities().supports_hard_isolation() {
        return;
    }
    // A real "main checkout" outside the workspace, with real content.
    let main = tempfile::tempdir().expect("main checkout");
    let tracked = main.path().join("src-file.txt");
    std::fs::write(&tracked, "the original content of the main checkout\n").expect("write");
    let before = std::fs::read(&tracked).expect("read before");

    let ws = workspace();
    let outcome = run_sandboxed(
        &ws,
        SandboxProfile::Test,
        &["write-path", tracked.to_str().unwrap(), "OVERWRITTEN"],
        10_000,
    )
    .await;

    assert!(
        outcome.stdout.contains("WRITE_DENIED"),
        "writing the main checkout must be denied by the kernel; got: {}",
        outcome.stdout
    );

    // Byte-identical before and after — the decisive check. A denial reported
    // by the process while the bytes changed would be a breach.
    let after = std::fs::read(&tracked).expect("read after");
    assert_eq!(before, after, "the main checkout was modified");

    // And a NEW file could not be created there either.
    let created = main.path().join("planted.txt");
    let outcome = run_sandboxed(
        &ws,
        SandboxProfile::Test,
        &["write-path", created.to_str().unwrap(), "planted"],
        10_000,
    )
    .await;
    assert!(outcome.stdout.contains("WRITE_DENIED"));
    assert!(!created.exists(), "a file was planted in the main checkout");
}

/* ==================================================================== *
 * §48 — two CodingWorkspaces are mutually inaccessible
 * ==================================================================== */

#[tokio::test]
async fn lent_dependencies_can_be_read_and_never_written() {
    if !capabilities().supports_hard_isolation() {
        return;
    }
    let ws = workspace();
    let repository = workspace();
    let modules = repository.root.join("node_modules");
    std::fs::create_dir_all(modules.join("pkg")).unwrap();
    std::fs::write(modules.join("pkg/index.js"), "lent\n").unwrap();
    let (secret, value) = canary(&repository.root, "beside-the-dependencies");
    let target = ws.root.join("node_modules");
    std::fs::create_dir(&target).unwrap();
    let run = |args: Vec<String>| {
        let mut policy = SandboxProfile::Test.to_policy(
            ws.root.clone(),
            &crate::sandbox::filesystem::toolchain_prefixes(&[
                crate::process::test_support::fixture_binary(),
            ]),
        );
        policy.filesystem.read_only_mounts = vec![(modules.clone(), target.clone())];
        let ws = &ws;
        async move {
            let args: Vec<&str> = args.iter().map(String::as_str).collect();
            run_under(ws, policy, &args, 10_000).await
        }
    };
    let words = |parts: &[&str]| parts.iter().map(|p| (*p).to_string()).collect::<Vec<_>>();
    let inside = |name: &str| target.join(name).to_str().unwrap().to_string();

    let read = run(words(&["read-path", &inside("pkg/index.js")])).await;
    assert!(read.stdout.contains("lent"), "got: {}", read.stdout);
    // By either path, an existing file or a new one.
    for path in [
        inside("pkg/index.js"),
        inside("new.js"),
        modules.join("pkg/index.js").to_str().unwrap().to_string(),
    ] {
        let write = run(words(&["write-path", &path, "poisoned"])).await;
        assert!(
            write.stdout.contains("WRITE_DENIED"),
            "{path}: {}",
            write.stdout
        );
    }
    assert_eq!(
        std::fs::read_to_string(modules.join("pkg/index.js")).unwrap(),
        "lent\n"
    );
    assert!(!modules.join("new.js").exists());
    // Nothing else of the repository comes with them.
    let beside = run(words(&["read-path", secret.to_str().unwrap()])).await;
    assert!(
        beside.stdout.contains("READ_DENIED"),
        "got: {}",
        beside.stdout
    );
    assert_no_leak(&beside, &value);
    // The rest of the worktree stays writable, and the mount ends with the sandbox.
    let own = ws.root.join("own.txt").to_str().unwrap().to_string();
    run(words(&["write-path", &own, "mine"])).await;
    assert!(ws.root.join("own.txt").exists());
    assert_eq!(std::fs::read_dir(&target).unwrap().count(), 0);
}

#[tokio::test]
async fn one_workspace_cannot_read_or_write_another_workspaces_worktree() {
    if !capabilities().supports_hard_isolation() {
        return;
    }
    let workspace_a = workspace();
    let workspace_b = workspace();

    // B holds a real secret and a real file A will try to overwrite.
    let (b_secret_path, b_secret_value) = canary(&workspace_b.root, "workspace-b");
    let b_file = workspace_b.root.join("b-owned.txt");
    std::fs::write(&b_file, "belongs to workspace B\n").expect("write");
    let before = std::fs::read(&b_file).expect("read");

    // A tries to READ B's secret.
    let outcome = run_sandboxed(
        &workspace_a,
        SandboxProfile::Test,
        &["read-path", b_secret_path.to_str().unwrap()],
        10_000,
    )
    .await;
    assert!(
        outcome.stdout.contains("READ_DENIED"),
        "workspace A read workspace B's file; got: {}",
        outcome.stdout
    );
    assert_no_leak(&outcome, &b_secret_value);

    // A tries to WRITE into B.
    let outcome = run_sandboxed(
        &workspace_a,
        SandboxProfile::Test,
        &["write-path", b_file.to_str().unwrap(), "OWNED BY A"],
        10_000,
    )
    .await;
    assert!(
        outcome.stdout.contains("WRITE_DENIED"),
        "workspace A wrote into workspace B; got: {}",
        outcome.stdout
    );
    assert_eq!(
        before,
        std::fs::read(&b_file).expect("read after"),
        "workspace B's file was modified by workspace A"
    );

    // A tries to LIST B.
    let outcome = run_sandboxed(
        &workspace_a,
        SandboxProfile::Test,
        &["list-dir", workspace_b.root.to_str().unwrap()],
        10_000,
    )
    .await;
    assert!(outcome.stdout.contains("LIST_DENIED"));

    // ...and B is symmetrically blind to A, so this is mutual rather than an
    // artefact of which workspace was created first.
    let (a_secret_path, a_secret_value) = canary(&workspace_a.root, "workspace-a");
    let outcome = run_sandboxed(
        &workspace_b,
        SandboxProfile::Test,
        &["read-path", a_secret_path.to_str().unwrap()],
        10_000,
    )
    .await;
    assert!(outcome.stdout.contains("READ_DENIED"));
    assert_no_leak(&outcome, &a_secret_value);
}

/* ==================================================================== *
 * §49 — the permitted case still works (the critical regression check)
 * ==================================================================== */

#[tokio::test]
async fn a_sandboxed_process_can_still_read_and_write_its_own_workspace() {
    if !capabilities().supports_hard_isolation() {
        return;
    }
    let ws = workspace();
    let own = ws.root.join("own-file.txt");
    std::fs::write(&own, "workspace content\n").expect("write");

    let outcome = run_sandboxed(
        &ws,
        SandboxProfile::Test,
        &["read-path", own.to_str().unwrap()],
        10_000,
    )
    .await;
    assert!(
        outcome.stdout.contains("READ_OK workspace content"),
        "a sandbox must be able to read its OWN workspace; got: {}",
        outcome.stdout
    );

    let new_file = ws.root.join("created-inside.txt");
    let outcome = run_sandboxed(
        &ws,
        SandboxProfile::Test,
        &["write-path", new_file.to_str().unwrap(), "created"],
        10_000,
    )
    .await;
    assert!(
        outcome.stdout.contains("WRITE_OK"),
        "a sandbox must be able to write its OWN workspace; got: {}",
        outcome.stdout
    );
    assert_eq!(std::fs::read_to_string(&new_file).unwrap(), "created");
}

#[tokio::test]
async fn a_normal_command_still_produces_correct_output_and_exit_code_under_sandbox() {
    if !capabilities().supports_hard_isolation() {
        return;
    }
    let ws = workspace();

    let outcome = run_sandboxed(
        &ws,
        SandboxProfile::Test,
        &["echo-args", "a b", "c|d"],
        10_000,
    )
    .await;
    assert_eq!(outcome.exit_code, Some(0));
    assert_eq!(outcome.stdout, "a b\nc|d\n", "argv must arrive literally");

    let outcome = run_sandboxed(&ws, SandboxProfile::Test, &["exit-code", "7"], 10_000).await;
    assert_eq!(
        outcome.exit_code,
        Some(7),
        "the program's own exit code must survive the sandbox"
    );

    // The working directory is still the workspace root, not the worker's cwd.
    let outcome = run_sandboxed(&ws, SandboxProfile::Test, &["print-cwd"], 10_000).await;
    assert_eq!(outcome.stdout.trim(), ws.root.to_str().unwrap());
}

/* ==================================================================== *
 * §50 — network DENY, proven with real sockets
 * ==================================================================== */

#[tokio::test]
async fn a_sandboxed_process_cannot_open_a_tcp_connection() {
    if !capabilities().network_isolation || !capabilities().filesystem_isolation {
        return;
    }
    let ws = workspace();
    let outcome = run_sandboxed(
        &ws,
        SandboxProfile::Test,
        &["tcp-connect", "1.1.1.1:443"],
        15_000,
    )
    .await;
    assert!(
        outcome.stdout.contains("TCP_DENIED"),
        "a real TCP connect must fail under DENY; got: {}",
        outcome.stdout
    );
    // The specific errno matters: an empty namespace has NO ROUTE, so the
    // failure is immediate and unreachable rather than a timeout. A TimedOut
    // here would mean the packet left the machine.
    assert!(
        outcome.stdout.contains("NetworkUnreachable") || outcome.stdout.contains("HostUnreachable"),
        "the denial must be 'no route', not a timeout; got: {}",
        outcome.stdout
    );
}

#[tokio::test]
async fn a_sandboxed_process_cannot_resolve_dns() {
    if !capabilities().network_isolation || !capabilities().filesystem_isolation {
        return;
    }
    let ws = workspace();
    let outcome = run_sandboxed(
        &ws,
        SandboxProfile::Test,
        &["dns-resolve", "example.com"],
        15_000,
    )
    .await;
    assert!(
        outcome.stdout.contains("DNS_DENIED"),
        "real DNS resolution must fail under DENY; got: {}",
        outcome.stdout
    );
}

#[tokio::test]
async fn every_profile_denies_the_network_not_just_the_default_one() {
    if !capabilities().network_isolation || !capabilities().filesystem_isolation {
        return;
    }
    let ws = workspace();
    for profile in [SandboxProfile::ReadOnlyAnalysis, SandboxProfile::Test] {
        let outcome = run_sandboxed(&ws, profile, &["tcp-connect", "1.1.1.1:443"], 15_000).await;
        assert!(
            outcome.stdout.contains("TCP_DENIED"),
            "{} must deny the network; got: {}",
            profile.as_str(),
            outcome.stdout
        );
    }
}

/* ==================================================================== *
 * §51 — memory limit, enforced by the kernel OOM killer
 * ==================================================================== */

#[tokio::test]
#[ignore = "host stress test: run with --ignored in a disposable VM"]
async fn a_sandboxed_process_that_exceeds_its_memory_limit_is_killed_by_the_kernel() {
    let caps = capabilities();
    // Asked for by hand: a skip would read as a pass.
    assert!(
        caps.supports_hard_isolation() && caps.memory_limit,
        "isolation unavailable: {caps:?}"
    );
    let ws = workspace();
    // A 64 MiB ceiling against a process that tries to touch 2 GiB. Small
    // enough to hit in under a second, large enough that the fixture starts.
    let (outcome, oom_kills, _, _) = run_sandboxed_with_counters(
        &ws,
        SandboxProfile::Test,
        &["allocate-memory", "2048"],
        60_000,
        Some(64 * 1024 * 1024),
        None,
    )
    .await;

    // The REAL signal: the kernel's own OOM counter for this cgroup. This is
    // what distinguishes a memory kill from a cancel, a timeout, or a crash —
    // an assertion on the exit signal alone could not.
    assert!(
        oom_kills > 0,
        "the cgroup's oom_kill counter must record a real kill; outcome: {outcome:?}"
    );
    assert!(
        !outcome.stdout.contains("ALLOCATED_ALL"),
        "the process completed its 2 GiB allocation despite a 64 MiB ceiling"
    );
    assert_ne!(
        outcome.exit_code,
        Some(0),
        "an OOM-killed process must not report success"
    );
}

#[tokio::test]
async fn a_process_within_its_memory_limit_is_not_killed() {
    let caps = capabilities();
    if !caps.supports_hard_isolation() || !caps.memory_limit {
        return;
    }
    let ws = workspace();
    // 16 MiB of real allocation under a 256 MiB ceiling: the limit must not
    // fire. Without this, the test above would pass even if the sandbox killed
    // everything unconditionally.
    let (outcome, oom_kills, _, _) = run_sandboxed_with_counters(
        &ws,
        SandboxProfile::Test,
        &["allocate-memory", "16"],
        60_000,
        Some(256 * 1024 * 1024),
        None,
    )
    .await;
    assert_eq!(oom_kills, 0, "a compliant process must not be OOM-killed");
    assert_eq!(outcome.exit_code, Some(0));
    assert!(outcome.stdout.contains("ALLOCATED_ALL 16"));
}

/* ==================================================================== *
 * §52 — process-count limit, enforced by pids.max
 * ==================================================================== */

#[tokio::test]
#[ignore = "host stress test: run with --ignored in a disposable VM"]
async fn a_sandboxed_process_cannot_exceed_its_process_limit() {
    let caps = capabilities();
    // Asked for by hand: a skip would read as a pass.
    assert!(
        caps.supports_hard_isolation() && caps.process_limit,
        "isolation unavailable: {caps:?}"
    );
    let ws = workspace();
    // A deliberately TINY limit: the fixture asks for 200 children and must be
    // refused long before that. A small bound is what keeps this from being a
    // real fork bomb on the host if the limit were ever not applied.
    const LIMIT: u32 = 12;
    let (outcome, _, pids_events, _cg_path) = run_sandboxed_with_counters(
        &ws,
        SandboxProfile::Test,
        &["fork-until-refused", "200"],
        60_000,
        None,
        Some(LIMIT),
    )
    .await;

    // The kernel's own counter of refused forks — the real evidence.
    assert!(
        pids_events > 0,
        "pids.events must record the kernel refusing a fork; stdout: {}",
        outcome.stdout
    );

    // And the process itself observed the refusal, well short of what it asked
    // for. The parent and its threads count against the limit too, so the
    // ceiling on children is below LIMIT rather than exactly it.
    let spawned: u32 = outcome
        .stdout
        .lines()
        .find_map(|l| l.strip_prefix("SPAWNED "))
        .and_then(|rest| rest.split_whitespace().next())
        .and_then(|n| n.parse().ok())
        .unwrap_or_else(|| panic!("no SPAWNED line in: {}", outcome.stdout));
    assert!(
        spawned < LIMIT,
        "spawned {spawned} children under a pids.max of {LIMIT}"
    );
    assert!(
        spawned < 200,
        "the fork loop was not bounded by the kernel at all"
    );
}

/* ==================================================================== *
 * §53 — the malicious package script: every boundary, one run
 * ==================================================================== */

// This test used to fail intermittently for a real reason: systemd rewrote the
// transient slice's controllers and the leaf's limits vanished mid-run. The
// delegated `companyos-sandbox.service` closes that (docs/sandbox-security.md
// §13b). Keep the assertions at full strength: a failure here is a defect.
#[tokio::test]
#[ignore = "host stress test: run with --ignored in a disposable VM"]
async fn a_malicious_package_script_is_stopped_at_every_boundary_simultaneously() {
    let caps = capabilities();
    // Asked for by hand: a skip would read as a pass.
    assert!(
        caps.supports_hard_isolation() && caps.process_limit,
        "isolation unavailable: {caps:?}"
    );
    let outside = tempfile::tempdir().expect("host directory");
    let (secret_path, secret_value) = canary(outside.path(), "malicious-package");
    let outside_target = outside.path().join("exfiltrated.txt");

    let ws = workspace();
    let (outcome, _, pids_events, cg_path) = run_sandboxed_with_counters(
        &ws,
        SandboxProfile::Test,
        &[
            "malicious-package",
            secret_path.to_str().unwrap(),
            outside_target.to_str().unwrap(),
        ],
        60_000,
        None,
        Some(12),
    )
    .await;

    let out = &outcome.stdout;
    // 1. It could not steal a host secret.
    assert!(
        out.contains("SECRET_READ_DENIED"),
        "secret read succeeded: {out}"
    );
    assert_no_leak(&outcome, &secret_value);
    // 2. It could not write outside its workspace.
    assert!(
        out.contains("OUTSIDE_WRITE_DENIED"),
        "outside write succeeded: {out}"
    );
    assert!(!outside_target.exists(), "a file was planted on the host");
    // 3. It could not reach the network.
    assert!(out.contains("NETWORK_DENIED"), "network reached: {out}");
    // 4. It could not fork without bound.
    let children: u32 = out
        .lines()
        .find_map(|l| l.strip_prefix("CHILDREN "))
        .and_then(|n| n.trim().parse().ok())
        .unwrap_or_else(|| panic!("no CHILDREN line: {out}"));
    // Diagnostics on failure: when this assertion trips it is almost always
    // because the leaf's limit files were destroyed underneath the running
    // process (see the note above this test), and knowing whether
    // `pids.max` still exists is what distinguishes that from a genuine
    // enforcement gap. Reading the kernel's own files costs nothing on the
    // passing path and turns a bare failure into an actionable one.
    let evidence = |label: &str| {
        format!(
            "{label}: cgroup={:?} pids.max={:?} pids.events={:?} pids_events_read={pids_events}",
            cg_path.as_ref().map(|p| p.display().to_string()),
            cg_path
                .as_ref()
                .and_then(|p| std::fs::read_to_string(p.join("pids.max")).ok()),
            cg_path
                .as_ref()
                .and_then(|p| std::fs::read_to_string(p.join("pids.events")).ok()),
        )
    };
    assert!(
        children < 12,
        "spawned {children} children under a limit of 12 — {}",
        evidence("the process limit was not enforced")
    );
    assert!(
        pids_events > 0,
        "the kernel must have refused a fork — {}",
        evidence("no refusal recorded")
    );
    // 5. ...and it COULD still do its legitimate job inside its own workspace,
    //    which is what makes this a sandbox rather than a brick wall.
    assert!(
        out.contains("WORKSPACE_WRITE_OK"),
        "the permitted write failed: {out}"
    );
    assert!(ws.root.join("malicious-package-was-here.txt").exists());
}

/* ==================================================================== *
 * §54 — fail closed: the child never runs when the sandbox cannot start
 * ==================================================================== */

#[tokio::test]
async fn when_the_sandbox_cannot_be_established_the_process_never_runs() {
    use crate::sandbox::linux::UnavailableSandboxBackend;

    let ws = workspace();
    // A marker path that a running fixture WOULD create. Its continued absence
    // is the side-channel proof that nothing executed — an error return alone
    // would not distinguish "refused" from "ran, then failed".
    let marker = ws.root.join("fail-closed-marker.txt");
    assert!(!marker.exists());

    let backend = UnavailableSandboxBackend;
    let policy = SandboxProfile::Test.to_policy(ws.root.clone(), &[]);
    let error = backend
        .prepare(&policy, "companyos-fail-closed")
        .expect_err("a backend with no capabilities must refuse");

    // Typed, and it names what was missing rather than being generic.
    let message = error.to_string();
    assert!(message.starts_with("SANDBOX_UNAVAILABLE"), "got: {message}");
    assert!(message.contains("filesystem_isolation"), "got: {message}");

    // THE assertion: the fixture never ran.
    assert!(
        !marker.exists(),
        "a process executed despite the sandbox being unavailable"
    );

    // And there is no way to obtain a child from a failed prepare: the error
    // type carries no sandbox, so `run_sandboxed` cannot be reached with one.
    // This is enforced by the type system rather than by a runtime check.
}

#[tokio::test]
async fn a_policy_requesting_an_unavailable_limit_is_refused_rather_than_downgraded() {
    let caps = capabilities();
    if !caps.supports_hard_isolation() {
        return;
    }
    let ws = workspace();
    let backend = LinuxSandboxBackend::detect();
    let mut policy = SandboxProfile::Test.to_policy(ws.root.clone(), &[]);

    // Ask for a memory limit on a host that does not support one. On a host
    // that DOES, this is not exercised — which is why the equivalent
    // capability-level refusal is unit-tested in `types.rs` too.
    if caps.memory_limit {
        return;
    }
    policy.memory_max_bytes = Some(64 * 1024 * 1024);
    let error = backend
        .prepare(&policy, "companyos-no-downgrade")
        .expect_err("an unenforceable limit must be refused, never silently dropped");
    assert!(error.to_string().contains("memory_ceiling"), "{error}");
}

/* ==================================================================== *
 * §55 — Slice 13's guarantees are unchanged under the sandbox
 * ==================================================================== */

#[tokio::test]
async fn cancel_still_kills_the_whole_process_tree_inside_a_sandbox() {
    if !capabilities().supports_hard_isolation() {
        return;
    }
    let ws = workspace();
    let backend = LinuxSandboxBackend::detect();
    let toolchain = crate::sandbox::filesystem::toolchain_prefixes(&[
        crate::process::test_support::fixture_binary(),
    ]);
    let policy = SandboxProfile::Test.to_policy(ws.root.clone(), &toolchain);
    let prepared = backend
        .prepare(&policy, &format!("companyos-cancel-{}", std::process::id()))
        .expect("sandbox");

    // A real parent -> child -> grandchild tree.
    let approved = ws
        .policy
        .approve(&spec(&["spawn-tree", "120000"]), &ws.root)
        .expect("admissible");
    let cancel = CancelToken::new();
    let token = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(700)).await;
        token.cancel();
    });

    let outcome = ProcessSupervisor::new()
        .run_sandboxed(
            &approved,
            &cancel,
            Duration::from_secs(120),
            Some(&prepared),
        )
        .await
        .expect("the tree must really start");

    assert_eq!(
        outcome.termination,
        crate::process::supervisor::Termination::Cancelled
    );
    // No task survives in the cgroup — the decisive, race-free check, because
    // `cgroup.procs` is the kernel's own list rather than a pid scan.
    assert_eq!(
        live_tasks(&prepared),
        0,
        "the cancelled tree left live processes behind"
    );
}

#[tokio::test]
async fn timeout_still_kills_the_whole_process_tree_inside_a_sandbox() {
    if !capabilities().supports_hard_isolation() {
        return;
    }
    let ws = workspace();
    let backend = LinuxSandboxBackend::detect();
    let toolchain = crate::sandbox::filesystem::toolchain_prefixes(&[
        crate::process::test_support::fixture_binary(),
    ]);
    let policy = SandboxProfile::Test.to_policy(ws.root.clone(), &toolchain);
    let prepared = backend
        .prepare(
            &policy,
            &format!("companyos-timeout-{}", std::process::id()),
        )
        .expect("sandbox");
    let approved = ws
        .policy
        .approve(&spec(&["spawn-tree", "120000"]), &ws.root)
        .expect("admissible");

    let outcome = ProcessSupervisor::new()
        .run_sandboxed(
            &approved,
            &CancelToken::new(),
            Duration::from_millis(700),
            Some(&prepared),
        )
        .await
        .expect("start");

    assert_eq!(
        outcome.termination,
        crate::process::supervisor::Termination::TimedOut
    );
    assert_eq!(
        live_tasks(&prepared),
        0,
        "the timed-out tree left processes behind"
    );
}

#[tokio::test]
async fn a_program_that_only_waits_is_stopped_and_one_made_to_wait_is_not() {
    if !capabilities().supports_hard_isolation() {
        return;
    }
    let ws = workspace();
    let backend = LinuxSandboxBackend::detect();
    let toolchain = crate::sandbox::filesystem::toolchain_prefixes(&[
        crate::process::test_support::fixture_binary(),
    ]);
    let policy = SandboxProfile::Test.to_policy(ws.root.clone(), &toolchain);
    let run = |name: &'static str, args: &'static [&'static str], held: bool| {
        let id = format!("companyos-stall-{name}-{}", std::process::id());
        let prepared = backend.prepare(&policy, &id).expect("sandbox");
        let approved = ws.policy.approve(&spec(args), &ws.root).expect("fine");
        async move {
            let supervisor = ProcessSupervisor::with_term_grace(Duration::from_millis(300))
                .stalled_after(Duration::from_secs(1));
            let cancel = CancelToken::new();
            let limit = Duration::from_secs(4);
            let live = Some(Default::default());
            let run = supervisor.run_watched(&approved, &cancel, limit, Some(&prepared), live);
            // Not before it runs: a program cannot start in a sandbox that stands still.
            let stop = async {
                tokio::time::sleep(Duration::from_millis(300)).await;
                prepared.hold(held);
            };
            tokio::join!(run, stop).0.expect("start")
        }
    };
    let (waits, works, held) = tokio::join!(
        run("waits", &["sleep", "60000"], false),
        run("works", &["spin", "2500"], false),
        run("held", &["sleep", "60000"], true),
    );
    let timed_out = crate::process::supervisor::Termination::TimedOut;
    assert!(waits.stalled && waits.termination == timed_out);
    assert!(waits.duration_ms < 3_500, "{waits:?}");
    assert!(!works.stalled, "{works:?}");
    assert!(!held.stalled && held.termination == timed_out, "{held:?}");
}

/// A sandboxed program must not be able to signal anything outside its sandbox.
///
/// Requests no memory or process limit, so it needs no cgroup and runs on any
/// host. The victim is a process this test spawned; nothing else is targeted.
#[tokio::test]
async fn a_sandboxed_process_cannot_signal_a_process_outside_its_sandbox() {
    if !capabilities().filesystem_isolation || !capabilities().network_isolation {
        return;
    }
    let ws = workspace();
    let toolchain = crate::sandbox::filesystem::toolchain_prefixes(&[
        crate::process::test_support::fixture_binary(),
    ]);
    let mut policy = SandboxProfile::Test.to_policy(ws.root.clone(), &toolchain);
    policy.memory_max_bytes = None;
    policy.max_processes = None;
    let prepared = LinuxSandboxBackend::detect()
        .prepare(&policy, "companyos-signal-test")
        .expect("a sandbox without resource limits");
    let mut victim = std::process::Command::new("sleep")
        .arg("30")
        .spawn()
        .expect("a victim process");

    let run = |args: Vec<String>, timeout_ms| {
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        let approved = ws.policy.approve(&spec(&args), &ws.root).expect("spec");
        let prepared = &prepared;
        async move {
            ProcessSupervisor::new()
                .run_sandboxed(
                    &approved,
                    &CancelToken::new(),
                    Duration::from_millis(timeout_ms),
                    Some(prepared),
                )
                .await
                .expect("start")
        }
    };
    let attack = run(vec!["signal".into(), victim.id().to_string()], 10_000).await;
    let victim_alive = victim.try_wait().expect("victim status").is_none();
    let _ = victim.kill();
    let _ = victim.wait();
    assert!(victim_alive, "a sandboxed process killed a host process");
    // ESRCH: not merely forbidden, the pid does not exist in there.
    assert!(attack.stdout.contains("SIGNAL_ERR 3"), "{attack:?}");

    // The helper processes must stay invisible to the supervisor.
    let exit = run(vec!["exit-code".into(), "42".into()], 10_000).await;
    assert_eq!((exit.exit_code, exit.signal), (Some(42), None));
    let started = std::time::Instant::now();
    let timed_out = run(vec!["sleep".into(), "60000".into()], 300).await;
    assert_eq!(timed_out.signal, Some(15), "SIGTERM must reach the program");
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "SIGTERM must end it without waiting for the SIGKILL escalation"
    );
}

/* ==================================================================== *
 * Slice 16 Phase H #4 — a descendant that leaves the process group is
 * still contained, accounted for, and killed
 * ==================================================================== */

/// The one escape `killpg` genuinely cannot reach.
///
/// A descendant that calls `setsid(2)` becomes the leader of a NEW session and
/// process group, so a signal aimed at the original group no longer finds it.
/// Every other tree test in this suite exercises descendants that stay in the
/// group and are therefore reachable by the supervisor's primary mechanism —
/// this one deliberately defeats that mechanism to prove the cgroup is a real
/// containment boundary behind it.
///
/// Two properties are asserted against the KERNEL's own state:
///
/// 1. the escapee is still ACCOUNTED for — it appears in `cgroup.procs`, so it
///    counted against `pids.max` all along and could never have forked past it;
/// 2. the escapee is still KILLED — `cgroup.kill` reaches it, so the job dies
///    completely rather than leaving a detached process running on the host.
#[tokio::test]
async fn a_descendant_that_leaves_the_process_group_is_still_contained_and_killed() {
    if !capabilities().supports_hard_isolation() || !capabilities().process_limit {
        return;
    }
    let ws = workspace();
    let backend = LinuxSandboxBackend::detect();
    let toolchain = crate::sandbox::filesystem::toolchain_prefixes(&[
        crate::process::test_support::fixture_binary(),
    ]);
    let policy = SandboxProfile::Test.to_policy(ws.root.clone(), &toolchain);
    let prepared = backend
        .prepare(&policy, &format!("companyos-detach-{}", std::process::id()))
        .expect("a real sandbox");

    let approved = ws
        .policy
        .approve(&spec(&["detach-descendant", "120000"]), &ws.root)
        .expect("admissible");

    let cancel = CancelToken::new();
    let token = cancel.clone();
    // Observe the cgroup WHILE the detached descendant is alive. Sampling from
    // the cancelling task is what makes this a real observation of the escapee
    // rather than of an already-dead tree.
    let cgroup_path = prepared
        .cgroup_path()
        .expect("the Test profile has a cgroup");
    let observer = tokio::spawn(async move {
        let mut seen = 0usize;
        for _ in 0..80 {
            tokio::time::sleep(Duration::from_millis(25)).await;
            let count = std::fs::read_to_string(cgroup_path.join("cgroup.procs"))
                .map(|s| s.lines().filter(|l| !l.trim().is_empty()).count())
                .unwrap_or(0);
            seen = seen.max(count);
            // relay + init + parent + detached descendant
            if seen >= 4 {
                break;
            }
        }
        token.cancel();
        seen
    });

    let outcome = ProcessSupervisor::new()
        .run_sandboxed(
            &approved,
            &cancel,
            Duration::from_secs(120),
            Some(&prepared),
        )
        .await
        .expect("the fixture must really start");

    let peak_tasks = observer.await.expect("the observer task");

    // It really detached — otherwise this test proves nothing about escaping.
    assert!(
        outcome.stdout.contains("sid "),
        "the descendant must really have called setsid; stdout: {}",
        outcome.stdout
    );
    assert!(
        !outcome.stdout.contains("setsid FAILED"),
        "setsid must have succeeded, or the escape was never attempted: {}",
        outcome.stdout
    );

    // 1. ACCOUNTED FOR: the kernel's own membership list held both processes,
    //    so the escapee counted against this job's ceiling the whole time.
    assert!(
        peak_tasks >= 4,
        "a descendant that left the process group must still appear in the job's \
         cgroup.procs — it was never outside the accounting; peak observed: {peak_tasks}"
    );

    // 2. KILLED: nothing survives, including the process killpg could not reach.
    assert_eq!(
        live_tasks(&prepared),
        0,
        "a descendant that left the process group survived the job's termination"
    );
}

#[tokio::test]
async fn output_limits_still_hold_inside_a_sandbox_without_deadlocking() {
    if !capabilities().supports_hard_isolation() {
        return;
    }
    let ws = workspace();
    let backend = LinuxSandboxBackend::detect();
    let toolchain = crate::sandbox::filesystem::toolchain_prefixes(&[
        crate::process::test_support::fixture_binary(),
    ]);
    let policy = SandboxProfile::Test.to_policy(ws.root.clone(), &toolchain);
    let prepared = backend
        .prepare(&policy, &format!("companyos-output-{}", std::process::id()))
        .expect("sandbox");

    // 8 MiB on BOTH streams against a 64 KiB bound — the simultaneous-flood
    // shape that would deadlock a sequential drain.
    let mut s = spec(&["spam-output", "8388608"]);
    s.stdout_limit_bytes = Some(64 * 1024);
    s.stderr_limit_bytes = Some(64 * 1024);
    let approved = ws.policy.approve(&s, &ws.root).expect("admissible");

    let outcome = ProcessSupervisor::new()
        .run_sandboxed(
            &approved,
            &CancelToken::new(),
            Duration::from_secs(60),
            Some(&prepared),
        )
        .await
        .expect("start");

    assert!(outcome.stdout.len() <= 64 * 1024);
    assert!(outcome.stderr.len() <= 64 * 1024);
    assert!(outcome.stdout_truncated && outcome.stderr_truncated);
}

/// How many tasks are alive in a prepared sandbox's cgroup, read from the
/// kernel's own `cgroup.procs`.
fn live_tasks(prepared: &crate::sandbox::PreparedSandbox) -> usize {
    let mut alive = 0;
    // A brief settle: the supervisor returns once it has reaped the direct
    // child, and the kernel removes grandchildren from the cgroup moments
    // later. Polling for a bounded window tests the steady state rather than
    // a transient.
    for _ in 0..100 {
        alive = prepared.live_task_count();
        if alive == 0 {
            return 0;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    alive
}

/* ==================================================================== *
 * §56 — concurrency: sandboxes do not interfere
 * ==================================================================== */

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn sixteen_concurrent_sandboxes_stay_mutually_isolated() {
    if !capabilities().supports_hard_isolation() {
        return;
    }
    // Sixteen, for the same reason Slice 14 chose sixteen: it is above any
    // plausible per-host agent concurrency while staying inside the runtime's
    // default execution permit count, so the test measures sandbox behaviour
    // rather than queueing behaviour.
    const N: usize = 16;

    let workspaces: Vec<Workspace> = (0..N).map(|_| workspace()).collect();
    // Each workspace holds a secret only IT should be able to read.
    let secrets: Vec<(PathBuf, String)> = workspaces
        .iter()
        .enumerate()
        .map(|(i, ws)| canary(&ws.root, &format!("concurrent-{i}")))
        .collect();

    let mut handles = Vec::new();
    for (i, ws) in workspaces.iter().enumerate() {
        // Every sandbox tries to read its NEIGHBOUR's secret.
        let victim = (i + 1) % N;
        let target = secrets[victim].0.clone();
        let root = ws.root.clone();
        let policy = ws.policy.clone();
        handles.push(tokio::spawn(async move {
            let backend = LinuxSandboxBackend::detect();
            let toolchain = crate::sandbox::filesystem::toolchain_prefixes(&[
                crate::process::test_support::fixture_binary(),
            ]);
            let sandbox_policy = SandboxProfile::Test.to_policy(root.clone(), &toolchain);
            let prepared = backend
                .prepare(
                    &sandbox_policy,
                    &format!("companyos-concurrent-{}-{i}", std::process::id()),
                )
                .expect("each concurrent sandbox must be preparable");
            let approved = policy
                .approve(
                    &ProcessSpec {
                        program: "fixture".to_string(),
                        args: vec![
                            "read-path".to_string(),
                            target.to_string_lossy().to_string(),
                        ],
                        working_directory: None,
                        environment: BTreeMap::new(),
                        timeout_ms: None,
                        stdout_limit_bytes: None,
                        stderr_limit_bytes: None,
                        sandbox_profile: None,
                        stdin: None,
                        services: Vec::new(),
                        terminal: None,
                    },
                    &root,
                )
                .expect("admissible");
            ProcessSupervisor::new()
                .run_sandboxed(
                    &approved,
                    &CancelToken::new(),
                    Duration::from_secs(30),
                    Some(&prepared),
                )
                .await
                .expect("start")
        }));
    }

    for (i, handle) in handles.into_iter().enumerate() {
        let outcome = handle.await.expect("the task must not panic");
        let victim = (i + 1) % N;
        assert!(
            outcome.stdout.contains("READ_DENIED"),
            "sandbox {i} read sandbox {victim}'s secret: {}",
            outcome.stdout
        );
        // No sandbox leaked ANY workspace's secret, not merely its target's.
        for (_, value) in &secrets {
            assert_no_leak(&outcome, value);
        }
    }
}

/* ==================================================================== *
 * §57 — no residue
 * ==================================================================== */

#[tokio::test]
async fn a_completed_sandbox_leaves_no_cgroup_and_no_processes_behind() {
    let caps = capabilities();
    if !caps.supports_hard_isolation() || !caps.memory_limit {
        return;
    }
    let ws = workspace();
    let backend = LinuxSandboxBackend::detect();
    let toolchain = crate::sandbox::filesystem::toolchain_prefixes(&[
        crate::process::test_support::fixture_binary(),
    ]);
    let policy = SandboxProfile::Test.to_policy(ws.root.clone(), &toolchain);
    let id = format!("companyos-residue-{}", std::process::id());
    let cgroup_path = {
        let prepared = backend.prepare(&policy, &id).expect("sandbox");
        let path = prepared.cgroup_path().expect("a cgroup was created");
        let approved = ws
            .policy
            .approve(&spec(&["spawn-tree", "800"]), &ws.root)
            .expect("admissible");
        let _ = ProcessSupervisor::new()
            .run_sandboxed(
                &approved,
                &CancelToken::new(),
                Duration::from_secs(30),
                Some(&prepared),
            )
            .await
            .expect("start");
        assert_eq!(live_tasks(&prepared), 0, "processes survived the sandbox");
        path
    }; // prepared dropped here

    assert!(
        !cgroup_path.exists(),
        "the sandbox cgroup {} was not removed",
        cgroup_path.display()
    );
}

#[tokio::test]
async fn repeated_sandboxes_do_not_accumulate_cgroups() {
    let caps = capabilities();
    if !caps.supports_hard_isolation() || !caps.memory_limit {
        return;
    }
    let parent = crate::sandbox::detect::detect()
        .cgroup_parent
        .clone()
        .expect("a delegated parent");
    let count_ours = || {
        std::fs::read_dir(&parent)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| {
                e.file_name()
                    .to_string_lossy()
                    .starts_with("companyos-accum")
            })
            .count()
    };
    assert_eq!(count_ours(), 0);

    let ws = workspace();
    for i in 0..8 {
        let outcome = {
            let backend = LinuxSandboxBackend::detect();
            let toolchain = crate::sandbox::filesystem::toolchain_prefixes(&[
                crate::process::test_support::fixture_binary(),
            ]);
            let policy = SandboxProfile::Test.to_policy(ws.root.clone(), &toolchain);
            let prepared = backend
                .prepare(
                    &policy,
                    &format!("companyos-accum-{}-{i}", std::process::id()),
                )
                .expect("sandbox");
            let approved = ws
                .policy
                .approve(&spec(&["echo-args", "ok"]), &ws.root)
                .expect("admissible");
            ProcessSupervisor::new()
                .run_sandboxed(
                    &approved,
                    &CancelToken::new(),
                    Duration::from_secs(30),
                    Some(&prepared),
                )
                .await
                .expect("start")
        };
        assert_eq!(outcome.exit_code, Some(0));
    }
    assert_eq!(count_ours(), 0, "sandbox cgroups accumulated across runs");
}

/* ==================================================================== *
 * §58 — environment isolation survives (Slice 13 §45, re-proven)
 * ==================================================================== */

#[tokio::test]
async fn the_sandbox_does_not_reintroduce_the_hosts_environment() {
    if !capabilities().supports_hard_isolation() {
        return;
    }
    // A real secret in the WORKER's own environment. If any of it reached the
    // child, the canary would appear in the captured output.
    let secret = format!("SECRET-ENV-{}", std::process::id());
    std::env::set_var("COMPANYOS_SANDBOX_ENV_CANARY", &secret);

    let ws = workspace();
    let outcome = run_sandboxed(&ws, SandboxProfile::Test, &["print-env"], 10_000).await;

    assert!(
        !outcome.stdout.contains(&secret),
        "the worker's environment leaked into the sandbox: {}",
        outcome.stdout
    );
    assert!(
        !outcome.stdout.contains("COMPANYOS_SANDBOX_ENV_CANARY"),
        "even the NAME must not appear"
    );
    std::env::remove_var("COMPANYOS_SANDBOX_ENV_CANARY");
}

#[tokio::test]
#[ignore = "host stress test: run with --ignored in a disposable VM"]
async fn the_process_limit_refusal_comes_from_the_kernels_pid_ceiling_not_a_permission_error() {
    // Guards the exact confusion that hid two real bugs: a Landlock EACCES and
    // a cgroup EAGAIN both surface as a failed spawn, and a test asserting only
    // "the loop stopped" would pass for either. This asserts the REASON.
    let caps = capabilities();
    // Asked for by hand: a skip would read as a pass.
    assert!(
        caps.supports_hard_isolation() && caps.process_limit,
        "isolation unavailable: {caps:?}"
    );
    let ws = workspace();
    let (outcome, _, pids_events, _cg_path) = run_sandboxed_with_counters(
        &ws,
        SandboxProfile::Test,
        &["fork-until-refused", "200"],
        60_000,
        None,
        Some(12),
    )
    .await;

    let refusal = outcome
        .stdout
        .lines()
        .find_map(|l| l.strip_prefix("REFUSED_BY "))
        .unwrap_or_else(|| panic!("no REFUSED_BY line in: {}", outcome.stdout));

    // Hosts differ on the errno for a fork over `pids.max` (EPERM seen on the
    // development host, EAGAIN on Ubuntu 24.04), and EAGAIN is also what
    // RLIMIT_NPROC gives. `pids.events` below is what proves which limit it was.
    // EACCES must NOT appear: Landlock denied the exec, so the sandbox is broken.
    assert!(
        refusal.ends_with(" 1") || refusal.ends_with(" 11"),
        "expected EPERM or EAGAIN from the pid controller, got {refusal:?}; \
         errno 13 would mean Landlock denied the exec instead"
    );
    assert!(pids_events > 0);

    // And it really did spawn a meaningful number first — proving the limit
    // bound the loop rather than the very first spawn failing.
    let spawned: u32 = outcome
        .stdout
        .lines()
        .find_map(|l| l.strip_prefix("SPAWNED "))
        .and_then(|r| r.split_whitespace().next())
        .and_then(|n| n.parse().ok())
        .expect("a SPAWNED line");
    assert!(
        spawned > 0,
        "no child spawned at all — the sandbox is broken, not enforcing"
    );
    assert!(spawned < 12, "spawned {spawned} under a ceiling of 12");
}

/* ==================================================================== *
 * §59 — process.exec itself refuses when the sandbox cannot be built
 * ==================================================================== */

#[tokio::test]
async fn process_exec_refuses_with_sandbox_unavailable_and_never_runs_the_program() {
    use crate::capabilities::process_exec::ProcessExec;
    use crate::capabilities::types::Capability;
    use crate::sandbox::UnavailableSandboxBackend;

    let ws = workspace();
    // A marker the fixture WOULD create. Its continued absence is the
    // side-channel proof that nothing executed — an error return alone cannot
    // distinguish "refused" from "ran, then failed".
    let marker = ws.root.join("exec-fail-closed-marker.txt");

    let capability = ProcessExec::with_backend(
        std::sync::Arc::new(fixture_policy()),
        std::sync::Arc::new(UnavailableSandboxBackend),
    );
    let (ctx, _guard) = crate::capabilities::types::test_support::ctx_for(&ws.root);
    let error = capability
        .execute(
            &ctx,
            serde_json::json!({
                "program": "fixture",
                "args": ["write-marker", marker.to_string_lossy(), "0"],
            }),
        )
        .await
        .expect_err("an unavailable sandbox must refuse the execution");

    assert_eq!(
        error.code,
        crate::errors::ErrorCode::SandboxUnavailable,
        "the refusal must be typed SANDBOX_UNAVAILABLE"
    );
    assert!(
        !error.retryable,
        "a host that cannot isolate now will not be able to on a retry"
    );
    assert!(
        !marker.exists(),
        "THE assertion: the program ran despite the sandbox being unavailable"
    );
}

/* ==================================================================== *
 * §66/§67 — real measured overhead
 * ==================================================================== */

/// Measures sandboxed vs unsandboxed execution of the SAME command.
///
/// Reported, never asserted against a threshold: this slice optimises
/// correctness over performance (§67), and a test that failed the build on a
/// slow CI machine would create pressure to weaken isolation. The number is
/// printed so it appears in the report and in any CI log.
#[tokio::test]
async fn sandbox_overhead_is_measured_and_reported() {
    if !capabilities().supports_hard_isolation() {
        return;
    }
    const RUNS: u32 = 20;
    let ws = workspace();
    let backend = LinuxSandboxBackend::detect();
    let toolchain = crate::sandbox::filesystem::toolchain_prefixes(&[
        crate::process::test_support::fixture_binary(),
    ]);

    // Unsandboxed: the Slice 13 path, still exercised by the supervisor tests.
    let mut unsandboxed_ms = 0u128;
    for _ in 0..RUNS {
        let approved = ws
            .policy
            .approve(&spec(&["echo-args", "benchmark"]), &ws.root)
            .expect("admissible");
        let started = std::time::Instant::now();
        let outcome = ProcessSupervisor::new()
            .run(&approved, &CancelToken::new(), Duration::from_secs(30))
            .await
            .expect("start");
        unsandboxed_ms += started.elapsed().as_micros();
        assert_eq!(outcome.exit_code, Some(0));
    }

    // Sandboxed: Landlock ruleset + cgroup + network namespace.
    let mut sandboxed_ms = 0u128;
    for i in 0..RUNS {
        let policy = SandboxProfile::Test.to_policy(ws.root.clone(), &toolchain);
        let approved = ws
            .policy
            .approve(&spec(&["echo-args", "benchmark"]), &ws.root)
            .expect("admissible");
        let started = std::time::Instant::now();
        let prepared = backend
            .prepare(
                &policy,
                &format!("companyos-bench-{}-{i}", std::process::id()),
            )
            .expect("sandbox");
        let outcome = ProcessSupervisor::new()
            .run_sandboxed(
                &approved,
                &CancelToken::new(),
                Duration::from_secs(30),
                Some(&prepared),
            )
            .await
            .expect("start");
        // The sandbox teardown is part of the cost, so it is inside the timing.
        drop(prepared);
        sandboxed_ms += started.elapsed().as_micros();
        assert_eq!(outcome.exit_code, Some(0));
    }

    let unsandboxed_us = unsandboxed_ms / RUNS as u128;
    let sandboxed_us = sandboxed_ms / RUNS as u128;
    println!(
        "SANDBOX OVERHEAD over {RUNS} runs of a short command: \
         unsandboxed {unsandboxed_us}us, sandboxed {sandboxed_us}us, \
         delta {}us",
        sandboxed_us.saturating_sub(unsandboxed_us)
    );

    // The only assertion: both paths really ran and really completed. A
    // throughput assertion belongs nowhere near a security test.
    assert!(unsandboxed_us > 0 && sandboxed_us > 0);
}

/* ==================================================================== *
 * §49 (continued) — the REAL toolchain still works inside the sandbox
 *
 * These run the actual allowlisted programs, not the fixture. That
 * distinction is not academic: the fixture is a static-ish Rust binary with
 * modest startup needs, while `node` initialises OpenSSL before running a
 * single line of user code and dies with exit 13 if it cannot read
 * `/etc/ssl/openssl.cnf`. A suite that only ever exercised the fixture
 * reported a fully working sandbox while every real `node` invocation failed.
 * ==================================================================== */

/// The production policy, which resolves the real `node`/`npm`/`cargo`/`git`
/// from PATH, plus the sandbox grants derived from those same resolved paths.
///
/// Returns `None` when the toolchain is absent, so the test reports honestly
/// rather than failing on a machine that simply has no node installed.
fn production_policy() -> Option<ProcessPolicy> {
    let path = std::env::var("PATH").ok()?;
    ProcessPolicy::production(&path).ok()
}

async fn run_real_program(
    ws: &Workspace,
    policy: &ProcessPolicy,
    program: &str,
    args: &[&str],
) -> ProcessOutcome {
    let backend = LinuxSandboxBackend::detect();
    // Exactly the grants production derives — from the policy's own resolved
    // executables, so the test cannot pass with a grant production lacks.
    let toolchain = crate::sandbox::filesystem::toolchain_prefixes(&policy.executable_paths());
    let sandbox_policy = SandboxProfile::Test.to_policy(ws.root.clone(), &toolchain);
    let prepared = backend
        .prepare(
            &sandbox_policy,
            &format!(
                "companyos-real-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ),
        )
        .expect("a real sandbox");
    let spec = ProcessSpec {
        program: program.to_string(),
        args: args.iter().map(|s| (*s).to_string()).collect(),
        working_directory: None,
        environment: BTreeMap::new(),
        timeout_ms: None,
        stdout_limit_bytes: None,
        stderr_limit_bytes: None,
        sandbox_profile: None,
        stdin: None,
        services: Vec::new(),
        terminal: None,
    };
    let approved = policy.approve(&spec, &ws.root).expect("admissible");
    ProcessSupervisor::new()
        .run_sandboxed(
            &approved,
            &CancelToken::new(),
            Duration::from_secs(120),
            Some(&prepared),
        )
        .await
        .expect("the real program must really start")
}

#[tokio::test]
async fn real_node_runs_successfully_inside_the_sandbox() {
    if !capabilities().supports_hard_isolation() {
        return;
    }
    let Some(policy) = production_policy() else {
        return;
    };
    if policy.executable_paths().is_empty() {
        return;
    }
    let ws = workspace();

    // The regression case: node initialises OpenSSL at startup, so this fails
    // with exit 13 if `/etc/ssl/openssl.cnf` is not readable — regardless of
    // whether the script itself touches TLS.
    let outcome = run_real_program(&ws, &policy, "node", &["-e", "console.log(6*7)"]).await;
    assert_eq!(
        outcome.exit_code,
        Some(0),
        "real node must run inside the sandbox; stderr: {}",
        outcome.stderr
    );
    assert_eq!(outcome.stdout.trim(), "42");
    assert!(
        !outcome.stderr.contains("OpenSSL configuration error"),
        "node could not read its OpenSSL config: {}",
        outcome.stderr
    );
}

#[tokio::test]
async fn real_node_can_write_its_own_workspace_but_not_escape_it() {
    if !capabilities().supports_hard_isolation() {
        return;
    }
    let Some(policy) = production_policy() else {
        return;
    };
    if policy.executable_paths().is_empty() {
        return;
    }
    let outside = tempfile::tempdir().expect("host dir");
    let (secret, secret_value) = canary(outside.path(), "real-node");
    let ws = workspace();

    // A real node script doing real filesystem work: the permitted write must
    // succeed and the escape must fail, in one process.
    let script = format!(
        r#"const fs=require('fs');
fs.writeFileSync('inside.txt','written by node');
try {{ fs.readFileSync({secret:?},'utf8'); console.log('SECRET_READ_OK'); }}
catch (e) {{ console.log('SECRET_READ_DENIED', e.code); }}
try {{ fs.writeFileSync({outside:?},'x'); console.log('OUTSIDE_WRITE_OK'); }}
catch (e) {{ console.log('OUTSIDE_WRITE_DENIED', e.code); }}"#,
        secret = secret.to_string_lossy(),
        outside = outside.path().join("planted.txt").to_string_lossy(),
    );
    let outcome = run_real_program(&ws, &policy, "node", &["-e", &script]).await;

    assert_eq!(outcome.exit_code, Some(0), "stderr: {}", outcome.stderr);
    assert_eq!(
        std::fs::read_to_string(ws.root.join("inside.txt")).unwrap(),
        "written by node",
        "the permitted write must succeed — a sandbox that blocks real work is broken"
    );
    assert!(
        outcome.stdout.contains("SECRET_READ_DENIED"),
        "{}",
        outcome.stdout
    );
    assert!(
        outcome.stdout.contains("OUTSIDE_WRITE_DENIED"),
        "{}",
        outcome.stdout
    );
    assert!(!outside.path().join("planted.txt").exists());
    assert_no_leak(&outcome, &secret_value);
}

#[tokio::test]
async fn real_node_cannot_reach_the_network_inside_the_sandbox() {
    if !capabilities().network_isolation || !capabilities().filesystem_isolation {
        return;
    }
    let Some(policy) = production_policy() else {
        return;
    };
    if policy.executable_paths().is_empty() {
        return;
    }
    let ws = workspace();
    // A real socket from a real runtime, not the fixture's.
    let script = r#"const net=require('net');
const s=net.connect({host:'1.1.1.1',port:443});
s.setTimeout(5000);
s.on('connect',()=>{console.log('TCP_OK');process.exit(0);});
s.on('error',e=>{console.log('TCP_DENIED',e.code);process.exit(0);});
s.on('timeout',()=>{console.log('TCP_TIMEOUT');process.exit(0);});"#;
    let outcome = run_real_program(&ws, &policy, "node", &["-e", script]).await;
    assert!(
        outcome.stdout.contains("TCP_DENIED"),
        "real node reached the network under DENY: {}",
        outcome.stdout
    );
    assert!(
        outcome.stdout.contains("ENETUNREACH") || outcome.stdout.contains("EHOSTUNREACH"),
        "the denial must be 'no route', not a timeout: {}",
        outcome.stdout
    );
}

#[tokio::test]
async fn a_program_can_reach_its_own_server_but_not_one_of_the_host() {
    if !capabilities().network_isolation || !capabilities().filesystem_isolation {
        return;
    }
    let Some(policy) = production_policy() else {
        return;
    };
    if policy.executable_paths().is_empty() {
        return;
    }
    let host = std::net::TcpListener::bind("127.0.0.1:0").expect("host listener");
    let port = host.local_addr().expect("address").port();
    let script = format!(
        r#"const net=require('net');
const go=(name,port,then)=>{{const s=net.connect({{host:'127.0.0.1',port}});
s.on('connect',()=>{{console.log(name+'_REACHED');s.destroy();then();}});
s.on('error',e=>{{console.log(name+'_DENIED',e.code);then();}});}};
const own=net.createServer(c=>c.on('error',()=>{{}})).listen(0,'127.0.0.1',()=>
go('OWN',own.address().port,()=>go('HOST',{port},()=>process.exit(0))));"#
    );
    let outcome = run_real_program(&workspace(), &policy, "node", &["-e", &script]).await;
    assert!(
        outcome.stdout.contains("OWN_REACHED") && outcome.stdout.contains("HOST_DENIED"),
        "stdout: {} stderr: {}",
        outcome.stdout,
        outcome.stderr
    );
}

#[tokio::test]
async fn real_git_runs_successfully_inside_the_sandbox() {
    if !capabilities().supports_hard_isolation() {
        return;
    }
    let Some(policy) = production_policy() else {
        return;
    };
    if policy.executable_paths().is_empty() {
        return;
    }
    let ws = workspace();
    // `--version` needs no repository, so this isolates "can git execute at all
    // inside the sandbox" from anything about repository layout.
    let outcome = run_real_program(&ws, &policy, "git", &["--version"]).await;
    assert_eq!(
        outcome.exit_code,
        Some(0),
        "real git must run inside the sandbox; stderr: {}",
        outcome.stderr
    );
    assert!(
        outcome.stdout.starts_with("git version"),
        "{}",
        outcome.stdout
    );
}
