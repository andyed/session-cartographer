#!/usr/bin/env bash
# cartographer-search.sh — Unified search across all Claude Code session history.
#
# Usage: cartographer-search.sh <query> [--project NAME] [--limit N] [--format text|jsonl]
#        cartographer-search.sh --get IDS | --touch IDS | --thread ID   (no query needed)
#
# Flags and the query may appear in any order; "--" ends flag parsing. Run with
# --help for the full flag list.
#
# Searches (in order):
#   1. Qdrant semantic search (if available)
#   2. JSONL event logs + transcripts via grep+awk rank fusion
#
# Results are ranked via Reciprocal Rank Fusion (RRF) across sources,
# then deduplicated and sorted by combined score.
#
# Environment:
#   CARTOGRAPHER_DEV_DIR         — default: ~/Documents/dev
#   CARTOGRAPHER_CLAUDE_TRANSCRIPTS_DIR — default: ~/.claude/projects
#   CARTOGRAPHER_CODEX_TRANSCRIPTS_DIR  — default: ~/.codex/sessions
#   CARTOGRAPHER_CODEX_ARCHIVED_DIR     — default: ~/.codex/archived_sessions
#   CARTOGRAPHER_TRANSCRIPTS_DIR        — legacy Claude-only override
#   CARTOGRAPHER_SEMANTIC        — 0 skips the semantic leg: no Qdrant or embed
#                                  request is made. Any other value, or unset,
#                                  leaves it on. Portable path only: a Turbo
#                                  query runs in the server, which read its own
#                                  environment at startup (including a flag set
#                                  on the call that auto-started it). Pair with
#                                  --no-turbo for a keyword-only answer.
#   CARTOGRAPHER_QDRANT_URL      — default: http://localhost:6333
#   CARTOGRAPHER_QDRANT_API_KEY  — optional; sent as the api-key header. Without
#                                  it, the key file start-services.sh writes is
#                                  used for a loopback URL (scripts/qdrant-auth.sh)
#   CARTOGRAPHER_EMBED_URL       — default: http://localhost:8890/v1/embeddings
#   CARTOGRAPHER_EMBED_MODEL     — default: mxbai-embed-large
#   CARTOGRAPHER_COLLECTION      — default: session-cartographer
#   CARTOGRAPHER_DECAY_LAMBDA    — time-decay rate (default: 0.001, ~29-day half-life)
#   CARTOGRAPHER_DECAY_LOOKUP_MAX — a query whose tokens all appear together in at
#                                  most this many candidates is a lookup, and those
#                                  candidates are not decayed (default: 10; 0 = off)
#   CARTOGRAPHER_DECAY_LOOKUP_LIFT — those candidates' scores are multiplied by this
#                                  (default: 3; 1 = off; under 1 reads as 3)
#   CARTOGRAPHER_DENOISE         — 0 disables recall precision de-noising (self-hit
#                                  exclusions and ambient feed / plan-step salience
#                                  caps); any other value, or unset, leaves it on
#   CARTOGRAPHER_SERVED_LOG      — default: $DEV/served-log.jsonl (every displayed result)
#   CARTOGRAPHER_ACCESS_LEDGER   — default: $DEV/access-ledger.jsonl (every --touch)
#   CARTOGRAPHER_SEARCH_CALL_LOG — default: $DEV/.carto/search-calls.jsonl (standard calls)
#   CARTOGRAPHER_CONFIG          — default: ~/.config/session-cartographer/config.json
#   CARTOGRAPHER_EXCLUDE_PROVIDERS — producers whose records recall leaves out, e.g. "hermes";
#                                  else recall.exclude_providers in the config. Off by default
#   CARTOGRAPHER_TURBO           — explicit 1/0 override for the shared Turbo preference
#   CARTOGRAPHER_TURBO_URL       — default: http://127.0.0.1:2526
#   CARTOGRAPHER_SESSION_ID      — caller's session, for runtimes that export none of the
#                                  agent chain below (Hermes: pass $HERMES_SESSION_ID)
#   CARTOGRAPHER_PROVIDER        — caller's agent (claude, codex, hermes, antigravity); inferred when unset
#
# Every displayed result is appended to CARTOGRAPHER_SERVED_LOG (query, rank,
# source, event_id). Joined against the access ledger, this is the input to
# scripts/hit-rate-report.js — what fraction of served results actually get
# touched, broken out by rank and source. Run it after a stretch of /remember
# use to see whether ranking order predicts usefulness.
#
# --intent KEY restricts results to transcript turns tagged with a given
# prompt-intent (see classify-prompt-intent.js for the 17 keys). Intent lives
# only on Qdrant turn points, so --intent runs semantic-only — the keyword
# JSONL logs carry no intent and are skipped when it is set.

set -o pipefail

clock_ms() {
  if command -v perl >/dev/null 2>&1; then
    perl -MTime::HiRes=time -e 'printf "%d\n", int(time() * 1000)'
  elif command -v node >/dev/null 2>&1; then
    node -e 'process.stdout.write(`${Date.now()}\n`)'
  else
    printf '%s000\n' "$(date +%s)"
  fi
}

REQUEST_STARTED_MS=$(clock_ms)
REQUEST_STARTED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)

# cartographer_append: the one-write JSONL append the hooks use. Concurrent
# sessions search at once, and a row that leaves in two writes can be split
# by another session's row (hooks/common.sh has the measurement).
. "$(dirname "$0")/cartographer-common.sh" 2>/dev/null \
  || cartographer_append() { printf '%s\n' "$2" >> "$1"; }

append_portable_call_log() {
  local timestamp="$1"
  local requested_backend="$2"
  local elapsed_ms="$3"
  local stage_total_ms="$4"
  local result_count="$5"
  local fallback_reason="$6"
  local fallback_detail="$7"
  local log_dir floor_top="" floor_below=0 row

  # Written by the fusion awk; absent when fusion never ran. "-" is its
  # spelling of "no candidates": a tab is IFS whitespace, so a leading empty
  # field would be swallowed and the count read as the score.
  if [ -s "$TMPDIR/floor.tsv" ]; then
    IFS=$'\t' read -r floor_top floor_below < "$TMPDIR/floor.tsv" || true
    [ "$floor_top" != "-" ] || floor_top=""
  fi

  [ -n "$SEARCH_CALL_LOG" ] || return 0
  case "$SEARCH_CALL_LOG" in
    */*) log_dir=${SEARCH_CALL_LOG%/*}; mkdir -p "$log_dir" 2>/dev/null || true ;;
  esac

  # The row is built first and appended in one write: awk writes its own
  # output through a 4 KB stdio buffer, which a long query can overflow.
  # Text a caller or the environment supplies reaches awk through ENVIRON, as
  # the fusion awk's paths do: -v expands backslash escapes, so a Windows path
  # in fallback_detail (or a `\a` in a query) arrived as a raw BEL, and the
  # row was not JSON.
  row=$(CARTO_T_QUERY="$QUERY" CARTO_T_PROJECT="$PROJECT" CARTO_T_SINCE="$SINCE" \
    CARTO_T_BEFORE="$BEFORE" CARTO_T_DETAIL="$fallback_detail" CARTO_T_CALL_ID="$CALL_ID" \
    CARTO_T_PURPOSE="$PURPOSE" CARTO_T_SESSION_ID="$CONTEXT_SESSION_ID" LC_ALL=C awk \
    -v timestamp="$timestamp" \
    -v request_started_at="$REQUEST_STARTED_AT" -v request_started_ms="$REQUEST_STARTED_MS" \
    -v results_served_ms="$PORTABLE_ENDED_MS" \
    -v requested_backend="$requested_backend" -v provider="$CONTEXT_PROVIDER" \
    -v attribution_status="$SESSION_ATTRIBUTION" -v session_source="$SESSION_SOURCE" \
    -v result_count="$result_count" -v elapsed_ms="$elapsed_ms" \
    -v stage_total_ms="$stage_total_ms" -v fallback_reason="$fallback_reason" \
    -v min_score="$MIN_SCORE" -v floor_top="$floor_top" -v floor_below="${floor_below:-0}" '
      function esc(value) {
        gsub(/\\/, "\\\\", value)
        gsub(/"/, "\\\"", value)
        gsub(/\r/, "\\r", value)
        gsub(/\n/, "\\n", value)
        gsub(/\t/, "\\t", value)
        return value
      }
      function quoted(value) { return "\"" esc(value) "\"" }
      BEGIN {
        query = ENVIRON["CARTO_T_QUERY"]; project = ENVIRON["CARTO_T_PROJECT"]
        since = ENVIRON["CARTO_T_SINCE"]; before = ENVIRON["CARTO_T_BEFORE"]
        fallback_detail = ENVIRON["CARTO_T_DETAIL"]; call_id = ENVIRON["CARTO_T_CALL_ID"]
        purpose = ENVIRON["CARTO_T_PURPOSE"]; session_id = ENVIRON["CARTO_T_SESSION_ID"]
        fallback = fallback_reason == "" ? "null" : quoted(fallback_reason)
        detail = fallback_detail == "" ? "null" : quoted(fallback_detail)
        # min_score/top_score/below_min_score match turbo-search-client.js.
        floor = min_score == "" ? "null" : sprintf("%s", min_score + 0)
        top = floor_top == "" ? "null" : sprintf("%.6f", floor_top + 0)
        presentation = ENVIRON["CARTOGRAPHER_RECALL_PRESENTATION"]
        extra = purpose == "mcp" && presentation ~ /^(compact|expanded)-v1$/ \
          ? ",\"recall_presentation\":" quoted(presentation) : ""
        printf "{\"timestamp\":%s,\"request_started_at\":%s,\"results_served_at\":%s,\"request_started_ms\":%.0f,\"results_served_ms\":%.0f,\"call_id\":%s,\"requested_backend\":%s,\"selected_backend\":\"cli\",\"transport\":\"process\",\"purpose\":%s,\"session_id\":%s,\"provider\":%s,\"attribution_status\":%s,\"session_source\":%s,\"query\":%s,\"project\":%s,\"since\":%s,\"before\":%s,\"result_count\":%d,\"elapsed_ms\":%d,\"stages_ms\":{\"total\":%d},\"index_generation\":null,\"semantic_status\":\"unknown\",\"fallback_reason\":%s,\"fallback_detail\":%s,\"min_score\":%s,\"top_score\":%s,\"below_min_score\":%d%s}\n", \
          quoted(timestamp), quoted(request_started_at), quoted(timestamp), request_started_ms + 0, results_served_ms + 0, \
          quoted(call_id), quoted(requested_backend), quoted(purpose), \
          quoted(session_id), quoted(provider), quoted(attribution_status), quoted(session_source), \
          quoted(query), quoted(project), quoted(since), \
          quoted(before), result_count + 0, elapsed_ms + 0, stage_total_ms + 0, fallback, detail, \
          floor, top, floor_below + 0, extra
      }
    ' 2>/dev/null)
  if [ -z "$row" ] || ! { cartographer_append "$SEARCH_CALL_LOG" "$row"; } 2>/dev/null; then
    echo "cartographer-search: warning: cannot write search-call telemetry at $SEARCH_CALL_LOG; continuing" >&2
  fi
  return 0
}

print_usage() {
  cat <<'USAGE'
Usage: cartographer-search.sh "<query>" [--project NAME] [--limit N] [--format text|jsonl] [--turbo|--no-turbo] [--transcript] [--since WHEN] [--before WHEN] [--intent KEY] [--purpose KIND] [--call-id ID] [--min-score X] [--all] [--reset-served] [--thread EVENT_ID] [--get EVENT_IDS] [--touch EVENT_IDS]
       Flags and the query may come in any order. The first words that are not flags form the query (several unquoted words are joined with single spaces). "--" ends flag parsing, so a query that starts with "--" is: cartographer-search.sh --project NAME -- "--force flag". "--flag=value" works for every flag that takes a value.
       WHEN: today | yesterday | "this morning" | "this afternoon" | "this evening" | "this week" | "last week" | "this month" | "last month" | 7d | 2h | 30m | 1w | 2026-04-20
       Delta serving (auto when the session resolves — CARTOGRAPHER_SESSION_ID, CLAUDE_CODE_SESSION_ID, CLAUDE_SESSION_ID, CODEX_SESSION_ID, or ANTIGRAVITY_CONVERSATION_ID): suppresses event_ids returned in prior calls this session. --all bypasses; --reset-served wipes the per-session list.
       --intent KEY: restrict to transcript turns with a given prompt-intent (bug-fixes, implementation, research, ...). Semantic-only — keyword logs carry no intent.
       --thread EVENT_ID: walk the parent_event_id chain (ancestors + descendants) for that event and print the work-arc as a timeline. No query is needed (a leading "_" placeholder from older callers is accepted and ignored).
       --get EVENT_IDS: exact fetch. Print the complete untruncated record for each comma-separated event_id — the verification step after a search returns an id. A conversation turn (turn-…) comes from the semantic index. Missing ids are reported, not silently dropped. No query is needed ("_" accepted and ignored).
       --purpose KIND: telemetry purpose (remember, focus, feed, eval, audit, manual, mcp, prompt-cue). Defaults to CARTOGRAPHER_PURPOSE or manual.
       --min-score X: drop results whose fused score (the "score" field in jsonl output) is below X, before anything is shown, served, or added to the delta-serving list. For callers that act only on a confident hit, such as the prompt-cue hook.
       --call-id ID: search-call identifier printed with results. Carry it to --get/--touch for exact attribution; without it, only unambiguous same-session, same-purpose provenance is credited.
       --turbo / --no-turbo: use or bypass warm Explorer recall for this standard query. A shared user preference otherwise applies across Claude and Codex.
       --touch EVENT_IDS: record result use (comma-separated ids, in access order) in the access ledger and exit. Called by /remember after actually using a result — reuse refreshes recency and boosts future ranking. No query is needed ("_" accepted and ignored).
USAGE
}

# ─── Argument parsing ───
# Flags are recognised in any position. An LLM caller naturally writes
#   cartographer-search.sh --project NAME --since 10d "milestone decision"
# and the old parser, which took $1 as the query, searched for the literal
# "--project", dropped the scope, and returned another project's results with
# nothing reporting a problem. The same parser also silently discarded every
# unrecognised token, so a mistyped flag or a stray word changed the search the
# same way. This one accepts or refuses; it never discards.
#
# - The query is the words that are not flags. "--" ends flag parsing, so a
#   query that really starts with "--" is still searchable.
# - Several non-flag words are JOINED with single spaces rather than rejected.
#   Unquoted `cartographer-search.sh milestone decision --project x` is the
#   natural spelling for an agent, and the old behaviour kept only "milestone"
#   and dropped the rest in silence, which is the worse failure. Joining can
#   over-include a stray word, but the joined query is echoed in the results
#   header and written to the telemetry rows, so a wrong guess is visible;
#   rejecting would cost a round trip on every unquoted multi-word query, whose
#   intent is unambiguous.
# - A token that looks like a flag but is not one ("--projct", "-p") is an
#   error, not query text: a flag dropped into the query is exactly the silent
#   failure above. "--" is the escape for text that genuinely starts with it.
# - A flag that takes a value and finds none (or finds another flag) fails
#   naming that flag. An explicit empty value (--project "") stays accepted.
# - --get / --touch / --thread need no query. A leading "_" placeholder is how
#   older callers satisfied the old required argument; positional words are
#   ignored alongside those three, as the placeholder always was.
VALUE_FLAGS=" --project --limit --format --since --before --intent --thread --get --touch --call-id --purpose "
SWITCH_FLAGS=" --transcript --no-transcript --all --reset-served --turbo --no-turbo "

is_flag_name() {
  # "" would match the double space where the two lists meet.
  [ -n "$1" ] || return 1
  case "$VALUE_FLAGS$SWITCH_FLAGS" in
    *" $1 "*) return 0 ;;
  esac
  return 1
}

# Called as `need_value "$@"` with the flag first. Exits; it is not a subshell.
need_value() {
  if [ $# -lt 2 ] || [ "$2" = "--" ] || is_flag_name "$2"; then
    echo "cartographer-search: $1 requires a value" >&2
    exit 2
  fi
}

add_query_word() {
  QUERY="${QUERY:+$QUERY }$1"
}

QUERY=""

LIMIT=15
FUSION_DEPTH=500
PROJECT=""
SINCE=""
BEFORE=""
INTENT=""
ALL_MODE=0
RESET_SERVED=0
THREAD_ID=""
GET_IDS=""
TOUCH_IDS=""
CALL_ID=""
MIN_SCORE=""
PURPOSE="${CARTOGRAPHER_PURPOSE:-manual}"
TURBO_FLAG=""
# Transcript fallback is expensive (turn-grouping awk runs per-query on raw
# transcripts; one 100MB+ session can hang search for minutes). Qdrant
# already holds turn-grouped embeddings for the semantic path, so the keyword
# transcript fallback stays off by default. Pass --transcript to opt in when
# semantic is unavailable or the query is a grep-style needle.
INCLUDE_TRANSCRIPTS=0
OUTPUT_FORMAT="text"
while [ $# -gt 0 ]; do
  arg="$1"
  # --flag=value spelling, only for flags that take a value. Rewritten to the
  # two-argument form so the cases below stay the single definition.
  case "$arg" in
    --*=*)
      case "$VALUE_FLAGS" in
        *" ${arg%%=*} "*) set -- "${arg%%=*}" "${arg#*=}" "${@:2}"; arg="$1" ;;
      esac
      ;;
  esac
  case "$arg" in
    --)
      shift
      for word in "$@"; do add_query_word "$word"; done
      break ;;
    -h|--help)        print_usage; exit 0 ;;
    --project)        need_value "$@"; PROJECT="$2"; shift 2 ;;
    --limit)          need_value "$@"; LIMIT="$2"; shift 2 ;;
    --format)         need_value "$@"; OUTPUT_FORMAT="$2"; shift 2 ;;
    --transcript)     INCLUDE_TRANSCRIPTS=1; shift ;;
    --no-transcript)  INCLUDE_TRANSCRIPTS=0; shift ;;
    --since)          need_value "$@"; SINCE="$2"; shift 2 ;;
    --before)         need_value "$@"; BEFORE="$2"; shift 2 ;;
    --intent)         need_value "$@"; INTENT="$2"; shift 2 ;;
    --all)            ALL_MODE=1; shift ;;
    --reset-served)   RESET_SERVED=1; shift ;;
    --thread)         need_value "$@"; THREAD_ID="$2"; shift 2 ;;
    --get)            need_value "$@"; GET_IDS="$2"; shift 2 ;;
    --touch)          need_value "$@"; TOUCH_IDS="$2"; shift 2 ;;
    --call-id)        need_value "$@"; CALL_ID="$2"; shift 2 ;;
    --min-score)      need_value "$@"; MIN_SCORE="$2"; shift 2 ;;
    --purpose)        need_value "$@"; PURPOSE="$2"; shift 2 ;;
    --turbo)          TURBO_FLAG=1; shift ;;
    --no-turbo)       TURBO_FLAG=0; shift ;;
    --*|-[A-Za-z])
      echo "cartographer-search: unknown option '$arg' (to search for text that starts with a dash, put -- before the query)" >&2
      exit 2 ;;
    *)                add_query_word "$arg"; shift ;;
  esac
done

if [ -z "$THREAD_ID$GET_IDS$TOUCH_IDS" ] && [ -z "$QUERY" ]; then
  echo "cartographer-search: no query given" >&2
  print_usage >&2
  exit 2
fi

case "$OUTPUT_FORMAT" in
  text|jsonl) ;;
  *)
    echo "cartographer-search: --format must be 'text' or 'jsonl'" >&2
    exit 2
    ;;
esac

case "$PURPOSE" in
  remember|focus|feed|eval|audit|manual|mcp|prompt-cue) ;;
  *) echo "Error: --purpose must be remember, focus, feed, eval, audit, manual, mcp, or prompt-cue" >&2; exit 2 ;;
esac
case "$CALL_ID" in
  *[!A-Za-z0-9_.:-]*|-) echo "Error: malformed --call-id '$CALL_ID'" >&2; exit 2 ;;
esac
case "$MIN_SCORE" in
  '') ;;
  *[!0-9.]*|*.*.*|.) echo "Error: --min-score must be a non-negative decimal, got '$MIN_SCORE'" >&2; exit 2 ;;
esac

# CLAUDE_CODE_SESSION_ID is the variable Claude Code actually exports to tool
# calls; CLAUDE_SESSION_ID was never set, which left every served row
# unattributed and delta serving permanently dormant. Keep both.
#
# Take the first *resolved* value (scripts/sentinels.js), not the first
# non-empty one. "unknown" is the pipeline's other spelling of absence; a plain
# ${a:-$b} chain lets it shadow a real id further down, and then it becomes an
# identity: one served row owner and one delta-serving list shared by every
# caller that set it.
CONTEXT_SESSION_ID=""
SESSION_SOURCE=""
for session_var in CARTOGRAPHER_SESSION_ID CLAUDE_SESSION_ID CLAUDE_CODE_SESSION_ID CODEX_SESSION_ID ANTIGRAVITY_CONVERSATION_ID CURSOR_CONVERSATION_ID CODEX_THREAD_ID; do
  session_value="${!session_var:-}"
  case "$(printf '%s' "$session_value" | tr '[:upper:]' '[:lower:]' \
    | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')" in
    ''|unknown) continue ;;
  esac
  CONTEXT_SESSION_ID="$session_value"
  SESSION_SOURCE="$session_var"
  break
done
# Served, call and access rows say why a session is missing rather than
# leaving a bare "". A sessionless call is either a caller that exports no
# chain variable (Hermes' terminal tool, cron, a plain shell) or a harness that
# unset them on purpose; the provider below tells those apart where it can.
if [ -n "$CONTEXT_SESSION_ID" ]; then
  SESSION_ATTRIBUTION="session"
else
  SESSION_ATTRIBUTION="no_session"
fi
CONTEXT_PROVIDER="${CARTOGRAPHER_PROVIDER:-}"
if [ -z "$CONTEXT_PROVIDER" ]; then
  case "$SESSION_SOURCE" in
    CLAUDE_SESSION_ID|CLAUDE_CODE_SESSION_ID) CONTEXT_PROVIDER="claude" ;;
    CURSOR_CONVERSATION_ID) CONTEXT_PROVIDER="cursor" ;;
    CODEX_SESSION_ID|CODEX_THREAD_ID) CONTEXT_PROVIDER="codex" ;;
    ANTIGRAVITY_CONVERSATION_ID) CONTEXT_PROVIDER="antigravity" ;;
  esac
fi
if [ -z "$CONTEXT_PROVIDER" ]; then
  # CARTOGRAPHER_SESSION_ID names no agent, and a sessionless call can still
  # say which runtime made it. Hermes binds HERMES_SESSION_ID into every
  # terminal-tool subprocess but is not in the chain above: adopting it would
  # switch on delta serving for a gateway session that can stay open for weeks.
  # Its wrappers opt in with CARTOGRAPHER_SESSION_ID (docs/SETUP.md).
  if [ -n "${CLAUDE_SESSION_ID:-}${CLAUDE_CODE_SESSION_ID:-}" ]; then
    CONTEXT_PROVIDER="claude"
  elif [ -n "${CODEX_SESSION_ID:-}" ] || [ -n "${CODEX_THREAD_ID:-}" ] || [ -n "${CODEX_HOME:-}" ]; then
    CONTEXT_PROVIDER="codex"
  elif [ -n "${ANTIGRAVITY_CONVERSATION_ID:-}" ] || [ -n "${ANTIGRAVITY_AGENT:-}" ]; then
    CONTEXT_PROVIDER="antigravity"
  elif [ -n "${HERMES_SESSION_ID:-}" ]; then
    CONTEXT_PROVIDER="hermes"
  else
    CONTEXT_PROVIDER="unknown"
  fi
fi

# ─── Temporal filter: parse --since / --before to epoch seconds ───
# Accepts (in priority order):
#   - Natural phrases:    today, yesterday, this morning, this afternoon,
#                         this evening, tonight, this week, last week,
#                         this month, last month, this hour
#   - Relative durations: 7d, 2h, 30m, 1w, 3mo (months ≈ 30d), 1y (years ≈ 365d)
#   - Absolute dates:     2026-04-01, 2026-04-01T12:00:00
# Returns echoed epoch seconds, or empty on parse failure.
#
# Designed around Claude Codes 30-day transcript TTL — the meaningful
# working window is sub-month, which is exactly where humans say "yesterday"
# and "this afternoon" rather than "26h" or "1296000s ago".
parse_time_arg() {
  local arg="$1"
  [ -z "$arg" ] && return 0

  # Normalize: lowercase, collapse whitespace
  local norm
  norm=$(echo "$arg" | tr '[:upper:]' '[:lower:]' | tr -s ' ')

  # ─── Natural-language phrases ───
  # BSD date (macOS): -v adjusts components in-place. We zero H/M/S to get
  # midnight, set H to a fixed hour for parts-of-day, or use -v-1d for
  # yesterday. Linux fallback uses date -d "today 00:00" style strings.
  case "$norm" in
    today|"this day")
      date -j -v0H -v0M -v0S +%s 2>/dev/null || date -d "today 00:00" +%s 2>/dev/null
      return 0
      ;;
    yesterday|"last night")
      date -j -v-1d -v0H -v0M -v0S +%s 2>/dev/null || date -d "yesterday 00:00" +%s 2>/dev/null
      return 0
      ;;
    "this morning")
      # Morning starts at 06:00 local time
      date -j -v6H -v0M -v0S +%s 2>/dev/null || date -d "today 06:00" +%s 2>/dev/null
      return 0
      ;;
    "this afternoon")
      # Afternoon starts at 12:00 local time
      date -j -v12H -v0M -v0S +%s 2>/dev/null || date -d "today 12:00" +%s 2>/dev/null
      return 0
      ;;
    "this evening")
      # Evening starts at 18:00 local time
      date -j -v18H -v0M -v0S +%s 2>/dev/null || date -d "today 18:00" +%s 2>/dev/null
      return 0
      ;;
    tonight)
      # Tonight starts at 21:00 local time
      date -j -v21H -v0M -v0S +%s 2>/dev/null || date -d "today 21:00" +%s 2>/dev/null
      return 0
      ;;
    "this hour")
      date -j -v0M -v0S +%s 2>/dev/null || date -d "$(date +%Y-%m-%dT%H:00:00)" +%s 2>/dev/null
      return 0
      ;;
    "this week")
      # Most recent Monday at 00:00. BSD: -v-mon goes to most recent Monday.
      date -j -v-mon -v0H -v0M -v0S +%s 2>/dev/null || date -d "monday this week 00:00" +%s 2>/dev/null
      return 0
      ;;
    "last week")
      # Monday of previous week (this weeks Monday minus 7 days)
      date -j -v-mon -v-7d -v0H -v0M -v0S +%s 2>/dev/null || date -d "monday last week 00:00" +%s 2>/dev/null
      return 0
      ;;
    "this month")
      # First of current month at 00:00
      date -j -v1d -v0H -v0M -v0S +%s 2>/dev/null || date -d "$(date +%Y-%m-01) 00:00" +%s 2>/dev/null
      return 0
      ;;
    "last month")
      # First of previous month at 00:00
      date -j -v-1m -v1d -v0H -v0M -v0S +%s 2>/dev/null || date -d "$(date -d 'last month' +%Y-%m-01) 00:00" +%s 2>/dev/null
      return 0
      ;;
  esac

  # Relative duration: NUMBER + UNIT (d=day, h=hour, m=min, w=week, mo=month, y=year)
  if echo "$arg" | grep -qE '^[0-9]+(d|h|m|w|mo|y)$'; then
    local num unit secs
    num=$(echo "$arg" | sed -E 's/^([0-9]+).*/\1/')
    unit=$(echo "$arg" | sed -E 's/^[0-9]+(.*)$/\1/')
    case "$unit" in
      h)  secs=$((num * 3600)) ;;
      m)  secs=$((num * 60)) ;;
      d)  secs=$((num * 86400)) ;;
      w)  secs=$((num * 604800)) ;;
      mo) secs=$((num * 2592000)) ;;     # ~30d
      y)  secs=$((num * 31536000)) ;;    # ~365d
      *)  return 0 ;;
    esac
    echo $(( $(date +%s) - secs ))
    return 0
  fi

  # Absolute date — try BSD date first (macOS), then GNU date (Linux)
  if echo "$arg" | grep -qE '^[0-9]{4}-[0-9]{2}-[0-9]{2}'; then
    local epoch="" body zone offset_secs=0 use_utc=""
    body="$arg"
    # An explicit zone names the instant; without one the bound is local time,
    # as parseTimeArg() reads it on the API path. BSD date used to ignore the
    # zone as "extraneous characters" and answer in local time, and it filled an
    # omitted seconds field (or the whole time, for "T12:00") from the clock.
    zone=$(printf '%s' "$arg" | sed -nE 's/^.{10}[T ][0-9:.]+([Zz]|[+-][0-9]{2}:?[0-9]{2})$/\1/p')
    if [ -n "$zone" ]; then
      use_utc="-u"
      body="${arg%"$zone"}"
      case "$zone" in
        [Zz]) ;;
        *)
          # 10# keeps "08" and "09" from being read as octal.
          offset_secs=$(( 10#${zone:1:2} * 3600 + 10#${zone: -2} * 60 ))
          [ "${zone:0:1}" = "-" ] && offset_secs=$(( -offset_secs ))
          ;;
      esac
    fi
    body=$(printf '%s' "$body" | sed -E 's/^(.{10}) /\1T/; s/\.[0-9]+$//')
    case "$body" in
      ??????????) body="${body}T00:00:00" ;;
      ??????????T??:??) body="${body}:00" ;;
    esac
    epoch=$(date -j $use_utc -f '%Y-%m-%dT%H:%M:%S' "$body" +%s 2>/dev/null || \
            date $use_utc -d "$body" +%s 2>/dev/null)
    [ -n "$epoch" ] && epoch=$(( epoch - offset_secs ))
    [ -n "$epoch" ] && echo "$epoch"
    return 0
  fi
  return 0
}

