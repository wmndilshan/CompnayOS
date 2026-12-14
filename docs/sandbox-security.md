# Sandbox security — OS-enforced isolation for hostile code

**Phase D, Slice 15.** This document describes what the CompanyOS execution
runtime actually isolates, by which kernel mechanism, and — equally important —
what it does not.

There is no claim anywhere in this document that the runtime is "secure" or
"sandboxed" without saying against what. Every mitigation named here points at
the test that proves it. Everything unmitigated is listed as unmitigated.

---

## 1. What this closes

Slices 13 and 14 shipped supervised process execution with an honest limitation
stated in their own docs:

> Git/process execution is policy-constrained and supervised, but not yet
> OS-isolated against hostile code.

Concretely, before this slice a program on the executable allowlist ran with the
full ambient authority of the user running the worker. Policy decided **which**
program ran, from **where**, with **what** environment, for **how long**, and
with **how much** output. Nothing constrained what the program could then do: it
could read `~/.ssh/id_rsa`, write the main repository checkout, read another
CodingWorkspace's worktree, open a socket to anywhere, allocate until the host
swapped, or fork until the process table filled.

All six of those are now denied by the kernel, and each denial has an adversarial
test that really attempts the attack and asserts on what the kernel did.

---

## 2. Host capability investigation — what was measured

Every mechanism below was tested by running it, not by reading about it. The
measurements come from the development host: Ubuntu 22.04 userspace, kernel
`6.8.0-111-generic`, uid 1000, **no passwordless sudo**, not in a container
(`systemd-detect-virt` = `none`).

| Mechanism | Available? | Root needed? | Works unprivileged? | Testable? | Failure mode | What it actually protects |
|---|---|---|---|---|---|---|
| **Landlock LSM** | **Yes, ABI 4** | No | **Yes** | Yes | Refuses to create ruleset → sandbox refuses | Filesystem read/write/exec confinement |
| **Network namespace** | **Yes** | No (needs userns) | **Yes** | Yes | `unshare` fails → sandbox refuses | All network: TCP, UDP, DNS, raw |
| **User namespace** | **Yes** | No | **Yes** | Yes | `unshare` fails → sandbox refuses | Prerequisite for netns; grants no privilege (identity-mapped) |
| **cgroup v2 `memory.max`** | **Yes** | No (delegated) | **Yes** | Yes | Write fails → sandbox refuses if requested | Hard memory ceiling, kernel OOM kill |
| **cgroup v2 `pids.max`** | **Yes** | No (delegated) | **Yes** | Yes | Write fails → sandbox refuses if requested | Hard task ceiling, fork refused in kernel |
| **cgroup v2 `cpu.max`** | **No** | **Yes** | **No** | — | N/A — field not exposed | *(not implemented)* |
| **seccomp-BPF** | Yes (kernel) | No | Yes | Partially | — | *(deliberately not used — see §9)* |
| **bubblewrap** | Yes, 0.6.1 | No | Yes | Yes | — | *(evaluated and rejected — see §4)* |

### 2.1 Landlock — the sysfs probe was misleading

`/proc/sys/kernel/*landlock*` and `/sys/kernel/security/landlock` do **not**
exist on this kernel, which naively reads as "Landlock unavailable". That
conclusion is wrong. A real syscall-level probe —
`landlock_create_ruleset(NULL, 0, LANDLOCK_CREATE_RULESET_VERSION)` — returns
**4**, and `/sys/kernel/security/lsm` lists `landlock` among the active LSMs.

This is exactly why `sandbox/detect.rs` probes by *performing the operation*
rather than by reading a setting. A sysctl, a kernel config symbol and a version
number can all be true while the mechanism is still blocked by a seccomp policy,
an AppArmor profile or a container runtime.

### 2.2 cgroup delegation — and the bug that hid it

systemd ships `Delegate=pids memory` on `user@.service` (verified:
`/usr/lib/systemd/system/user@.service:24`). So under this uid's delegated
subtree, `memory.max` and `pids.max` are writable and `cpu.max` is not — the
`cpu` controller never appears in the children's interface files, and writing
`+cpu` to `cgroup.subtree_control` fails with `EPERM` because enabling a
controller requires write access to the **parent's** `subtree_control`, which is
root-owned.

