---
summary: "Composition-based tests, isolated fixtures and canonical browser harnesses."
read_when: ["Writing regression tests, testing provenance or selecting browser harnesses"]
---
# Testing

Written for the break-in period after the 0.7.5 line — facts, the pulse census,
and the recall scope fixes all landed within days of each other, and the bugs
they fixed share one shape.

## The failure mode this codebase actually has

Nothing errors. Every real defect found in the recall path returned a
confident, well-formed, wrong answer while every stage reported success:

| Defect | What it returned | What was there |
|---|---|---|
| Window applied after truncation | 1 event | 736 events, 22 sessions, 20 commits |
| Semantic window trimmed client-side | 0 of 500 in-window | a full 24h of matches |
| Project scoped by exact equality | 0 semantic rows | 9,943 indexed points |
| Commits from a worktree | no event | five pushed commits |
| Eval matcher at half of a label's words | ACT-R ahead on topical P@10, 0.58 to 0.56 | one-word matches; fixed, it trails 0.42 to 0.48 |

So the two instincts that feel like testing are the two that do not work here:

- **"It didn't error"** is not a signal. None of the above errored.
- **"It returned results"** is not a signal. Every one of them returned results,
  just from fewer sources than it should have.

What *is* a signal is **composition**: which ladders contributed, whether a
count matches an independent scan, whether an id can be fetched back. Assert on
those.

## Running the suite

```bash
npm run setup   # once per clone: the Explorer's dependencies
npm test
```

`npm test` runs `tests/run-unit.mjs`, which is the equivalent of this command
on any platform:

```bash
env -u CLAUDE_SESSION_ID -u CLAUDE_CODE_SESSION_ID -u CODEX_SESSION_ID \
  -u ANTIGRAVITY_CONVERSATION_ID -u ANTIGRAVITY_AGENT -u CURSOR_CONVERSATION_ID \
  -u CARTOGRAPHER_SESSION_ID \
  node --test tests/unit/*.test.js
```

It removes the inherited session ids, stops with a message when the Explorer's
dependencies are missing, and expands the file list itself. CI runs the same
script. Use Node 22 to match CI; the runner prints the current totals. One file:

```bash
npm test -- tests/unit/project-scope-parity.test.js
```

`npm run test:docs` runs the documentation routing checks.

Two smoke scripts exist for packaging: `tests/release-smoke.sh` and
`tests/source-marketplace-smoke.sh`.

One test needs a real Qdrant: `qdrant-start-services-key.test.js` starts one
through `start-services.sh` and checks that a keyless `text/plain` write gets
401. It skips unless `qdrant` is on `PATH` or `CARTOGRAPHER_TEST_QDRANT_BIN`
names the binary. It runs on its own storage dir and free ports and stops only
the process it started, so a live Qdrant on :6333 is safe.

The two hot hooks have a golden capture. `tests/fixtures/hook-rows/run.sh
<hooks-dir>` fires a fixed set of payloads (commands, writes, edits, commits
read from the reflog and from HEAD, a push, a failed call, every lifecycle
event) at a hooks directory in a throwaway workspace and prints the rows with
ids, timestamps, shas and the temp path masked. `expected.txt` beside it is the
pre-rewrite hooks' output; `hook-rows-golden.test.js` diffs the live hooks
against it byte for byte. To compare two hook versions directly, run the
script against each directory and diff — that is how the 2026-10-07 single-jq
rewrite was proved, with the old hooks checked out from `git show`.

`tests/private/` is gitignored and may contain maintainer-only benchmarks. It is
not needed by a fresh checkout or the public CI suite.

### Explorer build and browser regression

```bash
npm ci --no-audit --no-fund
npm ci --prefix explorer --no-audit --no-fund
npx --no-install playwright install chromium
npm run build --prefix explorer
node tests/browser/memory-entry.cjs
```

The browser harness launches its own Vite host and managed Turbo service on
temporary loopback ports, with a temporary corpus, transcripts, and config. It
exercises cold launch, live data, session/file permalinks, reload and history,
archived sessions, file review, Internals, and mobile layouts. It stops its own
service afterward; it does not use the user's live Explorer. Screenshots are
written to `carto-memory-browser-artifacts` under the OS temporary directory.

For a browser traffic comparison, run `node tests/browser/memory-traffic.cjs`.
Set `MEMORY_TRAFFIC_ROOT` to a baseline checkout to measure it with the same
harness. It reports completed HTTP transfer bytes (including headers) and
decoded API bodies (including open event streams) separately for loading,
12 seconds idle, and one new task. `--dense` verifies that the legacy response
exceeds 64 MiB before checking pagination and incremental transfers.

