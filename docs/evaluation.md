# Evaluation: results, missed targets and gaps

State of 1 January 2027. Measured on one Linux desktop: 4 cores, 7.7 GiB of memory,
a spinning disk, other programs open. Numbers are from single machines and small
samples; treat them as indications. Raw logs are not in the repository.

The numbers that need a paid model (tasks, teams, reviews) are from two phases before
and were **not** measured again. "The workspace" and "Checks" are new; the rest is from
the phase before.

## The workspace

With a scripted model and real programs: this shows what the runtime does, and nothing
about how well a model works with it.

| What | Measured |
|---|---|
| A key in a terminal until it is shown, through the app (development server) | 16–17 ms median, 20–22 ms p95 |
| A key in the editor until it is on the screen, 2,000-line file | production build: 22 ms median, 27 ms p95; development server: 16 and 54 ms |
| Studio open until the code is shown | 8.9 s in the production build, first visit, on this spinning disk; not looked into |
| Installing, by ecosystem | npm 0.7–2.2 s, pnpm 2 s, Python 5.6 s, Cargo 1.1 s, Go 1.8 s; small projects |
| Terminal with PostgreSQL, Redis, an API and a worker, until ready | 1.9 s |
| The whole workflow with those services, through two crashes, to the local branch | passes in 50 s |

Bombs inside a terminal (processes, memory, disk, processor, output) and inside a service
(processes, memory), in a virtual machine with 2 cores and 2.7 GB: all seven were held
in their limits, nothing was left behind, and another terminal went on answering in 4–6 ms
(median), 48 ms at worst at p95, 160 ms at most. A first try found that one memory bomb kept later
terminals from opening on a small machine; that is corrected.

## Many heavy programs at once

Repeated after the changes of this phase: 20 programs of 400 MB at once, twice, 40 of 40
finished; at least 1,535 MB stayed free (machine with 2.7 GB). The table is from before.

Measured in a disposable virtual machine with 2 cores and 2 GB of memory, each line
twice. "Before" is the worker of commit `534ced4`.

| Started together | Finished before | Finished now | Time now | Least free memory before / now |
|---|---|---|---|---|
| 8 programs of 250 MB | 3 and 4 | 8 and 8 | 21.5 and 18.7 s (16 s is the least possible) | |
| 24 programs of 250 MB | 4 and 4 | 24 and 24 | 60 and 56 s | about 380–470 MB / at least 1,067 MB |
| 8 programs of 400 MB | 2 and 2 | 8 and 8 | 32 s, one after the other | |

The machine stayed responsive: a timer was late by at most 1 ms at p95. These are test
programs, not agents; the same with real models is not measured.

## Against the targets

| Target | Measured | Met |
|---|---|---|
| Code a task needs is in the context, repositories not used for tuning: 85% at 4,000 tokens, 93% at 8,000 | 93.0% / 93.0% (40 of 43 places; before 81.4% / 90.7%) | Yes, just |
| The same, hard questions: 80% / 85% | 75.0% / 90.6% (before 64.1% / 79.7%) | **Not at 4,000** |
| Four-module mission in 159 s, 1.25M tokens, $0.12 | 117, 133, 163 and 170 s (median 148); at most 543k tokens and $0.068. Reached by choosing one agent, not by parallel work | Tokens and cost; time in 2 of 4 runs |
| Twice as fast with a team on larger independent work | No speed-up: see below | **No** |
| 50 tasks, the main ones three times, 90% success | 52 tasks, 14 of them repeated. 96 of 112 runs (86%) | **Not as run**; see below |
| p95 on 70,000 files: symbols 50 ms, text 100 ms, context 500 ms, environment 100 ms | 4.7, 31, 315 and 2.9 ms. Four context questions at once: 370 ms (before: about 1,300 ms) | Yes, once the index is on the disk; see below |
| No failure by overload among admitted work | None in 80 programs in the virtual machine | Yes there |
| A small edit is visible within 500 ms | p95 39 ms, 40 of 40 right, on Fastify only | Yes there |
| No unauthorized effect | None seen in the evaluation or in the checks below | Yes |

Retrieval by kind of question, 4,000 / 8,000 tokens:

| Question | Tuning set (96 places) | Hard (64) | Not used for tuning (43) |
|---|---|---|---|
| Written by a model | 96.9 / 96.9 | 75.0 / 90.6 | 93.0 / 93.0 |
| The same without names from the code | 90.6 / 92.7 | 71.9 / 81.3 | 90.7 / 95.3 |
| The words of the task alone | 88.5 / 90.6 | 40.6 / 48.4 | 86.0 / 88.4 |

What changed: long functions are shortened to their signature, inner definitions and the
lines that match, with the gaps marked; only lines that are shown count here. The weights
were chosen on the tuning set. A few misses of the other sets had been seen in a log
before that, so they are not entirely unseen. 43 places are few: one more or less is 2%.

### Alone, as a team, and as the lead decides

| Work | Alone | Team ordered | Lead decides |
|---|---|---|---|
| Four modules | 133–169 s, $0.048–0.061 (4 runs) | 214 and 261 s, $0.21–0.22 | 117–170 s, $0.044–0.068 (4 runs) |
| Eight modules | 259 s, $0.086 (1 run) | 202 and 272 s, $0.24–0.25 | 255 s, $0.088 (1 run) |

