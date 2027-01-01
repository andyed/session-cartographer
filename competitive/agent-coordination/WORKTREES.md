---
summary: "Ten open tools that manage Git worktrees for coding agents, read against seven lifecycle questions, with what Cartographer should keep, borrow or drop."
read_when:
  - "Changing worktree-new.js, session-worktrees.js or wrapup Step 0.75"
  - "Deciding whether to adopt a worktree manager in place of our own command"
---
# What is each agent worktree for, and when is it done?

**Orca already does most of what Cartographer built on 2026-12-31, and does the
cleanup better. The part nobody else has is a worktree tied to a plan item that
must exist, with the plan edits checked on the way out.**

Ten tools were read from source on 2026-12-31, each at a pinned commit.
<!-- fieldnotes:agent-coordination/worktree-tools-others 10 -->
A GitHub search that day returned more than forty relevant repositories; these
ten are the most used ones whose subject is the worktree lifecycle. Star counts
are GitHub's on that date.

| Tool | Stars | Why it exists | Tied to a work item | Expiry | Knows it is finished | Protects unlanded work | Lists abandoned | Who made it |
| --- | ---: | --- | --- | --- | --- | --- | --- | --- |
| [Orca](https://github.com/stablyai/orca) | 228,577 | yes | yes | partial | yes | yes | yes | yes |
| [Vibe Kanban](https://github.com/BloopAI/vibe-kanban) | 29,131 | yes | yes | yes | yes | partial | partial | yes |
| [Worktrunk](https://github.com/max-sixty/worktrunk) | 13,223 | partial | partial | no | yes | yes | partial | no |
| [Claude Squad](https://github.com/smtg-ai/claude-squad) | 9,039 | no | no | no | no | partial | no | yes |
| [ccpm](https://github.com/automazeio/ccpm) | 8,527 | yes | partial | no | partial | yes | no | partial |
| [Emdash Classic](https://github.com/generalaction/emdash) | 6,427 | yes | yes | no | partial | partial | partial | yes |
| [workmux](https://github.com/raine/workmux) | 3,146 | partial | partial | no | yes | partial | yes | partial |
| [Treehouse](https://github.com/kunchenguid/treehouse) | 2,031 | no | no | no | yes | yes | yes | yes |
| [git-worktree-runner](https://github.com/coderabbitai/git-worktree-runner) | 1,822 | no | partial | no | yes | yes | partial | no |
| [CCManager](https://github.com/kbwo/ccmanager) | 1,295 | no | no | no | partial | partial | partial | partial |
| Session Cartographer (local main, not released) | | yes | partial | yes | partial | yes | partial | yes |

The wording of each question is in `capabilities.toml` (the `wt-` rows). Each
answer, with its file, lines and quote, is in `subjects/<tool>.toml`; run
`fieldnotes capability wt-expiry` for one row across the tools.

## What the field has settled

- **Removal keeps the branch.** Orca, Worktrunk, git-worktree-runner, Vibe
  Kanban and Emdash all remove the directory and keep a branch that has
  unmerged commits, and delete the branch only on request. Cartographer's
  wrapup rule refused removal over unpushed commits until 2026-12-31; the field
  had the answer.
- **Finished is read from Git or the pull request.** Six of ten detect it
  themselves. <!-- fieldnotes:agent-coordination/wt-finished 6/10 --> Worktrunk and Treehouse
  compare content, so a squash or rebase merge counts. Orca does the same
  offline from local refs. Cartographer uses `git cherry`, which misses a
  squash merge.
- **Protection is uneven.** Five of ten protect unlanded work by default.
  <!-- fieldnotes:agent-coordination/wt-unmerged-guard 5/10 --> Claude Squad force-removes and
  runs `branch -D` behind one generic confirmation; CCManager preselects
  deleting the branch and never checks for unmerged commits; Vibe Kanban's
  72-hour sweep force-removes uncommitted files.

## What almost nobody does

- **A stored reason.** Four of ten record why a worktree exists.
  <!-- fieldnotes:agent-coordination/wt-purpose 4/10 --> In Orca it is an optional comment and
  linked issues; in Vibe Kanban and Emdash it is the task the worktree hangs
  from; in ccpm it is the epic file. None refuses to create a worktree that has
  no reason.
- **A link to tracked work.** Three of ten tie a worktree to an item.
  <!-- fieldnotes:agent-coordination/wt-plan-link 3/10 --> All three link to an issue tracker
  or their own task, and the link is optional. None checks that the item exists
  in a plan file in the repository, and none writes the worktree back into the
  external issue.
- **Expiry.** Two of ten have any age rule. <!-- fieldnotes:agent-coordination/wt-expiry 2/10 -->
  Vibe Kanban's is a fixed 72 idle hours for every worktree. Orca's are
  per-project rules (inactive 30 days, unchanged 1 day) that ship switched off.
  No tool stores a date on the worktree that its creator chose.
- **Plan edits left on a branch.** No tool looks at what a branch changed in a
  plan or spec file before the worktree goes. This was not one of the seven
  questions; no reader reported anything like it.

## What Cartographer should do

These are the reader's recommendations. None is decided.

1. **Keep `worktree-new.js` for the declaration, not as a worktree manager.**
   Its one job no other tool does is refuse a worktree with no plan item or
   expiry. Creation, navigation, merge and removal are done better elsewhere.
2. **Borrow Orca's cleanup design before writing more of our own.** A
   scheduled pass that re-checks each worktree before removing it, writes a
   reason for every kept and removed row, and treats pinned, locked, running,
   open-PR and recently active worktrees as blockers. Orca is not installed on
   this machine (only its agent skills are, under `~/.agents/skills`), so
   `orca workspace cleanup preview` has not been tried; checked 2026-12-31:
   no `orca` on PATH, no app, no running process.
3. **Borrow content-based merge detection** from Worktrunk or Treehouse, so a
   squash merge stops reading as unlanded work in the wrapup table.
4. **Borrow the paused state** from Claude Squad and Vibe Kanban: remove the
   directory, keep the branch and a record, recreate on resume. It answers the
   disk problem without deciding the work is over.
5. **Do not adopt a tool wholesale yet.** Orca covers six of the seven
   questions, but its reason and work-item link are optional and point at issue
   trackers, and this workspace's plan is `roadmap.toml`. Whether Orca's linked
   items can carry a roadmap item id was not checked.

## Limits of this read

- Read through the GitHub API by five subagents; nothing was installed or run.
  Every citation was then re-fetched and its quote matched at the cited lines:
  54 of 54. That checks the quote is there, not that the reading of it is right.
- 16 answers are "no" reached by search, with no citation. GitHub code search
  was rate-limited during the read, so those rest on greps of the files each
  reader fetched, not of whole repositories.
- Orca, Worktrunk, Treehouse and ccpm answers rest partly on their docs.
- Not read: Conductor and the Codex and Claude desktop apps (closed source),
  Claude Code's own `--worktree` handling, and about thirty smaller
  repositories from the search. The Claude desktop app's cleanup, seen in use
  the same day, removes worktrees of sessions idle for 30, 60 or 90 days.
- Cartographer's own row is local main on the day the code was written. It has
  been used by one session.
