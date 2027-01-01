# Evaluation: results, missed targets and gaps

State of 2 January 2027. Measured on one Linux desktop: 4 cores, 7.7 GiB of memory,
a spinning disk, other programs open. Numbers are from single machines and small
samples; treat them as indications. Raw logs are not in the repository.

"Real models in the workspace", "Sixteen modules" and "Checks" are new. Older sections say
so where their numbers were not measured again.

## Real models in the workspace

DeepSeek (`deepseek-flash`, reviews of risky patches by the larger model) did eight new
tasks that cannot be done well without the workspace: terminals, packages, PostgreSQL and
Redis, several programs at once. Each is judged by hidden tests outside the agent's reach;
each was first solved by hand, so that the judge is known to work; the result counts only
when the approved patch is on a local branch and equals what was judged.

| Round | Right | Cost | Code |
|---|---|---|---|
| Trial | stopped by us | $0.02 | Two runs hung in a test that never ended. Corrected |
| 1 | 7 of 8 | $0.24 | |
| 2 | 14 of 16 | $0.57 | The terminal tool was changed while it ran |
| 3 | 15 of 16 | $0.57 | |
| The 31 older tasks, one run each | **31 of 31** | $0.74 | With every correction below |

Together 36 of 40 workspace runs (90%), and 67 of 71 with the older tasks (94%). That is **under the target of
95%**, and samples are small. The trial is not in these numbers.

| Failed run | Cause |
|---|---|
| Trial, 2 runs | Runtime: a check that waits for nothing used up its whole time and its output was lost. Now stopped after 60 s, output kept |
| `ws-rust`, round 1 | Runtime: a change with more than 256 files could not be compared. Corrected |
| `ws-takeover`, round 2 | Model: its test files disturbed each other in one database; it did not see that in 80 calls. Our terminal tool made it worse: an echo passed for an answer |
| `ws-wizard`, round 2 | Evaluation: ended by SIGINT, which a shell shows as 130; the judge wanted `exit(130)`. It now takes both |
| `ws-python`, round 3 | Runtime: a message from the reviewer left the finished agent stuck. Corrected, with a check |

None failed because the machine was overloaded; at least 1.6 GB stayed free in the measured rounds. The last
correction is newer than round 3: it was run on the older tasks only.

**Which tools they chose.** In the 40 runs, 807 of 1,682 tool calls were `terminal.exec`, in all runs but one.
They read and edited files with the file tools, started the project's own
programs in terminals, asked PostgreSQL and Redis directly, and installed packages with
`package.install` in every Python run, after a person's approval. One call in 17
failed, mostly failing tests and edits of a file that had changed. The commonest mistake:
text typed without Enter, in 88 of 323 terminal calls of round 3. The tool now says so, and 66
times the next call was only Enter. Sending Enter unless told otherwise would save those calls; not done, because it could not
be measured any more.

**People and agents.** In `ws-takeover` a person stops the run, changes a file and hands
it back; in 4 of 5 runs the agent went on and kept the change. In `ws-interrupted` the worker and the
application are killed while the agent works; all 5 runs ended right.

## The workspace

With a scripted model and real programs: this shows what the runtime does, and nothing
about how well a model works with it.

| What | Measured |
|---|---|
| A key in a terminal until it is shown, through the app (development server) | 16–17 ms median, 20–22 ms p95 |
| A key in the editor until it is on the screen, 2,000-line file | production build: 22 ms median, 27 ms p95; development server: 16 and 54 ms |
| Studio open until the code is shown | 8.5 s with `vite preview`, 17 s with nothing in the disk cache. 6 s of it is that tool compressing one 2.6 MB file anew for each request (5.7 s; 0.01 s uncompressed). A deployment compresses elsewhere; not measured there |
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
95 s do not get shorter with more people.

The numbers above are from the phase before. This time the lead chose by itself a team for
the eight modules: right, but 324 s and $0.33, against 215 s and $0.08 alone.

### Sixteen modules

The same models, tests and a review of the whole by someone else for both
(`COMPANYOS_REVIEW=always`). The budget allowed three runs, not six.

| Run | Result | Time | Written after | Reviews after that | Model calls, tokens | Cost |
|---|---|---|---|---|---|---|
| Alone 1 | **wrong** in one module | 998 s | 494 s | 486 s | 63, 4.2M | $0.45 |
| Alone 2 | right | 1,337 s | 401 s | 499 s, a correction, 383 s | 90, 5.4M | $0.82 |
| Team 1 | **not finished** in 1,500 s | | 441 s | every part approved at 531 s; then one of the whole | 172, 5.1M | $0.81, and about $0.35 held for calls that were cut off |

