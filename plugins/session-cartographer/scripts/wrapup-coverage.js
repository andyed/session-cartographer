#!/usr/bin/env node
/**
 * Derived coverage and pending queue for strategic /wrapup syntheses.
 *
 * Raw transcripts and lifecycle hooks remain the complete substrate. This
 * report answers a narrower question: which completed (or stale) sessions were
 * material enough to benefit from authored decisions/unresolved context, and
 * which of those still lack a session_wrapup event?
 */
import fs from 'node:fs';
import path from 'node:path';
import { isResolved, firstResolved } from './sentinels.js';

const DEV = process.env.CARTOGRAPHER_DEV_DIR || path.join(process.env.HOME, 'Documents/dev');
const CHANGELOG = process.env.CARTOGRAPHER_CHANGELOG || path.join(DEV, 'changelog.jsonl');
const MILESTONES = process.env.CARTOGRAPHER_MILESTONES || path.join(DEV, 'session-milestones.jsonl');

const args = process.argv.slice(2);
const valueAfter = (flag, fallback) => {
  const index = args.indexOf(flag);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const numberAfter = (flag, fallback) => {
  const value = Number(valueAfter(flag, String(fallback)));
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};

const AS_JSON = args.includes('--json');
const SESSION_FILTER = valueAfter('--session', '');
const LIMIT = Math.max(1, numberAfter('--limit', 12));
const MIN_EVENTS = numberAfter(
  '--min-events',
  Number(process.env.CARTOGRAPHER_WRAPUP_MIN_EVENTS) || 20,
);
const MIN_MINUTES = numberAfter(
  '--min-minutes',
  Number(process.env.CARTOGRAPHER_WRAPUP_MIN_MINUTES) || 20,
);
const STALE_HOURS = numberAfter(
  '--stale-hours',
  Number(process.env.CARTOGRAPHER_WRAPUP_STALE_HOURS) || 12,
);
const NOW = Date.parse(valueAfter('--now', process.env.CARTOGRAPHER_NOW || '')) || Date.now();
// Events this soon after a wrapup's window end belong to the wrapup itself: its
// receipt check, a memory file it writes in Step 3. They do not reopen it.
const GRACE_MINUTES = numberAfter(
  '--grace-minutes',
  Number(process.env.CARTOGRAPHER_WRAPUP_GRACE_MINUTES) || 15,
);

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').flatMap((line) => {
    if (!line) return [];
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}

// The changelog mirrors many lifecycle events from session-milestones.jsonl.
// Merge matching ids instead of counting them twice; the milestone copy often
// carries richer structured fields than its changelog summary.
const eventsById = new Map();
let anonymous = 0;
for (const event of [...readJsonl(CHANGELOG), ...readJsonl(MILESTONES)]) {
  const id = isResolved(event.event_id) ? event.event_id : `anonymous-${anonymous++}`;
  eventsById.set(id, { ...(eventsById.get(id) || {}), ...event });
}

const sessions = new Map();
for (const event of eventsById.values()) {
  const sessionId = firstResolved([event.session_id, event.session]);
  if (!isResolved(sessionId)) continue;
  if (SESSION_FILTER && sessionId !== SESSION_FILTER) continue;
  if (!sessions.has(sessionId)) sessions.set(sessionId, []);
  sessions.get(sessionId).push(event);
}

function typeOf(event) {
  return firstResolved([event.type, event.milestone], 'unknown');
}

const isWrapup = (event) => event.milestone === 'session_wrapup'
  || event.milestone === 'session_end_strategic'
  || event.type === 'session_end_strategic';

// The end of the window a wrapup covered. Since 0.x the skill records
// window.end in the record itself, so coverage reads what the wrapup says it
// covered, not when its row happened to be written. Older wrapups carry no
// window; their own timestamp stands in, and they are counted as legacy.
function windowEndOf(event) {
  const recorded = Date.parse(event.window?.end);
  if (Number.isFinite(recorded)) return { ms: recorded, legacy: false };
  const fallback = Date.parse(event.timestamp);
  return { ms: Number.isFinite(fallback) ? fallback : 0, legacy: true };
}

