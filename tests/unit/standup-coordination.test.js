process.env.CARTOGRAPHER_SEMANTIC = '0';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OFFLINE_INDEX_ENV, NO_INDEXER_ROOT } from './helpers/offline-index.js';
import { withoutTrialGates } from './helpers/trial-gates.js';
import { readGateLock } from '../../scripts/gate-lock.js';
import { liveClaims } from '../../scripts/work-claims.js';

const root = path.resolve(import.meta.dirname, '../..');
const plugin = path.join(root, 'plugins/session-cartographer');
const owner = 'aaaaaaaa-1111', peer = 'aaaaaaaa-2222';
function setup(t) {
  const dev = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'carto-claims-')));
  t.after(() => fs.rmSync(dev, { recursive: true, force: true }));
  const repo = path.join(dev, 'widget');
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(dev, 'changelog.jsonl'), '');
  const env = { ...withoutTrialGates(process.env), CARTOGRAPHER_DEV_DIR: dev,
    ...OFFLINE_INDEX_ENV, CARTOGRAPHER_ROOT: NO_INDEXER_ROOT, CARTOGRAPHER_PROVIDER: 'codex', CARTOGRAPHER_SEMANTIC: '0', HOME: dev, USERPROFILE: dev };
  for (const k of ['CARTOGRAPHER_SESSION_ID', 'CLAUDE_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CODEX_SESSION_ID',
    'CODEX_THREAD_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'CURSOR_CONVERSATION_ID']) delete env[k];
  function run(id, script, args, input, cwd = repo, status = 0) {
    const proc = spawnSync(process.execPath, [path.join(plugin, 'scripts', script), ...args], {
      cwd, encoding: 'utf8', input: input && JSON.stringify(input), env: { ...env, CODEX_SESSION_ID: id },
    });
    assert.equal(proc.status, status, proc.stderr + proc.stdout);
    return proc;
  }
  const claim = (id, ...args) => run(id, 'work-claim.js', args);
  const view = (...args) => JSON.parse(run(peer, 'cartographer-standup.js', ['--roster', '--json', '--since', '1m', ...args]).stdout);
  return { dev, repo, env, run, claim, view };
}

test('same gate for both peers, even without recent events; separate queued work, stale and reused PIDs', t => {
  const { repo, run, view } = setup(t);
  const receipts = path.join(repo, '.git/gate-receipts');
  const jobs = path.join(repo, '.git/release-train/full-gate');
  for (const dir of [receipts, jobs]) fs.mkdirSync(dir, { recursive: true });
  const sha = 'a'.repeat(40), queued = 'b'.repeat(40);
  const lock = path.join(receipts, '.active-gate'), since = new Date().toISOString();
  const body = `${process.pid} aaaaaaaa ${since} mav-aaaaaaaa-${process.pid}-live\n`;
  assert.deepEqual(view().gates, []);
  fs.writeFileSync(lock, body);
  for (const commit of [sha, queued]) fs.writeFileSync(path.join(jobs, commit + '.json'), JSON.stringify({
    commit, state: commit === sha ? 'running' : 'queued', pid: process.ppid, riders: [{ session: owner }],
  }));
  const { gates } = view('--project', 'widget');
  assert.equal(gates.length, 1);
  assert.equal(gates[0].commit, sha);
  assert.equal(gates[0].automation, 'release train');
  assert.equal(gates[0].started_at, since);
  assert.ok(gates[0].elapsed_ms >= 0);
  assert.deepEqual(view('--project', 'elsewhere').gates, []);
  const text = run(owner, 'cartographer-standup.js', ['--roster']).stdout;
  assert.match(text, /RUNNING NOW.*widget.*aaaaaaaa.*release train/);
  assert.ok(!text.includes(owner));
  assert.equal(fs.readFileSync(lock, 'utf8'), body);
  assert.equal(readGateLock(receipts, () => ({ started: Date.parse(since) + 5000 })).state, 'stale');
  fs.writeFileSync(lock, body.replace(String(process.pid), '2147483646'));
  assert.equal(view().gates[0].state, 'stale');
  fs.writeFileSync(lock, '0 ../bad nonsense');
  assert.equal(view().gates[0].state, 'invalid');
  assert.doesNotMatch(run(peer, 'cartographer-standup.js', ['--roster']).stdout, /RUNNING NOW/);
});

test('parallel claims are advisory, expire at the deadline and can only be released by their holder', t => {
  const { dev, claim, view, run } = setup(t);
  const args = ['--item', 'widget/fix-parser'];
  claim(owner, 'claim', ...args, '--ttl', '10m');
  const first = view().claims[0];
  assert.equal(first.session_id, owner);
  assert.equal(first.target, args[1]);
  assert.equal(Date.parse(first.expires) - Date.parse(first.since), 600000);
  assert.ok(first.remaining_ms > 0 && first.remaining_ms <= 600000);
  assert.equal(liveClaims(dev, null, Date.parse(first.expires)).length, 0);
  assert.deepEqual(view('--project', 'other').claims, []);
  claim(peer, 'release', ...args);
  assert.equal(view().claims[0].session_id, owner);
  assert.match(claim(peer, 'claim', ...args, '--ttl', '2h').stderr, /Already claimed.*aaaaaaaa-1111/);
  const text = run(peer, 'cartographer-standup.js', ['--roster']).stdout;
  assert.match(text, /CLAIMED WORK.*advisory/);
  assert.match(text, /aaaaaaaa-1 .*since .*left/);
  assert.match(text, /aaaaaaaa-2 .*since .*left/);
  claim(owner, 'release', ...args);
  assert.deepEqual(view().claims.map(c => c.session_id), [peer]);
  claim(peer, 'release', '--all');
  assert.deepEqual(view().claims, []);
  for (const [id, target, ttl] of [['unknown', args[1], '1h'], [peer, '../foo', '1m'], [peer, args[1], '0m']])
    run(id, 'work-claim.js', ['claim', '--item', target, '--ttl', ttl], null, undefined, 2);
  assert.deepEqual(view().claims, []);
});

test('path claim in a linked worktree warns before the peer writes, even without an edit event', t => {
  const { dev, repo, env, run, view } = setup(t);
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, stdio: 'pipe' });
  git('init', '-q');
  fs.mkdirSync(path.join(repo, 'src'));
  fs.writeFileSync(path.join(repo, 'src/app.js'), 'initial');
  git('add', 'src/app.js');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'initial');
  const other = path.join(dev, 'other');
  git('worktree', 'add', '--detach', other, 'HEAD');
  run(owner, 'work-claim.js', ['claim', '--path', 'src', '--ttl', '1h'], null, other);
  assert.deepEqual(view('--project', 'widget').claims.map(c => c.target), ['src']);
  const edit = (id, file) => run(id, 'cartographer-collision.js', [], {
    session_id: id, cwd: repo, tool_name: 'Edit', tool_input: { file_path: file },
  }).stdout;
  const note = JSON.parse(edit(peer, 'src/app.js')).hookSpecificOutput;
  assert.match(note.additionalContext, /aaaaaaaa-1111.*widget\/src/);
  assert.ok(!('permissionDecision' in note));
  assert.equal(edit(owner, 'src/app.js'), '');
  assert.equal(edit(peer, 'src2/app.js'), '');
  run(peer, 'work-claim.js', ['claim', '--path', '../outside', '--ttl', '1h'], null, repo, 2);
  assert.equal(fs.readFileSync(path.join(repo, 'src/app.js'), 'utf8'), 'initial');
});

