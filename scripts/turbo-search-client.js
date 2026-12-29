#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { validateRecallResponse } from '../explorer/server/recall-contract.js';
import { isResolved } from './sentinels.js';
import { planItemRead, planItemReadLine } from './plan-item-read.js';
import {
  TURBO_TIMEOUT_DEFAULT_MS, turboPaths, validateTurboUrl, writeJsonAtomic,
} from './turbo-common.js';

function argsToObject(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (!key.startsWith('--')) continue;
    out[key.slice(2)] = argv[i + 1] ?? '';
    i += 1;
  }
  return out;
}

const args = argsToObject(process.argv.slice(2));
const timeoutMs = Math.max(100, Math.min(30000, Number(args.timeout || TURBO_TIMEOUT_DEFAULT_MS)));
// Extra wait once the service holds the request; see TURBO_SLOW_ANSWER_DEFAULT_MS.
// Absent (an older caller) means none.
const slowAnswerMs = Math.max(0, Math.min(30000, Number(args['slow-answer']) || 0));
const url = validateTurboUrl(args.url || 'http://127.0.0.1:2526');
const outputFormat = args.format === 'jsonl' ? 'jsonl' : 'text';

function readExcluded(file) {
  if (!file) return [];
  try {
    return [...new Set(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean))].slice(-500);
  } catch {
    return [];
  }
}

const request = {
  contract_version: 1,
  call_id: args['call-id'],
  query: args.query,
  project: args.project || '',
  since: args.since || '',
  before: args.before || '',
  limit: Number(args.limit || 15),
  purpose: args.purpose || 'remember',
  session_id: args['session-id'] || '',
  provider: args.provider || 'unknown',
  corpus_root: args['corpus-root'] || '',
  excluded_event_ids: readExcluded(args['served-in']),
};

// Telemetry only; the recall contract does not carry these. cartographer-search.sh
// names the variable its session came from, and a row without a session says so
// instead of leaving a bare "" for the reader to guess at. Derived from the value
// actually written, through the one sentinel definition.
const attribution = {
  attribution_status: isResolved(request.session_id) ? 'session' : 'no_session',
  session_source: isResolved(request.session_id) ? (args['session-source'] || '') : '',
};

