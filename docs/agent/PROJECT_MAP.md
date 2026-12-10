---
summary: "Project source map and the original provider entry-point overview."
read_when: ["Locating the module that owns a Cartographer capability", "Orienting on hooks, scripts, Explorer and plugin distribution"]
---
# Project Map

Moved from the root agent guides at `b9cf26d`. Historical measurements retain
their original scope; verify current behavior in the owning source. Inline code
paths are repository-relative. This reference preserves detail; root `AGENTS.md`
keeps the mandatory invariants and read triggers visible.

# Session Cartographer

Hooks are the foundation — they produce JSONL event logs. Everything else is an independent lens on that data.

```
Hooks (produce JSONL)
  ├── /remember (CLI search, bash + awk)
  ├── /standup (peer view: concurrent sessions and file contention)
  ├── /carto (web UI, Node + React)
  ├── /wrapup (strategic session-end preservation)
  ├── /trustmap (auto mode environment config)
  └── Qdrant indexer (semantic search)
```

- **`/remember`** — Claude uses this to recover context from past sessions. Agent's primary history tool.
- **`/remember --project <name>`** (no query) — Orient on a project or family before diving in. Replaced `/focus`, now a Claude Code built-in; `skills/focus` is a retirement stub.
- **`/standup`** — The peer view. `/remember --project` answers what happened in a project; this answers who else is in it right now: sessions active in the window, their projects and commits, and the files two sessions are both editing. `--commit <sha>` names the session behind a commit that landed underneath you. Groups the events the hooks already write by session; captures nothing new, writes nothing.
- **`/carto`** — Opens the Explorer web app for the human. Not an agent tool.
- **`/wrapup`** — End-of-session synthesis. Captures decisions, discoveries, and unfinished threads as a milestone event. Agent-initiated.
- **`/trustmap`** — Derives auto mode's `autoMode.environment` from the corpus. The same question Claude Code's setup wizard answers by rescanning the machine, answered instead from events already extracted — usage-weighted, cross-provider, and re-runnable so an update proposes only the delta.
- **CLI** (`cartographer-search.sh`) — Standalone search, no install needed. Used by all skills.

## Project Structure

