import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { OFFLINE_INDEX_ENV } from './helpers/offline-index.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const HOOK = path.join(ROOT, 'plugins/session-cartographer/hooks/surface-turbo-on-start.sh');

function runHook(root, enabled, envOverrides = {}) {
  const config = path.join(root, 'config.json');
  fs.writeFileSync(config, `${JSON.stringify({
    version: 1,
    turbo: { enabled, auto_start: true },
  })}\n`);
  const payload = {
    hook_event_name: 'SessionStart',
    source: 'startup',
    session_id: 'session-awareness-test',
    transcript_path: '/Users/test/.codex/sessions/2026/08/30/test.jsonl',
    cwd: root,
    turn_id: 'turn-codex',
  };
  return spawnSync('bash', [HOOK], {
    cwd: ROOT,
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: {
      ...process.env,
      ...OFFLINE_INDEX_ENV,
      CARTOGRAPHER_CONFIG: config,
      // Keeps the agents' real plugin copies out of the notice under test.
      CARTOGRAPHER_AGENT_HOME: root,
      CARTOGRAPHER_DEV_DIR: path.join(root, 'dev'),
      ...envOverrides,
    },
  });
}

test('active Turbo injects targeted recall guidance and one exposure receipt', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-turbo-awareness-'));
  try {
    const first = runHook(root, true);
    assert.equal(first.status, 0, first.stderr);
    const output = JSON.parse(first.stdout);
    const context = output.hookSpecificOutput.additionalContext;
    assert.equal(output.hookSpecificOutput.hookEventName, 'SessionStart');
    assert.match(context, /Turbo active/);
    assert.match(context, /remember skill/);
    assert.doesNotMatch(context, /focus/);
    assert.match(context, /self-contained/);

    const second = runHook(root, true);
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /Turbo active/,
      'resume-like reinjection should retain awareness context');

    const receipts = fs.readFileSync(path.join(root, 'dev/.carto/turbo-awareness.jsonl'), 'utf8')
      .trim().split('\n').map(JSON.parse);
    assert.equal(receipts.length, 1, 'one session must contribute one exposure denominator');
    assert.equal(receipts[0].session_id, 'session-awareness-test');
    assert.equal(receipts[0].provider, 'codex');
    assert.equal(receipts[0].activation_source, 'shared_config');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('disabled or explicitly bypassed Turbo injects no awareness context', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-turbo-awareness-off-'));
  try {
    const disabled = runHook(root, false);
    assert.equal(disabled.status, 0, disabled.stderr);
    assert.equal(disabled.stdout, '');

    const bypassed = runHook(root, true, { CARTOGRAPHER_TURBO: '0' });
    assert.equal(bypassed.status, 0, bypassed.stderr);
    assert.equal(bypassed.stdout, '');
    assert.equal(fs.existsSync(path.join(root, 'dev/.carto/turbo-awareness.jsonl')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a copy of the plugin that is out of step is named in the session-start context, once it exists', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-turbo-awareness-skew-'));
  try {
    const first = runHook(root, true);
    assert.equal(first.status, 0, first.stderr);
    assert.doesNotMatch(JSON.parse(first.stdout).hookSpecificOutput.additionalContext, /out of step/,
      'one copy is never out of step with itself');
    // The hook is what lists a copy: the session it starts is real use.
    const registry = fs.readdirSync(root, { recursive: true }).find((name) => String(name).endsWith('installs.json'));
    assert.ok(registry, 'the hook records the copy that ran it');
    const file = path.join(root, String(registry));
    const recorded = JSON.parse(fs.readFileSync(file, 'utf8'));
    const roots = Object.keys(recorded.installs);
    assert.equal(roots.length, 1);
    assert.ok(fs.existsSync(path.join(roots[0], 'scripts', 'cartographer-turbo.js')),
      'the recorded root is the copy whose controller the hook ran');

    // Another agent's older copy, as its own session start would have recorded it.
    const other = path.join(root, '.gemini', 'config', 'plugins', 'session-cartographer');
    fs.mkdirSync(path.join(other, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(other, 'package.json'), JSON.stringify({ version: '0.0.1' }));
    fs.writeFileSync(path.join(other, 'scripts', 'cartographer-turbo.js'), '// older\n');
    recorded.installs[other] = { version: '0.0.1', build: 'stale', agents: ['antigravity'], last_seen: new Date().toISOString() };
    fs.writeFileSync(file, JSON.stringify(recorded));

    const second = runHook(root, true);
    assert.equal(second.status, 0, second.stderr);
    const context = JSON.parse(second.stdout).hookSpecificOutput.additionalContext;
    assert.match(context, /Turbo active/);
    assert.match(context, /Antigravity's copy is 0\.0\.1/);
    assert.match(context, /Tell the user once\./);

    fs.rmSync(other, { recursive: true });
    const third = runHook(root, true);
    assert.doesNotMatch(JSON.parse(third.stdout).hookSpecificOutput.additionalContext, /out of step/,
      'the notice ends when the lagging copy is gone');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
