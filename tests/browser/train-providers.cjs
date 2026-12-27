// Built Explorer, real train reader and route, isolated synthetic train files.
// No live provider, corpus, deployment service or external network is used.
const { chromium } = require('@playwright/test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const dist = path.resolve(process.env.CARTOGRAPHER_TEST_DIST || path.join(__dirname, '../../explorer/dist'));
const artifacts = process.env.CARTOGRAPHER_TEST_ARTIFACTS || path.join(os.tmpdir(), 'carto-trains-browser-artifacts');

function write(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
}

(async () => {
  const { createTrainsHandler } = await import('../../explorer/server/trains-route.js');
  const { readTrainState } = await import('../../explorer/server/release-trains.js');
  assert.ok(fs.existsSync(path.join(dist, 'index.html')), 'Build Explorer before the train browser test');
  fs.mkdirSync(artifacts, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-train-test-'));
  const { sessionFlowmap } = await import('../../explorer/server/flowmap.js');
  const composer = '12345678-aaaa-4bbb-8ccc-dddddddddddd';
  const transcript = path.join(root, 'project', 'agent-transcripts', composer, composer + '.jsonl');
  write(transcript, [
    { role: 'user', message: { content: [{ type: 'text', text: '<user_query>Review the ocean renderer</user_query>' }] } },
    { role: 'assistant', message: { content: [
      { type: 'tool_use', name: 'Shell', input: { command: 'npm test --token secret-value' } },
      { type: 'tool_use', name: 'Read', input: { path: '/code/ocean.js' } },
    ] } },
  ].map(row => JSON.stringify(row)).join('\n'));
  const now = Date.now();
  const at = minutes => new Date(now - minutes * 60_000).toISOString();
  const a = 'a'.repeat(40), b = 'b'.repeat(40);
  const git = path.join(root, 'surf', '.git');
  const train = path.join(git, 'release-train');
  const other = path.join(root, 'studio', '.git', 'release-train');
  const staged = { candidate: 'first', state: 'staged', at: at(15), commit: a, members: 'fix/camera' };
  const passed = { commit: a, state: 'passed', updatedAt: at(8) };
  write(path.join(other, 'history.jsonl'), staged);
  write(path.join(other, 'full-gate', a + '.json'), passed);
  write(path.join(train, 'history.jsonl'), staged);
  write(path.join(train, 'full-gate', a + '.json'), passed);
  write(path.join(train, 'done', 'guide.json'), { branch: 'docs/guide', session: 'unknown', state: 'landed', landedAt: at(6) });
  write(path.join(train, 'done', 'camera.json'), { branch: 'fix/camera', session: 'test-cursor', stagedAt: at(15), with: 'camera,launch' });
  write(path.join(train, 'train.log'), 'staged bbbbbbbb -> https://example.test/surf/\n');
  write(path.join(git, 'release-log.jsonl'), { target: 'staging', commit: b, at: at(3) });
  write(path.join(train, 'full-gate', b + '.json'), { commit: b, state: 'failed', updatedAt: at(1) });
  write(path.join(git, 'gate-receipts', 'failed-bbbbbbbb', 'scenarios.tsv'), 'replay\t2\t1\tbigfu\n');
  write(path.join(git, 'gate-receipts', 'failed-bbbbbbbb', 'no-result.txt'), 'replay\n');

  let unavailable = false;
  const trains = createTrainsHandler({ root, readState: repo => readTrainState(repo, { now, tempRoots: [root] }) });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/trains') {
      if (unavailable) { res.writeHead(503); res.end(); return; }
      return trains(req, res);
    }
    if (url.pathname === '/api/flowmap' && url.searchParams.get('session_id') === composer) {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ path: transcript, ...sessionFlowmap(transcript) }));
      return;
    }
    if (url.pathname.startsWith('/api/')) { res.writeHead(404); res.end(); return; }
    const requested = path.resolve(dist, '.' + url.pathname);
    if (!requested.startsWith(dist + path.sep) && requested !== dist) { res.writeHead(403); res.end(); return; }
    const file = fs.existsSync(requested) && fs.statSync(requested).isFile() ? requested : path.join(dist, 'index.html');
    res.setHeader('Content-Type', file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : file.endsWith('.svg') ? 'image/svg+xml' : 'text/html');
    res.end(fs.readFileSync(file));
  });
  let browser, page;
  const errors = [];
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    browser = await chromium.launch({ headless: true, executablePath: chromium.executablePath() });
    const context = await browser.newContext({ viewport: { width: 1200, height: 900 }, reducedMotion: 'reduce', hasTouch: true });
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(6000);
    await page.clock.install();
    await page.goto(origin + '/trains?repo=surf');
    const gate = page.locator('[data-full-gate]');
    const header = page.locator('button[data-health]');
    const status = page.locator('[role="status"][data-health]');
    const button = name => page.getByRole('button', { name, exact: true });
    await gate.waitFor();
    assert.match(await gate.innerText(), /bbbbbbbb/);
    assert.match(await gate.innerText(), /inconclusive: replay/);
    assert.doesNotMatch(await gate.innerText(), /Production may take/);
    assert.equal(await header.getAttribute('data-health'), 'amber');
    assert.match(await status.innerText(), /records disagree/);
    assert.equal(await page.locator('[href*="session=unknown"]').count(), 0);
    assert.equal(await page.locator('[href*="session=test-cursor"]').count(), 1);
    assert.equal(await page.getByText('No train has run.').count(), 0);
    await button('surf').click();
    assert.equal(await gate.count(), 1, 'Reselecting the open train keeps the detail visible');
    await page.screenshot({ path: path.join(artifacts, 'train-repaired.png') });
    await button('studio').focus();
    await page.keyboard.press('Enter');
    await gate.getByText(/Production eligibility is unverified/).waitFor();
    assert.equal(await status.getAttribute('data-health'), 'green');
    await page.goBack();
    await gate.getByText(/inconclusive: replay/).waitFor();

    unavailable = true;
    await page.clock.fastForward(61_000);
    await page.getByText(/503/).first().waitFor();
    await header.waitFor({ state: 'detached' });
    await gate.waitFor({ state: 'detached' });
    assert.equal(await status.count(), 0);
    assert.doesNotMatch(await page.title(), /needs attention|shipping/);

    // After a retry a newer train waits for an older full gate. The progress
    // and scenario strip belong to A while the headline still describes B.
    write(path.join(train, 'history.jsonl'), [staged, { ...staged, candidate: 'second', commit: b, at: at(3) }].map(r => JSON.stringify(r)).join('\n'));
    write(path.join(train, 'full-gate', a + '.json'), { commit: a, state: 'running', pid: process.pid, queuedAt: at(14) });
    write(path.join(train, 'full-gate', b + '.json'), { commit: b, state: 'queued', queuedAt: at(2) });
    // Job changes are atomic renames in the real producer. Advance the
    // directory mtime for this fixture's in-place replacements too.
    fs.utimesSync(path.join(train, 'full-gate'), new Date(now + 10000), new Date(now + 10000));
    write(path.join(git, 'gate-receipts', '.active-gate'), process.pid + ' aaaaaaaa ' + at(12) + ' mav-aaaaaaaa-1-Test');
    write(path.join(root, 'mav-gate.Test', 'plan'), 'bigfu\n2\nbigfu\nlaunch\ncamera\n');
    write(path.join(root, 'mav-gate.Test', 'sc-launch.tsv'), 'launch\t1\t0\tbigfu\n');
    unavailable = false;
    await page.clock.fastForward(61_000);
    await gate.getByText(/Production waits for bbbbbbbb/).waitFor();
    await gate.getByText('1/2', { exact: true }).waitFor();
    await page.getByText('Full gate · aaaaaaaa', { exact: true }).waitFor();
    assert.equal(await header.getAttribute('data-health'), 'green');
    assert.match(await status.innerText(), /full gate is waiting/);
    await page.setViewportSize({ width: 360, height: 780 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    await page.setViewportSize({ width: 390, height: 844 });
    await button('surf').tap();
    assert.equal(await gate.count(), 1);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    await page.screenshot({ path: path.join(artifacts, 'train-repaired-mobile.png') });
    await page.setViewportSize({ width: 1200, height: 900 });
    await page.goto(origin + '/flow?session=' + composer);
    await page.getByText(/Action order/).waitFor();
    const step = page.getByRole('slider', { name: 'Action in the session' });
    assert.equal(await step.inputValue(), '3000');
    assert.equal(await button('Live').count(), 0);
    assert.doesNotMatch(await page.locator('.session-map').innerText(), /secret-value|1970|0 failed/);
    await page.screenshot({ path: path.join(artifacts, 'grok-flow.png') });
    await step.press('ArrowLeft');
    await page.getByText(/Action 2 of 3/).waitFor();
    assert.deepEqual(errors, []);
    console.log('PASS: train source mismatch, gate evidence, unresolved sessions, reselect, keyboard/back, stale refresh, retry, older progress and 390px touch layout and Grok sequence scrubbing.');
  } catch (error) {
    await page?.screenshot({ path: path.join(artifacts, 'train-browser-failure.png') }).catch(() => {});
    throw error;
  } finally {
    await browser?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
