// The repository-wide worktree preview: every linked worktree, a verdict and a
// reason on each, nothing removed.
//
// Composition checks (docs/TESTING.md): the row count is compared with an
// independent `git worktree list`, "nothing removed" with the same list after
// the run, and the squash-merge case with `git cherry` still calling the
// commits unique, so the test fails if content detection silently stops.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { age, buildPreview, renderPreview } from '../../scripts/worktree-preview.js';
import { landedByContent } from '../../scripts/session-worktrees.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = path.join(ROOT, 'scripts', 'worktree-preview.js');
const HOUR = 60 * 60 * 1000;

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-preview-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'widget');
  const trees = path.join(root, 'worktrees');
  fs.mkdirSync(repo); fs.mkdirSync(trees);
  const git = (cwd, ...args) => execFileSync('git', [
    '-c', `core.hooksPath=${path.join(root, 'no-hooks')}`, '-c', 'commit.gpgsign=false',
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', '-C', cwd, ...args,
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const write = (dir, name, text) => fs.writeFileSync(path.join(dir, name), text);
  git(root, 'init', '--bare', '-b', 'main', 'origin.git');
  git(repo, 'init', '-b', 'main');
  git(repo, 'remote', 'add', 'origin', path.join(root, 'origin.git'));
  write(repo, 'a.txt', 'a\n'); write(repo, 'b.txt', 'b\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-m', 'base');
  git(repo, 'push', '-u', 'origin', 'main');
  git(repo, 'remote', 'set-head', 'origin', 'main');
  const add = (name, ...extra) => { const p = path.join(trees, name); git(repo, 'worktree', 'add', ...(extra.length ? extra : ['-b', name]), p, 'main'); return p; };

  const landed = add('landed');

  // Two commits on the branch, squashed into one different commit on main.
  const squashed = add('squashed');
  write(squashed, 'a.txt', 'a1\n'); git(squashed, 'commit', '-am', 'one');
  write(squashed, 'a.txt', 'a2\n'); git(squashed, 'commit', '-am', 'two');
  git(repo, 'merge', '--squash', 'squashed'); git(repo, 'commit', '-m', 'squash of squashed');

  const unmerged = add('unmerged');
  write(unmerged, 'b.txt', 'b changed\n'); git(unmerged, 'commit', '-am', 'not landed');

  const dirty = add('dirty'); write(dirty, 'a.txt', 'edited\n');
  const locked = add('locked'); git(repo, 'worktree', 'lock', '--reason', 'live runtime', locked);
  const app = path.join(repo, '.claude', 'worktrees', 'brave-name'); git(repo, 'worktree', 'add', '--detach', app, 'main');
  const vanished = add('vanished'); fs.rmSync(vanished, { recursive: true, force: true });

  git(repo, 'push', 'origin', 'main');
  const listed = () => git(repo, 'worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).length;
  // Everything above was "worked in" seconds ago; view it from two days later.
  const later = new Date(Date.now() + 48 * HOUR);
  return { root, repo, git, listed, later, paths: { landed, squashed, unmerged, dirty, locked, app, vanished } };
}

const actions = (row) => row.steps.map((step) => step.action);

test('age reads as hours, then days, and is absent when unknown', () => {
  const now = 1_000 * HOUR;
  assert.equal(age(now - 3 * HOUR, now), '3h');
  assert.equal(age(now - 47 * HOUR, now), '47h');
  assert.equal(age(now - 72 * HOUR, now), '3d');
  assert.equal(age(null, now), null);
  assert.equal(age(Number.NaN, now), null);
});

test('every linked worktree is one row with a reason, and nothing is removed', (t) => {
  const fx = fixture(t);
  const before = fx.listed();
  const report = buildPreview({ repo: fx.repo, now: fx.later, cwds: [], selfCwd: fx.root });
  assert.equal(report.rows.length, before - 1, 'one row per linked worktree, missing directory included');
  assert.equal(report.totals.worktrees, before - 1);
  for (const row of report.rows) {
    assert.ok(row.steps.length >= 1, `${row.path} has a verdict`);
    for (const step of row.steps) assert.ok(step.reason.length > 10, `${row.path} ${step.action} says why`);
  }
  assert.equal(fx.listed(), before, 'the preview left git worktree list as it found it');
  for (const name of ['landed', 'squashed', 'unmerged', 'dirty', 'locked', 'app']) assert.ok(fs.existsSync(fx.paths[name]), `${name} is still on disk`);
});

test('a squash merge reads as landed even though git cherry calls its commits unique', (t) => {
  const fx = fixture(t);
  const cherry = fx.git(fx.paths.squashed, 'cherry', 'origin/main', 'HEAD').split('\n').filter((l) => l.startsWith('+ ')).length;
  assert.equal(cherry, 2, 'the fixture really is the case patch comparison misses');
  assert.equal(landedByContent(fx.paths.squashed, 'origin/main'), true);
  assert.equal(landedByContent(fx.paths.unmerged, 'origin/main'), false);

  const report = buildPreview({ repo: fx.repo, now: fx.later, cwds: [], selfCwd: fx.root });
  const row = (name) => report.rows.find((r) => r.path === fx.paths[name]);
  assert.deepEqual(actions(row('squashed')), ['REMOVE']);
  assert.match(row('squashed').steps[0].reason, /content of its 2 commits is already on .*main/);
  assert.equal(row('squashed').landed_by_content, true);
  assert.deepEqual(actions(row('landed')), ['REMOVE']);
  assert.deepEqual(actions(row('unmerged')), ['RECORD', 'REMOVE']);
  assert.equal(report.totals.landed_by_content, 1);
});

test('dirty, locked, tool-managed and missing worktrees are kept or flagged, each with its reason', (t) => {
  const fx = fixture(t);
  const report = buildPreview({ repo: fx.repo, now: fx.later, cwds: [path.join(fx.paths.landed)], selfCwd: fx.root });
  const row = (name) => report.rows.find((r) => r.path === fx.paths[name]);
  assert.match(row('dirty').steps[0].reason, /1 modified file/);
  assert.match(row('locked').steps[0].reason, /live runtime/);
  assert.match(row('app').steps[0].reason, /tool-managed \(Claude worktree\): the tool that made it removes it/);
  assert.equal(row('app').removable, false);
  assert.deepEqual(actions(row('landed')), ['KEEP'], 'a process sitting in a clean merged worktree keeps it');
  assert.match(row('landed').steps[0].reason, /1 process running inside/);
  const vanished = report.rows.find((r) => r.state === 'missing');
  assert.deepEqual(actions(vanished), ['PRUNE']);
  assert.deepEqual(
    [report.totals.remove, report.totals.record, report.totals.keep, report.totals.prune],
    [1, 1, 4, 1],
  );
});

test('a worktree worked in recently is kept, whatever else is true of it', (t) => {
  const fx = fixture(t);
  const soon = new Date(Date.now() + 2 * HOUR);
  const report = buildPreview({ repo: fx.repo, now: soon, cwds: [], selfCwd: fx.root });
  const landed = report.rows.find((r) => r.path === fx.paths.landed);
  assert.deepEqual(actions(landed), ['KEEP']);
  assert.match(landed.steps[0].reason, /worked in 2h ago \(within 24 h\)/);
  assert.equal(report.totals.remove, 0, 'nothing is offered for removal inside the active window');

  const narrow = buildPreview({ repo: fx.repo, now: soon, activeHours: 1, cwds: [], selfCwd: fx.root });
  assert.deepEqual(actions(narrow.rows.find((r) => r.path === fx.paths.landed)), ['REMOVE'], 'the window is the caller\'s to set');
});

test('the command prints the table and refuses a bad window', (t) => {
  const fx = fixture(t);
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: fx.root, encoding: 'utf8' });
  const text = run('--repo', fx.repo, '--active-hours', '0');
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /WORKTREES — widget · 7 linked worktrees · read-only, nothing removed/);
  assert.match(text.stdout, /^REMOVE \(2\)$/m);
  assert.match(text.stdout, /^PRUNE \(1\)$/m);
  const json = JSON.parse(run('--repo', fx.repo, '--active-hours', '0', '--json').stdout);
  assert.equal(json.rows.length, 7);
  assert.equal(run('--repo', fx.repo, '--active-hours', 'soon').status, 2);
  assert.equal(run('--repo', path.join(fx.root, 'nowhere')).status, 1);
  assert.match(renderPreview(json), /2 remove now/);
});
