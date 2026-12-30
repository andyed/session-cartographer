// The snapshot panel inside a stand-in MCP Apps host: a page that frames it,
// answers its handshake and sends the tool result, as the desktop app does.
// Checks text contrast (8:1), 44px targets, no sideways scroll, what each
// button sends, and that plan text cannot become markup.
//   node tests/browser/backlog-snapshot.cjs [screenshot-dir]
const { chromium } = require('@playwright/test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const out = process.argv[2];
const PAGE = 'http://localhost:2527/plans';
const row = (repo, id, question, since) => ({ repo, ref: `${repo}/${id}`, id, title: `Title of ${id}`, question, since });

const ALL = {
  scope: 'all', title: 'Backlog', plans: 27, broken: ['torn'], at: '2026-12-30T12:00:00Z', by: 'project', page: PAGE,
  totals: { open: 1514, inProgress: 587, waiting: 23, waitingOther: 4, ready: 2, unstated: 65 },
  bars: { rows: [
    { name: 'MAVERICKS — El Niño 11.26', repo: 'mavericks', open: 502, inProgress: 270 },
    { name: 'Icemelt 2040', repo: 'icemelt', open: 150, inProgress: 76 },
    { name: 'Psychodeli+', repo: 'psychodeli', open: 146, inProgress: 9 },
    { name: 'A plan whose title is far too long to fit in a narrow column', repo: 'long', open: 12, inProgress: 12 },
    { name: 'Untouched', repo: 'untouched', open: 3, inProgress: 0 },
  ], rest: { count: 19, open: 380 } },
  waiting: { rows: [
    row('psychodeli', 'audio-testbed-repo', 'Where does the line fall: evidence ships, interpretation stays?', '2026-08-29'),
    row('evil', 'markup', '<img src=x onerror="window.pwned=1"><b>bold</b>', ''),
  ], more: 19 },
  active: { rows: [], more: 0 },
};
const ONE = {
  ...ALL, scope: 'project', title: 'Session Cartographer', repo: 'session-cartographer', plans: 1, broken: [], by: 'area',
  bars: { rows: [{ name: 'Recall', open: 9, inProgress: 4 }, { name: 'No area', open: 5, inProgress: 0 }], rest: { count: 0, open: 0 } },
  waiting: { rows: [], more: 0 },
  active: { rows: [{ repo: 'session-cartographer', id: 'archival-recall', title: 'Archival recall is buried by recency weighting', last: '2026-12-29' }], more: 20 },
};

const HOST = `<!doctype html><body style="margin:0"><iframe id="view" sandbox="allow-scripts" style="border:0;width:100%;height:10px"></iframe><script>
  window.sent = []; window.refuse = false;
  const frame = document.getElementById('view');
  addEventListener('message', ({ data, source }) => {
    if (source !== frame.contentWindow) return;
    window.sent.push(data);
    const answer = (result) => source.postMessage({ jsonrpc: '2.0', id: data.id, result }, '*');
    if (data.method === 'ui/initialize') answer({ protocolVersion: '2026-01-26', hostCapabilities: {}, hostInfo: { name: 'stub', version: '0' }, hostContext: { theme: window.theme } });
    else if (data.method === 'ui/notifications/initialized') { source.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: { arguments: {} } }, '*'); source.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: window.result }, '*'); }
    else if (data.method === 'ui/notifications/size-changed') frame.style.height = data.params.height + 'px';
    else if (data.id !== undefined) answer(window.refuse ? { isError: true } : {});
  });
</script>`;

/** Lowest text contrast in the panel, each colour against the ground under it. */
const audit = () => {
  const rgb = (value) => value.match(/[\d.]+/g).map(Number);
  const light = ([r, g, b]) => [r, g, b].map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
    .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  const ground = (node) => { for (let n = node; n; n = n.parentElement) { const c = rgb(getComputedStyle(n).backgroundColor); if ((c[3] ?? 1) === 1) return c; } return [255, 255, 255]; };
  const ratios = [];
  // A hovered button's ground, which no resting element shows.
  const probe = document.createElement('i'); probe.style.background = 'var(--hover)'; document.body.append(probe);
  const hover = light(rgb(getComputedStyle(probe).backgroundColor)); probe.remove();
  for (const node of document.querySelectorAll('main *')) {
    if (![...node.childNodes].some((c) => c.nodeType === 3 && c.data.trim())) continue;
    const [a, b] = [light(rgb(getComputedStyle(node).color)), light(ground(node))].sort((x, y) => y - x);
    if (node.closest('button')) { const [x, y] = [light(rgb(getComputedStyle(node).color)), hover].sort((m, n) => n - m); ratios.push([(x + 0.05) / (y + 0.05), `hovered ${node.textContent.slice(0, 40)}`]); }
    ratios.push([(a + 0.05) / (b + 0.05), node.textContent.slice(0, 40)]);
  }
  ratios.sort((a, b) => a[0] - b[0]);
  return {
    lowest: ratios[0], texts: ratios.length,
    small: [...document.querySelectorAll('button')].filter((b) => { const r = b.getBoundingClientRect(); return r.width < 43.5 || r.height < 43.5; }).map((b) => b.textContent),
    sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    marks: getComputedStyle(document.querySelector('.track i') || document.body).backgroundColor,
  };
};

(async () => {
  const html = fs.readFileSync(path.join(root, 'scripts/backlog-snapshot-panel.html'), 'utf8');
  const browser = await chromium.launch();
  const errors = [];
  const open = async ({ theme = 'light', width = 720, result }) => {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    page.setDefaultTimeout(8000);
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    await page.setContent(HOST);
    await page.evaluate(({ theme, result, html }) => { window.theme = theme; window.result = result; document.getElementById('view').srcdoc = html; }, { theme, result, html });
    const view = page.frameLocator('#view');
    await view.locator('main > *').first().waitFor();
    await page.waitForFunction(() => window.sent.some((m) => m.method === 'ui/notifications/size-changed' && m.params.height > 20));
    return { page, view, frame: page.frames()[1] };
  };
  const sentBy = (page, method) => page.evaluate((m) => window.sent.filter((x) => x.method === m).map((x) => x.params), method);
  const meta = (data) => ({ content: [{ type: 'text', text: 'text version' }], _meta: { 'session-cartographer/snapshot': data } });

  for (const theme of ['light', 'dark']) for (const width of [720, 340]) for (const [name, data] of [['all', ALL], ['one', ONE]]) {
    const { page, view, frame } = await open({ theme, width, result: meta(data) });
    const seen = await frame.evaluate(audit);
    assert.ok(seen.lowest[0] >= 8, `${theme} ${width} ${name}: ${seen.lowest}`);
    assert.deepEqual(seen.small, [], `${theme} ${width} ${name}: targets under 44px`);
    assert.equal(seen.sideways, false, `${theme} ${width} ${name} scrolls sideways`);
    assert.equal(await view.getByText('text version').count(), 0);
    if (out) { fs.mkdirSync(out, { recursive: true }); await page.screenshot({ path: path.join(out, `${name}-${theme}-${width}.png`), fullPage: true }); }
    console.log(`ok ${name} ${theme} ${width}: lowest contrast ${seen.lowest[0].toFixed(2)} over ${seen.texts} texts`);
    await page.close();
  }

  const { page, view, frame } = await open({ result: meta(ALL) });
  await view.getByRole('button', { name: 'Decide psychodeli/audio-testbed-repo' }).click();
  await page.waitForFunction(() => window.sent.some((m) => m.method === 'ui/message'));
  assert.deepEqual(await sentBy(page, 'ui/message'), [{ role: 'user', content: [{ type: 'text', text: 'Help me decide psychodeli/audio-testbed-repo: Where does the line fall: evidence ships, interpretation stays?' }] }]);
  await view.getByRole('button', { name: 'Icemelt 2040' }).click();
  await view.getByRole('button', { name: 'Open plans' }).click();
  await page.waitForFunction(() => window.sent.filter((m) => m.method === 'ui/open-link').length === 2);
  assert.deepEqual(await sentBy(page, 'ui/open-link'), [{ url: `${PAGE}?repo=icemelt` }, { url: PAGE }]);
  assert.equal(await frame.evaluate(() => window.pwned), undefined);
  assert.equal(await view.locator('main img, main b').count(), 0, 'plan text stays text');
  await page.evaluate(() => { window.refuse = true; });
  await view.getByRole('button', { name: 'Decide evil/markup' }).click();
  await view.getByRole('status').getByText('decide evil/markup').waitFor();
  console.log('ok buttons');

  const failed = await open({ result: { isError: true, content: [{ type: 'text', text: 'snapshot: the Explorer is not answering' }] } });
  await failed.view.getByText('the Explorer is not answering').waitFor();
  assert.ok((await failed.frame.evaluate(audit)).lowest[0] >= 8);
  console.log('ok text fallback');

  assert.deepEqual(errors, []);
  await browser.close();
})().catch((error) => { console.error(error); process.exit(1); });
