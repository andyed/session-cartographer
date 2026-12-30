/**
 * Links an agent hands to a person. Two ways they fail silently: an address
 * the Explorer's own parser drops (it opens the default view), and a link to
 * something that is not there. So every address is read back with the route
 * modules that own the grammar, and the server is driven against a stub
 * Explorer that has some targets and lacks others.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { linkPath, explorerBases } from '../../scripts/explorer-links.js';
import { parseMemoryRoute } from '../../explorer/src/components/memory-route.js';
import { readMapRoute, MAP_PATH } from '../../explorer/src/components/session-map.js';
import { isTrainsUrl, readTrainsRepo } from '../../explorer/src/components/release-trains-route.js';
import { isPlansUrl, readPlansRoute } from '../../explorer/src/components/plans-route.js';
import { STATIONS } from '../../explorer/shared/flowmap/setup.js';
import { NO_INDEXER_ROOT, OFFLINE_INDEX_ENV } from './helpers/offline-index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SID = '1b500773-a32f-44bd-841c-25e04b0e8748';
const OTHER = '2c611884-b43f-45ce-952d-36f15c1f9859';
const CALL = 'call-20261230T004824-mcp62612-1';
const SHA = 'abc1234def'.padEnd(40, '0');
const at = (kind, target) => new URL(linkPath[kind](target), 'http://localhost:2527');

test('every address is one the Explorer reads back as the same target', () => {
  const file = '/Users/x/dev/a repo/src/a&b (1).js';
  const memory = (kind, target) => {
    const url = at(kind, target);
    assert.equal(url.pathname, '/memory');
    return parseMemoryRoute(url.search);
  };
  assert.equal(memory('session', { session: SID }).session, SID);
  const diff = memory('diff', { session: SID, file });
  assert.deepEqual([diff.session, diff.file, diff.review], [SID, file, 'changes']);
  assert.equal(memory('file', { session: SID, file }).review, 'file');
  const recall = memory('recall', { call: CALL });
  assert.deepEqual([recall.surface, recall.call], ['recall', CALL]);

  // Includes a day that is 23 hours long where clocks change.
  for (const day of ['2026-12-28', '2026-03-08']) {
    const route = memory('day', { day });
    assert.deepEqual([route.surface, route.day, route.routeError], ['day', day, null]);
    assert.equal(new Date(route.from).getHours(), 0);
    assert.equal(new Date(route.through).getHours(), 0);
  }

  const web = at('web', { session: SID });
  assert.match(web.pathname, MAP_PATH);
  const map = readMapRoute(web.search);
  assert.deepEqual([map.session, map.station], [SID, 'web']);
  assert.ok(STATIONS.some((station) => station.id === 'web'), 'the Flow map still has this station');

  const train = at('train', { repo: 'mavericks' });
  assert.ok(isTrainsUrl(train.pathname, train.search));
  assert.equal(readTrainsRepo(train.search), 'mavericks');
  assert.equal(linkPath.train({}), '/trains');

  const plan = at('plan', { repo: 'roadmaip', item: 'validate' });
  assert.ok(isPlansUrl(plan.pathname, plan.search));
  assert.deepEqual([readPlansRoute(plan.search).repo, readPlansRoute(plan.search).item], ['roadmaip', 'validate']);
  assert.equal(linkPath.plan({}), '/plans');

  const talk = at('conversation', { session: SID, words: 'a & b' });
  assert.equal(talk.pathname, `/session/${SID}`);
  assert.equal(talk.searchParams.get('highlight'), 'a & b');
  assert.equal(at('search', { words: 'x y', project: 'p' }).search, '?q=x+y&project=p');
});

test('links say localhost while requests go to the bound address', () => {
  assert.deepEqual(explorerBases({}), { link: 'http://localhost:2527', request: 'http://127.0.0.1:2527' });
  assert.deepEqual(explorerBases({ CARTOGRAPHER_EXPLORER_URL: 'http://127.0.0.1:9000/' }),
    { link: 'http://localhost:9000', request: 'http://127.0.0.1:9000' });
});

test('no document or skill hands a person a 127.0.0.1 Explorer link', () => {
  const files = ['README.md', 'docs/RELEASE_INSTALL.md', 'docs/EXPLORER_SPEC.md', 'docs/PERMALINK_SPEC.md', 'docs/RELEASE_TRAINS.md', 'docs/PLANS.md',
    ...['carto', 'standup', 'wrapup', 'remember'].map((name) => `plugins/session-cartographer/skills/${name}/SKILL.md`)];
  for (const file of files) {
    const bad = fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n')
      .filter((line) => line.includes('http://127.0.0.1:2527') && !line.includes('curl'));
    assert.deepEqual(bad, [], file);
  }
});

/** The Explorer endpoints the tools ask, for one known session. */
async function withStub(corpus, fn, { slowFile = false } = {}) {
  const asked = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    asked.push(url.pathname + url.search);
    const reply = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const known = [SID, OTHER].includes(url.searchParams.get('session_id') || url.searchParams.get('session'));
    switch (url.pathname) {
      case '/api/health': return reply(200, { logs: { sources: { changelog: { path: `${corpus.replace(/\\/g, '/')}/changelog.jsonl` } } } });
      case '/api/transcript': return known ? reply(200, { messages: [{ text: 'We settled on "two rings" for the map' }] }) : reply(404, {});
      case '/api/memory/session': return reply(404, {});
      case '/api/flowmap': return !known ? reply(404, {}) : reply(200, { actions: url.searchParams.get('session_id') === SID
        ? [{ station: 'web' }, { station: 'shell' }, { station: 'web', agentId: 'a1' }] : [{ station: 'shell' }] });
      case '/api/memory/file': return slowFile ? reply(503, {})
        : url.searchParams.get('path') === '/dev/a (1).js' ? reply(200, {}) : reply(404, { error: 'File is not recorded as edited.' });
      case '/api/memory/recall/call': return reply(url.searchParams.get('call') === CALL ? 200 : 404, {});
      // Meaning-based search answers any words, so results alone prove nothing.
      case '/api/search': return reply(200, { results: [{ summary: url.searchParams.get('q') === SHA ? `Commit ${SHA}: fix` : 'something similar' }] });
      case '/api/trains': return reply(url.searchParams.get('repo') === 'nope' ? 404 : 200, {});
      case '/api/plans': return url.searchParams.get('repo') === 'nope'
        ? reply(404, {})
        : reply(200, { plan: { items: [{ id: 'validate' }] } });
      default: return reply(404, {});
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try { return await fn(server.address().port, asked); } finally { server.closeAllConnections(); server.close(); }
}

async function withMcp({ port, dev, env = {} }, fn) {
  const clean = { ...process.env };
  for (const key of Object.keys(clean)) if (/^(CARTOGRAPHER_|CLAUDE|CODEX|CURSOR_|ANTIGRAVITY_|HERMES_)/.test(key)) delete clean[key];
  const none = path.join(dev, 'none');
  const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'cartographer-mcp.js')], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...clean, ...OFFLINE_INDEX_ENV, CARTOGRAPHER_INDEXER: path.join(NO_INDEXER_ROOT, 'scripts', 'index-event.sh'), CARTOGRAPHER_DEV_DIR: dev, CARTOGRAPHER_EXPLORER_URL: `http://127.0.0.1:${port}`, CARTOGRAPHER_SEMANTIC: '0',
      CARTOGRAPHER_TURBO: '0', CARTOGRAPHER_CONFIG: path.join(dev, 'no-config.json'), CARTOGRAPHER_TURBO_STATE_DIR: path.join(dev, 'turbo'),
      CARTOGRAPHER_TRANSCRIPTS_DIR: none, CARTOGRAPHER_CLAUDE_TRANSCRIPTS_DIR: none, CARTOGRAPHER_CODEX_TRANSCRIPTS_DIR: none,
      CARTOGRAPHER_CODEX_ARCHIVED_DIR: none, CARTOGRAPHER_ANTIGRAVITY_TRANSCRIPTS_DIR: none, CLAUDE_CONFIG_DIR: none, CODEX_HOME: none,
      CARTOGRAPHER_GRAPH: path.join(dev, 'graph.json'), TMPDIR_BASE: dev, ...env },
  });
  const waiting = new Map();
  readline.createInterface({ input: child.stdout }).on('line', (line) => { const m = JSON.parse(line); waiting.get(m.id)?.(m); });
  let next = 0;
  const request = (method, params) => new Promise((resolve) => {
    const id = ++next; waiting.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'link-test', version: '0' } });
  const call = async (name, args) => {
    const { result } = await request('tools/call', { name, arguments: args });
    return { text: result.content[0].text, isError: result.isError === true };
  };
  try { return await fn(call); } finally {
    child.stdin.end(); await new Promise((resolve) => child.once('close', resolve));
  }
}

