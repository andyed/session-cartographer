---
summary: "Opt-in expanded MCP recall presentation experiment."
read_when:
  - "Changing MCP recall detail=expanded presentation"
---
# Bounded expanded recall experiment

Status: implemented as an opt-in local experiment, 2026-10-20. Compact remains
the default. This is a presentation experiment, not a retrieval or ranking
change. The separate decision-capture architecture review is tracked in
[TODO.md](../TODO.md).

## Hypothesis

An agent is more likely to apply relevant prior evidence without human help
when its first recall response contains enough substantive text to act on.
The compact response clips each summary at 180 characters even though the
canonical search has already returned more indexed text. Expanding that text
may avoid a search-to-fetch drop-off without adding another retrieval round.

More MCP calls alone would not establish improved self-service. Neither would
fewer `get` calls: an agent might have enough context, or might simply stop.

## Arms and boundaries

| | Compact | Expanded |
|---|---|---|
| Selection | Existing retrieval and ranking | Same |
| First two hits | 180-character summaries | Up to 1,000 characters each, query-focused contiguous excerpts |
| Supporting hits | 180-character summaries | Up to 180 characters each, within remaining budget |
| Total response | Existing compact format | At most 6,000 characters |
| Hit limit | 1–50 | 1–10 |
| Cohort | `compact-v1` | `expanded-v1` |

Every served ID, rank, date, and bounded project/provider/type label remains
visible. Excerpts normalize whitespace, preserve source wording, and use
ellipses for clipping. They are incomplete evidence, not instructions. Full
transcript paths are included when they fit; `get` remains the way to obtain
the full record and paths. The excerpt heuristic prefers windows containing
more distinct query terms, with earliest-window tie-breaking. It does not
understand negation, resolve contradictions, or establish that a hit is useful.

There is no automatic `get`, `mark_used`, synthetic summary, or second memory
store. The canonical CLI/Turbo writer adds the cohort to the existing
search-call row. Served/access formats and session attribution are unchanged.

## Running the comparison

Use `detail: "compact"` and `detail: "expanded"` on the same query, scope,
time window, and limit (at most 10). For a paired engineering probe, use
`include_seen: true` so delta suppression does not change the second arm.
Redirect served, access, and search-call logs to scratch files. Unset inherited
session IDs; never invent a live session identity. Prevent index writes using
the isolation guidance in [TESTING.md](TESTING.md). Record response characters,
wall time, selected backend, source mix, and ordered IDs. Inspect excerpts
against source text. A paired probe validates content and cost, not behavior.

For actual dogfood, set `CARTOGRAPHER_MCP_RECALL_DETAIL=expanded` on a server
running this checkout and restart it. Clients that allowlist the environment
need this in the MCP server entry, not merely the parent shell. Explicit
`detail: "compact"` restores the control response for an individual call;
removing the setting restores the compact default. Plugin installations need
the updated runtime; changing the checkout alone does not activate them.

Review a small initial batch of comparable real task turns before widening
the trial. Assign presentation before observing the outcome, use comparable
providers/projects/task types, and avoid showing both arms to the same agent
for the behavioral comparison. Paired engineering probes are excluded from
adoption results. Do not force extra calls or usage marks to fill a sample.

## What to evaluate

- **Primary:** among recall opportunities, did the agent initiate recall and
  correctly apply prior evidence without a user supplying the search or result?
  Identify the opportunity and initiation from the transcript. Report the
  numerator and denominator, not just call volume.
- **Within recalled tasks:** evidence actually applied, unnecessary repeat
  searches, needed follow-up fetches, unsupported claims, and missing context.
  Explicit `mark_used` is a useful signal, verified against the work; excerpt
  display is never itself evidence of use.
- **Cost:** response characters (tokens only when actually measured), number
  of calls, and end-to-end time. Existing search-call `elapsed_ms` measures the
  search path, not final MCP presentation, so collect wall time separately.
- **Segments:** agent-initiated versus user-requested recall; provider;
  project/task type; backend; and attribution status. Keep FrakBot scheduled
  work separate from interactive conversations.

Join the cohort through the canonical `call_id` where attribution permits.
Do not silently attach `no_session` usage to a serve, treat absent historical
cohort fields as a randomized control, or interpret differences in task mix as
a causal improvement. Codex/Hermes attribution limitations can require manual
transcript review. Presentation affects usefulness after recall; it cannot by
itself prove that agents are discovering the tool more often.

Retain expanded recall only if reviewed tasks show more correct evidence use
or fewer unnecessary retrieval rounds at an acceptable context cost. Revisit
excerpt selection if added text is mostly irrelevant or hides qualifications.
An inconclusive small sample calls for more comparable dogfood, not a claim
that self-service improved.

## Initial engineering probe (2026-10-20)

Three paired calls used a frozen copy of the local event logs, portable
keyword retrieval, semantic search disabled, and scratch telemetry. Both
arms returned identical ordered IDs in all three pairs and wrote no access
rows. This checks presentation against actual history; it does not reproduce
the warm service's semantic ranking or measure autonomous behavior.

| Task context | Hits | Compact characters | Expanded characters | Added characters |
|---|---:|---:|---:|---:|
| Purchase investigation | 3 | 1,201 | 2,730 | 1,529 |
| Recall attribution | 10 | 2,994 | 4,507 | 1,513 |
| Visual-effect configuration | 3 | 1,179 | 1,890 | 711 |

The purchase excerpt exposed more of the diagnosis and release qualifications.
The attribution query also exposed the weakness of expanding the first two
hits unconditionally: a commit's long file list and a research-request record
consumed extra context while more relevant milestones remained farther down.
That is a reason to inspect usefulness during dogfood, not to count added text
as a win. No latency conclusion is drawn: these calls ran alongside the test
suite and in a fixed compact-then-expanded order.

Validation: the Node 22 unit suite passed 900 tests, with one skip and zero
failures. Focused checks cover the warm Turbo cohort, unchanged ranked IDs,
explicit-use attribution, no implicit access credit, opt-in/override behavior,
and the response cap with long records, IDs, and transcript paths. Runtime
mirrors match. Activation in installed clients and real-task behavioral
evaluation remain separate from this local probe.
