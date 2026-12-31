---
summary: "Running release gates, advisory path and item claims, and how to check them in standup."
read_when:
  - "Changing how standup reports long-running shared jobs"
  - "Adding a lease for a release gate, a test machine or a device"
---
# Running gates in standup

Implemented in source on 2026-12-31 UTC for `standup-gate-coordination`
and `time-limited-work-claims`. The train controls admission and promotion.
Cartographer reads the gate and shows voluntary claims.

## Example with a masked session ID

```text
RUNNING NOW — local · mavericks · full gate · 561b51f7 · 37m · release train · pid 87685
CLAIMED WORK — advisory
  path mavericks/scripts/gate.sh · codex aaaaaaaa · since 2026-12-31T03:13:27.893Z · 8s left
CONTENTION
  …
```

An agent about to start a gate sees that one is running, for which commit and
for how long. It then queues its branch or waits. The person can ask any session
"what is the machine busy with?" and get the same answer.

## Claiming work

Set `ROOT` to the checkout or plugin root. Run path commands from the repo
being worked on. Use the session's shell so the normal provider identity is
available. A missing ID fails the write. A recent peer is never substituted.

```sh
node "$ROOT/scripts/work-claim.js" claim --item widget/fix-parser --ttl 30m
node "$ROOT/scripts/work-claim.js" claim --path src/parser.js --ttl 1h
node "$ROOT/scripts/cartographer-standup.js" --project widget --roster
node "$ROOT/scripts/work-claim.js" release --path src/parser.js
node "$ROOT/scripts/work-claim.js" release --item widget/fix-parser
```

- Use positive whole seconds, minutes or hours. Claiming again renews your
  claim. An overlap warns and leaves the other holder visible. A directory
  covers its descendants. Path identity uses the main checkout name from
  Git's common directory and the path within the working tree.
- `release --all` clears your own claims. SessionEnd does this automatically
  when received, including for sessions with no logged activity. Stop is a
  turn boundary. The deadline covers crashes and providers without SessionEnd.
- Claims live in private files in `<dev>/.carto/claims/`, keyed by holder
  and target. Expired records are ignored on read. Claiming has no effect
  on edit, commit or release permissions. An unreadable directory sets
  `claims_available` to false. The existing edit-collision hook
  also warns about a peer's path claim before a supported edit.
- Standup JSON includes `claims` with target, kind, project, session ID,
  provider, start, expiry and milliseconds remaining. `gates` reports the
  local lock state, commit, PID, start time, elapsed milliseconds and known
  automation. Both are independent of the roster window. A missing changelog
  is reported as unavailable when coordination records exist.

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
- Explorer reads the same lock through `activeGateGroup()` in
  `scripts/gate-lock.js`. `/trains` shows gate progress.
- The mavericks plan has its own `release-owner` item, which covers who may
  deploy or promote.

Before this change, on 2026-12-30, a gate on `1697ee78` had been running
for 45 minutes without appearing in standup.

## How to interpret a gate

The CLI checks direct project directories under the corpus root, including
quiet repositories. Standup and Explorer share `scripts/gate-lock.js` for
the producer's lock. A dead PID or a process born after the lock means
stale. When the process table is unavailable the start is unverified.
A matching running full-gate job identifies the train. Where available,
the controller's parent must match the job's worker PID. The branch
submitter is never inferred to be the operator. An absent lock says
nothing about another clone, a queued gate or a completed gate's result.

Cartographer never creates or reclaims a gate lock. A second repository
that needs admission control should implement it in its own gate runner.
Remote job discovery and generic deploy locks remain outside this reader.

## Checks

`tests/unit/standup-coordination.test.js` exercises the packaged scripts
with independent sessions, a linked worktree, competing claims, expiry,
SessionEnd, an active gate beside a queued one and stale and invalid locks.
`tests/unit/release-trains.test.js` covers Explorer progress.

On 2026-12-31 UTC the Mavericks train reported staging at `8cf731b9`
with its gate queued. Standup showed the running gate for `561b51f7`.
The PID, start time and commit matched `scripts/gate.sh --status --json`.
A temporary item claim disappeared on release. The packaged MCP server
showed a path claim that expired automatically. The lock was unchanged.
