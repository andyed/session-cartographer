---
name: carto
description: Open the Session Cartographer Explorer web UI for visual browsing of Claude Code and Codex session history.
allowed-tools:
  - Bash
---

# Carto

Launch the Explorer web app for the human to browse session history visually.

The Explorer reads the same shared corpus as `/remember`, so it shows **both
Claude Code and Codex** sessions — roughly half this corpus is Codex. Sessions,
search results and timeline cards carry an agent badge, and the facet bar has an
agent dimension (`?fa=codex` in the URL) for narrowing to one producer. This
skill runs from either agent; nothing about it is Claude-specific.

Resolve `ROOT` from `CARTOGRAPHER_ROOT`, `CLAUDE_PLUGIN_ROOT`, or
`PLUGIN_ROOT`. If none is set, derive the plugin root from this skill's
reported base directory (`../..` from `skills/carto`); use the conventional
checkout only as a legacy fallback.

## Turn on Turbo where it is cheap

The Explorer's search and memory views are served by Turbo. Before launching,
let the controller decide from this machine's RAM:

```bash
ROOT="${CARTOGRAPHER_ROOT:-${CLAUDE_PLUGIN_ROOT:-${PLUGIN_ROOT:-$HOME/Documents/dev/session-cartographer}}}"
node "$ROOT/scripts/cartographer-turbo.js" enable --if-recommended
```

Report the `action` in one line, with `plan.estimate_mb` and `plan.total_ram_gb`:

- `enabled` — 16 GB+ RAM and the corpus fits in 8% of it. Say Turbo is now on
  for Claude Code and Codex, roughly how much memory it holds, and that
  `/turbo disable` turns it off.
- `already_enabled` — say nothing unless asked.
- `ask` — the machine has under 16 GB, or the corpus would take over 8% of RAM.
  Do not enable it. Mention the estimate and that `/turbo enable` turns it on;
  on machines under 16 GB it then exits after 30 idle minutes to give the memory
  back. Launch the Explorer either way.

## Usage

```bash
ROOT="${CARTOGRAPHER_ROOT:-${CLAUDE_PLUGIN_ROOT:-${PLUGIN_ROOT:-$HOME/Documents/dev/session-cartographer}}}"
cd "$ROOT/explorer" && npm run dev &
sleep 3
open "http://localhost:2527/"
```

If the user provides a query, open with it pre-filled:
```bash
ROOT="${CARTOGRAPHER_ROOT:-${CLAUDE_PLUGIN_ROOT:-${PLUGIN_ROOT:-$HOME/Documents/dev/session-cartographer}}}"
cd "$ROOT/explorer" && npm run dev &
sleep 3
open "http://localhost:2527/?q=<query>"
```

The Explorer is a tool for the human, not the agent. Start it, open the browser, and tell the user it's ready.

`open` is macOS. On Linux use `xdg-open`, or just print the URL and let the user
click it — never block on the browser launching.

Transcripts resolve across both providers. Codex *archives* a finished session
(`~/.codex/sessions/...` → `~/.codex/archived_sessions/`), so a recorded path
goes stale while the data is still on disk; the transcript endpoints run the
`scripts/resolve-transcript.sh` ladder before reporting anything missing. If the
UI still says a transcript is unavailable, that is a real absence, not an
archive move.

The UI host serves timeline, search, sessions, and transcripts directly. It does
not need a second API process or require stopping Turbo. Verify a normal Explorer
endpoint as well as the memory status before reporting that the whole app works.

For the working-memory visual or Turbo entry point, start only the UI host:

```bash
cd "$ROOT/explorer" && npm run memory &
sleep 3
open "http://localhost:2527/memory"
```

All tabs remain reachable while Turbo is off. The memory page's explicit start/enable
action uses the shared managed controller. A running backend with the memory
API opens directly; an owned older backend offers Refresh Turbo. Do not start
another Explorer API process on Turbo's occupied port for this view.

## Handing the user a link

Prefer the Cartographer MCP tools to building an address by hand. `recall` and
`orient` print a `look:` link to their ranked results, and `show` returns one
checked link for a session, conversation, web research, diff, file, commit,
day, search, recall or train. `show(what="web")` lists this session's web
searches and page reads, subagents included.

Links for a person use `http://localhost:2527`: the Claude desktop app makes a
link of that, not of a `127.0.0.1` address. Health checks and API requests use
`127.0.0.1`, the only address the Explorer binds. The grammar below is for
states `show` does not cover.

## Deep links into Memory (share with the operator)

The Memory Desk is permalink-first: every state is a URL, the page's **Copy
link** button emits the canonical form, and reload / Back / Forward restore the
same level. An agent that wants a human to look at a session, a file review, or
a comparison should hand over a URL, not a description. The grammar below is
`normalizeMemoryRoute()` in `explorer/src/components/memory-route.js`; the
builder is `memoryHref()`. Defaults are omitted from canonical links, unknown
values fall back to the default rather than erroring, so a bad link opens the
live field silently. Check the value list before trusting a link.

Base: `http://localhost:2527/memory` (loopback, no auth; only meaningful on the
machine running the Explorer).

