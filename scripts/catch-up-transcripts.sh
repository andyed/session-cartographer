#!/usr/bin/env bash
# Incrementally catch transcript stores up to Qdrant without blocking a session.

set -u

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
. "$(dirname "$0")/cartographer-common.sh" 2>/dev/null \
  || cartographer_append() { printf '%s\n' "$2" >> "$1"; }
DEV="${CARTOGRAPHER_DEV_DIR:-$HOME/Documents/dev}"
STATE_DIR="$DEV/.carto"
LOCK_DIR="$STATE_DIR/transcript-catch-up.lock"
LAST_RUN="$STATE_DIR/transcript-catch-up.last"
LOG_FILE="$STATE_DIR/transcript-catch-up.jsonl"
INTERVAL="${CARTOGRAPHER_CATCHUP_INTERVAL_SECONDS:-900}"
LIMIT_DAYS="${CARTOGRAPHER_CATCHUP_LIMIT_DAYS:-7}"
LOCK_MAX_AGE="${CARTOGRAPHER_CATCHUP_LOCK_MAX_AGE_SECONDS:-21600}"
PROVIDER="codex"
FORCE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --provider) PROVIDER="$2"; shift 2 ;;
    --force) FORCE=1; shift ;;
    *) shift ;;
  esac
done

case "$PROVIDER" in
  all|claude|codex|antigravity|cursor) ;;
  *) echo "Error: --provider must be all, claude, codex, antigravity, or cursor" >&2; exit 2 ;;
esac

mkdir -p "$STATE_DIR"
now=$(date +%s)
if [ "$FORCE" -eq 0 ] && [ -f "$LAST_RUN" ]; then
  last=$(cat "$LAST_RUN" 2>/dev/null || echo 0)
  case "$last" in ''|*[!0-9]*) last=0 ;; esac
  [ $((now - last)) -lt "$INTERVAL" ] && exit 0
fi

# A run killed before its EXIT trap leaves the lock behind, and every later run
# would stop here without a word. On Windows that is routine: the hook's
# children die with the agent session's job object. BIGFU's catch-up sat behind
# one such lock from 2026-10-17 to 10-27. Reclaim a lock older than any real run.
if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  lock_mtime=$(date -r "$LOCK_DIR" +%s 2>/dev/null || echo "$now")
  [ $((now - lock_mtime)) -gt "$LOCK_MAX_AGE" ] || exit 0
  rmdir "$LOCK_DIR" 2>/dev/null
  mkdir "$LOCK_DIR" 2>/dev/null || exit 0
fi
trap 'rmdir "$LOCK_DIR" 2>/dev/null || true' EXIT

start_ts=$(date -u +%Y-%m-%dT%H:%M:%SZ)
output=$(TURN_BODY_MAX="${TURN_BODY_MAX:-1200}" PE_GATE_REJECT="${PE_GATE_REJECT:-2.0}" \
  bash "$SCRIPT_DIR/retro-index.sh" --provider "$PROVIDER" --limit-days "$LIMIT_DAYS" 2>&1)
status=$?
end_ts=$(date -u +%Y-%m-%dT%H:%M:%SZ)
summary=$(printf '%s\n' "$output" | tail -1)

# Hermes is a database, not a transcript store, so it has its own adapter.
# It runs only when the user has written a policy file: the adapter refuses to
# ingest without one, and a missing file here means "not a Hermes user", which
# is not a failure. Its status is logged separately so a Hermes fault cannot
# masquerade as a transcript fault, or the reverse.
HERMES_CONFIG=$(node "$SCRIPT_DIR/hermes-source.js" --print-config-path 2>/dev/null)
if [ -n "$HERMES_CONFIG" ] && [ -f "$HERMES_CONFIG" ]; then
  h_start=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  h_output=$(TURN_BODY_MAX="${TURN_BODY_MAX:-1200}" node "$SCRIPT_DIR/hermes-source.js" --write 2>&1)
  h_status=$?
  h_end=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  h_summary=$(printf '%s\n' "$h_output" | tail -1)
  h_row=$(jq -n -c --arg start "$h_start" --arg end "$h_end" \
    --arg summary "$h_summary" --argjson status "$h_status" \
    '{started_at:$start,finished_at:$end,provider:"hermes",status:$status,summary:$summary}' 2>/dev/null)
  if [ -n "$h_row" ]; then cartographer_append "$LOG_FILE" "$h_row" 2>/dev/null || true; fi
fi

run_row=$(jq -n -c --arg start "$start_ts" --arg end "$end_ts" --arg provider "$PROVIDER" \
  --arg summary "$summary" --argjson status "$status" \
  '{started_at:$start,finished_at:$end,provider:$provider,status:$status,summary:$summary}' 2>/dev/null)
if [ -n "$run_row" ]; then cartographer_append "$LOG_FILE" "$run_row" 2>/dev/null || true; fi

if [ "$status" -eq 0 ]; then
  printf '%s\n' "$now" > "$LAST_RUN"
fi
exit "$status"
