---
summary: "Spec for showing which agent sessions have stopped and need an answer: states, evidence, standup output and the overnight case."
read_when:
  - "Adding session states (working, waiting, stuck, done, idle) to standup, the Memory desk or a board"
  - "Working on overnight runs that stop on a question"
---
# Sessions that are waiting for you

Status: spec, 2026-12-29. Nothing here is built. Plan item
`five-state-vocabulary-working-done-stuck`.

## What the person sees

Standup opens with the sessions that have stopped on a question, before the
roster:

```text
WAITING FOR YOU (2)
  915e9a81  claude  psychodeli   6h07m  Should I publish 0.12.5 now: push and tag it on GitHub, upload …
  faffbd93  claude  icemelt      7h18m  Want me to push the roadmap notes commit to Icemelt's main branch?
```

Each line has the session, how long it has waited, and the question in the
agent's own words. Someone who looks before bed or first thing in the morning
can answer the ones that matter and leave the rest. An agent asked "is anything
stuck?" can answer without opening transcripts.

## Why

On the night of 2026-12-28 Andy found that overnight sessions finished within an
hour and then sat waiting for a yes. A read of Claude transcripts for
21:00-10:00 that night agrees. Of 14 sessions that finished a turn, 11 then sat
for at least an hour, and four of those had ended on a question or request. The
two above waited 367 and 438 minutes. The question test was a text pattern, so
treat four as approximate.

## What exists and is reused

- `scripts/cartographer-standup.js` builds the roster from the event log and
  marks a session `●` when it logged an event in the last 20 minutes. Its header
  says that neither mark proves the process is alive. That stays true.
- `scripts/session-prompts.js` (`extractPrompts`) lists what the person typed,
  with times. A question is open when no typed message follows it.
- `scripts/resolve-transcript.sh` and `scripts/transcript-file.js` find and read
  live, archived and compressed transcripts.
- `milestone_turn_stop` events mark the end of a turn (903 between 2026-12-15
  and 2026-12-29).
- `scripts/standup-silence.js` finds Codex and Antigravity sessions that log no
  events, so those can be checked from their transcripts too.

## States

| State | Rule | Shown as |
|---|---|---|
| waiting | The last turn ended with a question or request, and no typed message follows | WAITING FOR YOU, with the question |
| working | An event in the last 20 minutes, or a turn that has not ended | `●`, as now |
| done | The last turn ended without a question, and a wrapup or commit covers the work | `○ done` |
| idle | None of the above | `○`, as now |

`stuck` is left out of the first slice. The old note proposed guessing it from
question marks and blocker words, and a wrong "stuck" sends the person to a
session that is fine. A blocked session nearly always says so in its last
message, and `waiting` shows that message.

## Approach

Read the end of each roster session's transcript and take the first evidence
that applies:

1. **A structured question.** The Claude desktop app records `wrap_up` calls
   with an `ask`, and `AskUserQuestion` calls. These need no guessing.
2. **The closing text.** When the last assistant message ends in a question, or
   its last paragraph asks for a decision, quote that sentence and mark it
   `(from its last message)`.

Both are needed. In the three days to 2026-12-29, 69 Claude transcripts held 12
`wrap_up` asks and one `AskUserQuestion`, and none of the asks was made between
22:00 and 07:00. The overnight questions were all plain text.

Rejected: a new hook that records a state at every stop. The transcript already
holds the answer, a hook would add work to every turn, and Codex skips hooks it
has not been told to trust (`tell-reaches-silent-sessions` records twelve days
of that). Also rejected: asking agents to report a state themselves. The
tend-cli notes in TODO.md turned that down, because it fails when the agent
forgets.

## First slice

`cartographer-standup.js --waiting` prints only the WAITING FOR YOU list for
Claude sessions, from both kinds of evidence. Run it on the night above and
compare with the four sessions found by hand. If it finds them and adds no more
than one false entry, make the section part of the default output and add Codex.

## The overnight case

This item reports the wait. Three other items shorten it:

- `hint-line`: a nudge before the person leaves ("2 sessions are waiting for
  you"), using the same list.
- `log-classifier-denials-make-trustmap-self`: some waits are blocked commands,
  and that item shows which.
- `cross-agent-notes`: a running session can already pass an answer on with
  `tell`, but the note is read on the recipient's next prompt, so it does not
  wake a session that has stopped. Only `tell-codex-idle-notice` addresses that.

A longer brief also helps, and needs no code: tonight's instructions say to put
questions in a list and take the next item.

## Risks and limits

- Standup documents a cost of about 0.2 s. Reading transcripts will add to it.
  Read only the last 256 KB of each, and only for sessions quiet for more than
  two minutes. Measure before making it the default.
- A question answered somewhere else, such as in another session, still shows as
  waiting. Print the age, and drop entries after 48 hours.
- Transcript text is private. Print one sentence, and never log it.

## How each criterion is checked

- `waiting-list`: a fixture transcript for each kind of evidence, plus one whose
  question was answered, which must not appear.
- `overnight-replay`: run against 2026-12-28 21:00 to 2026-12-29 10:00 and
  compare with a hand-labelled list of that night's sessions.
- `cost`: time standup with and without the list, five runs each, on this Mac.
- `useful`: Andy uses it for a week and says whether it found sessions he would
  have missed.

## Open decisions

1. Default output or a flag? Recommend the default once the replay passes. A
   list that needs a flag will not be run when it matters.
2. Should it also reach the phone? Recommend no for now. See whether the list is
   accurate first.
