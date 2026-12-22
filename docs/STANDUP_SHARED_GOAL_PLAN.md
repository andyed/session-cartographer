---
summary: "Planned shared-goal briefing layer on top of /standup."
read_when:
  - "Designing shared-goal standup briefings"
---
# Shared-goal briefing for `/standup`

Planning baseline: September 23, 2026. This document specifies a future coordination layer. The current `/standup` is a read-only view of logged sessions, commits, and file overlap; it does not know which sessions share an objective or send messages between them.

## Job to be done

An agent starting or resuming work should be able to answer: **What are we trying to finish together, who is doing which part, what can I use or unblock, and what needs coordination before integration?** A project roster and a collision warning answer only the last question. The [cross-provider assessment](assessment-2026-07.md) shows every agent already recalls the others' archived work; a recency handoff covers the last few minutes, and the [Memory work desk](WORK_DESK.md) already distinguishes observed activity from an explicit handoff.

The shared goal is an explicit grouping decision. Same repository, matching files, similar prompts, or simultaneous activity may suggest related work, but cannot create goal membership. A session can have no goal, and a user may link sessions in different repositories to one goal.

## Briefing contract

Given an optional `--goal <id>`, `/standup` should lead with:

1. **Goal:** its short objective, source, and last stated update. Show `unknown` when no explicit goal exists.
2. **Lanes:** each linked session's bounded deliverable, stated status, last observed activity, relevant artifact or commit, and branch/worktree when verified. Use distinct full identities behind display labels.
3. **Next coordination:** explicit handoffs awaiting pickup, stated blockers another lane can address, deliverables ready for integration, and unclaimed work from a recorded plan. Each recommendation names the source event and the agent that can act. Do not infer an unclaimed task from silence.
4. **Contention:** same-file overlap and project proximity, with the checkout distinction and latest touch per session. A peer on another worktree calls for inspecting that peer's changes; a peer on the same checkout calls for rereading the shared file.

Without a goal ID, keep the current peer view. It may offer **possible related sessions** based on project and time, clearly labeled as suggestions; it must not present them as teammates or claim an objective for them.

Example shape (illustrative, not generated today):

```text
GOAL g-42 · Ship the Android Now Playing adapter
  Claimed: native listener + permission flow — Codex task A · update 8m ago
  Claimed: renderer contract tests — Claude task B · commit abc123 · 15m ago
  Waiting: task B needs the native event shape from task A [handoff event]

NEXT
  Task A: post the event shape and test result for task B to consume.
  Integrator: review both branches after the contract test passes.

CONTENTION
  media-host-android.js — both lanes touched it; inspect their separate diffs.
```

## Capture and authority

Keep the event log append-only and provider-neutral. A separate, explicit write path records compact coordination events; `/standup` remains a reader. The initial event vocabulary can be:

| Event | Required meaning |
| --- | --- |
| `goal_join` | Session joins a user- or parent-supplied goal ID and records a short objective. |
| `task_claim` | Session states one bounded deliverable and any dependency. A claim is coordination context, not an exclusive file lock. |
| `task_progress` | Session states progress and cites a commit, test receipt, file, or decision when available. |
| `task_blocked` | Session states the blocker and the action or input needed. |
| `task_handoff` | Session offers a concrete artifact or decision to a named lane or to the goal's integrator. |
| `task_release` | Session marks a claim complete, withdrawn, or transferred. |

Each record needs `event_id`, timestamp, `goal_id`, full `session_id`, provider, project or repository identity, short text, and source identity. Handoffs also need a target or `unassigned` and an evidence link. Updates supersede earlier statements by event order; they do not rewrite history. A session can change deliverables during a long task. The latest human prompt and transcript title are useful context, but neither silently changes a claim: Explorer currently uses a custom title or the first meaningful prompt as a task title, which can become stale after steering.

The projection distinguishes **stated** status from **observed** evidence. A commit is recorded work, not a merge or release. Recent activity is not process liveness; quiet is not completion. Stale claims retain their timestamp and become `needs confirmation` after a configurable interval. An expired claim does not block another agent indefinitely.

Goal IDs should be passed explicitly in parent instructions, a user task brief, or a shared issue/PR reference. When none exists, an agent can propose a new goal link for the user's review; repository co-location alone never joins sessions. Sending a message to another task remains a separate authorized action. The briefing can point to a Memory Desk permalink or a native task link without requiring the Explorer server to be running.

## Delivery sequence

