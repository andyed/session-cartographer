# Changelog

## Unreleased

- **Catch-up sends only new and changed turns.** A session that gained one turn used to have all of its turns embedded and stored again. Each session now keeps a record of the turns already indexed. The first run after updating still sends each recently active session once in full, to build that record.
- **Compaction indexes the session that compacted.** It used to start a sweep of every session changed in the last seven days. The sweep still runs when a session starts.
- **Agents hand over Explorer links.** `recall` and `orient` return a link to their ranked results, and `get` links each record. The new MCP tool `show` returns one checked link for a session, conversation, web research, diff, file, commit, day, search, recall or train, and refuses a target the Explorer does not have. `show(what="web")` lists a session's web searches and page reads, subagents included. `standup` links both sides of files two sessions edited. Nothing is added when the Explorer is not running.
- **Shared links use `http://localhost:2527`.** The Claude desktop app makes a link of `localhost`, not of a `127.0.0.1` address. The Explorer still binds `127.0.0.1` only.
- **Long commit summaries stay in Memory's task list.** An unbroken list of file paths no longer runs across the inspector.

- **`--since` and `--before` honour time zones on the portable CLI.** A record stamped `-07:00` was placed seven hours early, and a bound such as `2026-04-01T12:00:00Z` was read as local time. `2026-04-01T12:00` took its time from the clock. All three now give the instant Turbo gives, and an unreadable bound is refused.
- **Fewer minute-long recalls when the machine is busy.** A recall that Turbo is slow to answer now waits up to 16 s for it instead of 4 s before running the portable search, which took 76-116 s in the cases recorded. A Turbo start still loading at 20 s is left to finish for the next recall instead of being killed. `turbo.slow_answer_ms` sets the extra wait; 0 turns it off.

## 0.11.3 (2026-12-22)

- **`installs.js` finds Cursor's copy.** Cursor keeps the plugin at `~/.cursor/plugins/local/session-cartographer`, which status never read, so a 0.11.0 Cursor copy sat beside 0.11.2 everywhere else unreported. Status now lists it, `update` replaces it with a backup as it does Antigravity's, and sessions the Cursor hook bridge starts record their copy as Cursor's.
- **A source checkout no agent runs no longer counts as out of step.** A git checkout of this repository running ahead of the release made every session-start notice say the copies differed. It is now listed but not counted. The copy `installs.js` runs from still counts, so `update` keeps refusing to put an older checkout over newer copies.
- **Grok Build transcripts.** Cursor/Grok JSONL under `~/.grok/agent-host-daemon/projects/*/agent-transcripts` resolves, indexes, and opens as provider `cursor`. A Cursor-dir override stays exclusive so fixtures cannot see the live Grok store.
- **Cursor notes.** `tell` to a Cursor session is shown after the next tool call through `postToolUse` `additional_context`. `beforeSubmitPrompt` does not claim notes: that event cannot show model context.
- **Roadmap plan hits print the item to read, not the plan file.** A `plan-…` recall hit named `roadmap.toml` as its transcript, so agents read whole plans past 1 MB. CLI, Turbo and MCP `recall` and `get` now print one `roadmaip … item <plan>/<item>` command with the line range. No reindex is needed.
- **The train view opens on a verdict.** `/trains` leads with one sentence coloured by level: red when nothing is getting through, amber when it moves but needs a person, green otherwise. Below it are four numbers, one line from queue to staging to production, and held branches grouped by cause. The verdict also shows as a dot beside the Explorer's title on every page when a repository has a train.
- **Docs trim.** Superseded session notes and duplicate specs moved to `docs/archive/`. Living guides under `docs/` now carry routing metadata. Event-log inspection examples moved into `docs/LOG_SCHEMAS.md`.
- **Docs trim, continued.** `TODO.md` drops the archival-recall preamble and collapses settled sections. Releases through 0.8.4 moved to `CHANGELOG.archive.md`. `docs/ARCHIVAL_RECALL.md` is the current spec; the 2026-09-24 diary is in `docs/archive/`.

## 0.11.2 (2026-12-20)

