import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const fixtureRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'carto-memory-corpus-')));
process.env.CARTOGRAPHER_DEV_DIR = fixtureRoot;
for (const name of ['CARTOGRAPHER_SESSION_ID', 'CLAUDE_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CODEX_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_AGENT']) delete process.env[name];
process.on('exit', () => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
const { createMemoryHandler, createMemoryCorpusIndex, projectMemory } = await import('../../explorer/server/memory.js');

const HOUR = 60 * 60 * 1000;
const now = Date.parse('2026-12-10T12:00:00Z');
function event(id, t, overrides = {}) {
  return { event_id: id, timestamp: new Date(t).toISOString(), session_id: 'session-a', project: 'alpha', type: 'user_prompt', summary: id, ...overrides };
}
function invoke(handler, pathname) {
  return new Promise((resolve, reject) => {
    let status;
    handler({ url: pathname, method: 'GET' }, {
      writeHead(code) { status = code; },
      end(raw) { resolve({ status, body: JSON.parse(raw) }); },
    }).then((handled) => { if (!handled) resolve({ handled: false }); }, reject);
  });
}
// The desk's rolling request: a fresh `through` each poll.
const rolling = (through, hours = 24) => `/api/memory/state?from=${new Date(through - hours * HOUR).toISOString()}&through=${new Date(through).toISOString()}`;
const ids = (body) => body.evidenceIndex.map((record) => record.id);

test('an index followed through prepends and appends matches one built from scratch', () => {
  const rows = [];
  for (let index = 0; index < 40; index++) rows.push(event(`e${index}`, now - (40 - index) * 60000, { session_id: `s${index % 3}` }));
  rows.push(event('undated', now, { timestamp: 'nonsense' }));
  const followed = createMemoryCorpusIndex().sync(rows);
  // The servers unshift new events, newest first; tests and older callers push.
  rows.unshift(event('late-a', now - 30000, { session_id: 's9' }));
  rows.unshift(event('late-b', now - 20000, { session_id: 's1' }));
  followed.sync(rows);
  rows.push(event('pushed', now - 10000));
  followed.sync(rows);
  const fresh = createMemoryCorpusIndex().sync(rows);
  assert.equal(followed.revision, fresh.revision);
  assert.deepEqual(followed.window(now - HOUR, now).map((row) => row.event_id), fresh.window(now - HOUR, now).map((row) => row.event_id));
  // Window rows keep the array's order, which duplicate-id folding depends on.
  assert.deepEqual(fresh.window(now - HOUR, now).map((row) => row.event_id), rows.filter((row) => row.event_id !== 'undated').map((row) => row.event_id));
  assert.deepEqual(followed.range('s9'), { from: now - 30000, through: now - 30000 });
  assert.deepEqual(followed.range('s1'), fresh.range('s1'));
  assert.equal(followed.availableEnd, now - 10000);
  assert.equal(followed.hasEventsAfter(now - 15000, now), true);
  assert.equal(followed.hasEventsAfter(now - 10000, now), false);
});

test('the revision depends on the events, not their order, and changes when one arrives', () => {
  const rows = [event('a', now - 3000), event('b', now - 2000), event('c', now - 1000)];
  const forward = createMemoryCorpusIndex().sync(rows).revision;
  assert.equal(createMemoryCorpusIndex().sync([...rows].reverse()).revision, forward);
  assert.notEqual(createMemoryCorpusIndex().sync([...rows, event('d', now)]).revision, forward);
  assert.equal(projectMemory(rows, { now, hours: 1, corpusRoot: fixtureRoot }).sourceRevision, forward);
});

test('a rolling poll reuses the snapshot until the corpus changes', async () => {
  let time = now;
  const rows = [event('one', now - HOUR), event('two', now - 2 * HOUR, { session_id: 'session-b' })];
  let generation = 0;
  let reads = 0;
  const transcriptEnricher = { read: async () => { reads += 1; return { valid: false, reason: 'fixture' }; } };
  const handler = createMemoryHandler({ getEvents: () => rows, getRevision: () => generation, corpusRoot: fixtureRoot, now: () => time, transcriptEnricher });

  const first = await invoke(handler, rolling(time));
  assert.deepEqual(ids(first.body), ['two', 'one']);
  const built = reads;
  assert.ok(built > 0);

  // Past the two-second cache, with a fresh `through`: no rebuild, and the
  // snapshot reports itself current as of this poll.
  time += 10000;
  const second = await invoke(handler, rolling(time));
  assert.equal(reads, built, 'an unchanged corpus is not re-projected');
  assert.deepEqual(ids(second.body), ['two', 'one']);
  assert.equal(second.body.source.snapshotAt, time);
  assert.equal(second.body.end, time);

  // A new event appears on the next poll.
  time += 10000;
  rows.unshift(event('three', time - 1000));
  const third = await invoke(handler, rolling(time));
  assert.deepEqual(ids(third.body), ['two', 'one', 'three']);
  assert.ok(reads > built);
  assert.notEqual(third.body.sourceRevision, first.body.sourceRevision);

  // A merge into a stored event keeps the array's shape; the server's counter
  // still forces a rebuild, and the merged field shows.
  const afterThird = reads;
  time += 10000;
  rows[0].summary = 'three, merged';
  generation += 1;
  const fourth = await invoke(handler, rolling(time));
  assert.ok(reads > afterThird);
  assert.equal(fourth.body.evidenceIndex.at(-1).text, 'three, merged');
});

test('a reused snapshot still trims to the window, and stops being reused once its start drifts', async () => {
  let time = now;
  const rows = [event('edge', now - 24 * HOUR + 30000), event('inside', now - HOUR)];
  let reads = 0;
  const transcriptEnricher = { read: async () => { reads += 1; return { valid: false, reason: 'fixture' }; } };
  const handler = createMemoryHandler({ getEvents: () => rows, corpusRoot: fixtureRoot, now: () => time, transcriptEnricher });
  assert.deepEqual(ids((await invoke(handler, rolling(time))).body), ['edge', 'inside']);
  const built = reads;
  // One minute on, the edge event has left the window though the base holds it.
  time += 60000;
  assert.deepEqual(ids((await invoke(handler, rolling(time))).body), ['inside']);
  assert.equal(reads, built);
  // Beyond the reuse slack, the base is rebuilt at the new start.
  time += 10 * 60000;
  assert.deepEqual(ids((await invoke(handler, rolling(time))).body), ['inside']);
  assert.ok(reads > built);
  // A window starting earlier than the cached base is never served from it.
  const earlier = await invoke(handler, `/api/memory/state?from=${new Date(now - 24 * HOUR).toISOString()}&through=${new Date(time).toISOString()}`);
  assert.deepEqual(ids(earlier.body), ['edge', 'inside']);
});
