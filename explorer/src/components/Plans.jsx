import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiRequest, fetchPlanDoc, fetchPlans, isDemoMode, searchEvents } from '../api';
import { HUE, NEUTRAL } from '../lib/palette.js';
import { agentColor } from './AgentBadge';
import { plainLinkClick } from './memory-route.js';
import { HEALTH_HUE as TRAIN_HEALTH_HUE, trainsHref } from './ReleaseTrains.jsx';
import { usePlansPortfolio } from './PlansStatusLink.jsx';
import TriagePills, { QuickCopyButton } from './TriagePills.jsx';
import {
  PLANS_HEALTH_HUE,
  PLANS_HEALTH_WORD,
  buildAnswerWaitingPrompt,
  buildCloseAheadPrompt,
  buildRepairPlanPrompt,
  plansHealthHeadline,
  plansHref,
  readPlansRoute,
} from './plans-route.js';

const BASE = import.meta.env.BASE_URL || '/';
const PREVIEW_CAP = 8;

const STATE_HUE = {
  'In progress': HUE.blue,
  Open: HUE.cyan,
  Waiting: HUE.yellow,
  Slipped: HUE.red,
  Parked: HUE.orange,
  Backlogged: NEUTRAL,
};

function stateColor(label) {
  if (!label) return NEUTRAL;
  if (label.startsWith('Closed: done')) return HUE.green;
  if (label.startsWith('Closed:')) return HUE.lavender;
  return STATE_HUE[label] || NEUTRAL;
}

function OutlinedBadge({ color = NEUTRAL, children, dataCopy = false }) {
  return (
    <span
      {...(dataCopy ? { 'data-copy-content': true } : {})}
      style={{ color, borderColor: color }}
      className="inline-flex items-center rounded border px-2 py-0.5 text-base font-medium leading-6"
    >
      {children}
    </span>
  );
}

// 1-minute cached ImageWall collection for item visual context
let galleryCache = { at: 0, promise: null };
function fetchRecentClips() {
  if (isDemoMode) return Promise.resolve([]);
  const now = Date.now();
  if (!galleryCache.promise || now - galleryCache.at > 60_000) {
    galleryCache.at = now;
    galleryCache.promise = apiRequest('/api/images/collection?days=30&scope=changed&document=1')
      .then((doc) => doc?.clips || [])
      .catch(() => {
        galleryCache.promise = null;
        return [];
      });
  }
  return galleryCache.promise;
}

