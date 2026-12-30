// Canonical address grammar, health headlines, plan-hit detection, and copyable
// bounded triage prompt / CLI builders for Explorer `/plans`.
// Shared between React components and Node unit tests.
import { HUE } from '../lib/palette.js';

export const PLANS_PATH = /^\/plans\/?$/;
const REPO_KEY = /^[\w.-]+(?:\/[\w.-]+)?$/;
const ITEM_ID = /^[\w.-]{1,128}$/;
const LENSES = new Set(['releases', 'areas', 'triage', 'retired']);

export const PLANS_HEALTH_HUE = {
  red: HUE.red,
  amber: HUE.yellow,
  blue: HUE.blue,
  green: HUE.green,
};

export const PLANS_HEALTH_WORD = {
  red: 'needs fixes',
  amber: 'needs triage',
  blue: 'in progress',
  green: 'clean',
};

export function isPlansUrl(pathname, search, base = '') {
  const rest = String(pathname || '').slice(base.length);
  if (PLANS_PATH.test(rest)) return true;
  const alias = new URLSearchParams(search || '').get('plans');
  return alias !== null && (alias === '' || REPO_KEY.test(alias));
}

export function readPlansRoute(search) {
  const params = new URLSearchParams(search || '');
  const rawRepo = params.get('repo') || params.get('plans') || '';
  const repo = REPO_KEY.test(rawRepo) && !rawRepo.includes('..') ? rawRepo : '';
  const rawItem = params.get('item') || '';
  const item = ITEM_ID.test(rawItem) ? rawItem : '';
  const rawLens = params.get('lens') || '';
  const lens = LENSES.has(rawLens) ? rawLens : '';
  const area = params.get('area') || '';
  const state = params.get('state') || '';
  const q = params.get('q') || '';
  return { repo, item, lens, area, state, q };
}

export function plansHref({ repo = '', item = '', lens = '', area = '', state = '', q = '' } = {}, base = '/') {
  const root = base.endsWith('/') ? base : `${base}/`;
  const params = new URLSearchParams();
  if (repo) params.set('repo', repo);
  if (item) params.set('item', item);
  if (lens && LENSES.has(lens)) params.set('lens', lens);
  if (area) params.set('area', area);
  if (state) params.set('state', state);
  if (q) params.set('q', q);
  const qs = params.toString();
  return `${root}plans${qs ? `?${qs}` : ''}`;
}

const countWord = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function plansHealthHeadline(health, planCount = 0) {
  if (!health) return '';
  const bits = [];
  if (health.broken) bits.push(`${countWord(health.broken, 'broken file')}`);
  if (health.specErrors) bits.push(`${countWord(health.specErrors, 'spec error')}`);
  if (health.waiting) bits.push(`${health.waiting} waiting on owner`);
  if (health.ahead) bits.push(`${health.ahead} ready to close`);
  if (health.slipped) bits.push(`${health.slipped} slipped`);
  if (!bits.length && health.waitingOther) bits.push(`${health.waitingOther} waiting on someone else`);
  if (!bits.length && health.inProgress) bits.push(`${health.inProgress} in progress`);
  if (!bits.length) bits.push('nothing waiting');
  const prefix = planCount ? `${countWord(planCount, 'plan')}: ` : '';
  return `${prefix}${bits.join(' · ')}`;
}

