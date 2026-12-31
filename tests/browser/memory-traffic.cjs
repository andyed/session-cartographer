// node tests/browser/memory-traffic.cjs > traffic.json
// Set MEMORY_TRAFFIC_ROOT to run this same probe against another checkout.
// CDP dataLength counts decoded body bytes, including open event streams.
// loadingFinished counts encoded transfers with headers for completed requests only.
// The browser talks to a real Vite host and managed Turbo on private ports.
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { chromium, expect } = require('@playwright/test');

const root = path.resolve(process.env.MEMORY_TRAFFIC_ROOT || path.join(__dirname, '../..'));
const explorer = path.join(root, 'explorer');
const sessions = 55;
// --dense proves recovery beyond the legacy 64 MiB ceiling on a single day.
const dense = process.argv.includes('--dense');
const recordsPerSession = dense ? 1300 : 160;
const idleMs = 12000;

async function port() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const value = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return value;
}

function fixture(log) {
  const now = Date.now();
  const rows = Array.from({ length: sessions * recordsPerSession }, (_, i) => {
    const session = i % sessions;
    return JSON.stringify({
      event_id: 'evt-traffic-' + i, session_id: 'session-traffic-' + session,
      session_title: 'Review project files ' + session, project: 'example-' + (session % 5),
      provider: session % 2 ? 'codex' : 'claude', type: i % 19 ? 'tool_bash' : 'git_commit',
      timestamp: now - (sessions * recordsPerSession - i) * (dense ? 1000 : 8000),
      summary: 'Reviewed change ' + i + ' in module ' + session + '. Checked the recorded output and compared its event identifiers against the previous run. Verified the project and provider match across incoming records, then checked how the grouped activity was displayed.',
    });
  });
  fs.writeFileSync(log, rows.join('\n') + '\n');
}

async function measure(page, origin, log) {
  const client = await page.context().newCDPSession(page);
  await client.send('Network.enable');
  const requests = new Map();
  const report = {};
  let phase, started;
  function begin(name) {
    started = performance.now();
    phase = report[name] = { bodyBytes: 0, completedTransferBytes: 0, routes: {} };
  }
  function route(name) {
    return phase.routes[name] ??= { responses: 0, bodyBytes: 0, completedTransferBytes: 0 };
  }
  client.on('Network.responseReceived', ({ requestId, response }) => {
    const url = new URL(response.url);
    if (url.origin !== origin || !url.pathname.startsWith('/api/')) return;
    requests.set(requestId, url.pathname);
    route(url.pathname).responses++;
  });
  client.on('Network.dataReceived', ({ requestId, dataLength }) => {
    const name = requests.get(requestId);
    if (!name) return;
    phase.bodyBytes += dataLength;
    route(name).bodyBytes += dataLength;
  });
  client.on('Network.loadingFinished', ({ requestId, encodedDataLength }) => {
    const name = requests.get(requestId);
    if (!name) return;
    phase.completedTransferBytes += encodedDataLength;
    route(name).completedTransferBytes += encodedDataLength;
    requests.delete(requestId);
  });
  begin('bootstrap');
  await page.goto(origin + '/memory', { waitUntil: 'domcontentloaded' });
  const results = page.locator('.fw-result-count');
  await expect(results).toHaveText(sessions + ' tasks', { timeout: 30000 });
  await expect(page.locator('.fw-task-row')).toHaveCount(sessions);
  phase.ms = Math.round(performance.now() - started);
  begin('idle');
  await delay(idleMs); // Fixed observation interval, independent of polling strategy.
  await expect(results).toHaveText(sessions + ' tasks');
  phase.ms = Math.round(performance.now() - started);
  begin('append');
  const title = 'Review the new deployment';
  fs.appendFileSync(log, JSON.stringify({
    event_id: 'evt-traffic-new', session_id: 'session-traffic-new', session_title: title,
    timestamp: Date.now(), provider: 'codex', project: 'example-1',
    type: 'tool_bash', summary: 'Reviewed the new deployment.',
  }) + '\n');
  await expect(page.locator('.fw-task-row strong', { hasText: title })).toBeVisible({ timeout: 30000 });
  await expect(results).toHaveText((sessions + 1) + ' tasks');
  await expect(page.locator('.fw-error')).toHaveCount(0);
  phase.ms = Math.round(performance.now() - started);
  return report;
}