- **`installs.js` sees a copy with a stale Explorer or an older version.** A copy's build hashed only its top-level scripts, so a copy with 0.11.1 scripts but a 0.11.0 label and an older train view read as "the same build", and `installs.js update` skipped it. The build now also counts `explorer/server`, `explorer/src` and `explorer/shared` (code files only) and the package version. Notes a memory tool drops into a copy (`CLAUDE.md`) and installed `node_modules` do not split it.

## 0.11.1 (2026-12-20)

- **Roadmap item values and `#Lstart-Lend` locales.** `scripts/roadmap-source.js` indexes `[item.<id>]` records across `roadmap.toml` and sibling `roadmap.archive.toml` files into `session-milestones.jsonl` (`milestone_roadmap_item`, provider `roadmaip`) and Qdrant with 1-based `file://…#Lstart-Lend` line-range deeplinks, skipping linked Git worktrees.
- **Locale deep links in MCP `recall`, `get`, and commit capture.** `index-event.sh` and `rrfFuseMany` (`explorer/server/search.js`) preserve `deeplink` across Qdrant semantic and hybrid RRF fusion; `cartographer-mcp.js` prints `locale: file://…#Lstart-Lend` on `recall` and `get`; `hooks/log-tool-use.sh` attaches `roadmap_items` and `#Lstart-Lend` deeplinks on `git_commit` `Roadmap-Item:` trailers and refreshes `roadmap-source.js` in the background when `roadmap*.toml` files are edited.
- **Release-train stall diagnostics and roadmap links (`/trains`).** `unitSummary` reports BIGFU unit timeouts (`exit 124`), SSH disconnects (`exit 255`), and incomplete `failed-<sha8>/unit.log` files as failed with their reason instead of leaving them `running`; `checkAlive` is checked only while a branch is in `queue` (preventing false `check stopped` badges on riding branches); `liveGate` and `ScenarioStrip` surface local Mac-fallback scenarios (`BIGFU did not run it`); crashed `train.log` runs without a `history.jsonl` row appear in Recent Trains as `stopped` with their cause; and `Roadmap-Item` chips resolve `#Lstart-Lend` locales across `roadmap.toml` and `roadmap.archive.toml` and link directly into project-scoped Explorer search.

## 0.11.0 (2026-12-20)

- **Release trains in the Explorer.** `/trains?repo=<name>` shows what staging serves, the train gating now (riders, elapsed time against past trains, live gate progress), the queue with pre-boarding checks, held branches with reasons, and recent trains with their evidence. Each branch links its session and its `Roadmap-Item` trailers. `/api/trains` serves the same state as `carto.release-train/1` and reads the train script's files without writing them. It is a deep link an agent hands to a person, not a nav tab. Source layout and contract: `docs/RELEASE_TRAINS.md`.
- **Cursor transcripts.** Agent JSONL under `~/.cursor/projects/*/agent-transcripts` indexes as provider `cursor` with `turn-cursor-…` ids. Hook detection matches that path before the Codex `model` fallback. Explorer opens the same files. SQLite bubbles supply model, timestamps, and composers that have no JSONL file.
- **Cursor live hooks.** `hooks/cursor-hooks.json` and `hooks/cursor-hook-bridge.cjs` translate Cursor payloads (`conversation_id`, `Shell`, `afterFileEdit`) into the existing capture hooks. Stop writes a Cursor turn milestone. A Cursor MCP client that sends `conversation_id` on initialize joins `mark_used` through `CARTOGRAPHER_SESSION_ID`.
- **Cursor wrapup identity.** `session-digest.js`, `session-prompts.js`, `/wrapup`, and `record-investigation.sh` read the shell's `CURSOR_CONVERSATION_ID`. Cursor JSONL prompts come from `<user_query>`. Live Cursor MCP still records `no_session`: the server process does not receive the conversation id.
- **Cursor plugin bundle.** The plugin ships `.cursor-plugin/plugin.json`, plugin-root `mcp.json` using `${CURSOR_PLUGIN_ROOT}`, and hooks pointed at `hooks/cursor-hooks.json`. Copy it to `~/.cursor/plugins/local/session-cartographer`. Live Cursor MCP still records `no_session`.
- **Turbo start.** Recalls that arrive while the service is loading wait for it instead of dropping to the portable CLI, concurrent callers start one server between them, and an agent on an older plugin no longer restarts a newer running service. `server.log` records each replacement.
- **Copies out of step.** Each agent's copy of the plugin records itself at session start. When copies differ by release or build, new sessions are told in one line and `cartographer-turbo.js status` lists them. `node scripts/installs.js status` shows every copy; `installs.js update` brings the others up to the one it runs from.
- **Notes reach SILENT Codex sessions.** `tell` and `send` accept any session id `/standup` prints, including Codex sessions it lists as SILENT, and the note is shown on that session's next prompt.
- **Codex hook trust after a reinstall.** Codex's hook approval covers more than the hooks file, so a reinstall can silently turn every Cartographer hook off. `installs.js update` now asks Codex which hooks still need approving under `/hooks`, says open threads need a full app restart, and exits 1 until they are approved.
- **Wrapup accounts for your feedback.** `scripts/session-prompts.js` lists the messages you typed in a session, mid-turn messages included, for Claude and Codex. `/wrapup` names where each piece of feedback landed and records the ones that landed nowhere.
- **Contributor on-ramp.** `npm run setup && npm test` runs the public unit suite from a fresh clone. `CONTRIBUTING.md` covers setup, checks, layout and invariants.
- **Recall-miss bake-off.** `scripts/bakeoff-recall-misses.js` replays real recall misses through BM25, vectors and fusion, and scores a tuning arm beside a rerun baseline. The semantic ladder's fusion weight stays at its default of 1.
- **Faster Memory Desk and Turbo.** The desk reuses its polled snapshot and indexes the corpus by time; Turbo counts corpus rows without splitting the file.

