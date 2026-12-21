---
summary: "How the release train works and how to use it: several agent sessions push branches, one conductor merges them, gates the set once, stages it and lands it. Rules for what happens when something fails."
read_when:
  - "Working in a repository that ships through a release train"
  - "Adding a release train to another repository"
  - "A branch is held, a train is blocked, or nothing has reached staging"
---
# The release train: design and use

A release train lets several agent sessions work on one repository at once and
still ship through a single test run. Each session pushes a branch and says it
is ready. One process, the conductor, merges every ready branch into one
commit, runs the gate on that commit once, deploys it to staging and puts it on
the main branch.

The reference implementation is `scripts/train.sh` in the mavericks repository
(El Niño Surfer), about 470 lines of bash with no dependencies beyond git and
node. [RELEASE_TRAINS.md](RELEASE_TRAINS.md) covers the Explorer's `/trains`
view and the files it reads. This page covers how the train behaves and how to
work with it.

> **Status, 2026-12-21.** Three behaviours below are written and tested in
> mavericks but were still queued for its main branch when this page was
> written: quarantine after a red gate, automatic landing, and no check before
> boarding (branches `fix/train-quarantine`, `chore/train-drop-check`). The
> production guard is on `fix/promote-rollback-guard`.

## Why a train

A full gate is slow: in mavericks, a unit suite plus about 40 scripted
playtests, 40 to 55 minutes on a second machine. With five sessions each
gating their own change, the machine is busy all day and each session waits
for the others. Deploying to a shared staging site from five sessions also
means one deploy can remove what another just put there.

The train makes the gate a shared cost. Ten ready branches cost one gate, not
ten, and only the conductor deploys.

## Using it

```sh
git push -u origin <branch>
scripts/train.sh ready -m "<what it changes>"   # queue the branch; starts a train if none is out
scripts/train.sh wait                           # exit 0 when staged, exit 1 when held, with the reason
scripts/train.sh status                         # what staging serves, what is riding, queued and held
```

| Command | What it does |
|---|---|
| `ready [<branch>] [-m "<note>"]` | Queues a pushed branch. Starts a conductor when none is running. A branch already on staging, or already riding at that commit, queues nothing. |
| `wait [<branch>]` | Blocks until the branch is staged (exit 0) or held (exit 1). |
| `status [--json]` | Staging's commit, the running train and its state, riders, the queue, held branches and why. |
| `drop <branch>` | Takes a branch off the queue or the held list. |
| `run` | Runs trains in the foreground until the queue is empty. `ready` normally does this for you. |
| `land` | Puts the last staged train on the main branch. A train does this itself; the command is for when that step failed. |

Rules for a session:

- **Never run the full gate or the staging deploy for your own change.** Both
  scripts refuse outside the train. Single test files and single playtest
  scenarios are yours to run, and you should run the ones your change touches
  before `ready`.
- **Read the whole `status` output before any train action.** Another session
  may have readied, held or merged something a minute ago.
- **A branch that is held is yours to fix.** The reason names the conflicting
  files or the failing scenarios. Fix, push, `ready` again.
- **Don't push to the main branch files the gate covers.** Send them through
  the train. A direct push that touches the same lines as a staged train is
  how the main branch and staging come to conflict.

## One train

```
origin/main ──┐
staging's commit ──┤ merge ─► candidate ─► gate (once) ─► push release/train-<utc>
ready branches ──┘                                    ─► deploy to staging
                                                      ─► land on origin/main
```

1. Start from `origin/main` in a temporary worktree.
2. Merge the commit staging serves. Staging never loses what it has.
3. Merge each queued branch, oldest first. A branch that conflicts is held
   and the train leaves without it.
4. Regenerate derived files (digests of generated data), so those never need a
   hand merge.
5. Gate that one commit. The gate and the deploy script are the candidate's own
   copies, run from its worktree.
6. Push the candidate as `release/train-<utc>`, deploy it to staging, and land
   it on `origin/main`.

Branches readied while a train is out board the next one, which leaves as soon
as the current one ends. The queue batches itself; nothing waits on a timer.

## When something fails

The rule: set aside what failed and keep the rest moving. A train stops for a
person only when no mechanical step is left.

