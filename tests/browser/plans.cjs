// End-to-end browser verification for `/plans` against an isolated corpus and
// synthetic repositories on disposable loopback ports (never touching :2527).
// Verifies:
//   - Single-row 6-tab bar + TrainsStatusLink + PlansStatusLink at 360px and 390px
//   - >= 8:1 text contrast, >= 16px / weight >= 500 typography, >= 44x44px targets
//   - <= 5% excess repeated interface copy (tests/browser/helpers/repeated-copy.cjs)
//   - Live SSE update on roadmap.toml edit preserving open <details> and TriagePills draft input
//   - Cross-route round-trips from /trains RoadmapChips and Search plan-* EventCard
const { chromium } = require('@playwright/test');
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { captureCopy, writeCopyReport } = require('./helpers/repeated-copy.cjs');

const root = path.resolve(__dirname, '../..');
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort() {
  const server = net.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const value = server.address().port;
  await new Promise((r) => server.close(r));
  return value;
}

function write(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
}

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

async function auditVisualGates(page, stateName) {
  const issues = await page.evaluate(() => {
    const parseRgba = (str) => {
      const m = String(str || '').match(/[\d.]+/g);
      if (!m || m.length < 3) return [0, 0, 0, 0];
      return [Number(m[0]), Number(m[1]), Number(m[2]), m.length >= 4 ? Number(m[3]) : 1];
    };
    const composite = (fg, bg) => {
      const a = fg[3];
      if (a >= 1) return [fg[0], fg[1], fg[2], 1];
      if (a <= 0) return bg;
      const outA = a + bg[3] * (1 - a);
      return [
        (fg[0] * a + bg[0] * bg[3] * (1 - a)) / outA,
        (fg[1] * a + bg[1] * bg[3] * (1 - a)) / outA,
        (fg[2] * a + bg[2] * bg[3] * (1 - a)) / outA,
        outA,
      ];
    };
    const effectiveBg = (node) => {
      const layers = [];
      let cur = node;
      while (cur && cur !== document.documentElement) {
        const rgba = parseRgba(getComputedStyle(cur).backgroundColor);
        if (rgba[3] > 0) layers.push(rgba);
        if (rgba[3] >= 1) break;
        cur = cur.parentElement;
      }
      let bg = [10, 10, 15, 1]; // body #0a0a0f
      for (let i = layers.length - 1; i >= 0; i--) {
        bg = composite(layers[i], bg);
      }
      return bg;
    };
    const lum = ([r, g, b]) => {
      const chan = [r, g, b].map((v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * chan[0] + 0.7152 * chan[1] + 0.0722 * chan[2];
    };
    const ratio = (c1, c2) => {
      const [hi, lo] = [lum(c1), lum(c2)].sort((a, b) => b - a);
      return (hi + 0.05) / (lo + 0.05);
    };

    const scopeRoots = [
      document.querySelector('main'),
      document.querySelector('button[data-plans-health]'),
    ].filter(Boolean);

    const textIssues = [];
    const targetIssues = [];

    for (const scope of scopeRoots) {
      const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
      const checked = new Set();
      for (let n; (n = walker.nextNode());) {
        if (!n.textContent.trim()) continue;
        const el = n.parentElement;
        if (!el || checked.has(el)) continue;
        checked.add(el);
        if (el.closest('script,style,noscript,.sr-only,[aria-hidden="true"],[data-contrast-exempt]')) continue;
        if (!el.checkVisibility({ checkVisibilityCSS: true })) continue;
        const range = document.createRange();
        range.selectNodeContents(n);
        if (![...range.getClientRects()].some((r) => r.width > 0 && r.height > 0)) continue;

        const cs = getComputedStyle(el);
        const fontPx = parseFloat(cs.fontSize);
        const weight = parseInt(cs.fontWeight, 10) || 400;
        const fg = composite(parseRgba(cs.color), effectiveBg(el));
        const bg = effectiveBg(el);
        const cr = ratio(fg, bg);
        const sample = n.textContent.trim().slice(0, 48);

        if (fontPx < 15.9) textIssues.push(`font ${fontPx}px < 16px on "${sample}"`);
        if (weight < 500) textIssues.push(`weight ${weight} < 500 on "${sample}"`);
        if (cr < 8.0) textIssues.push(`contrast ${cr.toFixed(2)}:1 < 8:1 on "${sample}"`);
      }

      const controls = scope.matches('button') ? [scope] : [...scope.querySelectorAll('button,a,summary,input,select')];
      for (const ctrl of controls) {
        if (ctrl.closest('.sr-only,[aria-hidden="true"]')) continue;
        if (!ctrl.checkVisibility({ checkVisibilityCSS: true })) continue;
        const rect = ctrl.getBoundingClientRect();
        if (rect.width < 43.5 || rect.height < 43.5) {
          const label = (ctrl.innerText || ctrl.getAttribute('aria-label') || ctrl.tagName).trim().slice(0, 40);
          targetIssues.push(`target ${Math.round(rect.width)}x${Math.round(rect.height)} < 44x44 on "${label}"`);
        }
      }
    }

    return { textIssues, targetIssues };
  });

  assert.deepEqual(issues.textIssues, [], `${stateName} typography/contrast issues`);
  assert.deepEqual(issues.targetIssues, [], `${stateName} touch-target issues`);
}

(async () => {
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'carto-plans-browser-')));
  const artifacts = process.env.CARTOGRAPHER_TEST_ARTIFACTS || path.join(os.tmpdir(), 'carto-plans-browser-artifacts');
  fs.mkdirSync(artifacts, { recursive: true });
  const corpus = path.join(work, 'corpus');
  const transcripts = path.join(work, 'transcripts');
  fs.mkdirSync(corpus, { recursive: true });
  fs.mkdirSync(transcripts, { recursive: true });

  // Repo 1: `alpha` with TOML plan, archive, docs, Git trailers, and a release train
  const alpha = path.join(corpus, 'alpha');
  fs.mkdirSync(alpha, { recursive: true });
  git(alpha, 'init', '-b', 'main');
  write(path.join(alpha, 'docs', 'SPEC.md'), '# Storage Spec\nKeep TOML as the sole authored format.\n');
  const planBody = (extraNote = 'Initial note for decision.') => [
    'schema = 1',
    '',
    '[roadmap]',
    'id = "alpha"',
    'title = "Alpha Studio"',
    'current_phase = "v2"',
    '',
    '[[phase]]',
    'id = "v1"',
    'title = "1.0 Foundation"',
    'horizon = "past"',
    '',
    '[[phase]]',
    'id = "v2"',
    'title = "2.0 Live Desk"',
    'horizon = "now"',
    'goal = "Real-time roadmap visibility in Explorer."',
    '',
    '[[area]]',
    'id = "storage"',
    'title = "Storage Engine"',
    'intent = "Keep plan reads bounded and fast."',
    'wip = 2',
    '',
    '[item.wait-q]',
    'area = "storage"',
    'kind = "decision"',
    'phase = "v2"',
    'title = "Retire legacy JSON fallback"',
    'asked = "Should we drop legacy JSON parsing?"',
    'spec = "docs/SPEC.md"',
    'waiting_on = { who = "owner", since = 2026-12-20, question = "Drop JSON in 2.0?" }',
    `notes = "${extraNote}"`,
    'done_when = [',
    '  { id = "decide", text = "Owner records decision" },',
    ']',
    '',
    '[item.git-wip]',
    'area = "storage"',
    'kind = "feature"',
    'phase = "v2"',
    'title = "Stream plan updates over SSE"',
    'done_when = [',
    '  { id = "sse", text = "Browser updates without reload" },',
    ']',
    '',
    '[item.ready-item]',
    'area = "storage"',
    'kind = "feature"',
    'phase = "v2"',
    'title = "Validate multi-span locales"',
    'done_when = [',
    '  { id = "spans", text = "Multi-span #Lstart-Lend ranges verified" },',
    ']',
    '',
    '[item.slipped-item]',
    'area = "storage"',
    'phase = "v1"',
    'title = "Archive v0 prototypes"',
    '',
  ].join('\n');

  write(path.join(alpha, 'roadmap.toml'), planBody());
  write(path.join(alpha, 'roadmap.archive.toml'), [
    'schema = 1',
    '[item.seed-repo]',
    'area = "storage"',
    'title = "Initialize Alpha repository"',
    'closed = { resolution = "done", at = 2026-11-10, by = "owner" }',
    '',
  ].join('\n'));
  git(alpha, 'add', 'docs/SPEC.md', 'roadmap.toml', 'roadmap.archive.toml');
  git(alpha, 'commit', '-m', 'chore: initial alpha roadmap');

  write(path.join(alpha, 'sse.js'), 'export const sse = true;\n');
  git(alpha, 'add', 'sse.js');
  git(alpha, 'commit', '-m', 'feat: wire SSE stream\n\nRoadmap-Item: alpha/git-wip');

  write(path.join(alpha, 'spans.js'), 'export const spans = true;\n');
  git(alpha, 'add', 'spans.js');
  git(alpha, 'commit', '-m', 'feat: verify spans\n\nRoadmap-Item: ready-item#spans');
  const headSha = git(alpha, 'rev-parse', 'HEAD');

  // Release train in `alpha` with riding branch carrying Roadmap-Item: alpha/git-wip
  const trainDir = path.join(alpha, '.git', 'release-train');
  const nowIso = new Date().toISOString();
  write(path.join(trainDir, 'current.json'), {
    branch: 'release/train-20261230-080000',
    state: 'idle',
    startedAt: nowIso,
    endedAt: nowIso,
    commit: headSha,
    members: '',
  });
  write(path.join(trainDir, 'queue', 'feat__sse.json'), {
    branch: 'feat/sse',
    head: headSha,
    note: 'SSE live plans',
    session: 'sess-alpha-plan',
    at: nowIso,
  });
  write(path.join(trainDir, 'history.jsonl'), JSON.stringify({
    candidate: 'release/train-20261230-070000',
    commit: headSha.replace(/^.{4}/, '0000'),
    state: 'staged',
    at: new Date(Date.now() - 1200_000).toISOString(),
    members: 'chore/init',
  }) + '\n');
  // Branch ref `feat/sse` pointing to headSha, and staging pointing to initial commit so git log range finds Roadmap-Item: alpha/git-wip!
  const firstSha = git(alpha, 'rev-list', '--max-parents=0', 'HEAD');
  git(alpha, 'branch', 'feat/sse', headSha);
  write(path.join(trainDir, 'history.jsonl'), JSON.stringify({
    candidate: 'release/train-20261230-070000',
    commit: firstSha,
    state: 'staged',
    at: new Date(Date.now() - 1200_000).toISOString(),
    members: 'chore/init',
  }) + '\n');
  write(path.join(trainDir, 'train.log'), `staged ${firstSha.slice(0, 8)} -> https://example.test/alpha/\n`);

  // Repo 2: Broken plan file
  write(path.join(corpus, 'broken-stub', 'roadmap.toml'), '# broken stub without [roadmap]\nlegacy = true\n');

  // Corpus events: one `plan-*` milestone row (whose transcript_path is roadmap.toml!) and one session row
  const transcriptPath = path.join(transcripts, 'sess-alpha-plan.jsonl');
  write(transcriptPath, JSON.stringify({
    type: 'user',
    uuid: 'u1',
    sessionId: 'sess-alpha-plan',
    cwd: alpha,
    timestamp: nowIso,
    message: { role: 'user', content: 'Review wait-q storage format' },
  }) + '\n');

  const planEvent = {
    event_id: 'plan-waitq123456',
    timestamp: nowIso,
    type: 'milestone_roadmap_item',
    milestone: 'roadmap_item',
    provider: 'roadmaip',
    project: 'alpha',
    summary: '[roadmap:Waiting] alpha/wait-q (storage): Retire legacy JSON fallback zzwaitqtoken | locale: roadmap.toml#L24-L35',
    transcript_path: path.join(alpha, 'roadmap.toml'),
    deeplink: `file://${path.join(alpha, 'roadmap.toml')}#L24-L35`,
  };
  const sessionEvent = {
    event_id: 'evt-sess-alpha',
    session_id: 'sess-alpha-plan',
    session_title: 'Alpha wait-q review',
    provider: 'claude',
    project: 'alpha',
    cwd: alpha,
    transcript_path: transcriptPath,
    timestamp: nowIso,
    type: 'milestone_session_end',
    summary: 'Investigated wait-q and Retire legacy JSON fallback',
  };
  const fillerEvents = Array.from({ length: 6 }, (_, i) => ({
    event_id: `evt-fill-${i}`,
    session_id: `sess-fill-${i}`,
    provider: 'codex',
    project: 'other',
    timestamp: nowIso,
    type: 'tool_bash',
    summary: `Routine background check ${i}`,
  }));
  write(path.join(corpus, 'changelog.jsonl'), [planEvent, sessionEvent, ...fillerEvents].map((r) => JSON.stringify(r)).join('\n') + '\n');
  write(path.join(corpus, 'session-milestones.jsonl'), JSON.stringify(planEvent) + '\n');
  for (const name of ['research-log.jsonl', 'tool-use-log.jsonl']) write(path.join(corpus, name), '');

  const uiPort = await freePort();
  const apiPort = await freePort();
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.startsWith('CARTOGRAPHER_')
        && !['CLAUDE_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CODEX_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_AGENT', 'VITE_DEMO'].includes(key),
    ),
  );
  const config = path.join(work, 'config.json');
  write(config, { turbo: { enabled: false, url: `http://127.0.0.1:${apiPort}` } });
  Object.assign(env, {
    CARTOGRAPHER_DEV_DIR: corpus,
    CARTOGRAPHER_CONFIG: config,
    CARTOGRAPHER_TURBO_STATE_DIR: path.join(work, 'turbo'),
    CARTOGRAPHER_TURBO_URL: `http://127.0.0.1:${apiPort}`,
    CARTOGRAPHER_SEMANTIC: '0',
    CARTOGRAPHER_QDRANT_URL: 'http://127.0.0.1:1',
    CARTOGRAPHER_API_PORT: String(apiPort),
    CARTOGRAPHER_EMBED_URL: 'http://127.0.0.1:1/v1/embeddings',
    CARTOGRAPHER_CLAUDE_TRANSCRIPTS_DIR: transcripts,
    CARTOGRAPHER_CODEX_TRANSCRIPTS_DIR: path.join(work, 'codex'),
    CARTOGRAPHER_CODEX_ARCHIVED_DIR: path.join(work, 'archives'),
    CARTOGRAPHER_THUMBNAIL_DIR: path.join(work, 'thumbnails'),
  });

  // Start Explorer API server on apiPort so /api/search & /api/events work alongside UI middleware
  const apiServer = spawn(process.execPath, [path.join(root, 'explorer/server/index.js')], {
    cwd: path.join(root, 'explorer'),
    env: { ...env, PORT: String(apiPort) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const vite = spawn(
    process.execPath,
    [
      path.join(root, 'explorer/node_modules/vite/bin/vite.js'),
      ...(process.argv.includes('--preview') ? ['preview'] : []),
      '--host', '127.0.0.1',
      '--port', String(uiPort),
      '--strictPort',
    ],
    { cwd: path.join(root, 'explorer'), env, stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let output = '';
  vite.stdout.on('data', (d) => { output += d; });
  vite.stderr.on('data', (d) => { output += d; });
  apiServer.stderr.on('data', (d) => { output += d; });

  let browser;
  let page;
  const errors = [];
  const copyReports = [];

  try {
    const origin = `http://127.0.0.1:${uiPort}`;
    for (let i = 0; ; i++) {
      try {
        const [u, a] = await Promise.all([fetch(origin), fetch(`http://127.0.0.1:${apiPort}/api/health`)]);
        if (u.ok && a.ok) break;
      } catch {}
      if (i > 120) throw new Error(`Startup timed out:\n${output}`);
      await pause(100);
    }

    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      reducedMotion: 'reduce',
      hasTouch: true,
      permissions: ['clipboard-read', 'clipboard-write'],
    });
    await context.route('**/*', (route) => (new URL(route.request().url()).origin === origin ? route.continue() : route.abort()));
    page = await context.newPage();
    page.on('pageerror', (err) => errors.push(err.message));

    // 1. Portfolio view
    await page.goto(`${origin}/plans`);
    await page.getByText('Alpha Studio').first().waitFor();
    await page.locator('button[data-plans-health="red"]').waitFor();
    await page.getByText('broken-stub/roadmap.toml').waitFor();
    await page.getByText('Retire legacy JSON fallback').waitFor();
    await page.getByText('Validate multi-span locales').waitFor();
    await page.getByText('Archive v0 prototypes').waitFor();

    await auditVisualGates(page, 'portfolio-1280');
    const portfolioCopy = await captureCopy(page, 'plans-portfolio');
    copyReports.push(portfolioCopy);
    assert.ok(portfolioCopy.boilerplatePercent <= 5, `Portfolio repeated copy ${portfolioCopy.boilerplatePercent}% > 5%`);
    assert.deepEqual(portfolioCopy.glyphControls.filter((g) => g.issue), []);
    await page.screenshot({ path: path.join(artifacts, 'plans-portfolio-1280.png') });

    // 2. Single-row 6-tab bar + TrainsStatusLink + PlansStatusLink at 360px and 390px
    for (const [w, h] of [[360, 780], [390, 844]]) {
      await page.setViewportSize({ width: w, height: h });
      const layout = await page.evaluate(() => {
        const navBtns = [...document.querySelectorAll('nav[aria-label="Explorer views"] button')];
        const tops = navBtns.map((b) => Math.round(b.getBoundingClientRect().top));
        const trainBtn = document.querySelector('button[data-health]')?.getBoundingClientRect();
        const plansBtn = document.querySelector('button[data-plans-health]')?.getBoundingClientRect();
        return {
          navCount: navBtns.length,
          maxTopDelta: Math.max(...tops) - Math.min(...tops),
          overflow: document.documentElement.scrollWidth - window.innerWidth,
          trainBtn: trainBtn ? { w: Math.round(trainBtn.width), h: Math.round(trainBtn.height), top: Math.round(trainBtn.top) } : null,
          plansBtn: plansBtn ? { w: Math.round(plansBtn.width), h: Math.round(plansBtn.height), top: Math.round(plansBtn.top) } : null,
        };
      });
      assert.equal(layout.navCount, 6, `Expected 6 nav tabs at ${w}px`);
      assert.ok(layout.maxTopDelta <= 2, `Nav tabs wrapped to multiple rows at ${w}px (delta=${layout.maxTopDelta})`);
      assert.ok(layout.overflow <= 1, `Horizontal page overflow at ${w}px (+${layout.overflow}px)`);
      assert.ok(layout.trainBtn && layout.trainBtn.w >= 44 && layout.trainBtn.h >= 44);
      assert.ok(layout.plansBtn && layout.plansBtn.w >= 44 && layout.plansBtn.h >= 44);
      assert.ok(Math.abs(layout.trainBtn.top - layout.plansBtn.top) <= 2, 'Trains and Plans indicators sit on one title row');
    }
    await page.screenshot({ path: path.join(artifacts, 'plans-portfolio-390.png') });
    await page.setViewportSize({ width: 1280, height: 900 });

    // 3. Project view + lenses + Item Inspector + inline DocSlotPreview + live SSE preservation
    await page.locator('a[href="/plans?repo=alpha"]').click();
    await page.getByRole('heading', { name: '2.0 Live Desk' }).waitFor();
    await auditVisualGates(page, 'project-releases');
    const projectCopy = await captureCopy(page, 'plans-project-releases');
    copyReports.push(projectCopy);
    assert.ok(projectCopy.boilerplatePercent <= 5, `Project repeated copy ${projectCopy.boilerplatePercent}% > 5%`);

    await page.getByRole('button', { name: 'Areas', exact: true }).click();
    await page.getByText('Keep plan reads bounded and fast.').waitFor();
    await auditVisualGates(page, 'project-areas');

    await page.getByRole('button', { name: /^Closed/ }).click();
    await page.getByText('Initialize Alpha repository').waitFor();
    await auditVisualGates(page, 'project-closed');

    await page.getByRole('button', { name: 'Releases', exact: true }).click();
    await page.getByRole('link', { name: /Retire legacy JSON fallback/ }).click();
    const inspector = page.getByRole('complementary', { name: 'Selected roadmap item' });
    await inspector.waitFor();
    await inspector.getByText('Drop JSON in 2.0?').waitFor();

    // Expand inline spec document preview
    await inspector.getByRole('button', { name: /docs\/SPEC\.md/ }).click();
    await inspector.getByText(/Keep TOML as the sole authored format/).waitFor();

    // Ensure Notes <details> is open and type draft answer into TriagePills
    const notesDetails = inspector.locator('details', { hasText: 'Notes' });
    if (!(await notesDetails.evaluate((el) => el.open))) {
      await notesDetails.locator('summary').click();
    }
    await inspector.getByText('Initial note for decision.').waitFor();

    const answerInput = inspector.locator('#triage-waiting-answer');
    await answerInput.fill('Drop legacy JSON in 2.0 release');
    await inspector.getByRole('button', { name: /Copy waiting_on answer prompt/ }).click();
    const copiedPrompt = await page.evaluate(() => navigator.clipboard.readText());
    assert.match(copiedPrompt, /Drop legacy JSON in 2\.0 release/);
    assert.match(copiedPrompt, /roadmap\.toml#L/);

    await auditVisualGates(page, 'project-inspector');
    const inspectorCopy = await captureCopy(page, 'plans-inspector');
    copyReports.push(inspectorCopy);
    assert.ok(inspectorCopy.boilerplatePercent <= 5, `Inspector repeated copy ${inspectorCopy.boilerplatePercent}% > 5%`);
    await page.screenshot({ path: path.join(artifacts, 'plans-inspector-1280.png') });

    // 4. Live SSE update: edit roadmap.toml on disk and verify live UI updates while keeping draft input & open <details>
    // Wait briefly so SSE stream is established
    await pause(300);
    write(path.join(alpha, 'roadmap.toml'), planBody('Updated live over SSE without losing input!'));
    await inspector.getByText('Updated live over SSE without losing input!').waitFor({ timeout: 8000 });
    assert.equal(await answerInput.inputValue(), 'Drop legacy JSON in 2.0 release', 'SSE refresh preserved typed TriagePills input');
    assert.equal(await notesDetails.evaluate((el) => el.open), true, 'SSE refresh preserved open <details>');

    // 5. Cross-route round-trip A: /trains RoadmapChips -> /plans?repo=alpha&item=git-wip
    await page.goto(`${origin}/trains?repo=alpha`);
    const chip = page.locator('a[href*="/plans?repo=alpha&item=git-wip"]').first();
    await chip.waitFor();
    await chip.click();
    await page.waitForURL((u) => u.pathname === '/plans' && u.searchParams.get('item') === 'git-wip');
    await page.getByRole('heading', { name: 'Stream plan updates over SSE' }).waitFor();

    // 6. Cross-route round-trip B: Search EventCard plan-* hit -> /plans?repo=alpha&item=wait-q (never TranscriptViewer)
    await page.goto(`${origin}/?q=zzwaitqtoken`);
    const card = page.locator('.event-review-card', { hasText: 'zzwaitqtoken' }).first();
    await card.waitFor();
    assert.equal(await card.locator('a[aria-label="Open transcript"]').count(), 0, 'plan-* card has no TranscriptViewer link');
    await card.locator('a.event-primary').click();
    await page.waitForURL((u) => u.pathname === '/plans' && u.searchParams.get('item') === 'wait-q');
    await page.getByRole('heading', { name: 'Retire legacy JSON fallback' }).waitFor();

    writeCopyReport(path.join(artifacts, 'plans-copy-report.json'), copyReports);
    assert.deepEqual(errors, []);
    console.log('PASS: Explorer /plans portfolio, 360px/390px single-row header, >=8:1 contrast, >=16px/500 type, >=44px targets, <=5% repeated copy, live SSE preservation, and /trains + Search round-trips.');
  } catch (error) {
    await page?.screenshot({ path: path.join(artifacts, 'plans-browser-failure.png') }).catch(() => {});
    throw error;
  } finally {
    await browser?.close();
    vite.kill('SIGTERM');
    apiServer.kill('SIGTERM');
    fs.rmSync(work, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
