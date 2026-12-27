// Pure projection, usable in a connector host before crossing a process
// boundary. Only these facts may leave it. Never persist previews or prompts.
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const SERVER = /^(?:plugin[-_]session[-_]cartographer[-_])?(?:session[-_])?cartographer$/i;
const CALL = /^call-\d{8}T\d{6}-mcp\d+-\d+$/;
const ITEM = /^(?:exec-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|call_[a-z0-9_-]{12,128})$/i;
const EVENTS = /^[a-z0-9][a-z0-9_.:-]{0,255}$/i;
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const epoch = n => Number.isFinite(n) && n > 0 ? Math.floor(n < 1e12 ? n * 1000 : n) : null;
const isSearch = tool => tool === 'recall' || tool === 'orient';

function mintedId(item, args) {
  if (!args || item.result?.isError || item.result?.is_error || !Array.isArray(item.result?.content)) return null;
  const first = item.result.content.find(p => typeof p?.text === 'string');
  const header = first?.text.split('\n', 1)[0];
  if (!header?.startsWith(item.tool + ' ')) return null;
  const ids = [...header.matchAll(/· call_id (call-[a-zA-Z0-9-]+)(?=\s|$)/g)];
  if (ids.length !== 1 || !CALL.test(ids[0][1]) || JSON.stringify(args).includes(ids[0][1])) return null;
  return ids[0][1];
}

// A candidate can explain a coverage gap. It never authorizes ownership,
// even when the same thread later fetches and marks that result.
function candidateId(item, args, start, end, searches) {
  if (!start || !end || !args) return null;
  const orient = item.tool === 'orient';
  const query = orient ? 'recent activity' : args.query;
  if (typeof query !== 'string' || !query.trim() || (orient && !args.project)) return null;
  const possible = (searches.get(query.trim()) || []).filter(row => {
    const when = Date.parse(row.timestamp);
    // Some project aliases expand to multiple concrete names before logging.
    return start <= when && when < end + 1000 && (!orient || String(row.project || '').split('|').includes(args.project));
  });
  if (possible.length === 1) return possible[0].call_id;
  // Two calls can reuse a query in one turn with different scopes.
  const scoped = possible.filter(row => (row.project || '') === (args.project || ''));
  return scoped.length === 1 ? scoped[0].call_id : null;
}

export function projectDurableHistory(snapshot, searchRows = [], { observationsOnly = false } = {}) {
  // Only transport failures on item pages qualify for the explicit
  // diagnostics path. A malformed identity or conflicting item still fails.
  const gaps = snapshot?.errors?.find?.(e => e.code === 'item_read_failed')?.count;
  const diagnostic = observationsOnly && snapshot?.complete === false && Number.isSafeInteger(gaps) && gaps > 0
    && snapshot.errors.some(e => e.code === 'item_page')
    && snapshot.errors.every(e => ['item_read_failed', 'item_page'].includes(e.code) && e.count === gaps);
  if (snapshot?.version !== 1 || !Array.isArray(snapshot.threads)
      || (!diagnostic && (observationsOnly || snapshot.complete !== true || snapshot.errors?.length))) throw new Error('A complete durable collection is required');
  const searches = new Map();
  for (const r of searchRows) {
    if (r?.provider !== 'codex' || r.purpose !== 'mcp' || !matches(CALL, r.call_id) || typeof r.query !== 'string') continue;
    if (!searches.has(r.query)) searches.set(r.query, []);
    searches.get(r.query).push(r);
  }
  const records = [];
  let skipped = 0;
  const seen = new Set();
  for (const thread of snapshot.threads) {
    if (!matches(UUID, thread.id) || seen.has(thread.id) || !Array.isArray(thread.turns)
        || (thread.hostId && thread.hostId !== 'durable')) throw new Error('Invalid durable thread');
    seen.add(thread.id);
    for (const turn of thread.turns) {
      if (!matches(UUID, turn.id) || !Array.isArray(turn.items)) throw new Error('Invalid durable turn');
      const start = epoch(turn.startedAt);
      const end = epoch(turn.completedAt);
      for (const x of turn.items) {
        if (x?.type !== 'mcpToolCall' || !matches(SERVER, x.server) || x.status !== 'completed'
            || x.result?.isError || x.result?.is_error || !['recall', 'orient', 'get', 'mark_used'].includes(x.tool)) continue;
        if (!matches(ITEM, x.id)) { skipped++; continue; }
        const item = { thread_id: thread.id, turn_id: turn.id, item_id: x.id, tool: x.tool, start, end };
        let args = x.arguments;
        if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = null; } }
        if (!args || Array.isArray(args) || typeof args !== 'object') args = null;
        if (isSearch(x.tool)) {
          item.minted = diagnostic ? null : mintedId(x, args);
          item.candidate = candidateId(x, args, start, end, searches);
        } else {
          if (!matches(CALL, args?.call_id) || !Array.isArray(args.event_ids) || !args.event_ids.length
              || !args.event_ids.every(e => matches(EVENTS, e))) { skipped++; continue; }
          item.requested = args.call_id;
          item.events = [...new Set(args.event_ids)];
        }
        records.push(item);
      }
    }
  }
  return { version: 1, host: 'durable', complete: !diagnostic, ...(diagnostic ? { missing_item_pages: gaps } : {}), as_of: new Date().toISOString(),
    threads: seen.size, skipped, records };
}

// Whitelist fields again on import, including when the compact protocol is
// used directly. A bad row fails the entire refresh, never just one claimant.
export function validateDurableProjection(value, { observationsOnly = false } = {}) {
  const invalid = () => { throw new Error('Invalid or incomplete Codex durable projection'); };
  if (value?.version !== 1 || value.host !== 'durable' || value.complete !== !observationsOnly
      || (observationsOnly && (!Number.isSafeInteger(value.missing_item_pages) || value.missing_item_pages < 1))
      || !Number.isSafeInteger(value.threads) || value.threads < 0 || !Number.isSafeInteger(value.skipped) || value.skipped < 0
      || !Array.isArray(value.records) || !Number.isFinite(Date.parse(value.as_of))) invalid();
  const records = value.records.map(r => {
    if (!matches(UUID, r?.thread_id) || !matches(UUID, r.turn_id) || !matches(ITEM, r.item_id)
        || ![r.start, r.end].every(n => n === null || (Number.isSafeInteger(n) && n > 0))
        || (r.start && r.end && r.start > r.end)) invalid();
    const row = { thread_id: r.thread_id, turn_id: r.turn_id, item_id: r.item_id, tool: r.tool, start: r.start, end: r.end };
    if (isSearch(r.tool)) {
      if (observationsOnly && r.minted !== null) invalid();
      if (![r.minted, r.candidate].every(v => v === null || matches(CALL, v))) invalid();
      return { ...row, minted: r.minted, candidate: r.candidate };
    }
    if (!['get', 'mark_used'].includes(r.tool) || !matches(CALL, r.requested) || !Array.isArray(r.events)
        || !r.events.length || !r.events.every(e => matches(EVENTS, e))) invalid();
    return { ...row, requested: r.requested, events: r.events };
  });
  if (new Set(records.map(r => r.thread_id)).size > value.threads) invalid();
  return { version: 1, host: 'durable', complete: !observationsOnly,
    ...(observationsOnly ? { missing_item_pages: value.missing_item_pages } : {}), as_of: new Date(value.as_of).toISOString(),
    threads: value.threads, skipped: value.skipped, records };
}
