#!/usr/bin/env node
/**
 * Every linked worktree of one repository, and the reason each would stay or go.
 *
 * Read-only: it removes nothing, and it is not tied to a session. The wrapup
 * table (session-worktrees.js) settles the worktrees one session touched; this
 * answers "what is lying around in this repository, and what can be cleared".
 *
 * The shape is borrowed from Orca's cleanup preview (competitive/
 * agent-coordination/WORKTREES.md): a reason on every kept and every removable
 * row, and locked, running and recently active worktrees always kept.
 *
 * Usage:
 *   node scripts/worktree-preview.js --repo <checkout>
 *   node scripts/worktree-preview.js --repo <checkout> --active-hours 48 --sizes --json
 *   options: --rebuildable <name> (repeatable), as in session-worktrees.js
 */
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { parseWorktrees } from './worktree-review.mjs';
import { REBUILDABLE, disposition, inspectWorktree, processCwds } from './session-worktrees.js';

const HOUR_MS = 60 * 60 * 1000;
const real = (file) => { try { return fs.realpathSync(file); } catch { return path.resolve(file); } };
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** "3h", "12d": how long ago, for a table column. Null when the time is unknown. */
export function age(ms, now) {
  if (!Number.isFinite(ms)) return null;
  const hours = Math.max(0, (now - ms) / HOUR_MS);
  return hours < 48 ? `${Math.round(hours)}h` : `${Math.round(hours / 24)}d`;
}

/**
 * Add the blockers that matter when the reader is not the worktree's own
 * session: someone worked here recently, or a tool owns its lifetime. They go
 * first, because a kept row's first reason is the one to act on.
 */
export function previewVerdict(facts, { now, activeHours }) {
  const verdict = disposition(facts);
  const extra = [];
  const idleHours = Number.isFinite(facts.last_activity) ? (now - facts.last_activity) / HOUR_MS : null;
  if (idleHours !== null && idleHours < activeHours) {
    extra.push({ action: 'KEEP', reason: `worked in ${age(facts.last_activity, now)} ago (within ${activeHours} h): a session may still be using it` });
  }
  if (facts.declared?.status === 'managed' && !facts.locked) {
    extra.push({ action: 'KEEP', reason: `${facts.declared.label}: the tool that made it removes it` });
  }
  if (!extra.length) return verdict;
  return { steps: [...extra, ...verdict.steps.filter((step) => step.action !== 'REMOVE')], removable: false };
}

/** The action a row is filed under: the first thing that has to happen to it. */
const headline = (steps) => (steps.length ? steps[0].action : 'UNREAD');

