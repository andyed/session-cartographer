import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OFFLINE_INDEX_ENV, NO_INDEXER_ROOT } from './helpers/offline-index.js';
import { withoutTrialGates } from './helpers/trial-gates.js';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PLUGIN_ROOT = path.join(ROOT, 'plugins', 'session-cartographer');
const HOOKS_DIR = path.join(PLUGIN_ROOT, 'hooks');
const CURSOR_HOOKS_JSON = path.join(HOOKS_DIR, 'cursor-hooks.json');
const BRIDGE_PATH = path.join(HOOKS_DIR, 'cursor-hook-bridge.cjs');
const { HOOKS } = require(path.join(HOOKS_DIR, 'run-hook.cjs'));
const {
  translateInput,
  translateOutput,
  defaultResponse,
  resolveSessionId,
  alreadyLogged,
  main: runBridgeMain,
} = require(BRIDGE_PATH);

const SESSION_ENV_VARS = [
  'CARTOGRAPHER_SESSION_ID',
  'CLAUDE_SESSION_ID',
  'CLAUDE_CODE_SESSION_ID',
  'CODEX_SESSION_ID',
  'ANTIGRAVITY_CONVERSATION_ID',
  'ANTIGRAVITY_AGENT',
  'CARTOGRAPHER_PROVIDER',
  'CARTOGRAPHER_HOOK_ACTIVE',
  'CARTOGRAPHER_LOG_TOOL_USE',
  'CARTOGRAPHER_FOCUS_ON_START',
  'CARTOGRAPHER_RECALL_ON_PROMPT',
  'CARTOGRAPHER_FILE_HISTORY_ON_EDIT',
  'CARTOGRAPHER_COLLISION_CHECK',
];

const COMPOSER = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';

function makeScratch(t, prefix = 'carto-cursor-bridge-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function buildIsolatedEnv(devDir, stateDir, extra = {}) {
  const env = {
    ...withoutTrialGates(process.env),
    ...OFFLINE_INDEX_ENV,
    CARTOGRAPHER_ROOT: NO_INDEXER_ROOT,
    CARTOGRAPHER_DEV_DIR: devDir,
    CARTOGRAPHER_HOOK_STATE_DIR: stateDir,
    CARTOGRAPHER_SERVED_LOG: path.join(devDir, 'served-log.jsonl'),
    CARTOGRAPHER_SEARCH_CALL_LOG: path.join(devDir, 'search-calls.jsonl'),
    CARTOGRAPHER_ACCESS_LEDGER: path.join(devDir, 'access-ledger.jsonl'),
    CARTOGRAPHER_TRANSCRIPTS_DIR: path.join(devDir, 'no-claude-transcripts'),
    CARTOGRAPHER_CODEX_TRANSCRIPTS_DIR: path.join(devDir, 'no-codex-transcripts'),
    CARTOGRAPHER_CODEX_ARCHIVED_DIR: path.join(devDir, 'no-codex-archived'),
    CARTOGRAPHER_CONFIG: path.join(devDir, 'no-config.json'),
    TMPDIR_BASE: stateDir,
    CARTOGRAPHER_SEMANTIC: '0',
    CARTOGRAPHER_TURBO: '0',
    CARTOGRAPHER_AUTO_CATCHUP: '0',
  };
  for (const key of SESSION_ENV_VARS) delete env[key];
  return { ...env, ...extra };
}

function cursorTranscript(composer) {
  return `/Users/me/.cursor/projects/Users-me-dev/agent-transcripts/${composer}/${composer}.jsonl`;
}

function runBridgeCli(hookScript, timeoutMs, payload, env, cwd = PLUGIN_ROOT) {
  const input = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const res = spawnSync(
    process.execPath,
    ['./hooks/cursor-hook-bridge.cjs', hookScript, String(timeoutMs)],
    {
      cwd,
      env,
      input,
      encoding: 'utf8',
      timeout: 15000,
    },
  );
  assert.equal(res.error, undefined, `spawn error: ${res.error}`);
  assert.equal(res.status, 0, `bridge exited ${res.status}; stderr=${res.stderr}`);
  const parsed = JSON.parse(res.stdout.trim());
  return { parsed, stdout: res.stdout, stderr: res.stderr };
}

function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs.readFileSync(filePath, 'utf8')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    .map(l => JSON.parse(l));
}

