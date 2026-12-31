process.env.CARTOGRAPHER_SEMANTIC = '0';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { withoutTrialGates } from './helpers/trial-gates.js';
import { OFFLINE_INDEX_ENV } from './helpers/offline-index.js';
const { prepare, reviewedEvent } = await import('../../scripts/deferred-wrapup.js');

const cli = fileURLToPath(new URL('../../plugins/session-cartographer/scripts/deferred-wrapup.js', import.meta.url));
const at = seconds => new Date(Date.UTC(2026, 10, 1, 10, 0, seconds)).toISOString();
const user = (n, content) => ({ timestamp: at(n), type: 'user', message: { content } });
const answer = (n, text) => ({ timestamp: at(n), type: 'assistant',
  message: { content: [{ type: 'thinking', text: 'HIDDEN' }, { type: 'text', text }] } });
const source = 'claude/project/abc.jsonl';
const target = { milestone: 'session_wrapup', session_id: 'abc', event_id: 'evt-ref',
  timestamp: at(90), description: 'HIDDEN reference', decisions: ['HIDDEN target'] };

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-defer-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { ...Object.fromEntries(Object.entries(withoutTrialGates(process.env))
    .filter(([k]) => !/^(CARTOGRAPHER_|CLAUDE_|CODEX_|GIT_|HERMES_|ANTIGRAVITY_)/.test(k))),
    ...OFFLINE_INDEX_ENV, HOME: home, CARTOGRAPHER_SEMANTIC: '0', CARTOGRAPHER_DEV_DIR: home,
    CARTOGRAPHER_CLAUDE_TRANSCRIPTS_DIR: path.join(home, 'claude'),
    CARTOGRAPHER_CODEX_TRANSCRIPTS_DIR: path.join(home, 'codex'),
    CARTOGRAPHER_CODEX_ARCHIVED_DIR: path.join(home, 'archive'),
    CARTOGRAPHER_ANTIGRAVITY_TRANSCRIPTS_DIR: path.join(home, 'agy') };
  function put(name, ...data) {
    const file = path.join(home, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const bytes = Buffer.from(data.map(r => typeof r === 'string' ? r : JSON.stringify(r)).join('\n') + '\n');
    fs.writeFileSync(file, name.endsWith('.zst') ? zlib.zstdCompressSync(bytes) : bytes);
    return file;
  }
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', input: '{}' });
  return { home, env, put, run };
}

test('replay excludes reference, earlier window, backdated output, unrelated work and tool content', async t => {
  const { put, env, run } = fixture(t);
  const log = put('session-milestones.jsonl', { ...target, event_id: 'evt-prior', timestamp: at(25),
    window: { end: at(10) } }, target);
  const original = fs.readFileSync(log, 'utf8');
  put(source, user(1, 'HIDDEN prior'), answer(11, 'HIDDEN receipt'), user(20, 'fix this'),
    user(21, [{ type: 'tool_result', content: 'HIDDEN' }]), { ...user(22, 'HIDDEN'), isCompactSummary: true },
    { ...answer(23, 'HIDDEN'), isSidechain: true }, answer(30, 'held back'),
    user(40, '<command-name>/session-cartographer:wrapup</command-name>'), answer(29, 'HIDDEN later'));
  const c = { type: 'git_commit', timestamp: at(27), session: 'abc', project: 'box',
    summary: '[fix] Commit 1234abcd: one | files: HIDDEN' };
  put('changelog.jsonl', c, { ...c, timestamp: at(42), summary: 'Commit aaaaaaaa: HIDDEN after' },
    { ...c, session: 'abc2', summary: 'Commit bbbbbbbb: HIDDEN other' });
  const p = await prepare({ replay: 'evt-ref' }, env);
  assert.deepEqual(p.messages.map(m => m.line), [3, 7]);
  assert.deepEqual(p.window, { start: at(10), end: at(30) });
  assert.deepEqual(p.commits, [{ hash: '1234abcd', subject: 'one', project: 'box' }]);
  assert.doesNotMatch(JSON.stringify(p), /HIDDEN/);
  assert.throws(() => reviewedEvent(p, { fingerprint: p.fingerprint }), /preview/);
  assert.notEqual(run('--replay', 'evt-ref', '--save-reviewed').status, 0);
  assert.deepEqual(JSON.parse(run('--replay', 'evt-ref').stdout), p);
  assert.equal(fs.readFileSync(log, 'utf8'), original);
});