| What happened | What the train does |
|---|---|
| A branch conflicts with the candidate | Holds that branch, with the files. The others ride. |
| The gate is red | Splits the riders into two smaller trains and gates each, again until the failing branch rides alone. Only that branch is held; the rest are staged on the way. |
| The gate could not run, or timed out with no failing test | Queues the same riders once more. After a second time, holds them: a gate that cannot finish twice needs a person. |
| The main branch and staging conflict | Leaves from staging's commit, without the main branch, carrying every rider that merges onto it. Riders that include the main branch's side wait in the queue. A queued branch that merges the two settles it. |
| No rider can leave at all | The train is blocked and says which files. One session merges the main branch and staging's commit on a branch, pushes it and readies it. |
| The main branch moved while the train was out | Lands with a merge commit. If that merge conflicts, the next train carries both. |

Quarantine costs gates: one failing branch among four takes up to three more
runs. A unit failure cancels the rest of a gate early, so those runs are
usually short, but the price of the whole design is set by how long a gate
takes. Shortening the gate is worth more than any rule on this page.

## Design decisions

**One writer.** Only the conductor deploys to staging and only it moves the
main branch for gated files. A lock (`shlock`, or `mkdir`) makes sure one
conductor runs.

**State is files in the shared git directory.** `.git/release-train/` holds
`queue/`, `riding/`, `held/` and `done/` as one JSON file per branch, plus
`current.json`, `history.jsonl` and `train.log`. Every worktree of the checkout
sees the same queue, from any agent, and none of it is pushed. Moving a file
between folders is the state change, so a reader never sees a half-written
state.

**The gate is the only test run.** There is no check before boarding. An
earlier version ran the unit suite on each branch first. Over a day it ran 27
times, caught one failing branch, gave no verdict ten times, and took about
five hours of the gate's machine. Splitting a red train does the same job only
when it is needed.

**A receipt, keyed on the tree.** A passing gate writes a receipt named by the
commit's tree hash. Staging and production require the receipt and do not test
again, and a merge or rebase that leaves the files identical keeps it.

**The conductor runs the main branch's copy of the script.** It snapshots
`scripts/train.sh` from `origin/main` into `.git/release-train/bin/` and runs
that. The checkout that called `ready` may be on an old branch, hold
uncommitted edits, or be deleted while the train is out.

**Staging contains the main branch, and the main branch contains staging.**
Every candidate merges staging's commit, and every staged candidate lands. When
the two can only differ by what is in flight, they cannot drift into a conflict
that stops every train.

**Production never loses what it serves.** `promote.sh prod` requires a gate
receipt and refuses a commit that does not contain the commit in production's
live `build.json`. A deliberate rollback names its reason
(`PROD_DROP="<why>"`). A staging deploy that skipped the gate has no receipt
and so cannot be promoted.

**Temporary worktrees are removed by a trap that can still see its variables.**
Under `set -u`, an `EXIT` trap that reads a function's `local` fails after the
function returns, and the cleanup never runs. One such trap left 592 folders
and 13 GB behind in a day. The test suite now counts what is left in the temp
directory after every case.

## Adding a train to another repository

The script needs three things from the repository:

| Piece | Contract |
|---|---|
| A gate | `scripts/gate.sh <commit>`: exit 0 means the commit passed. The train sets `TRAIN=1`. Exit 1 means a test failed; any other code means the gate could not run. For named failures, write `.git/gate-receipts/failed-<short sha>/scenarios.tsv` (`name  attempts  exit  host`) and `unit.log`. |
| A staging deploy | `scripts/deploy-staging.sh <commit>`: deploys a pushed commit and exits 0. |
| A way to read what staging serves | A `build.json` with a `commit` field at a known URL (`TRAIN_BUILD_JSON`). |

Settings, all optional: `TRAIN_REMOTE` (default `origin`), `TRAIN_TRUNK`
(`main`), `TRAIN_DIR` (the state folder), `TRAIN_GATE` and `TRAIN_STAGE`
(replace the two scripts), `TRAIN_NO_LAND=1` (leave the main branch alone),
`TRAIN_SELF=1` (run the caller's copy of the script, for developing the train),
`TRAIN_POLL` (seconds between `wait` polls).

`scripts/test-train.sh` runs the whole train against a scratch repository with
a bare origin and stand-in gate and deploy scripts. It needs no network and
takes about a minute; run it after any change to the train.

A repository that writes the layout above gets the Explorer's `/trains` view
with no further work. See [RELEASE_TRAINS.md](RELEASE_TRAINS.md).

## What it does not do

- It does not resolve a real content conflict. It keeps everything else moving
  and says which files need a decision.
- It does not find which commit inside a branch broke the gate. It finds the
  branch.
- It does not promote to production. That stays a separate command, run on a
  person's word.
- It does not make a slow gate fast.
