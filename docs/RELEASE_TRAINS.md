---
summary: "The Explorer's /trains view: who it is for, what it answers, the on-disk layout it reads from a repository's release train (queue, held, full-gate jobs, --with tests), and the carto.release-train/1 contract /api/trains serves."
read_when: ["Asking what the /trains view is for or whether a repository can use it", "Changing the /trains view or /api/trains", "Building a release train for another repository", "Deciding whether train state belongs in Cartographer or Roadmaip"]
---
# Release trains in the Explorer

`/trains` is a page in the Explorer that shows whether a repository's release
train is shipping, and what is in the way when it is not.

A release train is a queue that several agent sessions push branches into. One
process merges the ready branches, checks them once, deploys the result to
staging and lands it on the main branch. A train may run a longer gate after
staging. The page shows that job's result beside the latest recorded deploy.
Only the repository's promotion checks can confirm current eligibility.
[RELEASE_TRAIN_GUIDE.md](RELEASE_TRAIN_GUIDE.md) covers the pattern, who needs
one and how to build one.

## Who it is for

- **The person running several agent sessions on one repository.** Five
  sessions each report on their own branch; none of them reports on the queue.
  The page answers the questions that person has: did my change reach staging,
  did its full gate pass, is anything stuck, which branch is held and whose
  session is it. It opens on
  one sentence and a colour, so a glance is enough when the train is healthy.
- **An agent that has just queued a branch, or is asked how the train is
  doing.** It hands over a link, and the person gets a page that updates while
  the train runs. Pasted status text is out of date by the time it is read.
