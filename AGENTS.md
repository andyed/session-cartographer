# Session Cartographer — development guidance

Hooks produce the event corpus. Recall, facts, the Explorer, indexing and
diagnostics are independent readers or producers with explicit ownership.
`AGENTS.md` owns the guide; `CLAUDE.md` is a byte-identical regular-file mirror
so both providers can read it on hosts without usable Git symlinks. A parity
test prevents drift; update both files together.
Detailed rationale and historical measurements live in `docs/agent/`.

## Orient and retrieve only what the task needs

- Read workspace guidance, inspect the branch and dirty state, and preserve
  concurrent work. Use standup before shared edits; recent events do not prove
  process liveness. Re-read contested files in their actual worktree.
- For prior decisions, fixes or technical context, use recall → get → inspect
  the transcript/current source → mark_used only for evidence actually applied.
  Missing results are a coverage gap; a past assistant claim is not verification.
  Do not invent session IDs or use marks to repair telemetry. Skip recall for
  self-contained tasks. `/remember --project <name>` orients without a query.
- Run `node scripts/docs-list.mjs "<task words>"` for a bounded route list.
  `--json` returns source paths, summaries, read triggers and byte sizes;
  `--check` validates metadata. Coverage is curated: use `rg` for an unindexed
  topic. Open the selected owner before editing; the route is not its contents.
- Before comparing products, check `fieldnotes known "<name or URL>"` and
  `fieldnotes digest` when available. The [coordination record](competitive/agent-coordination/README.md)
  holds source observations. Append dated reads and derive counts with
  `fieldnotes counts`. The [landscape survey](docs/landscape-survey.md)
  covers the wider field.
- `/carto` opens the Explorer for the human; don't scrape it as an agent tool.
  Use `/wrapup` for strategic session preservation. `/trustmap` derives proposed
  environment entries from recorded usage; it is not permission to run them.

| Before changing… | Required reading |
|---|---|
| Module ownership or plugin/source layout | [Project map](docs/agent/PROJECT_MAP.md) |
| Hooks, JSONL writers, ingestion or checkpoints | [Capture contracts](docs/agent/INGESTION.md), [log schemas](docs/LOG_SCHEMAS.md) |
| BM25/RRF, semantic search, decay, scope or time windows | [Retrieval contracts](docs/agent/RETRIEVAL.md), [scoring](docs/SCORING.md) |
| Session/project identity, transcripts or provider adapters | [Identity/providers](docs/agent/IDENTITY_PROVIDERS.md), [compressed rollouts](docs/COMPRESSED_ROLLOUTS.md) |
| Recall use, attribution, facts or derived profiles | [Telemetry/facts](docs/agent/TELEMETRY_FACTS.md), [MCP attribution](docs/MCP_CALL_ATTRIBUTION.md) |
| MCP schema, client setup or installation | [MCP](docs/MCP.md), [setup](docs/SETUP.md), [release/install](docs/RELEASE_INSTALL.md) |
| Turbo transport, timeouts or CLI output | [Operations](docs/agent/OPERATIONS.md), [Turbo](docs/TURBO_MODE_SPEC.md) |
| Explorer routes, files, images or rendering | [Explorer contracts](docs/agent/EXPLORER.md) |
| Interaction or artifact presentation | [Interaction guide](docs/INTERACTION_STYLE_GUIDE.md), [UI guards](docs/UI_REVIEW_GUARDS.md) |
| Tests or validation claims | [Testing](docs/TESTING.md), [fixture isolation](docs/agent/TESTING.md) |
| Routing, evaluation or neighboring tools | [Routing contract](docs/CONTEXT_ROUTING.md), [practice integration](docs/CODING_PRACTICE.md) |

## Invariants: capture, identity and privacy

- **One source of each fact.** Keep root scripts and their existing plugin
  distribution mirrors in sync. Preserve both provider hook manifests;
  Codex excludes Claude-only events. Never write hook-trust approvals yourself.
