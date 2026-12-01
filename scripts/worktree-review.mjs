#!/usr/bin/env node
/** Read-only lifecycle review. Candidate means inspectable, never permission to delete. */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

function git(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
}
function inside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}
function real(file) { try { return fs.realpathSync(file); } catch { return path.resolve(file); } }
export function parseWorktrees(raw) {
  const rows = []; let row = {};
  for (const field of raw.split('\0')) {
    if (!field) { if (row.path) rows.push(row); row = {}; continue; }
    const space = field.indexOf(' ');
    const key = space < 0 ? field : field.slice(0, space);
    const value = space < 0 ? true : field.slice(space + 1);
    row[key === 'worktree' ? 'path' : key === 'HEAD' ? 'head' : key] = value;
  }
  if (row.path) rows.push(row);
  return rows;
}

export function reviewWorktrees({ repo, target, managedRoot = path.join(os.homedir(), 'Documents/dev/worktrees'), dependencies = ['node_modules'] }) {
  if (!target) throw new Error('An explicit --target release branch or commit is required.');
  for (const dep of dependencies) {
    if (!dep || path.isAbsolute(dep) || dep.split(/[\\/]/).some(part => part === '..' || part === '.')) {
      throw new Error(`Dependency must be a repository-relative path without traversal: ${dep}`);
    }
  }
  const worktrees = parseWorktrees(git(repo, ['worktree', 'list', '--porcelain', '-z']));
  if (!worktrees.length || worktrees[0].bare) throw new Error('A non-bare canonical checkout is required.');
  const canonical = real(worktrees[0].path);
  const targetSha = git(canonical, ['rev-parse', '--verify', '--end-of-options', `${target}^{commit}`]).trim();
  let originPresent = true;
  try { git(canonical, ['remote', 'get-url', 'origin']); } catch { originPresent = false; }
  const managed = real(managedRoot);
  for (const row of worktrees) {
    row.path = real(row.path);
    row.main = row.path === canonical;
    row.branch = row.branch?.replace(/^refs\/heads\//, '') || null;
    row.blockers = [];
    row.errors = [];
    if (row.main) row.blockers.push('canonical_checkout');
    if (!originPresent) row.blockers.push('canonical_missing_origin');
    if (!inside(row.path, managed) || row.path === managed) row.blockers.push('outside_managed_root');
    if (row.locked) row.blockers.push('locked');
    if (row.prunable) row.blockers.push('prunable_needs_manual_review');
    if (row.detached || !row.branch) row.blockers.push('detached_needs_receipt_review');
    const capture = (label, fn) => {
      try { return fn(); } catch (error) {
        row.errors.push({ check: label, message: String(error.stderr || error.message).trim().slice(0, 600) });
        row.blockers.push(`${label}_unreadable`); return null;
      }
    };
    row.dirty = capture('status', () => git(row.path, ['status', '--porcelain=v1', '-z', '--untracked-files=normal']).length > 0);
    if (row.dirty) row.blockers.push('uncommitted_changes');
    row.ancestor_of_target = capture('ancestry', () => {
      try { git(canonical, ['merge-base', '--is-ancestor', row.head, targetSha]); return true; }
      catch (error) { if (error.status === 1) return false; throw error; }
    });
    if (row.ancestor_of_target !== true) row.blockers.push('tip_not_proven_landed');
    row.patch_equivalent = null;
    if (row.ancestor_of_target === false && row.branch) {
      row.patch_equivalent = capture('patch_equivalence', () => {
        const lines = git(canonical, ['cherry', targetSha, row.head]).trim().split('\n').filter(Boolean);
        return lines.length > 0 && lines.every(line => line.startsWith('- '));
      });
    }
    row.operations = capture('operation', () => ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_START'].filter(name => {
      const location = git(row.path, ['rev-parse', '--git-path', name]).trim();
      return fs.existsSync(path.resolve(row.path, location));
    }));
    if (row.operations?.length) row.blockers.push('git_operation_in_progress');
    row.dependencies = dependencies.map(dep => {
      const location = path.join(row.path, dep), expected = path.join(canonical, dep);
      let stat;
      try { stat = fs.lstatSync(location); } catch (error) {
        return { path: dep, kind: error.code === 'ENOENT' ? 'absent' : 'unreadable' };
      }
      if (!stat.isSymbolicLink()) return { path: dep, kind: stat.isDirectory() ? 'local_directory' : 'local_file' };
      // Resolve directory aliases (/var vs /private/var; Windows junction prefixes)
      // without following the final dependency entry through another worktree.
      const rawTarget = path.resolve(path.dirname(location), fs.readlinkSync(location));
      const immediate = path.join(real(path.dirname(rawTarget)), path.basename(rawTarget));
      let resolved; try { resolved = fs.realpathSync(location); } catch (error) { return { path: dep, kind: error.code === 'ENOENT' ? 'broken_symlink' : 'unreadable_symlink', target: immediate, error: { code: error.code, message: error.message } }; }
      let canonicalDirectory = false, directDirectory = false;
      try { canonicalDirectory = fs.lstatSync(expected).isDirectory(); directDirectory = fs.lstatSync(immediate).isDirectory(); } catch { /* missing canonical dependency */ }
      return { path: dep, kind: directDirectory && canonicalDirectory && resolved === real(expected) ? 'canonical_symlink' : 'noncanonical_symlink', target: immediate, resolved };
    });
    if (row.dependencies.some(d => ['unreadable', 'unreadable_symlink', 'broken_symlink', 'noncanonical_symlink'].includes(d.kind))) row.blockers.push('dependency_review');
    row.ignored_paths = capture('ignored_paths', () => git(row.path, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z']).split('\0').filter(Boolean));
    const knownLinks = new Set(row.dependencies.filter(d => d.kind === 'canonical_symlink').map(d => d.path));
    if (row.ignored_paths?.some(p => !knownLinks.has(p.replace(/\/$/, '')))) row.blockers.push('ignored_files_need_review');
  }
  for (const row of worktrees) {
    row.dependency_consumers = worktrees.flatMap(other => other === row ? [] : other.dependencies
      .filter(dep => (dep.target && inside(dep.target, row.path)) || (dep.resolved && inside(dep.resolved, row.path)))
      .map(dep => ({ worktree: other.path, dependency: dep.path })));
    if (row.dependency_consumers.length) row.blockers.push('other_worktrees_depend_on_path');
    row.blockers = [...new Set(row.blockers)];
    row.cleanup_candidate = row.blockers.length === 0;
  }
  return {
    schema_version: 1, observed_at: new Date().toISOString(), canonical, origin_present: originPresent,
    target: { ref: target, sha: targetSha }, managed_root: managed, dependencies,
    limits: ['Read-only snapshot; refresh before acting.', 'Candidate does not establish task completion, process inactivity, or permission to remove.', 'Dependency consumers cover only declared paths in this repository’s registered worktrees.', 'Patch equivalence is advisory; it does not establish complete merge-commit or delivery evidence.'],
    totals: { worktrees: worktrees.length, candidates: worktrees.filter(row => row.cleanup_candidate).length }, worktrees,
  };
}

export function renderReview(report) {
  return [
    `Worktree review: ${report.canonical}`,
    `Target ${report.target.ref} @ ${report.target.sha.slice(0, 12)} · ${report.totals.worktrees} worktrees · ${report.totals.candidates} review candidates`,
    ...report.worktrees.map(row => `${row.cleanup_candidate ? 'CANDIDATE' : 'REVIEW'} ${row.branch || '(detached)'} · ${row.path}\n  ${row.blockers.join(', ') || 'clean; tip is in target history'}${row.patch_equivalent ? '\n  patch-equivalent commits: inspect cherry-pick/merge receipts before cleanup' : ''}`),
    ...report.limits,
  ].join('\n');
}

if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  try {
    const args = process.argv.slice(2), options = { repo: process.cwd() }; let json = false;
    while (args.length) {
      const flag = args.shift();
      if (flag === '--help' || flag === '-h') {
        console.log('Read-only: worktree-review.mjs --repo <canonical> --target <release-ref> [--managed-root <dir>] [--dependency <relative-path> ...] [--json]');
        process.exit(0);
      }
      if (flag === '--json') { json = true; continue; }
      if (!['--repo', '--target', '--managed-root', '--dependency'].includes(flag) || !args.length || args[0].startsWith('--')) throw new Error(`Unknown option or missing value: ${flag}`);
      const value = args.shift();
      if (flag === '--dependency') (options.dependencies ||= []).push(value);
      else options[{ '--repo': 'repo', '--target': 'target', '--managed-root': 'managedRoot' }[flag]] = value;
    }
    const report = reviewWorktrees(options);
    console.log(json ? JSON.stringify(report, null, 2) : renderReview(report));
  } catch (error) { console.error(String(error.stderr || error.message).trim()); process.exitCode = 2; }
}
