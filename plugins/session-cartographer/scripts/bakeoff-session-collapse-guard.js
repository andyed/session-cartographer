#!/usr/bin/env node
// bakeoff-session-collapse-guard.js — what one-record-per-session would cost.
//
// The bake-off credits a session, so collapsing a page to one record per
// session can only help it there. The agent, though, fetches and marks a
// record. This reads what recall really served and what was then explicitly used
// (`result_used` rows carrying the call id), and counts the used records that
// had a better-ranked record of the same session above them on the page: those
// are the ones a one-per-session page would have hidden.
//
// Bias to keep in mind: only served records can be used, so this measures loss
// and cannot measure what a freed slot would have gained.
//
// Read-only. Prints counts only, never queries or summaries.
//
// Usage: node scripts/bakeoff-session-collapse-guard.js [--since 2026-09-01]

import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { readAllEvents } from '../explorer/server/jsonl.js';

const at = process.argv.indexOf('--since');
const since = at >= 0 ? process.argv[at + 1] : '';
const dev = process.env.CARTOGRAPHER_DEV_DIR || join(process.env.HOME, 'Documents/dev');

async function* rows(file) {
  for await (const line of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
    try { yield JSON.parse(line); } catch { /* a torn row names no record */ }
  }
}

function sessionOf(event) {
  if (event?.session || event?.session_id) return String(event.session || event.session_id);
  const m = String(event?.event_id || '').match(/^turn-(?:codex-|antigravity-|hermes-|cursor-)?(.+)-\d+$/);
  return m ? m[1] : '';
}

const used = new Map();
for await (const r of rows(join(dev, 'access-ledger.jsonl'))) {
  if (r.source !== 'result_used' || !r.call_id || !r.event_id) continue;
  if (since && String(r.timestamp) < since) continue;
  if (!used.has(r.call_id)) used.set(r.call_id, new Set());
  used.get(r.call_id).add(r.event_id);
}

const pages = new Map();
for await (const r of rows(join(dev, 'served-log.jsonl'))) {
  if (!used.has(r.call_id) || !(Number(r.rank) > 0)) continue;
  if (!pages.has(r.call_id)) pages.set(r.call_id, []);
  pages.get(r.call_id).push({ id: r.event_id, rank: Number(r.rank) });
}

const byId = new Map(readAllEvents().filter((e) => e.event_id).map((e) => [e.event_id, e]));
const out = {
  since: since || null, calls_with_use: used.size, calls_joined: 0, used_records: 0,
  used_no_session: 0, hidden: 0, hidden_whose_shown_sibling_was_also_used: 0,
  calls_left_with_no_used_record: 0, slots: 0, slots_freed: 0,
};
for (const [call, page] of pages) {
  page.sort((a, b) => a.rank - b.rank);
  const shownFor = new Map();
  let kept = 0;
  let usedHere = 0;
  for (const { id } of page) {
    const sid = sessionOf(byId.get(id) || { event_id: id });
    const isUsed = used.get(call).has(id);
    out.slots += 1;
    if (isUsed) { usedHere += 1; if (!sid) out.used_no_session += 1; }
    if (sid && shownFor.has(sid)) {
      out.slots_freed += 1;
      if (isUsed) {
        out.hidden += 1;
        if (used.get(call).has(shownFor.get(sid))) out.hidden_whose_shown_sibling_was_also_used += 1;
      }
      continue;
    }
    if (sid) shownFor.set(sid, id);
    if (isUsed) kept += 1;
  }
  if (!usedHere) continue;
  out.calls_joined += 1;
  out.used_records += usedHere;
  if (!kept) out.calls_left_with_no_used_record += 1;
}
out.hidden_share = out.used_records ? Number((out.hidden / out.used_records).toFixed(3)) : null;
console.log(JSON.stringify(out, null, 2));
