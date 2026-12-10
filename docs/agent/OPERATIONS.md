---
summary: "Turbo, CLI transport, orchestration and end-of-session operational constraints."
read_when: ["Changing Turbo transport, startup awareness, timeout fallback or stdout draining", "Orienting agents, preserving wrapup or using practice diagnostics"]
---
# Operations

Moved from the root agent guides at `b9cf26d`. Historical measurements retain
their original scope; verify current behavior in the owning source. Inline code
paths are repository-relative. This reference preserves detail; root `AGENTS.md`
keeps the mandatory invariants and read triggers visible.

- **Ports:** 2526 (API), 2527 (UI), 6333 (Qdrant), 8890 (embeddings).
- **`project-families.json` is gitignored.** Run `generate-families.sh` to bootstrap from event logs.
- **Enrichment scripts modify `changelog.jsonl` in place.** Back up before running on large datasets.
- **An HTTP status is an answer, not an outage.** Both Turbo clients once treated a 4xx as a transport failure and retried on the file spool — which reaches the same process, so it re-ran the rejection and emitted a composite error naming two failures that did not exist. Only an unreachable service earns the spool. **A client's own timeout is not an outage either**: the service has the request and is still running it, so a spool retry ran the same query twice at once. That was every recall fallback in the 30 days to 2026-09-26 (6 of 260): a 1.7–2.7 s semantic stage outran the 1.5 s budget, the rerun outran the spool's 3 s, and the caller got a 13–89 s portable search. A sandbox's refused connect fails in ~90 ms, which is how the two are told apart. The recall budget (`TURBO_TIMEOUT_DEFAULT_MS`, 4000 ms) covers the slow tail, not the median, because missing it costs the portable CLI. Exit non-zero either way on the recall path: `cartographer-search.sh` reads any non-zero exit as "fall back to the portable CLI", and on a contract rejection that fallback is still correct.
- **One start at a time, and a newer service is kept.** `ensure` runs before every recall. A caller that finds a live pid with no `ready.json` waits for that start (`joinStartInFlight`) and callers that both find nothing are serialized by `start.lock`; before 2026-12-10 the second of two recalls sent in one message failed `ensure` and ran on the portable CLI for 22-96 s. A controller keeps a running service of its own or a later release (`runtimeServes`) and replaces only an older one, logging `replacing pid` to `server.log`; with exact-version matching, one agent on a lagging plugin restarted the shared service at nearly every agent switch. Regression: `tests/unit/turbo-concurrent-start.test.js`.
- **Copies out of step are reported, not repaired silently.** A copy records itself in `installs.json` beside the user config when the session-start hook runs (`resolve --json --record-install`); a bare `resolve`, `ensure` or a test records nothing, so checkouts and worktrees are not listed. Copies too old to record themselves are read from each agent's documented install location (`conventionalInstalls`; tests isolate it with `CARTOGRAPHER_AGENT_HOME`). `scripts/installs.js` reads the records against the disk, names a copy that is an older release or a different build of the same version, and `update` refreshes the others from the copy it runs in, refusing when that copy is the older one. A copy older than 2026-12-10 still replaces a newer service; that cannot be changed after the fact, which is why the notice exists.
- **A CLI that prints and then calls `process.exit()` waits for stdout first.** On macOS Node writes to a pipe asynchronously, so an exit straight after a large write ends the process before the pipe has taken everything: the reader gets a prefix cut mid-string, with exit code 0. The MCP server reads every CLI it spawns through a pipe, and its `standup` tool failed to parse at byte 65,536 once a checkout had a few hundred modified files. Falling off the end of the module is safe, because Node waits for pending writes. An explicit exit first awaits `process.stdout.write('', resolve)`, whose callback runs only after every earlier write has completed (`exitWhenFlushed` in `cartographer-standup.js` and `cooccurrence-graph.js`; `wrapup-coverage.js` and `session-digest.js --day` await the write itself). `tests/unit/cli-pipe-drain.test.js` reads through a reader that stalls after the first chunk, and a new large-output CLI belongs in it. The size that matters is the smallest buffer a reader can bring, so treat 8 KB as the bound: measured 2026-10-16, a shell pipe and a Node-spawned socket both cut a single write at 65,536 bytes, but standup's cuts under the MCP server included one at 8,192, and a Node parent's socketpair starts with an 8,192-byte send buffer (`net.local.stream.sendspace`). The explicit exits left in `hit-rate-report.js` (no-data message), `trust-digest.js --template` (a fixed 2.2 KB) and `infer-codex-project.js` (one name) print far less than that; their large outputs fall off the end.
- **Diff-shape quadrant labels:** bootstrap, construct, surgical, rework. Not "dangerous."
## How Claude should use this
When a user says "remember X" or needs context from a past session, use `/remember`. The skill runs the search, returns ranked results with transcript paths. **Read the transcript** to recover full context — the search result is the map, the transcript is the territory.
When a user says "explore" or wants to browse history visually, use `/carto` to start the web app and open the browser. That's a human tool — don't try to scrape it.
At the end of a productive session — or when a user says "wrap up" — use `/wrapup` to synthesize decisions, discoveries, and open threads into a milestone event. The milestone gets indexed and becomes searchable via `/remember`.
- **Turbo opt-in is user-global and provider-neutral.** Claude Code and Codex read the same `~/.config/session-cartographer/config.json`; do not add separate agent settings as competing sources of truth. Ordinary recall may use HTTP or the sandbox-safe private file transport, while control operations retain the portable CLI path.
- **Turbo awareness is guidance, not automatic retrieval.** When the shared preference is active, SessionStart may remind the agent to use `remember` for tasks that depend on prior work. Do not turn that into unconditional startup search; measure deduplicated session exposures against explicit result use.
## How Codex should use this




## Practice diagnostics

For recall-use evaluation, documentation loading, and worktree lifecycle work,
read [docs/CODING_PRACTICE.md](../CODING_PRACTICE.md). The read-only
`scripts/recall-practice-audit.js` joins existing telemetry and optional transcript
evidence; `scripts/worktree-review.mjs` checks an explicit release target.
Neither runs automatically or changes authored plans, hooks, or worktrees.
