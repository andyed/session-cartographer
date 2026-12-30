---
summary: "Spec for a per-project 'reviewed up to here' mark and a view of what changed since: documents, commits, conclusions and open failures."
read_when:
  - "Changing the Memory desk's return point or since view"
  - "Building a morning review of overnight work"
---
# What changed since I last looked

Status: spec, 2026-12-29. A related feature exists; this is not built. Plan item
`p2-changes-since-my-last-review`.

## What the person sees

In the morning they open one project and see four short lists:

```text
mavericks · since your review yesterday 22:40
Waiting for you    1   …
Documents          3   docs/WATER.md, docs/TUBE.md, …
Commits           11   grouped by plan item
Changed or open    2   "rebound looks uniform" · gate failed at 1697ee78
                                          [ Mark reviewed up to 08:12 ]
```

They read what they want and press the button. Tomorrow starts from there. The
lists do not move while they are being read.

## Why

TODO.md sets the rules: a stable mark per project, viewing is not approval,
retries are not separate results, no notifications and no reordering while
reading. Overnight work makes it more useful, because eight or more sessions can
finish before anyone looks.

## What exists and is reused

- **A return point and a since view.** `explorer/src/hooks/useSavedFocus.js`,
  `memory-focus-storage.js` and the `since-saved` mode in `memory-route.js`. The
  person sets the mark, and nothing moves it for them.
- **Changed files and review.** The desk lists changed artifacts, documents
  before code, and opens a diff (`docs/WORK_DESK.md`).
- **Commits and wrapups** are in the event log, with plan item ids on commits
  that carry the trailer.
- `scripts/day-digest.js` groups a day's work by project.

Three things are missing. There is one return point for the whole desk, not one
per project. It lives in the browser, so the command line and the phone cannot
see it. And the view lists threads and files, not failures or changed
conclusions.

## Approach

1. **A mark per project**, stored as a small file under `.carto/`, written by the
   Explorer when the person presses the button. It holds the project, the time
   reviewed up to, and when the button was pressed.
2. **The time comes from the page, not the click.** The page loads events up to
   08:12. Pressing the button at 08:40 marks 08:12, so work that arrived in
   between is not lost.
3. **One builder for the lists**, used by the page and by a command,
   `cartographer-changes.js --project mavericks`, so an agent can answer "what
   happened overnight?" with the same lists.
4. **Repeats collapse.** Several edits of one file are one row. A gate that
   failed twice and then passed is one row, "passed on the third run".

Rejected: extending the browser's return point. It answers "where was I?", one
at a time, and agents cannot read it. Also rejected: marking things reviewed when
they are opened. Opening a file is not reading it.

## First slice

The command, with documents and commits only, and `--since` given by hand. That
proves the lists on a real morning before any page or stored mark exists.

## Risks and limits

- **"Changed conclusions" is the weak part.** Only wrapups state decisions and
  open problems. Sessions without a wrapup show nothing, so print how many had
  none. Start with wrapup `unresolved` and `gotchas`, and do not infer.
- **Failures** are recorded unevenly. Mavericks gate results exist as files; most
  repositories have none.
- **The corpus is large.** `session-milestones.jsonl` has 36,735 rows. Use the
  existing in-memory index in the Explorer and the end of the file in the
  command.
- **The 90-day limit** on the current since view should apply here too.

## How each criterion is checked

- `mark-is-explicit`: opening, reloading and waiting leave the mark alone; the
  button moves only that project's mark.
- `no-gap`: an event that arrives between load and click appears next time.
- `collapsed`: ten edits of one file and three runs of one check show as two
  rows.
- `same-lists`: the page and the command agree for one fixture.
- `morning`: Andy uses it after an overnight run and says what was missing.

## Open decisions

1. Is the unit a project, or a "bundle" as TODO.md says? Recommend a project
   first. A bundle needs a definition nobody has written.
2. Should the waiting list from `WAITING_SESSIONS.md` be on top? Recommend yes
   once it works.
