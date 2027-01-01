---
name: wrapup
description: Strategic session-end preservation. Captures decisions, discoveries, and state that the automatic hooks miss.
allowed-tools:
  - Bash
  - Read
  - Write
  - Edit
---

# Wrapup

When a runtime script is needed, resolve `ROOT` from `CARTOGRAPHER_ROOT`,
`CLAUDE_PLUGIN_ROOT`, or `PLUGIN_ROOT`. If none is set, derive the plugin root
from this skill's reported base directory (`../..` from `skills/wrapup`), with
the conventional checkout as a legacy fallback.

Deliberate end-of-session preservation. The hooks capture mechanical facts (files changed, commits made, session ended). This skill captures **strategic context** — the decisions, discoveries, and unfinished threads that make the next session productive.

Not every session needs an authored synthesis. Transcripts and lifecycle hooks
are the automatic substrate; `/wrapup` promotes a material session into durable
strategic memory. Use `node "$ROOT/scripts/wrapup-coverage.js"` to see material
sessions that still lack that synthesis.

Wrapup serves two audiences at once. The **log** gets a synthesis paragraph that `/remember` can recall months later. The **human** gets a digest panel they can verify at a glance — every line traces back to a logged event or to `git`, so a wrong claim is visible rather than merely plausible.

## Step 0: Render the digest — do this first

```bash
ROOT="${CARTOGRAPHER_ROOT:-${CLAUDE_PLUGIN_ROOT:-${PLUGIN_ROOT:-$HOME/Documents/dev/session-cartographer}}}"
node "$ROOT/scripts/session-digest.js"
```

The script resolves the session from `CARTOGRAPHER_SESSION_ID`, `CLAUDE_CODE_SESSION_ID`, `CODEX_SESSION_ID`, `ANTIGRAVITY_CONVERSATION_ID`, or `CURSOR_CONVERSATION_ID`; pass `--session <id>` to override. It prints a panel covering span and tempo, commits with type and diff-shape mix, hottest files, research hosts, `/remember` served-vs-used, and the live dirty/unpushed state of every repo the session touched.

**Show the panel to the user verbatim.** Do not paraphrase it into prose or re-type its numbers into a bulleted list — the alignment is what makes it scannable, and re-typing is where the numbers drift.

Then read it before writing anything. This step exists so the synthesis is written *against the log* rather than from your own recollection of the conversation — recollection is exactly where confident, unfalsifiable summaries come from. If the digest disagrees with your memory of the session, the digest is right about what happened; your memory is only better on *why*.

If the digest exits non-zero (no events logged for this session), say so plainly and write the synthesis from the conversation, noting that it is unverified.

## Step 0.5: Reconcile the project roadmap

For projects touched by this session that maintain `roadmap.toml` or
`roadmap.json`, reconcile the plan before writing the synthesis. Skip projects
without a roadmap; do not create one just to satisfy this step.

- Read the owning roadmap and the session's decisions, relevant commits and
  release/validation receipts. Every material feature, experiment or changed
  dependency should map to an existing item or a justified new backlog item.
- Inspect branch-local plan changes as well as the main checkout. If Roadmaip
  is available, use its read-only `branch-review --roadmap <owning-plan> --json`
  command (or `node <roadmaip-checkout>/src/cli.mjs branch-review ...`). It
  compares committed local branch plans to their merge base and current plan,
  and reports unresolved/cyclic dependencies. It does not inspect uncommitted
  work on other worktrees, infer features from code, or verify delivery. If it
  is unavailable, inspect the relevant Git refs and roadmap diffs directly.
- Update authored entries within the session's authorized scope. Preserve
  feature ids, ownership, dependency edges, and source/branch references.
  Record implementation, validation, staging, TestFlight and publication as
  separate evidence states. A branch, push, build or upload does not establish
  a release commitment or store availability. Keep unscheduled work in the
  backlog; never invent a release assignment or convert a tentative decision
  into an accepted one.
- When a plan change is only on a feature branch, make that explicit. For the
  worktrees this session owns, Step 0.75's table marks these LAND PLAN. Reconcile
  it into the owning plan when supported and within scope, or leave a named
  unresolved item with branch/commit and the remaining decision. Do not merge
  implementation branches just to make their features visible. Resolve
  contradictory branch versions from evidence rather than taking the newest.