function materialReasons(events, types) {
  const timestamps = events.map((event) => Date.parse(event.timestamp)).filter(Number.isFinite);
  const durationMinutes = timestamps.length
    ? Math.round((Math.max(...timestamps) - Math.min(...timestamps)) / 60000) : 0;
  const projects = [...new Set(events.map((event) => event.project).filter(isResolved))];
  const edits = types.filter((type) => type === 'tool_file_edit').length;
  const commits = types.filter((type) => type === 'git_commit').length;
  const compactions = types.filter((type) => type.includes('compaction')).length;
  const reasons = [];
  if (commits) reasons.push('commit');
  if (edits) reasons.push('file_edit');
  if (compactions) reasons.push('compaction');
  if (projects.length > 1) reasons.push('multi_project');
  if (events.length >= MIN_EVENTS) reasons.push('event_volume');
  if (durationMinutes >= MIN_MINUTES) reasons.push('duration');
  return { reasons, edits, commits, compactions, projects, durationMinutes };
}

function summarize(sessionId, events) {
  events.sort((a, b) => String(a.timestamp || '').localeCompare(String(b.timestamp || '')));
  const timestamps = events.map((event) => Date.parse(event.timestamp)).filter(Number.isFinite);
  const startedMs = timestamps.length ? Math.min(...timestamps) : 0;
  const endedMs = timestamps.length ? Math.max(...timestamps) : 0;
  const durationMinutes = startedMs && endedMs ? Math.round((endedMs - startedMs) / 60000) : 0;
  const types = events.map(typeOf);
  const projects = [...new Set(events.map((event) => event.project).filter(isResolved))];
  const provider = firstResolved(events.map((event) => event.provider), 'unknown');
  const transcriptPath = firstResolved(events.map((event) => event.transcript_path), '');
  const wrapups = events.filter(isWrapup);
  const wrapped = wrapups.length > 0;
  const windows = wrapups.map(windowEndOf);
  const coveredUntilMs = windows.length ? Math.max(...windows.map((w) => w.ms)) : 0;
  const legacyWindow = windows.length > 0 && windows.every((w) => w.legacy);
  const explicitEnd = events.some((event) => /^session_end_/.test(typeOf(event))
    || /^milestone_session_end_/.test(typeOf(event)));
  const stale = Boolean(endedMs && endedMs <= NOW - STALE_HOURS * 3600000);

  const work = events.filter((event) => !isWrapup(event));
  const whole = materialReasons(work, work.map(typeOf));
  const { edits, commits, compactions } = whole;
  const reasons = [...whole.reasons];
  if (wrapped) reasons.push('authored_wrapup');

  // Work after the newest wrapup's window, past the grace period, is not
  // covered by it. A session wrapped at hour 2 that ran on for two days used to
  // read as wrapped forever; now that tail is queued like an unwrapped session.
  const graceMs = GRACE_MINUTES * 60000;
  const after = wrapped
    ? work.filter((event) => Date.parse(event.timestamp) > coveredUntilMs + graceMs)
    : [];
  // Only work reopens a wrapup: commits, edits, or a run of activity. Elapsed
  // time, a lone compaction or a second project touched in passing do not; on
  // the live corpus (2026-11-18) those alone reopened 87 of 153 sessions.
  const TAIL_SIGNALS = new Set(['commit', 'file_edit', 'event_volume']);
  const afterReasons = wrapped
    ? materialReasons(after, after.map(typeOf)).reasons.filter((reason) => TAIL_SIGNALS.has(reason))
    : [];
  const uncovered = afterReasons.length > 0;

  const material = reasons.length > 0;
  const finalized = explicitEnd || stale;
  const status = !material ? 'trivial'
    : wrapped && !uncovered ? 'wrapped'
      : finalized ? 'pending'
        : 'in_progress';

  return {
    session_id: sessionId,
    provider,
    status,
    material,
    finalized,
    explicit_end: explicitEnd,
    stale,
    wrapped,
    rewrap: wrapped && uncovered,
    covered_until: coveredUntilMs ? new Date(coveredUntilMs).toISOString() : null,
    legacy_window: legacyWindow,
    uncovered_events: after.length,
    uncovered_reasons: afterReasons,
    event_count: events.length,
    started_at: startedMs ? new Date(startedMs).toISOString() : null,
    ended_at: endedMs ? new Date(endedMs).toISOString() : null,
    duration_minutes: durationMinutes,
    projects,
    edits,
    commits,
    compactions,
    material_reasons: reasons,
    transcript_path: transcriptPath || null,
  };
}

