/**
 * explorer-links.js — links into the Explorer that an agent hands to a person.
 *
 * Agents rarely linked to the Explorer because each had to load a skill and
 * assemble the address by hand (roadmap: explorer-links-from-tools). These are
 * the addresses, built in one place, plus the checks that a target exists:
 * the Memory page answers an address it cannot use with its default view, so
 * an unchecked link can look right and show the wrong thing.
 *
 * The grammar belongs to the Explorer (explorer/src/components/memory-route.js,
 * session-map.js, release-trains-route.js); tests/unit/explorer-links.test.js
 * parses every address built here with those modules.
 */

// Links say `localhost`: the Claude desktop app makes a link of https or
// http://localhost, not of a 127.0.0.1 address. Requests go to 127.0.0.1,
// the only address the Explorer binds; `localhost` can resolve to ::1.
const DEFAULT_LINK_BASE = 'http://localhost:2527';
const DEFAULT_REQUEST_BASE = 'http://127.0.0.1:2527';
const HEALTH_TIMEOUT_MS = 800;
const HEALTH_GOOD_FOR_MS = 60_000;
const CHECK_TIMEOUT_MS = 15_000;

export const SESSION_ID = /^[\w-]{1,256}$/;

/** CARTOGRAPHER_EXPLORER_URL moves both, for another port or a test host. */
export function explorerBases(env = process.env) {
  const custom = String(env.CARTOGRAPHER_EXPLORER_URL || '').trim().replace(/\/+$/, '');
  if (!custom) return { link: DEFAULT_LINK_BASE, request: DEFAULT_REQUEST_BASE };
  return { link: custom.replace('//127.0.0.1', '//localhost'), request: custom.replace('//localhost', '//127.0.0.1') };
}

const query = (pairs) => new URLSearchParams(pairs.filter(([, value]) => value)).toString();

/** Local midnights around a calendar day, so a shared day link carries its interval. */
function dayBounds(day) {
  const [y, m, d] = day.split('-').map(Number);
  return { from: new Date(y, m - 1, d).toISOString(), through: new Date(y, m - 1, d + 1).toISOString() };
}

/** Paths only; explorerBases() supplies the host. */
export const linkPath = {
  session: ({ session }) => `/memory?${query([['session', session]])}`,
  conversation: ({ session, words }) => `/session/${encodeURIComponent(session)}?${query([['reader', 'conversation'], ['highlight', words]])}`,
  // The Flow map's Network station: searches and page reads, subagents
  // included, each row opening that call in the conversation.
  web: ({ session }) => `/flow?${query([['session', session], ['station', 'web']])}`,
  file: ({ session, file }) => `/memory?${query([['session', session], ['file', file], ['review', 'file']])}`,
  diff: ({ session, file }) => `/memory?${query([['session', session], ['file', file], ['review', 'changes']])}`,
  recall: ({ call }) => `/memory?${query([['surface', 'recall'], ['call', call]])}`,
  search: ({ words, project }) => `/?${query([['q', words], ['project', project]])}`,
  day: ({ day }) => {
    const { from, through } = dayBounds(day);
    return `/memory?${query([['from', from], ['through', through], ['surface', 'day'], ['day', day]])}`;
  },
  train: ({ repo }) => `/trains?${query([['repo', repo]])}`.replace(/\?$/, ''),
  plan: ({ repo, item }) => `/plans?${query([['repo', repo], ['item', item]])}`.replace(/\?$/, ''),
};

/**
 * Is an Explorer up, and is it reading this corpus? A link into an Explorer
 * serving other logs opens a page without the thing it names.
 */
export function createExplorer({ env = process.env, devDir, fetchImpl = fetch, now = Date.now } = {}) {
  const bases = explorerBases(env);
  let health = null;

  async function getJson(path, { timeoutMs = CHECK_TIMEOUT_MS, signal } = {}) {
    const limit = AbortSignal.timeout(timeoutMs);
    try {
      const response = await fetchImpl(bases.request + path, {
        signal: signal ? AbortSignal.any([signal, limit]) : limit,
        headers: { accept: 'application/json' },
      });
      let body = null;
      try { body = await response.json(); } catch {}
      return { status: response.status, body };
    } catch {
      return { status: 0, body: null };
    }
  }

  async function isUp() {
    if (health && now() - health.at < HEALTH_GOOD_FOR_MS) return health.up;
    const { status, body } = await getJson('/api/health', { timeoutMs: HEALTH_TIMEOUT_MS });
    const changelog = body?.logs?.sources?.changelog?.path;
    const up = status === 200 && typeof changelog === 'string'
      && (!devDir || changelog.replace(/\\/g, '/') === `${devDir.replace(/\\/g, '/').replace(/\/+$/, '')}/changelog.jsonl`);
    // Only a yes is kept: an Explorer that was starting should be found next call.
    health = up ? { up, at: now() } : null;
    return up;
  }

  return { getJson, isUp, url: (kind, target) => bases.link + linkPath[kind](target) };
}

const fail = (text) => ({ error: text });
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const shortId = (id) => String(id).slice(0, 8);
const basename = (file) => file.split('/').pop();

