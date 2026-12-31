---
summary: "Related coding-agent memory tools and Cartographer positioning."
read_when:
  - "Comparing Cartographer with neighboring memory tools"
---
# Coding-Agent Memory: Landscape Survey

*Updated 2026-10-16; first written 2026-03-26. Star counts and push dates come
from the GitHub API (2026-10-17 03:23 UTC), platform features from the vendors'
docs and the public
[Claude Code changelog](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md).
Categories 6 and 7 were added on 2026-11-11 with counts read that day;
categories 1 to 5 keep their October counts, except lot-map (category 3),
added on 2026-11-15 with its count read that day. planning-with-files
(category 6) was added on 2026-11-17 with its count read that day.
SpecStory (category 2) and capcom, roadmap, slips and Trail (category 6) were
added on 2026-12-30 with counts read that day.
See [Sources](#sources).*

## Summary

- **Seven kinds of tool** help coding agents carry context between sessions:
  memory the agent writes, passive recall of what sessions did, viewers and
  analytics, commit provenance, live coordination of concurrent sessions,
  trackers and specs that hold planned work, and runbooks that hold repeatable
  procedures.
- **Session Cartographer (SC) is passive recall for reinstating context.** Hooks
  in Claude Code and Codex, plus a read-only adapter for Hermes, record what each
  session did into local logs, with no LLM at capture. `/remember` and the
  Explorer bring earlier reasoning back when a question calls for it.
- **Alongside recall, SC answers questions about the work itself:** counts that
  carry the event ids behind them, whether served recall got used, which logged
  commits landed in git, and which live sessions are editing the same files.
- **Nearby tools:** claude-mem and agentmemory are the largest passive-recall
  projects; deja-vu, cass and Funes search sessions across several agents;
  Entire and git-ai link commits to sessions.
- **Trackers and specs** hold declared work: issues, dependencies, priorities
  and specs that an agent or a person writes and the next session reads.
  spec-kit, OpenSpec, beads and paperclip are the largest. SC keeps no tracker.
- **Runbooks** hold a repeatable procedure as steps that a person or an agent
  runs. runme and Atuin Desktop run Markdown; opensop, rundown and runsheets
  keep a record of each run; App-Store-Connect-CLI scripts app releases. SC has
  no runbook format.
- **The platforms** ship memory and session tooling for their own agent. History
  that spans Claude Code and Codex, and outlasts Claude Code's 30-day transcript
  cleanup, is left to tools like SC.

## The seven categories

| # | Category | What it does | Examples | Crowding |
|---|---|---|---|---|
| 1 | Agent-written or LLM-distilled memory | The agent, or an LLM, decides what to keep and writes notes | Claude Code and Codex memories, mem0, Letta, Zep/Graphiti, basic-memory | Most crowded; the platforms own it |
| 2 | Passive transcript recall | Index what sessions did without asking the agent to save anything, then search it | claude-mem, agentmemory, deja-vu, cass, Funes, episodic-memory, **SC** | Crowded and growing fast |
| 3 | Viewers, analytics, observability | Show people what sessions did and what they cost | claude-code-history-viewer, agenttrail, agentacct, `/insights` | Moderate |
| 4 | Code provenance | Link commits and lines to the sessions that wrote them | Entire, git-ai, brain0, deja-vu `blame` | Few players; Entire is funded |
| 5 | Live multi-agent operations | Run, watch and coordinate concurrent sessions | Claude Code agent view, `SendMessage`/`ListAgents`, vibe-kanban, claude-squad | Led by the platforms |
| 6 | Declared work: trackers and specs | Hold planned work as issues, dependencies and specs that agents read and update | spec-kit, OpenSpec, beads, Backlog.md, Storybloq, paperclip | Crowded; the largest projects were created in 2025 and 2026 |
| 7 | Procedures: runbooks and operations | Hold a repeatable procedure as steps that a person or an agent runs, in some tools with a record of each run | runme, Atuin Desktop, braintree/runbook, opensop, App-Store-Connect-CLI, FounderOS | Runners for people are established; run records for agents are small and were created in 2026 |

SC's core is category 2. `/standup` and the day digest reach into 4 and 5 without
writing to either. In category 6, SC records only the `unresolved[]` list of
each `/wrapup`. In category 7, SC's event logs record the commands a session
ran, without tying them to the steps of a procedure.

Star counts in parentheses are from March 2026.

## 1. Agent-written or LLM-distilled memory

Platform memory (Claude Code auto memory and memory stores, Codex memories,
Cursor) is covered under [Platform features](#platform-features).

| Project | Stars (March) | Store | Notes |
|---|---|---|---|
| [mem0](https://github.com/mem0ai/mem0) | 67,321 | LLM extraction; semantic + BM25 + entity retrieval | Now ships hook plugins for Codex, Cursor, Kimi and Antigravity. OpenMemory was removed from the repo on 2026-07-29 ([#6530](https://github.com/mem0ai/mem0/issues/6530)). Has an explicit feedback API. |
| [Graphiti](https://github.com/getzep/graphiti) / [Zep](https://github.com/getzep/zep) | 31,826 / 4,963 | LLM-built temporal knowledge graph | Graphiti ships an MCP server; Zep is the hosted product. |
| [basic-memory](https://github.com/basicmachines-co/basic-memory) | 4,253 | Markdown knowledge graph over MCP | Claude, Codex, Cursor; optional paid cloud. |
| [agent-session-memory](https://github.com/Atreyu8/agent-session-memory) | 3 (new, created 2026-11-10; read 2026-11-18) | Plain Markdown in the repo, built by the agent from a setup prompt | No code: a prompt that has the agent build a status page, per-session debriefs a SessionStart hook loads, a decision log, and a weekly "gardener" agent that opens a docs-only PR. Search is delegated to `sessions`. One repo, one developer or a small team. SC's `/wrapup` debrief format is adapted from it. |
| [tigerless-labs/agent-memory](https://github.com/tigerless-labs/agent-memory) | 3,951 (new, created 2026-09-01) | Plain Markdown | One store shared by Claude Code and Codex. |
| [Letta Code](https://github.com/letta-ai/letta-code) | 3,635 | Self-edited memory blocks; git-tracked MemFS | Its own harness, with `/search` across agents. |
| [memmy-agent](https://github.com/MemTensor/memmy-agent) | 2,108 (new, created 2026-07-16) | Local memory hub | One shared memory for several agents. |

Carried from March: write-forward memory, knowledge graphs and cognitive
architectures.

| Project | Stars (March) | Last push | Notes |
|---|---|---|---|
| [Continuous-Claude-v3](https://github.com/parcadei/Continuous-Claude-v3) | 3,945 (3.6k) | 2026-01-26 | Hooks keep state through ledgers and handoffs; AST and call-graph analysis. |
| [claude-supermemory](https://github.com/supermemoryai/claude-supermemory) | 2,789 (2.4k) | 2026-10-16 | Supermemory SaaS; team memory. |
| [memsearch](https://github.com/zilliztech/memsearch) | 2,756 (~1k) | 2026-10-09 | Markdown as the source of truth; hybrid BM25 + semantic on Milvus; now pitched for several agents. |
| [mcp-memory-service](https://github.com/doobidoo/mcp-memory-service) | 2,020 (1.6k) | 2026-10-16 | MCP + REST, typed knowledge graph, web dashboard. |
| [mcp-knowledge-graph](https://github.com/shaneholloman/mcp-knowledge-graph) | 885 (818) | 2026-05-29 | Entities, relations and observations in JSONL. |
| [claude-cognitive](https://github.com/GMaN1911/claude-cognitive) | 450 (443) | 2026-01-17 | HOT/WARM/COLD attention tiers with decay and co-activation. |
| [claude-diary](https://github.com/rlancemartin/claude-diary) | 383 (346) | 2025-12-17 | PreCompact hook; observe → reflect → retrieve into CLAUDE.md. |
| [cog](https://github.com/marciopuga/cog) | 377 (134) | 2026-09-06 | Plain-text conventions; no code. |
| [joseairosa/recall](https://github.com/joseairosa/recall) | 176 (162) | 2026-10-04 | MCP memory store on Redis/Valkey, or SaaS. March listed it under recall; it is a store agents write to. |
| [cortex](https://github.com/hjertefolger/cortex) | 173 (167) | 2026-03-14 | MCP server; SQLite + Nomic embeddings; auto-save at context intervals. |
| [claude-code-auto-memory](https://github.com/severity1/claude-code-auto-memory) | 159 (low) | 2026-04-18 | Keeps CLAUDE.md files updated. |
| [flashbacker](https://github.com/agentsea/flashbacker) | 57 (55) | 2026-01-14 | REMEMBER.md and WORKING_PLAN.md, with persona sub-agents. |
| [Tree Ring Memory](https://github.com/TerminallyLazy/Tree-Ring-Memory) | 20 (low) | 2026-09-17 | Curated lifecycle: evidence records, audits, explicit forgetting. Deliberately no transcript capture. |
| [context-keeper](https://github.com/sreedhargs89/context-keeper) | 14 (low) | 2026-03-27 | Restores context at session start. |
| [memory-store-plugin](https://github.com/julep-ai/memory-store-plugin) | 9 (7) | archived | Team CLAUDE.md sync. |
| [git-notes-memory](https://github.com/zircote/git-notes-memory) | 4 (low) | archived | Git notes as the store. |
| [claude-memory-context](https://github.com/malbers/claude-memory-context) | 3 (n/a) | 2026-09-19 | Michael Albers's `current.md` handoffs, typed memory files, `/savestate`, decision statuses. |
| [claude-code-memory](https://github.com/gajakannan/claude-code-memory) | 2 (2) | 2026-06-29 | Tree-sitter + Qdrant code index. |

### Mnemos MCP

Reviewed 2026-12-03 against the [project README](https://github.com/Riley-Coyote/mnemos-mcp)
and [Hermes guide](https://github.com/Riley-Coyote/mnemos-mcp/blob/main/HERMES_INSTALL.md);
not installed or benchmarked against Cartographer.

| | Mnemos | Session Cartographer |
|---|---|---|
| What is kept | The agent chooses and writes durable notes, corrections and handoffs in local SQLite. It is not a passive transcript or code index. | Hooks capture session evidence without an LLM at capture; a read-only adapter ingests Hermes history. Recall can lead back to source events or transcript excerpts. |
| How it returns | Startup and post-compaction hooks for Claude Code and Codex; Claude Code can surface brief prompt-level cues. Hermes has a documented additive sidecar mode. | Project- and time-scoped recall, source inspection, and explicit project handoffs; bounded prompt cues and startup handoffs are already areas of work. |
| Strongest use | Carry a working preference, correction, or next step into a new session without reconstructing it every time. | Find or verify what happened, including details nobody thought to save, across sessions and providers. |

The useful pattern to borrow is a short, inspectable handoff surfaced at the
right boundary, not a second memory store or an unattended summarizer. Test a
fresh-session task and a post-compaction task, with an intentionally stale
handoff and a decision nobody saved. Compare correct continuation, useful
verifiable recall, and context added. Keep any cue linked to its source and
let observed evidence beat an outdated note.

Mnemos's own benchmark reports 42% factual recall versus 43% for the same
written memories made available as searchable plain files in one condition.
That is evidence about its own task set, not a Mnemos-versus-Cartographer
result. The product difference worth testing is how it gets useful notes
written and puts them back in context. Local storage also does not mean
local inference; recalled notes can reach the active model, and Mnemos
documents separately opt-in provider-backed features.

## 2. Passive transcript recall (SC's category)

| Project | Stars (March) | Capture | Retrieval | Agents | Leaves the machine by default |
|---|---|---|---|---|---|
| [claude-mem](https://github.com/thedotmack/claude-mem) | 101,251 (~40k) | Hooks send each tool call to an LLM "observer" (Claude Haiku 4.5 by default). Its summary is the canonical record; raw tool I/O has been kept only since 2026-09 | Chroma semantic search; FTS5 only fills gaps; no fusion. Semantic search with no date covers the last 90 days by default ([#4770](https://github.com/thedotmack/claude-mem/issues/4770)) | ~15 hosts | Tool I/O goes to the observer's provider. Secret redaction is off by default |
| [agentmemory](https://github.com/rohitg00/agentmemory) | 29,598 (new, created 2026-02-25) | Raw tool I/O, truncated: 12 Claude Code, 6 Codex and 7 Cursor hooks, ~20 connectors | Weighted RRF over BM25, vectors and a graph. No since/before; the project filter runs after ranking | ~20 | Nothing without API keys. Keys already in the shell switch on cloud embeddings and LLM consolidation |
| [deja-vu](https://github.com/vshulcz/deja-vu) | 1,220 (new, created 2026-07-14) | Passive indexing of session history | MCP and hooks; `blame` (line → commit → session), `wip`, `friction`, `stats --impact` | 42 harnesses | Not checked |
| [cass](https://github.com/Dicklesworthstone/coding_agent_session_search) | 1,181 (not in March) | Transcript connectors; multi-machine sync | Lexical, optional local semantic; `timeline` and `--aggregate`; JSON output for agents | 11+ | No |
| [Funes](https://github.com/huggingface/funes) | 568 (90) | Transcript ingest and a per-turn hook; no LLM | Vector + BM25 with RRF, cross-encoder rerank; MCP `recall`/`get` | Claude, Codex, pi, Hermes, Parquet | No; optional Hugging Face Hub sync |
| [claude-history](https://github.com/raine/claude-history) | 515 (109) | Reads transcripts directly | Rust TUI, fuzzy matching | Claude | No |
| [episodic-memory](https://github.com/obra/episodic-memory) | 491 (313) | Hooks and transcript sync; Haiku summaries | sqlite-vec | Claude, Codex, Cursor, opencode, OMP | Summaries call the API |
| [arjunkmrm/recall](https://github.com/arjunkmrm/recall) | 144 (not in March) | Transcript ingest, incremental by mtime | SQLite FTS5: BM25 plus a 30-day recency boost | Claude, Codex, pi, Grok | No |
| [sessions](https://github.com/nicknisi/sessions) | 51 (new, created 2026-05-09; read 2026-11-18) | Reads transcripts directly and archives each to a local vault, so history outlives vendor cleanup | SQLite FTS5 BM25, message-granular, with an optional semantic lane fused in; `grep_sessions` for exhaustive matches; a `continue` brief with drift since the session; `why` (file, line or commit → sessions) | Claude Code, Codex, Pi, OpenCode | No; a remote embedding provider only when named |
| [termem](https://github.com/leox255/termem) | 11 (new) | Cross-agent session manager for the terminal | Recall, search, resume | Several | Not checked |
| [SpecStory](https://github.com/specstoryai/getspecstory) | 1,403 (not in March; created 2024-12-13; read 2026-12-30) | CLI and IDE extensions save each session as Markdown under `.specstory/history/` in the project | Local search across projects; search, chat and resume across computers and team members in SpecStory Cloud. `/lore` mines the history into agent skills | Claude Code, Codex, Cursor, Copilot, Gemini CLI, Droid, OpenCode, Pi and others | No; cloud sync is optional and is where team sharing happens |
| [claude-sessions](https://github.com/tradchenko/claude-sessions) | gone (0) | | | | The repository returned 404 on 2026-10-17 |
| **Session Cartographer** | 8 | Hooks append raw events to JSONL; no LLM at capture | BM25 + semantic with RRF; the time window and project scope are applied at the source in every leg | Claude Code, Codex; Hermes through a read-only adapter | No |

Notes on this category:

- **Benchmarks.** agentmemory's README headline is 95.2% on LongMemEval-S, which
  is `recall_any@5`: a question counts if any gold session reaches the top 5.
  LongMemEval's
  [official script](https://github.com/xiaowu0162/LongMemEval/blob/main/src/evaluation/print_retrieval_metrics.py)
  reports `recall_all@k` and excludes the 30 abstention questions, and 324 of the
  500 questions have more than one gold session. Recomputed from agentmemory's own
  [committed per-question results](https://github.com/rohitg00/agentmemory/blob/main/benchmark/data/longmemeval_results_hybrid.json)
  (at `6a182c4`), `recall_all@5` is 82.1% and `recall_all@10` is 93.4%; see also
  agentmemory's
  [2026-10-09 baseline document](https://github.com/rohitg00/agentmemory/blob/main/docs/benchmarks/2026-10-09-evaluation-baseline.md).
  deja-vu reports 97.2% R@5 on the same split (not checked). LongMemEval is chat
  history, with no tool events, commits, project scopes or counting questions;
  [LONGMEMEVAL.md](LONGMEMEVAL.md) covers what a run would and would not show
  for SC.
- **Decay.** claude-mem added opt-in ACT-R base-level ranking on 2026-09-30
  ([`rank.ts`](https://github.com/thedotmack/claude-mem/blob/main/src/services/reinforcement/rank.ts)),
  with the frequency term off by default and no published validation.

## 3. Viewers, analytics, observability

| Project | Stars (March) | Notes |
|---|---|---|
| [claude-code-history-viewer](https://github.com/jhlee0409/claude-code-history-viewer) | 2,261 (726) | Desktop app and web server, now for several providers. Has grouped worktrees since 2026-01-25. |
| [agenttrail](https://github.com/sodiumsun/agenttrail) | 906 (new) | Local observability for coding agents. |
| [agentacct](https://github.com/mikehasa/agentacct) | 766 (new) | Per-task "work receipts": files changed and cost. |
| [lot-map](https://github.com/alexeyw/lot-map) | 859 (new, created 2026-11-09) | A live map beside the chat of what Claude Code is doing: tool calls, model steps, hooks, skills and subagents light up at a ring of stations. A Claude Code plugin, local only, MIT, at 0.8.0. SC's flow map is a fork of its 0.6.0. |
| [claude-code-otel](https://github.com/ColeMurray/claude-code-otel) | 512 (low) | OTel → Prometheus, Loki, Grafana. No push since 2025-06. |
| [tracecrate](https://github.com/FankChen/tracecrate) | 256 (new) | Local trace workbench for Claude Code, Codex and OTLP logs. |
| [loongsuite-pilot](https://github.com/alibaba/loongsuite-pilot) | 208 (new) | OpenTelemetry collector for Claude Code, Codex and Cursor. |
| [claudelytics](https://github.com/nwiizo/claudelytics) | 89 (low) | Usage and cost CLI. |
| [claude-history-explorer](https://github.com/adewale/claude-history-explorer) | 18 (18) | Python CLI; yearly "Wrapped" stats; detects concurrent instances. |
| [ccstat](https://github.com/ktny/ccstat) | 17 (16) | Timeline CLI. |
| [claude-code-analytics](https://github.com/spences10/claude-code-analytics) | 11 (low) | Local analytics and a statusline. |
| Claude Code `/insights` | platform | LLM-written analysis of recent sessions. |

## 4. Code provenance

| Project | Stars | Notes |
|---|---|---|
| [Entire CLI](https://github.com/entireio/cli) | 5,186 (new, created 2026-01-02) | Captures sessions as checkpoints tied to commits: `entire search`, `checkpoint explain <commit>`. Warns when a second session starts on uncommitted work. A $60M seed was [reported in the press](https://rcpmag.com/articles/2026/02/12/ex-github-ceo-thomas-dohmke-unveils-entire.aspx) (not verified). |
| [git-ai](https://github.com/git-ai-project/git-ai) | 2,844 (new) | Git extension that tracks AI-written code; attribution survives rebase and squash. |
| [brain0](https://github.com/Brain0-ai/brain0) | 322 (new) | Passively links each commit to the prompts behind it, for Claude and Codex. A `today` triage and a drift check of declared against actual changes. |
| deja-vu `blame` | | Line → commit → session. |
| agentmemory `memory_commit_lookup` | | Commit ↔ session links; the session id comes from stdin or the environment. |
| SC | | `/standup --commit` names the session behind a commit from the recorded events. The day digest checks each logged commit against git. |

## 5. Live multi-agent operations

| Project | Stars (March) | Notes |
|---|---|---|
| Claude Code agent view | platform | One list of every session: running, blocked, or done. See [Platform features](#platform-features). |
| Claude Code `SendMessage` / `ListAgents` | platform | Sessions find and message each other, across machines. |
| [vibe-kanban](https://github.com/BloopAI/vibe-kanban) | 28,378 | Kanban board that runs Claude Code, Codex and other agents. |
| [claude-squad](https://github.com/smtg-ai/claude-squad) | 8,615 | Manages several terminal agents. |
| [mcp_agent_mail](https://github.com/Dicklesworthstone/mcp_agent_mail) | 2,209 | Agent identities, inboxes, and file leases with a pre-commit guard. |
| [sno-station](https://github.com/sno-ai/sno-station) | 759 | Groups existing agents (Codex, Claude Code, Cursor, Hermes) into one squad. |
| [agentglass](https://github.com/SirAllap/agentglass) | 335 | Every agent on the machine on one screen, with live cost and tokens. |
| [Tessera](https://github.com/horang-labs/tessera) | 315 | Workspace for sessions across projects; worktree diffs. |
| [Kangentic](https://github.com/Kangentic/kangentic) | 129 | Agentic development environment; a worktree behind each task. |
| [claude-code-session-bridge](https://github.com/PatilShreyas/claude-code-session-bridge) | 67 (18) | File-based mailbox between sessions. SC began as a fork of it. No push since 2026-03-28. |
| [claude-context-sync](https://www.npmjs.com/package/claude-context-sync) | npm only | Real-time alert when parallel Claude Code sessions edit the same file. |
| [Tower](https://github.com/Rohanxmalik/Tower) | 2 | Collision checks over MCP before an edit. |

Claude Code's agent-teams documentation offers no file-conflict detection.
Anthropic's answer is worktree isolation, which moves contention to merge time
and narrows `/standup`'s premise to checkouts that several sessions share.

## 6. Declared work: trackers and specs

These tools hold what is planned. An agent or a person writes issues,
dependencies, priorities and specs, and the next session reads them. Counts in
this section were read from the GitHub API on 2026-11-11, and the notes come
from each project's README.

Trackers that live in the repository or in a local database:

| Project | Stars | Last push | License | Notes |
|---|---|---|---|---|
| [beads](https://github.com/gastownhall/beads) | 28,672 | 2026-11-10 | MIT | Dependency graph of issues in Dolt, synced through Dolt remotes. `bd ready` lists work with no open blocker. Summarizes old closed issues to save context. `steveyegge/beads` redirects here. |
| [claude-task-master](https://github.com/eyaltoledano/claude-task-master) | 28,345 | 2026-04-28 | Custom, MIT-based | Task system over MCP with task dependencies; needs model API keys. |
| [ccpm](https://github.com/automazeio/ccpm) | 8,443 | 2026-11-04 | MIT | PRD → epic → task files with dependencies → GitHub issues and a worktree. GitHub Issues is the store. |
| [Backlog.md](https://github.com/MrLesk/Backlog.md) | 7,354 | 2026-11-10 | MIT | One Markdown file per task, with acceptance criteria, a Definition of Done, milestones and dependencies. CLI, with optional MCP. |
| [ticket](https://github.com/wedow/ticket) (`tk`) | 930 | 2026-11-09 | MIT | A single bash script: dependencies with a tree and a cycle check, priority 0 to 4, acceptance criteria, and a `blocked` list. |
| [Storybloq](https://github.com/Storybloq/storybloq) | 788 | 2026-11-11 | PolyForm Shield 1.0.0 | A `.story/` directory of JSON and Markdown: stories, issues, roadmap phases, session handovers and lessons. Recommends the next story from blockers and from what it would unblock. CLI, MCP server and an optional Mac app. Its handovers and lessons also sit in category 1. |
| [dex](https://github.com/dcramer/dex) | 409 | 2026-03-02 | MIT | "Task tracking for Agents." |
| [chainlink](https://github.com/dollspace-gay/chainlink) | 367 | 2026-08-09 | MIT | SQLite at `.chainlink/issues.db`: blocking dependencies, priorities, milestones, `chainlink next`, and session handoff notes. |
| [plandb](https://github.com/Agent-Field/plandb) | 112 | 2026-09-24 | Apache-2.0 | Tasks nest to any depth and dependencies cross the nesting. `split`, `insert` (rewires dependencies), `critical-path` and `bottlenecks`. CLI, MCP and HTTP. |
| [trekker](https://github.com/obsfx/trekker) | 88 | 2026-10-30 | MIT | "Simple opinionated issue tracker for AI Agents." |
| [lific](https://github.com/VoidNullable/lific) | 87 | 2026-11-02 | Apache-2.0 | Single Rust binary on SQLite, with MCP. |
| [capcom](https://github.com/airiclenz/capcom) | 3 (read 2026-12-30) | 2026-12-28 | MIT | One Markdown file per issue under `.capcom/issues/`, with dependencies, a Ready queue and statuses the project names. Knowledge notes under `.capcom/knowledge/` that an agent reads on demand. A tree lock shows which session holds the working tree. Single Go binary with a terminal UI. |
| [roadmap](https://github.com/shanewilkins/roadmap) (`roadmap-cli` on PyPI) | 0 (read 2026-12-30) | 2026-12-07 | MIT | Issues, dependencies, milestones and projects as Markdown and YAML under `.roadmap/`; SQLite is a local search projection. Its README says 0.2 does not "interpret commit prose to mutate issue state" and removed 0.1's remote sync. |
| [slips](https://github.com/jiroamato/slips) | 0 (read 2026-12-30) | 2026-09-21 | MIT | `.slips/issues.jsonl` with `merge=union`, so parallel branches merge by concatenation. `slip claim` takes a lease with a time limit, so parallel agents do not pick up the same work. `slip prime` prints a token-budgeted block for session start. |

Tracker servers that agents reach over MCP or an API:

| Project | Stars | Last push | License | Notes |
|---|---|---|---|---|
| [paperclip](https://github.com/paperclipai/paperclip) | 113,111 | 2026-11-11 | MIT | Goals, projects and tasks for a team of agents, with an org chart, budgets and approval gates. [Org chart and delegated work compared with Cartographer](../competitive/agent-coordination/README.md) (source review, 2026-12-31 UTC). |
| [multica](https://github.com/multica-ai/multica) | 55,738 | 2026-11-11 | Apache-2.0 with added conditions | Issues assigned to agents as teammates; the run, the decisions and the diff stay on the issue. |
| [itsaplan](https://github.com/croffasia/itsaplan) | 2,267 | 2026-11-11 | AGPL-3.0 | Cycles, initiatives, issue links (blocks, relates, duplicates), an audit log and an MCP server. |
| [Chorus](https://github.com/Chorus-AIDLC/Chorus) | 1,226 | 2026-11-09 | AGPL-3.0 | Idea → Proposal → Document and task DAG → Execute → Verify. Agents propose and people verify. |
| [Windshift](https://github.com/Windshiftapp/core) | 425 | 2026-11-11 | AGPL-3.0 | Jira's model: epics, stories, sub-tasks, sprints, custom workflows and roadmaps. MCP server with OAuth. |
| [pad](https://github.com/PerpetualSoftware/pad) | 207 | 2026-11-11 | Apache-2.0 | Tasks, Plans (milestones), Docs and Playbooks. Each change is versioned with the person or named agent that made it. |
| [projektor](https://github.com/TAJD/projektor) | 66 | 2026-11-11 | MIT | Backlog, kanban, epics, sprints and a nested wiki on Cloudflare Workers; 126 MCP tools. |
| [donewhen](https://github.com/johnreginald/donewhen) | 66 | 2026-10-04 | AGPL-3.0 | Each ticket is a spec with a done-when checklist. The server refuses In Review while an item is open, and Blocked requires a reason. |
| [Trail](https://usetrail.dev/) | hosted (read 2026-12-30) | 2026-12-24 | MIT (MCP server only) | Hosted tracker reached through the `usetrail` MCP server ([trail-mcp](https://github.com/arsprengel/trail-mcp), 0 stars), with per-project reference memory for gotchas, decisions and deploy steps. Per [its own comparison](https://usetrail.dev/blog/agent-native-issue-trackers-compared/): a read-only client portal on paid plans, and since 2026-08-05 each card records whether a person or an agent created and changed it. |

Spec workflows:

| Project | Stars | Last push | License | Notes |
|---|---|---|---|---|
| [spec-kit](https://github.com/github/spec-kit) | 149,315 | 2026-11-11 | MIT | Slash commands from a project constitution through specify, plan, tasks and implement. |
| [OpenSpec](https://github.com/Fission-AI/OpenSpec) | 74,615 | 2026-11-11 | MIT | Change proposals under `openspec/changes/`. Archiving a change moves it to `openspec/changes/archive/` and updates the specs. |

Working plans for the task in progress (count read on 2026-11-17):

| Project | Stars | Last push | License | Notes |
|---|---|---|---|---|
| [planning-with-files](https://github.com/OthmanAdi/planning-with-files) | 28,110 | 2026-11-11 | MIT | Three Markdown files per task (`task_plan.md`, `findings.md`, `progress.md`) in the project root, or under `.planning/<date>-<slug>/` for parallel tasks. Hooks put the plan back into context at each turn and after `/clear` or compaction. An opt-in gate holds the Stop while a phase is `in_progress`, and an opt-in SHA-256 lock refuses a plan that changed. Plugins for Claude Code, Codex, Pi, Hermes and OpenCode, among others. |

Notes on this category:

- **Status is declared.** In the READMEs read, an agent or a person writes each
  item's status, and none describes checking it against commits or session
  events. The nearest tool in this survey is brain0's drift check of declared
  against actual changes (category 4). planning-with-files' Stop gate reads the
  phase status the agent wrote and its own ledger of phase transitions.
  The entries added on 2026-12-30 are the same: roadmap's README rules out
  reading commits to change issue state, and Trail's comparison of seven
  agent trackers describes none that sets status from commits.
- **A working plan is not a record.** planning-with-files gitignores its files
  by default and archives nothing on its own: the next task overwrites the root
  plan. Its README calls the problem planning continuity, not retrieval, and
  its automatic path reads no transcript store. Its recovery figure (5.0 turns
  to resume after a hard stop, against 13.3 without the files) is the author's
  own measurement.
- **Boards that run the agents**, such as vibe-kanban, are in category 5.
- **Outside this section:** general trackers that predate coding agents
  ([Plane](https://github.com/makeplane/plane), 62,294;
  [Huly](https://github.com/hcengineering/platform), 28,091) and hosted ones.
  Linear's changelog lists
  [Linear Agent](https://linear.app/changelog/2026-03-24-introducing-linear-agent)
  on 2026-03-24 and
  [coding sessions](https://linear.app/changelog/2026-06-11-coding-sessions) on
  2026-06-11, and Atlassian publishes an
  [MCP server](https://github.com/atlassian/atlassian-mcp-server) (1,153) for
  Jira and Confluence.

## 7. Procedures: runbooks and operations

These tools hold how a recurring job is done: a release, a deploy, a store
submission, a morning check. A person or an agent runs the steps, and some
tools keep a record of each run. Counts in this section were read from the
GitHub API on 2026-11-11, and the notes come from each project's README unless
a row quotes the repository description.

Markdown that runs:

| Project | Stars | Last push | License | Notes |
|---|---|---|---|---|
| [Atuin Desktop](https://github.com/atuinsh/desktop) | 2,447 | 2026-04-29 | Apache-2.0 | Runbooks with terminal, database and HTTP blocks and Jinja-style templating; local-first, with sync through Atuin Hub. Lists release checklists among its uses. GitHub marks the repository archived. |
| [runme](https://github.com/runmedev/runme) | 2,209 | 2026-11-11 | Apache-2.0 | Runs the fenced code blocks of a Markdown file, each by name (`runme run <name>`). A [VS Code extension](https://github.com/runmedev/vscode-runme) (218) shows the file as a notebook. |
| [runbooks](https://github.com/gruntwork-io/runbooks) | 35 | 2026-11-11 | MPL-2.0 | Electron app for MDX runbooks. Runs commands on the local machine, limited to the commands and scripts that are part of the runbook. The README says it has one author and no peer review yet. |
| [Runbook.md](https://github.com/kjkuan/Runbook.md) | 32 | 2026-11-09 | BSD-2-Clause | "Write Bash executable runbooks in Markdown." |

Gradual automation, where each step starts as an instruction to a person and
is automated one step at a time:

| Project | Stars | Last push | License | Notes |
|---|---|---|---|---|
| [runbook](https://github.com/braintree/runbook) | 769 | 2023-08-24 | MIT | Ruby DSL. View mode exports a runbook as Markdown and run mode executes it. State is saved at each step, so a failed run resumes; noop mode shows what a run would do. |
| [donothing](https://github.com/danslimmon/donothing) | 97 | 2021-05-24 | None stated | "do-nothing scripting framework", from the author of the do-nothing scripting essay. |
| [autopilot](https://github.com/StencilFrame/autopilot) | 39 | 2026-10-19 | Apache-2.0 | Runbook steps are manual at first and are automated one at a time; credits do-nothing scripting. |

Procedures with a run record, written for agent work:

| Project | Stars | Last push | License | Notes |
|---|---|---|---|---|
| [agentic-sop-to-work](https://github.com/s0912758806p/agentic-sop-to-work) | 211 | 2026-10-30 | MIT | Claude Code plugin that turns a written procedure into a flow. `run.py --plan` refuses a flow with a dead end or an endless loop before anything runs. One tool per step, optional code gates on a step's output, capped retries, and output marked as a draft. |
| [opensop](https://github.com/opensop/opensop) | 13 | 2026-11-11 | Apache-2.0 | One JSON file per process. A step is a shell command, a model call or an approval. Each run has a folder with `manifest.json`, an append-only `audit.jsonl` and `context.json`, so another agent or a person can continue it. Needs bash and jq. |
| [rundown](https://github.com/tobyhede/rundown) | 10 | 2026-11-03 | MIT | `.runbook.md` files compiled to XState state machines. Run state persists, so a run continues after the agent's context is cleared. Commands outside an allowlist need confirmation. |
| [runsheets](https://github.com/MadBomber/runsheets) | 1 | 2026-10-15 | MIT | Serves a Markdown runbook as a local web page with a Run button on marked commands. Records each command, its output, exit status and timing, and the operator's acknowledgement of manual steps. Describes itself as a proof of concept. |

App release operations:

| Project | Stars | Last push | License | Notes |
|---|---|---|---|---|
| [App-Store-Connect-CLI](https://github.com/rorkai/App-Store-Connect-CLI) (`asc`) | 8,330 | 2026-11-11 | MIT | CLI for the App Store Connect API: TestFlight, builds, submissions, signing and metadata. Authenticates with an App Store Connect API key. |
| [app-store-connect-cli-skills](https://github.com/rorkai/app-store-connect-cli-skills) | 1,132 | 2026-11-07 | MIT | 25 agent skills for `asc`, with Claude Code and Codex plugin manifests. Community-maintained and unofficial. |
| [app-store-compliance](https://github.com/mjmirza/app-store-compliance) | 424 | 2026-11-07 | OpenRoots Agent License 2.3 | App Store and Google Play rejection patterns, each mapped to a guideline. A bash guard scans a project and ends with `BLOCKED`, `CLEAR` or `NOT CHECKED`; it can be installed as a hook ahead of submit commands. |
| [The-Last-Mile](https://github.com/namedtoaster/The-Last-Mile) | 39 | 2026-11-09 | MIT | Claude Code plugin whose `/ship` command covers project detection, a rejection check and store submission. |

Operations suites for a one-person company:

| Project | Stars | Last push | License | Notes |
|---|---|---|---|---|
| [FounderOS](https://github.com/Bennettxai/FounderOS) | 1,408 | 2026-11-09 | MIT | Next.js app on local SQLite: clients, inbox, social accounts, finances, a knowledge base and a roster of agents. |
| [ai-employees](https://github.com/markfulton/ai-employees) | 891 | 2026-11-07 | MIT | Eight business roles, each a folder of scheduled routines (60 in all) that an agent runs on the owner's machine. |
| [claude-ops](https://github.com/Lifecycle-Innovations-Limited/claude-ops) | 551 | 2026-11-10 | MIT | Claude Code plugin with a morning briefing across infrastructure, CI, inbox, pull requests, sprint and revenue. |
| [founders-os](https://github.com/OurThinkTank/founders-os) | 21 | 2026-11-03 | MIT | MCP server on Supabase with 94 tools: CRM, tasks with dependencies, playbooks that fan out to tasks, a double-entry ledger, memory and an audit log. |

Notes on this category:

- **A run record is kept by the tool that ran the steps.** opensop, rundown,
  runsheets and braintree's runbook each store their own run state. None of
  the READMEs read describes checking a run against commits or session events.
- **The suites cover client records, inbox, marketing and revenue.** In the
  README sections read, founders-os is the one that lists tasks with
  dependencies.
- **Outside this section:** job schedulers and workflow engines
  ([n8n](https://github.com/n8n-io/n8n), 210,213;
  [Kestra](https://github.com/kestra-io/kestra), 30,205;
  [Windmill](https://github.com/windmill-labs/windmill), 18,531;
  [StackStorm](https://github.com/StackStorm/st2), 6,560;
  [Rundeck](https://github.com/rundeck/rundeck), 6,373), incident tooling
  for on-call teams such as
  [robusta](https://github.com/robusta-dev/robusta) (3,140), and
  [fastlane](https://github.com/fastlane/fastlane) (42,386), which predates
  coding agents.

## Platform features

### Anthropic: Claude Code

| Feature | Since | What it covers | Overlap with SC |
|---|---|---|---|
| [Auto memory](https://code.claude.com/docs/en/memory) | Shared across worktrees since v2.1.63 | Agent-written notes, per repository, shared across worktrees | Category 1. Makes worktree attribution commodity |
| CLAUDE.md, or AGENTS.md when a project has no CLAUDE.md | AGENTS.md since v2.1.277 | Hand-written instructions | None; SC indexes and does not replace them |
| Memory stores | Team stores (`CLAUDE_MEMORY_STORES`) by v2.1.172. Managed Agents memory stores in public beta from 2026-04-23 ([SD Times](https://sdtimes.com/ai/anthropic-adds-memory-to-claude-managed-agents/)) | Shared and team memory | Category 1 |
| [Agent view](https://code.claude.com/docs/en/agent-view) | v2.1.139 (research preview); `claude agents --json` v2.1.145 | Live list of sessions, with state and PR labels | Category 5 |
| Cross-session `SendMessage` / `ListAgents` | Same machine by v2.1.162; across machines v2.1.224 | Sessions discover and message each other | Category 5; overlaps `/standup`'s roster |
| `/insights` | Early 2026 (third-party reports); auto-mode recommendation v2.1.281 | LLM-written analysis of session history | Category 3 |
| [`/auto-mode-setup`](https://code.claude.com/docs/en/auto-mode-config) | Documented; not named in the public changelog | Drafts `autoMode.environment` from git remotes, the hosts, buckets and commands of recent sessions, and optionally shell history | Replaces most of `/trustmap` |
| 30-day transcript cleanup | Default; referenced in v2.1.181 and v2.1.248 | Session transcripts are deleted after 30 days | SC keeps its own event record, which outlives it |
| [Resume picker](https://code.claude.com/docs/en/sessions) | | Searches titles and PR URLs, not message bodies | Small |

### OpenAI: Codex and ChatGPT

| Feature | Since | What it covers |
|---|---|---|
| [Codex memories](https://learn.chatgpt.com/docs/customization/memories) | Preview around 2026-04; off by default | Background memory files written by LLM extraction from idle chats (`extract_model`, `consolidation_model`) |
| Chronicle | 2026-04-20 | Built memories from screenshots on the Mac ([The Next Web](https://thenextweb.com/news/openai-codex-chronicle-screen-context-mac)). Replaced by Computer History |
| Computer History | 2026-08-13 | A Mac activity timeline from accessibility events, shared by ChatGPT and Codex ([TechRepublic](https://www.techrepublic.com/article/ews-openai-computer-history-chatgpt-mac-activity/)) |

### Cursor

Cursor removed its memories UI in 2.1.x and offers an export to `.mdc` rules
([forum](https://forum.cursor.com/t/are-my-memories-gone/144057)).

## How SC compares

| What you want to do | Session Cartographer | Related tools |
|---|---|---|
| Recall earlier work across agents | Hooks in Claude Code and Codex and a read-only Hermes adapter record raw events locally, with no LLM at capture; BM25 and semantic search fused with RRF | claude-mem (an LLM observer, about 15 hosts), agentmemory, deja-vu (42 harnesses), cass, Funes |
| Count what happened | [Facts](FACTS.md): census, tempo and delta, each count carrying sample `event_id`s; delta follows log arrival order, so backfilled history does not read as new | cass `timeline --json` and `--aggregate`; Claude Code `/insights` (an LLM-written report) |
| See whether recall gets used | Each served result joins to its use mark by `(call_id, event_id)` ([`recall-join.js`](../scripts/recall-join.js)) | [deja-vu `stats --impact`](https://github.com/vshulcz/deja-vu/blob/main/cmd/deja/stats_impact.go) infers use from later transcripts; [mem0](https://github.com/mem0ai/mem0) has a feedback API |
| Know who else is working | `/standup`: live sessions, files two sessions both edit, the session behind a commit | [Entire](https://github.com/entireio/cli), [git-ai](https://github.com/git-ai-project/git-ai), [mcp_agent_mail](https://github.com/Dicklesworthstone/mcp_agent_mail), [claude-context-sync](https://www.npmjs.com/package/claude-context-sync), Claude Code agent view |
| Review a day's work | Day digest that checks each logged commit against git: landed, moved, rewritten or missing | [brain0](https://github.com/Brain0-ai/brain0) `today` and its drift check |
| Watch where a session's calls go | [The flow map](FLOW_MAP.md): a ring of stations with the route between them in order, live beside the chat and as a replay of any recorded Claude Code or Codex session | [lot-map](https://github.com/alexeyw/lot-map) (live, Claude Code; the flow map's origin), [agenttrail](https://github.com/sodiumsun/agenttrail), [tracecrate](https://github.com/FankChen/tracecrate) |
| Review one session's changes | Memory Desk diffs bounded by the session's commits | Entire checkpoints, brain0 per-prompt diffs, [Tessera](https://github.com/horang-labs/tessera) |
| Configure auto mode from real usage | `/trustmap`, weighted by use across Claude Code and Codex, re-runnable as a delta | Claude Code [`/auto-mode-setup`](https://code.claude.com/docs/en/auto-mode-config) |
| Carry planned work forward | `/wrapup` records `unresolved[]`, and the opt-in start note shows the newest one for the project. No dependencies, priorities or status | [beads](https://github.com/gastownhall/beads), [Backlog.md](https://github.com/MrLesk/Backlog.md), [Storybloq](https://github.com/Storybloq/storybloq), [plandb](https://github.com/Agent-Field/plandb), [OpenSpec](https://github.com/Fission-AI/OpenSpec) |
| Run a repeatable procedure | Skills such as `/wrapup` are written procedures, and `/wrapup` returns a receipt for its own write. No runbook format and no per-step record of a run | [runme](https://github.com/runmedev/runme), [opensop](https://github.com/opensop/opensop), [rundown](https://github.com/tobyhede/rundown), [runsheets](https://github.com/MadBomber/runsheets), [App-Store-Connect-CLI](https://github.com/rorkai/App-Store-Connect-CLI) |

## Sources

- Star counts and push dates: the GitHub API, read 2026-10-17 03:23 UTC.
- Categories 6 and 7: the GitHub API, read 2026-11-11. Projects were found
  with `gh search repos` keyword and topic queries, so projects under about 100
  stars are under-covered. Category 7 keeps nine projects under 100 stars
  where they are the examples of a shape, such as the tools that keep a run
  record. Notes come from each README, and license names from each
  LICENSE file where GitHub reports no SPDX id.
- Added 2026-12-30: SpecStory, capcom, roadmap and slips from the GitHub API
  and each README; Trail from the npm registry and its vendor-written
  comparison article. None was installed.
- Platform features: the vendors' docs and the Claude Code changelog.
- Project details: each project's repository and docs; claude-mem at `b6f9742`
  and agentmemory at `6a182c4`. No third-party code was run, so runtime
  behaviour and retrieval quality were not measured.
- Not covered: low-star projects, and the memory features of Windsurf, Cline,
  Copilot, Gemini CLI and Antigravity.

## References

- [Claude Code memory docs](https://code.claude.com/docs/en/memory),
  [agent view](https://code.claude.com/docs/en/agent-view),
  [auto mode config](https://code.claude.com/docs/en/auto-mode-config),
  [changelog](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md)
- [LongMemEval](https://arxiv.org/abs/2410.10813) (Wu et al.) and its
  [retrieval metrics script](https://github.com/xiaowu0162/LongMemEval/blob/main/src/evaluation/print_retrieval_metrics.py)
- [Fixing Claude Code's amnesia](https://blog.fsck.com/2025/10/23/episodic-memory/):
  Jesse Vincent on building episodic-memory
- [Session Bridge origin story](https://blog.shreyaspatil.dev/session-bridge-i-made-two-claude-code-sessions-talk-to-each-other):
  Shreyas Patil
- [Feature request: persistent memory](https://github.com/anthropics/claude-code/issues/14227)
  and [episodic vs procedural memory](https://github.com/anthropics/claude-code/issues/8209):
  community discussion
