#!/usr/bin/env node
// build-frecency.js — which files and pages later work keeps returning to.
//
// Spec: docs/ARCHIVAL_RECALL.md, "Frecency". A visit is one session that edited
// a file or fetched a URL. Activation is ACT-R base level over those visits,
// B = ln Σ t^-d with t in days and d = 0.5. Serving a result is never a visit.
//
// Nothing ranks by this yet. scripts/eval-frecency.js asks whether it predicts
// what recall's callers used; read its result before adding a ranking arm.
//
//   node scripts/build-frecency.js                 # summary of the corpus
//   node scripts/build-frecency.js --dormant 30    # most returned-to, untouched for 30+ days
//   node scripts/build-frecency.js --write         # .carto/frecency.json (derived, private)

import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CORPUS_ROOT, readAllEvents } from '../explorer/server/jsonl.js';
import { epochMsFromTimestamp } from '../explorer/server/event-time.js';
import { editSummaryPaths } from './edit-paths.js';
import { isOwnEvent, ownerNames } from './ownership.js';
import { isResolved } from './sentinels.js';
import { writeJsonAtomic } from './turbo-common.js';

export const DAY_MS = 86400000;
const DECAY = 0.5;
// A visit moments ago would otherwise dominate, or divide by zero.
const MIN_AGE_DAYS = 1 / 24;
// Touched by this share of its project's sessions, a file is the project's
// furniture (a plan, an entry point), not something work returned to.
const HUB_SHARE = 0.25;
const HUB_MIN_SESSIONS = 12;
const CHORES = /(^|\/)(package(-lock)?\.json|latest[^/]*\.yml|changelog[^/]*\.md|memory\.md|roadmap[^/]*\.toml|todo\.md|uv\.lock|yarn\.lock|pnpm-lock\.yaml)$/i;
// The bash path detector reads shell text loosely, so `Math.max` and `0.5` reach
// the log as edited files. A known extension separates them; whether the file
// still exists does not, because later work also returns to files since moved.
const FILE = /\.(m?[jt]sx?|cjs|css|html?|svg|glsl|wgsl|frag|vert|metal|swift|kt|java|py|rs|go|c|cc|cpp|h|sh|awk|sql|r|ipynb|md|mdx|txt|tex|bib|ya?ml|toml|jsonl?|csv|tsv|xml|plist|pbxproj|gradle|ps1|png|jpe?g|gif|webp|pdf|mp[34]|wav)$/i;
const SCRATCH = /^\/(private\/)?(tmp|var)\//;

const sessionOf = (event) => event.session_id || event.session || '';

/**
 * One key per file across worktrees: a branch checkout is deleted when it
 * lands, and its edits are visits to the same file.
 */
export function fileKey(raw, event, home = os.homedir()) {
  if (!raw) return '';
  let file = raw.startsWith('~/') ? path.join(home, raw.slice(2)) : raw;
  if (!path.isAbsolute(file)) {
    if (!event.cwd) return '';
    file = path.join(event.cwd, file);
  }
  // Keys and the patterns below use forward slashes on every platform.
  file = path.normalize(file).replaceAll('\\', '/');
  if (SCRATCH.test(file) || CHORES.test(file) || !FILE.test(file)) return '';
  const tree = file.match(/\/(?:\.claude\/)?worktrees\/[^/]+\/(.+)$/);
  if (tree && isResolved(event.project)) return `file:${event.project}/${tree[1]}`;
  const inCorpus = path.relative(CORPUS_ROOT, file).replaceAll('\\', '/');
  return `file:${inCorpus.startsWith('..') ? file : inCorpus}`;
}

export function urlKey(raw) {
  try {
    const url = new URL(raw);
    if (!/^https?:$/.test(url.protocol) || /^(localhost|127\.|\[::1\])/.test(url.hostname)) return '';
    const page = url.pathname.replace(/\/+$/, '');
    return page || url.search ? `url:${url.hostname.replace(/^www\./, '')}${page}${url.search}` : '';
  } catch { return ''; }
}

