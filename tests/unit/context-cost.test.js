process.env.CARTOGRAPHER_SEMANTIC = '0';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { withoutTrialGates } from './helpers/trial-gates.js';
import { OFFLINE_INDEX_ENV } from './helpers/offline-index.js';
import { contextAdvice, TAIL_BYTES, usageSample } from '../../scripts/context-cost.js';
import { contextReport } from '../../scripts/context-cost-report.js';

const plugin = fileURLToPath(new URL('../../plugins/session-cartographer/', import.meta.url));
const now = Date.parse('2026-12-30T20:00:00Z');
const ago = minutes => new Date(now - minutes * 60000).toISOString();
const claude = (minutes, id = 'msg') => ({ type: 'assistant', timestamp: ago(minutes), sessionId: 'abc',
  message: { id, content: [], usage: { input_tokens: 2, cache_creation_input_tokens: 99998, cache_read_input_tokens: 25000, output_tokens: 12 } } });
const codex = { type: 'token_usage_record', timestamp: ago(10),
  payload: { response_id: 'response', thread_id: 'abc', usage: { input_tokens: 150000, cached_input_tokens: 120000, output_tokens: 15 },
    thread_token_usage: { input_tokens: 1400000 } } };
const agy = { type: 'PLANNER_RESPONSE', created_at: ago(6), step_index: 0, input_tokens: 13000, cache_read_tokens: 150000, output_tokens: 42 };

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-cost-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { CARTOGRAPHER_CLAUDE_TRANSCRIPTS_DIR: path.join(home, 'claude'),
    CARTOGRAPHER_CODEX_TRANSCRIPTS_DIR: path.join(home, 'codex'),
    CARTOGRAPHER_CODEX_ARCHIVED_DIR: path.join(home, 'archive'),
    CARTOGRAPHER_ANTIGRAVITY_TRANSCRIPTS_DIR: path.join(home, 'agy') };
  function put(name, ...rows) {
    const file = path.join(home, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const data = Buffer.from(rows.map(r => typeof r === 'string' ? r : JSON.stringify(r)).join('\n') + '\n');
    fs.writeFileSync(file, name.endsWith('.zst') ? zlib.zstdCompressSync(data) : data);
    fs.utimesSync(file, now / 1000, now / 1000);
    return file;
  }
  const input = file => ({ prompt: 'carry on', transcript_path: file, session_id: 'abc' });
  return { home, env, put, input, advice: file => contextAdvice(input(file), { env, home, now }) };
}
const main = 'claude/project/abc.jsonl';
const rollout = 'rollout-2026-12-30T10-20-30-abc.jsonl';
const brain = 'agy/abc/.system_generated/logs/transcript.jsonl';

test('previous input uses provider-specific cache semantics and never cumulative counters', t => {
  const { put, advice } = fixture(t);
  assert.match(advice(put(main, claude(60), { type: 'user', timestamp: ago(0) })), /125K tokens, 1h 0m/);
  assert.equal(advice(put(main, claude(59))), '');
  assert.match(advice(put(main, { ...claude(5), promptCacheRequested: '5m' })), /5 min/);
  assert.match(advice(put('codex/' + rollout, codex)), /150K tokens/);
  assert.match(advice(put(brain, agy)), /163K tokens/);
  assert.equal(usageSample(codex, 'codex').fresh, 30000);
  assert.equal(usageSample({ type: 'event_msg', payload: { type: 'token_count' } }, 'codex'), null);
});

test('bounded fail-open hook drops stale, mismatched, partial and escaped evidence', t => {
  const { put, advice, input, env, home } = fixture(t);
  for (const last of [claude(1), claude(-1), { type: 'system', subtype: 'compact_boundary' },
    { ...claude(61), sessionId: 'wrong' }, { ...claude(61), isSidechain: true },
    { type: 'assistant', message: {} }, '{', JSON.stringify({ junk: 'x'.repeat(TAIL_BYTES) })]) {
    assert.equal(advice(put(main, claude(90), last)), '');
  }
  const file = put(main, claude(90));
  assert.equal(advice(put('outside/abc.jsonl', claude(90))), '');
  assert.equal(advice(put('claude/other/wrong.jsonl', claude(90))), '');
  for (const prompt of ['', '/compact', '<tool>', 'This session is being continued from a previous conversation']) {
    assert.equal(contextAdvice({ ...input(file), prompt }, { home, env, now }), '');
  }
  assert.equal(contextAdvice(input(file), { home, env: { ...env, CARTOGRAPHER_CONTEXT_COST: '0' }, now }), '');
  if (process.platform !== 'win32') {
    const link = path.join(home, 'claude/link');
    fs.symlinkSync(path.join(home, 'outside'), link);
    assert.equal(advice(path.join(link, 'abc.jsonl')), '');
  }
});