const rows = [...sessions.entries()].map(([id, events]) => summarize(id, events))
  .sort((a, b) => String(b.ended_at || '').localeCompare(String(a.ended_at || '')));

if (SESSION_FILTER && rows.length === 0) {
  console.error(`No logged events found for session ${SESSION_FILTER}.`);
  process.exit(1);
}

const pending = rows.filter((row) => row.status === 'pending');
const wrapped = rows.filter((row) => row.status === 'wrapped');
const inProgress = rows.filter((row) => row.status === 'in_progress');
const trivial = rows.filter((row) => row.status === 'trivial');
const rewrap = rows.filter((row) => row.rewrap);
const legacyWindows = rows.filter((row) => row.legacy_window);
const materialTotal = pending.length + wrapped.length;
const coveragePct = materialTotal ? Math.round((wrapped.length / materialTotal) * 100) : 100;

const result = {
  generated_at: new Date(NOW).toISOString(),
  policy: {
    min_events: MIN_EVENTS,
    min_minutes: MIN_MINUTES,
    stale_hours: STALE_HOURS,
    grace_minutes: GRACE_MINUTES,
    material_signals: ['commit', 'file_edit', 'compaction', 'multi_project', 'event_volume', 'duration'],
  },
  coverage: {
    observed_sessions: rows.length,
    material_sessions: materialTotal,
    wrapped: wrapped.length,
    pending: pending.length,
    in_progress_material: inProgress.length,
    trivial: trivial.length,
    rewrap: rewrap.length,
    wrapups_without_window: legacyWindows.length,
    percent: coveragePct,
  },
  sessions: SESSION_FILTER ? rows : undefined,
  pending: pending.slice(0, LIMIT),
};

// On macOS Node writes to a pipe asynchronously, so exiting straight after the
// write cut the JSON wherever the pipe filled, with exit 0: `--limit 100000`
// on the live corpus arrived at 65,536 bytes. The write callback fires once
// stdout has taken the text, so exiting after it cannot truncate.
if (AS_JSON) {
  await new Promise((resolve) => process.stdout.write(`${JSON.stringify(result, null, 2)}\n`, resolve));
  process.exit(0);
}

const short = (value) => value ? value.slice(0, 8) : 'unknown';
const date = (value) => value ? value.slice(0, 10) : 'unknown';
const projectLabel = (row) => row.projects.length ? row.projects.slice(0, 2).join(',') : 'unknown';

console.log('━━ wrapup coverage ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
console.log('');
console.log(`  material  ${materialTotal} completed/stale · ${wrapped.length} wrapped · ${pending.length} pending (${coveragePct}%)`);
console.log(`  outside   ${inProgress.length} material still active · ${trivial.length} trivial`);
console.log(`  policy    edit/commit/compaction/multi-project or ≥${MIN_EVENTS} events/≥${MIN_MINUTES}m · stale ${STALE_HOURS}h`);

if (SESSION_FILTER) {
  const row = rows[0];
  console.log('');
  console.log(`  session   ${row.session_id} · ${row.status}`);
  console.log(`  evidence  ${row.event_count} events · ${row.duration_minutes}m · ${row.material_reasons.join(', ') || 'none'}`);
  if (row.wrapped) {
    console.log(`  covered   through ${row.covered_until || 'unknown'}${row.legacy_window ? ' (no recorded window; row timestamp)' : ''}`
      + (row.rewrap ? ` · ${row.uncovered_events} events after it: ${row.uncovered_reasons.join(', ')}` : ''));
  }
} else if (pending.length) {
  console.log('');
  console.log('  pending');
  for (const row of pending.slice(0, LIMIT)) {
    const why = row.rewrap ? `after wrapup: ${row.uncovered_reasons.slice(0, 2).join(',')}` : row.material_reasons.slice(0, 3).join(',');
    console.log(`  ${date(row.ended_at)}  ${short(row.session_id)}  ${projectLabel(row).padEnd(24).slice(0, 24)}  ${String(row.event_count).padStart(4)} events  ${why}`);
  }
  if (pending.length > LIMIT) console.log(`  … ${pending.length - LIMIT} more`);
}

console.log('');
console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
