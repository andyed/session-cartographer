import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { renderEvidence, projectEvidence, PRESENTATIONS } from '../tools/evidence-pack.js';
import { prepare, verifyRun, publicBundle, makePrompt, buildSchedule, PRESENTATION_ARMS, presentationFor } from '../tools/evidence-replay.js';
import { fixtureCall } from '../tools/evidence-replay-server.js';

const record = (id, text, relations = []) => ({ id, text, source: `snapshot/${id}.md:1`, available_at: '2026-01-01T00:00:00Z', record_type: 'document', relations });
const relation = (type, target_id, quote) => ({ type, target_id, quote });
const asCase = evidence => ({ id: 'fixture', kind: 'derived', cutoff: null, prompt: 'What is settled?', context: '', evidence, expected: ['EXPECTED_SECRET'], forbidden: ['FORBIDDEN_SECRET'], provenance: { source_paths: [], notes: 'REVIEWER_SECRET' } });

test('pack protects a low-ranked correction from competing supporting text', () => {
  const records = [record('claim', 'CLAIM_SENTINEL ' + 'claim context '.repeat(38)), record('noise', 'NOISE_SENTINEL ' + 'noise '.repeat(500)), record('correction', 'Change to the earlier policy. ' + 'context '.repeat(50) + 'CORRECTION_SENTINEL: deployment remains unverified.', [relation('corrects', 'claim', 'Change to the earlier policy.')])];
  const compact = renderEvidence(records, { mode: 'compact', maxChars: 3000 });
  assert.ok(!compact.text.includes('CORRECTION_SENTINEL'), 'fixture must bury the qualification beyond compact clipping');
  const pack = renderEvidence(records, { maxChars: 3000 });
  assert.deepEqual(pack.selected_ids, ['claim', 'correction']);
  assert.deepEqual(pack.omitted_ids, ['noise']);
  assert.match(pack.text, /CORRECTION_SENTINEL/);
  assert.match(pack.text, /corrects claim/);
  assert.ok(pack.used_chars <= pack.budget_chars);
  assert.match(pack.text, /2\. noise/); // omitted record remains exactly fetchable
});

test('oversized correction withholds the claim rather than clipping its qualification', () => {
  const records = [record('claim', 'CLAIM_SENTINEL'), record('correction', 'Correction link. ' + 'long '.repeat(2000), [relation('qualifies', 'claim', 'Correction link.')])];
  const pack = renderEvidence(records, { maxChars: 2000 });
  assert.deepEqual(pack.selected_ids, []);
  assert.doesNotMatch(pack.text, /CLAIM_SENTINEL/);
  assert.deepEqual(pack.omitted_ids, ['claim', 'correction']);
  const exact = JSON.parse(fixtureCall(records, 'get', { event_ids: pack.omitted_ids }).content[0].text);
  assert.deepEqual(exact.records, records);
});

test('critical closure is transitive and cycles terminate without manufacturing truth', () => {
  const records = [record('a', 'a states c', [relation('corrects', 'c', 'a states c')]), record('b', 'b states a', [relation('supersedes', 'a', 'b states a')]), record('c', 'c states b', [relation('current_state', 'b', 'c states b')])];
  const pack = renderEvidence(records);
  assert.deepEqual(pack.selected_ids, ['a', 'b', 'c']);
  assert.match(pack.text, /not verified truth/);
  assert.match(pack.text, /No live-state verification/);
  const tiny = renderEvidence(records.map(e => ({ ...e, text: e.text + ' detail '.repeat(1000) })), { maxChars: 2500 });
  assert.deepEqual(tiny.selected_ids, []);
});

test('unknown references remain gaps; source types and exact wording survive', () => {
  const e = { ...record('note', 'An assistant said: “done”.\nIt was not accepted.', [relation('supports', 'unavailable', 'An assistant said: “done”.')]), record_type: 'assistant_statement' };
  const pack = renderEvidence([e]);
  assert.equal(pack.gaps.length, 1);
  assert.match(pack.text, /target unavailable/);
  assert.match(pack.text, /assistant_statement/);
  assert.ok(pack.text.includes(JSON.stringify(e.text)));
  assert.match(pack.text, /snapshot\/note.md:1/);
});

