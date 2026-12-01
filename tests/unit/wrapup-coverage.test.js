import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const COVERAGE = path.join(ROOT, 'scripts', 'wrapup-coverage.js');
const NOW = '2026-08-30T20:00:00.000Z';

const event = (event_id, session_id, timestamp, type, extra = {}) => ({
  event_id,
  session_id,
  timestamp,
  type,
  provider: 'codex',
  project: 'fixture',
  ...extra,
});

function fixture() {
  const dev = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-wrapup-coverage-'));
  const changelog = [
    event('evt-pending-edit', 'session-pending', '2026-08-30T10:00:00Z', 'tool_file_edit'),
    event('evt-pending-end', 'session-pending', '2026-08-30T10:05:00Z', 'milestone_session_end_other', { provider: 'claude' }),

    event('evt-wrapped-edit', 'session-wrapped', '2026-08-30T19:00:00Z', 'tool_file_edit'),

    event('evt-stale-edit', 'session-stale', '2026-08-28T10:00:00Z', 'tool_file_edit'),
    event('evt-stale-stop', 'session-stale', '2026-08-28T10:05:00Z', 'milestone_turn_stop'),

    event('evt-trivial-1', 'session-trivial', '2026-08-27T10:00:00Z', 'tool_bash'),
    event('evt-trivial-2', 'session-trivial', '2026-08-27T10:02:00Z', 'milestone_turn_stop'),

    ...Array.from({ length: 25 }, (_, index) => event(
      `evt-active-${index}`,
      'session-active',
      `2026-08-30T19:${String(index).padStart(2, '0')}:00Z`,
      'tool_bash',
    )),
  ];
  const milestones = [
    // Same id as the changelog mirror: coverage must merge, not double count.
    {
      event_id: 'evt-pending-end',
      session_id: 'session-pending',
      timestamp: '2026-08-30T10:05:00Z',
      milestone: 'session_end_other',
      provider: 'claude',
      project: 'fixture',
    },
    {
      event_id: 'evt-wrapped-synthesis',
      session_id: 'session-wrapped',
      timestamp: '2026-08-30T19:05:00Z',
      milestone: 'session_wrapup',
      provider: 'codex',
      project: 'fixture',
      description: 'Authored strategic context.',
    },
  ];
  fs.writeFileSync(path.join(dev, 'changelog.jsonl'), `${changelog.map(JSON.stringify).join('\n')}\n`);
  fs.writeFileSync(path.join(dev, 'session-milestones.jsonl'), `${milestones.map(JSON.stringify).join('\n')}\n`);
  return dev;
}

function report(dev, extraArgs = []) {
  return JSON.parse(execFileSync('node', [COVERAGE, '--json', '--now', NOW, ...extraArgs], {
    encoding: 'utf8',
    env: { ...process.env, CARTOGRAPHER_DEV_DIR: dev },
  }));
}

test('coverage denominator is completed or stale material sessions, not every session', () => {
  const result = report(fixture());
  assert.deepEqual(result.coverage, {
    observed_sessions: 5,
    material_sessions: 3,
    wrapped: 1,
    pending: 2,
    in_progress_material: 1,
    trivial: 1,
    rewrap: 0,
    wrapups_without_window: 1,
    percent: 33,
  });
  assert.deepEqual(result.pending.map((row) => row.session_id).sort(), [
    'session-pending',
    'session-stale',
  ]);
});

test('explicit lifecycle end and stale Codex activity both make material sessions eligible', () => {
  const result = report(fixture());
  const pending = Object.fromEntries(result.pending.map((row) => [row.session_id, row]));
  assert.equal(pending['session-pending'].explicit_end, true);
  assert.equal(pending['session-pending'].event_count, 2, 'mirrored lifecycle event is de-duplicated');
  assert.equal(pending['session-stale'].explicit_end, false);
  assert.equal(pending['session-stale'].stale, true);
});

test('a current material session is visible but excluded from wrapup coverage', () => {
  const result = report(fixture(), ['--session', 'session-active']);
  assert.equal(result.sessions[0].status, 'in_progress');
  assert.equal(result.sessions[0].material, true);
  assert.equal(result.coverage.material_sessions, 0);
  assert.equal(result.coverage.in_progress_material, 1);
});

// A wrapup covers the window it records, not the whole session. The fixture
// session is wrapped at 10:30 and keeps working; coverage must notice the tail.
function windowFixture({ window, tail }) {
  const dev = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-wrapup-window-'));
  const changelog = [
    event('evt-w-edit', 'session-w', '2026-08-29T10:00:00Z', 'tool_file_edit'),
    ...tail.map(([id, ts, type]) => event(id, 'session-w', ts, type)),
  ];
  const milestones = [{
    event_id: 'evt-w-wrapup',
    session_id: 'session-w',
    timestamp: '2026-08-29T10:30:00Z',
    milestone: 'session_wrapup',
    provider: 'codex',
    project: 'fixture',
    description: 'Wrapped mid-session.',
    ...(window ? { window } : {}),
  }];
  fs.writeFileSync(path.join(dev, 'changelog.jsonl'), `${changelog.map(JSON.stringify).join('\n')}\n`);
  fs.writeFileSync(path.join(dev, 'session-milestones.jsonl'), `${milestones.map(JSON.stringify).join('\n')}\n`);
  return dev;
}

test('material work after a wrapup window reopens the session for a rewrap', () => {
  const dev = windowFixture({
    window: { start: '2026-08-29T10:00:00Z', end: '2026-08-29T10:30:00Z' },
    tail: [['evt-w-commit', '2026-08-29T14:00:00Z', 'git_commit']],
  });
  const row = report(dev, ['--session', 'session-w']).sessions[0];
  assert.equal(row.status, 'pending');
  assert.equal(row.rewrap, true);
  assert.equal(row.covered_until, '2026-08-29T10:30:00.000Z');
  assert.deepEqual(row.uncovered_reasons, ['commit']);
  assert.equal(row.legacy_window, false);
});

test('events inside the grace period belong to the wrapup, not after it', () => {
  const dev = windowFixture({
    window: { start: '2026-08-29T10:00:00Z', end: '2026-08-29T10:30:00Z' },
    tail: [['evt-w-memory', '2026-08-29T10:36:00Z', 'tool_file_edit']],
  });
  const row = report(dev, ['--session', 'session-w']).sessions[0];
  assert.equal(row.status, 'wrapped');
  assert.equal(row.rewrap, false);
  assert.equal(row.uncovered_events, 0);
});

test('a recorded window end wins over the row timestamp', () => {
  // A wrapup written late (a retro synthesis) carries a timestamp after work it
  // never read. Its window says where its reading stopped.
  const dev = windowFixture({
    window: { start: '2026-08-29T09:00:00Z', end: '2026-08-29T10:05:00Z' },
    tail: [['evt-w-commit', '2026-08-29T10:25:00Z', 'git_commit']],
  });
  const row = report(dev, ['--session', 'session-w']).sessions[0];
  assert.equal(row.rewrap, true, 'commit at 10:25 is after window end 10:05 + 15m grace');
});

test('a wrapup without a window falls back to its timestamp and is counted as legacy', () => {
  const dev = windowFixture({
    tail: [['evt-w-commit', '2026-08-29T10:25:00Z', 'git_commit']],
  });
  const result = report(dev, ['--session', 'session-w']);
  assert.equal(result.sessions[0].legacy_window, true);
  assert.equal(result.sessions[0].status, 'wrapped', 'the 10:25 commit precedes the 10:30 row timestamp');
  assert.equal(result.coverage.wrapups_without_window, 1);
});
