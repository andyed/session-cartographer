import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isAllowedTranscriptPath, normalizeTranscriptEntries, transcriptRoots } from '../../explorer/server/transcripts.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CODEX_ADAPTER = join(ROOT, 'scripts', 'codex-transcript-to-turns.awk');
const CURSOR_ADAPTER = join(ROOT, 'scripts', 'cursor-source.js');
const CODEX_PROJECT_INFERER = join(ROOT, 'scripts', 'infer-codex-project.js');
const COMMON_HOOKS = join(ROOT, 'plugins', 'session-cartographer', 'hooks', 'common.sh');
const HOOK_CONFIG = join(ROOT, 'plugins', 'session-cartographer', 'hooks', 'hooks.json');
const CODEX_HOOK_CONFIG = join(ROOT, 'plugins', 'session-cartographer', 'hooks', 'codex-hooks.json');
const CURSOR_HOOK_CONFIG = join(ROOT, 'plugins', 'session-cartographer', 'hooks', 'cursor-hooks.json');
const CODEX_MANIFEST = join(ROOT, 'plugins', 'session-cartographer', '.codex-plugin', 'plugin.json');
// Events Claude Code fires that Codex does not know. They live in hooks.json only.
const CLAUDE_ONLY_EVENTS = ['PostToolUseFailure'];
// Hook event names in the codex-cli 0.158.0-alpha.2.1 binary, read from its
// strings on 2026-09-27. Widen this only against a newer binary, never by guess.
const CODEX_EVENTS = new Set(['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PreCompact', 'PostCompact', 'Stop', 'SubagentStop']);
// Cursor Agents Window camelCase events. Widen only against a live payload
// or Cursor's own hook docs, never by guess. Tab events and thoughts stay out.
const CURSOR_EVENTS = new Set([
  'sessionStart', 'sessionEnd', 'beforeSubmitPrompt', 'stop', 'preCompact',
  'afterFileEdit', 'postToolUse', 'afterShellExecution', 'subagentStop',
]);
const CURSOR_EXCLUDED_EVENTS = ['afterAgentThought', 'beforeReadFile', 'workspaceOpen', 'afterTabFileEdit', 'beforeTabFileRead'];
const SEARCH_SCRIPT = join(ROOT, 'scripts', 'cartographer-search.sh');

function tempJsonl(lines) {
  const dir = mkdtempSync(join(tmpdir(), 'cartographer-provider-'));
  const path = join(dir, 'rollout-test.jsonl');
  writeFileSync(path, `${lines.map(JSON.stringify).join('\n')}\n`);
  return path;
}

function normalizeCodex(lines) {
  const path = tempJsonl(lines);
  const output = execFileSync('awk', [
    '-f', CODEX_ADAPTER,
    '-v', 'sid=codex-session',
    '-v', 'proj=shared-project',
    '-v', `tpath=${path}`,
    path,
  ], { encoding: 'utf8' });
  return output.trim().split('\n').filter(Boolean).map(JSON.parse);
}

function detectProvider(payload, env = {}) {
  return execFileSync('bash', [
    '-c', '. "$1"; detect_provider "$2"',
    '--', COMMON_HOOKS, JSON.stringify(payload),
  ], { encoding: 'utf8', env: { ...process.env, ...env } }).trim();
}