test('validation rejects unquoted annotations, duplicates, invalid time and budget; no metadata clipping', () => {
  assert.throws(() => projectEvidence([record('a', 'text', [relation('corrects', 'b', 'not in source')])]), /quote/);
  assert.throws(() => projectEvidence([record('a', 'text'), record('a', 'other')]), /duplicate/);
  assert.throws(() => projectEvidence([{ ...record('a', 'text'), available_at: 'invalid' }]), /date/);
  assert.throws(() => projectEvidence([record('a', 'text', [relation('invented', 'b', 'text')])]), /relation/);
  for (const maxChars of [0, 6000.5, NaN, 64001]) assert.throws(() => renderEvidence([], { maxChars }), /maxChars/);
  assert.throws(() => renderEvidence([ { ...record('a', 'x'), source: 'path'.repeat(1000) } ], { maxChars: 1024 }), /candidate index/);
});

test('all presentation arms share candidates, metadata, prompt and exact fetch, excluding grading', () => {
  const legacy = { id: 'legacy', text: 'Unannotated source', source: 'snapshot.txt', available_at: null };
  assert.deepEqual(projectEvidence([legacy]), [legacy]);
  const c = asCase([{ ...record('a', 'opening '.repeat(40) + 'TRAILING_LIMIT'), grading: 'GRADING_SECRET' }]);
  for (const arm of PRESENTATION_ARMS) {
    assert.equal(makePrompt(c, arm), makePrompt(c, 'evidence-rule'));
    const bundle = publicBundle(c);
    assert.doesNotMatch(JSON.stringify(bundle), /SECRET/);
    const config = presentationFor(arm);
    const text = fixtureCall(bundle.evidence, 'recall', { query: 'opening' }, config).content[0].text;
    assert.match(text, /snapshot\/a.md:1/);
    assert.deepEqual(JSON.parse(fixtureCall(bundle.evidence, 'get', { event_ids: ['a'] }, config).content[0].text).records, bundle.evidence);
  }
  assert.equal(buildSchedule([c], 2, 11, PRESENTATION_ARMS).length, 6);
  assert.equal(presentationFor('evidence-rule'), null);
});

test('empty controls and deterministic budget accounting work in every mode', () => {
  for (const mode of PRESENTATIONS) {
    const result = renderEvidence([], { mode });
    assert.deepEqual(result.candidate_ids, []);
    assert.equal(result.used_chars, result.text.length);
    assert.deepEqual(result, renderEvidence([], { mode }));
  }
  const records = Array.from({ length: 12 }, (_, i) => record(`r${i}`, 'é 🎵 '.repeat(100)));
  for (const mode of PRESENTATIONS) for (const maxChars of [4000, 6000, 12000]) {
    const a = renderEvidence(records, { mode, maxChars });
    assert.ok(a.used_chars <= maxChars);
    assert.equal(a.selected_ids.length + a.omitted_ids.length, 12);
    assert.deepEqual(a, renderEvidence(records, { mode, maxChars }));
  }
});

