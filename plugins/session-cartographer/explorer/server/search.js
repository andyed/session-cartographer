/**
 * Hybrid search: BM25 keyword + Qdrant semantic, fused via RRF.
 * Graceful degradation — returns keyword-only if Qdrant/embeddings are down.
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import {
  epochMsFromTimestamp,
  isCandidateNoise,
  isPlanStepProgress,
  scoreBM25,
  tokenize,
} from './bm25.js';
import { projectMatcher } from './project-filter.js';
import { isResolved } from '../../scripts/sentinels.js';
import { cachedCodexMemoryStale } from '../../scripts/codex-memory-stale.js';
import { qdrantFetch } from '../../scripts/qdrant-auth.js';
import { excludedProvidersFromEnv, isExcludedProvider } from '../../scripts/provider-exclusion.js';

const QDRANT_URL = process.env.CARTOGRAPHER_QDRANT_URL || 'http://localhost:6333';
const EMBED_URL = process.env.CARTOGRAPHER_EMBED_URL || 'http://localhost:8890/v1/embeddings';
const EMBED_MODEL = process.env.CARTOGRAPHER_EMBED_MODEL || 'mxbai-embed-large';
const COLLECTION = process.env.CARTOGRAPHER_COLLECTION || 'session-cartographer';
const RRF_K = 60;
// Fused items scoring under this fraction of the top are dropped as noise.
// The fraction is taken over relevance (RRF x salience), never over the
// age-weighted score — see the trim in hybridSearch.
const NOISE_TRIM = 0.1;
// Query-time salience caps when CARTOGRAPHER_DENOISE is active (default 1):
//   PLAN_STEP_SALIENCE    routine `Plan updated: step N of M` / `Plan shown`
//                         transcript turns arrive from Qdrant at the 0.5 default
//                         salience and otherwise outrank commits and edits on
//                         any planning/roadmap query.
//   AMBIENT_FEED_SALIENCE daily Hermes molts/ledgers store up to 20 KB of wide
//                         tech-news prose at salience 0.7-0.8 in the tiny
//                         milestones ladder, so one casual shared word wins top
//                         milestone RRF slots with near-zero age decay. When the
//                         query neither scopes to hermes/frakbot, names them,
//                         nor matches all query tokens, cap at the 0.05 floor.
const PLAN_STEP_SALIENCE = 0.10;
const AMBIENT_FEED_SALIENCE = 0.05;

/**
 * Ranking parameters, read at call time like semanticEnabled() below, so a
 * test or harness that sets the environment after import is honoured.
 *
 *   lambda     exponential decay per hour (CARTOGRAPHER_DECAY_LAMBDA, 0.001 ≈
 *              a 29-day half-life; 0 disables decay).
 *   lookupMax  CARTOGRAPHER_DECAY_LOOKUP_MAX, default 10: when between 1 and
 *              this many candidates contain every query token, the query is a
 *              lookup and those candidates are not decayed. 0 disables.
 *   lookupLift CARTOGRAPHER_DECAY_LOOKUP_LIFT, default 3: those candidates'
 *              scores are then multiplied by this (liftNamed). 1 disables; a
 *              value under 1, or not a number, reads as the default.
 *   denoise    CARTOGRAPHER_DENOISE, default true ('0' disables): excludes
 *              self-referential recall invocations, echoed search envelopes,
 *              and empty plan-step ticks, and caps salience on routine
 *              plan-step turns and unrequested partial-match Hermes digests.
 *
 * scripts/cartographer-search.sh reads the same variables with the same
 * defaults; keep the two in sync.
 */
export function rankingFromEnv(env = process.env) {
  const lambda = Number.parseFloat(env.CARTOGRAPHER_DECAY_LAMBDA || '0.001');
  const lookupMax = Number.parseInt(env.CARTOGRAPHER_DECAY_LOOKUP_MAX || '10', 10);
  // Digits with at most one dot, as the CLI's `case` accepts; parseFloat would
  // read "2x" as 2 where the CLI falls back to 3.
  const liftRaw = env.CARTOGRAPHER_DECAY_LOOKUP_LIFT || '3';
  const lookupLift = /^[0-9]*\.?[0-9]*$/.test(liftRaw) && liftRaw !== '.' ? Number(liftRaw) : NaN;
  return {
    lambda: Number.isFinite(lambda) && lambda > 0 ? lambda : 0,
    lookupMax: Number.isFinite(lookupMax) ? Math.max(0, lookupMax) : 10,
    lookupLift: Number.isFinite(lookupLift) && lookupLift >= 1 ? lookupLift : 3,
    denoise: env.CARTOGRAPHER_DENOISE !== '0',
  };
}

// Promote-on-reuse access ledger — written by the CLI's --touch when /remember
// actually reads the transcript behind a result. Mirrors the activation layer
// in scripts/cartographer-search.sh:rank_fuse_and_display (the canonical
// implementation); keep the two in sync.
const ACCESS_LEDGER = process.env.CARTOGRAPHER_ACCESS_LEDGER ||
  join(process.env.CARTOGRAPHER_DEV_DIR || join(homedir(), 'Documents/dev'), 'access-ledger.jsonl');