function normalizeMatchText(v) {
  return String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function CappedList({ items, cap = PREVIEW_CAP, renderRow, unit = 'items' }) {
  const [showAll, setShowAll] = useState(false);
  if (!items?.length) return null;
  const shown = showAll || items.length <= cap ? items : items.slice(0, cap);
  const hiddenCount = items.length - shown.length;

  return (
    <div className="space-y-2">
      <ul className="space-y-2">{shown.map(renderRow)}</ul>
      {hiddenCount > 0 && (
        <button
          type="button"
          onClick={() => setShowAll(true)}
          className="inline-flex min-h-11 items-center rounded border border-gray-700 px-3 text-base font-medium text-link hover:bg-gray-800/50"
        >
          Show {hiddenCount} more {unit}
        </button>
      )}
    </div>
  );
}

function DocSlotPreview({ repo, itemId, slot, label }) {
  const [open, setOpen] = useState(false);
  const [state, setState] = useState({ loading: false, text: null, error: null });

  const load = useCallback(() => {
    setState({ loading: true, text: null, error: null });
    fetchPlanDoc({ repo, item: itemId, slot })
      .then((res) => setState({ loading: false, text: res.text, error: null }))
      .catch((err) => setState({ loading: false, text: null, error: err.message || 'Unable to load document' }));
  }, [repo, itemId, slot]);

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next && state.text === null && !state.loading) load();
  };

  const isExternal = /^[a-z][a-z0-9+.-]*:/i.test(String(label || ''));
  if (isExternal) {
    return (
      <a
        href={label}
        target="_blank"
        rel="noopener noreferrer"
        data-copy-content
        className="inline-flex min-h-11 items-center font-mono text-base font-medium text-link hover:underline"
      >
        {label} ↗
      </a>
    );
  }

  return (
    <div className="rounded border border-gray-800 bg-gray-950">
      <button
        type="button"
        aria-expanded={open}
        onClick={toggle}
        className="flex min-h-11 w-full items-center justify-between gap-2 px-3 py-2 text-left font-mono text-base font-medium text-link hover:bg-gray-900"
      >
        <span data-copy-content className="break-all">{label}</span>
        <span aria-hidden="true" className="text-gray-200">{open ? '▴' : '▾'}</span>
      </button>
      {open && (
        <div className="border-t border-gray-800 p-3">
          {state.loading && <p className="text-base font-medium text-muted">Reading file…</p>}
          {state.error && (
            <div className="flex flex-wrap items-center gap-3">
              <p style={{ color: HUE.red }} className="text-base font-medium">{state.error}</p>
              <button
                type="button"
                onClick={load}
                className="inline-flex min-h-11 items-center rounded border border-gray-700 px-3 text-base font-medium text-gray-100 hover:bg-gray-800/50"
              >
                Retry
              </button>
            </div>
          )}
          {state.text !== null && (
            <pre data-copy-content className="max-h-96 overflow-auto whitespace-pre-wrap font-mono text-base font-medium text-gray-200">
              {state.text}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

function ItemInspector({ repo, plan, item, onNavigate, onClose }) {
  const [liveEvidence, setLiveEvidence] = useState({ sessions: [], images: [], loadedFor: '' });
  const headingRef = useRef(null);

  useEffect(() => {
    headingRef.current?.focus({ preventScroll: true });
  }, [repo, item.id]);

  useEffect(() => {
    let cancelled = false;
    const projectName = repo.split('/').pop();
    const targetKey = `${repo}::${item.id}`;
    const terms = [normalizeMatchText(item.id), normalizeMatchText(item.title)].filter((t) => t.length >= 4);
    const matchesTerm = (txt) => {
      const norm = normalizeMatchText(txt);
      return terms.some((t) => norm.includes(t));
    };

    Promise.all([
      searchEvents(item.id, { project: projectName, limit: 16 }).catch(() => ({ results: [] })),
      fetchRecentClips(),
    ]).then(([searchRes, clips]) => {
      if (cancelled) return;
      const seenSessions = new Set();
      const sessions = [];
      for (const row of searchRes?.results || []) {
        if (row.type === 'tool_bash' || row.type === 'milestone_roadmap_item') continue;
        if (!row.session_id || seenSessions.has(row.session_id)) continue;
        const text = [row.summary, row.description, row.files_changed].filter(Boolean).join(' ');
        if (!matchesTerm(text)) continue;
        seenSessions.add(row.session_id);
        sessions.push({
          sessionId: row.session_id,
          provider: row.provider || '',
          timestamp: row.timestamp || '',
          title: (row.summary || row.description || row.session_id).slice(0, 180),
        });
        if (sessions.length >= 5) break;
      }

      const projectClips = (clips || []).filter((c) => c.props?.project === projectName);
      const matchedClips = projectClips
        .filter((c) => matchesTerm(`${c.title || ''} ${c.note || ''}`))
        .slice(0, 4);

      setLiveEvidence({ sessions, images: matchedClips, loadedFor: targetKey });
    });

    return () => { cancelled = true; };
  }, [repo, item.id, item.title]);

  const returnParam = encodeURIComponent(window.location.pathname + window.location.search);
  const deps = item.dependencies || {};
  const trainBranches = item.trainBranches || [];
  const hasLiveStrip = trainBranches.length > 0 || liveEvidence.sessions.length > 0 || liveEvidence.images.length > 0;
  const scopeEntries = item.scope && typeof item.scope === 'object'
    ? [['in', 'In scope'], ['out', 'Out of scope'], ['keep', 'Keep unchanged']]
      .filter(([k]) => Array.isArray(item.scope[k]) && item.scope[k].length > 0)
    : [];

  return (
    <aside aria-label="Selected roadmap item" className="space-y-4 rounded-lg border border-gray-800 bg-gray-900/40 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span data-copy-content className="font-mono text-base font-medium text-muted">
            {plan.id}/{item.id}
          </span>
          <OutlinedBadge color={stateColor(item.stateLabel)} dataCopy>{item.stateLabel}</OutlinedBadge>
          {item.stage && <OutlinedBadge color={NEUTRAL} dataCopy>{item.stage}</OutlinedBadge>}
          {item.area && <OutlinedBadge color={HUE.purple} dataCopy>{item.area}</OutlinedBadge>}
          {item.ahead && !item.closed && (
            <OutlinedBadge color={HUE.green}>
              {item.ahead.ready ? 'ready to close' : 'criteria receipted'}
            </OutlinedBadge>
          )}
        </div>
        <button
          type="button"
          onClick={onClose}
          className="inline-flex min-h-11 items-center rounded border border-gray-700 px-3 text-base font-medium text-gray-200 hover:bg-gray-800/50"
        >
          Close
        </button>
      </div>

      <div>
        <h2 ref={headingRef} tabIndex={-1} data-copy-content className="text-xl font-semibold text-gray-100 focus:outline-none">
          {item.title}
        </h2>
        {item.locale?.short && (
          <p data-copy-content className="mt-1 font-mono text-base font-medium text-muted">
            {item.locale.short}
          </p>
        )}
      </div>

      <TriagePills repo={repo} plan={plan} item={item} />

      {hasLiveStrip && (
        <section className="space-y-3 rounded border border-gray-800 bg-gray-950 p-3">
          <h3 className="text-base font-semibold text-gray-100">Live activity</h3>

          {trainBranches.length > 0 && (
            <div className="space-y-1">
              {trainBranches.map((tb) => (
                <div key={`${tb.bucket}:${tb.branch}`} className="flex flex-wrap items-center gap-2">
                  <OutlinedBadge color={tb.bucket === 'held' ? HUE.orange : HUE.blue} dataCopy>
                    train: {tb.bucket}
                  </OutlinedBadge>
                  <a
                    href={trainsHref(repo, BASE)}
                    data-copy-content
                    className="inline-flex min-h-11 items-center font-mono text-base font-medium text-link hover:underline"
                  >
                    {tb.branch}
                  </a>
                  {tb.session && (
                    <a
                      href={`${BASE}memory?session=${encodeURIComponent(tb.session)}&return=${returnParam}`}
                      className="inline-flex min-h-11 items-center font-mono text-base font-medium text-link hover:underline"
                    >
                      {tb.session.slice(0, 8)}
                    </a>
                  )}
                </div>
              ))}
            </div>
          )}

          {liveEvidence.sessions.length > 0 && (
            <ul className="space-y-1">
              {liveEvidence.sessions.map((s) => (
                <li key={s.sessionId}>
                  <a
                    href={`${BASE}memory?session=${encodeURIComponent(s.sessionId)}&return=${returnParam}`}
                    className="flex min-h-11 flex-wrap items-center gap-2 rounded px-2 py-1 text-base font-medium text-link hover:bg-gray-900"
                  >
                    {s.provider && (
                      <OutlinedBadge color={agentColor(s.provider)} dataCopy>
                        {String(s.provider).toLowerCase()}
                      </OutlinedBadge>
                    )}
                    <span data-copy-content className="font-mono text-muted">{s.timestamp.slice(0, 10)}</span>
                    <span data-copy-content className="min-w-0 flex-1 text-gray-200">{s.title}</span>
                  </a>
                </li>
              ))}
            </ul>
          )}

          {liveEvidence.images.length > 0 && (
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {liveEvidence.images.map((clip) => (
                <a
                  key={clip.id || clip.cover}
                  href={clip.sourceUrl || `${BASE}images`}
                  className="block overflow-hidden rounded border border-gray-800 bg-gray-900 hover:border-gray-600"
                >
                  {clip.cover && (
                    <img src={clip.cover} alt={clip.title || item.title} className="h-24 w-full object-cover" loading="lazy" />
                  )}
                  <span data-copy-content className="block truncate px-2 py-1 text-base font-medium text-gray-200">
                    {clip.title || item.id}
                  </span>
                </a>
              ))}
            </div>
          )}
        </section>
      )}

      {item.waiting_on && (
        <section className="rounded border border-gray-800 bg-gray-950 p-3">
          <h3 style={{ color: HUE.yellow }} className="text-base font-semibold">
            Waiting on <span data-copy-content>{item.waiting_on.who || 'owner'}</span>
            {item.waiting_on.since ? <span data-copy-content className="font-medium text-muted"> · since {String(item.waiting_on.since).slice(0, 10)}</span> : null}
          </h3>
          {item.waiting_on.question && (
            <p data-copy-content className="mt-1 text-base font-medium text-gray-100">{item.waiting_on.question}</p>
          )}
        </section>
      )}

      {item.parked && (
        <section className="rounded border border-gray-800 bg-gray-950 p-3">
          <h3 style={{ color: HUE.orange }} className="text-base font-semibold">Parked</h3>
          <p data-copy-content className="mt-1 text-base font-medium text-gray-200">
            {typeof item.parked === 'object' ? item.parked.reason : String(item.parked)}
          </p>
        </section>
      )}

      {item.closed && typeof item.closed === 'object' && (
        <section className="rounded border border-gray-800 bg-gray-950 p-3">
          <h3 style={{ color: stateColor(item.stateLabel) }} className="text-base font-semibold">
            Closed ({item.closed.resolution})
            {item.closed.at ? <span data-copy-content className="font-medium text-muted"> · {String(item.closed.at).slice(0, 10)}</span> : null}
          </h3>
          {item.closed.reason && (
            <p data-copy-content className="mt-1 text-base font-medium text-gray-200">{item.closed.reason}</p>
          )}
        </section>
      )}

      {item.criteria?.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-base font-semibold text-gray-100">Done when ({item.criteria.length})</h3>
          <ul className="space-y-2">
            {item.criteria.map((c) => {
              const resHue = c.result === 'met'
                ? HUE.green
                : c.result === 'partial'
                  ? HUE.yellow
                  : c.result === 'failed'
                    ? HUE.red
                    : c.result === 'unstated'
                      ? HUE.blue
                      : NEUTRAL;
              return (
                <li key={c.id} className="rounded border border-gray-800 bg-gray-950 p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <code data-copy-content className="text-base font-semibold text-gray-100">{c.id}</code>
                    <OutlinedBadge color={resHue} dataCopy>
                      {c.result === 'none' ? 'open' : c.result}
                      {c.receipts ? ` (${c.receipts})` : ''}
                    </OutlinedBadge>
                    {c.kind === 'outcome' && <OutlinedBadge color={HUE.purple}>outcome</OutlinedBadge>}
                  </div>
                  <p data-copy-content className="mt-1 text-base font-medium text-gray-200">{c.text}</p>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {item.asked && (
        <section className="space-y-1">
          <h3 className="text-base font-semibold text-gray-100">Asked</h3>
          <blockquote data-copy-content className="border-l-2 border-gray-700 pl-3 text-base font-medium text-gray-200">
            {String(item.asked)}
          </blockquote>
        </section>
      )}

      {scopeEntries.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-base font-semibold text-gray-100">Scope</h3>
          {scopeEntries.map(([key, heading]) => (
            <div key={key}>
              <h4 className="text-base font-medium text-muted">{heading}</h4>
              <ul className="mt-1 list-disc pl-5 text-base font-medium text-gray-200">
                {item.scope[key].map((line, idx) => (
                  <li key={idx} data-copy-content>{line}</li>
                ))}
              </ul>
            </div>
          ))}
        </section>
      )}

      {(deps.blockers?.length > 0 || deps.unlocked?.length > 0 || deps.dependsOn?.length > 0 || deps.enables?.length > 0 || deps.missing?.length > 0) && (
        <section className="space-y-2">
          <h3 className="text-base font-semibold text-gray-100">Dependencies</h3>
          {deps.missing?.map((m) => (
            <p key={m.ref} style={{ color: HUE.red }} data-copy-content className="text-base font-medium">
              {m.ref}: {m.reason}
            </p>
          ))}
          {[
            ['Unmet prerequisites', deps.blockers],
            ['Completing this unblocks', deps.unlocked],
            ['Depends on', deps.dependsOn],
            ['Enables', deps.enables],
          ].map(([groupTitle, list]) => (list?.length ? (
            <div key={groupTitle} className="space-y-1">
              <h4 className="text-base font-medium text-muted">{groupTitle} ({list.length})</h4>
              <ul className="space-y-1">
                {list.map((target) => {
                  const toHref = plansHref({ repo: target.repo, item: target.id }, BASE);
                  return (
                    <li key={`${target.repo}:${target.id}`}>
                      <a
                        href={toHref}
                        onClick={(e) => {
                          if (!plainLinkClick(e)) return;
                          e.preventDefault();
                          onNavigate({ repo: target.repo, item: target.id });
                        }}
                        className="flex min-h-11 flex-wrap items-center justify-between gap-2 rounded border border-gray-800 bg-gray-950 px-3 py-2 text-base font-medium text-link hover:border-gray-600"
                      >
                        <span data-copy-content>{target.repo !== repo ? `${target.planId}: ` : ''}{target.title}</span>
                        <OutlinedBadge color={stateColor(target.state)} dataCopy>{target.state}</OutlinedBadge>
                      </a>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null))}
        </section>
      )}

      {(item.spec || item.docs?.length > 0) && (
        <section className="space-y-2">
          <h3 className="text-base font-semibold text-gray-100">Documents</h3>
          {item.spec && <DocSlotPreview repo={repo} itemId={item.id} slot="spec" label={item.spec} />}
          {(item.docs || []).map((docRef, idx) => (
            <DocSlotPreview key={docRef} repo={repo} itemId={item.id} slot={`doc:${idx}`} label={docRef} />
          ))}
        </section>
      )}

      {item.commits?.length > 0 && (
        <details className="rounded border border-gray-800 bg-gray-950">
          <summary className="flex min-h-11 cursor-pointer items-center justify-between px-3 py-2 text-base font-semibold text-gray-100">
            <span>Tagged commits ({item.commits.length})</span>
          </summary>
          <ul className="space-y-1 border-t border-gray-800 p-3">
            {item.commits.slice(0, 20).map((c) => (
              <li key={`${c.hash}:${c.criterion || ''}`} className="flex flex-wrap items-baseline gap-2 font-mono text-base font-medium">
                <span data-copy-content style={{ color: HUE.commit }}>{c.shortHash}</span>
                <span data-copy-content className="text-muted">{c.date}</span>
                {c.criterion && <OutlinedBadge color={HUE.cyan} dataCopy>#{c.criterion}</OutlinedBadge>}
                <span data-copy-content className="font-sans text-gray-200">{c.subject}</span>
              </li>
            ))}
          </ul>
        </details>
      )}

      {item.notes && (
        <details open={!item.criteria?.length} className="rounded border border-gray-800 bg-gray-950">
          <summary className="flex min-h-11 cursor-pointer items-center justify-between px-3 py-2 text-base font-semibold text-gray-100">
            <span>Notes</span>
          </summary>
          <p data-copy-content className="whitespace-pre-wrap border-t border-gray-800 p-3 text-base font-medium leading-relaxed text-gray-200">
            {String(item.notes)}
          </p>
        </details>
      )}
    </aside>
  );
}

function PortfolioView({ data, streamState, onNavigate }) {
  const { health, plans = [], broken = [], duplicates = [], triage = {} } = data;
  const level = health?.level || 'green';
  const headline = plansHealthHeadline(health, plans.length);

  const navLink = (next, children, className = '') => {
    const to = plansHref(next, BASE);
    return (
      <a
        href={to}
        onClick={(e) => {
          if (!plainLinkClick(e)) return;
          e.preventDefault();
          onNavigate(next);
        }}
        className={className}
      >
        {children}
      </a>
    );
  };

  return (
    <div className="mx-auto max-w-6xl space-y-6 p-4">
      <header className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-gray-800 bg-gray-900/40 p-4">
        <div className="flex items-center gap-3">
          <span
            aria-hidden="true"
            className="inline-block h-3.5 w-3.5 flex-none rounded-full"
            style={{ background: PLANS_HEALTH_HUE[level] || NEUTRAL }}
          />
          <h1 className="text-xl font-semibold text-gray-100">
            {headline}
          </h1>
        </div>
        <OutlinedBadge color={streamState === 'reconnecting' ? HUE.yellow : HUE.green}>
          {streamState === 'reconnecting' ? 'reconnecting' : 'live'}
        </OutlinedBadge>
      </header>

      {broken.length > 0 && (
        <section className="space-y-2">
          <h2 style={{ color: HUE.red }} className="text-lg font-semibold">
            Broken plan files ({broken.length})
          </h2>
          <ul className="space-y-2">
            {broken.map((b) => (
              <li key={b.repo} className="flex flex-wrap items-center justify-between gap-3 rounded border border-gray-800 bg-gray-900/40 p-3">
                <div className="min-w-0 flex-1">
                  <p data-copy-content className="font-mono text-base font-semibold text-gray-100">{b.repo}/roadmap.toml</p>
                  <p data-copy-content style={{ color: HUE.red }} className="text-base font-medium">{b.error}</p>
                </div>
                <QuickCopyButton
                  label="Fix"
                  ariaLabel={`Copy repair prompt for ${b.repo}/roadmap.toml`}
                  accent={HUE.red}
                  getText={() => buildRepairPlanPrompt({ repo: b.repo, error: b.error })}
                />
              </li>
            ))}
          </ul>
        </section>
      )}

      {[
        ['Waiting on owner', triage.waiting, 'waiting items', HUE.yellow, false],
        ['Waiting on someone else', triage.waitingOther, 'waiting items', NEUTRAL, true],
      ].map(([heading, rows, unit, hue, named]) => (rows?.length > 0 ? (
        <section key={heading} className="space-y-2">
          <h2 style={{ color: hue }} className="text-lg font-semibold">
            {heading} ({rows.length})
          </h2>
          <CappedList
            items={rows}
            unit={unit}
            renderRow={(row) => (
              <li key={`${row.repo}:${row.id}`} className="flex items-stretch gap-2">
                {navLink(
                  { repo: row.repo, item: row.id },
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span data-copy-content className="font-mono text-base font-semibold text-link">{row.planTitle}</span>
                      <span data-copy-content className="text-base font-semibold text-gray-100">{row.title}</span>
                      {named && <OutlinedBadge color={HUE.yellow} dataCopy>{row.waitingOn.who}</OutlinedBadge>}
                    </div>
                    {row.waitingOn?.question && (
                      <p data-copy-content className="mt-0.5 text-base font-medium text-muted">{row.waitingOn.question}</p>
                    )}
                  </div>,
                  'flex min-h-11 min-w-0 flex-1 items-center rounded border border-gray-800 bg-gray-900/40 px-3 py-2 hover:border-gray-600',
                )}
                <QuickCopyButton
                  label="Answer"
                  ariaLabel={`Copy waiting_on prompt for ${row.planId}/${row.id}`}
                  accent={HUE.yellow}
                  getText={() => buildAnswerWaitingPrompt({
                    repo: row.repo,
                    planId: row.planId,
                    itemId: row.id,
                    title: row.title,
                    locale: row.locale,
                    question: row.waitingOn?.question,
                  })}
                />
              </li>
            )}
          />
        </section>
      ) : null))}

      {[
        ['Ready to close', triage.ahead, 'items', 'Close', HUE.green],
        ['Receipts without a result', triage.unstated, 'items', 'Check', NEUTRAL],
      ].map(([heading, rows, unit, action, hue]) => (rows?.length > 0 ? (
        <section key={heading} className="space-y-2">
          <h2 style={{ color: hue }} className="text-lg font-semibold">
            {heading} ({rows.length})
          </h2>
          <CappedList
            items={rows}
            unit={unit}
            renderRow={(row) => (
              <li key={`${row.repo}:${row.id}`} className="flex items-stretch gap-2">
                {navLink(
                  { repo: row.repo, item: row.id },
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                    <span data-copy-content className="font-mono text-base font-semibold text-link">{row.planTitle}</span>
                    <span data-copy-content className="text-base font-semibold text-gray-100">{row.title}</span>
                    {row.ahead?.unstated?.length > 0 && (
                      <span data-copy-content className="text-base font-medium text-muted">
                        {row.ahead.unstated.join(', ')}
                      </span>
                    )}
                  </div>,
                  'flex min-h-11 min-w-0 flex-1 items-center rounded border border-gray-800 bg-gray-900/40 px-3 py-2 hover:border-gray-600',
                )}
                <QuickCopyButton
                  label={action}
                  ariaLabel={`Copy close prompt for ${row.planId}/${row.id}`}
                  accent={hue}
                  getText={() => buildCloseAheadPrompt({
                    repo: row.repo,
                    planId: row.planId,
                    itemId: row.id,
                    title: row.title,
                    locale: row.locale,
                    unstated: row.ahead?.unstated || [],
                  })}
                />
              </li>
            )}
          />
        </section>
      ) : null))}

      {triage.slipped?.length > 0 && (
        <section className="space-y-2">
          <h2 style={{ color: HUE.red }} className="text-lg font-semibold">
            Slipped past release ({triage.slipped.length})
          </h2>
          <ul className="space-y-2">
            {triage.slipped.map((row) => (
              <li key={`${row.repo}:${row.id}`}>
                {navLink(
                  { repo: row.repo, item: row.id },
                  <>
                    <span data-copy-content className="font-mono text-base font-semibold text-link">{row.planTitle}</span>
                    <span data-copy-content className="text-base font-semibold text-gray-100">{row.title}</span>
                  </>,
                  'flex min-h-11 flex-wrap items-center gap-3 rounded border border-gray-800 bg-gray-900/40 px-3 py-2 hover:border-gray-600',
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="space-y-2">
        <h2 className="text-lg font-semibold text-gray-100">Projects ({plans.length})</h2>
        <ul className="space-y-2">
          {plans.map((p) => {
            const c = p.counts || {};
            const trainDot = p.train?.health?.level;
            return (
              <li key={p.repo}>
                {navLink(
                  { repo: p.repo },
                  <>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span data-copy-content className="text-lg font-semibold text-gray-100">{p.title}</span>
                        <span data-copy-content className="font-mono text-base font-medium text-muted">{p.repo}</span>
                        {p.format === 'legacy-json' && <OutlinedBadge color={HUE.orange}>JSON</OutlinedBadge>}
                        {trainDot && (
                          <span className="inline-flex items-center gap-1.5 text-base font-medium text-gray-200">
                            <span
                              aria-hidden="true"
                              className="inline-block h-2.5 w-2.5 rounded-full"
                              style={{ background: TRAIN_HEALTH_HUE[trainDot] || NEUTRAL }}
                            />
                            train
                          </span>
                        )}
                      </div>
                      {p.currentPhases?.length > 0 && (
                        <p data-copy-content className="mt-0.5 text-base font-medium text-muted">
                          {p.currentPhases.map((cp) => `${cp.line}: ${cp.phase} (${cp.open})`).join(' · ')}
                        </p>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {c.errors > 0 && <OutlinedBadge color={HUE.red}>{c.errors} err</OutlinedBadge>}
                      {c.waiting > 0 && <OutlinedBadge color={HUE.yellow}>{c.waiting} wait</OutlinedBadge>}
                      {c.aheadReady > 0 && <OutlinedBadge color={HUE.green}>{c.aheadReady} ready</OutlinedBadge>}
                      {c.slipped > 0 && <OutlinedBadge color={HUE.red}>{c.slipped} slipped</OutlinedBadge>}
                      {c.inProgress > 0 && <OutlinedBadge color={HUE.blue}>{c.inProgress} active</OutlinedBadge>}
                      <span data-copy-content className="font-mono text-base font-medium text-gray-200">
                        {c.open} open
                      </span>
                    </div>
                  </>,
                  'flex min-h-11 flex-wrap items-center justify-between gap-3 rounded border border-gray-800 bg-gray-900/40 px-4 py-3 hover:border-gray-600',
                )}
              </li>
            );
          })}
        </ul>
      </section>

      {duplicates.length > 0 && (
        <details className="rounded border border-gray-800 bg-gray-900/40">
          <summary className="flex min-h-11 cursor-pointer items-center px-4 py-2 text-base font-semibold text-muted">
            Secondary checkouts sharing a roadmap id ({duplicates.length})
          </summary>
          <ul className="space-y-1 border-t border-gray-800 p-3">
            {duplicates.map((d) => (
              <li key={d.repo}>
                {navLink(
                  { repo: d.repo },
                  <span data-copy-content className="font-mono text-base font-medium text-link">
                    {d.repo} (duplicate of {d.duplicateOf})
                  </span>,
                  'inline-flex min-h-11 items-center hover:underline',
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

function ProjectPlanView({ repo, detail, route, streamState, onNavigate }) {
  const { plan } = detail;
  const hasAreas = (plan.areas?.length || 0) > 0;
  const activeLens = route.lens && (route.lens !== 'areas' || hasAreas) ? route.lens : 'releases';
  const queryLower = (route.q || '').trim().toLowerCase();

  const selectedItem = useMemo(
    () => (route.item ? plan.items.find((i) => i.id === route.item) || null : null),
    [plan.items, route.item],
  );

  // Escape dismisses the selected item inspector when not typing in an input/select.
  useEffect(() => {
    if (!selectedItem) return undefined;
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      const tag = document.activeElement?.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      e.preventDefault();
      onNavigate({ ...route, item: '' });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectedItem, route, onNavigate]);

  const matchesItem = useCallback((it) => {
    if (route.area && it.area !== route.area) return false;
    if (route.state && it.stateLabel.toLowerCase() !== route.state.toLowerCase()) return false;
    if (!queryLower) return true;
    const hay = [it.id, it.title, it.area, it.kind, it.asked, it.closed?.reason].filter(Boolean).join(' ').toLowerCase();
    return hay.includes(queryLower);
  }, [route.area, route.state, queryLower]);

  const filteredItems = useMemo(() => plan.items.filter(matchesItem), [plan.items, matchesItem]);
  const openFiltered = useMemo(() => filteredItems.filter((i) => !i.closed), [filteredItems]);
  const closedFiltered = useMemo(() => filteredItems.filter((i) => i.closed), [filteredItems]);

  const itemRow = (it, extraMeta = '') => {
    const isSelected = selectedItem?.id === it.id;
    const to = plansHref({ ...route, repo, item: it.id }, BASE);
    return (
      <li key={it.id}>
        <a
          href={to}
          onClick={(e) => {
            if (!plainLinkClick(e)) return;
            e.preventDefault();
            onNavigate({ ...route, repo, item: it.id });
          }}
          className={`flex min-h-11 flex-wrap items-center justify-between gap-2 rounded border px-3 py-2 text-base font-medium ${
            isSelected
              ? 'border-cyan-400 bg-gray-800/50 text-gray-100 ring-1 ring-cyan-400'
              : 'border-gray-800 bg-gray-950 text-gray-100 hover:border-gray-600'
          }`}
        >
          <span data-copy-content className="min-w-0 flex-1 font-medium">{it.title}</span>
          <span className="flex flex-wrap items-center gap-1.5">
            {extraMeta && <span data-copy-content className="text-gray-200">{extraMeta}</span>}
            {it.trainBranches?.length > 0 && <OutlinedBadge color={HUE.blue}>train</OutlinedBadge>}
            <OutlinedBadge color={stateColor(it.stateLabel)} dataCopy>{it.stateLabel}</OutlinedBadge>
          </span>
        </a>
      </li>
    );
  };

  if (plan.status === 'invalid') {
    return (
      <div className="mx-auto max-w-4xl space-y-4 p-4">
        <a
          href={plansHref({}, BASE)}
          onClick={(e) => { if (plainLinkClick(e)) { e.preventDefault(); onNavigate({}); } }}
          className="inline-flex min-h-11 items-center text-base font-medium text-link hover:underline"
        >
          ← All plans
        </a>
        <div className="space-y-3 rounded-lg border border-gray-800 bg-gray-900/40 p-4">
          <h1 data-copy-content className="text-xl font-semibold text-gray-100">{repo}/roadmap.toml</h1>
          <p data-copy-content style={{ color: HUE.red }} className="text-base font-medium">{plan.error}</p>
          <QuickCopyButton
            label="Copy repair prompt"
            ariaLabel={`Copy repair prompt for ${repo}`}
            accent={HUE.red}
            getText={() => buildRepairPlanPrompt({ repo, error: plan.error })}
          />
        </div>
      </div>
    );
  }

  const lenses = [
    ['releases', 'Releases'],
    ...(hasAreas ? [['areas', 'Areas']] : []),
    ['triage', 'Triage'],
    ['retired', `Closed (${closedFiltered.length})`],
  ];

  const unplacedOpen = openFiltered.filter((i) => !i.placements?.length);

  return (
    <div className="mx-auto max-w-7xl space-y-4 p-4">
      <header className="space-y-3 rounded-lg border border-gray-800 bg-gray-900/40 p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <a
              href={plansHref({}, BASE)}
              onClick={(e) => { if (plainLinkClick(e)) { e.preventDefault(); onNavigate({}); } }}
              className="inline-flex min-h-11 items-center text-base font-medium text-link hover:underline"
            >
              ← Plans
            </a>
            <h1 data-copy-content className="text-xl font-semibold text-gray-100">{plan.title}</h1>
            {plan.git?.branch && (
              <span data-copy-content className="font-mono text-base font-medium text-muted">
                {plan.git.branch}{plan.git.head ? `@${plan.git.head}` : ''}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {plan.train && (
              <a
                href={trainsHref(repo, BASE)}
                className="inline-flex min-h-11 items-center gap-2 rounded border border-gray-700 px-3 text-base font-medium text-link hover:bg-gray-800/50"
              >
                <span
                  aria-hidden="true"
                  className="inline-block h-3 w-3 rounded-full"
                  style={{ background: TRAIN_HEALTH_HUE[plan.train.health?.level] || NEUTRAL }}
                />
                Release train
              </a>
            )}
            <OutlinedBadge color={streamState === 'reconnecting' ? HUE.yellow : HUE.green}>
              {streamState === 'reconnecting' ? 'reconnecting' : 'live'}
            </OutlinedBadge>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <nav aria-label="Plan lenses" className="flex flex-wrap gap-1">
            {lenses.map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => onNavigate({ ...route, repo, lens: key })}
                className={`min-h-11 rounded px-3 text-base font-medium ${
                  activeLens === key ? 'bg-gray-700 text-gray-100' : 'text-gray-200 hover:bg-gray-800/50'
                }`}
              >
                {label}
              </button>
            ))}
          </nav>

          <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-2 sm:max-w-md">
            {route.area && (
              <button
                type="button"
                onClick={() => onNavigate({ ...route, area: '' })}
                className="inline-flex min-h-11 items-center rounded border border-gray-700 px-3 text-base font-medium text-gray-100 hover:bg-gray-800/50"
              >
                Area: {route.area} ×
              </button>
            )}
            <label htmlFor="plan-item-filter" className="sr-only">Filter items</label>
            <input
              id="plan-item-filter"
              type="search"
              value={route.q}
              onChange={(e) => onNavigate({ ...route, q: e.target.value }, { replace: true })}
              placeholder="Filter items…"
              className="min-h-11 min-w-0 flex-1 rounded border border-gray-700 bg-gray-900 px-3 text-base font-medium text-gray-100 placeholder:text-muted"
            />
          </div>
        </div>

        {(plan.validation?.errors?.length > 0 || plan.validation?.warnings?.length > 0) && (
          <details className="rounded border border-gray-800 bg-gray-950">
            <summary className="flex min-h-11 cursor-pointer items-center gap-2 px-3 py-2 text-base font-medium text-gray-200">
              {plan.validation.errors.length > 0 && (
                <span style={{ color: HUE.red }}>{plan.validation.errors.length} spec errors</span>
              )}
              {plan.validation.warnings.length > 0 && (
                <span style={{ color: HUE.yellow }}>{plan.validation.warnings.length} warnings</span>
              )}
            </summary>
            <ul className="space-y-1 border-t border-gray-800 p-3 text-base font-medium">
              {plan.validation.errors.map((err, idx) => (
                <li key={`e-${idx}`} data-copy-content style={{ color: HUE.red }}>
                  [rule {err.rule}] {err.message}
                </li>
              ))}
              {plan.validation.warnings.map((w, idx) => (
                <li key={`w-${idx}`} data-copy-content style={{ color: HUE.yellow }}>
                  [rule {w.rule}] {w.message}
                </li>
              ))}
            </ul>
          </details>
        )}
      </header>

      <div className={selectedItem ? 'grid grid-cols-1 gap-4 lg:grid-cols-12' : 'space-y-6'}>
        <div className={`${selectedItem ? 'hidden lg:block lg:col-span-6' : ''} space-y-6`}>
          {activeLens === 'releases' && (
            <>
              {(plan.lines || []).map((line) => {
                const linePhases = (plan.phases || []).filter((p) => p.line === line.id);
                const rollingOpen = line.rolling
                  ? openFiltered.filter((i) => (i.placements || []).some((pl) => pl.line === line.id && !pl.phase))
                  : [];
                if (!linePhases.length && !rollingOpen.length) return null;

                return (
                  <section key={line.id} className="space-y-3">
                    <h2 data-copy-content className="text-lg font-semibold text-gray-100">{line.title}</h2>

                    {line.rolling && rollingOpen.length > 0 && (
                      <div className="space-y-2 rounded-lg border border-gray-800 bg-gray-900/40 p-3">
                        <h3 className="text-base font-semibold text-gray-100">Rolling ({rollingOpen.length} open)</h3>
                        <ul className="space-y-2">{rollingOpen.map((it) => itemRow(it))}</ul>
                      </div>
                    )}

                    <div className="space-y-3">
                      {linePhases.map((ph) => {
                        const inPhase = filteredItems.filter((i) => (i.placements || []).some((pl) => pl.phase === ph.id));
                        const openPhase = inPhase.filter((i) => !i.closed);
                        const donePhase = inPhase.filter((i) => i.closed);
                        if (ph.horizon === 'past' && !openPhase.length && !queryLower) return null;

                        return (
                          <div
                            key={ph.id}
                            className={`space-y-2 rounded-lg border p-3 ${
                              ph.horizon === 'now' ? 'border-cyan-500 bg-gray-900/60' : 'border-gray-800 bg-gray-900/40'
                            }`}
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <h3 data-copy-content className="text-lg font-semibold text-gray-100">{ph.title}</h3>
                              <OutlinedBadge color={ph.horizon === 'now' ? HUE.cyan : NEUTRAL} dataCopy>
                                {ph.horizon} · {openPhase.length} open
                              </OutlinedBadge>
                            </div>
                            {ph.goal && <p data-copy-content className="text-base font-medium text-muted">{ph.goal}</p>}
                            {openPhase.length > 0 && (
                              <ul className="space-y-2">{openPhase.map((it) => itemRow(it))}</ul>
                            )}
                            {donePhase.length > 0 && (
                              <details className="rounded border border-gray-800 bg-gray-950">
                                <summary className="flex min-h-11 cursor-pointer items-center px-3 text-base font-medium text-muted">
                                  Resolved ({donePhase.length})
                                </summary>
                                <ul className="space-y-2 border-t border-gray-800 p-3">
                                  {donePhase.map((it) => itemRow(it))}
                                </ul>
                              </details>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </section>
                );
              })}

              {unplacedOpen.length > 0 && (
                <section className="space-y-3">
                  <h2 className="text-lg font-semibold text-gray-100">Backlog ({unplacedOpen.length} open)</h2>
                  {hasAreas ? (
                    <div className="space-y-2">
                      {[...plan.areas.map((a) => [a.id, a.title]), ['', 'Unassigned']].map(([aid, atitle]) => {
                        const mine = unplacedOpen.filter((i) => (aid ? i.area === aid : !i.area));
                        if (!mine.length) return null;
                        const activeCount = mine.filter((i) => i.stateLabel === 'In progress').length;
                        return (
                          <details key={aid || '__none__'} open={Boolean(queryLower || route.area)} className="rounded-lg border border-gray-800 bg-gray-900/40">
                            <summary className="flex min-h-11 cursor-pointer items-center justify-between px-4 py-2 text-base font-semibold text-gray-100">
                              <span data-copy-content>{atitle}</span>
                              <span data-copy-content className="text-muted">
                                {mine.length} open{activeCount ? ` · ${activeCount} active` : ''}
                              </span>
                            </summary>
                            <div className="border-t border-gray-800 p-3">
                              <CappedList items={mine} cap={12} unit="slices" renderRow={(it) => itemRow(it)} />
                            </div>
                          </details>
                        );
                      })}
                    </div>
                  ) : (
                    <CappedList items={unplacedOpen} cap={15} unit="backlog items" renderRow={(it) => itemRow(it)} />
                  )}
                </section>
              )}
            </>
          )}

          {activeLens === 'areas' && hasAreas && (
            <section className="space-y-3">
              {plan.areas.map((area) => {
                const c = area.counts;
                const slices = openFiltered.filter((i) => i.area === area.id);
                return (
                  <div key={area.id} className="space-y-2 rounded-lg border border-gray-800 bg-gray-900/40 p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => onNavigate({ ...route, area: route.area === area.id ? '' : area.id })}
                        className="inline-flex min-h-11 items-center text-left text-lg font-semibold text-link hover:underline"
                      >
                        <span data-copy-content>{area.title}</span>
                      </button>
                      <div className="flex flex-wrap items-center gap-2">
                        <OutlinedBadge color={c.overLimit > 0 ? HUE.red : HUE.blue}>
                          {c.inProgress}{area.wip ? ` / ${area.wip} WIP` : ' active'}
                        </OutlinedBadge>
                        {c.stale > 0 && <OutlinedBadge color={HUE.yellow}>{c.stale} stale</OutlinedBadge>}
                        {c.shipped > 0 && <OutlinedBadge color={HUE.green}>{c.shipped} shipped</OutlinedBadge>}
                      </div>
                    </div>
                    {area.intent && <p data-copy-content className="text-base font-medium text-muted">{area.intent}</p>}
                    {slices.length > 0 && (
                      <CappedList items={slices} cap={6} unit="slices" renderRow={(it) => itemRow(it)} />
                    )}
                  </div>
                );
              })}
            </section>
          )}

          {activeLens === 'triage' && (
            <div className="space-y-6">
              {[
                ['Waiting on owner', openFiltered.filter((i) => i.waiting_on?.onOwner), HUE.yellow],
                ['Waiting on someone else', openFiltered.filter((i) => i.waiting_on && !i.waiting_on.onOwner), NEUTRAL],
                ['Ready to close', openFiltered.filter((i) => i.ahead?.ready), HUE.green],
                ['Receipts without a result', openFiltered.filter((i) => i.ahead?.unstated.length && !i.ahead.outcome.length), NEUTRAL],
                ['Slipped past release', openFiltered.filter((i) => i.stateLabel === 'Slipped'), HUE.red],
                ['In progress', openFiltered.filter((i) => i.stateLabel === 'In progress'), HUE.blue],
              ].map(([heading, list, hue]) => (list.length > 0 ? (
                <section key={heading} className="space-y-2">
                  <h2 style={{ color: hue }} className="text-lg font-semibold">{heading} ({list.length})</h2>
                  <CappedList items={list} cap={15} renderRow={(it) => itemRow(it)} />
                </section>
              ) : null))}
            </div>
          )}

          {activeLens === 'retired' && (
            <section className="space-y-2">
              {closedFiltered.length > 0 ? (
                <CappedList
                  items={closedFiltered}
                  cap={20}
                  unit="closed items"
                  renderRow={(it) => itemRow(it, it.closed?.at ? String(it.closed.at).slice(0, 10) : '')}
                />
              ) : (
                <p className="text-base font-medium text-muted">No matching closed items.</p>
              )}
            </section>
          )}
        </div>

        {selectedItem && (
          <div className="lg:col-span-6">
            <ItemInspector
              repo={repo}
              plan={plan}
              item={selectedItem}
              onNavigate={(next) => onNavigate({ ...route, ...next })}
              onClose={() => onNavigate({ ...route, item: '' })}
            />
          </div>
        )}
      </div>
    </div>
  );
}

export default function Plans({ isActive }) {
  const { data: portfolio, error: portfolioError, streamState } = usePlansPortfolio(true);
  const [route, setRoute] = useState(() => readPlansRoute(window.location.search));
  const [repoDetail, setRepoDetail] = useState(null);
  const [repoError, setRepoError] = useState(null);

  useEffect(() => {
    const syncFromLocation = () => setRoute(readPlansRoute(window.location.search));
    window.addEventListener('popstate', syncFromLocation);
    return () => window.removeEventListener('popstate', syncFromLocation);
  }, []);

  useEffect(() => {
    if (isActive) setRoute(readPlansRoute(window.location.search));
  }, [isActive]);

  const navigatePlans = useCallback((next, { replace = false } = {}) => {
    const clean = {
      repo: next.repo ?? '',
      item: next.item ?? '',
      lens: next.lens ?? '',
      area: next.area ?? '',
      state: next.state ?? '',
      q: next.q ?? '',
    };
    const url = plansHref(clean, BASE);
    window.history[replace ? 'replaceState' : 'pushState']({ tab: 'plans' }, '', url);
    setRoute(clean);
  }, []);

  // Re-fetch active repository detail on route.repo change or SSE revision bump
  const revision = portfolio?.revision || 0;
  useEffect(() => {
    if (!isActive || !route.repo || isDemoMode) {
      if (!route.repo) {
        setRepoDetail(null);
        setRepoError(null);
      }
      return undefined;
    }
    const controller = new AbortController();
    fetchPlans({ repo: route.repo, signal: controller.signal })
      .then((res) => {
        setRepoDetail(res);
        setRepoError(null);
      })
      .catch((err) => {
        if (err?.name === 'AbortError') return;
        setRepoError(err.message || 'Unable to load plan');
      });
    return () => controller.abort();
  }, [isActive, route.repo, revision]);

  if (!route.repo) {
    if (portfolioError && !portfolio) {
      return (
        <div className="p-6">
          <p style={{ color: HUE.red }} className="text-base font-medium">{portfolioError.message || 'Plans unavailable'}</p>
        </div>
      );
    }
    if (!portfolio) {
      return <div className="p-6 text-base font-medium text-muted">Loading plans…</div>;
    }
    return (
      <div className="h-full overflow-y-auto">
        <PortfolioView data={portfolio} streamState={streamState} onNavigate={navigatePlans} />
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto">
      {repoError && !repoDetail && (
        <div className="space-y-3 p-6">
          <p style={{ color: HUE.red }} className="text-base font-medium">{repoError}</p>
          <button
            type="button"
            onClick={() => navigatePlans({})}
            className="inline-flex min-h-11 items-center rounded border border-gray-700 px-3 text-base font-medium text-link hover:bg-gray-800/50"
          >
            ← Back to all plans
          </button>
        </div>
      )}
      {(!repoDetail || repoDetail.plan?.repo !== route.repo) && !repoError && (
        <div className="p-6 text-base font-medium text-muted">Loading {route.repo}…</div>
      )}
      {repoDetail && repoDetail.plan?.repo === route.repo && (
        <ProjectPlanView
          repo={route.repo}
          detail={repoDetail}
          route={route}
          streamState={streamState}
          onNavigate={navigatePlans}
        />
      )}
    </div>
  );
}
