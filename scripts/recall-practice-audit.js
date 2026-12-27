#!/usr/bin/env node
/** Read-only practice audit. The canonical recall join owns attribution.
 * Usage: node scripts/recall-practice-audit.js --since ISO --until ISO [--transcripts] [--json]
 * Logs use the same CARTOGRAPHER_* paths as codex-call-evidence.js.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { buildRecallIndex, recordSession, timestampMs } from './recall-join.js';
import { readCodexBindings } from './codex-bindings.js';
import { readEvidenceCache } from './call-evidence-cache.js';
import { listCallEvidenceTranscripts, scanCallEvidenceTranscript, foldCallEvidence } from './codex-call-evidence.js';

const PURPOSES = new Set(['mcp', 'remember', 'focus']);
const hash = (text) => createHash('sha256').update(text).digest('hex');
const at = (row) => timestampMs(row.timestamp_ms) ?? timestampMs(row.timestamp);

/** Read one snapshot, so the digest and parsed records describe the same bytes. */
export function readAuditLog(file, required = true) {
  let bytes;
  try { bytes = fs.readFileSync(file); }
  catch (error) {
    if (!required && error.code === 'ENOENT') return { rows: [], receipt: { path: file, status: 'missing' } };
    throw new Error(`Cannot read audit source ${file}: ${error.code}`);
  }
  const rows = [];
  let malformed = 0;
  for (const line of bytes.toString('utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('not a record');
      rows.push(row);
    } catch { malformed++; }
  }
  return { rows, receipt: { path: file, status: 'read', bytes: bytes.length,
    sha256: hash(bytes), records: rows.length, malformed,
    invalid_timestamps: rows.filter((row) => at(row) === null).length } };
}

export function buildPracticeAudit({ servedRows = [], accessRows = [], searchCallRows = [],
  promptRows = [], callEvidence = null, codexBindings = null, since, until, sample = 3, seed = 'practice-v1' }) {
  if (!Number.isFinite(since) || !Number.isFinite(until) || since >= until) throw new Error('Expected since < until');
  if (!Number.isInteger(sample) || sample < 0 || sample > 100) throw new Error('sample must be an integer from 0 to 100');
  const inWindow = (row) => at(row) !== null && at(row) >= since && at(row) < until;
  // Do not let a later use make an earlier frozen window look more successful.
  const index = buildRecallIndex({ servedRows: servedRows.filter(inWindow),
    accessRows: accessRows.filter(inWindow), searchCallRows: searchCallRows.filter(inWindow), callEvidence, codexBindings });
  const calls = [...index.calls.values()].filter((call) => PURPOSES.has(call.purpose));
  const providers = {};
  const sessions = new Map();
  const getSession = (provider, id) => {
    const key = `${provider}\0${id}`;
    if (!sessions.has(key)) sessions.set(key, { provider, session_id: id, prompt_records: 0, call_ids: [],
      recorded_calls: 0, transcript_calls: 0, results_marked_used: 0 });
    return sessions.get(key);
  };
  for (const call of calls) {
    const provider = call.derived_provider || call.provider || 'unknown';
    const p = providers[provider] ||= { calls: 0, empty_calls: 0, recorded_session_calls: 0,
      transcript_session_calls: 0, unresolved_session_calls: 0, conflicting_session_calls: 0,
      calls_with_recorded_fetch: 0, calls_with_transcript_fetch: 0,
      calls_with_recorded_use: 0, calls_with_transcript_use: 0,
      results_served: 0, results_fetched_recorded: 0, results_fetched_transcript: 0,
      results_used_recorded: 0, results_used_transcript: 0, stray_use_marks: 0 };
    p.calls++;
    if (!call.served) p.empty_calls++;
    if (call.session_id) p.recorded_session_calls++;
    else if (call.derived_session_id) p.transcript_session_calls++;
    else p.unresolved_session_calls++;
    if (call.derivation_conflict) p.conflicting_session_calls++;
    p.calls_with_recorded_fetch += Number(call.fetched > 0);
    p.calls_with_transcript_fetch += Number(call.derived_fetched > 0);
    p.calls_with_recorded_use += Number(call.used > 0);
    p.calls_with_transcript_use += Number(call.derived_used > 0);
    p.results_served += call.served;
    p.results_fetched_recorded += call.fetched;
    p.results_fetched_transcript += call.derived_fetched;
    p.results_used_recorded += call.used;
    p.results_used_transcript += call.derived_used;
    p.stray_use_marks += call.stray_marks;
    const sid = call.session_id || call.derived_session_id;
    if (sid) {
      const s = getSession(provider, sid);
      s.call_ids.push(call.call_id);
      s[call.session_id ? 'recorded_calls' : 'transcript_calls']++;
      s.results_marked_used += call.used + call.derived_used;
    }
  }
  let promptRecordsWithoutSession = 0;
  for (const row of promptRows.filter(inWindow)) {
    const sid = recordSession(row);
    if (!sid) { promptRecordsWithoutSession++; continue; }
    getSession(row.provider || 'unknown', sid).prompt_records++;
  }
  const groups = new Map();
  for (const s of sessions.values()) {
    s.call_ids.sort();
    s.stratum = `${s.provider}/${s.call_ids.length ? 'with-recall' : 'without-attributed-recall'}`;
    if (!groups.has(s.stratum)) groups.set(s.stratum, []);
    groups.get(s.stratum).push(s);
  }
  const strata = [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, rows]) => ({
    name, observed_sessions: rows.length,
    sample: rows.sort((a, b) => hash(`${seed}\0${name}\0${a.session_id}`).localeCompare(hash(`${seed}\0${name}\0${b.session_id}`))).slice(0, sample),
  }));
  const cohort = [...sessions.values()].filter((s) => s.prompt_records);
  return { schema: 1, window: { since: new Date(since).toISOString(), until: new Date(until).toISOString(), end_exclusive: true },
    purposes: [...PURPOSES], providers: Object.fromEntries(Object.entries(providers).sort()),
    attribution: { mode: callEvidence ? 'recorded-and-transcript' : 'recorded-only',
      rollouts_scanned: callEvidence?.rollouts ?? 0, unreadable_rollouts: callEvidence?.unreadable?.length ?? 0 },
    prompt_cohort: { observed_sessions: cohort.length, with_attributed_recall: cohort.filter((s) => s.call_ids.length).length,
      records_without_session: promptRecordsWithoutSession },
    review: { status: 'unreviewed', seed, per_stratum: sample, strata },
    limits: [
      'Prompt-hook coverage is a convenience cohort, not all material sessions or recall opportunities.',
      'Without attributed recall means no joined call in these sources; it does not prove no recall occurred.',
      'Use marks are agent reports, not proof of correct application. Initiation and opportunity require transcript review.',
      'Result counts are unique within each call, not unique knowledge items across calls. Fetch and use may overlap.',
      'Transcript attribution is observed at audit time; raw telemetry remains unchanged.',
    ] };
}

