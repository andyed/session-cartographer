export const isWrapup = (event) => event.milestone === 'session_wrapup'
  || event.milestone === 'session_end_strategic'
  || event.type === 'session_end_strategic';

// The end of the window a wrapup covered. Since 0.x the skill records
// window.end in the record itself, so coverage reads what the wrapup says it
// covered, not when its row happened to be written. Older wrapups carry no
// window; their own timestamp stands in, and they are counted as legacy.
export function windowEndOf(event) {
  const recorded = Date.parse(event.window?.end);
  if (Number.isFinite(recorded)) return { ms: recorded, legacy: false };
  const fallback = Date.parse(event.timestamp);
  return { ms: Number.isFinite(fallback) ? fallback : 0, legacy: true };
}