A subtlety worth recording, because the first implementation got it wrong: the
worker's own cgroup is typically a *leaf scope* (e.g. an app scope under
`app.slice`) whose `cgroup.subtree_control` is **empty** and cannot be populated,
because cgroup v2's "no internal processes" rule forbids enabling controllers in
the subtree of a cgroup that holds live tasks — and that scope holds the worker
itself. A naive "walk up to the first writable directory" therefore finds a
parent whose children have no limit files at all, and reports *"this host cannot
enforce memory"* on a host that enforces it perfectly well one level up.
`resources.rs::find_delegated_parent` continues past a writable-but-
controllerless directory for exactly this reason.

**Deployment consequence:** CPU quota would require a one-line root change
(`Delegate=pids memory cpu` in a `user@.service` drop-in, plus a daemon reload).
That is documented in §10 as a prerequisite, *not* silently assumed — and until
it is made, no `cpuTimeMs` field exists to mislead anyone.

---

## 3. The mechanisms chosen

| Boundary | Mechanism | Enforced by |
|---|---|---|
| Filesystem | Landlock LSM (ABI 1–4) | Kernel; inherited across `exec`; irreversible |
| Network | Network namespace with no interfaces | Kernel; no route exists for any protocol |
| Memory | cgroup v2 `memory.max` + `memory.oom.group` | Kernel OOM killer |
| Processes | cgroup v2 `pids.max` | Kernel; `fork` refused before a task is created |

All four are applied **inside the existing supervisor's `pre_exec` hook**,
between `fork` and `exec`. The program that finally runs has never, for one
instruction, existed unconfined.

---

## 4. Why Landlock and not bubblewrap

`bwrap` works unprivileged on this host and genuinely confines a filesystem view
— this was verified with a real bind-mounted sandbox, not assumed. It was still
rejected, for a structural reason rather than a capability one.

Slice 13 established real process-group supervision: `setsid` makes the child a
group leader, `killpg` reaches the whole tree, `PR_SET_PDEATHSIG` covers a worker
crash, and the exit status the supervisor reports is the program's own. Inserting
`bwrap` as the direct child would put a **foreign process at the head of that
group**, so exit codes, signal attribution, and termination would all have to be
re-derived through it — replacing a tested mechanism with an untested one.

Landlock, cgroup membership and `unshare` all apply to the *current* process, so
they compose with that design instead of displacing it. The same `pre_exec` hook
that already called `setsid` now also confines. The supervisor keeps every
guarantee it had, and the child gains isolation — which is why every Slice 13
guarantee (tree kill on cancel and timeout, output bounds without deadlock,
unknown-outcome semantics) still passes unchanged under the sandbox.

---

## 5. Pipeline

```
process.exec payload
        │
        ▼
┌───────────────────┐   program alias, argv bounds, cwd containment,
│   ProcessPolicy   │   environment allowlist, output bounds
│    ::approve      │   → ApprovedProcess  (or typed refusal, nothing runs)
└─────────┬─────────┘
          │
          ▼
┌───────────────────┐   a NAME, never raw limits:
│  SandboxProfile   │   READ_ONLY_ANALYSIS | TEST
│   ::to_policy     │   → SandboxPolicy
└─────────┬─────────┘
          │
          ▼
┌───────────────────────────────────────────────────────┐
│              LinuxSandboxBackend::prepare             │
│                                                       │
│  capability gate ─ host cannot enforce? → REFUSE      │
│                    SANDBOX_UNAVAILABLE, nothing runs  │
│                                                       │
│  Landlock ruleset built  (parent, before fork)        │
│  cgroup leaf created, limits written  (before fork)   │
└─────────┬─────────────────────────────────────────────┘
          │  PreparedSandbox
          ▼
┌───────────────────────────────────────────────────────┐
│      ProcessSupervisor::run_sandboxed  (Slice 13)     │
│                                                       │
│   fork ──► pre_exec hook, in this exact order:        │
│            1. setsid              (process group)     │
│            2. PR_SET_PDEATHSIG    (worker-crash)      │
│            3. join cgroup         (memory, pids)      │
│            4. unshare NEWUSER|NEWNET  (network)       │
│            5. landlock_restrict_self  (filesystem)    │
│               └─ LAST: irreversible, would otherwise  │
│                  deny steps 3–4's own writes          │
│           ──► execve                                  │
│                                                       │
│   any step fails → child _exit()s, NEVER execs        │
└─────────┬─────────────────────────────────────────────┘
          │
          ▼
   ProcessGroup  ── killpg on cancel/timeout
                 ── cgroup.kill as atomic backstop
```

