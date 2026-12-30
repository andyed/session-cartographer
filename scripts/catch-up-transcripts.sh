#!/usr/bin/env bash
# Incrementally catch transcript stores up to Qdrant without blocking a session.
#
# --provider NAME sweeps that store, at most once per interval unless --force.
# --transcript PATH indexes that one session. It has no cooldown and leaves the
# sweep's cooldown alone, since it says nothing about the other sessions.

set -u

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
. "$(dirname "$0")/cartographer-common.sh" 2>/dev/null \
  || cartographer_append() { printf '%s\n' "$2" >> "$1"; }
DEV="${CARTOGRAPHER_DEV_DIR:-$HOME/Documents/dev}"
STATE_DIR="$DEV/.carto"
LOCK_DIR="$STATE_DIR/transcript-catch-up.lock"
LOG_FILE="$STATE_DIR/transcript-catch-up.jsonl"
INTERVAL="${CARTOGRAPHER_CATCHUP_INTERVAL_SECONDS:-900}"
LIMIT_DAYS="${CARTOGRAPHER_CATCHUP_LIMIT_DAYS:-7}"
LOCK_MAX_AGE="${CARTOGRAPHER_CATCHUP_LOCK_MAX_AGE_SECONDS:-21600}"
PROVIDER="codex"
FORCE=0
AUTO=0
TRANSCRIPT=""

while [ $# -gt 0 ]; do
  case "$1" in
    --provider) PROVIDER="$2"; shift 2 ;;
    --force) FORCE=1; shift ;;
    --auto) AUTO=1; shift ;;
    --transcript) TRANSCRIPT="$2"; shift 2 ;;
    *) shift ;;
  esac
done

case "$PROVIDER" in
  all|claude|codex|antigravity|cursor) ;;
  *) echo "Error: --provider must be all, claude, codex, antigravity, or cursor" >&2; exit 2 ;;
esac

if [ -n "$TRANSCRIPT" ] && [ "$PROVIDER" = all ]; then
  echo "Error: --transcript requires a single --provider" >&2; exit 2
fi

mkdir -p "$STATE_DIR" || exit 1
# Publish the request before checking the shared lock. At most one worker
# touches the checkpoint or runs Hermes. Coalesce repeated starts by provider.
PREFIX="$STATE_DIR/transcript-catch-up"
if [ -n "$TRANSCRIPT" ]; then
  # Renamed into place, so the worker never reads half a request.
  request="$PREFIX.$PROVIDER.$(printf '%s' "$TRANSCRIPT" | cksum | awk '{print $1}').session"
  printf '%s\n' "$TRANSCRIPT" > "$request.$$" && mv -f "$request.$$" "$request" || exit 1
else
  request="$PREFIX.$PROVIDER.pending"
  [ "$FORCE" = 1 ] && request="$PREFIX.$PROVIDER.force"
  : > "$request" || exit 1
fi

# A host may have written transcripts without loading its own startup hook.
# Explicit --provider jobs stay scoped. Automatic jobs use only configured
# roots when present and honor the same opt-out as the launcher.
if [ "$AUTO" = 1 ] && [ "$PROVIDER" != all ] && [ "${CARTOGRAPHER_AUTO_CATCHUP:-1}" = 1 ]; then
  if [ -n "${CARTOGRAPHER_CURSOR_TRANSCRIPTS_DIR:-}${CARTOGRAPHER_GROK_TRANSCRIPTS_DIR:-}" ]; then
    cursor="${CARTOGRAPHER_CURSOR_TRANSCRIPTS_DIR:-}"
    grok="${CARTOGRAPHER_GROK_TRANSCRIPTS_DIR:-}"
  else
    cursor="$HOME/.cursor/projects"
    grok="$HOME/.grok/agent-host-daemon/projects"
  fi
  if [ -d "$cursor" ] || [ -d "$grok" ]; then : > "$PREFIX.cursor.pending"; fi
  if [ -n "${CARTOGRAPHER_ANTIGRAVITY_TRANSCRIPTS_DIR:-}" ] ||
     [ -d "$HOME/.gemini/antigravity/brain" ] ||
     [ -d "${CARTOGRAPHER_ANTIGRAVITY_IDE_TRANSCRIPTS_DIR:-$HOME/.gemini/antigravity-ide/brain}" ] ||
     [ -d "${CARTOGRAPHER_ANTIGRAVITY_CLI_TRANSCRIPTS_DIR:-$HOME/.gemini/antigravity-cli/brain}" ]; then
    : > "$PREFIX.antigravity.pending"
  fi
fi