describe('Codex transcript adapter', () => {
  test('emits provider-neutral turn documents with Codex provenance', () => {
    const turns = normalizeCodex([
      { timestamp: '2026-07-13T10:00:00Z', type: 'session_meta', payload: { id: 'codex-session' } },
      { timestamp: '2026-07-13T10:00:01Z', type: 'event_msg', payload: { type: 'user_message', message: 'Design the provider boundary' } },
      { timestamp: '2026-07-13T10:00:02Z', type: 'event_msg', payload: { type: 'agent_message', message: 'duplicate display event' } },
      { timestamp: '2026-07-13T10:00:03Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Use one shared memory plane' }] } },
      { timestamp: '2026-07-13T10:00:04Z', type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', input: 'Update provider field' } },
      { timestamp: '2026-07-13T10:01:00Z', type: 'event_msg', payload: { type: 'user_message', message: 'Can Claude read it?' } },
      { timestamp: '2026-07-13T10:01:01Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Yes' }] } },
    ]);

    assert.equal(turns.length, 2);
    assert.equal(turns[0].provider, 'codex');
    assert.equal(turns[0].type, 'transcript');
    assert.equal(turns[0].event_id, 'turn-codex-codex-session-1');
    assert.match(turns[0].summary, /shared memory plane/);
    assert.doesNotMatch(turns[0].summary, /duplicate display event/);
    assert.match(turns[1].summary, /Can Claude read it/);
  });

  test('splits turns on item_completed UserMessage records (codex-cli 0.164)', () => {
    const userItem = (timestamp, text) => ({
      timestamp, ordinal: 1, type: 'event_msg',
      payload: { type: 'item_completed', turn_id: 't', item: { type: 'UserMessage', id: 'u', content: [{ type: 'text', text, text_elements: [] }] } },
    });
    const turns = normalizeCodex([
      { timestamp: '2026-10-25T02:58:00Z', type: 'session_meta', payload: { id: 'codex-session' } },
      { timestamp: '2026-10-25T02:58:19Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions' }] } },
      userItem('2026-10-25T02:58:20Z', 'Brainstorm sidebars for the ultrawide'),
      { timestamp: '2026-10-25T02:58:30Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Try Seelen UI' }] } },
      { timestamp: '2026-10-25T02:58:31Z', type: 'event_msg', payload: { type: 'item_completed', turn_id: 't', item: { type: 'AgentMessage', id: 'a', content: [{ type: 'text', text: 'duplicate display item' }] } } },
      userItem('2026-10-25T03:10:00Z', 'Install it'),
      { timestamp: '2026-10-25T03:10:05Z', type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', input: 'winget install Seelen' } },
    ]);

    assert.equal(turns.length, 2);
    assert.equal(turns[0].timestamp, '2026-10-25T02:58:20Z');
    assert.match(turns[0].summary, /ultrawide.*Seelen UI/);
    assert.doesNotMatch(turns[0].summary, /AGENTS\.md|duplicate display item/);
    assert.match(turns[1].summary, /Install it.*winget install Seelen/);
  });

  test('a file with both prompt kinds keeps one turn per prompt', () => {
    const turns = normalizeCodex([
      { timestamp: '2026-10-25T00:00:00Z', type: 'session_meta', payload: { id: 'codex-session' } },
      { timestamp: '2026-10-25T00:00:01Z', type: 'event_msg', payload: { type: 'user_message', message: 'First' } },
      { timestamp: '2026-10-25T00:00:01Z', type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: 'First' }] } } },
      { timestamp: '2026-10-25T00:00:02Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'One' }] } },
      { timestamp: '2026-10-25T00:01:00Z', type: 'event_msg', payload: { type: 'user_message', message: 'Second' } },
      { timestamp: '2026-10-25T00:01:00Z', type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: 'Second' }] } } },
    ]);

    assert.equal(turns.length, 2);
    assert.match(turns[1].summary, /Second/);
  });
});

describe('Codex project inference', () => {
  test('uses a specific session cwd when available', () => {
    const path = tempJsonl([
      { type: 'session_meta', payload: { cwd: '/workspace/session-cartographer' } },
      { type: 'response_item', payload: { type: 'custom_tool_call', input: '{"workdir":"/workspace/other"}' } },
    ]);
    const project = execFileSync('node', [CODEX_PROJECT_INFERER, path, '/workspace'], { encoding: 'utf8' }).trim();
    assert.equal(project, 'session-cartographer');
  });

  test('uses the dominant tool workdir when the desktop cwd is the workspace root', () => {
    const path = tempJsonl([
      { type: 'session_meta', payload: { cwd: '/workspace' } },
      { type: 'response_item', payload: { type: 'custom_tool_call', input: '{"workdir":"/workspace/session-cartographer"}' } },
      { type: 'response_item', payload: { type: 'custom_tool_call', input: 'tools.exec({"workdir":"/workspace/session-cartographer/scripts"})' } },
      { type: 'response_item', payload: { type: 'custom_tool_call', input: '{"workdir":"/workspace/gadget-web"}' } },
    ]);
    const project = execFileSync('node', [CODEX_PROJECT_INFERER, path, '/workspace'], { encoding: 'utf8' }).trim();
    assert.equal(project, 'session-cartographer');
  });
});

