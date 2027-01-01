// The worktree tables read the plan itself: the archive file is plan, plan
// text the default branch reworded still counts as landed, and a branch the
// plan names at its tip counts as recorded.
//
// Each case is built so the older checks give the wrong answer, and asserts
// that first (docs/TESTING.md: composition, not success): `git cherry` calls
// the commit unlanded and the merge conflicts, yet the passage is on main.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { addedPassages, landedByContent, recordedInPlan } from '../../scripts/session-worktrees.js';
import { buildPreview, renderPreview } from '../../scripts/worktree-preview.js';

const HOUR = 60 * 60 * 1000;
const NOTE = 'notes = "Measured on a phone. First frame at 0.6 s."';
const SENTENCE = ' Spiral trial 2026-12-28: the rider kept both stall adjustments.';

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-plan-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'widget');
  const trees = path.join(root, 'worktrees');
  fs.mkdirSync(repo); fs.mkdirSync(trees);
  const git = (cwd, ...args) => execFileSync('git', [
    '-c', `core.hooksPath=${path.join(root, 'no-hooks')}`, '-c', 'commit.gpgsign=false',
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', '-C', cwd, ...args,
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const write = (dir, name, text) => fs.writeFileSync(path.join(dir, name), text);
  const plan = (note, extra = '') => `[item.cold-load]\ntitle = "Cold load"\n${note}\n\n[item.camera]\ntitle = "Camera"\nnotes = "Open."\n${extra}`;
  git(root, 'init', '--bare', '-b', 'main', 'origin.git');
  git(repo, 'init', '-b', 'main');
  git(repo, 'remote', 'add', 'origin', path.join(root, 'origin.git'));
  write(repo, 'roadmap.toml', plan(NOTE));
  write(repo, 'roadmap.archive.toml', '[item.shipped]\ntitle = "Shipped"\n');
  write(repo, 'src.txt', 'base\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-m', 'base');
  const add = (name) => { const p = path.join(trees, name); git(repo, 'worktree', 'add', '-b', name, p, 'main'); return p; };
  const withSentence = NOTE.replace(/"$/, `${SENTENCE}"`);

  // Adds one sentence to the notes line. Main later holds the sentence and more on the same line.
  const reworded = add('reworded');
  write(reworded, 'roadmap.toml', plan(withSentence));
  git(reworded, 'commit', '-am', 'docs(roadmap): record the spiral trial');

  // Adds a sentence main never received.
  const missing = add('missing');
  write(missing, 'roadmap.toml', plan(NOTE.replace(/"$/, ' Waimea trial 2026-12-29: the tube stayed open on four of five rides."')));
  git(missing, 'commit', '-am', 'docs(roadmap): record the Waimea trial');

  // Edits only the archive.
  const archive = add('archive');
  write(archive, 'roadmap.archive.toml', '[item.shipped]\ntitle = "Shipped"\n\n[[item.shipped.receipt]]\nkind = "commit"\nref = "abc1234"\nnote = "Listener verified live on the eighth build."\n');
  git(archive, 'commit', '-am', 'docs(roadmap): receipt for shipped');

  // Unlanded code, which the plan on main will name.
  const named = add('feat/named');
  write(named, 'src.txt', 'named\n'); git(named, 'commit', '-am', 'feat: named');
  const namedTip = git(named, 'rev-parse', '--short=8', 'HEAD').trim();
  const stale = add('feat/stale');
  write(stale, 'src.txt', 'stale one\n'); git(stale, 'commit', '-am', 'feat: stale one');
  const staleOld = git(stale, 'rev-parse', '--short=8', 'HEAD').trim();
  write(stale, 'src.txt', 'stale two\n'); git(stale, 'commit', '-am', 'feat: stale two');
  const unnamed = add('feat/named-more');
  write(unnamed, 'src.txt', 'other\n'); git(unnamed, 'commit', '-am', 'feat: other');

  // Main moves on: the notes line is reworded around the sentence, and the camera item names two branches.
  const mainNote = `${withSentence.replace('First frame at 0.6 s.', 'First frame at 0.6 s on an M3.').replace(/"$/, ' Unlanded work: see the sweep."')}`;
  write(repo, 'roadmap.toml', plan(mainNote).replace('notes = "Open."',
    `notes = "Open. Unlanded: branch feat/named at ${namedTip}, 1 commit. Also branch feat/stale at ${staleOld}."`));
  git(repo, 'commit', '-am', 'docs(roadmap): main rewords and records');
  git(repo, 'push', '-u', 'origin', 'main');
  git(repo, 'remote', 'set-head', 'origin', 'main');
  const later = new Date(Date.now() + 48 * HOUR);
  return { root, repo, git, later, namedTip, staleOld, paths: { reworded, missing, archive, named, stale, unnamed } };
}

const actions = (row) => row.steps.map((step) => step.action);
const preview = (fx) => buildPreview({ repo: fx.repo, now: fx.later, cwds: [], selfCwd: fx.root });
const rowOf = (report, p) => report.rows.find((r) => r.path === p);

test('plan text the default branch reworded is found passage by passage', (t) => {
  const fx = fixture(t);
  // The older checks both say "not landed": that is the case being fixed.
  const cherry = fx.git(fx.paths.reworded, 'cherry', 'origin/main', 'HEAD').split('\n').filter((l) => l.startsWith('+ ')).length;
  assert.equal(cherry, 1, 'git cherry still calls the commit unlanded');
  assert.equal(landedByContent(fx.paths.reworded, 'origin/main'), false, 'and the merge conflicts');

  assert.deepEqual(addedPassages(fx.paths.reworded, 'origin/main'), { total: 1, missing: 0, sample: null });
  const gone = addedPassages(fx.paths.missing, 'origin/main');
  assert.deepEqual([gone.total, gone.missing], [1, 1]);
  assert.match(gone.sample, /Waimea trial 2026-12-29/);

  const report = preview(fx);
  const reworded = rowOf(report, fx.paths.reworded);
  assert.deepEqual(actions(reworded), ['REMOVE']);
  assert.equal(reworded.landed_by_passages, true);
  assert.match(reworded.steps[0].reason, /every passage its 1 plan commit added is already on .*main, reworded there/);

  const missing = rowOf(report, fx.paths.missing);
  assert.deepEqual(actions(missing), ['LAND PLAN', 'RECORD', 'REMOVE'], 'one missing passage keeps the plan edit open');
  assert.match(missing.steps[0].reason, /not found there: "Waimea trial 2026-12-29/);
  assert.equal(report.totals.landed_by_passages, 1);
});

test('a branch that only edits the archive is a plan edit to land', (t) => {
  const fx = fixture(t);
  const row = rowOf(preview(fx), fx.paths.archive);
  assert.deepEqual(row.plan_files, ['roadmap.archive.toml']);
  assert.equal(row.plan_pending, 1);
  assert.deepEqual(actions(row), ['LAND PLAN', 'RECORD', 'REMOVE']);
  assert.match(row.steps[0].reason, /roadmap\.archive\.toml/);
});

test('a branch the plan names at its tip is recorded; at an older tip it is not', (t) => {
  const fx = fixture(t);
  const head = (p) => fx.git(p, 'rev-parse', 'HEAD').trim();
  assert.deepEqual(recordedInPlan(fx.paths.named, 'origin/main', 'feat/named', head(fx.paths.named)), { item: 'camera', tip_current: true });
  assert.deepEqual(recordedInPlan(fx.paths.stale, 'origin/main', 'feat/stale', head(fx.paths.stale)), { item: 'camera', tip_current: false });
  assert.equal(recordedInPlan(fx.paths.unnamed, 'origin/main', 'feat/named-more', head(fx.paths.unnamed)), null,
    'feat/named in the plan is not a mention of feat/named-more');

  const report = preview(fx);
  const named = rowOf(report, fx.paths.named);
  assert.deepEqual(actions(named), ['REMOVE'], 'nothing left to record');
  assert.equal(named.unique, 1, 'its commit is still unlanded: recorded is not merged');
  assert.match(named.steps[0].reason, /its 1 commit not on .*main is recorded in camera at this tip/);

  const stale = rowOf(report, fx.paths.stale);
  assert.deepEqual(actions(stale), ['RECORD', 'REMOVE']);
  assert.match(stale.steps[0].reason, /camera names this branch at an older tip; update it to [0-9a-f]{7,}/);

  assert.deepEqual(actions(rowOf(report, fx.paths.unnamed)), ['RECORD', 'REMOVE']);
  assert.equal(report.totals.recorded, 1);
  assert.match(renderPreview(report), /recorded in camera/);
  assert.match(renderPreview(report), /1 plan text already on the base · 1 recorded in the plan/);
});