## 0.10.3 (2026-12-09)

- **Internals: who started recall.** A new section splits every recall call, per agent (Claude, Codex, Antigravity), into *you asked* (`/remember`, `$remember` or a recall cue), *agent chose*, and a dotted line for hook calls and calls with no prompt evidence. Prompts come from Claude transcripts, Codex rollouts and Antigravity brain transcripts. Served from `GET /api/internals/origins`.
- **Internals: choose which callers count.** The daily trace and cohort default to all recall (`/remember` plus MCP `recall`), with MCP-only and `/remember`-only views.
- **Antigravity MCP attribution.** Antigravity MCP calls logged without a session take the session of the brain transcript that minted their call id, as Codex calls do from rollouts. The Memory Desk, recall join and abandonment report read it at query time; telemetry logs are unchanged.
- **Search denoise** (on by default, `CARTOGRAPHER_DENOISE=0` to turn off). Both engines drop Cartographer's own recall commands, echoed search output and empty plan-step ticks before truncation, and cap the weight of unattended Hermes digests unless the query names Hermes or FrakBot.
- **Leave a producer out of recall.** `CARTOGRAPHER_EXCLUDE_PROVIDERS`, or `recall.exclude_providers` in the user config, drops that producer's records in both engines before truncation without changing IDF. Off by default.
- **MCP `recall` expanded detail.** `detail: "expanded"` (or `CARTOGRAPHER_MCP_RECALL_DETAIL`) quotes query-focused excerpts for the top two hits, at most 6,000 characters. Compact stays the default.
- **Prompt hook.** Under the existing opt-in, code requests also receive up to 6,000 characters of the worktree's own `AGENTS.md`/`CLAUDE.md` chain; recall cues include references to existing artifacts and prior work.
- **Wrapups are debriefs.** `/wrapup` records Did, Decided, Next, Gotchas and Open questions with the time window it covers; wrapup coverage reopens a session when work continues past that window. The debrief renderer runs on Windows.
- **Abandonment report.** Credits served commit hashes and file paths acted on, same-turn recall chains and orientation digests, and attributes sessionless Codex and Antigravity calls.
- **Explorer fixes.** The image wall shows images Codex viewed and resolves macOS `/tmp` paths; the thumbnail cache folder is re-made when macOS purges it under a running Explorer; the Flow map keeps the session's context fill in the center node.

## 0.10.2 (2026-11-29)

- Resolve `CODEX_THREAD_ID` in `scripts/mailbox.js` (`SENDER_CHAIN` / `PROVIDER_BY_SOURCE`) and update `/standup` guidance so Codex shell sends carry a reply address.
- Collapse linked Git worktrees under arbitrary managed directories (e.g. `worktrees/<name>/`) onto their main checkout in `scripts/contention.js` so file collisions are reported as one `worktree_split` entry.

## 0.10.1 (2026-11-27)

