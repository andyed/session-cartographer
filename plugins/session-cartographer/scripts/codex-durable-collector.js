// In-memory adapter for the Codex app history connector. Keep this export
// standalone so a host can supply the parsed tool responses without Node.
// Callers must project the evidence before writing anything to disk.
export async function collectDurableHistory({
  listThreads, readThread, concurrency = 3, maxThreads = 5000,
  maxListPages = 500, maxTurnPages = 2000, maxItemPages = 1000,
  maxRequests = 50000, turnLimit = 10, itemLimit = 100, maxOutputCharsPerItem = 1200,
} = {}) {
  if (typeof listThreads !== 'function' || typeof readThread !== 'function') {
    throw new TypeError('listThreads and readThread callbacks required');
  }
  const bound = (v, max) => Number.isInteger(v) && v > 0 ? Math.min(max, v) : 1;
  const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  const id = v => typeof v === 'string' && /^[a-zA-Z0-9._:-]{1,256}$/.test(v);
  const owner = v => object(v) && (v.hostId === undefined || v.hostId === 'durable')
    && (v.kind === undefined || v.kind === 'codex') && (v.source === undefined || v.source === 'codex');
  const server = /^(?:plugin[-_]session[-_]cartographer[-_])?(?:session[-_])?cartographer$/i;
  const tools = new Set(['recall', 'orient', 'get', 'mark_used']);
  const coverage = { requests: 0, retries: 0, reducedOutputPages: 0, listPages: 0, turnPages: 0, itemPages: 0, listed: 0,
    read: 0, turns: 0, items: 0, duplicateThreads: 0, duplicateItems: 0, calls: 0,
    completed: 0, argumentsUnavailable: 0, resultsUnavailable: 0, headers: 0 };
  const problems = new Map();
  const fail = code => problems.set(code, (problems.get(code) || 0) + 1);
  const budget = bound(maxRequests, 250000);
  const request = async (fn, args) => {
    if (coverage.requests >= budget) { fail('request_limit'); return null; }
    coverage.requests++;
    return fn(args);
  };
  // The host can reject long pages. Keep the cursor fixed and shrink the
  // failing dimension. Errors are counted by stage, never by host message.
  const read = async (threadId, cursor, item = false) => {
    const args = { threadId, hostId: 'durable', includeTurns: true, includeOutputs: true,
      turnLimit: bound(turnLimit, 10), itemLimit: bound(itemLimit, 100),
      maxOutputCharsPerItem: bound(maxOutputCharsPerItem, 20000) };
    if (cursor) args[item ? 'itemCursor' : 'cursor'] = cursor;
    const key = item ? 'itemLimit' : 'turnLimit';
    for (;;) {
      try {
        const page = await request(readThread, { ...args });
        if (page?.isError || (page?.error && !page?.turns && !page?.items)) throw new Error();
        if (!args.includeOutputs) coverage.reducedOutputPages++;
        return page;
      } catch {
        // A single large turn can exceed the host's reply budget even
        // with turnLimit=1. Ask for item pagination too. Omitting outputs
        // removes possible mint evidence, never the need for exact proof.
        if (args.includeOutputs && (item || args[key] <= 5)) {
          args.includeOutputs = false;
          args.itemLimit = Math.min(args.itemLimit, item ? 50 : 8);
          if (!item) args.turnLimit = 1;
        } else if (args[key] === 1) {
          fail(item ? 'item_read_failed' : 'thread_read_failed');
          return null;
        } else {
          args[key] = Math.max(1, Math.floor(args[key] / 2));
        }
        coverage.retries++;
      }
    }
  };
  function next(page, seen, field, stage) {
    const cursor = page[field];
    if (cursor == null || cursor === '') {
      if (page.hasMore === true || page.hasMoreItems === true || page.truncated === true) fail(stage + '_partial');
      return null;
    }
    if (typeof cursor !== 'string' || !cursor.trim() || seen.has(cursor)) {
      fail(stage + '_cursor');
      return null;
    }
    seen.add(cursor);
    return cursor;
  }
  const ids = new Set();
  for (const archived of [false, true]) {
    const seen = new Set();
    let cursor;
    do {
      if (seen.size >= bound(maxListPages, 2000)) { fail('list_limit'); break; }
      let page;
      try {
        page = await request(listThreads, { mode: 'history', source: 'codex', hostId: 'durable',
          archived, limit: 50, ...(cursor ? { cursor } : {}) });
      } catch { fail('list_failed'); break; }
      if (!owner(page) || !Array.isArray(page.threads)) { fail('list_page'); break; }
      coverage.listPages++;
      for (const row of page.threads) {
        if (!owner(row) || !id(row.id)) { fail('thread_identity'); continue; }
        if (ids.has(row.id)) { coverage.duplicateThreads++; continue; }
        if (ids.size >= bound(maxThreads, 50000)) { fail('thread_limit'); break; }
        ids.add(row.id);
      }
      cursor = next(page, seen, 'nextCursor', 'list');
    } while (cursor);
  }
  const queue = [...ids];
  const incompleteThreads = new Set();
  coverage.listed = queue.length;

  const allowed = {
    recall: new Set(['query','project','since','before','limit','detail','intent','include_seen']),
    orient: new Set(['project','limit']),
    get: new Set(['call_id','event_ids']),
    mark_used: new Set(['call_id','event_ids']),
  };
  function project(raw) {
    let args = raw.arguments;
    if (typeof args === 'string') {
      try { args = JSON.parse(args); } catch { args = null; }
    }
    // Reject an unfamiliar argument object in full. Dropping individual
    // fields could erase a caller-supplied call_id and manufacture a mint.
    if (!object(args) || !Object.entries(args).every(([key, value]) => allowed[raw.tool].has(key)
        && (key === 'event_ids' ? Array.isArray(value) && value.every(v => typeof v === 'string')
          : ['string', 'boolean', 'number'].includes(typeof value)))) args = null;
    const call = { type: 'mcpToolCall', id: raw.id, server: raw.server, tool: raw.tool,
      status: raw.result?.isError || raw.result?.is_error ? 'failed' : raw.status, arguments: args };
    if (args && call.status === 'completed' && (raw.tool === 'recall' || raw.tool === 'orient')) {
      const text = raw.result?.content?.[0]?.text;
      if (!raw.result?.isError && !raw.result?.is_error && typeof text === 'string') {
        const header = text.split(/\r?\n/, 1)[0];
        if (header.startsWith(raw.tool + ' ') && /· call_id call-[a-zA-Z0-9-]+(?:\s|$)/.test(header)) {
          call.result = { content: [{ type: 'text', text: header }] };
        }
      }
    }
    return call;
  }

  async function collect(threadId) {
    const turns = new Map();
    const calls = new Map();
    function append(turn, items) {
      for (const raw of items) {
        coverage.items++;
        if (!object(raw) || typeof raw.type !== 'string') { fail('item_shape'); continue; }
        if (raw.type !== 'mcpToolCall' || typeof raw.server !== 'string' || !server.test(raw.server)
          || !tools.has(raw.tool)) continue;
        if (!id(raw.id) || !id(raw.status) || !owner(raw)
          || (raw.threadId != null && raw.threadId !== threadId) || (raw.turnId != null && raw.turnId !== turn.id)) {
          fail('item_identity'); continue;
        }
        const call = project(raw);
        const previous = calls.get(call.id);
        if (previous) {
          coverage.duplicateItems++;
          if (previous.turn !== turn || JSON.stringify(previous.call) !== JSON.stringify(call)) fail('item_conflict');
          continue;
        }
        calls.set(call.id, { turn, call });
        turn.items.push(call);
        coverage.calls++;
        if (call.status === 'completed') coverage.completed++;
        if (call.arguments === null) coverage.argumentsUnavailable++;
        if (call.result) coverage.headers++;
        else if (call.tool === 'recall' || call.tool === 'orient') coverage.resultsUnavailable++;
      }
    }
    const pages = new Set();
    let cursor;
    do {
      if (pages.size >= bound(maxTurnPages, 10000)) { fail('turn_limit'); break; }
      const page = await read(threadId, cursor);
      if (!owner(page) || !owner(page.thread) || page.thread.id !== threadId
        || (page.threadId != null && page.threadId !== threadId)
        || !Array.isArray(page.turns) || !object(page.page)) { incompleteThreads.add(threadId); fail('thread_page'); break; }
      coverage.turnPages++;
      if (pages.size === 0) coverage.read++;
      for (const row of page.turns) {
        if (!owner(row) || !id(row.id) || !Array.isArray(row.items)
          || (row.threadId != null && row.threadId !== threadId)) { fail('turn_shape'); continue; }
        if (!turns.has(row.id)) {
          turns.set(row.id, { id: row.id, startedAt: Number.isFinite(row.startedAt) ? row.startedAt : null,
            completedAt: Number.isFinite(row.completedAt) ? row.completedAt : null, items: [] });
          coverage.turns++;
        }
        const turn = turns.get(row.id);
        append(turn, row.items);
        const seen = new Set();
        let itemCursor = next(row, seen, 'nextItemCursor', 'item');
        while (itemCursor) {
          if (seen.size > bound(maxItemPages, 10000)) { fail('item_limit'); break; }
          const extra = await read(threadId, itemCursor, true);
          if (!owner(extra) || extra.threadId !== threadId || extra.turnId !== row.id || !Array.isArray(extra.items)) {
            incompleteThreads.add(threadId); fail('item_page'); break;
          }
          coverage.itemPages++;
          append(turn, extra.items);
          itemCursor = next(extra, seen, 'nextItemCursor', 'item');
        }
      }
      cursor = next(page.page, pages, 'nextCursor', 'turn');
    } while (cursor);
    return { id: threadId, turns: [...turns.values()].filter(t => t.items.length) };
  }

  let offset = 0;
  const threads = [];
  async function worker() {
    while (offset < queue.length) {
      if (coverage.requests >= budget) { fail('request_limit'); break; }
      const index = offset++;
      try { threads[index] = await collect(queue[index]); }
      catch { fail('collection_failed'); }
    }
  }
  await Promise.all(Array.from({ length: Math.min(queue.length, bound(concurrency, 8)) }, worker));
  const errors = [...problems].map(([code, count]) => ({ code, count }));
  return { version: 1, complete: errors.length === 0, threads: threads.filter(Boolean), errors, coverage, incompleteThreads: [...incompleteThreads] };
}