---

## 6. Workspace mutual isolation

Each sandbox is granted **exactly one** writable root. No other workspace path
appears anywhere in its ruleset, which is what makes two CodingWorkspaces
mutually invisible — not a path check, but the absence of any rule permitting it.

```
   ┌──────────────────────────┐          ┌──────────────────────────┐
   │   CodingWorkspace A      │          │   CodingWorkspace B      │
   │   /workspaces/a          │          │   /workspaces/b          │
   │                          │          │                          │
   │   rw: /workspaces/a ✓    │          │   rw: /workspaces/b ✓    │
   │   HOME → a/.sandbox-home │          │   HOME → b/.sandbox-home │
   │   TMP  → a/.sandbox-tmp  │          │   TMP  → b/.sandbox-tmp  │
   └────┬────────────────┬────┘          └────┬────────────────┬────┘
        │                │                    │                │
        │   ✗ DENIED     │                    │   ✗ DENIED     │
        │  (no rule)     └──────────┬─────────┘   (no rule)    │
        │                           │                          │
        ▼                           ▼                          ▼
 ┌──────────────┐         ┌──────────────────┐        ┌────────────────┐
 │ Main repo    │         │  Host secrets    │        │   Network      │
 │ checkout     │         │  ~/.ssh  ~/.aws  │        │                │
 │              │         │  ~/.npmrc        │        │  no interface  │
 │  ✗ WRITE     │         │  /etc/shadow     │        │  no route      │
 │    DENIED    │         │  execution DB    │        │  ✗ DENIED      │
 │              │         │  ✗ READ DENIED   │        │                │
 └──────────────┘         └──────────────────┘        └────────────────┘

 Shared, read-only: /usr /lib /lib64 /bin /proc /sys/fs/cgroup
                    /etc/{ld.so.cache,ld.so.conf,ssl/certs,localtime,nsswitch.conf}
                    toolchain prefixes (node/npm/cargo/git install dirs)
 Shared, read-write: /dev  (existing nodes only — Stdio::null() needs /dev/null O_WRONLY)
```

---

## 7. Threat model — honest ratings

Every "mitigated" row names the test that proves it. Tests are in
`runtime-rs/src/sandbox/adversarial_tests.rs` unless stated otherwise.