- Send short notes between Claude Code, Codex, and Google Antigravity sessions sharing a local history. Find a peer with `standup`, send with `tell`, and see when a note is queued and delivered.
- Antigravity can reply from its shell using the conversation ID supplied by the host. Codex users can enable delivery by approving the new prompt hook.

## 0.10.0 (2026-11-25)

### feat(antigravity): full Antigravity capture hooks, transcript indexing, and Explorer / Flow map support

- **Live capture hook bridge (Milestone 2):** Ship plugin-root `hooks.json` and
  `hooks/antigravity-hook-bridge.cjs` translating Antigravity's camelCase
  lifecycle payloads and tool schemas (`run_command`, `edit_file`, `write_file`,
  `replace_file_content`, `search_web`, `read_url_content`) into Cartographer's
  existing hooks and strict Antigravity stdout JSON (`{"decision":"allow"}`,
  `{}`, `injectSteps`). Deduplicates `PreInvocation` mid-turn model steps,
  logs `Antigravity turn completed` on `Stop` (skipping `USER_CANCELED` and
  `continuationActive`), detects `*/.gemini/antigravity*/brain/*` paths in
  `common.sh`, and scopes `start-transcript-catch-up.sh` by provider.
- **Transcript turn adapter, resolver, backfill & standup folding (Milestone 3A):**
  Add zero-dep `scripts/antigravity-transcript-to-turns.awk` (`turn-antigravity-<sid>-<idx>`)
  and read-only `scripts/antigravity-source.js` (`conversation_summaries.db`
  workspace→project resolution, `--show <id>`, and optional `--backfill` for
  pre-JSONL conversations). Wire `CARTOGRAPHER_ANTIGRAVITY_TRANSCRIPTS_DIR`
  across `resolve-transcript.sh`, `retro-index.sh --provider antigravity`,
  `catch-up-transcripts.sh`, `cartographer-search.sh --transcript`, and
  `standup-silence.js` (`parent_conversation_id` subagent folding).
- **Explorer transcript viewer, Memory Desk & Flow map (Milestone 3B):** Add
  Antigravity brain roots to `transcriptRoots()` and `antigravitySessionIndex()`,
  parse `USER_INPUT` / `PLANNER_RESPONSE` / `tool_calls` / `GENERIC` results
  (with `<USER_REQUEST>` envelope stripping, uncached+cached token totals, and
  file reference extraction) in `transcript-evidence.js` and
  `memory-transcript.js`, wire per-provider derivation in `app.js`, and add full
  Antigravity session replay to `/flow` (`explorer/server/flowmap.js`).

- **Fix `get()` / `--get` after in-place plugin upgrades or deleted worktrees:**
  When a long-lived MCP server's working directory was replaced or deleted,
  `ripgrep` failed with exit 2 (`os error 2: failed to get current working
  directory`) under `2>/dev/null`, causing `--get` to report every served
  `evt-*` ID as missing. `cartographer-search.sh --get` now anchors to a live
  directory, passes `--no-config --no-ignore` on explicit log paths, and falls
  back to `grep` on any `rg` error (exit > 1); `cartographer-mcp.js` also
  re-resolves a valid `cwd` on every child spawn.

## 0.9.1 (2026-11-25)

### feat(antigravity): read-only Antigravity plugin, MCP config, and identity (Milestone 1)

- Ship `.antigravity-plugin/plugin.json` and plugin-root `mcp_config.json` in the
  unified plugin and release archive so Antigravity can query, orient on, inspect,
  and run peer standups against the shared Claude Code, Codex, and Hermes corpus
  with no live capture hooks yet.
- Extend the session-identity chain with `ANTIGRAVITY_CONVERSATION_ID` across
  `common.sh`, `cartographer-search.sh`, `cartographer-mcp.js`, `session-digest.js`,
  `cartographer-standup.js`, `record-investigation.sh`, and `log-knowledge-gap.sh`,
  inferring `provider: "antigravity"` from env or MCP `clientInfo.name`.
- Add `antigravity` to Explorer's `AgentBadge` (`#9ecbff`, ≥ 10.33:1 contrast on
  all four dark surfaces), `memory-recall.js`, and `image-wall.js`, and scrub
  `ANTIGRAVITY_CONVERSATION_ID`/`ANTIGRAVITY_AGENT` across unit, browser, and
  packaging test harnesses.
