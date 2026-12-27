---
summary: "Spec for Cursor live hooks: capture, session identity, and the MCP join."
read_when: ["Adding Cursor live hooks or diagnosing Cursor rows stored as codex", "Joining a Cursor MCP mark_used to the composer session"]
---
# Cursor live hooks

Read-only indexing already covers Cursor history. This slice is live capture.
Provider remains `cursor`. Grok stays a `model` field. The parent spec is
[CURSOR_HISTORY.md](CURSOR_HISTORY.md).

Measured 2026-12-19 on this Grok Build / Cursor session
`199d5eef-18b4-405e-ad77-891a21bc3a36`: Cartographer already received 103
`Write` rows. Every row had `session_id` equal to that composer id and
`transcript_path` under `~/.cursor/projects/.../agent-transcripts/`. Every row
was stored as `provider: "codex"`. There were no `Bash`/`Shell` rows and no
session milestones. `~/.cursor/hooks.json` was absent. Cursor can load Claude
Code plugin hooks; that is the likely path for those Write rows. The first native Cursor payload is still the fixture until a live event
proves a field. Do not invent field names the live payload does not carry.

## Historical baseline

| Surface | 2026-12-19 state |
|---|---|
| JSONL + SQLite index | `scripts/cursor-source.js`. `retro-index.sh --provider cursor` wrote 18 turns for 3 composers on 2026-12-19. |
| Provider detection | `detect_provider_from` matches `/.cursor/projects/*/agent-transcripts/` before the Codex `model` fallback. Installed 0.10.3 still labels Cursor Write rows `codex` until that plugin is reloaded. The working-tree detector labels them `cursor`. |
| Live hook bridge | `hooks/cursor-hook-bridge.cjs` plus `hooks/cursor-hooks.json`. |
| Session id on Write rows | Present. Equals the composer id. |
| Shell rows | `cursor-hook-bridge.cjs` maps `Shell` → `Bash`. Claude/Codex matchers still listen for `Bash`. |
| Stop / session milestones | Cursor `stop` writes `turn_stop`; `sessionStart` writes `session_start`. |
| MCP `mark_used` | Live 2026-12-20 after client restart: MCP pid 22755, installed 0.10.3, env allowlist without `CURSOR_CONVERSATION_ID`. Served rows for that process recorded `no_session`. Working-tree MCP copies `conversation_id` only if the client sends it. |
| `index-event.sh` | Stores timestamp, provider, session, transcript path. Drops `model` and token fields. |
| Notes (`tell`) | Not delivered. No prompt-time hook fires in Cursor, so `deliver-notes-on-prompt.sh` never runs and notes to the four Grok composers seen 2026-12-19 wait unread. Because their rows say `codex`, `tell` also gives the sender Codex `/hooks` advice that does not apply. |

Historical Cursor rows stored as `codex` stay as written. Repair is a later,
named pass.

## Load path

Two surfaces exist. Agents Window reads `.cursor/hooks.json` or
`~/.cursor/hooks.json` with camelCase events. Terminal UI reads
`.grok/hooks/` with PascalCase events. A hook written for one surface does
not run on the other as-is.

Cartographer's Claude plugin hooks already fire for some Cursor edits. Keep
that path working. Native Cursor hooks are the explicit capture path, the
same role `hooks/codex-hooks.json` has for Codex.

User scope is `~/.cursor/hooks.json`. Project scope is `.cursor/hooks.json`.
Do not write hook-trust approvals. Fail open: a Cartographer hook must never
block the agent. `failClosed` stays unset. Observation hooks return `{}` or
the event's allow response.

Ship a Cursor manifest beside the Claude and Codex ones. Codex excludes
Claude-only events; Cursor excludes events Cursor does not fire. A drift test
lists the Cursor events the same way `provider-adapters` lists Codex events.

## Identity

Cursor's documented common fields are `conversation_id`, `generation_id`,
`model`, `hook_event_name`, `workspace_roots`, and `transcript_path`.
`sessionStart` and `sessionEnd` also send `session_id`, documented as the
same value as `conversation_id`.

Cartographer session id is the composer id:

1. payload `session_id` if resolved
2. payload `conversation_id` if resolved
3. `CARTOGRAPHER_SESSION_ID` if a wrapper set it

Do not add `CURSOR_CONVERSATION_ID` to the process-wide chain until a live
payload or the MCP client actually exports it. `unknown` is a legal label. A
guessed id is not. Time adjacency is not identity.

`sessionStart` may return `env` for later hooks in that session:

```json
{
  "env": {
    "CARTOGRAPHER_SESSION_ID": "<conversation_id>",
    "CARTOGRAPHER_PROVIDER": "cursor"
  }
}
```

That env reaches later hooks. It does not, by itself, prove the MCP child
sees it. The join is done only when a Cursor `mark_used` records the same
session as the serve.

`log-tool-use.sh` currently reads `.session_id`. The Cursor bridge copies
`conversation_id` onto `session_id` before calling the existing hook, the
same translation `antigravity-hook-bridge.cjs` does for camelCase payloads.

## Bridge

Raw Cursor payloads stop at `hooks/cursor-hook-bridge.cjs`. Downstream hooks
keep the Claude/Codex field names they already parse: `hook_event_name`,
`tool_name`, `tool_input`, `session_id`, `transcript_path`, `cwd`, `model`.

