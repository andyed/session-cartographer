import { eventEpochMs } from './event-time.js';

/**
 * A time index over the warm corpus, kept current as events arrive.
 *
 * The Memory desk polls a window of about 5k events out of a corpus of several
 * hundred thousand. Folding the whole corpus on every poll (timestamps, session
 * ranges and a sorted revision hash) cost 0.7-1.2 s and blocked the Turbo event
 * loop. This index pays that once, then follows the array the servers keep:
 * both prepend new events with `unshift`, and reload by swapping the array.
 *
 * `sync` recognizes a prepend or an append by the identity of the old first and
 * last elements. Anything else (a new array, a shrink, an edit it cannot place)
 * rebuilds from scratch, so the index is never wrong, only occasionally slow.
 *
 * Window rows come back in the array's own order (by `seq`), because the
 * projection folds duplicate ids in that order.
 */
export function createCorpusIndex({ sessionOf, fingerprint }) {
  let ref = null;
  let length = 0;
  let head;
  let tail;
  let entries = [];
  let ranges = new Map();
  let availableStart = null;
  let availableEnd = null;
  let sum = 0;
  let mix = 0;
  let count = 0;
  let nextHead = -1;
  let nextTail = 0;

  function reset() {
    entries = []; ranges = new Map(); availableStart = null; availableEnd = null;
    sum = 0; mix = 0; count = 0; nextHead = -1; nextTail = 0;
  }

  // Order-independent, so the revision of a corpus does not depend on how it
  // was loaded: the same events give the same revision after a rebuild.
  function record(event) {
    const t = eventEpochMs(event);
    if (!Number.isFinite(t)) return null;
    const sid = sessionOf(event);
    if (sid) {
      const range = ranges.get(sid);
      if (range) { if (t < range.from) range.from = t; if (t > range.through) range.through = t; }
      else ranges.set(sid, { from: t, through: t });
    }
    if (availableStart === null || t < availableStart) availableStart = t;
    if (availableEnd === null || t > availableEnd) availableEnd = t;
    const h = hash32(fingerprint(event, t));
    sum = (sum + h) >>> 0;
    mix = (mix ^ Math.imul(h ^ (h >>> 15), 0x2c1b3c6d)) >>> 0;
    count += 1;
    return t;
  }

  function rebuild(events) {
    reset();
    for (let index = 0; index < events.length; index++) {
      const t = record(events[index]);
      if (t !== null) entries.push({ t, seq: index, event: events[index] });
    }
    nextTail = events.length;
    entries.sort(byTimeThenSeq);
  }

  // New events are nearly always the latest, so the insertion point is at or
  // near the end and the splice moves few elements.
  function insert(event, seq) {
    const t = record(event);
    if (t === null) return;
    const entry = { t, seq, event };
    let low = 0;
    let high = entries.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (byTimeThenSeq(entries[mid], entry) <= 0) low = mid + 1; else high = mid;
    }
    if (low === entries.length) entries.push(entry); else entries.splice(low, 0, entry);
  }

  function sync(events) {
    const n = events.length;
    const added = n - length;
    if (events !== ref || added < 0 || (length === 0 && n > 0)) rebuild(events);
    else if (added === 0) {
      if (n && (events[0] !== head || events[n - 1] !== tail)) rebuild(events);
    } else if (events[added] === head && events[n - 1] === tail) {
      for (let index = added - 1; index >= 0; index--) insert(events[index], nextHead--);
    } else if (events[0] === head && events[length - 1] === tail) {
      for (let index = length; index < n; index++) insert(events[index], nextTail++);
    } else rebuild(events);
    ref = events; length = n; head = events[0]; tail = events[n - 1];
    return api;
  }

  function lowerBound(t, inclusive) {
    let low = 0;
    let high = entries.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (inclusive ? entries[mid].t < t : entries[mid].t <= t) low = mid + 1; else high = mid;
    }
    return low;
  }

  const api = {
    sync,
    /** Events with start <= t <= end, in corpus array order. */
    window(start, end) {
      const from = lowerBound(start, true);
      const to = lowerBound(end, false);
      return entries.slice(from, to).sort((a, b) => a.seq - b.seq).map((entry) => entry.event);
    },
    /** Whether any event falls in (after, through]. */
    hasEventsAfter(after, through) {
      const index = lowerBound(after, false);
      return index < entries.length && entries[index].t <= through;
    },
    range: (sid) => ranges.get(sid) || null,
    get availableStart() { return availableStart; },
    get availableEnd() { return availableEnd; },
    get revision() { return `memory-${hex(sum)}${hex(mix)}-${count.toString(36)}`; },
  };
  return api;
}

function byTimeThenSeq(a, b) {
  return a.t - b.t || a.seq - b.seq;
}

function hash32(value) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

function hex(value) {
  return value.toString(16).padStart(8, '0');
}
