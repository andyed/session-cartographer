// The wrapup worktree table: one row per linked worktree a session touched,
// each owned row with a disposition drawn from measured git state.
//
// Assertions are on composition (docs/TESTING.md): the row count is checked
// against an independent `git worktree list`, and each disposition against the
// state the fixture built, not against "it printed something".
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildReport, disposition, renderReport, sessionWorktreeEvidence } from '../../scripts/session-worktrees.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = path.join(ROOT, 'scripts', 'session-worktrees.js');
const SESSION = 'fixture-session-0001';
const SESSION_VARS = ['CARTOGRAPHER_SESSION_ID', 'CLAUDE_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CODEX_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'CURSOR_CONVERSATION_ID'];

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'session-worktrees-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'widget');
  const trees = path.join(root, 'worktrees');
  const loose = path.join(root, 'workspace');
  for (const dir of [repo, trees, loose]) fs.mkdirSync(dir);
  const git = (cwd, ...args) => execFileSync('git', [
    '-c', `core.hooksPath=${path.join(root, 'no-hooks')}`, '-c', 'commit.gpgsign=false',
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', '-C', cwd, ...args,
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const write = (dir, name, text) => { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), text); };

  git(root, 'init', '--bare', '-b', 'main', 'origin.git');
  git(repo, 'init', '-b', 'main');
  git(repo, 'remote', 'add', 'origin', path.join(root, 'origin.git'));
  write(repo, '.gitignore', 'node_modules\ncaptures\n');
  write(repo, 'roadmap.toml', '[item.a]\ntitle = "A"\n');
  write(repo, 'src.txt', 'base\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-m', 'base');
  git(repo, 'push', '-u', 'origin', 'main');
  git(repo, 'remote', 'set-head', 'origin', 'main');

  const add = (name, ...extra) => { const p = path.join(trees, name); git(repo, 'worktree', 'add', ...extra, p, 'main'); return p; };
  const landed = add('landed', '-b', 'landed');
  write(landed, 'node_modules/pkg/index.js', 'rebuildable');

  const plan = add('plan', '-b', 'feat/plan');
  write(plan, 'roadmap.toml', '[item.a]\ntitle = "A"\n\n[item.b]\ntitle = "B"\n');
  git(plan, 'add', '.'); git(plan, 'commit', '-m', 'docs(roadmap): add b\n\nRoadmap-Item: widget/b');
  write(plan, 'src.txt', 'changed\n');
  git(plan, 'add', '.'); git(plan, 'commit', '-m', 'feat: change\n\nRoadmap-Item: widget/b');

  const dirty = add('dirty', '-b', 'dirty');
  write(dirty, 'src.txt', 'edited, not committed\n');
  write(dirty, 'notes.txt', 'untracked');

  const detached = add('detached', '--detach');
  write(detached, 'loose.txt', 'only here');
  git(detached, 'add', '.'); git(detached, 'commit', '-m', 'wip on a detached head');

  const locked = add('locked', '-b', 'locked');
  git(repo, 'worktree', 'lock', '--reason', 'live runtime', locked);

  const captures = add('captures', '-b', 'captures');
  write(captures, 'captures/frame.png', 'not rebuildable');

  const visited = add('visited', '-b', 'someone-elses');
  write(visited, 'theirs.txt', 'another session is working here');

  const removed = add('removed', '-b', 'removed');
  git(repo, 'worktree', 'remove', removed);

  const at = (cwd, type, summary, more = {}) => ({ session_id: SESSION, timestamp: '2026-12-31T00:00:00Z', type, cwd, summary, ...more });
  const events = [
    at(repo, 'tool_bash', `Ran: git worktree add -b landed ${landed} main`),
    at(landed, 'tool_bash', 'Ran: npm install'),
    at(plan, 'git_commit', '[docs] Commit abc: docs(roadmap): add b', { roadmap_items: ['widget/b'] }),
    at(dirty, 'tool_file_edit', 'Modified: src.txt'),
    at(detached, 'git_commit', '[wip] Commit def: wip on a detached head'),
    at(locked, 'tool_file_edit', 'Modified: src.txt'),
    // The session sat in the workspace root and edited by absolute path.
    at(loose, 'tool_file_edit', `Created: ${path.join(captures, 'captures', 'frame.png')}`),
    at(visited, 'tool_bash', 'Ran: git log -3'),
    at(path.join(removed, 'deep', 'dir'), 'git_commit', '[feat] Commit 123: gone'),
    // A relative path against a cwd that is no checkout must not invent a row.
    at(loose, 'tool_file_edit', 'Modified: scripts/look/thing.mjs'),
  ];
  return { root, repo, trees, git, events, paths: { landed, plan, dirty, detached, locked, captures, visited, removed } };
}