SINCE_EPOCH=""
BEFORE_EPOCH=""
if [ -n "$SINCE" ]; then
  SINCE_EPOCH=$(parse_time_arg "$SINCE")
  if [ -z "$SINCE_EPOCH" ]; then
    echo "cartographer-search: --since '$SINCE' could not be parsed (try '7d', '2h', '2026-04-01')" >&2
    exit 2
  fi
fi
if [ -n "$BEFORE" ]; then
  BEFORE_EPOCH=$(parse_time_arg "$BEFORE")
  if [ -z "$BEFORE_EPOCH" ]; then
    echo "cartographer-search: --before '$BEFORE' could not be parsed (try '7d', '2h', '2026-04-01')" >&2
    exit 2
  fi
fi

# ─── Validate --intent against the known prompt-intent keys ───
# Keys mirror classify-prompt-intent.js. A typo would otherwise just yield an
# empty Qdrant filter result — fail loud instead, listing the valid options.
VALID_INTENTS="feature-design implementation bug-fixes git-commands deploy-release run-build-app code-review-qa planning-strategy research documentation testing-verification refactor-cleanup content-creation data-analysis feedback-context plan-approvals other"
if [ -n "$INTENT" ]; then
  case " $VALID_INTENTS " in
    *" $INTENT "*) ;;
    *)
      echo "cartographer-search: --intent '$INTENT' is not a known prompt-intent key." >&2
      echo "  valid keys: $VALID_INTENTS" >&2
      exit 2
      ;;
  esac
  # --intent is semantic-only, so with the leg off it can only return nothing,
  # and "No results found" would read as an answer.
  if [ "${CARTOGRAPHER_SEMANTIC:-}" = "0" ]; then
    echo "cartographer-search: --intent searches the semantic leg only, and CARTOGRAPHER_SEMANTIC=0 disables it." >&2
    exit 2
  fi
fi

# ─── Delta serving: per-session suppression of already-returned event_ids ───
# When Claude calls /remember iteratively in one session, semantic similarity
# is stable — call N+1 returns ~70% the same top-K events as call N. Wasted
# tokens, no new signal. Delta serving suppresses already-shown event_ids
# from subsequent calls so each /remember surfaces fresh material.
#
# Activated when the session chain resolves (CARTOGRAPHER_SESSION_ID, the legacy
# CLAUDE_SESSION_ID, CLAUDE_CODE_SESSION_ID, or CODEX_SESSION_ID) and --all is
# not. It keys on the same resolved id the telemetry rows carry, so a sentinel
# can never name a served list.
# The served-list file caps at the most recent 200 entries so old served IDs
# eventually fall off and re-surface in fresh queries. --reset-served wipes
# the per-session list. --all bypasses both reading and writing.
SERVED_FILE=""
SERVED_OUT=""
ACTIVE_SESSION_ID="$CONTEXT_SESSION_ID"
if [ -n "$ACTIVE_SESSION_ID" ] && [ "$ALL_MODE" -eq 0 ]; then
  SERVED_DIR="${TMPDIR_BASE:-/tmp}/cartographer-served"
  mkdir -p "$SERVED_DIR" 2>/dev/null
  SERVED_FILE="$SERVED_DIR/$ACTIVE_SESSION_ID.txt"
  if [ "$RESET_SERVED" -eq 1 ]; then
    rm -f "$SERVED_FILE"
    echo "(served-list reset for session $ACTIVE_SESSION_ID)" >&2
  fi
  touch "$SERVED_FILE" 2>/dev/null || SERVED_FILE=""
  # SERVED_OUT is assigned after mktemp below — $TMPDIR does not exist yet here.
  # macOS exports TMPDIR so referencing it early silently resolved to the system
  # temp dir; Linux leaves it unset, which made the path "/served-this-call.txt"
  # and failed the awk redirect outright.
fi

DECAY_LAMBDA="${CARTOGRAPHER_DECAY_LAMBDA:-0.001}"
# Same variable, default and fallback as rankingFromEnv() in
# explorer/server/search.js. A wildcard query sets it to 0 below: an expansion
# names every matching vocabulary term, which no record contains all of.
LOOKUP_MAX="${CARTOGRAPHER_DECAY_LOOKUP_MAX:-10}"
case "$LOOKUP_MAX" in ''|*[!0-9]*) LOOKUP_MAX=10 ;; esac
# rankingFromEnv() reads a value under 1 as the default too; the awk does that.
LOOKUP_LIFT="${CARTOGRAPHER_DECAY_LOOKUP_LIFT:-3}"
case "$LOOKUP_LIFT" in ''|*[!0-9.]*|*.*.*|.) LOOKUP_LIFT=3 ;; esac
# Producers recall leaves out, as excludedProvidersFromEnv() in
# scripts/provider-exclusion.js reads them: CARTOGRAPHER_EXCLUDE_PROVIDERS when
# set (even empty), else recall.exclude_providers in the user config. Off by
# default. A comma list of lowercase names, e.g. "hermes".
if [ -n "${CARTOGRAPHER_EXCLUDE_PROVIDERS+set}" ]; then
  EXCLUDE_PROVIDERS="$CARTOGRAPHER_EXCLUDE_PROVIDERS"
else
  EXCLUDE_CONFIG="${CARTOGRAPHER_CONFIG:-${XDG_CONFIG_HOME:-$HOME/.config}/session-cartographer/config.json}"
  EXCLUDE_PROVIDERS=""
  if [ -f "$EXCLUDE_CONFIG" ] && command -v jq >/dev/null 2>&1; then
    EXCLUDE_PROVIDERS=$(jq -r '(.recall.exclude_providers // []) | if type == "array" then map(tostring) | join(",") else tostring end' "$EXCLUDE_CONFIG" 2>/dev/null || true)
  fi