describe('Cursor cursor-hooks.json schema', () => {
  test('project .cursor/hooks.json names the same events and matchers as the plugin file', () => {
    const plugin = JSON.parse(fs.readFileSync(CURSOR_HOOKS_JSON, 'utf8'));
    const project = JSON.parse(fs.readFileSync(path.join(ROOT, '.cursor', 'hooks.json'), 'utf8'));
    assert.equal(project.version, plugin.version);
    assert.deepEqual(Object.keys(project.hooks), Object.keys(plugin.hooks));
    for (const [event, handlers] of Object.entries(plugin.hooks)) {
      assert.equal(project.hooks[event].length, handlers.length, event);
      handlers.forEach((handler, i) => {
        assert.equal(project.hooks[event][i].matcher, handler.matcher, `${event}[${i}] matcher`);
        assert.match(project.hooks[event][i].command, /plugins\/session-cartographer\/hooks\/cursor-hook-bridge\.cjs/);
      });
    }
  });

  test('uses camelCase Cursor events, no failClosed, and allowlisted scripts', () => {
    const manifest = JSON.parse(fs.readFileSync(CURSOR_HOOKS_JSON, 'utf8'));
    assert.equal(manifest.version, 1);
    assert.equal(manifest.failClosed, undefined);
    const commandRe = /^node \.\/hooks\/cursor-hook-bridge\.cjs ([a-z-]+\.sh) (\d+)$/;
    for (const [event, handlers] of Object.entries(manifest.hooks)) {
      for (const handler of handlers) {
        assert.equal(handler.failClosed, undefined, `${event} must leave failClosed unset`);
        const m = handler.command.match(commandRe);
        assert.ok(m, `${event} command format invalid: ${handler.command}`);
        const [, script, budgetStr] = m;
        assert.ok(HOOKS.has(script), `${script} must be allowlisted in run-hook.cjs HOOKS`);
        assert.ok(fs.existsSync(path.join(HOOKS_DIR, script)), `${script} must exist`);
        assert.ok(handler.timeout >= Number(budgetStr) / 1000 + 5, `${event}/${script} timeout must give bridge cleanup headroom`);
      }
    }
    const post = manifest.hooks.postToolUse;
    assert.match(post[0].command, /deliver-notes-on-prompt\.sh/);
    assert.equal(post[0].matcher, undefined, 'notes must run after every tool, not only Shell');
    const shell = post.find((handler) => /log-tool-use\.sh/.test(handler.command));
    assert.ok(shell, 'postToolUse still logs Shell');
    const shellMatcher = new RegExp(`^(?:${shell.matcher})$`);
    assert.ok(shellMatcher.test('Shell'));
    assert.equal(shellMatcher.test('Bash'), false);
    assert.equal(shellMatcher.test('Write'), false);
    assert.equal(JSON.stringify(manifest.hooks.beforeSubmitPrompt).includes('deliver-notes-on-prompt'), false,
      'beforeSubmitPrompt cannot show model context, so it must not claim notes');
  });
});