function corpus() {
  const dev = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-links-'));
  const rows = [
    { event_id: 'evt-commit', timestamp: new Date(Date.now() - 86_400_000).toISOString(), type: 'git_commit', provider: 'claude', project: 'p', session_id: SID, summary: `Commit ${SHA}: zzlinkqq fix` },
    ...Array.from({ length: 9 }, (_, i) => ({ event_id: `evt-fill${i}`, timestamp: '2026-01-06T00:00:00Z', type: 'tool_bash', provider: 'claude', project: 'p', session_id: OTHER, summary: `Ran: filler ${i}` })),
  ];
  fs.writeFileSync(path.join(dev, 'changelog.jsonl'), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  fs.writeFileSync(path.join(dev, 'research-log.jsonl'), `${JSON.stringify({ event_id: 'evt-web', timestamp: '2026-01-05T00:00:00Z', type: 'search', provider: 'claude', project: 'p', session: SID, query: 'zzwebqq pricing' })}\n`);
  for (const name of ['session-milestones.jsonl', 'tool-use-log.jsonl']) fs.writeFileSync(path.join(dev, name), '');
  return dev;
}

const linkIn = (text) => text.match(/^\[(.+?)\]\((\S+)\)$/m);

test('show links what exists, refuses what does not, and defaults to the calling session', async () => {
  const dev = corpus();
  try {
    await withStub(dev, (port) => withMcp({ port, dev, env: { CLAUDE_CODE_SESSION_ID: SID } }, async (show) => {
      const good = async (args) => {
        const { text, isError } = await show('show', args);
        assert.equal(isError, false, text);
        const [, label, href] = linkIn(text) || assert.fail(text);
        assert.ok(href.startsWith(`http://localhost:${port}/`), href);
        assert.ok(!/[()]/.test(href), 'a bare parenthesis ends a markdown link early');
        return { label, url: new URL(href) };
      };
      const bad = async (args, reason) => {
        const { text, isError } = await show('show', args);
        assert.equal(isError, true, text);
        assert.match(text, reason);
        assert.doesNotMatch(text, /http:/, 'a refusal carries no link');
      };

      const web = await good({ what: 'web' });
      assert.equal(readMapRoute(web.url.search).session, SID);
      assert.match(web.label, /2 network calls/, 'counts the subagent call and not the shell one');
      await bad({ what: 'web', id: OTHER }, /no recorded web searches/);

      const diff = await good({ what: 'diff', file: '/dev/a (1).js' });
      assert.equal(parseMemoryRoute(diff.url.search).file, '/dev/a (1).js');
      await bad({ what: 'diff', file: '/dev/unedited.js' }, /not recorded as edited/);
      await bad({ what: 'diff', file: 'relative.js' }, /absolute path/);

      const talk = await good({ what: 'conversation', query: '"two rings"' });
      assert.equal(talk.url.searchParams.get('highlight'), '"two rings"');
      await bad({ what: 'conversation', query: 'three rings' }, /does not appear/);
      await bad({ what: 'session', id: '99999999-0000-4000-8000-000000000000' }, /no readable session/);

      await good({ what: 'recall', id: CALL });
      await bad({ what: 'recall', id: 'call-gone' }, /No recall/);
      // Search matches whole words, so a short sha has to be expanded first.
      const commit = await good({ what: 'commit', id: 'ABC1234' });
      assert.equal(commit.url.searchParams.get('q'), SHA);
      await bad({ what: 'commit', id: 'fffffff' }, /No recorded event names/);
      await good({ what: 'day', id: '2026-01-05' });
      await bad({ what: 'day', id: '2026-02-30' }, /not a calendar date/);
      await good({ what: 'train', id: 'mavericks' });
      await bad({ what: 'train', id: 'nope' }, /No release train/);
      await good({ what: 'plan', id: 'roadmaip/validate' });
      await bad({ what: 'plan', id: 'roadmaip/missing' }, /has no item/);
      await bad({ what: 'plan', id: 'nope' }, /No roadmap plan/);
      await good({ what: 'search', query: 'zz' });
      await bad({ what: 'search' }, /query is required/);
    }));
  } finally { fs.rmSync(dev, { recursive: true, force: true }); }
});

test('a check that could not finish still links, and says it was not checked', async () => {
  const dev = corpus();
  try {
    await withStub(dev, (port) => withMcp({ port, dev, env: { CLAUDE_CODE_SESSION_ID: SID } }, async (call) => {
      const { text, isError } = await call('show', { what: 'diff', file: '/dev/a.js' });
      assert.equal(isError, false);
      assert.ok(linkIn(text));
      assert.match(text, /was not checked/);
    }), { slowFile: true });
  } finally { fs.rmSync(dev, { recursive: true, force: true }); }
});

test('recall, orient and get link what they served, to the call the ledger recorded', async () => {
  const dev = corpus();
  try {
    await withStub(dev, (port) => withMcp({ port, dev }, async (call) => {
      for (const args of [{ query: 'zzlinkqq' }, { query: 'zzlinkqq', detail: 'expanded' }]) {
        const { text } = await call('recall', args);
        assert.match(text, /evt-commit/, text);
        const href = text.match(/^look: (\S+)/m)?.[1];
        assert.equal(parseMemoryRoute(new URL(href).search).call, text.match(/call_id (call-\S+)/)[1]);
      }
      const none = await call('recall', { query: 'zznothingmatchesthis' });
      assert.doesNotMatch(none.text, /^look:/m, 'nothing served, nothing to look at');

      const { text } = await call('get', { event_ids: ['evt-commit', 'evt-web'] });
      const [commit, web] = [...text.matchAll(/^ {2}look: (\S+)/gm)].map((m) => new URL(m[1]));
      assert.deepEqual([commit.pathname, web.pathname], ['/memory', '/flow'], text);
      assert.equal(readMapRoute(web.search).session, SID, 'research rows name their session in `session`');

      const own = await call('show', { what: 'web' });
      assert.match(own.text, /no session id/, 'a client without identity must say which session');
    }));
  } finally { fs.rmSync(dev, { recursive: true, force: true }); }
});

test('no Explorer, or one reading another corpus, adds no link', async () => {
  const dev = corpus();
  try {
    await withStub('/somewhere/else', async (port) => {
      for (const target of [port, 9]) {
        await withMcp({ port: target, dev }, async (call) => {
          const { text } = await call('recall', { query: 'zzlinkqq' });
          assert.match(text, /evt-commit/);
          assert.doesNotMatch(text, /look:/);
          const show = await call('show', { what: 'session', id: SID });
          assert.ok(show.isError);
          assert.match(show.text, /not answering for this corpus/);
        });
      }
    });
  } finally { fs.rmSync(dev, { recursive: true, force: true }); }
});
