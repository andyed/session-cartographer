#!/usr/bin/env bash
# index-event.sh — Index a single event into Qdrant in real-time.
# Called by hooks after writing to JSONL. Service failures are retryable (75),
# malformed inputs are data errors (65), and callers can opt into a one-line JSON
# receipt with CARTOGRAPHER_INDEX_RECEIPT=1.
#
# Usage: echo '{"event_id":"...","summary":"..."}' | index-event.sh
# Or:    index-event.sh --event-id EVT --text "summary text" --project NAME --timestamp TS
#
# Environment:
#   CARTOGRAPHER_EMBED_URL   — default: http://localhost:8890/v1/embeddings
#   CARTOGRAPHER_EMBED_MODEL — default: mxbai-embed-large
#   CARTOGRAPHER_QDRANT_URL  — default: http://localhost:6333
#   CARTOGRAPHER_QDRANT_API_KEY — optional; sent as the api-key header. Without
#                              it, the key file start-services.sh writes is used
#                              for a loopback URL (scripts/qdrant-auth.sh)
#   CARTOGRAPHER_COLLECTION  — default: session-cartographer

EMBED_URL="${CARTOGRAPHER_EMBED_URL:-http://localhost:8890/v1/embeddings}"
EMBED_MODEL="${CARTOGRAPHER_EMBED_MODEL:-mxbai-embed-large}"
QDRANT_URL="${CARTOGRAPHER_QDRANT_URL:-http://localhost:6333}"
COLLECTION="${CARTOGRAPHER_COLLECTION:-session-cartographer}"
DEV="${CARTOGRAPHER_DEV_DIR:-$HOME/Documents/dev}"
STATE_DIR="$DEV/.carto"
ERROR_LOG="${CARTOGRAPHER_INDEX_ERROR_LOG:-$STATE_DIR/index-errors.jsonl}"
REJECT_LOG="${CARTOGRAPHER_INDEX_REJECT_LOG:-$STATE_DIR/index-rejects.jsonl}"
EMBED_TEXT_MAX="${CARTOGRAPHER_EMBED_TEXT_MAX:-1200}"
RECEIPT_ENABLED="${CARTOGRAPHER_INDEX_RECEIPT:-0}"
PE_GATE_REJECT="${PE_GATE_REJECT:-0.85}"

# A deadline on every request. Without one, a service that accepted the
# connection and never answered held this indexer, and the copy every hook
# detaches, open with no error and no row in index-errors.jsonl. One second to
# connect is generous for a loopback service, which refuses at once when down.
# Measured 2026-10-16 at load average 68: probes answered in ~65 ms and an
# embedding took 0.2-0.8 s, so 2 s and 5 s leave several times the loaded tail.
# A payload index build took ~1.1 s at 157k points and grows with the
# collection, so it gets 30 s. CARTOGRAPHER_HTTP_MAX_TIME raises the call budget
# for a slower or remote embedder.
CURL_PROBE=(--connect-timeout 1 --max-time 2)
CURL_CALL=(--connect-timeout 1 --max-time "${CARTOGRAPHER_HTTP_MAX_TIME:-5}")
CURL_BUILD=(--connect-timeout 1 --max-time 30)
. "$(dirname "$0")/cartographer-common.sh" 2>/dev/null \
  || cartographer_append() { printf '%s\n' "$2" >> "$1"; }

# Every Qdrant request below goes through qdrant_curl, which adds the api-key
# header when a key applies. Sourced only when present: the plugin runs from a
# cached copy that can lag the repo, and a missing helper should cost the key,
# not every event (a keyless request still works against a keyless Qdrant).
QDRANT_AUTH_LIB="$(dirname "${BASH_SOURCE[0]}")/qdrant-auth.sh"
if [ -f "$QDRANT_AUTH_LIB" ]; then
  # shellcheck source=./qdrant-auth.sh
  . "$QDRANT_AUTH_LIB"
  cartographer_qdrant_auth "$QDRANT_URL"
else
  qdrant_curl() { curl "$@"; }
fi

EVENT_ID=""
TEXT=""
PROJECT=""
CWD=""
TIMESTAMP=""
SOURCE=""
SESSION=""
SALIENCE="0.5"
PARENT_EVENT_ID=""
PROMPT_INTENT=""
PROVIDER=""
TRANSCRIPT_PATH=""
CANONICAL=""
NOISE_CLASS=""
DERIVED_FROM=""
SUMMARY_HASH=""
COMPACTION_TRIGGER=""
POINT_ID=""
TOP_SCORE=""

