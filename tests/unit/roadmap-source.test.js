import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OFFLINE_INDEX_ENV } from './helpers/offline-index.js';
import { loadProjectRoadmap, syncRoadmaps } from '../../scripts/roadmap-source.js';

Object.assign(process.env, OFFLINE_INDEX_ENV);
const SCRIPT = fileURLToPath(new URL('../../scripts/roadmap-source.js', import.meta.url));

test('loadProjectRoadmap parses roadmap.toml and sibling roadmap.archive.toml with exact file#Lstart-Lend locales', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-roadmap-'));
  const repo = path.join(root, 'widget');
  fs.mkdirSync(repo, { recursive: true });
  try {
    fs.writeFileSync(path.join(repo, 'roadmap.toml'), [
      'schema = 1',
      '[roadmap]',
      'id = "widget"',
      'title = "Widget"',
      'current_phase = "v1"',
      '[[phase]]',
      'id = "v1"',
      'title = "1.0"',
      '[[area]]',
      'id = "core"',
      'title = "Core"',
      '[item.export-csv]',
      'area = "core"',
      'kind = "feature"',
      'phase = "v1"',
      'title = "Export table rows as CSV"',
      'asked = "Can we export visible rows?"',
      'notes = """\\',
      'Keep [item.fake] inside multiline text without ',
      'breaking the span.\\',
      '"""',
      'done_when = [',
      '  { id = "header", text = "Header matches columns" },',
      ']',
      '',
    ].join('\n'));

    fs.writeFileSync(path.join(repo, 'roadmap.archive.toml'), [
      'schema = 1',
      '[item.init-repo]',
      'area = "core"',
      'title = "Initialize repository"',
      'closed = { resolution = "done", at = 2026-11-01, by = "owner" }',
      '',
    ].join('\n'));

    const loaded = loadProjectRoadmap(repo);
    assert.ok(loaded);
    assert.equal(loaded.records.length, 2);

    const openRec = loaded.records.find((r) => r.id === 'export-csv');
    assert.equal(openRec.row.roadmap_state, 'Open');
    assert.equal(openRec.row.roadmap_stage, 'placed');
    assert.equal(openRec.locale.rel_file, 'roadmap.toml');
    assert.equal(openRec.locale.start_line, 12);
    assert.equal(openRec.locale.end_line, 24);
    assert.match(openRec.row.deeplink, /^file:\/\/.*\/widget\/roadmap\.toml#L12-L24$/);
    assert.match(openRec.row.summary, /locale: roadmap\.toml#L12-L24/);
    assert.match(openRec.row.description, /Keep \[item\.fake\] inside multiline text/);

    const closedRec = loaded.records.find((r) => r.id === 'init-repo');
    assert.equal(closedRec.row.roadmap_state, 'Closed: done');
    assert.equal(closedRec.row.roadmap_stage, 'shipped');
    assert.equal(closedRec.locale.rel_file, 'roadmap.archive.toml');
    assert.equal(closedRec.locale.start_line, 2);
    assert.equal(closedRec.locale.end_line, 5);
    assert.equal(closedRec.row.salience, 0.45);

    const stateFile = path.join(root, '.carto', 'roadmap-state.json');
    const logFile = path.join(root, 'session-milestones.jsonl');
    const first = syncRoadmaps({ devRoot: root, stateFile, logFile, indexer: null, write: true, semantic: false });
    assert.equal(first.rows_written, 2);
    const writtenRows = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(writtenRows.length, 2);
    assert.match(writtenRows[0].deeplink, /^file:\/\/.*#L\d+-L\d+$/);

    const second = syncRoadmaps({ devRoot: root, stateFile, logFile, indexer: null, write: true, semantic: false });
    assert.equal(second.rows_written, 0);

    const located = spawnSync(process.execPath, [SCRIPT, '--locate', repo, 'init-repo'], {
      encoding: 'utf8',
      env: { ...process.env, ...OFFLINE_INDEX_ENV },
    });
    assert.equal(located.status, 0);
    assert.match(located.stdout, /^roadmap\.archive\.toml#L2-L5\tfile:\/\/.*\/roadmap\.archive\.toml#L2-L5$/m);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
