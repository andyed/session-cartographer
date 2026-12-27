// Joins for the two optional, private companions to search-calls.jsonl.
// This module does no connector I/O. A local agent must explicitly refresh
// durable history. A read-only consumer never contacts another host.
import fs from 'node:fs';
import path from 'node:path';
import { isHostToolCallId } from './mcp-invocation.js';
import { validateDurableProjection } from './codex-durable-history.js';

export function bindingPaths(searchLog) {
  const dir = path.dirname(searchLog);
  return [path.join(dir, 'codex-durable.json'), path.join(dir, 'mcp-invocations.jsonl'), path.join(dir, 'codex-durable-observations.json')];
}

export function readCodexBindings(searchLog) {
  const [historyPath, receiptsPath, observationsPath] = bindingPaths(searchLog);
  const errors = [];
  let history = null, receipts = [];
  try {
    history = validateDurableProjection(JSON.parse(fs.readFileSync(historyPath, 'utf8')));
  } catch (e) { if (e.code !== 'ENOENT') errors.push('history'); }
  // A complete snapshot always wins. Diagnostics can never displace it.
  if (!history && !errors.length) {
    try {
      history = validateDurableProjection(JSON.parse(fs.readFileSync(observationsPath, 'utf8')), { observationsOnly: true });
    } catch (e) { if (e.code !== 'ENOENT') errors.push('observations'); }
  }
  try {
    receipts = fs.readFileSync(receiptsPath, 'utf8').split('\n').filter(s => s.trim()).map(s => JSON.parse(s));
    if (receipts.some(r => !r || r.version !== 1 || r.provider !== 'codex')) throw new Error();
  } catch (e) {
    receipts = [];
    if (e.code !== 'ENOENT') errors.push('receipts');
  }
  return { history, receipts, errors };
}

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const add = (map, key, value) => map.set(key, new Set([...(map.get(key) || []), value]));
function unique(items, key) {
  const index = new Map();
  for (const row of items) {
    const id = row[key];
    if (id) index.set(id, index.has(id) ? null : row);
  }
  return index;
}

// Clone on write. Explorer reuses the native evidence across log updates.
// Mutating that cache would leave stale claims after a refresh or removal.
export function bindCodex({ calls, searchCallRows, accessRows, bindings, evidence, namedKey }) {
  const candidates = new Map();
  const result = { candidates, evidence };
  if (!bindings) return result;
  const { history, receipts } = bindings;
  const records = history?.records || [];
  if (!records.length && !receipts.length) return result;
  const byCall = unique(searchCallRows, 'call_id');
  const eligible = id => {
    const r = byCall.get(id), c = calls.get(id);
    return r && c && r.purpose === 'mcp' && r.provider === 'codex'
      && c.provider === 'codex' && c.purpose === 'mcp' && c;
  };
  const byToken = unique(receipts, 'tool_call_id');
  const byInvocation = unique(receipts, 'invocation_id');
  const searchReceipts = unique(receipts, 'call_id');
  const items = unique(records, 'item_id');
  for (const [id, r] of searchReceipts) {
    const c = eligible(id);
    if (c && r && r.status === 'success' && ['recall', 'orient'].includes(r.tool)
        && typeof r.invocation_id === 'string' && uuid.test(r.invocation_id) && byInvocation.get(r.invocation_id) === r) {
      c.invocation_id = r.invocation_id;
      c.invocation_source = isHostToolCallId(r.tool_call_id) && byToken.get(r.tool_call_id) === r ? 'host_tool_call' : 'server_only';
    }
  }
  if (!records.length) return result;
  const claims = new Map(), hints = new Map(), readers = new Map();
  const marks = new Set(accessRows.filter(r => !r.call_id && r.attribution_status === 'no_session'
    && r.provider === 'codex' && r.purpose === 'mcp').map(r => namedKey(r.requested_call_id, r.event_id, r.source)));
  const expanded = evidence && { ...evidence, minted: new Map(evidence.minted), named: new Map(evidence.named),
    derivations: new Map(evidence.derivations), callDerivations: new Map(evidence.callDerivations) };
  result.evidence = expanded;
  function claim(id, row, method) {
    if (!eligible(id)) return;
    add(candidates, row.thread_id, id);
    const set = claims.get(id) || new Map();
    set.set(row.thread_id, method);
    claims.set(id, set);
  }
  for (const row of records) {
    const { thread_id: thread, item_id: token, requested, candidate, minted } = row;
    if (requested) {
      const c = eligible(requested);
      if (!c || items.get(token) !== row) continue;
      const source = row.tool === 'get' ? 'result_fetched' : 'result_used';
      for (const event of row.events) {
        const key = namedKey(requested, event, source);
        if (!marks.has(key) || !c.rows.some(hit => hit.event_id === event)) continue;
        add(candidates, thread, requested);
        if (!expanded) continue;
        if (history.complete) add(expanded.named, key, thread);
        if (!readers.has(requested)) readers.set(requested, new Map());
        const group = readers.get(requested);
        if (!group.has(thread)) group.set(thread, { fetched: new Set(), used: new Set() });
        group.get(thread)[row.tool === 'get' ? 'fetched' : 'used'].add(event);
      }
      continue;
    }
    if (candidate && eligible(candidate)) add(hints, candidate, thread);
    // The host item ID must be unique in both sources. A server-generated
    // UUID identifies an invocation locally only. Never match on that UUID.
    if (!history.complete) continue;
    const r = byToken.get(token);
    if (minted) {
      if (r?.call_id && r.call_id !== minted) continue;
      claim(minted, row, 'codex_durable_result');
      continue;
    }
    if (!r || !r.call_id || !isHostToolCallId(token) || items.get(token) !== row
        || r.tool !== row.tool || searchReceipts.get(r.call_id) !== r
        || (r.session_id && r.session_id !== thread)) continue;
    const call = eligible(r.call_id);
    const when = Date.parse(byCall.get(r.call_id)?.timestamp);
    if (!call || call.invocation_source !== 'host_tool_call' || !row.start || !row.end
        || !(row.start <= when && when < row.end + 1000)) continue;
    claim(r.call_id, row, 'codex_durable_invocation');
  }
  if (!expanded) return result;
  for (const [id, owners] of claims) {
    for (const [thread, method] of owners) {
      if (expanded.minted.get(id)?.has(thread)) continue;
      add(expanded.minted, id, thread);
      add(expanded.callDerivations, id, method);
      expanded.derivations.set(id, method);
    }
  }
  for (const id of new Set([...hints.keys(), ...readers.keys()])) {
    const call = calls.get(id);
    if (call.session_id || expanded.minted.has(id)) continue;
    const group = readers.get(id);
    const threads = new Set([...(hints.get(id) || []), ...(group?.keys() || [])]);
    const [thread] = threads;
    const info = group?.get(thread);
    call.durable_evidence = threads.size !== 1 ? { kind: 'conflict', fetched: 0, used: 0 }
      : info ? { kind: 'followup', thread_id: thread, fetched: info.fetched.size, used: info.used.size }
      : { kind: 'candidate', fetched: 0, used: 0 };
  }
  return result;
}
