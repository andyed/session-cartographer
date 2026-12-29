#!/usr/bin/env node
// bakeoff-recall-misses.js — replay real recall misses through three retrieval
// arms and score whether the right original session reaches the top five.
//
// Arms. All three run the shipped in-process engine (hybridSearch, the one
// Turbo serves) with its shipped ranking: denoise, salience, noise trim,
// decay, reuse boost, lookup exemption, the user's provider exclusion. Only the
// retrieval leg differs, so a difference between arms is a difference between
// legs, not between pipelines:
//   bm25     keyword ladders only (CARTOGRAPHER_SEMANTIC=0)
//   vectors  the Qdrant leg only (keyword index emptied; project scoping kept)
//   fusion   both, fused by RRF — what recall serves today
//
// Replay conditions. Each case is replayed as of its call: the clock (Date.now,
// which drives decay and relative --since values) is set to the call's
// timestamp, results are bounded to records at or before it, and the access
// ledger is cut to rows written before it, so a later mark_used on the answer
// cannot lift it. Two windows per case:
//   issued   the call's own query, project, since and before
//   open     the call's query alone: no project scope, bounded only by the call time
//   today    the query alone against today's corpus, clock and
//            full access ledger: is the original session still findable now,
//            with every later session (and every later lookup) competing?
//
// Scoring. A case's truth names its target sessions. A served record scores if
// it belongs to a target session and is not a lookup record: a /remember or
// recall invocation, a recall echo, a Cartographer search command, or an id the
// case lists in zero_ids. A hit on the lookup itself scores zero (the
// Junglivity rule: the session that created Junglivity also ran the failed
// lookup in its first turn). Reported per arm: hit@5 (did a scoring record make
// the top five) and the rank of the first scoring record, searched to 50.
//
// Read-only: writes no served, access or search-call rows. Output goes to the
// --out directory only.
//
// Usage:
//   node scripts/bakeoff-recall-misses.js --cases <cases.json> --out <dir> [--depth 50]

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function arg(name, fallback = undefined) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const casesPath = arg('--cases');
const outDir = arg('--out');
const DEPTH = Number(arg('--depth', '50'));
if (!casesPath || !outDir) {
  console.error('usage: bakeoff-recall-misses.js --cases <cases.json> --out <dir> [--depth 50]');
  process.exit(2);
}
mkdirSync(outDir, { recursive: true });

// The engine reads its access-ledger path at import. Point it at a scratch
// file now; each case rewrites that file with the rows that predate its call.
const devDir = process.env.CARTOGRAPHER_DEV_DIR || join(process.env.HOME, 'Documents/dev');
const liveLedger = join(devDir, 'access-ledger.jsonl');
const ledgerRows = readFileSync(liveLedger, 'utf8').split('\n').filter(Boolean).map((line) => {
  try { const r = JSON.parse(line); return { line, ms: Date.parse(r.timestamp || '') }; } catch { return null; }
}).filter((r) => r && Number.isFinite(r.ms));
const scratch = mkdtempSync(join(tmpdir(), 'bakeoff-'));
const scratchLedger = join(scratch, 'access-ledger.jsonl');
writeFileSync(scratchLedger, '');
process.env.CARTOGRAPHER_ACCESS_LEDGER = scratchLedger;

const load = (rel) => import(pathToFileURL(join(ROOT, rel)).href);
const [{ readAllEvents }, { buildIndex }, search] = await Promise.all([
  load('explorer/server/jsonl.js'),
  load('explorer/server/bm25.js'),
  load('explorer/server/search.js'),
]);
const { hybridSearch, parseTimeArg } = search;

const t0 = Date.now();
const index = buildIndex(readAllEvents());
console.error(`index: ${index.docs.size} docs in ${((Date.now() - t0) / 1000).toFixed(1)} s`);

// Vectors arm: an index with no postings, so the keyword leg returns nothing,
// but one stub doc per project so resolveProjectValues still scopes Qdrant the
// way it does for the other arms.
const vectorIndex = { docs: new Map(), df: new Map(), totalLength: 0, avgdl: 0 };
for (const [, doc] of index.docs) {
  const p = doc.event.project;
  if (p && !vectorIndex.docs.has(`stub:${p}`)) {
    vectorIndex.docs.set(`stub:${p}`, { tokens: [], tf: new Map(), length: 0, event: { project: p } });
  }
}

