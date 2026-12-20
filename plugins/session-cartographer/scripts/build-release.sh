#!/usr/bin/env bash
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
VERSION=${1:-$(node -p 'require(process.argv[1]).version' "$ROOT/package.json")}
VERSION=${VERSION#v}

case "$VERSION" in
  ''|*[!0-9A-Za-z.+-]*)
    echo "Invalid release version: $VERSION" >&2
    exit 2
    ;;
esac

node "$ROOT/scripts/check-release-version.js" "$VERSION" >&2

OUT="$ROOT/dist/release"
WORK=$(mktemp -d "${TMPDIR:-/tmp}/session-cartographer-release.XXXXXX")
trap 'rm -rf "$WORK"' EXIT

BASENAME="session-cartographer-$VERSION"
BUNDLE="$WORK/$BASENAME"
PLUGIN="$BUNDLE/plugins/session-cartographer"
mkdir -p "$PLUGIN" "$OUT"

# The archive is a local marketplace. Both Claude Code and Codex can register
# its root, then install the same self-contained plugin snapshot.
mkdir -p "$BUNDLE/.claude-plugin"
cp "$ROOT/.claude-plugin/marketplace.json" "$BUNDLE/.claude-plugin/marketplace.json"

mkdir -p "$PLUGIN/.claude-plugin" "$PLUGIN/.codex-plugin" "$PLUGIN/.antigravity-plugin" "$PLUGIN/.cursor-plugin" "$PLUGIN/skills"
cp "$ROOT/plugins/session-cartographer/.claude-plugin/plugin.json" "$PLUGIN/.claude-plugin/plugin.json"
cp "$ROOT/plugins/session-cartographer/.codex-plugin/plugin.json" "$PLUGIN/.codex-plugin/plugin.json"
cp "$ROOT/plugins/session-cartographer/.antigravity-plugin/plugin.json" "$PLUGIN/.antigravity-plugin/plugin.json"
cp "$ROOT/plugins/session-cartographer/.cursor-plugin/plugin.json" "$PLUGIN/.cursor-plugin/plugin.json"
# Claude Code reads the plugin-root .mcp.json; Codex reads the mcpServers entry
# in its own manifest, which overrides this file there (docs/MCP.md);
# Antigravity reads mcp_config.json at the plugin root.
# Cursor reads plugin-root mcp.json and expands ${CURSOR_PLUGIN_ROOT}.
cp "$ROOT/plugins/session-cartographer/.mcp.json" "$PLUGIN/.mcp.json"
cp "$ROOT/plugins/session-cartographer/mcp_config.json" "$PLUGIN/mcp_config.json"
cp "$ROOT/plugins/session-cartographer/mcp.json" "$PLUGIN/mcp.json"
cp "$ROOT/plugins/session-cartographer/hooks.json" "$PLUGIN/hooks.json"
cp -R "$ROOT/plugins/session-cartographer/hooks" "$PLUGIN/hooks"
for skill_file in "$ROOT"/plugins/session-cartographer/skills/*/SKILL.md; do
  skill=$(basename "$(dirname "$skill_file")")
  mkdir -p "$PLUGIN/skills/$skill"
  cp "$skill_file" "$PLUGIN/skills/$skill/SKILL.md"
done
bash "$ROOT/scripts/copy-plugin-runtime.sh" "$PLUGIN"
cp "$ROOT/docs/RELEASE_INSTALL.md" "$BUNDLE/README.md"
cp "$ROOT/docs/MIGRATION_CODEX_MEMORY.md" "$BUNDLE/MIGRATION_CODEX_MEMORY.md"

find "$BUNDLE" \( -name '.DS_Store' -o -name 'CLAUDE.md' \) -delete

ARCHIVE="$OUT/$BASENAME.tar.gz"
CHECKSUM="$ARCHIVE.sha256"
tar -C "$WORK" -czf "$ARCHIVE" "$BASENAME"
node -e 'const fs = require("node:fs"), crypto = require("node:crypto"), path = require("node:path");
  process.stdout.write(crypto.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex") + "  " + path.basename(process.argv[1]) + "\n");' "$ARCHIVE" > "$CHECKSUM"

printf '%s\n' "$ARCHIVE" "$CHECKSUM"