| Threat | Rating | Evidence |
|---|---|---|
| **Malicious generated code — filesystem escape** | **Mitigated** | `a_sandboxed_process_cannot_read_a_canary_outside_its_workspace`, `..._cannot_list_directories_outside_its_workspace` — real canary, real absolute-path read, kernel denial, value never in any output |
| **Secret theft (`~/.ssh`, `~/.aws`, `.npmrc`, credentials)** | **Mitigated** | `a_sandboxed_process_cannot_read_ssh_or_cloud_credentials` |
| **Execution store / CompanyOS DB read** | **Mitigated** | `a_sandboxed_process_cannot_read_the_execution_store_or_the_companyos_database` |
| **Main repository write** | **Mitigated** | `a_sandboxed_process_cannot_write_the_main_checkout_even_knowing_its_absolute_path` — bytes compared before/after; new-file creation also denied |
| **Cross-workspace access** | **Mitigated** | `one_workspace_cannot_read_or_write_another_workspaces_worktree` — two real workspaces, read + write + list, proven symmetric |
| **Network exfiltration** | **Mitigated** | `a_sandboxed_process_cannot_open_a_tcp_connection` (asserts `ENETUNREACH`, not a timeout — the packet never left), `..._cannot_resolve_dns`, `every_profile_denies_the_network_not_just_the_default_one` |
| **Memory bomb** | **Mitigated** | `a_sandboxed_process_that_exceeds_its_memory_limit_is_killed_by_the_kernel` — asserts the cgroup's own `oom_kill` counter, not an inferred signal. Paired with `a_process_within_its_memory_limit_is_not_killed` so the test cannot pass by killing everything |
| **Fork bomb** | **Mitigated** | `a_sandboxed_process_cannot_exceed_its_process_limit`, plus `the_process_limit_refusal_comes_from_the_kernels_pid_ceiling_not_a_permission_error` — asserts the refusal errno, so a broken sandbox cannot masquerade as an enforced limit |
| **Malicious package script (all boundaries at once)** | **Mitigated** | `a_malicious_package_script_is_stopped_at_every_boundary_simultaneously` — one run attempting secret read + outside write + network + fork storm, all denied, while its legitimate in-workspace write still succeeds |
| **Malicious repository (hooks, `diff.external`, filters)** | **Mitigated** (defence in depth) | Slice 14's hardening unchanged and still passing (`a_malicious_repository_config_cannot_execute_anything`); the sandbox now *additionally* makes the hostile include unreachable rather than merely overridden |
| **Child-process escape (grandchildren surviving)** | **Mitigated** | `cancel_still_kills_the_whole_process_tree_inside_a_sandbox`, `timeout_still_...` — verified via the cgroup's own `cgroup.procs`, which cannot be raced by a forking process |
| **Rust worker crash mid-effect** | **Mitigated** (unchanged semantics) | `EXECUTION_OUTCOME_UNKNOWN` is untouched by sandboxing; `process.exec` remains `NON_IDEMPOTENT`, so an orphaned `STARTED` record is never replayed |
| **Sandbox unavailable → silent unsandboxed run** | **Mitigated** | `when_the_sandbox_cannot_be_established_the_process_never_runs`, `process_exec_refuses_with_sandbox_unavailable_and_never_runs_the_program` — marker file proves non-execution via side channel |
| **CPU spin / CPU exhaustion** | **Partially mitigated** | The wall-clock timeout terminates the whole process tree (Slice 13, still proven under sandbox). There is **no CPU quota**: a spinning process consumes a core until its deadline. `cpu.max` needs root delegation — see §10 |
| **Disk exhaustion inside the workspace** | **Not mitigated** | No quota or `io.max` limit. A sandboxed process may fill the filesystem its workspace lives on |
| **Local information disclosure via `/proc`** | **Partially mitigated** | `/proc` is granted read-only because the loader and every runtime require `/proc/self`, and Landlock cannot scope a rule to `/proc/self` alone. Other same-uid processes' `/proc/<pid>` entries therefore remain readable. A PID namespace would close this — see §9 |
| **Side channels (timing, cache, speculative)** | **Not mitigated** | Out of scope. Nothing here defends against a co-resident attacker measuring shared hardware |
| **Kernel vulnerability (LSM/namespace/cgroup escape)** | **Not mitigated** | A kernel bug in Landlock, user namespaces or cgroups defeats this design. Unprivileged user namespaces have themselves historically been an escalation surface; the identity mapping (§8) limits but does not eliminate that |

---

## 8. Design decisions worth knowing

### 8.1 Identity uid mapping, never map-to-root

The network namespace requires `CAP_NET_ADMIN` in its owning user namespace, so
a new user namespace is created first. The uid map is **identity** — uid 1000 →
uid 1000 — not the conventional `--map-root-user`. Mapping to root inside would
let the sandboxed process bypass permission bits on any visible root-owned file
and buys nothing here, since the namespace exists solely to make `CLONE_NEWNET`
permissible.

### 8.2 Named profiles, not caller-supplied limits

A caller that can request *"memory: 64 GB, network: allow"* has not been
constrained by the sandbox; it has been handed the sandbox's controls. The
control plane names a **profile**; the profile decides the limits.

| Profile | Memory | Processes | Network |
|---|---|---|---|
| `READ_ONLY_ANALYSIS` *(default)* | 512 MiB | 64 | Deny |
| `TEST` | 2 GiB | 512 | Deny |

An unknown profile name is a typed refusal, never a fallback to a default — a
typo must not be able to change a security posture. An absent name takes the
**tighter** profile: a caller that forgets to choose gets more isolation than it
asked for, never less.

