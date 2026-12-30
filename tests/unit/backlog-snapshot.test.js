/**
 * The snapshot tool. What must hold: its numbers are the plans page's numbers,
 * the model reads only the text, and the panel is offered the way MCP Apps
 * hosts look for it.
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
import {
  PANEL_DATA_KEY, PANEL_MIME, PANEL_URI, panelHtml, pickPlan, planSnapshot, portfolioSnapshot, renderText,
} from '../../scripts/backlog-snapshot.js';
import { NO_INDEXER_ROOT, OFFLINE_INDEX_ENV } from './helpers/offline-index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const counts = (open, inProgress, more = {}) => ({ open, inProgress, waiting: 0, waitingOther: 0, aheadReady: 0, unstated: 0, ...more });
const wait = (id, since, question) => ({ repo: 'wave', planId: 'wave', id, title: `Title of ${id}`, waitingOn: { who: 'owner', since, question, onOwner: true } });

const PORTFOLIO = {
  generatedAt: '2026-12-30T12:00:00Z',
  health: { inProgress: 45, waiting: 6, waitingOther: 2, ahead: 1, unstated: 7 },
  plans: [
    { repo: 'wave', id: 'wave', title: 'El Niño Surfer', counts: counts(100, 40) },
    ...Array.from({ length: 11 }, (_, i) => ({ repo: `p${i}`, id: `p${i}`, title: `Plan ${i}`, counts: counts(20 - i, 0) })),
    { repo: 'done', id: 'done', title: 'All closed', counts: counts(0, 0) },
  ],
  broken: [{ repo: 'torn' }],
  triage: { waiting: [
    wait('undated', null, 'When?'), wait('newer', '2026-12-20', 'Newer?'), wait('oldest', '2026-08-01', 'Oldest?'),
    wait('plain', '2026-09-01', ''), wait('a', '2026-12-21', 'A?'), wait('b', '2026-12-22', 'B?'),
  ] },
};
const item = (id, stateLabel, more = {}) => ({ id, title: `Item ${id}`, stateLabel, ...more });
const DETAIL = {
  generatedAt: PORTFOLIO.generatedAt,
  summary: { counts: counts(4, 2, { waiting: 1, waitingOther: 1 }) },
  plan: {
    repo: 'wave', id: 'wave', title: 'El Niño Surfer', areas: [{ id: 'look', title: 'Water look' }],
    items: [
      item('older', 'In progress', { area: 'look', lastActivityAt: '2026-12-01' }),
      item('latest', 'In progress', { area: 'look', lastActivityAt: '2026-12-29' }),
      item('mine', 'Waiting', { waiting_on: { who: 'owner', since: '2026-12-02', question: 'Mine?', onOwner: true } }),
      item('theirs', 'Waiting', { waiting_on: { who: 'Apple', question: 'Theirs?', onOwner: false } }),
      item('gone', 'Closed: done', { closed: { resolution: 'done' }, area: 'look' }),
    ],
  },
};

test('the portfolio keeps the page\'s numbers and folds the rest without losing any', () => {
  const snap = portfolioSnapshot(PORTFOLIO);
  const all = PORTFOLIO.plans.reduce((n, p) => n + p.counts.open, 0);
  assert.deepEqual(snap.totals, { open: all, inProgress: 45, waiting: 6, waitingOther: 2, ready: 1, unstated: 7 });
  assert.equal(snap.bars.rows[0].repo, 'wave');
  assert.equal(snap.bars.rows.reduce((n, r) => n + r.open, 0) + snap.bars.rest.open, all, 'shown and folded rows add up');
  assert.equal(snap.bars.rows.length + snap.bars.rest.count, 12, 'a plan with nothing open has no bar');
  assert.deepEqual(snap.waiting.rows.map((r) => r.id), ['oldest', 'plain', 'newer', 'a']);
  assert.equal(snap.waiting.more, 2, 'the undated question is counted, not dropped');

  const text = renderText(snap, 'http://localhost:2527/plans');
  assert.match(text, /6 waiting on the owner · 2 waiting on someone else · 1 ready to close · 7 with receipts that state no result/);
  assert.match(text, /wave\/plain \(2026-09-01\): Title of plain/, 'a question left blank falls back to the title');
  assert.match(text, /unreadable: torn/);
  assert.match(text, /^look: http:\/\/localhost:2527\/plans$/m);
});

test('one project lists its own areas, its owner\'s questions and its latest work', () => {
  const snap = planSnapshot(DETAIL);
  assert.deepEqual(snap.bars.rows, [
    { name: 'No area', open: 2, inProgress: 0 }, { name: 'Water look', open: 2, inProgress: 2 },
  ]);
  assert.deepEqual(snap.waiting.rows.map((r) => r.id), ['mine'], 'not the one Apple owes');
  assert.deepEqual(snap.active.rows.map((r) => r.id), ['latest', 'older']);
  const single = planSnapshot({ ...DETAIL, plan: { ...DETAIL.plan, items: DETAIL.plan.items.filter((i) => i.area) } });
  assert.deepEqual(single.bars.rows, [], 'one area would repeat the totals');
});

test('a project is found by repository, id or title words, and a miss names the choices', () => {
  assert.equal(pickPlan(PORTFOLIO.plans, 'el nino').plan.repo, 'wave', 'accents and case do not matter');
  assert.equal(pickPlan(PORTFOLIO.plans, 'p1').plan.repo, 'p1', 'an exact name beats p10');
  assert.match(pickPlan(PORTFOLIO.plans, 'plan').error, /matches p0, p1/);
  assert.match(pickPlan(PORTFOLIO.plans, 'zzz').error, /no roadmap matches "zzz".*wave/);
});

test('the panel page is self-contained', () => {
  const html = panelHtml();
  assert.ok(html.includes(`'${PANEL_DATA_KEY}'`), 'reads the key the server writes');
  assert.doesNotMatch(html, /<(?:script|link|img)[^>]+(?:src|href)=|https?:\/\//, 'loads nothing');
  assert.doesNotMatch(html, /innerHTML|insertAdjacentHTML|document\.write/, 'plan text goes in as text');
});

async function withServer(clientInfo, capabilities, fn, { up = true } = {}) {
  const dev = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-snapshot-'));
  const stub = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const reply = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/api/health') return reply(200, { logs: { sources: { changelog: { path: `${up ? dev.replace(/\\/g, '/') : '/elsewhere'}/changelog.jsonl` } } } });
    if (url.pathname !== '/api/plans') return reply(404, {});
    return url.searchParams.get('repo') === 'wave' ? reply(200, DETAIL) : reply(200, PORTFOLIO);
  });
  await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CARTOGRAPHER_|CLAUDE|CODEX|CURSOR_|ANTIGRAVITY_|HERMES_)/.test(key)));
  const child = spawn(process.execPath, [path.join(ROOT, 'scripts/cartographer-mcp.js')], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...env, ...OFFLINE_INDEX_ENV, CARTOGRAPHER_INDEXER: path.join(NO_INDEXER_ROOT, 'scripts', 'index-event.sh'), CARTOGRAPHER_DEV_DIR: dev, CARTOGRAPHER_TURBO: '0', CARTOGRAPHER_SEMANTIC: '0', CARTOGRAPHER_EXPLORER_URL: `http://127.0.0.1:${stub.address().port}` },
  });
  const pending = new Map();
  readline.createInterface({ input: child.stdout }).on('line', (line) => { const m = JSON.parse(line); pending.get(m.id)?.(m); });
  let next = 0;
  const request = (method, params) => new Promise((resolve) => {
    const id = ++next; pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  try {
    const init = await request('initialize', { protocolVersion: '2025-06-18', capabilities, clientInfo });
    await fn({ request, init: init.result, snapshot: async (args = {}) => (await request('tools/call', { name: 'snapshot', arguments: args })).result });
  } finally {
    child.stdin.end(); await new Promise((resolve) => child.once('close', resolve));
    stub.closeAllConnections(); stub.close(); fs.rmSync(dev, { recursive: true, force: true });
  }
}

test('the panel is offered where MCP Apps hosts look, and its data stays out of the text', async () => {
  await withServer({ name: 'claude-code', version: '0' }, {}, async ({ request, init, snapshot }) => {
    assert.ok(init.capabilities.resources, 'a host reads the panel as a resource');
    const { result: { tools } } = await request('tools/list', {});
    assert.equal(tools.find((t) => t.name === 'snapshot')._meta.ui.resourceUri, PANEL_URI);
    assert.deepEqual((await request('resources/list', {})).result.resources.map((r) => r.uri), [PANEL_URI]);
    const [page] = (await request('resources/read', { uri: PANEL_URI })).result.contents;
    assert.deepEqual([page.uri, page.mimeType, page.text], [PANEL_URI, PANEL_MIME, panelHtml()]);
    assert.equal((await request('resources/read', { uri: 'ui://session-cartographer/../x' })).error.code, -32002);

    const all = await snapshot();
    assert.equal(all.structuredContent, undefined, 'clients hand structuredContent to the model');
    assert.equal(all.content.length, 1);
    assert.equal(all._meta[PANEL_DATA_KEY].totals.waiting, 6);
    assert.match(all._meta[PANEL_DATA_KEY].page, /^http:\/\/localhost:\d+\/plans$/);
    const one = await snapshot({ project: 'EL NINO' });
    assert.match(one.content[0].text, /^look: http:\/\/localhost:\d+\/plans\?repo=wave$/m);
    const miss = await snapshot({ project: 'zzz' });
    assert.equal(miss.isError, true);
  });
});

test('a client not known to keep _meta from its model gets the same text and nothing else', async () => {
  let claude; let codex;
  await withServer({ name: 'claude-code' }, {}, async ({ snapshot }) => { claude = await snapshot(); });
  await withServer({ name: 'codex-mcp-client' }, {}, async ({ snapshot }) => { codex = await snapshot(); });
  const samePort = (text) => text.replace(/localhost:\d+/, 'localhost');
  assert.equal(codex._meta, undefined);
  assert.equal(samePort(codex.content[0].text), samePort(claude.content[0].text));
  await withServer({ name: 'other' }, { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: [PANEL_MIME] } } },
    async ({ snapshot }) => { assert.ok((await snapshot())._meta, 'a client that announces panels gets one'); });
});

test('with no Explorer for this corpus it says so', async () => {
  await withServer({ name: 'claude-code' }, {}, async ({ snapshot }) => {
    const reply = await snapshot();
    assert.equal(reply.isError, true);
    assert.match(reply.content[0].text, /Explorer is not answering/);
  }, { up: false });
});
