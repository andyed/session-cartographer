/**
 * BM25 scorer — ported from scripts/bm25-search.awk
 * In-memory index with incremental updates.
 */
import { projectMatcher } from './project-filter.js';
import { epochMsFromTimestamp } from './event-time.js';

// Re-exported, not defined here. The substring rule originally lived in this
// file, and the semantic-scope fix in search.js imports it from this path;
// moving it to project-filter.js so the facts path could share one definition
// would otherwise break that import the moment the two branches meet — an
// import error rather than a textual conflict, so no merge tool would flag it.
// Keep this line until every caller names project-filter.js directly.
export { projectMatcher };

const K1 = 1.2;
const B = 0.75;

/**
 * Tokenize text into lowercase alphanumeric terms.
 * Matches the awk: split(tolower(body), words, /[^a-z0-9]+/)
 */
export function tokenize(text) {
  // Normalize accented characters to ASCII (résumé → resume, über → uber)
  // then split on non-alphanumeric. Handles European languages without
  // breaking the simple tokenizer. CJK/RTL still needs semantic search.
  const normalized = text.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  return normalized.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/**
 * Extract searchable text from an event. Human-readable fields drive most
 * matches, while identifiers remain addressable for exact recall.
 */
export function extractSearchText(event) {
  // Concatenate all text fields — URL should always be searchable
  // even when summary exists
  const parts = [
    event.summary,
    event.description,
    event.display,
    event.prompt,
    event.url,
    event.query,
    event.title,
    event.event_id,
    event.milestone,
  ].filter(Boolean);
  return parts.join(' ');
}

/**
 * Build a BM25 index from an array of events.
 */
export function buildIndex(events) {
  const index = {
    docs: new Map(),    // eventId → { tokens, tf: Map<term, count>, length, event }
    df: new Map(),      // term → number of docs containing it
    totalLength: 0,
    avgdl: 0,
  };

  for (const event of events) {
    addToIndex(index, event);
  }

  return index;
}

/**
 * Add a single event to the index. Used for initial build and incremental updates.
 */
export function addToIndex(index, event) {
  const id = event.event_id || event.milestone || `${event._source}-${index.docs.size}`;

  // Skip duplicates
  if (index.docs.has(id)) return;

  const text = extractSearchText(event);
  if (!text) return;

  const tokens = tokenize(text);
  const tf = new Map();
  for (const token of tokens) {
    tf.set(token, (tf.get(token) || 0) + 1);
  }

  // Update document frequencies
  const seen = new Set();
  for (const token of tokens) {
    if (!seen.has(token)) {
      seen.add(token);
      index.df.set(token, (index.df.get(token) || 0) + 1);
    }
  }

  index.docs.set(id, { tokens, tf, length: tokens.length, event });
  index.totalLength += tokens.length;
  index.avgdl = index.totalLength / index.docs.size;
}

/**
 * Score all documents against a query. Returns sorted results (highest first).
 */
/**
 * Expand wildcard tokens (e.g., "hallucinat*") into matching terms from the index.
 * Returns expanded token list with wildcards replaced by all matching terms.
 */
function expandWildcards(rawQuery, dfMap) {
  // Split on whitespace, preserving wildcards (don't run through tokenize which strips *)
  const parts = rawQuery.toLowerCase().split(/\s+/).filter(Boolean);
  const expanded = [];

  for (const part of parts) {
    if (part.endsWith('*') && part.length > 2) {
      // Prefix match against all terms in the DF map
      const prefix = part.slice(0, -1).replace(/[^a-z0-9]/g, '');
      if (prefix.length < 2) continue;

      for (const term of dfMap.keys()) {
        if (term.startsWith(prefix)) {
          expanded.push(term);
        }
      }
      // If no matches, keep the prefix as a literal (best effort)
      if (!expanded.some(t => t.startsWith(prefix))) {
        expanded.push(prefix);
      }
    } else {
      // Normal token — run through tokenize
      expanded.push(...tokenize(part));
    }
  }

  return [...new Set(expanded)]; // deduplicate
}

// Re-exported from event-time.js, not defined here. The window applied before
// BM25 truncation and the window applied after fusion must not disagree about
// what a row's time is — and neither must the facts path, which windows the
// same corpus with the same rule. Two independently correct copies existed
// briefly, each documented as "the one definition"; that arrangement stays
// correct only until someone fixes one of them.
export { epochMsFromTimestamp };

const EMPTY_PLAN_BODY_MIN_CHARS = 16;

const CARTO_SCRIPT_STEM_RE = /(?:^|[^a-z0-9_])(?:cartographer-(?:search|facts|pulse|feed|standup|turbo|mcp|collision)|(?:hit-rate|abandonment|prompt-intent)-report|(?:session|day|trust)-digest|age-curve|eval-search|recall-join|codex-call-evidence|recall-practice-audit)(?:[^a-z0-9_]|$)/i;

const CARTO_SCRIPT_FILE_PATTERN = '(?:cartographer-(?:search|facts|pulse|feed|standup|turbo|mcp|collision)\\.(?:sh|js)|(?:hit-rate|abandonment|prompt-intent)-report\\.js|(?:session|day|trust)-digest\\.js|(?:age-curve|eval-search|recall-join|codex-call-evidence|recall-practice-audit)\\.js)';

const SELF_BASH_EXEC_RE = new RegExp(
  'cartographer_purpose='
  + '|(?:\\[\\s+-[fx]\\s+|(?:^|[^a-z0-9_])test\\s+-[fx]\\s+)[^;&|]*' + CARTO_SCRIPT_FILE_PATTERN + '(?:[^a-z0-9_.-]|$)'
  + '|(?:^|[^a-z0-9_])(?:bash|sh|zsh|node)\\s+(?:-[a-z]+\\s+)*["\'`]?(?:[^\\s"\'`;|&()]*\\/)?' + CARTO_SCRIPT_FILE_PATTERN + '(?:[^a-z0-9_.-]|$)'
  + '|(?:^\\s*ran:\\s*|[;&|()\\n`]\\s*)(?:[a-z_][a-z0-9_]*=(?:"[^"]*"|\'[^\']*\'|[^\\s;&|()]+)\\s+)*["\'`]?(?:[^\\s"\'`;|&()]*\\/)?' + CARTO_SCRIPT_FILE_PATTERN + '(?:[^a-z0-9_.-]|$)',
  'i',
);

const RECALL_STDOUT_ECHO_RE = /^\s*(?:===\s*searching for:\s*"|recall\s+"[^"]*"\s+[^0-9a-z"]+\s+\d+\s+results?(?:[^a-z0-9]|$)|\(turbo:\s+warm explorer via\s|\(call_id:\s*call-|===\s*(?:evt|git|turn|hermes|memory)-[a-z0-9_.-]+\s*===\s|===\s*thread for:\s|launching skill:\s*(?:session-cartographer:)?remember(?:[^a-z0-9_-]|$))/i;

const PLAN_STEP_PREFIX_RE = /^\s*(?:plan updated:\s*step\s+\d+\s+of\s+\d+|plan shown\s*\(\d+\s+steps?\))/i;
const PLAN_STEP_STRIP_RE = /^(?:\s*(?:plan updated:\s*step\s+\d+\s+of\s+\d+(?:\s+is\s+[a-z ]+)?\.?|plan shown\s*\(\d+\s+steps?\)\.?))+|\s*\|\s*project:\s*\S+\s*$/gi;

/**
 * Primary human-readable summary text for hygiene checks. Mirrors the CLI's
 * summary/display/description/prompt chain without folding in event_id or cwd.
 */
function primarySummary(event) {
  return String(event?.summary || event?.display || event?.description || event?.prompt || '');
}

/** True when the caller explicitly names one of Cartographer's retrieval/report scripts. */
export function queryNamesCartoScript(query) {
  return CARTO_SCRIPT_STEM_RE.test(String(query || ''));
}

/**
 * True when an event is an agent `tool_bash` command executing Cartographer's
 * own retrieval, digest, or telemetry scripts (not grepping/diffing/editing them),
 * and the caller did not explicitly query for that script.
 *
 * Self-recall bash commands embed the prior query words verbatim in `summary`,
 * which otherwise earns `full = true` on subsequent recalls of those words —
 * both vaulting the bash command via lookup lift and inflating `full.size`
 * past `CARTOGRAPHER_DECAY_LOOKUP_MAX` to disable archival lookup exemption.
 */
export function isSelfBashNoise(event, query) {
  if (queryNamesCartoScript(query)) return false;
  const type = String(event?.type || event?.source || '').toLowerCase();
  const sum = primarySummary(event);
  if (type !== 'tool_bash' && !/^\s*ran:\s/i.test(sum)) return false;
  return SELF_BASH_EXEC_RE.test(sum);
}

/**
 * True when a candidate's summary is Cartographer's own search/get/thread
 * stdout or MCP `recall` envelope indexed from a tool-result transcript turn.
 */
export function isRecallEchoNoise(event, query) {
  if (queryNamesCartoScript(query)) return false;
  return RECALL_STDOUT_ECHO_RE.test(primarySummary(event));
}

/** True when a candidate starts with a routine `Plan updated: step N of M` / `Plan shown` banner. */
export function isPlanStepProgress(event, query) {
  if (/plan\s+(?:updated|shown)/i.test(String(query || ''))) return false;
  return PLAN_STEP_PREFIX_RE.test(primarySummary(event));
}

/**
 * True when a routine plan-progress row carries no substantive content once the
 * repeated `Plan updated: step N of M` / `Plan shown` banner and trailing
 * `| project: ...` suffix are stripped.
 */
export function isEmptyPlanStep(event, query) {
  if (!isPlanStepProgress(event, query)) return false;
  const rest = primarySummary(event).replace(PLAN_STEP_STRIP_RE, '').trim();
  return rest.length < EMPTY_PLAN_BODY_MIN_CHARS;
}

/**
 * Candidate-level recall hygiene shared by `scoreBM25`, `hybridSearch`,
 * `bm25-search.awk` (pass 2 only, keeping pass-1 IDF intact), and the CLI's
 * `rank_fuse_and_display`. Drops self-referential recall invocations, echoed
 * search-result envelopes, and contentless plan-step ticks before truncation
 * and before lookup-exemption counting.
 */
export function isCandidateNoise(event, query) {
  return isSelfBashNoise(event, query)
    || isRecallEchoNoise(event, query)
    || isEmptyPlanStep(event, query);
}

export function scoreBM25(index, query, {
  project,
  limit = 15,
  sinceMs = null,
  beforeMs = null,
  denoise = process.env.CARTOGRAPHER_DENOISE !== '0',
} = {}) {
  // Expand wildcards before tokenizing
  const hasWildcard = query.includes('*');
  const queryTokens = hasWildcard
    ? expandWildcards(query, index.df)
    : tokenize(query);
  // Same shape as a scored result. A bare [] here (left over from before the
  // return became { items, total }) crashed /api/search on any query with no
  // letters or digits — punctuation, CJK — and on an empty index.
  const none = { items: [], total: 0 };
  if (queryTokens.length === 0) return none;

  const N = index.docs.size;
  if (N === 0) return none;

  const results = [];
  // Shared with the facts path. A census and a recall over the same --project
  // that disagreed about scope would each be defensible and there would be no
  // way to tell which one described the corpus the caller asked for.
  const matchesProject = projectMatcher(project);

  const windowed = sinceMs !== null || beforeMs !== null;

  // `full` marks a document containing every distinct query token: the
  // candidates a query names outright. hybridSearch counts them to tell a
  // lookup from a browse (see lookupExemption there). bm25-search.awk emits
  // the same flag as its tenth column, by the same rule: presence only, no
  // corpus statistics, so the two engines agree on which documents are full
  // even though their idf differs (one global index here, one per log there).
  // A wildcard expands to every matching vocabulary term, which no document
  // contains all of, so a wildcard query names nothing.
  const distinctTokens = hasWildcard ? [] : [...new Set(queryTokens)];

  for (const [id, doc] of index.docs) {
    if (!matchesProject(doc.event.project)) continue;

    // Time filter, applied here rather than to the returned ranking. The caller
    // truncates this list to FUSION_DEPTH, so windowing afterwards keeps the 500
    // globally best matches and then asks which fall inside the window — for a
    // short window that is almost none, and the keyword ladder reached fusion
    // empty while every stage reported success. Scoring is unaffected: N, df and
    // avgdl come from the whole index, so an in-window document scores exactly
    // what it scores unwindowed. A row with no parseable timestamp is dropped
    // when a window is active, matching hybridSearch and the CLI's rank_fuse.
    if (windowed) {
      const ts = epochMsFromTimestamp(doc.event.timestamp);
      if (ts === null) continue;
      if (sinceMs !== null && ts < sinceMs) continue;
      if (beforeMs !== null && ts > beforeMs) continue;
    }

    let score = 0;
    for (const q of queryTokens) {
      const termTf = doc.tf.get(q) || 0;
      if (termTf === 0) continue;

      const termDf = index.df.get(q) || 0;
      const idf = Math.log((N - termDf + 0.5) / (termDf + 0.5));
      if (idf < 0) continue; // clamp common terms

      const num = termTf * (K1 + 1);
      const denom = termTf + K1 * (1 - B + B * (doc.length / index.avgdl));
      score += idf * (num / denom);
    }

    if (score > 0) {
      // Evaluate regex hygiene only on the matching subset (~0.5% of docs)
      // rather than all 370k resident events; N, df and avgdl stay whole-corpus.
      if (denoise && isCandidateNoise(doc.event, query)) continue;
      const full = distinctTokens.length > 0 && distinctTokens.every((t) => doc.tf.has(t));
      results.push({ id, score, event: doc.event, full });
    }
  }

  results.sort((a, b) => b.score - a.score);
  return {
    items: results,
    total: results.length
  };
}