async function viaHttp() {
  const controller = new AbortController();
  const limitMs = timeoutMs + slowAnswerMs;
  const timer = setTimeout(() => controller.abort(), limitMs);
  try {
    const response = await fetch(`${url}/api/recall`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
      signal: controller.signal,
    });
    const body = await response.json();
    if (!response.ok) {
      // An HTTP status means the service answered. The file transport reaches
      // the same process, so a retry there re-runs the same rejection and
      // reports a composite error that reads like two unrelated failures,
      // pointing the reader at a transport problem that does not exist.
      // Reaching the service and being told no is an answer, not an outage.
      const error = new Error(body.error || `HTTP ${response.status}`);
      error.serviceAnswered = true;
      error.status = response.status;
      throw error;
    }
    return body;
  } catch (error) {
    // Our own deadline, not the network: the service accepted the connection
    // and is working on the request. Say so, so the caller does not mistake a
    // slow answer for an unreachable service.
    if (!error.serviceAnswered && controller.signal.aborted) {
      const timeout = new Error(`no answer within ${limitMs} ms`);
      timeout.timedOut = true;
      throw timeout;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function viaSpool() {
  const paths = turboPaths();
  fs.mkdirSync(paths.requests, { recursive: true, mode: 0o700 });
  const id = `req-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  const token = crypto.randomBytes(16).toString('hex');
  const requestPath = path.join(paths.requests, `${id}.request.json`);
  const responsePath = path.join(paths.requests, `${id}.response.json`);
  writeJsonAtomic(requestPath, { request_token: token, request });
  const deadline = Date.now() + Math.max(timeoutMs, 3000);
  try {
    while (Date.now() < deadline) {
      if (fs.existsSync(responsePath)) {
        const envelope = JSON.parse(fs.readFileSync(responsePath, 'utf8'));
        if (envelope.request_token !== token) throw new Error('spool response token mismatch');
        if (envelope.status !== 200) throw new Error(envelope.body?.error || `spool status ${envelope.status}`);
        return envelope.body;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('spool response timed out');
  } finally {
    try { fs.unlinkSync(requestPath); } catch {}
    try { fs.unlinkSync(responsePath); } catch {}
  }
}

function appendJsonl(file, row) {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
  } catch (error) {
    console.error(`cartographer-search: warning: cannot write Turbo telemetry at ${file}: ${error.message}`);
  }
}

function extrasFor(item) {
  const fields = [
    ['url', item.url],
    ['deeplink', item.deeplink],
    ['transcript', item.transcript_path],
    ['cwd', item.cwd],
    ['session', item.session_id || item.session],
    ['provider', item.provider],
    ['intent', item.prompt_intent],
  ];
  return fields.filter(([, value]) => value).map(([key, value]) => `${key}:${value}`).join('|');
}

function renderFacet(label, entries, max = 8) {
  if (!Array.isArray(entries) || entries.length === 0) return '';
  const visible = entries.slice(0, max).map(({ name, count }) => `${name}(${count})`).join(', ');
  return `  ${label.padEnd(10)}${visible}\n`;
}

function renderText(response, transport) {
  let out = `(turbo: warm Explorer via ${transport} · ${response.stages_ms.total.toFixed(1)} ms)\n\n`;
  if (response.semantic_status === 'unavailable') {
    out += '(semantic search unavailable; keyword results only)\n\n';
  } else if (response.semantic_status === 'disabled') {
    out += '(semantic search disabled; keyword results only)\n\n';
  } else if (response.semantic_status !== 'available') {
    out += '(semantic search status unknown)\n\n';
  }
  out += `(call_id: ${request.call_id}; carry to --get/--touch)\n\n`;
  const facets = response.facets || {};
  const total = response.meta?.eligible_count ?? response.results.length;
  if (total > 0) {
    out += `--- Facets (${Math.min(total, 500)} results) ---\n`;
    out += renderFacet('projects:', facets.projects);
    out += renderFacet('types:', facets.types);
    out += renderFacet('sources:', facets.sources);
    if (facets.time?.oldest && facets.time?.newest) {
      out += `  ${'span:'.padEnd(10)}${facets.time.oldest} to ${facets.time.newest}\n`;
      out += renderFacet('months:', facets.time.months, 6);
      out += renderFacet('days:', facets.time.days, 7);
    }
    out += '---\n\n';
  }
  for (const item of response.results) {
    const source = item._sources || 'keyword';
    const reuse = item._reuseCount ? ` (used x${item._reuseCount})` : '';
    const summary = String(item.summary || item.description || item.prompt || item.url || item.event_id)
      .replace(/[\r\n\t]+/g, ' ')
      .slice(0, 200);
    out += `[${item.timestamp || '?'}] [${source}] ${item.event_id}${reuse}\n`;
    out += `  ${summary}${summary.length === 200 ? '...' : ''}\n`;
    if (item.project) out += `  project: ${item.project}\n`;
    // A plan item is read through roadmaip; its transcript is the 1 MB+ plan file.
    const planRead = planItemRead(item);
    if (planRead) {
      out += `  ${planItemReadLine(planRead)}\n\n`;
      continue;
    }
    for (const pair of extrasFor(item).split('|').filter(Boolean)) {
      const colon = pair.indexOf(':');
      out += `  ${pair.slice(0, colon)}: ${pair.slice(colon + 1)}\n`;
    }
    out += '\n';
  }
  if (belowMinScore > 0) {
    out += `(min-score: ${belowMinScore} result${belowMinScore === 1 ? '' : 's'} under ${minScore} dropped)\n`;
  }
  if ((response.meta?.excluded_count || 0) > 0) {
    const count = response.meta.excluded_count;
    out += `(delta serving: ${count} already-shown result${count === 1 ? '' : 's'} suppressed; --all to see)\n`;
  }
  return out;
}

function renderJsonl(response) {
  return response.results.map((item, index) => JSON.stringify({
    call_id: request.call_id,
    semantic_status: response.semantic_status || 'unknown',
    timestamp: item.timestamp || '?',
    source: item._sources || 'keyword',
    event_id: item.event_id,
    summary: item.summary || item.description || item.prompt || item.url || item.event_id,
    project: item.project || '',
    event_type: item.type || item.milestone || '',
    salience: Number(item.salience ?? 0.5),
    // The fused score the server ranked by; the portable path emits the same
    // quantity. A server too old to send _score yields null, not 0, so a
    // threshold reads it as unknown rather than weak.
    score: Number.isFinite(item._score) ? item._score : null,
    rank: index + 1,
    extras: extrasFor(item),
  })).join('\n') + (response.results.length ? '\n' : '');
}

const started = Date.now();
const requestedStart = Number(args['request-started-ms']);
const requestStartedMs = Number.isFinite(requestedStart) && requestedStart > 0 && requestedStart <= started
  ? requestedStart : started;
let response;
let transport;
let httpError;
try {
  response = await viaHttp();
  transport = 'http';
} catch (error) {
  httpError = error;
  // A rejection from the service is final; only an unreachable service is
  // worth the file transport. Exit non-zero either way — cartographer-search.sh
  // treats any non-zero exit as "fall back to the portable CLI", which is the
  // behaviour a contract rejection still wants: the caller gets slower results
  // rather than none. Keep the exit code at 75 so that fallback and its
  // telemetry are unchanged; only the wasted second attempt and the composite
  // error message go away.
  if (error.serviceAnswered) {
    console.error(`turbo request rejected: ${error.message}`);
    process.exit(75);
  }
  // A timeout is not an outage either. The spool reaches the same process,
  // which is still running the abandoned HTTP request, so a retry there runs
  // the query twice at once and usually misses its own deadline too. That was
  // every recall fallback in the 30 days to 2026-09-26: a semantic stage of
  // 1.7-2.7 s outran the 1.5 s budget, the spool rerun outran 3 s, and the
  // portable CLI took 13-89 s. The spool is for a connect the sandbox refuses,
  // which fails in milliseconds.
  if (error.timedOut) {
    console.error(`turbo timed out: HTTP ${error.message}; not retried on the file transport`);
    process.exit(75);
  }
  try {
    response = await viaSpool();
    transport = 'file';
  } catch (spoolError) {
    console.error(`turbo unavailable: HTTP ${httpError.message}; file transport ${spoolError.message}`);
    process.exit(75);
  }
}

try {
  validateRecallResponse(response);
} catch (error) {
  console.error(`turbo response rejected: ${error.message}`);
  process.exit(75);
}

// --min-score drops results under a fused-score floor before anything is
// counted, served, or shown, so served telemetry and delta serving describe
// only what the caller displays. A result without _score (a server older than
// the field) cannot be shown to clear the floor and is dropped with the rest.
// The pre-floor top score goes to the call log: a caller that abstains never
// sees it, and it is the number a floor is retuned against. Mirrors the
// portable fusion in cartographer-search.sh.
const minScore = Number(args['min-score']);
const topScore = Number.isFinite(response.results[0]?._score) ? response.results[0]._score : null;
let belowMinScore = 0;
if (Number.isFinite(minScore) && minScore > 0) {
  const kept = response.results.filter((item) => Number.isFinite(item._score) && item._score >= minScore);
  belowMinScore = response.results.length - kept.length;
  response.results = kept;
}

if (args['count-out']) fs.writeFileSync(args['count-out'], `${response.results.length}\n`);
if (args['served-out']) {
  fs.writeFileSync(args['served-out'], response.results.map((item) => item.event_id).join('\n') + (response.results.length ? '\n' : ''));
}

const resultsServedMs = Date.now();
const servedAt = new Date(resultsServedMs).toISOString();
for (const [index, item] of response.results.entries()) {
  appendJsonl(args['served-log'], {
    timestamp: servedAt,
    call_id: request.call_id,
    purpose: request.purpose,
    session_id: request.session_id,
    provider: request.provider,
    ...attribution,
    query: request.query,
    event_id: item.event_id,
    rank: index + 1,
    source: item._sources || 'keyword',
    project: item.project || request.project,
    backend: 'explorer',
  });
}

appendJsonl(args['call-log'], {
  timestamp: servedAt,
  request_started_at: new Date(requestStartedMs).toISOString(),
  results_served_at: servedAt,
  request_started_ms: requestStartedMs,
  results_served_ms: resultsServedMs,
  call_id: request.call_id,
  requested_backend: 'explorer',
  selected_backend: 'explorer',
  transport,
  purpose: request.purpose,
  session_id: request.session_id,
  provider: request.provider,
  ...attribution,
  query: request.query,
  project: request.project,
  since: request.since,
  before: request.before,
  result_count: response.results.length,
  elapsed_ms: Date.now() - started,
  stages_ms: response.stages_ms,
  index_generation: response.index_generation,
  semantic_status: response.semantic_status,
  fallback_reason: null,
  min_score: Number.isFinite(minScore) && minScore > 0 ? minScore : null,
  top_score: topScore,
  below_min_score: belowMinScore,
  ...(request.purpose === 'mcp' && /^(compact|expanded)-v1$/.test(process.env.CARTOGRAPHER_RECALL_PRESENTATION || '')
    ? { recall_presentation: process.env.CARTOGRAPHER_RECALL_PRESENTATION } : {}),
});

process.stdout.write(outputFormat === 'jsonl' ? renderJsonl(response) : renderText(response, transport));