// Recognize a `plan-*` / `milestone_roadmap_item` corpus event so EventCard and
// Memory navigate directly to `/plans?repo=<project>&item=<id>` instead of
// opening `roadmap.toml` inside TranscriptViewer.
const SUMMARY_HEAD = /\[roadmap:[^\]]*\]\s+([^\s/]+)\/([^\s:(]+)/;

export function eventPlanTarget(event) {
  if (!event || typeof event !== 'object') return null;
  const isPlanEvent = (typeof event.event_id === 'string' && event.event_id.startsWith('plan-'))
    || event.type === 'milestone_roadmap_item'
    || event.milestone === 'roadmap_item';
  if (!isPlanEvent) return null;
  const head = SUMMARY_HEAD.exec(String(event.summary || ''));
  const item = event.roadmap_item || head?.[2] || '';
  const planId = event.roadmap_id || head?.[1] || '';
  const repo = event.project || planId || '';
  if (!repo || !item || !REPO_KEY.test(repo) || !ITEM_ID.test(item)) return null;
  return { repo, planId: planId || repo, item };
}

// ─── Bounded Triage Prompt & CLI Builders ───────────────────────────────────

function roadmapCliPath(repo) {
  return `~/Documents/dev/${repo}/roadmap.toml`;
}

export function buildCliReadCommand({ repo, planId, itemId, notes = false }) {
  const target = planId ? `${planId}/${itemId}` : itemId;
  return `node ~/Documents/dev/roadmaip/src/cli.mjs item ${target} --roadmap ${roadmapCliPath(repo)}${notes ? ' --notes' : ''}`;
}

export function buildAnswerWaitingPrompt({ repo, planId, itemId, title, locale, question, answer = '' }) {
  const span = locale ? ` (${locale}; read only that line range, never the whole file)` : '';
  const cleanAnswer = String(answer || '').trim();
  const decisionLine = cleanAnswer
    ? `Owner answer: "${cleanAnswer}".`
    : 'Owner answer: <fill in decision>.';
  return [
    `In ~/Documents/dev/${repo}, resolve waiting_on for ${planId}/${itemId} ("${title}")${span}.`,
    question ? `Question was: "${question}".` : '',
    decisionLine,
    `Update only the [${`item.${itemId}`}] block in roadmap.toml (record the decision in asked/notes and clear waiting_on), then proceed if unblocked.`,
  ].filter(Boolean).join(' ');
}

export function buildCloseAheadPrompt({ repo, planId, itemId, title, locale, unstated = [] }) {
  const span = locale ? ` (${locale}; edit only that span, never read roadmap.toml whole)` : '';
  const verifyNote = unstated.length
    ? ` Confirm result = "met" on criteria [${unstated.join(', ')}] against current source first.`
    : '';
  const today = new Date().toLocaleDateString('en-CA');
  return `In ~/Documents/dev/${repo}, review and close ${planId}/${itemId} ("${title}")${span}.${verifyNote} Set closed = { resolution = "done", at = ${today}, by = "owner" } and commit with Roadmap-Item: ${planId}/${itemId}.`;
}

export function buildMovePhasePrompt({ repo, planId, itemId, title, locale, action = 'place', targetPhase = '', reason = '' }) {
  const span = locale ? ` (${locale}; edit only that span)` : '';
  const today = new Date().toLocaleDateString('en-CA');
  const why = String(reason || '').trim();
  if (action === 'unplace') {
    return `In ~/Documents/dev/${repo}, move ${planId}/${itemId} ("${title}")${span} back to the unplaced backlog by removing phase/ships.`;
  }
  if (action === 'park') {
    return `In ~/Documents/dev/${repo}, park ${planId}/${itemId} ("${title}")${span} with parked = { reason = ${JSON.stringify(why || 'Parked by owner')}, since = ${today} }.`;
  }
  if (action === 'drop') {
    return `In ~/Documents/dev/${repo}, close ${planId}/${itemId} ("${title}")${span} as dropped: closed = { resolution = "dropped", at = ${today}, by = "owner", reason = ${JSON.stringify(why || 'Decided against by owner')} }.`;
  }
  return `In ~/Documents/dev/${repo}, place ${planId}/${itemId} ("${title}")${span} in phase "${targetPhase}" and commit as docs(roadmap).`;
}

export function buildStartWorkPrompt({ repo, planId, itemId, title, locale }) {
  const readCmd = buildCliReadCommand({ repo, planId, itemId, notes: true });
  return `Work on ${planId}/${itemId} ("${title}") in ~/Documents/dev/${repo}. First run \`${readCmd}\`${locale ? ` (${locale}; never open roadmap.toml whole)` : ''} and \`node ~/Documents/dev/roadmaip/src/cli.mjs retired "${title.slice(0, 48)}" --roadmap ${roadmapCliPath(repo)}\`, implement and verify the done_when criteria, and end commits with \`Roadmap-Item: ${planId}/${itemId}\`.`;
}

export function buildRepairPlanPrompt({ repo, error }) {
  return `In ~/Documents/dev/${repo}, repair roadmap.toml so \`node ~/Documents/dev/roadmaip/src/cli.mjs validate --roadmap ${roadmapCliPath(repo)}\` passes (current error: ${error}). Keep every existing item and authored field intact.`;
}