The file-review journey includes a real tracked file larger than 256 KiB:
an oversized diff keeps the current-file recovery path, the source preview is
bounded, and a download through the UI proxy must match every original byte.
`memory.test.js` separately covers UTF-8 and line boundaries, small diffs in
large files, and retained access checks; `turbo-entry.test.js` covers streamed
downloads and UI-origin rejection.

It also navigates from memory into timeline, search, project filters, sessions,
and transcripts, and verifies live event delivery with Turbo both off and on.
After building, run `node tests/browser/memory-entry.cjs --preview` to exercise
the same routes against the built preview host.

`node tests/browser/focus-workspace.cjs` verifies exact interval boundaries,
saved return points, range-editor dismissal and draft preservation, filtering,
file provenance, keyboard and pointer gestures, inspector return, and shared timeline scope.
Use `--preview` for the built Explorer or `--viewport-proof` for the focused
seven-day selection / one-day viewport regression. `--pointer-proof` isolates
native mouse selection, endpoint resizing, panning, cancellation, and the
inverted vertical timeline. Only the pointer-cancel event is synthesized; lost
capture is exercised with the browser's capture API during a native drag.
The complete journey includes these checks. Screenshots are written to
`carto-focus-workspace-artifacts`. CI runs the complete built-preview journey.

### Review grouping and interaction defenses

After building Explorer, run:

```bash
node tests/browser/search-review.cjs
node tests/browser/review-disclosures.cjs
node tests/browser/evidence-review.cjs
node tests/browser/command-review.cjs
node tests/browser/session-artifacts.cjs --preview --interaction-audit
```

The first four serve the built app from disposable localhost ports and intercept
APIs with explicit fixtures. The command proof places useful search terms beyond
a long shell prefix and requires them to remain visible at 390px, while exact
commands and source search remain intact. They never access the live corpus. They assert source
identity/rank recovery, full-text and preview disclosures, native actions and text
selection, file/operation pairing, error provenance and exact anchors. They complement
the real isolated-backend journeys, not substitute for them. Keep local browser runs
on cylon; send CPU suites to BIGFU according to workspace guidance.

`memory-entry.cjs --preview --interaction-audit` additionally captures first useful
content position in populated 390×844 Recall/Day views, local retry and preserved
file provenance. `focus-workspace.cjs --preview --layout-proof` isolates narrow
session lists, open filter panels and inspector return. The complete focus journey
also tests the compact reading editor and stable canonical scope.

### Image wall

`node tests/browser/image-wall.cjs` (add `--preview` after a build) runs the
Explorer against a fixture session that wrote three SVGs and read a fourth. It
checks that `scope=changed` keeps the three written ones and `scope=named` adds
the read-only one, that the document passes Wunderkammer's `validateCollection`,
that unnamed ids get 404, that the embedded wall loads every cover without SVG
scripts running or any request to a Wunderkammer server API, and that the tab
bar stays on one row at 390 px. Screenshots go to `carto-image-wall-browser-artifacts`.
The stall watchdog is covered in `tests/unit/image-wall.test.js` with a fake
worker, because a real TCC prompt cannot be produced in CI.

### Session map

`node tests/browser/session-map.cjs` (add `--preview` after a build) runs the
Explorer against a fixture session that uses ten stations, so the tape is at its
tallest, with one failed call, one background task reporting back and a
subagent. It checks what the unit tests cannot see: that the map, the scrubber
and the tape are all on the first screen at 1440x900, that the list's count of
calls is the tape's set with the model's steps named apart, that the Directions
look draws every candidate with no text under 16 px or under 8:1, and that at
390 px the whole map shows and nothing scrolls sideways. Screenshots go to
`carto-session-map-browser-artifacts`. It is not in CI's list yet.

The sidebar pane (`plugins/session-cartographer/hooks/carto-flow`, a hooks module the plugin's
`hooks/hooks.json` names under `modules`) draws with copies of `explorer/shared/flowmap`.
`tests/unit/carto-flow-flowmap-sync.test.js` fails when a copy drifts; run
`scripts/sync-carto-flow-flowmap.sh` after changing a shared file. The pane's own
tests run on the desktop app's engine, not on the terminal's older `claude`:
`"<app's claude binary>" plugin test plugins/session-cartographer`, where the binary is under
`~/Library/Application Support/Claude/claude-code/<version>/`.

### The GH Pages demo

`memory-entry.cjs` strips `VITE_DEMO` on purpose, so it says nothing about the
static demo — and the static demo is where the memory view was broken: it
called `/api/memory/*` and `/api/turbo/*`, routes `demo.js` had never heard of,
which 404'd against the hosting origin with no server there to notice.