describe('Cursor transcript adapter', () => {
  test('emits provider-neutral turn documents with Cursor provenance', () => {
    const session = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const dir = mkdtempSync(join(tmpdir(), 'cartographer-cursor-adapter-'));
    const path = join(dir, `${session}.jsonl`);
    writeFileSync(path, `${[
      { role: 'user', message: { content: [{ type: 'text', text: '<user_query>Index Cursor history</user_query>' }] } },
      { role: 'assistant', message: { content: [
        { type: 'text', text: 'Use one shared memory plane' },
        { type: 'tool_use', name: 'Read', input: { path: '/secret/token.txt' } },
      ] } },
      { type: 'turn_ended', status: 'success' },
    ].map(JSON.stringify).join('\n')}\n`);
    const turns = execFileSync('node', [CURSOR_ADAPTER, '--turns', path, '--project', 'shared-project'], { encoding: 'utf8' })
      .trim().split('\n').filter(Boolean).map(JSON.parse);

    assert.equal(turns.length, 1);
    assert.equal(turns[0].provider, 'cursor');
    assert.equal(turns[0].type, 'transcript');
    assert.equal(turns[0].event_id, `turn-cursor-${session}-1`);
    assert.equal(turns[0].session, session);
    assert.equal(turns[0].project, 'shared-project');
    assert.match(turns[0].summary, /Index Cursor history/);
    assert.match(turns[0].summary, /shared memory plane/);
    assert.match(turns[0].summary, /tool: Read/);
    assert.doesNotMatch(turns[0].summary, /secret\/token/);
  });
});

describe('hook provider detection', () => {
  test('detects providers from transcript provenance', () => {
    assert.equal(detectProvider({ transcript_path: '/Users/me/.claude/projects/p/s.jsonl' }), 'claude');
    assert.equal(detectProvider({ transcript_path: '/Users/me/.codex/sessions/2026/07/13/r.jsonl' }), 'codex');
    // Cursor payloads carry model, which used to fall through to codex.
    assert.equal(detectProvider({
      transcript_path: '/Users/me/.cursor/projects/Users-andyed-Documents-dev/agent-transcripts/491f2835-c656-4b2d-8af3-88e8bce48d83/491f2835-c656-4b2d-8af3-88e8bce48d83.jsonl',
      model: 'grok-4.7',
    }), 'cursor');
    assert.equal(detectProvider({
      transcript_path: '/Users/me/.grok/agent-host-daemon/projects/Users-andyed-Documents-dev-worktrees-carto-cursor-bundle/agent-transcripts/1e8f0086-52d9-4c6c-9ffe-7bd53586e5eb/1e8f0086-52d9-4c6c-9ffe-7bd53586e5eb.jsonl',
      model: 'grok-4.7',
    }), 'cursor');
  });

  test('detects providers from a Windows transcript path', () => {
    // Claude Code and Codex on Windows send C:\Users\me\.claude\projects\…;
    // 538 of BIGFU's changelog rows were filed as "unknown" (2026-11-03). The
    // path goes in as an argument, not inside a JSON payload: a payload's
    // doubled backslashes do not survive a Windows command line into MSYS
    // bash, and the hooks read theirs from stdin.
    const from = (transcript) => execFileSync('bash', [
      '-c', '. "$1"; detect_provider_from "$2" "" ""', '--', COMMON_HOOKS, transcript,
    ], { encoding: 'utf8' }).trim();
    assert.equal(from(String.raw`C:\Users\me\.claude\projects\C--dev-p\s.jsonl`), 'claude');
    assert.equal(from(String.raw`C:\Users\me\.codex\sessions\2026\07\13\r.jsonl`), 'codex');
    assert.equal(from(String.raw`C:\Users\me\.codex\archived_sessions\r.jsonl`), 'codex');
    assert.equal(from(String.raw`C:\Users\me\.cursor\projects\Users-me-dev\agent-transcripts\abc\abc.jsonl`), 'cursor');
  });

  test('supports an explicit custom-producer override', () => {
    assert.equal(detectProvider({}, { CARTOGRAPHER_PROVIDER: 'codex' }), 'codex');
    assert.equal(detectProvider({}, { CARTOGRAPHER_PROVIDER: 'antigravity' }), 'antigravity');
    assert.equal(detectProvider({}, { CARTOGRAPHER_PROVIDER: 'cursor' }), 'cursor');
  });
});