- **Keep the corpus reachable.** New event writers use `event_id`, `timestamp`,
  searchable `summary`, one of the five searched logs, and `index-event.sh`.
  Those logs are changelog, research, session-milestones, tool-use and
  prompt-history JSONL. Prompt history is derived; never write Claude's history.
- **Single-line, atomic JSONL.** Flatten summary newlines/tabs before writing.
  Use `cartographer_append` in shell, `appendJsonl` in Node, and
  `snapshotJsonl`/`replaceJsonl` for rewrites. Never hand-roll buffered appends,
  truncate-and-write or plain rename over a live log. Preserve concurrent tails,
  deduplicate by event ID, count malformed rows, and back up enrichment inputs.
- **Keep hot hooks bounded.** One jq payload parse, existing batched awk facts,
  byte cuts under `LC_ALL=C`; no Python dependency or graph build on the hot path.
  Preserve the golden capture deliberately; don't replace expected rows with
  new output merely to pass tests. Index failures remain recorded and must not
  advance a backfill checkpoint; novelty rejection is distinct from indexing.
- **Use canonical identity helpers.** `sentinels.js` owns unresolved values;
  don't group `unknown`, empty or null as one actor. `cartographer_project()`
  resolves Git's common directory, including worktrees. `edit-paths.js` parses
  summaries; each consumer supplies its own appropriately confined resolver.
- **Read the resolved session chain:** `CARTOGRAPHER_SESSION_ID` →
  `CLAUDE_SESSION_ID` → `CLAUDE_CODE_SESSION_ID` → `CODEX_SESSION_ID`.
  `HERMES_SESSION_ID` may infer provider but must not activate session identity
  or delta serving. Wrappers opt in explicitly.
- **Resolve transcripts across stores and compression.** Use
  `resolve-transcript.sh`, `listCodexRollouts` and `transcript-file.js` for live,
  archived, plain and `.jsonl.zst` inputs. Report unreadable/missing records;
  never parse compressed bytes as text or checkpoint an unreadable rollout.
- **Hermes requires its user's policy.** Read SQLite without mutation; preserve
  session-level exclusion versus line-level redaction, omit cron prompts/tool
  results, retain type-specific novelty gates and single-shot qualification.
  Read its adapter contract before editing. Do not infer helper-thread parents
  from time adjacency; fold short sessions without deleting their counts.
- **Private and derived data stay so.** `.carto/` and project-families remain
  ignored by default. Profiles are rebuilt, never hand-authored. Trust digests
  emit identifiers/hosts, never full commands or secrets. Preserve author and
  non-project filters. Startup handoffs use `unresolved[]`, parsed timestamps
  and the existing trial gate, not a parallel open-thread store.

## Invariants: search and evidence

- **Preserve both search paths.** CLI BM25 stays dependency-free awk; the API
  has a separate JS scorer. Turn grouping is ingestion work, never per-query.
  Transcripts compete equally in RRF. Keep the field fallback chain
  `summary → description → prompt → url → query → event_id → milestone`.
  Use `LC_ALL=C`, batched `find -exec grep {} +`, and `rg` for exact fetch when
  available. Don't assume CLI/API IDF, duplicate-credit or timestamp parity.
- **Bound before truncation.** Time/project filters apply at each source before
  ranking limits. Awk's first-pass IDF pool stays intact. Compare timestamps
  chronologically; retain semantic client backstops. `projectMatcher` owns
  case-insensitive substring/family scope; Qdrant equality is not that scope.
- **Do not casually tune ranking.** Relevance trim precedes age weighting;
  named-record decay exemptions/lift require known-item, recency and topical
  evaluation. Use existing truth scoring and preserve both implementations.
  `qdrant-collection.js` owns project/timestamp indexes and bootstrap/backoff.
- **Telemetry is append-only and exact.** Call/event IDs, purpose, provider and
  session provenance join served/fetched/used records. Fetch is not use; use
  marks are not proof of correct application. Legacy inference stays opt-in
  and report-only. `buildRecallIndex` owns the join. Sessionless attribution
  stays beside raw fields and requires a complete scan with a unique rollout
  mint, never text occurrence or an echoed call ID. Never rewrite the ledger
  or invent a corrective use that counts twice.