```bash
node scripts/build-demo-memory.mjs --write
VITE_DEMO=true npm run build --prefix explorer
node tests/browser/demo-memory.cjs
```

It fails on a blank instrument, not just on an error: the field canvas must
have painted something other than a flat fill, the per-session hit targets must
match the fixture's session count, the Y-axis select must offer exactly the
axes the fixture can plot, and **any** `/api/*` request that reaches the
network is a hole in the static layer.

Both CI and release publication depend on the reusable Explorer workflow, which
installs Chromium with its Linux system dependencies. A browser or build failure
blocks publication. The install commands disable npm's automatic advisory call;
run an explicit dependency advisory audit separately when authorized.

## Four things that make a test lie

1. **A live session id.** Delta serving is real: a harness that inherits
   `CLAUDE_CODE_SESSION_ID` silently loses repeat results, so a passing test
   fails on the second run for reasons that have nothing to do with the code.
   Unset all four (`CARTOGRAPHER_SESSION_ID`, `CLAUDE_SESSION_ID`,
   `CLAUDE_CODE_SESSION_ID`, `CODEX_SESSION_ID`).

2. **A live semantic leg.** Both engines reach a real Qdrant, so a fixture
   corpus leaks real corpus ids into assertions — the suite then passes wherever
   the service is down and fails wherever it is up. `CARTOGRAPHER_SEMANTIC=0`
   pins the leg off in both; set it where each one reads it.

   - **In-process `hybridSearch`:** at the top of the file, before any import,
     since ES imports are hoisted:

     ```js
     process.env.CARTOGRAPHER_SEMANTIC = '0';
     ```

   - **A spawned `cartographer-search.sh`:** in the child's `env`, together with
     `CARTOGRAPHER_TURBO: '0'` or `--no-turbo`. The CLI ignored the variable
     until 2026-09-26, so tests that passed it still ran the leg against
     whatever Qdrant answered: a flag-set query for `abandonware` returned 30
     rows, all `source: semantic`, from the live corpus.
     `cli-semantic-flag.test.js` now fails if the CLI sends Qdrant or the embed
     server any request with the flag set. Tests that point
     `CARTOGRAPHER_QDRANT_URL` at `http://127.0.0.1:1` predate the fix; the
     dead port still works.

   - **Turbo ignores the caller's flag.** A Turbo-served query runs
     `hybridSearch` in the server process, and the recall request has no
     semantic field, so the server's own environment decides. A server started
     without the flag runs the leg for a caller that set it. A flag-set call
     that auto-starts the managed server passes the flag into it, and that
     server answers `semantic_status: "disabled"` for every caller until it
     exits. Keep Turbo off in any test that pins the leg.

3. **Telemetry writes.** A search run from a test or a shell pollutes the
   served, access and search-call logs. The first two change ranking through
   promote-on-reuse, and all three feed the attribution numbers. Send all three
   to `/dev/null` for any exploratory query:

   ```bash
   CARTOGRAPHER_SERVED_LOG=/dev/null CARTOGRAPHER_ACCESS_LEDGER=/dev/null CARTOGRAPHER_SEARCH_CALL_LOG=/dev/null
   ```

   Unsetting the session variables without redirecting is the worst case: the
   rows land in the live logs as sessionless calls that look like a runtime
   exporting no session. On 2026-09-26, 15 of a day's 26 sessionless served
   calls were one session replaying another agent's queries that way, and the
   smoke helper below, which then redirected only two logs, left 39 more rows
   in `search-calls.jsonl`.

4. **Index writes.** A hook test writes to the live index unless both service
   URLs are pinned. Every hook that logs an event backgrounds
   `scripts/index-event.sh`, and so does `cartographer-search.sh` on a
   zero-result query naming an unknown file or event id (through
   `hooks/log-knowledge-gap.sh`). The indexer has no off switch, and because it
   is detached, nothing fails. On 2026-09-26 the `session-cartographer`
   collection held 15 points from three hook test files (`session: testsess`,
   `sess-real-0001`) and 9 more from hooks run by hand in scratch directories.
   Spread `OFFLINE_INDEX_ENV` from `tests/unit/helpers/offline-index.js` into
   the child's `env`, and pin the same two variables for a hook you run from a
   shell. `live-index-isolation.test.js` fails any test file that runs an
   indexer-reaching script without them.

## Writing a test that can fail

**A fixture must prove it exercises the defect.** The bugs here are absences, so
a test that merely asserts "results came back" passes against the broken code.
Each test should carry a second assertion establishing that the fixture is hard
enough to matter:

