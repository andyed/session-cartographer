import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildPracticeAudit, applyPracticeReviews, readAuditLog, main, recordedBaselineGate } from '../../scripts/recall-practice-audit.js';
import { foldCallEvidence } from '../../scripts/codex-call-evidence.js';
import { FETCHED_SOURCE, USED_SOURCE } from '../../scripts/recall-join.js';

const since = Date.parse('2026-01-01T00:00:00Z');
const until = Date.parse('2026-01-08T00:00:00Z');
const timestamp = '2026-01-02T00:00:00Z';
const served = (id, event, extra = {}) => ({ timestamp, call_id: id, event_id: event, purpose: 'mcp', provider: 'codex', rank: 1, ...extra });
const use = (id, event, extra = {}) => ({ timestamp, requested_call_id: id, event_id: event, source: USED_SOURCE, attribution_status: 'no_session', ...extra });
const evidence = (minted, named = [], sid = 'codex-a') => ({ readable: true, session_id: sid, file: `${sid}.jsonl`, minted, named });

function fixture() {
  const one = served('c1', 'e1');
  return { since, until, sample: 10,
    servedRows: [one, one, served('c2', 'e2', { provider: 'claude', session_id: 'claude-a' }),
      served('cue', 'e3', { purpose: 'prompt-cue' }), served('c3', 'e3')],
    searchCallRows: [{ timestamp, call_id: 'empty', purpose: 'mcp', provider: 'codex' }],
    accessRows: [use('c1', 'e1'), use('c1', 'e1'), use('c1', 'e1', { source: FETCHED_SOURCE }),
      use('c2', 'e2', { call_id: 'c2', session_id: 'claude-a', attribution_status: 'explicit' }),
      use('c3', 'e3'), use('c1', 'never-served')],
    promptRows: [{ timestamp, provider: 'codex', session_id: 'codex-a' }, { timestamp, provider: 'codex', session_id: 'codex-b' }],
    callEvidence: foldCallEvidence([evidence(['c1'], [['c1', 'e1', USED_SOURCE], ['c1', 'e1', FETCHED_SOURCE]]),
      evidence([], [['c3', 'e3', USED_SOURCE]], 'child')]) };
}

test('reuses exact join: deduplicated results, transcript evidence, unresolved calls and separate purposes', () => {
  const r = buildPracticeAudit(fixture());
  assert.equal(r.providers.codex.calls, 3);
  assert.equal(r.providers.codex.empty_calls, 1);
  assert.equal(r.providers.codex.results_served, 2);
  assert.equal(r.providers.codex.results_used_recorded, 0);
  assert.equal(r.providers.codex.results_used_transcript, 1);
  assert.equal(r.providers.codex.results_fetched_transcript, 1);
  assert.equal(r.providers.codex.transcript_session_calls, 1);
  assert.equal(r.providers.codex.unresolved_session_calls, 2);
  assert.equal(r.providers.codex.stray_use_marks, 2);
  assert.equal(r.providers.claude.results_used_recorded, 1);
  assert.deepEqual(r.prompt_cohort, { observed_sessions: 2, with_attributed_recall: 1, records_without_session: 0 });
  assert.equal(r.review.status, 'unreviewed');
  assert.equal(r.review.counts, undefined);
});

test('frozen end excludes later marks and calls; begin is inclusive', () => {
  const f = fixture();
  f.accessRows = [use('c1', 'e1', { timestamp: new Date(until).toISOString() })];
  f.searchCallRows.push({ timestamp: new Date(until).toISOString(), call_id: 'too-late', purpose: 'mcp' });
  f.searchCallRows.push({ timestamp: new Date(since).toISOString(), call_id: 'at-start', purpose: 'mcp', provider: 'claude' });
  const r = buildPracticeAudit(f);
  assert.equal(r.providers.codex.results_used_transcript, 0);
  assert.equal(r.providers.claude.calls, 2);
  assert.equal(r.providers.unknown, undefined);
});

test('recorded identity is preserved and ambiguous rollout mints stay unresolved', () => {
  const f = fixture();
  f.callEvidence = foldCallEvidence([evidence(['c1', 'c2']), evidence(['c1'], [], 'other')]);
  const r = buildPracticeAudit(f);
  assert.equal(r.providers.codex.conflicting_session_calls, 1);
  assert.equal(r.providers.codex.transcript_session_calls, 0);
  assert.equal(r.providers.claude.recorded_session_calls, 1);
  assert.equal(r.review.strata.find((s) => s.name === 'claude/with-recall').sample[0].session_id, 'claude-a');
});

