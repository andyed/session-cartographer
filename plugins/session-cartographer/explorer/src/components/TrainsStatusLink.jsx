import { useEffect, useState } from 'react';
import { fetchTrains } from '../api';
import { NEUTRAL } from '../lib/palette.js';
import { HEALTH_HUE } from './ReleaseTrains.jsx';
import { HEALTH_WORD, healthHeadline, worstHealth } from './release-trains-route.js';

// The index reads a few small files per repository; a minute is often enough
// for a signal whose red threshold is two hours.
const POLL_MS = 60_000;

/**
 * The release train's verdict, on every Explorer page: a dot in the level's
 * colour beside the word "trains". Absent when no repository has a train, so
 * a corpus without one sees no change. With several trains it shows the worst.
 */
export default function TrainsStatusLink({ current, onOpen }) {
  const [trains, setTrains] = useState(null);
  useEffect(() => {
    let timer = null;
    let controller = null;
    const load = () => {
      controller = new AbortController();
      fetchTrains({ signal: controller.signal })
        .then((data) => setTrains(data.trains || []))
        .catch(() => {})
        .finally(() => { timer = setTimeout(load, POLL_MS); });
    };
    load();
    return () => { clearTimeout(timer); controller?.abort(); };
  }, []);
  const worst = worstHealth(trains);
  if (!trains?.length || !worst) return null;
  const level = worst.health.level;
  const label = `Release trains, ${worst.repo}: ${HEALTH_WORD[level]}. ${healthHeadline(worst.health)}`;
  return (
    <button type="button" onClick={() => onOpen(worst.repo)} aria-label={label} title={label} data-health={level}
      className={`inline-flex min-h-11 min-w-11 flex-none items-center justify-center gap-2 rounded px-2 text-sm sm:px-3 sm:text-base ${current ? 'bg-gray-700 text-gray-200' : 'text-gray-300 hover:text-gray-100'}`}>
      <span aria-hidden="true" className="inline-block h-3 w-3 rounded-full" style={{ background: HEALTH_HUE[level] || NEUTRAL }} />
      <span className="hidden sm:inline">trains</span>
    </button>
  );
}
