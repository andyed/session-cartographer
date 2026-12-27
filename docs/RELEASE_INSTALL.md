---
summary: "Unified marketplace installation prerequisites and provider setup."
read_when: ["Installing a release archive or troubleshooting provider hook installation"]
---
# Session Cartographer unified release bundle

Plugin hooks require Node.js 22 or newer on PATH, Bash (Git for Windows on
Windows), and jq. After updating, restart the agent and review the changed
hook commands; every registration invokes `node` and `run-hook.cjs`.

This archive is a self-contained local marketplace and plugin bundle for Claude
Code, Codex, Antigravity, and Cursor. It is the same artifact for those agents;
install only the sections you use, or install multiple to give them one shared
history.
Keep the extracted directory in a stable location; Claude Code and Codex copy
the plugin into their own managed cache when it is installed.

## Codex

From the extracted directory:

```bash
codex plugin marketplace add "$PWD"
codex plugin add session-cartographer@session-cartographer
```

Codex skips new or changed command hooks until you approve their exact
definitions. Review is currently CLI-only: launch `codex`, type `/hooks`, select
**Session Cartographer**, and approve its hooks. If you use only the macOS
desktop app, launch its bundled CLI with
`/Applications/ChatGPT.app/Contents/Resources/codex`. Then start a fresh Codex
task so the approved hooks and updated skill catalog load. Repeat the review
after any release that changes hook definitions.

Keyword recall works without command-network access. To enable the optional
local Qdrant + embedding path, invoke `$session-cartographer:setup` and ask it
to enable semantic search. The skill first diagnoses the current task, then—on
that explicit request—backs up and updates the user's Codex config with exact
`localhost` and `127.0.0.1` allow rules. Restart Codex and start another fresh
task afterward, then invoke the skill again to verify both local health
endpoints. A sandbox-denied probe is a configuration result, not proof that a
service is down.

## Claude Code

From the extracted directory:

```bash
claude plugin marketplace add "$PWD"
claude plugin install session-cartographer@session-cartographer
```

Start a new Claude Code session after installation.

## Antigravity

On macOS or Linux, run these commands from the extracted release directory for
a first install. The copy places the plugin manifest, hooks, MCP server, and
skills together where Antigravity discovers them.

```bash
mkdir -p ~/.gemini/config/plugins
cp -R "$PWD/plugins/session-cartographer" ~/.gemini/config/plugins/
```

Or register the extracted `plugins/` directory through
`~/.gemini/config/plugins.json`, or run `agy plugin install ./plugins/session-cartographer`
where the `agy` CLI is installed.

Start a new Antigravity chat. If you already use Cartographer in Claude Code or
Codex, point Antigravity at the same history directory (`CARTOGRAPHER_DEV_DIR`,
default `~/Documents/dev`). Ask “Use Cartographer to remember why we chose
<distinctive project term>, and show me the original record.” Use a term from
work you have already captured. On a fresh history, ask for a standup after a
few turns to check that Antigravity activity is appearing.

Antigravity discovers these components:

- **MCP tools (`cartographer`):** `recall`, `get`, `mark_used`, `thread`,
  `orient`, `facts`, `standup`, and `tell`, plus the bundled skills (`/remember`,
  `/standup`, `/carto`, `/turbo`, `/setup`, `/wrapup`, `/investigate`, `/trustmap`).
- **Live capture hooks (`hooks.json`):** `SessionStart`, `PreInvocation`
  (deduplicated per user turn), `PreToolUse` collision checks, `PostToolUse`
  tool/research capture (`run_command`, `edit_file`, `write_file`, `search_web`),
  and `Stop` turn milestones, all tagged `provider: "antigravity"`.
- **Older conversations.** With local semantic search configured, run
  `bash plugins/session-cartographer/scripts/retro-index.sh --provider antigravity`
  from the extracted directory to index retained transcript turns. For older
  conversations held only in Antigravity’s SQLite store, preview available history
  with `node plugins/session-cartographer/scripts/antigravity-source.js --backfill`.
  Add `--write` to index those records. Coverage depends on what Antigravity retained.

## Cursor

Grok Build Agents Window documents these install surfaces:

- MCP: project `.cursor/mcp.json` or user `~/.cursor/mcp.json`
- Hooks: project `.cursor/hooks.json` (commands run from the project root) or
  user `~/.cursor/hooks.json` (commands run from `~/.cursor/`)
- Local plugin test path: `~/.cursor/plugins/local/<plugin-name>`, with either
  a root `plugin.json` or `.cursor-plugin/plugin.json`. Plugin `mcp.json` must
  use `${CURSOR_PLUGIN_ROOT}`; `${PLUGIN_ROOT}` is not expanded. Plugin hooks
  run from the plugin install directory.

This bundle ships a Grok Build plugin: `.cursor-plugin/plugin.json`,
plugin-root `mcp.json` using `${CURSOR_PLUGIN_ROOT}`, and `hooks` pointed at
`hooks/cursor-hooks.json`. Default discovery would otherwise load Claude's
`hooks/hooks.json`. From the extracted directory:

```bash
mkdir -p ~/.cursor/plugins/local
cp -R "$PWD/plugins/session-cartographer" ~/.cursor/plugins/local/session-cartographer
```

Restart Cursor, or run Developer: Reload Window. The Claude MCP file is
`.mcp.json` and points at `${CLAUDE_PLUGIN_ROOT}`. Native Cursor hooks live
in `hooks/cursor-hooks.json`, whose commands are relative to the plugin root
(`node ./hooks/cursor-hook-bridge.cjs …`). Copying that file unchanged into
`.cursor/hooks.json` will not find the bridge, because project hooks run from
the project root. Point the commands at the installed plugin directory. Do
not write hook-trust approvals.