test('report counts responses once, isolates worker waits and warns about incomplete files', async t => {
  const { put, env, home } = fixture(t);
  put(main, claude(7), claude(7), 'broken');
  const prior = { ...claude(21, 'before'), isSidechain: true };
  prior.message.content = [{ type: 'tool_use', name: 'Bash', input: { command: 'sleep 170 # SECRET' } }];
  const next = { ...claude(12, 'next'), isSidechain: true };
  next.message.content = [{ type: 'tool_use', name: 'SubagentHandback' }];
  put('claude/project/abc/subagents/agent-1.jsonl', prior, next, { ...claude(6, 'return'), isSidechain: true });
  put('codex/' + rollout, codex, { type: 'event_msg', payload: { type: 'token_count', info: {} } });
  put('archive/' + rollout, codex);
  put('codex/' + rollout.replace('abc', 'child'), { type: 'event_msg', timestamp: ago(8),
    payload: { type: 'token_count', info: { last_token_usage: codex.payload.usage } } });
  put(brain, agy, agy);
  const report = await contextReport({ env, home, now, hours: 1 / 3 });
  assert.deepEqual(report.totals['claude-worker'], { requests: 2, fresh: 200000, writes: 199996,
    cached: 50000, output: 24, largeReturns: 2, returnFresh: 200000, afterSleep: 100000, afterHandback: 100000 });
  assert.equal(report.totals.claude.requests, 1);
  assert.equal(report.totals.codex.fresh, 30000);
  assert.equal(report.totals.antigravity.cached, 150000);
  assert.equal(report.issues.malformed, 1);
  assert.equal(report.issues.codexCounterOnly, 1);
  assert.doesNotMatch(JSON.stringify(report), /SECRET|sleep 170/);
});

test('compressed archives belong only to the offline report', { skip: !zlib.zstdCompressSync }, async t => {
  const { put, env, home, advice } = fixture(t);
  const file = put('archive/' + rollout + '.zst', codex);
  assert.equal(advice(file), '');
  assert.equal((await contextReport({ env, home, now })).totals.codex.fresh, 30000);
  fs.writeFileSync(file, 'invalid compressed data');
  fs.utimesSync(file, now / 1000, now / 1000);
  assert.equal((await contextReport({ env, home, now })).issues.unreadable, 1);
});

test('installed layout emits one advisory without prompting, searching or changing the transcript', { skip: process.platform === 'win32' }, t => {
  const { home, env, put, input } = fixture(t);
  const file = put(main, { ...claude(90), timestamp: new Date(Date.now() - 7200000).toISOString() });
  const before = fs.readFileSync(file);
  const clean = withoutTrialGates(process.env);
  for (const k of Object.keys(clean)) if (/^CARTOGRAPHER_|SESSION_ID$/.test(k)) delete clean[k];
  const run = gate => spawnSync('bash', [path.join(plugin, 'hooks/surface-recall-on-prompt.sh')], {
    input: JSON.stringify(input(file)), encoding: 'utf8', cwd: home,
    env: { ...clean, ...env, ...OFFLINE_INDEX_ENV, CARTOGRAPHER_DEV_DIR: home,
      CARTOGRAPHER_SEMANTIC: '0', CARTOGRAPHER_RECALL_ON_PROMPT: gate },
  });
  assert.equal(run('0').stdout, '');
  const r = run('1');
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(Object.keys(out).sort(), ['hookSpecificOutput', 'systemMessage']);
  assert.equal(out.systemMessage, out.hookSpecificOutput.additionalContext);
  assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(out.hookSpecificOutput.additionalContext, /125K tokens/);
  assert.equal(fs.existsSync(path.join(home, '.carto/search-calls.jsonl')), false);
  assert.deepEqual(fs.readFileSync(file), before);
});

test('checkout and distributed runtime stay identical', () => {
  for (const name of ['context-cost.js', 'context-cost-report.js', 'prepare-prompt-context.js']) {
    assert.deepEqual(fs.readFileSync(path.resolve(plugin, '../../scripts', name)), fs.readFileSync(path.join(plugin, 'scripts', name)));
  }
});