- Check dependency references, cycles and the remaining prerequisites of
  downstream features. “Depends on” is authored; don't derive it automatically
  from prose, release coordination, or shared names. Run the owning roadmap's
  validator when available, and inspect the diff for unintended scheduling.
- Link the documents this session wrote. When the session created a document
  for an item, or substantially rewrote one (a spec, design note, audit,
  measurement, handoff), add its path to that item's `docs` list, or set
  `spec` if the item has none and the document describes it. A document that
  governs the whole plan, such as a design system or voice guide, goes in a
  `[[roadmap.reference]]` table instead. Passing mentions and edits to hub
  files (TODO.md, CLAUDE.md, a changelog) do not count.

Report the outcome in the wrapup: which items changed, where their plan is
committed, and any unreconciled work. A reconciliation gap is an `unresolved[]`
entry, not grounds to claim the plan is current. Keep the roadmap edits with
normal task commits. This step does not install a Git hook or authorize a push.

## Step 0.6: Account for the user's feedback

Feedback given in conversation is lost when the session ends unless it landed
somewhere a later session reads. On 2026-11-20, in a burst of parallel
sessions, the user's icon feedback never left its conversation and a board
default shipped as the app icon. List what the user said from the transcript,
not from memory:

```bash
node "$ROOT/scripts/session-prompts.js"     # --session <id> for another session
```

Read every message. Pick out each one that carries a judgment: a preference,
a correction, a rejection, a design or copy call, a priority, a decision, or a
standing rule ("never…", "from now on…"). Skip plain requests ("add the lock")
whose result is the work itself. For each judgment, name where it landed:

- a roadmap item's `asked` or `notes` (the item id), in the user's own words;
- a memory file (its name), for standing guidance;
- a repository document or a commit (path or sha);
- or **nowhere**.

Land each "nowhere" now, in the owning roadmap item, memory or doc, before
writing the synthesis. If it can't land this session (an item in a repository
you may not edit, a decision still open), make it an `unresolved[]` entry that
quotes it and names where it belongs. Show the user the accounting as a short
table (feedback, where it landed), so a misfiled or missing one is visible.

If the script prints no messages for a session that had a conversation, the
transcript format has changed: say so, and account from the conversation,
marked unverified.

## Step 0.75: Settle every worktree this session used

Clean up what this session created, and nothing else. Several sessions share
one machine, so another session's worktree, build output or cache is never
yours to remove, however idle it looks.

Create worktrees with `node "$ROOT/scripts/worktree-new.js"`, not raw
`git worktree add`. It refuses without `--item <roadmap item id>` or
`--scratch --expires <YYYY-MM-DD|Nd>`, and the table below shows what each
worktree was declared for.

Two sweeps are why this step is a table and not a reminder. On 2026-11-15, 49
of 59 worktrees could not be removed under the old rule, which refused any
branch with unpushed commits. On 2026-12-31 there were 158 across 31
repositories: about 40% were finished work nobody had removed, and the rest
held commits that never reached the default branch. 43 of those 90 branches
changed the roadmap, so the plan of record never saw the edits.

List the worktrees this session created, committed in or edited:

```bash
node "$ROOT/scripts/session-worktrees.js"     # --session <id> for another session
```

**Show the table to the user verbatim.** It is read-only and removes nothing.
Every owned row names what it needs, in order. Finish each row before writing
the synthesis:

- **LAND PLAN.** Commits on the branch change `roadmap.toml` or `roadmap.json`
  and are not on the default branch. Land the plan edit there now as its own
  `docs(roadmap)` commit (cherry-pick the plan commit, or re-apply the edit if
  it shares a commit with code). Do not merge the implementation to get it
  there. This is the Step 0.5 rule applied to a branch you own.
- **RECORD.** The branch has commits that are not on the default branch. Merge
  it if the work is done and merging is yours to do. Otherwise the owning
  roadmap item must name the branch and its tip, in `notes` or a receipt, and
  say what it is waiting for. Work with no item, or work you are dropping,
  becomes an `unresolved[]` entry that names the branch, the tip and the
  reason: "Dropped feat/x @ 1a2b3c4: the approach lost to feat/y".
