---
summary: "The release-train pattern for a repository several agent sessions work on at once: who needs one, what it costs, how it behaves when something fails, and what a train must write for the Explorer's /trains view."
read_when:
  - "Deciding whether a repository needs a release train"
  - "Working in a repository that ships through a release train"
  - "Building a release train for another repository"
  - "A branch is held, a train is blocked, or nothing has reached staging"
---
# The release train: who needs one and how it works

A release train lets several agent sessions work on one repository at once and
ship through one shared set of checks. Each session pushes a branch and says it
is ready. One process, the conductor, merges every ready branch into one
commit, checks that commit, deploys it to staging and puts it on the main
branch.

## Who this is for

**You need a train when all three are true:**

- Several agent sessions change the same repository at the same time.
- The repository has a shared target only one of them should write, such as a
  staging site.
- The checks before that target are slow enough that sessions wait on each
  other for the machine that runs them.

Without a train, five sessions each run the slow checks for their own change,
the test machine is busy all day, and one session's staging deploy removes
what another just put there.

**You do not need one** when one session works at a time, or when the whole
test suite runs in a minute or two. Push and test directly.

**What Session Cartographer provides is the view, not the train.** The
Explorer's `/trains` page shows any train that writes the files in
[RELEASE_TRAINS.md](RELEASE_TRAINS.md). Cartographer ships no conductor. The
train described here is `scripts/train.sh` in the repository of
[El Niño Surfer](https://mindbendingpixels.com/elninosurfer/) (called
mavericks below), which is private, so the script is not available to copy.
Read this page as a design to build from: the flow, the failure rules and the
decisions behind them. [Building your own](#building-your-own) lists what
yours has to write.

| You are | Read |
|---|---|
| Deciding whether to build a train | This section and [What it costs](#what-it-costs) |
| An agent session in a repository that has one | [What a session does](#what-a-session-does) and [When something fails](#when-something-fails) |
| The person watching several sessions ship | [RELEASE_TRAINS.md](RELEASE_TRAINS.md): the `/trains` view |
| Building a train for your own repository | [One train](#one-train), [Design decisions](#design-decisions), [Building your own](#building-your-own) |

## What it costs

The train makes the checks a shared cost: ten ready branches cost one run, not
ten. In exchange it adds a queue, a conductor process that has to stay alive,
and state that a person needs to be able to see. The last one is why the
`/trains` view exists.

How long a branch waits is set by how long the checks before staging take.
Mavericks first ran its full gate (a unit suite plus about 40 scripted
playtests, 40 to 55 minutes on a second machine) before every staging deploy.
It now stages after a build and a short browser check, and runs the full gate
afterwards, before production. Keeping the checks in front of staging short is
worth more than any rule on this page.

## What a session does

These are mavericks' commands. A train of your own needs the same four verbs,
whatever it calls them.

```sh
git push -u origin <branch>
scripts/train.sh ready -m "<what it changes>"   # queue the branch; starts a train if none is out
scripts/train.sh wait                           # exit 0 when staged or docs landed, exit 1 when held
scripts/train.sh status                         # what staging serves, what is riding, queued and held
```

| Command | What it does |
|---|---|
| `ready [<branch>] [-m "<note>"] [--with a,b]` | Queues a pushed branch and starts a conductor when none is running. `--with` names the test files or playtest scenarios that cover the change; the train runs them before it stages. A branch already on staging, or already riding at that commit, queues nothing. |
| `wait [<branch>]` | Returns 0 for a staged branch or a docs-only landing on main. A docs landing leaves staging unchanged. Returns 1 for a held branch. |
| `status [--json]` | Staging's commit, the running train and its state, riders, the queue, held branches and why. |
| `drop <branch>` | Takes a branch off the queue or the held list. |
| `run` | Runs trains in the foreground until the queue is empty. `ready` normally does this for you. |
| `land` | Puts the last staged train on the main branch. A train does this itself; the command is for when that step failed. |
| `full-gate [<sha>]` | Resumes the full-gate worker, or retries one staged commit. |

Rules for a session:

- **Never run the full gate or the staging deploy for your own change.** Both
  scripts refuse outside the train. Single test files and single playtest
  scenarios are yours to run, and you should run the ones your change touches
  before `ready`.
- **Read the whole `status` output before any train action.** Another session
  may have readied, held or merged something a minute ago.
- **A branch that is held is yours to fix.** The reason names the conflicting
  files or the failing check. Fix, push, `ready` again.
- **Don't push to the main branch files the checks cover.** Send them through
  the train. A direct push that touches the same lines as a staged train is
  how the main branch and staging come to conflict.

## One train

```
origin/main ───────┐
staging's commit ──┤ merge ─► candidate ─► named tests, build, browser check
ready branches ────┘                    ─► deploy to staging
                                        ─► land on origin/main
                                        ─► full gate, in the background ─► production may take it
```

1. Start from `origin/main` in a temporary worktree.
2. Merge the commit staging serves. Staging never loses what it has.
3. Merge each queued branch, oldest first. A branch that conflicts is held
   and the train leaves without it.
4. Regenerate derived files (digests of generated data), so those never need a
   hand merge.
5. Push the candidate as `release/train-<utc>`. Run the tests the riders named
   with `--with`, then the candidate's own staging deploy script, which builds
   and runs a browser check before it publishes.
6. Land the staged commit on `origin/main`, and hand it to a separate worker
   that runs the full gate. That worker never stages, lands or publishes.
   Production takes only a commit whose full gate passed.

Branches readied while a train is out board the next one, which leaves as soon
as the current one ends. The queue batches itself; nothing waits on a timer.

A branch that changes only prose and plan files skips the train: `ready` lands
it on the main branch directly.

## When something fails

The rule: set aside what failed and keep the rest moving. A train stops for a
person only when no mechanical step is left.

| What happened | What the train does |
|---|---|
| A branch conflicts with the candidate | Holds that branch, with the files. The others ride. |
| The build, the browser check or a named test fails | Splits the riders into two smaller trains and tries each, again until the failing branch rides alone. Only that branch is held; the rest are staged on the way. |
| The checks could not run, or timed out | Queues the same riders once more. After a second time, holds them: checks that cannot finish twice need a person. |
| The main branch and staging conflict | Leaves from staging's commit, without the main branch, carrying every rider that merges onto it. Riders that include the main branch's side wait in the queue. A queued branch that merges the two settles it. |
| No rider can leave at all | The train is blocked and says which files. One session merges the main branch and staging's commit on a branch, pushes it and readies it. |
| The main branch moved while the train was out | Lands with a merge commit. If that merge conflicts, the next train carries both. |
| The full gate fails on a staged commit | Production is blocked for that commit. Staging stays open, so the fix rides the next train. |

Setting a failure aside costs runs: one failing branch among four takes up to
three more.

## Design decisions

**One writer.** Only the conductor deploys to staging and only it moves the
main branch for checked files. A lock (`shlock`, or `mkdir`) makes sure one
conductor runs.

**One conducting machine.** The state lives in a clone's git directory, so a
second machine with its own clone has its own, separate queue. Mavericks' test
machine refuses `ready`, `run` and `land` and prints the command to run on the
conducting machine.

**State is files in the shared git directory.** `.git/release-train/` holds
`queue/`, `riding/`, `held/` and `done/` as one JSON file per branch, plus
`current.json`, `history.jsonl` and `train.log`. Every worktree of the checkout
sees the same queue, from any agent, and none of it is pushed. Moving a file
between folders is the state change, so a reader never sees a half-written
state. Plain files are also what lets a separate tool, the `/trains` view,
show the train without the train knowing about it.

**Short checks before staging, the full gate before production.** Staging is
where a person looks at the change, so it should not wait on the longest
suite. The full gate runs on what was staged and decides only whether
production may take it.

**Sessions name the tests that cover their change.** `ready --with` runs those
before staging, for every rider. The session that wrote the change knows which
tests exercise it; the train does not have to guess or run everything.

**A receipt, keyed on the tree.** A passing full gate writes a receipt named by
the commit's tree hash. Production requires the receipt and does not test
again, and a merge or rebase that leaves the files identical keeps it.

**The conductor runs the main branch's copy of the script.** It snapshots the
train's scripts from `origin/main` into `.git/release-train/bin/` and runs
those. The checkout that called `ready` may be on an old branch, hold
uncommitted edits, or be deleted while the train is out.

**Staging contains the main branch, and the main branch contains staging.**
Every candidate merges staging's commit, and every staged candidate lands. When
the two can only differ by what is in flight, they cannot drift into a conflict
that stops every train.

**Production never loses what it serves.** The production command requires a
gate receipt and refuses a commit that does not contain the commit production
serves now. A deliberate rollback has to name its reason.

## Building your own

Cartographer asks nothing of your conductor except files. A repository gets
the `/trains` view when:

- it sits at the top level of the folder Cartographer indexes
  (`$CARTOGRAPHER_DEV_DIR`, default `~/Documents/dev`), and
- its main checkout has a `.git/release-train/` directory.

Two files are enough for a useful page:

```
.git/release-train/queue/<branch-slug>.json   {"branch": "fix/login", "head": "<sha>", "note": "what it changes",
                                               "session": "<agent session id>", "at": "<ISO time>"}
.git/release-train/history.jsonl              {"candidate": "release/train-20261223-170000", "commit": "<sha>",
                                               "state": "staged", "at": "<ISO time>", "members": "fix/login feat/x"}
```

With only those, the view lists the queue, shows the last staged train, and
reports "not shipping" while a branch is queued and no train is running. Write
`session` from the agent's session id and each branch links to the
conversation that readied it. Every other file adds detail and all of them are
optional: [the source layout](RELEASE_TRAINS.md#source-layout-what-a-train-writes)
lists them.

What the conductor itself needs from the repository, in mavericks' terms:

| Piece | Contract |
|---|---|
| A staging deploy with its checks | One script that takes a pushed commit, builds it, checks it and publishes it. Exit 0: staged. Exit 8: a check failed, so the train splits its riders. Exit 75 or 124: the checks could not run or timed out, so the riders go round once more. |
| A way to read what staging serves | A `build.json` with a `commit` field at a known URL. |
| A full gate | A script that takes a commit and writes a receipt when it passes. It runs after staging, from a worker that only tests. |

Test the train against a scratch repository with a bare origin and stand-in
deploy and gate scripts, with no network, and run it after every change to
the train. Mavericks does.

## What it does not do

- It does not resolve a real content conflict. It keeps everything else moving
  and says which files need a decision.
- It does not find which commit inside a branch broke a check. It finds the
  branch.
- It does not promote to production. That stays a separate command, run on a
  person's word.
- It does not make slow checks fast.