**No speed-up by a team was shown.** The team's parts were written no sooner than one agent
wrote everything: the lead gave one of five parts to a tester who may not edit files, and had to give it out again at 352 s. After the lead had put the parts
together, its patch was reviewed as a whole: 421 s, a rejection for a real mistake that
the review of the part had missed, a correction, and a second review that was not done at the end. What takes the time is the review of 110 kB of
patch in one go, for one agent and for a team. That review is also what found two real
mistakes, so it was not made weaker. Alone 1 took `from` in `subtract(from, what)` for one
interval and not a list; the document could be clearer.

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
up to 5.9 s, symbols p95 169 ms).

The 107 s seen later are the disk, and not a slower program. Measured again one after the other: 109 s with the
repository out of the disk cache and 65 s with it there, for 126 and 114 CPU seconds.
Cold, some 410 MB of small files have to be read, while over 1.5 GB is written for an index of
461 MB. With a busier disk the first index can pass
the 120 s limit of one call; finished batches are kept.

### Files that real changes touched

A second set nobody tuned against: 92 real commits of four projects, with the commit's
own message as the question and 4,000 tokens of context.

| Project | Commits | Changed files given or named | At least one of them |
|---|---|---|---|
| gin | 30 | 97.4% | 100% |
| ripgrep | 30 | 87.2% | 86.7% |
| requests | 30 | 62.5% | 60.0% |
| koa | 2 | 100% | 100% |
| All, 112 files | 92 | 83.9% | 82.6% |

Without embeddings 80.4% and 79.3%. Python (`requests`) is clearly weaker. This is a
different question from the table above; the two cannot be compared.

## Checks

All on the code of commit `dc1664b`, unless a line says otherwise.

| Check | Result |
|---|---|
| `cargo test`, with the real package registries | 408 passed, 6 left out on purpose (they exhaust the host) |
| Those 6, and `eval-hostile-sessions.ts` | Not repeated on this commit. Before: the last 6 of 9 rounds passed, and 7 of 7 bombs contained, in a disposable virtual machine |
| `npm test`, control plane | 820 passed, 3 skipped. In 2 of 3 runs one test about a time limit failed: the busy disk made the worker answer after the client had stopped waiting, and the result was reported as unknown |
| `npm test`, scripts | 183 passed, 12 failed. The same 12 fail on the first commit |
| `verify-upgrade.ts` | An installation of `main` (`a1744e0`), updated in place with a run interrupted by the update: 5 of 5 embedded, 6 of 6 on PostgreSQL, where the schema equals that of a new installation |
| `verify-workbench.ts`, `verify-environment.ts` | 13 of 13 and 5 of 5, on the embedded database |
| `verify-agent-lifecycle.ts` | 31 of 31, on the embedded database and on PostgreSQL 14 |
| `verify-trust-boundary.ts` | 21 of 21, on both |
| `verify-postgres.ts` | 8 of 8: migrations, claims, leases, budgets, retention, a killed server |
| `verify-backup.ts` | 4 of 4, on both: backup, lost database, restore, work goes on |
| `verify-publishing.ts` | 9 of 9, against a stand-in for GitHub |
| `verify-service.ts` | 3 of 3: two agents at once, each check with a PostgreSQL of its own |
| Production build in a browser | Run page, repositories and Studio work, no errors |
| Type check, clippy, build | Clean |

**They did not pass at the first try.** With a desktop's programs open there was not enough memory for the
development server and a first test run together. The worker then lets programs wait, up to
ten minutes, and the checks gave up after one. Nothing was changed in the product for
this: the checks were repeated with at least 2.5 GB free, and two of them with the development server
limited to a 600 MB heap. Once a program was let in, it took 0.3 s.

## Known limitations

- **Teams** cost 4 to 6 times as much as one agent at the sizes tested.
- **Admission** counts programs, not the building of a code index (several at once take turns), nor what other programs on the machine will do next. What never ran before is taken to need half of its limit, so on a machine with little free memory a first test can wait for minutes and is refused after ten. The Health page says that something waits; the page of the run does not. One worker for one machine.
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

- A team on sixteen modules to its end, and any strategy three times.
- The workspace tasks with the last correction (a message during a review).
- Windows and macOS: nothing was run there.
- GitHub itself. The stand-in answers as GitHub documents it.
- Models of other providers in the workspace.
- The 558 s team mission of the phase before was not reproduced to its end.
- Edits on the 70,000-file repository with meaning switched on.
- Embedding models larger than the local one.
- A hosted PostgreSQL. The checks use a server on this machine.
