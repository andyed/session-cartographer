// Recall calls recorded without a session (Codex gives an MCP child none),
// attributed at read time from the Codex rollout that minted their call id.
// The record is never changed: session_id, used and fetched stay what the
// logs say, and the transcript's answer is reported beside them.
import { OFFLINE_INDEX_ENV } from './helpers/offline-index.js';

Object.assign(process.env, { ...OFFLINE_INDEX_ENV, CARTOGRAPHER_SEMANTIC: '0' });
for (const name of ['CARTOGRAPHER_SESSION_ID', 'CLAUDE_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CODEX_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_AGENT']) delete process.env[name];

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

const fixtureRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'carto-call-evidence-')));
process.env.CARTOGRAPHER_DEV_DIR = fixtureRoot;
process.on('exit', () => fs.rmSync(fixtureRoot, { recursive: true, force: true }));

const { buildRecallIndex, sessionRecallSummary } = await import('../../scripts/recall-join.js');
const {
  ANTIGRAVITY_CALL_DERIVATION, CALL_DERIVATION, antigravityMcpCall, antigravityResultEvidence,
  antigravityTranscriptSessionId, canReadZstd, foldCallEvidence, listAntigravityTranscripts,
  listCallEvidenceTranscripts, listCodexRollouts, rolloutLineEvidence, scanAntigravityTranscript,
  scanCallEvidenceTranscript, scanRollout,
} = await import('../../scripts/codex-call-evidence.js');
const { createRecallSource, listRecallCalls, loadRecall } = await import('../../explorer/server/memory-recall.js');
const { createCallEvidenceSource } = await import('../../explorer/server/call-evidence.js');
const { createMemoryHandler } = await import('../../explorer/server/memory.js');

const now = Date.parse('2026-09-26T12:00:00Z');
const HOUR = 3600000;
const iso = (ms) => new Date(ms).toISOString();

const A = '01a00000-aaaa-7000-8000-00000000000a'; // the session that made the calls
const B = '01a00000-bbbb-7000-8000-00000000000b'; // its subagent: inherits A's call ids
const C = '01a00000-cccc-7000-8000-00000000000c'; // carries a copy of another thread's history

// ── Rollouts ─────────────────────────────────────────────────────────────
// The shapes are the ones Codex Desktop 0.163–0.167 writes: one event_msg /
// item_completed row per MCP tool call, arguments and result text included.
let ordinal = 0;
const toolRow = (thread, tool, args, text) => JSON.stringify({
  timestamp: iso(now - HOUR), ordinal: ordinal++, type: 'event_msg',
  payload: { type: 'item_completed', thread_id: thread, turn_id: 'turn-1',
    item: { type: 'McpToolCall', id: `exec-${ordinal}`, server: 'cartographer', tool, status: 'completed', arguments: args, result: { content: [{ type: 'text', text }] } } },
});
const recall = (thread, query, callId) => toolRow(thread, 'recall', { query, limit: 5 },
  `recall "${query}" — 2 results · call_id ${callId} · turbo 200 ms · semantic available\nsources: keyword 2 · semantic 0 · both 0\n 1. …`);
const get = (thread, callId, ids) => toolRow(thread, 'get', { event_ids: ids, call_id: callId }, `get — ${ids.length} fetched, 0 missing · call_id ${callId}\n\n…`);
const markUsed = (thread, callId, ids) => toolRow(thread, 'mark_used', { event_ids: ids, call_id: callId }, `mark_used — ${ids.length} of ${ids.length} recorded · call_id ${callId} · purpose mcp`);
// An agent message that quotes a call id. Text is not evidence.
const chatter = (text) => JSON.stringify({ timestamp: iso(now - HOUR), ordinal: ordinal++, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } });
const meta = (id) => JSON.stringify({ timestamp: iso(now - 2 * HOUR), ordinal: ordinal++, type: 'session_meta', payload: { id, session_id: id, originator: 'Codex Desktop' } });