| Cursor event | Cartographer hook | Writes |
|---|---|---|
| `sessionStart` | `log-session-milestones.sh`, then the existing start hooks | Session start milestone. Optional `env` as above. |
| `sessionEnd` | `log-session-milestones.sh` | Session end milestone |
| `beforeSubmitPrompt` | `surface-recall-on-prompt.sh` only under the existing opt-in | Does not deliver notes. Cursor documents this event's output as `continue` / `user_message` only. User prompt is not a fifth log. Prompt history stays derived. |
| `stop` | `log-session-milestones.sh` | Turn-complete milestone. `session` equals the composer id. |
| `preCompact` | `log-session-milestones.sh` | Compaction milestone |
| `afterFileEdit` | `log-tool-use.sh` | `tool_file_edit`. Payload has `file_path` and `edits`, not `tool_name`. Live 2026-12-20: this and `postToolUse` Write both fired; this is the one we keep. |
| `postToolUse` Write / StrReplace / EditNotebook / Delete | not registered | Both fired with `afterFileEdit`. Dropped so one native edit row is written. Claude plugin Write may still log until that copy is reloaded. |
| `postToolUse` (every tool) | `deliver-notes-on-prompt.sh` | Shows waiting notes as `additional_context`. Live 2026-12-21: this Grok Build client injected a postToolUse probe token into the model context. |
| `postToolUse` matcher `Shell` | `log-tool-use.sh` | `tool_bash`. Cursor's tool name is `Shell`, not `Bash`. Live 2026-12-20: one bash row per command. |
| `afterShellExecution` | same bash logger if `postToolUse` `Shell` did not fire | Same row. Live 2026-12-20 did not double Shell. |
| `postToolUse` MCP fetch/search | `log-research.sh` | Existing research rows |
| `subagentStop` | count, do not list as its own session | Parent is `parent_conversation_id` when present. Missing parent is counted. |

Do not hook `afterAgentThought`, `beforeReadFile`, Tab events, or
`workspaceOpen`. Thoughts stay out of every other provider's turn. Reads are
not edits.

Map Cursor tool names onto the names `log-tool-use.sh` already branches on:
`Shell` → `Bash`, `StrReplace` → `Edit`, `Write` stays `Write`. Keep
`tool_output` out of `summary`. A Cursor tool result can include
Cartographer's own recall text.

Hot hooks append to the five searched logs through `cartographer_append` and
call `index-event.sh`. They do not open `state.vscdb`. One jq parse. No
Python. With automatic catch-up enabled, startup on another host also queues
Cursor/Grok and Antigravity when their transcript roots are present. Workers
share a lock, drain waiting requests and use separate provider cooldowns.
`CARTOGRAPHER_AUTO_CATCHUP=0` disables that startup work. An explicit
`catch-up-transcripts.sh --provider cursor` stays scoped.

Tool logging requires `CARTOGRAPHER_LOG_TOOL_USE=true` before the bridge
checks edit paths or writes duplicate markers. These are empty files named by
a session-scoped digest. A missing tool id marker still allows the alternate
command or file signature to match.

## Notes

Notes from `tell` reach Claude and Codex through the prompt hook, which
prints them for the model and moves them to `delivered/`. Cursor's
`beforeSubmitPrompt` cannot do that: its documented output is `continue` and
`user_message`. `postToolUse` can return `additional_context`, and on
2026-12-21 this Grok Build client showed a probe token from that field.

- Deliver on `postToolUse` only. The bridge turns the delivery hook's
  `additionalContext` into Cursor `additional_context`.
- Do not register delivery on `beforeSubmitPrompt`. A note moved to
  `delivered/` and never seen is worse than one left waiting.
- `sentReport` tells the sender the note arrives after the recipient's next
  tool call. The Codex `/hooks` advice applies only to `provider: "codex"`.

## Model and usage

`model` on the hook payload is the composer model for that event. The transcript
indexer retains the adapter's `model` and `requested_model` separately.
Only the latter describes a Grok daemon request. See CURSOR_HISTORY.md
for the sources and fallback rules.

Token counts stay off `summary`. Write them only when the payload or a later
read-only SQLite catch-up has finite nonnegative `inputTokens` and
`outputTokens` with at least one positive value. Empty usage is a recorded gap, not a zero. Explorer session
card totals are this slice only after the indexed turn actually carries the
numbers.

## Done when

1. A captured Cursor `postToolUse` or `afterFileEdit` fixture round-trips
   through the bridge into one `provider: "cursor"` row whose `session_id` is
   the composer id. `provider-adapters` fails if that shape drifts.
2. A live Cursor `Write` or `StrReplace` in this repo logs `provider: "cursor"`,
   not `codex`. A live `Shell` call logs a bash row.
3. A live `stop` writes a milestone whose `session` equals the composer id.
4. A following Cursor MCP `recall` / `mark_used` joins that session. Until
   that join works, live capture is not done.
5. A note told to a live Cursor composer is shown to its model after its next
   tool call, and `tell` says that instead of promising prompt-time delivery.
6. Existing Claude and Codex hook fixtures still pass. Golden capture rows
   stay byte-identical unless the Cursor path is what changed them.

## Out of scope

Rewriting historical `codex` labels, ranking changes, a Grok-only index,
reading `agentKv`, hooking thoughts, and installing the JSONL/SQLite
adapter. That adapter is the previous slice; this one starts from whatever
of it is on disk.