fi
EXCLUDE_PROVIDERS=$(printf '%s' "$EXCLUDE_PROVIDERS" | tr 'A-Z' 'a-z' | tr ',' '\n' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' | grep -E '^[a-z][a-z0-9_]*$' | paste -sd, - || true)
# Precision hygiene toggle: matches rankingFromEnv().denoise in explorer/server/search.js.
DENOISE=1
[ "${CARTOGRAPHER_DENOISE:-1}" = "0" ] && DENOISE=0
DEV="${CARTOGRAPHER_DEV_DIR:-$HOME/Documents/dev}"
CLAUDE_TRANSCRIPTS="${CARTOGRAPHER_CLAUDE_TRANSCRIPTS_DIR:-${CARTOGRAPHER_TRANSCRIPTS_DIR:-$HOME/.claude/projects}}"
CODEX_TRANSCRIPTS="${CARTOGRAPHER_CODEX_TRANSCRIPTS_DIR:-$HOME/.codex/sessions}"
# Codex MOVES a session out of sessions/ into archived_sessions/ — it does not
# delete it. A recorded transcript_path therefore goes stale while the data is
# still on disk, which reads as "transcript missing" unless this root is scanned.
CODEX_ARCHIVED="${CARTOGRAPHER_CODEX_ARCHIVED_DIR:-$HOME/.codex/archived_sessions}"
ANTIGRAVITY_TRANSCRIPTS="${CARTOGRAPHER_ANTIGRAVITY_TRANSCRIPTS_DIR:-$HOME/.gemini/antigravity/brain}"
ANTIGRAVITY_TRANSCRIPT_DIRS=()
if [ -n "${CARTOGRAPHER_ANTIGRAVITY_TRANSCRIPTS_DIR:-}" ]; then
  case "${OSTYPE:-}" in msys*|cygwin*) _ag_sep=';' ;; *) _ag_sep=':' ;; esac
  IFS="$_ag_sep" read -r -a _ag_parts <<< "$CARTOGRAPHER_ANTIGRAVITY_TRANSCRIPTS_DIR"
  for _ag_dir in "${_ag_parts[@]}"; do
    [ -n "$_ag_dir" ] && [ -d "$_ag_dir" ] && ANTIGRAVITY_TRANSCRIPT_DIRS+=("$_ag_dir")
  done
  [ -n "${CARTOGRAPHER_ANTIGRAVITY_IDE_TRANSCRIPTS_DIR:-}" ] && [ -d "$CARTOGRAPHER_ANTIGRAVITY_IDE_TRANSCRIPTS_DIR" ] && ANTIGRAVITY_TRANSCRIPT_DIRS+=("$CARTOGRAPHER_ANTIGRAVITY_IDE_TRANSCRIPTS_DIR")
  [ -n "${CARTOGRAPHER_ANTIGRAVITY_CLI_TRANSCRIPTS_DIR:-}" ] && [ -d "$CARTOGRAPHER_ANTIGRAVITY_CLI_TRANSCRIPTS_DIR" ] && ANTIGRAVITY_TRANSCRIPT_DIRS+=("$CARTOGRAPHER_ANTIGRAVITY_CLI_TRANSCRIPTS_DIR")
else
  for _ag_dir in \
    "$HOME/.gemini/antigravity/brain" \
    "${CARTOGRAPHER_ANTIGRAVITY_IDE_TRANSCRIPTS_DIR:-$HOME/.gemini/antigravity-ide/brain}" \
    "${CARTOGRAPHER_ANTIGRAVITY_CLI_TRANSCRIPTS_DIR:-$HOME/.gemini/antigravity-cli/brain}"; do
    [ -d "$_ag_dir" ] && ANTIGRAVITY_TRANSCRIPT_DIRS+=("$_ag_dir")
  done
fi
QDRANT="${CARTOGRAPHER_QDRANT_URL:-http://localhost:6333}"
# The api-key header for every Qdrant request, when a key applies. Sourced only
# when present, like the registry below: a runtime lagging the repo loses the
# key (and with it the semantic leg against a keyed Qdrant), not every query.
QDRANT_AUTH_LIB="$(dirname "$0")/qdrant-auth.sh"
if [ -f "$QDRANT_AUTH_LIB" ]; then
  # shellcheck source=./qdrant-auth.sh
  . "$QDRANT_AUTH_LIB"
  cartographer_qdrant_auth "$QDRANT"
else
  qdrant_curl() { curl "$@"; }
fi

# Resolve project aliases through the single registry resolver. The registry
# path is NOT hardcoded here any more: a user-level registry under
# ~/.config/session-cartographer replaces the maintainer's shipped one, so an
# adopter's `--project devtools` scopes to their repos instead of silently
# matching nothing. See scripts/project-registry.sh for the resolution order.
# Sourced only when present, and its absence is only fatal for a query that
# actually needs it. Session Cartographer runs from a cached plugin copy rather
# than the repo, so a runtime can lag the source by an update cycle — and an
# unconditional source under `set -e` turns a missing helper into a total recall
# outage for every query, including the unscoped ones with no alias to expand.
# A scoped query is different: silently not expanding is the original bug, where
# `--project devtools` matched nothing and returned a confident empty result.
# So: degrade where there is nothing to lose, refuse where correctness depends
# on it.
REGISTRY_LIB="$(dirname "$0")/project-registry.sh"
if [ -f "$REGISTRY_LIB" ]; then
  # shellcheck source=./project-registry.sh
  . "$REGISTRY_LIB"
fi
if [ -n "$PROJECT" ]; then
  if ! command -v cartographer_expand_alias >/dev/null 2>&1; then
    echo "cartographer-search: project registry helper is missing from this runtime ($REGISTRY_LIB);" >&2
    echo "  --project cannot be expanded, and scoping to an unexpanded alias would match nothing." >&2
    echo "  Update the plugin runtime, or drop --project to search unscoped." >&2
    exit 3
  fi
  if ! EXPANDED=$(cartographer_expand_alias "$PROJECT" | paste -sd '|' -); then
    echo "cartographer-search: unusable project registry" >&2
    exit 3
  fi
  [ -n "$EXPANDED" ] && PROJECT="$EXPANDED"
fi
EMBED_URL="${CARTOGRAPHER_EMBED_URL:-http://localhost:8890/v1/embeddings}"
EMBED_MODEL="${CARTOGRAPHER_EMBED_MODEL:-mxbai-embed-large}"
COLLECTION="${CARTOGRAPHER_COLLECTION:-session-cartographer}"

# ─── Promote-on-reuse access ledger ───
# Append-only JSONL of "this result's transcript was actually read" moments,
# written by --touch (below), aggregated at query time in rank fusion. Serving
# a result is free (delta list); *using* it is vouching — reuse refreshes the
# event's recency and compounds a frequency boost, so events that keep proving
# useful rise across sessions without manual curation. Set the weight to 0 to
# disable the boost without losing the ledger.
ACCESS_LEDGER="${CARTOGRAPHER_ACCESS_LEDGER:-$DEV/access-ledger.jsonl}"
REUSE_WEIGHT="${CARTOGRAPHER_REUSE_WEIGHT:-0.3}"
SEARCH_CALL_LOG="${CARTOGRAPHER_SEARCH_CALL_LOG:-$DEV/.carto/search-calls.jsonl}"

# ─── Served log ───
# Append-only JSONL of "this result was displayed to the agent," one line per
# displayed result per call: query, rank, source, event_id, project. This is
# the other half of the access ledger — together they let hit-rate-report.js
# compute what fraction of served results actually get touched (read), broken
# out by rank and source. Skipped entirely for --thread/--touch calls (no
# results are served) and when --all is dry-running a reset.
SERVED_LOG="${CARTOGRAPHER_SERVED_LOG:-$DEV/served-log.jsonl}"
if [ -z "$GET_IDS" ] && [ -z "$TOUCH_IDS" ] && [ -n "$SERVED_LOG" ] && ! ( : >> "$SERVED_LOG" ) 2>/dev/null; then
  echo "cartographer-search: warning: cannot write served log at $SERVED_LOG; continuing without served-result telemetry" >&2
  SERVED_LOG=""
fi
SERVE_TS=$(date -u +%Y-%m-%dT%H:%M:%SZ)
if [ -z "$TOUCH_IDS" ] && [ -z "$GET_IDS" ] && [ -z "$CALL_ID" ]; then
  CALL_ID="call-$(date -u +%Y%m%dT%H%M%S)-$$"
fi

# Resolve all accesses in one pass. A repeated serve is not evidence that the
# later query caused an access: retain a single known fetch/use origin, or
# require an explicit call ID when the history has more than one candidate.
# Unresolved sessions never act as identities. Even an explicit call must have
# served this exact event in the current nonempty session and purpose.
record_accesses() {
  local source="$1" ids="$2" timestamp="$3" batch_id="$4"
  local served_file="${SERVED_LOG:-/dev/null}" accessed_file="$ACCESS_LEDGER"
  local records
  command -v jq >/dev/null 2>&1 || {
    if [ -n "$CALL_ID" ] && command -v node >/dev/null 2>&1; then
      records=$(node "$(dirname "$0")/explicit-access.js" "$SERVED_LOG" "$ids" "$timestamp" \
        "$CONTEXT_SESSION_ID" "$CONTEXT_PROVIDER" "$SESSION_SOURCE" "$PURPOSE" "$CALL_ID" "$source" "$batch_id") \
        && [ -n "$records" ] && cartographer_append "$ACCESS_LEDGER" "$records" \
        || echo "cartographer-search: warning: explicit access attribution failed" >&2
    else
      echo "cartographer-search: warning: jq unavailable; access attribution not recorded" >&2
    fi
    return 0
  }
  [ -f "$served_file" ] || served_file=/dev/null
  [ -f "$accessed_file" ] || accessed_file=/dev/null
  records=$(jq -n -c \
    --rawfile served "$served_file" --rawfile accessed "$accessed_file" \
    --arg ids "$ids" --arg ts "$timestamp" --argjson timestamp_ms "$(clock_ms)" --arg sid "$CONTEXT_SESSION_ID" \
    --arg provider "$CONTEXT_PROVIDER" --arg session_source "$SESSION_SOURCE" --arg purpose "$PURPOSE" \
    --arg explicit "$CALL_ID" --arg source "$source" --arg batch "$batch_id" '
      def rows: split("\n") | map(fromjson? | select(type == "object"));
      # Portable equivalent of scripts/sentinels.js:isResolved. Shared
      # "unknown" values cannot join unrelated accesses into one session.
      def resolved_session:
        ascii_downcase | gsub("^\\s+|\\s+$"; "") | . != "" and . != "unknown";
      ($served | rows | map(select(.session_id == $sid and .purpose == $purpose
        and (.call_id | type == "string") and .call_id != ""))) as $serves
      | ($accessed | rows | map(select(.session_id == $sid and .purpose == $purpose
          and (.source == "result_fetched" or .source == "result_used")))) as $accesses
      | ($ids | split(" ") | to_entries[]) as $requested
      | $requested.value as $eid
      | ([$serves[] | select(.event_id == $eid) | .call_id] | unique) as $calls
      | ([$accesses[] | select(.event_id == $eid) | .call_id
          | select(. as $id | $calls | index($id))] | unique) as $prior
      | (if ($sid | resolved_session | not) then {attribution_status:"no_session"}
         elif $explicit != "" then
           if ($calls | index($explicit)) != null
           then {call_id:$explicit, attribution_status:"explicit"}
           else {attribution_status:"invalid_call"} end
         elif ($prior | length) == 1 then {call_id:$prior[0], attribution_status:"prior_access"}
         elif ($prior | length) > 1 then {attribution_status:"ambiguous_prior_access"}
         elif ($calls | length) == 1 then {call_id:$calls[0], attribution_status:"unique_serve"}
         elif ($calls | length) > 1 then {attribution_status:"ambiguous_serve"}
         else {attribution_status:"no_compatible_serve"} end) as $attribution
      | {event_id:$eid, timestamp:$ts, timestamp_ms:$timestamp_ms, session_id:$sid, provider:$provider,
          session_source:$session_source, purpose:$purpose, source:$source, access_batch_id:$batch,
          access_ordinal:($requested.key + 1)} + $attribution
        + if $explicit != "" then {requested_call_id:$explicit} else {} end
    ' 2>/dev/null) || {
      echo "cartographer-search: warning: could not resolve access attribution" >&2
      return 0
    }
  if ! { cartographer_append "$ACCESS_LEDGER" "$records"; } 2>/dev/null; then
    echo "cartographer-search: warning: cannot write access ledger at $ACCESS_LEDGER" >&2
  fi
  printf '%s\n' "$records" | jq -r 'select(.call_id == null)
    | "cartographer-search: \(.event_id) access has no search attribution (\(.attribution_status))"' >&2
}

# ─── --touch: record reuse accesses and exit ───
# Accepts comma-separated event_ids. No existence check: transcript-turn ids
# (turn-<sid>-<idx>) live only in Qdrant, so validating against the JSONL logs
# would wrongly reject them. A typo'd id is harmless — it never matches a
# search result, so it never boosts anything.
if [ -n "$TOUCH_IDS" ]; then
  now_iso=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  access_batch_id="touch-${now_iso}-$$"
  touched=0
  touch_ids=""
  for tid in $(echo "$TOUCH_IDS" | tr ',' ' '); do
    case "$tid" in
      *[!A-Za-z0-9_-]*|""|-*) echo "touch: skipping malformed id '$tid'" >&2; continue ;;
    esac
    touch_ids="${touch_ids:+$touch_ids }$tid"
    touched=$((touched + 1))
  done
  [ -z "$touch_ids" ] || record_accesses result_used "$touch_ids" "$now_iso" "$access_batch_id"
  echo "(recorded $touched reuse access$([ "$touched" -eq 1 ] || echo es))"
  exit 0
fi

# ─── --get: exact fetch by event_id ───
# Search is lossy by construction — summaries are single-line, truncated for
# display, and ranked against each other. --get is the redemption step: hand it
# the ids a search returned and get the complete records back, untruncated, with
# transcript_path and diff_shape intact. Cheap enough to call on a shortlist
# before reading a 100MB transcript.
#
# Missing ids are reported rather than dropped. An id that resolves to nothing
# is real information (the event aged out, or the id was hallucinated), and
# silently returning four records for five ids is how an agent ends up
# confidently answering from a gap.
#
# Fetch telemetry describes inspection, not meaningful use. Only an exact,
# compatible originating call is attributed; an unserved/ambiguous id is still
# fetched and recorded without a call_id, so it earns no search-call credit.

# The Qdrant point id of an event: the first 13 hex digits of its SHA-256 as an
# integer (52 bits). Must equal cartographer_point_id() in index-event.sh and
# hashToInt() in embed-events.js, or --get asks for a point no indexer wrote;
# tests/unit/get-access-recording.test.js checks the id it sends.
cartographer_point_id() {
  local _hex
  if command -v shasum >/dev/null 2>&1; then
    _hex=$(printf '%s' "$1" | shasum -a 256 | cut -c1-13)
  else
    _hex=$(printf '%s' "$1" | sha256sum | cut -c1-13)
  fi
  printf '%s' "$((16#$_hex))"
}