emit_receipt() {
  [ "$RECEIPT_ENABLED" = "1" ] || return 0
  local outcome="$1"
  local stage="$2"
  local verified="${3:-false}"
  if command -v jq >/dev/null 2>&1; then
    jq -n -c \
      --arg eid "$EVENT_ID" \
      --arg outcome "$outcome" \
      --arg stage "$stage" \
      --arg point_id "$POINT_ID" \
      --arg source "$SOURCE" \
      --arg score "$TOP_SCORE" \
      --arg threshold "$PE_GATE_REJECT" \
      --argjson verified "$verified" \
      '{event_id: (if $eid == "" then null else $eid end), outcome: $outcome, stage: $stage}
       + (if $point_id != "" then {point_id: $point_id} else {} end)
       + (if $source != "" then {source: $source} else {} end)
       + (if $score != "" then {
            score: (try ($score | tonumber) catch $score),
            threshold: (try ($threshold | tonumber) catch $threshold)
          } else {} end)
       + (if $verified then {verified: true} else {} end)'
  else
    # jq_missing is the only reachable no-jq path. Keep the fallback static so
    # untrusted input never gets interpolated into JSON without escaping.
    printf '%s\n' '{"event_id":null,"outcome":"precondition_failed","stage":"jq_missing"}'
  fi
}

record_failure() {
  local stage="$1"
  local outcome="${2:-service_failed}" row
  mkdir -p "$STATE_DIR" 2>/dev/null || true
  if command -v jq >/dev/null 2>&1; then
    row=$(jq -n -c --arg ts "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg eid "$EVENT_ID" \
      --arg stage "$stage" --arg outcome "$outcome" \
      '{timestamp:$ts,event_id:(if $eid == "" then null else $eid end),stage:$stage,outcome:$outcome}' 2>/dev/null)
    if [ -n "$row" ]; then cartographer_append "$ERROR_LOG" "$row" 2>/dev/null || true; fi
  else
    cartographer_append "$ERROR_LOG" "$(printf '{"timestamp":"%s","event_id":null,"stage":"jq_missing","outcome":"precondition_failed"}' \
      "$(date -u +%Y-%m-%dT%H:%M:%SZ)")" 2>/dev/null || true
  fi
}

fail_index() {
  local stage="$1"
  local outcome="${2:-service_failed}"
  local code="${3:-75}"
  record_failure "$stage" "$outcome"
  emit_receipt "$outcome" "$stage"
  return "$code"
}

codex_sandbox_network_disabled() {
  case "${CODEX_SANDBOX_NETWORK_DISABLED:-}" in
    1|true|TRUE|yes|YES) return 0 ;;
    *) return 1 ;;
  esac
}

fail_unreachable_service() {
  local service="$1"
  if codex_sandbox_network_disabled; then
    fail_index "${service}_sandbox_denied" "configuration_missing"
  else
    fail_index "${service}_unavailable"
  fi
}

# The semantic leg filters on `project` and `timestamp`. Without payload
# indexes Qdrant scans payloads for those filters: 200-420 ms per filtered
# search on 157k points against 4-16 ms indexed (scripts/qdrant-collection.js
# carries the measurement). embed-events.js creates them with the collection;
# this is the upgrade path for a collection that predates them, run from the
# health check every event already pays for. Re-creating an existing index is
# a Qdrant no-op, but the GET in hand says which are missing, so the common
# case writes nothing. A refused build is recorded and retried after a
# cooldown; it never fails the event, because an unindexed collection is slow
# while an unindexed event is lost.
PAYLOAD_INDEX_COOLDOWN_STAMP="$STATE_DIR/.payload-index-attempt"
ensure_payload_indexes() {
  local info="$1" spec field schema body
  if [ -f "$PAYLOAD_INDEX_COOLDOWN_STAMP" ] \
     && [ -n "$(find "$PAYLOAD_INDEX_COOLDOWN_STAMP" -mmin -60 2>/dev/null)" ]; then
    return 0
  fi
  for spec in project:keyword timestamp:datetime; do
    field="${spec%%:*}"
    schema="${spec##*:}"
    [ "$(printf '%s' "$info" | jq -r --arg f "$field" '.result.payload_schema[$f].data_type // empty' 2>/dev/null)" = "$schema" ] && continue
    body=$(jq -n -c --arg f "$field" --arg s "$schema" '{field_name: $f, field_schema: $s}')
    if ! qdrant_curl -sf "${CURL_BUILD[@]}" -X PUT "$QDRANT_URL/collections/$COLLECTION/index" \
        -H "Content-Type: application/json" \
        -d "$body" >/dev/null 2>&1; then
      mkdir -p "$STATE_DIR" 2>/dev/null || true
      touch "$PAYLOAD_INDEX_COOLDOWN_STAMP" 2>/dev/null || true
      record_failure "payload_index_${field}" "index_build_failed"
    fi
  done
}

