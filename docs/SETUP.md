---
summary: "Install, Qdrant, embeddings, backfill and troubleshooting."
read_when:
  - "Installing Cartographer or setting up semantic search services"
---
# Setup Guide

Session Cartographer works with Claude Code, Codex, Antigravity, or Cursor.
Search itself has two service levels:

Plugin hooks require Node.js 22 or newer on PATH, Bash (Git for Windows on
Windows), and jq. Hook commands invoke `node hooks/run-hook.cjs`; never register
a `.sh` file as a Windows executable.

1. **Keyword search only** — zero dependencies beyond bash + jq (`winget install jqlang.jq`,
   `brew install jq`, or `apt install jq`; Git Bash supplies bash on Windows)
2. **Semantic search** — requires Qdrant binary + llama.cpp embedding server

## Minimal Setup (keyword search)

```bash
# From an extracted GitHub release bundle (choose your agent)
codex plugin marketplace add "$PWD"
codex plugin add session-cartographer@session-cartographer

claude plugin marketplace add "$PWD"
claude plugin install session-cartographer@session-cartographer

# That's it. Hooks auto-register, /remember works with grep.
```

Cursor Agents Window plugin install is documented separately from the Claude
plugin install: see [RELEASE_INSTALL.md](RELEASE_INSTALL.md#cursor).


If you are installing this on a machine other than the maintainer's, read
[ADOPTING.md](ADOPTING.md) once before going further. It covers the config that
ships pre-set for someone else (project registry, corpus root), the backfill
script that ingests other authors' commits, and what the event logs contain.

## Counting facts — no Qdrant, no embedder

Before installing anything in the next section, you can already ask what is true
of your corpus. `POST /api/facts` answers counting questions — `census`,
`tempo`, `delta` — and **needs neither Qdrant nor the embedding server**. The
verbs are linear folds over the JSONL logs, not vector lookups
(`explorer/server/facts.js`), so the only prerequisite is a running API process.

This is the cheapest useful thing in the system and the fastest way to confirm
your install is capturing events.

```bash
# Start the standalone API (:2526), if Turbo is not already serving that port.
# The web UI itself starts separately with: cd explorer && npm run dev
(cd explorer && npm install && npm run server)

# Is anything there at all?
curl -s http://127.0.0.1:2526/api/facts/health

# What happened in the last 24 hours, counted — not ranked, not sampled.
node scripts/cartographer-facts.js --verb census --since 24h

# Daily event volume per project over three weeks.
node scripts/cartographer-facts.js --verb tempo --since 21d
```

Every count comes with a bounded sample of the `event_id`s behind it, so you can
verify it instead of trusting it:

```bash
bash scripts/cartographer-search.sh --get <event-id>,<event-id>
```

Three things worth knowing before you build on it:

- `cartographer-facts.js` **writes nothing** — no telemetry, no served rows.
  `cartographer-search.sh` remains the single writer of retrieval telemetry.
- A first `delta` call with no cursor is a **baseline**: it records a position,
  returns zero events, and claims nothing is new.
- `delta` cursors are byte offsets plus boundary hashes against *your* log
  files. They do not transfer between machines; a foreign cursor is reported as
  `stale`, not diffed. See [ADOPTING.md](ADOPTING.md#delta-cursors-are-machine-local--by-design).

Full contract, bounds, and error table: [FACTS.md](FACTS.md).

## Full Setup (semantic search)

### Quick start

Once dependencies are installed, start both services with:

```bash
bash scripts/start-services.sh
```

Stop with `bash scripts/start-services.sh --stop`.

The launcher starts Qdrant on `127.0.0.1` with CORS off and an API key. On
first start it generates the key, stores it in
`$CARTOGRAPHER_QDRANT_STORAGE/api-key` (default
`~/Documents/dev/qdrant-storage/api-key`, mode 600) and writes it into the
generated `config.yaml` (also mode 600) as `service.api_key`; later starts
reuse it. Every client reads that file and sends the key as the `api-key`
header, so nothing needs exporting. The key closes a hole CORS leaves open:
with CORS off and no key, a web page could still delete points with a
`text/plain` POST, which needs no preflight
([ADOPTING.md](ADOPTING.md#what-leaves-your-machine) has the measurement).

To use a key of your own, set `CARTOGRAPHER_QDRANT_API_KEY` before a start;
the launcher writes it into the config and the key file. If you moved the
storage dir with `CARTOGRAPHER_QDRANT_STORAGE`, export that variable (or
`CARTOGRAPHER_QDRANT_API_KEY_FILE`) wherever your agents run, or they will not
find the key. Running Qdrant yourself instead? Give it
`QDRANT__SERVICE__API_KEY=<key>` and export the same value as
`CARTOGRAPHER_QDRANT_API_KEY`. A Qdrant that answers 401 shows up as
`qdrant_unauthorized` in `.carto/index-errors.jsonl` and as
`qdrant_error: "unauthorized"` in the Explorer's `/api/health`, not as an
outage.

### Codex: allow the local services

Codex's default workspace sandbox blocks command-network access, including
loopback. After installing the plugin, invoke `$session-cartographer:setup` and
ask it to enable semantic search, or run this from a checkout:

```bash
node scripts/codex-loopback-setup.js doctor
node scripts/codex-loopback-setup.js apply   # writes only after this explicit action
```

The apply command updates `~/.codex/config.toml` (or
`$CODEX_HOME/config.toml`), makes a timestamped backup, and uses the existing
Codex configuration model. It enables command networking behind the network
proxy and adds exact allow rules for only `localhost` and `127.0.0.1`; it does
not enable general Internet access. Mixed or ambiguous permission settings are
refused for manual review.

Restart Codex and start a fresh task after applying because the current task's
permissions cannot change in place. Run `doctor` again there. Read
`sandbox_network_denied` as missing Codex permission, not as evidence that the
host service is down. Semantic search is ready only when both Qdrant `/healthz`
and the embedder `/health` return HTTP success from the fresh task.

### 1. Qdrant binary

Download from [qdrant.tech/documentation/guides/installation](https://qdrant.tech/documentation/guides/installation/):

```bash
# macOS (Apple Silicon)
curl -L https://github.com/qdrant/qdrant/releases/latest/download/qdrant-aarch64-apple-darwin.tar.gz | tar xz
chmod +x qdrant
sudo mv qdrant /usr/local/bin/  # or add to PATH
```

Runs on port 6333 by default. No Docker needed. Started on its own, Qdrant
has CORS on and no API key; start it with `scripts/start-services.sh`, or see
the Quick start above for the settings to give it.

### 2. Embedding server (llama.cpp)

```bash
# Install llama.cpp (if not already)
brew install llama.cpp

# Download the embedding model (~670MB)
mkdir -p ~/.cache/llama-models
curl -L -o ~/.cache/llama-models/mxbai-embed-large-v1-f16.gguf \
  "https://huggingface.co/mixedbread-ai/mxbai-embed-large-v1/resolve/main/gguf/mxbai-embed-large-v1-f16.gguf"
```

~670MB model, lightweight inference, fine on 16GB RAM.

### 3. Index your events

```bash
# First run — indexes all existing events
node scripts/embed-events.js

# Reindex from scratch
node scripts/embed-events.js --reindex
```

Run periodically or add to a cron/launchd to keep the index fresh.

`embed-events.js` creates the collection and two payload indexes with it: a
`keyword` index on `project` and a `datetime` index on `timestamp`. The
semantic leg filters every query on those two fields, and without the indexes
Qdrant scans payloads: measured on 157k points (Qdrant 1.12.1, 2026-10-07), a
project-filtered search cost 200-420 ms and a timestamp range 100-170 ms,
against 4-16 ms indexed with identical results. A collection that predates
the indexes gets them without a reindex from the first hook event, the
Explorer's `/api/health`, or a Turbo start. To check or create them by hand:

```bash
node scripts/qdrant-collection.js ensure-indexes --json
```

Re-creating an index that already exists is a no-op (Qdrant answers 200
`acknowledged`); the command reads `payload_schema` first and only writes what
is missing.

### 4. Test it

```bash
# Semantic search
node scripts/semantic-search.js "foveated rendering paper"

# Via the plugin
/remember foveated rendering paper
```

## Environment Variables

All paths and endpoints are configurable:

| Variable | Default | Description |
|----------|---------|-------------|
| `CARTOGRAPHER_DEV_DIR` | `~/Documents/dev` | Where JSONL event logs live |
| `CARTOGRAPHER_LAUNCH_ROOT` | unset | Opt into [new CLI sessions](MCP.md#starting-a-new-session) from this MCP host, starting in this absolute directory or a subdirectory |
| `CARTOGRAPHER_LAUNCH_GROK_MODEL` | unset | Explicit Grok model ID for the Grok Build route |
| `CARTOGRAPHER_TRANSCRIPTS_DIR` | `~/.claude/projects` | Optional Claude transcript-root override; Codex history is also read from `~/.codex/sessions` |
| `CARTOGRAPHER_EMBED_URL` | `http://localhost:8890/v1/embeddings` | OpenAI-compatible embedding endpoint |
| `CARTOGRAPHER_EMBED_MODEL` | `mxbai-embed-large` | Embedding model name |
| `CARTOGRAPHER_QDRANT_URL` | `http://localhost:6333` | Qdrant REST endpoint |
| `CARTOGRAPHER_QDRANT_API_KEY` | unset | Qdrant API key, sent as the `api-key` header to whatever `CARTOGRAPHER_QDRANT_URL` names. Unset, the key file below is used |
| `CARTOGRAPHER_QDRANT_API_KEY_FILE` | `$CARTOGRAPHER_QDRANT_STORAGE/api-key` | Where `start-services.sh` keeps the key and clients read it. A key from this file is sent only to a loopback URL |
| `CARTOGRAPHER_QDRANT_STORAGE` | `~/Documents/dev/qdrant-storage` | The launcher's Qdrant data, config and key file |
| `CARTOGRAPHER_COLLECTION` | `session-cartographer` | Qdrant collection name |
| `CARTOGRAPHER_LOG_TOOL_USE` | `false` | Set `true` to log Edit/Write/Bash + git commits |
| `CARTOGRAPHER_REUSE_WEIGHT` | `0.3` | Promote-on-reuse activation weight (`0` disables) |
| `CARTOGRAPHER_FOCUS_ON_START` | `0` | Set `1` to inject a start note: the latest /wrapup's open threads, repo state, and live peer sessions in this project. Opt-in, dormant by default |
| `CARTOGRAPHER_RECALL_ON_PROMPT` | `0` | Set `1` to run recall when a prompt carries a memory cue and inject the top hits — opt-in trial, dormant by default (see [Recall on memory cues](#recall-on-memory-cues-trial)) |
| `CARTOGRAPHER_RECALL_ON_PROMPT_BUDGET_MS` | `1500` | Hard time budget for that search; past it the search is killed and the hook abstains |
| `CARTOGRAPHER_RECALL_ON_PROMPT_MIN_SCORE` | `0.010` | Fused-score floor a hit must clear to be injected (passed to the search as `--min-score`) |
| `CARTOGRAPHER_RECALL_ON_PROMPT_LOG` | `$CARTOGRAPHER_DEV_DIR/recall-on-prompt-trial.jsonl` | One row per evaluated prompt: fired or why not, latency, counts, `call_id` |
| `CARTOGRAPHER_FILE_HISTORY_ON_EDIT` | `0` | Set `1` to add a file's history to the agent's context before its first edit in a session — opt-in trial, dormant by default (see [File history on first edit](#file-history-on-first-edit-trial)) |
| `CARTOGRAPHER_FILE_HISTORY_DAYS` | `14` | How far back a commit, peer edit or wrapup counts for that note; diagnoses have no age limit |
| `CARTOGRAPHER_AUTO_CATCHUP` | `1` | Set `0` to disable the background Codex transcript catch-up on session start |
| `CARTOGRAPHER_CATCHUP_INTERVAL_SECONDS` | `900` | Minimum interval between successful automatic catch-up runs |
| `CARTOGRAPHER_CATCHUP_LIMIT_DAYS` | `7` | Recent transcript window scanned by automatic catch-up |
| `CARTOGRAPHER_GRAPH` | `$CARTOGRAPHER_DEV_DIR/cooccurrence-graph.json` | Where the co-occurrence graph JSON is written |
| `CARTOGRAPHER_CONFIG` | `~/.config/session-cartographer/config.json` | Provider-neutral settings shared by Claude Code and Codex |
| `CARTOGRAPHER_TURBO` | unset | Explicit `1`/`0` override for the persistent Turbo preference |
| `CARTOGRAPHER_TURBO_URL` | `http://127.0.0.1:2526` | Loopback recall endpoint; file transport is used when a sandbox blocks it |
| `CARTOGRAPHER_TURBO_TIMEOUT_MS` | `4000` | Warm recall budget before portable fallback. Set here, it is a hard limit for the call; from the config, a slow answer gets `turbo.slow_answer_ms` more (default 12000, 0 for none). A config written by `/turbo enable` before 2026-09-26 pins `timeout_ms: 1500`; raise it with `node scripts/cartographer-turbo.js enable --timeout 4000 --no-start` |
| `CARTOGRAPHER_TURBO_READY_TIMEOUT_MS` | `20000` | How long `start` waits for a spawned service's `ready.json` before killing it (500–120000). A recall waits as long, then leaves the service loading for the next one. The corpus load alone takes about 5 s at 290k events. A failed start is recorded in `.carto/turbo/server.log` as a `[turbo-control]` line |
| `CARTOGRAPHER_TURBO_START_ABANDON_MS` | `180000` | How long a service left loading may take before the next recall replaces it (500–600000) |
| `CARTOGRAPHER_EDITOR` | unset | Command the Memory Desk's **Open in editor** runs with the file as its one argument (`cursor`, `code`, or an absolute path, since a launchd-started Explorer has a short `PATH`). Set it where the Explorer or Turbo server runs. Unset on macOS opens the default text editor (`open -t`); unset elsewhere hides the button |
| `CARTOGRAPHER_SEARCH_CALL_LOG` | `$CARTOGRAPHER_DEV_DIR/.carto/search-calls.jsonl` | Backend-attributed Turbo call telemetry |
| `CARTOGRAPHER_SESSION_ID` | unset | Calling session for runtimes that export no session variable of their own (see [Recall telemetry from Hermes](#recall-telemetry-from-hermes)) |
| `CARTOGRAPHER_PROVIDER` | inferred | Calling agent written on served, call and access rows (`claude`, `codex`, `hermes`) |

Set these in your shell profile or Claude Code settings for your work machine.

Turbo Mode should normally be configured once through
`/turbo enable` in Claude Code or `$session-cartographer:turbo` in Codex, rather
than by duplicating an environment variable in both agents' settings. The same
skill accepts `status` to inspect the shared preference and managed process, or
`disable` to turn it off and stop the managed headless service. Checkout
developers can call `node scripts/cartographer-turbo.js enable|status|disable`
directly.

When Turbo is active, the shared SessionStart hook gives the agent a concise
reminder to use `remember` only when prior work matters. It does not
run a search or show a recurring user-facing banner. Exposure receipts are
deduplicated per session in `.carto/turbo-awareness.jsonl`; join their session
ids to search-call and access telemetry when evaluating whether awareness led
to useful recall.

### Recall on memory cues (trial)

Agents rarely reach for recall mid-session. Over 30 days of Claude transcripts
(measured 2026-10-15), 72 prompts carried a memory cue — "thought we fixed
this?", "did we implement that?", "not sure where we tried that (which agent)"
— and the agent recalled after 4 of them. `surface-recall-on-prompt.sh` is a
UserPromptSubmit hook for Claude Code and Codex that runs the search at the
cue instead:

```bash
export CARTOGRAPHER_RECALL_ON_PROMPT=1   # in the environment that launches the agent
```

In Claude Code the variable can also go in the `env` block of
`~/.claude/settings.json`. Hooks run from the installed plugin, so a checkout
change reaches them only after the plugin is updated.

When a prompt matches one of the named cues in `recallCue()`
(`scripts/classify-prompt-intent.js`), the hook removes the cue phrase, searches
the remaining topic in the session's project over the last 30 days, and injects
up to three single-line hits with their event ids and the `call_id` to carry to
`--get` and `--touch`. A cued first prompt is eligible: SessionStart orientation
does not answer a specific history question. Complete leading
`<in-app-browser-context>` blocks and their `## My request:` separator are
removed before classification; the browser metadata is never a search query.
Existing-artifact assertions and references to prior work also count as cues.
Recall stays silent on slash commands, other text that starts with
`<`, compaction continuations, a cue with no topic left ("didn't we fix
this?"), when the search outruns its budget, and when no hit clears the score
floor. Sessions started in the workspace root or the home directory search every
project rather than scoping to `dev`.

Under the same opt-in gate, explicit code/snippet/implementation requests also
receive up to 6,000 characters of **current project instruction excerpts**.
`prepare-prompt-context.js` normalizes the request; `project-guidance.js` reads
only the actual cwd Git worktree's root-to-cwd instruction chain. In each
directory a nonempty `AGENTS.override.md` replaces `AGENTS.md`; `CLAUDE.md`
provides additional repository guidance. Selection favors normative sections
and prompt overlap, with exact source lines and explicit omission notices.
It does not infer sibling projects, follow symlinked instruction files, or
claim to have read deeper directory instructions. Reads are bounded to 64 KiB
per file, 256 KiB total, and 16 directories. This is a reminder of selected
constraints, not a replacement for reading the applicable instructions.

Project guidance and recall are emitted in one hook output. Guidance can arrive
without a recall cue and survives a recall timeout. Arithmetic and identical-label
comparison controls receive neither. The trial log separately records
`guidance_reason`, source paths/ranges, and character count; it does not copy
the instruction text into the log. Existing `reason`/`fired` fields still describe
the recall branch. Neither branch runs when the gate is off.

The floor is applied inside the search (`--min-score`), so the served rows and
the session's delta-serving list hold exactly what the agent was shown, and a
weak hit the agent never saw is not suppressed from its next `/remember`.
Searches carry `purpose: "prompt-cue"`; their search-call rows record
`min_score`, `top_score` (the best score before the floor) and
`below_min_score`. To judge the trial, read the trial log: `reason` says why
each prompt fired or abstained, and `call_id` joins a fired row to its served
and access rows, so "the agent touched what the hook surfaced" is countable.
Cue rows keep the prompt and the query, which is enough to replay them against
recall when the floor is retuned.

### File history on first edit (trial)

`CARTOGRAPHER_FILE_HISTORY_ON_EDIT=1`: before the first edit of a file in a
session, add up to two lines to the agent's context: a /investigate diagnosis
that names the file (open or confirmed) and the most recent commit to it by
another session, each with an event id for `/remember --get`. Silent when there
is nothing; never blocks an edit. Later edits of the same file cost one
state-file read. `CARTOGRAPHER_FILE_HISTORY_DAYS` (default 14) sets how far
back a commit, peer edit or wrapup counts; diagnoses have no age limit.
Evaluations are logged to `$CARTOGRAPHER_DEV_DIR/file-history-on-edit-trial.jsonl`.
Uses `rg` when installed.

### MCP tools

The plugin also registers an MCP server (`scripts/cartographer-mcp.js`) that
gives agents `recall`, `get`, `mark_used`, `thread`, `orient`, `facts` and
`standup` as typed tools. Registration per client, what session identity each
client passes, and the manual Codex `config.toml` block are in
[MCP.md](MCP.md).

### Codex hook trust

After installing or updating the Codex plugin, open an interactive Codex CLI,
run `/hooks`, and approve Session Cartographer. The desktop app does not
currently expose this review screen. On macOS, desktop-only users can launch the
bundled CLI at `/Applications/ChatGPT.app/Contents/Resources/codex`. Start a new
task after approval. Codex records trust against the hook definition hash, so a
later hook change requires review again.

### Recall telemetry from Hermes

Every served, search-call and access row names the calling session, taken from
the first resolved value of `CARTOGRAPHER_SESSION_ID → CLAUDE_SESSION_ID →
CLAUDE_CODE_SESSION_ID → CODEX_SESSION_ID`, plus `session_source` (which
variable it came from). A row without one says so with
`attribution_status: "no_session"`. Claude Code and Codex export their own
variable. Hermes does not: its `terminal` tool binds `HERMES_SESSION_ID` (the
`state.db` session id) into each subprocess, and a stdio MCP server it launches
gets only a fixed env allowlist plus `~/.hermes/.env`, so no per-session value
can reach one that way. On 2026-09-26, 11 of the 26 sessionless recall calls in
a day, and all 11 sessionless `--touch` marks, came from a Hermes wrapper.

Without opting in, Hermes rows carry `provider: "hermes"` (inferred from
`HERMES_SESSION_ID`) and no session. A wrapper that Hermes runs through
`terminal` opts in by exporting the id itself:

```bash
export CARTOGRAPHER_SESSION_ID="${CARTOGRAPHER_SESSION_ID:-${HERMES_SESSION_ID:-}}"
export CARTOGRAPHER_PROVIDER="${CARTOGRAPHER_PROVIDER:-hermes}"
```

and passes the `call_id` a search prints to `--touch` and `--get` with
`--call-id`. A mark needs both. With no session, a `--touch` records
`attribution_status: "no_session"` and no `call_id` even when one is given,
because an empty session is never used to join a mark to a serve.

A session id also switches on delta serving: later calls in that session
suppress the last 200 event ids already shown. A Hermes gateway session can stay
open for weeks, so a scheduled pulse that wants the full answer on every run
should pass `--all`, which skips delta serving and leaves attribution intact.
`HERMES_SESSION_ID` is deliberately not read as a session for this reason.

## Cold Start: Backfilling History

On a fresh install, the JSONL event logs are empty — hooks only capture events
going forward. The backfill scripts can index existing Claude Code and Codex
history for immediate semantic search.

### Quick backfill (bash + awk)

```bash
# Index both providers (the default)
bash scripts/retro-index.sh --provider all

# Or backfill one provider
bash scripts/retro-index.sh --provider claude
bash scripts/retro-index.sh --provider codex

# Limit to recent history
bash scripts/retro-index.sh --limit-days 30

# Filter to a specific project
bash scripts/retro-index.sh --project tracker
```

Groups each transcript into conversation turns (user prompt + assistant responses up to the next user prompt), then pipes one event per turn through `index-event.sh` → Qdrant. Deterministic `turn-<session>-<idx>` IDs — safe to rerun.

For Codex desktop sessions whose recorded cwd is only the shared workspace root,
the backfill attributes the session to the dominant repository workdir found in
its tool calls. Automatic runs are checkpointed and report their result in
`$CARTOGRAPHER_DEV_DIR/.carto/transcript-catch-up.jsonl`; indexing failures go
to `.carto/index-errors.jsonl` and keep the affected session retryable.
A session that has grown sends only its new or changed turns; the record of
turns already sent is in `.carto/retro-index-turns/`. Pass `--fresh` after
rebuilding the Qdrant collection, or nothing already recorded is sent again.
The first run after installing this attribution change intentionally reprocesses
recent Codex checkpoints once so deterministic point IDs repair old
`project=dev` payloads in place.
Embedding starts with a 1,200-character prefix and automatically retries at half
length for unusually token-dense turns; the full normalized turn remains in the
stored payload either way.

**Tip:** For a full rebuild (or the first migration to turn-based indexing), disable the prediction-error gate so every turn lands:

```bash
PE_GATE_REJECT=2.0 bash scripts/retro-index.sh
```

The PE gate normally skips near-duplicate events, but turns are already deduplicated by their deterministic IDs — the gate adds no value here and can reject legitimate turns whose content overlaps other point types (synthesized tool events, prior per-message transcript indexing).

### Deep reconstruction (Node.js)

```bash
node scripts/reconstruct-history.js
```

Does full transcript analysis: extracts tool_use blocks (WebFetch, WebSearch, Edit, Bash), synthesizes research events and session boundary milestones, and indexes everything into Qdrant. Provides richer search surface than the quick backfill.

**Note:** Both scripts require Qdrant + embedding server to be running. They index into the `session-cartographer` collection for semantic search. Keyword search (`/remember` via BM25) works against the JSONL logs, which only grow from hooks going forward — backfill is Qdrant-only.

### App-session metadata (desktop app / Cowork users)

```bash
node scripts/backfill-app-sessions.js --dry-run   # preview
node scripts/backfill-app-sessions.js             # append to changelog.jsonl
node scripts/embed-events.js                      # then index into Qdrant
```

Imports what the transcript pipeline never sees: human-readable session titles from the Claude desktop app, and Cowork sessions (VM-based, no local transcripts) whose title + initial prompt is the only recoverable record. Unlike the transcript backfills above, this writes `app_session` events into `changelog.jsonl`, so keyword search benefits too. Deterministic `app-<uuid>` IDs — safe to rerun.

## Recovering Orphaned Sessions (upgrading from before 0.5.0)

**Run this once if you used Session Cartographer before 0.5.0.** Skip it on a fresh install — there is nothing to repair.

Before 0.5.0 the skills resolved the active session from `CLAUDE_SESSION_ID`, a variable Claude Code never sets (the real one is `CLAUDE_CODE_SESSION_ID`). Records written by `/wrapup` and `/investigate` were stamped `session_id: "unknown"`, which then defeated the transcript lookup and left `transcript_path` empty. The synthesis paragraph survived and still turns up in `/remember` — but the conversation behind it became unreachable, so "read the transcript" hits nothing.

The hooks were never affected (they read the session from the hook payload, not the environment), which is what makes recovery possible: your milestone's sibling events are correctly attributed, so an orphan can be walked back to its session by project and time proximity.

```bash
node scripts/repair-orphan-sessions.js            # dry run — reports only
node scripts/repair-orphan-sessions.js --verbose  # + sample matches to eyeball
node scripts/repair-orphan-sessions.js --write    # repair (takes a .bak first)
```

Then reindex so semantic search picks up the new attribution:

```bash
grep '"repaired_by":"repair-orphan-sessions"' ~/Documents/dev/session-milestones.jsonl \
  | while IFS= read -r line; do printf '%s\n' "$line" | bash scripts/index-event.sh; done
```

**Read the dry run before writing.** Expect a mixed result — on the reference corpus (439 orphans) it recovered 33% with a verified transcript, refused 23% as ambiguous, and found 42% unrecoverable. Yours will differ: recovery depends on how many sessions you run concurrently (overlapping sessions in one project are harder to disambiguate) and how much of your history predates your transcripts' ~30-day TTL.

Records it cannot place confidently keep `session_id: "unknown"`. That is deliberate — a wrong session id is worse than a missing one, because it points `/remember` at an unrelated conversation and presents it as the real thing. The script refuses rather than guesses.

Nothing is modified without `--write`, and `--write` copies the file to `<name>.bak-YYYYMMDD` before touching it. Only repaired lines are rewritten.

## Verify Skills

Legacy symlink installs should expose all seven skills in `~/.claude/skills/`.
Managed plugin installs load them from the plugin cache instead. For a legacy
install, check the inventory and repair any missing link:

```bash
# Check which skills are installed
ls -la ~/.claude/skills/{remember,carto,wrapup,investigate,trustmap,turbo} 2>&1

# Fix any missing one using its name from the list above
ln -s /path/to/session-cartographer/plugins/session-cartographer/skills/<skill> ~/.claude/skills/<skill>
```

All seven should be present. Turbo is `/turbo` in Claude Code and
`$session-cartographer:turbo` in Codex; it manages the shared optional recall
backend without requiring users to locate the installed cache.

## Disk Usage

Cartographer's own data is small. Your existing Claude Code transcripts are the bulk.

Cartographer adds very little to your filesystem relative to what Claude Code already generates.

**Event log overhead:** ~1:2000 ratio. For every 2 GB of Claude Code transcripts, cartographer's JSONL event logs add ~1 MB.

**Source files added to your project:** The plugin installs 3 hook scripts (~200 lines each) and 1 skill definition. The CLI search is 2 scripts (bash + awk, ~350 lines total). The Explorer is ~20 files / ~1,500 lines of JS+JSX. No files are added to your project repos — everything lives in the cartographer directory.

Reference from a heavy user (1,839 sessions, 3-5 concurrent daily, 40+ projects):

| Component | Size | Notes |
|-----------|------|-------|
| Claude Code transcripts | 2.9 GB | Not ours — Claude Code's own data |
| Cartographer event logs | 1.5 MB | changelog + research + milestones |
| Cartographer source | ~2 MB | All scripts, docs, plugin (excl. node_modules) |

## Resource Usage (runtime)

- **Qdrant**: ~50-100MB RAM for small collections (<50k events)
- **llama.cpp embedding**: ~670MB model + ~200MB runtime
- **Explorer server**: ~50-100MB RAM (in-memory BM25 index of ~3k events)
- **Total**: under 1GB for all services
- **Ports**: 2526 (API), 2527 (UI), 6333 (Qdrant), 8890 (embeddings)
