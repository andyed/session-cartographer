## Archival recall is buried by recency weighting

**Working plan: [docs/ARCHIVAL_RECALL.md](docs/ARCHIVAL_RECALL.md)** (2026-09-24) — frecency over own activity, query-aware decay, and the age-curve measurement that gates both.

Evidence gathered 2026-09-07 while adding the prompt-history source.

A near-exact text match on a January prompt ranks **1st in its own source
ladder** (verified directly against `bm25-search.awk`) and still does not appear
in an unscoped result set on either engine. Two effects compound:

- Ebbinghaus decay at `CARTOGRAPHER_DECAY_LAMBDA=0.001` (~30-day half-life):
  `exp(-0.001 * 5687h) = 0.0034` for a 237-day-old record versus ~0.98 for a
  recent one — a ~290x handicap before relevance is considered.
- Promote-on-reuse resets an item's effective age to its last access, so a
  recently touched row gets a further ~50x over an untouched contemporary, and
  the 10%-of-top-score noise trim then cuts everything below it. Observed: a
  173-item in-window pool collapsing to 2 results.

Scoping with `--since`/`--before` reaches the archive correctly (prompts rank
1-4), so the material is not lost — only unreachable by default.

A decay floor was tried and reverted: at 0.02 it left a 50x age handicap, did
not change the observed outcome, and is a global ranking change that should not
ship on a guess. The right fix needs a measured cohort — the truth-query
fixtures plus live exact-use data — not another constant chosen by eye.

# Session Cartographer — TODO

The plan of record is [roadmap.toml](roadmap.toml) (since 2026-11-23): one item
per checkbox below, under a parent item per section. Add new work there first;
this file keeps the detail, evidence and settled notes under each item. View it
with `node ../roadmaip/src/cli.mjs view --roadmap roadmap.toml`.

## Recall: per-query opt-in for an excluded producer (added 2026-12-09)

Roadmap: `recall-producer-opt-in`. Andy turned on `recall.exclude_providers =
["hermes"]` for day-to-day recall, and asked for an opt-in.

- **Shape.** `--include-provider hermes` (or `all`) on `cartographer-search.sh`;
  an `include_providers` field on the Turbo `/api/recall` request and the MCP
  `recall` tool. The per-call list subtracts from the configured exclusion; it
  never adds one the config lacks.
- **Turbo today ignores the caller's environment.** It reads the config per
  query, so `CARTOGRAPHER_EXCLUDE_PROVIDERS=` on a CLI call only affects the
  portable path. The opt-in has to travel in the request.
- **Say what was left out.** A FrakBot query with Hermes excluded returns
  Claude and Codex wrapups about FrakBot, which read like a complete answer.
  Report the excluded count (keyword hits plus semantic points) once per
  result set, as the facets do, so the agent can ask again with the opt-in.
- **Record it.** Add `excluded_providers` and the excluded count to the
  search-call row; the abandonment probe and hit-rate reports should treat a
  call whose answer was excluded as its own case, not a miss.
- **Possible trigger.** A query whose project scope is `frakbot`, or that names
  Hermes, molts or FrakBot, could opt in by itself. Measure before adding it:
  the replay showed Hermes rows filling the page exactly on those queries.

## Retrieval bake-off on real recall misses (added 2026-12-10)

Roadmap: `recall-miss-retrieval-bakeoff`. The harness is
`scripts/bakeoff-recall-misses.js`.

- **Arms.** All three run the shipped in-process engine with every ranking
  stage; only the leg differs. `bm25` is the keyword ladders only, `vectors`
  is the Qdrant leg only, and `fusion` is both, fused by RRF.
- **Replay.** Each case is replayed as of its call: both clocks (`Date.now()`
  and a bare `new Date()`) are rewound, results are bounded to the call time,
  and the access ledger is cut to rows from before the call.
- **Windows.** `issued` uses the call's own filters, `open` the query alone,
  and `today` today's corpus.
- **Scoring.** A record scores if it belongs to a labeled target session and
  is not a lookup: a `/remember` or recall invocation, a recall echo, or a
  Cartographer search command.
- **Baseline (2026-12-10, 10 cases), hit@5:**

  | window | bm25 | vectors | fusion |
  |---|---|---|---|
  | issued | 3 | 5 | 5 |
  | open | 4 | 4 | 5 |
  | today | 1 | 1 | 1 |

  - BM25's losses are paraphrase and misspelling.
  - One miss was project attribution: the call's project scope excluded the
    target sessions, which are filed under the workspace root. The query
    alone finds them.
  - Two cases fail every arm. In one the query's wording never meets the
    session's. The other is a sparsely indexed decision session.
- **Before reading these as gains over the original calls.**
  - One labeled "miss" served its target at rank 1 and was not recognised by
    the agent. That is a presentation failure, not a retrieval one.
  - Two original calls ran on the portable CLI, not the in-process engine.
  - One original call had semantic available and missed, but replays at
    rank 1. Either it was indexed after the call or ranking changed since.
    `retro-index-progress` records transcript mtime, not index time, so this
    cannot be told apart yet.
- **Tuning arm 1 (2026-12-10 evening): semantic ladder weight 2.** Branch
  `feat/bakeoff-semantic-weight` adds `CARTOGRAPHER_RRF_SEMANTIC_WEIGHT`
  (default 1, the shipped fusion) and a `fusion-sw2` arm to the harness, run
  beside a rerun of the three baseline arms.

  | window | fusion | fusion-sw2 |
  |---|---|---|
  | issued | 6 · 0.375 | 5 · 0.435 |
  | open | 5 · 0.386 | 4 · 0.421 |
  | today | 1 · 0.100 | 1 · 0.103 |

  - It moves D to rank 1 and drops C out of the top five (issued 4 → 10).
    A one-case trade on ten cases is noise: not adopted.
  - The rerun baseline drifted since the morning (fusion issued 5 → 6; G
    `navares` fell out of the top 50). The replay corpus is live, so every
    arm must rerun its baseline in the same run.
  - Harness and knob landed on main in f8101f0 (2026-12-10).

## Antigravity provider support (added 2026-11-25)

Phased integration of Google Antigravity onto Session Cartographer's shared
memory plane without breaking Claude Code or Codex installs.

- **[x] Milestone 1: Read-only Antigravity plugin, MCP config, and identity** (2026-11-25, `0.9.1`). Ships `.antigravity-plugin/plugin.json`, plugin-root `mcp_config.json` (`${PLUGIN_ROOT}/scripts/cartographer-mcp.js`), `ANTIGRAVITY_CONVERSATION_ID` in the canonical session chain, `provider: "antigravity"` attribution (env + MCP `clientInfo`), Explorer `AgentBadge` (`#9ecbff`), and test harness env scrubbing. No plugin-root `hooks.json` yet.
- **[x] Milestone 2: Antigravity live hook capture bridge and root `hooks.json`** (2026-11-25, `0.10.0`). Ships plugin-root `hooks.json` and `hooks/antigravity-hook-bridge.cjs` translating camelCase payloads/tool names to snake_case hooks and strict Antigravity stdout JSON (`{"decision":"allow"}`, `{}`, `injectSteps`), deduplicating `PreInvocation` mid-turn steps, logging `Stop` milestones, and detecting `*/.gemini/antigravity*/brain/*` paths in `common.sh`.
- **[x] Milestone 3: Antigravity transcript indexing, Explorer viewer, and optional SQLite backfill** (2026-11-25, `0.10.0`). Ships `scripts/antigravity-transcript-to-turns.awk`, `scripts/antigravity-source.js`, `CARTOGRAPHER_ANTIGRAVITY_TRANSCRIPTS_DIR` across `resolve-transcript.sh`, `retro-index.sh`, `catch-up-transcripts.sh`, `cartographer-search.sh --transcript`, and `explorer/server/transcripts.js`, plus Explorer `transcript-evidence.js`, `memory-transcript.js`, `flowmap.js` replay, and `standup-silence.js` subagent folding.

## Cross-agent notes between live sessions (added 2026-11-26)

Andy: "Is comms with AGY something we could enable in session cartographer?"
and "generally can we make standup enable comms between all 3 model
environements?" Roadmap item `cross-agent-notes`.

- **[x] Mailbox and `tell` tool** (branch `feat/tell-mailbox`). `scripts/mailbox.js`
  owns the store under `.carto/mailbox/`; the MCP `tell(to, note)` tool checks
  the recipient against standup's roster before writing. Design notes in
  [MCP.md](docs/MCP.md) ("Tell").
- **[x] Delivery hook for all three providers.** `deliver-notes-on-prompt.sh`
  on UserPromptSubmit (Claude Code, Codex) and PreInvocation (Antigravity,
  through the bridge). The no-note path is one bash glob.
- **[x] Standup shows notes waiting** per session (text and `notes_waiting` in JSON).
- **[ ] Live check in each provider** after the plugin is reinstalled: a note
  from Claude to a real Codex and Antigravity session and back. Not run; the
  tests drive the hook with each provider's payload shape.
- **[ ] Antigravity push.** `agentapi send-message` would wake an idle
  Antigravity conversation, but only a caller inside Antigravity has the
  address and CSRF token. Possible later: an Antigravity sender pushes to an
  Antigravity recipient from its own environment.

## Gardener: a periodic reconciliation pass (added 2026-11-18, needs planning)

