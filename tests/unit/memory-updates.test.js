import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'carto-updates-')));
process.env.CARTOGRAPHER_DEV_DIR = root;
process.env.CARTOGRAPHER_SEMANTIC = '0';
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));
const { createMemoryHandler, projectMemory } = await import('../../explorer/server/memory.js');
const { createMemoryUpdates } = await import('../../explorer/server/memory-updates.js');
const { normalizeActivityScope, projectMemoryScope } = await import('../../explorer/shared/activity-scope.js');
const { readMemoryUpdate } = await import('../../explorer/src/lib/memory-updates.js');

const end = Date.parse('2026-12-30T23:00Z');
const day = 86400000;
const event = (id, t, more = {}) => ({
  event_id: id, timestamp: t, session_id: 'one', session_title: 'First task',
  provider: 'codex', project: 'alpha', type: 'tool_bash', summary: 'Note ' + id, ...more,
});

function fixture(rows, transcriptEnricher = { read: async () => ({ valid: false, reason: 'fixture' }) }) {
  let now = end, revision = 0;
  const handler = createMemoryHandler({
    getEvents: () => rows, getRevision: () => revision, now: () => now, corpusRoot: root,
    transcriptEnricher,
  });
  const replies = [];
  async function request(params) {
    let status, result;
    await handler({ method: 'GET', url: '/api/memory/state?' + params }, {
      writeHead(code) { status = code; }, end(raw) { result = JSON.parse(raw); },
    });
    if (status !== 200) throw Object.assign(new Error(result.error), { status });
    replies.push(result);
    return result;
  }
  const window = extra => new URLSearchParams({ from: now - day, through: now, ...extra });
  return { replies, request, window,
    move(ms, changed = false) { now += ms; if (changed) revision++; },
    read: (prior, extra) => readMemoryUpdate(request, window(extra), prior),
  };
}

test('idle polls send only time bounds, then patch the original cursor after expiry, late writes and merges', async () => {
  const rows = [
    event('edge', end - day + 1000, { session_id: 'old' }),
    ...Array.from({ length: 1500 }, (_, i) => event('event-' + i, end - 30000 + i)),
    event(null, end - 5000, { session_id: null }),
  ];
  const f = fixture(rows);
  const initial = await f.read();
  assert.equal(initial.snapshot.total, 1502);
  assert.equal(initial.snapshot.unattributed, 1);
  assert.ok(!JSON.stringify(f.replies).includes('Note event-1'), 'idle task index omits note text');
  f.move(10000);
  const idle = await f.read(initial);
  assert.equal(f.replies.at(-1).advance, initial.cursor);
  assert.ok(JSON.stringify(f.replies.at(-1)).length < 256);
  assert.equal(idle.snapshot.total, 1501);
  assert.equal(idle.snapshot.sessions.length, 1);
  assert.equal(idle.snapshot.source.snapshotAt, end + 10000);
  assert.equal(initial.snapshot.total, 1502, 'a frozen view stays intact');

  rows.unshift(event('late', end - 29550), event('new', end + 11000, { session_id: 'two' }));
  f.move(10000, true);
  const changed = await f.read(idle);
  const delta = f.replies.at(-1);
  assert.equal(delta.base, initial.cursor);
  assert.deepEqual(delta.ops.filter(op => op[0] === 'event').map(op => op[2]), ['late', 'new']);
  const full = await f.request(f.window());
  assert.deepEqual(changed.snapshot.evidenceIndex.map(r => r.id), full.evidenceIndex.map(r => r.id));
  assert.deepEqual(changed.snapshot.counts, full.counts);

  const inspected = await f.read(changed, { inspect: 'two' });
  assert.equal(inspected.snapshot.sessions.find(s => s.id === 'two').notes[0].text, 'Note new');
  assert.ok(!JSON.stringify(f.replies.at(-1)).includes('Note event-1'));
  rows[1].summary = 'merged in place';
  f.move(10000, true);
  const merged = await f.read(inspected, { inspect: 'two' });
  assert.equal(merged.snapshot.sourceRevision, inspected.snapshot.sourceRevision);
  assert.equal(merged.snapshot.evidenceIndex.at(-1).text, 'merged in place');
  assert.equal(f.replies.at(-1).ops.filter(op => op[0] === 'event').length, 1);
  rows.splice(1, 1);
  f.move(10000, true);
  const removed = await f.read(merged);
  assert.equal(removed.snapshot.sessions.length, 1);
  assert.equal(removed.snapshot.total, 1502);
});