acquire_lock() {
  now=$(date +%s)
  # A run killed before its EXIT trap leaves the lock behind, and every later run
  # would stop here without a word. On Windows that is routine: the hook's
  # children die with the agent session's job object. BIGFU's catch-up sat behind
  # one such lock from 2026-10-17 to 10-27. Reclaim a lock older than any real run.
  if ! mkdir "$LOCK_DIR" 2>/dev/null; then
    lock_mtime=$(stat -c %Y "$LOCK_DIR" 2>/dev/null) || lock_mtime=$(stat -f %m "$LOCK_DIR" 2>/dev/null) || lock_mtime=$now
    [ $((now - lock_mtime)) -gt "$LOCK_MAX_AGE" ] || return 1
    rmdir "$LOCK_DIR" 2>/dev/null
    mkdir "$LOCK_DIR" 2>/dev/null || return 1
  fi
  trap 'rmdir "$LOCK_DIR" 2>/dev/null || true' EXIT

  return 0
}

# run_index PROVIDER TRANSCRIPT ARGS...: one retro-index run and its log row.
# TRANSCRIPT is empty for a sweep.
run_index() {
  local PROVIDER="$1" transcript="$2" start_ts end_ts output summary run_row
  shift 2
  start_ts=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  output=$(TURN_BODY_MAX="${TURN_BODY_MAX:-1200}" PE_GATE_REJECT="${PE_GATE_REJECT:-2.0}" \
    bash "$SCRIPT_DIR/retro-index.sh" --provider "$PROVIDER" "$@" 2>&1)
  status=$?
  end_ts=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  summary=$(printf '%s\n' "$output" | tail -1)

  run_row=$(jq -n -c --arg start "$start_ts" --arg end "$end_ts" --arg provider "$PROVIDER" \
    --arg transcript "$transcript" --arg summary "$summary" --argjson status "$status" \
    '{started_at:$start,finished_at:$end,provider:$provider}
     + (if $transcript != "" then {transcript:$transcript} else {} end)
     + {status:$status,summary:$summary}' 2>/dev/null)
  if [ -n "$run_row" ]; then cartographer_append "$LOG_FILE" "$run_row" 2>/dev/null || true; fi
  [ "$status" -eq 0 ] || failed=1
  return "$status"
}

# Sessions asked for by path. A run that fails or dies leaves the session
# without a checkpoint, so the next sweep picks it up.
catch_up_sessions() {
  local request provider transcript
  for request in "$PREFIX".*.session; do
    [ -f "$request" ] || continue
    provider="${request#"$PREFIX".}"
    provider="${provider%%.*}"
    transcript=$(cat "$request")
    rm -f "$request"
    run_index "$provider" "$transcript" --transcript "$transcript"
  done
}

requests_waiting() {
  local provider request
  for provider in all claude codex antigravity cursor; do
    if [ -f "$PREFIX.$provider.pending" ] || [ -f "$PREFIX.$provider.force" ]; then return 0; fi
  done
  for request in "$PREFIX".*.session; do
    [ -f "$request" ] && return 0
  done
  return 1
}

catch_up() {
  local PROVIDER="$1" LAST_RUN="$PREFIX.$1.last" force=0
  if [ -f "$PREFIX.$1.force" ]; then
    force=1
    rm -f "$PREFIX.$1.force"
  fi
  rm -f "$PREFIX.$1.pending"
  now=$(date +%s)
  if [ "$force" = 0 ] && [ -f "$LAST_RUN" ]; then
    last=$(cat "$LAST_RUN" 2>/dev/null || echo 0)
    case "$last" in ''|*[!0-9]*) last=0 ;; esac
    [ $((now - last)) -lt "$INTERVAL" ] && return 0
  fi
  did_run=1
  if run_index "$PROVIDER" "" --limit-days "$LIMIT_DAYS"; then
    printf '%s\n' "$now" > "$LAST_RUN"
  fi
}

failed=0
did_run=0
acquire_lock || exit 0
while :; do
  for provider in all claude codex antigravity cursor; do
    # Between sweeps too: one session should not wait for every provider.
    catch_up_sessions
    if [ -f "$PREFIX.$provider.pending" ] || [ -f "$PREFIX.$provider.force" ]; then
      catch_up "$provider"
    fi
  done
  if [ "$did_run" = 1 ]; then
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

    did_run=0
  fi
  # A request arriving during the last pass must either be observed here
  # after release, or acquire the lock in its own worker.
  trap - EXIT
  rmdir "$LOCK_DIR" || exit 1
  requests_waiting && acquire_lock || break
done
exit "$failed"
