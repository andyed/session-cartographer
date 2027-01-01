#!/usr/bin/env node
/**
 * Create a worktree with a declaration of what it is for.
 *
 * Use this in place of `git worktree add`. It refuses to run without one of:
 *   --item <id>                 the roadmap item the work belongs to
 *   --scratch --expires <when>  throwaway work, with the day it stops being
 *                               anyone's (2027-01-07, or 7d from today)
 *
 * Why a declaration and not a required roadmap item: about a third of the 158
 * worktrees found on 2026-12-31 were scratch, study or review checkouts with
 * no honest item, so an item gate would fill the plan with filler. What the
 * declaration buys is the expiry: a scratch worktree past its date can be
 * settled by any session, not only the one that made it.
 *
 * Usage:
 *   node scripts/worktree-new.js --repo <checkout> --branch <name> --item <id>
 *   node scripts/worktree-new.js --repo <checkout> --scratch --expires 7d
 *   node scripts/worktree-new.js --adopt <worktree> --item <id>      declare one that exists
 *   options: --from <ref>  --path <dir>  --plan <roadmap file>  --note <text>  --json
 *
 * The worktree goes under $CARTOGRAPHER_WORKTREES_DIR (default
 * ~/Documents/dev/worktrees) as <repo>-<branch>, unless --path says otherwise.
 */
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { isResolved } from './sentinels.js';
import { parseWorktrees } from './worktree-review.mjs';
import { declarationState, localDate, parseExpiry, writeDeclaration } from './worktree-declaration.js';

const VALUE_FLAGS = ['--repo', '--branch', '--from', '--path', '--item', '--expires', '--plan', '--note', '--adopt'];
const BARE_FLAGS = ['--scratch', '--json', '--help', '-h'];

class Refusal extends Error {}

