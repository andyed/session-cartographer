---
summary: "Spec for finishing /wrapup's feedback accounting: read current Codex prompts, and show where each judgment landed."
read_when:
  - "Changing session-prompts.js or wrapup Step 0.6"
  - "session-prompts prints no messages for a session that had a conversation"
---
# Accounting for feedback at the end of a session

Status: 2026-12-29. Built for Claude, **broken for current Codex**. Plan item
`wrapup-feedback-accounting`.

## What the person sees

At the end of a session, a short table of what they said and where it went:

```text
"the icon reads as a blob at 40 px"      memory: icon-legibility
"never put a paragraph under a button"   CLAUDE.md, a1b2c3d
"maybe amber for the title"              nowhere → added to item title-colour
```

A line that is missing or in the wrong place is easy to spot while the session
is still open.

## Why

On 2026-11-20 Andy's icon feedback stayed in one conversation and a board
default shipped as the app icon. On 2026-12-17 Andy picked this from a list of
fixes: "2 and 4".

## What works and what does not

- `scripts/session-prompts.js` lists what the person typed. Wrapup Step 0.6
  reads it and asks the agent to place each judgment.
- Claude and Antigravity sessions work. The plan notes record 8 of 8 messages
  found in a Claude session.
- **Codex does not.** Run on 2026-12-29 against the 14 newest Codex rollouts, the
  script printed "no user messages found" for every one. Three were main
  threads. Eleven were sub-threads, where an empty result can be correct.

Codex changed its format. The script looks for `user_message` events. Current
rollouts record a typed prompt as an `item_completed` event whose item has the
type `UserMessage`, with the text in `content`.

Criterion `prompts-from-log` names Codex, so it is not met today.

## Approach

Add the `UserMessage` form to `session-prompts.js`. Use one form per file: the
new one if present, otherwise `user_message`. `scripts/codex-transcript-to-turns.awk`
already handles both and has that rule, so copy its logic and its test cases.

Rejected: reading every Codex row with `role: "user"`. Those include injected
context and skill text. In two rollouts they numbered 45 and 37 where the person
had typed 12 and 30.

Also rejected: having a script decide which messages are judgments. A pattern
would miss terse ones, and those are often the ones that matter. The script
supplies the full list and the agent sorts it.

## First slice

The Codex fix, with a fixture taken from the structure of a current rollout and
invented text. Then one real Codex wrapup.

## After that

- **An empty list must fail loudly.** If a transcript has assistant replies and
  no prompts, print "this transcript has replies but no prompts I can read". The
  skill already tells the agent to mark such an accounting unverified.
- **Save the accounting.** The wrapup record could carry a `feedback` list with
  the quote and where it landed. A later session could then find feedback by
  recall. `scripts/record-wrapup.sh` would need to clean the new list as it does
  `decisions`.

## Risks and limits

- Formats change without notice. `session-prompts.js` should name the forms it
  looked for when it finds none.
- Quotes from the person are private. They stay in local logs, as wrapups do
  now, and must not go into a public repository's plan without a thought about
  who can read it.

## How each criterion is checked

- `prompts-from-log`: fixtures for Claude, both Codex forms and a mid-turn
  message, then a run over recent Codex main threads. Count threads with replies
  and no prompts; the target is zero.
- `wrapup-step`: read Step 0.6 in the installed plugin copy.
- `used`: a real Codex wrapup shows the table and places at least one judgment.

## Open decisions

1. Save the accounting in the wrapup record? Recommend yes, after the Codex fix.
   Without it the table is lost with the conversation.