```js
// Without this, the test below passes against the unfixed code.
const inWindowRank = unwindowed.items.findIndex((it) => it.id.startsWith('new-'));
assert.ok(inWindowRank >= 500,
  `the fixture must put in-window rows past FUSION_DEPTH (got rank ${inWindowRank})`);
```

Two traps found while writing exactly these fixtures:

- **BM25 clamps a term whose `df` exceeds about half the corpus** — idf goes
  negative and is clamped to zero. A fixture where *every* document contains the
  query term scores zero across the board and asserts nothing. Pad with
  non-matching documents.
- **An empty index with a project scope is not neutral.** It now correctly
  resolves to "nothing in scope", so a fixture handing `hybridSearch` an empty
  index and a project filter short-circuits before Qdrant is called. Give the
  index the project it claims to search.

The parity assertion worth copying: whatever the keyword ladder accepts, the
semantic filter must be able to name. If those diverge, one ladder is searching
a corpus the other cannot see.

## Break-in smoke checks

Run these after touching recall, scoping, or the logs. **Read the source mix,
not the row count.**

```bash
CLI() { env -u CLAUDE_SESSION_ID -u CLAUDE_CODE_SESSION_ID -u CODEX_SESSION_ID -u CARTOGRAPHER_SESSION_ID \
  CARTOGRAPHER_SERVED_LOG=/dev/null CARTOGRAPHER_ACCESS_LEDGER=/dev/null CARTOGRAPHER_SEARCH_CALL_LOG=/dev/null \
  bash scripts/cartographer-search.sh "$@" --limit 30 --format jsonl --all --no-turbo 2>/dev/null; }

# 1. A short window must still reach every ladder.
CLI 'commit fix' --project widget-web --since 24h | jq -r '.source' | sort | uniq -c

# 2. A family prefix must reach BOTH ladders — registered or not.
for p in widget widg web; do
  printf '%-12s %s semantic\n' "$p" "$(CLI 'shader palette' --project $p | jq -r '.source' | grep -c semantic)"
done

# 3. Unscoped, unwindowed results must be unchanged by any window/scope work.
CLI 'shader palette' | wc -l
```

A zero in check 1 or 2 for a ladder that should be present is the bug this
codebase keeps having. It will not announce itself.

**Counted answers must be checkable.** Every facts bucket ships the `event_id`s
behind it; fetch them back rather than trusting the number. `--get` needs no query
(a leading `_` placeholder from older callers is still accepted and ignored):

```bash
bash scripts/cartographer-search.sh --get evt-abc123,evt-def456
```

## Reconcile before you conclude

Two cheap habits that each caught something this cycle.

**Against a deterministic scan.** Ranking is not exhaustive; counting is. When a
window looks thin, count it independently before blaming the ranker:

```bash
CUT=$(date -u -r $(( $(date +%s) - 86400 )) +%Y-%m-%dT%H:%M:%SZ)
jq -r --arg c "$CUT" 'select((.timestamp//"")>=$c) | select((.project//"")=="<proj>") | .type' \
  ~/Documents/dev/changelog.jsonl | sort | uniq -c
```

**Against the previous implementation.** Before calling something a regression,
run the identical query against the old script and diff the output. A suspected
break in the prompts ladder turned out to be byte-identical to upstream — it was
the documented recency bias, not new damage. That check cost one command and
prevented a wrong fix.

## Know which server you are testing

Several turbo servers run at once from different checkouts and worktrees, and
they all look alike. A "verified" result from the wrong one is worse than no
result — this is the single most expensive mistake available here.

The reuse probe now reads the response body and requires `backend: "explorer"`
before adopting a port, so a stranger answering 200 is no longer mistaken for the
service. That fixes the *wrong process* case, not the *wrong checkout* case: every
legitimate Cartographer server passes that check, so two of them serving different
branches are still indistinguishable to the probe. Identify the checkout yourself.

```bash
PID=$(lsof -tnP -iTCP:2526 -sTCP:LISTEN | head -1)
lsof -a -p "$PID" -d cwd -Fn | tail -1     # which checkout is it serving?
```

To test your own build without disturbing anyone, bind a port you have confirmed
is free — a busy port silently leaves the *other* server answering your probes:

```bash
CARTOGRAPHER_TURBO_STATE_DIR=$(mktemp -d) CARTOGRAPHER_TURBO_URL=http://127.0.0.1:2611 node scripts/turbo-server.js &
sleep 9
lsof -tnP -iTCP:2611 -sTCP:LISTEN     # confirm the owner is your PID
# … probe it …
kill %1                               # or: rm -rf the state dir; the server exits on its own
```

