---
summary: "Spec for showing running release gates in standup and refusing a second one: what the gate lock already records and what is missing."
read_when:
  - "Changing how standup reports long-running shared jobs"
  - "Adding a lease for a release gate, a test machine or a device"
---
# Running gates in standup

Status: spec, 2026-12-29. Nothing here is built. Plan item
`standup-gate-coordination`.

## What the person sees

```text
RUNNING NOW
  mavericks  full gate  1697ee78  45m  started by the release train
CONTENTION
  …
```

An agent about to start a gate sees that one is running, for which commit and
for how long. It then queues its branch or waits. The person can ask any session
"what is the machine busy with?" and get the same answer.

## Why

On 2026-11-29 five or more sessions each started a full mavericks gate within
minutes of one another, at about 60 minutes each. Andy: "standup should have
avoided this / but we had no leader?" Standup reported shared files and had
nothing to say about shared jobs.

## What has changed since

Mavericks solved much of this itself in December.

- `scripts/gate.sh` holds a lock at `.git/gate-receipts/.active-gate` with four
  fields: process id, short commit, start time and run group. A second gate is
  refused while that process is alive.
- A full gate belongs to the release train. `gate.sh` refuses one started for a
  single change.
- The Explorer reads the same lock: `activeGateGroup()` in
  `explorer/server/release-trains.js`. `/trains` shows gate progress.
- The mavericks plan has its own `release-owner` item, which covers who may
  deploy or promote.

So the pileup can no longer happen in one mavericks clone. The gap is
visibility. While this was written the lock held `84074 1697ee78
2026-12-30T03:10:29Z`, the process had run for 45 minutes, and nothing in
standup mentioned it.

## Approach

Standup reads the locks that jobs already write. For each repository on the
roster it looks for `.active-gate`, checks that the process is alive, and prints
one line. It never writes or removes a lock.

Move the lock parsing out of `release-trains.js` into one small shared module,
so `/trains` and standup agree. Then let any repository take part by writing one
file per job:

```json
{"schema":"carto.job/1","kind":"gate","commit":"1697ee78","pid":84074,
 "host":"cylon","session":"…","started":"2026-12-30T03:10:29Z"}
```

in `<git common dir>/carto-jobs/<kind>.json`. The common directory is shared by
all worktrees of a clone, so every worktree sees the same jobs. Mavericks need
not change: its existing lock is read as it is.

Rejected: a lease that Cartographer grants. Cartographer would then stand
between a person and a release, and a stale lease would block shipping.
`docs/RELEASE_TRAINS.md` settles ownership: the train script writes, and
Cartographer reads. Also rejected: finding gates by scanning process names,
which breaks on every rename and cannot give the commit.

## Leader

The second criterion asks for a single release leader. In mavericks that exists:
the train conductor is the only thing that starts a full gate. For other
repositories the refusal belongs in their own gate script. Cartographer can ship
a helper, `carto-job run --kind gate -- <command>`, that writes the file, refuses
when a live job of that kind exists, and removes the file on exit. Build it when
a second repository needs it.

## First slice

The RUNNING NOW section for `.active-gate` only, in text and `--json`. That is
one reader and one section, and it would have shown the November pileup to the
second session.

## Risks and limits

- **Process ids get reused.** Compare the process start time with the lock's
  start time, and print "stale lock" when they disagree.
- **Other machines.** A lock is local to one clone. A job started from another
  clone or on BIGFU is invisible. Say "on this Mac" in the heading rather than
  suggest the list is complete. `docs/STANDUP_SHARED_GOAL_PLAN.md` describes the
  drill that would test two clones.
- **Two starts at once.** `gate.sh` uses `shlock` to claim before writing. The
  helper must create its file exclusively for the same reason.

## How each criterion is checked

- `gate-lease`: a fixture repository with a live lock, a dead one and none.
  Standup prints one job, one stale lock and nothing.
- `release-leader`: two simultaneous starts of the helper in linked worktrees.
  One runs, and the other exits non-zero and names the first.
- `postmortem-verified`: two simulated sessions, where the second runs standup
  while the first holds the lock and sees it.

## Open decisions

1. Close the leader half here, now that mavericks has the train? Recommend
   keeping the criterion and marking it as wanted only when a second repository
   needs it.
2. Should BIGFU jobs be listed too? Recommend a separate later slice, because it
   needs a network call and standup should stay fast.
