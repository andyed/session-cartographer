// The /trains route's address grammar and the formatting the view shares with
// its tests. Canonical link: /trains?repo=<name>. `?trains=<name>` on any
// Explorer path is accepted as an alias, because it is the short form agents
// reach for first.
export const TRAINS_PATH = /^\/trains\/?$/;
const REPO = /^[\w.-]{1,128}$/;

/** The repo a URL asks for, or '' for the index. */
export function readTrainsRepo(search) {
  const params = new URLSearchParams(search || '');
  const repo = params.get('repo') || params.get('trains') || '';
  return REPO.test(repo) ? repo : '';
}

/** Does this URL open the trains view? */
export function isTrainsUrl(pathname, search, base = '') {
  const rest = pathname.slice(base.length);
  if (TRAINS_PATH.test(rest)) return true;
  return REPO.test(new URLSearchParams(search || '').get('trains') || '');
}

export function trainsHref(repo, base = '/') {
  const root = base.endsWith('/') ? base : `${base}/`;
  return repo ? `${root}trains?repo=${encodeURIComponent(repo)}` : `${root}trains`;
}

/** 2309939 → "38m 30s"; hours above 90 minutes. */
export function formatDuration(msValue) {
  if (!Number.isFinite(msValue) || msValue < 0) return '—';
  const s = Math.round(msValue / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 90) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

/** "12 min ago", against `now`. */
export function formatAgo(iso, now = Date.now()) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const d = Math.max(0, now - t);
  const m = Math.round(d / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 6) / 10;
  if (h < 36) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}

/**
 * Where an elapsed time sits against the typical staged train: before the
 * p25, inside the usual band, past the p75, or past the slowest seen.
 */
export function elapsedVerdict(elapsedMs, typical) {
  if (!Number.isFinite(elapsedMs) || !typical) return null;
  if (elapsedMs > typical.maxMs) return 'slower than any staged train';
  if (elapsedMs > typical.p75Ms) return 'running long';
  if (elapsedMs >= typical.p25Ms) return 'in the usual window';
  return 'early';
}

/** Short sha, or '' when absent. */
export const short = (sha) => (typeof sha === 'string' ? sha.slice(0, 8) : '');
