// Visits are later work, counted once per session, whatever checkout it ran in.
process.env.CARTOGRAPHER_SEMANTIC = '0';

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { CORPUS_ROOT } from '../../explorer/server/jsonl.js';
import { DAY_MS, activation, collectVisits, entitiesOf, fileKey, mentionIndex, urlKey } from '../../scripts/build-frecency.js';

const NOW = Date.parse('2026-10-01T00:00:00Z');
const at = (days) => new Date(NOW - days * DAY_MS).toISOString();
const edit = (session_id, file, days, extra = {}) => ({
  type: 'tool_file_edit', session_id, project: 'app', cwd: path.join(CORPUS_ROOT, 'app'),
  timestamp: at(days), summary: `Modified: ${file}`, ...extra,
});
const APP = path.join(CORPUS_ROOT, 'app');
const collect = (events) => collectVisits(events, { owners: new Set(['me']) });

test('one file has one key across worktrees and relative paths', () => {
  const event = { project: 'app', cwd: APP };
  const want = 'file:app/src/wave.js';
  assert.equal(fileKey(path.join(APP, 'src/wave.js'), event), want);
  assert.equal(fileKey('src/wave.js', event), want);
  assert.equal(fileKey(path.join(CORPUS_ROOT, 'worktrees/app-fix/src/wave.js'), event), want);
  assert.equal(fileKey(path.join(APP, '.claude/worktrees/x/src/wave.js'), event), want);
});

test('shell text, chores and scratch files are not entities', () => {
  const event = { project: 'app', cwd: APP };
  for (const p of ['Math.max', '0.5', 'errors.push', 'package-lock.json', 'CHANGELOG.md', 'roadmap.toml', '/private/tmp/x/run.js']) {
    assert.equal(fileKey(p, event), '', p);
  }
  assert.equal(urlKey('http://localhost:2527/memory'), '');
  assert.equal(urlKey('https://www.example.org/paper/'), 'url:example.org/paper');
});

test('forty edits in one session are one visit, and a record is not a return to itself', () => {
  const visits = collect([
    ...Array.from({ length: 40 }, (_, i) => edit('s1', 'src/wave.js', 90 - i / 100)),
    edit('s2', 'src/wave.js', 60),
  ]).get('file:app/src/wave.js');
  assert.equal(visits.length, 2);
  assert.equal(activation(visits, NOW).count, 2);
  assert.equal(activation(visits, NOW, { except: 's1' }).count, 1);
  assert.equal(activation(visits, NOW - 70 * DAY_MS).count, 1, 'a visit after the moment asked about does not count');
  assert.equal(activation(visits, NOW - 200 * DAY_MS), null);
  const expected = Math.log((90 - 0.39) ** -0.5 + 60 ** -0.5);
  assert.ok(Math.abs(activation(visits, NOW).value - expected) < 1e-3);
});

test('unresolved sessions and imported strangers are not visits; hubs are dropped', () => {
  assert.equal(collect([edit('unknown', 'src/a.js', 5), edit('', 'src/a.js', 5)]).size, 0);
  const events = [];
  for (let i = 0; i < 20; i += 1) events.push(edit(`s${i}`, 'src/main.js', i + 1), edit(`s${i}`, `src/leaf-${i}.js`, i + 1));
  const visits = collect(events);
  assert.equal(visits.has('file:app/src/main.js'), false, 'every session touched it');
  assert.ok(visits.has('file:app/src/leaf-3.js'));
});

test('a mention needs a basename only one visited file has', () => {
  const visits = collect([edit('s1', 'src/wave.js', 3), edit('s1', 'a/index.html', 3), edit('s1', 'b/index.html', 3)]);
  const mentions = mentionIndex(visits);
  assert.deepEqual(mentions('fixed the lip in wave.js and index.html'), ['file:app/src/wave.js']);
  assert.deepEqual(entitiesOf({ type: 'git_commit', url: 'https://example.org/c/1' }), []);
});
