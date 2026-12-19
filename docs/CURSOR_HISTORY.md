---
summary: "Spec for indexing Cursor sessions, including Grok, as one Cartographer provider."
read_when: ["Adding Cursor as a Cartographer provider", "Deciding how Grok history and token usage are stored"]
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

On that date the file held 3 composers and 56 bubbles. `usageData` was `{}`,
and no bubble had a non-zero `tokenCount`. History does not wait on usage.
Record tokens only when Cursor writes them. Do not estimate.

`~/.cursor/projects/.../agent-transcripts` was not populated. If Cursor later
writes JSONL there, that root is an additional catch-up source, the way Codex
has sessions plus archives. SQLite remains the live store. There is no JSONL
to put in `transcript_path`.

## Adapter

Read-only index first, live hooks second, the same order Antigravity shipped
in. Raw bubbles stop at `scripts/cursor-source.js`. Downstream code sees the
existing turn document.

```json
{
  "event_id": "turn-cursor-<composerId>-<index>",
  "provider": "cursor",
  "model": "<modelConfig.modelName>",
  "session": "<composerId>",
  "type": "transcript",
  "summary": "user text plus retained assistant text",
  "transcript_path": "cursor-sqlite:<composerId>"
}
```

The `turn-cursor-` prefix is required so a composer id cannot overwrite a
Claude or Codex Qdrant point.

- Open the database `mode=ro`. Never write it.
- Index user text and assistant text. Do not index `toolFormerData.result` or
  `rawArgs` bodies. A tool result can be tens of kilobytes and can include
  Cartographer's own recall output. Indexing it feeds the corpus back into
  itself. Tool name plus path becomes the existing `tool_file_edit` /
  `tool_bash` rows, through the same redaction the bash hook already uses.
- `isSubagent` composers are not sessions. Fold them under the parent named by
  `subagentComposerIds`. Time adjacency is not identity.
- Checkpoint key is `cursor <composerId> <lastUpdatedAt> <bubbleCount>`. No
  filesystem path in the key.
- `cursor-source.js --show <composerId>` is the drill-down, the same role as
  `hermes-source.js --show`. `resolve-transcript.sh` learns the
  `cursor-sqlite:` locator and must not report the transcript missing because
  no `.jsonl` exists.
- Add `cursor` to the provider enum in `docs/PROVIDERS.md`,
  `scripts/provider-exclusion.js`, and
  `tests/unit/carto-provider-coverage.test.js`. Retro-index gains
  `--provider cursor`.

## Live capture

Cursor hooks are a different file from Claude's. User scope is
`~/.cursor/hooks.json`. They exchange JSON on stdin and fail open.

| Hook | Writes |
|---|---|
| `sessionStart`, `sessionEnd` | Session milestone. Session id from the payload. |
| `beforeSubmitPrompt` | User turn |
| `stop` | Turn-complete milestone |
| `postToolUse` | Edit and shell rows, matcher limited to the write and shell tools |
| `preCompact` | Compaction milestone |

The first captured payload is the fixture. Do not invent
`CURSOR_CONVERSATION_ID`. On 2026-12-19 a Cursor MCP `mark_used` recorded
`no_session` because the client received no session id, the same gap
Antigravity had with stdio MCP children. Until the hook payload or the MCP
client info carries the composer id, Cursor recall uses stay unattributed.
Shell and hooks must see that id even when the MCP child does not. `unknown`
is a legal provider label. A guessed id is not.

Hot hooks append to the five existing logs and call `index-event.sh`. They do
not rescan `state.vscdb`. Catch-up on another agent's `sessionStart`
reconciles bubbles the hooks missed.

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
