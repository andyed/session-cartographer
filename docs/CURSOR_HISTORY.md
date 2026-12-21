---
summary: "Spec for indexing Cursor sessions, including Grok, as one Cartographer provider."
read_when: ["Adding Cursor as a Cartographer provider", "Deciding how Grok history and token usage are stored", "Seeing how Cursor live hooks fit after the read-only index"]
---
# Cursor history and usage

Cursor sessions join the same memory plane as Claude, Codex, Antigravity, and
Hermes. The provider is `cursor`. The model name, including Grok, is a field on
the turn. One composer can change models, so a `grok` provider would split a
single transcript and drop every other Cursor session.

Recall stays cross-provider. `recall.exclude_providers` can leave `cursor` out
the same way it leaves any other producer out. A model filter is a later
facet, not a second log.

## Store

Measured 2026-12-19 on this machine. The live history is one SQLite file that
Cursor keeps open:

`~/Library/Application Support/Cursor/User/globalStorage/state.vscdb`

| Piece | Where | Use |
|---|---|---|
| Session index | `composerHeaders` (`composerId`, `workspaceId`, `createdAt`, `isArchived`, `isSubagent`, `subagentTypeName`) | One Cartographer session per composer that is not a subagent |
| Body | `cursorDiskKV` key `composerData:<composerId>` | `modelConfig.modelName`, `fullConversationHeadersOnly`, `subagentComposerIds`, `usageData` |
| Turn | `cursorDiskKV` key `bubbleId:<composerId>:<bubbleId>` | `type`, `text`, `createdAt`, `toolFormerData.name`, `tokenCount` |
| Project | `workspaceStorage/<workspaceId>/workspace.json` field `folder` | A `file://` path. `project` comes from `cartographer_project()` on that directory. The hash is not a project name. |

On that morning the file held 3 composers and 56 bubbles. `usageData` was
`{}`, and no bubble had a non-zero `tokenCount`. History does not wait on
usage. Record tokens only when Cursor writes them. Do not estimate.

Later on 2026-12-19 Cursor was writing JSONL at
`~/.cursor/projects/<slug>/agent-transcripts/<composerId>/<composerId>.jsonl`.
Grok Build writes the same layout at
`~/.grok/agent-host-daemon/projects/<slug>/agent-transcripts/<composerId>/<composerId>.jsonl`.
Measured 2026-12-21: session `1e8f0086` lived only under the Grok root, and
`cursor-source.js --list` then saw 10 Cursor files and missed 20 Grok files.
Provider stays `cursor`.
That afternoon the same machine held 5 `composerHeaders` rows, 3 JSONL
composers, and 903 `bubbleId:` keys. A bubble is Cursor's name for one chat
record. Plain keys `bubbleId:<composerId>:<bubbleId>` held the user prompts
(`type` 1). Nested `.../s:` rows held assistant text. Nested `.../t:` rows
held tool calls, including `rawArgs` and `result`. JSONL stays the turn body
when the file exists, because it already has the assistant replies. SQLite
supplies `modelConfig.modelName`, bubble `createdAt`, and composers that
have bubbles and no JSONL file. JSONL lines have no timestamps; bubbles are
matched in conversation order, and a JSONL turn with no matching bubble uses
the file mtime.

## Adapter

Read-only index first, live hooks second, the same order Antigravity shipped
in. Raw rows stop at `scripts/cursor-source.js`. Downstream code sees the
existing turn document. JSONL is the body when the file exists. SQLite fills
model, timestamps, and composers that have no JSONL file.

```json
{
  "event_id": "turn-cursor-<composerId>-<index>",
  "provider": "cursor",
  "model": "grok-4.7",
  "session": "<composerId>",
  "type": "transcript",
  "summary": "user text plus retained assistant text",
  "transcript_path": "/absolute/path/to/<composerId>.jsonl"
}
```

The `turn-cursor-` prefix is required so a composer id cannot overwrite a
Claude or Codex Qdrant point.

- Open `state.vscdb` read-only. Never write it.
- Index user text and assistant text. Do not index tool inputs or results. A
  tool result can be tens of kilobytes and can include Cartographer's own
  recall output. Indexing it feeds the corpus back into itself. Both JSONL
  and bubble adapters keep the tool name only.
- Skip `isSubagent` composers. Folding them under `subagentComposerIds` waits
  until a parent link is present. Time adjacency is not identity. A missing
  parent is counted and not listed.
- Checkpoint key is `cursor <composerId> <mtime-or-lastUpdatedAt> <lastUpdatedAt> <bubbleCount> <project>`.
  No filesystem path in the key.
- `cursor-source.js --show <composerId>` is the drill-down, the same role as
  `hermes-source.js --show`. `resolve-transcript.sh` finds the JSONL by
  composer id, then `cursor-sqlite:<composerId>` when the composer has
  bubbles and no JSONL file.
- Add `cursor` to the provider enum in `docs/PROVIDERS.md` and
  `tests/unit/carto-provider-coverage.test.js`. `provider-exclusion.js`
  already accepts any producer name, so `recall.exclude_providers` can leave
  `cursor` out without a new enum. Retro-index gains `--provider cursor`.

## Live capture

The live-hook contract is [CURSOR_HOOKS.md](CURSOR_HOOKS.md). Cursor hooks
are a different file from Claude's. User scope is `~/.cursor/hooks.json`.
They exchange JSON on stdin and fail open. On 2026-12-19 this session already
logged 103 `Write` rows with the composer id and Cursor transcript path, all
stored as `codex`, with no Shell rows and no milestones. The first native
Cursor payload is still the fixture.

## Usage

Per turn, store `tokenCount.inputTokens` and `outputTokens` when both are
present and finite. Per session, store `usageData` only when it is a non-empty
object. Explorer may show the totals on the session card. They stay out of
`summary`, so a token count cannot win BM25. Empty usage is a recorded gap,
not a zero.

## Out of scope for the first slice

Ranking changes, a Grok-only index, reading `agentKv` blobs, and hooking
`afterAgentThought`. Thoughts are large, unreviewed, and not part of any other
provider's turn. A subagent transcript stays folded until its parent link is
missing, in which case it is counted and not listed.

## Done when

1. A fixture built from a sanitized composer round-trips through
   `cursor-source.js` into one `turn-cursor-…` document, and
   `provider-adapters` fails if that shape drifts.
2. `retro-index.sh --provider cursor` indexes this machine's composers, `get`
   on one id returns the turn, and Explorer opens it through `--show`.
3. A live `stop` hook appends a milestone whose `session` equals that composer
   id, and a following `mark_used` from the Cursor MCP client joins the serve.
   Until that join works, live capture is not done.
4. A composer with empty `usageData` still indexes. A composer with tokens
   shows them on the session card and nowhere in the search summary.