const sessionsDir = path.join(fixtureRoot, 'codex-sessions');
const archivedDir = path.join(fixtureRoot, 'codex-archived');
const rolloutPath = (dir, id, extension = '.jsonl') => path.join(dir, `rollout-2026-09-26T03-00-00-${id}${extension}`);
const rolloutA = rolloutPath(path.join(sessionsDir, '2026', '09', '26'), A);
// Codex compresses a rollout in place after about a week. Where this Node
// cannot write zstd the fixture stays plain and the compressed case is skipped.
const rolloutB = rolloutPath(archivedDir, B, canReadZstd ? '.jsonl.zst' : '.jsonl');
const rolloutC = rolloutPath(archivedDir, C);
const writeRollout = (file, lines) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = lines.join('\n') + '\n';
  fs.writeFileSync(file, file.endsWith('.zst') ? zlib.zstdCompressSync(Buffer.from(body)) : body);
};
writeRollout(rolloutA, [
  meta(A),
  recall(A, 'reel renderer', 'call-mcp-1'),
  get(A, 'call-mcp-1', ['evt-1']),
  markUsed(A, 'call-mcp-1', ['evt-2', 'evt-never']),
  // A query that quotes another call's id in the header's own format: the id
  // in the arguments was supplied, and only call-mcp-2 was minted.
  recall(A, 'who made · call_id call-mcp-3', 'call-mcp-2'),
  chatter('call-mcp-none, call-mcp-dup and call-recorded all appear here as text'),
  recall(A, 'already attributed', 'call-recorded'),
  'not json: the unfinished last line of a live rollout {"type":"event_msg","payload":{"item":{"type":"McpToolCall"',
]);
writeRollout(rolloutB, [
  meta(B),
  recall(B, 'subagent question', 'call-mcp-3'),
  markUsed(B, 'call-mcp-1', ['evt-3']), // it knows its parent's call id
  recall(B, 'copied question', 'call-mcp-dup'),
]);
writeRollout(rolloutC, [
  meta(C),
  recall(C, 'copied question', 'call-mcp-dup'), // the same mint in a second rollout
  recall(A, 'history of another thread', 'call-mcp-foreign'), // thread_id is not this rollout's
]);
const codexEnv = { CARTOGRAPHER_CODEX_TRANSCRIPTS_DIR: sessionsDir, CARTOGRAPHER_CODEX_ARCHIVED_DIR: archivedDir };
const listFixture = () => listCodexRollouts({ env: codexEnv, home: fixtureRoot });

// ── Telemetry, as cartographer-search.sh writes it for a sessionless caller ──
const served = [];
const serve = (callId, eventIds, fields = {}) => eventIds.forEach((eventId, i) => served.push({
  timestamp: iso(now - HOUR), call_id: callId, purpose: 'mcp', session_id: '', provider: 'codex', attribution_status: 'no_session', session_source: '',
  query: `query of ${callId}`, event_id: eventId, rank: i + 1, source: 'changelog', project: 'alpha', backend: 'explorer', ...fields,
}));
serve('call-mcp-1', ['evt-1', 'evt-2', 'evt-3']);
serve('call-mcp-2', ['evt-4']);
serve('call-mcp-3', ['evt-5']);
serve('call-mcp-dup', ['evt-6']);
serve('call-mcp-foreign', ['evt-7']);
serve('call-mcp-none', ['evt-8']);
// Codex shell calls do carry a session; so does a recorded call the rollout happens to mint.
serve('call-shell', ['evt-1'], { purpose: 'remember', session_id: A, attribution_status: 'session', session_source: 'CODEX_SESSION_ID' });
serve('call-recorded', ['evt-9'], { session_id: 'sess-recorded', attribution_status: 'session', session_source: 'CARTOGRAPHER_SESSION_ID' });

const noSessionMark = (source, callId, eventId) => ({
  event_id: eventId, timestamp: iso(now - 30 * 60000), timestamp_ms: now - 30 * 60000, session_id: '', provider: 'codex', session_source: '',
  purpose: 'mcp', source, access_batch_id: 'touch-1', access_ordinal: 1, attribution_status: 'no_session', requested_call_id: callId,
});
const access = [
  noSessionMark('result_fetched', 'call-mcp-1', 'evt-1'), // A's rollout: get
  noSessionMark('result_used', 'call-mcp-1', 'evt-2'), // A's rollout: mark_used
  noSessionMark('result_used', 'call-mcp-1', 'evt-3'), // only B's rollout names this pair
  noSessionMark('result_used', 'call-mcp-1', 'evt-never'), // named by A, never served by the call
  noSessionMark('result_used', 'call-mcp-none', 'evt-8'), // its call has no evidence at all
  { event_id: 'evt-1', timestamp: iso(now - 20 * 60000), timestamp_ms: now - 20 * 60000, session_id: A, provider: 'codex', purpose: 'remember', source: 'result_used', call_id: 'call-shell', requested_call_id: 'call-shell', attribution_status: 'explicit' },
];

const writeJsonl = (file, rows) => fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
const paths = {
  served: path.join(fixtureRoot, 'served-log.jsonl'),
  access: path.join(fixtureRoot, 'access-ledger.jsonl'),
  searchCalls: path.join(fixtureRoot, 'search-calls.jsonl'),
};
writeJsonl(paths.served, served);
writeJsonl(paths.access, access);
writeJsonl(paths.searchCalls, []);
const logs = { servedRows: served, accessRows: access, searchCallRows: [] };

const scanInProcess = (rollouts) => Promise.all(rollouts.map((rollout) => scanRollout(rollout.file)));
const fixtureEvidence = async () => foldCallEvidence(await scanInProcess(listFixture()));

function invoke(handler, url) {
  return new Promise((resolve, reject) => {
    let status;
    handler({ url, method: 'GET' }, {
      writeHead(code) { status = code; },
      end(raw) { resolve({ status, body: JSON.parse(raw) }); },
    }).then((handled) => { if (!handled) resolve({ handled: false }); }, reject);
  });
}
const handlerWith = (options = {}) => createMemoryHandler({ getEvents: () => [], now: () => now, recallSource: createRecallSource({ paths }), ...options });
const day = `from=${encodeURIComponent(iso(now - 24 * HOUR))}&through=${encodeURIComponent(iso(now))}`;

