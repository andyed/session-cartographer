---
summary: "Spec for recording machine, worktree, commit and dirty state in each wrapup, so later sessions can tell what was accepted, committed and shipped."
read_when:
  - "Adding fields to the session_wrapup record or record-wrapup.sh"
  - "A later session could not tell whether accepted work had been committed"
---
# The state of the work when a session ended

Status: spec, 2026-12-29. Nothing here is built. Plan item
`wrapup-searchable-handoff-receipt`.

## What the agent sees

Recall returns the wrapup with the state at that moment:

```text
12-06 13:34  mavericks  wrapup  Lower-leg fix accepted, not committed
  on BIGFU · barrel worktree · feat/barrel @ 4c1d9aa · 1 changed file: src/rig.js
  checked: rig test passed · not checked: device
  open: commit src/rig.js; staging still has the old legs
```

A session asked "where is the leg fix?" can answer that it existed only as an
unsaved change on one machine at that time, then look for what happened next.

## Why

On 2026-12-06 a fix was accepted while it was uncommitted in a worktree on
BIGFU, and staging had the old version. It merged two hours later. A note saying
"done" cannot carry those differences. TODO.md records the case and makes it the
test.

## What exists and is reused

- `repoState()` in `scripts/digest-parts.js` reads root, branch, number of
  changed files and unpushed commits. The session digest prints them as
  `leaving` lines. They are shown and then lost.
- `scripts/record-wrapup.sh` writes the record, cleans the lists and refuses a
  repeated id with different content.
- The record already has `cwd`, `git_branch`, `decisions`, `unresolved` and
  `prs`. Of the last 30 wrapups, none has a machine, a commit or a changed-file
  field.

## Approach

`record-wrapup.sh` adds a `state` object, one entry per repository the session
changed:

```json
"state": [{"host":"bigfu","root":"…/mavericks-barrel","branch":"feat/barrel",
  "head":"4c1d9aa","dirty":["src/rig.js"],"unpushed":0,
  "observed_at":"2026-12-06T13:34:00Z"}],
"checked": [{"what":"rig test","result":"passed","evidence":"evt-…"}]
```

- **The script reads `state` from Git.** The agent does not write it, so it
  cannot be remembered wrongly.
- **The agent writes `checked`**, and each entry needs evidence: an event id, a
  file or a command with its result. An entry without evidence is saved as "not
  verified".
- **Accepted, committed and shipped are never merged into one status.**
  Acceptance stays a quoted decision. Committed is read from `state`. Shipped
  needs release evidence.
- One line of `state` goes into the searchable description, so ordinary recall
  finds it.

Rejected: a new record type or store. The plan item asks for the existing wrapup
path. Also rejected: updating an old receipt when the work lands. The receipt
says what was true then, and the merge has its own event.

## First slice

`state` only, for the current directory's repository, limited to 20 changed file
names with a count of the rest.

## Risks and limits

- **Shared checkouts.** Changed files may belong to another session. Mark each as
  this session's or not, from edit events, as `CHECKOUT_WRITE_GUARD.md` does.
- **Another machine.** A wrapup on this Mac about work on BIGFU cannot see that
  worktree. Record it as reported, not observed. That is the test case itself.
- **Git locks.** Use the existing `git()` helper, which does not take the index
  lock.
- **Record size.** Keep `state` out of the embedded text except for one line.

## How each criterion is checked

- `evidence`: fixtures for a clean repository, a dirty one, a detached head and a
  folder outside Git, which gives "unknown". A `checked` entry with no evidence
  is stored as not verified.
- `bigfu-recall` and `bigfu-later-status`: two fresh sessions get the two
  questions in TODO.md with no ids or paths. The receipts for 2026-12-06 do not
  exist, so these use the original evidence. Run the same two questions on a new
  case with receipts to see whether they help.

## Open decisions

1. Write a receipt when a session ends without `/wrapup`? Recommend no for now.
   Measure whether receipts help first.