Andy: "backlog the gardener, that needs some planning." The idea comes from
[agent-session-memory](https://github.com/Atreyu8/agent-session-memory)
(PROMPT.md, Phase 4): a scheduled agent reads what merged and what sessions
concluded since its last run, rewrites a status page, files decisions, and opens
one docs-only PR. It proposes; the human decides. Carto already holds its
inputs: wrapups with `decisions[]`, `unresolved[]`, `gotchas[]` and
`open_questions[]`, commits, `/investigate` hypotheses, and per-project
`roadmap.toml` plans.

- **[ ] Decide what it writes, and where.** Carto has no status page. Options:
  a per-project report only (read, never written into repos); proposals against
  the owning `roadmap.toml` (Roadmaip owns intent, so a PR there, not a carto
  state store); or a `.carto/` derived page like `profile.md`.
- **[ ] Reconciliation findings, the part nothing does today.** Two sessions
  that concluded opposite things; a wrapup decision no commit carries
  (`unverified`); a `/investigate` hypothesis left open after its fix landed;
  Next items repeated across three or more wrapups without progress. Summarize
  both sides with session ids and pick no winner.
- **[ ] Window tracking.** The window starts where the last *landed* pass said
  its window ended, read from a marker in that pass's output (for a PR:
  `<!-- gardener-window-end: <ISO> -->` in the body), never from its merge
  time, so a review that waits days loses no days. Without a marker, fall back
  to the PR's opening time and warn. Put the window logic in one tested
  function. `wrapup-coverage.js` applies the same rule to wrapups
  (`window.end`, 2026-11-18).
- **[ ] Guard and scheduling.** Stop when the previous pass's PR is still open;
  run in its own clean worktree; decide between a Hermes cron, launchd and a
  desktop scheduled task, and what makes it miss a week.
- **[ ] Coverage cross-check.** List material sessions in the window that left
  no wrapup, or whose work ran past their wrapup's window (`rewrap`).

## Self-serve recall dogfood (2026-10-20)

- **[ ] Evaluate bounded expanded MCP recall.** Compare `detail: "compact"`
  with `detail: "expanded"` on comparable real tasks. The expanded arm quotes
  query-focused indexed text for the top two hits within a 6,000-character
  response cap; ranking and explicit fetch/use accounting stay unchanged.
  Track evidence actually applied, repeated searches, follow-up fetches,
  response cost, and agent-initiated recall separately from user-requested
  recall. Cohorts are `recall_presentation` on canonical search-call rows.
  See [the experiment protocol](docs/RECALL_PRESENTATION_EXPERIMENT.md).
- **[ ] Architecture review: preserve decisions when they settle.** Review a
  small MCP write surface for a decision, its reason, scope, and supporting
  event/file references. Reuse existing event, wrapup, investigation, and
  indexing/receipt paths rather than adding a parallel memory store. Resolve
  ownership, user memory preferences, deduplication, correction/supersession,
  and capture-vs-verified-evidence semantics. Define how a later agent's use
  will be measured. This item authorizes a review proposal, not implementation
  of decision capture.

