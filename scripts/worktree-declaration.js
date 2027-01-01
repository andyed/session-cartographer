/**
 * What a worktree was made for: a roadmap item, or scratch with an expiry date.
 *
 * The declaration is one small JSON file in the worktree's own git directory
 * (<repo>/.git/worktrees/<name>/cartographer-worktree.json). Three reasons for
 * keeping it there and not in the event log or the working tree:
 *   - Git deletes that directory with the worktree, so a declaration can never
 *     outlive what it describes or describe a different checkout at that path.
 *   - It is outside the working tree, so it is never committed, never shows as
 *     an untracked file, and never makes a clean worktree look dirty.
 *   - It needs no hook, so a worktree made by an agent whose hooks are off
 *     (Codex after a reinstall, for one) is still declared.
 *
 * Shared by worktree-new.js (writes it), session-worktrees.js (the wrapup
 * table) and cartographer-standup.js (the undeclared count).
 */
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { parseWorktrees } from './worktree-review.mjs';

export const DECLARATION_FILE = 'cartographer-worktree.json';
const DAY_MS = 24 * 60 * 60 * 1000;

function git(dir, argv) {
  return execFileSync('git', ['-C', dir, ...argv], {
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
}
const real = (file) => { try { return fs.realpathSync(file); } catch { return path.resolve(file); } };

/** Local calendar date as YYYY-MM-DD. Expiry is a day on the user's calendar, not a UTC instant. */
export function localDate(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * An expiry given as a date (2027-01-07) or a span from today (7d).
 * Returns YYYY-MM-DD, or null when the text is neither or names no real day.
 */
export function parseExpiry(text, now = new Date()) {
  const value = String(text ?? '').trim();
  const span = value.match(/^(\d{1,3})d$/);
  if (span) {
    const days = Number.parseInt(span[1], 10);
    if (!Number.isFinite(days) || days < 1) return null;
    return localDate(new Date(now.getTime() + days * DAY_MS));
  }
  const date = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!date) return null;
  const [year, month, day] = date.slice(1).map((part) => Number.parseInt(part, 10));
  const parsed = new Date(year, month - 1, day);
  // Date rolls 02-31 over to March; a date that does not round-trip is not a day.
  const roundTrips = parsed.getFullYear() === year && parsed.getMonth() === month - 1 && parsed.getDate() === day;
  return roundTrips ? value : null;
}

/** Where the declaration for the worktree at `root` lives. Null outside a checkout. */
export function declarationPath(root) {
  try {
    return path.resolve(root, git(root, ['rev-parse', '--git-path', DECLARATION_FILE]).trim());
  } catch { return null; }
}

/** The stored declaration, null when there is none, `{ invalid: true }` when the file is not one. */
export function readDeclaration(root) {
  const file = declarationPath(root);
  if (!file) return null;
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return null; }
  try {
    const parsed = JSON.parse(raw);
    const kinds = ['item', 'scratch'];
    if (!parsed || typeof parsed !== 'object' || !kinds.includes(parsed.kind)) return { invalid: true };
    if (parsed.kind === 'item' && typeof parsed.item !== 'string') return { invalid: true };
    if (parsed.kind === 'scratch' && !parseExpiry(parsed.expires)) return { invalid: true };
    return parsed;
  } catch { return { invalid: true }; }
}

export function writeDeclaration(root, declaration) {
  const file = declarationPath(root);
  if (!file) throw new Error(`Not a Git checkout: ${root}`);
  // Write beside and rename, so a reader never sees half a file.
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify({ schema_version: 1, ...declaration }, null, 2)}\n`);
  fs.renameSync(temp, file);
  return file;
}

/**
 * Worktrees a tool makes and reaps on its own: the desktop app's and Claude
 * Code's under .claude/worktrees, Codex's under ~/.codex/worktrees, and
 * checkouts inside a .git directory (a release train's gate checkout). They
 * are not asked for a declaration, because no session chose to create them and
 * the tool that did owns their lifetime. A locked worktree is treated the same:
 * someone has said in Git itself that it must stay.
 */
export function toolManaged(root, { locked = false } = {}) {
  const parts = real(root).split(path.sep);
  const under = (a, b) => parts.some((part, i) => part === a && parts[i + 1] === b);
  if (under('.claude', 'worktrees')) return 'Claude worktree';
  if (under('.codex', 'worktrees')) return 'Codex worktree';
  if (parts.includes('.git')) return 'inside a .git directory';
  if (locked) return 'locked';
  return null;
}

/**
 * One line of state for a worktree: declared for an item, scratch (and whether
 * its date has passed), tool-managed, or undeclared. A scratch worktree is
 * expired from the day after its date, on the local calendar.
 */
export function declarationState(root, { locked = false, now = new Date() } = {}) {
  const declaration = readDeclaration(root);
  if (declaration && !declaration.invalid) {
    const state = { status: declaration.kind, declaration, expired: false };
    if (declaration.kind === 'scratch') state.expired = localDate(now) > declaration.expires;
    state.label = declaration.kind === 'item'
      ? `for ${declaration.item}`
      : `scratch until ${declaration.expires}${state.expired ? ' (expired)' : ''}`;
    return state;
  }
  const managed = toolManaged(root, { locked });
  if (managed) return { status: 'managed', declaration: null, expired: false, label: `tool-managed (${managed})` };
  return {
    status: 'undeclared', declaration: null, expired: false,
    label: declaration?.invalid ? 'undeclared (declaration file unreadable)' : 'undeclared',
  };
}

/** Every linked worktree of a repository with its declaration state. The main checkout is left out. */
export function worktreeCensus(repo, { now = new Date() } = {}) {
  const listed = parseWorktrees(git(repo, ['worktree', 'list', '--porcelain', '-z']));
  const rows = listed.slice(1).filter((row) => fs.existsSync(row.path)).map((row) => {
    const root = real(row.path);
    const locked = row.locked !== undefined;
    return {
      path: root,
      branch: row.branch ? row.branch.replace(/^refs\/heads\//, '') : null,
      locked,
      ...declarationState(root, { locked, now }),
    };
  });
  const tally = (status) => rows.filter((row) => row.status === status).length;
  return {
    repo: listed.length ? real(listed[0].path) : real(repo),
    rows,
    totals: {
      worktrees: rows.length,
      item: tally('item'),
      scratch: tally('scratch'),
      expired: rows.filter((row) => row.expired).length,
      managed: tally('managed'),
      undeclared: tally('undeclared'),
    },
  };
}
