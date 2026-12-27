import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OFFLINE_INDEX_ENV } from './helpers/offline-index.js';
Object.assign(process.env, { ...OFFLINE_INDEX_ENV, CARTOGRAPHER_SEMANTIC: '0' });
const { refreshDurableHistory, importDurableHistory } = await import('../../scripts/codex-durable-import.js');
const { projectDurableHistory, validateDurableProjection } = await import('../../scripts/codex-durable-history.js');
const { buildRecallIndex } = await import('../../scripts/recall-join.js');
const { foldCallEvidence } = await import('../../scripts/codex-call-evidence.js');
const { readCodexBindings, bindingPaths } = await import('../../scripts/codex-bindings.js');
const { createRecallSource, loadRecall, listRecallCalls } = await import('../../explorer/server/memory-recall.js');

const id = n => '6b3121c7-c9c0-83e8-85fc-' + String(n).padStart(12, '0');
const call = 'call-20261227T143418-mcp74445-1';
const event = 'evt-example';
const query = 'sensitive query';
const search = { call_id: call, timestamp: '2026-12-27T14:34:18.500Z', provider: 'codex', purpose: 'mcp', query, session_id: '' };
const served = { ...search, event_id: event, rank: 1 };
const access = { provider: 'codex', purpose: 'mcp', attribution_status: 'no_session', requested_call_id: call,
  event_id: event, source: 'result_fetched' };
const logs = { searchCallRows: [search], servedRows: [served], accessRows: [access] };
const receipt = { version: 1, invocation_id: id(5), tool_call_id: 'exec-' + id(1), tool: 'recall', provider: 'codex',
  call_id: call, status: 'success', timestamp: search.timestamp };
const item = { id: receipt.tool_call_id, type: 'mcpToolCall', server: 'cartographer', tool: 'recall',
  status: 'completed', arguments: { query } };
const get = { ...item, id: 'exec-' + id(2), tool: 'get', arguments: { call_id: call, event_ids: [event] } };
const header = { content: [{ text: 'recall "sensitive query" — 1 result · call_id ' + call + ' · turbo\nsecret result' }] };
const thread = (n, ...items) => ({ id: id(n), turns: [{ id: id(9), startedAt: 1798382050, completedAt: 1798382099, items }] });
const snapshot = (...threads) => ({ version: 1, complete: true, threads });
const history = (...threads) => projectDurableHistory(snapshot(...threads), [search]);
const join = (h, receipts = [], extra = {}) => buildRecallIndex({ ...logs, callEvidence: foldCallEvidence([]),
  codexBindings: { history: h, receipts }, ...extra }).calls.get(call);

test('query and confirmed reader are never search ownership or use credit', () => {
  const h = history(thread(3, item, get));
  assert.doesNotMatch(JSON.stringify(h), /sensitive|secret/);
  const c = join(h);
  assert.deepEqual(c.durable_evidence, { kind: 'followup', thread_id: id(3), fetched: 1, used: 0 });
  assert.equal(c.derived_session_id, null);
  assert.equal(c.derived_fetched, 0);
  assert.equal(c.fetched, 0);
  for (const extra of [{ accessRows: [] }, { servedRows: [] }, { accessRows: [{ ...access, provider: 'cursor' }] }]) {
    assert.equal(join(h, [], extra).durable_evidence.kind, 'candidate');
  }
  const other = history(thread(3, item), thread(4, get));
  assert.equal(join(other).durable_evidence.kind, 'conflict');
  assert.equal(join(h, [], { callEvidence: { unreadable: ['partial'] } }).durable_evidence, undefined);
  assert.equal(join(h, [], { searchCallRows: [search, search] }).durable_evidence, undefined);
});

