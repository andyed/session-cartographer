process.env.CARTOGRAPHER_SEMANTIC = '0';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { OFFLINE_INDEX_ENV } from './helpers/offline-index.js';
import { withoutTrialGates } from './helpers/trial-gates.js';
const { decode, evidence, meter, queuePilot, sanitizedEnv, summary, tick } = await import('../../scripts/wrapup-shadow.js');

test('Claude gets a login name without inheriting API keys or caller identity', () => {
  const base = { HOME: '/example', PATH: '/bin', LANG: 'C', TMPDIR: '/tmp' };
  const env = sanitizedEnv({ ...base, USER: 'tester', ANTHROPIC_API_KEY: 'fixture', CODEX_SESSION_ID: 'caller' });
  assert.deepEqual(env, { ...base, USER: 'tester', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' });
  assert.equal(sanitizedEnv(base).USER, os.userInfo().username);
});

const base = new Date(2026, 0, 21, 12).getTime();
const at = seconds => new Date(base + seconds * 1000).toISOString();
const draft = { description: 'Decision here', lines: [1, 2], decisions: ['Keep local'],
  gotchas: [], open_questions: [], unresolved: ['Verify current state'] };
const receipt = { result: JSON.stringify(draft), modelUsage: { 'claude-sonnet-5-5': {} },
  total_cost_usd: 0.041, usage: { input_tokens: 400, cache_creation_input_tokens: 100,
    cache_read_input_tokens: 50, output_tokens: 99 } };
const event = id => ({ milestone: 'session_wrapup', event_id: 'evt-' + id, session_id: 's-' + id,
  timestamp: at(90), project: 'test', provider: 'claude', description: 'REFERENCE' });

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-shadow-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, 'session-milestones.jsonl');
  const env = { ...Object.fromEntries(Object.entries(withoutTrialGates(process.env))
    .filter(([k]) => !/^(CARTOGRAPHER_|CLAUDE_|CODEX_|HERMES_|ANTIGRAVITY_)/.test(k))),
    ...OFFLINE_INDEX_ENV, HOME: home, CARTOGRAPHER_DEV_DIR: home, CARTOGRAPHER_SEMANTIC: '0',
    CARTOGRAPHER_SHADOW_DIR: path.join(home, 'state'),
    CARTOGRAPHER_CLAUDE_TRANSCRIPTS_DIR: path.join(home, 'claude'),
    CARTOGRAPHER_CODEX_TRANSCRIPTS_DIR: path.join(home, 'codex'),
    CARTOGRAPHER_CODEX_ARCHIVED_DIR: path.join(home, 'archive'),
    CARTOGRAPHER_ANTIGRAVITY_TRANSCRIPTS_DIR: path.join(home, 'agy') };
  const dir = path.join(home, 'claude/test');
  fs.mkdirSync(dir, { recursive: true });
  const put = (file, rows) => fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  const input = (s, content) => ({ type: 'user', timestamp: at(s), message: { content } });
  const output = (s, id, tokens) => ({ type: 'assistant', timestamp: at(s), message: { id,
    content: [{ type: 'text', text: s > 30 ? 'HIDDEN' : 'work reported' }],
    usage: { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 200, output_tokens: tokens } } });
  for (const i of [1, 2, 3, 4, 5]) {
    put(path.join(dir, 's-' + i + '.jsonl'), [input(1, 'keep local'), output(2, 'before', 500),
      input(50, '/wrapup'), output(60, 'a', 1), output(61, 'a', 12), output(90.5, 'b', 4),
      output(95, 'c', 3), input(105, 'HIDDEN topic'), output(110, 'd', 100)]);
  }
  const state = { start: base, enabled: true, jobs: [], malformed: 0 };
  const options = { env, file, now: base + 450000, auth: () => true, run: () => receipt };
  return { state, options, write: (...rows) => put(file, rows) };
}

test('only a settled, ordinary new event can run. Captures actual usage without leaking references', async t => {
  const { state, write, options } = fixture(t);
  write(event(1), event(1), { ...event(2), deferred: {} }, { ...event(3), timestamp: at(-1) });
  let persisted;
  const save = () => { persisted = structuredClone(state); };
  await tick(state, save, { ...options, now: base + 200000 });
  assert.equal(state.jobs.length, 1);
  assert.equal(state.jobs[0].status, 'waiting');
  let input;
  await tick(state, save, { ...options, run: s => {
    input = s;
    return persisted.jobs[0].status === 'started' ? receipt : {};
  } });
  assert.doesNotMatch(input, /HIDDEN|REFERENCE|evt-|s-1|transcript_path|through_write/);
  const [j] = state.jobs;
  assert.equal(j.status, 'paired');
  assert.equal(j.reference.description, 'REFERENCE');
  assert.equal(j.draft.description, draft.description);
  assert.deepEqual(j.regular.through_write, { requests: 2, fresh: 220, cached: 400, writes: 200, output: 16 });
  assert.equal(j.regular.observed.output, 19);
  assert.deepEqual(j.shadow, { fresh: 500, cached: 50, writes: 100, output: 99 });
  assert.match(summary(state), /1 paired · 1 with comparable usage/);
  write(event(1));
  await tick(state, save, options);
  assert.equal(state.jobs.length, 1);
});

