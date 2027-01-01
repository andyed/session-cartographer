#!/usr/bin/env node
/**
 * The worktrees one session created, committed in or edited, and what each one
 * needs before the session ends.
 *
 * Read-only: it never removes, merges or writes anything. /wrapup Step 0.75
 * runs it and acts on the table.
 *
 * Why it exists: a sweep on 2026-12-31 found 158 linked worktrees across 31
 * repositories. About 40% were finished work nobody removed; the rest held
 * commits that never reached the default branch, and 43 of 90 such branches
 * changed the roadmap, so the plan of record never saw those edits. A prose
 * rule in the wrapup skill had not prevented either.
 *
 * Usage:
 *   node scripts/session-worktrees.js
 *   node scripts/session-worktrees.js --session <session-id>
 *   node scripts/session-worktrees.js --json
 *   node scripts/session-worktrees.js --rebuildable <name> [--rebuildable <name> ...]
 *   node scripts/session-worktrees.js --strict     exit 3 when a row is unread or open
 */
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { isResolved } from './sentinels.js';
import { editSummaryPaths } from './edit-paths.js';
import { parseWorktrees } from './worktree-review.mjs';
import { declarationState, worktreeCensus } from './worktree-declaration.js';

// The archive is plan too: closed items and their receipts live there, and a
// branch that only edits it is still a plan edit the default branch has not seen.
const PLAN_FILES = ['roadmap.toml', 'roadmap.archive.toml', 'roadmap.json'];
// A passage shorter than this is too common to prove anything by being present.
const MIN_PASSAGE = 12;

// Ignored entries a build or an install recreates. Anything else that Git
// ignores (captures, screenshots, test receipts, data pulls) dies with the
// worktree, so it blocks removal until someone looks.
export const REBUILDABLE = [
  'node_modules', 'dist', 'build', 'out', 'coverage', 'DerivedData', '__pycache__',
  '.vite', '.cache', '.turbo', '.next', '.venv', '.pytest_cache', '.ruff_cache', '.DS_Store',
];

// GIT_OPTIONAL_LOCKS=0 for the same reason as the digest: other sessions are
// committing while this runs, and a status that takes index.lock fails theirs.
function git(dir, argv) {
  return execFileSync('git', ['-C', dir, ...argv], {
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
}
const gitLine = (dir, argv) => git(dir, argv).trim();
const tryGit = (dir, argv) => { try { return gitLine(dir, argv); } catch { return null; } };
const real = (file) => { try { return fs.realpathSync(file); } catch { return path.resolve(file); } };
const count = (value) => { const n = Number.parseInt(value, 10); return Number.isFinite(n) ? n : null; };
function inside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

// ------------------------------------------------------------------ evidence

/** The nearest existing ancestor of a path, and the first missing segment below it. */
function nearestExisting(target) {
  let current = path.resolve(target);
  let missing = null;
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) return { existing: null, missing };
    missing = current;
    current = parent;
  }
  return { existing: current, missing };
}

/**
 * Resolve a directory an event names to the worktree that holds it.
 * Returns { root, gone } or null when the path is in no Git checkout.
 * A directory that no longer exists counts as a removed worktree only when its
 * nearest surviving ancestor is itself outside any checkout: a deleted
 * subdirectory of a live worktree still belongs to that worktree.
 */
export function createWorktreeLocator() {
  const cache = new Map();
  return function locate(dir) {
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) return null;
    if (cache.has(dir)) return cache.get(dir);
    const { existing, missing } = nearestExisting(dir);
    let hit = null;
    const top = existing ? tryGit(existing, ['rev-parse', '--show-toplevel']) : null;
    if (top) hit = { root: real(top), gone: false };
    else if (missing) hit = { root: missing, gone: true };
    cache.set(dir, hit);
    return hit;
  };
}

/**
 * Fold a session's events into per-worktree evidence: how many events ran
 * there, how many were commits or edits, and whether the session created it.
 * A worktree with only reads is "visited": it is listed so nothing is hidden,
 * but it belongs to someone else and gets no disposition.
 */