describe('Antigravity plugin manifest', () => {
  test('declares only documented Antigravity top-level fields, matching version, MCP config, and root hooks.json', () => {
    const manifestPath = join(ROOT, 'plugins', 'session-cartographer', '.antigravity-plugin', 'plugin.json');
    const mcpPath = join(ROOT, 'plugins', 'session-cartographer', 'mcp_config.json');
    const agyHooksPath = join(ROOT, 'plugins', 'session-cartographer', 'hooks.json');
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const mcp = JSON.parse(readFileSync(mcpPath, 'utf8'));
    const agyHooks = JSON.parse(readFileSync(agyHooksPath, 'utf8'));

    const allowed = new Set([
      '$schema', 'name', 'displayName', 'version', 'description',
      'logo', 'suggestedPrompts', 'author', 'homepage', 'repository', 'disabled',
    ]);
    for (const key of Object.keys(manifest)) {
      assert.ok(allowed.has(key), `Unexpected Antigravity plugin.json field: ${key}`);
    }
    assert.equal(manifest.name, 'session-cartographer');
    assert.equal(manifest.version, pkg.version);
    assert.ok(Array.isArray(manifest.suggestedPrompts) && manifest.suggestedPrompts.length <= 3);
    assert.deepEqual(mcp.mcpServers.cartographer, {
      command: 'node',
      args: ['${PLUGIN_ROOT}/scripts/cartographer-mcp.js'],
    });
    assert.ok(agyHooks['session-cartographer'], 'root hooks.json must key under session-cartographer');
    assert.equal(agyHooks.hooks, undefined, 'Antigravity root hooks.json must not wrap in Claude hooks key');
    assert.equal(
      readFileSync(join(ROOT, 'plugins', 'session-cartographer', 'hooks', 'antigravity-hook-bridge.cjs')).length > 0,
      true,
    );
    assert.equal(
      readFileSync(join(ROOT, 'plugins', 'session-cartographer', 'scripts', 'cartographer-mcp.js')).length > 0,
      true,
    );
  });
});

describe('Cursor plugin manifest', () => {
  test('points hooks at cursor-hooks.json and mcp.json at ${CURSOR_PLUGIN_ROOT}', () => {
    const manifestPath = join(ROOT, 'plugins', 'session-cartographer', '.cursor-plugin', 'plugin.json');
    const mcpPath = join(ROOT, 'plugins', 'session-cartographer', 'mcp.json');
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const mcp = JSON.parse(readFileSync(mcpPath, 'utf8'));

    const allowed = new Set([
      'name', 'description', 'version', 'author', 'homepage', 'repository',
      'license', 'keywords', 'logo', 'rules', 'agents', 'skills', 'commands',
      'hooks', 'mcpServers', 'variables',
    ]);
    for (const key of Object.keys(manifest)) {
      assert.ok(allowed.has(key), `Unexpected Cursor plugin.json field: ${key}`);
    }
    assert.equal(manifest.name, 'session-cartographer');
    assert.equal(manifest.version, pkg.version);
    // Default discovery would load Claude's hooks/hooks.json.
    assert.equal(manifest.hooks, './hooks/cursor-hooks.json');
    assert.equal(manifest.mcpServers, './mcp.json');
    assert.deepEqual(mcp.mcpServers.cartographer, {
      command: 'node',
      args: ['${CURSOR_PLUGIN_ROOT}/scripts/cartographer-mcp.js'],
    });
    assert.equal(JSON.stringify(mcp).includes('${PLUGIN_ROOT}'), false);
    assert.equal(JSON.stringify(mcp).includes('${CLAUDE_PLUGIN_ROOT}'), false);
  });
});

