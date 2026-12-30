---
summary: "MCP tool contracts, client behavior and recall attribution."
read_when:
  - "Changing MCP tools, client setup or tell/standup MCP behavior"
---
# MCP server

`scripts/cartographer-mcp.js` exposes Cartographer's recall to agents as typed
MCP tools over stdio. The plugin registers it for Claude Code and Codex, so the
tools appear in the agent's tool list without a skill being loaded.

## Why

Measured 2026-10-15 over 30 days, 21% of Claude sessions recalled at all,
nearly all on their first turn. Of 59 Codex sessions that saw the startup
nudge, 1 ever recalled. Recall was already fast (Turbo p90 377 ms, 1.7%
fallback), so speed was not the problem. Reaching it was. Through a skill, an
agent had to decide to load the skill, resolve the plugin root, and assemble a
`cartographer-search.sh` command line, and agents got the argument order wrong
(`--project X query` searched for the literal `--project`). A typed tool sits in
every MCP client's tool list, with a description that says when to call it, and
its arguments cannot be put in the wrong order.

## Tools

| Tool | What it answers | Runs | Cost | Writes |
|---|---|---|---|---|
| `recall(query, project?, since?, before?, limit?, intent?, include_seen?, detail?)` | What earlier sessions did about this | `cartographer-search.sh --format jsonl` | 0.3–1 s on Turbo, 10–20 s portable; compact ~600 tokens at 3 hits, ~1,650 at 10; expanded at most 6,000 characters | served + search-call rows |
| `get(event_ids, call_id?)` | The full records behind ids, with transcript paths | `cartographer-search.sh --get` | ~0.1 s; ~600 tokens per commit record | `result_fetched` access rows |
| `mark_used(event_ids, call_id)` | Records that a hit informed the answer | `cartographer-search.sh --touch` | ~0.1 s | `result_used` access rows |
| `thread(event_id)` | The work arc around one event | `cartographer-search.sh --thread` | 10–20 s on a 180k-event changelog | nothing |
| `orient(project)` | Recent state of one project | the `/remember --project` recipe | 1–3 s | served + search-call rows |
| `facts(verb, …)` | Counts: census, tempo, delta | `cartographer-facts.js --format json` | 0.1–0.5 s, needs Turbo | nothing |
| `standup(window?, project?, commit?)` | Who else is working, which files collide | `cartographer-standup.js` | ~0.2 s | nothing |
| `show(what, id?, file?, query?, project?)` | One checked link into the Explorer for the user | the Explorer's own endpoints on `127.0.0.1:2527` | 0.1–1 s; 6–15 s for `commit`, `diff` and `file` | nothing |
| `tell(to, note)` | Leaves a note for a session standup lists | `mailbox.js`, after a standup roster check | ~0.2 s | one note file + one `milestone_note_sent` event |