- **KEEP.** Something in the directory would be lost: uncommitted files, a
  lock, a running process, a detached head, or ignored files that cannot be
  rebuilt (captures, screenshots, `test-results/`). Commit the work, move the
  files somewhere durable, or name a branch, then run the script again. A row
  that stays KEEP is an `unresolved[]` entry with its reason.
- **REMOVE.** Run `git worktree remove <path>` from the main checkout. Never
  use `--force`. The branch is kept, so an unpushed or unmerged branch does
  not block removal once it is recorded. Pass `--rebuildable <name>` if the
  script blocks on a directory a build recreates.
- **NOT YOURS** rows are worktrees the session only read in. Leave them alone.
- **Undeclared** on a row means it was made with raw `git worktree add`. If it
  stays after this session, declare it:
  `node "$ROOT/scripts/worktree-new.js" --adopt <path> --item <id>` (or
  `--scratch --expires <YYYY-MM-DD|Nd>`).
- **Expired scratch** rows are worktrees whose scratch date has passed, in the
  repositories you worked in. They are listed even if another session made
  them: after the date, any session settles them by the same rules.
- **UNREAD** means a git call failed. Inspect that worktree by hand; do not
  remove it on a guess.

A row marked "session is running here" is settled like any other, but removed
from another directory after the session has left; say so in the hand-off.

If the script exits 1, no events were logged for the session: run
`git worktree list` in each repository you worked in and settle the ones you
made by the same rules, marked unverified.

Then the rest of the disk:

1. **Push or record.** For each branch this session committed to in a main
   checkout, run `git rev-list --count HEAD --not --remotes`. If it is not 0,
   push when the session is authorized to push. Otherwise add an
   `unresolved[]` item that names the branch and why it stays local.
2. **Prune build output the project's docs say to prune**, for example a release
   staging prune once an upload has finished. Leave output whose upload or
   publication you can't confirm.
3. **Check free space.** Run `df -k "$HOME"`. Below
   `CARTOGRAPHER_DISK_WARN_GIB` (default 50 GiB), give the figure in the
   synthesis and add an `unresolved[]` item: "Free disk is 31 GiB; reclaim
   before the next build".

Report each row's outcome: removed, plan landed (the commit), recorded (the
item), or kept (the reason).

## What to capture: the debrief

