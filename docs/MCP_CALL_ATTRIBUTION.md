---
summary: "Exact read-time sessionless MCP attribution from Codex rollouts and Antigravity transcripts."
read_when: ["Debugging missing MCP session attribution, fetched or used result marks"]
---
# Attributing sessionless MCP recall calls from Codex and Antigravity transcripts

Neither Codex nor Antigravity gives an MCP child a session id ([MCP.md](MCP.md)),
so a recall made through `cartographer-mcp.js` under either client is recorded
with `attribution_status: "no_session"`, and a `get` or `mark_used` against it is
recorded with no `call_id`. Without transcript evidence, the Memory Desk lists
those calls under Unattributed and their marks as stray.

Both providers write per-session transcripts that say who made each call: Codex
rollouts under `~/.codex/sessions` and `~/.codex/archived_sessions`, and
Antigravity JSONL transcripts under
`~/.gemini/antigravity/brain/<conversation-id>/.system_generated/logs/transcript.jsonl`
(plus the `antigravity-ide` and `antigravity-cli` brain roots). The Recall view
and abandonment probe read both at request time and report derived attribution
beside the record. No log is changed.

## What was measured

2026-12-10, `served-log.jsonl`, `access-ledger.jsonl` and `search-calls.jsonl`,
against Codex rollouts and Antigravity brain transcripts:

| | last 30 days | all time |
|---|---:|---:|
| `mcp` recall calls | 1,197 | 2,374 |
| recorded without a session (Codex + Antigravity) | 922 | 1,776 |
| minted in exactly one transcript | 745 (163 sessions) | 1,330 (300 sessions) |
| — in a Codex rollout (`codex_rollout`) | 568 (122 sessions) | 1,153 (259 sessions) |
| — in an Antigravity transcript (`antigravity_transcript`) | 177 (41 sessions) | 177 (41 sessions) |
| minted in no transcript | 177 | 446 |
| minted in more than one transcript | 0 | 0 |
| Codex rollouts scanned (compressed) | 1,007 (747) | 4,765 (4,505) |
| Antigravity transcripts scanned | 107 | 124 |
| unreadable transcripts | 0 | 0 |

All 177 sessionless Antigravity `mcp` calls in the corpus were minted in
exactly one Antigravity transcript (`0` missing, `0` conflicts). Marks on the
sessionless `mcp` calls:

- **Last 30 days:** 582 use marks were stray as recorded; with transcripts, 516
  results count as marked used and 669 as fetched, leaving 66 stray use marks.
- **All time:** 1,010 use marks were stray as recorded; with transcripts, 835
  results count as marked used (172 of them Antigravity) and 1,126 as fetched
  (212 Antigravity), leaving 174 stray use marks.

Earlier baseline (2026-11-13, Codex-only 30-day window across 1,702 rollouts,
1,432 compressed): 661 of 953 sessionless Codex `mcp` calls were minted in one
rollout across 156 sessions, leaving 292 Codex calls from MCP server processes
whose threads left no rollout under either Codex root. The remaining 177 (30d)
and 446 (all time) unminted calls on 2026-12-10 are all Codex calls of that
same kind.

Reproduce with `node scripts/codex-call-evidence.js --days 30` or `--days all`
(read-only; add `--session <id>` to list one session's calls).

## What counts as evidence

Two provider transcript shapes are read, and nothing else:

- **Codex rollouts.** Each MCP tool call leaves one `event_msg` /
  `item_completed` row with `item.type` `McpToolCall`, carrying the arguments
  the agent sent and the text the server answered. A row whose `thread_id` is
  not the rollout's own session is counted (`foreign_rows`) and ignored.
- **Antigravity transcripts.** Each `PLANNER_RESPONSE` step lists `tool_calls`
  (including `call_mcp_tool` naming Cartographer `ServerName`, `ToolName` and
  `Arguments`), paired in order with the following tool-result steps (`GENERIC`
  and sibling result step types), resetting at `USER_INPUT`. Leading step
  metadata lines (`Created At:`, `Completed At:`, `Duration:`) are stripped, and
  if an oversized output was spilled to a `file://` URL under that
  conversation's own `.system_generated/steps/` directory, the header is read
  from that confined step file. Non-MCP tools (`run_command`, `read_file`) and
  error steps are ignored so grepping or reading another transcript's recall
  header can never mint.

Two facts are extracted from those MCP tool calls:

- **Minted.** A `recall` or `orient` result's header line prints a `call_id`
  that the tool call's arguments do not contain. The server made that id for
  this call, so the call belongs to the transcript's session. `get` and
  `mark_used` echo the `call_id` they were given, which is never a mint.
- **Named.** `get` or `mark_used` was called with `{call_id, event_ids}`.

A call id appearing as text proves nothing: agents quote ids, subagents inherit
their parent's, and sessions read each other's logs. Only a unique MCP mint
attributes the call.

## What the Desk does with it

`scripts/recall-join.js` applies the evidence when a reader passes
`callEvidence` to `buildRecallIndex`:

- A call recorded without a session, minted in exactly one transcript, gets
  `derived_session_id` and `session_derivation` (`"codex_rollout"` or
  `"antigravity_transcript"`). `session_id` stays `null`. A call minted in
  several transcripts (within one provider or across both) gets neither and
  carries `derivation_conflict`; one minted in none is unchanged. Both stay in
  the Unattributed group and in `totals.unattributed`.
- A recorded session is never replaced.
- A `no_session` mark that names such a call joins the result when the call
  served that event and the call's own session's transcript names that pair with
  the matching tool. It lands in `derived_used` or `derived_fetched`. `used`
  and `fetched` stay exact, so the session digest and Internals, which pass no
  evidence, report what they did before. A mark made only by another session,
  such as a subagent, stays stray.

`/api/memory/recall?session=<id>` returns a Codex or Antigravity session's
derived calls with its recorded ones. The view labels each as "session from
transcript" and each derived mark as "per transcript".

## Cost and the "scanning" answer

Codex rollouts and Antigravity transcripts are read on worker threads and
remembered per file version (`explorer/server/call-evidence.js`). A request
reads only files written at or after its earliest unattributed call. A request
waits at most 4 s. Past that it is answered from the record with
`transcript_attribution.status: "scanning"`, attributes nothing, and the scan
finishes for the next request. A partial scan cannot show that an id was minted
only once, so it is never used.

## Limits

- A Codex session that archives or compresses mid-scan is read again at its new
  path; both paths fold to one session.
- Node before 22.15 has no zlib zstd. Compressed rollouts are then reported in
  `transcript_attribution.unreadable`, and calls they hold stay unattributed.
- The resolver, the index and the Explorer's readers read `*.jsonl.zst` rollouts;
  the transcript indexers vary ([COMPRESSED_ROLLOUTS.md](COMPRESSED_ROLLOUTS.md)).
- Pre-JSONL Antigravity conversations stored only in `conversation_summaries.db`
  have no step-level `transcript.jsonl` to prove an MCP mint.
- Hermes also gives an MCP child no session. Nothing here reads Hermes.
