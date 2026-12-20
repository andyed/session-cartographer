import { useCallback, useEffect, useState } from 'react';
import { fetchTrains } from '../api';
import { HUE, NEUTRAL } from '../lib/palette.js';
import { elapsedVerdict, formatAgo, formatDuration, readTrainsRepo, short, trainsHref } from './release-trains-route.js';

const BASE = import.meta.env.BASE_URL || '/';
// The gate runs ~40–55 min; a 10 s poll moves the elapsed bar visibly and
// reads a handful of small files. Idle trains poll at a minute.
const POLL_ACTIVE_MS = 10_000;
const POLL_IDLE_MS = 60_000;

// Every colour here is a palette hue or NEUTRAL, measured ≥ 9.8:1 on the page
// (#0a0a0f) and the card ground (#0d1019) in src/lib/palette.js; gray-100/200
// are ≥ 15:1. No text is drawn at reduced opacity.
const TONE = {
  passed: HUE.green, staged: HUE.green, pass: HUE.green,
  failed: HUE.red, fail: HUE.red,
  running: HUE.blue, gating: HUE.blue,
  error: HUE.orange, 'passed-retry': HUE.yellow, held: HUE.orange, stopped: HUE.orange,
  skipped: NEUTRAL, pending: NEUTRAL, absent: NEUTRAL,
};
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
        const query = loc?.id || item.split('/').pop();
        const params = new URLSearchParams();
        if (repo) params.set('project', repo);
        if (query) params.set('q', query);
        const tip = loc
          ? `${loc.title ? `${loc.title} · ` : ''}${loc.locale}`
          : 'Roadmap-Item trailer on this branch';
        return (
          <a
            key={item}
            href={`${BASE}?${params}`}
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
        {gate.cancelled && <span className="ml-2" style={{ color: HUE.orange }}>cancelled after a unit failure</span>}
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

function EntryRow({ repo, entry, now, children }) {
  return (
    <li className="rounded border border-gray-800 bg-gray-900/40 px-3 py-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-mono text-sm text-gray-100">{entry.branch}</span>
        {entry.head && <span className="font-mono text-xs text-muted">{short(entry.head)}</span>}
        <CheckState entry={entry} />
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
  if (ev?.kind === 'receipt') {
    detail = `${ev.unit?.pass ?? '?'} unit pass · ${ev.playtest?.scenarios ?? '?'} scenarios, ${ev.playtest?.checks ?? '?'} checks${ev.playtest?.retried?.length ? ` · retried ${ev.playtest.retried.join(', ')}` : ''}`;
  } else if (ev?.kind === 'failure') {
    const parts = [];
    if (ev.unit?.state === 'failed') parts.push(ev.unit.fail != null ? `${ev.unit.fail} unit fail` : `unit ${ev.unit.reason || 'failed'}`);
    if (ev.failedScenarios.length) parts.push(`failed: ${ev.failedScenarios.join(', ')}`);
    if (ev.skippedScenarios) parts.push(`${ev.skippedScenarios} skipped`);
    detail = parts.join(' · ') || 'no failing scenario recorded';
  } else if (ev?.kind === 'aborted') {
    detail = ev.reason || 'stopped before recording a result';
  }
  const detailColor = row.state === 'failed' ? HUE.red : row.state === 'stopped' ? HUE.orange : NEUTRAL;
  return (
    <tr className="border-t border-gray-800 align-top">
      <td className="py-1.5 pr-3"><Badge state={row.state} /></td>
      <td className="py-1.5 pr-3 font-mono text-xs text-gray-200 whitespace-nowrap" title={row.candidate}>
        {row.startedAt ? new Date(row.startedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : row.candidate}
      </td>
      <td className="py-1.5 pr-3 text-xs text-gray-200 whitespace-nowrap">{formatDuration(row.durationMs)}</td>
      <td className="py-1.5 pr-3 font-mono text-xs text-gray-100">{row.members.join(' ')}</td>
      <td className="py-1.5 text-xs" style={{ color: detailColor }}>
        <span className="font-mono">{short(row.commit) || '—'}</span>{detail ? ` · ${detail}` : ''}
      </td>
    </tr>
  );
}

function TrainState({ s, now }) {
  const t = s.train;
  const trainFailed = t?.state === 'failed';
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-gray-200">
        <span>Staging serves <span className="font-mono text-gray-100">{short(s.staging.commit) || '—'}</span></span>
        {s.staging.stagedAt && <span className="text-muted" title={s.staging.stagedAt}>staged {formatAgo(s.staging.stagedAt, now)}</span>}
        {s.staging.url && <a className="inline-flex min-h-11 items-center text-link hover:underline" href={s.staging.url} target="_blank" rel="noreferrer">{s.staging.url.replace(/^https?:\/\//, '')}</a>}
        {s.staging.url && <a className="inline-flex min-h-11 items-center text-link hover:underline" href={new URL('build.json', s.staging.url).href} target="_blank" rel="noreferrer">build.json</a>}
        {s.conductor && (
          <span className="ml-auto text-xs text-muted">
            conductor {s.conductor.pid} <Badge state={s.conductor.alive ? 'passed' : 'pending'}>{s.conductor.alive ? 'running' : 'not running'}</Badge>
          </span>
        )}
      </div>

      <Section title={t?.active ? `Now ${t.state}` : 'Last train'}>
        {t ? (
          <div className="space-y-3 rounded border border-gray-800 bg-gray-900/40 p-3">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <Badge state={t.state} />
              <span className="font-mono text-sm text-gray-100">{t.candidate}</span>
              {t.commit && <span className="font-mono text-xs text-muted">{short(t.commit)}</span>}
              <span className="text-xs text-muted">riders:</span>
              {t.members.map((m) => <span key={m} className="font-mono text-sm text-gray-100">{m}</span>)}
            </div>
            {t.active && <ElapsedBar elapsedMs={t.elapsedMs} typical={s.typical} failed={trainFailed} />}
            {!t.active && <p className="text-xs text-muted">ended {formatAgo(t.endedAt, now)} after {formatDuration(t.elapsedMs)}{t.reason ? ` · ${t.reason}` : ''}</p>}
            <ScenarioStrip gate={t.gate} />
            {s.riding.length > 0 && (
              <ul className="space-y-1">{s.riding.map((e, i) => <EntryRow key={`${e.branch}@${e.head || i}`} repo={s.repo} entry={e} now={now} />)}</ul>
            )}
            {t.log?.length > 0 && (
              <details>
                <summary className="inline-flex min-h-11 cursor-pointer items-center text-xs text-muted">train.log</summary>
                <pre className="mt-1 overflow-x-auto whitespace-pre-wrap rounded bg-gray-950 p-2 font-mono text-xs text-gray-200">{t.log.join('\n')}</pre>
              </details>
            )}
          </div>
        ) : <p className="text-sm text-muted">No train has run.</p>}
      </Section>

      <Section title="Queue" count={s.queue.length}>
        {s.queue.length ? (
          <ol className="space-y-1">{s.queue.map((e, i) => <EntryRow key={`${e.branch}@${e.head || i}`} repo={s.repo} entry={e} now={now} />)}</ol>
        ) : <p className="text-sm text-muted">Nothing waiting. The next branch readied boards the next train.</p>}
      </Section>

      {s.held.length > 0 && (
        <Section title="Held" count={s.held.length}>
          <ul className="space-y-1">
            {s.held.map((e, i) => (
              <EntryRow key={`${e.branch}@${e.head || i}`} repo={s.repo} entry={e} now={now}>
                {e.reason && <p className="mt-1 text-xs" style={{ color: HUE.orange }}>{e.reason}</p>}
                {e.heldAt && <p className="text-xs text-muted" title={e.heldAt}>held {formatAgo(e.heldAt, now)}</p>}
              </EntryRow>
            ))}
          </ul>
        </Section>
      )}

      <Section title="Recent trains" count={s.history.length}>
        <p className="text-xs text-muted">{s.stats.staged} staged, {s.stats.failed} failed{s.stats.stopped ? `, ${s.stats.stopped} stopped` : ''} in the last {s.stats.trains}.</p>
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
    </div>
  );
}

export default function ReleaseTrains({ isActive }) {
  const [repo, setRepo] = useState(() => readTrainsRepo(window.location.search));
  const [index, setIndex] = useState(null);
  const [state, setState] = useState(null);
  const [error, setError] = useState('');
  const [now, setNow] = useState(Date.now());
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const onPop = () => setRepo(readTrainsRepo(window.location.search));
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  useEffect(() => {
    if (!isActive) return undefined;
    const controller = new AbortController();
    fetchTrains({ signal: controller.signal }).then((data) => {
      setIndex(data);
      // One train and no repo named: open it rather than a list of one.
      if (!repo && data.trains?.length === 1) setRepo(data.trains[0].repo);
    }).catch((e) => { if (e.name !== 'AbortError') setError(e.message); });
    return () => controller.abort();
  }, [isActive, repo]);

  useEffect(() => {
    if (!isActive || !repo) return undefined;
    let timer = null;
    let controller = null;
    const load = () => {
      controller = new AbortController();
      fetchTrains({ repo, signal: controller.signal }).then((data) => {
        setState(data); setError(''); setNow(Date.now());
        timer = setTimeout(load, data.train?.active ? POLL_ACTIVE_MS : POLL_IDLE_MS);
      }).catch((e) => {
        if (e.name === 'AbortError') return;
        setError(e.message);
        timer = setTimeout(load, POLL_IDLE_MS);
      });
    };
    load();
    // Elapsed time moves between polls.
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => { clearTimeout(timer); clearInterval(tick); controller?.abort(); };
  }, [isActive, repo]);

  const choose = useCallback((name) => {
    setRepo(name); setState(null);
    window.history.pushState({ tab: 'trains' }, '', trainsHref(name, BASE));
  }, []);

  const copyLink = useCallback(() => {
    const href = new URL(trainsHref(repo, BASE), window.location.origin).href;
    navigator.clipboard?.writeText(href).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); });
  }, [repo]);

  // Keep the elapsed figure live between polls.
  const live = state?.train?.active && Number.isFinite(state.train.elapsedMs)
    ? { ...state, train: { ...state.train, elapsedMs: state.train.elapsedMs + (now - Date.parse(state.generatedAt)) } }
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
                  <span className="font-mono text-gray-100">{t.repo}</span> · {t.state} · {t.queued} queued{t.held ? ` · ${t.held} held` : ''}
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