test('original result header and unique host invocation are independent proofs', () => {
  const c = join(history(thread(3, { ...item, result: header }, get)));
  assert.equal(c.session_derivation, 'codex_durable_result');
  assert.equal(c.derived_session_id, id(3));
  assert.equal(c.derived_fetched, 1);
  const v = join(history(thread(3, item, get)), [receipt]);
  assert.equal(v.session_derivation, 'codex_durable_invocation');
  assert.equal(v.derived_session_id, id(3));
  assert.equal(v.invocation_id, receipt.invocation_id);
  assert.equal(v.invocation_source, 'host_tool_call');
  assert.equal(v.derived_fetched, 1);
  const mark = { ...get, tool: 'mark_used' };
  assert.equal(join(history(thread(3, item, mark)), [receipt], {
    accessRows: [{ ...access, source: 'result_used' }] }).derived_used, 1);
});

test('untrusted echoes, wrong server, failed results, reused IDs and wrong hosts cannot mint ownership', () => {
  for (const altered of [
    { arguments: { query: call } }, { arguments: null }, { server: 'fake-cartographer' },
    { status: 'failed' }, { result: { ...header, isError: true } },
    { result: { content: [{ text: 'copied text\n' + header.content[0].text }] } },
    { result: { content: [{ text: header.content[0].text.split('\n')[0] + ' · call_id ' + call }] } },
  ]) assert.equal(join(history(thread(3, { ...item, result: header, ...altered }))).derived_session_id, null);
  for (const rs of [[receipt, receipt], [receipt, { ...receipt, invocation_id: id(10), call_id: 'another' }],
    ...[{ status: 'cancelled' }, { tool: 'orient' }, { session_id: id(4) }, { tool_call_id: undefined },
      { tool_call_id: '123' }].map(change => [{ ...receipt, ...change }])]) {
    assert.equal(join(history(thread(3, item)), rs).derived_session_id, null);
  }
  assert.equal(join(history(thread(3, item), thread(4, item)), [receipt]).derived_session_id, null);
  assert.equal(join(history(thread(3, item)), [receipt], { searchCallRows: [{ ...search, timestamp: '2026-12-25' }] }).derived_session_id, null);
  assert.equal(join(history(thread(3, item)), [receipt], { searchCallRows: [{ ...search, provider: 'cursor' }] }).derived_session_id, null);
  assert.equal(join(history(thread(3, item)), [receipt], { searchCallRows: [{ ...search, session_id: id(4) }] }).derived_session_id, null);
});

test('conflicts across sources fail closed and never mutate the worker cache', () => {
  const native = foldCallEvidence([{ session_id: id(4), readable: true, minted: [call], named: [], derivation: 'codex_rollout' }]);
  const c = join(history(thread(3, item)), [receipt], { callEvidence: native });
  assert.equal(c.derivation_conflict, 2);
  assert.equal(c.derived_session_id, null);
  assert.deepEqual([...native.minted.get(call)], [id(4)]);
  assert.equal(join(null, [], { callEvidence: native }).derived_session_id, id(4));
});