if [ -n "$GET_IDS" ]; then
  get_logs=""
  for f in "$DEV/changelog.jsonl" "$DEV/research-log.jsonl" \
           "$DEV/session-milestones.jsonl" "$DEV/tool-use-log.jsonl" \
           "$DEV/prompt-history.jsonl"; do
    [ -f "$f" ] && get_logs="$get_logs $f"
  done
  if [ -z "$get_logs" ]; then
    echo "get: no event logs found in $DEV/" >&2
    exit 1
  fi

  get_found=0
  get_missing=0
  get_redeemed=""
  get_ids=""
  now_iso=$(date -u +%Y-%m-%dT%H:%M:%SZ)

  for gid in $(echo "$GET_IDS" | tr ',' ' '); do
    case "$gid" in
      *[!A-Za-z0-9_-]*|""|-*) echo "get: skipping malformed id '$gid'" >&2; continue ;;
    esac
    get_ids="${get_ids:+$get_ids }$gid"
  done
  [ -z "$get_ids" ] && { echo "get: no usable event ids" >&2; exit 2; }

  # One pass over ~70MB of logs for the whole id set, not one pass per id. The
  # surviving candidate lines are few, so the exact event_id match can be a
  # cheap awk over the shortlist.
  #
  # rg beats BSD grep by ~40x here (0.02s vs 0.96s on the same four files) and
  # is the difference between an exact fetch that feels free and one an agent
  # learns to avoid. grep stays as the fallback so the zero-dependency install
  # still works, just slower.
  GET_TMP=$(mktemp -d)
  trap 'rm -rf "$GET_TMP"' EXIT
  for gid in $get_ids; do printf '"%s"\n' "$gid"; done > "$GET_TMP/patterns"
  # A long-lived MCP server whose plugin directory was upgraded in place (or a
  # session whose worktree was pruned) can inherit an unlinked CWD. ripgrep
  # calls std::env::current_dir() and fails with exit 2 ("did your CWD get
  # deleted?"), which previously emptied candidates under 2>/dev/null and made
  # --get report every served id as missing. Anchor to a live directory, ignore
  # user rg config/ignore files on explicit log paths, and fall back to grep
  # whenever rg returns an error (exit > 1).
  pwd >/dev/null 2>&1 || cd "$DEV" 2>/dev/null || cd / 2>/dev/null || true
  get_rg_ok=0
  if command -v rg >/dev/null 2>&1; then
    # -I suppresses the filename prefix. rg adds one whenever more than one
    # file is searched, which is always here; the prefix rides through the
    # candidate shortlist into the printed line, where it defeats the jq
    # pretty-print (the line is no longer valid JSON) and silently breaks the
    # "complete record" contract --get exists to keep. `grep -h` in the
    # fallback below has always suppressed it; this is the rg equivalent.
    rg_status=0
    rg --no-config --no-ignore -N -I -F -f "$GET_TMP/patterns" $get_logs > "$GET_TMP/candidates" 2>/dev/null || rg_status=$?
    [ "$rg_status" -le 1 ] && get_rg_ok=1
  fi
  if [ "$get_rg_ok" -eq 0 ]; then
    LC_ALL=C grep -h -F -f "$GET_TMP/patterns" $get_logs > "$GET_TMP/candidates" 2>/dev/null || true
  fi

  # Resolve every id before printing any, and record the fetch before the first
  # byte goes out. A reader that stops early (`--get … | head`) closes the pipe,
  # and the next write ends this script by SIGPIPE: printing first lost the
  # access row of fetches agents made exactly as the skill asks, --call-id and
  # all (three calls found in transcripts, docs/ABANDONMENT.md). A closed pipe
  # now costs output, never the row. record.N holds the Nth id's record.
  get_index=0
  for gid in $get_ids; do
    get_index=$((get_index + 1))
    LC_ALL=C awk -v want="$gid" '
          {
            if (match($0, /"event_id"[[:space:]]*:[[:space:]]*"/)) {
              v = substr($0, RSTART + RLENGTH)
              sub(/".*/, "", v)
              if (v == want) { print; exit }
            }
          }' "$GET_TMP/candidates" > "$GET_TMP/record.$get_index"
  done

  # Conversation turns (turn-<sid>-<idx>) are written to the semantic index and
  # never to the five logs, so --get used to call every served turn missing and
  # record nothing: about a sixth of served rows. One batched retrieval now
  # fetches the turns the logs did not hold, by the point id the indexers
  # write; its payload is the turn's record. Skipped when the semantic leg is
  # pinned off or jq is absent. An unreachable index leaves the turns missing.
  if [ "${CARTOGRAPHER_SEMANTIC:-}" != "0" ] && command -v jq >/dev/null 2>&1; then
    get_points=""
    get_index=0
    for gid in $get_ids; do
      get_index=$((get_index + 1))
      case "$gid" in
        turn-*) [ -s "$GET_TMP/record.$get_index" ] \
                  || get_points="${get_points:+$get_points,}$(cartographer_point_id "$gid")" ;;
      esac
    done
    if [ -n "$get_points" ]; then
      qdrant_curl -sf --connect-timeout 1 --max-time "${CARTOGRAPHER_HTTP_MAX_TIME:-5}" \
        "$QDRANT/collections/$COLLECTION/points" -H "Content-Type: application/json" \
        -d "{\"ids\":[$get_points],\"with_payload\":true,\"with_vector\":false}" \
        > "$GET_TMP/turns.json" 2>/dev/null || : > "$GET_TMP/turns.json"
      get_index=0
      for gid in $get_ids; do
        get_index=$((get_index + 1))
        case "$gid" in turn-*) ;; *) continue ;; esac
        [ -s "$GET_TMP/record.$get_index" ] && continue
        jq -c --arg id "$gid" '[.result[]? | .payload | select(.event_id == $id)][0] // empty' \
          "$GET_TMP/turns.json" > "$GET_TMP/record.$get_index" 2>/dev/null || : > "$GET_TMP/record.$get_index"
      done
    fi
  fi

  # In request order, so access_ordinal still says which id was asked for first.
  get_index=0
  for gid in $get_ids; do
    get_index=$((get_index + 1))
    [ -s "$GET_TMP/record.$get_index" ] && get_redeemed="${get_redeemed:+$get_redeemed }$gid"
  done
  if [ -n "$get_redeemed" ]; then
    record_accesses result_fetched "$get_redeemed" "$now_iso" "get-${now_iso}-$$"
  fi

  get_index=0
  for gid in $get_ids; do
    get_index=$((get_index + 1))
    line=$(cat "$GET_TMP/record.$get_index")

    echo "=== $gid ==="
    if [ -z "$line" ]; then
      case "$gid" in
        turn-*) echo "(no event with that id in $DEV/*.jsonl or the semantic index — the index may be unreachable or pinned off, or the turn never indexed)" ;;
        transcript-*) echo "(no event with that id: a transcript-… hit is a line from a transcript grep, not a stored event; read the transcript it names)" ;;
        *) echo "(no event with that id in $DEV/*.jsonl — it may have aged out, or not exist)" ;;
      esac
      echo ""
      get_missing=$((get_missing + 1))
      continue
    fi

    # jq gives the exact record with nested diff_shape intact; without it the
    # raw line is still an exact answer, just denser.
    # Self-heal a stale transcript_path at display time. Codex archives finished
    # sessions rather than deleting them, so a path stamped at event time can
    # stop resolving while the transcript is still readable one directory away.
    # repair-transcript-paths.js fixes the logs in bulk; this covers records
    # written since the last repair run.
    #
    # The recorded value is preserved and the live one added alongside it —
    # --get promises the complete record, so rewriting a field in place would
    # quietly break that contract. A consumer reads transcript_path_resolved
    # when present; provenance stays visible either way.
    get_tpath=""
    if command -v jq >/dev/null 2>&1; then
      get_tpath=$(printf '%s' "$line" | jq -r '.transcript_path // ""' 2>/dev/null)
    fi
    get_resolved=""
    if [ -n "$get_tpath" ] && [ ! -f "$get_tpath" ]; then
      get_resolved=$("$(dirname "$0")/resolve-transcript.sh" "$get_tpath" 2>/dev/null || true)
    fi

    if command -v jq >/dev/null 2>&1; then
      if [ -n "$get_resolved" ]; then
        # Codex zstd-compresses a rollout about a week after its session, and
        # the resolver then answers with the .jsonl.zst path. Say so: read as
        # text, that file is zstd bytes (`zstd -dc <path>` decodes it).
        get_status="archived"
        case "$get_resolved" in *.jsonl.zst) get_status="compressed" ;; cursor-sqlite:*|antigravity-sqlite:*) get_status="sqlite" ;; esac
        printf '%s' "$line" | jq --arg r "$get_resolved" --arg s "$get_status" \
          '. + {transcript_path_resolved: $r, transcript_path_status: $s}' 2>/dev/null \
          || echo "$line"
      elif [ -n "$get_tpath" ] && [ ! -f "$get_tpath" ]; then
        printf '%s' "$line" | jq '. + {transcript_path_status: "missing"}' 2>/dev/null || echo "$line"
      else
        echo "$line" | jq '.' 2>/dev/null || echo "$line"
      fi
    else
      echo "$line"
    fi
    echo ""
    get_found=$((get_found + 1))
  done

  echo "($get_found fetched, $get_missing missing)"
  [ "$get_found" -eq 0 ] && exit 1
  exit 0
fi

FOUND=0
TMPDIR=$(mktemp -d)
trap "rm -rf $TMPDIR" EXIT

# The scratch list supplies both delta serving and exact per-call result counts.
# It lives in the temp dir we own, so the trap cleans it up.
SERVED_OUT="$TMPDIR/served-this-call.txt"
: > "$SERVED_OUT"

# ─── Capture stdout so we can report context-window fill at the end ───
# /remember (recall and orientation) pipes this output into agent context — surface how much
# it costs, concisely. A named pipe preserves live streaming without Bash's
# /dev/fd process substitution, which is denied in the Codex sandbox.
OUTPUT_CAPTURE="$TMPDIR/_output.txt"
OUTPUT_PIPE="$TMPDIR/_output.pipe"
exec 3>&1
mkfifo "$OUTPUT_PIPE"
tee "$OUTPUT_CAPTURE" < "$OUTPUT_PIPE" >&3 &
TEE_PID=$!
exec 1> "$OUTPUT_PIPE"

# ─── Query rewriting: wildcard expansion ───
# "hallucinat*" → find all tokens starting with "hallucinat" in the logs,
# then pass them as the query to BM25 (which does exact token matching).
GREP_QUERY="$QUERY"
AWK_QUERY="$QUERY"
if echo "$QUERY" | grep -q '\*'; then
  LOOKUP_MAX=0
  # Build grep pattern for file matching
  GREP_QUERY=$(echo "$QUERY" | sed 's/\*/[a-z0-9]*/g')

  # Expand wildcard terms against actual tokens in the event logs
  EXPANDED=""
  for word in $QUERY; do
    if echo "$word" | grep -q '\*'; then
      prefix=$(echo "$word" | sed 's/\*//' | tr '[:upper:]' '[:lower:]')
      # Extract matching tokens from all JSONL files
      matches=$(LC_ALL=C grep -ohiE "${prefix}[a-z0-9]*" \
        "$DEV/changelog.jsonl" "$DEV/research-log.jsonl" \
        "$DEV/session-milestones.jsonl" "$DEV/tool-use-log.jsonl" \
        "$DEV/prompt-history.jsonl" \
        2>/dev/null | tr '[:upper:]' '[:lower:]' | sort -u | head -20)
      if [ -n "$matches" ]; then
        EXPANDED="$EXPANDED $matches"
      else
        EXPANDED="$EXPANDED $prefix"
      fi
    else
      EXPANDED="$EXPANDED $word"
    fi
  done
  AWK_QUERY=$(echo "$EXPANDED" | xargs)
  [ -n "$AWK_QUERY" ] && echo "(expanded: $AWK_QUERY)"
fi

# Pass 2 only needs rows containing at least one normalized query token. This
# is deliberately an unanchored OR superset: grep may admit false positives,
# but the BM25 scorer remains authoritative and no scoreable row is omitted.
BM25_CANDIDATE_QUERY=$(printf '%s\n' "$AWK_QUERY" \
  | LC_ALL=C tr '[:upper:]' '[:lower:]' \
  | LC_ALL=C sed -E 's/[^a-z0-9]+/|/g; s/^\|//; s/\|$//')



# ─── Check for jq (needed for semantic search and transcript parsing) ───
HAS_JQ=false
command -v jq &>/dev/null && HAS_JQ=true

# Concrete `project` values in the logs that $PROJECT selects, one per line.
# Case-insensitive substring per alias — the same predicate bm25-search.awk
# applies (`tolower(proj) !~ tolower(proj_filter)`), so the keyword and semantic
# ladders scope identically instead of one seeing a family and the other seeing
# an exact string that may match nothing.
resolve_project_values() {
  LC_ALL=C grep -oh '"project":"[^"]*"' \
    "$DEV/changelog.jsonl" "$DEV/research-log.jsonl" \
    "$DEV/session-milestones.jsonl" "$DEV/tool-use-log.jsonl" 2>/dev/null \
    | sed 's/^"project":"//; s/"$//' \
    | LC_ALL=C sort -u \
    | awk -v spec="$PROJECT" '
        BEGIN { n = split(tolower(spec), alias, "|") }
        {
          value = tolower($0)
          for (i = 1; i <= n; i++) {
            if (alias[i] != "" && index(value, alias[i]) > 0) { print; next }
          }
        }'
}

# Epoch seconds -> RFC3339 UTC ("2026-09-08T02:01:57Z"), for Qdrant range filters.
# BSD date (macOS) first, then GNU — same two-dialect dance as parse_time_arg.
epoch_to_rfc3339() {
  date -u -r "$1" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || \
  date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null
}

