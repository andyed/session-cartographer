#!/usr/bin/env node
// eval-frecency.js — does frecency predict which served record gets used?
//
// Cheap gate ahead of any ranking arm. For every recall with an explicitly used
// result, take the page it was served and score each record's frecency as of the
// call, from other sessions' visits before it. If later work returning to a
// file or page is a signal, used records should outscore the unused records
// beside them. Reported as a within-page AUC: the chance a used record beats an
// unused one from the same page (0.5 is no signal), with a 95% interval from
// resampling calls. A record with no visit scores below every record with one.
//
// `rank` gives the page order's own AUC for scale. Position causes use, so it
// is a reference, not a rival. `dormant` keeps the pairs frecency is for: both
// records older than 30 days.
//
// Two ways a record can name an entity, scored apart: `named` is the file it
// edited or the page it fetched, as the spec has it; `mentioned` adds files its
// text refers to, because most used records are turns, commits and wrapups.
//
// Read-only; prints counts, never queries or summaries.
//
//   node scripts/eval-frecency.js

import { createReadStream } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { CORPUS_ROOT, readAllEvents } from '../explorer/server/jsonl.js';
import { epochMsFromTimestamp } from '../explorer/server/event-time.js';
import { DAY_MS, activation, collectVisits, entitiesOf, mentionIndex } from './build-frecency.js';

async function* rows(name) {
  for await (const line of createInterface({ input: createReadStream(path.join(CORPUS_ROOT, name)), crlfDelay: Infinity })) {
    try { yield JSON.parse(line); } catch { /* a torn row names no record */ }
  }
}

const used = new Map();
for await (const r of rows('access-ledger.jsonl')) {
  if (r.source !== 'result_used' || !r.call_id || !r.event_id) continue;
  if (!used.has(r.call_id)) used.set(r.call_id, new Set());
  used.get(r.call_id).add(r.event_id);
}
const pages = new Map();
for await (const r of rows('served-log.jsonl')) {
  if (!used.has(r.call_id) || !(Number(r.rank) > 0)) continue;
  if (!pages.has(r.call_id)) pages.set(r.call_id, { at: Date.parse(r.timestamp), items: [] });
  pages.get(r.call_id).items.push({ id: r.event_id, rank: Number(r.rank) });
}

const events = readAllEvents();
const byId = new Map(events.filter((e) => e.event_id).map((e) => [e.event_id, e]));
const visits = collectVisits(events);

const mentions = mentionIndex(visits);
const ARMS = {
  named: entitiesOf,
  mentioned: (event) => [...new Set([...entitiesOf(event),
    ...mentions([event.summary, event.description, event.prompt].filter(Boolean).join(' '))])],
};

function scorePages(entities) {
  const coverage = { served: 0, served_with_entity: 0, served_returned_to: 0, used: 0, used_with_entity: 0, used_returned_to: 0 };
  const perCall = [];
  for (const [call, { at, items }] of pages) {
    perCall.push(items.map(({ id, rank }) => {
      const event = byId.get(id);
      const keys = event ? entities(event) : [];
      const except = event ? (event.session_id || event.session || '') : '';
      const values = keys.map((k) => activation(visits.get(k), at, { except })).filter(Boolean).map((a) => a.value);
      const isUsed = used.get(call).has(id);
      for (const kind of isUsed ? ['served', 'used'] : ['served']) {
        coverage[kind] += 1;
        if (keys.length) coverage[`${kind}_with_entity`] += 1;
        if (values.length) coverage[`${kind}_returned_to`] += 1;
      }
      return { isUsed, rank, entity: keys.length > 0, frecency: values.length ? Math.max(...values) : -Infinity,
        ageDays: event ? (at - epochMsFromTimestamp(event.timestamp)) / DAY_MS : NaN };
    }));
  }
  return { coverage, perCall };
}

const SLICES = {
  all: () => true,
  // Between records that name a file or page, so record type does not decide it.
  entity_only: (a, b) => a.entity && b.entity,
  dormant: (a, b) => a.ageDays > 30 && b.ageDays > 30,
  dormant_entity_only: (a, b) => a.entity && b.entity && a.ageDays > 30 && b.ageDays > 30,
};
const wins = (a, b) => (a > b ? 1 : a === b ? 0.5 : 0);

// Deterministic resampling, so a rerun on the same corpus prints the same interval.
function rng(seed) {
  let s = seed;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

const out = { calls: pages.size, arms: {} };
for (const [arm, entities] of Object.entries(ARMS)) {
  const { coverage, perCall } = scorePages(entities);
  out.arms[arm] = { coverage, slices: {} };
  for (const [name, keep] of Object.entries(SLICES)) out.arms[arm].slices[name] = scoreSlice(perCall, keep);
}
console.log(JSON.stringify(out, null, 2));

function scoreSlice(perCall, keep) {
  const cells = [];
  for (const page of perCall) {
    let pairs = 0; let byFrecency = 0; let byRank = 0;
    for (const u of page) {
      if (!u.isUsed) continue;
      for (const n of page) {
        if (n.isUsed || !keep(u, n)) continue;
        pairs += 1;
        byFrecency += wins(u.frecency, n.frecency);
        byRank += wins(-u.rank, -n.rank);
      }
    }
    if (pairs) cells.push({ pairs, byFrecency, byRank });
  }
  // Each call counts once, however long its page.
  const auc = (list, key) => list.reduce((s, c) => s + c[key] / c.pairs, 0) / list.length;
  const random = rng(20261229);
  const boot = cells.length ? Array.from({ length: 2000 }, () =>
    auc(cells.map(() => cells[Math.floor(random() * cells.length)]), 'byFrecency')).sort((a, b) => a - b) : [];
  return cells.length ? {
    calls: cells.length, pairs: cells.reduce((s, c) => s + c.pairs, 0),
    frecency_auc: Number(auc(cells, 'byFrecency').toFixed(3)),
    ci95: [Number(boot[50].toFixed(3)), Number(boot[1949].toFixed(3))],
    rank_auc: Number(auc(cells, 'byRank').toFixed(3)),
  } : { calls: 0 };
}
