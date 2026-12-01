import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseWorktrees, reviewWorktrees } from '../../scripts/worktree-review.mjs';

test('porcelain -z preserves spaces, newlines and lock reasons', () => {
  const records = parseWorktrees('worktree /a repo\nname\0HEAD abc\0branch refs/heads/main\0\0worktree /b\0HEAD def\0detached\0locked live runtime\0\0');
  assert.equal(records[0].path, '/a repo\nname');
  assert.equal(records[1].locked, 'live runtime');
  assert.equal(records[1].detached, true);
});

test('review separates landed, dirty, locked, unmerged, ignored and dependent worktrees', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-review-'));
  const repo = path.join(root, 'widget'), managedRoot = path.join(root, 'worktrees');
  fs.mkdirSync(repo); fs.mkdirSync(managedRoot);
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'core.hooksPath=' + path.join(root, 'no-hooks'), '-c', 'commit.gpgsign=false', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', '-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const link = (target, at) => fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    git(repo, 'init', '-b', 'main'); git(repo, 'remote', 'add', 'origin', path.join(root, 'origin.git'));
    fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules\nignored.txt\n');
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'base');
    git(repo, 'add', '.'); git(repo, 'commit', '-m', 'base');
    const add = (name, where = managedRoot) => { const p = path.join(where, name); git(repo, 'worktree', 'add', '-b', name, p, 'main'); return p; };
    const landed = add('landed');
    const dirty = add('dirty'); fs.writeFileSync(path.join(dirty, 'untracked.txt'), 'keep');
    const locked = add('runtime'); git(repo, 'worktree', 'lock', '--reason', 'live plugin runtime', locked);
    const unmerged = add('unmerged'); fs.writeFileSync(path.join(unmerged, 'new.txt'), 'new'); git(unmerged, 'add', '.'); git(unmerged, 'commit', '-m', 'unmerged');
    const ignored = add('ignored'); fs.writeFileSync(path.join(ignored, 'ignored.txt'), 'irreplaceable');
    const provider = add('dependency-provider'); fs.mkdirSync(path.join(provider, 'node_modules'));
    const consumer = add('dependency-consumer'); link(path.join(provider, 'node_modules'), path.join(consumer, 'node_modules'));
    fs.mkdirSync(path.join(repo, 'node_modules'));
    const good = add('direct-canonical'); link(path.join(repo, 'node_modules'), path.join(good, 'node_modules'));
    const chainProvider = add('chain-provider'); link(path.join(repo, 'node_modules'), path.join(chainProvider, 'node_modules'));
    const chainConsumer = add('chain-consumer'); link(path.join(chainProvider, 'node_modules'), path.join(chainConsumer, 'node_modules'));
    // Some Windows runner filesystems create junction entries but cannot stat
    // through them. Measure the filesystem independently of the reviewer.
    let linksReadable = true;
    try { fs.realpathSync(path.join(good, 'node_modules')); } catch (error) {
      if (process.platform !== 'win32' || error.code !== 'UNKNOWN') throw error;
      linksReadable = false;
      t.diagnostic('Windows junction traversal returned UNKNOWN; verifying fail-closed review for those entries.');
    }
    const outside = add('outside', root);
    const detached = path.join(managedRoot, 'detached'); git(repo, 'worktree', 'add', '--detach', detached, 'main');
    const broken = add('broken'); link(path.join(root, 'missing'), path.join(broken, 'node_modules'));
    const before = git(repo, 'show-ref');
    const result = reviewWorktrees({ repo, target: 'main', managedRoot });
    const row = name => result.worktrees.find(w => w.branch === name);
    assert.equal(result.worktrees.length, 14);
    assert.equal(row('landed').cleanup_candidate, true);
    assert.equal(row('direct-canonical').cleanup_candidate, linksReadable, JSON.stringify(row('direct-canonical'), null, 2));
    assert.equal(row('direct-canonical').dependencies[0].kind, linksReadable ? 'canonical_symlink' : 'unreadable_symlink');
    if (!linksReadable) assert.equal(row('direct-canonical').dependencies[0].error.code, 'UNKNOWN');
    assert.equal(row('chain-consumer').cleanup_candidate, false);
    assert.equal(row('chain-consumer').dependencies[0].kind, linksReadable ? 'noncanonical_symlink' : 'unreadable_symlink');
    assert.ok(row('chain-provider').blockers.includes('other_worktrees_depend_on_path'));
    assert.ok(row('main').blockers.includes('canonical_checkout'));
    assert.ok(row('dirty').blockers.includes('uncommitted_changes'));
    assert.ok(row('runtime').blockers.includes('locked'));
    assert.ok(row('unmerged').blockers.includes('tip_not_proven_landed'));
    assert.equal(row('unmerged').patch_equivalent, false);
    assert.ok(row('ignored').blockers.includes('ignored_files_need_review'));
    assert.ok(row('dependency-provider').blockers.includes('other_worktrees_depend_on_path'));
    assert.equal(row('dependency-consumer').dependencies[0].kind, linksReadable ? 'noncanonical_symlink' : 'unreadable_symlink');
    assert.ok(row('outside').blockers.includes('outside_managed_root'));
    assert.equal(row('broken').dependencies[0].kind, linksReadable ? 'broken_symlink' : 'unreadable_symlink');
    assert.equal(row('broken').cleanup_candidate, false);
    assert.ok(result.worktrees.find(w => w.detached).blockers.includes('detached_needs_receipt_review'));
    assert.equal(git(repo, 'show-ref'), before, 'review must not change refs');
    assert.equal(fs.readFileSync(path.join(dirty, 'untracked.txt'), 'utf8'), 'keep');
    assert.equal(fs.readFileSync(path.join(ignored, 'ignored.txt'), 'utf8'), 'irreplaceable');
    assert.throws(() => reviewWorktrees({ repo, managedRoot }), /explicit --target/);
    assert.throws(() => reviewWorktrees({ repo, target: 'missing', managedRoot }));
    assert.throws(() => reviewWorktrees({ repo, target: 'main', dependencies: ['../node_modules'] }), /relative path/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('cherry-pick evidence stays advisory and a missing origin blocks cleanup', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-cherry-'));
  const repo = path.join(root, 'widget'), managedRoot = path.join(root, 'worktrees'); fs.mkdirSync(repo); fs.mkdirSync(managedRoot);
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'core.hooksPath=' + path.join(root, 'no-hooks'), '-c', 'commit.gpgsign=false', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', '-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    git(repo, 'init', '-b', 'main'); fs.writeFileSync(path.join(repo, 'base'), 'base'); git(repo, 'add', '.'); git(repo, 'commit', '-m', 'base');
    const branch = path.join(managedRoot, 'topic'); git(repo, 'worktree', 'add', '-b', 'topic', branch);
    fs.writeFileSync(path.join(branch, 'feature'), 'feature'); git(branch, 'add', '.'); git(branch, 'commit', '-m', 'feature');
    fs.writeFileSync(path.join(repo, 'advance'), 'advance'); git(repo, 'add', '.'); git(repo, 'commit', '-m', 'advance'); git(repo, 'cherry-pick', 'topic');
    const result = reviewWorktrees({ repo, target: 'main', managedRoot });
    const row = result.worktrees.find(w => w.branch === 'topic');
    assert.equal(row.patch_equivalent, true);
    assert.equal(row.ancestor_of_target, false);
    assert.equal(row.cleanup_candidate, false);
    assert.ok(row.blockers.includes('canonical_missing_origin'));
    assert.ok(row.blockers.includes('tip_not_proven_landed'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
