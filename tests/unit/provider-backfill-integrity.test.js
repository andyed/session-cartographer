process.env.CARTOGRAPHER_SEMANTIC = '0';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { OFFLINE_INDEX_ENV } from './helpers/offline-index.js';
import { withoutTrialGates } from './helpers/trial-gates.js';

const scripts = fileURLToPath(new URL('../../scripts/', import.meta.url));
const id = 'aabbccdd-1111-2222-3333-123456789012';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-integrity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = {
    ...withoutTrialGates(process.env), ...OFFLINE_INDEX_ENV, HOME: dir, USERPROFILE: dir,
    CARTOGRAPHER_DEV_DIR: dir, CARTOGRAPHER_CURSOR_STATE_DB: '',
    CARTOGRAPHER_CURSOR_TRANSCRIPTS_DIR: path.join(dir, 'cursor'),
    CARTOGRAPHER_GROK_TRANSCRIPTS_DIR: path.join(dir, 'daemon', 'projects'),
    CARTOGRAPHER_ANTIGRAVITY_TRANSCRIPTS_DIR: path.join(dir, 'brain'),
    CARTOGRAPHER_INDEXER: path.join(dir, 'stub.sh'), CARTOGRAPHER_CATCHUP_INTERVAL_SECONDS: '900',
  };
  fs.writeFileSync(env.CARTOGRAPHER_INDEXER, '#!/usr/bin/env bash\ncat >> "$CARTOGRAPHER_DEV_DIR/out"\n', { mode: 0o755 });
  function write(root, text, age) {
    const parent = path.join(root, 'ambiguous-slug', 'agent-transcripts', id);
    fs.mkdirSync(parent, { recursive: true });
    const file = path.join(parent, id + '.jsonl');
    fs.writeFileSync(file, JSON.stringify({role:'user',message:{content:[{type:'text', text}]}}) + '\n');
    const stamp = new Date(Date.now() - age);
    fs.utimesSync(file, stamp, stamp);
    return file;
  }
  const retro = (...args) => spawnSync('bash', [path.join(scripts, 'retro-index.sh'), '--provider', 'cursor', ...args],
    { env, encoding: 'utf8' });
  return { dir, env, write, retro };
}

test('newest composer wins in either store and carries only bound metadata', t => {
  const {dir,env,write,retro} = fixture(t);
  write(env.CARTOGRAPHER_GROK_TRANSCRIPTS_DIR, 'old', 60000);
  write(env.CARTOGRAPHER_CURSOR_TRANSCRIPTS_DIR,
    '<timestamp>Saturday, Dec 26, 2026, 9:10 PM (UTC-8)</timestamp>\n<user_query>new</user_query>', 0);
  const meta = path.join(dir, 'daemon', 'sessions', id);
  const workspace = path.join(dir, 'real-project');
  fs.mkdirSync(meta, { recursive: true });
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(meta, 'meta.json'), JSON.stringify({
    schemaVersion: 1, sessionId: id, workspacePaths: [workspace], title: 'not searchable', updatedAtMs: 100,
  }));
  const db = new DatabaseSync(path.join(dir,'daemon','data.sqlite'));
  db.exec('CREATE TABLE cursorDiskKV(key TEXT, value BLOB)');
  db.prepare('INSERT INTO cursorDiskKV VALUES (?,?)').run('agentHostDaemon:requestedModel:' + id,
    Buffer.concat([Buffer.from([10,8]), Buffer.from('grok-4.7')]));
  db.close();
  const result = retro('--project','real-project');
  assert.equal(result.status, 0, result.stderr);
  const row = JSON.parse(fs.readFileSync(path.join(dir,'out'),'utf8'));
  assert.equal(row.summary, 'new');
  assert.equal(row.timestamp, '2026-12-27T05:10:00.000Z');
  assert.equal(row.requested_model, 'grok-4.7');
  assert.equal(row.project, 'real-project');
  assert.equal(row.timestamp_source, 'envelope');
  assert.match(retro().stdout, /skipped 1 already-indexed/);
  const latest = write(env.CARTOGRAPHER_GROK_TRANSCRIPTS_DIR, 'newer Grok copy', -60000);
  assert.equal(retro().status, 0);
  const stored = fs.readFileSync(path.join(dir, 'out'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(stored.length, 2);
  assert.equal(stored[1].event_id, row.event_id);
  assert.equal(stored[1].timestamp_source, 'file_mtime');
  assert.equal(stored[1].summary, 'newer Grok copy');
  assert.equal(path.resolve(stored[1].transcript_path), latest);
});

test('unreadable Cursor extraction and failed discovery cannot look complete', t => {
  const {dir,env,write,retro} = fixture(t);
  const file = write(env.CARTOGRAPHER_GROK_TRANSCRIPTS_DIR, 'prefix', 0);
  fs.appendFileSync(file, '{"role":');
  const failed = retro();
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /extraction failed/);
  assert.equal(fs.existsSync(path.join(dir,'.carto','retro-index-progress')), false);
  env.CARTOGRAPHER_CURSOR_SOURCE = path.join(dir, 'fail.cjs');
  fs.writeFileSync(env.CARTOGRAPHER_CURSOR_SOURCE,'process.exit(1)');
  assert.notEqual(retro().status, 0);
  assert.notEqual(retro('--transcript',file).status, 0);
  assert.equal(fs.existsSync(path.join(dir,'.carto','retro-index-progress')), false);
});

test('cooldown and requests behind a live lock do not starve other providers', t => {
  const {dir,env} = fixture(t);
  const script = path.join(dir,'catch-up-transcripts.sh');
  fs.copyFileSync(path.join(scripts,'catch-up-transcripts.sh'), script);
  fs.writeFileSync(path.join(dir, 'hermes-source.js'), '');
  fs.writeFileSync(path.join(dir, 'retro-index.sh'), 'echo "$2" >> "$CARTOGRAPHER_DEV_DIR/ran"\n');
  const run = (provider, ...extra) => {
    const r = spawnSync('bash', [script, '--provider', provider, ...extra], {env,encoding:'utf8'});
    assert.equal(r.status, 0, r.stderr);
  };
  run('codex');
  const lock = path.join(dir,'.carto','transcript-catch-up.lock');
  fs.mkdirSync(lock);
  run('cursor');
  fs.rmdirSync(lock);
  run('antigravity');
  run('cursor');
  assert.deepEqual(fs.readFileSync(path.join(dir,'ran'),'utf8').trim().split(/\r?\n/), ['codex','antigravity','cursor']);
});
