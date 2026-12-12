# Local performance journal

The desktop main process and session hosts write a local performance journal under
`~/.anycode/perf/`. Each JSONL line has a version (`v`), timestamp (`ts`)
and record type (`t`). `lag` reports event-loop delay in milliseconds;
`closeTab` reports elapsed time for child draining, host shutdown, worktree
settlement, close notification, and the total. `environment` records DB and
WAL sizes, tab, child and host counts, main RSS, and app version. `hostEnvironment` records the host RSS. These
records contain no session identifiers, paths, prompts, SQL or parameters.

Collection defaults to on. Set `ANYCODE_TELEMETRY` to `off`, `0` or `false`,
or set `telemetry.enabled` to `false` in the user config to disable it.
Turning telemetry off in Profile also stops running monitors. Restart after
re-enabling to start performance collection again. Self-check skips collection.
Existing session journals keep their own cleanup schedule controlled by
`telemetry.retention.enabled`. The environment kill switch disables both.

Files rotate at 1 MiB. Daily cleanup and rotation remove closed segments
older than 14 days and evict the oldest closed segments to fit 64 MiB.
Each writer reserves one segment with its own token. The reservation expires
after 30 minutes of inactivity. When all space is reserved,
additional writers drop records until space becomes available. Writes are
asynchronous, bounded and best effort; records can be dropped under load.

Slow persistence operations and guarded IPC handlers are recorded only above
50 ms, with method or channel, duration and an array result count; neither
arguments nor SQL are recorded. Startup records report elapsed time from fork
to process start, port delivery and `host_ready`. Lag records may carry a
static operation label when a synchronous persistence call, IPC handler or
close stage blocked the loop. A label is best effort, not a causal proof.

Settings → About → Diagnostics exports a ZIP containing the last seven days of
journal records, a current environment snapshot and filtered copies of
`anycode.log` and `anycode.log.1`. Only recognized host diagnostic lines and
allowlisted main diagnostic prefixes survive; main log bodies are suppressed,
other lines are counted as omitted, and the existing secret redactor runs on
retained lines. No session history, prompts, SQL or parameters are included.
The ZIP stays on the local machine. The dev-only authenticated automation
route `POST /diagnostics/performance` produces the same bundle in Downloads and
returns its path. For isolated automation, set `ANYCODE_PROFILE_HOME` to the temporary
profile so journal writes and cleanup stay there. Setting only
`ANYCODE_USER_DATA_DIR` redirects diagnostic logs and the ZIP destination
but leaves journal writes and cleanup in the normal profile.
The streaming exporter reads up to 64 MiB from 1,024 journal segments and
examines up to 250,000 records. It takes recently modified segments first
and keeps the newest lines when the last segment only partially fits the
record limit. If data was omitted, `journalLimit` in `environment.json`
reports which limit was reached (`bytes`, `segments`, or `records`). Each diagnostic log is limited to 2 MiB.

## Synthetic database observation

On a development machine, a 1,104,629,760-byte database generated from the
current schema contained 1,100 root sessions with ten 100 KB history messages
each. A direct adapter run took 469.54 ms to open the adapter and list all
1,100 sessions, 0.96 ms to load one ten-row history, and 0.40 ms to close the
adapter. The list measurement includes opening the database and migrations.

A separate isolated Electron run against that database measured 2,568 ms for
its sessions request, 976 ms for the resume request, a further 4,317 ms for
the host-ready wait, and 2,150 ms for the close request. The journal attributed
nearby main-loop stalls of 1,241–2,121 ms to `listRootSessions`; the close
operation itself recorded 3 ms, including 3 ms for host shutdown. The host
also had an unlabelled 3,738 ms stall during resume. These are single-run
observations on synthetic data, not a diagnosis of a particular user's machine;
the request durations include automation and queueing overhead.

The local generator and live driver are in the unversioned
`working-docs/tools/perf-bench/` directory. They retain their generated
database and isolated profiles under `working-docs/` for inspection.

A local one-million-call micro-benchmark of a trivial synchronous method
measured 5.27 ms without the adapter wrapper and 354.77 ms with it, or about
350 ns of wrapper overhead per call on that machine. It does not measure disk
I/O, async scheduling or the event-loop histogram's CPU cost. The histogram
uses a 20 ms resolution and its summary is sampled once per second; slow
records alone enter the bounded asynchronous write queue. The micro-benchmark
source is `working-docs/tools/perf-bench/overhead.ts` (local, unversioned).
