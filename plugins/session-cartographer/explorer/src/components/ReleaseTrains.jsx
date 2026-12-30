import { useCallback, useEffect, useState } from 'react';
import { safeArtifactLink } from './memory-artifact.js';
import { fetchTrains } from '../api';
import { HUE, NEUTRAL } from '../lib/palette.js';
import {
  HEALTH_WORD, elapsedVerdict, formatAgo, formatDuration, fullGateFailure, fullGateHeadline, healthDetail, healthHeadline,
  heldGroupLabel, readTrainsRepo, short, trainStateLabel, trainsHref,
} from './release-trains-route.js';
import { plansHref } from './plans-route.js';
import { plainLinkClick } from './memory-route.js';

export { trainsHref };

const BASE = import.meta.env.BASE_URL || '/';
// The gate runs ~40–55 min; a 10 s poll moves the elapsed bar visibly and
// reads a handful of small files. Idle trains poll at a minute.
const POLL_ACTIVE_MS = 10_000;
const POLL_IDLE_MS = 60_000;
// Branches that finished, newest first: staged by a train or landed as docs.
const LANDED_SHOWN = 8;

// Every colour here is a palette hue or NEUTRAL, measured ≥ 9.8:1 on the page
// (#0a0a0f) and the card ground (#0d1019) in src/lib/palette.js; gray-100/200
// are ≥ 15:1. No text is drawn at reduced opacity.
const TONE = {
  passed: HUE.green, staged: HUE.green, pass: HUE.green,
  failed: HUE.red, fail: HUE.red,
  running: HUE.blue, gating: HUE.blue, merging: HUE.blue, staging: HUE.blue,
  landed: HUE.green, queued: NEUTRAL, waiting: NEUTRAL, superseded: NEUTRAL,
  error: HUE.orange, 'passed-retry': HUE.yellow, held: HUE.orange, stopped: HUE.orange,
  blocked: HUE.red, empty: HUE.orange,
  skipped: NEUTRAL, pending: NEUTRAL, absent: NEUTRAL,
};
// The verdict's colour. The same three hues the badges use, so red here and a
// red "failed" badge are one colour.
export const HEALTH_HUE = { red: HUE.red, amber: HUE.yellow, green: HUE.green };
const tone = (state) => TONE[state] || NEUTRAL;

function Badge({ state, children }) {
  const color = tone(state);
  return (
    <span className="inline-flex items-center rounded border px-1.5 text-xs font-medium leading-5" style={{ color, borderColor: color }}>
      {children ?? state}
    </span>
  );
}

function SessionLink({ id }) {
  if (!id) return null;
  return (
    <a className="inline-flex min-h-11 items-center text-link hover:underline font-mono text-xs" href={`${BASE}memory?session=${encodeURIComponent(id)}`} title="Open this session in Memory">
      session {id.slice(0, 8)}
    </a>
  );
}

function RoadmapChips({ repo, items, locales }) {
  if (!items?.length) return null;
  return (
    <span className="flex flex-wrap gap-1">
      {items.map((item) => {
        const loc = locales?.[item];
        const itemId = loc?.id || item.split('/').pop();
        const to = repo && itemId ? plansHref({ repo, item: itemId }, BASE) : `${BASE}?${new URLSearchParams({ ...(repo ? { project: repo } : {}), ...(itemId ? { q: itemId } : {}) })}`;
        const tip = loc
          ? `${loc.title ? `${loc.title} · ` : ''}${loc.locale}`
          : 'Roadmap-Item trailer on this branch';
        return (
          <a
            key={item}
            href={to}
            onClick={(e) => {
              if (!plainLinkClick(e) || !repo || !itemId) return;
              e.preventDefault();
              window.history.pushState({ tab: 'plans' }, '', to);
              window.dispatchEvent(new PopStateEvent('popstate', { state: { tab: 'plans' } }));
            }}
            className="inline-flex min-h-11 items-center rounded border border-gray-700 px-1.5 font-mono text-xs text-link hover:underline"
            title={tip}
          >
            {item}{loc ? `#L${loc.startLine}` : ''}
          </a>
        );
      })}
    </span>
  );
}

function Section({ title, count, children }) {
  return (
    <section className="space-y-2">
      <h2 className="text-sm font-semibold uppercase tracking-wide text-gray-200">
        {title}{Number.isFinite(count) ? <span className="ml-2 font-normal text-muted">{count}</span> : null}
      </h2>
      {children}
    </section>
  );
}