test('sign-out, pause, failures, crashes, daily caps and day rollover', async t => {
  const { state, write, options } = fixture(t);
  write(event(1), event(2), event(3), event(4));
  const save = () => {};
  await tick(state, save, { ...options, auth: () => false });
  assert.equal(state.jobs[0].day, undefined);
  assert.match(state.auth, /sign-in/);
  state.enabled = false;
  await tick(state, save, options);
  assert.equal(state.jobs[0].status, 'waiting');
  state.enabled = true;
  await tick(state, save, { ...options, run: () => { throw Error('timeout'); } });
  await tick(state, save, options);
  state.jobs[1].status = 'started';
  await tick(state, save, options);
  await tick(state, save, options);
  assert.deepEqual(state.jobs.map(j => j.status), ['runner error', 'interrupted', 'paired', 'daily cap']);
  write(event(5));
  await tick(state, save, { ...options, now: options.now + 13 * 3600000 });
  assert.equal(state.jobs[4].status, 'paired');
});

test('partial append, missing session and malformed receipt never manufacture a saving', async t => {
  const { state, options } = fixture(t);
  fs.writeFileSync(options.file, JSON.stringify(event(9)));
  await tick(state, () => {}, options);
  assert.equal(state.jobs.length, 0);
  fs.appendFileSync(options.file, '\n');
  await tick(state, () => {}, options);
  assert.equal(state.jobs[0].status, 'excluded');
  assert.equal(decode({ ...receipt, result: 'oops' }, []).status, 'invalid draft');
  assert.equal(decode({ ...receipt, modelUsage: { haiku: {} } }, []).status, 'unexpected model');
  assert.equal(decode({ ...receipt, usage: null }, []).shadow, null);
  assert.throws(() => evidence({ messages: [{ text: 'AKIA1234567890123456' }] }), /sensitive/);
});

test('Codex subtracts cache reads and discards other threads. AGY step zero is valid', async t => {
  const { options: { file } } = fixture(t);
  const boundary = { line: 0, next: 10, at: base, write: base + 60000 };
  const row = { type: 'token_usage_record', timestamp: at(40), payload: { response_id: 'r1',
    usage: { input_tokens: 30, cached_input_tokens: 12, output_tokens: 4 } } };
  const packet = { provider: 'codex', transcript_path: file, session_id: 'abc' };
  fs.writeFileSync(file, [row, { ...row, payload: { ...row.payload, response_id: 'r2', thread_id: 'other' } },
    { type: 'PLANNER_RESPONSE', step_index: 0, created_at: at(40), input_tokens: 14, cache_read_tokens: 3,
      output_tokens: 6 }].map(r => JSON.stringify(r)).join('\n'));
  assert.equal((await meter(packet, boundary)).through_write.fresh, 18);
  assert.equal((await meter({ ...packet, provider: 'antigravity' }, boundary)).through_write.fresh, 14);
});

test('packaged controller starts privately, refuses a reset and pauses without running a model', t => {
  const { options: { env } } = fixture(t);
  const cli = fileURLToPath(new URL('../../plugins/session-cartographer/scripts/wrapup-shadow.js', import.meta.url));
  const run = command => spawnSync(process.execPath, [cli, command], { env, encoding: 'utf8' });
  assert.equal(run('start').status, 0);
  assert.notEqual(run('start').status, 0);
  assert.equal(run('pause').status, 0);
  assert.equal(run('tick').status, 0);
  assert.match(run('status').stdout, /Paused/);
});

test('one versioned rerun keeps the first grade, counts both calls and aggregates the pair once', async t => {
  const { state, write, options } = fixture(t);
  state.pilot = 'evt-1';
  write(event(1));
  await tick(state, () => {}, options);
  delete state.jobs[0].selector; // legacy receipt
  state.jobs[0].grade = 'stale';
  const before = structuredClone(state.jobs[0]);
  queuePilot(state, options.now);
  assert.throws(() => queuePilot(state, options.now), /already/);
  await tick(state, () => {}, options);
  assert.deepEqual(state.jobs[0], before);
  assert.equal(state.jobs[1].status, 'paired');
  assert.equal(state.jobs[1].grade, undefined);
  assert.equal(state.jobs[1].selector, 'v2');
  assert.deepEqual(state.jobs[1].source_lines, [1, 2]);
  assert.match(summary(state), /1 paired · 1 with comparable usage/);
  assert.match(summary(state), /failures · 2 · CLI USD 0.0820/);
  assert.throws(() => queuePilot(state), /already/);
});