const actions = (row) => row.steps.map((step) => step.action);

test('every linked worktree the session touched is one row, counted against git', (t) => {
  const fx = fixture(t);
  const report = buildReport({ events: fx.events, session: SESSION, cwds: [], selfCwd: fx.root });

  const listed = fx.git(fx.repo, 'worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).length;
  const present = report.rows.filter((row) => row.state === 'present');
  assert.equal(present.length, listed - 1, 'one row per linked worktree on disk; the main checkout is not a row');
  assert.equal(report.totals.main_checkouts, 1, 'the main checkout is counted, not listed');
  assert.equal(report.totals.gone, 1);
  assert.equal(report.rows.length, present.length + 1, 'no row invented from a relative edit path');
  assert.deepEqual(report.rows.filter((row) => row.state === 'gone').map((row) => row.path), [fx.paths.removed],
    'a cwd below a removed worktree resolves to the worktree, not the subdirectory');
});

test('each owned row carries the disposition its state calls for', (t) => {
  const fx = fixture(t);
  const report = buildReport({ events: fx.events, session: SESSION, cwds: [], selfCwd: fx.root });
  const row = (name) => report.rows.find((r) => r.path === fx.paths[name]);

  assert.deepEqual(actions(row('landed')), ['REMOVE'], 'node_modules is rebuildable and does not block removal');
  assert.equal(row('landed').role, 'created');

  const plan = row('plan');
  assert.deepEqual(actions(plan), ['LAND PLAN', 'RECORD', 'REMOVE']);
  assert.equal(plan.plan_pending, 1, 'one of the two commits touches the plan');
  assert.equal(plan.unique, 2);
  assert.equal(plan.pushed, 'no');
  assert.deepEqual(plan.trailers, ['widget/b']);
  assert.equal(plan.removable, true, 'an unpushed, unmerged branch does not block removal: the branch is kept');
  assert.match(plan.steps[1].reason, /feat\/plan @ [0-9a-f]{7,}.*this disk only.*widget\/b/);

  const dirty = row('dirty');
  assert.deepEqual(actions(dirty), ['KEEP']);
  assert.deepEqual([dirty.modified, dirty.untracked], [1, 1]);
  assert.equal(dirty.removable, false);

  const detached = row('detached');
  assert.deepEqual(actions(detached), ['KEEP', 'RECORD'], 'removing it would leave the commit on no branch');
  assert.match(detached.steps[0].reason, /detached head/);

  assert.deepEqual(actions(row('locked')), ['KEEP']);
  assert.match(row('locked').steps[0].reason, /live runtime/);

  const captures = row('captures');
  assert.equal(captures.role, 'edited', 'an absolute-path edit from another cwd is attributed to its worktree');
  assert.deepEqual(actions(captures), ['KEEP']);
  assert.match(captures.steps[0].reason, /captures\//);

  const visited = row('visited');
  assert.equal(visited.owned, false);
  assert.deepEqual(visited.steps, [], 'a worktree the session only read in gets no disposition');

  assert.deepEqual(
    [report.totals.owned, report.totals.remove, report.totals.land_plan, report.totals.record, report.totals.keep, report.totals.unread],
    [6, 1, 1, 2, 4, 0],
  );
});

test('a plan edit already on the default branch is not asked for again', (t) => {
  const fx = fixture(t);
  // Land only the plan commit on main, the way the rule asks, and publish it.
  const planCommit = fx.git(fx.paths.plan, 'rev-parse', 'HEAD~1').trim();
  fx.git(fx.repo, 'cherry-pick', planCommit);
  fx.git(fx.repo, 'push', 'origin', 'main');
  const report = buildReport({ events: fx.events, session: SESSION, cwds: [], selfCwd: fx.root });
  const plan = report.rows.find((r) => r.path === fx.paths.plan);
  assert.equal(plan.plan_pending, 0);
  assert.equal(plan.unique, 1, 'the code commit is still not on the default branch');
  assert.deepEqual(actions(plan), ['RECORD', 'REMOVE']);
});

test('a running process or the session itself is reported, and unread state is never guessed', (t) => {
  const fx = fixture(t);
  const report = buildReport({ events: fx.events, session: SESSION, cwds: [path.join(fx.paths.landed, 'node_modules')], selfCwd: fx.paths.plan });
  const landed = report.rows.find((r) => r.path === fx.paths.landed);
  assert.deepEqual(actions(landed), ['KEEP']);
  assert.match(landed.steps[0].reason, /1 process running inside/);
  assert.equal(report.rows.find((r) => r.path === fx.paths.plan).current, true);
  assert.match(renderReport(report), /session is running here/);

  const verdict = disposition({ unread: ['status'], modified: null, untracked: null, ignored: [], unique: 0, plan_pending: 0 });
  assert.deepEqual(verdict.steps.map((s) => s.action), ['UNREAD']);
  assert.equal(verdict.removable, false);
});

test('evidence separates created, committed, edited and visited', (t) => {
  const fx = fixture(t);
  const byPath = new Map(sessionWorktreeEvidence(fx.events).map((row) => [row.root, row]));
  assert.equal(byPath.get(fx.paths.landed).created, true);
  assert.equal(byPath.get(fx.paths.plan).commits, 1);
  assert.deepEqual([...byPath.get(fx.paths.plan).roadmap_items], ['widget/b']);
  assert.equal(byPath.get(fx.paths.dirty).edits, 1);
  const visited = byPath.get(fx.paths.visited);
  assert.deepEqual([visited.events, visited.commits, visited.edits, visited.created], [1, 0, 0, false]);
});

test('the command reads one session from the changelog and is strict only when asked', (t) => {
  const fx = fixture(t);
  const changelog = path.join(fx.root, 'changelog.jsonl');
  const other = { session_id: 'someone-else', type: 'git_commit', cwd: fx.paths.visited, summary: 'not ours' };
  fs.writeFileSync(changelog, [...fx.events, other].map((e) => JSON.stringify(e)).join('\n') + '\n');
  const env = { ...process.env, CARTOGRAPHER_CHANGELOG: changelog };
  for (const name of SESSION_VARS) delete env[name];
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { env, cwd: fx.root, encoding: 'utf8' });

  const json = run('--session', SESSION, '--json');
  assert.equal(json.status, 0, json.stderr);
  const report = JSON.parse(json.stdout);
  assert.equal(report.totals.owned, 6);
  assert.equal(report.rows.find((r) => r.path === fx.paths.visited).owned, false, "another session's commit there does not make it ours");

  const text = run('--session', SESSION);
  assert.equal(text.status, 0);
  assert.match(text.stdout, /LAND PLAN → RECORD → REMOVE/);
  assert.match(text.stdout, /NOT YOURS/);
  assert.match(text.stdout, /1 remove · 1 land plan · 2 record · 4 keep · 0 unread/);

  assert.equal(run('--session', SESSION, '--strict').status, 3);
  assert.equal(run().status, 2, 'no session id');
  assert.equal(run('--session', 'no-such-session').status, 1);
});
