import { useEffect, useState } from 'react';
import { fetchInternalsOrigins } from '../api';
import { agentColor } from './AgentBadge';

/**
 * Who started recall, per agent and day: the user (/remember or a "did we…"
 * prompt) or the agent on its own. scripts/recall-origin.js owns the rule.
 *
 * One row per agent on a shared y scale, so the rows compare by height. Hook
 * calls and calls with no prompt evidence are counted in the row's totals but
 * not drawn: they answer neither question.
 */

const ROWS = [
  ['claude', 'Claude'],
  ['codex', 'Codex'],
  ['antigravity', 'Antigravity'],
];
const POLL_MS = 3000;
const MAX_POLLS = 60;

const fmt = value => Number(value || 0).toLocaleString();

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
  const pathFor = key => daily
    .map((day, index) => `${index === 0 ? 'M' : 'L'}${x(index).toFixed(1)},${y(day.providers[provider]?.[key] || 0).toFixed(1)}`)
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
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`${label}: ${fmt(totals.asked)} calls you asked for and ${fmt(totals.agent)} the agent chose, by day`}>
        <line x1={padX} x2={width - padX} y1={y(0)} y2={y(0)} className="internals-gridline" />
        <path d={pathFor('agent')} className="internals-origin-agent" />
        <path d={pathFor('asked')} className="internals-origin-asked" style={{ stroke: color }} />
      </svg>
    </div>
  );
}

export default function RecallOrigins({ windowValue }) {
  const { data, error } = useOrigins(windowValue);

  let body;
  if (error) {
    body = <p className="internals-empty">Recall origins are unavailable: {error.message}</p>;
  } else if (!data || data.status === 'scanning') {
    // The scan reports pending files only between batches, so a count here
    // would sit at "all of them" until the batch lands. Name the work instead.
    const what = data?.stage === 'codex_call_evidence' ? `${fmt(data.total)} Codex rollouts` : data?.total ? `${fmt(data.total)} transcripts` : 'transcripts';
    body = (
      <p className="internals-empty" role="status">
        <span className="internals-loader is-inline" aria-hidden="true" />
        Reading {what}
      </p>
    );
  } else {
    const rows = ROWS.filter(([key]) => data.providers.includes(key));
    const max = Math.max(1, ...data.daily.flatMap(day => rows.flatMap(([key]) => [day.providers[key]?.asked || 0, day.providers[key]?.agent || 0])));
    const other = data.totals.other;
    const otherCount = other ? Object.values(other).reduce((sum, n) => sum + n, 0) : 0;
    body = rows.length === 0 ? (
      <p className="internals-empty">No recall calls in this window.</p>
    ) : (
      <div className="internals-origins">
        <div className="internals-legend" aria-hidden="true">
          <span><i className="is-asked" />you asked</span>
          <span><i className="is-agent" />agent chose</span>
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