const REUSE_WEIGHT = parseFloat(process.env.CARTOGRAPHER_REUSE_WEIGHT || '0.3');

// Opt out of the semantic leg entirely. Hybrid search reaches a live Qdrant
// instance, which is right in production and wrong anywhere the caller wants a
// deterministic keyword-only answer: unit tests handed a fixture index, offline
// work, CI, or debugging BM25 ranking without fusion noise. Without this the
// only way to isolate the leg was to point the URL at a dead port and rely on
// the connection being refused — which made a passing test depend on a service
// being *absent*, so the same suite passed on CI and failed on a dev box.
// Read at call time, not module load: ES imports are hoisted, so a module-level
// const is fixed before an importing test can set the variable.
const semanticEnabled = () => process.env.CARTOGRAPHER_SEMANTIC !== '0';

// One deadline for the whole semantic leg: the embedding, the search, and the
// range retry share it. Without one, an embedder that accepted the connection
// and never answered held the request open with no limit. 3 s sits under the
// 4 s Turbo client budget (TURBO_TIMEOUT_DEFAULT_MS), so a stalled leg still
// leaves time for the keyword answer to arrive; missing that budget costs the
// caller the portable CLI. An embedding measured 0.2-0.8 s at load average 68
// on 2026-10-16, and a filtered search 4-16 ms with the payload indexes.
// Read at call time, like semanticEnabled.
const semanticTimeoutMs = () => {
  const ms = Number(process.env.CARTOGRAPHER_SEMANTIC_TIMEOUT_MS);
  return Number.isFinite(ms) && ms > 0 ? ms : 3000;
};

/**
 * Get embedding vector for a query string.
 */
async function getEmbedding(text, signal) {
  const res = await fetch(EMBED_URL, {
    signal,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: EMBED_MODEL,
      input: `Represent this sentence for retrieval: ${text}`,
    }),
  });
  if (!res.ok) throw new Error(`Embedding failed: ${res.status}`);
  const data = await res.json();
  return data.data[0].embedding;
}

/**
 * Search Qdrant by vector similarity.
 */
const SEMANTIC_SCORE_THRESHOLD = 0.3;