function sizeMb(dir) {
  try {
    const kb = Number.parseInt(execFileSync('du', ['-sk', dir], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\t')[0], 10);
    return Number.isFinite(kb) ? Math.round(kb / 1024) : null;
  } catch { return null; }
}

export function buildPreview({ repo, now = new Date(), activeHours = 24, rebuildable = REBUILDABLE, cwds = processCwds(), selfCwd = process.cwd(), sizes = false } = {}) {
  const raw = execFileSync('git', ['-C', repo, 'worktree', 'list', '--porcelain', '-z'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const listed = parseWorktrees(raw);
  if (!listed.length) throw new Error(`Not a Git checkout: ${repo}`);
  const canonical = real(listed[0].path);
  const nowMs = now.getTime();
  const rows = listed.slice(1).map((entry) => {
    if (!fs.existsSync(entry.path)) {
      // Git still lists it; only `git worktree prune` clears the entry.
      return { path: entry.path, state: 'missing', branch: entry.branch?.replace(/^refs\/heads\//, '') || null, steps: [{ action: 'PRUNE', reason: 'the directory is gone: git worktree prune clears the entry' }], removable: false };
    }
    const facts = inspectWorktree(real(entry.path), { rebuildable, cwds, selfCwd, now });
    const verdict = previewVerdict(facts, { now: nowMs, activeHours });
    const row = { ...facts, state: 'present', idle: age(facts.last_activity, nowMs), ...verdict };
    if (sizes && verdict.removable) row.size_mb = sizeMb(row.path);
    return row;
  });
  const order = ['REMOVE', 'LAND PLAN', 'RECORD', 'KEEP', 'PRUNE', 'UNREAD'];
  rows.sort((a, b) => order.indexOf(headline(a.steps)) - order.indexOf(headline(b.steps)) || a.path.localeCompare(b.path));
  const tally = (action) => rows.filter((row) => headline(row.steps) === action).length;
  const removable = rows.filter((row) => row.removable);
  return {
    schema_version: 1,
    observed_at: now.toISOString(),
    repo: canonical,
    active_hours: activeHours,
    totals: {
      worktrees: rows.length,
      remove: tally('REMOVE'), land_plan: tally('LAND PLAN'), record: tally('RECORD'), keep: tally('KEEP'), prune: tally('PRUNE'), unread: tally('UNREAD'),
      // Removable once its plan edit is landed or its branch recorded: a wider set than REMOVE.
      removable_after_steps: removable.length,
      landed_by_content: rows.filter((row) => row.landed_by_content).length,
      landed_by_passages: rows.filter((row) => row.landed_by_passages).length,
      recorded: rows.filter((row) => row.recorded?.tip_current).length,
      undeclared: rows.filter((row) => row.declared?.status === 'undeclared').length,
      removable_mb: sizes ? removable.reduce((sum, row) => sum + (Number.isFinite(row.size_mb) ? row.size_mb : 0), 0) : null,
    },
    rows,
  };
}

const home = process.env.HOME || '';
const tilde = (file) => (home && file.startsWith(`${home}${path.sep}`) ? `~${file.slice(home.length)}` : file);

export function renderPreview(report) {
  const t = report.totals;
  const lines = [`WORKTREES — ${path.basename(report.repo)} · ${plural(t.worktrees, 'linked worktree')} · read-only, nothing removed`];
  let section = null;
  for (const row of report.rows) {
    const head = headline(row.steps);
    if (head !== section) { section = head; lines.push('', `${head} (${report.rows.filter((r) => headline(r.steps) === head).length})`); }
    const bits = [
      row.branch || (row.state === 'missing' ? 'missing' : 'detached'),
      row.idle ? `idle ${row.idle}` : null,
      row.declared?.label,
      row.recorded?.tip_current ? `recorded in ${row.recorded.item || 'the plan'}` : null,
      Number.isFinite(row.size_mb) ? `${row.size_mb} MB` : null,
    ].filter(Boolean);
    lines.push(`  ${tilde(row.path)}`);
    lines.push(`    ${bits.join(' · ')}`);
    for (const step of row.steps) lines.push(`    ${step.action}: ${step.reason}`);
  }
  lines.push('');
  lines.push(`  ${t.remove} remove now · ${t.land_plan} land plan first · ${t.record} record first · ${t.keep} keep · ${t.prune} prune · ${t.unread} unread`);
  lines.push(`  ${t.removable_after_steps} removable once their steps are done · ${t.landed_by_content} landed by content (squash or rebase) · ${t.landed_by_passages} plan text already on the base · ${t.recorded} recorded in the plan · ${t.undeclared} undeclared`
    + (t.removable_mb !== null ? ` · ${t.removable_mb} MB in removable worktrees` : ''));
  lines.push(`  Kept as active: worked in within ${report.active_hours} h. Re-run before acting; other sessions change these.`);
  return lines.join('\n');
}

async function main(args) {
  const values = (flag) => args.flatMap((arg, i) => (arg === flag && args[i + 1] ? [args[i + 1]] : []));
  const repo = values('--repo')[0] || process.cwd();
  const hours = Number.parseFloat(values('--active-hours')[0] ?? '24');
  if (!Number.isFinite(hours) || hours < 0) { console.error('--active-hours needs a number of hours, 0 or more.'); return 2; }
  let report;
  try {
    report = buildPreview({ repo: path.resolve(repo), activeHours: hours, rebuildable: [...REBUILDABLE, ...values('--rebuildable')], sizes: args.includes('--sizes') });
  } catch (error) {
    console.error(String(error.stderr || error.message).trim());
    return 1;
  }
  const text = args.includes('--json') ? JSON.stringify(report, null, 2) : renderPreview(report);
  // Wait for stdout to take the text: exiting first truncates a piped table.
  await new Promise((resolve) => process.stdout.write(`${text}\n`, resolve));
  return 0;
}

if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  process.exitCode = await main(process.argv.slice(2));
}