// Tuning arms: fusion with one declared change, run beside the baseline arms on
// the same cases, windows and corpus (done-when: tuning-against-baseline).
//   fusion-sw2  the semantic ladder's RRF votes count double. The keyword pool
//               is split into one ladder per source, so keyword agreement casts
//               several votes against the semantic leg's one; the baseline had
//               fusion pulling vectors' hits down on D (1 -> 4) and J (4 -> 6).
//   fusion-ses1 fusion, then only each session's best-ranked record is kept.
//               In the today window later sessions on the same topic bury the
//               original one, and a session holding several slots is part of
//               that. One record per session is the strongest form of the
//               lever, so what it does not recover, a milder cap will not.
//               Credit is per session, so this arm CANNOT rank a case lower
//               than fusion: a gain here is only the size of the effect. What
//               it costs is measured apart, by bakeoff-session-collapse-guard.js.
// One value each, declared before the run: ten cases are too few to sweep.
const TUNING_ARMS = { 'fusion-sw2': { semanticWeight: 2 }, 'fusion-ses1': { perSession: 1 } };

const LOOKUP_RE = /^\s*\/remember\b|cartographer-search\.sh|\/recall\.json|call_mcp_tool[^|]*recall|=== Searching for|\brecall "|Launching skill: [^\s]*remember/i;

function sessionOf(item) {
  const s = item.session || item.session_id || '';
  if (s) return String(s);
  const m = String(item.event_id || '').match(/^turn-(?:codex-|antigravity-|hermes-|cursor-)?(.+)-\d+$/);
  return m ? m[1] : '';
}

// Keep each session's first `cap` records in rank order. A record with no
// session cannot be grouped and is always kept.
function capPerSession(items, cap) {
  const seen = new Map();
  return items.filter((item) => {
    const sid = sessionOf(item);
    if (!sid) return true;
    const n = (seen.get(sid) || 0) + 1;
    seen.set(sid, n);
    return n <= cap;
  });
}

const sameSession = (a, b) => Boolean(a && b) && (a.includes(b.slice(0, 12)) || b.includes(a.slice(0, 12)));

function judge(item, c) {
  const sid = sessionOf(item);
  const target = c.target_sessions.some((t) => sameSession(t, sid));
  if (!target) return { target: false, scores: false };
  const text = String(item.summary || item.description || item.prompt || '');
  const lookup = (c.zero_ids || []).includes(item.event_id) || LOOKUP_RE.test(text);
  return { target: true, scores: !lookup, lookup };
}