`BUILD` and `PATCH_VALIDATION` profiles were considered and deliberately **not**
added: today they would be byte-identical to `TEST`, and a distinct name implying
a distinct security posture that does not exist is decorative surface.

### 8.3 There is no network `Allow`

`NetworkPolicy` has exactly one variant, `Deny`. No caller in this slice needs
egress, and an unused permission path with no test behind it is a security
surface for nothing. The **type cannot express permission** — when a real caller
needs it, it arrives with its own allowlist design.

### 8.4 No `cpuTimeMs` field

The `cpu` controller is not delegated (§2.2). Rather than expose a field a poller
would have to fake, the field does not exist. This follows the discipline already
set in Slices 9 and 13, where `resourceLimits` and `peakMemoryBytes` were kept
out of the contract for the same reason.

### 8.5 Sandbox-local `HOME` and `TMPDIR`

`process.exec` sandboxes get `HOME` and `TMPDIR` **inside the workspace**
(`.companyos-sandbox-home/`, `.companyos-sandbox-tmp/`). A tool that writes
`~/.npm` writes into the workspace; a tool that reads `~/.ssh/id_rsa` finds
nothing. A shared `/tmp` would be a cross-workspace channel; a workspace-local
one removes it.

**Git is the deliberate exception** and creates neither. A git root is a real
repository or worktree whose contents are the thing being measured — creating
`.companyos-sandbox-home/` inside it would appear as untracked in `git status`,
be swept into generated patches, and change the main-checkout hash that Slice
14's protection proof compares. Git already runs with a complete,
explicitly-constructed environment in which `HOME` is absent.

### 8.6 Git worktrees need more than one root

A Git worktree is not self-contained, in both directions:

- `git worktree add` must write the **new worktree** *and*
  `<repo>/.git/worktrees/<id>` — siblings, not nested. One root cannot cover
  both, and their common parent would grant far more than either.
- Commands run **inside** a worktree read `<repo>/.git` for `config`, `refs` and
  `objects`, via the `gitdir:` pointer in the worktree's `.git` **file**.

So the git runner adds narrowly-scoped extra grants: the worktree's own linked
administrative directory (read-write), the main `.git` (**read-only**), and
`.git/objects` (read-write) for the three commands that genuinely write blobs.
Objects are content-addressed, so such a write is *additive* — a sandbox can add
a blob but cannot alter or delete one another workspace depends on. `refs/`,
`config`, `HEAD` and `hooks/` stay read-only, which is what stops a hostile
worktree from moving a branch, rewriting configuration, or planting a hook that a
later operation in another workspace would execute.

### 8.7 `/proc/self/exe` cannot be exec'd under Landlock

A process that re-execs itself through `/proc/self/exe` is denied with `EACCES`:
the magic symlink is a kernel object lying beneath no granted directory. Programs
must re-exec by a real path. This is a genuine behavioural constraint of the
sandbox, and it is why the test fixture uses `argv[0]`.

---

## 9. Deliberately not implemented

**seccomp-BPF.** A syscall filter tight enough to matter breaks real
`node`/`npm`/`cargo` workloads, and one loose enough not to break them blocks
nothing an attacker wants. The spec is explicit that a fragile blanket policy is
worse than none. The mechanisms above deny the *resources* a syscall would reach
for, which is the property that actually matters. Deferred with reasons.

**PID namespace.** Would hide other processes from `/proc` and improve tree
containment. It works unprivileged here, but `killpg`/`cgroup.kill` already
provide race-free termination, and adding a PID namespace changes pid visibility
in ways the supervisor's existing reaping logic would need re-verification for.
The gain is `/proc` hardening; the cost is re-proving Slice 13. Deferred as a
known, scoped improvement rather than adopted by default.

---

## 10. Deployment requirements