/** Interpret explicit episode reviews only; never manufacture an opportunity denominator. */
export function applyPracticeReviews(report, packet) {
  if (packet?.window?.since !== report.window.since || packet?.window?.until !== report.window.until) throw new Error('Review window does not match audit');
  if (!Array.isArray(packet.reviews)) throw new Error('Expected reviews array');
  const sample = new Map(report.review.strata.flatMap((s) => s.sample).map((s) => [`${s.provider}\0${s.session_id}`, s]));
  const seen = new Set();
  const counts = { reviewed_episodes: 0, recall_opportunities: 0, independently_applied_correctly: 0,
    prompted_applied_correctly: 0, missed_opportunities: 0, unclear_opportunities: 0 };
  for (const row of packet.reviews) {
    const key = `${row.provider}\0${row.session_id}`;
    if (!sample.has(key)) throw new Error(`Review is outside exported sample: ${row.session_id}`);
    if (typeof row.episode !== 'string' || !row.episode.trim() || seen.has(`${key}\0${row.episode}`)) throw new Error('Review episode must be nonempty and unique within session');
    seen.add(`${key}\0${row.episode}`);
    for (const [field, values] of Object.entries({ opportunity: ['yes', 'no', 'unclear'], initiation: ['agent', 'user', 'none', 'unclear'], application: ['correct', 'incorrect', 'unverified', 'not-applicable'] })) {
      if (!values.includes(row[field])) throw new Error(`Invalid review ${field}`);
    }
    if (!row.reviewer?.trim() || !row.rationale?.trim() || !Array.isArray(row.evidence) || !row.evidence.length || row.evidence.some((e) => typeof e !== 'string' || !e.trim())) throw new Error('Every review needs reviewer, rationale and evidence locators');
    if (row.application === 'correct' && !['agent', 'user'].includes(row.initiation)) throw new Error('Correct recall application requires identified initiation');
    counts.reviewed_episodes++;
    counts.unclear_opportunities += Number(row.opportunity === 'unclear');
    if (row.opportunity === 'yes') {
      counts.recall_opportunities++;
      counts.independently_applied_correctly += Number(row.initiation === 'agent' && row.application === 'correct');
      counts.prompted_applied_correctly += Number(row.initiation === 'user' && row.application === 'correct');
      counts.missed_opportunities += Number(row.initiation === 'none');
    }
  }
  return { ...report, review: { ...report.review, status: 'annotated', counts, annotations: packet.reviews,
    limit: 'Reviewer judgments over selected episodes; evidence locators are attestations, not automatically verified. Do not generalize as a population adoption rate.' } };
}

