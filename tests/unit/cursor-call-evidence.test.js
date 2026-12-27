process.env.CARTOGRAPHER_SEMANTIC = '0';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { listCursorEvidenceTranscripts, scanCursorEvidence } from '../../scripts/cursor-call-evidence.js';

const owner = '12345678-1111-2222-3333-444455556666';
const fork = 'abcdef12-1111-2222-3333-444455556666';
const ns = 'plugin-session-cartographer-cartographer';
const env = home => ({ CARTOGRAPHER_GROK_SESSIONS_DIR: path.join(home, 'sessions') });

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-cursor-call-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, 'sessions', owner);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'session.sqlite');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value BLOB)');
  let serial = 0;
  function write(data) {
    db.prepare('INSERT INTO cursorDiskKV VALUES (?,?)').run('agentKv:blob:' + (++serial), Buffer.from(JSON.stringify(data)));
  }
  function call(id, toolName, args = {}, namespace = ns) {
    write({ role: 'assistant', content: [{ type: 'tool-call', toolCallId: id, toolName: 'CallDynamicTool',
      args: { namespace, toolName, arguments: args } }] });
  }
  function result(id, text, error = false) {
    write({ role: 'tool', id, providerOptions: { cursor: { highLevelToolCallResult: { isError: error } } },
      content: [{ type: 'tool-result', toolCallId: id, toolName: 'CallDynamicTool', result: text,
        experimental_content: [{ type: 'text', text }] }] });
  }
  return { home, dir, file, db, write, call, result };
}

test('native Grok pairs survive WAL changes, return only IDs and never mint from echoes', t => {
  const { home, file, db, call, result, write } = fixture(t);
  try {
    const list = () => listCursorEvidenceTranscripts({ env: env(home), home });
    const [before] = list();
    call('a', 'recall', { query: 'secret-query' });
    result('a', 'recall secret-query · call_id call-good · 3 hits\nprivate body · call_id call-copy');
    result('b', 'orient project · call_id call-second');
    call('b', 'orient');
    for (const tool of ['get','mark_used']) {
      call(tool, tool, { call_id: 'call-good', event_ids: ['evt-1'] });
      result(tool, tool + ' · call_id call-good');
    }
    call('echo', 'recall', { query: 'call-echo' });
    result('echo', 'recall · call_id call-echo');
    call('error', 'recall');
    result('error', 'recall · call_id call-error', true);
    call('other', 'recall', {}, 'not-cartographer');
    result('other', 'recall · call_id call-other');
    call('missing', 'recall');
    result('wrong-id', 'recall · call_id call-wrong');
    call('conflict', 'recall');
    call('conflict', 'orient');
    result('conflict', 'recall · call_id call-conflict');
    call('mixed', 'orient');
    result('mixed', 'orient · call_id call-a · call_id call-b');
    write({role: 'user',content: [{ type:'text', text:'recall · call_id call-never' }]});
    const [after] = list();
    assert.notEqual(after.ino, before.ino);
    assert.equal(after.derivation, 'cursor_agent_store');
    assert.equal(after.session_id, owner);
    const scan = scanCursorEvidence(file);
    assert.equal(scan.readable, true, scan.reason);
    assert.deepEqual(scan.minted.sort(), ['call-good','call-second']);
    assert.deepEqual(scan.named.sort(), [['call-good','evt-1','result_fetched'],['call-good','evt-1','result_used']]);
    assert.doesNotMatch(JSON.stringify(scan), /private body|secret-query/);
  } finally { db.close(); }
});

test('copied native pairs stay visible in both stores, mismatched metadata fails closed', t => {
  const { home, dir, file, db, call, result } = fixture(t);
  call('a','recall');
  result('a','recall · call_id call-shared');
  db.close();
  const copy = path.join(home,'sessions',fork);
  fs.mkdirSync(copy);
  fs.copyFileSync(file,path.join(copy,'session.sqlite'));
  fs.mkdirSync(path.join(home,'sessions','irrelevant'));
  const files = listCursorEvidenceTranscripts({home,env:env(home)});
  assert.equal(files.length, 2);
  const scans = files.map(row => scanCursorEvidence(row.file));
  assert.deepEqual(new Set(scans.map(s => s.session_id)), new Set([owner,fork]));
  for (const scan of scans) assert.deepEqual(scan.minted,['call-shared']);
  assert.deepEqual(fs.readdirSync(dir),['session.sqlite'], 'cold reads never create WAL sidecars');
  fs.writeFileSync(path.join(dir,'meta.json'),JSON.stringify({sessionId:fork}));
  const refused = scanCursorEvidence(file);
  assert.equal(refused.readable,false);
  assert.equal(refused.reason,'session_mismatch');
  assert.deepEqual(refused.minted,[]);
  assert.equal(listCursorEvidenceTranscripts({home,env:env(home),since:Date.now()+60000}).length,0);
  assert.equal(listCursorEvidenceTranscripts({home,env:{CARTOGRAPHER_GROK_TRANSCRIPTS_DIR:path.join(home,'projects')}}).length,2);
  assert.equal(listCursorEvidenceTranscripts({home,env:{CARTOGRAPHER_CURSOR_TRANSCRIPTS_DIR:dir}}).length,0);
});

test('a copied Grok result is excluded only with identical native records and an impossible creation time', async t => {
  const { foldCallEvidence, scanCallEvidenceTranscript } = await import('../../scripts/codex-call-evidence.js');
  const { buildRecallIndex } = await import('../../scripts/recall-join.js');
  const make = (id, createdAtMs) => {
    const { home, dir, file, db, call, result } = fixture(t);
    const meta = { sessionId: id, createdAtMs, origin: id === owner ? 'migrated-from-renderer-cas' : 'host-native' };
    db.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)');
    db.prepare('INSERT INTO ItemTable VALUES (?, ?)').run('agentHost:sessionManifest', JSON.stringify(meta));
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta));
    call('same-id', 'recall', { query: 'test' });
    result('same-id', 'recall test · call_id call-copied');
    db.close();
    if (id === owner) return file;
    const dest = path.join(home, 'sessions', id);
    fs.renameSync(dir, dest);
    return path.join(dest, 'session.sqlite');
  };
  const first = await scanCallEvidenceTranscript(make(owner, 100));
  const next = await scanCallEvidenceTranscript(make(fork, 500));
  const row = { call_id: 'call-copied', provider: 'cursor', purpose: 'mcp', request_started_ms: 200, results_served_ms: 300 };
  const join = (r, copies) => buildRecallIndex({ searchCallRows: [r], callEvidence: foldCallEvidence(copies) }).calls.get(row.call_id);
  const got = join(row, [first, next]);
  assert.equal(got.derived_session_id, owner);
  assert.equal(got.session_id, null);
  assert.equal(got.replay_copies, 1);
  const prior = join({ ...row, provider: 'unknown' }, [first, next]);
  assert.equal(prior.derived_session_id, owner);
  assert.equal(prior.derived_provider, 'cursor');
  assert.equal(prior.provider, null);
  assert.equal(join(row, [next]).derived_session_id, null);
  assert.equal(join({ ...row, results_served_ms: 500 }, [first, next]).derived_session_id, null);
  assert.equal(join({ ...row, request_started_ms: null }, [first, next]).derived_session_id, null);
  assert.equal(join({ ...row, provider: 'codex' }, [first]).derived_session_id, null);
  next.origins[0].fingerprint = 'different';
  assert.equal(join(row, [first, next]).derived_session_id, null);
});
