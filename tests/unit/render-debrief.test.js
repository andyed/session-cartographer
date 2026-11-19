import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderDebrief } from '../../scripts/render-debrief.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT = path.join(ROOT, 'scripts', 'render-debrief.js');

const wrapup = (extra = {}) => ({
  event_id: 'evt-debrief1',
  timestamp: '2026-11-18T20:00:00Z',
  milestone: 'session_wrapup',
  session_id: 'sess-1',
  provider: 'claude',
  project: 'alpha',
  git_branch: 'feat/x',
  description: 'Shipped the retry budget.',
  ...extra,
});

test('sections follow the debrief order and empty ones are left out', () => {
  const lines = renderDebrief(wrapup({
    decisions: ['Keep the cursor — Andy; a1b2c3d'],
    unresolved: ['Rerun the parity suite'],
    gotchas: [],
    open_questions: ['Retire the legacy path?'],
    window: { start: '2026-11-18T18:00:00Z', end: '2026-11-18T20:00:00Z' },
  }));
  const headings = lines.filter((line) => line.startsWith('## '));
  assert.deepEqual(headings, ['## Did', '## Decided', '## Next', '## Open questions']);
  assert.ok(lines.includes('session: sess-1'));
  assert.ok(lines.includes('harness: claude'));
  assert.ok(lines.includes('window: 2026-11-18T18:00:00Z → 2026-11-18T20:00:00Z'));
});

test('an over-long record is cut to 40 lines and the cut is counted', () => {
  const many = (prefix, n) => Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`);
  const lines = renderDebrief(wrapup({
    decisions: many('decision', 6),
    unresolved: many('next', 30),
    gotchas: many('gotcha', 4),
  }));
  assert.ok(lines.length <= 40, `${lines.length} lines`);
  assert.ok(lines.includes('- decision 6'), 'shorter sections are left whole');
  const cut = lines.find((line) => line.startsWith('- … '));
  assert.match(cut, /^- … \d+ more \(\/remember --get evt-debrief1\)$/);
  const shownNext = lines.filter((line) => /^- next \d+$/.test(line)).length;
  assert.equal(shownNext + Number(cut.match(/(\d+) more/)[1]), 30);
});

test('the CLI renders the newest wrapup of a session from the milestone log', () => {
  const dev = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-debrief-'));
  try {
    fs.writeFileSync(path.join(dev, 'session-milestones.jsonl'), [
      wrapup({ event_id: 'evt-old', timestamp: '2026-11-18T10:00:00Z', description: 'Older.' }),
      wrapup({ event_id: 'evt-new', description: 'Newer.' }),
      { event_id: 'evt-x', milestone: 'compaction_auto', session_id: 'sess-1', timestamp: '2026-11-18T21:00:00Z' },
    ].map((row) => JSON.stringify(row)).join('\n') + '\n');
    const out = execFileSync('node', [SCRIPT, '--session', 'sess-1'], {
      encoding: 'utf8', env: { ...process.env, CARTOGRAPHER_DEV_DIR: dev },
    });
    assert.match(out, /^event: evt-new$/m);
    assert.match(out, /^Newer\.$/m);
  } finally { fs.rmSync(dev, { recursive: true, force: true }); }
});
