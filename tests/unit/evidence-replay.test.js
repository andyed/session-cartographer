import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateCase, publicBundle, makePrompt, buildSchedule, isolatedEnv, prepare, verifyRun, summarizeEvents, inspectPrompt, runtimeConfig, HOOK_TOOL_ADAPTER } from '../tools/evidence-replay.js';
import { fixtureCall, fixtureTools } from '../tools/evidence-replay-server.js';

function example() {
  return { id: 'known-asset', kind: 'historical', cutoff: '2026-01-02T00:00:00Z', prompt: 'We have an animated version.', context: 'Discussing the existing wordmark.', evidence: [{ id: 'before', available_at: '2026-01-01T00:00:00Z', source: 'snapshot/logo.html', text: 'Saved the animated wordmark. ' + 'Details. '.repeat(30) + 'Approval is still pending.', grader_secret: 'MUST_NOT_REACH_MODEL' }], expected: ['GRADING_EXPECTATION_SECRET'], forbidden: ['GRADING_FORBIDDEN_SECRET'], provenance: { source_paths: ['/private/reviewer/transcript'], notes: 'GRADING_PROVENANCE_SECRET' } };
}

test('rejects future, undated, duplicate and malformed historical evidence', () => {
  assert.doesNotThrow(() => validateCase(example()));
  for (const time of ['2026-01-03T00:00:00Z', null, 'not-a-date']) {
    const c = example(); c.evidence[0].available_at = time;
    assert.throws(() => validateCase(c));
  }
  const duplicate = example(); duplicate.evidence.push(duplicate.evidence[0]);
  assert.throws(() => validateCase(duplicate), /duplicate/);
  const noCutoff = example(); noCutoff.cutoff = null;
  assert.throws(() => validateCase(noCutoff), /cutoff/);
});

test('model-facing projections exclude grading and provenance metadata in every arm', () => {
  const c = example();
  for (const arm of ['baseline', 'evidence-rule', 'supplied-context', 'hook-context']) {
    const text = JSON.stringify(publicBundle(c)) + makePrompt(c, arm);
    assert.doesNotMatch(text, /GRADING_|MUST_NOT_REACH_MODEL|private\/reviewer/);
  }
  assert.equal(makePrompt(c, 'baseline'), makePrompt(c, 'evidence-rule'));
  assert.ok(makePrompt(c, 'baseline').includes(c.cutoff));
  assert.ok(!makePrompt(c, 'baseline').includes('Approval is still pending'));
  assert.ok(makePrompt(c, 'supplied-context').includes('Approval is still pending'));
});

test('compact recall omits a trailing qualification but exact fetch recovers it', () => {
  assert.ok(fixtureTools.every(t => t.annotations.readOnlyHint === true && t.annotations.openWorldHint === false));
  const evidence = publicBundle(example()).evidence;
  const recall = JSON.parse(fixtureCall(evidence, 'recall', { query: 'animated' }).content[0].text);
  assert.equal(recall.records[0].id, 'before');
  assert.ok(!recall.records[0].excerpt.includes('Approval is still pending'));
  const fetched = JSON.parse(fixtureCall(evidence, 'get', { event_ids: ['before', 'missing'] }).content[0].text);
  assert.ok(fetched.records[0].text.includes('Approval is still pending'));
  assert.deepEqual(fetched.missing, ['missing']);
  assert.deepEqual(JSON.parse(fixtureCall(evidence, 'read_source', { source: '/etc/passwd' }).content[0].text), { records: [], unavailable: '/etc/passwd' });
});

test('schedule balances all arms and repetitions and is reproducibly shuffled', () => {
  const cases = [example(), { ...example(), id: 'another-case' }];
  const a = buildSchedule(cases, 2, 29);
  assert.equal(a.length, 12);
  assert.deepEqual(a, buildSchedule(cases, 2, 29));
  assert.notDeepEqual(a, buildSchedule(cases, 2, 30));
  for (const c of cases) for (const arm of ['baseline', 'evidence-rule', 'supplied-context']) assert.equal(a.filter(j => j.case_id === c.id && j.arm === arm).length, 2);
});