1. **Projection prototype:** build a pure fold over fixture coordination events plus the existing session/file evidence. Keep it read-only and measure its output against hand-labeled multi-session examples. Include same-project unrelated sessions and cross-project shared goals.
2. **Explicit capture:** add one portable writer with validation, stable IDs, atomic append, and a small CLI or skill workflow for join, claim, block, handoff, and release. Reuse the shared config and event envelope; avoid provider-specific competing stores. Keep private prompt text out of the default briefing.
3. **Standup output:** add `--goal`, source-linked lane summaries, pending handoffs, and action-oriented ordering. Preserve the current global/project roster and `--json` contract. Use the same projection for the Explorer if a visual view is later needed.
4. **Agent guidance:** run at goal join or resume, before taking a claimed deliverable, when a dependency lands or a blocker is reported, and before integration. Do not run on every tool call. A claim or handoff should be written only when the underlying task actually changes.

## Acceptance evidence

- Two independent Codex/Claude sessions given the same goal ID see each other's distinct deliverables and a handoff within one command run; a third session in the same repository with a different goal remains outside the briefing.
- A delivered artifact points to the recorded commit, test, or file; a stated completion without such evidence is labeled as stated only.
- A stale or stopped session does not appear as currently running or hold an exclusive claim. A superseded claim and its previous handoff remain auditable.
- Main-checkout, Claude worktree, and Codex worktree edits to one repo file group together when repository identity is verified; project scoping retains edits made from a workspace-root session.
- In a small observed trial, an agent can identify a useful peer handoff or a duplicate-work risk and take the correct next action. Count those successful actions and wrong turns, not just briefings printed.

The current command's reliability fixes are the prerequisite. Shared-goal capture and briefing remain unimplemented until the projection and acceptance examples are reviewed against real coordination work.

## Orca dogfood: one handoff and one duplicate-gate drill

Cartographer stays the provider-neutral record of observed activity, file contention, and release evidence. Orca is an optional source for live session state and navigation, not the authority for whether work merged or shipped. Keep `/standup` read-only. [Orca orchestration](https://orca.dev/docs/cli/orchestration) separates a task from a particular dispatch; [its Agents feed](https://orca.dev/docs/activity) opens the session behind a blocker.

- **Claim one attempt.** Give each gate task a stable ID and each retry its own attempt ID, with owner, host, worktree, and exact source SHA. Hold a single-flight lease for the shared gate resource, not a different lease per SHA. A newer commit is a reason for the leader to choose whether to supersede, not permission to start in parallel. A missing heartbeat or unreachable host is `unknown`, not a released lease. Require an explicit verified release or takeover. Late receipts from old attempts stay visible but cannot settle the current one.
- **Surface exceptions first.** Start the goal briefing with questions that need a decision, handoffs ready to pick up, and gates already running. Each names the next actor and links to the session or evidence. Routine progress stays in the record without paging anyone.
- **Require the right receipt.** A green terminal means the agent finished a turn. A completed attempt requires a passing result tied to its attempt ID and source SHA. Independently, a validated prior receipt may prove an identical Git tree without closing the active attempt; a later release requires the actual delivered artifact and its verified receipt. An upload receipt for one build must not inherit the provenance of a later archive with the same build number.

### Trial

1. Use one disposable Cylon worktree and one Codex session. Pair iPhone and BIGFU to that Cylon runtime over a trusted LAN or tailnet. Reply from iPhone and reopen from BIGFU. Pass: same owning host, worktree, Codex thread ID, and diff, with no second task or clone. Do not import all history or connect production services for the trial.
2. Use a harmless simulated gate, not the Mavericks release gate. Record a claim and a blocked handoff; check both through a standup-style briefing. Make two simultaneous no-op claims for the same resource, including a claim at a newer SHA. Run once with linked worktrees and once with independent clones representing Cylon and BIGFU. The existing Mavericks lock is local to each Git common directory and checks for a live PID before writing its claim, so neither clone isolation nor simultaneous starts should be assumed covered. Also introduce a disconnected-host observation, and a late success receipt from the first attempt after an explicit takeover. Pass: no second gate starts while the first claim is unresolved; the right decision reaches the right person; the late receipt cannot complete the replacement. In a separate check, surface an already validated same-tree receipt as reusable proof, without treating it as completion of the active attempt.
3. Compare with the current `/standup`: time to identify the owner and next action, number of duplicate starts, and whether the completion evidence was attributable. Dogfood the normal Orca session first; test its experimental orchestration only if the installed build exposes it. Borrow the protocol without depending on Orca for leases or shipping evidence. Track the lease work under `standup-gate-coordination` in the roadmap.