record_rejection() {
  mkdir -p "$STATE_DIR" 2>/dev/null || true
  local row
  row=$(jq -n -c \
    --arg ts "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    --arg eid "$EVENT_ID" \
    --arg source "$SOURCE" \
    --arg score "$TOP_SCORE" \
    --arg threshold "$PE_GATE_REJECT" \
    '{timestamp:$ts,event_id:$eid,outcome:"gate_rejected",source:$source,
      score:(try ($score|tonumber) catch $score),threshold:(try ($threshold|tonumber) catch $threshold)}' 2>/dev/null)
  if [ -n "$row" ]; then cartographer_append "$REJECT_LOG" "$row" 2>/dev/null || true; fi
}

# Optional turn metadata never participates in the embedding text.
TURN_META='{}'
# Parse args or read from stdin
if [ "$1" = "--event-id" ]; then
  # Arg mode
  while [ $# -gt 0 ]; do
    case "$1" in
      --event-id)  EVENT_ID="$2"; shift 2 ;;
      --text)      TEXT="$2"; shift 2 ;;
      --project)   PROJECT="$2"; shift 2 ;;
      --timestamp) TIMESTAMP="$2"; shift 2 ;;
      --source)    SOURCE="$2"; shift 2 ;;
      *) shift ;;
    esac
  done
