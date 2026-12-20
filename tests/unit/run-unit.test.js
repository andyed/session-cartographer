import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanEnv, unitTestFiles } from '../run-unit.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('npm test points at the runner CI uses', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.test, 'node tests/run-unit.mjs');
  for (const workflow of ['ci.yml', 'release.yml']) {
    const text = fs.readFileSync(path.join(ROOT, '.github', 'workflows', workflow), 'utf8');
    assert.match(text, /run: npm test\n/, `${workflow} runs npm test`);
    assert.doesNotMatch(text, /node --test tests\/unit\/\*\.test\.js/, `${workflow} has no second copy of the command`);
  }
});

test('the runner drops every inherited session id and keeps the rest', () => {
  const env = cleanEnv({
    CLAUDE_SESSION_ID: 'a', CLAUDE_CODE_SESSION_ID: 'b', CODEX_SESSION_ID: 'c',
    ANTIGRAVITY_CONVERSATION_ID: 'd', ANTIGRAVITY_AGENT: 'e', CURSOR_CONVERSATION_ID: 'g', CARTOGRAPHER_SESSION_ID: 'f',
    PATH: '/bin', CARTOGRAPHER_DEV_DIR: '/x',
  });
  assert.deepEqual(env, { PATH: '/bin', CARTOGRAPHER_DEV_DIR: '/x' });
});

test('the runner lists only *.test.js files, sorted, relative to the repo', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-unit-'));
  try {
    for (const name of ['b.test.js', 'a.test.js', 'helper.js', 'notes.md']) fs.writeFileSync(path.join(dir, name), '');
    fs.mkdirSync(path.join(dir, 'helpers'));
    assert.deepEqual(unitTestFiles(dir), [path.join('tests', 'unit', 'a.test.js'), path.join('tests', 'unit', 'b.test.js')]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // Independent count: the real listing matches a direct scan of tests/unit.
  const direct = fs.readdirSync(path.join(ROOT, 'tests', 'unit')).filter((n) => n.endsWith('.test.js')).length;
  assert.equal(unitTestFiles().length, direct);
  assert.ok(direct > 100);
});
