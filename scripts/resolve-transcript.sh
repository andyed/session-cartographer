#!/usr/bin/env bash
# resolve-transcript.sh — turn a recorded transcript_path (or a bare session id)
# into a path that exists on disk.
#
# Why this exists: Codex does not delete finished sessions, it MOVES them from
# ~/.codex/sessions/<yyyy>/<mm>/<dd>/ to ~/.codex/archived_sessions/. Every
# transcript_path stamped by the hooks at event time therefore goes stale the
# moment a session is archived, while the data is still sitting on disk. A
# consumer that stats the recorded path and gives up reports "transcript
# missing" for a transcript that is fully recoverable — a silent recall failure,
# which is worse than an error.
#
# Codex also COMPRESSES a rollout in place about a week after its session:
# rollout-<ts>-<uuid>.jsonl becomes rollout-<ts>-<uuid>.jsonl.zst, mtime kept.
# Measured 2026-11-13: 3,646 of 3,916 rollouts on disk were .zst, and 139 of the
# 1,132 Codex sessions with events in the last 30 days had a transcript that
# existed only in that spelling (docs/COMPRESSED_ROLLOUTS.md). Every step below
# therefore tries the plain name and then its .zst sibling; the plain file wins
# when both exist.
#
# A caller that gets a path ending in .jsonl.zst must decompress it:
# scripts/transcript-file.js in Node, `zstd -dc <path>` in a shell.
#
# Usage:  resolve-transcript.sh <recorded-path-or-session-id>
# Prints the resolved path on stdout; exits 1 and prints nothing if not found.

set -u
NEEDLE="${1:-}"
[ -n "$NEEDLE" ] || { echo "usage: resolve-transcript.sh <path|session-id>" >&2; exit 2; }

CLAUDE_TRANSCRIPTS="${CARTOGRAPHER_CLAUDE_TRANSCRIPTS_DIR:-${CARTOGRAPHER_TRANSCRIPTS_DIR:-$HOME/.claude/projects}}"
CODEX_TRANSCRIPTS="${CARTOGRAPHER_CODEX_TRANSCRIPTS_DIR:-$HOME/.codex/sessions}"
CODEX_ARCHIVED="${CARTOGRAPHER_CODEX_ARCHIVED_DIR:-$HOME/.codex/archived_sessions}"
# An explicit root list excludes both defaults, matching cursor-source.js.
if [ -n "${CARTOGRAPHER_CURSOR_TRANSCRIPTS_DIR:-}${CARTOGRAPHER_GROK_TRANSCRIPTS_DIR:-}" ]; then
  CURSOR_TRANSCRIPTS="${CARTOGRAPHER_CURSOR_TRANSCRIPTS_DIR:-}"
  GROK_TRANSCRIPTS="${CARTOGRAPHER_GROK_TRANSCRIPTS_DIR:-}"
else
  CURSOR_TRANSCRIPTS="$HOME/.cursor/projects"
  GROK_TRANSCRIPTS="$HOME/.grok/agent-host-daemon/projects"
fi
ANTIGRAVITY_DIRS=()
if [ -n "${CARTOGRAPHER_ANTIGRAVITY_TRANSCRIPTS_DIR:-}" ]; then
  case "${OSTYPE:-}" in msys*|cygwin*) _ag_sep=';' ;; *) _ag_sep=':' ;; esac
  IFS="$_ag_sep" read -r -a _ag_parts <<< "$CARTOGRAPHER_ANTIGRAVITY_TRANSCRIPTS_DIR"
  for _ag_dir in "${_ag_parts[@]}"; do
    [ -n "$_ag_dir" ] && [ -d "$_ag_dir" ] && ANTIGRAVITY_DIRS+=("$_ag_dir")
  done
  [ -n "${CARTOGRAPHER_ANTIGRAVITY_IDE_TRANSCRIPTS_DIR:-}" ] && [ -d "$CARTOGRAPHER_ANTIGRAVITY_IDE_TRANSCRIPTS_DIR" ] && ANTIGRAVITY_DIRS+=("$CARTOGRAPHER_ANTIGRAVITY_IDE_TRANSCRIPTS_DIR")
  [ -n "${CARTOGRAPHER_ANTIGRAVITY_CLI_TRANSCRIPTS_DIR:-}" ] && [ -d "$CARTOGRAPHER_ANTIGRAVITY_CLI_TRANSCRIPTS_DIR" ] && ANTIGRAVITY_DIRS+=("$CARTOGRAPHER_ANTIGRAVITY_CLI_TRANSCRIPTS_DIR")
else
  for _ag_dir in \
    "$HOME/.gemini/antigravity/brain" \
    "${CARTOGRAPHER_ANTIGRAVITY_IDE_TRANSCRIPTS_DIR:-$HOME/.gemini/antigravity-ide/brain}" \
    "${CARTOGRAPHER_ANTIGRAVITY_CLI_TRANSCRIPTS_DIR:-$HOME/.gemini/antigravity-cli/brain}"; do
    [ -d "$_ag_dir" ] && ANTIGRAVITY_DIRS+=("$_ag_dir")
  done
fi