else
  # Stdin mode — read JSON, extract fields
  INPUT=$(cat)
  command -v jq >/dev/null 2>&1 || { fail_index "jq_missing" "precondition_failed" 69; exit $?; }
  printf '%s' "$INPUT" | jq -e . >/dev/null 2>&1 \
    || { fail_index "invalid_json" "precondition_failed" 65; exit $?; }
  EVENT_ID=$(printf '%s' "$INPUT" | jq -r '.event_id // empty')
  TEXT=$(printf '%s' "$INPUT" | jq -r \
    '.summary // .description // .prompt // .url // .query // .event_id // .milestone // empty')
  PROJECT=$(printf '%s' "$INPUT" | jq -r '.project // empty')
  [ -n "$PROJECT" ] && TEXT="$TEXT | project: $PROJECT"
  CWD=$(printf '%s' "$INPUT" | jq -r '.cwd // empty')
  TIMESTAMP=$(printf '%s' "$INPUT" | jq -r '.timestamp // empty')
  # Milestone records carry `.milestone`, never `.type`. Without this fallback
  # every /wrapup indexed as source "" at the 0.5 default salience. Routine
  # lifecycle events get their own source so they cannot flood "milestones"
  # (13,434 of them against 564 wrapups as of 2026-08-29).
  SOURCE=$(printf '%s' "$INPUT" | jq -r '
    .type // (
      if   .milestone == "session_wrapup" then "milestones"
      elif .milestone                     then "session_lifecycle"
      else empty end)')
  SESSION=$(printf '%s' "$INPUT" | jq -r '(.session // .session_id // empty)')
  SALIENCE=$(printf '%s' "$INPUT" | jq -r '
    .salience // (
      if   .milestone == "session_wrapup"            then 0.9
      elif .milestone == "compaction_manual"         then 0.6
      elif (.milestone // "") | startswith("agent_") then 0.5
      elif .milestone                                then 0.25
      else 0.5 end)')
  PARENT_EVENT_ID=$(printf '%s' "$INPUT" | jq -r '.parent_event_id // empty')
  PROMPT_INTENT=$(printf '%s' "$INPUT" | jq -r '.prompt_intent // empty')
  PROVIDER=$(printf '%s' "$INPUT" | jq -r '.provider // empty')
  if [ "$PROVIDER" = cursor ] && [ "$SOURCE" = transcript ]; then
    TURN_META=$(printf '%s' "$INPUT" | jq -c '
      ({model, requested_model} | with_entries(select(.value | type == "string" and length > 0 and length < 128)))
      + (if (.timestamp_source | IN("file_mtime", "bubble", "envelope", "composer")) then {timestamp_source} else {} end)
      + (if ([.input_tokens, .output_tokens] | all(type == "number" and isfinite and . >= 0 and . == floor) and any(. > 0))
         then {input_tokens, output_tokens} else {} end)') || TURN_META='{}'
  elif [ "$PROVIDER" = antigravity ] && [ "$SOURCE" = transcript ]; then
    TURN_META=$(printf '%s' "$INPUT" | jq -c '
      if (.excerpt | type == "boolean") and (.chunk_index | type == "number" and isfinite and . >= 0 and . == floor)
      then {excerpt, chunk_index} else {} end') || TURN_META='{}'
  fi
  TRANSCRIPT_PATH=$(printf '%s' "$INPUT" | jq -r '.transcript_path // empty')
  DEEPLINK=$(printf '%s' "$INPUT" | jq -r '.deeplink // empty')
  CANONICAL=$(printf '%s' "$INPUT" | jq -r 'if has("canonical") then (.canonical | tostring) else "" end')
  NOISE_CLASS=$(printf '%s' "$INPUT" | jq -r '.noise_class // empty')
  DERIVED_FROM=$(printf '%s' "$INPUT" | jq -c '.derived_from // empty')
  SUMMARY_HASH=$(printf '%s' "$INPUT" | jq -r '.summary_hash // empty')
  COMPACTION_TRIGGER=$(printf '%s' "$INPUT" | jq -r '.compaction_trigger // empty')
fi

command -v jq >/dev/null 2>&1 || { fail_index "jq_missing" "precondition_failed" 69; exit $?; }
[ -n "$EVENT_ID" ] || { fail_index "missing_event_id" "precondition_failed" 65; exit $?; }
[ -n "$TEXT" ] || { fail_index "missing_text" "precondition_failed" 65; exit $?; }

# Flatten control chars: payload summaries must be single-line (the search
# TSV emitter and CLI display are line-based), and embedding quality doesn't
# care about line breaks.
TEXT=$(printf '%s' "$TEXT" | tr '\n\t\r' '   ' | tr -s ' ')
EMBED_TEXT=$(printf '%.*s' "$EMBED_TEXT_MAX" "$TEXT")

# Quick health check. Hooks still degrade gracefully, but batch callers now
# receive a non-zero status and can avoid checkpointing data that never landed.
COLLECTION_INFO=$(qdrant_curl -sf "${CURL_PROBE[@]}" "$QDRANT_URL/collections/$COLLECTION" 2>/dev/null)
QDRANT_RC=$?
if [ "$QDRANT_RC" -ne 0 ]; then
  # A keyed Qdrant refusing this request is a configuration fault, not an
  # outage. Without this, a missing or wrong key lands in index-errors.jsonl
  # as `qdrant_unavailable` while Qdrant is up. curl -f exits 22 only when a
  # server answered with an HTTP error, so only then is a status probe worth
  # its second request; a refused connection (7) or a probe past its deadline
  # (28) stays one request, which the detached callers' tests count on.
  if [ "$QDRANT_RC" -eq 22 ]; then
    case "$(qdrant_curl -s "${CURL_PROBE[@]}" -o /dev/null -w '%{http_code}' "$QDRANT_URL/collections/$COLLECTION" 2>/dev/null)" in
      401|403) fail_index "qdrant_unauthorized" "configuration_missing"; exit $? ;;
    esac
  fi
  fail_unreachable_service "qdrant"; exit $?
fi
ensure_payload_indexes "$COLLECTION_INFO"
curl -sf "${CURL_PROBE[@]}" "${EMBED_URL%/v1/embeddings}/health" >/dev/null 2>&1 || { fail_unreachable_service "embedder"; exit $?; }

# Get embedding — body built with jq, not string interpolation: a summary
# containing quotes or backslashes would otherwise produce invalid JSON and
# the event would silently never get indexed.
#
# Request bodies go to curl on stdin, never as an argument. Windows' native
# curl re-encodes non-ASCII argument bytes, so `-d "$BODY"` turned every ’ or é
# into ill-formed UTF-8 and the embedder answered 400; and a Windows command
# line stops at ~32K characters, which a 1024-float vector plus a 50K summary
# overruns. Both measured on BIGFU 2026-10-27, where they failed 297 of 418
# Codex turns.
# Code-dense text can exceed the embedder's token budget well under the
# character cap: mxbai-embed-large takes 512 tokens, and a turn of pytest dots
# and paths measured 516 tokens in 600 characters and 705 in 1,200 (2026-11-15).
# One retry at half length still failed for three turns, every catch-up run
# from Oct 25 to Oct 31, and their sessions never checkpointed. So the text
# halves until the embedder accepts it, down to EMBED_TEXT_FLOOR, where even a
# token per character fits. An HTTP error (curl -f's 22) or a deadline (28,
# a long input on a loaded machine) earns a shorter try; a refused or reset
# connection is the service itself, and fails at once.
# The complete normalized summary still goes into the Qdrant payload.
EMBED_TEXT_FLOOR=256
EMBED_LEN="$EMBED_TEXT_MAX"
while :; do
  EMBED_BODY=$(jq -n -c --arg m "$EMBED_MODEL" --arg i "$EMBED_TEXT" '{model: $m, input: $i}') || { fail_index "embed_request_invalid"; exit $?; }
  EMBED_RESPONSE=$(printf '%s' "$EMBED_BODY" | curl -sf "${CURL_CALL[@]}" "$EMBED_URL" \
    -H "Content-Type: application/json" \
    --data-binary @- 2>/dev/null)
  EMBED_RC=$?
  [ "$EMBED_RC" -eq 0 ] && break
  if { [ "$EMBED_RC" -ne 22 ] && [ "$EMBED_RC" -ne 28 ]; } || [ "$EMBED_LEN" -le "$EMBED_TEXT_FLOOR" ] || [ "${#EMBED_TEXT}" -le "$EMBED_TEXT_FLOOR" ]; then
    fail_index "embedding_failed"; exit $?
  fi
  EMBED_LEN=$((EMBED_LEN / 2))
  [ "$EMBED_LEN" -lt "$EMBED_TEXT_FLOOR" ] && EMBED_LEN="$EMBED_TEXT_FLOOR"
  EMBED_TEXT=$(printf '%.*s' "$EMBED_LEN" "$TEXT")
done

VECTOR=$(echo "$EMBED_RESPONSE" | jq -c '.data[0].embedding // empty' 2>/dev/null)
[ -z "$VECTOR" ] && { fail_index "embedding_missing_vector"; exit $?; }

# Stable point ID from event_id: first 13 hex chars of SHA-256 = 52 bits.
# Must stay byte-identical to embed-events.js hashToInt(). 52 bits keeps the
# value an exact JS Number (< 2^53) while making collisions vanish: the old
# 32-bit cksum expected ~1 collision at 96k points, and a collision silently
# overwrites an unrelated event on upsert.
cartographer_point_id() {
  local _hex
  if command -v shasum >/dev/null 2>&1; then
    _hex=$(printf '%s' "$1" | shasum -a 256 | cut -c1-13)
  else
    _hex=$(printf '%s' "$1" | sha256sum | cut -c1-13)
  fi
  printf '%s' "$((16#$_hex))"
}

# Hash event_id to numeric point ID (same as embed-events.js)
POINT_ID=$(cartographer_point_id "$EVENT_ID")

# Prediction error gate: skip noisy near-duplicates, but never discard an
# authored /wrapup synthesis. Event ids already make repeat indexing idempotent,
# and two semantically similar sessions may carry different decisions.
if [ "$SOURCE" != "milestones" ]; then
  SEARCH_RESULT=$(qdrant_curl -sf "${CURL_CALL[@]}" "$QDRANT_URL/collections/$COLLECTION/points/search" \
    -H "Content-Type: application/json" \
    -X POST \
    -d "{\"vector\":$VECTOR,\"limit\":1,\"with_payload\":false}" 2>/dev/null) \
    || { fail_index "gate_search_failed"; exit $?; }

  TOP_SCORE=$(echo "$SEARCH_RESULT" | jq -r '.result[0].score // 0' 2>/dev/null)
  # Compare using awk since bash can't do float comparison
  GATE=$(echo "$TOP_SCORE $PE_GATE_REJECT" | awk '{print ($1 > $2) ? "reject" : "accept"}')
  if [ "$GATE" = "reject" ]; then
    record_rejection
    emit_receipt "gate_rejected" "novelty_gate"
    exit 0
  fi
fi

# Upsert to Qdrant safely building the JSON with jq to avoid quote injection.
# Salience and parent_event_id are read by cartographer-search.sh's semantic
# TSV emitter (and by --thread traversal) to weight ranking and walk arcs.
# prompt_intent (set on transcript turns by reconstruct-history.js) is optional
# and omitted when absent — awk-backfilled turns simply carry no intent tag.
# The vector and the summary, the two large values, reach jq on stdin rather
# than as arguments (see the embedding request above).
PAYLOAD=$( { printf '%s\n' "$VECTOR"; printf '%s' "$TEXT" | jq -Rs .; } | jq -n -c \
  --arg id "$POINT_ID" \
  --arg eid "$EVENT_ID" \
  --arg src "$SOURCE" \
  --arg ts "$TIMESTAMP" \
  --arg proj "$PROJECT" \
  --arg cwd "$CWD" \
  --arg sess "$SESSION" \
  --arg provider "${PROVIDER:-}" \
  --argjson turn_meta "$TURN_META" \
  --arg transcript_path "${TRANSCRIPT_PATH:-}" \
  --arg deeplink "${DEEPLINK:-}" \
  --arg canonical "${CANONICAL:-}" \
  --arg noise_class "${NOISE_CLASS:-}" \
  --argjson derived_from "${DERIVED_FROM:-null}" \
  --arg summary_hash "${SUMMARY_HASH:-}" \
  --arg compaction_trigger "${COMPACTION_TRIGGER:-}" \
  --argjson salience "${SALIENCE:-0.5}" \
  --arg parent_id "${PARENT_EVENT_ID:-}" \
  --arg intent "${PROMPT_INTENT:-}" \
  'input as $vec | input as $summ | {points: [{id: ($id | tonumber), vector: $vec, payload: ({event_id: $eid, source: $src, timestamp: $ts, project: $proj, cwd: $cwd, summary: $summ, session: $sess, salience: $salience} + $turn_meta + (if $provider != "" then {provider: $provider} else {} end) + (if $transcript_path != "" then {transcript_path: $transcript_path} else {} end) + (if $deeplink != "" then {deeplink: $deeplink} else {} end) + (if $canonical != "" then {canonical: ($canonical == "true")} else {} end) + (if $noise_class != "" then {noise_class: $noise_class} else {} end) + (if $derived_from != null then {derived_from: $derived_from} else {} end) + (if $summary_hash != "" then {summary_hash: $summary_hash} else {} end) + (if $compaction_trigger != "" then {compaction_trigger: $compaction_trigger} else {} end) + (if $parent_id != "" then {parent_event_id: $parent_id} else {} end) + (if $intent != "" then {prompt_intent: $intent} else {} end))}]}') \
  && [ -n "$PAYLOAD" ] || { fail_index "upsert_request_invalid"; exit $?; }

printf '%s' "$PAYLOAD" | qdrant_curl -sf "${CURL_CALL[@]}" "$QDRANT_URL/collections/$COLLECTION/points?wait=true" \
  -H "Content-Type: application/json" \
  -X PUT \
  --data-binary @- \
  >/dev/null 2>&1 || { fail_index "qdrant_upsert_failed"; exit $?; }

# A successful waited upsert is enough for detached hooks. Human-facing callers
# opt into a receipt; only they pay for an independent read-back before the
# indexer says the exact event landed.
if [ "$RECEIPT_ENABLED" = "1" ]; then
  VERIFY_RESPONSE=$(qdrant_curl -sf "${CURL_CALL[@]}" "$QDRANT_URL/collections/$COLLECTION/points/$POINT_ID" 2>/dev/null) \
    || { fail_index "qdrant_verify_failed"; exit $?; }
  VERIFIED_EVENT_ID=$(printf '%s' "$VERIFY_RESPONSE" | jq -r '.result.payload.event_id // empty' 2>/dev/null)
  [ "$VERIFIED_EVENT_ID" = "$EVENT_ID" ] \
    || { fail_index "qdrant_verify_mismatch"; exit $?; }
  emit_receipt "indexed" "qdrant_readback" true
fi
exit 0