- **[ ] One searchable handoff receipt per `/wrapup` (2026-12-11).**
  Reuse the existing wrapup event and recall path. Record machine, worktree,
  commit and clean/dirty state, what was actually verified (with evidence),
  and what is still open. Keep accepted, committed, and shipped separate;
  any unknown stays unknown. No new hook layer and no automatic promotion
  of model summaries into facts.
  **First acceptance test:** ask two natural-language questions in separate
  fresh sessions without supplying the receipt ID, path, or merge IDs:
  1. Where was the accepted lower-leg/foot fix at the first December 6 handoff?
     At 13:34 UTC it was reported accepted but uncommitted in the BIGFU barrel
     worktree's `src/rig.js`; staging still had the old geometry. Attribute
     the worktree state to the original handoff, not a remote inspection.
  2. Did it land later, and where was it verified? On December 6 the fix merged
     to [staging](https://github.com/andyed/mavericks/commit/1b79ff99d34e26c863a9d0a4091612f157bbaaaa)
     at 15:31 UTC and [main](https://github.com/andyed/mavericks/commit/ef1cdab1bbc9ea4da0c85190eed983326f06679f)
     at 15:38 UTC. A Pillar Point staging check was reported at 16:00 UTC.
     A later web release lists a descendant source commit; don't infer
     native release or fresh device verification from it.
  Require contemporaneous sources, not this recap alone. A later merge
  doesn't rewrite the handoff, and a clean Cylon checkout can't establish
  BIGFU's state. Reference:
  [Mem-Harness handbacks](https://github.com/IronAdamant/Mem-Harness#what-the-harness-tells-agents-by-itself).

## XERJ effectiveness evaluation (backlogged 2026-10-29)

- **[ ] Trial XERJ for coding work, starting with Psychodeli.** Compare current
  tools plus Cartographer and the existing codebase maps against the same setup
  with optional local XERJ retrieval. Psychodeli is the recommended first target
  because its audio/AE/parameter/UI/native paths cross many modules; this is a
  fit hypothesis, not a measured benefit. Start with one source snapshot and a
  bounded local-media or audio-to-parameter slice, including relevant tests and
  architecture docs. Exclude generated output, packaged apps, media assets and
  duplicate worktrees. Record commit, dirty-source fingerprint, index generation
  and worktree identity; verify retrieved passages against current source.
  Keep this corpus local and separate from the public Corpus Hub.
- **[ ] Measure task outcomes before adopting.** Use held-out real tasks and
  fresh sessions with the same model, instructions and task budget. Include
  cross-file behavior tracing, unfamiliar APIs, exact-symbol lookups and simple
  tasks where retrieval may add overhead. Measure correct completion, unnecessary
  edits/rework, total input/output tokens, elapsed time, retrieval calls and
  index build/refresh CPU, RAM and disk costs. Include autonomous tool choice;
  pre-injecting a good passage alone does not test actual workflow effectiveness.
  Keep historical-task evidence at its cutoff and report per-task regressions.
  Heavy CPU evaluation belongs on BIGFU; Chrome/Metal/WebGPU checks stay local.
- **[ ] Use Scrutinizer as the second, research-to-code trial.** Test whether
  retrieval connects a model assumption to its implementation, source evidence
  and validation script/data. Begin with scrutinizer2025; add selected research
  sources explicitly. Score preservation of qualifications and known validation
  gaps, not just finding a plausible paper or shader passage.
- **[ ] Separately compare full-turn retrieval for Cartographer.** On a frozen
  corpus, compare current recall with XERJ indexing the same canonical events
  and conversation turns. Hold embeddings and presentation constant where
  supported, then isolate any benefit from broader lexical turn coverage.
  Test decisions, corrections, old named records, cross-session reasoning and
  missing evidence; preserve IDs, provenance, scope, exact fetch and explicit
  use accounting. Evaluate answer quality after retrieval quality. Backend
  replacement remains contingent on demonstrated benefit over improving the
  existing path; XERJ's default lexical embeddings are not a neural substitute.

Sources: [XERJ](https://github.com/xerj-org/xerj),
[reference-coding methodology](https://github.com/xerj-org/xerj/blob/main/docs/case-studies/reference-coding/CASE_STUDY.md),
and [Carto's presentation experiment](docs/RECALL_PRESENTATION_EXPERIMENT.md).
Status: backlog only; no installation, integration or comparative run performed.

## [x] Indexing outcomes are unobservable — reject vs fail vs skip (resolved 2026-08-30)

Before this fix, `index-event.sh` had **three** `exit 0` paths and a caller that
could not tell them apart, so a milestone that never reached Qdrant reported
the same as one that did. Genuine failures were the only well-handled case:
they went through
`fail_index` → `record_failure` → exit 75 and landed in `.carto/index-errors.jsonl`.
Everything else was silent.

- **Gate reject** (old line ~161). `PE_GATE_REJECT` defaults to 0.85 cosine;
  above it the script did a bare `exit 0`. Deliberate, but unrecorded — the score
  that caused it is discarded, so the threshold has never been tunable against
  evidence, and nobody can answer "how much are we dropping."
- **Precondition skip** (old lines ~60, ~94, ~127). Missing `jq`, or an empty
  `EVENT_ID`/`TEXT` after parse, exited 0 with **no record at all**. This was a
  real failure wearing a success exit code. A malformed record and a healthy
  one are indistinguishable from outside.
- **Success** (old line ~198).

**Evidence.** 572 wrapups in `session-milestones.jsonl`. Sampling 8 across two
months, 3 are absent from Qdrant (07-11, 07-25, 08-16) — so this is
intermittent and long-standing, not new. Both pointbreak wrapups from the
2026-08-30 session are absent while that same session's hook events
(`tool_bash`, `tool_file_edit`) indexed normally, which localizes it to the
milestone path rather than the pipeline. Practical cost: those syntheses are
durable in the JSONL and invisible to semantic `/remember`, which is the
retrieval path they exist to serve.

**Resolved:** `index-event.sh` now offers an opt-in one-line JSON receipt with
`event_id`, `outcome`, stage, point id, and gate score/threshold where relevant.
Malformed input is a nonzero precondition failure, service failures remain
retryable exit 75, ordinary novelty rejection stays exit 0 but is recorded in
`.carto/index-rejects.jsonl`, and success is emitted only after Qdrant read-back
confirms the exact event id. Authored `session_wrapup` milestones bypass the
generic novelty gate.

- **[x] Fix `/wrapup` Step 2 and its write/index boundary.** The old direct GET
  did read `payload.event_id`, but reduced every miss to the same ambiguous
  `NOT INDEXED` result; a separate diagnostic attempt to scroll on `milestone`
  was invalid because the indexed payload does not carry that field.
  `record-wrapup.sh` now reports durable JSONL logging and semantic indexing as
  separate states, while Step 2 verifies the configured collection against the
  exact event id from that receipt.

## Trustmap follow-ups (added 2026-08-15)

`/trustmap` derives `autoMode.environment` from the corpus and ships without a
way to tell whether the entries it proposed actually helped. The items below
close that gap and the ones a 2026-08-16 head-to-head with the built-in wizard
exposed in the merge.

- **[ ] Log classifier denials, and make `/trustmap` self-correcting.** Right now the skill proposes trust for everything you *touched*, which is a superset of what you were *blocked on* — most entries buy nothing. Claude Code ships a [`PermissionDenied` hook](https://code.claude.com/docs/en/hooks#permissiondenied) and records denials under `/permissions` → **Recently denied**; the built-in wizard reads a "Recent auto-mode denial reasons" section that cartographer has no equivalent of. Adding a hook that appends denials to the event log would let the second run propose entries for destinations that actually got blocked, and would give the first honest answer to "did applying this reduce denials." That measurement is the whole argument for the tool, and nothing currently makes it.
- **[ ] Validate against a second corpus.** Every heuristic in `trust-digest.js` is tuned on one machine: the coreutils stoplist, the `DATA_NOISE` filter, the data-directory regex, the cold-start thresholds. Two bugs surfaced only because it ran against 73k real shell events (`const` outranking `adb`; truncated URLs reading as internal hostnames), so a different tree will surface a third. Needs a run on someone else's corpus before the numbers in the README are claimed as general.
- **[ ] Recommend skills and plugins from the same corpus.** `trust-digest.js` already derives a frequency-ranked inventory of what you actually run — `adb` 966, `ffmpeg` 958, `xcodebuild` 436, `netlify` 96 — and then uses it for exactly one purpose. That inventory is also the best available answer to "which skills would earn their context cost here," which is currently guessed at install time and never revisited. A `--suggest` mode could join the CLI/host/project distribution against the installed skill set and the marketplace, and report both directions: tools used heavily with no skill covering them, and skills installed that nothing in 100k events ever exercised. The second half matters more — an unused skill is a permanent tax on every prompt, and nothing today measures it. Shares the retrieval-telemetry problem with the access ledger: recommending is easy, knowing whether the recommendation was taken and helped is the part that needs a feedback loop.
- **[ ] Audit `permissions.allow` for classifier-bypassing rules.** Auto mode suspends broad rules that grant arbitrary execution (`Bash(*)`, wildcarded interpreters) but carries *narrow* ones through, resolving them before the classifier ever runs. A head-to-head against the built-in wizard on 2026-08-15 found it flags these and proposes removals — it caught `Bash(python3 -c ":*)` in live user settings, a wildcarded interpreter that is arbitrary Python execution with no classifier review. `/trustmap` has no equivalent and should: the check is a scan of `permissions.allow` for `*`-terminated interpreter prefixes, and it protects the same boundary the environment block does. See `docs/AUTO_MODE.md` for the full comparison. **Do not scope it to `settings.json`.** A 2026-08-16 re-run showed the wizard's version has two gaps worth not inheriting: it re-proposed the `python3 -c` removal against settings that no longer contained it (receipt: `permissionsAllowNotFound` — a no-op reported as a finding, so match the literal rule text rather than a normalized shape), and it reads `settings.json` only, while `settings.local.json` carries `permissions.allow` too and held the rules that actually bypassed the classifier on the reference machine — wildcarded `curl`, `printenv`, `echo`, `security find-generic-password`, and one rule with a literal API key in its text. A secret embedded in an allow rule is its own finding and should be reported as one; the scan already has the string in hand.
- **[ ] Classify foreign environment entries by slot, and flag collisions.** The merge preserves foreign entries verbatim, which is correct against clobbering and useless against a foreign entry that is *wrong*: `/trustmap` appends the org it found next to the wizard's "no additional orgs configured" and the classifier reads a contradiction. `SKILL.md` now tells the agent to check three slots by hand (`Trusted repo`, `Primary use of Claude Code`, `Source control`), but hand-checking prose is exactly what the digest should be doing. Entries are `**Slot**: value`-shaped in practice, so parsing the slot name is cheap; emit a `provenance.conflicts` array pairing each proposal with the foreign entry claiming the same slot. Two cases deserve their own flag rather than a generic collision: a `Trusted repo` whose value is a literal path (the built-in default is dynamic, so pinning it at user scope narrows every other project), and any entry asserting `None configured` for a slot the digest has rows for.
- **[ ] Fold worktree cwds into their parent project.** A git worktree gets its own `~/.claude/projects/…--claude-worktrees-<name>` transcript directory, and cartographer's `project` field is cwd-derived, so sessions run from a worktree attribute to a separate project from the repo they're editing. That splits the corpus for `/focus` and `/remember`, and it is what let the built-in wizard report "only 1 transcript available" for a project holding nine. `git rev-parse --git-common-dir` resolves a worktree to its parent; the same normalization belongs wherever `project` is derived. Related to the 23 "last recorded cwd no longer exists" skips the digest already warns about — a deleted worktree looks identical to a deleted project.
- **[ ] Test that every script a skill references exists under the plugin root.** `trust-digest.js` shipped to the repo root only and was invisible to the installed plugin, where skills resolve against `CLAUDE_PLUGIN_ROOT`. `/trustmap` worked in a checkout and would have failed at step 0 for every installed user. Caught by hand while cutting 0.6.0, not by a test. A cheap check — grep skill bodies for `$ROOT/scripts/…` and assert each path exists under `plugins/session-cartographer/` — closes a whole class of "works on my checkout" bugs.
- **[ ] Reconsider the `git.overleaf.com` org grouping.** Remotes are grouped as `host/first-path-segment`, which is right for GitHub and wrong for Overleaf, where the first segment is a per-document id. Harmless today (they surface at 1 hit each and the skill is told to question low counts), but the grouping rule is host-agnostic and will be wrong for any host that isn't org-first.

## Memory research — borrowable ideas + benchmark context (added 2026-04-24)

### Adjacent projects to track

- **[CC Switch](https://github.com/farion1231/cc-switch)** — Cross-platform desktop manager for Claude Code, Codex, OpenCode, OpenClaw, Hermes, and other coding agents. Broader than Cartographer (provider/configuration, MCP, skills, prompts, proxying, and usage), but its **Session Manager** overlaps directly: cross-source conversation-history browsing, search, and restore. Track its session/workspace information architecture and multi-agent normalization choices; treat it as an adjacent orchestration shell, not a direct memory/retrieval engine.
- **[Claude HUD](https://github.com/jarrodwatts/claude-hud)** — Claude Code statusline plugin that derives live context health, tool activity, running-agent state, todo progress, compactions, and session timing from native statusline data plus transcript JSONL. Relevant prior art for Cartographer's live/ongoing-work lens: track its transcript-to-status state model, information compression, and stale/running-state handling. It observes the current session rather than providing Cartographer-style historical search or cross-session recall.
- **[Codex plugin for Claude Code](https://github.com/openai/codex-plugin-cc)** — OpenAI-maintained bridge that invokes the machine's existing Codex CLI/app-server runtime from Claude Code for reviews, background delegation, job status/results, and cancellation. Its `/codex:transfer` path imports a Claude transcript into a persistent, resumable Codex thread, making it particularly relevant to Cartographer's cross-provider identity, provenance, and continuation model. Track how it maps repositories, source transcripts, background jobs, and Codex session IDs; it bridges runtimes rather than providing a shared history index.
- **[Funes](https://github.com/huggingface/funes)** — Local cross-agent transcript indexing and retrieval for Claude, Codex, Pi, Hermes, and Parquet. It is the closest retrieval-substrate neighbor in this list: useful prior art for durable derived blocks, source normalization, and cold-start scheduling, but not a substitute for Cartographer's event IDs, project/time/type facets, cross-project topology, Explorer, or evidence-backed promotion.

### Borrowable ideas from Funes ([huggingface/funes](https://github.com/huggingface/funes))

Borrow the narrow ingestion and read-path mechanics while retaining Cartographer's event-centric model and user-to-next-user turn boundary.

- [ ] **Stored-block reconstruction independent of transcript TTL.** Funes's `get` reconstructs complete blocks from its derived memory even after source transcripts disappear. Cartographer retains turn text in Qdrant, but `/remember` drill-down can still hard-fail after the original transcript expires. Add an index-backed exact-read path (or a bounded verbatim block artifact) with source provenance and range coordinates, while continuing to treat the original transcript as authoritative when it exists. This is the preferred first experiment for the transcript-TTL gap; lossy trace distillation should remain a fallback.
- [ ] **Source-adapter boundary.** Prototype a `TraceSource`-like interface that enumerates source units, computes signatures/checkpoints, and parses each provider into one common block model. Do not inherit Funes's item-per-response turn semantics: Cartographer's user-to-next-user grouping remains canonical. **Status:** there are now three concrete adapters to extract it from rather than two to design it around. Hermes landed first, as `scripts/hermes-source.js`, because the half of the boundary that protects turn semantics — the shared turn document — was already proven by the Claude and Codex awk adapters, and Hermes could not have shared the other half anyway. Its units are SQLite rows, not files; its change signature is the highest message id, not an mtime; and there is no file for the `--transcript` grep fallback. It keeps enumerate / signature / parse as separate steps, and its test asserts the Codex adapter's field set. What the three disagree on is exactly what the interface has to abstract: discovery (directory walk vs. database query), checkpoints (a line-based progress file vs. a JSON map of per-session high-water marks), and drill-down (a file path vs. `--show`).
- [ ] **Progressive text/tool/tool-result indexing.** Prioritize text and thinking first, tool uses second, and bulky tool results last under a bounded cold-start budget. Record per-source, per-tier receipts so status can distinguish usable text coverage from full completion, and never checkpoint a source as complete when a later tier failed.

### Industry benchmark: LongMemEval (ICLR 2025)

[arxiv 2410.10813](https://arxiv.org/abs/2410.10813) is the standard eval for long-term memory in chat assistants. 500 questions across **5 ability categories** embedded in scalable chat histories. Headline finding: commercial assistants + long-context LLMs drop **30% accuracy** at sustained-interaction length — empirical justification for purpose-built memory tooling.

**Categories (and SC's current alignment):**
- **Information extraction** — single-shot recall of an earlier fact. SC's hybrid BM25+semantic addresses this directly. Probably scores fine.
- **Multi-session reasoning** — synthesizing across multiple past conversations. SC has no explicit cross-session join; relies on the LLM to stitch returned events. Gap.
- **Knowledge updates** — handling facts that changed (user said X, then later said Y). SC's jsonl is append-only; "last write wins" is implicit but invisible to retrieval. Gap.
- **Temporal reasoning** — "when did I tell you about Z?" SC has timestamps but no time-aware ranking, no `--since`/`--before` filters, no "what did I know on date X" as a first-class operation. **Highest-leverage gap for SC's actual use cases.**
- **Abstention** — knowing not to answer when info isn't there. SC always returns top-K regardless of confidence floor. Gap.

SC has never been benchmarked against LongMemEval. It probably shouldn't be the primary target since SC is *human-driven session search*, not *agent memory substrate* — but the benchmark categories are still the right diagnostic frame for where retrieval underperforms.

### Borrowable ideas from MenteDB ([nambok/mentedb](https://github.com/nambok/mentedb))

MenteDB is a Rust-native cognition-aware DB engine for AI agent memory. Different consumer (LLMs in a single forward pass, not humans browsing history), but several architectural choices map cleanly to SC's gaps. Each design choice below targets a specific LongMemEval failure mode.

- **[ ] Temporal reasoning — `--since` / `--before` filters + recency-aware ranking.** *Maintainer's first pick (2026-04-24).* Time-window filtering as a first-class CLI + Explorer concept. Recency boost in RRF formula (small weight, time-decayed score). Time-aware query rewriting in `/remember` ("last week" → `--since 7d`). Targets the LongMemEval temporal-reasoning category.
- **[ ] Delta serving — track what `/remember` already returned in this session, only send what's new on subsequent calls.** MenteDB claims ~90% retrieval-token reduction across multi-turn conversations. For SC: maintain a per-session bloom filter or LRU of returned event_ids; default `/remember` filters those out unless `--all` requested. Targets multi-session reasoning + token economy.
- **[ ] U-curve context assembly — when `/remember` returns N results, place highest-confidence at start AND end of the returned block, supporting context in middle.** Research-backed: that's how transformer attention actually works (Liu et al. "Lost in the Middle"). Cheap reorder, no new data, real comprehension delta.
- **[ ] Phantom detection — when a `/remember` query mentions an entity SC has zero info on, flag the gap rather than return weak top-K matches.** Auto-memory hooks could emit these as "knowledge to capture next session" signals. Targets LongMemEval abstention category — answers "is the gap because the question is bad, or because we genuinely don't know?"
- **[ ] Pain signals + emotional valence on auto-memory feedback entries.** Existing `feedback_*.md` memories already encode "this approach failed" lessons. Extending with explicit decay (exponential, recent pain weighted higher) and surfacing them via spreading activation would be a small change with big "last time you tried X, here's what broke" payoff. SC adjacent — most relevant in the user's auto-memory layer.
- **[ ] Knowledge-update edges — when a memory is contradicted or superseded, mark it (Supersedes / Contradicts edge equivalent) so retrieval can suppress stale beliefs without losing them.** Jsonl is append-only, so "edges" are virtual. Could be implemented as a sidecar `event_relations.jsonl` consumed at query time. Targets knowledge-update category. Larger scope.

### Vision-stage MenteDB ideas (track, don't build)

Aspirational research targets in MenteDB's `VISION.md`. None are shipping; worth knowing as adjacent design space:

- **Dream Engine** — background analogical recombination across memory clusters; "your deployment pattern is structurally identical to your migration pattern."
- **Emergent Identity** — periodic full-corpus analysis to extract "this agent prefers X / strongest in A / weakest in B" statements.
- **Reconstructive Memory** — same underlying memories produce different context for debugging vs. planning vs. reflecting modes.
- **Spreading Activation** — accessing one memory temporarily boosts related memories in the graph (Python → Django → web framework → deployment). Closest of the four to something SC could prototype on its existing event graph.
- **Cognitive mode awareness** — query mode biases retrieval (debug mode surfaces errors aggressively; creative surfaces analogies; review surfaces contradictions).

### Open question for SC's strategic scope

If SC's role expands from "human session search" to "Claude's primary memory while in a long conversation," LongMemEval becomes the actual benchmark. Worth a sandbox test against a single project (one busy project) where MenteDB's ingestion/retrieval is compared to `/remember`'s on the same questions, to size the gap.

## Topic tracks — the missing pyramid layer (added 2026-08-14)

Reference: **NapMem** ([arxiv 2607.05794](https://arxiv.org/html/2607.05794v1)), Qwen team. Organizes user history as a four-layer "memory pyramid" — raw conversations → memory records → topic tracks → user profile — and gives the agent tools to navigate it rather than pre-selecting context for it.

SC already instantiates most of that thesis, and converged independently on the same retrieval mechanics (hybrid keyword + vector, RRF at k=60). Shipped 2026-08-14: `--get` exact-fetch (their `get_records`) and `scripts/build-profile.js` → `.carto/profile.md` (their layer 4). **Topic tracks are the one layer with nothing standing in for them.**

The ablation is the reason to care. Removing the upper layers and running records-only drops their average from 62.74 → 44.93 — a bigger delta than removing RL training (→ 48.39) or removing the navigation interface entirely (→ 54.08). Multi-granularity is doing more work than either of the headline contributions.

**Maintainer's framing (2026-08-14): topic tracks are a dreaming outcome, not a write path.** That resolves the tension that has blocked this. Tracks are consolidated, evolving, *rewritten* narratives — which reads as a direct violation of SC's append-only discipline until you notice they aren't a log at all. They're the output of a background consolidation pass over the log. The JSONL stays immutable; dreaming produces derived, fully regenerable track files. Delete them and the next dream rebuilds them. Same relationship `profile.md` already has to the corpus, one granularity down.

This also connects three things already on this list that have been circling the same idea:
- **Dream Engine** (MenteDB vision, above) — background analogical recombination across memory clusters. Tracks are the concrete, buildable version: not "your deployment pattern is structurally identical to your migration pattern," just "here is the running narrative of one project's audio work, with links down to the events."
- **Topics facet** (mindmap-mcp section, below) — its cohesion filter (`cosineExcluding`, candidates surviving only if members are similar *after* removing the shared term) is the natural selector for *which* topics deserve a track. Don't dream 200 tracks; dream the ~20 that cohere.
- **Knowledge-update edges** — supersession has no home in an append-only log. It has an obvious home in a track: the consolidation pass is exactly where "he said X in March, then Y in June" gets resolved into one current narrative, without mutating either event.

Sketch, when it gets built:
- [ ] **`.carto/tracks/<slug>.md`, capped at ~20 files.** Each with a metadata header, a length budget (same treatment as `profile.md`), a running narrative, and explicit `event_id` links down to the record layer. Regenerable from scratch — never hand-edited.
- [ ] **Topic selection via the cohesion filter**, not raw term frequency. Reuse the TF-IDF machinery already in `explorer/server/bm25.js`.
- [ ] **A dream pass that runs on a cadence, not on every session end.** Consolidation is expensive and its value is cumulative; nightly or weekly is the right granularity, and it composes with Claude Code's own Auto Dream rather than competing with it.
- [ ] **Supersession resolution inside the pass** — when two events make contradictory claims about the same thing, the track states the current one and links both.
- [ ] **A `read_file`-shaped entry point** so `/remember` can open a track by name, the way it now reads `profile.md`.

Open question worth settling before building: whether tracks are per-project (cheap, obvious, mostly redundant with `/focus`) or per-*topic-across-projects* (the actual gap — "the AOI work" spans cursor-lib, paper-a, and paper-c, and no current lens holds that together). The co-occurrence graph's `--related` already knows those cross-project threads exist; it just has nowhere to write the narrative down.

---

## Explorer UI
- [ ] **Image wall: an image's size ignores its rotation flag.** `imageDimensions` (`explorer/server/image-probe.js`, mirrored in the plugin) reads the stored pixel size and not the EXIF orientation, which browsers apply to a JPEG and to a PNG's `eXIf` chunk. A PNG stored 2436×1124 with orientation 8 is shown 1124×2436, so `props.dims`, `shape` and the size label describe it on its side. Wunderkammer 0.5.1 and later draw a floating card from the loaded image, so the card is right, but the Mountain reserves a landscape place for a portrait card. Found 2026-11-15 on the 7-day wall: 1 of 471 images. Swap width and height for orientations 5 to 8.
- [ ] Facet brushing — hover pill → non-matching results collapse to colored pixel bars
- [ ] Contrast audit — sweep remaining readable text to the 8:1 floor, computed not eyeballed. Shades are not the spec: on the body `#0a0a0f`, `gray-400` is 7.78:1 and `gray-600` is 2.61:1, so both fail. `gray-300` (13.40:1) and the `muted` token (`#abb1bb`, 9.16:1, added to `tailwind.config.js` and matching the existing `--internals-muted`) both pass. Largest remaining cluster is ~10 `text-gray-600` sites in `TranscriptViewer.jsx`.
- [ ] Loading skeletons instead of text spinners
- [ ] Infinite scroll (auto-load on scroll vs. manual "show more")
- [x] ~~Error boundary~~ — shipped as route-level containment with in-place retry (see Infrastructure)
- [ ] **Transcript match display** — transcript search results show raw JSONL (`{"parentUuid":"...","isSidechain":false,...}`) instead of the conversation text. Need to extract the human-readable content from the message payload and display it as a summary, same as event log results.

## Session flow map (`/flow` and the pane, added 2026-11-13)

What it is, how to use it and what is known not to work: [docs/FLOW_MAP.md](docs/FLOW_MAP.md). The map page and the pane landed on main at `f079c0c` (2026-11-14); the pane ships inside the plugin (`75c782a`), follows the app's light or dark theme (`0a4fa4c`), and was renamed from the work map (`dc1d325`). lot-map is uninstalled here and credited in the README, `docs/FLOW_MAP.md` and `THIRD_PARTY_NOTICES.md`. Not released.

### Open: the pane (`plugins/session-cartographer/hooks/carto-flow`)

- [ ] **The slot ribbon and its controls have not been seen in the app.** Built 2026-11-14 for "make the ribbon blocks clickable to filter by station": the ribbon is ten slots (five under 40 cells), a slot a run of calls at one station, with a plain Button "△" under each; pressing narrows the feed and brings back the pages lists; the held station shows "▲", a bar on the ribbon and the hub's ring. A coloured block cannot itself be the control: a picture takes no press, and the desktop draws a Button as its plain `label` (the engine's wire note: the label "is what a surface that draws no children draws"). Not known: the Button's real size inside its 46 px slot, and whether the row of equal boxes lines up with the slots in the app as it does in a headless render. Cost: the ribbon was the last 44 calls, a cell each, and is now the last 10 runs.
- [ ] **Decide: lot-map's own drawing.** Since `0a4fa4c` a light theme gets the new hub in its light palette; only a terminal's picture (`terminalView: picture`) still gets lot-map's drawing, and a terminal gets no pane today. Before that, a light theme and a terminal both got it (`draw.ts`, `raster.ts`, `terminal.tsx`, `palette.ts`, `font.ts`, about 2,100 lines and their tests), with ten stations and no Your screen. On a light theme it fails the floors: text 8 to 14 px, the fault badge 4.53:1, a count can sit on a lit route line (3.17:1 in the measured frame); its two text greys were darkened to 8.10:1 and 8.18:1. The fix for light is a light palette for the new hub, which needs light family colours. Keeping or dropping the terminal picture is the owner's call.
- [ ] **Decide: the options.** The plugin exposes 18. `theme`, `background`, `colors`, `layout`, `terminalView` and `cellShape` act only on lot-map's drawing.
- [ ] **The terminal's `claude` (2.1.277 on this Mac) refuses the pane's module** (`$` passed to an imported `update`); only the app's engine loads it. Checked 2026-11-14 with a probe plugin on 2.1.277: a refused module beside command hooks in one `hooks.json` leaves the command hooks running (its SessionStart and UserPromptSubmit hooks both fired), so a terminal session keeps its capture and gets no pane.
- [ ] **One copy of the drawing too many.** `hooks/carto-flow/flowmap/` holds byte-identical copies of `explorer/shared/flowmap/` because a mod could import only its own files. Both now sit in one plugin, so the pane may be able to import the shared files and drop the copies, the sync script and the drift test.
- [ ] **A ring on Memory for what recall is backed by** (the owner, 2026-11-14: "this is the gateway into explorer (and even the ram cache.... maybe we shoudl a sizable ring around memorty if session carto is installed and bigger if turbo is on"). The pane ships in the plugin, so "installed" is always true where it runs; what can be shown is the Explorer answering, and Turbo warm. The pane already asks `/api/health` once a minute, and the Explorer has `/api/turbo/status`; whether that gives a clean on or off is unchecked. The hub already uses rings for a running call, the held station and the context window, so this one has to look different (a larger node with a double edge was suggested).
- [ ] **Not measured:** the contrast of the app's link blue and of its accent on a running row (the capture that showed them was not saved as a file).
- [ ] **A folded row links to its newest call only.** An edit followed by a read at Files shows as the read, with no link. A review link for a file outside the Explorer's root opens a review with nothing in it; the mod cannot know that root.
- [ ] **"Your screen" and "background task reported" are English only**; `text.ts` has six other languages.
- [ ] **The pane's old one-row ribbon (`ribbonPicture` in `hubview.ts`) is no longer drawn**; only its test uses it.
- [ ] **The Explorer's `/flow` ribbon does not filter.** It is a page, where a block can simply be a control; a separate, small change.

### Open: the map page

- [ ] **The Board layout still reads the session the old way.** It has Tells you as a connector and no Your screen, while the ribbon and tape beside it are two-way. Either give the board the same reading or retire it.
- [ ] **"Your screen" is seated in the browser, not on the server.** `seatScreen` (`kinds.js`) moves the calls in `SessionMap`; `classify` and `STATIONS` still file them under Browser, Network and Shell, and `/api/flowmap`'s `present` does not name the station. Move the rule to the server, and check Codex's MCP tool names.
- [ ] **lot-map's live motion is gone from the main view**: the flying pulses, the clock hands round a running station, the subagent orbit. The new hub shows a running call as a second ring and redraws per frame.
- [ ] **Arrivals at one station are not fanned out round its rim**, the ribbon has no mark for "now", and under 32 px the arrowhead is as large as the gap between the core and the ring.
- [ ] **Decide: the small form** (nothing draws the hub small yet outside the Directions page). Tested two ways, and they disagree, so the test that matches the use decides. *As a sequence* (the owner's correction: the map is watched, a frame per handoff): strips of twelve consecutive handoffs, a different stretch per strip, a blind reader naming the newest move in each frame. Named with its direction, of twelve: candidate hub (as revised) 12 at 96, 64, 48 and 32 px, and at 24 px 7, with the destination alone right in the other 5; hub as it is 10, 10, 10, 8 and 3, and it never shows who woke the agent or the first call after, because it draws no leg for either; ribbon 12 at every size, as a family of work and not a station. By eye the candidate's reader was sure at 96, 64 and 48 px, mostly at 32, and guessing at 24, where the arrowhead is as big as the gap between the core and the ring and a hop between neighbours is one blob. A second reader, on the drawing before its revision, got 12 at every size but at 24 px only by enlarging and reading pixel values, which a person cannot do. Open: a smaller head or an end dot under 32 px, untried. With no reader: the frame of one handoff differs from the frame of its nearest alternative by a median of 64 device pixels at 24 px on the candidate (49 on the hub as it is, whose worst case is 20) and 200 at 48 px. *As one paused frame*: the candidate hub held its three newest legs as pairs down to 48 px and nothing at 24; every ribbon cell was read correctly at every size. So: hub over ribbon from 32 px up when it is watched, from 48 px when it is glanced at, and the ribbon alone under 32 px. All of this is one model reading enlarged pixels, on one session: an upper bound on what is in the picture, not a measure of what a person sees. Cells of 3 px are a few minutes of arc at reading distance, where blue and teal are the pair most likely to merge; not tested on a person. The Directions page shows the same thing for any session and moment: "Sequence at small sizes", the last six moves as six frames with the recording's own words over each.
- [ ] **Files station: name notes as their own subtypes.** A file call is a read or an edit today. Images and Markdown files are the files a person goes back to, so split them out as subtypes ("image", "markdown") in the row's detail line and in the Files count, and link an image row to the image wall and a Markdown row to the document preview.
- [ ] **Levels of detail, a board layout and a tape.** `shared/flowmap/flow.js` draws the hub's ring and a circuit-board layout at three levels on fixed positions, and a tape of the last 60 calls by station lane. Open: tape marks are not clickable, a repeated pair fills the board's bus with parallel lanes, live follow re-reads the whole transcript every 4 s, and the full-size hub restarts its own animation on every replay frame. Candidate for an upstream PR to lot-map as a compact mode and a `board` layout; nothing is opened upstream without the owner's say.
- [ ] **Portrait (head in profile) is shelved.** `shared/flowmap/portrait.js` stays as the comparison row on the Sizes panel and as the "by organ" colour key on the Directions page. It shows the kind of work at 24 px and drops the route, which made it worse than the hub.
- [ ] **Codex subagent threads** are separate rollouts and are not joined to their parent's map.
- [ ] **Tests for the page.** `tests/unit/flowmap-directions.test.js` (colour separations with a control that fails, the route's direction and lanes, wakes, the ribbon, calls against steps, the hub's hold) and `tests/browser/session-map.cjs` (first screen at 1440x900, the Directions look's text sizes and contrast, 390 px). The browser check is not in CI's list yet.

Still open from the 2026-11-13 critique (medium): board routes cannot be traced when a pair repeats; the tape has no key; the two header toggle groups read as one control; the hub as it is has 10 to 12 px text (the candidate has none under 16); the session picker shows no title.

### Settled

The detail of each is in the commits (`0c5148f`, `3de5ef7`, `75c782a`) and in the session notes; this is the record of what was decided and by whom.

- **The new hub replaces lot-map's drawing** (the owner, after the side-by-side: "Yes, adopt it"). The route is the widest line, each leg has an arrowhead, out and back are two lanes. On strips of twelve consecutive handoffs a blind reader named the newest move with its direction 12 / 11 of 11 / 12 / 12 / 11 times at 96 / 64 / 48 / 32 / 24 px, against 10 / 10 / 10 / 8 / 3 for lot-map's hub.
- **You is two-way and Tells you is not a station** ("Yes, two-way"). Only what the person typed is "you"; a task or another session reporting back, and what the harness adds, are filed at Hooks.
- **"Your screen" is a station**, and **one colour per kind of work, by place**: five hues and two neutrals spread in lightness, red for a failed call only (`kinds.js`).
- **The main view, 2026-11-13:** the tape is above the fold, the full-size hub holds a leg as long as its thumbnail does in a replay, "calls" is one set with the model's steps counted apart, the narrow layout shows the whole map, list rows are 40 px, and the context ring is drawn from the recording.
- **The pane draws the whole ring from the first call, with the model in the centre** ("the model name is important in the center") and each station's count at every width from 280 px ("the old system accumulated counts in the grid"). The pane's width was measured from a capture: 44 cells, 465 px, so a cell is taken as 10 px.
- **Contrast, measured in a render against the pixels behind each glyph (2026-11-14).** New hub at 465, 359 and 296 px: all text 16.9 px, counts 10.78:1 beside names and 17.29:1 alone, names 17.29:1, "N failed" 10.32:1, core 15.99:1, agent name 9.97:1. lot-map's hub: counts 4.05:1 at 9.6 px, names 7.53:1, model 7.03:1, context 3.78:1. The desktop app's own dim text is 6.4:1 (#9c9c9c on #191919), so off a terminal the pane dims nothing.
- **No legend under the map** ("drop this, we had a timeline using colored blocks", "so drop the legends"). A colour key of all eleven stations was built and removed the same day.
- **Pressing a station cannot open the Explorer from the picture.** Tried: the hub in the desktop's sandboxed frame (`isInteractive`) with each station inside a link; "nothing happens when i click a station". Instead the station's name at the head of a feed row links there, a row that changed a file links to its review, and "↗ Explorer" is the last thing in the pane, all only while the Explorer answers its health check ("this should be contingent on the user having explorer running"). Seen working by the owner ("Yes" to both the feed links and the bottom link). Names laid over the picture as links were declined: "Feed links are enough".
- **The pane is part of the plugin** ("move the pane into the carto plugin and uninstall lot-map"): a hooks module named in `hooks/hooks.json` under `modules`, its state contract in `types/index.d.ts`, switched off by `flowMap`.

## Search
- [ ] Stemming / lemmatization — collapse word variants in autocomplete (refactor/refactored/refactoring → one entry). Two approaches: (a) Porter stemmer at index time, classical NLP. (b) Embed top-N suggestions via mxbai-embed-large (already on :8890), cluster by cosine similarity, show one representative per cluster. Option b handles domain terms (widget/widgetplus) that stemmers can't.
- [ ] Stopword model refinement — co-terms flyout still surfaces noise. Consider TF-IDF distinctiveness scoring or a learned stopword list from the index.
- [ ] `--list-types` — auto-discover event types from JSONL files
- [ ] Wildcard expansion feedback — show "expanded to N terms" in results meta
- [ ] **Phrase matching** — The #1 precision gap. "diff shape" returns P@5=0.0 because BM25 tokenizes to `diff OR shape`, matching every `git diff` command and vision research mention of "shape" independently.
  - **Tried and reverted: SDM-lite ordered bigrams.** Implemented in `bm25-search.awk` + `explorer/server/bm25.js` + shell quote pre-parser, validated by fixture tests showing correct adjacent-in-order ranking. But measured zero P@5 delta on 9 truth queries (bm25 P@5=0.44 pre, 0.44 post; hybrid 0.60 pre, 0.60 post) with a 33% indexing-cost regression (1509ms → 2024ms avg). Root cause: the `diff shape` target event (`Commit 57ee5c2`) has `diff-shape.sh` and `enrich-diff-shapes.sh` in its summary's files list, so filename tokenization already ranks it #1 on unigrams alone — bigrams add score but don't change the top-5 ordering. Other eval queries have too few adjacent-phrase docs to shift P@5 either way.
  - **Re-diagnosed 2026-08-14 — the premise above is wrong, and bigrams are probably aimed at the wrong layer.** Three measurements, in order of how much they change the picture:
    1. **Bag-of-words was never flat.** Measured IDF on the live corpus (61,020 docs): `backfill` df=6 → idf 9.15; `git` df=5,797 → idf 2.25. BM25 already weights the discriminative term 4x heavier. The claim in `demo/truth/backfill-git-history.json` that the query is "severely degraded by bag-of-words: 'git' matches every git command" does not survive contact with the numbers — IDF is doing exactly the discrimination phrase matching was proposed to add.
    2. **The failing queries are recall failures, not precision failures.** `backfill` appears in 6 event-log documents. `shape` in 25. `facets` in 2. There is no ranking contest to win — there is almost nothing in the event log to rank. This is the same finding as the standing note that "facets" only ever surfaces through raw transcript grep, arrived at from the other direction. Ordered bigrams improve precision *among documents containing both terms*; they cannot help when the rare term appears in six documents.
    3. **The zero-delta measurement was taken with a broken instrument.** `eval-search.js` inherited the default time decay (~30-day half-life), which demotes every truth-labeled event as it ages. Same corpus, same queries, decay on vs off: bm25 P@5 0.11 → 0.40 (recall 22% → 56%), hybrid 0.13 → 0.42 (15% → 65%). The harness was scoring label age. Fixed — `eval-search.js` now forces `CARTOGRAPHER_DECAY_LAMBDA=0`, alongside the session-var unset that guards the same class of artifact.

    Revised order: (a) confirm the coverage story by counting event-log support for each truth query's discriminative term; (b) fix filename tokenization, which is what let `diff-shape.sh` rank the target #1 on unigrams and mask the original experiment; (c) expand the truth set, deliberately including queries whose rare terms have real document support; (d) only then re-test bigrams. If (a) holds, they may never justify the 33% indexing regression.

  - **Superseded plan (kept for the reasoning).** The bigram mechanism is correct but the *cost/benefit* is wrong for the current corpus+truth combo. Before trying again:
    1. Add truth queries where adjacency actually discriminates — two-word queries where neither word appears in commit filenames and there are ≥5 relevant events.
    2. Measure on that expanded truth set, not the current 9.
    3. Or: skip bigrams and invest in a tokenizer change that DOESN'T expand filenames into independent tokens (which is what inflates the false positives in the first place).
  - **Alternative considered:** Post-filter (score normally, then filter results missing the literal phrase). Simpler but doesn't boost proximity — just removes non-matches.
- [x] **Eval matcher fix (shipped)** — `scripts/eval-search.js` `matchTruth()` now falls back to session-level matching when no explicit truth-event overlap is found. Previously scored P@5=0 despite 100% session recall on 5 of 9 queries because commit event summaries (`Commit abc123: feat: ... | files: ...`) don't lexically overlap with human-written truth event summaries. Session-role grading (primary=3, secondary=2, other=1) preserves the truth file's primary/secondary distinction. Post-fix summary: bm25 P@5 0.18→0.44, hybrid P@5 0.31→0.60 (transcripts-off run).
- [x] **Eval harness followups** *(2026-10-17)*:
  - **120s execSync timeout** in `scripts/eval-search.js` gets hit by every query that lands in the transcript BM25 path — 5 of 9 queries time out with transcripts enabled, all reporting 0/0/0. Fixed: the budget is 600 s, and a failed or timed-out CLI call is reported as an engine error and excluded from the means instead of scoring as an empty list. On a loaded machine one hybrid query took 131 s. The CLI arms read `--format jsonl` instead of parsing the text format, and scoring moved to `scripts/truth-score.js` with a stricter word-overlap rule (docs/SCORING.md, "Choosing the browse curve").
- [ ] Query rewrite — synonym expansion (builds on phrase matching above)
- [ ] **Transcript BM25 speed vs recall tradeoff** — Transcript search is the recall backstop: queries like "facets" that never appear in event logs only surface through raw transcript grep. But BM25-scoring full transcript files is slow (2-3s per file × N files). With `LC_ALL=C`, macOS grep silently drops files with multibyte (finds 0). Without it, grep takes 10s+ for file identification alone. `rg` solves the file-finding (0.5s, unicode-safe) but the per-file awk BM25 scoring is the real bottleneck. Current mitigation: cap at 20 transcript files. Proper fix needs a truth dataset to evaluate recall/speed tradeoffs — build this as part of the GH Pages demo with sample data (see backlog). Options: (a) pre-index transcript text into the event log at ingest time, (b) tiered search — fast path first, transcript fallback only on zero results, (c) transcript-level IDF precomputation.
- [x] **Turn off the local Turbo holdout once the CLI cohort reaches 50.** *(Retired 2026-09-24 at 21/50 CLI calls: Turbo graduated by maintainer decision, see `docs/TURBO_MODE_SPEC.md` § Graduation. Job unloaded; plist, script and log moved to Trash.)* Maintainer-machine-only launchd job (the local Turbo holdout agent; script `~/.config/session-cartographer/holdout.sh`, installed 2026-09-17) flips the shared Turbo preference off at p=0.20 every 15 min so ordinary `/remember` calls fill the CLI cohort for the `docs/TURBO_MODE_SPEC.md` graduation gate. It idles itself at 50 CLI calls but stays loaded. When `node scripts/hit-rate-report.js` shows `cli` ≥ 50 calls: judge the gate on matched cohorts, then `launchctl unload -w` its LaunchAgent plist and delete the plist + script + `holdout.state`/`holdout.log`. Pause without removing: `touch ~/.config/session-cartographer/holdout.off`. Never port this into the plugin or `config.json` — it must not ship.
- [ ] **Live `/remember` precision pass from explicit-use evidence.** Baseline from 2026-07-26: 25/1,317 served rows had an explicit `--touch`, MRR was 0.113 across 56 attributed calls, and 42 calls recorded no used result. Treat that as a conservative instrumentation baseline—not a 1.9% effectiveness claim—because older consumers did not reliably touch results. The qualitative failure is nevertheless clear: exact hashes (`26815f9 703c6d7`) returned the two right commits immediately, while “another agent checked in my changes” repeatedly filled the result set with generic agent milestones, research, and weak lexical matches. Turn that incident into a regression pack and address it as one coherent pass:
  1. Route commit/ownership queries toward `git_commit` and tool-use evidence while down-ranking research and generic agent-completion milestones; keep procedural queries on the maneuver map.
  2. Collapse duplicate event provenance and repeated source labels before presentation so one event occupies one result slot.
  3. Exclude the active query turn from raw-transcript fallback and automatically resolve transcript paths that moved from `sessions/` to `archived_sessions/`.
  4. Score time-to-first-used-result, P@k, MRR, result count, and abstention on the vague query plus exact project/hash controls.
  5. Report touch coverage separately from retrieval quality so incomplete consumer instrumentation cannot masquerade as search failure.
- [ ] **Skill-outcome telemetry, starting with Muriel deltas.** Invocation count does not establish that a skill helped. Define a compact `skill_outcome` record that can be extracted from structured handoffs with `skill`, `disposition` (`consulted`, `changed`, `caught`, `proved`), project, integration/files, and proof references. Index it through the existing event pipeline, preserve the human-readable handoff, and add a report that separates “mentioned” from “materially changed and verified.” Coordinate the first schema with Muriel rather than hard-coding Muriel-specific fields into the generic event model.

## Documentation
- [ ] **Cold start data coverage guide** — Document what each backfill script recovers vs what requires live hooks. New users need to understand the tradeoff: backfill gets git commits (no session_id, no transcript link) + transcript text (Qdrant only). Live hooks get session_id, transcript_path, diff shape, commit classification, research URLs. `enrich-sessions.js` bridges the gap by inferring session_id from timestamp+project overlap — but only for commits that happened during a Claude Code session. Commits from outside CC (terminal, IDE) will never have sessions. This matters for the sessions view and for `/remember` recall quality.
- [ ] Doc-sync agent — manifest-driven drift detection between code and docs
- [ ] CHANGELOG_SPEC — keep type table in sync with actual hook output
- [ ] Uninstall script (`scripts/uninstall.sh`)

## Project Registry
- [ ] **`/registry` skill** — Conversational skill that maintains `project-registry.json`. Scans `$CARTOGRAPHER_DEV_DIR` for git repos, diffs against current registry, asks user about unregistered projects (which family? skip? new family?), flags stale entries pointing to dirs that no longer exist, writes updated JSON. Interactive — not a batch script.
- [ ] **Setup docs for registry** — SETUP.md has no section on `project-registry.json`. New users need: what it does, how to populate it (manually or via `/registry`), what happens if it's empty (search/focus still work but can't expand aliases).

## Board View (tend-cli-inspired)

Reference: https://github.com/metalaureate/tend-cli — pull-based status board for multi-project agent work. The *data model* doesn't fit (per-repo `.tend/events`, manual `tend emit` protocol, relay for remote machines), but the *view* maps cleanly onto data cartographer already collects. Reimplement as a new Explorer lens, not a dependency.

- [ ] **Board view in Explorer** — Aggregate existing event logs into one glanceable row per project, sorted by last activity. Layout (stealing directly from tend):
  ```
  1. tracker2025       ◐ working   shader: foveation ramp fix      (4m ago)
  2. widget-web      ◌ idle      7 files changed                 (46m ago)
  3. session-cartographer  ◉ done      feat: concurrent timeline       (1d ago)
  ```
  Data sources already exist: `project-registry.json` for the project list, `isOngoingFromActivities()` in compaction-detector for state, last event/commit for the summary line.
- [ ] **Five-state vocabulary: working / done / stuck / waiting / idle.** Currently cartographer only distinguishes ongoing vs. not. `stuck` is the most valuable addition — signals a session that hit a blocker and needs human input. Derive heuristically: `working` + no activity > N minutes + last message contains question marks or blocker keywords. `waiting` = explicit plan-mode or AskUserQuestion outstanding. Worth prototyping before committing to the vocabulary.
- [ ] **Stale-threshold detection** — tend marks `working` events older than 30 min as `unknown`. Useful safety net; maps to existing compaction/ongoing logic but surfaces it explicitly in the board.
- [ ] **Aggregate counters footer** — "24/24h active · 55 done today · 58 this week · 1 open TODO". All derivable from existing event log. The active-hours metric is novel and genuinely useful for understanding total-work patterns across concurrent sessions.
- [ ] **Hint line** — tend shows "💡 6 idle + 1 open TODO — queue overnight work?" Light rule-based nudge, not an LLM. Good pattern for surfacing opportunities without nagging. Keep it optional and suppressible.
- [ ] **`td add` equivalent — cross-project TODO aggregation** — tend's `.tend/TODO` is per-repo plain text; cartographer could read existing `TODO.md` files across registered projects and surface them in the board. No new file format, no new commands — just aggregate what's already there. Adds "1 open TODO" counter without inventing a task system.
- [ ] **Live `watch` mode** — make the board quietly current when the user returns.
  Current source (2026-10-29): `useFocusWorkspace` already polls every 10s
  (30s in a fixed window); Timeline's SSE callback updates a new-record counter
  without invalidating the snapshot. Reuse this refresh owner for coalesced SSE
  invalidation, with polling as recovery. Keep selection, scroll, fixed ranges
  and row order stable; show freshness/reconnection state. No notifications.
  Acceptance: a new output appears without reload or loss of reading position.

**Explicitly NOT taking from tend-cli:**
- `.tend/events` per-repo append-only logs (conflicts with cartographer's central event pipeline)
- Manual `tend emit working/done/stuck` protocol in AGENTS.md (hooks already infer this)
- `relay.tend.cx` hosted service (the maintainer's sessions all run on one Mac; no remote agents)
- `tend init` scaffolding per repo (cartographer uses a single registry)

## Topics Facet (mindmap-mcp-inspired)

Reference: https://github.com/ravi-labs/mindmap-mcp-server (`src/graph.ts`), reviewed 2026-06-12. Cross-tool memory MCP server; weak search but a good zero-dependency topic-graph engine. The *storage and capture model* doesn't fit (LLM-written summaries, JSON-file-per-thread, capture discipline required — passive hooks are SC's moat), but the topic extraction maps cleanly onto SC's corpus.

- [ ] **Topics facet in Explorer.** *Maintainer's pick (2026-06-12).* Auto-derive recurring topic labels across events/sessions and surface them as a facet pill row (and eventually a graph lens). Algorithm to port from `graph.ts`:
  1. Per doc: TF-IDF top-10 terms, field-weighted (title ×3, tags ×2, body ×1). SC already has the TF-IDF machinery in `explorer/server/bm25.js`.
  2. Category candidates: terms appearing in ≥3 docs and ≤60% of corpus, shortlist top-40 by document frequency.
  3. **Cohesion filter — the part worth stealing:** a candidate survives only if its member docs are cosine-similar to each other *after excluding the shared term* (`cosineExcluding`, threshold ~0.012). Kills spurious categories whose members share nothing else. This directly addresses the existing "Stopword model refinement" TODO — cohesion scoring is the principled version of a learned stopword list.
  4. Edges (graph view, later): inverted-index candidate pairs only, cosine ≥0.12, keep top-6 neighbors per node. Scales without pairwise N².
  - Docs unit question to settle first: events are too granular (single commits), sessions probably right, turn-groups possible via Qdrant payloads.
- [ ] **Trace-on-decay — distill before transcript TTL.** mindmap's cold tier collapses memories to a one-line searchable `trace` instead of deleting ("recall never hard-fails"). SC's equivalent gap is documented in the /remember skill: transcripts vanish at Claude Code's ~30d TTL and the read-the-transcript step hard-fails. Maintenance pass: find events whose transcripts are near TTL, distill a compact trace into the event log (turn text already survives in Qdrant payloads — the event-log fallback is what's thin). Start with the Funes-inspired stored-block reconstruction path above so exact retained evidence is preferred; distill only when a complete block is unavailable or too costly to retain.
- [ ] **Transcript-expiry countdown.** mindmap's audit ledger forecasts decay per memory ("→ cold trace in 20d"). SC version: show "transcript expires in Nd" on Explorer sessions and /remember results, from file mtime vs. TTL. Surfaces what's about to become unreadable while you can still act.

**Explicitly NOT taking from mindmap-mcp:**
- Token-overlap search (strictly weaker than BM25+semantic+RRF)
- JSON-file-per-thread storage (coarser than the event log)
- Capture-discipline model (hooks already capture passively; their system fails if the LLM forgets to call capture)
- Gamified cleanliness score (SC's store is a log, not a garden)

## Co-occurrence Graph / Maneuver Map (lume-inspired)

Reference: [DeepBlueDynamics/lume](https://github.com/DeepBlueDynamics/lume) — Rust hybrid search with a Semantic Knowledge Graph layer (entity co-occurrence + significance weighting). Built `scripts/cooccurrence-graph.js` (2026-06-19): one G² engine, two graphs over **structured entities** (never tokenized prose). Zero external deps (fs/path/os only), ~46 KB artifact, the whole maneuver layer is **3.3 KB**.

**Shipped (wired into `/focus` + `/remember`; documented in `docs/COOCCURRENCE.md`):**
- [x] **Project co-activity graph** — document = calendar DAY, entity = project. `--related <project>` surfaces cross-project research threads (cursor-lib ↔ paper-a ↔ paper-b). Day-grain is load-bearing: 97% of sessions are single-project, so same-session co-occurrence is dead — the cross-thread signal lives in same-DAY co-activity (typically 3-5 concurrent sessions/day).
- [x] **Maneuver map** — entities = tech-signals from a signature catalog (ff-merge, gh-release, cloudflare-pages, netlify, overleaf-sync…) matched against `summary + files_changed`. Two views: *composition* (signal×signal, doc=session — which markers compose one maneuver; e.g. gh-release+version-tag+lfs = a desktop app's DMG release) and *transfer* (project×project, doc=signal — which projects share a procedure; the two mindbendingpixels sites share the CF-deploy; paper-c ↔ paper-b share the overleaf dance). `--maneuvers <project>` = a project's profile + transfer peers.
- [x] **Dunning G² over lume's z-score+tanh.** Key finding from prototyping on the real corpus: lume's significance formula *saturates* — for a perfectly-correlated pair (a=b=k) the z-score collapses to √N regardless of count, so a 3-session fluke and a 30-session pattern score identically. G² ("surprise and coincidence," Dunning 1993) scales with evidence.

**Deferred:**
- [ ] **Actual-command recipe reconstruction.** *Parked 2026-06-19 ("todo the actual commands; see how efficient we can be without it").* Reconstruct the canonical command SEQUENCE per maneuver (the replayable playbook), not just the co-occurrence map. Deferred deliberately: (a) **secrets** — sampled commands embed CF account/zone IDs and an OAuth-token `awk` extraction; storing them = indexing secrets; (b) **redundant** — the commands already live in `changelog.jsonl` (`tool_bash` summaries). The signal map is a 3.3 KB index of which `(project, signal)` cells are non-empty; the actual command is one on-demand query away (`jq 'select(.project==X and (.summary|test(SIGNAL)))'`), verified working. Revisit only if on-demand recovery is too slow or a guided `/playbook` UX is wanted — and scrub secrets at reconstruction time.

**Next:**
- [x] **Wire `--related` + `--maneuvers` into `/focus`** — both are orientation lenses; /focus is their natural home (SKILL.md edit calling the builder's query modes). Maps densify on their own as sessions land.
- [x] **Method doc** `docs/COOCCURRENCE.md` — grain decisions, the G²-vs-z saturation finding, signature catalog, the index-not-store architecture. *(done)*
- [ ] **Sequence/order edges (only if revisited)** — composition is co-membership; timestamps allow directed edges (tag→release→deploy) for a maneuver-shape map. Drifts toward the recipe view, so low priority.

**Findings worth keeping:**
- Entities must be STRUCTURED fields (project, files_changed, detected signals), **never tokenized summary prose** — the prose term-graph attempt produced machinery cliques (agent/explore/completed) and was redundant with the existing Qdrant semantic path. ("We already had entities.")
- Maneuver map is intrinsically thin (~29 maneuver-sessions) — maneuvers are punctual events. High-precision; grows with corpus depth, not with more modeling.

## Infrastructure
- [x] `npm install` pre-flight check in `/carto` skill
- [x] Connection status indicator for EventSource (SSE reconnect feedback)
- [x] Route-level error containment with an in-place recovery action
- [x] Retryable transcript failures with independent analysis fallback
- [x] ~~Briefings system~~ — replaced with project registry + /focus skill + enriched milestones

## Session viewer competitive review (queued 2026-10-29)

- **[ ] Compare review tasks, not feature counts.** Test Cartographer against
  [Claudoscope](https://claudoscope.com/),
  [Simon Willison’s timeline viewer](https://tools.simonwillison.net/claude-code-timeline),
  [VibeView](https://github.com/driangle/vibeview), and the tools named in
  [this discovery article](https://dev.to/gonewx/i-tested-4-tools-for-browsing-claude-code-session-history-17ie).
  Treat the article as leads, not verified competitor capability evidence.
  Use the same shareable/synthetic sessions: recover an output, review a file
  change, interpret search plus fetched pages, trace a failed operation, and
  return to the originating task. Record time/actions, loss of context,
  repeated-copy scores, keyboard/touch behavior, and provenance fidelity.
  Inspect actual products/source before drawing conclusions. Do not upload
  private transcripts to hosted viewers. Extend docs/landscape-survey.md with
  results; this queue item is not a completed competitive evaluation.


## Make Explorer useful: prioritized review work (2026-10-29)

- [ ] **P0 — Outcome-first session summary.** Default to the request, useful
  outputs, recorded conclusions and evidenced open issues. Group research by
  source and changes by artifact; suppress routine plumbing. No raw JSON or
  orchestration wrappers, including source drill-down. Preserve exact evidence
  without equating an assistant's final response with verified completion.
  First local pass implemented: Summary is the default; artifacts, last response,
  search/fetch bundles and historical failures are reviewable; typed evidence
  unwraps transport instead of printing JSON. Build, 51 focused unit checks and
  browser journeys passed. Still open: human acceptance and a stronger synthesis
  of findings/open issues across the work, beyond the last recorded response.
- [ ] **P1 — Documents as reviewable work.** Open a document from its session
  card into the existing rendered preview/diff. Show the exact session change
  and its contributing sessions; distinguish current disk content from the
  historical version. Extend beyond the currently indexed reviewable paths.
  Acceptance: find a brief, read it, and see what changed without the transcript.
- [ ] **P1 — GitHub destinations.** Link a recorded commit to its repository,
  diff and immutable file revision; attach PR/issue links when evidenced.
  Resolve the actual remote/worktree, retain local-only commits, and label
  cached versus freshly checked PR state. Extend recorded event-card URLs into
  the artifact/summary surfaces. Never infer merged/deployed from a commit.
- [ ] **P2 — Changes since my last review.** A stable checkpoint per project:
  new documents/images, commits, revised conclusions and unresolved failures.
  Let the user mark a bundle reviewed. Viewing is not approval; retries are not
  distinct outcomes. No notification stream and no reordering while reading.
- [ ] **P2 — Keep useful outputs.** Explicitly keep a selected scratch output
  as a local, versioned artifact with original path, content identity and source
  session. It must survive temporary-file cleanup. Do not silently copy every
  file or label the most recent variant “final.”

Prioritize usable summaries and document/GitHub destinations before making a
board refresh faster. The board should lead to recoverable work.

## Interaction audit follow-through (2026-10-29)

Contract: [interaction style guide](docs/INTERACTION_STYLE_GUIDE.md).
Evidence and reproduction: [audit](docs/INTERACTION_AUDIT_2026-10-29.md).
Implementation and verification: [follow-up](docs/INTERACTION_FIXES_2026-10-29.md).
Human acceptance of the summary remains open.

- [x] **IA-01 — Whole commit header target.** Title, metadata and whitespace
  activate the sole action; multiple sources use one native summary, a single
  source uses a direct anchor. Preserve named source links and keyboard behavior.
- [x] **IA-03 / IA-06 — Recovery and dismissal.** Add local file Retry through
  the existing request owner; dismiss transient timestamp detail before closing
  the inspector. Preserve file, contributor, review mode and focus.
- [x] **IA-04 / IA-07 — Navigation parity.** Persist Summary/Conversation in the
  canonical route; expose native file-result links with modified-click support.
- [x] **IA-05 — Typography floor.** Bring shared-directory and outcome metadata
  to the 16px / weight-500 floor; verify long paths and 390px layout again.
- [x] **IA-08 — Scope-aware live updates.** Apply the existing live-watch work
  to scoped invalidation/counts while preserving stable reading position.
- [ ] **IA-02 — Summary usefulness.** Acceptance gap belongs to the outcome-first
  summary item above: evidence-backed findings and open issues across the work,
  beyond the last assistant response. Explicitly headed findings, decisions,
  validation and next steps are now indexed across main-agent responses, with
  exact sources and attribution. Unlabelled conclusions and current resolution
  are not inferred. Requires human review, not only copy checks.


## Extend review patterns (2026-10-29 opportunity sweep)

Source evidence, proposed behavior and acceptance checks:
[Review opportunities](docs/REVIEW_OPPORTUNITIES_2026-10-29.md).
Implemented locally; [verification and limits](docs/REVIEW_REGROUPING_2026-10-29.md).
Human review remains separate from these mechanical checks.

- [x] Restore access to grouped search members; replace lossy 120-character
  grouping and the arrow-only similar-results control with identity-preserving bundles.
- [x] Reveal all loaded outcomes, Day files and clipped event prose; make preview
  limits reversible and distinguish content expansion from metadata disclosure.
- [x] Compact scope controls on reading views while retaining active filters,
  interval semantics and freshness; show useful work in the first mobile viewport.
- [x] Group file operations/errors/sources by exact file identity; pair commands
  with their results inside one review unit and retain exact source navigation.
- [x] Render meaningful file-change provenance where supported; retain unavailable
  source states instead of replacing them with plausible descriptions.
- [x] Apply native primary targets to Day commits, Recall results and event cards;
  align Read conversation with the reader's actual destination.
- [x] Share Recall context without changing rank; provide local result-detail retry
  and omit empty optional session recall.