test('archived Codex supports both prompt formats, deduplication and compressed rollouts', async t => {
  const { put, env } = fixture(t);
  const message = (n, role, text) => ({ type: 'response_item', timestamp: at(n),
    payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } });
  put('session-milestones.jsonl', target);
  put('archive/rollout-2026-11-01T10-00-00-abc.jsonl' + (zlib.zstdCompressSync ? '.zst' : ''),
    message(1, 'user', '# AGENTS.md instructions for HIDDEN'), message(2, 'user', 'why'),
    { type: 'event_msg', timestamp: at(3), payload: { type: 'user_message', message: 'why' } },
    message(4, 'assistant', 'reason'), message(7, 'user', '[$wrapup](local)'), message(8, 'assistant', 'HIDDEN'));
  const p = await prepare({ replay: 'evt-ref' }, env);
  assert.equal(p.provider, 'codex');
  assert.deepEqual(p.messages.map(m => m.text), ['why', 'reason']);
});

test('Antigravity retains explicit requests only and flags existing source loss', async t => {
  const { put, env } = fixture(t);
  const prompt = { type: 'USER_INPUT', created_at: at(11), content: '<USER_REQUEST>what?</USER_REQUEST>HIDDEN' };
  const file = 'agy/abc/.system_generated/logs/transcript.jsonl';
  const a = { type: 'PLANNER_RESPONSE', created_at: at(12), content: 'answer <truncated 450 bytes>', thinking: 'HIDDEN' };
  put(file, { ...prompt, source: 'AUTOMATIC' }, prompt, a);
  const p = await prepare({ session: 'abc' }, env);
  assert.equal(p.source_truncated, true);
  assert.equal(p.provider, 'antigravity');
  assert.equal(p.messages.length, 2);
  assert.doesNotMatch(JSON.stringify(p), /HIDDEN/);
  put(file, prompt, a, { ...prompt, created_at: at(70), content: '<USER_REQUEST>wrapup</USER_REQUEST>' });
  put('session-milestones.jsonl', target);
  assert.deepEqual((await prepare({ replay: 'evt-ref' }, env)).messages.map(m => m.line), [1, 2]);
});

test('no ambient target, ambiguous boundaries, unreadable sources and empty windows fail closed', async t => {
  const { env, put, run } = fixture(t);
  env.CARTOGRAPHER_SESSION_ID = 'abc';
  put('session-milestones.jsonl', target);
  put(source, user(1, 'test'), answer(2, 'done'));
  for (const args of [[], ['--session', '../abc'], ['--session', 'unknown'], ['--session', 'other']]) {
    assert.notEqual(run(...args).status, 0);
  }
  const replay = () => prepare({ replay: 'evt-ref' }, env);
  await assert.rejects(replay, /found 0/);
  await assert.rejects(prepare({ session: 'abc' }, env), /uncovered/);
  put(source, user(4, '/wrapup'), user(30, 'wrapup'));
  await assert.rejects(replay, /found 2/);
  put(source, user(1, 'task'), answer(2, 'done'), user(4, '/wrapup'), user(30, 'new work'));
  await assert.rejects(replay, /Additional prompt/);
  put(source, '{');
  await assert.rejects(replay, /Malformed/);
  put(source, { ...user(1, 'x'), sessionId: 'another' });
  await assert.rejects(replay, /mismatch/);
  put('claude/extra/abc.jsonl', user(1, 'x'));
  await assert.rejects(replay, /found 2/);
});

