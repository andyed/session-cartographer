import { useEffect, useState } from 'react';
import { fetchInternalsOrigins } from '../api';
import { agentColor } from './AgentBadge';

/**
 * Who started recall, per agent and day: the user (/remember or a "did we…"
 * prompt) or the agent on its own. scripts/recall-origin.js owns the rule.
 *
 * One row per agent on a shared y scale, so the rows compare by height. Hook
 * calls and calls with no prompt evidence answer neither question, so they
 * share a third, fainter line: left undrawn, they made Antigravity's row look
 * empty while 188 of its 199 calls sat in the totals (2026-12-09).
 */

const ROWS = [
  ['claude', 'Claude'],
  ['codex', 'Codex'],
  ['antigravity', 'Antigravity'],
  ['cursor', 'Cursor / Grok'],
];
const POLL_MS = 3000;
const MAX_POLLS = 60;

const fmt = value => Number(value || 0).toLocaleString();
const otherOrigins = counts => (counts.hook || 0) + (counts.unknown || 0);

function useOrigins(windowValue) {
  const [state, setState] = useState({ data: null, error: null });
  useEffect(() => {
    const controller = new AbortController();
    let timer = null;
    let polls = 0;
    setState({ data: null, error: null });
    const load = async () => {
      try {
        const data = await fetchInternalsOrigins({ window: windowValue, signal: controller.signal });
        setState({ data, error: null });
        // The server reads transcripts in the background and answers
        // "scanning" until all are read; ask again rather than show part.
        if (data?.status === 'scanning' && ++polls < MAX_POLLS) timer = setTimeout(load, POLL_MS);
      } catch (error) {
        if (!controller.signal.aborted) setState({ data: null, error });
      }
    };
    load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [windowValue]);
  return state;
}

function OriginRow({ label, color, daily, provider, totals, max }) {
  const width = 760;
  const height = 92;
  const padX = 12;
  const padY = 8;
  const x = index => padX + (index / Math.max(daily.length - 1, 1)) * (width - padX * 2);
  const y = value => height - padY - (value / max) * (height - padY * 2);
  const pathFor = valueOf => daily
    .map((day, index) => `${index === 0 ? 'M' : 'L'}${x(index).toFixed(1)},${y(valueOf(day.providers[provider] || {})).toFixed(1)}`)
    .join(' ');
  const hidden = (totals.hook || 0) + (totals.unknown || 0);
  return (
    <div className="internals-origin-row">
      <div className="internals-origin-label">
        <strong style={{ color }}>{label}</strong>
        <span>
          <b style={{ color }}>{fmt(totals.asked)}</b> you asked · <b>{fmt(totals.agent)}</b> agent chose
          {hidden > 0 && <> · {fmt(totals.hook)} hook · {fmt(totals.unknown)} no prompt evidence</>}
        </span>
      </div>
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`${label}: ${fmt(totals.asked)} calls you asked for, ${fmt(totals.agent)} the agent chose and ${fmt(hidden)} from a hook or with no prompt evidence, by day`}>
        <line x1={padX} x2={width - padX} y1={y(0)} y2={y(0)} className="internals-gridline" />
        {hidden > 0 && <path d={pathFor(otherOrigins)} className="internals-origin-other" />}
        <path d={pathFor(day => day.agent || 0)} className="internals-origin-agent" />
        <path d={pathFor(day => day.asked || 0)} className="internals-origin-asked" style={{ stroke: color }} />
      </svg>
    </div>
  );
}

export default function RecallOrigins({ windowValue }) {
  const { data, error } = useOrigins(windowValue);

  let body;
  if (error) {
    body = <p className="internals-empty">Recall origins are unavailable: {error.message}</p>;
  } else if (data?.status === 'incomplete') {
    body = <p className="internals-empty" role="status">Some session records could not be read. Refresh to retry attribution.</p>;
  } else if (!data || data.status === 'scanning') {
    // The scan reports pending files only between batches, so a count here
    // would sit at "all of them" until the batch lands. Name the work instead.
    const what = data?.stage === 'codex_call_evidence' ? `${fmt(data.total)} session records` : data?.total ? `${fmt(data.total)} transcripts` : 'transcripts';
    body = (
      <p className="internals-empty" role="status">
        <span className="internals-loader is-inline" aria-hidden="true" />
        Reading {what}
      </p>
    );
  } else {
    const rows = ROWS.filter(([key]) => data.providers.includes(key));
    const max = Math.max(1, ...data.daily.flatMap(day => rows.flatMap(([key]) => {
      const counts = day.providers[key] || {};
      return [counts.asked || 0, counts.agent || 0, otherOrigins(counts)];
    })));
    const other = data.totals.other;
    const otherCount = other ? Object.values(other).reduce((sum, n) => sum + n, 0) : 0;
    body = rows.length === 0 ? (
      <p className="internals-empty">No recall calls in this window.</p>
    ) : (
      <div className="internals-origins">
        <div className="internals-legend" aria-hidden="true">
          <span><i className="is-asked" />you asked</span>
          <span><i className="is-agent" />agent chose</span>
          <span><i className="is-other-origin" />hook or no prompt evidence</span>
          <span className="internals-origin-scale">peak {fmt(max)} calls a day</span>
        </div>
        {rows.map(([key, label]) => (
          <OriginRow key={key} provider={key} label={label} color={agentColor(key)} daily={data.daily} totals={data.totals[key]} max={max} />
        ))}
        <div className="internals-trace-axis">
          <span>{data.daily[0]?.date}</span>
          <span>{data.daily.at(-1)?.date}</span>
        </div>
        {otherCount > 0 && <p className="internals-caveat">{fmt(otherCount)} calls from other callers (Hermes, the feed, no provider) are not drawn.</p>}
      </div>
    );
  }

  return (
    <section className="internals-section" aria-labelledby="internals-origin-heading">
      <div className="internals-section-heading is-compact">
        <div><p className="internals-kicker">All purposes · by agent</p><h2 id="internals-origin-heading">Who started recall</h2></div>
      </div>
      {body}
    </section>
  );
}