describe('shared hook configuration', () => {
  test('contains no unsupported async handlers and registers lifecycle bridges', () => {
    const config = JSON.parse(readFileSync(HOOK_CONFIG, 'utf8'));
    assert.ok(config.hooks.Stop);
    assert.ok(config.hooks.SessionStart);
    assert.ok(config.hooks.PostCompact);
    assert.match(JSON.stringify(config.hooks.SessionStart), /start-transcript-catch-up\.sh/);
    assert.match(JSON.stringify(config.hooks.SessionStart), /surface-turbo-on-start\.sh/);
    assert.match(JSON.stringify(config.hooks.PostCompact), /log-compact-summary\.sh/);
    // Opt-in, gated inside the script; Codex knows the event (CODEX_EVENTS below).
    assert.match(JSON.stringify(config.hooks.UserPromptSubmit), /surface-recall-on-prompt\.sh/);
    assert.doesNotMatch(JSON.stringify(config), /"async"/);
  });

  // Claude Code loads hooks/hooks.json by convention; Codex loads the file its
  // manifest names. Until 1b5a1a0 every event in the shared file was one Codex
  // knows, so nothing showed Codex tolerates an unknown one, and a rejected file
  // would switch off every Codex hook with no error in Claude's sessions.
  test('the Codex hook file is the shared one minus Claude-only events, and names only events Codex knows', () => {
    const claude = JSON.parse(readFileSync(HOOK_CONFIG, 'utf8'));
    const codex = JSON.parse(readFileSync(CODEX_HOOK_CONFIG, 'utf8'));
    assert.equal(JSON.parse(readFileSync(CODEX_MANIFEST, 'utf8')).hooks, './hooks/codex-hooks.json');
    for (const event of CLAUDE_ONLY_EVENTS) assert.ok(claude.hooks[event], `${event} is listed as Claude-only but hooks.json does not register it`);
    const expected = structuredClone(claude);
    for (const event of CLAUDE_ONLY_EVENTS) delete expected.hooks[event];
    // `modules` names Claude Code's hooks modules (the flow map pane). Codex has no such key, and a file it
    // rejects switches off every Codex hook, so the Codex file must not carry it.
    assert.deepEqual(claude.modules, ['./carto-flow/register.tsx']);
    delete expected.modules;
    assert.equal(codex.modules, undefined, 'codex-hooks.json must not name Claude Code hooks modules');
    assert.deepEqual(codex, expected, "codex-hooks.json drifted from hooks.json; regenerate: jq 'del(.hooks.PostToolUseFailure) | del(.modules)' hooks.json > codex-hooks.json");
    for (const event of Object.keys(codex.hooks)) assert.ok(CODEX_EVENTS.has(event), `${event} is not a Codex hook event`);
  });

  test('the Cursor hook file names only documented Cursor events and excludes thoughts, reads, and Tab', () => {
    const cursor = JSON.parse(readFileSync(CURSOR_HOOK_CONFIG, 'utf8'));
    assert.equal(cursor.version, 1);
    assert.equal(cursor.failClosed, undefined, 'observation hooks must leave failClosed unset');
    const events = Object.keys(cursor.hooks);
    for (const event of events) {
      assert.ok(CURSOR_EVENTS.has(event), `${event} is not a documented Cursor hook event`);
      assert.equal(CURSOR_EXCLUDED_EVENTS.includes(event), false, `${event} must not be hooked`);
    }
    for (const required of ['sessionStart', 'stop', 'afterFileEdit', 'postToolUse', 'afterShellExecution']) {
      assert.ok(events.includes(required), `cursor-hooks.json missing ${required}`);
    }
    const encoded = JSON.stringify(cursor);
    assert.match(encoded, /cursor-hook-bridge\.cjs/);
    assert.match(encoded, /"matcher":"Shell"/);
    assert.doesNotMatch(encoded, /failClosed/);
    const commandRe = /^node \.\/hooks\/cursor-hook-bridge\.cjs ([a-z-]+\.sh) (\d+)$/;
    for (const [event, handlers] of Object.entries(cursor.hooks)) {
      assert.ok(Array.isArray(handlers) && handlers.length > 0, `${event} must be a non-empty array`);
      for (const handler of handlers) {
        assert.equal(handler.failClosed, undefined, `${event} must leave failClosed unset`);
        const m = handler.command.match(commandRe);
        assert.ok(m, `${event} command format invalid: ${handler.command}`);
      }
    }
  });
});

describe('semantic result display', () => {
  test('sanitizes control characters without deleting ordinary text', () => {
    const script = readFileSync(SEARCH_SCRIPT, 'utf8');
    assert.match(script, /gsub\("\[\\u0000-\\u001f\]\+"; " "\)/);
    assert.doesNotMatch(script, /gsub\("\[\\\\u0000-\\\\u001f\]\+"; " "\)/);
  });
});

describe('Explorer transcript boundary', () => {
  test('allows both configured roots without accepting sibling-prefix traversal', () => {
    const roots = transcriptRoots({
      CARTOGRAPHER_CLAUDE_TRANSCRIPTS_DIR: '/history/claude',
      CARTOGRAPHER_CODEX_TRANSCRIPTS_DIR: '/history/codex',
    }, '/home/test');

    assert.equal(isAllowedTranscriptPath('/history/claude/project/session.jsonl', roots), true);
    assert.equal(isAllowedTranscriptPath('/history/codex/2026/07/session.jsonl', roots), true);
    assert.equal(isAllowedTranscriptPath('/history/codex-evil/session.jsonl', roots), false);
    assert.equal(isAllowedTranscriptPath('/etc/passwd', roots), false);
  });

  test('normalizes Codex records to the Explorer message shape', () => {
    const normalized = normalizeTranscriptEntries([
      { type: 'session_meta', payload: { id: 's1' } },
      { timestamp: '2026-07-13T10:00:00Z', type: 'event_msg', payload: { type: 'user_message', message: 'Can Claude read this?' } },
      { timestamp: '2026-07-13T10:00:01Z', type: 'response_item', payload: { id: 'm1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Yes' }] } },
    ]);

    assert.equal(normalized.provider, 'codex');
    assert.deepEqual(normalized.messages.map(message => message.role), ['user', 'assistant']);
    assert.deepEqual(normalized.messages.map(message => message.content), ['Can Claude read this?', 'Yes']);
  });
});