- Track follow-on Milestone 2 (live hook capture bridge) and Milestone 3
  (transcript indexing + Explorer viewer + optional SQLite backfill) in `TODO.md`.

## 0.9.0 (2026-11-24)

### fix(index): halve an over-budget embedding input until it fits

`index-event.sh` cuts the embedding input to 1,200 characters and, when the
embedder refused it, retried once at 600. Code-dense text overruns
mxbai-embed-large's 512-token budget well under that: a turn of pytest dots and
paths measured 705 tokens at 1,200 characters and 516 at 600. Three transcript
turns failed on every catch-up run from Oct 25 to Oct 31, and their sessions
never checkpointed. The input now halves until the embedder accepts it, down to
256 characters, on an HTTP error or a timeout; a refused connection still fails
at once. The Qdrant payload keeps the whole summary either way.

### feat(memory): Hermes in the provider filter, newest outcome first, wrapup handoffs, connection recovery

- The Memory Desk's provider filter lists every agent the window recorded,
  Hermes included, instead of a fixed Claude/Codex pair.
- A task card leads with its newest outcome. Sessions record outcomes oldest
  first, so the card showed the first commit rather than the closing wrapup.
- A wrapup outcome carries its key insight, decisions and unresolved items
  (20 items, 600 characters each), and its full description when the
  500-character note cut it. The session view shows them under the outcome,
  unresolved first, open on the newest.
- A stopped server or a deadline reads as "Cannot reach Cartographer" or "took
  too long" instead of the browser's "Failed to fetch". The status poll is
  bounded at 20 s (an unanswered one stopped polling for good), and after a
  connection failure the desk retries as soon as the window regains focus or
  the network returns. The last snapshot stays on screen meanwhile.

### feat(memory): read a long file a page at a time, search it, open it in an editor

The Memory Desk's file review stopped at the first 2,000 lines (256 KiB) of a
file and offered a download for the rest. A file past that preview is now read
a page at a time (500 lines or 64 KiB, whichever comes first), with Previous and
Next, a line jump, and a literal case-insensitive find that lists up to 200
matches by line. Paging and search cover files up to 32 MiB. The read, decode
and scan run on a worker thread (`explorer/server/memory-file-worker.js`), so a
large file or a stalled open does not hold the Explorer's other routes; a
request that gets no answer in 10 s fails with 503 and the next one starts a
fresh worker. Every page and search names the file version the review read,
and a file edited since answers 409 with a **Reload file** action, so line
numbers from two versions never mix.

**Open in editor** launches the file through `CARTOGRAPHER_EDITOR`, or macOS
`open -t` when it is unset. It is a POST that needs an
`x-cartographer-action: open-file` header and the reviewed version; the UI
host forwards it to the API, which checks both again.

### feat(explorer, plugin): the flow map

A session's calls drawn in order: which station each went to (You, Model,
Memory, Files, Shell, Network, Browser, Agents, Skills, Hooks, and Your screen
for calls into what the person has open), the route between them with a
direction on every leg, and how full the context window is. The Explorer's
`/flow` page replays any recorded Claude Code or Codex session from its
transcript. In Claude Code the plugin opens the same drawing in a pane beside
the chat, live (`/carto-flow`); its `flowMap` option switches the pane off.
It was called the work map while unreleased, and links to `/map` still open
the page. The center node shows the session’s context fill at the selected replay moment,
including below 70% and on phone-width maps. You's two lanes carry their counts as bare figures beside the
arrows; the list under the map says "from you" and "to you".

The pane's ribbon filters the feed by station, and while the Explorer answers
on its port the pane links into it: a station's name in the feed, a row that
changed a file, and one link to the session's map. With no Explorer running
the pane offers no link to it. A terminal session gets no pane with the
current terminal `claude`, and a light theme still gets the earlier drawing.
What exists and what is known not to work is in
[docs/FLOW_MAP.md](docs/FLOW_MAP.md).

The pane is forked from [lot-map](https://github.com/alexeyw/lot-map) 0.6.0 by
Aleksei Volodin (MIT), which is no longer needed beside it.

Older releases, through 0.8.4, are in [CHANGELOG.archive.md](CHANGELOG.archive.md).