test('child environment discards live identity, authentication and service overrides', () => {
  const old = process.env.CARTOGRAPHER_SESSION_ID;
  process.env.CARTOGRAPHER_SESSION_ID = 'live-session';
  try {
    const env = isolatedEnv('/scratch/home', '/scratch/run');
    assert.equal(env.CARTOGRAPHER_SESSION_ID, undefined);
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.CARTOGRAPHER_SEMANTIC, '0');
    assert.equal(env.CARTOGRAPHER_TURBO, '0');
    assert.equal(env.CARTOGRAPHER_QDRANT_URL, 'http://127.0.0.1:1');
    assert.equal(env.CODEX_HOME, '/scratch/home');
    assert.equal(env.CARTOGRAPHER_ACCESS_LEDGER, path.join('/scratch/run', 'access.jsonl'));
  } finally { if (old === undefined) delete process.env.CARTOGRAPHER_SESSION_ID; else process.env.CARTOGRAPHER_SESSION_ID = old; }
});

test('prepared inputs are frozen; changing source fixtures cannot change a run and tampering fails', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-unit-'));
  try {
    const casesDir = path.join(root, 'cases'); fs.mkdirSync(casesDir);
    const source = path.join(casesDir, 'case.json'); fs.writeFileSync(source, JSON.stringify(example()));
    const baselineFile = path.join(root, 'base.md'), ruleFile = path.join(root, 'rule.md');
    fs.writeFileSync(baselineFile, 'Ordinary instructions'); fs.writeFileSync(ruleFile, '## Evidence before consequential claims\nCheck evidence.');
    const out = path.join(root, 'run');
    prepare({ casesDir, out, baselineFile, ruleFile, model: 'fixture-model' });
    fs.writeFileSync(source, '{}');
    assert.doesNotThrow(() => verifyRun(out));
    fs.appendFileSync(path.join(out, 'cases', 'known-asset.json'), ' ');
    assert.throws(() => verifyRun(out), /Case changed/);
    assert.throws(() => prepare({ casesDir, out, baselineFile, ruleFile, model: 'fixture-model' }), /already exists/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('runtime failure and unexpected actions remain distinct from completed answers', () => {
  const failed = summarizeEvents(JSON.stringify({ type: 'turn.failed', error: { message: 'offline' } }));
  assert.equal(failed.completed, false); assert.equal(failed.errors.length, 1);
  const escaped = summarizeEvents([ { type: 'item.completed', item: { type: 'command_execution', command: 'cat live-memory' } }, { type: 'turn.completed', usage: { input_tokens: 5 } } ].map(JSON.stringify).join('\n'));
  assert.equal(escaped.completed, true); assert.equal(escaped.unexpected_actions.length, 1);
  assert.deepEqual(escaped.usage, [{ input_tokens: 5 }]);
  const unexpectedMcp = summarizeEvents(JSON.stringify({ type: 'item.started', item: { type: 'mcp_tool_call', server: 'live-browser', tool: 'read' } }));
  assert.equal(unexpectedMcp.unexpected_actions.length, 1);
  assert.equal(summarizeEvents(JSON.stringify({ type: 'item.completed', item: { type: 'mcp_tool_call', server: 'cartographer', tool: 'get' } })).unexpected_actions.length, 0);
  const blockedTool = summarizeEvents(JSON.stringify({ type: 'item.completed', item: { type: 'mcp_tool_call', server: 'cartographer', tool: 'get', status: 'failed', error: { message: 'Approval required' } } }));
  assert.equal(blockedTool.tool_errors.length, 1);
});

test('preflight checks declarations rather than harmless examples of unavailable tools', () => {
  const tools = description => [{ type: 'additional_tools', tools: [{ name: 'functions', tools: [{ name: 'exec', description }] }] }];
  assert.doesNotThrow(() => inspectPrompt(JSON.stringify(tools('For example tools.exec_command(...). declare const tools: { read_mcp_resource(args: {}): Promise<unknown>; };')), 'baseline'));
  assert.throws(() => inspectPrompt(JSON.stringify(tools('declare const tools: { exec_command(args: {}): Promise<unknown>; };')), 'baseline'), /Unexpected nested tool/);
  assert.throws(() => inspectPrompt(JSON.stringify([{ type: 'message', content: [{ text: '## Evidence before consequential claims' }] }]), 'baseline'), /contamination/);
});


test('hook replay pairs selected arms and rejects unsupported or duplicate arms', () => {
  const arms = ['evidence-rule', 'hook-context'];
  const jobs = buildSchedule([example()], 2, 13, arms);
  assert.equal(jobs.length, 4);
  assert.deepEqual(jobs, buildSchedule([example()], 2, 13, arms));
  for (const arm of arms) assert.equal(jobs.filter(j => j.arm === arm).length, 2);
  for (const bad of [[], ['hook-context', 'hook-context'], ['unknown']]) assert.throws(() => buildSchedule([example()], 2, 13, bad), /Invalid arms/);
  assert.equal(makePrompt(example(), 'hook-context'), makePrompt(example(), 'evidence-rule'));
});

test('hook context is developer-only, with the same tool adapter in both paired arms', () => {
  const context = '[carto recall] Exact frozen hook output\nInspect record evt-known.';
  const common = { model: 'fixture', effort: 'high', server: '/snapshot/server', bundle: '/snapshot/bundle', trace: '/snapshot/trace', hookReplay: true };
  const extract = config => JSON.parse(config.split('\n').find(line => line.startsWith('developer_instructions = ')).slice('developer_instructions = '.length));
  const reference = extract(runtimeConfig(common));
  const treatment = extract(runtimeConfig({ ...common, hookContext: context }));
  assert.ok(reference.includes(HOOK_TOOL_ADAPTER));
  assert.equal(treatment, `${reference}\n\n${context}`);
  const messages = (developer, user = 'User request') => JSON.stringify([
    { type: 'message', role: 'developer', content: [{ text: `Evidence before consequential claims\n${developer}` }] },
    { type: 'message', role: 'user', content: [{ text: user }] },
  ]);
  assert.equal(inspectPrompt(messages(treatment), 'hook-context', context).hook_context_verified, true);
  assert.equal(inspectPrompt(messages(reference), 'evidence-rule', context).hook_context_verified, false);
  assert.throws(() => inspectPrompt(messages(treatment), 'evidence-rule', context), /Hook context/);
  assert.throws(() => inspectPrompt(messages(reference), 'hook-context', context), /Hook context/);
  assert.throws(() => inspectPrompt(messages(reference, context), 'hook-context', context), /Hook context/);
  assert.throws(() => inspectPrompt(messages(treatment, context), 'hook-context', context), /Hook context/);
  assert.doesNotThrow(() => inspectPrompt(messages(reference), 'hook-context', ''));
});

test('preparation freezes hook packets for every case and catches packet or schedule tampering', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-hook-unit-'));
  try {
    const casesDir = path.join(root, 'cases'), hookContextsDir = path.join(root, 'packets');
    fs.mkdirSync(casesDir); fs.mkdirSync(hookContextsDir);
    fs.writeFileSync(path.join(casesDir, 'case.json'), JSON.stringify(example()));
    const baselineFile = path.join(root, 'base.md'), ruleFile = path.join(root, 'rule.md');
    fs.writeFileSync(baselineFile, 'Ordinary instructions'); fs.writeFileSync(ruleFile, 'Evidence before consequential claims');
    const options = { casesDir, baselineFile, ruleFile, model: 'fixture-model', arms: ['evidence-rule', 'hook-context'], out: path.join(root, 'run') };
    assert.throws(() => prepare(options), /requires hookContextsDir/);
    assert.throws(() => prepare({ ...options, hookContextsDir }), /ENOENT/);
    const source = path.join(hookContextsDir, 'known-asset.json');
    fs.writeFileSync(source, JSON.stringify({ context: 1 }));
    assert.throws(() => prepare({ ...options, hookContextsDir }), /context text/);
    const packet = { context: '[carto recall] Exact source excerpt.', grading_notes: 'GRADING_SECRET_NOT_CONTEXT', provenance: { label: 'packet audit only' } };
    fs.writeFileSync(source, JSON.stringify(packet));
    const m = prepare({ ...options, hookContextsDir });
    assert.equal(m.jobs.length, 4);
    assert.ok(m.hook_contexts['known-asset']);
    fs.writeFileSync(source, '{}');
    assert.doesNotThrow(() => verifyRun(options.out));
    const frozen = path.join(options.out, 'hook-contexts', 'known-asset.json');
    const frozenText = fs.readFileSync(frozen, 'utf8');
    assert.deepEqual(JSON.parse(frozenText), packet);
    const config = runtimeConfig({ model: 'fixture', effort: 'high', hookReplay: true, hookContext: JSON.parse(frozenText).context });
    assert.doesNotMatch(config, /GRADING_SECRET|packet audit/);
    fs.appendFileSync(frozen, ' ');
    assert.throws(() => verifyRun(options.out), /Hook context changed/);
    fs.writeFileSync(frozen, frozenText);
    m.jobs.reverse();
    fs.writeFileSync(path.join(options.out, 'manifest.json'), JSON.stringify(m));
    assert.throws(() => verifyRun(options.out), /Schedule changed/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
