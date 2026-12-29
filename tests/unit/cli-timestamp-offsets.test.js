// The portable CLI must place a timestamp, and a --since/--before bound, at the
// instant it names. Both of its parsers dropped the zone: a "-07:00" row sat
// seven hours early, and a "Z" bound was answered in local time. The API path
// parses both, so the same windowed question had two answers.
//
// TZ is pinned away from UTC. In UTC the bound defects are invisible.
process.env.CARTOGRAPHER_SEMANTIC = '0';
process.env.TZ = 'America/Los_Angeles';

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTimeArg } from '../../explorer/server/search.js';
import { OFFLINE_INDEX_ENV } from './helpers/offline-index.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const SEARCH = join(ROOT, 'scripts/cartographer-search.sh');
const source = readFileSync(SEARCH, 'utf8');

const STAMPS = [
  '2026-04-03T20:00:00Z', '2026-04-03T20:00:00.123Z', '2026-04-03T20:00:00',
  '2026-04-03T20:00:00-07:00', '2026-04-03T20:00:00-0800', '2026-04-03T02:00:00+05:30',
  '2026-04-03T20:00:00.5+09:00', '2028-03-01T01:00:00+03:00', '2026-01-01T00:30:00+01:00',
];

// Run one ts_to_epoch definition by itself. `src` is the file it came from.
function awkEpochs(src) {
  const start = src.search(/^ *function ts_to_epoch\(/m);
  const body = src.slice(start).match(/^( *)function[\s\S]*?\n\1}/)[0];
  const out = execFileSync('awk', [`${body}\n{ print ts_to_epoch($0) }`], {
    input: `${STAMPS.join('\n')}\n`, encoding: 'utf8',
  });
  return out.trim().split('\n').map(Number);
}

test('both awk parsers place an offset timestamp at its instant, to the minute', () => {
  const expected = STAMPS.map((s) => {
    const ms = Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(s) ? s : `${s}Z`);
    return Math.floor(ms / 60000) * 60;
  });
  assert.ok(new Set(expected).size > 5, 'the fixture must hold distinct instants');
  assert.deepEqual(awkEpochs(readFileSync(join(ROOT, 'scripts/bm25-search.awk'), 'utf8')), expected);
  assert.deepEqual(awkEpochs(source), expected, 'the two copies must agree on every boundary');
});

test('the CLI reads an absolute bound as the API does', () => {
  const fn = source.match(/^parse_time_arg\(\) \{[\s\S]*?\n\}/m)[0];
  for (const arg of [
    '2026-04-01', '2026-04-01T12:00:00', '2026-04-01T12:00', '2026-04-01T12:00:00Z',
    '2026-04-01T12:00:00.250Z', '2026-04-01T12:00Z', '2026-04-01T12:00:00+09:00',
    '2026-12-08T08:09:00-08:00', '2026-04-01 12:00:00',
  ]) {
    const cli = execFileSync('bash', ['-c', `${fn}\nparse_time_arg "$1"`, '_', arg], { encoding: 'utf8' }).trim();
    assert.equal(Number(cli), Math.floor(parseTimeArg(arg) / 1000), arg);
  }
});

test('an unparseable bound is refused, not guessed', () => {
  const fn = source.match(/^parse_time_arg\(\) \{[\s\S]*?\n\}/m)[0];
  for (const arg of ['2026-04-01Tnoon', '2026-13-45', '2026-04-01T25:00:00Z']) {
    const cli = execFileSync('bash', ['-c', `${fn}\nparse_time_arg "$1"`, '_', arg], { encoding: 'utf8' }).trim();
    assert.equal(cli, '', arg);
  }
});

test('a windowed search keeps the rows inside the window and only those', () => {
  const dir = mkdtempSync(join(tmpdir(), 'carto-offsets-'));
  try {
    const row = (id, timestamp, summary = 'offsetprobe token') =>
      JSON.stringify({ event_id: id, timestamp, type: 'tool_bash', project: 'p', summary });
    writeFileSync(join(dir, 'changelog.jsonl'), `${[
      row('evt-inside-west', '2026-04-03T20:00:00-07:00'), // 04-04T03:00Z
      row('evt-inside-utc', '2026-04-04T01:00:00Z'),
      row('evt-outside-east', '2026-04-04T05:00:00+09:00'), // 04-03T20:00Z
      row('evt-outside-late', '2026-04-04T00:00:00-07:00'), // 04-04T07:00Z
      ...Array.from({ length: 12 }, (_, i) => row(`evt-filler-${i}`, '2026-04-04T01:30:00Z', `unrelated chore ${i}`)),
    ].join('\n')}\n`);
    for (const name of ['session-milestones', 'research-log', 'tool-use-log']) writeFileSync(join(dir, `${name}.jsonl`), '');
    const env = { ...process.env, ...OFFLINE_INDEX_ENV,
      CARTOGRAPHER_DEV_DIR: dir, CARTOGRAPHER_TURBO: '0', CARTOGRAPHER_SEMANTIC: '0',
      CARTOGRAPHER_SERVED_LOG: join(dir, 'served.jsonl'), CARTOGRAPHER_SEARCH_CALL_LOG: join(dir, 'calls.jsonl'),
      CARTOGRAPHER_ACCESS_LEDGER: join(dir, 'ledger.jsonl'), CARTOGRAPHER_CONFIG: join(dir, 'config.json'),
      CARTOGRAPHER_TRANSCRIPTS_DIR: join(dir, 'none'), CARTOGRAPHER_CODEX_TRANSCRIPTS_DIR: join(dir, 'none'),
      CARTOGRAPHER_CODEX_ARCHIVED_DIR: join(dir, 'none') };
    for (const key of ['CARTOGRAPHER_SESSION_ID', 'CLAUDE_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CODEX_SESSION_ID',
      'ANTIGRAVITY_CONVERSATION_ID', 'CURSOR_CONVERSATION_ID']) delete env[key];
    const out = execFileSync('bash', [SEARCH, 'offsetprobe', '--format', 'jsonl',
      '--since', '2026-04-04T00:00:00Z', '--before', '2026-04-04T06:00:00Z'], { env, encoding: 'utf8' });
    const ids = out.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l).event_id).sort();
    assert.deepEqual(ids, ['evt-inside-utc', 'evt-inside-west']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