/** Elapsed against the staged trains' spread: p25–p75 band, median tick. */
function ElapsedBar({ elapsedMs, typical, failed }) {
  if (!Number.isFinite(elapsedMs)) return null;
  const scale = Math.max(typical?.maxMs || 0, elapsedMs) * 1.08 || 1;
  const pct = (v) => `${Math.min(100, (v / scale) * 100)}%`;
  const verdict = elapsedVerdict(elapsedMs, typical);
  return (
    <div className="space-y-1">
      <div className="relative h-3 rounded bg-gray-800" role="img" aria-label={`elapsed ${formatDuration(elapsedMs)}${typical ? `, median staged train ${formatDuration(typical.medianMs)}` : ''}`}>
        {typical && <div className="absolute inset-y-0 rounded bg-gray-600" style={{ left: pct(typical.p25Ms), width: `calc(${pct(typical.p75Ms)} - ${pct(typical.p25Ms)})` }} />}
        <div className="absolute inset-y-0 left-0 rounded" style={{ width: pct(elapsedMs), background: failed ? HUE.red : HUE.blue, opacity: 0.85 }} />
        {typical && <div className="absolute -inset-y-1 w-0.5 bg-gray-100" style={{ left: pct(typical.medianMs) }} />}
      </div>
      <p className="text-xs text-muted">
        <span className="text-gray-100 font-medium">{formatDuration(elapsedMs)}</span> elapsed
        {typical && <> · staged trains take {formatDuration(typical.p25Ms)}–{formatDuration(typical.p75Ms)} (median {formatDuration(typical.medianMs)}, n={typical.n})</>}
        {verdict && <> · {verdict}</>}
      </p>
    </div>
  );
}

function ScenarioStrip({ gate }) {
  if (!gate) return null;
  if (!gate.found) return <p className="text-xs text-muted">The gate's working directory is not on this machine; progress shows when the train ends.</p>;
  const c = gate.counts;
  const unit = gate.unit;
  const unitLabel = unit.state === 'passed'
    ? `${unit.pass} pass`
    : unit.state === 'failed'
      ? (unit.fail != null ? `${unit.fail} fail` : (unit.reason || 'failed'))
      : unit.state === 'absent'
        ? 'not started'
        : 'running';
  return (
    <div className="space-y-2">
      <p className="text-sm text-gray-200">
        Unit tests <Badge state={unit.state === 'absent' ? 'pending' : unit.state}>{unitLabel}</Badge>
        <span className="ml-3">Playtests</span> <span className="font-medium text-gray-100">{c.passed + c.failed}/{c.total}</span>
        <span className="text-muted"> done{c.running ? ` · ${c.running} running` : ''}{c.retried ? ` · ${c.retried} passed on a retry` : ''}{c.skipped ? ` · ${c.skipped} skipped` : ''}</span>
        {c.failed > 0 && <span className="ml-2" style={{ color: HUE.red }}>{c.failed} failed</span>}
        {gate.cancelled && <span className="ml-2" style={{ color: HUE.orange }}>cancelled</span>}
      </p>
      <ul className="flex flex-wrap gap-1" aria-label="Playtest scenarios">
        {gate.scenarios.map((s) => (
          <li key={s.name} title={`${s.name}: ${s.state}${s.attempts > 1 ? ` (${s.attempts} attempts)` : ''}${s.fallback ? ' · local fallback' : ''}`}
            className="h-4 w-4 rounded-sm border"
            style={{
              borderColor: tone(s.state),
              background: s.state === 'pending' ? 'transparent' : tone(s.state),
              opacity: s.state === 'running' ? 0.55 : 1,
            }}>
            <span className="sr-only">{s.name} {s.state}</span>
          </li>
        ))}
      </ul>
      {gate.localFallbacks?.length > 0 && (
        <p className="text-xs" style={{ color: HUE.orange }}>Local fallback ({gate.localFallbacks.length}): {gate.localFallbacks.join(', ')}</p>
      )}
      {c.failed > 0 && (
        <p className="text-xs" style={{ color: HUE.red }}>Failed: {gate.scenarios.filter((s) => s.state === 'failed').map((s) => s.name).join(', ')}</p>
      )}
    </div>
  );
}

