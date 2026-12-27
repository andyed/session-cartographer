---
summary: "Recover missing session identity from Codex, Grok and Antigravity tool results."
read_when: ["Debugging missing MCP session attribution, fetched or used result marks"]
---
# Attributing MCP recall calls without a recorded session

Cartographer uses the session supplied by the host when one is available.
A shared MCP server may receive no identity. The search row then retains
`attribution_status: "no_session"`. The ledger retains an explicit
`requested_call_id` without claiming an exact join. See [MCP.md](MCP.md).

For a live window, Memory → Recall resolves those calls from native tool
results. The source telemetry stays append-only. For an all-time backfill run
`node scripts/codex-call-evidence.js --backfill --json`. To measure again
without writing, use `--days all --json` or `--days 7 --json`.

The explicit backfill replaces a private, disposable `.carto/call-evidence.json`
(mode 0600) under the corpus root. It contains IDs, counts, fingerprints,
a dated derived-call report and per-file scan data. It excludes queries,
result text and absolute transcript paths. Readers check each current file
version before reuse. They rescan changed or new files and disregard removed
ones. Antigravity can spill output to other files and is scanned afresh.
The dated report is never used to assign a live identity. A failed scan
withholds derived attribution and leaves the last good cache intact.

## Refresh Codex durable history

Local rollout scans cannot see every remote conversation. Run this refresh
explicitly in an authorized Codex connector host. Pass wrappers for the
app's `list_threads` and `read_thread` tools that return the parsed response
body and throw on host errors. The Explorer and the normal backfill do
no remote reads.

```js
import { refreshDurableHistory } from './scripts/codex-durable-import.js';

const report = await refreshDurableHistory({ listThreads, readThread });
if (!report.saved) throw new Error(JSON.stringify(report.errors));
```

The collector walks both archived and active durable threads, then follows
turn and item cursors. If a large page fails, it retries smaller reads and
can omit outputs. See `coverage.reducedOutputPages` and `coverage.headers`
to distinguish page coverage from result availability. A failed collection
preserves the previous snapshot. Keep the intermediate data in memory.

When the connector has no filesystem, use `collectDurableHistory` from
`scripts/codex-durable-collector.js`, then `projectDurableHistory(snapshot, searchRows)`
from `scripts/codex-durable-history.js` in the host. Pass the compact JSON over
stdin to `node scripts/codex-durable-import.js --projected --dry-run`. Repeat
without `--dry-run` to atomically replace the private `.carto/codex-durable.json`
(mode 0600). The projection retains IDs, turn times and counts. Run the
all-time backfill above to refresh the report. Check `codex_durable` for
the snapshot date, receipts, matches and read errors.

If only item-page reads fail, an explicit `observationsOnly: true` option
on the refresh or projection allows a diagnostic import. For a compact
projection also pass `--observations-only` to the importer. This writes
`.carto/codex-durable-observations.json` separately. A complete snapshot
always takes priority. Check `codex_durable.complete` and
`missing_item_pages` independently of the local transcript scan. Diagnostics
can show candidates and follow-ups but never assign a caller or credit a mark.
Other collection errors still block import.

An original response header can prove a mint (`codex_durable_result`).
A unique host tool ID on a successful Codex MCP receipt can also tie a
logged search to the same successful durable tool in its turn
(`codex_durable_invocation`). A server UUID alone cannot. Conflicting
owners stay unresolved. Recorded session IDs take priority.

Matching a query inside a turn yields only a candidate. A successful
get or mark naming a served call and event with a corresponding unassigned
ledger row can identify a reader. The session filter returns those rows
separately in `unconfirmed`, outside owned calls, totals and use credit.
Neither kind of evidence assigns ownership. Missing output headers and
missing host tokens can therefore leave searches unresolved after a full scan.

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

Only native tool records can establish identity.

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

- **Grok Build (Cursor provider).** A read-only scan of
  `~/.grok/agent-host-daemon/sessions/<id>/session.sqlite` pairs native
  `CallDynamicTool` requests and successful results by tool ID. The directory
  can be overridden with `CARTOGRAPHER_GROK_SESSIONS_DIR`. Grok JSONL alone
  omits results. Identical native request and result blobs can be inherited
  by later sessions. To exclude a replay the blob IDs, tool ID, arguments
  and result header must agree. The native manifest and metadata must
  independently agree on session ID and creation time. Only one session
  can have existed when the request began and every other copy must have
  been created after the response. Two possible owners stay unresolved.
  Time alone, a repeated query or a get referencing a call cannot assign it.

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
  `derived_session_id` and `session_derivation` (`"codex_rollout"`, `"cursor_agent_store"` or
  `"antigravity_transcript"`). `session_id` stays `null`. A call minted in
  several independent transcripts (within one provider or across providers) gets neither and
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

Uncached rollouts, Grok stores and AGY transcripts are read on worker threads and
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