describe('cursor-hook-bridge translation', () => {
  test('copies conversation_id onto session_id and maps Shell and StrReplace', () => {
    const shell = translateInput({
      hook_event_name: 'postToolUse',
      conversation_id: COMPOSER,
      transcript_path: cursorTranscript(COMPOSER),
      model: 'grok-4.7',
      tool_name: 'Shell',
      tool_input: { command: 'npm test' },
      cwd: '/tmp/proj',
    });
    assert.equal(shell.session_id, COMPOSER);
    assert.equal(shell.hook_event_name, 'PostToolUse');
    assert.equal(shell.tool_name, 'Bash');
    assert.equal(shell.tool_input.command, 'npm test');
    assert.equal(shell.model, 'grok-4.7');

    const edit = translateInput({
      hook_event_name: 'postToolUse',
      conversation_id: COMPOSER,
      tool_name: 'StrReplace',
      tool_input: { file_path: '/tmp/proj/app.js' },
    });
    assert.equal(edit.tool_name, 'Edit');
    assert.equal(edit.session_id, COMPOSER);

    const afterEdit = translateInput({
      hook_event_name: 'afterFileEdit',
      conversation_id: COMPOSER,
      file_path: '/tmp/proj/app.js',
      edits: [{ old_string: 'a', new_string: 'b' }],
    });
    assert.equal(afterEdit.hook_event_name, 'PostToolUse');
    assert.equal(afterEdit.tool_name, 'Write');
    assert.equal(afterEdit.tool_input.file_path, '/tmp/proj/app.js');
    assert.equal(JSON.stringify(afterEdit).includes('old_string'), false);
  });

  test('session id prefers payload session_id, then conversation_id, then wrapper env', () => {
    assert.equal(resolveSessionId({ session_id: COMPOSER, conversation_id: 'other' }), COMPOSER);
    assert.equal(resolveSessionId({ conversation_id: COMPOSER }), COMPOSER);
    assert.equal(resolveSessionId({ session_id: 'unknown', conversation_id: COMPOSER }), COMPOSER);
    assert.equal(resolveSessionId({}, { CARTOGRAPHER_SESSION_ID: COMPOSER }), COMPOSER);
    assert.equal(resolveSessionId({ session_id: '' }, { CARTOGRAPHER_SESSION_ID: 'unknown' }), '');
    assert.equal(resolveSessionId({}, { CURSOR_CONVERSATION_ID: COMPOSER }), COMPOSER);
  });

  test('sessionStart returns env for later hooks and never failClosed', () => {
    assert.deepEqual(defaultResponse('sessionStart', COMPOSER), {
      env: { CARTOGRAPHER_SESSION_ID: COMPOSER, CARTOGRAPHER_PROVIDER: 'cursor' },
    });
    assert.deepEqual(translateOutput('sessionStart', '', COMPOSER).env, {
      CARTOGRAPHER_SESSION_ID: COMPOSER,
      CARTOGRAPHER_PROVIDER: 'cursor',
    });
    assert.deepEqual(translateOutput('stop', '', COMPOSER), {});
    assert.deepEqual(
      translateOutput('postToolUse', JSON.stringify({ hookSpecificOutput: { additionalContext: 'note for grok' } }), COMPOSER),
      { additional_context: 'note for grok' },
    );
    assert.deepEqual(translateOutput('beforeSubmitPrompt', JSON.stringify({ hookSpecificOutput: { additionalContext: 'hidden' } }), COMPOSER), {
      additional_context: 'hidden',
    });
  });
});

test('dedup markers stay empty, scoped to a known session, in either hook order', t => {
  const state = makeScratch(t);
  const base = { tool_name: 'Bash', session_id: COMPOSER, tool_input: { command: 'npm test' } };
  const marker = overrides => alreadyLogged({ ...base, ...overrides }, state);
  marker({ session_id: 'unknown' }).commit();
  assert.equal(fs.existsSync(path.join(state, 'cursor-dedup')), false);
  marker({ tool_use_id: 'first' }).commit();
  assert.equal(marker({}).skip, true);
  assert.equal(marker({ session_id: 'other' }).skip, false);
  marker({ session_id: 'other' }).commit();
  assert.equal(marker({ session_id: 'other', tool_use_id: 'second' }).skip, true);
  for (const name of fs.readdirSync(path.join(state, 'cursor-dedup'))) {
    assert.equal(fs.statSync(path.join(state, 'cursor-dedup', name)).size, 0);
  }
});

test('a marker written within the current millisecond is fresh until its TTL', t => {
  const state = makeScratch(t);
  const tool = { session_id: COMPOSER, tool_name: 'Bash', tool_input: { command: 'npm test' } };
  alreadyLogged(tool, state).commit();
  const dir = path.join(state, 'cursor-dedup');
  const file = path.join(dir, fs.readdirSync(dir)[0]);
  const stat = fs.statSync;
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let mtimeMs = now + 0.75;
  t.mock.method(fs, 'statSync', (name, ...args) => name === file ? { mtimeMs } : stat(name, ...args));
  assert.equal(alreadyLogged(tool, state).skip, true);
  mtimeMs = now + 1;
  assert.equal(alreadyLogged(tool, state).skip, false);
  mtimeMs = now - 10_000;
  assert.equal(alreadyLogged(tool, state).skip, false);
});

