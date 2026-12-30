/**
 * retro-index.sh sends only the turns the index does not already hold.
 *
 * The checkpoint is a transcript mtime, so one added turn used to resend the
 * whole session: 2,637 turns in 16.5 minutes on 2026-12-30, 1,115 of them for
 * a session that had gained one. Every case here reads what reached the
 * indexer, not what the script said about it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { heldRows } from '../../scripts/turn-ledger.js';
import { OFFLINE_INDEX_ENV } from './helpers/offline-index.js';
import { withoutTrialGates } from './helpers/trial-gates.js';

const SCRIPT = fileURLToPath(new URL('../../scripts/retro-index.sh', import.meta.url));
const LEDGER_SCRIPT = fileURLToPath(new URL('../../scripts/turn-ledger.js', import.meta.url));
const SID = '5f0c2a52-7d8e-4a51-9f6d-0d6f6b1f7c11';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-turn-ledger-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dev = path.join(dir, 'dev');
  const store = path.join(dir, 'claude', 'widget-web');
  fs.mkdirSync(path.join(dev, '.carto'), { recursive: true });
  fs.mkdirSync(store, { recursive: true });
  const transcript = path.join(store, `${SID}.jsonl`);
  const progress = path.join(dev, '.carto', 'retro-index-progress');
  // One other session is checkpointed, as in any store past its first run.
  fs.writeFileSync(progress, 'claude some-other-session 1 widget-web\n');

  // Accepts a turn unless its text says otherwise. KILL stops the whole run
  // the way a closed session does, with no trap or cleanup.
  const sentFile = path.join(dir, 'sent');
  const indexer = path.join(dir, 'indexer.sh');
  fs.writeFileSync(indexer, [
    '#!/usr/bin/env bash',
    'row=$(cat)',
    '[ -n "$FAIL_ON" ] && case "$row" in *"$FAIL_ON"*) exit 75 ;; esac',
    '[ -n "$KILL_ON" ] && case "$row" in *"$KILL_ON"*) kill -9 "$PPID"; exit 1 ;; esac',
    'printf "%s\\n" "$row" >> "$SENT"',
    '',
  ].join('\n'), { mode: 0o755 });

  const env = {
    ...withoutTrialGates(process.env), ...OFFLINE_INDEX_ENV,
    CARTOGRAPHER_DEV_DIR: dev, CARTOGRAPHER_CLAUDE_TRANSCRIPTS_DIR: path.join(dir, 'claude'),
    CARTOGRAPHER_INDEXER: indexer, SENT: sentFile,
  };
  let clock = 1_790_000_000;
  /** Each argument is one turn: a user text, or [user text, assistant text]. */
  const write = (...turns) => {
    const rows = turns.flatMap((turn, i) => {
      const [user, reply] = [turn].flat();
      const timestamp = new Date(Date.UTC(2026, 11, 30, 10, i)).toISOString();
      return [
        { type: 'user', timestamp, message: { role: 'user', content: user } },
        ...(reply ? [{ type: 'assistant', timestamp, message: { role: 'assistant', content: [{ type: 'text', text: reply }] } }] : []),
      ];
    });
    fs.writeFileSync(transcript, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    clock += 60;
    fs.utimesSync(transcript, clock, clock);
  };
  /** Runs once and returns the turns that reached the indexer in this run. */
  const run = (args = [], extra = {}) => {
    fs.rmSync(sentFile, { force: true });
    const result = spawnSync('bash', [SCRIPT, '--provider', 'claude', ...args], { env: { ...env, ...extra }, encoding: 'utf8' });
    const rows = fs.existsSync(sentFile) ? fs.readFileSync(sentFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
    return { ...result, rows, sent: rows.map((row) => row.turn_idx) };
  };
  const ledger = path.join(dev, '.carto', 'retro-index-turns', `claude-${SID}.tsv`);
  return { dir, transcript, progress, ledger, write, run };
}

test('an added turn sends that turn and the grown one before it, nothing else', (t) => {
  const f = fixture(t);
  f.write('one', 'two', 'three');
  assert.deepEqual(f.run().sent, [1, 2, 3]);

  f.write('one', 'two', ['three', 'a reply that arrived later'], 'four');
  const grown = f.run();
  assert.deepEqual(grown.sent, [3, 4]);
  assert.match(grown.rows[0].summary, /arrived later/);
  assert.match(grown.stdout, /Backfilled 2 turns; .*; 2 unchanged turn\(s\) not resent/);

  f.write('one', 'two', ['three', 'a reply that arrived later'], 'four', 'five');
  assert.deepEqual(f.run().sent, [5], 'a final turn that did not grow is not resent');
});

test('an unchanged session sends nothing, whether or not its mtime moved', (t) => {
  const f = fixture(t);
  f.write('one', 'two');
  f.run();
  assert.deepEqual(f.run().sent, []);
  f.write('one', 'two');
  const touched = f.run();
  assert.equal(touched.status, 0, touched.stderr);
  assert.deepEqual(touched.sent, []);
  assert.match(touched.stdout, /2 unchanged turn\(s\) not resent/);
});

test('a failed turn is sent again by the next run, and only that turn', (t) => {
  const f = fixture(t);
  f.write('one', 'two BROKEN', 'three');
  const failed = f.run([], { FAIL_ON: 'BROKEN' });
  assert.notEqual(failed.status, 0);
  assert.deepEqual(failed.sent, [1, 3]);
  assert.doesNotMatch(fs.readFileSync(f.progress, 'utf8'), new RegExp(SID));
  assert.deepEqual(f.run().sent, [2]);
  assert.match(fs.readFileSync(f.progress, 'utf8'), new RegExp(SID));
});

test('a killed run resumes at the turn it died on', (t) => {
  const f = fixture(t);
  f.write('one', 'two', 'three DEADLY', 'four');
  const killed = f.run([], { KILL_ON: 'DEADLY' });
  assert.equal(killed.signal, 'SIGKILL');
  assert.deepEqual(killed.sent, [1, 2]);
  assert.deepEqual(f.run().sent, [3, 4]);
});

test('a grown turn whose resend failed is not taken for a rewrite later', (t) => {
  const f = fixture(t);
  f.write('one', 'two', 'three');
  f.run();
  f.write('one', 'two', ['three', 'LATE'], 'four');
  assert.deepEqual(f.run([], { FAIL_ON: 'LATE' }).sent, [4]);
  assert.deepEqual(f.run().sent, [3]);
});

test('a transcript that shrank or was rewritten is sent whole', (t) => {
  const f = fixture(t);
  f.write('one', 'two', 'three');
  f.run();
  f.write('one', 'two');
  assert.deepEqual(f.run().sent, [1, 2]);
  f.write('one, reworded', 'two');
  assert.deepEqual(f.run().sent, [1, 2]);
});

test('--fresh and a deleted progress file both send every turn', (t) => {
  const f = fixture(t);
  f.write('one', 'two');
  f.run();
  assert.deepEqual(f.run(['--fresh']).sent, [1, 2]);
  fs.rmSync(f.progress);
  assert.deepEqual(f.run().sent, [1, 2]);
});

test('a torn record row costs one resend', (t) => {
  const f = fixture(t);
  f.write('one', 'two', 'three');
  f.run();
  fs.writeFileSync(f.ledger, fs.readFileSync(f.ledger, 'utf8').slice(0, -10));
  f.write('one', 'two', 'three', 'four');
  assert.deepEqual(f.run().sent, [3, 4]);
});

test('without a planner every turn is sent and the session still checkpoints', (t) => {
  const f = fixture(t);
  f.write('one', 'two');
  f.run();
  const bin = path.join(f.dir, 'bin');
  fs.mkdirSync(bin);
  // Exits 0 having written nothing: must not read as "nothing to send".
  fs.writeFileSync(path.join(bin, 'node'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  f.write('one', 'two', 'three');
  const run = f.run([], { PATH: `${bin}${path.delimiter}${process.env.PATH}` });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.sent, [1, 2, 3]);
});

test('quotes, backslashes and accents reach the indexer intact', (t) => {
  const f = fixture(t);
  f.write('before after \\ "quoted" é', 'two');
  const { rows } = f.run();
  assert.equal(rows.length, 2);
  assert.match(rows[0].summary, /before after \\ "quoted" é/);
});

// Asked of the planner, not of a whole run: the turn grouper blanks control
// characters, and U+2028 is one on Linux but not on macOS.
test('the planner passes payload bytes through, line separators included', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-turn-plan-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const turns = path.join(dir, 'turns.jsonl');
  const payloads = ['a\u2028b\u2029c é', 'two'].map((summary, i) => JSON.stringify({ event_id: `turn-${i}`, summary }));
  assert.ok(payloads[0].includes('\u2028'), 'the separator is unescaped in the payload');
  fs.writeFileSync(turns, payloads.join('\n') + '\n');
  const result = spawnSync(process.execPath, [LEDGER_SCRIPT, 'plan', turns, path.join(dir, 'ledger.tsv')], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const rows = result.stdout.trimEnd().split('\n').map((row) => row.split('\t'));
  assert.deepEqual(rows.slice(0, 2).map(([id, , payload]) => [id, payload]), [['turn-0', payloads[0]], ['turn-1', payloads[1]]]);
  assert.deepEqual(rows[2], ['#end', '2']);
});

test('a repeated event id is judged by its last payload', () => {
  const turns = [{ id: 'a', hash: '1' }, { id: 'a', hash: '2' }];
  assert.deepEqual([...heldRows(turns, new Map([['a', '2']]))], [['a', '2']]);
  assert.deepEqual([...heldRows(turns, new Map([['a', '1']]))], []);
});