async function runArm(arm, c, window) {
  const callMs = Date.parse(c.timestamp);
  // Rewind both clocks the engine reads: Date.now() (decay) and a bare
  // new Date() (parseTimeArg's relative windows such as "today").
  const RealDate = globalThis.Date;
  if (window !== 'today') {
    globalThis.Date = class extends RealDate {
      constructor(...args) { if (args.length === 0) super(callMs); else super(...args); }
      static now() { return callMs; }
    };
  }
  const prevSemantic = process.env.CARTOGRAPHER_SEMANTIC;
  const prevWeight = process.env.CARTOGRAPHER_RRF_SEMANTIC_WEIGHT;
  try {
    if (arm === 'bm25') process.env.CARTOGRAPHER_SEMANTIC = '0';
    else delete process.env.CARTOGRAPHER_SEMANTIC;
    // Tuning arms are fusion with one knob changed; baseline arms run the
    // shipped weight whatever the caller's environment says.
    const tuning = TUNING_ARMS[arm];
    if (tuning?.semanticWeight !== undefined) process.env.CARTOGRAPHER_RRF_SEMANTIC_WEIGHT = String(tuning.semanticWeight);
    else delete process.env.CARTOGRAPHER_RRF_SEMANTIC_WEIGHT;
    let sinceMs = null;
    let beforeMs = window === 'today' ? null : callMs;
    if (window === 'issued') {
      if (c.since) sinceMs = parseTimeArg(c.since);
      if (c.before) {
        const b = parseTimeArg(c.before);
        if (Number.isFinite(b)) beforeMs = Math.min(b, callMs);
      }
    }
    const res = await hybridSearch(arm === 'vectors' ? vectorIndex : index, c.query, {
      project: window === 'issued' ? (c.project || '') : '', sinceMs, beforeMs,
    });
    if (arm === 'vectors' && res.keywordCount) throw new Error('vectors arm leaked keyword results');
    if (arm !== 'bm25' && res.semanticStatus !== 'available') throw new Error(`semantic ${res.semanticStatus}`);
    const ranked = tuning?.perSession ? capPerSession(res.items, tuning.perSession) : res.items;
    const top = ranked.slice(0, DEPTH);
    let firstRank = null;
    let lookupInTop5 = 0;
    const rows = top.map((item, i) => {
      const j = judge(item, c);
      if (j.scores && firstRank === null) firstRank = i + 1;
      if (j.lookup && i < 5) lookupInTop5 += 1;
      return {
        rank: i + 1, event_id: item.event_id, session: sessionOf(item).slice(0, 12),
        sources: item._sources, ts: item.timestamp, target: j.target, scores: j.scores,
        summary: String(item.summary || item.description || '').split('\n')[0].slice(0, 140),
      };
    });
    return {
      hit5: firstRank !== null && firstRank <= 5, firstRank, lookupInTop5,
      served: ranked.length, keywordCount: res.keywordCount, semanticCount: res.semanticCount, rows,
    };
  } finally {
    globalThis.Date = RealDate;
    if (prevSemantic === undefined) delete process.env.CARTOGRAPHER_SEMANTIC;
    else process.env.CARTOGRAPHER_SEMANTIC = prevSemantic;
    if (prevWeight === undefined) delete process.env.CARTOGRAPHER_RRF_SEMANTIC_WEIGHT;
    else process.env.CARTOGRAPHER_RRF_SEMANTIC_WEIGHT = prevWeight;
  }
}

const cases = JSON.parse(readFileSync(casesPath, 'utf8'));
const ARMS = ['bm25', 'vectors', 'fusion', ...Object.keys(TUNING_ARMS)];
const WINDOWS = ['issued', 'open', 'today'];
const results = [];
for (const c of cases) {
  const callMs = Date.parse(c.timestamp);
  // Is any scoring record reachable at all in the window? Count the target
  // sessions' non-lookup records in the index at or before the call.
  let reachable = 0;
  for (const [, doc] of index.docs) {
    const e = doc.event;
    const ms = Date.parse(e.timestamp || '');
    if (!(ms <= callMs)) continue;
    if (judge(e, c).scores) reachable += 1;
  }
  const entry = { id: c.id, query: c.query, reachable_records: reachable, arms: {} };
  const cut = ledgerRows.filter((r) => r.ms < callMs).map((r) => r.line).join('\n') + '\n';
  const all = ledgerRows.map((r) => r.line).join('\n') + '\n';
  for (const w of WINDOWS) {
    writeFileSync(scratchLedger, w === 'today' ? all : cut);
    entry.arms[w] = {};
    for (const arm of ARMS) entry.arms[w][arm] = await runArm(arm, c, w);
  }
  results.push(entry);
  const line = WINDOWS.map((w) => `${w}: ` + ARMS.map((a) => `${a}=${entry.arms[w][a].firstRank ?? '-'}`).join(' ')).join(' | ');
  console.error(`${c.id.padEnd(22)} reachable=${String(reachable).padStart(4)}  ${line}`);
}

const summary = {};
for (const w of WINDOWS) {
  summary[w] = {};
  for (const a of ARMS) {
    const hits = results.filter((r) => r.arms[w][a].hit5).length;
    const ranks = results.map((r) => r.arms[w][a].firstRank);
    summary[w][a] = {
      hit5: hits, n: results.length,
      mrr50: Number((ranks.reduce((s, k) => s + (k ? 1 / k : 0), 0) / results.length).toFixed(3)),
      lookup_in_top5: results.reduce((s, r) => s + r.arms[w][a].lookupInTop5, 0),
    };
  }
}
writeFileSync(join(outDir, 'results.json'), JSON.stringify({ generated_at: new Date().toISOString(), depth: DEPTH, summary, results }, null, 2));
console.log(JSON.stringify(summary, null, 2));