// ── Control: the record alone ────────────────────────────────────────────

test('control: without transcript evidence the MCP calls belong to no session and their marks are stray', async () => {
  const index = buildRecallIndex(logs);
  for (const id of ['call-mcp-1', 'call-mcp-2', 'call-mcp-3']) {
    assert.equal(index.calls.get(id).session_id, null);
    assert.equal(index.calls.get(id).derived_session_id, null);
  }
  assert.equal(index.calls.get('call-mcp-1').stray_marks, 3, 'every use mark on the call is stray');
  assert.equal(index.calls.get('call-mcp-1').derived_used, 0);

  // The handler as it was wired before: no evidence source.
  const { body } = await invoke(handlerWith(), `/api/memory/recall?session=${A}`);
  assert.deepEqual(body.calls.map((call) => call.call_id), ['call-shell'], 'the session shows only its shell call');
  assert.equal(body.transcript_attribution.status, 'off');
  const window = (await invoke(handlerWith(), `/api/memory/recall?${day}`)).body;
  assert.equal(window.totals.unattributed, 6);
  assert.equal(window.totals.derived, 0);
});

// ── What a rollout row proves ────────────────────────────────────────────

test('a mint is an id the server printed and the arguments did not supply; an echo or a quote is not', () => {
  assert.deepEqual(rolloutLineEvidence(recall(A, 'q', 'call-x')), { threadId: A, minted: 'call-x', named: [] });
  const fetched = rolloutLineEvidence(get(A, 'call-x', ['evt-1', 'evt-2']));
  assert.equal(fetched.minted, null, 'get echoes the call_id it was handed');
  assert.deepEqual(fetched.named, [['call-x', 'evt-1', 'result_fetched'], ['call-x', 'evt-2', 'result_fetched']]);
  assert.deepEqual(rolloutLineEvidence(markUsed(A, 'call-x', ['evt-1'])).named, [['call-x', 'evt-1', 'result_used']]);
  assert.equal(rolloutLineEvidence(recall(A, 'who made · call_id call-other', 'call-x')).minted, 'call-x');
  assert.equal(rolloutLineEvidence(chatter('I ran McpToolCall and got · call_id call-x')), null);
  assert.equal(rolloutLineEvidence('{"type":"event_msg","payload":{"item":{"type":"McpToolCall"'), null);
});

test('a rollout is scanned whole, compressed or not, and rows of another thread are counted, not believed', async () => {
  const a = await scanRollout(rolloutA);
  assert.equal(a.session_id, A);
  assert.deepEqual(a.minted, ['call-mcp-1', 'call-mcp-2', 'call-recorded']);
  assert.deepEqual(a.named, [['call-mcp-1', 'evt-1', 'result_fetched'], ['call-mcp-1', 'evt-2', 'result_used'], ['call-mcp-1', 'evt-never', 'result_used']]);

  const b = await scanRollout(rolloutB);
  assert.equal(b.readable, true);
  assert.deepEqual(b.minted, ['call-mcp-3', 'call-mcp-dup'], canReadZstd ? 'read through zstd' : 'read plain');

  const c = await scanRollout(rolloutC);
  assert.deepEqual(c.minted, ['call-mcp-dup']);
  assert.equal(c.foreign_rows, 1, 'the row naming thread A is not C\'s own');
});

test('a compressed rollout that cannot be read is reported, never skipped', { skip: !canReadZstd && 'this Node has no zlib zstd' }, async () => {
  const broken = rolloutPath(path.join(fixtureRoot, 'elsewhere'), 'broken', '.jsonl.zst');
  fs.mkdirSync(path.dirname(broken), { recursive: true });
  fs.writeFileSync(broken, 'this is not a zstd frame');
  const scan = await scanRollout(broken);
  assert.equal(scan.readable, false);
  assert.deepEqual(scan.minted, []);
  assert.equal(foldCallEvidence([scan]).unreadable.length, 1);
});

test('only rollouts written at or after the call are listed', () => {
  assert.deepEqual(listFixture().map((rollout) => rollout.session_id).sort(), [A, B, C]);
  const old = new Date(now - 30 * 24 * HOUR);
  const before = fs.statSync(rolloutC);
  fs.utimesSync(rolloutC, old, old);
  try {
    assert.deepEqual(listCodexRollouts({ env: codexEnv, home: fixtureRoot, since: now - HOUR }).map((rollout) => rollout.session_id).sort(), [A, B]);
  } finally {
    fs.utimesSync(rolloutC, before.atime, before.mtime);
  }
});

// ── The join ─────────────────────────────────────────────────────────────

test('a call minted in exactly one rollout gets that session, beside the record', async () => {
  const index = buildRecallIndex({ ...logs, callEvidence: await fixtureEvidence() });
  const session = (id) => [index.calls.get(id).session_id, index.calls.get(id).derived_session_id];
  assert.deepEqual(session('call-mcp-1'), [null, A]);
  assert.deepEqual(session('call-mcp-2'), [null, A]);
  assert.deepEqual(session('call-mcp-3'), [null, B], 'minted by the subagent, though A\'s query quotes it');
  assert.equal(index.calls.get('call-mcp-1').session_derivation, 'codex_rollout');
});