function CheckState({ entry }) {
  if (!entry.check) return null;
  if (entry.bucket !== 'queue' && entry.check === 'running') return null;
  const stale = entry.bucket === 'queue' && entry.check === 'running' && entry.checkAlive === false;
  const state = stale ? 'error' : entry.check;
  return (
    <span className="inline-flex items-center gap-1 text-xs text-muted" title={entry.checkReason || entry.checkLog || ''}>
      check <Badge state={state}>{stale ? 'stopped' : entry.check}</Badge>
      {entry.checkReason && <span className="text-muted">{entry.checkReason}</span>}
    </span>
  );
}

/** The tests a session named with `ready --with`. Absent when it named none. */
function WithTests({ names }) {
  if (!names?.length) return null;
  return (
    <span className="text-xs text-muted" title="Tests this branch named with ready --with; the train runs them before it stages">
      tests <span className="font-mono text-gray-200">{names.join(', ')}</span>
    </span>
  );
}

/** The riders' --with tests as this train ran them. */
function WithChecks({ checks }) {
  if (!checks) return null;
  const n = checks.units.length + checks.scenarios.length;
  const label = checks.state === 'passed'
    ? (checks.unit?.pass != null && !checks.scenarios.length ? `${checks.unit.pass} pass` : 'passed')
    : checks.state === 'failed'
      ? `failed: ${checks.failed.join(', ') || 'see train.log'}`
      : checks.state === 'error'
        ? `could not run: ${checks.couldNotRun.join(', ')}`
        : 'running';
  return (
    <p className="text-sm text-gray-200" title={[...checks.units, ...checks.scenarios.map((x) => x.name)].join(', ')}>
      Riders' tests <span className="text-muted">({n})</span> <Badge state={checks.state}>{label}</Badge>
    </p>
  );
}