# ─── 1. Semantic search → TSV (for fusion with keyword results) ───
semantic_search_to_tsv() {
  # Same test as semanticEnabled() in explorer/server/search.js: only "0"
  # disables. Checked before the first curl, so a test that sets it gets no
  # corpus rows from a live Qdrant rather than whatever happens to be running.
  [ "${CARTOGRAPHER_SEMANTIC:-}" = "0" ] && return 1
  $HAS_JQ || return 1
  # A deadline on every request: a service that accepts and never answers held
  # this leg, and the search waiting on it, with no limit. Budgets as in
  # index-event.sh, measured at load average 68 (probes ~65 ms, an embedding
  # 0.2-0.8 s); CARTOGRAPHER_HTTP_MAX_TIME raises the call budget.
  local probe=(--connect-timeout 1 --max-time 2)
  local call=(--connect-timeout 1 --max-time "${CARTOGRAPHER_HTTP_MAX_TIME:-5}")
  qdrant_curl -sf "${probe[@]}" "$QDRANT/collections/$COLLECTION" >/dev/null 2>&1 || return 1
  curl -sf "${probe[@]}" "${EMBED_URL%/v1/embeddings}/health" >/dev/null 2>&1 || return 1

  local embed_response
  # On stdin, not -d: Windows' curl re-encodes non-ASCII arguments (see
  # index-event.sh), so a query with an accent or a curly quote got a 400.
  embed_response=$(jq -n -c --arg m "$EMBED_MODEL" --arg q "Represent this sentence for retrieval: $QUERY" \
      '{model: $m, input: $q}' | curl -sf "${call[@]}" "$EMBED_URL" \
    -H "Content-Type: application/json" \
    --data-binary @- 2>/dev/null) || return 1

  local vector
  vector=$(echo "$embed_response" | jq -c '.data[0].embedding // empty' 2>/dev/null)
  [ -z "$vector" ] && return 1

  local search_body
  local depth=$FUSION_DEPTH
  # Excluded producers are dropped from Qdrant's answer below, not by a
  # must_not clause: on the unindexed provider field that clause changed which
  # other points came back (provider-exclusion.js). Ask for twice the depth.
  local fetch_depth=$FUSION_DEPTH
  [ -n "$EXCLUDE_PROVIDERS" ] && fetch_depth=$((FUSION_DEPTH * 2))

  # Build the Qdrant filter as a "must" array, appending one condition per
  # active facet (project, intent). A multi-project alias becomes a nested
  # should-group; a single project / intent is a plain match. No facets → no
  # filter key at all.
  local must_conditions="[]"
  if [ -n "$PROJECT" ]; then
    # Qdrant's match:{value} is exact equality, but bm25-search.awk scopes by
    # case-insensitive substring, so an unregistered family prefix reached the
    # keyword ladder as its whole family and the semantic ladder as nothing:
    # `--project psycho` measured 20 keyword rows and 0 semantic. A registered
    # alias survives only because the registry expanded it to concrete names
    # first (line ~371) — the exactness was never load-bearing, just hidden.
    # Resolve the spec against the project values actually present so both
    # ladders agree. ~70 ms over 116 MB of logs, and it runs inside the semantic
    # leg, which is already the slower of the two.
    local resolved_should
    resolved_should=$(resolve_project_values | jq -R '{key: "project", match: {value: .}}' | jq -sc '{should: .}')
    if [ "$(echo "$resolved_should" | jq '.should | length')" = "0" ]; then
      # The scope selects no project in this corpus. That is an answer, not a
      # failure — return nothing rather than an unscoped 500.
      return 1
    fi
    must_conditions=$(echo "$must_conditions" | jq -c --argjson g "$resolved_should" '. + [$g]')
  fi
  if [ -n "$INTENT" ]; then
    must_conditions=$(echo "$must_conditions" | jq -c --arg i "$INTENT" '. + [{key: "prompt_intent", match: {value: $i}}]')
  fi

  # Push --since/--before into Qdrant rather than letting rank_fuse trim the
  # answer afterwards. `limit` is FUSION_DEPTH, so an unbounded query returns the
  # 500 nearest points in the *whole* corpus and the awk temporal filter keeps
  # whichever happen to land in the window — for a 24h slice of a 109k-point
  # collection that measured 0 of 500, i.e. the semantic ladder contributed
  # nothing precisely when the window was tight. Bounded, the 500 are the 500
  # nearest within the window.
  #
  # Qdrant compares RFC3339 payload strings chronologically, not lexicographically
  # (verified on 1.12.1), which matters because ~2% of this corpus carries non-UTC
  # offsets like -07:00 where the two orders disagree. Emit UTC Z stamps; no
  # payload index is needed. Mirrors semanticSearch() in explorer/server/search.js
  # — keep the two in sync.
  local range_cond="{}"
  if [ -n "$SINCE_EPOCH" ]; then
    range_cond=$(echo "$range_cond" | jq -c --arg t "$(epoch_to_rfc3339 "$SINCE_EPOCH")" '. + {gte: $t}')
  fi
  if [ -n "$BEFORE_EPOCH" ]; then
    range_cond=$(echo "$range_cond" | jq -c --arg t "$(epoch_to_rfc3339 "$BEFORE_EPOCH")" '. + {lte: $t}')
  fi
  # Keep the un-ranged conditions so a server that rejects the clause can be
  # retried without it (see the retry below).
  local must_norange="$must_conditions"
  if [ "$range_cond" != "{}" ]; then
    must_conditions=$(echo "$must_conditions" | jq -c --argjson r "$range_cond" '. + [{key: "timestamp", range: $r}]')
  fi

  if [ "$must_conditions" = "[]" ]; then
    search_body=$(jq -n --argjson v "$vector" --argjson l "$fetch_depth" \
      '{vector: $v, limit: $l, with_payload: true}')
  else
    search_body=$(jq -n --argjson v "$vector" --argjson l "$fetch_depth" --argjson m "$must_conditions" \
      '{vector: $v, limit: $l, with_payload: true, filter: {must: $m}}')
  fi

  local results status
  results=$(qdrant_curl -sf "${call[@]}" "$QDRANT/collections/$COLLECTION/points/search" \
    -H "Content-Type: application/json" \
    -d "$search_body" 2>/dev/null)
  status=$?
  # `curl -sf` fails the same way for "this server cannot do datetime ranges"
  # and "Qdrant is down", so retry once without the range before giving up.
  # Dropping the leg outright would be a regression against the pre-pushdown
  # behaviour on older servers: rank_fuse's awk temporal filter still trims the
  # window, so an unbounded query is degraded but not wrong. If Qdrant is
  # genuinely unreachable the retry fails too and we return 1 as before.
  # Mirrors the 4xx retry in explorer/server/search.js:semanticSearch(). Not
  # after a timeout (curl exit 28): a server too slow to answer once is not
  # refusing the range, and a second wait would double the leg's cost.
  if [ -z "$results" ] && [ "$range_cond" != "{}" ] && [ "$status" -ne 28 ]; then
    if [ "$must_norange" = "[]" ]; then
      search_body=$(jq -n --argjson v "$vector" --argjson l "$fetch_depth" \
        '{vector: $v, limit: $l, with_payload: true}')
    else
      search_body=$(jq -n --argjson v "$vector" --argjson l "$fetch_depth" --argjson m "$must_norange" \
        '{vector: $v, limit: $l, with_payload: true, filter: {must: $m}}')
    fi
    results=$(qdrant_curl -sf "${call[@]}" "$QDRANT/collections/$COLLECTION/points/search" \
      -H "Content-Type: application/json" \
      -d "$search_body" 2>/dev/null)
  fi
  [ -n "$results" ] || return 1

  local count
  count=$(echo "$results" | jq '.result | length' 2>/dev/null)
  [ "$count" = "0" ] || [ -z "$count" ] && return 1

  # Emit TSV in the same format as keyword sources — RRF fuses them together
  # Fields: src \t rank \t key \t ts \t proj \t summary \t extras \t etype \t salience
  # Salience defaults to 0.5 for old payloads without the field (back-compat).
  # Summary is control-char-sanitized: payloads hold parsed JSON strings, so a
  # multi-line bash command would otherwise split one TSV row into several —
  # the tail fragments mis-parse as rank/key/timestamp and pollute fusion.
  # Drop excluded producers (by provider, else by event_id prefix, as
  # isExcludedProvider does), then keep the depth and number the ranks.
  echo "$results" | jq -r --arg ex "$EXCLUDE_PROVIDERS" --argjson depth "$depth" '
    ($ex | split(",") | map(select(. != ""))) as $names |
    def excluded: (.payload.provider // "" | ascii_downcase) as $p |
      if $p != "" then ($names | index($p)) != null
      else (.payload.event_id // "") as $id | any($names[] as $n | ($id | startswith($n + "-")) or ($id | startswith("turn-" + $n + "-")); .)
      end;
    [.result[] | select(excluded | not)] | .[:$depth] | to_entries[] |
    "semantic\t" +
    (.key + 1 | tostring) + "\t" +
    (.value.payload.event_id // "sem-" + (.key | tostring)) + "\t" +
    (.value.payload.timestamp // "?") + "\t" +
    (.value.payload.project // "?") + "\t" +
    ((.value.payload.summary // .value.payload.url // .value.payload.type // "?") | gsub("[\u0000-\u001f]+"; " ")) + "\t" +
    (if .value.payload.url then "url:" + .value.payload.url + "|" else "" end) +
    (if .value.payload.deeplink and .value.payload.deeplink != "" then "deeplink:" + .value.payload.deeplink + "|" else "" end) +
    (if .value.payload.transcript_path and .value.payload.transcript_path != "" then "transcript:" + .value.payload.transcript_path + "|" else "" end) +
    (if .value.payload.cwd and .value.payload.cwd != "" then "cwd:" + .value.payload.cwd + "|" else "" end) +
    (if .value.payload.session then "session:" + .value.payload.session + "|" else "" end) +
    (if .value.payload.provider and .value.payload.provider != "" then "provider:" + .value.payload.provider + "|" else "" end) +
    (if .value.payload.prompt_intent and .value.payload.prompt_intent != "" then "intent:" + .value.payload.prompt_intent + "|" else "" end) +
    "\t" +
    (.value.payload.type // .value.payload.source // (if (.value.payload.event_id // "") | startswith("git-") then "git_commit" else "?" end)) +
    "\t" +
    ((.value.payload.salience // 0.5) | tostring)
  ' 2>/dev/null
}

# ─── 2. Keyword search with rank fusion via awk ───
#
# Each JSONL source is grep-matched, then awk extracts fields and assigns
# a within-source rank. Results from all sources are piped into a fusion
# awk that computes RRF scores, deduplicates, and sorts.
#
# Intermediate format (TSV):
#   source \t rank \t key \t timestamp \t project \t summary \t extras

grep_jsonl_to_tsv() {
  local file="$1" source="$2"
  [ -f "$file" ] || return 0
  [ -n "$BM25_CANDIDATE_QUERY" ] || return 0

  # Pass 1 remains the complete corpus so N, avgdl, and document frequencies
  # are exact. grep supplies an OR-superset to pass 2, avoiding a second full
  # tokenization scan. `-n` preserves original fallback ids for legacy rows.
  { LC_ALL=C grep -inE "$BM25_CANDIDATE_QUERY" "$file" 2>/dev/null || true; } | \
    LC_ALL=C awk -f "$(dirname "$0")/bm25-search.awk" \
      -v query="$AWK_QUERY" -v src="$source" -v proj_filter="$PROJECT" \
      -v max_results="$FUSION_DEPTH" -v candidate_numbered=1 \
      -v since_epoch="${SINCE_EPOCH:-0}" -v before_epoch="${BEFORE_EPOCH:-0}" \
      -v exclude_providers="$EXCLUDE_PROVIDERS" \
      -v denoise="$DENOISE" \
      "$file" - 2>/dev/null
}

# A transcript's rows in either spelling. Codex zstd-compresses a rollout in
# place about a week after its session (rollout-….jsonl.zst, mtime kept).
transcript_rows() {
  case "$1" in
    *.jsonl.zst) zstd -dc -- "$1" 2>/dev/null ;;
    *) cat -- "$1" ;;
  esac
}

# Compressed Codex rollouts that hold the query, live tree first. Measured
# 2026-11-13: 3,646 of 3,916 rollouts were compressed (14.6 of 15.8 GiB of
# Codex text), and `rg -z` scanned all of them in 3.3-3.9 s. One of the four
# logged --transcript queries had free slots and 15 compressed rollouts holding
# its needle (docs/COMPRESSED_ROLLOUTS.md). Without ripgrep and zstd the scan
# is a process pair per file, so they are counted on stderr instead of read.
compressed_rollout_hits() {
  local dir found
  local dirs=()
  for dir in "$CODEX_TRANSCRIPTS" "$CODEX_ARCHIVED"; do
    [ -d "$dir" ] && dirs+=("$dir")
  done
  [ "${#dirs[@]}" -gt 0 ] || return 0
  if command -v rg >/dev/null 2>&1 && command -v zstd >/dev/null 2>&1; then
    for dir in "${dirs[@]}"; do
      rg -z -li "$GREP_QUERY" "$dir" --glob '*.jsonl.zst' --max-depth 5 2>/dev/null
    done
    return 0
  fi
  found=$(find "${dirs[@]}" -name '*.jsonl.zst' -type f 2>/dev/null | wc -l | tr -d ' ')
  [ "$found" -gt 0 ] && echo "($found compressed Codex rollouts not searched: that needs ripgrep and zstd)" >&2
  return 0
}

# Bash 3.2 can mistake a case pattern's closing parenthesis for the
# end of a process substitution. Keep these branches in a function.
additional_transcript_hits() {
  local script_dir="$1" file
  # The adapter picks one file per composer, including when roots overlap.
  case ",$EXCLUDE_PROVIDERS," in
    *,cursor,*) ;;
    *) node "$script_dir/cursor-source.js" --list --files 2>/dev/null |
         while IFS= read -r file; do
           case "$file" in *.jsonl) printf '%s\0' "$file" ;; esac
         done | xargs -0 grep -liE -- "$GREP_QUERY" 2>/dev/null ;;
  esac
  case ",$EXCLUDE_PROVIDERS," in *,codex,*) ;; *) compressed_rollout_hits ;; esac
}

grep_transcripts_to_tsv() {
  # Raw Claude/Codex lines and normalized AGY and Cursor/Grok turns.
  # Cap matching files after project, provider and summary filtering.
  local rows file
  local matched_files=0
  local script_dir ag_turn_grouper
  script_dir="$(dirname "$0")"
  ag_turn_grouper="$script_dir/antigravity-transcript-to-turns.awk"

  while IFS= read -r transcript; do
    [ -z "$transcript" ] && continue

    local provider project_dir session_file session_id session_cwd
    session_file=$(basename "$transcript")
    case "$transcript" in
      "$CODEX_TRANSCRIPTS"/*|"$CODEX_ARCHIVED"/*)
        provider="codex"
        session_file="${session_file%.zst}"
        session_id=$(transcript_rows "$transcript" | jq -r 'select(.type == "session_meta") | .payload.id // .payload.session_id // empty' 2>/dev/null | head -1)
        session_id="${session_id:-${session_file%.jsonl}}"
        session_cwd=$(transcript_rows "$transcript" | jq -r 'select(.type == "session_meta") | .payload.cwd // empty' 2>/dev/null | head -1)
        project_dir=$(basename "${session_cwd:-$(dirname "$transcript")}")
        ;;
      */.system_generated/logs/transcript.jsonl)
        provider="antigravity"
        session_id=$(basename "${transcript%/.system_generated/logs/*}")
        project_dir=$(node "$script_dir/antigravity-source.js" --project "$session_id" "$transcript" 2>/dev/null)
        project_dir="${project_dir:-unknown}"
        ;;
      */agent-transcripts/*/*.jsonl)
        provider="cursor"
        session_id="${session_file%.jsonl}"
        project_dir=$(node "$script_dir/cursor-source.js" --project-of "$transcript" 2>/dev/null)
        project_dir="${project_dir:-unknown}"
        ;;
      *)
        provider="claude"
        project_dir=$(basename "$(dirname "$transcript")")
        session_id="${session_file%.jsonl}"
        ;;
    esac

    # Skip the caller's own active transcript when delta serving is active so
    # --transcript does not echo back the current prompt or recall command.
    if [ "$DENOISE" -eq 1 ] && [ -n "$ACTIVE_SESSION_ID" ] && [ "$ALL_MODE" -eq 0 ] && [ "$session_id" = "$ACTIVE_SESSION_ID" ]; then
      continue
    fi

    case ",$EXCLUDE_PROVIDERS," in *",$provider,"*) continue ;; esac
    if [ -n "$PROJECT" ]; then
      printf '%s\n' "$project_dir" | grep -qiE -- "$PROJECT" || continue
    fi

    rows=$(
    if [ "$provider" = "antigravity" ] || [ "$provider" = "cursor" ]; then
      if [ "$provider" = "cursor" ]; then
        node "$script_dir/cursor-source.js" --turns "$transcript" --project "$project_dir" 2>/dev/null
      else
        transcript_rows "$transcript" | LC_ALL=C CARTO_AGY_TRANSCRIPT="$transcript" awk -f "$ag_turn_grouper" \
          -v sid="$session_id" -v proj="$project_dir" 2>/dev/null
      fi | CARTO_QUERY="$GREP_QUERY" CARTO_PROJ="$project_dir" CARTO_TPATH="$transcript" \
        awk -F: -v sid="$session_id" -v provider="$provider" '
          function field(line, key,    pat, val, i, len, c, nc) {
            pat = "\"" key "\"[[:space:]]*:[[:space:]]*\""
            if (!match(line, pat)) return ""
            i = RSTART + RLENGTH
            len = length(line)
            val = ""
            while (i <= len) {
              c = substr(line, i, 1)
              if (c == "\\") {
                nc = substr(line, i + 1, 1)
                if (nc == "n" || nc == "t" || nc == "r") val = val " "
                else val = val nc
                i += 2
                continue
              }
              if (c == "\"") break
              val = val c
              i++
            }
            return val
          }
          BEGIN { proj = ENVIRON["CARTO_PROJ"]; tpath = ENVIRON["CARTO_TPATH"] }
          {
            raw = $0
            content = field(raw, "summary")
            if (!length(content) || tolower(content) !~ tolower(ENVIRON["CARTO_QUERY"])) next
            ev_id = field(raw, "event_id")
            if (ev_id == "") ev_id = "transcript-" provider "-" sid "-" NR
            ts = field(raw, "timestamp")
            if (ts == "") ts = "?"
            gsub(/\t/, " ", content)
            gsub(/[[:cntrl:]]/, " ", content)
            if (length(content) > 300) content = substr(content, 1, 300) "..."
            printf "transcript\t%d\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n", \
              ++hits, ev_id, ts, proj, content, \
              "provider:" provider "|session:" sid "|transcript:" tpath, "transcript", "0.5"
            if (hits >= 20) exit
          }
        '
    else
      transcript_rows "$transcript" | LC_ALL=C grep -niE "$GREP_QUERY" 2>/dev/null | head -20 | \
        CARTO_PROJ="$project_dir" CARTO_TPATH="$transcript" \
        awk -F: -v sid="$session_id" -v provider="$provider" '
          BEGIN { proj = ENVIRON["CARTO_PROJ"]; tpath = ENVIRON["CARTO_TPATH"] }
          {
            lineno = $1
            content = $2
            for (i = 3; i <= NF; i++) content = content ":" $i
            gsub(/\t/, " ", content)
            gsub(/[[:cntrl:]]/, " ", content)
            if (length(content) > 300) content = substr(content, 1, 300) "..."
            printf "transcript\t%d\ttranscript-%s-%s-%d\t?\t%s\t%s\t%s\t%s\t%s\n", \
              NR, provider, sid, lineno, proj, content, \
              "provider:" provider "|session:" sid "|transcript:" tpath, "transcript", "0.5"
          }
        '
    fi

    )
    [ -n "$rows" ] || continue
    printf '%s\n' "$rows"
    matched_files=$((matched_files + 1))
    if [ "$matched_files" -ge 20 ]; then
      echo "(showing top 20 matching transcripts)" >&2
      break
    fi
  done < <(
    if command -v rg >/dev/null 2>&1; then
      {
        [ -d "$CLAUDE_TRANSCRIPTS" ] && rg -li "$GREP_QUERY" "$CLAUDE_TRANSCRIPTS" --glob '*.jsonl' --max-depth 3 2>/dev/null
        [ -d "$CODEX_TRANSCRIPTS" ] && rg -li "$GREP_QUERY" "$CODEX_TRANSCRIPTS" --glob '*.jsonl' --max-depth 5 2>/dev/null
        [ -d "$CODEX_ARCHIVED" ] && rg -li "$GREP_QUERY" "$CODEX_ARCHIVED" --glob '*.jsonl' --max-depth 5 2>/dev/null
        for _ag_dir in "${ANTIGRAVITY_TRANSCRIPT_DIRS[@]}"; do
          [ -d "$_ag_dir" ] && rg -li --hidden --no-ignore "$GREP_QUERY" "$_ag_dir" --glob '**/.system_generated/logs/transcript.jsonl' --max-depth 5 2>/dev/null
        done
      }
    else
      {
        [ -d "$CLAUDE_TRANSCRIPTS" ] && find "$CLAUDE_TRANSCRIPTS" -mindepth 2 -maxdepth 2 -name "*.jsonl" -type f -exec grep -liE "$GREP_QUERY" {} + 2>/dev/null
        [ -d "$CODEX_TRANSCRIPTS" ] && find "$CODEX_TRANSCRIPTS" -name "*.jsonl" -type f -exec grep -liE "$GREP_QUERY" {} + 2>/dev/null
        [ -d "$CODEX_ARCHIVED" ] && find "$CODEX_ARCHIVED" -name "*.jsonl" -type f -exec grep -liE "$GREP_QUERY" {} + 2>/dev/null
        for _ag_dir in "${ANTIGRAVITY_TRANSCRIPT_DIRS[@]}"; do
          [ -d "$_ag_dir" ] && find "$_ag_dir" -mindepth 4 -maxdepth 4 -path "*/.system_generated/logs/transcript.jsonl" -type f -exec grep -liE "$GREP_QUERY" {} + 2>/dev/null
        done
      }
    fi
    additional_transcript_hits "$script_dir"
  )
}