describe('cursor-hook-bridge end-to-end execution', () => {
  test('afterFileEdit fixture round-trips into one provider=cursor row whose session is the composer id', t => {
    const tmp = makeScratch(t);
    const dev = path.join(tmp, 'dev');
    const state = path.join(tmp, 'state');
    const repo = path.join(tmp, 'cursor-repo');
    const target = path.join(repo, 'src', 'app.js');
    fs.mkdirSync(dev, { recursive: true });
    fs.mkdirSync(state, { recursive: true });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, 'export const x = 1;\n');

    const payload = {
      hook_event_name: 'afterFileEdit',
      conversation_id: COMPOSER,
      cwd: repo,
      transcript_path: cursorTranscript(COMPOSER),
      model: 'grok-4.7',
      file_path: target,
      edits: [{ old_string: '1', new_string: '2' }],
    };

    const offEnv = buildIsolatedEnv(dev, path.join(state, 'off'), { CARTOGRAPHER_LOG_TOOL_USE: 'false' });
    const offRes = runBridgeCli('log-tool-use.sh', 10000, payload, offEnv);
    assert.deepEqual(offRes.parsed, {});
    assert.equal(fs.existsSync(path.join(state, 'off', 'cursor-dedup')), false);
    assert.equal(readJsonl(path.join(dev, 'tool-use-log.jsonl')).length, 0);

    const onEnv = buildIsolatedEnv(dev, path.join(state, 'on'), { CARTOGRAPHER_LOG_TOOL_USE: 'true' });
    const onRes = runBridgeCli('log-tool-use.sh', 10000, payload, onEnv);
    assert.deepEqual(onRes.parsed, {});

    const toolRows = readJsonl(path.join(dev, 'tool-use-log.jsonl'));
    const changeRows = readJsonl(path.join(dev, 'changelog.jsonl'));
    assert.equal(toolRows.length, 1);
    assert.equal(changeRows.length, 1);
    assert.equal(toolRows[0].type, 'tool_file_edit');
    assert.equal(toolRows[0].provider, 'cursor');
    assert.equal(toolRows[0].session, COMPOSER);
    assert.equal(changeRows[0].provider, 'cursor');
    assert.equal(changeRows[0].session_id, COMPOSER);
    assert.match(toolRows[0].summary, /Modified: .*src\/app\.js/);
    assert.doesNotMatch(toolRows[0].summary, /old_string|export const/);
  });

  test('postToolUse Write after afterFileEdit on the same path+mtime writes one row', t => {
    const tmp = makeScratch(t);
    const dev = path.join(tmp, 'dev');
    const state = path.join(tmp, 'state');
    const repo = path.join(tmp, 'cursor-dedup-repo');
    const target = path.join(repo, 'lib.js');
    fs.mkdirSync(dev, { recursive: true });
    fs.mkdirSync(state, { recursive: true });
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(target, 'ok\n');

    const env = buildIsolatedEnv(dev, state, { CARTOGRAPHER_LOG_TOOL_USE: 'true' });
    const base = {
      conversation_id: COMPOSER,
      cwd: repo,
      transcript_path: cursorTranscript(COMPOSER),
      model: 'grok-4.7',
    };

    runBridgeCli('log-tool-use.sh', 10000, {
      ...base,
      hook_event_name: 'afterFileEdit',
      file_path: target,
    }, env);
    runBridgeCli('log-tool-use.sh', 10000, {
      ...base,
      hook_event_name: 'postToolUse',
      tool_name: 'Write',
      tool_input: { file_path: target },
    }, env);

    const toolRows = readJsonl(path.join(dev, 'tool-use-log.jsonl'));
    assert.equal(toolRows.length, 1, `expected one edit; got ${JSON.stringify(toolRows)}`);
    assert.equal(toolRows[0].provider, 'cursor');
    assert.equal(toolRows[0].session, COMPOSER);
  });

  test('postToolUse Shell logs tool_bash as provider cursor', t => {
    const tmp = makeScratch(t);
    const dev = path.join(tmp, 'dev');
    const state = path.join(tmp, 'state');
    const repo = path.join(tmp, 'cursor-shell-repo');
    fs.mkdirSync(dev, { recursive: true });
    fs.mkdirSync(state, { recursive: true });
    fs.mkdirSync(repo, { recursive: true });

    const env = buildIsolatedEnv(dev, state, { CARTOGRAPHER_LOG_TOOL_USE: 'true' });
    const res = runBridgeCli('log-tool-use.sh', 10000, {
      hook_event_name: 'postToolUse',
      conversation_id: COMPOSER,
      cwd: repo,
      transcript_path: cursorTranscript(COMPOSER),
      model: 'grok-4.7',
      tool_name: 'Shell',
      tool_input: { command: 'npm test' },
    }, env);
    assert.deepEqual(res.parsed, {});

    const toolRows = readJsonl(path.join(dev, 'tool-use-log.jsonl'));
    assert.equal(toolRows.length, 1);
    assert.equal(toolRows[0].type, 'tool_bash');
    assert.equal(toolRows[0].provider, 'cursor');
    assert.equal(toolRows[0].session, COMPOSER);
    assert.equal(toolRows[0].summary.trim(), 'Ran: npm test');
    const markerDir = path.join(state, 'cursor-dedup');
    const markers = fs.readdirSync(markerDir);
    assert.ok(markers.length);
    for (const file of markers) assert.equal(fs.statSync(path.join(markerDir, file)).size, 0);
    const replay = {
      hook_event_name: 'postToolUse', conversation_id: COMPOSER, cwd: repo,
      tool_name: 'Shell', tool_use_id: 'id-on-second-event', tool_input: { command: 'npm test' },
    };
    runBridgeCli('log-tool-use.sh', 10000, replay, env);
    assert.equal(readJsonl(path.join(dev, 'tool-use-log.jsonl')).length, 1);
    runBridgeCli('log-tool-use.sh', 10000, { ...replay, conversation_id: 'different-session' }, env);
    assert.equal(readJsonl(path.join(dev, 'tool-use-log.jsonl')).length, 2);
  });

  test('stop writes a Cursor turn_stop whose session is the composer id', t => {
    const tmp = makeScratch(t);
    const dev = path.join(tmp, 'dev');
    const state = path.join(tmp, 'state');
    const repo = path.join(tmp, 'cursor-stop-repo');
    fs.mkdirSync(dev, { recursive: true });
    fs.mkdirSync(state, { recursive: true });
    fs.mkdirSync(repo, { recursive: true });

    const env = buildIsolatedEnv(dev, state);
    const res = runBridgeCli('log-session-milestones.sh', 10000, {
      hook_event_name: 'stop',
      conversation_id: COMPOSER,
      cwd: repo,
      transcript_path: cursorTranscript(COMPOSER),
      model: 'grok-4.7',
    }, env);
    assert.deepEqual(res.parsed, {});

    const miles = readJsonl(path.join(dev, 'session-milestones.jsonl'));
    assert.equal(miles.length, 1);
    assert.equal(miles[0].milestone, 'turn_stop');
    assert.equal(miles[0].provider, 'cursor');
    assert.equal(miles[0].session_id, COMPOSER);
    assert.match(miles[0].description, /Cursor turn completed/);
  });

  test('sessionStart returns env and writes a Cursor session_start milestone', t => {
    const tmp = makeScratch(t);
    const dev = path.join(tmp, 'dev');
    const state = path.join(tmp, 'state');
    const repo = path.join(tmp, 'cursor-start-repo');
    fs.mkdirSync(dev, { recursive: true });
    fs.mkdirSync(state, { recursive: true });
    fs.mkdirSync(repo, { recursive: true });

    const env = buildIsolatedEnv(dev, state);
    const res = runBridgeCli('log-session-milestones.sh', 2000, {
      hook_event_name: 'sessionStart',
      conversation_id: COMPOSER,
      session_id: COMPOSER,
      cwd: repo,
      transcript_path: cursorTranscript(COMPOSER),
      model: 'grok-4.7',
    }, env);
    assert.deepEqual(res.parsed.env, {
      CARTOGRAPHER_SESSION_ID: COMPOSER,
      CARTOGRAPHER_PROVIDER: 'cursor',
    });

    const miles = readJsonl(path.join(dev, 'session-milestones.jsonl'));
    assert.equal(miles.length, 1);
    assert.equal(miles[0].milestone, 'session_start');
    assert.equal(miles[0].provider, 'cursor');
    assert.equal(miles[0].session_id, COMPOSER);
  });

  test('invalid stdin fails open with {}', async () => {
    const chunks = [];
    const code = await runBridgeMain(['log-tool-use.sh', '10000'], {
      stdinText: '{not-json',
      stdout: { write: (s) => chunks.push(s) },
      stderr: { write: () => {} },
      env: { ...process.env, CARTOGRAPHER_HOOK_ACTIVE: undefined },
    });
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(chunks.join('').trim()), {});
  });
});