- **Facts and ranking answer different questions.** Facts use existing folds,
  carry fetchable sample IDs and write no telemetry. Do not present ranked
  search as a census. Add indexes only after measuring the fold. Delta is a
  log-position cursor with boundary hashes, not a timestamp; rewritten sources
  are stale. Daily z-scores retain status and never score the incomplete day.
- **Turbo is one optional, provider-neutral preference.** Awareness is guidance,
  not unconditional startup recall. An HTTP rejection or client timeout is not
  an outage: retry through the spool only when the service is unreachable.
  Keep explicit opt-in boundaries and fallback/error semantics. CLI stdout
  must drain before exit; prefer falling off the module after writes.

## Invariants: Explorer and interaction

- Bind listeners to **127.0.0.1**, retain Host/Origin/Sec-Fetch-Site guards,
  traversal confinement and corpus URL allowlists. Render corpus Markdown as
  elements, not raw HTML; a new HTML path needs sanitization. Qdrant stays
  behind the API with CORS off and authenticated clients via `qdrant-auth`.
  Keys and generated config stay mode 600. Ports: API 2526, UI 2527, Qdrant 6333,
  embeddings 8890.
- Never open a corpus-named file on the Explorer main thread. Use the shared
  guarded inspector/workers, preserve stalls/refusals, and only serve its
  approved `openPath`. Protected copies retain provenance; Explorer cannot
  manufacture copies it cannot read. Keep cache disposal and guarded route gates.
- The image wall uses pinned Wunderkammer, its collection validator and facet
  contract; don't fork it or collide clip field names. Every view retains
  provider identity via shared attribution/palette logic and parity tests.
- Show useful artifacts, documents, diffs, findings and failures—not raw JSON,
  tool envelopes or prettier transcript dumps. Keep raw evidence for provenance
  and export. Group related records around the reviewed object; retain retries,
  errors, exact source navigation and unresolved evidence.
- Omit empty optional categories; counts describe the displayed collection.
  One timestamp is not a duration and a command is not proof of its outcome.
  File-review diffs use the session's bounded commits, not generic `git diff HEAD`.
- Read the interaction guide before changing a flow. Use stable native targets,
  accessible labels, 44px hit areas, readable-text contrast of at least 8:1 and
  complete journey checks. Test absent/sparse/mixed states and the repeated-copy
  guard (at most 5% excess interface words); do not game it with hidden content
  or filler. Artifact tests do not establish human comprehension or acceptance.
- Diff-shape terms remain bootstrap, construct, surgical and rework.

## Validate and finish

Read `docs/TESTING.md` before writing tests. Assert composition, provenance,
failure coverage and an independent count where relevant, not merely success.
Unset inherited session IDs, use `withoutTrialGates`, pin fixture semantic
retrieval off before imports and isolate corpora/config from live data.
Use Node 22 for public CI parity. CPU suites go to BIGFU with a realistic
timeout; follow workspace fallback rules. Browser/GPU and Mac-specific checks
stay local. No MCP browser testing: use the checked-in harness and visual review.
`tests/private/` is optional and cannot be a fresh-clone prerequisite.

Keep one task worktree under the workspace's managed directory, created with
`scripts/worktree-new.js` (`--item <id>`, or `--scratch --expires <when>`);
dependencies may link only to the canonical checkout. Preserve original commits, commit
scoped work, and remove the clean tree after landing. Do not publish or install
without the task's authorization. Reconcile the owning roadmap at wrapup where
one exists; Roadmaip intent, Cartographer history, Muriel design evaluation and
Science Agent verification remain separate owners. Their route outputs are
optional inputs, not permission to infer delivery or create another state store.
This repo's own plan is `roadmap.toml`: backlog additions are items there,
with TODO.md holding the detail under each.