The [optional session launcher](#starting-a-new-session) adds three tools when enabled.

| Tool | Purpose | Effects |
|---|---|---|
| `start_session(target, workspace, prompt?, dry_run?)` | Create a fresh provider conversation or check configuration | May send a prompt externally and start work |
| `session_status(ticket)` | Read the launch state, final reply and, for Codex, the latest later reply | Reads local memory and that session's Codex log |
| `stop_session(ticket)` | Request termination of a launched turn | Stops the local CLI |

Every answer is text and nothing else. Compact recall uses one line per hit
(`date · project · agent · event type · summary · event_id`), and always names
the `call_id`. A conversation-turn hit (`turn-…`) also prints its transcript
path on the next line. `get` fetches the whole turn from the semantic index
(since 2026-10-17; it used to call every turn missing and record nothing), but
the context around a turn is in the transcript, and the path is the way in when
the index cannot answer. No result carries `structuredContent` and no tool
declares an `outputSchema`; the next section says why.

The workflow the descriptions teach is the `/remember` workflow: `recall`, then
`get` with the recall's `call_id`, then read the transcript if the record is not
enough, then `mark_used` for the hits that actually informed the answer.

### Links for the user

While the Explorer answers and reads the same corpus, results carry links a
person can open: `recall` and `orient` link their ranked results, `get` links
each record (web research for a recorded search or page read), and `standup`
links both sides of the first three files two sessions edited. A file edited in
separate worktrees gets none, because standup does not record which session used
which path. With no Explorer the lines are absent, so no dead link is offered.

`show` checks its target with the endpoint the page itself uses and refuses one
that does not exist; the Memory page would otherwise open its default view. If
the check gets no answer the link is still returned and says so. A `day` link is
not checked, because the digest takes about 10 s to build. `show` takes a session
as `id`: it reads that session and attributes nothing to it.

`scripts/explorer-links.js` owns the addresses. `CARTOGRAPHER_EXPLORER_URL`
points them at another host or port.

### Starting a new session

Enable these tools only in a trusted local client. Starting a session sends the
prompt to the selected provider, may consume paid quota and can change files
under the CLI's normal permissions. The launch root limits the **starting
directory**. It cannot sandbox the provider. Keep the client's normal approval
prompts. Use a separate task worktree for independent edits.

1. Choose a trusted absolute directory. Add `CARTOGRAPHER_LAUNCH_ROOT` to
   the environment of the Cartographer **stdio server** in the client that
   should be able to delegate. Restart that connection. The nine standard
   tools remain available when launch is disabled.
2. Check the target with `start_session` and `dry_run: true`. This checks the
   executable, workspace and model configuration without starting a process.
   Sign into the CLI separately. A desktop login may use different credentials.
3. Once the user requests delegation, call `start_session` with a scoped prompt.
   Poll `session_status` with its ticket on the same connection. Use
   `stop_session` with that ticket to request cancellation. A completed turn
   can still return a refusal or an incorrect answer. Verify its work.
4. To continue in the provider, use the returned session ID with its CLI.
   Check `standup` before sending `tell` to a running peer. A launch ticket
   is private to the connection and cannot receive mail. Hooks determine
   whether a provider session appears on the roster and receives notes.

For installed plugins that share one user account, you can instead add a
`launch` section to the existing `~/.config/session-cartographer/config.json`.
Preserve other settings. This opts in **all** clients using that config on
their next connection. Use it only when you trust those clients. Set
`enabled` to false to undo it. An explicit server `CARTOGRAPHER_LAUNCH_ROOT`
takes precedence, including an empty value to disable that server. The
launcher marks its own children to prevent automatic nested MCP launches.

```json
{ "launch": { "enabled": true, "root": "/Users/me/projects" } }
```

For Grok, include the available model ID under `launch.grok_model` or set
`CARTOGRAPHER_LAUNCH_GROK_MODEL` on the server. The direct CLI also uses the
shared launch root when enabled.

Example environment for just one server, using a directory you own

```json
{ "env": { "CARTOGRAPHER_LAUNCH_ROOT": "/Users/me/projects" } }
```

Example `start_session` arguments for a configuration check

```json
{ "target": "codex", "workspace": "/Users/me/projects/widget", "dry_run": true }
```

Example arguments for a requested review

```json
{
  "target": "claude",
  "workspace": "/Users/me/projects/widget",
  "prompt": "Review the staged change for regressions. Report findings only. Do not edit or publish."
}
```

| Target | Native executable | Evidence used for the ID |
|---|---|---|
| `codex` | `codex` | `thread.started.thread_id` |
| `claude` | `claude` | Claude Code stream init or result `session_id` |
| `cursor` | `cursor-agent` | Cursor stream init or result `session_id` |
| `grok` | `cursor-agent` with explicit Grok model | Cursor session ID and Grok model on init |
| `antigravity` | `agy` | [CLI stream](https://antigravity.google/docs/cli/headless/) init or result `conversation_id` |

These are new CLI conversations. Desktop window creation and synchronization
are provider-specific. No existing chat is resumed at launch. The Grok route
uses the CLI underlying Grok Build's agent command. Set
`CARTOGRAPHER_LAUNCH_GROK_MODEL` to an available Grok model ID from
`cursor-agent models`. Automatic routing is refused. If the CLI reports a
different model family after receiving the prompt, Cartographer requests
cancellation and reports the failure. A prompt may already have been sent.

The server resolves executables on its own PATH. For Antigravity it also
checks `~/.gemini/bin/agy`. Set `CARTOGRAPHER_LAUNCH_CODEX`,
`CARTOGRAPHER_LAUNCH_CLAUDE`, `CARTOGRAPHER_LAUNCH_CURSOR`,
`CARTOGRAPHER_LAUNCH_GROK` or `CARTOGRAPHER_LAUNCH_ANTIGRAVITY` to an absolute
executable path to override discovery. On Windows use native executables.
The launcher does not install CLIs, pass permission bypasses, invoke a shell,
or accept a command or environment from the model. Prompts travel on stdin.
Children receive selected OS and provider settings, including applicable
provider credentials. They do not inherit the caller's session ID or launch
settings. Provider history, normal hooks and client logs may retain prompts.

A ticket starts in `starting`. A provider ID makes it `running`. A successful
turn event **and** a clean CLI exit make it `completed`. Cancellation first
reports `stopping`. Check again for the final state. Treat errors, disconnects
and timeouts as uncertain outcomes before retrying. The server requests
termination on disconnect or after 30 minutes. Remote work and edits can
survive cancellation. Up to five launches run concurrently. A connection
retains at most 64 tickets in memory with up to 8,000 characters of each
final reply. The prompt limit is 16,000 characters. There is no separate
Cartographer transcript or persistent job store.

A Codex session can be continued after launch, for example in the desktop app.
Once the launch has ended, `session_status` on the same ticket also reads that
session's local Codex log. It returns the latest completed reply first, with
its time, then the original reply. It also says when a later turn is unfinished,
was interrupted or ended without a reply, and when the log could not be checked.
The state on the first line is always the launch's own. Other targets report
only the launch reply.

From the checkout, check executable discovery without installing the plugin

```sh
node scripts/start-session.js --check "$PWD"
```

To run an authorized task directly, pipe its prompt into
`node scripts/start-session.js <target> <absolute-workspace>`. This command
waits for the turn, prints the session ID to stderr and the reply to stdout.
It uses the specified workspace as the root unless the host or shared config
already sets a root.

### Expanded recall experiment

`recall` accepts `detail: "expanded"` to show query-focused excerpts from the
indexed text already returned by search. The top two hits receive up to 1,000
characters each; supporting hits retain short summaries. The entire response
is capped at 6,000 characters, including provenance and guidance. Expanded
recall accepts at most 10 hits so every served ID can remain visible. Ranking
and retrieval are unchanged. These excerpts are contiguous source text with
whitespace normalized, not generated summaries or automatic full-record fetches.

The default remains `compact`. For a local dogfood server, set
`CARTOGRAPHER_MCP_RECALL_DETAIL=expanded` in its environment and restart it;
an explicit `detail: "compact"` overrides that setting. Updating this checkout
does not update an installed plugin cache or a running server.

Canonical search-call rows carry `recall_presentation: "compact-v1"` or
`"expanded-v1"` on both portable and Turbo recall. Displaying an excerpt writes
no `result_fetched` or `result_used` access row. Call `get` when more context is
needed, and `mark_used` only when evidence actually informed the work, including
when it was sufficient directly in an excerpt. Existing session-attribution
limitations still apply. See the [experiment protocol](RECALL_PRESENTATION_EXPERIMENT.md)
for the comparison and interpretation limits.

Tool descriptions are the product. Claude Code's tool search loads only tool
names and the server's `instructions` at session start and fetches a schema on
demand, matching against the head of a description. So each description leads
with the words a model would search for, and the server `instructions` (under
Claude Code's 4,096-character cap) carry the recall cues: "did we…", "I thought
we fixed…", "last time", "which agent tried…". `recall` also sets
`_meta["anthropic/alwaysLoad"]`, so its schema loads up front: the problem being
fixed is that agents do not reach for recall at all. The others load on
demand.

## What each client shows the model

A tool result can carry `content` (text blocks) and `structuredContent` (one
JSON object). The spec treats `structuredContent` as the full answer and asks a
server to repeat it as serialized JSON in a text block for older clients. The
clients follow that reading: they assume the two hold the same data and pick
one. Checked 2026-10-16:

| Client | Version | When `structuredContent` is present | Without it | Where it is decided |
|---|---|---|---|---|
| Claude Code | 2.1.277 | `JSON.stringify(structuredContent)` only. Text blocks are dropped, non-text blocks (images) kept. Applies with or without an `outputSchema`. | the content blocks | MCP result conversion in the shipped binary. Also observed live: this server's `recall` reached a Claude Code session as the JSON. |
| Codex | 0.160.0 | `serde_json::to_string(structured_content)` only, unless a block is `codex/encryptedContent`. Its own test names the dropped text `"ignored"`. | text blocks as `input_text` items | `CallToolResult::as_function_call_output_payload`, `codex-rs/protocol/src/models.rs` at tag `rust-v0.160.0` |
| Hermes | 0.21.0 | `json.dumps({"result": <text>, "structuredContent": <json>})`, so both | `json.dumps({"result": <text>})` | `tools/mcp_tool.py` in the local `hermes-agent` checkout (3312947e14) |

So a result carrying both reaches two of the three clients as the JSON alone and
the third as text plus JSON. This server's text was written for the model and
its JSON was a superset (per-hit transcript path, session id, cwd, salience,
unclipped summary, attribution block), so the model paid for the JSON. Measured
on the live corpus, the same query and ids through the 0.8.3 server (before)
and this one (after), in characters of what the model receives:

| Call | Claude Code / Codex before | after | Hermes before | after |
|---|---|---|---|---|
| `recall`, 3 hits | 3,272 | 1,201 | 4,645 | 1,227 |
| `recall`, 10 hits | 9,864 | 3,274 | 13,159 | 3,320 |
| `get`, 3 ids | 3,814 | 3,766 | 8,387 | 4,006 |

In tokens, read from the input-token delta of a Claude Code session that
received each payload: recall at 3 hits went from ~1,600 to ~590, at 10 from
~4,700 to ~1,650, and `get` on 3 commit records stayed at ~1,900. Both forms
tokenize at about 2 characters per token, because hit lines are mostly
hashes, ids and paths. The earlier "about 70 tokens per hit" assumed 4.

Three ways to fix it were weighed:

- **Slim `structuredContent`** to the fields an agent acts on. Claude Code and
  Codex would show compact JSON, which repeats every key on every hit and
  loses the text's guidance (the next-step line carrying the `call_id`, the
  source mix, the `include_seen` hint). Hermes would still pay twice.
- **Choose per client from `clientInfo`.** Every client measured shows the
  model one form or both; none reads the JSON for itself. There was no client
  to send it to.
- **Text only** (chosen). One form, written for the model, in all three
  clients. What only the JSON carried and an agent needs moved into the text:
  the transcript path of a `turn-…` hit. Paths for ids `get` can fetch stay
  with `get`, at about 60 tokens each.

An `outputSchema` would now be wrong as well as useless: Claude Code's client
rejects a result without `structuredContent` from a tool that declares one
("has an output schema but did not return structured content").

## Design rules

**`cartographer-search.sh` stays the single writer of retrieval telemetry.**
`recall`, `get`, `mark_used`, `thread` and `orient` shell out to it. The script
selects Turbo itself, so a warm recall is still warm. Calling Turbo's
`/api/recall` from the server would have been less code and would have bypassed
delta serving, the served log and the access ledger in one move. `facts` and
`standup` call their own CLIs, which write nothing.

**One purpose, `mcp`, for every serving tool.** `--touch` and `--get` join a
mark to its serve on `(session, purpose, call_id)`. If `orient` served under the
skill's `focus` purpose, a `mark_used` from this server could never join it. So
every call from the server runs as `mcp`, and adoption reads directly off the
logs:

```bash
node scripts/hit-rate-report.js --purpose mcp
jq -r 'select(.purpose=="mcp") | [.timestamp, .provider, .attribution_status, .query] | @tsv' \
  ~/Documents/dev/.carto/search-calls.jsonl | tail
```

`cartographer-search.sh` accepted only `remember|focus|feed|eval|audit|manual`.
This change adds `mcp` to that list.

**Identity comes from the client, never from the model.** Retrieval children inherit the
server's environment, so the script resolves the session chain
(`CARTOGRAPHER_SESSION_ID → CLAUDE_SESSION_ID → CLAUDE_CODE_SESSION_ID →
CODEX_SESSION_ID`, first value `sentinels.js` accepts) exactly as it does for a
Bash call. No tool takes a session, provider or purpose argument, and the server
refuses any argument its schema does not declare. A model that could name the
session could attribute marks to any session whose id it had seen.

The client's `initialize` names the client (`clientInfo.name`). That is a fact
about which agent is calling, not which session. So when nothing else names the
provider (no chain variable, or only `CARTOGRAPHER_SESSION_ID`), the server sets
`CARTOGRAPHER_PROVIDER` from it: `claude`, `codex` or `hermes` by substring.
Codex rows then read `provider: codex, attribution_status: no_session`, not
`unknown` twice.

**No dependency.** The protocol surface is initialize, ping, tools/list,
tools/call, cancellation and batches: newline-delimited JSON-RPC, a few hundred
lines, matching the zero-dependency runtime (`bm25-search.awk` is the
exemplar). `@modelcontextprotocol/sdk` would have added the plugin's first
`node_modules`, for nothing this surface uses.

**Input errors are tool errors.** A bad argument comes back as an `isError`
result naming the fix, so the model can retry. An unparseable `since` carries
the CLI's own message. `standup` refuses a window it cannot parse
(`1w`) because the CLI silently reads it as 6h. An unknown tool is a JSON-RPC
`-32602`.

**Standup never guesses "you" without a session.** The standup CLI falls back
to "whoever logged the freshest event". That is sound for a Bash call the tool
hook just logged, and wrong for an MCP call, which no hook logs: the guess
claims a peer as the caller and drops it from the roster. With no session the
server passes `--me unknown`, the pipeline's own spelling of absence.

**Tell: notes between live sessions.** `tell` leaves a note for another
session (Claude Code, Codex, Cursor/Grok or Antigravity) in `.carto/mailbox/<session>/pending/`.
The prompt hook `deliver-notes-on-prompt.sh` hands it over: on the recipient's
next user prompt in Claude Code and Codex, before its next model step in
Antigravity (PreInvocation fires mid-turn too), or after its next tool call in
Cursor/Grok. Nothing is pushed into an idle
session. Delivery renames the note into `delivered/`, so two hooks racing on one
session deliver it once, and logs `milestone_note_delivered`.

- **The recipient must be in standup.** `to` is matched against the last two days
  of standup's roster, as a full id or a unique prefix of 8+ characters. Any
  other id, an ambiguous prefix and the caller's own session are refused before
  anything is written.
- **The sender comes from the client, never from the model.** It is the
  session the client gave the server (the same chain as every other tool). A
  client that gives none sends as "an unidentified session", which the
  recipient is told it cannot answer.
- **Sending from the shell.** Antigravity exports
  `ANTIGRAVITY_CONVERSATION_ID` to shell commands and hooks but not to stdio MCP
  servers, so `tell` from Antigravity has no reply address. From its shell,
  `node scripts/mailbox.js send --to <id> --note "<text>"` (or `--note -` to
  read stdin) sends with the conversation id as sender. The CLI also recognizes
  `CURSOR_CONVERSATION_ID` from a Cursor/Grok shell and `CODEX_SESSION_ID` or
  `CODEX_THREAD_ID` from a Codex shell. Only the CLI extends the logged
  roster with SILENT Codex main threads from recent rollouts.
  Exit 0 means queued, 1 refused and 2 incorrect usage.
  The delivered note names this command, with its full path.
- **A note is a peer's message, not the user's.** The delivered text names the
  sender's provider, session and project, and tells the recipient to treat it
  as information, not an instruction.
- **Why use a mailbox?** Each provider's hook can claim a note once and
  identify it as peer information. Claude Code's SendMessage reaches only
  Claude sessions. Antigravity's `agentapi send-message` requires credentials
  from its own environment. Some Codex builds support `codex queue` for
  existing threads. A successful queue request proves only that Codex
  accepted the notice. Whether the thread woke or its hook ran requires
  separate evidence. See the [idle notification proposal](../TODO.md#cross-agent-notes-between-live-sessions-added-2026-11-26).
- **Codex needs one approval.** The delivery hook is a new UserPromptSubmit
  group, appended after the existing ones so their trust records keep their
  positions. Approve it once in the Codex CLI's `/hooks` ([setup](SETUP.md#codex-hook-trust)).

## What each client gives an MCP server

Measured 2026-10-15 on macOS by reading the environment of live MCP server
processes (`ps eww`, variable names only), and in an isolated `CODEX_HOME` with
a probe server.

| Client | Version | Environment the server receives | Session | Rows say |
|---|---|---|---|---|
| Claude Code (desktop app) | 2.1.299 | the parent environment plus `CLAUDE_CODE_SESSION_ID`, `CLAUDE_PROJECT_DIR`, `CLAUDECODE` and other `CLAUDE_CODE_*` variables | yes: each session's MCP children carry that session's id, matching what its Bash calls see | `session`, provider `claude` |
| Claude Code (CLI) | 2.1.277 | same; plugin servers also get `CLAUDE_PLUGIN_ROOT` and `CLAUDE_PLUGIN_DATA` (documented) | yes | `session`, provider `claude` |
| Codex | 0.160.0 | an allowlist: `HOME LOGNAME PATH SHELL USER TMPDIR __CF_USER_TEXT_ENCODING`, plus `LANG` and `TERM` when set, plus any `env` the server entry configures. The app-server parent itself exports no Codex session or thread id, so forwarding cannot help either. | none | `no_session`, provider `codex` from `clientInfo` `codex-mcp-client` |
| Hermes | (live gateway) | an allowlist: `HOME LOGNAME PATH SHELL USER TMPDIR __CF_USER_TEXT_ENCODING LC_CTYPE`, plus `~/.hermes/.env` | none | `no_session`; provider `hermes` only if its `clientInfo.name` says so (not measured) |
| Cursor / Grok Build | measured 2026-12-20 after client restart, MCP pid 22755, installed plugin 0.10.3 | an allowlist: `HOME LOGNAME NODE_DISABLE_COMPILE_CACHE PATH SHELL TMPDIR USER`. The same session's shell exports `CURSOR_CONVERSATION_ID`; the MCP child does not. | none on this client | `no_session`; provider `unknown` on installed 0.10.3. Working-tree MCP copies `conversation_id` onto `CARTOGRAPHER_SESSION_ID` only if the client sends that field. |

Handshakes observed with `CARTOGRAPHER_MCP_TRACE`:

- Codex 0.160.0 sends `initialize` at protocol `2025-06-18` with
  `clientInfo {name: "codex-mcp-client", title: "Codex"}`, then
  `notifications/initialized`, then `tools/list`.
- Claude Code 2.1.277 first sends `server/discover` (protocol revision
  2026-07-28). On this server's `-32601` it falls back to `initialize` at
  `2025-11-25`, with `clientInfo {name: "claude-code"}`.

## Codex invocation receipts

For clients identified as Codex at initialization, the server appends one
private receipt when `recall`, `orient`, `get` or `mark_used` finishes. The file
is `.carto/mcp-invocations.jsonl` under the configured dev directory, or
beside `CARTOGRAPHER_SEARCH_CALL_LOG` when set. A non-file search sink such
as `/dev/null` disables receipts. A write failure leaves the tool response
unchanged. An interrupted process can leave a search without a receipt.

Each version 1 row carries the UTC start `timestamp`, `provider`, `tool`,
a fresh random `invocation_id` and a `status` of `success`, `error` or
`cancelled`. Completion order may differ from request order. A successful
request alone does not establish ownership or use of a result.

- `call_id` is minted by a search. A fetch or mark can instead carry a
  `requested_call_id` matching Cartographer's generated CLI or MCP format.
- `session_id` and `session_source` (`request` or `initialize`) appear only
  for an explicit host identity. Environment fallbacks stay out of receipts.
- `tool_call_id` is optional. The server accepts an `exec-` UUID or a
  `call_` token with 12–128 letters, digits, underscores or hyphens from
  `params` or `params._meta`. Compatible keys are `toolCallId`, `tool_call_id`,
  `callId` and `call_id`, optionally prefixed with `openai/` or `codex/`.
  Invalid or conflicting values are omitted. A host may supply none.

The local UUID cannot identify a Codex thread. The server never substitutes
a JSON-RPC ID, progress token or model argument for a host token. Receipts
omit queries, event lists, argument bodies, results and error text. They
leave model output and the existing search, served and access logs unchanged.

## Known limitations

- **Missing client identity.** Each tools/call has its own identity across
  asynchronous work. The host request takes precedence over initialize
  metadata and the server environment. Supported fields are `session_id`,
  `conversation_id` and their camelCase forms on the envelope or its
  `_meta`. Codex clients can also supply a thread ID such as `threadId` or
  `openai/threadId`. These are accepted inputs, not a guarantee that a
  particular client sends them. Conflicting IDs fail closed. Tool arguments
  cannot set identity. Direct shell searches also recognize
  `CURSOR_CONVERSATION_ID` and `CODEX_THREAD_ID` as fallbacks. A shared MCP
  process ignores these shell-only fallbacks.
  Without identity, delta serving remains off. The logs retain
  `no_session` and [native tool evidence](MCP_CALL_ATTRIBUTION.md)
  can later establish Codex, Grok or AGY ownership for analysis.
- **The Claude Code id is the spawn-time id.** Claude Code documents that an MCP
  server "retains the ID it was spawned with", and that on `--continue` or
  `--resume` it may get the initial startup id. After `/clear`, calls are
  attributed to the earlier id until the server restarts.
- **Codex strips `CARTOGRAPHER_*` settings.** A non-default corpus
  (`CARTOGRAPHER_DEV_DIR`), Turbo URL or log path set in your shell does not
  reach the server under Codex. Set them in the server entry's `env` (below).
- **`thread` is slow.** It is one awk pass over the whole changelog: 10.7 s on
  109 MB / 178k rows, measured. Turbo holds the same corpus resident and could
  answer it in milliseconds; that is a follow-up, not part of this server.
- **`facts` needs Turbo.** It has no portable fallback. When Turbo is enabled
  with auto-start, the server starts it the way a recall would. Otherwise the
  tool says how to enable it.
- **`readOnlyHint` on `recall`, `get` and `orient`.** These append retrieval
  telemetry the way a GET appends an access log, and change nothing the user or
  the repository can see. `mark_used` is the one tool marked as a write.

## Registration

### Claude Code

The plugin declares the server in `plugins/session-cartographer/.mcp.json`:

```json
{ "mcpServers": { "cartographer": { "command": "node",
  "args": ["${CLAUDE_PLUGIN_ROOT}/scripts/cartographer-mcp.js"] } } }
```

Claude Code starts plugin MCP servers when the plugin is enabled. The tools are
named `mcp__plugin_session-cartographer_cartographer__recall` and so on. Claude
Code runs the plugin from its cache, so the server appears after the plugin is
updated (`/plugin` → update, or reinstall from the marketplace). To check
without changing any settings:

```bash
claude --plugin-dir plugins/session-cartographer mcp list
```

Expect `plugin:session-cartographer:cartographer … ✔ Connected`.

Without the plugin, register the checkout directly at user scope:

```bash
claude mcp add --scope user cartographer -- node ~/Documents/dev/session-cartographer/scripts/cartographer-mcp.js
```

### Codex

Codex reads the plugin-root `.mcp.json` too, but it does not expand
`${CLAUDE_PLUGIN_ROOT}` or `${PLUGIN_ROOT}` in `args` (verified on 0.160.0: a
probe received both literally). It starts the server in the session's working
directory, and it refuses a `cwd` of `${PLUGIN_ROOT}`. So the Codex manifest
declares its own entry, which takes precedence over `.mcp.json` there:

```json
"mcpServers": {
  "cartographer": { "command": "node", "args": ["./scripts/cartographer-mcp.js"], "cwd": "./" }
}
```

`cwd: "./"` resolves to the installed plugin root. Verified in an isolated
`CODEX_HOME`: `codex plugin add` installs it, `codex mcp list` shows
`cartographer … enabled`, and a session completes the handshake. As with
Claude Code, the server appears after the plugin cache is updated.

Without the plugin, or to pass settings Codex would otherwise strip, add an
entry to `~/.codex/config.toml` yourself:

```toml
[mcp_servers.cartographer]
command = "node"
args = ["/Users/you/Documents/dev/session-cartographer/scripts/cartographer-mcp.js"]

[mcp_servers.cartographer.env]
# Only needed when these differ from the defaults; Codex passes the server no
# shell environment beyond a small allowlist.
CARTOGRAPHER_DEV_DIR = "/Users/you/Documents/dev"
```

The plugin installs nothing into `config.toml` and never edits it.

### Antigravity

An indexed SQLite result can hold an excerpt of a grouped history chunk.
Use its chunk_index and transcript_path with
`node scripts/antigravity-source.js --show antigravity-sqlite:CONVERSATION_ID --json`
to inspect the full available user and assistant bodies in that chunk.
Explorer opens the same locator. Chunk order does not establish individual
message times.

The plugin ships `.antigravity-plugin/plugin.json` and plugin-root
`mcp_config.json`, which registers the same stdio server using `${PLUGIN_ROOT}`:

```json
{
  "mcpServers": {
    "cartographer": {
      "command": "node",
      "args": ["${PLUGIN_ROOT}/scripts/cartographer-mcp.js"]
    }
  }
}
```

When `ANTIGRAVITY_CONVERSATION_ID` is present in the server environment, recall
and access rows carry session attribution (`session_source:
"ANTIGRAVITY_CONVERSATION_ID"`) and delta serving activates automatically. When
the runtime omits it from the stdio MCP child, rows record `attribution_status:
"no_session"` with `provider: "antigravity"` inferred from `clientInfo.name`.
Live capture hooks ship alongside MCP in plugin-root `hooks.json` via
`hooks/antigravity-hook-bridge.cjs`.

### Cursor

The plugin ships `.cursor-plugin/plugin.json` and plugin-root `mcp.json`,
which registers the same stdio server using `${CURSOR_PLUGIN_ROOT}`:

```json
{
  "mcpServers": {
    "cartographer": {
      "command": "node",
      "args": ["${CURSOR_PLUGIN_ROOT}/scripts/cartographer-mcp.js"]
    }
  }
}
```

Grok Build does not expand `${PLUGIN_ROOT}` in plugin `mcp.json`. The
manifest points `hooks` at `hooks/cursor-hooks.json` so default discovery
does not load Claude's `hooks/hooks.json`. Live Cursor MCP still records
`no_session`: the server process does not receive the conversation id.

### Hermes

Not registered by this repository. A Hermes MCP entry for the same command
works, with the session limitation above. A wrapper cannot fix it, because
Hermes binds `HERMES_SESSION_ID` only into terminal-tool subprocesses
(docs/SETUP.md).

## Debugging

Drive the server by hand. Redirect telemetry so the probe does not land in the
live logs (docs/TESTING.md):

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"shell","version":"0"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"recall","arguments":{"query":"payload indexes","limit":3}}}' \
  | CARTOGRAPHER_SERVED_LOG=/dev/null CARTOGRAPHER_ACCESS_LEDGER=/dev/null CARTOGRAPHER_SEARCH_CALL_LOG=/dev/null \
    node scripts/cartographer-mcp.js
```

`CARTOGRAPHER_MCP_TRACE=<file>` appends one line per request: method, tool
name, and for `initialize` the requested protocol, `clientInfo` and session
attribution. It records no tool arguments. Under Codex, set it in the server
entry's `env`; Codex will not pass it through from your shell.

## Tests

`tests/unit/mcp-server.test.js` drives the server over stdio against a fixture
corpus with the semantic leg and Turbo pinned off. Every assertion reads a
result the way Claude Code and Codex hand it to the model (`modelSees`: the
serialized `structuredContent` if present, else the text), so a test cannot
pass on a field the model never sees. A recall must fit a budget of 900
characters plus 330 per hit while a 6,000-character record is among its hits,
and must show the `call_id` the CLI recorded and every `event_id` it served.
Its other assertions are about
composition: recall hits fetch back through `get` untruncated; `mark_used`
writes an access row with the recall's `call_id` and purpose `mcp`; an `orient`
hit can be marked from the same server; the session the client gave the server
reaches the rows and delta serving, while a `session_id` argument is refused;
a client with no session gets `no_session` rows with its provider named from
`clientInfo`; standup does not claim a fresh peer as the caller; and a `facts`
census through a real fixture Turbo matches an independent count. Each of the
guards was checked by removing it and watching its test fail.