| Requirement | Status on the reference host | Consequence if absent |
|---|---|---|
| Linux ≥ 5.13 (Landlock ABI 1) | ✅ 6.8, ABI 4 | Filesystem isolation unavailable → effectful capabilities refuse |
| Landlock enabled in `lsm=` | ✅ | Same |
| Unprivileged user namespaces | ✅ | Network isolation unavailable → capabilities refuse |
| cgroup v2, unified hierarchy | ✅ | Memory/process limits unavailable → profiles requesting them refuse |
| `Delegate=pids memory` on `user@.service` | ✅ (systemd default) | Same |
| `Delegate=…cpu` | ❌ **needs root** | No CPU quota — field intentionally absent |
| Root at runtime | **Not required** | — |

**Nothing here requires root at runtime.** The one root-gated item (CPU
delegation) is optional and its absence removes a field rather than degrading a
guarantee.

A host missing a mechanism is **not** refused at startup: capabilities that never
request it still work, and one that does is refused individually with
`SANDBOX_UNAVAILABLE`. The startup log reports each mechanism separately —
never a blanket `sandboxed: true` — so an operator can see which boundaries are
actually in force.

---

## 11. Fail-closed guarantee

If isolation cannot be established, **the child never executes**. This is
structural, not a runtime check:

- `prepare()` returns `Result<PreparedSandbox, SandboxError>`. A failure yields
  no sandbox.
- `run_sandboxed` is the only path a capability calls, and there is no branch in
  it that substitutes an unsandboxed run for a requested sandbox.
- Inside the `pre_exec` hook, any failed step returns an error; the child
  `_exit`s without reaching `execve`.

Proven by side channel, not by trusting the error: the fail-closed tests assert a
marker file the fixture *would* have created **does not exist**.

`SANDBOX_UNAVAILABLE` is **non-retryable**. A host that cannot isolate now will
not be able to on the next attempt, and retrying would only repeat the refusal.
Likewise `MEMORY_LIMIT_EXCEEDED` and `PROCESS_LIMIT_EXCEEDED` are non-retryable
by default: an identical workload under an identical limit fails identically, and
generic job retry must never repeatedly re-OOM the host.

These sit on a **third axis**, distinct from the two established earlier:

1. **Execution class** (Slice 12) — `PURE` / `NON_IDEMPOTENT`, compile-time,
   governs crash recovery.
2. **Transport retry** (Slice 11) — TypeScript-side, *"did the request arrive?"*.
3. **Failure retryability** (this axis) — per occurrence, *"can this same
   request ever succeed?"*.

---

## 12. Measured cost

Sandboxing is not free and the cost is not hidden. Measured on the reference
host over 20 runs of a short command
(`sandbox_overhead_is_measured_and_reported`, timing includes ruleset
construction, cgroup creation, namespace entry **and** teardown):

| Path | Mean per execution |
|---|---|
| Supervised, unsandboxed | ~1.12 ms |
| Supervised, **sandboxed** | ~2.39 ms |
| **Overhead** | **~1.27 ms** |

Roughly 1.3 ms per execution buys filesystem confinement, network denial, and
kernel-enforced memory and process ceilings. For workloads measured in seconds
(a test run, a build) this is noise. It is reported rather than asserted against
a threshold deliberately: a performance test that failed on a slow CI machine
would create pressure to weaken isolation.

Concurrency was verified at 16 simultaneous sandboxes
(`sixteen_concurrent_sandboxes_stay_mutually_isolated`), each with independent
limits, each attempting to read a neighbour's secret, all denied, with no
cross-talk — the same evidence-based number Slice 14 chose, being above plausible
per-host agent concurrency while staying within the runtime's default execution
permit count.

---

## 13. Reachability

`process.exec` remains **infrastructure/test-only** and is *not* agent-reachable,
exactly as at the end of Slice 14. Sandboxing it does not change that: the
product API remains constrained tools (`test.run`, `build.run`, `lint.run`),
which are the next slice's work.

The agent-reachable capabilities today are the narrow Git family, which now runs
sandboxed under `READ_ONLY_ANALYSIS` as defence in depth — the Slice 14 hardening
is unchanged and still proven, with the sandbox bounding what hostile code could
reach if one of those defences were ever bypassed.

---

## 13b. Known defect — transient slice reconciliation can disarm a live sandbox

**Status: open. Real loss of enforcement. Mitigated, not closed.**