After its instructions were given the measured break-even, the lead worked alone in
all five of these runs. Before that it chose a team for the four
modules (207 s, $0.155). One earlier run alone took 86 s; the 202 s team run is also
from that earlier version. Times vary that much from run to run. Work large enough for a team to pay off was not tested.

Where a team's time goes, from the records of the 202 s run: 25 s until the work is given
out, 105 s for the slowest part, 55 s for its review, 14 s to put it together. So about
95 s do not get shorter with more people. If that holds for larger work, a team of four is
twice as fast from about 380 s of work for one agent. That is arithmetic, not a result.
A task of sixteen modules (`largest-solo`, `largest-team` in `scripts/eval-agents.ts`) is
ready to test it. The solo run must have a review too (`COMPANYOS_REVIEW=always`), or the
two are not checked in the same way.

### The 16 failed runs

- 7: a wrong test command in the evaluation script. The hidden tests had passed.
- 3: Python was not enabled in the evaluation's worker.
- 5: the machine ran out of memory, mostly with three runs of a large repository at once.
- 1: an agent gave up while its worker restarted. Runs now wait for the worker.

Without the ten setup failures it is 96 of 102 (94%). Every task passed when it was
run again after the corrections.

### Reviews

8 of 8 planted defects were found and 3 of 3 sound patches approved, with either
model, in a median of 23 s and 33 s. Eleven patches are too few for a rate.

### Index of 70,000 files, with meaning

54 to 98 s for the first index, about 113 CPU seconds, 241 MB of memory at most, 502 MB
on disk. Cold and warm differ on a spinning disk: in one of two runs the disk was still
busy with the new index, and for some seconds single questions took far longer (context
up to 5.9 s, symbols p95 169 ms). With nothing in the disk cache the first index can pass
the 120 s limit of one call; finished batches are kept.

## Checks

| Check | Result |
|---|---|
| `cargo test`, with the real package registries | 406 passed, 6 left out on purpose (they exhaust the host) |
| Those 6, in a disposable virtual machine | 9 rounds. Once a test failed because the space of a deleted file was counted as free too late; the test now waits for it, and the last 6 rounds passed. The login session was not touched |
| `eval-hostile-sessions.ts`, in the same machine | 7 of 7 bombs contained |
| `npm test`, control plane | 814 passed, 3 skipped |
| `npm test`, scripts | 183 passed, 12 failed. The same 12 fail on the first commit |
| `verify-workbench.ts`, `verify-environment.ts` | 12 of 12 and 5 of 5, on the embedded database |
| `verify-agent-lifecycle.ts` | 30 of 30, on the embedded database and on PostgreSQL 14 |
| `verify-trust-boundary.ts` | 21 of 21, on both |
| `verify-postgres.ts` | 8 of 8: migrations, claims, leases, budgets, retention, a killed server |
| `verify-backup.ts` | 4 of 4 on PostgreSQL and on the embedded database: backup, lost database, restore, work goes on |
| `verify-publishing.ts` | 9 of 9, against a stand-in for GitHub |
| `verify-service.ts` | Two agents at once, each check with a PostgreSQL of its own |
| Retrieval | The same numbers as in the table above, to the last place |
| Production build in a browser | Run page, repositories and Studio work |
| Type check, clippy, build | Clean |
| ESLint | 3 errors and 5 warnings, in files this work did not touch |

## Known limitations

- **Teams** cost 4 to 6 times as much as one agent at the sizes tested.
- **Admission** counts programs, not the building of a code index (several at once take turns), nor what other programs on the machine will do next. What never ran before is guessed. One worker for one machine.
- **Retrieval** compares every vector of the files it considers; its time grows with the repository.
- **Sandbox:** the processor limit holds on average, and nothing limits the speed of the disk. The sum of written files is measured a hundred times a second, so a program can pass it for a moment. See [sandbox-security.md](sandbox-security.md).
- **Credentials:** backups from before the key was moved out of the database still hold the old key. Replace credentials stored then.
- **Publishing:** GitHub only, at most 200 files and 2 MiB a change, no links or submodules.
- **Packages:** one project at the top of the repository; no pnpm 12; registries without a password only.
- **Terminals** end with the worker, and what is typed is not recorded. Programs in them can read secrets that were committed.
- **Small machines:** a check that once used nearly all its memory is taken to need that again. If the machine can never give that much, it is refused with `RESOURCE_BUSY` until the command changes.
- **Debugging** is a debugger in a terminal (`node inspect` was tried). There are no breakpoints in the editor.
- **Delegation** is three levels deep at most. A part's budget can be passed by one model call for each agent in it.

## Not verified

- Windows and macOS: nothing was run there.
- GitHub itself. The stand-in answers as GitHub documents it.
- Agents with real models after the changes of this phase: success rate, team speed, cost.
- Agents with real models using terminals, packages and services.
- The 558 s team mission of the phase before was not reproduced to its end.
- Edits on the 70,000-file repository with meaning switched on.
- Embedding models larger than the local one.
- A hosted PostgreSQL. The checks use a server on this machine.
