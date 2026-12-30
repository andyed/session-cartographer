---
summary: "Spec for making recall results less repetitive: one slot per plan item, no duplicate events, and a regression set for vague ownership questions."
read_when:
  - "Recall returns the same record several times"
  - "Changing roadmap-source.js event ids or result collapsing"
---
# One record, one result

Status: spec, 2026-12-29. Parts of the original item have shipped; the rest is
below. Plan item `live-remember-precision-pass-from-explicit`.

## What the person sees

A recall for "gate pileup release leader" returns ten different things. Today,
the same query returns one plan item eight times, one unrelated wrapup and one
other plan item.

## Why

Measured 2026-12-29:

- `session-milestones.jsonl` has 36,735 rows. 15,417 of them (42%) are plan
  items, and they describe only 1,711 different items. The median item has 5
  rows, and the most has 31.
- In five recalls made while writing these specs, plan-item copies took 8, 9
  (of three items), 9 (of six items), 7 (of two) and 9 (of four) of the ten
  slots.

The cause is in `scripts/roadmap-source.js`. An item's id is a hash of its
content **and its line numbers** in the file. Adding one line near the top of a
plan moves every item below it, so each gets a new id and a new row. Nothing
marks the older row as replaced. This began with 0.11.1 on 2026-12-20, so it
gets worse with every plan edit, including tonight's.

## What exists and is reused

- `scripts/plan-item-read.js` recognises a plan-item hit and prints the command
  that reads the item. That command finds the item by name, so old line numbers
  do no harm.
- `.carto/roadmap-source-state.json` holds the current event id for every item.
  The newest version of an item is already known.
- The 2026-12-09 work (`5b3d8ca`, `7186317`, 0.10.3) dropped recall's own
  commands and echoed output from results. That covers part of steps 1 and 3 of
  the original list in TODO.md.
- `scripts/bakeoff-recall-misses.js` replays ten real misses, and
  `scripts/eval-search.js` scores the labelled queries.

## Approach

1. **Collapse when serving.** Before the result limit, keep one row per
   `(roadmap_id, roadmap_item)`: the newest. Do it in both engines, at the point
   where excluded producers are dropped, so the freed slots are filled.
2. **Stop making copies.** Leave the line numbers out of the content hash. When
   only the lines move, update the state file and write no row. An item whose
   text changes still gets a new row.
3. **Then the rest of the original list.** Prefer commits and tool events for
   "who checked this in" questions, and report how often results are marked as
   used separately from how good they are.

Rejected: deleting the old rows. The log is append-only, and earlier recalls and
use marks point at those ids. Also rejected: one result per session for
everything. The 2026-12-28 trial would have hidden 280 of 830 results that were
later used. This rule is narrower: two rows for one plan item are the same
record.

## First slice

Step 1 for plan items only, behind a setting, tested on the five queries below.
It needs no reindex and can be switched off.

## Risks and limits

- **Different answers from the two engines.** The command-line search and the
  service rank separately. Add one fixture that both must pass.
- **History.** Someone asking what an item said last week still needs the old
  row. `get` with its id keeps working, and git has the plan's history.
- **Ranking statistics.** 15,417 near-identical rows also affect how rare a word
  looks. Collapsing at the end does not fix that. Re-run the labelled queries
  after step 2 has been in place for a while.

## How each criterion is checked

- `one-slot`: these queries return each plan item at most once, on both engines:
  "gate pileup release leader standup single flight lease gate.sh"; "overnight
  sessions finished waiting for yes approval idle"; "session stuck waiting for
  user input board view standup needs human"; "pushed to main while another
  session had uncommitted changes swept commit -am stash"; "project foundation
  release card uncommitted worktree".
- `no-copies`: inserting a blank line at the top of a fixture plan writes no
  rows. Changing one item's title writes one.
- `no-loss`: hit@5 on the ten-miss replay and the labelled queries is no lower
  than a baseline run at the same time.
- `ownership-query`: "another agent checked in my changes" returns at least one
  commit in the top five.

## Open decisions

1. Should closed plan items appear in ordinary recall? They rank lower already.
   Recommend leaving them in. A rejected approach is worth finding.