A sandbox leaf's `memory.max` and `pids.max` exist only while the parent slice
lists the corresponding controller in its `cgroup.subtree_control`. Measured on
this host: toggling a controller off and on again **destroys those interface
files in every existing child** and resets the limit to `max` (unlimited).

The sandbox's parent, `companyos-sandbox.slice`, is created by
`systemd-run --scope` and has **no unit file**. systemd therefore reconstructs
its desired state and re-applies it at moments outside this runtime's control,
and garbage-collects it outright whenever it is empty. A watcher polling
`cgroup.subtree_control` every 5 ms during a real test run caught it reading
empty mid-run.

**Observed impact.** Under concentrated sandbox load (`cargo test sandbox::`),
roughly 1 run in 3 showed a sandbox whose leaf had no `pids.*` files at all, and
in some of those the adversarial fixture's fork loop reached its full 200
children against a configured limit of 12. This originally presented as an
intermittent `pids.events == 0`, which is why it was first — incorrectly —
recorded as a counter-reading flake.

**Mitigations in place** (each verified, each a real reduction in exposure):

- the `systemd-run` probe runs once per process and is cached, rather than on
  every `find_delegated_parent` call;
- the probe declares `MemoryAccounting=yes` / `TasksAccounting=yes`, putting the
  controllers into systemd's own desired state for the slice;
- `probe_support` is cached, so its create/remove no longer repeatedly empties
  the slice;
- reclamation no longer treats an empty cgroup as abandoned — it checks whether
  the owning worker pid is still alive — which stopped it deleting live
  sandboxes in the window between creation and spawn;
- `SandboxCgroup::create` verifies every limit by reading it back, and
  `PreparedSandbox::assert_limits_still_in_force` re-verifies immediately before
  spawn, so a sandbox whose limits have been destroyed **refuses to start a
  child** rather than running one unconfined.

**Residual exposure.** A reconciliation can still land between the pre-spawn
check and the child's exit. The failure mode in that window is a process running
without its resource ceilings; filesystem and network isolation are unaffected,
because Landlock and the network namespace are properties of the process itself
and cannot be revoked from outside it.

**The correct fix**, not applied here because it writes to the user's systemd
configuration and was outside the sanctioned scope of this change: install a
persistent `~/.config/systemd/user/companyos-sandbox.slice` unit with
`MemoryAccounting=yes` and `TasksAccounting=yes`. A unit file gives systemd a
durable desired state, so the slice is never collected and its controllers are
never reset. This is the recommended next action.

## 14. The honest summary

**What is actually isolated.** The filesystem (one writable root, a short
explicit read-only list), the network (completely — no TCP, UDP, DNS or raw
sockets), memory (hard kernel-enforced ceiling), and process count (hard
kernel-enforced ceiling). Two workspaces cannot see each other. The main
repository cannot be written. Host secrets are unreadable.

**What remains visible.** `/usr`, `/lib`, `/bin` and the toolchain prefixes
(read-only, required to execute anything); a short list of `/etc` files the
dynamic loader and TLS stack need; `/proc`, including other same-uid processes'
entries, because Landlock cannot scope a rule to `/proc/self`; `/sys/fs/cgroup`,
so runtimes size their heaps correctly.

**What requires root.** Nothing at runtime. CPU quota would require one-time
`Delegate=…cpu` configuration, and until then no CPU-limit field exists.

**What kernel features are required.** Landlock (≥ 5.13), unprivileged user
namespaces, cgroup v2 with `memory` and `pids` delegated.

**What fails closed.** Everything. If any mechanism a profile requires is
missing, or any sandbox setup step fails, the process never starts and the caller
receives a typed, non-retryable `SANDBOX_UNAVAILABLE`.

**What remains a known limitation.** No CPU quota (wall-clock timeout only). No
disk quota. `/proc` visibility of same-uid processes. No syscall filtering. No
defence against kernel vulnerabilities or hardware side channels. And — see
§13b — resource ceilings can still be destroyed mid-run by systemd reconciling
the transient sandbox slice; that defect is mitigated and fails closed at spawn,
but is not fully closed without a persistent slice unit file.

This is a real sandbox against hostile *code*. It is not a defence against a
hostile *kernel exploit*, and this document does not claim otherwise.