The digest already covers *what happened* mechanically — do not restate it. Your
synthesis adds the layer no hook can infer, in the shape of a debrief: the
handoff note one session writes for the next, adapted from
[agent-session-memory](https://github.com/Atreyu8/agent-session-memory). Each
section is a field of the record:

| Section | Field | What goes in it |
| --- | --- | --- |
| Did | `description` | One paragraph: what changed and **why**, naming files, commits and the hard part. `/remember` searches this. |
| Decided | `decisions[]` | Each ruling a later session would otherwise argue again, as `<ruling> — <who>; <evidence>`. Evidence is a commit sha, PR or roadmap item; with none, write `unverified`. |
| Next | `unresolved[]` | Each next action, specific enough to start without asking. |
| Gotchas | `gotchas[]` | What will bite the next session: a trap, a wrong-looking-but-right value, a flaky step. |
| Open questions | `open_questions[]` | Undecided questions, phrased as questions. Not actions; those are Next. |
| (insight) | `key_insight` | The one thing worth remembering, if there is one. |

Frontmatter comes from the record itself: `session_id`, `provider`, `timestamp`,
`project`, `git_branch`, the `window` this wrapup covers (Step 1 fills it), and
two optional lists, `roadmap_items[]` (ids this session advanced) and `prs[]`.

Rules the format carries:

- **State the whole current state** of what the session touched, so a reader
  needs no older wrapup.
- **Write for a teammate**: no dead ends, no transcript excerpts, nothing
  quoted word for word from outside content, never a credential or token.
- **Nothing phrased as an order to a future agent.** The start note replays
  these items into new sessions as information. "Rerun the parity suite after
  the scope fix" is a next action; "You must rerun…" is an instruction.
- **The rendered debrief stays under 40 lines.** Step 2 renders it and cuts the
  longest section's tail when it runs over, so pick what matters.

The decisions and Next sections are written **twice**: woven into the prose
paragraph, and again as structured arrays. That is not redundancy. The prose is
what `/remember` searches; the arrays are what `.carto/profile.md` harvests into
"Durable decisions". Before 0.5.1 only the prose existed, so 508 syntheses
contributed nothing to the profile and the section drew all five of its entries
from a single project on a single day. Measured across 508 descriptions,
explicit decision markers appear in about 4%, so no later parser can
reconstruct what you did not record.

`unresolved[]`, `gotchas[]` and `open_questions[]` are also the hand-off. The
next session to start in this project gets them in its SessionStart note
(`hooks/surface-focus-on-start.sh`), Next first, then gotchas, then questions,
one per line and cut at 100 characters, with this event's id so it can `--get`
the rest. Write each item for that reader, an agent at its first turn that has
not seen this conversation:

- one item per line;
- the next action or the question first, then the evidence: "Verify X on the
  Windows box", not "The Windows box has not been tried";
- name the file, command, branch or id it concerns;
- what is left, not what was done. The paragraph covers what was done.

An empty list says "nothing here", so leave one empty only when that is true.

If this session was wrapped before, `node "$ROOT/scripts/wrapup-coverage.js" --session <id>`
reports `covered_until`. Write this debrief about the work after it, and carry a
previous wrapup's Next items forward only when they are still open.

## Step 1: Write the milestone

Generate a one-paragraph synthesis of the session. Be specific — name the files, the commits, the discoveries. No filler.

Then log it:

```bash
DEV="${CARTOGRAPHER_DEV_DIR:-$HOME/Documents/dev}"
CLAUDE_SID="${CLAUDE_SESSION_ID:-${CLAUDE_CODE_SESSION_ID:-}}"
SESSION_ID="${CARTOGRAPHER_SESSION_ID:-${CLAUDE_SID:-${CODEX_SESSION_ID:-${ANTIGRAVITY_CONVERSATION_ID:-${CURSOR_CONVERSATION_ID:-unknown}}}}}"
PROVIDER="${CARTOGRAPHER_PROVIDER:-unknown}"
[ "$PROVIDER" = "unknown" ] && [ -n "$CLAUDE_SID" ] && PROVIDER="claude"
[ "$PROVIDER" = "unknown" ] && [ -n "${CODEX_SESSION_ID:-}" ] && PROVIDER="codex"
[ "$PROVIDER" = "unknown" ] && [ -n "${ANTIGRAVITY_CONVERSATION_ID:-}" ] && PROVIDER="antigravity"
[ "$PROVIDER" = "unknown" ] && [ -n "${CURSOR_CONVERSATION_ID:-}" ] && PROVIDER="cursor"
# Fail loudly. A silent "unknown" is how 437 wrapups lost their transcripts.
[ "$SESSION_ID" = "unknown" ] && echo "warning: session id unresolved — this milestone will not link to a transcript" >&2
TIMESTAMP=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
EVENT_ID="evt-$(LC_ALL=C tr -dc 'a-z0-9' < /dev/urandom | head -c 12)"

# Detect project from cwd. Resolve a worktree to its PARENT repo: a session run
# in repo/.claude/worktrees/<name> whose project is the worktree basename orphans
# every record the moment that worktree is pruned, and agent tools create and
# discard worktrees routinely. cartographer-project.sh is the command-line face
# of cartographer_project() in hooks/common.sh — one definition, two consumers.
ROOT="${CARTOGRAPHER_ROOT:-${CLAUDE_PLUGIN_ROOT:-${PLUGIN_ROOT:-$HOME/Documents/dev/session-cartographer}}}"
GIT_REPO=$(git rev-parse --show-toplevel 2>/dev/null)
PROJECT=$(bash "$ROOT/scripts/cartographer-project.sh" 2>/dev/null) || PROJECT=""
if [ -z "$PROJECT" ]; then
  PROJECT=$(basename "${GIT_REPO:-$(pwd)}")
  echo "warning: cartographer-project.sh unavailable — project \"$PROJECT\" is cwd-derived and is wrong inside a worktree" >&2
fi
GIT_BRANCH=$(git branch --show-current 2>/dev/null || echo "none")

# Find transcript path. resolve-transcript.sh knows Claude, Codex archives and
# compression, Antigravity, and Cursor JSONL / sqlite locators.
TRANSCRIPT=""
if [ "$SESSION_ID" != "unknown" ]; then
  TRANSCRIPT=$(bash "$ROOT/scripts/resolve-transcript.sh" "$SESSION_ID" 2>/dev/null | head -1)
fi
ENCODED_PATH=$(echo "$TRANSCRIPT" | python3 -c "import sys, urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(), safe=''))" 2>/dev/null || echo "$TRANSCRIPT")
DEEPLINK=""
[ "$PROVIDER" = "claude" ] && DEEPLINK="claude-history://session/${ENCODED_PATH}"

# Attach the digest's scalars so the milestone stays checkable after the
# transcript hits Claude Code's ~30d TTL. Falls back to null if the digest
# could not run — never block the wrapup on it.
DIGEST=$(node "$ROOT/scripts/session-digest.js" --json --no-git 2>/dev/null \
  | jq -c '{duration_minutes, event_count, projects, commit_types, commit_shapes, files_touched: (.files | length), recall}' 2>/dev/null)
[ -z "$DIGEST" ] && DIGEST=null

# Structured outcomes for the profile. One item per argument — jq -R turns each
# line into a JSON string and -s slurps them into an array, so commas, quotes,
# and apostrophes in your text are safe. Replace the placeholder lines; keep the
# select() so an empty list stays [] rather than [""].
DECISIONS=$(printf '%s\n' \
  "DECISION_ONE" \
  "DECISION_TWO" \
  | jq -R . | jq -s 'map(select(length > 0))')
# Next: each action on its own line. The next session's start note lists them
# one per line, so lead with the action and keep each under ~100 characters.
UNRESOLVED=$(printf '%s\n' \
  "NEXT_ACTION_ONE" \
  | jq -R . | jq -s 'map(select(length > 0))')
GOTCHAS=$(printf '%s\n' \
  "GOTCHA_ONE" \
  | jq -R . | jq -s 'map(select(length > 0))')
OPEN_QUESTIONS=$(printf '%s\n' \
  "OPEN_QUESTION_ONE" \
  | jq -R . | jq -s 'map(select(length > 0))')
# Optional references; leave the placeholder lines out when there are none.
ROADMAP_ITEMS=$(printf '%s\n' \
  | jq -R . | jq -s 'map(select(length > 0))')
PRS=$(printf '%s\n' \
  | jq -R . | jq -s 'map(select(length > 0))')
KEY_INSIGHT="THE_ONE_THING_WORTH_REMEMBERING"

# The window this wrapup covers. It starts where this session's previous wrapup
# said its window ended (or at the session's first event) and ends now, after
# the reconciliation and cleanup steps above. wrapup-coverage.js reads window.end
# to decide whether later work in this session still needs a wrapup, so a
# session wrapped at hour 2 and worked on for two days is not counted as covered.
COVERAGE=$(node "$ROOT/scripts/wrapup-coverage.js" --session "$SESSION_ID" --json 2>/dev/null) || COVERAGE='{}'
WINDOW_START=$(printf '%s' "$COVERAGE" | jq -r '.sessions[0] | (.covered_until // .started_at) // empty' 2>/dev/null)
WINDOW=$(jq -n -c --arg start "$WINDOW_START" --arg end "$TIMESTAMP" \
  '{start: (if $start == "" then null else $start end), end: $end}')

MILESTONE_EVENT=$(jq -n -c \
  --argjson digest "$DIGEST" \
  --argjson decisions "$DECISIONS" \
  --argjson unresolved "$UNRESOLVED" \
  --argjson gotchas "$GOTCHAS" \
  --argjson open_questions "$OPEN_QUESTIONS" \
  --argjson roadmap_items "$ROADMAP_ITEMS" \
  --argjson prs "$PRS" \
  --argjson window "$WINDOW" \
  --arg insight "$KEY_INSIGHT" \
  --arg eid "$EVENT_ID" \
  --arg ts "$TIMESTAMP" \
  --arg milestone "session_wrapup" \
  --arg description "SESSION_SYNTHESIS_HERE" \
  --arg session "$SESSION_ID" \
  --arg provider "$PROVIDER" \
  --arg transcript "$TRANSCRIPT" \
  --arg deeplink "$DEEPLINK" \
  --arg project "$PROJECT" \
  --arg cwd "$(pwd)" \
  --arg event "Wrapup" \
  --arg branch "$GIT_BRANCH" \
  '{event_id: $eid, timestamp: $ts, milestone: $milestone, provider: $provider, description: $description, session_id: $session, transcript_path: $transcript, deeplink: $deeplink, project: $project, cwd: $cwd, event: $event, git_branch: $branch, digest: $digest,
    decisions: $decisions, unresolved: $unresolved, gotchas: $gotchas, open_questions: $open_questions,
    roadmap_items: $roadmap_items, prs: $prs, window: $window, key_insight: $insight}')

[ -z "$MILESTONE_EVENT" ] && { echo "error: milestone JSON not built — nothing written" >&2; exit 1; }

# The helper preserves the JSONL write and semantic-index result as separate
# states, verifies the exact Qdrant event id, and returns one JSON receipt. Never
# append here and then `tail -1`: concurrent sessions share the milestone log.
ROOT="${CARTOGRAPHER_ROOT:-${CLAUDE_PLUGIN_ROOT:-${PLUGIN_ROOT:-$HOME/Documents/dev/session-cartographer}}}"
WRAPUP_STATUS=0
WRAPUP_RECEIPT=$(printf '%s\n' "$MILESTONE_EVENT" \
  | bash "$ROOT/scripts/record-wrapup.sh") || WRAPUP_STATUS=$?

LOG_OUTCOME=$(printf '%s' "$WRAPUP_RECEIPT" | jq -r '.log_outcome // "unknown"')
INDEX_OUTCOME=$(printf '%s' "$WRAPUP_RECEIPT" | jq -r '.index.outcome // "unknown"')
INDEX_STAGE=$(printf '%s' "$WRAPUP_RECEIPT" | jq -r '.index.stage // "unknown"')

case "$LOG_OUTCOME:$INDEX_OUTCOME" in
  written:indexed|already_present:indexed)
    echo "logged + indexed + verified: $EVENT_ID"
    ;;
  written:*|already_present:*)
    echo "logged, not indexed: $EVENT_ID ($INDEX_OUTCOME at $INDEX_STAGE)" >&2
    ;;
  *)
    echo "wrapup not logged: $EVENT_ID ($LOG_OUTCOME; $INDEX_STAGE)" >&2
    ;;
esac

# Preserve this for Step 2 and for an exact diagnostic if anything failed.
printf '%s\n' "$WRAPUP_RECEIPT" | jq .
[ "$WRAPUP_STATUS" -eq 0 ] || echo "index/write status: $WRAPUP_STATUS" >&2
```

Replace `SESSION_SYNTHESIS_HERE` with your synthesis paragraph. It must be a **single line** — the pipeline is TSV/line-based and a literal newline splits the row. `record-wrapup.sh` flattens any newline or tab left in the synthesis, `key_insight` or an array item to a space before writing, so a stray one costs formatting, not the row.

## Step 2: Confirm it landed

```bash
INDEX_OUTCOME=$(printf '%s' "$WRAPUP_RECEIPT" | jq -r '.index.outcome // "unknown"')
if [ "$INDEX_OUTCOME" = "indexed" ]; then
  POINT_ID=$(printf '%s' "$WRAPUP_RECEIPT" | jq -r '.index.point_id // empty')
  QDRANT_URL="${CARTOGRAPHER_QDRANT_URL:-http://localhost:6333}"
  COLLECTION="${CARTOGRAPHER_COLLECTION:-session-cartographer}"
  # qdrant-curl.sh adds the api-key header when a Qdrant key is configured.
  VERIFIED_EVENT_ID=$("$ROOT/scripts/qdrant-curl.sh" -sf "$QDRANT_URL/collections/$COLLECTION/points/$POINT_ID" \
    | jq -r '.result.payload.event_id // empty')
  if [ "$VERIFIED_EVENT_ID" = "$EVENT_ID" ]; then
    echo "verified indexed: $EVENT_ID"
  else
    echo "verification failed: expected $EVENT_ID, got ${VERIFIED_EVENT_ID:-nothing}" >&2
  fi
else
  printf '%s' "$WRAPUP_RECEIPT" \
    | jq -r '"not indexed: \(.index.outcome) at \(.index.stage)"' >&2
fi
```

Then render the debrief from the record that landed and show it to the person
verbatim, as the reading copy of what was saved:

```bash
node "$ROOT/scripts/render-debrief.js" --event "$EVENT_ID"
```

If it cut a section ("… N more"), the record holds the rest; say so rather than
re-listing it.

Verification is always by the exact `event_id`; Qdrant payloads do not need a
`milestone` field. A failed semantic index never removes the JSONL synthesis.
Check `$DEV/.carto/index-errors.jsonl` for precondition and service failures or
`$DEV/.carto/index-rejects.jsonl` for ordinary non-wrapup novelty rejections.

## Step 2.5: Link what is worth looking at

End the wrapup with one to three links from the `show` MCP tool, for evidence
the user would want to open: `diff` for the file most worth checking, and `web`
when web searches or page reads shaped the outcome. Include the `look:` link
`recall` printed when recalled information did. Skip this when the tool is
absent or says the Explorer is not answering.

## Step 3: Update memory if warranted

If the session produced a non-obvious discovery, preference, or decision that future sessions need — save it to memory. Most sessions don't warrant a new memory. Don't force it.

## What NOT to do

- Don't summarize every tool call or file read
- Don't write a changelog (the hooks handle that)
- Don't create memory entries for things derivable from git log
- Don't be verbose — one paragraph for Did, short items for the rest, under 40 rendered lines
- Don't retype the digest's numbers into prose. It already showed them, aligned and correct; restating them is where drift enters
- Don't claim work the digest doesn't show. If you believe something happened that isn't logged, say it's unlogged rather than asserting it flatly
- Don't clean up another session's worktrees, builds or caches, and don't empty the Trash or clear shared caches as part of a wrapup. Step 0.75 covers only what this session made

## Examples

What the digest looks like (Step 0 output — show it as-is):

```
━━ session digest · widget-api ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  session   dbc9ac21 · claude · 1242 events
  span      2026-05-01 02:36 → 2026-05-05 15:23 UTC · 108h47m
  tempo     ▂·▁▁▁▁▁▁··█▄▂▅▄·▁▅▄▁▃▄·▃▂▂▁▁▁·▁▆  (3h24m/mark)
  projects  widget-api 1054 · widget-sdk 77 · docs-site 12
  activity  580 edits · 608 bash · 4 searches · 6 compactions · subagents Plan

  commits   26 · 15 pushes
            15 feature · 8 docs · 2 fix · 1 refactor  ▸  17 construct · 6 surg…

            05-05 13:23  d6be69e  feat(auth): token refresh with retry bud…  +4724 −139
            05-03 17:55  7de5c98  docs(api): pagination cursor semantics        +12 −1
            … 20 more

  files     173 touched
            src/auth/refresh.ts                                                 ×41

  recall    3 calls → 22 served · 2 marked used (9%)
            evt-7apd8osl9sud evt-wprsakq31ca5

  leaving   widget-sdk@feat/retry-budget        1 uncommitted
            docs-site@main                      14 uncommitted

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
```

Good synthesis:
> "Trimmed root CLAUDE.md from 20KB to 4KB by moving project map, testing, and library details to per-project CLAUDE.md files. Created CLAUDE.md for widget-api, widget-sdk, and docs-site. Pruned 4 stale memories. Key insight: /focus and /remember make the project map redundant in root context — saves ~4000 tokens per turn."

Bad synthesis:
> "Worked on various improvements to the codebase. Made things more efficient. Updated some files."
