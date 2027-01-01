# Evaluation: results, missed targets and gaps

State of 1 January 2027. Measured on one Linux desktop: 4 cores, 7.7 GiB of memory,
a spinning disk, other programs open. Numbers are from single machines and small
samples; treat them as indications. Raw logs are not in the repository.

## Against the targets

| Target | Measured | Met |
|---|---|---|
| Context has the needed code: 80% at 4,000 tokens, 85% at 8,000 | Repositories not used for tuning: 81.4% / 90.7%. Tuning set: 88.5% / 94.8%. Hard questions: 64.1% / 79.7% | Partly |
| The same for every repository | commander 93.8% / 93.8%, just 92.3% / 100%, uvicorn 57.1% / 78.6% | **No** |
| Four-module mission in 159 s, 1.25M tokens, $0.12 | 117, 133, 163 and 170 s (median 148); at most 543k tokens and $0.068. Reached by choosing one agent, not by parallel work | Tokens and cost; time in 2 of 4 runs |
| Twice as fast with a team on larger independent work | No speed-up: see below | **No** |
| 50 tasks, the main ones three times, 90% success | 52 tasks, 14 of them repeated. 96 of 112 runs (86%) | **Not as run**; see below |
| p95 on 70,000 files: symbols 50 ms, text 100 ms, context 500 ms, environment 100 ms | 4.8, 32, 472 and 2.7 ms | Yes; context has little room |
| A small edit is visible within 500 ms | p95 39 ms, 40 of 40 right, on Fastify only | Yes there |
| No unauthorized effect | None seen in the evaluation or in the checks below | Yes |

The retrieval numbers use words, meaning and a query written by a model. On the
repositories not used for tuning, words with such a query did better than with
meaning added (88.4% / 93.0%).

### Alone, as a team, and as the lead decides

| Work | Alone | Team ordered | Lead decides |
|---|---|---|---|
| Four modules | 133–169 s, $0.048–0.061 (4 runs) | 214 and 261 s, $0.21–0.22 | 117–170 s, $0.044–0.068 (4 runs) |
| Eight modules | 259 s, $0.086 (1 run) | 202 and 272 s, $0.24–0.25 | 255 s, $0.088 (1 run) |

After its instructions were given the measured break-even, the lead worked alone in
all five of these runs. Before that it chose a team for the four
modules (207 s, $0.155). One earlier run alone took 86 s; the 202 s team run is also
from that earlier version. Times vary that much from run to run. Work large enough for a team to pay off was not tested.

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

81 s for the first index, 121 CPU seconds, 221 MB of memory at most, 461 MB on disk.
With nothing in the disk cache it can pass the 120 s limit of one call. Finished
batches are kept, so the next call should go on from there; that was read in the
code, not tested.

## Checks

| Check | Result |
|---|---|
| `cargo test` | 377 passed, 6 left out on purpose (they exhaust the host) |
| Those 6, in a disposable virtual machine | 3 rounds, all passed; the login session and other processes were not touched |
| `npm test`, control plane | 804 passed, 3 skipped |
| `npm test`, scripts | 183 passed, 12 failed. The same 12 fail on the first commit |
| `verify-agent-lifecycle.ts` | 27 of 27 |
| `verify-trust-boundary.ts` | 21 of 21 |
| Type check, clippy, build | Clean |
| ESLint | 3 errors and 4 warnings, older than this work |

## Known limitations

- **Teams** cost 4 to 6 times as much as one agent at the sizes tested.
- **Load** is looked at when a run starts or takes a step. Checks that already run are not held back, so several large ones at once can still bring a small machine to a halt.
- **Retrieval** compares every vector; its time grows with the repository.
- **Sandbox:** no CPU quota and no limit on disk speed. The sum of written files is measured ten times a second, so a program can pass it for a moment. See [sandbox-security.md](sandbox-security.md).
- **Credentials:** backups from before the key was moved out of the database still hold the old key. Replace credentials stored then.
- **Delivery** ends at a local branch. Pushing and pull requests are not built.
- **Environments:** no installing of dependencies, services, test databases or interactive terminal. Python uses the repository's own `.venv`, which must match the worker's Python version.
- **Operations:** old runs and conversations are kept for ever.

## Not verified

- Windows and macOS: nothing was run there.
- Restoring a backup. The steps are written down, not rehearsed.
- The 558 s team mission of the phase before was not reproduced to its end.
- Many agents searching at once with meaning switched on.
- Edits on the 70,000-file repository with meaning switched on.
- Embedding models larger than the local one.
- A hosted PostgreSQL database (`DATABASE_URL`) in this phase; the checks use PGLite.