test('SessionEnd retires only the closing session, even with no logged activity', t => {
  const { dev, repo, env, claim, view } = setup(t);
  for (const id of [owner, peer]) claim(id, 'claim', '--item', 'widget/' + id, '--ttl', '1h');
  const launcher = path.join(plugin, 'hooks/run-hook.cjs');
  const send = (event, session = owner) => {
    const res = spawnSync(process.execPath, [launcher, 'log-session-milestones.sh', '2000'], {
      cwd: repo, env: { ...env, CLAUDE_SESSION_ID: peer, CARTOGRAPHER_PROVIDER: 'claude', TMPDIR: dev, TEMP: dev, TMP: dev },
      input: JSON.stringify({ hook_event_name: event, session_id: session, cwd: repo }), encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stderr, '');
  };
  send('Stop');
  send('SessionEnd', 'unknown');
  assert.equal(view().claims.length, 2);
  send('SessionEnd');
  assert.deepEqual(view().claims.map(c => c.session_id), [peer]);
  assert.equal(fs.readFileSync(path.join(dev, 'changelog.jsonl'), 'utf8'), '');
});

test('a missing event log and an unreadable claims store do not masquerade as quiet peers', t => {
  const { dev, claim, view } = setup(t);
  fs.unlinkSync(path.join(dev, 'changelog.jsonl'));
  claim(owner, 'claim', '--item', 'widget/example', '--ttl', '1h');
  const result = view();
  assert.equal(result.changelog_available, false);
  assert.equal(result.claims.length, 1);
  fs.writeFileSync(path.join(dev, 'changelog.jsonl'), '');
  const dir = path.join(dev, '.carto', 'claims');
  fs.renameSync(dir, dir + '-fixture');
  fs.writeFileSync(dir, 'not a directory');
  assert.equal(view().claims_available, false);
});