test('private import, rejection, refresh, deletion and session lookup through the actual read path', async t => {
  const d = mkdtempSync(path.join(os.tmpdir(), 'carto-durable-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  const paths = { searchCalls: path.join(d, 'search-calls.jsonl'), served: path.join(d, 'served'), access: path.join(d, 'access') };
  const opts = { searchLog: paths.searchCalls };
  for (const [key, row] of [['searchCalls', search], ['served', served], ['access', access]]) writeFileSync(paths[key], JSON.stringify(row));
  const [file, receipts] = bindingPaths(opts.searchLog);
  const source = createRecallSource({ paths });
  const live = { sessionMinted: async () => null, since: async () => ({ status: 'complete', evidence: foldCallEvidence([]) }) };
  const read = async () => listRecallCalls(await loadRecall(source, live, { session: id(3) }), { session: id(3) });
  assert.equal((await read()).totals.calls, 0);
  const raw = snapshot(thread(3, item, get));
  assert.equal(importDurableHistory(raw, opts).operations, 2);
  const original = readFileSync(file, 'utf8');
  assert.doesNotMatch(original, /sensitive|secret/);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.throws(() => importDurableHistory({ ...raw, complete: false }, opts));
  assert.throws(() => validateDurableProjection({ ...JSON.parse(original), records: [{ bad: true }] }));
  assert.equal(readFileSync(file, 'utf8'), original);
  assert.equal((await read()).unconfirmed.total, 1);
  writeFileSync(receipts, JSON.stringify(receipt) + '\n');
  const result = await read();
  assert.equal(result.totals.calls, 1);
  assert.equal(result.totals.derived_from_history, 1);
  assert.equal(result.unconfirmed.total, 0);
  writeFileSync(receipts, 'partial');
  assert.deepEqual(readCodexBindings(opts.searchLog).errors, ['receipts']);
  assert.equal((await read()).totals.calls, 0);
  rmSync(file);
  assert.equal((await read()).unconfirmed.total, 0);
});

test('connector refresh replaces a snapshot only after a full read', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'durable-refresh-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const searchLog = path.join(root, 'search-calls.jsonl');
  writeFileSync(searchLog, JSON.stringify(search));
  const options = { searchLog, listThreads: async ({ archived }) => ({ threads: archived ? [] : [{ id: id(3) }] }),
    readThread: async () => ({ thread: { id: id(3) }, page: {}, turns: thread(3, item).turns }) };
  const result = await refreshDurableHistory(options);
  assert.equal(result.saved, true);
  assert.equal(result.query_candidates, 1);
  const [file] = bindingPaths(searchLog);
  const before = readFileSync(file, 'utf8');
  const failure = await refreshDurableHistory({ ...options, readThread: async () => { throw new Error(); } });
  assert.equal(failure.saved, false);
  assert.equal(readFileSync(file, 'utf8'), before);
});

test('explicit item-gap observations cannot assign ownership, credit a mark or replace complete history', t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'durable-gaps-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const searchLog = path.join(root, 'search-calls.jsonl');
  writeFileSync(searchLog, JSON.stringify(search));
  const source = snapshot(thread(3, { ...item, result: header }, get));
  const incomplete = { ...source, complete: false, errors: [
    { code: 'item_read_failed', count: 2 }, { code: 'item_page', count: 2 }] };
  const opts = { searchLog, observationsOnly: true };
  assert.throws(() => importDurableHistory(incomplete, { searchLog }));
  assert.throws(() => importDurableHistory({ ...incomplete, errors: [...incomplete.errors, { code: 'item_conflict' }] }, opts));
  assert.equal(importDurableHistory(incomplete, opts).missing_item_pages, 2);
  const { history: h } = readCodexBindings(searchLog);
  assert.equal(h.complete, false);
  assert.throws(() => validateDurableProjection(h));
  assert.equal(h.records[0].minted, null);
  assert.equal(join(h, [receipt]).derived_session_id, null);
  assert.equal(join(h).durable_evidence.kind, 'followup');
  const native = foldCallEvidence([]);
  native.minted.set(call, new Set([id(3)]));
  assert.equal(join(h, [], { callEvidence: native }).derived_fetched, 0);
  importDurableHistory(source, { searchLog });
  importDurableHistory(incomplete, opts);
  assert.equal(readCodexBindings(searchLog).history.complete, true);
});

test('repeat queries in a turn only distinguish a unique exact project scope', () => {
  const scoped = { ...search, project: 'demo', call_id: call + '2' };
  const items = [item, { ...item, id: get.id, arguments: { query, project: 'demo' } }];
  const sample = snapshot(thread(3, ...items));
  const guesses = rows => projectDurableHistory(sample, rows).records.map(r => r.candidate);
  assert.deepEqual(guesses([scoped, search]), [call, scoped.call_id]);
  assert.deepEqual(guesses([scoped, search, { ...search, call_id: call + '3' }]), [null, scoped.call_id]);
});