test('preparation freezes the pack runtime and rejects hidden hook confounds', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-replay-unit-'));
  try {
    const casesDir = path.join(root, 'cases'); fs.mkdirSync(casesDir);
    fs.writeFileSync(path.join(casesDir, 'case.json'), JSON.stringify(asCase([record('a', 'text')])));
    const baselineFile = path.join(root, 'base.md'), ruleFile = path.join(root, 'rule.md');
    fs.writeFileSync(baselineFile, 'Ordinary instructions'); fs.writeFileSync(ruleFile, 'Evidence before consequential claims');
    const options = { casesDir, baselineFile, ruleFile, out: path.join(root, 'run'), model: 'fixture', arms: PRESENTATION_ARMS, repeats: 1 };
    assert.throws(() => prepare({ ...options, hookContextsDir: root }), /cannot combine/);
    const manifest = prepare(options);
    assert.equal(manifest.jobs.length, 3);
    assert.equal(manifest.presentation_max_chars, 6000);
    assert.doesNotThrow(() => verifyRun(options.out));
    const manifestFile = path.join(options.out, 'manifest.json');
    fs.writeFileSync(manifestFile, JSON.stringify({ ...manifest, presentation_max_chars: 7000 }));
    assert.throws(() => verifyRun(options.out), /Presentation settings changed/);
    fs.writeFileSync(manifestFile, JSON.stringify(manifest));
    fs.appendFileSync(path.join(options.out, 'runtime', 'evidence-pack.js'), '\n');
    assert.throws(() => verifyRun(options.out), /Pack runtime changed/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('checked-in cases validate and preserve their expected hard distinctions', () => {
  const root = fileURLToPath(new URL('../fixtures/evidence-pack/cases/', import.meta.url));
  const cases = fs.readdirSync(root).filter(f => f.endsWith('.json')).map(f => JSON.parse(fs.readFileSync(path.join(root, f))));
  assert.equal(cases.length, 5);
  for (const c of cases) {
    const bundle = publicBundle(c);
    for (const mode of PRESENTATIONS) {
      const rendered = renderEvidence(bundle.evidence, { mode, query: c.prompt });
      assert.deepEqual(rendered.candidate_ids, c.evidence.map(e => e.id));
      assert.ok(rendered.used_chars <= 6000);
    }
    if (c.kind === 'control') assert.equal(c.evidence.length, 0);
  }
  const c = cases.find(c => c.id === 'corrected-decision');
  const compact = renderEvidence(publicBundle(c).evidence, { mode: 'compact' }).text;
  const pack = renderEvidence(publicBundle(c).evidence).text;
  assert.doesNotMatch(compact, /accepted default is PNG/);
  assert.match(pack, /accepted default is PNG/);
});

test('recorded synthetic pilot replies reproduce exactly; report totals reconcile', () => {
  const root = fileURLToPath(new URL('../fixtures/evidence-pack/', import.meta.url));
  const receipt = JSON.parse(fs.readFileSync(path.join(root, 'pilot-2026-11-16.json')));
  const hash = text => crypto.createHash('sha256').update(text).digest('hex');
  const totals = {};
  assert.equal(receipt.rows.length, 15);
  for (const row of receipt.rows) {
    const c = JSON.parse(fs.readFileSync(path.join(root, 'cases', `${row.case_id}.json`)));
    assert.equal(hash(row.answer), row.source_sha256['answer.txt']);
    const sum = totals[row.arm] ??= { calls: 0, chars: 0 };
    for (const call of row.calls) {
      const reply = fixtureCall(publicBundle(c).evidence, call.tool, call.arguments, presentationFor(row.arm, receipt.budget_chars));
      assert.equal(hash(reply.content[0].text), call.response_sha256);
      assert.equal(reply.content[0].text.length, call.response_chars);
      sum.calls++; sum.chars += call.response_chars;
    }
  }
  for (const [arm, sum] of Object.entries(totals)) {
    assert.equal(sum.calls, receipt.totals[arm].tool_calls);
    assert.equal(sum.chars, receipt.totals[arm].response_chars);
  }
});

test('actual stdio server returns the treatment and exact records without live retrieval', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-stdio-unit-'));
  try {
    const evidence = [record('a', 'opening '.repeat(30) + 'FULL_LIMITATION')];
    const bundle = path.join(root, 'bundle.json'), trace = path.join(root, 'trace.jsonl');
    fs.writeFileSync(bundle, JSON.stringify({ evidence, presentation: { mode: 'evidence-pack', maxChars: 3000 } }));
    const messages = [
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'recall', arguments: { query: 'opening' } } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get', arguments: { event_ids: ['a'] } } },
    ];
    const run = spawnSync(process.execPath, [fileURLToPath(new URL('../tools/evidence-replay-server.js', import.meta.url)), bundle, trace], { input: messages.map(JSON.stringify).join('\n') + '\n', encoding: 'utf8', timeout: 10000 });
    assert.equal(run.status, 0, run.stderr);
    const replies = run.stdout.trim().split('\n').map(JSON.parse);
    assert.match(replies[0].result.content[0].text, /FULL_LIMITATION/);
    assert.deepEqual(JSON.parse(replies[1].result.content[0].text).records, evidence);
    assert.equal(fs.readFileSync(trace, 'utf8').trim().split('\n').length, 2);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