test('detail, search, file provenance and chart metrics agree with full state', async () => {
  const file = path.join(root, 'example.md');
  fs.writeFileSync(file, 'sample');
  const rows = [
    event('edit', end - 1000, { type: 'tool_file_edit', file_path: file, summary: 'rare phrase' }),
    ...Array.from({ length: 71 }, (_, i) => event('e' + i, end - 500 + i)),
    event('commit', end, { type: 'git_commit', summary: 'Recorded outcome' }),
  ];
  const sample = { t: end - 10, input: 40, output: 60, total: 100, cacheRead: 0, cacheWrite: 0 };
  const f = fixture(rows, { read: async () => ({
    valid: true, path: path.join(root, 'session.jsonl'), provider: 'codex', tools: [],
    tokenSeries: [sample], tokens: { status: 'available', source: 'fixture' },
  }) });
  const desk = await f.read();
  assert.deepEqual(desk.snapshot.sessions[0].tokenSeries, []);
  const chart = await f.read(desk, { chart: 1 });
  assert.deepEqual(chart.snapshot.sessions[0].tokenSeries, [sample]);
  assert.equal(chart.snapshot.sessions[0].metrics.tokens.output, 60);
  assert.equal(desk.snapshot.sessions[0].outcomes[0].text, 'Recorded outcome');
  assert.equal(desk.snapshot.files.one[0].edits[0].id, 'edit');
  const detail = await f.read(chart, { find: 1, chart: 1 });
  assert.equal(projectMemoryScope(detail.snapshot, { q: 'rare phrase' }).total, rows.length);
  const full = await f.request(f.window());
  // Compare at the JSON boundary (local projection uses null-prototype dictionaries).
  const serialized = JSON.parse(JSON.stringify(detail.snapshot));
  for (const key of ['sessions', 'files', 'fileIndex', 'coverage', 'counts']) assert.deepEqual(serialized[key], full[key], key);
  const manual = await f.read(detail, { find: 1, chart: 1, refresh: 1 });
  assert.notEqual(manual.cursor, detail.cursor);
  assert.deepEqual(f.replies.at(-1).ops, [[0, detail.rows.length]]);
});

test('pages stay pinned across writes, stale cursors recover and a partial update cannot replace a good view', async () => {
  const rows = Array.from({ length: 160 }, (_, i) => event('e' + i, end - i, { summary: '📄'.repeat(100) + i }));
  const source = projectMemory(rows, { now: end, corpusRoot: root });
  const scope = normalizeActivityScope({}, source);
  const updates = createMemoryUpdates({ pageBytes: 4096, maxEntries: 1 });
  const params = new URLSearchParams({ find: 1 });
  const start = query => updates.start(source, scope, query);
  let pages = 0, evict = false;
  const request = async query => {
    if (!query.has('cursor')) return start(query);
    if (!pages) source.evidenceIndex.at(-1).text = 'changed after page zero';
    if (evict) { evict = false; start(params); }
    const page = updates.page(query.get('cursor'), Number(query.get('page')));
    pages++;
    assert.ok(Buffer.byteLength(JSON.stringify(page.ops)) <= 4098);
    return page;
  };
  const first = await readMemoryUpdate(request, params);
  assert.ok(pages > 10);
  assert.equal(first.snapshot.evidenceIndex.length, rows.length);
  assert.equal(first.snapshot.evidenceIndex.at(-1).text, rows[0].summary);
  start(params);
  evict = true;
  const recovered = await readMemoryUpdate(request, params, first);
  assert.deepEqual(recovered.snapshot.evidenceIndex.slice(0, -1), first.snapshot.evidenceIndex.slice(0, -1));
  assert.equal(recovered.snapshot.evidenceIndex.at(-1).text, 'changed after page zero');
  assert.notEqual(recovered.cursor, first.cursor);
  const corrupt = async query => {
    const part = await request(query);
    if (part.page === 1) part.cursor = 'wrong';
    return part;
  };
  await assert.rejects(readMemoryUpdate(corrupt, params), /Incomplete Memory/);
  assert.equal(recovered.snapshot.total, 160);
  const legacy = await readMemoryUpdate(async () => source, params, first);
  assert.equal(legacy.snapshot, source);
  assert.equal(legacy.cursor, null);
});
