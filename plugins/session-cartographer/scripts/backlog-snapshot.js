/**
 * backlog-snapshot.js — the backlog at a glance, for one project or all.
 *
 * Folds the Explorer's carto.plans/1 answers (docs/PLANS.md) into one small
 * record with two readers: renderText() writes what every agent reads, and
 * backlog-snapshot-panel.html draws the same record in clients that show MCP
 * Apps panels. It counts nothing itself for the portfolio, so the snapshot and
 * the /plans page cannot disagree.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PANEL_URI = 'ui://session-cartographer/backlog-snapshot';
export const PANEL_MIME = 'text/html;profile=mcp-app';
/** The record's key in a result's _meta, read by the panel. */
export const PANEL_DATA_KEY = 'session-cartographer/snapshot';

const MAX_BARS = 8;
const MAX_QUESTIONS = 4;
const MAX_ACTIVE = 5;

const clip = (value, max) => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
};
const day = (value) => (/^\d{4}-\d{2}-\d{2}/.exec(String(value ?? ''))?.[0] ?? '');
const fold = (value) => String(value ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/** One plan by repository, plan id or title words: { plan } or { error }. */
export function pickPlan(plans, wanted) {
  const words = fold(wanted).trim();
  const exact = plans.filter((p) => [p.repo, p.id, p.title].some((name) => fold(name) === words));
  const found = exact.length ? exact : plans.filter((p) => [p.repo, p.id, p.title].some((name) => fold(name).includes(words)));
  if (found.length === 1) return { plan: found[0] };
  const names = (list) => list.map((p) => p.repo).sort().join(', ');
  return { error: found.length
    ? `"${wanted}" matches ${names(found)}. Name one of them.`
    : `no roadmap matches "${wanted}". Projects with one: ${names(plans)}.` };
}

const bars = (rows) => {
  const sorted = rows.filter((row) => row.open > 0).sort((a, b) => b.open - a.open || a.name.localeCompare(b.name));
  // One leftover row would take the line the fold takes.
  const shown = sorted.length <= MAX_BARS + 1 ? sorted : sorted.slice(0, MAX_BARS);
  const rest = sorted.slice(shown.length);
  return { rows: shown, rest: { count: rest.length, open: rest.reduce((n, row) => n + row.open, 0) } };
};

const question = (row) => ({
  repo: row.repo,
  ref: `${row.planId}/${row.id}`,
  id: row.id,
  title: clip(row.title, 140),
  question: clip(row.waitingOn?.question, 320),
  since: day(row.waitingOn?.since),
});

/** Oldest first; a question with no date is last, since its age is unknown. */
const byAge = (a, b) => (a.since || '9999').localeCompare(b.since || '9999') || a.ref.localeCompare(b.ref);

function totals(counts, ready) {
  return {
    open: counts.open || 0,
    inProgress: counts.inProgress || 0,
    waiting: counts.waiting || 0,
    waitingOther: counts.waitingOther || 0,
    ready: ready || 0,
    unstated: counts.unstated || 0,
  };
}

export function portfolioSnapshot(body) {
  const plans = body.plans || [];
  const waiting = (body.triage?.waiting || []).map(question).sort(byAge);
  return {
    scope: 'all',
    title: 'Backlog',
    plans: plans.length,
    broken: (body.broken || []).map((p) => p.repo),
    at: body.generatedAt,
    totals: totals({ ...body.health, open: plans.reduce((n, p) => n + p.counts.open, 0) }, body.health?.ahead),
    by: 'project',
    bars: bars(plans.map((p) => ({ name: clip(p.title, 60), repo: p.repo, open: p.counts.open, inProgress: p.counts.inProgress }))),
    waiting: { rows: waiting.slice(0, MAX_QUESTIONS), more: Math.max(0, waiting.length - MAX_QUESTIONS) },
    active: { rows: [], more: 0 },
  };
}

export function planSnapshot(body) {
  const { plan, summary } = body;
  const open = (plan.items || []).filter((item) => !item.closed);
  const waiting = open.filter((item) => item.waiting_on && item.waiting_on.onOwner !== false)
    .map((item) => question({ repo: plan.repo, planId: plan.id, id: item.id, title: item.title, waitingOn: item.waiting_on })).sort(byAge);
  const areaTitle = new Map((plan.areas || []).map((area) => [area.id, area.title]));
  const areas = new Map();
  for (const item of open) {
    const name = areaTitle.get(item.area) || item.area || 'No area';
    const row = areas.get(name) || { name: clip(name, 60), open: 0, inProgress: 0 };
    row.open += 1;
    if (item.stateLabel === 'In progress') row.inProgress += 1;
    areas.set(name, row);
  }
  const active = open.filter((item) => item.stateLabel === 'In progress')
    .sort((a, b) => (b.lastActivityAt || '').localeCompare(a.lastActivityAt || '') || a.id.localeCompare(b.id));
  return {
    scope: 'project',
    title: clip(plan.title, 80),
    repo: plan.repo,
    plans: 1,
    broken: [],
    at: body.generatedAt,
    totals: totals(summary.counts, summary.counts.aheadReady),
    by: 'area',
    // One area holding everything repeats the totals.
    bars: areas.size > 1 ? bars([...areas.values()]) : { rows: [], rest: { count: 0, open: 0 } },
    waiting: { rows: waiting.slice(0, MAX_QUESTIONS), more: Math.max(0, waiting.length - MAX_QUESTIONS) },
    active: {
      rows: active.slice(0, MAX_ACTIVE).map((item) => ({ repo: plan.repo, id: item.id, title: clip(item.title, 140), last: day(item.lastActivityAt) })),
      more: Math.max(0, active.length - MAX_ACTIVE),
    },
  };
}

const number = (n) => n.toLocaleString('en-US');

export function renderText(snapshot, url) {
  const { totals: t } = snapshot;
  const lines = [snapshot.scope === 'all' ? `Backlog · ${snapshot.plans} plans` : `Backlog · ${snapshot.title} (${snapshot.repo})`];
  lines.push([
    `${number(t.open)} open`, `${number(t.inProgress)} in progress`, `${t.waiting} waiting on the owner`,
    t.waitingOther && `${t.waitingOther} waiting on someone else`, `${t.ready} ready to close`,
    t.unstated && `${t.unstated} with receipts that state no result`,
  ].filter(Boolean).join(' · '));
  if (snapshot.broken.length) lines.push(`Not counted, plan file unreadable: ${snapshot.broken.join(', ')}`);
  if (snapshot.bars.rows.length) {
    const { rows, rest } = snapshot.bars;
    lines.push(`Open by ${snapshot.by} (in progress in brackets): ${rows.map((row) => `${row.name} ${row.open} (${row.inProgress})`).join(' · ')}`
      + (rest.count ? ` · ${rest.count} more with ${rest.open}` : ''));
  }
  if (snapshot.waiting.rows.length) {
    lines.push('Waiting on the owner, oldest first:');
    for (const row of snapshot.waiting.rows) lines.push(`- ${row.ref}${row.since ? ` (${row.since})` : ''}: ${clip(row.question || row.title, 200)}`);
    if (snapshot.waiting.more) lines.push(`- ${snapshot.waiting.more} more on the page`);
  }
  if (snapshot.active.rows.length) {
    lines.push('In progress, latest first:');
    for (const row of snapshot.active.rows) lines.push(`- ${row.id}${row.last ? ` (${row.last})` : ''}: ${clip(row.title, 120)}`);
    if (snapshot.active.more) lines.push(`- ${snapshot.active.more} more on the page`);
  }
  lines.push(`look: ${url}`);
  return lines.join('\n');
}

export function panelHtml() {
  return fs.readFileSync(path.join(path.dirname(fs.realpathSync(fileURLToPath(import.meta.url))), 'backlog-snapshot-panel.html'), 'utf8');
}
