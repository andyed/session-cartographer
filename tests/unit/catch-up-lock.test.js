import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OFFLINE_INDEX_ENV } from './helpers/offline-index.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CATCH_UP = join(ROOT, 'scripts', 'catch-up-transcripts.sh');

// catch-up-transcripts.sh runs retro-index.sh from its own directory, so run a
// copy beside a stub that only records that it was called.
function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'cartographer-catchup-'));
  const scripts = join(dir, 'scripts');
  const dev = join(dir, 'dev');
  mkdirSync(scripts);
  mkdirSync(join(dev, '.carto'), { recursive: true });
  copyFileSync(CATCH_UP, join(scripts, 'catch-up-transcripts.sh'));
  writeFileSync(join(scripts, 'retro-index.sh'), 'echo ran >> "$CARTOGRAPHER_DEV_DIR/ran"\necho "Retro-indexing complete!"\n');
  writeFileSync(join(scripts, 'hermes-source.js'), '');
  const lock = join(dev, '.carto', 'transcript-catch-up.lock');
  const run = () => {
    execFileSync('bash', [join(scripts, 'catch-up-transcripts.sh'), '--force'], {
      env: { ...process.env, ...OFFLINE_INDEX_ENV, CARTOGRAPHER_DEV_DIR: dev },
    });
    return existsSync(join(dev, 'ran'));
  };
  return { lock, run };
}

describe('transcript catch-up lock', () => {
  test('a live run\'s lock makes the next run step aside', () => {
    const { lock, run } = sandbox();
    mkdirSync(lock);
    assert.equal(run(), false);
    assert.equal(existsSync(lock), true);
  });

  test('a lock left by a killed run is reclaimed', () => {
    const { lock, run } = sandbox();
    mkdirSync(lock);
    const sevenHoursAgo = new Date(Date.now() - 7 * 3600 * 1000);
    utimesSync(lock, sevenHoursAgo, sevenHoursAgo);
    assert.equal(run(), true);
    assert.equal(existsSync(lock), false);
  });
});

describe('catch-up of one session', () => {
  function recorder() {
    const box = sandbox();
    const dev = dirname(dirname(box.lock));
    const scripts = join(dirname(dev), 'scripts');
    writeFileSync(join(scripts, 'retro-index.sh'), 'echo "$*" >> "$CARTOGRAPHER_DEV_DIR/ran"\necho "Retro-indexing complete!"\n');
    const run = (...args) => execFileSync('bash', [join(scripts, 'catch-up-transcripts.sh'), '--provider', 'claude', ...args], {
      env: { ...process.env, ...OFFLINE_INDEX_ENV, CARTOGRAPHER_DEV_DIR: dev },
    });
    const ran = () => existsSync(join(dev, 'ran')) ? readFileSync(join(dev, 'ran'), 'utf8').trim().split('\n') : [];
    return { ...box, dev, run, ran };
  }
  const SWEEP = '--provider claude --limit-days 7';

  test('indexes that transcript only, and leaves the sweep cooldown alone', () => {
    const { dev, run, ran } = recorder();
    const asked = join(dev, 'my project', 'a.jsonl');
    run('--transcript', asked);
    assert.deepEqual(ran(), [`--provider claude --transcript ${asked}`]);
    const row = JSON.parse(readFileSync(join(dev, '.carto', 'transcript-catch-up.jsonl'), 'utf8'));
    assert.equal(row.transcript, asked);
    run();
    assert.equal(ran().at(-1), SWEEP);
    // And the sweep's cooldown does not hold a session back.
    run('--transcript', '/store/b.jsonl');
    assert.equal(ran().length, 3);
  });

  test('sessions asked for behind a live lock are each run once by the next worker', () => {
    const { lock, dev, run, ran } = recorder();
    mkdirSync(lock);
    run('--transcript', '/store/a.jsonl');
    run('--transcript', '/store/a.jsonl');
    run('--transcript', '/store/b.jsonl');
    assert.deepEqual(ran(), []);
    utimesSync(lock, 1, 1);
    run();
    assert.deepEqual(ran().sort(), [SWEEP, '--provider claude --transcript /store/a.jsonl', '--provider claude --transcript /store/b.jsonl'].sort());
    assert.deepEqual(readdirSync(join(dev, '.carto')).filter((name) => /\.(session|pending|force)/.test(name)), []);
  });
});
