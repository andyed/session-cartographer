---
summary: "Spec for recording auto-mode denials and using them to rank /trustmap proposals, with a two-week count of real denials."
read_when:
  - "Changing /trustmap ranking or docs/AUTO_MODE.md"
  - "An unattended session stopped because a command was denied"
---
# Recording what auto mode refused

Status: spec, 2026-12-29. Nothing here is built. Plan item
`log-classifier-denials-make-trustmap-self`.

## What the person sees

`/trustmap` opens with what was blocked, before what was merely used:

```text
Denied in the last 14 days: 8, in 6 sessions
  6  Destructive or Unwanted Actions
  1  Unauthorized Access
  1  Sensitive Information Leakage
Proposals that match a denial are marked.
```

A proposal with no matching denial says so. If there were no denials, the skill
says that nothing needs adding.

## Why

`/trustmap` proposes trust for everything the person used, which is far more
than what was ever blocked. `docs/AUTO_MODE.md` admits that nothing measures
whether the entries reduced denials.

A count for 2026-12-15 to 2026-12-29 found 8 denials in 2,710 Claude transcript
files, in 6 sessions. Seven were shell commands. The count covers main
transcripts only, not subagents. At that rate `/trustmap` has little left to fix
on this Mac, and this feature's larger value may be elsewhere: explaining why an
unattended session stopped, and telling a new user whether they need `/trustmap`
at all.

## What exists and is reused

- Claude Code writes each denial into the transcript as a failed tool result
  starting "Permission for this action was denied by the Claude Code auto mode
  classifier. Reason: [category]". The refused command is in the matching tool
  call.
- `scripts/trust-digest.js` builds the proposals and already has a `--window`
  option and JSON output.
- `scripts/transcript-file.js` reads compressed and plain transcripts.
- TODO.md points to a `PermissionDenied` hook in Claude Code. No hook manifest
  here uses it.

## Approach

Read denials from transcripts, inside `trust-digest.js`. Match only failed tool
results that start with the denial text, because agents often quote it. For each
one keep the time, session, project, tool, category, and the destination (host,
command name or repository), using the parsers the digest already has. Mark each
proposal with the denials it would have covered.

Rejected for now: a `PermissionDenied` hook that writes to the event log.
Transcripts already hold the history, so the first run can look back a year,
while a hook starts from nothing. Add the hook only if something needs denials
as they happen, such as `WAITING_SESSIONS.md`.

## First slice

`trust-digest.js --denials`: the summary above plus one line per denial. No
change to proposals. Run it over 90 days, then decide whether ranking is worth
building.

## Risks and limits

- **The wording may change.** It is not a documented format. When a transcript
  period has auto-mode sessions but no matches, say "none found", not "none".
- **Speed.** The two-week count took 35 seconds in a simple script. Cache by file
  size and time, as the digest does not need to re-read finished sessions.
- **Secrets.** Denied commands can hold tokens. Print the command name and the
  destination, never the whole command.
- **A denial is often right.** Six of the eight were for destructive actions.
  Only denials about destinations should support a trust proposal, and the output
  must not suggest that every denial is a problem.

## How each criterion is checked

- `denials-listed`: a fixture with one real denial and one quoted denial lists
  one.
- `proposals-marked`: a proposal whose host was denied is marked with a count;
  the others say "no denial recorded".
- `before-after`: the digest prints denials per 1,000 tool calls before and after
  the last time `/trustmap` applied entries, and says when there are too few to
  compare.
- `no-secrets`: a denied command holding a fake token never prints the token.

## Open decisions

1. Is ranking worth building with 8 denials in two weeks? Recommend shipping the
   list, then deciding on the 90-day numbers.
