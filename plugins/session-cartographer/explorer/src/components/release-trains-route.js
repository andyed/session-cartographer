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

const plural = (n, one, many = `${one}es`) => `${n} ${n === 1 ? one : many}`;

/** The level's word, for the header link, the tab title and screen readers. */
export const HEALTH_WORD = { red: 'not shipping', amber: 'needs attention', green: 'shipping' };

/** One sentence answering "is the train doing its job?", from `health` in the contract. */
export function healthHeadline(h) {
  if (!h) return '';
  switch (h.code) {
    case 'unavailable': return 'Train status unavailable';
    case 'no-history': return 'No train result recorded yet';
    case 'staging-disputed': return 'Staging records disagree. Check the deployed build';
    case 'full-gate-missing': return 'No full gate result or pending job found for staging';
    case 'worker-stopped': return 'The full gate worker stopped with a newer job queued';
    case 'stuck': return !h.queued ? 'The train stopped before finishing' : `${plural(h.queued, 'branch')} queued and no train is running`;
    case 'stale': return `Nothing has reached staging for ${formatDuration(h.sinceStagedMs)}`;
    case 'failing': return `The last ${h.misses} trains did not stage`;
    case 'last-missed': return h.active ? 'The last train did not stage; another is out' : 'The last train did not stage';
    case 'full-gate-failed': return 'The full gate failed on what staging serves; production cannot take it';
    case 'full-gate-stopped': return 'The full gate stopped on what staging serves before it finished';
    case 'held': return `${plural(h.held, 'branch')} held`;
    case 'duplicates': return `${plural(h.duplicates, 'branch')} queued twice`;
    case 'moving': return h.active ? 'A train is out; the last one staged' : 'Branches are queued; the last train staged';
    case 'idle':
      if (h.fullGate === 'queued' || h.fullGate === 'waiting') return 'The last train staged. Its full gate is waiting';
      if (h.fullGate === 'running') return 'The last train staged. Its full gate is running';
      return 'Nothing waiting; the last train staged';
    default: return 'Train status unavailable';
  }
}

/** The facts behind the headline: the run of trains that missed, then what waits. Empty counts are left out. */
export function healthDetail(h) {
  if (!h) return '';
  const parts = [];
  const missed = (h.recentStates || []).slice(0, h.misses);
  if (missed.length) {
    const on = h.lastFailed?.length ? ` (${h.lastFailed.slice(0, 3).join(', ')}${h.lastFailed.length > 3 ? `, ${h.lastFailed.length - 3} more` : ''})` : '';
    parts.push(`Last ${missed.length === 1 ? 'train' : `${missed.length} trains`}: ${missed[0]}${on}${missed.length > 1 ? `, ${missed.slice(1).join(', ')}` : ''}`);
  }
  if (h.fullGateFailed?.length) parts.push(`Full gate failed on ${h.fullGateFailed.slice(0, 3).join(', ')}${h.fullGateFailed.length > 3 ? `, ${h.fullGateFailed.length - 3} more` : ''}`);
  if (h.held) parts.push(`${h.held} held`);
  if (h.queued) parts.push(`${h.queued} queued`);
  if (h.riding) parts.push(`${h.riding} riding`);
  if (h.duplicates && h.code !== 'duplicates') parts.push(`${h.duplicates} queued twice`);
  return parts.join(' · ');
}

/** The worst level among several trains: red over amber over green. */
export function worstHealth(list) {
  const rank = { red: 3, amber: 2, green: 1 };
  let worst = null;
  for (const t of list || []) if (t?.health && (!worst || rank[t.health.level] > rank[worst.health.level])) worst = t;
  return worst;
}

/** What a group of held branches has in common, in words. */
export function heldGroupLabel(g) {
  const on = g.failed?.length ? ` on ${g.failed.slice(0, 3).join(', ')}${g.failed.length > 3 ? ` and ${g.failed.length - 3} more` : ''}` : '';
  const when = g.startedAt ? new Date(g.startedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
  switch (g.kind) {
    case 'gate-failed': return `Rode the ${when} train, which failed its gate${on}`;
    case 'gate-alone': return `Failed the gate riding alone${on}`;
    case 'gate-could-not-run': return 'The gate could not run twice';
    case 'staging-checks-failed': return g.alone ? 'Failed the build, the smoke check or its own tests riding alone' : `Rode the ${when} train, which failed the build, the smoke check or its riders' tests`;
    case 'staging-checks-could-not-run': return 'Staging checks could not finish twice';
    case 'conflict': return 'Conflicts with the train; needs a merge';
    case 'check-failed': return 'Unit tests failed before boarding';
    default: return g.reason || 'Held';
  }
}

/** What the train is doing now, from `current.json`'s state. Unknown states pass through. */
export function trainStateLabel(state) {
  switch (state) {
    case 'gating': return 'Gating';
    case 'merging': return 'Merging';
    case 'staging': return 'Building and checking for staging';
    default: return state || '';
  }
}

/** Describe the recorded job. Only the producer can authorize promotion. */
export function fullGateHeadline(job, now = Date.now()) {
  if (!job) return '';
  const sha = short(job.commit);
  const ago = job.updatedAt ? ` ${formatAgo(job.updatedAt, now)}` : '';
  const stopped = (job.state === 'running' || job.state === 'waiting') && job.alive === false;
  if (stopped) return `Production may not take ${sha}: its full gate stopped without a result`;
  switch (job.state) {
    case 'passed': return `Full gate passed for ${sha}${ago}. ${job.evidence?.kind === 'receipt' ? 'Verify the current tree receipt before promotion.' : 'No matching commit receipt found. Production eligibility is unverified.'}`;
    case 'failed': return `Production may not take ${sha}: the full gate failed${ago}`;
    case 'running': return `Production waits for ${sha}: the full gate is running`;
    case 'waiting': case 'queued': return `Production waits for ${sha}: the full gate has not started`;
    case 'superseded': return `No full gate ran on ${sha}: a later staged commit covers it`;
    default: return `Full gate for ${sha}: ${job.state || 'unknown'}`;
  }
}

/** What failed, from the gate's own evidence; the job's reason when the evidence names nothing. */
export function fullGateFailure(job) {
  if (job?.state !== 'failed') return '';
  const ev = job.evidence;
  const parts = [];
  if (ev?.unit?.state === 'failed') parts.push(ev.unit.fail != null ? `${ev.unit.fail} unit fail` : `unit ${ev.unit.reason || 'failed'}`);
  if (ev?.failedScenarios?.length) parts.push(`failed: ${ev.failedScenarios.join(', ')}`);
  if (ev?.timedOut?.length) parts.push(`timed out: ${ev.timedOut.join(', ')}`);
  if (ev?.unstable?.length) parts.push(`inconsistent: ${ev.unstable.join(', ')}`);
  if (ev?.inconclusive?.length) parts.push(`inconclusive: ${ev.inconclusive.join(', ')}`);
  if (ev?.skippedScenarios) parts.push(`${ev.skippedScenarios} skipped`);
  return parts.join(' · ') || job.detail || '';
}