resolve_antigravity_id() {
  local cid="$1" dir candidate
  case "$cid" in
    ""|"."|".."|*/*|*\\*) return 1 ;;
  esac
  [ "${#ANTIGRAVITY_DIRS[@]}" -gt 0 ] || return 1
  for dir in "${ANTIGRAVITY_DIRS[@]}"; do
    candidate="$dir/$cid/.system_generated/logs/transcript.jsonl"
    [ -f "$candidate" ] && { printf '%s\n' "$candidate"; return 0; }
  done
  return 1
}

# FTS hits point at grouped chunks, not the JSONL transcript for a later
# incarnation of the same conversation. Resolve only against the FTS store.
case "$NEEDLE" in
  antigravity-sqlite:*) exec node "$(dirname "$0")/antigravity-source.js" --resolve "$NEEDLE" ;;
esac

# 1. Recorded path still valid — the common case, costs one stat.
if [ -f "$NEEDLE" ]; then printf '%s\n' "$NEEDLE"; exit 0; fi

# The recorded name without a compression suffix, so a needle in either
# spelling finds the file in the other.
PLAIN="${NEEDLE%.zst}"
BASE=$(basename "$PLAIN")

# 1a. Stale Antigravity path (<root>/<conversation-id>/.system_generated/logs/transcript*.jsonl).
case "$PLAIN" in
  */.system_generated/logs/transcript.jsonl|*/.system_generated/logs/transcript_full.jsonl)
    AG_ID=$(basename "${PLAIN%/.system_generated/logs/*}")
    if resolve_antigravity_id "$AG_ID"; then exit 0; fi
    ;;
esac

case "$BASE" in
  *.jsonl)
    # 1b. Compressed (or decompressed) where it was recorded.
    for candidate in "$PLAIN" "$PLAIN.zst"; do
      [ -f "$candidate" ] && { printf '%s\n' "$candidate"; exit 0; }
    done
    # 2. Same basename under the archive (Codex archive is flat, so this is
    #    cheap and exact — no directory walk).
    for candidate in "$CODEX_ARCHIVED/$BASE" "$CODEX_ARCHIVED/$BASE.zst"; do
      [ -f "$candidate" ] && { printf '%s\n' "$candidate"; exit 0; }
    done
    ;;
esac

# 3. Fall back to a session-id hunt across every store. Accepts either a bare id
#    or a path we could not match by basename.
ID="$BASE"
ID="${ID%.jsonl}"
ID="${ID##*-rollout-}"
case "$NEEDLE" in
  cursor-sqlite:*) ID="${NEEDLE#cursor-sqlite:}" ;;
esac
# Codex rollout names are rollout-<timestamp>-<uuid>; keep the trailing uuid.
case "$ID" in
  rollout-*) ID="${ID##*-}" ;;
esac

# 3a. Direct O(1) Antigravity conversation-id lookup before walking Codex/Claude.
if resolve_antigravity_id "$ID"; then exit 0; fi

# One find over both stores and both spellings, archive first as before. The
# awk prints the first plain match from either store, or the first compressed
# one when no store holds a plain file.
CODEX_DIRS=()
for dir in "$CODEX_ARCHIVED" "$CODEX_TRANSCRIPTS"; do
  [ -d "$dir" ] && CODEX_DIRS+=("$dir")
done
if [ "${#CODEX_DIRS[@]}" -gt 0 ]; then
  HIT=$(find "${CODEX_DIRS[@]}" \( -name "*${ID}*.jsonl" -o -name "*${ID}*.jsonl.zst" \) -type f 2>/dev/null \
    | LC_ALL=C awk '!/\.zst$/ { plain = $0; exit } zst == "" { zst = $0 } END { print (plain != "" ? plain : zst) }')
  [ -n "$HIT" ] && { printf '%s\n' "$HIT"; exit 0; }
fi

if [ -d "$CLAUDE_TRANSCRIPTS" ]; then
  HIT=$(find "$CLAUDE_TRANSCRIPTS" -name "${ID}.jsonl" -type f 2>/dev/null | head -1)
  [ -n "$HIT" ] && { printf '%s\n' "$HIT"; exit 0; }
fi

# Cursor: ~/.cursor/projects/<slug>/agent-transcripts/<id>/<id>.jsonl
# Grok Build: ~/.grok/agent-host-daemon/projects/<slug>/agent-transcripts/<id>/<id>.jsonl
# A recorded path that moved with the project slug is recovered by composer id.
# When both stores hold the same id, the newer file wins.
# A composer with bubbles and no JSONL resolves to cursor-sqlite:<id>.
case "$ID" in
  ""|"."|".."|*/*|*\\*) ;;
  *)
    HIT=""
    HIT_MTIME=0
    for _cursor_root in "$CURSOR_TRANSCRIPTS" "$GROK_TRANSCRIPTS"; do
      [ -n "$_cursor_root" ] && [ -d "$_cursor_root" ] || continue
      _found=$(find "$_cursor_root" -mindepth 4 -maxdepth 4 -path "*/agent-transcripts/${ID}/${ID}.jsonl" -type f 2>/dev/null | head -1)
      [ -n "$_found" ] || continue
      _mtime=$(stat -f %m "$_found" 2>/dev/null || stat -c %Y "$_found" 2>/dev/null || echo 0)
      if [ -z "$HIT" ] || [ "$_mtime" -ge "$HIT_MTIME" ]; then
        HIT="$_found"
        HIT_MTIME="$_mtime"
      fi
    done
    [ -n "$HIT" ] && { printf '%s\n' "$HIT"; exit 0; }
    CURSOR_SOURCE="$(dirname "$0")/cursor-source.js"
    if [ -f "$CURSOR_SOURCE" ]; then
      META=$(node "$CURSOR_SOURCE" --meta "$ID" 2>/dev/null || true)
      BUBBLES=$(printf '%s' "$META" | sed -n 's/.*"bubbleCount":\([0-9][0-9]*\).*/\1/p')
      SUB=$(printf '%s' "$META" | sed -n 's/.*"isSubagent":\([^,}]*\).*/\1/p')
      if [ -n "$BUBBLES" ] && [ "$BUBBLES" -gt 0 ] && [ "$SUB" != "true" ]; then
        printf 'cursor-sqlite:%s\n' "$ID"
        exit 0
      fi
    fi
    ;;
esac

exit 1