function git(dir, argv) {
  return execFileSync('git', ['-C', dir, ...argv], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
const tryGit = (dir, argv) => { try { return git(dir, argv); } catch { return null; } };
const real = (file) => { try { return fs.realpathSync(file); } catch { return path.resolve(file); } };

export function parseArgs(argv) {
  const options = {};
  const args = [...argv];
  while (args.length) {
    const flag = args.shift();
    if (BARE_FLAGS.includes(flag)) { options[flag.replace(/^-+/, '')] = true; continue; }
    if (!VALUE_FLAGS.includes(flag)) throw new Refusal(`Unknown option: ${flag}`);
    if (!args.length || args[0].startsWith('--')) throw new Refusal(`${flag} needs a value.`);
    options[flag.slice(2)] = args.shift();
  }
  return options;
}

/** The main checkout a path belongs to, whether it is that checkout or one of its worktrees. */
function canonicalRepo(dir) {
  const listed = parseWorktrees(execFileSync('git', ['-C', dir, 'worktree', 'list', '--porcelain', '-z'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  if (!listed.length) throw new Refusal(`Not a Git checkout: ${dir}`);
  return real(listed[0].path);
}

/**
 * Whether a plan file defines an item. Reads for one header only; the plan is
 * never parsed whole (plans run past a megabyte, mostly history).
 */
export function planHasItem(planFile, itemId) {
  const text = fs.readFileSync(planFile, 'utf8');
  if (planFile.endsWith('.json')) {
    try { const items = JSON.parse(text).items; return Array.isArray(items) ? items.some((item) => item?.id === itemId) : Boolean(items?.[itemId]); } catch { return false; }
  }
  const escaped = itemId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^\\[item\\.(?:"${escaped}"|${escaped})\\]\\s*$`, 'm').test(text);
}

/**
 * Turn the flags into a declaration, or refuse. An item must exist in a plan:
 * the repository's own roadmap.toml or roadmap.json, or the one --plan names
 * (work often belongs to another product's plan than the repo it is spiked in).
 */
export function buildDeclaration(options, { repo, now = new Date(), env = process.env } = {}) {
  if (options.item && options.scratch) throw new Refusal('Give --item or --scratch, not both.');
  const session = env.CARTOGRAPHER_SESSION_ID || env.CLAUDE_SESSION_ID || env.CLAUDE_CODE_SESSION_ID
    || env.CODEX_SESSION_ID || env.ANTIGRAVITY_CONVERSATION_ID || env.CURSOR_CONVERSATION_ID || '';
  const base = {
    session: isResolved(session) ? session : null,
    created_at: now.toISOString(),
    ...(options.note ? { note: String(options.note).replace(/\s+/g, ' ').trim() } : {}),
  };
  if (options.item) {
    const full = String(options.item).trim();
    // Accept "roadmap-id/item-id" as commit trailers write it; the plan keys on the item id.
    const itemId = full.split('/').pop();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(itemId)) throw new Refusal(`"${full}" is not a roadmap item id.`);
    const plan = options.plan
      ? path.resolve(options.plan)
      : ['roadmap.toml', 'roadmap.json'].map((name) => path.join(repo, name)).find((file) => fs.existsSync(file));
    if (!plan || !fs.existsSync(plan)) {
      throw new Refusal(`No roadmap to find "${itemId}" in. Pass --plan <roadmap file>, or declare the worktree --scratch --expires <when>.`);
    }
    if (!planHasItem(plan, itemId)) {
      throw new Refusal(`"${itemId}" is not an open item in ${plan}. Add the item first, pass --plan for another plan, or use --scratch --expires <when>.`);
    }
    return { kind: 'item', item: full, plan, ...base };
  }
  if (options.scratch) {
    if (!options.expires) throw new Refusal('--scratch needs --expires <YYYY-MM-DD or Nd>: the day the worktree stops being anyone\'s.');
    const expires = parseExpiry(options.expires, now);
    if (!expires) throw new Refusal(`--expires "${options.expires}" is not a date (YYYY-MM-DD) or a span (7d).`);
    if (expires < localDate(now)) throw new Refusal(`--expires ${expires} is already past.`);
    return { kind: 'scratch', expires, ...base };
  }
  throw new Refusal('A worktree needs a declaration: --item <roadmap item id>, or --scratch --expires <YYYY-MM-DD or Nd>.');
}

const slug = (text) => String(text).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');

function defaultFrom(repo) {
  return tryGit(repo, ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD']) || 'HEAD';
}

/** Create the worktree, then write its declaration. Returns what was made. */
export function createWorktree(options, { now = new Date(), env = process.env } = {}) {
  const repo = canonicalRepo(path.resolve(options.repo || process.cwd()));
  // Declaration first: nothing is created when it would be refused.
  const declaration = buildDeclaration(options, { repo, now, env });
  const stamp = localDate(now).replace(/-/g, '');
  const branch = options.branch || (declaration.kind === 'scratch' ? `scratch/${stamp}-${process.pid}` : null);
  if (!branch) throw new Refusal('--branch <name> is required with --item.');
  // Checked before anything is created: Git's own message for a bad name is a hint about ref syntax.
  if (tryGit(repo, ['check-ref-format', '--branch', branch]) === null) throw new Refusal(`"${branch}" is not a valid branch name.`);
  const home = env.CARTOGRAPHER_WORKTREES_DIR
    || path.join(env.CARTOGRAPHER_DEV_DIR || path.join(env.HOME || '', 'Documents/dev'), 'worktrees');
  const target = path.resolve(options.path || path.join(home, `${path.basename(repo)}-${slug(branch)}`));
  if (fs.existsSync(target)) throw new Refusal(`${target} already exists.`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const exists = tryGit(repo, ['rev-parse', '-q', '--verify', `refs/heads/${branch}`]);
  const from = options.from || defaultFrom(repo);
  try {
    git(repo, exists ? ['worktree', 'add', target, branch] : ['worktree', 'add', '-b', branch, target, from]);
  } catch (error) {
    const lines = String(error.stderr || error.message).trim().split('\n');
    throw new Refusal(`git worktree add failed: ${lines.find((line) => /^(fatal|error):/.test(line)) || lines[0]}`);
  }
  const file = writeDeclaration(target, declaration);
  return { action: 'created', path: real(target), repo, branch, from: exists ? branch : from, declaration, declaration_file: file };
}

/** Declare a worktree that already exists, for the ones made before this command or by raw git. */
export function adoptWorktree(options, { now = new Date(), env = process.env } = {}) {
  const target = real(path.resolve(options.adopt));
  const repo = canonicalRepo(target);
  if (tryGit(target, ['rev-parse', '--show-toplevel']) === null) throw new Refusal(`Not a Git checkout: ${target}`);
  if (real(git(target, ['rev-parse', '--show-toplevel'])) === repo) throw new Refusal(`${target} is the main checkout, not a worktree.`);
  const declaration = buildDeclaration(options, { repo, now, env });
  const file = writeDeclaration(target, declaration);
  return { action: 'adopted', path: target, repo, branch: tryGit(target, ['branch', '--show-current']) || null, declaration, declaration_file: file };
}

function describe(result) {
  const state = declarationState(result.path);
  return [
    `${result.action === 'created' ? 'Created' : 'Declared'} ${result.path}`,
    `  ${path.basename(result.repo)} · ${result.branch || 'detached'}${result.action === 'created' ? ` from ${result.from}` : ''} · ${state.label}`,
    '  /wrapup settles it: node scripts/session-worktrees.js',
  ].join('\n');
}

async function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
    if (options.help || options.h) {
      console.log('worktree-new.js --repo <checkout> --branch <name> (--item <id> | --scratch --expires <YYYY-MM-DD|Nd>) [--from <ref>] [--path <dir>] [--plan <file>] [--note <text>] [--json]\n'
        + 'worktree-new.js --adopt <worktree> (--item <id> | --scratch --expires <when>)');
      return 0;
    }
    const result = options.adopt ? adoptWorktree(options) : createWorktree(options);
    const text = options.json ? JSON.stringify(result, null, 2) : describe(result);
    await new Promise((resolve) => process.stdout.write(`${text}\n`, resolve));
    return 0;
  } catch (error) {
    console.error(error instanceof Refusal ? `Refused: ${error.message}` : String(error.stderr || error.message).trim());
    return error instanceof Refusal ? 2 : 1;
  }
}

if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  process.exitCode = await main(process.argv.slice(2));
}