async function qdrantSearch(body, signal) {
  const res = await qdrantFetch(`${QDRANT_URL}/collections/${COLLECTION}/points/search`, {
    signal,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const error = new Error(`Qdrant search failed: ${res.status}`);
    error.status = res.status;
    throw error;
  }
  return res.json();
}

/**
 * Concrete `project` values in the corpus that the requested scope selects.
 *
 * Qdrant's `match: { value }` is exact keyword equality, but every other stage
 * scopes by case-insensitive substring, so a family name reached the keyword
 * ladder as its whole family and the semantic ladder as nothing at all:
 * `--project widg` returned 20 keyword rows and 0 semantic ones, and
 * `/api/recall` (which does no registry expansion) does the same for a bare
 * `widget`. Nothing errored — the ladder was simply absent.
 *
 * Resolving the spec against the values actually present keeps one filter in
 * one query while preserving substring semantics exactly. Measured at 8-13 ms
 * over 128k resident docs (203 distinct projects) — under 1% of Turbo's 1500 ms
 * budget, so it is computed per call rather than cached, which would trade that
 * for a staleness bug the moment a new project appears.
 */
export function resolveProjectValues(index, spec) {
  const matches = projectMatcher(spec);
  const values = new Set();
  for (const [, doc] of index.docs) {
    const value = doc.event.project;
    if (value && matches(value)) values.add(value);
  }
  return [...values];
}

async function semanticSearch(query, { project, limit, sinceMs = null, beforeMs = null, projectValues = null, excludeProviders = null }) {
  // An empty resolution is a real answer, not a missing one: the scope selects
  // no project in this corpus, so the semantic leg has nothing to contribute.
  // Say so without spending an embedding call or a round trip.
  if (project && projectValues && projectValues.length === 0) return [];

  const signal = AbortSignal.timeout(semanticTimeoutMs());
  const vector = await getEmbedding(query, signal);

  const body = { vector, limit, with_payload: true, score_threshold: SEMANTIC_SCORE_THRESHOLD };
  const must = [];
  if (project) {
    // Resolved concrete names when the caller supplied an index; otherwise fall
    // back to treating the spec itself as literal names, which is what this did
    // before and is still correct for a caller that passes exact projects.
    const projects = projectValues
      ?? project.split('|').map((value) => value.trim()).filter(Boolean);
    must.push(projects.length === 1
      ? { key: 'project', match: { value: projects[0] } }
      : { should: projects.map((value) => ({ key: 'project', match: { value } })) });
  }

  // Push the time window into Qdrant instead of trimming its answer afterwards.
  // `limit` is the fusion depth, so an unfiltered query returns the 500 globally
  // nearest points across the whole corpus and the client-side window then keeps
  // whichever of those happen to fall inside it. For a short window that is
  // almost none — a 24h slice of a 109k-point collection matched 0 of 500 on the
  // feed query — so the semantic ladder contributed nothing exactly when recall
  // mattered most. With the bound in the query, the 500 are the 500 nearest
  // *within the window*.
  //
  // Qdrant compares RFC3339 payload strings chronologically (verified against
  // 1.12.1: an offset timestamp `2026-03-17T21:21:04-07:00` is correctly
  // included by `gte: 2026-03-18T00:00:00Z` and excluded by `lt` on the same
  // boundary, where a lexicographic compare would do the opposite). ~2% of this
  // corpus carries non-UTC offsets, so that distinction is load-bearing — do not
  // "simplify" this to a string compare. No payload index is required.
  const range = {};
  if (sinceMs !== null) range.gte = new Date(sinceMs).toISOString();
  if (beforeMs !== null) range.lte = new Date(beforeMs).toISOString();
  const hasRange = Object.keys(range).length > 0;
  if (hasRange) must.push({ key: 'timestamp', range });

  // Excluded producers are not a Qdrant clause. A must_not on the unindexed
  // provider field changed which non-excluded points came back (filtered HNSW
  // search is approximate): replayed on 2026-12-09, a used record lost its
  // semantic match and fell from rank 10 to 33. Ask for the depth plus a
  // margin instead, and let hybridSearch drop excluded points
  // (scripts/provider-exclusion.js).
  if (excludeProviders && excludeProviders.size > 0) body.limit = limit * 2;
  if (must.length > 0) body.filter = { must };

  let data;
  try {
    data = await qdrantSearch(body, signal);
  } catch (error) {
    // A 4xx means this Qdrant rejected the request itself — an older server
    // without datetime range support, or a payload schema that forbids the
    // clause. Retry once without the range rather than dropping the semantic
    // leg entirely: the client-side windowed() backstop still trims the answer,
    // which is the pre-pushdown behaviour and strictly better than no leg at
    // all. A 5xx or a connection failure is Qdrant being unwell, so a retry
    // would only cost latency — let those propagate.
    if (!hasRange || !(error.status >= 400 && error.status < 500)) throw error;
    body.filter = must.length > 1 ? { must: must.slice(0, -1) } : undefined;
    if (!body.filter) delete body.filter;
    data = await qdrantSearch(body, signal);
  }

  return (data.result || []).map((hit, i) => ({
    id: hit.payload?.event_id || `sem-${i}`,
    score: hit.score,
    event: hit.payload || {},
  }));
}

/**
 * Parse a temporal argument (--since / --before equivalent for the API path).
 * Mirrors scripts/cartographer-search.sh:parse_time_arg() — keep the two in sync.
 *
 * Accepts: natural phrases (today, yesterday, this morning/afternoon/evening,
 * tonight, this hour, this/last week/month), relative durations (7d, 2h, 30m,
 * 1w, 3mo, 1y), or absolute dates (2026-04-20, 2026-04-20T12:00:00).
 * Returns epoch ms, or null on parse failure.
 */
export function parseTimeArg(arg) {
  if (!arg) return null;
  const norm = String(arg).toLowerCase().trim().replace(/\s+/g, ' ');
  const now = new Date();

  // Helpers: build local-time anchors
  const atToday = (h, m = 0) => {
    const d = new Date(now); d.setHours(h, m, 0, 0); return d.getTime();
  };
  const atYesterday = (h, m = 0) => {
    const d = new Date(now); d.setDate(d.getDate() - 1); d.setHours(h, m, 0, 0); return d.getTime();
  };
  const atMonday = (offsetWeeks = 0) => {
    const d = new Date(now);
    const dow = d.getDay() || 7; // Sun=0 → 7 so Monday is dow=1
    d.setDate(d.getDate() - (dow - 1) + offsetWeeks * 7);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  };
  const atFirstOfMonth = (offsetMonths = 0) => {
    const d = new Date(now.getFullYear(), now.getMonth() + offsetMonths, 1, 0, 0, 0, 0);
    return d.getTime();
  };

  // Natural-language phrases
  switch (norm) {
    case 'today':
    case 'this day':           return atToday(0);
    case 'yesterday':
    case 'last night':         return atYesterday(0);
    case 'this morning':       return atToday(6);
    case 'this afternoon':     return atToday(12);
    case 'this evening':       return atToday(18);
    case 'tonight':            return atToday(21);
    case 'this hour': {
      const d = new Date(now); d.setMinutes(0, 0, 0); return d.getTime();
    }
    case 'this week':          return atMonday(0);
    case 'last week':          return atMonday(-1);
    case 'this month':         return atFirstOfMonth(0);
    case 'last month':         return atFirstOfMonth(-1);
  }

  // Relative duration: NUMBER + UNIT
  const rel = arg.match(/^(\d+)(d|h|m|w|mo|y)$/);
  if (rel) {
    const num = parseInt(rel[1], 10);
    const unitMs = { h: 3600e3, m: 60e3, d: 86400e3, w: 604800e3, mo: 2592000e3, y: 31536000e3 }[rel[2]];
    return now.getTime() - num * unitMs;
  }

  // Absolute date (ISO-ish)
  if (/^\d{4}-\d{2}-\d{2}/.test(arg)) {
    const t = Date.parse(arg.length === 10 ? arg + 'T00:00:00' : arg);
    if (!isNaN(t)) return t;
  }
  return null;
}

/**
 * Extract epoch ms from an event's timestamp field. Mirrors applyTimeDecay's
 * normalization. Returns null if the value cant be interpreted.
 */
function eventEpochMs(item) {
  return epochMsFromTimestamp(item.timestamp);
}

/**
 * Reciprocal Rank Fusion across two result lists.
 */
// The portable CLI does not rank one global list: it searches changelog,
// research, milestones, and tool-use separately and fuses four ranked ladders,
// so an event that is 2nd-best among milestones contributes 1/(60+2) even when
// routine tool events would bury it in a global ranking. The warm path fused a
// single deduplicated keyword list against semantic, which is why milestone and
// research events vanished from accelerated results: at corpus scale a /wrapup
// milestone lands past rank 400 globally and contributes almost nothing, or
// falls outside FUSION_DEPTH entirely. Bucket by the ingest-time `_source` tag
// (jsonl.js resolves each event to exactly one domain source, preferring the
// domain log over changelog) and fuse the ladders the way the CLI does.
function bucketBySource(items) {
  const buckets = new Map();
  for (const item of items) {
    const source = item.event?._source || 'changelog';
    if (!buckets.has(source)) buckets.set(source, []);
    buckets.get(source).push(item);
  }
  return [...buckets.entries()].map(([source, list]) => ({ source, list }));
}

// `exemptIds` and `fullIds` (fusion ids) come back as `exempt` and `full`, Sets
// of the output items themselves, so salience and activation can test them
// without attaching private fields to response items.
// Weight on the semantic ladder's RRF votes. The keyword pool is split into one
// ladder per source, so a record the keyword legs agree on collects several
// votes while the semantic leg casts one. Read per call so the retrieval
// bake-off can set it per arm. Default 1 is the shipped fusion; a non-finite or
// negative value falls back to 1.
function semanticLadderWeight() {
  const w = parseFloat(process.env.CARTOGRAPHER_RRF_SEMANTIC_WEIGHT ?? '1');
  return Number.isFinite(w) && w >= 0 ? w : 1;
}

function rrfFuseMany(ladders, limit, exemptIds = null, fullIds = null) {
  const scores = new Map();
  const semanticWeight = semanticLadderWeight();
  for (const { source, list } of ladders) {
    const weight = source === 'semantic' ? semanticWeight : 1;
    for (let rank = 0; rank < list.length; rank++) {
      const { id, event } = list[rank];
      const rrfScore = weight / (RRF_K + rank + 1);
      if (scores.has(id)) {
        const entry = scores.get(id);
        entry.score += rrfScore;
        entry.sources.add(source);
        if (!entry.event.deeplink && event.deeplink) {
          entry.event = { ...event, ...entry.event, deeplink: event.deeplink };
        }
      } else {
        scores.set(id, { id, score: rrfScore, sources: new Set([source]), event });
      }
    }
  }
  const exempt = new Set();
  const full = new Set();
  const items = [...scores.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((entry) => {
      const item = {
        ...entry.event,
        _score: entry.score,
        _sources: [...entry.sources].join('+'),
      };
      if (exemptIds?.has(entry.id)) exempt.add(item);
      if (fullIds?.has(entry.id)) full.add(item);
      return item;
    });
  return { items, exempt, full };
}

/**
 * The candidates a lookup names, or null when the query is a browse.
 *
 * A query names a record when only a handful of candidates contain all of its
 * tokens: a colleague's name plus "feedback", a commit subject half-remembered, the three odd
 * words of a decision. Age says nothing about whether that record is the
 * answer, so those candidates are not decayed. A query whose tokens many
 * records share — "deploy fix", "shader" — is a browse, and for a browse
 * recency is the right tiebreak, so everything decays as before.
 *
 * Why a switch and not a gentler curve: fusion is rank-based, and RRF has
 * almost no dynamic range. Rank 1 in one ladder scores 1/61, rank 10 scores
 * 1/70, and a rank-1 partial match in another ladder scores 1/61 too. A known
 * item survives the top 10 only if its age multiplier stays within a few
 * percent of 1, so any decay strong enough to order a browse by recency
 * buries old lookups, whatever its shape. Measured 2026-10-16 on 204k live
 * events (semantic leg off; 240 known items, 60 per age bucket; 40 recency
 * cases), known-item S@10 by age <7d/7-30d/30-90d/90d+, recency S@10 last:
 *
 *   exp λ=0.001, as shipped before      0.98/0.85/0.62/0.15   0.65
 *   power-law t^-0.5                    0.98/0.77/0.62/0.30   0.72
 *   ACT-R base-level, d=0.05            0.80/0.53/0.60/0.72   0.47
 *   ACT-R base-level, d=0.5             0.97/0.70/0.60/0.30   0.70
 *   no decay (salience applied)         0.35/0.43/0.63/0.85   0.03
 *   exp λ=0.001 + this exemption        0.98/1.00/0.98/1.00   0.65
 *
 * No single curve keeps both kinds of case; d trades the archive for the
 * week. With the exemption every curve tested reaches 0.97-1.00 in every
 * bucket. Exp stays the browse curve, decided 2026-10-17 with a third case
 * kind, since both metrics above reward a steeper curve: the nine graded
 * demo/truth queries, on the corpus as it stood when they were labeled
 * (their sessions then 4-10 days old). Every power-law form with the
 * exemption (ACT-R base-level d=0.3 and 0.5, t^-0.5) lost topical P@10 on
 * two or three queries and won none, 0.40-0.42 against 0.48. Below about
 * d/λ (12-21 days) a power law is the steeper curve, and that is where a
 * browse's material lives (docs/SCORING.md, "Choosing the browse curve").
 *
 * The count is over every keyword candidate that survived scope, window and
 * stale-memory filtering, before FUSION_DEPTH and before delta serving (which
 * the client applies afterwards), so what a query names does not depend on
 * what this session was already shown. The CLI's rank_fuse counts the same
 * set from bm25-search.awk's `full` column.
 */
function lookupExemption(keywordPool, lookupMax) {
  if (!(lookupMax > 0)) return null;
  const full = new Set();
  for (const entry of keywordPool) {
    if (!entry.full) continue;
    full.add(entry.id);
    if (full.size > lookupMax) return null;
  }
  return full.size > 0 ? full : null;
}

/**
 * Relative noise trim over relevance: drop items scoring under NOISE_TRIM of
 * the best RRF x salience score. It runs before activation on purpose. Run
 * after decay, as it did until 2026-10-16, it removed old items for their age
 * rather than their relevance: a near-exact match on a 120-day-old record
 * decays to ~6% of its score and fell under a tenth of a recent partial
 * match's, so it left the pool entirely. In the live measurement 51 of 60
 * known items older than 90 days missed the top 10, and 50 of those were not
 * ranked low but absent.
 */
function trimNoise(items) {
  let top = 0;
  for (const item of items) if (item._score > top) top = item._score;
  if (!(top > 0)) return items;
  const floor = top * NOISE_TRIM;
  return items.filter((item) => item._score >= floor);
}

/**
 * Aggregate the access ledger: event_id → { n, lastMs, sum } where sum is the
 * ACT-R-style frequency term Σ 1/sqrt(days_since_access). Re-read per query —
 * the ledger is tiny, the server is long-running, and the sums are
 * time-varying (an access counts less as it ages), so caching would freeze
 * them. Missing or unreadable ledger → empty map → no behavior change.
 */
function loadAccessLedger() {
  const map = new Map();
  let raw;
  try {
    raw = readFileSync(ACCESS_LEDGER, 'utf8');
  } catch {
    return map;
  }
  const now = Date.now();
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    // Fetching is inspection, not endorsement. Preserve historical
    // transcript_read/source-less use records, matching the portable CLI.
    if (rec.source === 'result_fetched') continue;
    const id = rec.event_id;
    const ts = Date.parse(rec.timestamp || '');
    if (!id || isNaN(ts)) continue;
    // Floor ~30min — guards div-by-zero and clock skew
    const days = Math.max(0.02, (now - ts) / 86400e3);
    const entry = map.get(id) || { n: 0, lastMs: 0, sum: 0, times: [] };
    entry.n += 1;
    entry.lastMs = Math.max(entry.lastMs, ts);
    entry.sum += 1 / Math.sqrt(days);
    entry.times.push(ts);
    map.set(id, entry);
  }
  return map;
}

/** True when an item is an unattended Hermes digest/ledger/cron artifact (not an authored coding wrapup). */
function isHermesAmbient(item) {
  const id = String(item?.event_id || '');
  const type = String(item?.type || item?.milestone || item?.source || '').toLowerCase();
  if (/^(?:milestone_)?hermes_(?:molt|ledger|learning|cron_run|artifact)$/.test(type)) return true;
  return /^hermes-(?:molt|ledger|learning|cron)-|^turn-hermes-cron_/i.test(id);
}

/** True when the caller explicitly scoped to or asked for Hermes / FrakBot molts. */
function wantsHermesAmbient(query, project) {
  if (/(?:hermes|frakbot)/i.test(String(project || ''))) return true;
  return /(?:^|[^a-z0-9_])(?:hermes|frakbot|molts?)(?:[^a-z0-9_]|$)/i.test(String(query || ''));
}

function applySalience(items, {
  denoise = true,
  query = '',
  project = '',
  full = null,
  exempt = null,
  distinctQueryTokens = 0,
} = {}) {
  const keepHermes = !denoise || wantsHermesAmbient(query, project);
  const isLookup = Boolean(exempt?.size);
  for (const item of items) {
    const raw = Number(item.salience);
    let salience = Number.isFinite(raw) ? raw : 0.5;
    if (denoise) {
      if (isPlanStepProgress(item, query)) {
        salience = Math.min(salience, PLAN_STEP_SALIENCE);
      }
      if (!keepHermes && isHermesAmbient(item)) {
        const qualified = Boolean(full?.has(item)) && (distinctQueryTokens >= 2 || isLookup);
        if (!qualified) salience = Math.min(salience, AMBIENT_FEED_SALIENCE);
      }
    }
    item._score *= salience;
  }
  return items;
}

/**
 * Multiply the candidates a lookup names by `lift` (default 3) after decay.
 *
 * Skipping decay keeps a named record on the page; it does not put it first.
 * RRF is flat (1/61 for a rank-1 hit in any ladder) and a week of exp decay
 * costs 15%, so salience decides. Of the 92 known items the exemption
 * alone left off rank 1 on the live corpus, 78 lost to a record that did not
 * hold every query token: 72 of those were salience 0.7-0.8, mostly milestones
 * (median age 7.6 days), against targets at 0.25-0.5, mostly web fetches. The
 * other 14 lost to another named record, which no lift reorders. Measured
 * 2026-10-17 (semantic leg off, 206,896 live events, 240 known items, 60 per
 * age bucket), known-item S@1 pooled, S@10 pooled:
 *
 *   exemption only, as shipped 2026-10-16   148/240 = 0.62   234/240
 *   lift 1.5                                208/240 = 0.87   239/240
 *   lift 2                                  217/240 = 0.90   240/240
 *   lift 3                                  221/240 = 0.92   240/240
 *   lift-first (every named item on top)    222/240 = 0.93   240/240
 *
 * No case lost rank under any lift, the 40 recency cases ranked identically
 * (none is a lookup), and the graded topical queries scored the same P@10 on
 * both the live corpus and the corpus as of their labeling (P@5 rose on two,
 * fell on none). The power-law curves that reached S@1 0.85-0.98 did it by
 * decaying everything else harder, which cost topical P@10 0.06-0.08; this
 * leaves the browse curve alone (docs/SCORING.md, "Lifting named records").
 *
 * A number is a fixed factor. 'first', reachable only through hybridSearch's
 * `ranking` option, is the smallest factor that puts every named candidate
 * above every other item, computed per query; scripts/age-curve.js measures it
 * as the family's ceiling. Either way it is a score change, not a sort tier:
 * the CLI's --min-score stops at the first row under the floor while
 * turbo-search-client.js filters, so scores out of rank order would make the
 * two engines drop different rows.
 */
function liftNamed(items, exempt, lift) {
  if (!exempt?.size || lift === 1 || lift == null) return;
  let factor = lift;
  if (lift === 'first') {
    let topOther = 0;
    let minNamed = Infinity;
    for (const item of items) {
      if (exempt.has(item)) minNamed = Math.min(minNamed, item._score);
      else topOther = Math.max(topOther, item._score);
    }
    if (!(minNamed > 0) || !Number.isFinite(minNamed)) return;
    factor = Math.max(1, (topOther / minNamed) * 1.000001);
  }
  if (!(Number.isFinite(factor) && factor > 0) || factor === 1) return;
  for (const item of items) if (exempt.has(item)) item._score *= factor;
}

/**
 * Apply activation: Ebbinghaus time-decay + promote-on-reuse.
 * score *= exp(-lambda * hours_since_last_use) * reuse_boost
 *
 * "Last use" is the event timestamp or the most recent recorded access,
 * whichever is newer — reuse refreshes recency. reuse_boost =
 * 1 + REUSE_WEIGHT * Σ 1/sqrt(days_since_access), capped at 2.0 so reuse
 * breaks ties without overpowering relevance. Events with no recorded
 * access score exactly as before. Items in `exempt` (the candidates a lookup
 * names, see lookupExemption) keep the reuse boost, skip the decay and take
 * the lookup lift (liftNamed). Mirrors
 * the awk activation block in scripts/cartographer-search.sh — keep the two in
 * sync.
 *
 * `decay` is an evaluation seam: scripts/age-curve.js passes an alternative
 * curve through hybridSearch's `ranking` option to measure it. It receives
 * { hours, eventHours, accessHours } — the reuse-refreshed age, the event's
 * own age, and the age of every recorded access — and returns the factor, so
 * a candidate like ACT-R base-level activation can fold rehearsals in itself;
 * such an arm passes `reuseBoost: false` to switch the separate boost off.
 * Production callers pass none and get exp(-lambda * hours) with the boost.
 */
function applyActivation(items, { lambda, decay = null, exempt = null, reuseBoost = true, lookupLift = 1 }) {
  const accesses = REUSE_WEIGHT > 0 || decay ? loadAccessLedger() : new Map();
  const decaying = Boolean(decay) || lambda > 0;
  const now = Date.now();
  for (const item of items) {
    const acc = accesses.get(item.event_id);
    if (acc && reuseBoost && REUSE_WEIGHT > 0) {
      item._score *= Math.min(2.0, 1 + REUSE_WEIGHT * acc.sum);
      item._reuseCount = acc.n;
    }
    if (decaying && !exempt?.has(item)) {
      const rawTs = item.timestamp;
      let epoch = 0;
      if (typeof rawTs === 'string' && rawTs.startsWith('20')) {
        epoch = new Date(rawTs).getTime();
      } else if (rawTs) {
        const num = Number(rawTs);
        if (!isNaN(num)) epoch = num > 1e12 ? num : num * 1000;
      }
      if (epoch > 0) {
        const eventHours = Math.max(0, (now - epoch) / 3600000);
        if (acc && acc.lastMs > epoch) epoch = acc.lastMs;
        const hours = Math.max(0, (now - epoch) / 3600000);
        item._score *= decay
          ? decay({ hours, eventHours, accessHours: acc ? acc.times.map((t) => Math.max(0, (now - t) / 3600000)) : [] })
          : Math.exp(-lambda * hours);
      }
    }
  }
  liftNamed(items, exempt, lookupLift);
  // Re-sort after activation adjustment. Always, even with nothing to weigh:
  // salience has already changed the scores since fusion sorted them, and the
  // early return that used to sit here left a λ=0 ranking in pre-salience
  // order — so the warm path ignored salience exactly when decay was off,
  // while the CLI, which applies salience at ingestion, did not.
  items.sort((a, b) => b._score - a._score);
  return items;
}

/**
 * Compute facets over a result set — project, type, source, and time distributions.
 */
export function computeFacets(items) {
  const projMap = new Map();
  const typeMap = new Map();
  const srcMap = new Map();
  const quadMap = new Map();
  const provMap = new Map();
  const monthMap = new Map();
  const dayMap = new Map();
  let oldest = null, newest = null;

  for (const item of items) {
    // Project
    const proj = item.project;
    if (proj) projMap.set(proj, (projMap.get(proj) || 0) + 1);

    // Event type
    const type = item.type || item.milestone || '';
    if (type) typeMap.set(type, (typeMap.get(type) || 0) + 1);

    // Diff shape quadrant (Tier 3)
    const quad = item.diff_shape?.quadrant;
    if (quad) quadMap.set(quad, (quadMap.get(quad) || 0) + 1);

    // Producing agent. Half this corpus is Codex, and both ladders already
    // carry the field — the keyword leg straight off the event, the semantic
    // leg out of the Qdrant payload. Route it through isResolved() so the
    // pipeline's three spellings of absence do not become a third agent.
    if (isResolved(item.provider)) {
      const prov = String(item.provider).trim().toLowerCase();
      provMap.set(prov, (provMap.get(prov) || 0) + 1);
    }

    // Sources (split compound like "keyword+semantic")
    const sources = (item._sources || '').split('+');
    for (const s of sources) {
      if (s) srcMap.set(s, (srcMap.get(s) || 0) + 1);
    }

    // Time buckets — normalize timestamps to ISO strings
    const rawTs = item.timestamp;
    let ts = '';
    if (typeof rawTs === 'string' && rawTs.startsWith('20')) {
      ts = rawTs;
    } else if (rawTs) {
      // Numeric epoch (seconds or milliseconds) → ISO
      const num = Number(rawTs);
      if (!isNaN(num)) {
        const d = new Date(num > 1e12 ? num : num * 1000);
        ts = d.toISOString();
      }
    }
    if (ts) {
      const month = ts.slice(0, 7);  // YYYY-MM
      const day = ts.slice(0, 10);    // YYYY-MM-DD
      if (/^\d{4}-\d{2}$/.test(month)) monthMap.set(month, (monthMap.get(month) || 0) + 1);
      if (/^\d{4}-\d{2}-\d{2}$/.test(day)) dayMap.set(day, (dayMap.get(day) || 0) + 1);
      if (!oldest || ts < oldest) oldest = ts;
      if (!newest || ts > newest) newest = ts;
    }
  }

  const sortDesc = (map, max) =>
    [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, max).map(([name, count]) => ({ name, count }));

  const sortChron = (map, max) =>
    [...map.entries()].sort((a, b) => b[0].localeCompare(a[0])).slice(0, max).map(([name, count]) => ({ name, count }));

  return {
    projects: sortDesc(projMap, 5),
    types: sortDesc(typeMap, 5),
    quadrants: sortDesc(quadMap, 4),
    sources: sortDesc(srcMap, 5),
    providers: sortDesc(provMap, 4),
    time: {
      oldest: oldest ? oldest.slice(0, 10) : null,
      newest: newest ? newest.slice(0, 10) : null,
      months: sortChron(monthMap, 6),
      days: sortChron(dayMap, 7),
    },
  };
}

/**
 * Run hybrid search: BM25 + optional Qdrant, fused via RRF.
 * Returns full fusion pool (up to 500) + facets. Client paginates.
 *
 * `ranking` overrides rankingFromEnv() field by field ({ lambda, lookupMax,
 * decay, reuseBoost, lookupLift }); only scripts/age-curve.js and tests pass it.
 */
export async function hybridSearch(index, query, { project = '', sinceMs = null, beforeMs = null, ranking = null } = {}) {
  const started = performance.now();
  const {
    lambda,
    lookupMax,
    decay = null,
    reuseBoost = true,
    lookupLift = 1,
    denoise = true,
  } = { ...rankingFromEnv(), ...(ranking || {}) };
  // Producers recall leaves out: the user's setting unless the caller names a
  // set (eval and tests do). Off by default.
  const excludeProviders = ranking?.excludeProviders !== undefined
    ? new Set(ranking.excludeProviders)
    : excludedProvidersFromEnv();
  const kept = (entry) => !isExcludedProvider(entry.event, excludeProviders);
  const FUSION_DEPTH = 500;
  // Native Codex memory imports are append-only revisions. The small derived
  // id list suppresses replaced/removed versions in both search ladders.
  // Cached across queries: a stat per search, a re-read only after an import.
  const staleMemory = cachedCodexMemoryStale();
  // Always run BM25 and get full pool
  const keywordStarted = performance.now();
  const bm25All = scoreBM25(index, query, { project, sinceMs, beforeMs, denoise });
  const keywordMs = performance.now() - keywordStarted;

  // Try semantic search
  let semanticAll = [];
  const useSemantic = semanticEnabled();
  let semanticStatus = useSemantic ? 'available' : 'disabled';
  const semanticStarted = performance.now();
  if (useSemantic) {
    try {
      semanticAll = await semanticSearch(query, {
        project, limit: FUSION_DEPTH, sinceMs, beforeMs,
        projectValues: project ? resolveProjectValues(index, project) : null,
        excludeProviders,
      });
    } catch (error) {
      semanticStatus = 'unavailable';
    }
  }
  const semanticMs = performance.now() - semanticStarted;

  const fusionStarted = performance.now();
  let fusedItems = [];
  let keywordCount = bm25All.total;
  let semanticCount = semanticAll.length;

  // Temporal window: --since / --before equivalent. This MUST run before the
  // FUSION_DEPTH truncation. Ranking is global, so slicing first keeps the 500
  // best matches across all time and only then asks which fall inside the
  // window — and on a six-figure corpus a 24-hour window is barely 1% of
  // events, so almost everything recent was discarded before the filter ever
  // saw it. The daily pulse returned 2 results where the portable path returned
  // 15, against 1,641 changelog rows written in that same window.
  // Items with no parseable timestamp are dropped when a window is active,
  // mirroring the CLI at scripts/cartographer-search.sh:rank_fuse.
  // Both pools are now ALSO bounded at their source — scoreBM25 filters before
  // it truncates, and semanticSearch puts a `timestamp` range clause in the
  // Qdrant query — so this is the backstop rather than the only filter. It has
  // to stay: the semantic pushdown can be absent (a server without datetime
  // range support falls back to an unbounded query), and a pool that arrives
  // unbounded must still be trimmed here.
  const windowed = (list, getEvent) => {
    if (sinceMs === null && beforeMs === null) return list;
    return list.filter((entry) => {
      const ts = eventEpochMs(getEvent(entry));
      if (ts === null) return false;
      if (sinceMs !== null && ts < sinceMs) return false;
      if (beforeMs !== null && ts > beforeMs) return false;
      return true;
    });
  };

  // Excluded producers leave both pools before the FUSION_DEPTH slice, as the
  // window does. The semantic leg fetched twice the depth for this.
  const keywordPool = windowed(bm25All.items, (entry) => entry.event)
    .filter((entry) => !staleMemory.has(entry.event?.event_id) && kept(entry))
    .filter((entry) => !denoise || !isCandidateNoise(entry.event, query));
  const semanticPool = windowed(semanticAll, (entry) => entry.event)
    .filter((entry) => !staleMemory.has(entry.event?.event_id) && kept(entry))
    .filter((entry) => !denoise || !isCandidateNoise(entry.event, query));

  const fullIds = new Set();
  for (const entry of keywordPool) if (entry.full) fullIds.add(entry.id);
  const distinctQueryTokens = String(query || '').includes('*') ? 0 : new Set(tokenize(String(query || ''))).size;

  const keywordLadders = bucketBySource(keywordPool.slice(0, FUSION_DEPTH));
  let exempt = null;
  let full = null;
  if (semanticPool.length > 0 || keywordLadders.length > 0) {
    const ladders = [...keywordLadders];
    if (semanticPool.length > 0) ladders.push({ source: 'semantic', list: semanticPool.slice(0, FUSION_DEPTH) });
    ({ items: fusedItems, exempt, full } = rrfFuseMany(
      ladders,
      FUSION_DEPTH,
      lookupExemption(keywordPool, lookupMax),
      fullIds,
    ));
  }

  // Weight by write-time salience before activation, exactly as the portable
  // fusion does at scripts/cartographer-search.sh (`score = 1/(60+rank) * sal`).
  // Without this the warm path ranked a /wrapup milestone (0.9) and a routine
  // bash command (0.2) identically on relevance alone, and since routine tool
  // events outnumber deliberate ones by orders of magnitude in the corpus, every
  // milestone and research event fell below the noise-tail cut. Measured on five
  // targeted queries the warm path returned 0-1 milestones where the portable
  // path returned 2-6 — the material /wrapup exists to create was the material
  // Turbo silently dropped. Missing salience defaults to 0.5 (neutral), matching
  // the portable default for events written before the field existed.
  applySalience(fusedItems, { denoise, query, project, full, exempt, distinctQueryTokens });

  // Trim the noise tail on relevance, then weigh by age. The order is the
  // fix: trimming after decay cut old records for being old (trimNoise).
  fusedItems = trimNoise(fusedItems);

  // Activation: time-decay + promote-on-reuse. It reorders the trimmed pool
  // and removes nothing. A lookup's named candidates skip the decay
  // (lookupExemption) and are lifted (liftNamed); everything else decays as
  // before.
  applyActivation(fusedItems, { lambda, decay, exempt, reuseBoost, lookupLift });
  const fusionMs = performance.now() - fusionStarted;

  return {
    items: fusedItems,
    fusedCount: fusedItems.length,
    keywordCount,
    semanticCount,
    facets: computeFacets(fusedItems),
    semanticStatus,
    stagesMs: {
      keyword: Number(keywordMs.toFixed(3)),
      semantic: Number(semanticMs.toFixed(3)),
      fusion_activation: Number(fusionMs.toFixed(3)),
      total: Number((performance.now() - started).toFixed(3)),
    },
  };
}
