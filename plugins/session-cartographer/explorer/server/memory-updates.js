import { randomUUID } from 'node:crypto';
import { projectMemoryScope } from '../shared/activity-scope.js';

// The desk needs the time/filter index for local brushing, but not a second
// copy of every note, session event, file edit and derived metric. Only Find
// needs all note text. The inspector and activity chart opt into more detail.
function* deskRows(snapshot, params) {
  const selected = params.get('inspect');
  const find = params.has('find');
  const chart = params.has('chart');
  for (const session of snapshot.sessions) {
    const { events, notes, wraps, outcomes, projects, tokenSeries, metrics, notePreview,
      noteCount, count, lifecycleOnly, matchReasons, ...identity } = session;
    const usage = chart || selected === session.id;
    yield ['session', identity, usage ? metrics.tokens : null];
    if (usage) for (const sample of tokenSeries) yield ['usage', sample];
    for (const { edits, ...file } of snapshot.files[session.id]) {
      yield ['file', file];
      for (const edit of edits) yield ['edit', edit];
    }
  }
  for (const record of snapshot.evidenceIndex) {
    const { t, id, sessionId, project, provider, category, type, text, evidence, handoff } = record;
    const outcome = evidence.includes('outcome');
    const show = find || (selected && selected === sessionId) || outcome;
    yield ['event', t, id, sessionId, project, provider, category, type,
      show ? text : Boolean(text), outcome, ...(handoff ? [handoff] : [])];
  }
}

// Each immutable cursor describes the exact ordered rows a browser holds.
// Compare the projected values, not timestamps or event IDs: late arrivals,
// anonymous observations, transcript enrichment and same-ID merges all matter.
// A run [offset, count] reuses rows from the previous cursor. A literal row
// starts with its string tag. Rows left out of the new order have expired.
export function createMemoryUpdates({ pageBytes = 512 * 1024, cacheBytes = 96 * 1024 * 1024, maxEntries = 8 } = {}) {
  const cache = new Map();
  let retained = 0;

  function page(cursor, index) {
    const entry = cache.get(cursor);
    if (!entry || !Number.isSafeInteger(index) || !entry.pages[index]) {
      throw Object.assign(new Error('Memory update expired. Reload this window.'), { status: 409 });
    }
    return {
      format: 'desk-v1', cursor, base: entry.base, page: index,
      more: index + 1 < entry.pages.length, count: entry.rows.length,
      ...(index === 0 ? { meta: entry.meta } : {}),
      ops: entry.pages[index].map(op => typeof op === 'number' ? JSON.parse(entry.rows[op]) : op),
    };
  }

  function start(source, scope, params) {
    const base = params.get('base');
    const previous = cache.get(base);
    // The warm cache reuses this exact index only while the projection is
    // current (including watcher merges). A rolling clock can expire rows on
    // the client without serializing or comparing them again. Never advance
    // past an unseen part of the source, or reuse a filtered cohort this way.
    const detail = JSON.stringify([params.get('inspect'), params.has('find'), params.has('chart')]);
    const plain = scope.lower === 'closed' && !scope.project && !scope.providers.length
      && !scope.evidence.length && !scope.brush.length && !scope.q && scope.result === 'tasks';
    if (plain && previous?.source?.deref() === source.evidenceIndex && previous.detail === detail
      && scope.from >= previous.meta.start && (scope.through <= previous.meta.end || previous.meta.end >= source.end)) {
      cache.delete(base);
      cache.set(base, previous);
      return { format: 'desk-v1', advance: base, from: scope.from, through: scope.through, snapshotAt: source.snapshotAt };
    }

    const snapshot = projectMemoryScope(source, scope);
    const positions = new Map();
    previous?.rows.forEach((row, i) => positions.set(row, i));
    const { sessions, evidenceIndex, files, fileIndex, groups, providers, ...meta } = snapshot;
    const rows = [], pages = [[]];
    let size = 0, bytes = 0;
    for (const value of deskRows(snapshot, params)) {
      const row = JSON.stringify(value);
      const last = pages.at(-1).at(-1);
      const next = Array.isArray(last) ? last[0] + last[1] : -1;
      const adjacent = next >= 0 && previous.rows[next] === row;
      const offset = adjacent ? next : positions.get(row);
      const n = Buffer.byteLength(row);
      bytes += n + 32;
      if (adjacent) last[1]++;
      else {
        const cost = offset === undefined ? n + 1 : 32;
        if (cost > pageBytes) throw Object.assign(new Error('A single Memory record exceeds the page limit.'), { status: 413 });
        if (size + cost > pageBytes) { pages.push([]); size = 0; }
        pages.at(-1).push(offset === undefined ? rows.length : [offset, 1]);
        size += cost;
      }
      rows.push(offset === undefined ? row : previous.rows[offset]);
    }
    const cursor = randomUUID();
    cache.set(cursor, { base: previous ? base : null, meta, rows, pages, bytes, detail,
      source: plain ? new WeakRef(source.evidenceIndex) : null });
    retained += bytes;
    // Never discard a transfer while constructing its first page. A large
    // window can displace older cursors, which recover with a paged baseline.
    while (cache.size > 1 && (cache.size > maxEntries || retained > cacheBytes)) {
      const oldest = cache.keys().next().value;
      retained -= cache.get(oldest).bytes;
      cache.delete(oldest);
    }
    return page(cursor, 0);
  }
  return { start, page };
}
