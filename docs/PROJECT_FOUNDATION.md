---
summary: "Spec for the release card a session sees at start: what is shipped per platform, what is next, and whether the checkout is old."
read_when:
  - "Finishing or changing project-foundation.js or the start note's release lines"
  - "An agent did not know what was already shipped"
---
# What a session knows at the start

Status: 2026-12-29. A first version is written and **not committed**. Plan item
`project-foundational-state-at-start`.

## What the agent sees

The start note and `orient` open with the project's release state:

```text
Shipped: iOS 1.5 (2026-12-18), Mac 1.5 (2026-12-18), Apple TV 1.6, web 28dfc90 (2026-12-29)
In review or testing: 1.7 (TestFlight)
Next: 1.7
This checkout is 11 commits behind origin/main.
```

Every value comes with where it was read. A value with no evidence says
"unknown" and names the file to check. The person stops being asked which
release is next.

## Why

On 2026-12-18 a six-hour session asked Andy whether the next release was 1.5 or
1.6. Version 1.5 had shipped. Andy: "it's pretty foudnational", and "shouold be
documented in multiple ways".

## What is already written

In `~/Documents/dev/worktrees/carto-foundational-state` (branch
`feat/foundational-release-card`), as uncommitted changes:

- `scripts/project-foundation.js`, 598 lines, last changed 2026-12-27. It reads
  the release logs, `roadmap.toml`, version strings, store listings, git tags and
  wrapups, and compares the checkout with its remote.
- `tests/unit/project-foundation.test.js` with three tests, one of them a replay
  of the 2026-12-18 failure.
- Wiring in the start note, `orient` and the remember skill.

The branch has no commits of its own, so deleting the worktree would lose the
work. **Committing it is the first step.**

## What it gets wrong today

Run on 2026-12-29 against the real repositories:

1. **mavericks: "Next: 1.6".** The same line reports 1.7 on TestFlight for iOS
   and Mac, and 1.6 as shipped on Apple TV. The next version is read from the
   plan's current phase, and that phase was not moved forward.
2. **session-cartographer: "release 0.11.2".** Tag `v0.11.3` is dated 2026-12-22
   and CHANGELOG.md has a 0.11.3 section. The plan has no 0.11.3 phase, and the
   card trusted the plan over the tag.

Both are the failure this item exists to prevent: one plan field outranking
better evidence.

## Approach

Keep the script and fix how it weighs sources, most reliable first:

1. A deploy or store record written when the release happened
   (`.git/release-log.jsonl`, `.roadmaip/releases.jsonl`)
2. A git tag that matches the version format
3. A version string in the repository together with a store listing for it
4. A wrapup that states a release
5. The plan's phases

"Next" is the lowest planned or in-testing version above everything shipped on
that release line. When the plan names a next version that is not above what has
shipped or is in testing, print the conflict: "the plan says 1.6; TestFlight has
1.7".

Rejected: asking people to keep the plan's `released` fields current. They were
missing for 1.3, 1.4 and 1.5. Also rejected: a hand-written facts file per
project, which goes stale the same way.

## First slice

1. Commit the work in its worktree, unchanged.
2. Add the two cases above as failing tests.
3. Fix the order and the conflict line.
4. Turn it on in `orient` only. Add the start note after a few days of correct
   cards.

## Risks and limits

- The start hook has a 10-second limit and runs for every session. Measure the
  script on mavericks, the largest plan, before enabling it there.
- `releases.jsonl` exists in few repositories. Most will print one or two known
  values and "unknown".
- A wrong card is worse than none, because agents will trust it. Each value
  keeps its source and date for that reason.

## How each criterion is checked

- `card`, `sourced`, `stale`: unit tests on fixture repositories, then a read of
  the real card for mavericks, icemelt, psychodeli and this repository.
- `replay`: the existing test for the 2026-12-18 session.
- `real-cards`: the four real cards compared with each project's store or
  release record. Andy confirms the mavericks one.

## Open decisions

1. Should the card appear at every start, or only when it changes? The draft
   shows it when it is new or the checkout is behind. Recommend that.
2. Who moves a plan's current phase after a release? Recommend that the release
   script does, as its own plan commit. That belongs in each app's plan.