export function sessionWorktreeEvidence(events, locate = createWorktreeLocator()) {
  const byRoot = new Map();
  // allowGone: a cwd is a directory the session really stood in, so a missing
  // one is a removed worktree. A path rebuilt from an edit summary is a guess
  // (relative to a cwd that may not be its base) and must not invent one.
  const touch = (dir, allowGone = true) => {
    const hit = locate(dir);
    if (!hit) return null;
    if (hit.gone && !allowGone && !byRoot.has(hit.root)) return null;
    if (!byRoot.has(hit.root)) {
      byRoot.set(hit.root, { root: hit.root, gone: hit.gone, events: 0, commits: 0, edits: 0, created: false, roadmap_items: new Set() });
    }
    return byRoot.get(hit.root);
  };
  for (const event of events) {
    const row = touch(event.cwd);
    if (row) row.events += 1;
    if (event.type === 'git_commit' && row) {
      row.commits += 1;
      for (const item of event.roadmap_items || []) if (typeof item === 'string') row.roadmap_items.add(item);
    }
    if (event.type === 'tool_file_edit') {
      // An edit is attributed to the worktree that holds the file, which is
      // not always the cwd: sessions often sit in the workspace root.
      const owners = new Set();
      for (const candidate of editSummaryPaths(event.summary)) {
        const absolute = path.isAbsolute(candidate) ? candidate : (event.cwd ? path.resolve(event.cwd, candidate) : null);
        const owner = absolute ? touch(path.dirname(absolute), false) : null;
        if (owner) owners.add(owner);
      }
      for (const owner of owners) owner.edits += 1;
    }
  }
  // `git worktree add` is matched against the summary last, once every root is
  // known, because the hook truncates summaries and the path may be cut short.
  for (const event of events) {
    const summary = String(event.summary || '');
    if (!/\bworktree\s+add\b/.test(summary)) continue;
    for (const row of byRoot.values()) {
      if (summary.includes(path.basename(row.root))) row.created = true;
    }
  }
  return [...byRoot.values()];
}

// --------------------------------------------------------------------- facts