| Parameter | Values | Notes |
| --- | --- | --- |
| `session` | session id, `[\w-]{1,256}` | Opens the thread: span, observed-active time, edited files, observations, **Read conversation**, **Copy resume command**. The agent's own id is `CLAUDE_CODE_SESSION_ID` (chain: `CARTOGRAPHER_SESSION_ID` → `CLAUDE_SESSION_ID` → `CLAUDE_CODE_SESSION_ID` → `CODEX_SESSION_ID`). |
| `file` | URL-encoded absolute path | Requires `session`. Resolves only to an existing file **inside the corpus root** — `$CARTOGRAPHER_DEV_DIR`, the directory holding the five JSONL logs (default `~/Documents/dev`; see docs/SETUP.md) — that the session has recorded edit evidence for. A file outside the root, or an edit the hook logged as `Ran:` rather than `Modified:`, renders "not recorded as edited" instead of a diff. |
| `review` | `file`, `changes` | Only with `file`. `changes` is the Git diff bounded by the session's commits (never `HEAD`); omitted shows the file inside its session. |
| `diff` | `unified` | Split is the default and is omitted. |
| `view` | `field`, `wake`, `compare` | Which panel is primary. |
| `x`, `y` | `x`: `spanMs`, `activeMs`; `y`: `output`, `total`, `edit`, `files`, `research`, `commit`, `events` | Compare axes. |
| `hours` | integer 1–2160; the UI offers 1, 6, 24, 72, 168, 720, 2160 | Window length. Default 24. |
| `at`, `end` | ISO-8601 `Z` timestamp or 13-digit epoch ms | `at` is the replay cursor, `end` the window end (defaults to `at`). `at` is clamped into `[end − hours, end]`. Omit both for Live. |
| `q` | text ≤ 500 chars | The desk's local find. |
| `filter` | `all`, `flight`, `changed`, `landed` | Thread list filter. |
| `catchup` | `hour`, `day`, `return` | Catch-up scope. `checkpoint=<time>` pins the return point. |
| `focus` | `charts` | Overview is the default. |
| `kind` | `md` | Artifacts depth: documents only. |
| `panels` | comma list from `field,wake,compare` | Which panels are shown; all three is the default and is omitted. |
| `brush` | comma list of session ids, ≤ 100 | Highlighted sessions in the field. |
| `cam` | `x,y,scale`, scale 0.4–8 | Field camera. Identity is omitted. |
| `offset`, `sort` | integers | Thread-list paging. |
| `surface` | `activity`, `recall`, `day` | Results (Tasks/Files) is the default. `recall` lists every /remember call in the window, grouped by session, with calls that recorded no session under **Unattributed**. `day` is the day digest (`session-digest.js --day`): one local calendar day by project, every commit checked against git. |
| `day` | `YYYY-MM-DD` | With `surface=day`. The reader's local date; omitted, the view shows the day the window ends in. Picking a day also sets `from`/`through` to its local midnights, so a shared day link carries both. |
| `call` | call id, `[\w.:-]{1,128}` | Expands that call's ranked results: each row's served rank, a **marked used** marker when a `--touch` joined it exactly, and a fixed-window link to the episode it came from. With `session`, the task's own Recall section expands it too. |

Recipes:

```bash
BASE="http://localhost:2527/memory"
SID="${CARTOGRAPHER_SESSION_ID:-${CLAUDE_SESSION_ID:-${CLAUDE_CODE_SESSION_ID:-$CODEX_SESSION_ID}}}"
# This session's thread
echo "$BASE?session=$SID"
# A file this session edited, opened on its bounded diff
FILE=$(python3 -c 'import urllib.parse,sys;print(urllib.parse.quote(sys.argv[1],safe=""))' "${CARTOGRAPHER_DEV_DIR:-$HOME/Documents/dev}/repo/file.js")
echo "$BASE?session=$SID&file=$FILE&review=changes"
# Compare active time against commits, this session selected
echo "$BASE?view=compare&x=activeMs&y=commit&session=$SID"
# A 6-hour window ending at a moment, replayed rather than live
echo "$BASE?hours=6&at=2026-09-13T22:00:00Z"
# The day's recall searches, one call's results expanded
echo "$BASE?surface=recall&call=call-20260926T134113-60435"
# One calendar day by project, commits checked against git (PDT midnights shown)
echo "$BASE?surface=day&day=2026-09-26&from=2026-09-26T07:00:00Z&through=2026-09-27T07:00:00Z"
```

Before handing a link to the operator, confirm the host is up
(`curl -s -o /dev/null -w '%{http_code}' "$BASE"` → `200`); if it is not,
start it with the `npm run memory` block above. Older session links reopen the
session's last recorded 24-hour window after leaving the live field. File links
show the current local file, not a historical snapshot.

## Release trains (share with the operator)

A repository whose main checkout has `.git/release-train/` (mavericks today)
gets a live train view: what staging serves, the train gating now with its
riders, elapsed time against the usual staged-train spread and per-scenario
gate progress, the queue with each branch's pre-boarding check, held branches
with their reasons, and recent trains with their gate evidence. Each branch
links its session's Memory thread and lists its `Roadmap-Item:` trailers. When
someone asks how the train is doing, or you have just run `train.sh ready`,
hand them the link instead of pasting `train.sh status`.

```bash
echo "http://localhost:2527/trains?repo=mavericks"   # one repo; ?trains=mavericks also works
echo "http://localhost:2527/trains"                  # every repo with a train
curl -s "http://127.0.0.1:2527/api/trains?repo=mavericks"   # the same state as JSON
```

The page polls every 10 s while a train gates. The view only reads the train's
files; it cannot ready, hold or cancel anything. Contract, source layout and
ownership (why this is Cartographer's and not Roadmaip's):
`docs/RELEASE_TRAINS.md`.

## Examples

```
/carto
/carto shader
```