/** The files and pages an event names. A commit or a shell command names none. */
export function entitiesOf(event) {
  const keys = new Set();
  if (event.type === 'tool_file_edit') {
    for (const p of editSummaryPaths(event.summary)) keys.add(fileKey(p, event));
  } else if (event.url && event.type !== 'git_commit') keys.add(urlKey(event.url));
  keys.delete('');
  return [...keys];
}

/**
 * Files a record talks about without editing them: turns, commits and wrapups
 * name files in prose, usually by basename. Only a basename that belongs to one
 * visited file counts, so `index.html` names nothing.
 */
export function mentionIndex(visits) {
  const byName = new Map();
  for (const key of visits.keys()) {
    if (!key.startsWith('file:')) continue;
    const name = path.basename(key).toLowerCase();
    byName.set(name, byName.has(name) ? null : key);
  }
  return (text) => {
    const keys = new Set();
    for (const [token] of String(text || '').toLowerCase().matchAll(/[a-z0-9_@+.-]+\.[a-z0-9]{1,8}\b/g)) {
      const key = byName.get(token);
      if (key) keys.add(key);
    }
    return [...keys];
  };
}

/** entity -> visits sorted by time, one per session, dated at its last touch. */
export function collectVisits(events, { owners = ownerNames() } = {}) {
  const byEntity = new Map();
  const projectSessions = new Map();
  for (const event of events) {
    const session = sessionOf(event);
    if (!isResolved(session) || !isOwnEvent(event, owners)) continue;
    const at = epochMsFromTimestamp(event.timestamp);
    if (!Number.isFinite(at)) continue;
    const keys = entitiesOf(event);
    if (!keys.length) continue;
    const project = event.project || '';
    if (!projectSessions.has(project)) projectSessions.set(project, new Set());
    projectSessions.get(project).add(session);
    for (const key of keys) {
      if (!byEntity.has(key)) byEntity.set(key, { project, sessions: new Map() });
      const { sessions } = byEntity.get(key);
      sessions.set(session, Math.max(at, sessions.get(session) || 0));
    }
  }
  const visits = new Map();
  for (const [key, { project, sessions }] of byEntity) {
    if (sessions.size >= HUB_MIN_SESSIONS
        && sessions.size > HUB_SHARE * projectSessions.get(project).size) continue;
    visits.set(key, [...sessions].map(([session, at]) => ({ session, at })).sort((a, b) => a.at - b.at));
  }
  return visits;
}

/**
 * Base-level activation at `nowMs`, or null with no visit. `except` leaves out
 * the session a record came from: its own edits are not a return to it.
 */
export function activation(visits, nowMs, { except = '', decay = DECAY } = {}) {
  let sum = 0;
  let count = 0;
  let last = 0;
  for (const { session, at } of visits || []) {
    if (at >= nowMs) break;
    if (session === except) continue;
    sum += Math.max(MIN_AGE_DAYS, (nowMs - at) / DAY_MS) ** -decay;
    count += 1;
    last = at;
  }
  return count ? { value: Math.log(sum), count, last } : null;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const now = Date.now();
  const visits = collectVisits(readAllEvents());
  const rows = [...visits].map(([key, list]) => ({ key, ...activation(list, now) })).filter((r) => r.count);
  const at = process.argv.indexOf('--dormant');
  if (at >= 0) {
    const days = Number(process.argv[at + 1]) || 30;
    rows.filter((r) => r.count > 1 && now - r.last > days * DAY_MS)
      .sort((a, b) => b.value - a.value).slice(0, 40)
      .forEach((r) => console.log(`${r.value.toFixed(2)}\t${r.count} sessions\t${Math.round((now - r.last) / DAY_MS)} d ago\t${r.key}`));
  } else {
    console.log(JSON.stringify({ entities: rows.length, files: rows.filter((r) => r.key.startsWith('file:')).length,
      returned_to: rows.filter((r) => r.count > 1).length }, null, 2));
  }
  if (process.argv.includes('--write')) {
    const file = path.join(CORPUS_ROOT, '.carto', 'frecency.json');
    writeJsonAtomic(file, { built_at: new Date(now).toISOString(), decay: DECAY,
      entities: Object.fromEntries(rows.map((r) => [r.key, { b: Number(r.value.toFixed(3)), sessions: r.count, last: new Date(r.last).toISOString() }])) });
    console.log(file);
  }
}