test('a call minted in several rollouts, or in none, stays unattributed and is counted', async () => {
  const source = createRecallSource({ paths });
  const listing = listRecallCalls({ ...source({ evidence: await fixtureEvidence() }), transcript_attribution: { status: 'complete' } }, { from: now - 24 * HOUR, through: now });
  const byId = new Map(listing.calls.map((call) => [call.call_id, call]));
  for (const id of ['call-mcp-dup', 'call-mcp-none', 'call-mcp-foreign']) {
    assert.equal(byId.get(id).session_id, null);
    assert.equal(byId.get(id).derived_session_id, null, id);
  }
  assert.equal(listing.totals.calls, 8);
  assert.equal(listing.totals.attributed, 2);
  assert.equal(listing.totals.derived, 3);
  assert.equal(listing.totals.unattributed, 3);
  assert.equal(listing.totals.derivation_conflicts, 1, 'call-mcp-dup');
  assert.equal(listing.totals.sessions, 3, 'A, B and the recorded session');
});

test('a recorded session is never replaced by a transcript', async () => {
  const call = buildRecallIndex({ ...logs, callEvidence: await fixtureEvidence() }).calls.get('call-recorded');
  assert.equal(call.session_id, 'sess-recorded');
  assert.equal(call.derived_session_id, null, 'A\'s rollout mints it, and the record still wins');
});

test('a no_session mark joins its call when the call\'s own session named that result', async () => {
  const index = buildRecallIndex({ ...logs, callEvidence: await fixtureEvidence() });
  const call = index.calls.get('call-mcp-1');
  const row = (eventId) => call.rows.find((result) => result.event_id === eventId);
  assert.equal(row('evt-2').derived_used.length, 1);
  assert.equal(row('evt-2').derived_used[0].derived_session_id, A);
  assert.equal(row('evt-2').derived_used[0].attribution_status, 'no_session', 'the mark keeps what the writer recorded');
  assert.equal(row('evt-1').derived_fetched.length, 1);
  assert.deepEqual([call.derived_used, call.derived_fetched], [1, 1]);

  // Stray, as before: marked only by the subagent, and marked for a result the call never served.
  assert.deepEqual(call.stray.map((mark) => mark.event_id).sort(), ['evt-3', 'evt-never']);
  assert.equal(row('evt-3').derived_used.length, 0);
  // A call with no session keeps its marks stray.
  assert.equal(index.calls.get('call-mcp-none').stray_marks, 1);
});

test('exact counts do not move: the digest and Internals read the same record', async () => {
  const recorded = buildRecallIndex(logs);
  const derived = buildRecallIndex({ ...logs, callEvidence: await fixtureEvidence() });
  for (const [id, call] of recorded.calls) {
    const other = derived.calls.get(id);
    assert.deepEqual([other.session_id, other.served, other.used, other.fetched], [call.session_id, call.served, call.used, call.fetched], id);
  }
  assert.deepEqual(sessionRecallSummary(derived, A), sessionRecallSummary(recorded, A));
  assert.deepEqual(sessionRecallSummary(derived, A), { calls: 1, served: 1, used: 1, used_event_ids: ['evt-1'] });
});

// ── The desk ─────────────────────────────────────────────────────────────

test('/api/memory/recall shows a session its MCP calls, read on worker threads', async () => {
  // The default scan: real workers, the real worker module.
  const handler = handlerWith({ callEvidence: createCallEvidenceSource({ list: listFixture }) });
  const { status, body } = await invoke(handler, `/api/memory/recall?session=${A}`);
  assert.equal(status, 200);
  assert.deepEqual(body.calls.map((call) => call.call_id).sort(), ['call-mcp-1', 'call-mcp-2', 'call-shell']);
  assert.equal(body.transcript_attribution.status, 'complete');
  assert.equal(body.transcript_attribution.rollouts, 3);
  assert.deepEqual([body.totals.attributed, body.totals.derived, body.totals.unattributed], [1, 2, 0]);
  assert.deepEqual([body.totals.used, body.totals.derived_used, body.totals.derived_fetched, body.totals.stray_marks], [1, 1, 1, 2]);
  const call = body.calls.find((entry) => entry.call_id === 'call-mcp-1');
  assert.deepEqual([call.session_id, call.derived_session_id, call.session_derivation], [null, A, 'codex_rollout']);

  const detail = (await invoke(handler, '/api/memory/recall/call?call=call-mcp-1')).body;
  assert.equal(detail.call.derived_session_id, A);
  assert.equal(detail.rows.find((row) => row.event_id === 'evt-2').derived_used.length, 1);
  assert.deepEqual(detail.stray_marks.map((mark) => mark.event_id).sort(), ['evt-3', 'evt-never']);

  const window = (await invoke(handler, `/api/memory/recall?${day}`)).body;
  assert.deepEqual([window.totals.attributed, window.totals.derived, window.totals.unattributed], [2, 3, 3]);
});