# ─── Plan-item reads ───
# A roadmap plan-item hit (plan-…) records its plan file (1 MB+) as the
# transcript. Text output prints the bounded `roadmaip item` read instead.
# Mirrors roadmaipCommand() in plan-item-read.js: ROADMAIP_CLI, else the
# checkout under the corpus root, else a roadmaip on PATH.
roadmaip_command() {
  if [ -n "${ROADMAIP_CLI:-}" ]; then
    printf '%s' "$ROADMAIP_CLI"
  elif [ -f "$DEV/roadmaip/src/cli.mjs" ]; then
    case "$DEV" in
      "$HOME"/*) printf 'node ~%s/roadmaip/src/cli.mjs' "${DEV#"$HOME"}" ;;
      *) printf 'node %s/roadmaip/src/cli.mjs' "$DEV" ;;
    esac
  else
    printf 'roadmaip'
  fi
}

# ─── Rank fusion ───
rank_fuse_and_display() {
  # RRF with k=60 (standard constant)
  # Input: TSV lines from all sources
  # Output: faceted summary of top 500, then detailed top N results
  # CARTO_CODEX_MEMORY_STALE mirrors CODEX_MEMORY_STALE_RELATIVE in
  # codex-memory-stale.js; tests/unit/codex-memory-stale.test.js pins them.
  CARTO_SERVED_IN="${SERVED_FILE:-}" CARTO_SERVED_OUT="${SERVED_OUT:-}" \
  CARTO_ACCESS_LEDGER="$ACCESS_LEDGER" CARTO_CODEX_MEMORY_STALE="$DEV/.carto/codex-memory-stale-ids.txt" \
  CARTO_SERVED_LOG="${SERVED_LOG:+$TMPDIR/served-rows.jsonl}" CARTO_FLOOR_OUT="$TMPDIR/floor.tsv" \
  CARTO_SERVE_QUERY="$QUERY" CARTO_SERVE_PROJECT="$PROJECT" \
  CARTO_ROADMAIP_CMD="$(roadmaip_command)" CARTO_HOME="$HOME" \
  LC_ALL=C awk -F'\t' -v limit="$LIMIT" -v fusion_depth="$FUSION_DEPTH" -v decay_lambda="$DECAY_LAMBDA" -v now_epoch="$(date +%s)" \
      -v lookup_max="$LOOKUP_MAX" -v lookup_lift="$LOOKUP_LIFT" -v noise_trim=0.1 -v denoise="$DENOISE" \
      -v since_epoch="${SINCE_EPOCH:-0}" -v before_epoch="${BEFORE_EPOCH:-0}" \
      -v reuse_weight="$REUSE_WEIGHT" -v serve_ts="$SERVE_TS" \
      -v call_id="$CALL_ID" -v purpose="$PURPOSE" -v context_session="$CONTEXT_SESSION_ID" -v context_provider="$CONTEXT_PROVIDER" \
      -v session_attribution="$SESSION_ATTRIBUTION" -v session_source="$SESSION_SOURCE" \
      -v output_format="$OUTPUT_FORMAT" -v min_score="${MIN_SCORE:-0}" '
  # Value of one key in the pipe-separated extras ("key:value|…").
  function extras_value(extras, key,    n, parts, i) {
    n = split(extras, parts, "|")
    for (i = 1; i <= n; i++) if (index(parts[i], key ":") == 1) return substr(parts[i], length(key) + 2)
    return ""
  }
  # The bounded read for a plan-item hit (mirrors plan-item-read.js), or ""
  # when the summary head or plan file is missing. POSIX awk only.
  function plan_item_read_line(summary, extras,    p, rest, ref, slash, file, link, home, base, range, a, b) {
    # On the keyword path the summary is the record body, so the head may not lead.
    p = index(summary, "[roadmap:")
    if (!p) return ""
    rest = substr(summary, p)
    sub(/^\[roadmap:[^]]*\][ ]+/, "", rest)
    if (!match(rest, /^[^ \/]+\/[^ :(]+/)) return ""
    ref = substr(rest, 1, RLENGTH)
    link = extras_value(extras, "deeplink")
    file = extras_value(extras, "transcript")
    if (file == "" && index(link, "file://") == 1) { file = substr(link, 8); sub(/#.*$/, "", file) }
    if (file == "") return ""
    home = ENVIRON["CARTO_HOME"]
    base = file
    sub(/.*\//, "", base)
    if (home != "" && index(file, home "/") == 1) file = "~" substr(file, length(home) + 1)
    range = ""
    if (match(link, /#L[0-9]+-L[0-9]+$/)) {
      a = substr(link, RSTART + 2, RLENGTH - 2)
      b = a; sub(/-.*/, "", a); sub(/.*-L/, "", b)
      range = "lines " a "-" b " of " base "; "
    }
    return "read: " ENVIRON["CARTO_ROADMAIP_CMD"] " item " ref " --roadmap " file "  (" range "never open the plan file whole)"
  }
  # Stable O(n log n) merge sort over order[] using score_map[]. The old
  # insertion sort was acceptable for tiny corpora, but common project terms
  # can generate tens of thousands of keyword candidates.
  function score_precedes(left_key, right_key, score_map, stable_rank) {
    if (score_map[left_key] > score_map[right_key]) return 1
    if (score_map[left_key] < score_map[right_key]) return 0
    return stable_rank[left_key] <= stable_rank[right_key]
  }
  function merge_sort_order(lo, hi, order, scratch, score_map, stable_rank,    mid, i, j, out) {
    if (lo >= hi) return
    mid = int((lo + hi) / 2)
    merge_sort_order(lo, mid, order, scratch, score_map, stable_rank)
    merge_sort_order(mid + 1, hi, order, scratch, score_map, stable_rank)
    i = lo
    j = mid + 1
    out = lo
    while (i <= mid && j <= hi) {
      if (score_precedes(order[i], order[j], score_map, stable_rank)) scratch[out++] = order[i++]
      else scratch[out++] = order[j++]
    }
    while (i <= mid) scratch[out++] = order[i++]
    while (j <= hi) scratch[out++] = order[j++]
    for (i = lo; i <= hi; i++) order[i] = scratch[i]
  }
  BEGIN {
    # Paths and the query arrive through ENVIRON, because awk expands backslash
    # escapes in a -v value. A backslash path such as C:\Users\andye\... became
    # the relative name "C:Users<BEL>ndye...": the ledger and served-list reads
    # found nothing, so reuse boosts and delta-serving silently stopped, and until
    # the served rows moved to cartographer_append, each test run left 17
    # such files in the working directory (85 by 2026-10-27).
    served_in = ENVIRON["CARTO_SERVED_IN"]; served_out = ENVIRON["CARTO_SERVED_OUT"]
    access_ledger = ENVIRON["CARTO_ACCESS_LEDGER"]
    codex_memory_stale = ENVIRON["CARTO_CODEX_MEMORY_STALE"]
    served_log = ENVIRON["CARTO_SERVED_LOG"]; floor_out = ENVIRON["CARTO_FLOOR_OUT"]
    serve_query = ENVIRON["CARTO_SERVE_QUERY"]; serve_project = ENVIRON["CARTO_SERVE_PROJECT"]
    denoise_on = (denoise == "" || denoise + 0 != 0)
    plan_step_salience = 0.10
    ambient_feed_salience = 0.05
    query_l = tolower(serve_query)
    proj_l = tolower(serve_project)
    carto_scripts_re = "(cartographer-(search|facts|pulse|feed|standup|turbo|mcp|collision)\\.(sh|js)|(hit-rate|abandonment|prompt-intent)-report\\.js|(session|day|trust)-digest\\.js|(age-curve|eval-search|recall-join|codex-call-evidence|recall-practice-audit)\\.js)"
    query_names_carto = (query_l ~ /(^|[^a-z0-9_])(cartographer-(search|facts|pulse|feed|standup|turbo|mcp|collision)|(hit-rate|abandonment|prompt-intent)-report|(session|day|trust)-digest|age-curve|eval-search|recall-join|codex-call-evidence|recall-practice-audit)([^a-z0-9_]|$)/)
    query_names_plan = (query_l ~ /plan[[:space:]]+(updated|shown)/)
    keep_hermes = (index(proj_l, "hermes") > 0 || index(proj_l, "frakbot") > 0 || query_l ~ /(^|[^a-z0-9_])(hermes|frakbot|molts?)([^a-z0-9_]|$)/)
    nq_distinct = 0
    if (index(serve_query, "*") == 0) {
      nq_raw = split(query_l, q_arr, /[^a-z0-9]+/)
      for (qi = 1; qi <= nq_raw; qi++) {
        if (q_arr[qi] != "" && !(q_arr[qi] in q_seen)) {
          q_seen[q_arr[qi]] = 1
          nq_distinct++
        }
      }
    }
    if (codex_memory_stale != "") {
      while ((getline stale_id < codex_memory_stale) > 0) {
        if (stale_id != "") stale_memory[stale_id] = 1
      }
      close(codex_memory_stale)
    }
    # Delta-serving: load already-served event_ids for this session
    if (served_in != "") {
      while ((getline served_line < served_in) > 0) {
        if (served_line != "") served[served_line] = 1
      }
      close(served_in)
    }
    suppressed_count = 0

    # Promote-on-reuse: inspection via --get is not an endorsement. Exclude
    # result_fetched; retain explicit uses and legacy transcript_read/source-less
    # records for compatibility. Per event we keep the access count, the most recent access
    # epoch, and an ACT-R-style frequency sum  Σ 1/sqrt(days_since_access) —
    # recent rehearsals count more, repeats compound with diminishing returns.
    # Missing ledger file → getline returns -1 → zero entries → untouched
    # events score exactly as before.
    if (access_ledger != "" && reuse_weight + 0 > 0) {
      while ((getline al_line < access_ledger) > 0) {
        if (al_line ~ /"source"[[:space:]]*:[[:space:]]*"result_fetched"/) continue
        if (match(al_line, /"event_id"[[:space:]]*:[[:space:]]*"/)) {
          al_id = substr(al_line, RSTART + RLENGTH)
          sub(/".*/, "", al_id)
          if (al_id == "") continue
          al_ep = 0
          if (match(al_line, /"timestamp"[[:space:]]*:[[:space:]]*"/)) {
            al_ts = substr(al_line, RSTART + RLENGTH)
            sub(/".*/, "", al_ts)
            al_ep = ts_to_epoch(al_ts)
          }
          if (al_ep <= 0) continue
          acc_n[al_id]++
          if (al_ep > acc_last[al_id] + 0) acc_last[al_id] = al_ep
          al_days = (now_epoch - al_ep) / 86400
          if (al_days < 0.02) al_days = 0.02  # floor ~30min; guards div-by-zero and clock skew
          acc_sum[al_id] += 1 / sqrt(al_days)
        }
      }
      close(access_ledger)
    }
  }
  # Parse an ISO 8601-ish timestamp (2026-03-29T14:30:00...) to epoch seconds.
  # Returns 0 if ts is empty, "?", or unparseable. Same arithmetic as the
  # time-decay block below — kept as a helper so the temporal filter and the
  # decay scorer stay in sync.
  function ts_to_epoch(ts,    y, mo, da, h, mi, days_from_year, mdays, days_from_month, total_days, oz, off) {
    if (ts == "" || ts == "?") return 0
    y = substr(ts, 1, 4) + 0
    if (y < 1970 || y > 2100) return 0
    mo = substr(ts, 6, 2) + 0
    da = substr(ts, 9, 2) + 0
    h = substr(ts, 12, 2) + 0
    mi = substr(ts, 15, 2) + 0
    days_from_year = (y - 1970) * 365 + int((y - 1969) / 4)
    split("0,31,59,90,120,151,181,212,243,273,304,334", mdays, ",")
    days_from_month = mdays[mo] + 0
    if (mo > 2 && y % 4 == 0) days_from_month++
    total_days = days_from_year + days_from_month + da - 1
    # A trailing UTC offset. Without it "20:00-07:00" read as 20:00Z, so the row
    # sat seven hours early in the window. "Z" or nothing is UTC.
    if (match(ts, /[+-][0-9][0-9]:?[0-9][0-9]$/) && RSTART > 11) {
      oz = substr(ts, RSTART)
      off = substr(oz, 2, 2) * 3600 + substr(oz, length(oz) - 1) * 60
      if (substr(oz, 1, 1) == "-") off = -off
    }
    return total_days * 86400 + h * 3600 + mi * 60 - off
  }
  function json_escape(value) {
    gsub(/\\/, "\\\\", value)
    gsub(/\"/, "\\\"", value)
    gsub(/\r/, "\\r", value)
    gsub(/\n/, "\\n", value)
    gsub(/\t/, "\\t", value)
    return value
  }
  function is_plan_step_summary(sum_l) {
    if (query_names_plan) return 0
    return (sum_l ~ /^[[:space:]]*(plan updated:[[:space:]]*step[[:space:]]+[0-9]+[[:space:]]+of[[:space:]]+[0-9]+|plan shown[[:space:]]*\([0-9]+[[:space:]]+steps?\))/)
  }
  function is_fusion_candidate_noise(etype_l, sum_l,    rest) {
    if (!denoise_on) return 0
    if (!query_names_carto) {
      if (etype_l == "tool_bash" || sum_l ~ /^[[:space:]]*ran:[[:space:]]/) {
        if (index(sum_l, "cartographer_purpose=") > 0) return 1
        if (sum_l ~ ("(\\[[[:space:]]+-[fx][[:space:]]+|(^|[^a-z0-9_])test[[:space:]]+-[fx][[:space:]]+)[^;&|]*" carto_scripts_re "([^a-z0-9_.-]|$)")) return 1
        if (sum_l ~ ("(^|[^a-z0-9_])(bash|sh|zsh|node)[[:space:]]+(-[a-z]+[[:space:]]+)*[\"\047`]?([^[:space:]\"\047`;|&()]*/)?" carto_scripts_re "([^a-z0-9_.-]|$)")) return 1
        if (sum_l ~ ("(^[[:space:]]*ran:[[:space:]]*|[;&|()`][[:space:]]*)([a-z_][a-z0-9_]*=(\"[^\"]*\"|\047[^\047]*\047|[^[:space:];&|()]+)[[:space:]]+)*[\"\047`]?([^[:space:]\"\047`;|&()]*/)?" carto_scripts_re "([^a-z0-9_.-]|$)")) return 1
      }
      if (sum_l ~ /^[[:space:]]*(===[[:space:]]*searching for:[[:space:]]*"|recall[[:space:]]+"[^"]*"[[:space:]]+[^0-9a-z"]+[[:space:]]+[0-9]+[[:space:]]+results?([^a-z0-9]|$)|\(turbo:[[:space:]]+warm explorer via[[:space:]]|\(call_id:[[:space:]]*call-|===[[:space:]]*(evt|git|turn|hermes|memory)-[a-z0-9_.-]+[[:space:]]*===[[:space:]]|===[[:space:]]*thread for:[[:space:]]|launching skill:[[:space:]]*(session-cartographer:)?remember([^a-z0-9_-]|$))/) {
        return 1
      }
    }
    if (is_plan_step_summary(sum_l)) {
      rest = sum_l
      while (sub(/^[[:space:]]*(plan updated:[[:space:]]*step[[:space:]]+[0-9]+[[:space:]]+of[[:space:]]+[0-9]+([[:space:]]+is[[:space:]]+[a-z ]+)?\.?|plan shown[[:space:]]*\([0-9]+[[:space:]]+steps?\)\.?)[[:space:]]*/, "", rest)) {}
      sub(/[[:space:]]*\|[[:space:]]*project:[[:space:]]*[^[:space:]]+[[:space:]]*$/, "", rest)
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", rest)
      if (length(rest) < 16) return 1
    }
    return 0
  }
  function is_hermes_ambient(key_l, etype_l) {
    if (etype_l ~ /^(milestone_)?hermes_(molt|ledger|learning|cron_run|artifact)$/) return 1
    return (key_l ~ /^hermes-(molt|ledger|learning|cron)-|^turn-hermes-cron_/)
  }

  {
    src = $1; rank = $2; key = $3; ts = $4; proj = $5; summary = $6; extras = $7; etype = $8; sal = $9
    # Malformed-row guard: a row with no key or a non-numeric rank is a TSV
    # fragment (e.g. a multi-line summary split across lines), never a real
    # result. Without this, rank coerces to 0 → score 1/(60+0) — above every
    # legitimate rank-1 result — and fragments merge under key "" at the top.
    if (key == "" || rank !~ /^[0-9]+$/) next
    if (key in stale_memory) next
    # Candidate hygiene across semantic, transcript, and keyword TSV rows,
    # before source deduplication and before full_key lookup counting.
    if (is_fusion_candidate_noise(tolower(etype), tolower(summary))) next
    # RRF expects each source list to contain a document at most once. Some
    # historical logs contain duplicate rows with the same event_id; counting
    # every copy both inflates relevance and produces source labels such as
    # "milestones+milestones+..." in durable served telemetry. The first row
    # is the best-ranked copy because each source arrives in rank order.
    source_key = src SUBSEP key
    if (source_key in source_seen) next
    source_seen[source_key] = 1
    # Salience: hook-emitted strategic-weight multiplier in [0..1]. Old events
    # (pre-write-time-salience) lack the field — default to 0.5 (neutral).
    if (sal == "" || sal + 0 == 0) sal = 0.5
    if (sal + 0 > 1.0) sal = 1.0
    if (sal + 0 < 0.05) sal = 0.05  # floor; avoid zeroing-out anomalies

    # ─── Temporal filter: --since / --before ───
    # When either is set, drop rows outside the window. Records with no
    # parseable timestamp (transcripts emit "?") are dropped when a temporal
    # filter is active — we cant honour the filter for them, and including
    # them would silently leak unbounded results.
    if (since_epoch + 0 > 0 || before_epoch + 0 > 0) {
      ts_epoch = ts_to_epoch(ts)
      if (ts_epoch == 0) next
      if (since_epoch + 0 > 0 && ts_epoch < since_epoch + 0) next
      if (before_epoch + 0 > 0 && ts_epoch > before_epoch + 0) next
    }

    # ─── Lookup candidates ───
    # bm25-search.awk sets column 10 when the record contains every query
    # token. Counted here, after scope, window and stale filtering and before
    # delta serving, so what a query names does not depend on what this
    # session was already shown. lookupExemption() in explorer/server/search.js
    # counts the same set.
    if (($10 + 0) == 1) full_key[key] = 1

    # ─── Delta-serving suppression ───
    # Drop already-served event_ids so iterative /remember calls in the
    # same session surface fresh material rather than re-returning the
    # same top-K from the prior call. --all bypasses by leaving served
    # empty. The suppression is at row-ingestion (before RRF) so the
    # final ranking reflects only fresh events.
    if (key in served) {
      suppressed_count++
      next
    }

    # RRF score: 1/(k + rank), then weighted by per-event salience. Salience is
    # multiplicative — a routine bash command (0.2) ranks 2.5× lower than a
    # neutral event (0.5) and 4.5× lower than a /wrapup milestone (0.9).
    rrf_unit = 1.0 / (60 + rank)
    score = rrf_unit * (sal + 0)

    # Accumulate scores per unique key (handles same event in multiple sources)
    if (key in rrf_score) {
      raw_rrf[key] += rrf_unit
      rrf_score[key] += score
      sources[key] = sources[key] "+" src
      # Track max salience seen so deduped keys retain the strongest signal
      if (sal + 0 > salience_map[key] + 0) salience_map[key] = sal
      if (etype_map[key] == "" || etype_map[key] == "?") etype_map[key] = etype
    } else {
      raw_rrf[key] = rrf_unit
      rrf_score[key] = score
      sources[key] = src
      timestamp[key] = ts
      project[key] = proj
      summaries[key] = summary
      extra[key] = extras
      etype_map[key] = etype
      salience_map[key] = sal
      order[++n] = key
      stable_rank[key] = n
    }
  }
  END {
    # ─── Lookup exemption ───
    # Between 1 and lookup_max candidates hold every query token: the query
    # names them, and age is no evidence against a named record. Computed
    # before query-aware salience caps, sorting, and noise trim — matching
    # lookupExemption() and applySalience() in explorer/server/search.js.
    nfull = 0
    for (fk in full_key) nfull++
    exempt_on = (lookup_max + 0 > 0 && nfull >= 1 && nfull <= lookup_max + 0)

    # ─── Query-aware salience caps (routine plan steps & ambient digests) ───
    # Mirrors applySalience() in explorer/server/search.js: non-empty
    # `Plan updated: step N of M` / `Plan shown` turns cap at 0.10, and
    # unrequested partial-match Hermes digests/ledgers cap at 0.05 before
    # relevance noise trim runs. Untouched rows retain their exact accumulated
    # per-source RRF x salience sum.
    if (denoise_on) {
      for (i = 1; i <= n; i++) {
        k = order[i]
        cap = 2.0
        if (is_plan_step_summary(tolower(summaries[k])) && plan_step_salience < cap) {
          cap = plan_step_salience
        }
        if (!keep_hermes && is_hermes_ambient(tolower(k), tolower(etype_map[k]))) {
          qualified = ((k in full_key) && (nq_distinct >= 2 || exempt_on))
          if (!qualified && ambient_feed_salience < cap) cap = ambient_feed_salience
        }
        if (cap <= 1.0) {
          eff_sal = (salience_map[k] + 0 < cap) ? (salience_map[k] + 0) : cap
          rrf_score[k] = raw_rrf[k] * eff_sal
        }
      }
    }

    # Sort by RRF score without allowing query breadth to make fusion quadratic.
    merge_sort_order(1, n, order, sort_scratch, rrf_score, stable_rank)

    # ─── Relative noise trim, on relevance ───
    # Drop what scores under noise_trim of the best RRF x salience score,
    # before any age weighting — trimNoise() in explorer/server/search.js. The
    # API trimmed after decay until 2026-10-16 and so cut old records for
    # their age; this path had no trim at all, so the engines also disagreed
    # about the pool. Sorted, so the survivors are a prefix.
    if (n > 0 && noise_trim + 0 > 0) {
      trim_floor = rrf_score[order[1]] * noise_trim
      while (n > 0 && rrf_score[order[n]] < trim_floor) n--
    }

    # ─── Lookup lift ───
    # Skipping decay keeps a named record on the page but not first: RRF is
    # flat, so a recent 0.8-salience milestone sharing part of the query
    # outranks a 0.4 web fetch holding all of it. Named candidates are
    # multiplied by lookup_lift after decay — liftNamed() in
    # explorer/server/search.js, where the measurement is. A score change, not
    # a sort tier, so --min-score below still stops at a sorted boundary.
    # On this path, measured 2026-10-17 on the corpus as of 2026-04-04 (17,851
    # events, 180 known items, 19 recency cases): known S@1 106 -> 173 and
    # S@10 165 -> 180, no case ranked lower, recency unchanged.
    if (lookup_lift + 0 < 1) lookup_lift = 3

    # ─── Activation: Ebbinghaus time-decay + promote-on-reuse ───
    # score *= exp(-lambda * hours_since_last_use) * reuse_boost
    #
    # "Last use" is the event timestamp OR the most recent recorded access,
    # whichever is newer — reading the transcript behind a result refreshes
    # its recency (ACT-R: retrieval re-strengthens the trace). On top of that,
    # reuse_boost = 1 + reuse_weight * Σ 1/sqrt(days_since_access), capped at
    # 2.0 so reuse breaks ties and lifts proven-useful events without ever
    # overpowering relevance. Events with no recorded access score exactly
    # as before (decay from event time, boost 1.0).
    resort_needed = 0
    for (i = 1; i <= n; i++) {
      k = order[i]
      factor = 1.0
      if (k in acc_sum) {
        boost = 1 + reuse_weight * acc_sum[k]
        if (boost > 2.0) boost = 2.0
        factor *= boost
        resort_needed = 1
      }
      if (decay_lambda + 0 > 0 && now_epoch + 0 > 0 && !(exempt_on && (k in full_key))) {
        event_epoch = ts_to_epoch(timestamp[k])
        if (event_epoch > 0) {
          if (acc_last[k] + 0 > event_epoch) event_epoch = acc_last[k] + 0
          hours = (now_epoch - event_epoch) / 3600
          if (hours < 0) hours = 0
          factor *= exp(-decay_lambda * hours)
          resort_needed = 1
        }
      }
      if (exempt_on && (k in full_key) && lookup_lift + 0 != 1) {
        factor *= lookup_lift
        resort_needed = 1
      }
      if (factor != 1.0) rrf_score[k] = rrf_score[k] * factor
    }

    # Re-sort after activation adjustment
    if (resort_needed) {
      for (i = 1; i <= n; i++) stable_rank[order[i]] = i
      merge_sort_order(1, n, order, sort_scratch, rrf_score, stable_rank)
    }

    # ─── Faceting: summarize top fusion_depth results ───
    facet_n = (n < fusion_depth) ? n : fusion_depth
    if (output_format == "text" && facet_n > 0) {
      # Count by project, source, type, time
      delete proj_count
      delete src_count
      delete type_count
      delete intent_count
      delete time_bucket
      delete day_bucket
      oldest = ""; newest = ""

      for (i = 1; i <= facet_n; i++) {
        k = order[i]
        p = project[k]
        if (p != "" && p != "?") proj_count[p]++

        # Source facet (normalize compound sources to components)
        ns = split(sources[k], src_parts, "+")
        for (si = 1; si <= ns; si++) {
          s = src_parts[si]
          if (s != "") src_count[s]++
        }

        # Event type facet
        et = etype_map[k]
        if (et != "" && et != "?") type_count[et]++

        # Prompt-intent facet — pull intent:<key> out of the extras bag.
        # Only transcript turns (post-backfill) carry one; other rows skip.
        if (match(extra[k], /intent:[a-z][a-z-]*/)) {
          iv = substr(extra[k], RSTART + 7, RLENGTH - 7)
          if (iv != "") intent_count[iv]++
        }

        # Time buckets: YYYY-MM (monthly) and YYYY-MM-DD (daily for recent)
        t = timestamp[k]
        if (t != "" && t != "?") {
          ym = substr(t, 1, 7)
          if (ym ~ /^[0-9]{4}-[0-9]{2}$/) {
            time_bucket[ym]++
            if (oldest == "" || t < oldest) oldest = t
            if (newest == "" || t > newest) newest = t
          }
          ymd = substr(t, 1, 10)
          if (ymd ~ /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/) {
            day_bucket[ymd]++
          }
        }
      }

      printf "--- Facets (%d results) ---\n", facet_n

      # Project distribution (sorted by count, descending)
      np = 0
      for (p in proj_count) { np++; pnames[np] = p; pcounts[np] = proj_count[p] }
      for (i = 2; i <= np; i++) {
        tk = pnames[i]; tv = pcounts[i]; j = i - 1
        while (j >= 1 && pcounts[j] < tv) {
          pnames[j+1] = pnames[j]; pcounts[j+1] = pcounts[j]; j--
        }
        pnames[j+1] = tk; pcounts[j+1] = tv
      }
      printf "  projects: "
      for (i = 1; i <= np && i <= 8; i++) {
        if (i > 1) printf ", "
        printf "%s(%d)", pnames[i], pcounts[i]
      }
      if (np > 8) printf ", +%d more", np - 8
      printf "\n"

      # Event type distribution (sorted by count, descending)
      nt = 0
      for (et in type_count) { nt++; tnames[nt] = et; tcounts[nt] = type_count[et] }
      for (i = 2; i <= nt; i++) {
        tk = tnames[i]; tv = tcounts[i]; j = i - 1
        while (j >= 1 && tcounts[j] < tv) {
          tnames[j+1] = tnames[j]; tcounts[j+1] = tcounts[j]; j--
        }
        tnames[j+1] = tk; tcounts[j+1] = tv
      }
      printf "  types:    "
      for (i = 1; i <= nt && i <= 8; i++) {
        if (i > 1) printf ", "
        printf "%s(%d)", tnames[i], tcounts[i]
      }
      if (nt > 8) printf ", +%d more", nt - 8
      printf "\n"

      # Prompt-intent distribution (transcript turns only; sorted descending)
      nin = 0
      for (iv in intent_count) { nin++; innames[nin] = iv; incounts[nin] = intent_count[iv] }
      for (i = 2; i <= nin; i++) {
        tk = innames[i]; tv = incounts[i]; j = i - 1
        while (j >= 1 && incounts[j] < tv) {
          innames[j+1] = innames[j]; incounts[j+1] = incounts[j]; j--
        }
        innames[j+1] = tk; incounts[j+1] = tv
      }
      if (nin > 0) {
        printf "  intents:  "
        for (i = 1; i <= nin && i <= 8; i++) {
          if (i > 1) printf ", "
          printf "%s(%d)", innames[i], incounts[i]
        }
        if (nin > 8) printf ", +%d more", nin - 8
        printf "\n"
      }

      # Source distribution
      printf "  sources:  "
      first = 1
      for (s in src_count) {
        if (!first) printf ", "
        printf "%s(%d)", s, src_count[s]
        first = 0
      }
      printf "\n"

      # Time span + monthly + daily distribution
      if (oldest != "" && newest != "") {
        printf "  span:     %s to %s\n", substr(oldest, 1, 10), substr(newest, 1, 10)

        # Monthly buckets (sorted descending, show up to 6)
        nbk = 0
        for (ym in time_bucket) { nbk++; bnames[nbk] = ym; bcounts[nbk] = time_bucket[ym] }
        for (i = 2; i <= nbk; i++) {
          tk = bnames[i]; tv = bcounts[i]; j = i - 1
          while (j >= 1 && bnames[j] < tk) {
            bnames[j+1] = bnames[j]; bcounts[j+1] = bcounts[j]; j--
          }
          bnames[j+1] = tk; bcounts[j+1] = tv
        }
        printf "  months:   "
        for (i = 1; i <= nbk && i <= 6; i++) {
          if (i > 1) printf ", "
          printf "%s(%d)", bnames[i], bcounts[i]
        }
        if (nbk > 6) printf ", +%d older", nbk - 6
        printf "\n"

        # Daily buckets (sorted descending, show last 7 active days)
        ndk = 0
        for (ymd in day_bucket) { ndk++; dnames[ndk] = ymd; dcounts[ndk] = day_bucket[ymd] }
        for (i = 2; i <= ndk; i++) {
          tk = dnames[i]; tv = dcounts[i]; j = i - 1
          while (j >= 1 && dnames[j] < tk) {
            dnames[j+1] = dnames[j]; dcounts[j+1] = dcounts[j]; j--
          }
          dnames[j+1] = tk; dcounts[j+1] = tv
        }
        if (ndk > 0) {
          printf "  days:     "
          for (i = 1; i <= ndk && i <= 7; i++) {
            if (i > 1) printf ", "
            printf "%s(%d)", dnames[i], dcounts[i]
          }
          if (ndk > 7) printf ", +%d older", ndk - 7
          printf "\n"
        }
      }

      printf "---\n\n"
    }

    # ─── Display top results ───
    shown = 0
    below_floor = 0
    for (i = 1; i <= n && shown < limit; i++) {
      k = order[i]
      # --min-score: order[] is sorted by score, so the first result under the
      # floor ends the list. Count what the limit would have admitted, so the
      # call log can say how many slots the floor emptied.
      if (min_score + 0 > 0 && rrf_score[k] + 0 < min_score + 0) {
        below_floor = n - i + 1
        if (below_floor > limit - shown) below_floor = limit - shown
        break
      }
      # Reuse marker: events with recorded accesses show a visible (used xN)
      # tag — the glass-box cue for why a result may rank above fresher ones.
      reuse_tag = (acc_n[k] + 0 > 0) ? sprintf(" (used x%d)", acc_n[k]) : ""
      # score is the fused value the ranking used (RRF x salience x activation),
      # the same quantity the warm path reports. --min-score and the prompt-cue
      # hook both read it, so the two paths must emit it on one scale.
      if (output_format == "jsonl") {
        printf "{\"call_id\":\"%s\",\"timestamp\":\"%s\",\"source\":\"%s\",\"event_id\":\"%s\",\"summary\":\"%s\",\"project\":\"%s\",\"event_type\":\"%s\",\"salience\":%.3f,\"score\":%.6f,\"rank\":%d,\"extras\":\"%s\"}\n", \
          json_escape(call_id), json_escape(timestamp[k]), json_escape(sources[k]), json_escape(k), \
          json_escape(summaries[k]), json_escape(project[k]), json_escape(etype_map[k]), \
          salience_map[k] + 0, rrf_score[k] + 0, shown + 1, json_escape(extra[k])
      } else {
        printf "[%s] [%s] %s%s\n", timestamp[k], sources[k], k, reuse_tag

        # Truncate summary to 200 chars
        s = summaries[k]
        if (length(s) > 200) s = substr(s, 1, 200) "..."
        printf "  %s\n", s
        printf "  project: %s\n", project[k]

        # A plan item is read through roadmaip, never by opening its plan
        # file: print that command and the line range, not transcript/deeplink.
        plan_line = (k ~ /^plan-/) ? plan_item_read_line(summaries[k], extra[k]) : ""
        if (plan_line != "") printf "  %s\n", plan_line

        # Parse extras (pipe-separated key:value pairs)
        split((plan_line != "" ? "" : extra[k]), pairs, "|")
        for (p in pairs) {
          if (pairs[p] == "") continue
          nkv = split(pairs[p], kv, ":")
          # Rejoin value in case it contained colons (URLs)
          val = ""
          for (v = 2; v <= nkv; v++) {
            if (v > 2) val = val ":"
            val = val kv[v]
          }
          if (val != "") printf "  %s: %s\n", kv[1], val
        }
        printf "\n"
      }
      shown++

      # Delta-serving: record this displayed key so subsequent calls in
      # the same session suppress it. Written to a file the shell wrapper
      # appends into the per-session served-list with last-200 cap.
      if (served_out != "") print k > served_out

      # Served log: durable record of what was shown, for hit-rate-report.js
      # to join against the access ledger later. Rank is fused-order position
      # i, not display-order shown — they match here since nothing between
      # fusion and display is skipped.
      if (served_log != "") {
        esc_q = serve_query
        gsub(/\\/, "\\\\", esc_q); gsub(/"/, "\\\"", esc_q)
        esc_src = sources[k]
        gsub(/\\/, "\\\\", esc_src); gsub(/"/, "\\\"", esc_src)
        esc_proj = (project[k] != "" ? project[k] : serve_project)
        gsub(/\\/, "\\\\", esc_proj); gsub(/"/, "\\\"", esc_proj)
        # Session and provider come from the calling environment, not from a
        # validated flag, so they are escaped like the query.
        esc_sid = context_session
        gsub(/\\/, "\\\\", esc_sid); gsub(/"/, "\\\"", esc_sid)
        esc_prov = context_provider
        gsub(/\\/, "\\\\", esc_prov); gsub(/"/, "\\\"", esc_prov)
        printf "{\"timestamp\":\"%s\",\"call_id\":\"%s\",\"purpose\":\"%s\",\"session_id\":\"%s\",\"provider\":\"%s\",\"attribution_status\":\"%s\",\"session_source\":\"%s\",\"query\":\"%s\",\"event_id\":\"%s\",\"rank\":%d,\"source\":\"%s\",\"project\":\"%s\",\"backend\":\"cli\"}\n", \
          serve_ts, call_id, purpose, esc_sid, esc_prov, session_attribution, session_source, esc_q, k, i, esc_src, esc_proj >> served_log
      }
    }

    # The best score before the floor, for the call log: a caller that
    # abstains never sees it, and it is the number a floor is retuned against.
    if (floor_out != "") {
      if (n > 0) printf "%.6f\t%d\n", rrf_score[order[1]] + 0, below_floor > floor_out
      else printf "-\t0\n" > floor_out
    }
    if (output_format == "text" && below_floor > 0) {
      printf "(min-score: %d result%s under %s dropped)\n", below_floor, (below_floor == 1 ? "" : "s"), min_score
    }

    # Surface a hint when delta-serving suppressed material so the user
    # knows to use --all if they want to re-see it.
    if (output_format == "text" && suppressed_count > 0) {
      printf "(delta serving: %d already-shown result%s suppressed; --all to see)\n", \
        suppressed_count, (suppressed_count == 1 ? "" : "s")
    }

    if (shown == 0) exit 1
  }
  '
}

# ─── --thread: traverse the parent_event_id work-arc ───
# Hooks emit parent_event_id linking events within the same session that are
# logged within 60s of each other (see hooks/common.sh). This walks both
# directions from the supplied event: ancestors (recurse via parent_event_id)
# and descendants (events whose parent_event_id == an ancestor in the chain).
# Output is the full arc sorted by timestamp — a coherent thread of work
# rather than disconnected snapshots. Targets LongMemEval multi-session
# reasoning (docs/INDEXING_BACKLOG.md item #1).
thread_traversal() {
  local start_id="$1"
  local changelog="$DEV/changelog.jsonl"
  if [ ! -f "$changelog" ]; then
    echo "thread: $changelog not found" >&2
    return 1
  fi

  echo "=== Thread for: $start_id ==="
  echo ""

  awk -v start="$start_id" '
    function extract_str(json, field,    pat, val) {
      pat = "\"" field "\"[[:space:]]*:[[:space:]]*\""
      if (match(json, pat)) {
        val = substr(json, RSTART + RLENGTH)
        sub(/".*/, "", val)
        return val
      }
      return ""
    }

    {
      eid = extract_str($0, "event_id")
      if (eid == "") next
      ts  = extract_str($0, "timestamp")
      pid = extract_str($0, "parent_event_id")
      sid = extract_str($0, "session_id"); if (sid == "") sid = extract_str($0, "session")
      proj = extract_str($0, "project")
      summ = extract_str($0, "summary"); if (summ == "") summ = extract_str($0, "description")
      etype = extract_str($0, "type"); if (etype == "") etype = extract_str($0, "milestone")

      ts_of[eid] = ts
      parent_of[eid] = pid
      session_of[eid] = sid
      project_of[eid] = proj
      summary_of[eid] = summ
      type_of[eid] = etype
      seen[eid] = 1
      if (pid != "") children[pid] = children[pid] " " eid
    }

    END {
      if (!(start in seen)) {
        printf "(no event with id %s in changelog)\n", start
        exit 1
      }

      # Walk ancestors
      cur = start
      while (cur != "" && (cur in seen) && !(cur in visited)) {
        visited[cur] = 1
        cur = parent_of[cur]
      }

      # BFS descendants
      qh = 1; qt = 1; queue[1] = start
      while (qh <= qt) {
        cur = queue[qh++]
        n = split(children[cur], kids, " ")
        for (i = 1; i <= n; i++) {
          kid = kids[i]
          if (kid != "" && !(kid in visited)) {
            visited[kid] = 1
            queue[++qt] = kid
          }
        }
      }

      # Collect into array, sort by timestamp ascending (oldest first)
      ni = 0
      for (k in visited) order[++ni] = k
      for (i = 2; i <= ni; i++) {
        kk = order[i]; tt = ts_of[kk]; j = i - 1
        while (j >= 1 && ts_of[order[j]] > tt) {
          order[j+1] = order[j]
          j--
        }
        order[j+1] = kk
      }

      for (i = 1; i <= ni; i++) {
        k = order[i]
        marker = (k == start) ? "★" : " "
        printf "%s [%s] [%s] %s\n", marker, ts_of[k], type_of[k], k
        s = summary_of[k]
        if (length(s) > 240) s = substr(s, 1, 240) "..."
        printf "    %s\n", s
        if (project_of[k] != "" && project_of[k] != "?") printf "    project: %s\n", project_of[k]
        if (parent_of[k] != "") printf "    parent: %s\n", parent_of[k]
        printf "\n"
      }

      printf "(arc length: %d events)\n", ni
    }
  ' "$changelog"
}

if [ -n "$THREAD_ID" ]; then
  thread_traversal "$THREAD_ID"
  exit $?
fi

# ─── Turbo backend selection ───
# Both Claude Code and Codex install the same runtime, so a provider-neutral
# user config is the one durable opt-in. Precedence is per-call flag, explicit
# environment override, shared config, then off. Control operations above and
# explicit transcript/intent searches stay on the portable path.
# Resolve this script's directory PHYSICALLY before handing paths to node.
# ~/.claude/skills/remember is a symlink into the checkout, and the remember
# skill derives its root as `../..` from there. The kernel resolves that `..`
# through the symlink, so `[ -f ]` and `ls` both find the turbo scripts — but
# node's ESM resolver collapses `..` lexically against import.meta.url first,
# turning ~/.claude/skills/remember/../../scripts/x.js into
# ~/.claude/scripts/x.js, which does not exist. Every `/remember` invoked
# through the symlinked skill therefore failed to load the Turbo controller and
# fell through to the portable path with the preference still switched on.
TURBO_SCRIPT_DIR="$(cd -P "$(dirname "$0")" 2>/dev/null && pwd -P)" || TURBO_SCRIPT_DIR=""
[ -n "$TURBO_SCRIPT_DIR" ] || TURBO_SCRIPT_DIR="$(dirname "$0")"
TURBO_CONTROL="$TURBO_SCRIPT_DIR/cartographer-turbo.js"
TURBO_CLIENT="$TURBO_SCRIPT_DIR/turbo-search-client.js"
TURBO_ENABLED=0
TURBO_AUTO_START=1
TURBO_URL="${CARTOGRAPHER_TURBO_URL:-http://127.0.0.1:2526}"
# Default matches TURBO_TIMEOUT_DEFAULT_MS in turbo-common.js; resolve overrides it.
TURBO_TIMEOUT_MS="${CARTOGRAPHER_TURBO_TIMEOUT_MS:-4000}"
# How much longer to wait for a service that has the request and is only slow.
# resolve sets it; it is 0 when the caller chose a budget for this call.
TURBO_SLOW_ANSWER_MS=0

TURBO_RESOLVE_ERROR=""
if command -v node >/dev/null 2>&1 && [ -f "$TURBO_CONTROL" ]; then
  TURBO_RESOLVED=$(node "$TURBO_CONTROL" resolve 2>"$TMPDIR/turbo-resolve.err" || true)
  # A controller that is present but unloadable is not "Turbo is off". Keep the
  # reason: this failure mode read as a deliberate portable call for the entire
  # life of the feature, on the one path most sessions actually use.
  if [ -z "$TURBO_RESOLVED" ] && [ -s "$TMPDIR/turbo-resolve.err" ]; then
    TURBO_RESOLVE_ERROR=$(
      LC_ALL=C tr '\r\n\t' '   ' < "$TMPDIR/turbo-resolve.err" \
        | sed -e 's/  */ /g' -e 's/^ //' -e 's/ $//' | cut -c1-300
    )
  fi
  if [ -n "$TURBO_RESOLVED" ]; then
    saved_ifs=$IFS
    IFS='	'
    set -- $TURBO_RESOLVED
    IFS=$saved_ifs
    TURBO_ENABLED="${1:-0}"
    TURBO_AUTO_START="${2:-1}"
    [ -n "${CARTOGRAPHER_TURBO_URL:-}" ] || TURBO_URL="${3:-$TURBO_URL}"
    [ -n "${CARTOGRAPHER_TURBO_TIMEOUT_MS:-}" ] || TURBO_TIMEOUT_MS="${4:-$TURBO_TIMEOUT_MS}"
    [ -n "${CARTOGRAPHER_TURBO_TIMEOUT_MS:-}" ] || TURBO_SLOW_ANSWER_MS="${6:-0}"
  fi
fi

if [ "${CARTOGRAPHER_TURBO+x}" = "x" ]; then
  case "$CARTOGRAPHER_TURBO" in
    1|true|yes|on) TURBO_ENABLED=1 ;;
    0|false|no|off|'') TURBO_ENABLED=0 ;;
    *) echo "cartographer-search: CARTOGRAPHER_TURBO must be 1 or 0" >&2; exit 2 ;;
  esac
fi
[ -n "$TURBO_FLAG" ] && TURBO_ENABLED="$TURBO_FLAG"

case "${CARTOGRAPHER_SEARCH_BACKEND:-}" in
  cli) TURBO_ENABLED=0 ;;
  explorer) TURBO_ENABLED=1 ;;
  '') ;;
  *) echo "cartographer-search: CARTOGRAPHER_SEARCH_BACKEND must be cli or explorer" >&2; exit 2 ;;