- **Someone building a train for their own repository.** The page reads plain
  files and asks nothing else of the train. Write the
  [layout below](#source-layout-what-a-train-writes) and the page appears.

## What Cartographer provides, and what it does not

Cartographer provides the page, the `/api/trains` JSON behind it, and the
status dot beside the Explorer's title. It reads a train's files and never
writes them.

It does not provide a train. No conductor script ships with it, and nothing
here queues, merges, tests or deploys. A repository with no
`.git/release-train/` directory has no page and no status dot, and the
Explorer looks the same as it did before this view existed.

One train writes this layout today: `scripts/train.sh` in the repository of
[El Niño Surfer](https://mindbendingpixels.com/elninosurfer/) (called
mavericks below), which is private. The field names and the examples on this
page are that train's. Three parts of the page read mavericks' scripts
specifically and stay empty for another train until it writes the same
files or log lines: [live gate progress](#live-gate-progress), the reasons
given for a unit run that timed out or lost its test machine, and the
[riders' `--with` tests](#the-full-gate-and---with-tests) read from
`train.log`.

## Where it lives

**Cartographer renders train state. Roadmaip does not store it. The train
script owns it.**

- The train script (mavericks `scripts/train.sh`, `scripts/gate.sh`) is the
  only writer. Its files under `.git/release-train/` and `.git/gate-receipts/`
  are the record. Cartographer reads them and never writes there.
- Cartographer is the session and event layer, and a train is live operational
  state made of sessions' work. Where the queue entry names the session that
  readied it, the view links that session's Memory thread. Missing IDs and
  `unknown` render without a link. So the view is a
  Cartographer route, `/trains`, on the Explorer (127.0.0.1:2527).
- Roadmaip is the plan: intent, phases, items. A train is delivery evidence,
  which the roadmaip spec keeps out of authored state. The two meet through the
  `Roadmap-Item:` trailers on a branch's commits: the view lists them per
  branch, read with `git log` from what staging serves to the branch head. It
  does not mark items done or write to any plan.
- No second state store. `/api/trains` is computed from the files on each
  request. Nothing is cached except discovery (60 s), the receipt index (by the
  receipts directory's mtime) and trailers (by commit range).

## What the view answers first

The page opens on a verdict: is the train doing its job? Everything else is
detail under it. The same verdict is a dot beside the Explorer's title on every
page (shown only when a repository has a train), and the tab's title and icon
while the view is open.

| Level | Meaning | Causes, worst first |
|---|---|---|
| red, "not shipping" | Work is stuck | Missing or dead conductor with unfinished work, staging unchanged for two hours while branches wait, or at least two consecutive trains missed staging |
| amber, "needs attention" | Check the evidence | Conflicting staging records, a missed train, missing or failed jobs, a stopped worker, held branches, a duplicate branch and head, or no usable history |
| green, "shipping" | The last train staged and nothing is held | Production still has its own checks |

The full gate turns the verdict amber and never red: staging still takes
fixes while production waits. It stops counting once production serves that
commit. A full gate that is queued, waiting or running under a live worker is
not a fault.

Under the verdict: four numbers (trains staged of those that ended in 24 hours,
the oldest branch waiting, staging deploys since production, the running gate's
progress), then one line from queue to gate to staging to production, then one
sentence on the recorded full gate, then held
branches grouped by cause, then the branches that finished: staged by a train,
or landed on the main branch as docs only. `computeHealth` and `groupHeld` in
`explorer/server/release-trains.js` own the rules; the sentences are written in
`explorer/src/components/release-trains-route.js`.

## Deep link

```
http://127.0.0.1:2527/trains?repo=mavericks
```

The header's status dot opens the same address. `/?trains=mavericks` is accepted as an alias. `/trains` with no repo lists every
repository that has a train, and opens it directly when there is only one. The
carto skill (`plugins/session-cartographer/skills/carto/SKILL.md`, "Release
trains") holds the agent recipe.

## Discovery

A repository has a train when its main checkout holds `.git/release-train/` as a
directory. Discovery scans the top level of the corpus root
(`$CARTOGRAPHER_DEV_DIR`, default `~/Documents/dev`). A worktree's `.git` is a
file, so worktrees are skipped; their train is the main checkout's.

## Source layout (what a train writes)

Any repository that writes this layout gets the view. Field names are
mavericks' as of 2026-12-23. Every field is optional to the reader; a missing
one renders as absent, not as an error.

```
.git/release-train/
  current.json      the train now or last: branch (candidate), state
                    (merging | staging | gating | staged | failed | blocked | stopped |
                    empty | "waiting for 15:00 PT to push and stage" | …),
                    startedAt, endedAt, reason, commit, members (space-separated).
                    An unfinished train needs a live conductor PID. If the PID
                    is missing or dead, interrupted is true and active is false.
                    `commit` is empty while it merges.
  queue/*.json      readied branches, one file each
  riding/*.json     branches on the train gating now
  held/*.json       branches held after a failed train or a red check
  done/*.json       branches that are done: staged by a train, or landed on the
                    main branch as docs only (state: landed)
  full-gate/<commit>.json   one job per staged commit: the full gate that decides
                    whether production may take it (see below)
  history.jsonl     one row per finished train: candidate, commit, state, at, members
  train.log         the conductor's log; `== <candidate>` opens each train's section,
                    `staged <sha> -> <url>` names the staging URL
  conductor         "<pid> <since>"
.git/release-log.jsonl   one row per deploy: target (staging | prod | …), commit, at.
                    The last staging and prod rows identify the recorded deploys.
                    The last staged train supplies staging when no deploy is logged.
.git/gate-receipts/
  .active-gate      "<pid> <short sha> <started> <run group>" while a gate runs
  <tree>.json       a passing gate: tree, commit, gatedAt, unit{pass,fail,seconds},
                    playtest{checks,seconds,retried[],scenarios{}}
  failed-<sha8>/    a failed gate: unit.log, scenarios.tsv, play-*.log, report-*.json
```

Entry files (`queue/`, `riding/`, `held/`, `done/`) carry `branch`, `head`,
`note`, `session`, `at`, plus `reason`/`heldAt` when held and
`candidate`/`candidateCommit`/`stagedAt` when done. A docs-only branch lands
without a train: its `done/` entry has `state: "landed"`, the main branch as
`candidate`, `landedAt`, and no `stagedAt`, because staging did not change.
The page shows these further fields when an entry has them and works without
them:

| Field | Meaning |
|---|---|
| `batch`, `batchReason` | The entry rides a smaller train after a failed one was split |
| `waiting` | Why it stayed queued while the main branch and staging conflict |
| `gateTries` | How often a gate could not run for it |
| `with` | The tests the session named with `ready --with a,b` (comma-separated). The train runs every rider's before it stages. The reader returns a list. |
| `stageTries` | How often the staging checks (build, smoke check, `--with` tests) could not run for it |
| `check`, `checkReason`, `checkLog`, `checkedAt`, `checkPid` | A check run on the branch before it boards (`running \| pass \| fail \| error \| skipped`). Mavericks no longer runs one. |

`alsoRiding` requires the same branch and head on the train and in the queue.
A newer head can legitimately queue while the previous head rides.

The page reads none of the other folders a train may keep beside these.
Mavericks' train also writes `bin/`, `checks/`, `with-logs/` and
`notifications/`, and in `full-gate/` the job logs, two lock files and
`worker.log`. `with-logs/` holds only the last train's test output, so the
page takes the `--with` result from that train's section of `train.log`
instead.

### The full gate and `--with` tests

Since 2026-12-22 mavericks' train stages after a build, a browser smoke check
and each rider's `--with` tests. A separate worker
(`scripts/train-full-gate.py`) then runs the whole gate on the staged commit.
Its result holds no branch and fails no train. A passing job records what
happened then. A later rerun can withdraw the tree receipt, and another
commit may share the same tree. Cartographer neither runs the producer's
promotion checks nor certifies a release. Verify the current tree receipt
and production ancestry through the repository's promotion workflow.

`full-gate/<commit>.json` is named by the full 40-character commit:

| Field | Meaning |
|---|---|
| `commit`, `branch`, `base` | The staged commit, its train's candidate, and what staging served before |
| `state` | `queued`, `waiting` (for the gate slot), `running`, `passed`, `failed`, or `superseded` (retired because a later staged commit's job covers it) |
| `reason` | Why it failed or was retired; local paths included |
| `queuedAt`, `updatedAt`, `attempt`, `retry` | When it was submitted and last changed; a retry raises `attempt` |
| `pid` | The worker, while `waiting` or `running`; null otherwise |
| `riders` | The `riding/` entries as they were when the train staged |
| `covered` | `{ <earlier commit>: [riders] }` for jobs this one retired |

The reader reports the job for the commit staging serves as
`staging.fullGate`, every queued, waiting or running job as `fullGates`, and
each staged train's job state on its `history` row. A `waiting` or `running`
job whose `pid` is gone has `alive: false`: nothing will finish it until the
worker is started again. A running job's live progress comes from the same
temp directory as [a train's gate](#live-gate-progress), found through
`.git/gate-receipts/.active-gate`. A failed job's evidence is the gate's
`failed-<sha8>/` directory, a passed job's is its receipt.

Held reasons the train writes for its staging checks group as
`staging-checks-failed` ("failed build, smoke or its --with checks") and
`staging-checks-could-not-run` ("staging checks could not finish twice"). The
sentences older trains wrote ("failed its gate", "the gate could not finish
twice") still group as before.

The `--with` result for the current or last train is read from four kinds of
line in its `train.log` section: `--with checks: unit <files>; scenarios
<names>`, `scenario <name>: exit <n>`, `unit: ℹ pass N ℹ fail N (exit <n>)`,
and `--with failed: …` or `--with could not run: …`.

`scenarios.tsv` rows are `name  attempts  exit  host`. Exit `0` indicates a
pass, and `skip` indicates early cancellation. Other exits indicate failures
unless the producer lists the scenario in `timed-out.txt`, `unstable.txt` or
`no-result.txt`. Those files also flag inconclusive retries with a zero exit.
The view keeps those classifications separate from confirmed failures, both
on the current job and in history.

### Live gate progress

This part reads mavericks' gate and no other. While a train gates, or the full gate runs on a staged commit, `gate.sh` works in `$TMPDIR/mav-gate.<suffix>/` and names
its BIGFU group `mav-<sha8>-<pid>-<suffix>` in the train's section of
`train.log`, and in its own lock, `.git/gate-receipts/.active-gate`. The reader
takes the suffix from the log section, or from the lock when the conductor was
started in a terminal and wrote no section, and reads `plan`
(play host, lanes, unit host, then one scenario per line), `sc-<name>.tsv` per
finished scenario, `claimed-*` markers for running ones, `unit.log`
(`ℹ pass N` / `ℹ fail N` once the suite ends) and `cancelled`. When the
directory is not on this machine the view says so and waits for the receipt.
A train is given the lock's progress only when the lock names that train's
commit, so a train that is still merging does not show the full gate's.
If a newer job is queued, the running job's progress retains its own SHA.

## Contract: `carto.release-train/1`

`GET /api/trains` → `{ contract, root, trains: [{ repo, state, queued, held, staging, health }] }`

`GET /api/trains?repo=<name>` → one repository's state; 404 with `known` for an
unknown repo. Both refuse a foreign Host, Origin or cross-site fetch, as every
UI-host route does. The index marks an unreadable repository as
`unavailable` and continues to list the others.

```jsonc
{
  "contract": "carto.release-train/1",
  "repo": "mavericks", "repoPath": "…", "generatedAt": "ISO",
  "health":    { "level": "red|amber|green",
                 "code": "stuck|stale|failing|staging-disputed|last-missed|full-gate-failed|full-gate-stopped|full-gate-missing|worker-stopped|held|duplicates|no-history|moving|idle",
                 "sinceStagedMs", "misses", "recentStates": [], "lastFailed": ["scenario"],
                 "queued", "riding", "held", "duplicates", "active", "staleAfterMs",
                 "fullGate": "<staging.fullGate.state>" | null, "fullGateFailed": ["scenario"] },
  "staging":   { "url", "commit", "candidate", "stagedAt", "loggedCommit",
                 "source": "release-log|history" | null, "disputed", "gateMissing", "workerStopped",
                 "fullGate": FullGate | null },
  "production": { "commit", "at", "stagingDeploysSince" } | null,              // from release-log.jsonl
  "conductor": { "pid", "since", "alive" } | null,                           // alive: signal-0 probe
  "train": {                                                                  // current.json, or null
    "candidate", "state", "active", "interrupted", "commit", "startedAt", "endedAt", "reason",
    "members": ["branch"], "elapsedMs",
    "gate": null | { "found": false, "localFallbacks": [] } | {
      "found": true, "playHost", "lanes", "unitHost", "cancelled", "localFallbacks": ["scenario"],
      "unit": { "state": "absent|running|passed|failed", "pass", "fail", "reason" },
      "scenarios": [{ "name", "state": "pending|running|passed|passed-retry|failed|skipped", "attempts", "exit", "host", "fallback" }],
      "counts": { "total", "passed", "failed", "skipped", "running", "pending", "retried" }
    },
    "withChecks": null | { "units": ["test"], "unit": null | { "pass", "fail", "exit" },
                           "scenarios": [{ "name", "exit", "state": "running|passed|failed|error" }],
                           "failed": [], "couldNotRun": [], "state": "running|passed|failed|error" },
    "log": ["last 14 lines of this train's train.log section"]
  },
  "riding": [Entry], "queue": [Entry], "held": [Entry], "recentlyLanded": [Entry],
  "fullGates": [FullGate],                                                    // queued, waiting or running; oldest first
  "heldGroups": [{ "kind": "gate-failed|gate-alone|gate-could-not-run|staging-checks-failed|staging-checks-could-not-run|conflict|check-failed|other",
                   "candidate", "commit", "startedAt", "failed": [], "alone", "reason", "entries": [Entry], "oldestHeldAt", "newestHeldAt" }],
  "oldestWaiting": { "branch", "at", "bucket" } | null,
  "recent": { "windowMs", "ended", "staged" },
  "history": [{ "candidate", "commit", "state": "staged|failed|stopped", "at", "startedAt", "durationMs", "members",
               "fullGate": null | { "state", "updatedAt", "attempt", "detail", "evidence" },         // staged rows with a job
               "evidence": null | { "kind": "receipt", … } | { "kind": "failure", "unit", "failedScenarios", "skippedScenarios", "timedOut", "unstable", "inconclusive", … } | { "kind": "aborted", "reason" } }],
  "typical": { "n", "medianMs", "p25Ms", "p75Ms", "minMs", "maxMs" } | null,  // staged trains only
  "stats":   { "trains", "staged", "failed", "stopped", "blocked" }
}
// Entry: { bucket, branch, head, note, session, at, with: ["test"],
//          check, checkReason, checkLog, checkedAt, checkAlive,
//          reason, heldAt, candidate, candidateCommit, stagedAt,
//          state ("landed" for a docs-only landing), landedAt,
//          batch, batchReason, waiting, gateTries, stageTries, alsoRiding, conflictFiles (held, conflict only),
//          roadmapItems: [], roadmapLocales: { [item]: { id, planId, title, state, file, startLine, endLine, locale, deeplink } } }
// FullGate: { commit, candidate, base, state: "queued|waiting|running|passed|failed|superseded", pending,
//             alive (waiting or running: is the worker's pid alive; else null),
//             reason (the train's text, local paths included), detail (the same without the path-only sentences),
//             queuedAt, updatedAt, attempt, retry,
//             riders: [{ branch, session, with: [] }], covers: [{ commit, riders: [] }],
//             evidence: null | receipt (passed) | failure (failed), as on a history row,
//             gate: null | the same shape as train.gate (running, worker alive) }
```

The contract is still `/1`. Everything added on 2026-12-23 is a new field or
a new value of `health.code` and `heldGroups[].kind`; no field changed
meaning. A client that predates them reads the same values as before. A
breaking change to a field bumps the contract to `/2`.

Derivations, so a reader knows what each number is:

- `startedAt` of a past train is parsed from its candidate name
  (`release/train-YYYYMMDD-HHMMSS`, UTC); `durationMs` is `at` minus that.
- `typical` is the spread of staged trains in the last 40, not failed ones: a
  failed train often ends early.
- Queue order is readied order (`at`), which is boarding order.
- `checkAlive: false` marks a queued `running` check whose process is gone; once a
  branch boards (`riding`) or is held, `checkAlive` is `null`.
- A `train.log` section (`== release/train-…`) that is not active and wrote no
  `history.jsonl` row appears in `history` as `state: "stopped"` with
  `evidence: { kind: "aborted", reason }`.
- `roadmapLocales` resolves each `Roadmap-Item` trailer against the repository's
  `roadmap.toml` and `roadmap.archive.toml` (mtime-cached, read-only), carrying
  1-based `startLine`/`endLine` and `file://…#Lstart-Lend` deeplinks.
- History is newest first, capped at 40 rows. `stats` describes this table.
  `recent` counts all recorded end times in the last 24 hours, before the cap.
  A stopped log section with no recorded end does not enter that count.
- `staging.disputed` flags disagreement between deploy and train records.
  The reader uses the deploy log first and joins jobs by that commit.
  Check the actual build when records disagree. A missing job after a
  submission is reported separately from a train that never ran full gates.

A breaking change to these fields bumps the contract to `/2`.

## Code

- `explorer/server/release-trains.js`: the reader and the contract. It reads
  on the main thread. That is not the corpus-named-file case the Explorer
  guide forbids: the paths are fixed, under the corpus root the Explorer
  already reads its logs from (so it holds that folder's grant), or in the
  per-user temp directory, which macOS privacy controls do not guard.
- `explorer/server/trains-route.js`: `/api/trains`, a Vite plugin on the UI
  host like Internals, so it needs neither the API on 2526 nor Turbo.
- `explorer/src/components/TrainsStatusLink.jsx`: the header's status dot. It
  sits beside the title, not in the nav, because a seventh nav item wraps the
  tabs at 360 px.
- `explorer/src/components/ReleaseTrains.jsx`, `release-trains-route.js`: the
  view, its address grammar and the verdict's wording. Details refresh every
  10 seconds during an active train or pending gate and every minute otherwise.
  The index refreshes every minute. Errors clear stale verdicts until recovery.
- `tests/unit/release-trains.test.js`: a fixture train mid-gate, with and
  without the check fields; asserts the train's directory is unchanged after a
  read.