test('a window of attributed calls, and a session that is not a Codex rollout, read no rollout', async () => {
  let scans = 0;
  const evidence = createCallEvidenceSource({ list: listFixture, scan: (rollouts) => { scans++; return scanInProcess(rollouts); } });
  const source = createRecallSource({ paths: { ...paths, served: path.join(fixtureRoot, 'attributed-only.jsonl') } });
  writeJsonl(path.join(fixtureRoot, 'attributed-only.jsonl'), served.filter((row) => row.session_id));
  assert.equal((await loadRecall(source, evidence, { from: now - 24 * HOUR, through: now })).transcript_attribution.status, 'not-needed');
  assert.equal((await loadRecall(createRecallSource({ paths }), evidence, { session: 'sess-recorded' })).transcript_attribution.status, 'not-needed');
  assert.equal(scans, 0);
});

test('a scan that outlasts the budget attributes nothing until it lands', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const evidence = createCallEvidenceSource({ list: listFixture, budgetMs: 25, scan: async (rollouts) => { await gate; return scanInProcess(rollouts); } });
  const source = createRecallSource({ paths });
  const scope = { from: now - 24 * HOUR, through: now };

  const early = await loadRecall(source, evidence, scope);
  assert.equal(early.transcript_attribution.status, 'scanning');
  assert.equal(early.transcript_attribution.pending, 3);
  assert.equal(listRecallCalls(early, scope).totals.derived, 0, 'a partial scan cannot prove "exactly one"');

  release();
  await new Promise((resolve) => setTimeout(resolve, 50));
  const late = await loadRecall(source, evidence, scope);
  assert.equal(late.transcript_attribution.status, 'complete');
  assert.equal(listRecallCalls(late, scope).totals.derived, 3);
});

test('reading transcripts writes nothing', async () => {
  const files = [paths.served, paths.access, paths.searchCalls, rolloutA, rolloutB, rolloutC];
  const snapshot = () => files.map((file) => fs.readFileSync(file).toString('base64'));
  const before = snapshot();
  const entries = fs.readdirSync(fixtureRoot).sort();
  const handler = handlerWith({ callEvidence: createCallEvidenceSource({ list: listFixture, scan: scanInProcess }) });
  await invoke(handler, `/api/memory/recall?session=${A}`);
  await invoke(handler, `/api/memory/recall?${day}`);
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(fs.readdirSync(fixtureRoot).sort(), entries);
});

// ── Antigravity transcript attribution ───────────────────────────────────

const agyMcpCall = (tool, args, server = 'session-cartographer_cartographer') => ({
  name: 'call_mcp_tool',
  args: {
    ServerName: JSON.stringify(server),
    ToolName: JSON.stringify(tool),
    Arguments: JSON.stringify(args),
  },
});

const agyGeneric = (stepIndex, content, extra = {}) => ({
  step_index: stepIndex,
  source: 'MODEL',
  type: 'GENERIC',
  status: 'DONE',
  created_at: iso(now - HOUR),
  content: `Created At: 2026-09-26T04:00:00-08:00\nCompleted At: 2026-09-26T04:00:01-08:00\n${content}`,
  ...extra,
});

function writeAgyTranscript(brainDir, convId, rows) {
  const file = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n')}\n`);
  return file;
}

test('Antigravity MCP evidence: only recall and orient mint fresh ids; get/mark_used name pairs; non-MCP and errors prove nothing', () => {
  const recallCall = antigravityMcpCall(agymcp('recall', { query: 'who made · call_id call-quoted', limit: 5 }));
  function agymcp(tool, args) { return agyMcpCall(tool, args); }
  assert.equal(recallCall.tool, 'recall');
  assert.deepEqual(
    antigravityResultEvidence(recallCall, agyGeneric(2, 'Duration: 21s\nrecall "who made · call_id call-quoted" — 2 results · call_id call-agy-fresh · turbo 180 ms\n 1. …')),
    { minted: 'call-agy-fresh', named: [] },
  );

  // orient also mints a fresh call_id.
  const orientCall = antigravityMcpCall(agyMcpCall('orient', { project: 'alpha' }));
  assert.deepEqual(
    antigravityResultEvidence(orientCall, agyGeneric(3, 'orient alpha · call_id call-agy-orient · turbo 90 ms')),
    { minted: 'call-agy-orient', named: [] },
  );

  // get and mark_used echo their call_id: named pairs are recorded, minted stays null.
  const getCall = antigravityMcpCall(agyMcpCall('get', { call_id: 'call-agy-fresh', event_ids: ['evt-1', 'evt-2'] }));
  const getEv = antigravityResultEvidence(getCall, agyGeneric(4, 'get — 2 fetched, 0 missing · call_id call-agy-fresh'));
  assert.equal(getEv.minted, null);
  assert.deepEqual(getEv.named, [['call-agy-fresh', 'evt-1', 'result_fetched'], ['call-agy-fresh', 'evt-2', 'result_fetched']]);

  const markCall = antigravityMcpCall(agyMcpCall('mark_used', { call_id: 'call-agy-fresh', event_ids: ['evt-2'] }));
  const markEv = antigravityResultEvidence(markCall, agyGeneric(5, 'mark_used — 1 of 1 recorded · call_id call-agy-fresh · purpose mcp'));
  assert.equal(markEv.minted, null);
  assert.deepEqual(markEv.named, [['call-agy-fresh', 'evt-2', 'result_used']]);

  for (const name of ['mcp__cartographer__mark_used', 'cartographer_mark_used', 'cartographer:mark_used']) {
    const direct = antigravityMcpCall({ name, args: { call_id: 'call-agy-fresh', event_ids: ['evt-2'] } });
    assert.deepEqual(antigravityResultEvidence(direct, agyGeneric(5, 'recorded')), markEv);
  }

  // Non-MCP tools and non-Cartographer MCP servers return null so greps/file reads never mint.
  assert.equal(antigravityMcpCall({ name: 'run_command', args: { CommandLine: '"rg call_id transcript.jsonl"' } }), null);
  assert.equal(antigravityMcpCall(agyMcpCall('recall', { query: 'x' }, 'other_mcp_server')), null);

  // Failed tool results neither mint nor name.
  assert.equal(antigravityResultEvidence(recallCall, agyGeneric(6, 'recall "q" — 1 result · call_id call-err', { status: 'ERROR' })), null);
  assert.equal(antigravityResultEvidence(markCall, agyGeneric(7, 'error', { type: 'ERROR_MESSAGE', error: 'timeout' })), null);
});