```
scripts/
  cartographer-search.sh        — CLI search: BM25 (awk) + semantic + RRF fusion
  cartographer-project.sh       — Resolves a directory to its real project (worktree → parent repo); CLI face of cartographer_project() in hooks/common.sh, used by skills
  cartographer-common.sh        — Sources hooks/common.sh into scripts/ from either layout, so shell writers share cartographer_append
  jsonl-lock.js                 — Rewrite lock + state file shared by appenders and in-place rewriters; replaceJsonl (tail-carrying temp+rename), appendJsonl, snapshot/drain CLI
  repair-torn-rows.js           — Dry-run-default split of rows torn by concurrent appends, settled by copies in the other logs
  cartographer-facts.js         — Facts client: POST /api/facts over HTTP or spool, renders counts, writes no telemetry
  bm25-search.awk               — BM25 scorer (two-pass TF-IDF, pure awk)
  provider-exclusion.js         — Which producers' records recall leaves out (CARTOGRAPHER_EXCLUDE_PROVIDERS or recall.exclude_providers); shared rule for both search paths
  transcript-to-turns.awk       — Turn-group transcripts (user→next-user boundary) before BM25
  embed-events.js               — Batch index JSONL events into Qdrant
  qdrant-collection.js          — The one definition of a bootstrapped collection: creation plus the project/timestamp payload indexes; CLI `ensure-indexes` for skills and shells
  qdrant-auth.js                — Which Qdrant API key a request carries (env, else start-services' key file for loopback URLs); qdrantFetch adds the api-key header
  qdrant-auth.sh                — Shell face of the same rules (sourced by index-event.sh, cartographer-search.sh, start-services.sh); qdrant_curl
  qdrant-curl.sh                — CLI face of qdrant_curl, for skills
  semantic-search.js             — Query Qdrant by vector similarity
  index-event.sh                — Real-time single-event indexing (called by hooks)
  backfill-git-history.sh       — Import git commits into event logs
  backfill-memories.sh          — Index Claude Code memory files
  backfill-app-sessions.js      — Import desktop-app/Cowork session metadata (titles + VM-session prompts)
  retro-index.sh                — Backfill historical transcripts into Qdrant (turn-grouped); Codex rollouts from the live tree and the archive, plain or .jsonl.zst
  catch-up-transcripts.sh       — Checkpointed/cooldown transcript refresh used by SessionStart
  infer-codex-project.js        — Derive Codex repo attribution from tool workdirs when cwd is generic; streams a rollout path in either spelling, or rows on stdin (`-`)
  hermes-source.js              — Hermes Agent adapter: SQLite sessions + workspace artifacts → milestone rows and turns (read-only; needs a policy file)
  reconstruct-history.js        — Deep transcript analysis for backfill (turn-grouped)
  classify-prompt-intent.js     — Rule-based prompt-intent classifier (17 categories, zero-dep)
  backfill-prompt-intents.js    — Tag already-indexed turns with prompt_intent (payload-only, no re-embed)
  prompt-intent-report.js       — Corpus-wide intent distribution + per-bucket sampling (retuning tool)
  hit-rate-report.js            — Joins served-log.jsonl + access-ledger.jsonl: search hit rate by rank/source/project
  abandonment-report.js         — Read-only probe of no-access recall calls: reads transcripts and Codex rollouts to split unmarked use, good/bad abandonment, chains, orientation digests and no-need, reports MRR with implicit use credited; gated on reproducing hit-rate-report.js (docs/ABANDONMENT.md)
  session-digest.js             — Compact per-session panel (tempo, commits, files, recall, dirty repos); used by /wrapup
  day-digest.js                 — One local day across all sessions, by project, commits checked against git (landed/moved/rewritten/missing, git-only); `session-digest.js --day`, --md receipt, --json contract
  digest-parts.js               — Commit parsing, edit-path resolution, repo state shared by both digests
  cartographer-standup.js       — Concurrent-session roster + CONTENTION (files two sessions both edit) + --commit attribution; used by /standup
  cartographer-collision.js     — PreToolUse edit hook body: warns when a peer session touched the file; also runs the history note below
  file-history.js               — Opt-in (CARTOGRAPHER_FILE_HISTORY_ON_EDIT=1) first-edit note: diagnoses naming the file, last peer commit, a wrapup; once per (session, file)
  non-projects.js               — isNonProject(): workspace-root and worktree directory names that are not projects (filters project labels, never file paths)
  trust-digest.js               — Derives infrastructure actually touched (orgs, LAN hosts, buckets, CLIs) for auto mode's autoMode.environment; used by /trustmap
  build-profile.js              — Derives .carto/profile.md: standing summary of projects, preferences, decisions, work shape, cadence
  sentinels.js                  — isResolved()/firstResolved(): the one definition of "field carries no real value"
  codex-call-evidence.js        — Reads Codex rollouts (plain and .zst) for the MCP tool-call rows that mint or name a recall call id; read-only CLI report of how many sessionless `mcp` calls a rollout attributes
  recall-join.js                — The one served/access join: "marked used" = exact (call_id, event_id) result_used row; shared by Internals, session-digest.js, and the Memory Desk's Recall view
  session-windows.js            — Shared session time-window construction (enrich + repair consume it)
  session-match.js              — Strict orphan→session matching (project + proximity, refuses ambiguity)
  backfill-investigations.js    — Normalize /investigate hypotheses from .carto/events into the searched log
  repair-orphan-sessions.js     — One-time recovery of pre-0.5.0 milestones stamped session_id "unknown"
  repair-transcript-paths.js    — Rewrites Codex transcript_paths stale from archiving (dry-run default, --write)
  resolve-transcript.sh         — Single resolver: recorded path → archive basename → session-id hunt, each in both spellings (.jsonl, then .jsonl.zst)
  transcript-file.js            — The one decompressor for a transcript Codex has zstd-compressed (readTranscriptText, readTranscriptBuffer, transcriptStream); a path ending .jsonl.zst is read through it
  copy-blocked-images.js        — Copies the images the running Explorer reports blocked into its protected-copies folder (mtime kept); run from a terminal or agent shell that can read them
project-registry.json             — Project aliases for multi-repo families (used by search + orientation)
plugins/session-cartographer/
  skills/remember/SKILL.md      — /remember skill (Claude's context recovery tool)
  skills/focus/SKILL.md         — retirement stub pointing to /remember orientation
  skills/standup/SKILL.md       — /standup skill (peer view: who else is working, file contention, commit attribution)
  skills/carto/SKILL.md         — /carto skill (launches Explorer web app for humans)
  skills/wrapup/SKILL.md        — /wrapup skill (strategic session-end preservation)
  skills/trustmap/SKILL.md      — /trustmap skill (derive/update auto mode's autoMode.environment from the corpus)
  scripts/remember-search.sh    — Legacy keyword-only search (superseded by cartographer-search.sh)
  hooks/
    hooks.json                  — Hook registrations, including background transcript catch-up
    log-research.sh             — WebFetch/WebSearch → research-log.jsonl + changelog.jsonl
    log-session-milestones.sh   — Compactions, session ends, agent stops (with git context)
    log-tool-use.sh             — Edit/Write/Bash + git commits with classification (opt-in)
explorer/
  server/
    index.js                    — Express API (:2526), SSE stream, search proxy
    bm25.js                     — BM25 scorer (JS port for API path)
    search.js                   — Hybrid search: BM25 + Qdrant proxy + RRF
    jsonl.js                    — Resilient JSONL reader with fs.watch; logPositions/readAppended serve durable append cursors
    facts.js                    — Deterministic aggregates over the warm corpus: census, tempo, delta (folds, no index)
    facts-contract.js           — Facts verbs, bounds, cursor encode/decode, request/response validation
    event-time.js               — One definition of "when did this happen" (shared by ranking and facts)
    project-filter.js           — One definition of "is this event in scope" (matches bm25.js substring behaviour)
    memory-recall.js            — Recall calls for the Memory Desk (/api/memory/recall, /recall/call): on demand, read-only, unjoined marks listed not guessed
    call-evidence.js            — Rollout evidence for the Recall view: scans on worker threads, cached per file version, bounded wait; a request that outruns it answers "scanning" and attributes nothing
    memory-day.js               — /api/memory/day: runs scripts/session-digest.js --day as a child and returns its JSON or Markdown verbatim, so the Day view cannot disagree with the CLI or the pulse
    image-wall.js               — /api/images/collection: a Wunderkammer collection of the images a window's sessions wrote (mtime inside a naming session's span) or named; transcripts parsed in workers, cached per file version. /api/images/window: the same selection bounded to a focus window [from, through], flat rows for the Timeline feed's image moments (src/components/image-moments.js picks the representatives)
    guarded-open.js             — First opens of corpus-named images and documents, on worker threads under a stall watchdog; a stalled open blocks its macOS-protected folder (see constraint below). Shared by session review and the image wall
    image-thumbs.js             — Wall covers through macOS `sips` (JPEG when opaque, PNG when alpha may exist); other platforms serve originals
    wunderkammer-static.js      — Serves the pinned Wunderkammer package's page and wall/ at /wunderkammer/, same origin as the API
  src/                          — React 19 + Vite + Tailwind UI (:2527)
docs/
  FACTS.md                      — /api/facts spec: census/tempo/delta, why folds not indexes, delta cursor rules
  RANK_FUSION.md                — BM25 + RRF scoring architecture
  SCORING.md                    — Score interpretation guide
  SETUP.md                      — Install, Qdrant, cold start backfill, disk usage
  MIGRATION_TURNS.md            — Existing-user guide for turn-based transcript migration
  CUSTOM_HOOKS.md               — How to log your own events
  EXPLORER_SPEC.md              — Explorer implementation spec
  companion_explorer_spec.md    — Explorer product spec
  CHANGELOG_SPEC.md             — Event log format
  landscape-survey.md           — 30+ Claude Code memory projects compared
  LONGMEMEVAL.md                — What a LongMemEval run would/wouldn't validate; ingestion + reader config
tests/private/                  — Gitignored: test cases, fixtures, benchmarks
```



```
```

- **`/remember`** — Codex uses this to recover context from past sessions. Agent's primary history tool.


```
  record-wrapup.sh              — Durable wrapup write + verified index receipt
  wrapup-coverage.js            — Derived material-session coverage + pending queue
  cartographer-standup.js       — Peer-session roster + project/file contention (/standup)
  backfill-memories.sh          — Index Codex memory files
  retro-index.sh                — Backfill historical transcripts into Qdrant (turn-grouped)
  infer-codex-project.js        — Derive Codex repo attribution from tool workdirs when cwd is generic
  skills/remember/SKILL.md      — /remember skill (Codex's context recovery tool)
    jsonl.js                    — Resilient JSONL reader with fs.watch
  landscape-survey.md           — 30+ Codex memory projects compared
```