test('sample order is deterministic under input reorder and keeps no-recall candidates', () => {
  const f = fixture();
  const a = buildPracticeAudit(f);
  const b = buildPracticeAudit({ ...f, servedRows: f.servedRows.slice().reverse(), promptRows: f.promptRows.slice().reverse() });
  assert.deepEqual(a.review.strata, b.review.strata);
  assert.equal(a.review.strata.find((s) => s.name === 'codex/without-attributed-recall').sample[0].session_id, 'codex-b');
});

test('baseline gates recorded counts, rejects drift and allows improved derived attribution', () => {
  const baseline = buildPracticeAudit({ ...fixture(), callEvidence: null });
  const report = buildPracticeAudit(fixture());
  const gate = recordedBaselineGate(report, baseline, '/fixture/baseline.json');
  assert.equal(gate.status, 'ok');
  assert.equal(gate.checks.length, 16);
  assert.equal(gate.checks[0].source_path, 'providers.claude.calls');
  assert.throws(() => recordedBaselineGate(report, { ...baseline, window: {} }, 'source'), /window/);
  const changed = structuredClone(baseline); changed.providers.codex.calls++;
  assert.throws(() => recordedBaselineGate(report, changed, 'source'), /Baseline mismatch/);
  assert.throws(() => recordedBaselineGate({ ...report, providers: {} }, { ...baseline, providers: {} }, 'source'), /empty/);
});

test('opportunities require explicit episode evidence, reviewed application is distinct from a use mark', () => {
  const r = buildPracticeAudit(fixture());
  const row = { provider: 'codex', session_id: 'codex-a', episode: 'turn-1', opportunity: 'yes', initiation: 'user',
    application: 'correct', reviewer: 'fixture', rationale: 'User explicitly requested recall; result applied correctly.', evidence: ['fixture:turn-1', 'fixture:output-1'] };
  const packet = { window: r.window, reviews: [row] };
  const annotated = applyPracticeReviews(r, packet);
  assert.equal(annotated.review.counts.recall_opportunities, 1);
  assert.equal(annotated.review.counts.independently_applied_correctly, 0);
  assert.equal(annotated.review.counts.prompted_applied_correctly, 1);
  assert.throws(() => applyPracticeReviews(r, { ...packet, reviews: [{ ...row, evidence: [] }] }), /evidence/);
  assert.throws(() => applyPracticeReviews(r, { ...packet, reviews: [row, row] }), /unique/);
  assert.throws(() => applyPracticeReviews(r, { ...packet, reviews: [{ ...row, session_id: 'unseen' }] }), /outside/);
  assert.throws(() => applyPracticeReviews(r, { ...packet, window: {} }), /window/);
  assert.throws(() => applyPracticeReviews(r, { ...packet, reviews: [{ ...row, initiation: 'none' }] }), /initiation/);
});

test('source receipt reports malformed rows, invalid time and missing optional source', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'practice-audit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'test.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ timestamp })}\n{bad\n[]\n{}\n`);
  const read = readAuditLog(file);
  assert.equal(read.receipt.malformed, 2);
  assert.equal(read.receipt.records, 2);
  assert.equal(read.receipt.invalid_timestamps, 1);
  assert.match(read.receipt.sha256, /^[a-f0-9]{64}$/);
  assert.equal(readAuditLog(path.join(dir, 'missing'), false).receipt.status, 'missing');
  assert.throws(() => readAuditLog(path.join(dir, 'missing')), /Cannot read/);
});

test('CLI validates arguments and reads only configured fixture logs', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'practice-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = fixture();
  const env = { CARTOGRAPHER_DEV_DIR: dir };
  for (const [name, key] of [['served-log.jsonl', 'servedRows'], ['access-ledger.jsonl', 'accessRows']]) fs.writeFileSync(path.join(dir, name), f[key].map((r) => JSON.stringify(r)).join('\n'));
  fs.mkdirSync(path.join(dir, '.carto'));
  fs.writeFileSync(path.join(dir, '.carto', 'search-calls.jsonl'), f.searchCallRows.map((r) => JSON.stringify(r)).join('\n'));
  const args = ['--since', new Date(since).toISOString(), '--until', new Date(until).toISOString(), '--json'];
  const r = JSON.parse(await main(args, env));
  assert.equal(r.attribution.mode, 'recorded-only');
  assert.equal(r.sources.promptRows.status, 'missing');
  assert.match(r.provenance.log_snapshots_sha256, /^[a-f0-9]{64}$/);
  assert.ok(r.provenance.source_sha256['recall-join.js']);
  assert.equal(r.providers.codex.calls, 3);
  await assert.rejects(main(['--days', '0'], env), /positive/);
  await assert.rejects(main(['--since', 'bogus'], env), /valid/);
  await assert.rejects(main(['--transcript'], env), /Unknown/);
  await assert.rejects(main(['--since'], env), /incomplete/);
});
