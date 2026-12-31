# Who reports to whom, and who did the work?

**Paperclip has an org chart. Session Cartographer lacks one.** A useful first
step for Cartographer is to show the team that actually worked on a request.
Keep the persistent reporting chart as a separate product decision. A manager
can change after the work ended, and a reviewer can advise a peer without ever
managing them.

## What the user can find out

| Question | Paperclip | Session Cartographer |
| --- | --- | --- |
| Who manages this agent? | Open the agent from the chart. Its detail page lets an operator change its manager. | Standup identifies recent sessions, projects and edits. A thread parent tells us about a launch, not a standing role. |
| Who took this task? | An issue holds an assignee and a checkout run. A conflicting checkout can identify the holder. | A peer can receive a note. Delivery alone establishes neither acceptance nor ownership. |
| What did the delegate do? | Expand a child in task chat for its prompt, activity and result, where supplied. | Follow Claude child calls to their source. A Codex spawn appears on the parent map, but the child's work is in a separate rollout. |
| Can work start? | An invalid management chain or an exhausted budget can prevent a start. Hiring has a review path. | Standup can flag shared edits. The reviewed Cartographer surfaces do not authorize runs, reserve issues or approve hires. |
| What evidence survived? | The [activity log](https://github.com/paperclipai/paperclip/blob/6ab586cf52be71dc302ea89fe1b36729d04ec451/packages/db/src/schema/activity_log.ts#L12-L18) can tie an actor and entity to a run. Cross-worktree edit grouping and recall-use marks remain unverified. | Inspect overlapping paths, a recorded commit's originating session and whether a result was fetched or marked used. A use mark is self-report. |

## The distinction that changes the design

Paperclip stores [an agent's manager](https://github.com/paperclipai/paperclip/blob/6ab586cf52be71dc302ea89fe1b36729d04ec451/packages/db/src/schema/agents.ts#L38)
separately from [an issue's parent, assignee and checkout](https://github.com/paperclipai/paperclip/blob/6ab586cf52be71dc302ea89fe1b36729d04ec451/packages/db/src/schema/issues.ts#L43-L60).
The [chart builder](https://github.com/paperclipai/paperclip/blob/6ab586cf52be71dc302ea89fe1b36729d04ec451/server/src/services/agents.ts#L504-L530)
puts agents whose manager is outside the returned set at the top level.
A top-level card alone cannot establish that someone leads the company.
[Eligibility tests](https://github.com/paperclipai/paperclip/blob/6ab586cf52be71dc302ea89fe1b36729d04ec451/server/src/__tests__/agent-invokability.test.ts#L19-L57)
cover missing managers, terminated managers and cycles.

The [Agents screen](https://github.com/paperclipai/paperclip/blob/6ab586cf52be71dc302ea89fe1b36729d04ec451/ui/src/pages/Agents.tsx#L533-L535)
leaves the [task layer disabled](https://github.com/paperclipai/paperclip/blob/6ab586cf52be71dc302ea89fe1b36729d04ec451/ui/src/pages/OrgChart.tsx#L133-L137).
The closer reference for Cartographer is [task chat](https://github.com/paperclipai/paperclip/blob/6ab586cf52be71dc302ea89fe1b36729d04ec451/ui/src/components/task-chat/TaskChatSubagentCard.tsx#L82-L105).
Its [timeline tests](https://github.com/paperclipai/paperclip/blob/6ab586cf52be71dc302ea89fe1b36729d04ec451/ui/src/components/task-chat/subagent-timeline.test.ts#L84-L140)
cover parallel workers and interrupted children. One caveat for borrowing the
design is that the [adapter](https://github.com/paperclipai/paperclip/blob/6ab586cf52be71dc302ea89fe1b36729d04ec451/ui/src/components/task-chat/transcript-adapter.ts#L2292-L2315)
associates a delegation activity ID with its first child. Cartographer should
leave a call unattributed if the evidence does not distinguish siblings.

## First experiment for Cartographer

Start at a request in Flow. Show who spawned each worker, the brief, its last
recorded action and any returned result. Open the exact source call from the
worker and let the reader return to the parent. Keep automated reviews folded
with a visible count. Show peer notes and shared files as related evidence,
separate from parentage. Label missing evidence explicitly.

| Possible connection | Evidence available in v0.11.3 | Limit |
| --- | --- | --- |
| Parent → child | [Codex metadata](https://github.com/andyed/session-cartographer/blob/v0.11.3/scripts/standup-silence.js#L155-L184), [Claude subagent files](https://github.com/andyed/session-cartographer/blob/v0.11.3/explorer/server/flowmap.js#L201-L217), [Hermes parent ID](https://github.com/andyed/session-cartographer/blob/v0.11.3/scripts/hermes-source.js#L720-L732) | The [standup fold](https://github.com/andyed/session-cartographer/blob/v0.11.3/scripts/cartographer-standup.js#L345-L358) covers unlogged rollouts. It is insufficient as a complete index. |
| Worker → source | [Transcript location](https://github.com/andyed/session-cartographer/blob/v0.11.3/explorer/src/components/session-map.js#L154-L170) and [commit attribution](https://github.com/andyed/session-cartographer/blob/v0.11.3/scripts/cartographer-standup.js#L187-L199) | A missing transcript or a commit without a recorded session leaves a gap. |
| Sender → recipient | [Sent and delivered events](https://github.com/andyed/session-cartographer/blob/v0.11.3/scripts/mailbox.js#L150-L199) share a note ID. | Delivery does not prove action. |
| Peers → same file | [Standup contention](https://github.com/andyed/session-cartographer/blob/v0.11.3/scripts/cartographer-standup.js#L447-L454) retains paths and session IDs. | Neither a common file nor overlapping activity proves delegation. |

Use the existing Roadmaip items `session-cartographer/codex-subagent-threads`
and `session-cartographer/archived-codex-subagents-unindexed`. Test a parent
with parallel workers, a guardian review, an unrelated editor, an archived
child and an unresolved parent. Ask a reviewer to identify who returned a
finding and open the supporting call. Compare errors, actions and time with
today's Flow and Standup. A spurious parent or a result attributed to the
wrong worker fails the experiment.

A persistent org chart would additionally need stable agent identities and
declared, dated manager relationships. If an operator needs to find the person
responsible **before any session starts**, test a read-only view of an
authoritative roster. Session history alone cannot answer that question.

## Evidence and reuse

Source review on 2026-12-31 UTC. [Paperclip master at review](https://github.com/paperclipai/paperclip/tree/6ab586cf52be71dc302ea89fe1b36729d04ec451)
is compared with [Cartographer v0.11.3](https://github.com/andyed/session-cartographer/releases/tag/v0.11.3).
Local main at `83ede90` was checked separately for drift. Its additional
Antigravity parent field, backlog snapshot and usage report leave the org chart
question unchanged. The wrap-up trial caps individual invocations separately
from the project spending policy asked about here. Test cases were read. No live product or usability trial
was run. Negative answers cover the inspected surfaces. An unknown answer
is an open question. In particular, the digest counts confirmed positives
only. A zero for other products can mean unanswered. This comparison cannot
establish market prevalence.

Run Fieldnotes from the repository root. The TOML files also stand alone.
Use [the questions](capabilities.toml) and the dated observations for
[Paperclip](subjects/paperclip.toml) and [Cartographer](subjects/session-cartographer.toml)
to inspect qualifications and line references. Append a read when revisiting a
product. Keep counts in [named claims](fieldnotes.toml) and compute them on demand.

```sh
fieldnotes known "https://github.com/paperclipai/paperclip"
fieldnotes digest
fieldnotes capability org-chart
fieldnotes capability delegation
fieldnotes subject paperclip
fieldnotes counts
```