Give a scratch server its own state dir, and end it. Six of these were found on
2026-09-13 still running from scratch dirs of sessions that had ended days
earlier, each holding a port. The server now treats its ready file as a lease:
if the state dir is removed, or `ready.json` is deleted or names another pid,
it exits within a couple of seconds instead of running unrecorded. Deleting
`ready.json` under the managed service (`~/Documents/dev/.carto/turbo`) stops
that service too; the next `/remember` respawns it.

The warm service holds its index resident, so **a code change needs a restart**
before any probe means anything.

## Known blind spots right now

- **Commits made from a `.claude/worktrees/` session write no event** — not
  `git_commit`, not even `tool_bash`. `/wrapup`'s digest shows an empty commits
  panel and the work is invisible to recall. Check `git log` and say so.
- **Codex commits made with a `workdir` carry no files.** Codex runs
  `exec_command` with the repo as `workdir` and sends the hook only
  `{command}`, with the session's cwd at the top level. A bare `git commit`
  from a session rooted at `~/Documents/dev` therefore resolves no repo: the
  row keeps git's own `[branch sha] subject` line and files under the
  session cwd's project, with no `| files:`, diff shape or URL. 37 of the 42
  `dev` commit rows from 2026-09-01 to 2026-09-26 are this. The transcript's
  `CommandExecution` item names the real `cwd`.
- **Codex still logs one commit per call.** The hook reads every commit a
  call made from the reflog only when the payload carries `duration_ms`,
  which Claude Code sends and Codex, as far as is known, does not. Without
  the call's start, a reflog window would pick up a concurrent session's
  commits. Codex keeps the HEAD path, which logs only the last commit of a
  call. That was one call in the 30 days to 2026-09-27.
- **A commit made after a Claude call returns is not logged.** The hook
  fires when the call returns, and a `run_in_background` command that
  commits later is outside the call's window. Codex's yielded commands still
  take the HEAD path, where the poll that collects the output can catch the
  commit: `1f977e3` (session `01a0df72`, 2026-09-26) was logged that way.
- **The digest's file list contains fragments** — `value.trim`, `console.log`
  and similar leak out of heredocs via the path extractor. Not files.
- **Archival recall is fixed for lookups, not for browses.** Since 2026-10-16 a
  query whose tokens all appear together in at most 10 candidates is a lookup and
  those candidates skip time decay (docs/SCORING.md), so a near-exact match on an
  old record comes back at any age. Since 2026-10-17 they are also lifted ×3, so
  it usually comes back first. A broad query still decays, by design: an
  old record that shares only common words with it still ranks under recent
  ones. Reach it with `--since` / `--before`; do not read its absence as an
  indexing failure. `node scripts/age-curve.js` measures both cases on the live
  corpus; `age-curve-gate.test.js` holds both engines to it in CI.
- **The access ledger is thin**, so hit-rate reports have little to join and new
  lenses have no utility signal yet.

## Triage

| Symptom | First check |
|---|---|
| A ladder missing from the source mix | Is the filter bound before truncation, or applied to the ranking? |
| Semantic returns 0, keyword returns rows | Project scope — is Qdrant being asked for exact equality? |
| A number looks too small | Count the window independently before blaming the ranker |
| Test passes locally, fails elsewhere | A live session id, or the semantic leg not pinned off |
| Test passes against known-broken code | The fixture does not exercise the defect — add the rank/parity assertion |
| API probe disagrees with the CLI | You are almost certainly talking to another checkout's server |
| Old material never surfaces | A browse query decays; did the query name it (≤10 candidates holding every token)? Scope with `--since` before assuming loss |
| Work missing from a digest | Committed from a worktree — verify with `git log` |
| Turbo misses rows that are in the logs | `cartographer-turbo.js status`: `index_freshness` and the per-log `watch` entries compare what each watcher consumed with the disk |
| `start` says Turbo did not become ready | The last `[turbo-control]` line in `server.log`: killed at the deadline, or exited with a signal before it. A `loading corpus` line from the same pid means the load had begun; `loaded ... in N ms` lines from earlier starts give its usual cost |

## Ground rules

- The plugin mirror must stay byte-identical: after editing
  `scripts/cartographer-search.sh` or `scripts/bm25-search.awk`, copy both to
  `plugins/session-cartographer/scripts/`. A guardrail test enforces it.
- Use the isolated headless Chromium harness for browser regressions and manual
  review for visual judgment. No MCP-based browser automation.
- Never let a "verified" claim rest on a run you did not confirm reached your own
  code — the right server, the right branch, the restart actually done.