export function formatPracticeAudit(report) {
  const lines = [`Recall practice: ${report.window.since} ≤ call < ${report.window.until}`,
    'Provider | calls | session recorded / transcript / unresolved | used results recorded / transcript'];
  for (const [provider, p] of Object.entries(report.providers)) lines.push(`${provider} | ${p.calls} | ${p.recorded_session_calls} / ${p.transcript_session_calls} / ${p.unresolved_session_calls} | ${p.results_used_recorded} / ${p.results_used_transcript}`);
  lines.push(`Transcript scans: ${report.attribution.rollouts_scanned}; unreadable: ${report.attribution.unreadable_rollouts}.`,
    `Prompt-hook cohort: ${report.prompt_cohort.with_attributed_recall}/${report.prompt_cohort.observed_sessions} observed sessions have attributed recall; this is not an opportunity rate.`,
    `Review: ${report.review.status}; ${report.review.strata.reduce((n, s) => n + s.sample.length, 0)} sampled sessions. Use --json for candidates and provenance.`);
  if (report.review.counts) lines.push(`Reviewed episodes: ${report.review.counts.reviewed_episodes}; opportunities: ${report.review.counts.recall_opportunities}; independent correct applications: ${report.review.counts.independently_applied_correctly}.`);
  for (const [name, source] of Object.entries(report.sources || {})) {
    if (source.status === 'missing' || source.malformed || source.invalid_timestamps) lines.push(`Source coverage: ${name}: ${source.status}; malformed ${source.malformed ?? 0}; invalid timestamps ${source.invalid_timestamps ?? 0}.`);
  }
  if (report.gate) lines.push(`Recorded baseline reproduced: ${report.gate.checks.length} checks. Transcript-derived metrics are outside this gate.`);
  for (const limit of report.limits) lines.push(`- ${limit}`);
  return lines.join('\n');
}

/** Science Agent-compatible reproduction gate. Only the stable recorded metrics
 * are pinned: attribution may legitimately improve as more rollouts arrive. */
export function recordedBaselineGate(report, baseline, source) {
  if (baseline.schema !== report.schema || JSON.stringify(baseline.window) !== JSON.stringify(report.window)
    || JSON.stringify(baseline.purposes) !== JSON.stringify(report.purposes)) throw new Error('Baseline schema, window and purposes must match');
  const providers = Object.keys(report.providers).sort();
  if (JSON.stringify(providers) !== JSON.stringify(Object.keys(baseline.providers).sort())) throw new Error('Baseline provider set changed');
  const fields = ['calls', 'empty_calls', 'recorded_session_calls', 'calls_with_recorded_fetch',
    'calls_with_recorded_use', 'results_served', 'results_fetched_recorded', 'results_used_recorded'];
  const checks = [];
  for (const provider of providers) for (const field of fields) {
    const shipped = baseline.providers[provider][field];
    const reproduced = report.providers[provider][field];
    if (!Number.isFinite(shipped) || shipped !== reproduced) throw new Error(`Baseline mismatch: ${provider}.${field}: ${shipped} -> ${reproduced}`);
    checks.push({ shipped, reproduced, delta: 0, tolerance: 0, source,
      source_path: `providers.${provider}.${field}` });
  }
  if (!checks.length) throw new Error('Cannot gate an empty provider set');
  return { status: 'ok', checks };
}