esac

if [ -n "$INTENT" ] || [ "$INCLUDE_TRANSCRIPTS" = "1" ]; then
  TURBO_ENABLED=0
fi

REQUESTED_BACKEND=cli
[ "$TURBO_ENABLED" = "1" ] && REQUESTED_BACKEND=explorer
TURBO_FALLBACK_REASON=""
TURBO_FALLBACK_DETAIL=""
if [ -n "$TURBO_RESOLVE_ERROR" ]; then
  TURBO_FALLBACK_REASON="turbo_control_unloadable"
  TURBO_FALLBACK_DETAIL="$TURBO_RESOLVE_ERROR"
fi

# ─── Run searches ───
if [ "$OUTPUT_FORMAT" = "text" ]; then
  echo "=== Searching for: \"$QUERY\" ==="
  [ -n "$PROJECT" ] && echo "=== Project filter: $PROJECT ==="
  echo ""
fi

# Collect keyword results from all JSONL sources + (optionally) transcripts
keyword_search() {
  # --intent is a transcript-turn facet that only exists on Qdrant points.
  # The JSONL event logs carry no intent, so honouring --intent means going
  # semantic-only — emit nothing here rather than leaking unfiltered rows.
  [ -n "$INTENT" ] && return 0
  # Each source has independent corpus statistics and within-source ranks, so
  # scan them concurrently. Results are concatenated in a deterministic order
  # after every worker completes.
  local keyword_dir="$TMPDIR/keyword-sources"
  local -a keyword_files keyword_pids
  local keyword_status=0
  local keyword_file
  mkdir -p "$keyword_dir"

  keyword_file="$keyword_dir/00-changelog.tsv"
  keyword_files+=("$keyword_file")
  grep_jsonl_to_tsv "$DEV/changelog.jsonl" "changelog" > "$keyword_file" &
  keyword_pids+=("$!")
  keyword_file="$keyword_dir/01-research.tsv"
  keyword_files+=("$keyword_file")
  grep_jsonl_to_tsv "$DEV/research-log.jsonl" "research" > "$keyword_file" &
  keyword_pids+=("$!")
  keyword_file="$keyword_dir/02-milestones.tsv"
  keyword_files+=("$keyword_file")
  grep_jsonl_to_tsv "$DEV/session-milestones.jsonl" "milestones" > "$keyword_file" &
  keyword_pids+=("$!")
  keyword_file="$keyword_dir/03-tool-use.tsv"
  keyword_files+=("$keyword_file")
  grep_jsonl_to_tsv "$DEV/tool-use-log.jsonl" "tool-use" > "$keyword_file" &
  keyword_pids+=("$!")
  # Prompt history is a first-class keyword source, fused by RRF alongside the
  # other logs rather than appended after them. grep_jsonl_to_tsv returns
  # immediately when the file is absent, so an install whose projector has
  # never run behaves exactly as it did before this source existed.
  keyword_file="$keyword_dir/04-prompts.tsv"
  keyword_files+=("$keyword_file")
  grep_jsonl_to_tsv "$DEV/prompt-history.jsonl" "prompts" > "$keyword_file" &
  keyword_pids+=("$!")

  if [ "$INCLUDE_TRANSCRIPTS" = "1" ]; then
    keyword_file="$keyword_dir/05-transcripts.tsv"
    keyword_files+=("$keyword_file")
    grep_transcripts_to_tsv > "$keyword_file" &
    keyword_pids+=("$!")
  fi

  for keyword_pid in "${keyword_pids[@]}"; do
    wait "$keyword_pid" || keyword_status=1
  done
  cat "${keyword_files[@]}"
  return "$keyword_status"
}