/** Display recorded gate outcomes separately from current promotion checks. */
function ProductionGate({ s, now }) {
  const job = s.staging.fullGate;
  const others = (s.fullGates || []).filter((j) => j.commit !== s.staging.commit);
  if (!job && !others.length && !s.staging.gateMissing) return null;
  const stopped = job && (job.state === 'running' || job.state === 'waiting') && job.alive === false;
  const color = !job ? NEUTRAL : job.state === 'passed' ? HUE.green : job.state === 'failed' ? HUE.red : stopped ? HUE.orange : NEUTRAL;
  const failure = fullGateFailure(job);
  const earlier = job?.covers?.length || 0;
  return (
    <section aria-label="Production gate" data-full-gate={job?.state || 'none'} className="space-y-2 rounded border border-gray-800 bg-gray-900/40 p-3">
      {s.staging.gateMissing && <p className="text-sm" style={{ color: HUE.orange }}>Full gate unavailable for {short(s.staging.commit)}. Check the submission.</p>}
      {job && <p className="text-sm font-medium" style={{ color }}>{s.production?.commit === job.commit
        ? `Production already serves ${short(job.commit)}. Recorded full gate: ${job.state || 'unknown'}.`
        : fullGateHeadline(job, now)}</p>}
      {failure && <p className="text-xs" style={{ color: HUE.red }}>{failure}</p>}
      {job?.state === 'running' && !stopped && <ScenarioStrip gate={job.gate} />}
      {job && (job.attempt > 1 || earlier > 0) && (
        <p className="text-xs text-muted">
          {[job.attempt > 1 ? `attempt ${job.attempt}` : '', earlier ? `also covers ${earlier} earlier staged ${earlier === 1 ? 'commit' : 'commits'}` : ''].filter(Boolean).join(' · ')}
        </p>
      )}
      {others.length > 0 && (
        <ul className="space-y-1">
          {others.map((j) => (
            <li key={j.commit} className="text-xs text-gray-200">
              <span className="font-mono text-gray-100">{short(j.commit)}</span> full gate <Badge state={j.alive === false ? 'stopped' : j.state}>{j.alive === false ? 'stopped' : j.state}</Badge>
              {j.state === 'running' && j.alive && <ScenarioStrip gate={j.gate} />}
              {j.retry && <span className="text-muted"> retry</span>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** A branch that is done: staged by a train, or landed on the main branch as docs only. */
function LandedRow({ entry, now }) {
  const docs = entry.state === 'landed';
  const when = docs ? entry.landedAt : entry.stagedAt;
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded border border-gray-800 bg-gray-900/40 px-3 py-1" title={entry.note || entry.branch}>
      <span className="font-mono text-sm text-gray-100">{entry.branch}</span>
      <Badge state={docs ? 'landed' : 'staged'}>{docs ? 'docs only' : 'staged'}</Badge>
      {docs && entry.candidate && <span className="text-xs text-muted">on {entry.candidate}, staging unchanged</span>}
      <WithTests names={entry.with} />
      <span className="ml-auto flex items-center gap-3 text-xs text-muted">
        {when && <span title={when}>{formatAgo(when, now)}</span>}
        <SessionLink id={entry.session} />
      </span>
    </li>
  );
}

function EntryRow({ repo, entry, now, children }) {
  return (
    <li className="rounded border border-gray-800 bg-gray-900/40 px-3 py-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-mono text-sm text-gray-100">{entry.branch}</span>
        {entry.head && <span className="font-mono text-xs text-muted">{short(entry.head)}</span>}
        <CheckState entry={entry} />
        <WithTests names={entry.with} />
        <RoadmapChips repo={repo} items={entry.roadmapItems} locales={entry.roadmapLocales} />
        <span className="ml-auto flex items-center gap-3 text-xs text-muted">
          {entry.at && <span title={entry.at}>readied {formatAgo(entry.at, now)}</span>}
          <SessionLink id={entry.session} />
        </span>
      </div>
      {entry.note && <p className="mt-1 text-sm text-gray-200">{entry.note}</p>}
      {children}
    </li>
  );
}

function HistoryRow({ row }) {
  const ev = row.evidence;
  let detail = null;
  if (row.fullGate?.state === 'failed') {
    detail = fullGateFailure(row.fullGate);
  } else if (ev?.kind === 'receipt') {
    detail = `${ev.unit?.pass ?? '?'} unit pass · ${ev.playtest?.scenarios ?? '?'} scenarios, ${ev.playtest?.checks ?? '?'} checks${ev.playtest?.retried?.length ? ` · retried ${ev.playtest.retried.join(', ')}` : ''}`;
  } else if (ev?.kind === 'failure') {
    detail = fullGateFailure({ state: 'failed', evidence: ev }) || 'no failing scenario recorded';
  } else if (ev?.kind === 'aborted') {
    detail = ev.reason || 'stopped before recording a result';
  }
  const detailColor = row.state === 'failed' || row.fullGate?.state === 'failed' ? HUE.red : row.state === 'stopped' ? HUE.orange : NEUTRAL;
  return (
    <tr className="border-t border-gray-800 align-top">
      <td className="py-1.5 pr-3"><Badge state={row.state} /></td>
      <td className="py-1.5 pr-3 font-mono text-xs text-gray-200 whitespace-nowrap" title={row.candidate}>
        {row.startedAt ? new Date(row.startedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : row.candidate}
      </td>
      <td className="py-1.5 pr-3 text-xs text-gray-200 whitespace-nowrap">{formatDuration(row.durationMs)}</td>
      <td className="py-1.5 pr-3 font-mono text-xs text-gray-100">{row.members.join(' ')}</td>
      <td className="py-1.5 text-xs" style={{ color: detailColor }}>
        <span className="font-mono">{short(row.commit) || '—'}</span>
        {row.fullGate && <> <Badge state={row.fullGate.state}>{row.fullGate.state === 'superseded' ? 'covered by a later gate' : `full gate ${row.fullGate.state}`}</Badge></>}
        {detail ? ` · ${detail}` : ''}
      </td>
    </tr>
  );
}

/** Is the train doing its job? The first thing on the page, in its level's colour. */
function HealthBanner({ health }) {
  if (!health) return null;
  const color = HEALTH_HUE[health.level] || NEUTRAL;
  const detail = healthDetail(health);
  return (
    <section role="status" aria-label={`Train health: ${HEALTH_WORD[health.level]}`} data-health={health.level}
      className="flex items-stretch gap-3 rounded border-2 bg-gray-900/40" style={{ borderColor: color }}>
      <span aria-hidden="true" className="w-3 flex-none rounded-l-sm" style={{ background: color }} />
      <div className="space-y-1 py-3 pr-3">
        <p className="text-xl font-semibold leading-snug" style={{ color }}>{healthHeadline(health)}</p>
        {detail && <p className="text-sm text-gray-200">{detail}</p>}
      </div>
    </section>
  );
}

function Tile({ label, value, sub, color }) {
  return (
    <div className="rounded border border-gray-800 bg-gray-900/40 px-3 py-2">
      <p className="text-xs text-muted">{label}</p>
      <p className="text-2xl font-semibold leading-tight text-gray-100" style={color ? { color } : undefined}>{value}</p>
      {sub && <p className="truncate text-xs text-muted" title={typeof sub === 'string' ? sub : undefined}>{sub}</p>}
    </div>
  );
}

/** Four numbers. A tile with nothing to say is left out. */
function Numbers({ s, now }) {
  const trainGate = s.train?.active && s.train.gate?.found ? s.train.gate : null;
  // Since the full gate moved after staging, the gate with live progress is
  // usually the one deciding production, not the train's.
  const fullGate = !trainGate && (s.staging.fullGate?.gate?.found
    ? s.staging.fullGate : s.fullGates?.find((j) => j.gate?.found));
  const gate = trainGate || fullGate?.gate;
  const left = s.train?.active && s.typical && Number.isFinite(s.train.elapsedMs) ? s.typical.medianMs - s.train.elapsedMs : null;
  const prodAge = s.production?.at ? now - Date.parse(s.production.at) : null;
  const oldestAge = s.oldestWaiting?.at ? now - Date.parse(s.oldestWaiting.at) : null;
  const missedMost = s.recent?.ended > 0 && s.recent.staged * 2 < s.recent.ended;
  return (
    <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
      {s.recent?.ended > 0 && (
        <Tile label="Staged, last 24 h" value={`${s.recent.staged} of ${s.recent.ended}`} sub="trains that ended" color={missedMost ? HUE.red : undefined} />
      )}
      {s.oldestWaiting && Number.isFinite(oldestAge) && (
        <Tile label="Oldest branch waiting" value={formatDuration(oldestAge)} sub={`${s.oldestWaiting.branch} · ${s.oldestWaiting.bucket}`} />
      )}
      {s.production && (
        <Tile label="Staging deploys since production" value={String(s.production.stagingDeploysSince)}
          sub={`production ${short(s.production.commit)}${Number.isFinite(prodAge) ? ` · ${formatDuration(prodAge)} old` : ''}`} />
      )}
      {gate && (
        <Tile label={fullGate ? `Full gate · ${short(fullGate.commit)}` : 'This gate'} value={`${gate.counts.passed + gate.counts.failed}/${gate.counts.total}`}
          color={gate.counts.failed || gate.unit.state === 'failed' ? HUE.red : undefined}
          sub={trainGate && Number.isFinite(left) ? (left > 0 ? `a median train ends in ${formatDuration(left)}` : `${formatDuration(-left)} past the median train`) : 'scenarios done'} />
      )}
    </div>
  );
}

function Stop({ title, children }) {
  return (
    <div className="min-w-0 space-y-1">
      <h3 className="text-xs text-muted">{title}</h3>
      {children}
    </div>
  );
}

function Car({ entry }) {
  const mark = entry.alsoRiding ? 'already riding' : entry.batch ? 'split train' : entry.waiting ? 'waits for a merge' : null;
  return (
    <li className="flex items-center gap-2 rounded border border-gray-700 px-2 py-1" title={entry.note || entry.branch}>
      <span className="min-w-0 truncate font-mono text-xs text-gray-100">{entry.branch}</span>
      {mark && <span className="ml-auto flex-none text-xs" style={{ color: HUE.orange }}>{mark}</span>}
    </li>
  );
}

/** The whole line at a glance: what waits, what is being gated, what staging and production serve. */
function Track({ s, now }) {
  const t = s.train;
  const last = t || s.history?.[0];
  const stagingUrl = safeArtifactLink(s.staging.url);
  const stale = s.health?.code === 'stale';
  const stagedAge = s.staging.stagedAt ? now - Date.parse(s.staging.stagedAt) : null;
  const prodAge = s.production?.at ? now - Date.parse(s.production.at) : null;
  return (
    <section aria-label="From queue to production" className="grid gap-3 rounded border border-gray-800 bg-gray-900/40 p-3 md:grid-cols-[1.1fr_1.6fr_0.8fr_0.8fr]">
      <Stop title={`Queue${s.queue.length ? `, ${s.queue.length} for the next train` : ''}`}>
        {s.queue.length
          ? <ol className="space-y-1">{s.queue.map((e, i) => <Car key={`${e.branch}@${e.head || i}`} entry={e} />)}</ol>
          : <p className="text-sm text-muted">Nothing waiting.</p>}
      </Stop>
      <Stop title={t?.active ? `${trainStateLabel(t.state)} now, ${formatDuration(t.elapsedMs)} in` : 'No train out'}>
        {t?.active ? (
          <div className="space-y-2 rounded border px-2 py-2" style={{ borderColor: HUE.blue }}>
            <ul className="space-y-1">{s.riding.map((e, i) => <Car key={`${e.branch}@${e.head || i}`} entry={e} />)}</ul>
            <WithChecks checks={t.withChecks} />
            <ScenarioStrip gate={t.gate} />
          </div>
        ) : last ? (
          <div className="space-y-1">
            <p className="text-sm text-gray-200">
              Last train <Badge state={last.interrupted ? 'stopped' : last.state} /> <span className="text-muted">{formatAgo(last.endedAt || last.at, now)}</span>
            </p>
            <WithChecks checks={t?.withChecks} />
          </div>
        ) : <p className="text-sm text-muted">No train has run.</p>}
      </Stop>
      <Stop title={s.staging.disputed ? 'Staging (check build)' : 'Staging'}>
        {s.staging.disputed && <p className="text-xs" style={{ color: HUE.orange }}>Records disagree</p>}
        <p className="font-mono text-sm text-gray-100">{short(s.staging.commit) || '—'}</p>
        {Number.isFinite(stagedAge) && <p className="text-xs" style={{ color: stale ? HUE.red : NEUTRAL }} title={s.staging.stagedAt}>{formatDuration(stagedAge)} old</p>}
        {stagingUrl && <a className="inline-flex min-h-11 items-center text-xs text-link hover:underline" href={stagingUrl} target="_blank" rel="noreferrer">open staging</a>}
      </Stop>
      {s.production && (
        <Stop title="Production">
          <p className="font-mono text-sm text-gray-100">{short(s.production.commit)}</p>
          {Number.isFinite(prodAge) && <p className="text-xs text-muted" title={s.production.at}>{formatDuration(prodAge)} old</p>}
        </Stop>
      )}
    </section>
  );
}

function HeldGroup({ repo, group, now }) {
  const n = group.entries.length;
  return (
    <li className="rounded border border-gray-800 bg-gray-900/40">
      <details>
        <summary className="flex min-h-11 cursor-pointer flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1">
          <span className="text-sm text-gray-100">{heldGroupLabel(group)}</span>
          <span className="ml-auto flex-none text-xs text-muted">
            {n} {n === 1 ? 'branch' : 'branches'}{group.newestHeldAt ? ` · held ${formatAgo(group.newestHeldAt, now)}` : ''}
          </span>
        </summary>
        <ul className="space-y-1 px-2 pb-2">
          {group.entries.map((e, i) => (
            <EntryRow key={`${e.branch}@${e.head || i}`} repo={repo} entry={e} now={now}>
              {e.conflictFiles?.length > 0 && <p className="mt-1 font-mono text-xs" style={{ color: HUE.orange }}>{e.conflictFiles.join(' ')}</p>}
            </EntryRow>
          ))}
        </ul>
      </details>
    </li>
  );
}

function TrainState({ s, now }) {
  const t = s.train;
  const stagingUrl = safeArtifactLink(s.staging.url);
  return (
    <div className="space-y-6">
      <HealthBanner health={s.health} />
      <Numbers s={s} now={now} />
      <Track s={s} now={now} />
      <ProductionGate s={s} now={now} />

      {s.heldGroups?.length > 0 && (
        <Section title="Needs someone" count={s.held.length}>
          <ul className="space-y-1">{s.heldGroups.map((g, i) => <HeldGroup key={`${g.kind}:${g.candidate || i}`} repo={s.repo} group={g} now={now} />)}</ul>
        </Section>
      )}

      {(s.riding.length > 0 || s.queue.length > 0) && (
        <Section title="On the train and queued" count={s.riding.length + s.queue.length}>
          <ol className="space-y-1">
            {[...s.riding, ...s.queue].map((e, i) => (
              <EntryRow key={`${e.bucket}:${e.branch}@${e.head || i}`} repo={s.repo} entry={e} now={now}>
                {e.batchReason && <p className="mt-1 text-xs" style={{ color: HUE.orange }}>{e.batchReason}</p>}
                {e.waiting && <p className="mt-1 text-xs" style={{ color: HUE.orange }}>{e.waiting}</p>}
                {e.stageTries > 0 && <p className="mt-1 text-xs" style={{ color: HUE.orange }}>Staging checks could not run for it {e.stageTries === 1 ? 'once' : `${e.stageTries} times`}; it rides again</p>}
              </EntryRow>
            ))}
          </ol>
        </Section>
      )}

      {s.recentlyLanded?.length > 0 && (
        <Section title="Recently done" count={Math.min(s.recentlyLanded.length, LANDED_SHOWN)}>
          <ul className="space-y-1">
            {s.recentlyLanded.slice(0, LANDED_SHOWN).map((e, i) => <LandedRow key={`${e.branch}@${e.head || i}`} entry={e} now={now} />)}
          </ul>
        </Section>
      )}

      <Section title="Recent trains" count={s.history.length}>
        <p className="text-xs text-muted">
          {s.stats.staged} staged, {s.stats.failed} failed{s.stats.blocked ? `, ${s.stats.blocked} blocked` : ''}{s.stats.stopped ? `, ${s.stats.stopped} stopped` : ''} in the last {s.stats.trains}.
          {s.typical && <> Staged trains take {formatDuration(s.typical.p25Ms)}–{formatDuration(s.typical.p75Ms)}.</>}
        </p>
        <div className="overflow-x-auto">
          <table className="w-full text-left">
            <thead>
              <tr className="text-xs text-muted">
                <th className="py-1 pr-3 font-normal">result</th><th className="py-1 pr-3 font-normal">started</th>
                <th className="py-1 pr-3 font-normal">took</th><th className="py-1 pr-3 font-normal">riders</th><th className="py-1 font-normal">gate evidence</th>
              </tr>
            </thead>
            <tbody>{s.history.map((r) => <HistoryRow key={r.candidate} row={r} />)}</tbody>
          </table>
        </div>
      </Section>

      <div className="flex flex-wrap items-center gap-x-4 text-xs text-muted">
        {s.conductor && <span>conductor {s.conductor.pid} <Badge state={s.conductor.alive ? 'passed' : 'pending'}>{s.conductor.alive ? 'running' : 'not running'}</Badge></span>}
        {t?.candidate && <span className="font-mono">{t.candidate}</span>}
        {stagingUrl && <a className="inline-flex min-h-11 items-center text-link hover:underline" href={new URL('build.json', stagingUrl).href} target="_blank" rel="noreferrer">build.json</a>}
        {t?.log?.length > 0 && (
          <details className="w-full">
            <summary className="inline-flex min-h-11 cursor-pointer items-center">train.log</summary>
            <pre className="mt-1 overflow-x-auto whitespace-pre-wrap rounded bg-gray-950 p-2 font-mono text-xs text-gray-200">{t.log.join('\n')}</pre>
          </details>
        )}
      </div>
    </div>
  );
}

/** While the view is open, the tab says the verdict: its title and a dot for an icon. */
function useTabVerdict(isActive, repo, health) {
  useEffect(() => {
    if (!isActive || !repo || !health) return undefined;
    const previousTitle = document.title;
    const icon = document.querySelector('link[rel="icon"]');
    const previousIcon = icon?.getAttribute('href');
    document.title = `${HEALTH_WORD[health.level]} · ${repo} trains`;
    const color = HEALTH_HUE[health.level] || NEUTRAL;
    if (icon) icon.setAttribute('href', `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="13" fill="${color}"/></svg>`)}`);
    return () => { document.title = previousTitle; if (icon && previousIcon) icon.setAttribute('href', previousIcon); };
  }, [isActive, repo, health?.level]);
}

// Clear obsolete results on failure or navigation. A cancelled request must
// never resurrect an old polling loop, including after a StrictMode cleanup.
export function useTrainPoll(active, repo = '') {
  const [result, setResult] = useState(null);
  useEffect(() => {
    setResult(null);
    if (!active) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    let timer;
    const load = async () => {
      let delay = POLL_IDLE_MS;
      try {
        const data = await fetchTrains({ repo, signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) });
        if (signal.aborted) return;
        if (repo && data.repo !== repo) throw new Error('Train response names another repository');
        setResult({ repo, data });
        if (data.train?.active || data.staging?.fullGate?.pending || data.fullGates?.length) delay = POLL_ACTIVE_MS;
      } catch (error) {
        if (signal.aborted) return;
        setResult({ repo, error: error.message || 'Train status unavailable' });
      }
      timer = setTimeout(load, delay);
    };
    load();
    return () => { clearTimeout(timer); controller.abort(); };
  }, [active, repo]);
  return active && result?.repo === repo ? result : {};
}

export default function ReleaseTrains({ isActive }) {
  const [selection, setSelection] = useState(() => readTrainsRepo(window.location.search));
  const { data: index, error: indexError } = useTrainPoll(isActive);
  const repo = selection || (index?.trains?.length === 1 ? index.trains[0].repo : '');
  const { data: state, error: detailError } = useTrainPoll(isActive && Boolean(repo), repo);
  const error = detailError || indexError;
  const [now, setNow] = useState(Date.now());
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const onPop = () => setSelection(readTrainsRepo(window.location.search));
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  useEffect(() => {
    if (!isActive || !repo) return undefined;
    setNow(Date.now());
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, [isActive, repo]);

  const choose = useCallback((name) => {
    if (name === repo) return;
    setSelection(name);
    window.history.pushState({ tab: 'trains' }, '', trainsHref(name, BASE));
  }, [repo]);

  const copyLink = useCallback(() => {
    const href = new URL(trainsHref(repo, BASE), window.location.origin).href;
    navigator.clipboard?.writeText(href).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); });
  }, [repo]);

  useTabVerdict(isActive, repo, state?.repo === repo ? state.health : null);

  // Keep the elapsed figure live between polls.
  const live = state?.train?.active && Number.isFinite(state.train.elapsedMs)
    ? { ...state, train: { ...state.train, elapsedMs: state.train.elapsedMs + Math.max(0, now - Date.parse(state.generatedAt)) } }
    : state;

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-5xl space-y-6 px-4 py-4">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-lg font-semibold text-gray-100">Release trains</h1>
          {index?.trains?.length > 1 && index.trains.map((t) => (
            <button key={t.repo} type="button" onClick={() => choose(t.repo)}
              className={`min-h-11 rounded px-3 text-sm ${t.repo === repo ? 'bg-gray-700 text-gray-100' : 'text-gray-200 hover:text-gray-100'}`}>
              {t.repo}
            </button>
          ))}
          {index?.trains?.length === 1 && <span className="font-mono text-sm text-gray-200">{repo}</span>}
          {repo && (
            <button type="button" onClick={copyLink} className="ml-auto min-h-11 rounded border border-gray-700 px-3 text-sm text-gray-200 hover:text-gray-100">
              {copied ? 'Copied' : 'Copy link'}
            </button>
          )}
        </div>
        {error && <p className="text-sm" style={{ color: HUE.red }}>{error}</p>}
        {index && !index.trains?.length && (
          <p className="text-sm text-muted">No repository under {index.root} has a <span className="font-mono">.git/release-train/</span> directory.</p>
        )}
        {index && index.trains?.length > 1 && !repo && (
          <ul className="space-y-1">
            {index.trains.map((t) => (
              <li key={t.repo}>
                <button type="button" onClick={() => choose(t.repo)} className="min-h-11 text-left text-sm text-gray-200 hover:text-gray-100">
                  <span aria-hidden="true" className="mr-2 inline-block h-2.5 w-2.5 rounded-full" style={{ background: HEALTH_HUE[t.health?.level] || NEUTRAL }} />
                  <span className="font-mono text-gray-100">{t.repo}</span> · {healthHeadline(t.health) || t.state}
                </button>
              </li>
            ))}
          </ul>
        )}
        {live && live.repo === repo && <TrainState s={live} now={now} />}
        {repo && !state && !error && <p className="text-sm text-muted">Reading {repo}'s train…</p>}
      </div>
    </div>
  );
}