export async function main(argv, env = process.env) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (['--json', '--transcripts', '--help'].includes(flag)) options[flag.slice(2)] = true;
    else if (['--since', '--until', '--days', '--sample', '--seed', '--reviews', '--baseline'].includes(flag) && argv[i + 1] && !argv[i + 1].startsWith('--')) options[flag.slice(2)] = argv[++i];
    else throw new Error(`Unknown or incomplete option: ${flag}`);
  }
  if (options.help) return 'Usage: recall-practice-audit.js [--since ISO --until ISO | --days 7] [--transcripts] [--sample 3] [--seed text] [--reviews file] [--baseline file] [--json]\nReads canonical logs; transcript attribution is opt-in. No hooks, corpus or config are changed.';
  const days = Number(options.days ?? 7);
  if (!Number.isFinite(days) || days <= 0 || (options.since && options.days)) throw new Error('Use positive --days or explicit --since');
  const until = options.until ? Date.parse(options.until) : Date.now();
  const since = options.since ? Date.parse(options.since) : until - days * 86400000;
  if (!Number.isFinite(since) || !Number.isFinite(until) || since >= until) throw new Error('Expected valid since < until');
  const dev = env.CARTOGRAPHER_DEV_DIR || path.join(os.homedir(), 'Documents', 'dev');
  const files = {
    servedRows: env.CARTOGRAPHER_SERVED_LOG || path.join(dev, 'served-log.jsonl'),
    accessRows: env.CARTOGRAPHER_ACCESS_LEDGER || path.join(dev, 'access-ledger.jsonl'),
    searchCallRows: env.CARTOGRAPHER_SEARCH_CALL_LOG || path.join(dev, '.carto', 'search-calls.jsonl'),
    promptRows: env.CARTOGRAPHER_PROMPT_TRIAL_LOG || path.join(dev, 'recall-on-prompt-trial.jsonl'),
  };
  const inputs = {}; const sources = {};
  for (const [key, file] of Object.entries(files)) {
    const read = readAuditLog(file, key !== 'promptRows'); inputs[key] = read.rows; sources[key] = read.receipt;
  }
  let evidence = null; const rolloutReceipts = [];
  if (options.transcripts) {
    const scans = [];
    // Sequential streaming bounds memory and load on an already busy workstation.
    const files = listCallEvidenceTranscripts({ env, since });
    const cache = readEvidenceCache(files, path.join(dev, '.carto', 'call-evidence.json'));
    for (const item of files) {
      scans.push(cache.get(item.file) ?? await scanCallEvidenceTranscript(item.file));
      rolloutReceipts.push(item);
    }
    evidence = foldCallEvidence(scans);
    inputs.codexBindings = readCodexBindings(files.searchCallRows);
    if (inputs.codexBindings.errors.length) throw new Error('Unreadable Codex companion log');
    sources.codexBindings = { as_of: inputs.codexBindings.history?.as_of ?? null, sha256: hash(JSON.stringify(inputs.codexBindings)) };
  }
  let report = buildPracticeAudit({ ...inputs, callEvidence: evidence, since, until,
    sample: Number(options.sample ?? 3), seed: options.seed ?? 'practice-v1' });
  report.sources = sources;
  report.attribution.rollout_versions = rolloutReceipts;
  report.attribution.unreadable = evidence?.unreadable ?? [];
  report.observed_at = new Date().toISOString();
  report.provenance = {
    log_snapshots_sha256: hash(JSON.stringify(sources)),
    // Version manifest, not a claim to hash every transcript's contents.
    transcript_versions_sha256: hash(JSON.stringify(rolloutReceipts)),
    source_sha256: Object.fromEntries(['recall-practice-audit.js', 'recall-join.js', 'codex-call-evidence.js', 'cursor-call-evidence.js', 'call-evidence-cache.js', 'codex-bindings.js', 'codex-durable-history.js', 'mcp-invocation.js', 'transcript-file.js']
      .map((name) => [name, hash(fs.readFileSync(new URL(name, import.meta.url)))])),
  };
  if (options.baseline) {
    const source = path.resolve(options.baseline);
    const bytes = fs.readFileSync(source);
    report.gate = recordedBaselineGate(report, JSON.parse(bytes), source);
    report.sources.baseline = { path: source, sha256: hash(bytes) };
  }
  if (options.reviews) {
    const bytes = fs.readFileSync(options.reviews);
    report = applyPracticeReviews(report, JSON.parse(bytes));
    report.sources.reviews = { path: options.reviews, sha256: hash(bytes) };
  }
  return options.json ? JSON.stringify(report, null, 2) : formatPracticeAudit(report);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then((text) => console.log(text)).catch((error) => { console.error(error.message); process.exitCode = 2; });
}