test('Antigravity brain transcripts and Codex rollouts attribute together on worker threads, distinguishing session_derivation and cross-provider conflicts', async (t) => {
  const agyRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'carto-agy-evidence-')));
  t.after(() => fs.rmSync(agyRoot, { recursive: true, force: true }));

  const brainDir = path.join(agyRoot, 'brain');
  const agyCodexDir = path.join(agyRoot, 'codex');
  const agyArchiveDir = path.join(agyRoot, 'codex-archive');
  const convMain = '71bbcb23-0521-423f-8b00-c9b57bdd3388';
  const convSub = '2d9379b3-3a98-45a2-8f44-3e8dc0024482';
  const codexPeer = '01a00000-dddd-7000-8000-00000000000d';

  // Saved large recall output inside convMain's own .system_generated/steps/, plus an outside file that must be refused.
  const stepsDir = path.join(brainDir, convMain, '.system_generated', 'steps', '5');
  fs.mkdirSync(stepsDir, { recursive: true });
  const savedStepFile = path.join(stepsDir, 'output.txt');
  fs.writeFileSync(savedStepFile, 'recall "large dump" — 50 results · call_id call-agy-saved · turbo 310 ms\n 1. evt-s1\n');
  const outsideFile = path.join(agyRoot, 'outside-secret.txt');
  fs.writeFileSync(outsideFile, 'recall "forged" — 1 result · call_id call-agy-forged · turbo 1 ms\n');

  const mainTranscript = writeAgyTranscript(brainDir, convMain, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: iso(now - 2 * HOUR), content: '<USER_REQUEST>\nAudit recall attribution\n</USER_REQUEST>' },
    {
      step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: iso(now - HOUR),
      tool_calls: [
        { name: 'run_command', args: { CommandLine: '"rg call_id transcript.jsonl"' } },
        agyMcpCall('recall', { query: 'antigravity recall', limit: 5 }),
        agyMcpCall('orient', { project: 'alpha' }),
        agyMcpCall('recall', { query: 'large dump', limit: 50 }),
        agyMcpCall('recall', { query: 'escape attempt', limit: 5 }),
        agyMcpCall('recall', { query: 'cross-provider conflict', limit: 5 }),
      ],
    },
    // Step 2: run_command prints another session's recall header verbatim — MUST NOT mint!
    agyGeneric(2, 'recall "grepped header" — 10 results · call_id call-agy-sub · turbo 100 ms'),
    agyGeneric(3, 'recall "antigravity recall" — 3 results · call_id call-agy-1 · turbo 140 ms\n 1. evt-ag1\n 2. evt-ag2\n 3. evt-ag3'),
    agyGeneric(4, 'orient alpha · call_id call-agy-orient-1 · turbo 88 ms\n 1. evt-ag4'),
    agyGeneric(5, `The output was large and was saved to: ${pathToFileURL(savedStepFile).href}`),
    agyGeneric(6, `The output was large and was saved to: ${pathToFileURL(outsideFile).href}`),
    agyGeneric(7, 'recall "cross-provider conflict" — 1 result · call_id call-cross-dup · turbo 50 ms'),
    {
      step_index: 8, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: iso(now - 45 * 60000),
      tool_calls: [
        agyMcpCall('get', { call_id: 'call-agy-1', event_ids: ['evt-ag1'] }),
        agyMcpCall('mark_used', { call_id: 'call-agy-1', event_ids: ['evt-ag2', 'evt-never'] }),
      ],
    },
    agyGeneric(9, 'get — 1 fetched, 0 missing · call_id call-agy-1'),
    agyGeneric(10, 'mark_used — 2 of 2 recorded · call_id call-agy-1 · purpose mcp'),
    '{"step_index":11,"type":"PLANNER_RESPONSE","truncated_unfinished',
  ]);

  writeAgyTranscript(brainDir, convSub, [
    { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: iso(now - HOUR), content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${iso(now - HOUR)} sender=${convMain} content=Subagent task\n</SYSTEM_MESSAGE>` },
    {
      step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: iso(now - 50 * 60000),
      tool_calls: [
        agyMcpCall('recall', { query: 'subagent lookup', limit: 5 }),
        // Subagent marks its parent's call: must stay stray on call-agy-1.
        agyMcpCall('mark_used', { call_id: 'call-agy-1', event_ids: ['evt-ag3'] }),
      ],
    },
    agyGeneric(2, 'recall "subagent lookup" — 1 result · call_id call-agy-sub · turbo 95 ms\n 1. evt-sub1'),
    agyGeneric(3, 'mark_used — 1 of 1 recorded · call_id call-agy-1 · purpose mcp'),
  ]);

  const peerRollout = rolloutPath(agyCodexDir, codexPeer);
  writeRollout(peerRollout, [
    meta(codexPeer),
    recall(codexPeer, 'codex peer lookup', 'call-codex-peer'),
    recall(codexPeer, 'cross-provider conflict', 'call-cross-dup'),
  ]);

  assert.equal(antigravityTranscriptSessionId(mainTranscript), convMain);
  assert.equal(antigravityTranscriptSessionId(peerRollout), null);

  const scanMain = await scanAntigravityTranscript(mainTranscript);
  assert.equal(scanMain.derivation, ANTIGRAVITY_CALL_DERIVATION);
  assert.deepEqual(scanMain.minted, ['call-agy-1', 'call-agy-orient-1', 'call-agy-saved', 'call-cross-dup']);
  assert.equal(scanMain.minted.includes('call-agy-forged'), false, 'file:// outside conversation steps/ must be refused');
  assert.equal(scanMain.minted.includes('call-agy-sub'), false, 'run_command output quoting a recall header must not mint');

  const combinedEnv = {
    CARTOGRAPHER_ANTIGRAVITY_TRANSCRIPTS_DIR: brainDir,
    CARTOGRAPHER_CODEX_TRANSCRIPTS_DIR: agyCodexDir,
    CARTOGRAPHER_CODEX_ARCHIVED_DIR: agyArchiveDir,
  };
  const listed = listCallEvidenceTranscripts({ env: combinedEnv, home: agyRoot });
  assert.equal(listed.length, 3);
  assert.equal(listAntigravityTranscripts({ env: combinedEnv, home: agyRoot }).length, 2);

  // Telemetry logs mixing sessionless Antigravity and Codex MCP calls.
  const mixedServed = [];
  const pushServed = (callId, provider, eventIds) => eventIds.forEach((eid, idx) => mixedServed.push({
    timestamp: iso(now - HOUR), call_id: callId, purpose: 'mcp', session_id: '', provider,
    attribution_status: 'no_session', session_source: '', query: `q ${callId}`,
    event_id: eid, rank: idx + 1, source: 'changelog', project: 'alpha', backend: 'explorer',
  }));
  pushServed('call-agy-1', 'antigravity', ['evt-ag1', 'evt-ag2', 'evt-ag3']);
  pushServed('call-agy-orient-1', 'antigravity', ['evt-ag4']);
  pushServed('call-agy-saved', 'antigravity', ['evt-s1']);
  pushServed('call-agy-sub', 'antigravity', ['evt-sub1']);
  pushServed('call-codex-peer', 'codex', ['evt-cx1']);
  pushServed('call-cross-dup', 'antigravity', ['evt-dup1']);

  const agyMark = (source, callId, eventId) => ({
    event_id: eventId, timestamp: iso(now - 30 * 60000), timestamp_ms: now - 30 * 60000,
    session_id: '', provider: 'antigravity', session_source: '', purpose: 'mcp',
    source, access_batch_id: 'touch-ag', access_ordinal: 1, attribution_status: 'no_session', requested_call_id: callId,
  });
  const mixedAccess = [
    agyMark('result_fetched', 'call-agy-1', 'evt-ag1'),
    agyMark('result_used', 'call-agy-1', 'evt-ag2'),
    agyMark('result_used', 'call-agy-1', 'evt-ag3'), // marked only by convSub -> stays stray
    agyMark('result_used', 'call-agy-1', 'evt-never'), // never served -> stays stray
  ];

  const mixedPaths = {
    served: path.join(agyRoot, 'served-log.jsonl'),
    access: path.join(agyRoot, 'access-ledger.jsonl'),
    searchCalls: path.join(agyRoot, 'search-calls.jsonl'),
  };
  writeJsonl(mixedPaths.served, mixedServed);
  writeJsonl(mixedPaths.access, mixedAccess);
  writeJsonl(mixedPaths.searchCalls, []);

  // Exercise the real worker pool (call-evidence-worker.js → scanCallEvidenceTranscript).
  const mixedHandler = createMemoryHandler({
    getEvents: () => [],
    now: () => now,
    recallSource: createRecallSource({ paths: mixedPaths }),
    callEvidence: createCallEvidenceSource({ list: () => listCallEvidenceTranscripts({ env: combinedEnv, home: agyRoot }) }),
  });

  const sessResp = await invoke(mixedHandler, `/api/memory/recall?session=${convMain}`);
  assert.equal(sessResp.status, 200);
  assert.deepEqual(sessResp.body.calls.map((c) => c.call_id).sort(), ['call-agy-1', 'call-agy-orient-1', 'call-agy-saved']);
  const agy1 = sessResp.body.calls.find((c) => c.call_id === 'call-agy-1');
  assert.deepEqual([agy1.session_id, agy1.derived_session_id, agy1.session_derivation], [null, convMain, ANTIGRAVITY_CALL_DERIVATION]);
  assert.deepEqual([agy1.derived_used, agy1.derived_fetched, agy1.stray_marks], [1, 1, 2]);

  const winResp = await invoke(mixedHandler, `/api/memory/recall?${day}`);
  const byId = new Map(winResp.body.calls.map((c) => [c.call_id, c]));
  assert.equal(byId.get('call-codex-peer').session_derivation, CALL_DERIVATION);
  assert.equal(byId.get('call-agy-sub').derived_session_id, convSub);
  assert.equal(byId.get('call-agy-sub').session_derivation, ANTIGRAVITY_CALL_DERIVATION);
  assert.equal(byId.get('call-cross-dup').derived_session_id, null, 'call minted in both Codex and Antigravity must not attribute');
  assert.equal(winResp.body.totals.derivation_conflicts, 1);

  // Direct dispatcher parity check.
  assert.equal((await scanCallEvidenceTranscript(mainTranscript)).derivation, ANTIGRAVITY_CALL_DERIVATION);
  assert.equal((await scanCallEvidenceTranscript(peerRollout)).derivation, CALL_DERIVATION);
});

test('packaged plugin mirrors match canonical call-evidence, recall-join, and abandonment-report sources', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  for (const rel of [
    'scripts/codex-call-evidence.js',
    'scripts/codex-bindings.js',
    'scripts/codex-durable-collector.js',
    'scripts/codex-durable-history.js',
    'scripts/codex-durable-import.js',
    'scripts/recall-join.js',
    'scripts/abandonment-report.js',
    'explorer/server/call-evidence.js',
    'explorer/server/call-evidence-worker.js',
  ]) {
    assert.equal(
      fs.readFileSync(path.join(repoRoot, rel), 'utf8'),
      fs.readFileSync(path.join(repoRoot, 'plugins', 'session-cartographer', rel), 'utf8'),
      `plugin mirror drifted for ${rel}`,
    );
  }
});

test('foreign servers, failed calls and non-search headers cannot mint; string arguments keep their provenance', () => {
  const row = JSON.parse(recall(A, 'test', 'call-safe'));
  const run = patch => rolloutLineEvidence(JSON.stringify({ ...row,
    payload: { ...row.payload, item: { ...row.payload.item, ...patch } } }));
  assert.equal(run({ server: 'unrelated' }), null);
  assert.equal(run({ status: 'failed' }), null);
  assert.equal(run({ tool: 'get' }), null);
  assert.equal(run({ arguments: JSON.stringify({ query: 'call-safe' }) }), null);
  assert.equal(run({ arguments: JSON.stringify({ query: 'test' }) }).minted, 'call-safe');
});

test('explicit backfill cache excludes text and never supplies a changed or removed rollout', async () => {
  const { readEvidenceCache, saveEvidenceCache } = await import('../../scripts/call-evidence-cache.js');
  const file = path.join(fixtureRoot, 'private-cache.json');
  const files = listFixture();
  const scans = await Promise.all(files.map(f => scanRollout(f.file)));
  const index = buildRecallIndex({ ...logs, callEvidence: foldCallEvidence(scans) });
  saveEvidenceCache(files, scans, index.calls, file);
  const contents = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(contents, /reel renderer|carto-call-evidence-/);
  assert.ok(JSON.parse(contents).derived.some(c => c.derived_session_id === A));
  assert.equal(readEvidenceCache(files, file).size, files.length);
  const [first] = files;
  assert.equal(readEvidenceCache([{ ...first, ctimeMs: first.ctimeMs + 1 }], file).size, 0);
  assert.equal(readEvidenceCache([], file).size, 0);
  fs.writeFileSync(file, '{broken');
  assert.equal(readEvidenceCache(files, file).size, 0);
});

test('a failed scan withholds all identities and retries after the listing expires', async () => {
  let fail = true;
  const source = createCallEvidenceSource({ list: listFixture, listTtlMs: -1,
    scan: async files => Promise.all(files.map(f => fail && f.session_id === B
      ? { ...f, readable: false, minted: [], named: [] } : scanRollout(f.file))) });
  const early = await source.since(0);
  assert.equal(early.status, 'incomplete');
  assert.equal(early.evidence, null);
  fail = false;
  const done = await source.since(0);
  assert.equal(done.status, 'complete');
  assert.equal(done.evidence.minted.get('call-mcp-dup').size, 2);
});
