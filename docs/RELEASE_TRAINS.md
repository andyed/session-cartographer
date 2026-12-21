---
summary: "Release-train view: why it lives in Cartographer, the on-disk layout it reads, and the carto.release-train/1 contract /api/trains serves."
read_when: ["Changing the /trains view or /api/trains", "Adding a release train to another repository", "Deciding whether train state belongs in Cartographer or Roadmaip"]
---
# Release trains

A release train batches branches through one gate run and stages the result.
Mavericks runs one (`scripts/train.sh`): sessions push a branch and run
`train.sh ready`; one gate run (unit suite plus ~40 playtest scenarios on BIGFU,
about 40–55 minutes) covers every queued branch; the candidate is staged and
`build.json` names its commit. With several agent sessions at once, a person
needs the train's state at a glance, from a link an agent hands them.

How the train itself behaves, how to use it and how to add one to another
repository: [RELEASE_TRAIN_GUIDE.md](RELEASE_TRAIN_GUIDE.md).

## Where it lives

**Cartographer renders train state. Roadmaip does not store it. The train
script owns it.**

- The train script (mavericks `scripts/train.sh`, `scripts/gate.sh`) is the
  only writer. Its files under `.git/release-train/` and `.git/gate-receipts/`
  are the record. Cartographer reads them and never writes there.
- Cartographer is the session and event layer, and a train is live operational
  state made of sessions' work: each queue entry names the session that readied
  it, and the view links that session's Memory thread. So the view is a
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
| red, "not shipping" | Nothing is getting through | Branches queued and no train running; staging unchanged for two hours while branches wait; the last two or more trains did not stage |
| amber, "needs attention" | Moving, but something needs a person | The last train did not stage; branches are held; a branch is queued while it already rides |
| green, "shipping" | The last train staged and nothing is held | |

Under the verdict: four numbers (trains staged of those that ended in 24 hours,
the oldest branch waiting, staging deploys since production, the running gate's
progress), then one line from queue to gate to staging to production, then held
branches grouped by cause. `computeHealth` and `groupHeld` in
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
mavericks' as of 2026-12-20. Every field is optional to the reader; a missing
one renders as absent, not as an error.

```
.git/release-train/
  current.json      the train now or last: branch (candidate), state
                    (gating | staged | failed | "waiting for pre-boarding checks" | …),
                    startedAt, endedAt, reason, commit, members (space-separated)
  queue/*.json      readied branches, one file each
  riding/*.json     branches on the train gating now
  held/*.json       branches held after a failed train or a red check
  done/*.json       branches that landed
  history.jsonl     one row per finished train: candidate, commit, state, at, members
  train.log         the conductor's log; `== <candidate>` opens each train's section,
                    `staged <sha> -> <url>` names the staging URL
  conductor         "<pid> <since>"
.git/release-log.jsonl   one row per deploy: target (staging | prod | …), commit, at.
                    Production's commit and age come from the last prod row.
.git/gate-receipts/
  .active-gate      "<pid> <short sha> <started> <run group>" while a gate runs
  <tree>.json       a passing gate: tree, commit, gatedAt, unit{pass,fail,seconds},
                    playtest{checks,seconds,retried[],scenarios{}}
  failed-<sha8>/    a failed gate: unit.log, scenarios.tsv, play-*.log, report-*.json
```

Entry files (`queue/`, `riding/`, `held/`, `done/`) carry `branch`, `head`,
`note`, `session`, `at`, plus `reason`/`heldAt` when held and
`candidate`/`candidateCommit`/`stagedAt` when done. The pre-boarding check
(branch `chore/train-fail-fast`) adds `check` (`running | pass | fail | error |
skipped`), `checkReason`, `checkLog`, `checkedAt` and `checkPid`. The view shows
them when present and works without them.

Mavericks branches queued on 2026-12-21 (`fix/train-quarantine`,
`chore/train-drop-check`) remove the pre-boarding check and its fields, and add
entry fields the view shows when present: `batch` and `batchReason` (the entry
rides a smaller train after a red gate was split), `waiting` (why it stayed
queued while the main branch and staging conflict) and `gateTries` (how often a
gate could not run for it). `alsoRiding` is the reader's own: a queued branch
that already rides the train that is out.

`scenarios.tsv` rows are `name  attempts  exit  host`; exit `0` passed, `skip`
was cancelled by the fail-fast gate after a unit failure, anything else failed.