function defaultRef(repo) {
  const head = tryGit(repo, ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD']);
  if (head) return head;
  for (const ref of ['origin/main', 'origin/master', 'main', 'master']) {
    if (tryGit(repo, ['rev-parse', '-q', '--verify', `${ref}^{commit}`])) return ref;
  }
  return null;
}

/**
 * The ref that stands for the plan of record. Normally the remote default
 * branch. When the local default branch is strictly ahead of it (commits
 * landed and not yet pushed), the local branch is used, so work already merged
 * on this machine is not reported as unlanded. A local branch that is behind
 * or has diverged is not trusted: a stale local main was 197 commits behind in
 * one repository, and everything looked unmerged against it.
 */
function planOfRecord(repo) {
  const remote = defaultRef(repo);
  if (!remote || !remote.startsWith('origin/')) return remote;
  const local = remote.slice('origin/'.length);
  if (!tryGit(repo, ['rev-parse', '-q', '--verify', `refs/heads/${local}^{commit}`])) return remote;
  const ahead = count(tryGit(repo, ['rev-list', '--count', `${remote}..${local}`]));
  const behind = count(tryGit(repo, ['rev-list', '--count', `${local}..${remote}`]));
  return ahead !== null && behind === 0 && ahead > 0 ? local : remote;
}

/** Paths with a process sitting in them, from one lsof call. Null when unreadable. */
export function processCwds(skipPids = [process.pid, process.ppid]) {
  try {
    const raw = execFileSync('lsof', ['-d', 'cwd', '-Fpn'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024 });
    const skip = new Set(skipPids.map(String));
    const dirs = [];
    let pid = '';
    for (const line of raw.split('\n')) {
      if (line.startsWith('p')) pid = line.slice(1);
      else if (line.startsWith('n/') && !skip.has(pid)) dirs.push(line.slice(1));
    }
    return dirs;
  } catch {
    // lsof exits 1 when some processes are unreadable and is absent on Windows.
    return null;
  }
}

function dirtyCounts(root) {
  const entries = git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=normal']).split('\0').filter(Boolean);
  let modified = 0;
  let untracked = 0;
  for (let i = 0; i < entries.length; i += 1) {
    const code = entries[i].slice(0, 2);
    if (code === '??') untracked += 1; else modified += 1;
    // A rename carries its source path as the next NUL field.
    if (code[0] === 'R' || code[0] === 'C') i += 1;
  }
  return { modified, untracked };
}

function irreplaceableIgnored(root, rebuildable) {
  const names = new Set(rebuildable);
  return git(root, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'])
    .split('\0').filter(Boolean)
    .filter((entry) => {
      const parts = entry.replace(/\/$/, '').split('/');
      // dist-playtest, dist-ab and the like are build output under another name.
      return !parts.some((part) => names.has(part) || /^dist-/.test(part));
    });
}

function planState(root, base) {
  const changed = git(root, ['diff', '--name-only', `${base}...HEAD`, '--', ...PLAN_FILES]).split('\n').filter(Boolean);
  if (!changed.length) return { files: [], pending: 0, only: false };
  // `git cherry` marks commits whose patch is not on the base. A plan edit
  // counts as landed only when every commit that carries it is.
  let pending = 0;
  let only = true; // every unlanded commit touches nothing but plan files
  for (const line of git(root, ['cherry', base, 'HEAD']).split('\n')) {
    if (!line.startsWith('+ ')) continue;
    const files = git(root, ['diff-tree', '--no-commit-id', '--name-only', '-r', line.slice(2).trim()]).split('\n').filter(Boolean);
    if (files.some((file) => PLAN_FILES.includes(file))) pending += 1;
    if (!files.every((file) => PLAN_FILES.includes(file))) only = false;
  }
  return { files: changed, pending, only };
}

// One read of the plan per repository and commit, not one per worktree: the
// plan runs past a megabyte and a repository can have fifty worktrees.
const planTextCache = new Map();
function planText(root, ref) {
  const sha = tryGit(root, ['rev-parse', '--verify', `${ref}^{commit}`]) || ref;
  const key = `${tryGit(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']) || root}:${sha}`;
  if (!planTextCache.has(key)) {
    const parts = PLAN_FILES.map((file) => { try { return git(root, ['show', `${sha}:${file}`]); } catch { return ''; } });
    planTextCache.set(key, parts.join('\n'));
  }
  return planTextCache.get(key);
}

/** What a changed line adds: the part between the prefix and suffix it shares with the line it replaced. */
function insertedPart(before, after) {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1;
  let end = 0;
  while (end < before.length - start && end < after.length - start
    && before[before.length - 1 - end] === after[after.length - 1 - end]) end += 1;
  return after.slice(start, after.length - end);
}

/**
 * The passages a branch adds to the plan, and how many of them the base
 * already holds word for word.
 *
 * This is for the case neither `git cherry` nor the merge check can see: the
 * branch added a paragraph to a long notes line, and the base has since
 * reworded that same line. The patch no longer matches and the merge
 * conflicts, yet the paragraph is there. It was found by hand on 2027-01-01,
 * on two mavericks branches.
 *
 * A changed line contributes only the part it inserted; when that part is too
 * short to mean anything, the whole new line must be present. Deletions prove
 * nothing either way and are not counted.
 */
export function addedPassages(root, base) {
  const baseText = planText(root, base);
  const diff = git(root, ['diff', '-U0', '--no-color', `${base}...HEAD`, '--', ...PLAN_FILES]);
  const passages = [];
  let minus = [];
  let plus = [];
  const flush = () => {
    plus.forEach((line, i) => {
      if (!line.trim()) return;
      const inserted = i < minus.length ? insertedPart(minus[i], line) : line;
      passages.push(inserted.trim().length >= MIN_PASSAGE ? inserted : line);
    });
    minus = []; plus = [];
  };
  for (const line of diff.split('\n')) {
    if (line.startsWith('@@') || line.startsWith('diff ')) { flush(); continue; }
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('-')) minus.push(line.slice(1));
    else if (line.startsWith('+')) plus.push(line.slice(1));
  }
  flush();
  const missing = passages.filter((passage) => !baseText.includes(passage));
  return { total: passages.length, missing: missing.length, sample: missing[0] ? missing[0].trim().slice(0, 80) : null };
}

/**
 * Whether the plan on the base already names this branch, and at this tip.
 * Sessions record unlanded work by writing "branch <name> at <sha>" into the
 * owning item; a row whose branch is named at its current tip has nothing left
 * to record. Returns { item, tip_current } or null when the branch is not named.
 */
export function recordedInPlan(root, base, branch, head) {
  if (!branch || !head) return null;
  const text = planText(root, base);
  if (!text.includes(branch)) return null;
  let item = null;
  let found = null;
  for (const line of text.split('\n')) {
    const header = line.match(/^\[\[?item\.(?:"([^"]+)"|([A-Za-z0-9_-]+))/);
    if (header) item = header[1] || header[2];
    let at = line.indexOf(branch);
    while (at >= 0) {
      // feat/x must not match inside feat/x-more or other/feat/x.
      const before = at > 0 ? line[at - 1] : ' ';
      const after = line[at + branch.length] ?? ' ';
      if (!/[A-Za-z0-9_\/-]/.test(before) && !/[A-Za-z0-9_\/-]/.test(after)) {
        const current = (line.match(/\b[0-9a-f]{7,40}\b/g) || []).some((sha) => head.startsWith(sha));
        if (current) return { item, tip_current: true };
        if (!found) found = { item, tip_current: false };
      }
      at = line.indexOf(branch, at + 1);
    }
  }
  return found;
}

/**
 * Whether everything the branch adds is already in the base, however it got
 * there. Merging HEAD into the base and getting the base's own tree back means
 * the branch contributes nothing new, which is what a squash or rebase merge
 * leaves behind: commits that `git cherry` still calls unique, content that
 * has landed. Borrowed from Worktrunk and Treehouse (competitive/
 * agent-coordination/WORKTREES.md). A conflict means it cannot be shown, so
 * the answer is no. `merge-tree --write-tree` touches no ref, index or file;
 * it may add unreferenced tree objects, which Git collects later.
 */
export function landedByContent(root, base) {
  let merged;
  try { merged = gitLine(root, ['merge-tree', '--write-tree', base, 'HEAD']).split('\n')[0]; } catch { return false; }
  const baseTree = tryGit(root, ['rev-parse', `${base}^{tree}`]);
  return Boolean(baseTree) && merged === baseTree;
}

/**
 * When the worktree was last worked in, as epoch milliseconds: the later of
 * its last commit and its last reflog entry (a commit, checkout, reset or
 * rebase made in this worktree).
 *
 * File times are deliberately not used. On 2026-12-31 every mavericks worktree
 * read as active because a Git maintenance run had rewritten each reflog file
 * that morning, and any tool's `git status` rewrites the index. The entry's
 * own timestamp survives both. Editing a file without committing does not
 * move this, so dirty state is judged separately.
 */
export function lastActivity(root) {
  const times = [];
  const commit = count(tryGit(root, ['log', '-1', '--format=%ct']));
  if (commit !== null) times.push(commit * 1000);
  // %gd with --date=unix prints HEAD@{<seconds>}.
  const entry = tryGit(root, ['reflog', 'show', '-1', '--date=unix', '--format=%gd', 'HEAD']);
  const seconds = count((entry || '').match(/@\{(\d+)\}/)?.[1]);
  if (seconds !== null) times.push(seconds * 1000);
  const finite = times.filter(Number.isFinite);
  return finite.length ? Math.max(...finite) : null;
}

/**
 * Live state of one linked worktree. Every field that a git call failed to
 * read is left null and named in `unread`, so a disposition is never drawn
 * from a value that was not measured.
 */
export function inspectWorktree(root, { rebuildable = REBUILDABLE, cwds = null, selfCwd = process.cwd(), now = new Date() } = {}) {
  const facts = { path: root, unread: [] };
  const read = (label, fn, fallback = null) => {
    try { return fn(); } catch { facts.unread.push(label); return fallback; }
  };
  const listed = read('worktree_list', () => parseWorktrees(git(root, ['worktree', 'list', '--porcelain', '-z'])), []);
  const canonical = listed.length ? real(listed[0].path) : null;
  const entry = listed.find((row) => real(row.path) === root) || {};
  facts.repo = canonical;
  facts.repo_name = canonical ? path.basename(canonical) : null;
  facts.main_checkout = canonical === root;
  facts.branch = entry.branch ? entry.branch.replace(/^refs\/heads\//, '') : null;
  facts.detached = Boolean(entry.detached) || !facts.branch;
  facts.locked = entry.locked === undefined ? false : (entry.locked === true ? 'locked' : String(entry.locked));
  facts.head = read('head', () => gitLine(root, ['rev-parse', '--short', 'HEAD']));
  facts.base = canonical ? planOfRecord(canonical) : null;
  if (!facts.base) facts.unread.push('default_branch');

  const dirty = read('status', () => dirtyCounts(root), { modified: null, untracked: null });
  facts.modified = dirty.modified;
  facts.untracked = dirty.untracked;
  facts.ignored = read('ignored', () => irreplaceableIgnored(root, rebuildable), null);

  if (facts.base) {
    facts.ahead = read('ahead', () => count(gitLine(root, ['rev-list', '--count', `${facts.base}..HEAD`])));
    facts.unique = read('unique', () => git(root, ['cherry', facts.base, 'HEAD']).split('\n').filter((l) => l.startsWith('+ ')).length);
    const plan = read('plan', () => planState(root, facts.base), { files: [], pending: null, only: false });
    facts.plan_files = plan.files;
    facts.plan_pending = plan.pending;
    // Only worth asking when commits look unique: it is the squash-merge case.
    facts.landed_by_content = facts.unique > 0 ? read('content', () => landedByContent(root, facts.base), false) : false;
    if (facts.landed_by_content) { facts.unique_before_content = facts.unique; facts.unique = 0; facts.plan_pending = 0; }
    // Plan edits the base reworded: present passage by passage, though no patch or merge shows it.
    facts.landed_by_passages = false;
    if (facts.plan_pending > 0) {
      facts.plan_passages = read('passages', () => addedPassages(root, facts.base), { total: 0, missing: 0, sample: null });
      if (facts.plan_passages.total > 0 && facts.plan_passages.missing === 0) {
        facts.plan_pending = 0;
        if (plan.only) { facts.landed_by_passages = true; facts.unique_before_content = facts.unique; facts.unique = 0; }
      }
    }
    // Read from the whole message, not Git's trailer parser: a Roadmap-Item
    // line followed by a blank line and a Co-Authored-By is not a trailer to
    // Git, and commits written that way are common here.
    facts.trailers = read('trailers', () => [...new Set(
      [...git(root, ['log', `${facts.base}..HEAD`, '--format=%B']).matchAll(/^Roadmap-Item:\s*(\S+)/gm)].map((m) => m[1].split('#')[0]),
    )], []);
  } else {
    Object.assign(facts, { ahead: null, unique: null, plan_files: [], plan_pending: null, trailers: [], landed_by_content: false, landed_by_passages: false });
  }

  // Pushed means the remote holds this exact tip. "stale" is a remote branch
  // that is behind: the newer commits exist only on this disk.
  const remoteTip = facts.branch ? tryGit(root, ['rev-parse', '-q', '--verify', `refs/remotes/origin/${facts.branch}`]) : null;
  const fullHead = tryGit(root, ['rev-parse', 'HEAD']);
  facts.pushed = !remoteTip ? 'no' : (remoteTip === fullHead ? 'yes' : 'stale');
  // Unlanded work that the plan already points at needs no second record.
  facts.recorded = facts.base && facts.unique > 0
    ? read('recorded', () => recordedInPlan(root, facts.base, facts.branch, fullHead), null)
    : null;

  // What the worktree was made for (worktree-new.js writes it). Kept apart from
  // the disposition: an undeclared worktree is still settled by the same rules.
  const declared = declarationState(root, { locked: Boolean(facts.locked), now });
  facts.declared = { status: declared.status, label: declared.label, expired: declared.expired, declaration: declared.declaration };

  facts.last_activity = lastActivity(root);
  facts.current = inside(real(selfCwd), root);
  facts.processes = cwds === null ? null : cwds.filter((dir) => inside(dir, root)).length;
  return facts;
}

// --------------------------------------------------------------- disposition

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : /(s|x|ch|sh)$/.test(word) ? 'es' : 's'}`;

/**
 * What a worktree needs before its session ends. Returns the ordered steps
 * (each one of REMOVE, LAND PLAN, RECORD, KEEP, UNREAD) and whether the
 * directory can be removed once the steps before REMOVE are done.
 *
 * Removal never depends on the branch being merged or pushed: `git worktree
 * remove` keeps the branch. It depends only on nothing in the directory being
 * lost: no uncommitted work, no lock, no process, no ignored file that cannot
 * be rebuilt, and a named branch holding the commits.
 */
export function disposition(facts) {
  const steps = [];
  const blockers = [];
  const needed = ['modified', 'untracked', 'ignored', 'unique', 'plan_pending'];
  const unread = [...facts.unread, ...needed.filter((key) => facts[key] === null && !facts.unread.includes(key))];
  if (unread.length) {
    return { steps: [{ action: 'UNREAD', reason: `could not read ${[...new Set(unread)].join(', ')}; inspect by hand` }], removable: false };
  }
  if (facts.locked) blockers.push(`locked: ${facts.locked}`);
  if (facts.modified || facts.untracked) {
    blockers.push(`${plural(facts.modified, 'modified file')}, ${facts.untracked} untracked: commit, move out or discard`);
  }
  if (facts.ignored.length) {
    const shown = facts.ignored.slice(0, 3).join(', ');
    blockers.push(`ignored and not rebuildable: ${shown}${facts.ignored.length > 3 ? ` and ${facts.ignored.length - 3} more` : ''}`);
  }
  if (facts.processes) blockers.push(`${plural(facts.processes, 'process')} running inside`);
  if (facts.detached && facts.unique > 0) {
    blockers.push(`detached head with ${plural(facts.unique, 'commit')} no branch holds: name a branch first`);
  }
  for (const reason of blockers) steps.push({ action: 'KEEP', reason });

  if (facts.plan_pending > 0) {
    steps.push({
      action: 'LAND PLAN',
      reason: `${plural(facts.plan_pending, 'commit')} change${facts.plan_pending === 1 ? 's' : ''} ${facts.plan_files.join(', ')} and ${facts.plan_pending === 1 ? 'is' : 'are'} not on ${facts.base}${facts.plan_passages?.sample ? ` (not found there: "${facts.plan_passages.sample}")` : ''}: land the plan edit there as its own docs(roadmap) commit`,
    });
  }
  const recordedHere = Boolean(facts.recorded?.tip_current);
  if (facts.unique > 0 && !recordedHere) {
    const where = facts.branch ? `${facts.branch} @ ${facts.head}` : `detached @ ${facts.head}`;
    const declaredItem = facts.declared?.declaration?.kind === 'item' ? facts.declared.declaration.item : null;
    const items = facts.trailers.length ? facts.trailers : (declaredItem ? [declaredItem] : []);
    const item = items.length
      ? `name it in ${items.join(', ')}`
      : 'no Roadmap-Item trailer and no declared item: name the owning item, or say dropped or waiting and why';
    const stale = facts.recorded ? `${facts.recorded.item || 'the plan'} names this branch at an older tip; update it to ${facts.head}. ` : '';
    steps.push({
      action: 'RECORD',
      reason: `${plural(facts.unique, 'commit')} not on ${facts.base} (${where}, ${facts.pushed === 'yes' ? 'pushed' : facts.pushed === 'stale' ? 'remote is behind' : 'this disk only'}): ${stale}${item}`,
    });
  }
  const removable = blockers.length === 0;
  if (removable) {
    const n = facts.unique_before_content;
    const why = facts.landed_by_content
      ? `clean, and the content of its ${n === 1 ? 'commit is' : `${n} commits is`} already on ${facts.base} (a squash or rebase merge)`
      : facts.landed_by_passages
        ? `clean, and every passage its ${plural(n, 'plan commit')} added is already on ${facts.base}, reworded there`
        : recordedHere
          ? `clean, and its ${plural(facts.unique, 'commit')} not on ${facts.base} ${facts.unique === 1 ? 'is' : 'are'} recorded in ${facts.recorded.item || 'the plan'} at this tip`
          : 'clean, nothing unique';
    // A detached head has no branch to keep; it is only removable here because nothing on it is unique.
    const after = facts.detached ? 'detached, so no branch remains' : 'the branch is kept';
    steps.push({ action: 'REMOVE', reason: steps.length ? `then git worktree remove; ${after}` : `${why}: git worktree remove; ${after}` });
  }
  return { steps, removable };
}

// -------------------------------------------------------------------- report

/**
 * One row per linked worktree the session touched. `owned` rows (created,
 * committed in or edited) carry a disposition; visited and already-removed
 * rows are listed without one.
 */
export function buildReport({ events, session = '', rebuildable = REBUILDABLE, cwds = processCwds(), selfCwd = process.cwd(), locate, now = new Date() } = {}) {
  const rows = [];
  const repos = new Set();
  let mainCheckouts = 0;
  for (const evidence of sessionWorktreeEvidence(events || [], locate)) {
    const base = { ...evidence, roadmap_items: [...evidence.roadmap_items] };
    base.role = evidence.created ? 'created' : evidence.commits ? 'committed' : evidence.edits ? 'edited' : 'visited';
    if (evidence.gone) { rows.push({ ...base, path: evidence.root, state: 'gone', owned: false, steps: [], removable: false }); continue; }
    const facts = inspectWorktree(evidence.root, { rebuildable, cwds, selfCwd, now });
    if (facts.repo) repos.add(facts.repo);
    // The main checkout is the digest's `leaving` line, not a worktree to remove.
    if (facts.main_checkout) { mainCheckouts += 1; continue; }
    // A scratch worktree past its date is anyone's to settle, so a session
    // that only read in it owns the row too.
    if (base.role === 'visited' && facts.declared.expired) base.role = 'expired scratch';
    const owned = base.role !== 'visited';
    const verdict = owned ? disposition(facts) : { steps: [], removable: false };
    rows.push({ ...base, ...facts, state: 'present', owned, ...verdict });
  }
  // Expired scratch worktrees in the repositories this session worked in, even
  // ones it never entered: the expiry exists so that a session which never ran
  // /wrapup does not leave its scratch behind for good.
  const seen = new Set(rows.map((row) => row.path));
  for (const repo of repos) {
    let census;
    try { census = worktreeCensus(repo, { now }); } catch { continue; }
    for (const entry of census.rows) {
      if (!entry.expired || seen.has(entry.path)) continue;
      const facts = inspectWorktree(entry.path, { rebuildable, cwds, selfCwd, now });
      rows.push({
        root: entry.path, gone: false, events: 0, commits: 0, edits: 0, created: false, roadmap_items: [],
        role: 'expired scratch', ...facts, state: 'present', owned: true, ...disposition(facts),
      });
    }
  }
  rows.sort((a, b) => Number(b.owned) - Number(a.owned) || a.path.localeCompare(b.path));
  const owned = rows.filter((row) => row.owned);
  const has = (row, action) => row.steps.some((step) => step.action === action);
  return {
    schema_version: 1,
    observed_at: new Date().toISOString(),
    session,
    totals: {
      rows: rows.length,
      owned: owned.length,
      visited: rows.filter((row) => row.state === 'present' && !row.owned).length,
      gone: rows.filter((row) => row.state === 'gone').length,
      main_checkouts: mainCheckouts,
      remove: owned.filter((row) => row.steps.length === 1 && has(row, 'REMOVE')).length,
      land_plan: owned.filter((row) => has(row, 'LAND PLAN')).length,
      record: owned.filter((row) => has(row, 'RECORD')).length,
      keep: owned.filter((row) => has(row, 'KEEP')).length,
      unread: owned.filter((row) => has(row, 'UNREAD')).length,
      undeclared: owned.filter((row) => row.declared?.status === 'undeclared').length,
      expired_scratch: owned.filter((row) => row.declared?.expired).length,
    },
    rows,
  };
}

const home = process.env.HOME || '';
const tilde = (file) => (home && file.startsWith(`${home}${path.sep}`) ? `~${file.slice(home.length)}` : file);

export function renderReport(report) {
  const t = report.totals;
  const lines = [];
  lines.push(`WORKTREES — session ${String(report.session).slice(0, 8) || '?'} · ${plural(t.owned, 'worktree')} to settle`
    + (t.visited ? ` · ${t.visited} visited` : '') + (t.gone ? ` · ${t.gone} already removed` : ''));
  if (!report.rows.length) lines.push('  The session ran in no linked worktree.');
  for (const row of report.rows) {
    lines.push('');
    if (row.state === 'gone') { lines.push(`  GONE   ${tilde(row.path)}  (${row.role}, already removed)`); continue; }
    // Two KEEP reasons are one thing to do; the reasons follow on their own lines.
    const head = row.steps.length ? [...new Set(row.steps.map((step) => step.action))].join(' → ') : 'NOT YOURS';
    lines.push(`  ${head}   ${tilde(row.path)}`);
    const bits = [
      `${row.repo_name || '?'} · ${row.branch || 'detached'} @ ${row.head || '?'}`,
      `${row.role}${row.current ? ', session is running here' : ''}`,
      row.declared?.label,
      row.modified === null ? 'status unread' : (row.modified || row.untracked ? `${row.modified} modified, ${row.untracked} untracked` : 'clean'),
      row.unique === null ? null : `${plural(row.unique, 'commit')} not on ${row.base}`,
      row.unique ? `pushed: ${row.pushed}` : null,
      row.recorded?.tip_current ? `recorded in ${row.recorded.item || 'the plan'}` : null,
    ].filter(Boolean);
    lines.push(`    ${bits.join(' · ')}`);
    if (!row.owned) lines.push(`    ${plural(row.events, 'event')}, no commit or edit from this session: leave it alone`);
    for (const step of row.steps) lines.push(`    ${step.action}: ${step.reason}`);
    if (row.owned && row.declared?.status === 'undeclared') {
      lines.push('    Undeclared: it was made with raw git worktree add. If it stays, run worktree-new.js --adopt <path> with --item <id> or --scratch --expires <when>.');
    }
    if (row.declared?.expired) lines.push('    Its scratch date has passed: any session may settle it.');
    if (row.current && row.removable) lines.push('    Remove it from another directory once the session has left.');
  }
  lines.push('');
  lines.push(`  ${t.remove} remove · ${t.land_plan} land plan · ${t.record} record · ${t.keep} keep · ${t.unread} unread`
    + (t.undeclared ? ` · ${t.undeclared} undeclared` : '') + (t.expired_scratch ? ` · ${t.expired_scratch} past scratch date` : ''));
  lines.push('  Read-only: nothing was removed. Re-run before acting; other sessions change these.');
  return lines.join('\n');
}

// ----------------------------------------------------------------------- CLI

/** Events of one session from the changelog. Same substring guard as the digest. */
export function readSessionEvents(filePath, sessionId) {
  if (!fs.existsSync(filePath)) return [];
  const out = [];
  for (const line of fs.readFileSync(filePath, 'utf8').split('\n')) {
    if (!line || !line.includes(sessionId)) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if ((event.session_id || event.session || '') === sessionId) out.push(event);
  }
  return out;
}

async function main(args) {
  const values = (flag) => args.flatMap((arg, i) => (arg === flag && args[i + 1] ? [args[i + 1]] : []));
  const dev = process.env.CARTOGRAPHER_DEV_DIR || path.join(process.env.HOME || '', 'Documents/dev');
  const changelog = process.env.CARTOGRAPHER_CHANGELOG || path.join(dev, 'changelog.jsonl');
  // Same chain as session-digest.js, so both steps of a wrapup read one session.
  const session = values('--session')[0]
    || process.env.CARTOGRAPHER_SESSION_ID
    || process.env.CLAUDE_SESSION_ID
    || process.env.CLAUDE_CODE_SESSION_ID
    || process.env.CODEX_SESSION_ID
    || process.env.ANTIGRAVITY_CONVERSATION_ID
    || process.env.CURSOR_CONVERSATION_ID
    || '';
  if (!isResolved(session)) {
    console.error('No session id. Pass --session <id> or set CARTOGRAPHER_SESSION_ID.');
    return 2;
  }
  const events = readSessionEvents(changelog, session);
  if (!events.length) {
    console.error(`No events logged for session ${session}. List worktrees by hand: git worktree list`);
    return 1;
  }
  const report = buildReport({ events, session, rebuildable: [...REBUILDABLE, ...values('--rebuildable')] });
  const text = args.includes('--json') ? JSON.stringify(report, null, 2) : renderReport(report);
  // Wait for stdout to take the text: exiting first truncates a piped table.
  await new Promise((resolve) => process.stdout.write(`${text}\n`, resolve));
  const open = report.totals.land_plan + report.totals.record + report.totals.keep + report.totals.unread;
  return args.includes('--strict') && open > 0 ? 3 : 0;
}

if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  process.exitCode = await main(process.argv.slice(2));
}