TURBO_HANDLED=0
if [ "$TURBO_ENABLED" = "1" ]; then
  if command -v node >/dev/null 2>&1 && [ -f "$TURBO_CLIENT" ]; then
    if [ "$TURBO_AUTO_START" = "1" ] && [ -f "$TURBO_CONTROL" ]; then
      node "$TURBO_CONTROL" ensure >/dev/null 2>"$TMPDIR/turbo-start.err" || true
    fi
    if node "$TURBO_CLIENT" \
      --query "$QUERY" \
      --project "$PROJECT" \
      --since "$SINCE" \
      --before "$BEFORE" \
      --limit "$LIMIT" \
      --format "$OUTPUT_FORMAT" \
      --purpose "$PURPOSE" \
      --call-id "$CALL_ID" \
      --min-score "$MIN_SCORE" \
      --request-started-ms "$REQUEST_STARTED_MS" \
      --session-id "$CONTEXT_SESSION_ID" \
      --provider "$CONTEXT_PROVIDER" \
      --session-source "$SESSION_SOURCE" \
      --corpus-root "$DEV" \
      --url "$TURBO_URL" \
      --timeout "$TURBO_TIMEOUT_MS" \
      --slow-answer "$TURBO_SLOW_ANSWER_MS" \
      --served-in "$SERVED_FILE" \
      --served-out "$SERVED_OUT" \
      --served-log "$SERVED_LOG" \
      --call-log "$SEARCH_CALL_LOG" \
      --count-out "$TMPDIR/turbo-count" 2>"$TMPDIR/turbo-client.err"; then
      TURBO_HANDLED=1
      TURBO_COUNT=$(cat "$TMPDIR/turbo-count" 2>/dev/null || echo 0)
      [ "$TURBO_COUNT" -gt 0 ] && FOUND=1
      [ -s "$TMPDIR/turbo-client.err" ] && cat "$TMPDIR/turbo-client.err" >&2
    else
      TURBO_FALLBACK_REASON="turbo_unavailable"
      # The reason class alone is not diagnosable. A contract rejection, a dead
      # service, and a timeout all land here, and they need opposite responses:
      # the first recurs on every identical call until someone edits code, the
      # others clear on their own. The feed asked for 200 results against a
      # ceiling of 100 for a week, failing daily into an ~11 s portable search,
      # and the telemetry said only "turbo_unavailable" the whole time. Keep the
      # class stable for grouping and carry the message beside it.
      TURBO_FALLBACK_DETAIL=$(
        LC_ALL=C tr -d '\000' < "$TMPDIR/turbo-client.err" 2>/dev/null \
          | tr '\r\n\t' '   ' | sed -e 's/  */ /g' -e 's/^ //' -e 's/ $//' | cut -c1-300
      )
      cat "$TMPDIR/turbo-client.err" >&2 2>/dev/null || true
      echo "(turbo unavailable; portable CLI fallback)" >&2
      if [ -s "$TMPDIR/turbo-start.err" ]; then
        sed -n '1p' "$TMPDIR/turbo-start.err" >&2
        [ -n "$TURBO_FALLBACK_DETAIL" ] || TURBO_FALLBACK_DETAIL=$(
          sed -n '1p' "$TMPDIR/turbo-start.err" | tr '\r\n\t' '   ' | cut -c1-300
        )
      fi
    fi
  else
    TURBO_FALLBACK_REASON="turbo_runtime_unavailable"
    echo "(turbo runtime unavailable; portable CLI fallback)" >&2
  fi
fi

if [ "$TURBO_HANDLED" = "0" ]; then
  [ "$OUTPUT_FORMAT" != "text" ] || echo "(call_id: $CALL_ID; carry to --get/--touch)"
  PORTABLE_STARTED_MS=$(clock_ms)
  # Phase 1 & 2: Run keyword and semantic searches in parallel
  keyword_search > "$TMPDIR/keyword_results.tsv" &
  PID_KW=$!

  semantic_search_to_tsv > "$TMPDIR/semantic_results.tsv" 2>/dev/null &
  PID_SEM=$!

  wait $PID_KW
  wait $PID_SEM

  # Phase 3: fuse everything through RRF
  SEMANTIC_COUNT=$(wc -l < "$TMPDIR/semantic_results.tsv" | tr -d ' ')
  if [ "$OUTPUT_FORMAT" = "text" ] && [ "$SEMANTIC_COUNT" -gt 0 ]; then
    echo "(hybrid: keyword + semantic)"
    echo ""
  fi

  cat "$TMPDIR/keyword_results.tsv" "$TMPDIR/semantic_results.tsv" | rank_fuse_and_display
  [ $? -eq 0 ] && FOUND=1
  # The fusion awk wrote this call's served rows beside its other output; one
  # append puts them in the shared log, where awk's own buffered writes
  # could leave them split by another session's rows.
  if [ -n "$SERVED_LOG" ] && [ -s "$TMPDIR/served-rows.jsonl" ]; then
    cartographer_append "$SERVED_LOG" "$(< "$TMPDIR/served-rows.jsonl")" 2>/dev/null \
      || echo "cartographer-search: warning: cannot write served log at $SERVED_LOG" >&2
  fi

  PORTABLE_ENDED_MS=$(clock_ms)
  PORTABLE_RESULT_COUNT=$(wc -l < "$SERVED_OUT" 2>/dev/null | tr -d ' ')
  PORTABLE_RESULT_COUNT=${PORTABLE_RESULT_COUNT:-0}
  append_portable_call_log \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    "$REQUESTED_BACKEND" \
    "$((PORTABLE_ENDED_MS - REQUEST_STARTED_MS))" \
    "$((PORTABLE_ENDED_MS - PORTABLE_STARTED_MS))" \
    "$PORTABLE_RESULT_COUNT" \
    "$TURBO_FALLBACK_REASON" \
    "$TURBO_FALLBACK_DETAIL"
fi

# ─── Delta-serving: append this calls served keys to the per-session list ───
# Capped at the most recent 200 unique entries so old served IDs eventually
# fall off and re-surface in fresh queries.
if [ -n "$SERVED_FILE" ] && [ -f "$SERVED_OUT" ]; then
  cat "$SERVED_OUT" >> "$SERVED_FILE"
  # Atomically rewrite with last-200 unique entries
  if [ -s "$SERVED_FILE" ]; then
    tail -200 "$SERVED_FILE" | awk '!seen[$0]++' > "$SERVED_FILE.tmp" 2>/dev/null \
      && mv "$SERVED_FILE.tmp" "$SERVED_FILE"
  fi
fi

# ─── Cold start guidance ───
if [ "$FOUND" -eq 0 ] && [ "$OUTPUT_FORMAT" = "text" ]; then
  echo "No results found."
  echo ""

  local_logs=0
  [ -f "$DEV/changelog.jsonl" ] && local_logs=1
  [ -f "$DEV/research-log.jsonl" ] && local_logs=1
  [ -f "$DEV/session-milestones.jsonl" ] && local_logs=1
  [ -f "$DEV/prompt-history.jsonl" ] && local_logs=1

  if [ "$local_logs" -eq 0 ]; then
    echo "No event logs found in $DEV/"
    echo "Logs are created automatically by the session-cartographer hooks."
    echo "They'll start accumulating after your first WebFetch, WebSearch,"
    echo "compaction, or session end."
    echo ""
    echo "To search raw session transcripts now:"
    echo "  grep -r -i \"$QUERY\" $CLAUDE_TRANSCRIPTS/ $CODEX_TRANSCRIPTS/ $CODEX_ARCHIVED/ --include='*.jsonl' -l"
  else
    # ─── Phantom detection (LongMemEval abstention) ───
    # Empty result + entity-shaped tokens in the query is a different failure
    # mode than "no results, query was vague". Distinguish them: scan for
    # event_ids and file paths in the query; check the index for each; log
    # the unknowns as knowledge_gap events for future capture.
    UNKNOWN=""

    # Event ID candidates: evt-XXXXXXXXXXXX or git-XXXXXXX
    for eid in $(echo "$QUERY" | grep -oE '(evt-|git-)[a-z0-9]+' 2>/dev/null); do
      if ! LC_ALL=C grep -q "$eid" \
          "$DEV/changelog.jsonl" "$DEV/research-log.jsonl" \
          "$DEV/session-milestones.jsonl" "$DEV/tool-use-log.jsonl" \
          "$DEV/prompt-history.jsonl" \
          2>/dev/null; then
        UNKNOWN="${UNKNOWN:+$UNKNOWN,}$eid"
      fi
    done

    # File path candidates: tokens with a dot extension
    for path in $(echo "$QUERY" | grep -oE '[/A-Za-z0-9_.-]+\.[a-zA-Z0-9]{1,8}' 2>/dev/null); do
      # Skip pure version numbers and common non-paths
      case "$path" in
        [0-9]*.[0-9]*|*.md|*.) continue ;;
      esac
      if ! LC_ALL=C grep -q -- "$path" \
          "$DEV/changelog.jsonl" "$DEV/research-log.jsonl" \
          "$DEV/session-milestones.jsonl" "$DEV/tool-use-log.jsonl" \
          "$DEV/prompt-history.jsonl" \
          2>/dev/null; then
        UNKNOWN="${UNKNOWN:+$UNKNOWN,}$path"
      fi
    done

    if [ -n "$UNKNOWN" ]; then
      LOGGER="$(dirname "$0")/../hooks/log-knowledge-gap.sh"
      [ -x "$LOGGER" ] || LOGGER="$(dirname "$0")/../plugins/session-cartographer/hooks/log-knowledge-gap.sh"
      if [ -x "$LOGGER" ]; then
        "$LOGGER" --query "$QUERY" --entities "$UNKNOWN" --project "$PROJECT" 2>/dev/null
      fi
      gap_count=$(echo "$UNKNOWN" | tr ',' '\n' | wc -l | tr -d ' ')
      printf "(no results — flagged %d unknown entit%s for next-session capture: %s)\n" \
        "$gap_count" "$([ "$gap_count" -eq 1 ] && echo y || echo ies)" "$UNKNOWN"
      echo ""
    fi
    echo "Try broader keywords, --project filter, or --transcript to search raw session text."
  fi
fi

if [ "$OUTPUT_FORMAT" = "text" ]; then
  echo ""
  echo "=== Done ==="
fi

# ─── Context-window fill report (concise) ───
# Restore real stdout so the tee child can flush, then read the captured
# byte count and print one-line token estimate. /remember recall and orientation both
# pipe this into Claude's context; users want to see what it costs.
exec 1>&3
exec 3>&-
wait "$TEE_PID"
if [ "$OUTPUT_FORMAT" = "text" ] && [ -s "$OUTPUT_CAPTURE" ]; then
  chars=$(wc -c < "$OUTPUT_CAPTURE" | tr -d ' ')
  # Rough English heuristic: 1 token ≈ 4 chars. Good to ±20% for prose;
  # less accurate for dense JSON/code (more like 3 chars/token), but the
  # purpose is order-of-magnitude awareness, not budget enforcement.
  tokens=$((chars / 4))
  if [ "$tokens" -ge 1000 ]; then
    tokens_h=$(awk -v t="$tokens" 'BEGIN { printf "%.1fK", t/1000 }')
  else
    tokens_h="${tokens}"
  fi
  pct200k=$(awk -v t="$tokens" 'BEGIN { printf "%.1f", t*100/200000 }')
  printf "(~%s tokens · ~%s%%/200K)\n" "$tokens_h" "$pct200k"
fi