### Live gate progress

While a train gates, `gate.sh` works in `$TMPDIR/mav-gate.<suffix>/` and names
its BIGFU group `mav-<sha8>-<pid>-<suffix>` in the train's section of
`train.log`, and in its own lock, `.git/gate-receipts/.active-gate`. The reader
takes the suffix from the log section, or from the lock when the conductor was
started in a terminal and wrote no section, and reads `plan`
(play host, lanes, unit host, then one scenario per line), `sc-<name>.tsv` per
finished scenario, `claimed-*` markers for running ones, `unit.log`
(`ℹ pass N` / `ℹ fail N` once the suite ends) and `cancelled`. When the
directory is not on this machine the view says so and waits for the receipt.

## Contract: `carto.release-train/1`

`GET /api/trains` → `{ contract, root, trains: [{ repo, state, queued, held, staging, health }] }`

`GET /api/trains?repo=<name>` → one repository's state; 404 with `known` for an
unknown repo. Both refuse a foreign Host, Origin or cross-site fetch, as every
UI-host route does.

```jsonc
{
  "contract": "carto.release-train/1",
  "repo": "mavericks", "repoPath": "…", "generatedAt": "ISO",
  "health":    { "level": "red|amber|green", "code": "stuck|stale|failing|last-missed|held|duplicates|moving|idle",
                 "sinceStagedMs", "misses", "recentStates": [], "lastFailed": ["scenario"],
                 "queued", "riding", "held", "duplicates", "active", "staleAfterMs" },
  "staging":   { "url", "commit", "candidate", "stagedAt", "loggedCommit" },   // last staged train
  "production": { "commit", "at", "stagingDeploysSince" } | null,              // from release-log.jsonl
  "conductor": { "pid", "since", "alive" } | null,                           // alive: signal-0 probe
  "train": {                                                                  // current.json, or null
    "candidate", "state", "active", "commit", "startedAt", "endedAt", "reason",
    "members": ["branch"], "elapsedMs",
    "gate": null | { "found": false, "localFallbacks": [] } | {
      "found": true, "playHost", "lanes", "unitHost", "cancelled", "localFallbacks": ["scenario"],
      "unit": { "state": "absent|running|passed|failed", "pass", "fail", "reason" },
      "scenarios": [{ "name", "state": "pending|running|passed|passed-retry|failed|skipped", "attempts", "exit", "host", "fallback" }],
      "counts": { "total", "passed", "failed", "skipped", "running", "pending", "retried" }
    },
    "log": ["last 14 lines of this train's train.log section"]
  },
  "riding": [Entry], "queue": [Entry], "held": [Entry], "recentlyLanded": [Entry],
  "heldGroups": [{ "kind": "gate-failed|gate-alone|gate-could-not-run|conflict|check-failed|other",
                   "candidate", "commit", "startedAt", "failed": [], "reason", "entries": [Entry], "oldestHeldAt", "newestHeldAt" }],
  "oldestWaiting": { "branch", "at", "bucket" } | null,
  "recent": { "windowMs", "ended", "staged" },
  "history": [{ "candidate", "commit", "state": "staged|failed|stopped", "at", "startedAt", "durationMs", "members",
               "evidence": null | { "kind": "receipt", … } | { "kind": "failure", "unit", "failedScenarios", "skippedScenarios", … } | { "kind": "aborted", "reason" } }],
  "typical": { "n", "medianMs", "p25Ms", "p75Ms", "minMs", "maxMs" } | null,  // staged trains only
  "stats":   { "trains", "staged", "failed", "stopped", "blocked" }
}
// Entry: { bucket, branch, head, note, session, at,
//          check, checkReason, checkLog, checkedAt, checkAlive,
//          reason, heldAt, candidate, candidateCommit, stagedAt,
//          batch, batchReason, waiting, gateTries, alsoRiding, conflictFiles (held, conflict only),
//          roadmapItems: [], roadmapLocales: { [item]: { id, planId, title, state, file, startLine, endLine, locale, deeplink } } }
```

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
- History is newest first, capped at 40 rows.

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
  view, its address grammar and the verdict's wording. It polls every 10 s while a train gates and
  every minute otherwise.
- `tests/unit/release-trains.test.js`: a fixture train mid-gate, with and
  without the check fields; asserts the train's directory is unchanged after a
  read.