(async () => {
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'carto-traffic-')));
  const corpus = path.join(work, 'corpus');
  fs.mkdirSync(corpus);
  const log = path.join(corpus, 'changelog.jsonl');
  const api = await port(), ui = await port();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith('CARTOGRAPHER_') && !['CLAUDE_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CODEX_SESSION_ID', 'CURSOR_CONVERSATION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_AGENT', 'VITE_DEMO'].includes(key)));
  Object.assign(env, {
    CARTOGRAPHER_DEV_DIR: corpus, CARTOGRAPHER_CONFIG: path.join(work, 'config.json'),
    CARTOGRAPHER_TURBO_STATE_DIR: path.join(work, 'turbo'),
    CARTOGRAPHER_API_PORT: String(api), CARTOGRAPHER_TURBO_URL: 'http://127.0.0.1:' + api,
    CARTOGRAPHER_SEMANTIC: '0', CARTOGRAPHER_QDRANT_URL: 'http://127.0.0.1:1',
    CARTOGRAPHER_EMBED_URL: 'http://127.0.0.1:1/v1/embeddings',
    CARTOGRAPHER_CLAUDE_TRANSCRIPTS_DIR: path.join(work, 'claude'),
    CARTOGRAPHER_CODEX_TRANSCRIPTS_DIR: path.join(work, 'codex'),
    CARTOGRAPHER_CODEX_ARCHIVED_DIR: path.join(work, 'archives'),
    CARTOGRAPHER_THUMBNAIL_DIR: path.join(work, 'thumbs'),
  });
  const control = action => execFileSync(process.execPath, [path.join(root, 'scripts/cartographer-turbo.js'), action], { cwd: root, env, timeout: 40000 });
  let browser, vite;
  try {
    fixture(log);
    fs.writeFileSync(env.CARTOGRAPHER_CONFIG, JSON.stringify({ turbo: { enabled: true, url: env.CARTOGRAPHER_TURBO_URL } }));
    control('start');
    let legacyBytes;
    if (dense) {
      const through = Date.now();
      const response = await fetch(env.CARTOGRAPHER_TURBO_URL + '/api/memory/state?from=' + (through - 86400000) + '&through=' + through);
      assert.equal(response.status, 200);
      legacyBytes = 0;
      for await (const chunk of response.body) legacyBytes += chunk.byteLength;
      assert.ok(legacyBytes > 64 * 1024 * 1024, 'the legacy response must exceed the proxy limit');
    }
    vite = spawn(process.execPath, [path.join(explorer, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(ui), '--strictPort'], { cwd: explorer, env, stdio: ['ignore', 'ignore', 'inherit'] });
    const origin = 'http://127.0.0.1:' + ui;
    await expect.poll(async () => fetch(origin).then(r => r.ok, () => false), { timeout: 15000 }).toBe(true);
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const phases = await measure(page, origin, log);
    assert.deepEqual(errors, []);
    if (dense) {
      const state = name => phases[name].routes['/api/memory/state'];
      assert.ok(state('bootstrap').responses > 1);
      assert.ok(state('idle').bodyBytes < 1024);
      assert.ok(state('append').bodyBytes < 8192);
    }
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    const head = git('rev-parse', 'HEAD');
    const dirty = Boolean(git('status', '--porcelain', '--', 'explorer', 'scripts'));
    console.log(JSON.stringify({ head, dirty, sessions, recordsPerSession, idleMs, legacyBytes, phases }, null, 2));
  } finally {
    await browser?.close();
    vite?.kill('SIGTERM');
    control('stop');
    fs.rmSync(work, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