/** A slow or broken check is not evidence of absence: link, and say it was not checked. */
function unchecked(status) {
  return status === 0 || status === 429 || status >= 500;
}

/**
 * Check one target and describe it: { label, note? } or { error }.
 * Each check asks the endpoint the page itself will ask.
 */
export async function checkTarget(explorer, kind, target, { signal } = {}) {
  const get = (path) => explorer.getJson(path, { signal });
  const notChecked = (label) => ({ label, note: 'The Explorer did not answer in time, so this target was not checked.' });
  const sid = target.session && encodeURIComponent(target.session);

  switch (kind) {
    case 'session':
    case 'conversation': {
      const label = `${kind === 'session' ? 'Session' : 'Conversation'} ${shortId(target.session)}`;
      const { status, body } = await get(`/api/transcript?session_id=${sid}`);
      if (status === 404 && kind === 'session') {
        // Hermes sessions have no transcript file but do have Memory evidence.
        const memory = await get(`/api/memory/session?session=${sid}&hours=24`);
        if (memory.status === 200) return { label };
        if (unchecked(memory.status)) return notChecked(label);
      }
      if (unchecked(status)) return notChecked(label);
      if (status !== 200) return fail(`The Explorer has no readable session ${target.session}.`);
      if (kind === 'conversation' && target.words) {
        const text = JSON.stringify(body?.messages ?? '').toLowerCase();
        // Compared in JSON form, so quotes in the words match quotes in the messages.
        if (!text.includes(JSON.stringify(target.words).slice(1, -1).toLowerCase())) {
          return fail(`"${target.words}" does not appear in session ${shortId(target.session)}. Pass exact words from the conversation.`);
        }
        return { label: `${label}, at “${target.words}”` };
      }
      return { label };
    }
    case 'web': {
      const label = `Web research in session ${shortId(target.session)}`;
      const { status, body } = await get(`/api/flowmap?session_id=${sid}`);
      if (unchecked(status)) return notChecked(label);
      if (status !== 200) return fail(`The Explorer has no readable session ${target.session}.`);
      const calls = (body?.actions || []).filter((action) => action.station === 'web');
      if (!calls.length) return fail(`Session ${shortId(target.session)} has no recorded web searches or page reads.`);
      return { label: `${label} (${plural(calls.length, 'network call')})` };
    }
    case 'file':
    case 'diff': {
      const label = kind === 'diff' ? `Changes to ${basename(target.file)}` : basename(target.file);
      const { status, body } = await get(`/api/memory/file?session=${sid}&path=${encodeURIComponent(target.file)}`);
      if (unchecked(status)) return notChecked(label);
      if (status !== 200) return fail(`${target.file}: ${body?.error || 'the Explorer cannot open this file.'} (session ${shortId(target.session)})`);
      return { label };
    }
    case 'recall': {
      const { status } = await get(`/api/memory/recall/call?call=${encodeURIComponent(target.call)}`);
      if (unchecked(status)) return notChecked('Recalled information');
      if (status !== 200) return fail(`No recall with call_id ${target.call} is recorded.`);
      return { label: 'Recalled information' };
    }
    case 'commit':
    case 'search': {
      const label = kind === 'commit' ? `Commit ${target.words.slice(0, 8)}` : `Search for “${target.words}”`;
      const { status, body } = await get(`/api/search?${query([['q', target.words], ['project', target.project], ['limit', '20']])}`);
      if (unchecked(status)) return notChecked(label);
      if (status !== 200) return fail(`The Explorer could not run that search: ${body?.error || `HTTP ${status}`}`);
      const results = body?.results || [];
      // Meaning-based results come back for any words, so a commit has to be named by one.
      const found = kind === 'commit' ? results.some((row) => JSON.stringify(row).toLowerCase().includes(target.words)) : results.length > 0;
      if (!found) return fail(kind === 'commit' ? `No recorded event names commit ${target.words}.` : `Nothing recorded matches “${target.words}”.`);
      return { label };
    }
    case 'train': {
      const { status } = await get(`/api/trains?${query([['repo', target.repo]])}`);
      const label = target.repo ? `Release train for ${target.repo}` : 'Release trains';
      if (unchecked(status)) return notChecked(label);
      return status === 200 ? { label } : fail(`No release train found for ${target.repo || 'any repository'}.`);
    }
    case 'plan': {
      const label = target.item ? `Roadmap item ${target.repo}/${target.item}` : target.repo ? `Roadmap for ${target.repo}` : 'Roadmaps';
      const { status, body } = await get(`/api/plans?${query([['repo', target.repo]])}`);
      if (unchecked(status)) return notChecked(label);
      if (status !== 200) return fail(`No roadmap plan found for ${target.repo || 'any repository'}.`);
      if (target.item && !(body?.plan?.items || []).some((it) => it.id === target.item)) {
        return fail(`Roadmap ${target.repo} has no item ${target.item}.`);
      }
      return { label };
    }
    // The day digest takes about 10 s to build and every past day has a page.
    default: return { label: `Work on ${target.day}` };
  }
}
