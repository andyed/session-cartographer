import { useEffect, useState } from 'react';
import { fetchPlans, isDemoMode } from '../api';
import { NEUTRAL } from '../lib/palette.js';
import { PLANS_HEALTH_HUE, PLANS_HEALTH_WORD, plansHealthHeadline } from './plans-route.js';

const BASE = import.meta.env.BASE_URL || '/';
const FALLBACK_POLL_MS = 60_000;

// Shared portfolio store + single SSE connection so `PlansStatusLink` in the
// header and `Plans.jsx` in the main pane share one stream and one snapshot.
const listeners = new Set();
let snapshot = null;
let lastError = null;
let streamState = 'connecting'; // 'live' | 'reconnecting' | 'connecting'
let eventSource = null;
let pollTimer = null;
let inflight = null;

function notify() {
  for (const fn of listeners) fn({ data: snapshot, error: lastError, streamState });
}

export async function refreshPlansPortfolio() {
  if (isDemoMode) return null;
  if (inflight) return inflight;
  inflight = fetchPlans()
    .then((res) => {
      snapshot = res;
      lastError = null;
      notify();
      return res;
    })
    .catch((err) => {
      lastError = err;
      notify();
      return null;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

function startSharedSubscription() {
  if (isDemoMode || eventSource || pollTimer) return;
  void refreshPlansPortfolio();

  if (typeof EventSource !== 'undefined') {
    const es = new EventSource(`${BASE}api/plans/stream`);
    eventSource = es;
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', () => {
        es.close();
        if (eventSource === es) eventSource = null;
      }, { once: true });
    }
    es.onopen = () => {
      streamState = 'live';
      notify();
    };
    es.onmessage = (e) => {
      streamState = 'live';
      try {
        const msg = JSON.parse(e.data);
        if (msg.type === 'plans_changed') {
          void refreshPlansPortfolio();
        } else {
          notify();
        }
      } catch {}
    };
    es.onerror = () => {
      streamState = 'reconnecting';
      notify();
    };
  }

  pollTimer = setInterval(() => {
    void refreshPlansPortfolio();
  }, FALLBACK_POLL_MS);
}

function stopSharedSubscription() {
  if (listeners.size > 0) return;
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

export function usePlansPortfolio(enabled = true) {
  const [state, setState] = useState({ data: snapshot, error: lastError, streamState });

  useEffect(() => {
    if (!enabled || isDemoMode) return undefined;
    listeners.add(setState);
    startSharedSubscription();
    if (snapshot) setState({ data: snapshot, error: lastError, streamState });
    return () => {
      listeners.delete(setState);
      stopSharedSubscription();
    };
  }, [enabled]);

  return state;
}

/**
 * Compact header status link beside `TrainsStatusLink`: preserves the single-row
 * 6-tab bar at 360 px while surfacing portfolio plan health on every Explorer page.
 * Absent when no repository has a roadmap.
 */
export default function PlansStatusLink({ current, onOpen }) {
  const { data } = usePlansPortfolio(!isDemoMode);
  const totalPlans = (data?.plans?.length || 0) + (data?.broken?.length || 0);
  const health = data?.health;
  if (!totalPlans || !health) return null;

  const level = health.level || 'green';
  const headline = plansHealthHeadline(health, data.plans?.length || totalPlans);
  const label = `Roadmaps (${PLANS_HEALTH_WORD[level] || level}): ${headline}`;

  return (
    <button
      type="button"
      onClick={() => onOpen()}
      aria-label={label}
      title={label}
      data-plans-health={level}
      className={`inline-flex min-h-11 min-w-11 flex-none items-center justify-center gap-2 rounded px-2 text-base font-medium ${
        current ? 'bg-gray-700 text-gray-100' : 'text-gray-200 hover:text-gray-100'
      }`}
    >
      <span
        aria-hidden="true"
        className="inline-block h-2.5 w-2.5 rotate-45 rounded-[2px]"
        style={{ background: PLANS_HEALTH_HUE[level] || NEUTRAL }}
      />
      <span className="hidden sm:inline">plans</span>
    </button>
  );
}