Measured 2026-12-20 on this Grok Build client: after a restart the
Cartographer MCP server was still
`~/.claude/plugins/cache/session-cartographer/session-cartographer/0.10.3/scripts/cartographer-mcp.js`.
`~/.cursor/mcp.json` did not list Cartographer. Official Agents Window docs
do not name `~/.claude/plugins` as a load path.

Restart Cursor after an MCP or hooks change. Keyword recall works. On the
measured client, MCP `mark_used` still records `no_session`: the MCP child
does not receive `CURSOR_CONVERSATION_ID`, and official docs do not document
passing `conversation_id` to MCP servers.

Older Cursor JSONL and SQLite history can be indexed with
`bash plugins/session-cartographer/scripts/retro-index.sh --provider cursor`.

Terminal UI uses `.grok/hooks/` and `grok mcp add`. Those commands are a
different surface from Agents Window `.cursor/hooks.json`.

## Keep every agent on the same build

Each agent keeps its own copy of the plugin, and all of them share one recall
service. After an update, update every agent you use, not only the one you are
in. Copies that are out of step restart the shared service whenever you switch
agents: the first recall after a switch waits 5-11 s for the history to load,
and a recall that arrives during that load can take a minute or more.

To see the copies and whether they agree:

```bash
node plugins/session-cartographer/scripts/installs.js status
```

It lists the copy at each agent's install location (Claude Code, Codex,
Antigravity and Cursor) and any other copy an agent has started a session with,
by version and build, and exits 1 when they differ. A git checkout of this
repository that no agent runs is listed but not counted, because it runs ahead
of the release between packages; run from that checkout, it counts. To bring the others up to the copy you run it
from:

```bash
node plugins/session-cartographer/scripts/installs.js update
```

Antigravity's and Cursor's copies are replaced directly and the previous one
is kept beside the plugins directory; restart Cursor afterwards. Codex and Claude Code are refreshed with their own
`plugin add` and `plugin update` commands, from the marketplace each has
configured. A checkout or an extracted archive is left alone. Add `--dry-run`
to see the steps first. Restart each agent afterwards; Codex asks you to
approve hooks again only if their definitions changed.

When Turbo is on and the copies differ, each new session is told so in one
line, and `cartographer-turbo.js status` reports it under `installs`. The
notice stops once the copies match. An older copy is reported by the newer
ones, so the notice appears in the agents you have already updated.

## Send a note to another session

Use `/standup` to find a peer that shares your local Cartographer history.
Give `tell` its session ID (or a unique prefix of at least eight characters)
and a short note, such as “I updated the loader. Re-read it before your edit.”
Standup shows pending notes. Claude Code and Codex receive them on their next
prompt. Antigravity can also receive one at its next model invocation.

From a Cursor or Grok shell with CURSOR_CONVERSATION_ID, use the same
mailbox command below with the path to that client's installed mailbox.js.
The shell supplies the reply address even when MCP lacks it.

For a replyable note from Antigravity, set `peer_session_id` to the ID from
standup in its shell and run the installed sender:

```bash
node ~/.gemini/config/plugins/session-cartographer/scripts/mailbox.js send --to "$peer_session_id" --note "I have finished the loader change."
```

After upgrading Codex, review
the new delivery hook in `/hooks` and start a fresh chat.

## Explorer

The search and logging features require no service. The optional web Explorer
needs its JavaScript dependencies installed once:

```bash
cd plugins/session-cartographer/explorer
npm install
npm run dev
```

The full web app binds to `127.0.0.1:2527`. Timeline, search, sessions, and
transcripts work without Turbo and coexist with it when it is running.

For the Flow map, open `http://127.0.0.1:2527/flow` and select a recorded
Antigravity, Claude Code, or Codex session to replay its recorded activity. In the Claude Code desktop app, use `/carto-flow` for the live pane.

For the live working-memory view, use `npm run memory` from the same Explorer
directory and open `http://127.0.0.1:2527/memory`. Both launch commands serve the
whole web app; they do not occupy Turbo's API port. **Enable Turbo**, **Start Turbo**,
or **Refresh Turbo** uses the shared managed controller when needed; opening the
page alone does not start a service or change the preference.

Select a session for activity and token traces, then an edited file for review.
**Copy link** preserves the selected session, file, view, axes, and replay time.
Older session links reopen their last recorded window. File review always shows
the current local file and working-tree changes, not a historical file snapshot.

## Optional global Turbo Mode

Turbo Mode is off by default and does not require Explorer's npm dependencies.
After starting a fresh session, enable it through the installed skill:

- Claude Code or Antigravity: ask the Turbo skill to enable Turbo.
- Codex: invoke `$session-cartographer:turbo` and ask it to enable Turbo.

The same skill accepts `status` and `disable`; users do not need to find the
agent's managed plugin cache or run a script from the extracted marketplace.

The provider-neutral preference in
`~/.config/session-cartographer/config.json` applies to ordinary `/remember`
queries in future Antigravity, Claude Code, and Codex sessions. A zero-dependency
headless process starts on demand; if a sandbox blocks loopback HTTP, the same
process serves a private file request channel. Queries fall back to the
portable CLI when the warm service is unavailable.

Before uninstalling, invoke the skill with `disable` to opt out and stop the
verified managed process.

## Upgrading from an earlier release

After updating the installed plugin, follow the
[Codex memory migration guide](MIGRATION_CODEX_MEMORY.md)
to import native Codex memory, optionally index it for semantic recall, and
refresh a running Turbo process. Import is on demand; installing the plugin
does not modify native memory files. The 0.7.8 standup improvements require no
data migration.

## Verify the download

The GitHub release includes a matching `.sha256` file:

```bash
shasum -a 256 -c session-cartographer-*.tar.gz.sha256
```