test('bounded excerpts retain a correction, queued human input and the final caveat', async t => {
  const { put, env } = fixture(t);
  const inputs = [user(1, 'start password=HIDDEN'), { type: 'attachment', timestamp: at(2),
    attachment: { type: 'queued_command', origin: { kind: 'human' }, prompt: 'no, keep off' } }];
  for (let i = 0; i < 40; i++) inputs.push(user(3 + i * 2, 'progress?'), answer(4 + i * 2, 'a'.repeat(5000) + ' blocked'));
  put(source, ...inputs);
  const p = await prepare({ session: 'abc' }, env);
  assert.equal(p.messages.length, 48);
  assert.deepEqual(p.omitted, { prompts: 10, responses: 24, commits: 0 });
  assert.equal(p.messages[1].text, 'no, keep off');
  assert.match(p.messages.at(-1).text, /blocked$/);
  assert.doesNotMatch(JSON.stringify(p), /HIDDEN/);
  assert.ok(p.messages.reduce((n, m) => n + m.text.length, 0) <= 16160);
});

test('review pins source and checkout, catches later work and never attributes the caller', async t => {
  const { home, put, env } = fixture(t);
  const repo = path.join(home, 'widget');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  const commit = () => git('-c', 'user.name=Test', '-c', 'user.email=t@example.org', 'commit', '-qm', 'test', '--allow-empty');
  commit();
  git('checkout', '-qb', 'spare');
  commit();
  const hash = git('rev-parse', 'HEAD');
  git('checkout', '-q', 'main');
  put(source, user(1, 'fix'), answer(2, 'Done ' + hash.slice(0, 8)));
  const preview = () => prepare({ session: 'abc', repo }, env);
  const p = await preview();
  assert.deepEqual(p.checkout.commits, [{ hash, in_head: false, refs: ['spare'], more_refs: 0 }]);
  const draft = { description: 'Proposed fix', lines: [2], state_check: 'Only on spare', fingerprint: p.fingerprint,
    session_id: 'caller', project: 'another', decisions: ['Keep private'] };
  const event = reviewedEvent(p, draft);
  assert.match(event.event_id, /^evt-[a-z0-9]{12}$/);
  assert.equal(event.session_id, 'abc');
  assert.equal(event.project, 'widget');
  assert.equal(event.window.end, at(2));
  assert.equal(event.deferred.reviewed_head, git('rev-parse', 'HEAD'));
  assert.doesNotMatch(JSON.stringify(event), /Done /);
  assert.throws(() => reviewedEvent(p, { ...draft, lines: [5] }), /lines/);
  assert.throws(() => reviewedEvent(p, { ...draft, state_check: '' }), /state_check/);
  assert.throws(() => reviewedEvent(p, { ...draft, decisions: ['token=SECRET'] }), /decisions/);
  commit();
  const updated = await preview();
  assert.throws(() => reviewedEvent(updated, draft), /stale/);
  put(source, user(1, 'fix'), answer(2, 'Done ' + hash.slice(0, 8)), user(5, 'stop'));
  const newer = await preview();
  assert.throws(() => reviewedEvent(newer, { ...draft, fingerprint: updated.fingerprint }), /stale/);
  assert.throws(() => reviewedEvent(newer, { ...draft, fingerprint: newer.fingerprint }), /unanswered/);
});

test('mid-session corrections, recovery and short outcomes survive unrelated progress', async t => {
  const { put, env } = fixture(t);
  const rows = [user(1, 'find a source'), answer(2, 'Unable to locate it.'),
    answer(3, 'Found it in the archive.'), user(4, 'Compress the draft.'),
    answer(5, 'Reduced to two lines.'), user(6, 'Publish it.'),
    answer(7, 'Pending approval.'), answer(8, 'Merged and deployed abc1234.'),
    user(9, 'Change topics')];
  for (let i = 0; i < 40; i++) rows.push(user(10 + i * 2, 'progress ' + i), answer(11 + i * 2, 'running '.repeat(100)));
  rows.push(user(91, 'Review the results'), answer(92,
    'The report follows. ' + 'Ordinary detail. '.repeat(450) + 'Rolled back release 99abde1. ' + 'More detail. '.repeat(450)));
  put(source, ...rows);
  const { messages } = await prepare({ session: 'abc' }, env);
  for (const line of [3, 4, 5, 8]) assert.ok(messages.some(m => m.line === line), 'missing line ' + line);
  assert.match(messages.at(-1).text, /Rolled back release 99abde1/);
  assert.ok(messages.at(-1).clipped);
  assert.ok(messages.every((m, i) => !i || messages[i - 1].line < m.line));
});
