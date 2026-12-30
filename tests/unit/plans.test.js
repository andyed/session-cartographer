process.env.CARTOGRAPHER_SEMANTIC = '0';

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { OFFLINE_INDEX_ENV } from './helpers/offline-index.js';
import {
  PLANS_CONTRACT,
  buildPortfolioSnapshot,
  waitingOf,
  discoverPlanRepos,
  parseRoadmapTrailers,
  readPlanDocumentSlot,
} from '../../explorer/server/plans-model.js';
import { PlansReadError, createPlansReader } from '../../explorer/server/plans.js';
import { createPlansHandler } from '../../explorer/server/plans-route.js';
import {
  buildAnswerWaitingPrompt,
  buildCliReadCommand,
  buildCloseAheadPrompt,
  buildMovePhasePrompt,
  buildRepairPlanPrompt,
  buildStartWorkPrompt,
  eventPlanTarget,
  isPlansUrl,
  plansHealthHeadline,
  plansHref,
  readPlansRoute,
} from '../../explorer/src/components/plans-route.js';
import { eventPlanHref, eventTranscriptHref } from '../../explorer/src/components/event-navigation.js';

for (const name of [
  'CARTOGRAPHER_SESSION_ID', 'CLAUDE_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDECODE',
  'CODEX_SESSION_ID', 'CODEX_THREAD_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_AGENT',
  'CURSOR_CONVERSATION_ID', 'CARTOGRAPHER_PROVIDER', 'HERMES_SESSION_ID',
]) delete process.env[name];
Object.assign(process.env, OFFLINE_INDEX_ENV);

function write(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body, null, 2));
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

function buildPortfolioFixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'carto-plans-unit-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  write(path.join(root, 'outside-secret.md'), 'outside workspace repo\n');

  // 1. Primary TOML repo with archive, non-contiguous receipt, Git trailers, and a release train
  const alpha = path.join(root, 'alpha');
  fs.mkdirSync(alpha, { recursive: true });
  git(alpha, 'init', '-b', 'main');
  write(path.join(alpha, 'docs', 'SPEC.md'), '# Alpha Core Spec\nBounded spec text.\n');
  write(path.join(alpha, 'docs', 'NOTES.md'), 'Implementation notes.\n');
  write(path.join(alpha, 'roadmap.toml'), [
    'schema = 1',
    '',
    '[roadmap]',
    'id = "alpha"',
    'title = "Alpha Engine"',
    'current_phase = "v2"',
    '',
    '[[phase]]',
    'id = "v1"',
    'title = "1.0"',
    'horizon = "past"',
    '',
    '[[phase]]',
    'id = "v2"',
    'title = "2.0"',
    'horizon = "now"',
    '',
    '[[area]]',
    'id = "core"',
    'title = "Core Runtime"',
    'wip = 1',
    '',
    '[item.core-api]',
    'area = "core"',
    'kind = "feature"',
    'phase = "v2"',
    'title = "Core API surface"',
    'spec = "docs/SPEC.md"',
    'docs = ["docs/NOTES.md", "../outside-secret.md", "docs/escape-link.md"]',
    'done_when = [',
    '  { id = "contract", text = "Contract documented" },',
    ']',
    '',
    '[item.wait-q]',
    'area = "core"',
    'phase = "v2"',
    'title = "Decide storage format"',
    'waiting_on = { who = "owner", since = 2026-12-20, question = "Keep legacy JSON fallback?" }',
    '',
    '# Non-contiguous receipt subtable for core-api placed after wait-q!',
    '[[item.core-api.receipt]]',
    'criterion = "contract"',
    'result = "met"',
    'at = 2026-12-22',
    'evidence = "docs/SPEC.md"',
    '',
    '[item.git-wip]',
    'area = "core"',
    'phase = "v2"',
    'title = "Trailer-driven work item"',
    '',
    '[item.ready-close]',
    'area = "core"',
    'phase = "v2"',
    'title = "All criteria met via git trailers"',
    'done_when = [',
    '  { id = "unit", text = "Unit suite green" },',
    '  { id = "smoke", text = "Smoke check green" },',
    ']',
    '',
    '[item.slipped-one]',
    'area = "core"',
    'phase = "v1"',
    'title = "Slipped from 1.0"',
    '',
  ].join('\n'));

  write(path.join(alpha, 'roadmap.archive.toml'), [
    'schema = 1',
    '',
    '[item.bootstrap]',
    'area = "core"',
    'title = "Bootstrap repository"',
    'closed = { resolution = "done", at = 2026-11-01, by = "owner" }',
    '',
  ].join('\n'));

  try {
    fs.symlinkSync(path.join(root, 'outside-secret.md'), path.join(alpha, 'docs', 'escape-link.md'));
  } catch {
    // Windows environments without symlink privileges still exercise ../outside-secret.md traversal
  }

  git(alpha, 'add', 'docs/SPEC.md', 'docs/NOTES.md', 'roadmap.toml', 'roadmap.archive.toml');
  git(alpha, 'commit', '-m', 'chore: initial plan');

  write(path.join(alpha, 'src.js'), 'export const x = 1;\n');
  git(alpha, 'add', 'src.js');
  git(alpha, 'commit', '-m', 'feat: implement git-wip\n\nRoadmap-Item: git-wip');

  write(path.join(alpha, 'ready.js'), 'export const ok = true;\n');
  git(alpha, 'add', 'ready.js');
  git(alpha, 'commit', '-m', 'feat: finish ready-close\n\nRoadmap-Item: ready-close#unit\nRoadmap-Item: alpha/ready-close#smoke');
  const headSha = git(alpha, 'rev-parse', 'HEAD');

  // Release train riding branch referencing git-wip
  const T = path.join(alpha, '.git', 'release-train');
  write(path.join(T, 'current.json'), {
    branch: 'release/train-20261230-010000',
    state: 'gating',
    startedAt: new Date().toISOString(),
    commit: headSha,
    members: 'feat/wip',
  });
  write(path.join(T, 'riding', 'feat__wip.json'), {
    branch: 'feat/wip',
    head: headSha,
    session: 'sess-alpha-1234',
    at: new Date().toISOString(),
  });
  write(path.join(T, 'history.jsonl'), JSON.stringify({
    candidate: 'release/train-20261229-120000',
    commit: headSha,
    state: 'staged',
    at: new Date(Date.now() - 1800_000).toISOString(),
    members: 'chore/init',
  }) + '\n');
  write(path.join(T, 'train.log'), `staged ${headSha.slice(0, 8)} -> https://example.test/alpha/\n`);

  // 2. Duplicate checkout sharing roadmap.id = "alpha"
  const alphaCopy = path.join(root, 'alpha-staging-copy');
  write(path.join(alphaCopy, 'roadmap.toml'), [
    'schema = 1',
    '[roadmap]',
    'id = "alpha"',
    'title = "Alpha Engine Copy"',
    '[item.only-in-copy]',
    'title = "Copy item"',
    '',
  ].join('\n'));

  // 3. Legacy roadmap.json repo with cross-plan dependency on alpha/core-api
  const beta = path.join(root, 'beta');
  write(path.join(beta, 'roadmap.json'), {
    schema: 1,
    product: 'beta',
    features: {
      bridge: { title: 'Bridge to Alpha', depends_on: ['alpha/core-api'] },
    },
    lines: [],
    unplaced: [{ feature: 'bridge' }],
  });

  // 4. Broken plan file (missing schema = 1 and [roadmap])
  const broken = path.join(root, 'flint-stub');
  write(path.join(broken, 'roadmap.toml'), '# placeholder comment only\nfoo = "bar"\n');

  return { root, alpha, beta, broken };
}

test('parseRoadmapTrailers extracts bare, plan-prefixed, and #criterion tokens', () => {
  const msg = [
    'feat: unify trailers',
    '',
    'Roadmap-Item: git-wip',
    'Roadmap-Item: alpha/ready-close#unit, beta/other#c2',
  ].join('\n');
  assert.deepEqual(parseRoadmapTrailers(msg), [
    { plan: null, item: 'git-wip', criterion: null },
    { plan: 'alpha', item: 'ready-close', criterion: 'unit' },
    { plan: 'beta', item: 'other', criterion: 'c2' },
  ]);
});

test('buildPortfolioSnapshot composes TOML, archive, multi-span locales, Git trailers, duplicates, legacy JSON, and broken plans', async (t) => {
  const { root } = buildPortfolioFixture(t);
  const discovered = discoverPlanRepos(root);
  assert.deepEqual(discovered.map((d) => d.repo), ['alpha', 'alpha-staging-copy', 'beta', 'flint-stub']);

  const portfolio = await buildPortfolioSnapshot(root);
  assert.equal(portfolio.contract, PLANS_CONTRACT);
  assert.equal(portfolio.health.level, 'red', 'broken plan file elevates portfolio health to red');
  assert.equal(portfolio.broken.length, 1);
  assert.equal(portfolio.broken[0].repo, 'flint-stub');

  assert.equal(portfolio.duplicates.length, 1);
  assert.equal(portfolio.duplicates[0].repo, 'alpha-staging-copy');
  assert.equal(portfolio.duplicates[0].duplicateOf, 'alpha');

  // Canonical plans exclude duplicate checkouts
  assert.deepEqual(portfolio.plans.map((p) => p.repo), ['alpha', 'beta']);
  assert.equal(portfolio.triage.waiting.length, 1);
  assert.equal(portfolio.triage.waiting[0].id, 'wait-q');
  assert.equal(portfolio.triage.slipped.length, 1);
  assert.equal(portfolio.triage.slipped[0].id, 'slipped-one');
  assert.ok(portfolio.triage.ahead.some((a) => a.id === 'core-api' && a.ahead.ready === true));
  // A receipt that does not say `met` is not a met criterion, so it is not ready to close.
  assert.ok(!portfolio.triage.ahead.some((a) => a.ahead.ready !== true));
  assert.ok(portfolio.triage.unstated.some((a) => a.id === 'ready-close' && a.ahead.unstated.length === 2));
  const alphaRow = portfolio.plans.find((p) => p.repo === 'alpha');
  assert.equal(portfolio.health.ahead, portfolio.triage.ahead.length);
  assert.equal(portfolio.health.unstated, portfolio.triage.unstated.length);
  assert.ok(alphaRow.counts.unstated >= 1);
  assert.equal(portfolio.crossPlanEdges.length, 1);
  assert.deepEqual(
    [portfolio.crossPlanEdges[0].from.repo, portfolio.crossPlanEdges[0].to.repo, portfolio.crossPlanEdges[0].to.id],
    ['beta', 'alpha', 'core-api'],
  );

  // Single-repo detail
  const detail = await buildPortfolioSnapshot(root, { wantedRepo: 'alpha' });
  assert.ok(detail?.plan);
  const byId = new Map(detail.plan.items.map((i) => [i.id, i]));

  // Multi-span locale excludes wait-q between [item.core-api] and [[item.core-api.receipt]]
  const coreApi = byId.get('core-api');
  assert.equal(coreApi.locale.spans.length, 2);
  assert.match(coreApi.locale.short, /^roadmap\.toml#L\d+-L\d+,L\d+-L\d+$/);
  const waitQ = byId.get('wait-q');
  assert.ok(coreApi.locale.spans[0].end_line < waitQ.locale.startLine);
  assert.ok(coreApi.locale.spans[1].start_line > waitQ.locale.endLine);

  // Git trailer state promotion & #criterion ahead detection
  const gitWip = byId.get('git-wip');
  assert.equal(gitWip.stateLabel, 'In progress');
  assert.ok(gitWip.workCommitCount >= 1);

  const readyClose = byId.get('ready-close');
  assert.equal(readyClose.stateLabel, 'In progress');
  assert.deepEqual(readyClose.ahead, { ready: false, unstated: ['unit', 'smoke'], outcome: [] });
  assert.deepEqual(readyClose.criteria.map((c) => c.result), ['unstated', 'unstated']);

  // Archive closed item merged
  const boot = byId.get('bootstrap');
  assert.equal(boot.stateLabel, 'Closed: done');
  assert.equal(boot.locale.relFile, 'roadmap.archive.toml');

  // Area WIP overload check (3 active items in area `core` whose wip = 1)
  const coreArea = detail.plan.areas.find((a) => a.id === 'core');
  assert.ok(coreArea.counts.inProgress >= 2);
  assert.ok(coreArea.counts.overLimit >= 1);

  // Broken repo detail returns status = 'invalid' instead of crashing
  const brokenDetail = await buildPortfolioSnapshot(root, { wantedRepo: 'flint-stub' });
  assert.equal(brokenDetail.plan.status, 'invalid');
  assert.match(brokenDetail.plan.error, /schema = 1/);
});

test('readPlanDocumentSlot serves declared repo-local files and refuses traversal or symlinks outside repo', async (t) => {
  const { root, alpha } = buildPortfolioFixture(t);
  const spec = await readPlanDocumentSlot(root, { repo: 'alpha', item: 'core-api', slot: 'spec' });
  assert.match(spec.text, /Alpha Core Spec/);

  const note = await readPlanDocumentSlot(root, { repo: 'alpha', item: 'core-api', slot: 'doc:0' });
  assert.match(note.text, /Implementation notes/);

  await assert.rejects(
    () => readPlanDocumentSlot(root, { repo: 'alpha', item: 'core-api', slot: 'doc:1' }),
    (err) => err.status === 403,
  );

  if (fs.existsSync(path.join(alpha, 'docs', 'escape-link.md'))) {
    await assert.rejects(
      () => readPlanDocumentSlot(root, { repo: 'alpha', item: 'core-api', slot: 'doc:2' }),
      (err) => err.status === 403,
    );
  }

  await assert.rejects(
    () => readPlanDocumentSlot(root, { repo: 'alpha', item: 'core-api', slot: 'doc:99' }),
    (err) => err.status === 404,
  );
});

test('createPlansReader times out a stalled worker with 503 and recovers cleanly on the next call', async () => {
  let spawns = 0;
  const reader = createPlansReader({
    stallMs: 40,
    spawn: () => {
      spawns += 1;
      const attempt = spawns;
      const emitter = new EventEmitter();
      emitter.terminated = false;
      emitter.terminate = () => { emitter.terminated = true; return Promise.resolve(0); };
      emitter.postMessage = (msg) => {
        if (attempt === 1) return; // Simulate macOS TCC open(2) hang
        setImmediate(() => emitter.emit('message', { id: msg.id, result: { ok: true, attempt } }));
      };
      return emitter;
    },
  });

  await assert.rejects(
    () => reader.request({ action: 'snapshot', root: '/tmp' }),
    (err) => err instanceof PlansReadError && err.status === 503,
  );

  const second = await reader.request({ action: 'snapshot', root: '/tmp' });
  assert.deepEqual(second, { ok: true, attempt: 2 });
  reader.close();
});

test('HTTP route enforces loopback/read-only guards and streams SSE plans_changed on file edits', async (t) => {
  const { root, alpha } = buildPortfolioFixture(t);
  const handler = createPlansHandler({ root });
  const server = http.createServer((req, res) => handler(req, res, () => {
    res.writeHead(404);
    res.end();
  }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    handler.close();
    server.closeAllConnections();
    server.close();
  });
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  // Loopback & method guards
  const rawReq = (method, urlPath, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });

  assert.equal((await rawReq('GET', '/api/plans', { Host: 'evil.example' })).status, 403);
  assert.equal((await rawReq('GET', '/api/plans', { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await rawReq('GET', '/api/plans', { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await rawReq('POST', '/api/plans')).status, 405);
  assert.equal((await rawReq('PUT', '/api/plans/doc?repo=alpha&item=core-api&slot=spec')).status, 405);
  assert.equal((await rawReq('GET', '/api/plans?repo=../etc')).status, 400);

  const okRes = await fetch(`${base}/api/plans`);
  assert.equal(okRes.status, 200);
  const initial = await okRes.json();
  assert.equal(initial.contract, PLANS_CONTRACT);

  // SSE stream broadcasts plans_changed when roadmap.toml changes on disk
  const sseEvent = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for SSE plans_changed')), 5000);
    const req = http.get(`${base}/api/plans/stream`, (res) => {
      let buf = '';
      let edited = false;
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        const frames = buf.split('\n\n');
        buf = frames.pop() || '';
        for (const frame of frames) {
          const line = frame.split('\n').find((l) => l.startsWith('data: '));
          if (!line) continue;
          const payload = JSON.parse(line.slice(6));
          if (payload.type === 'ready' && !edited) {
            edited = true;
            const planFile = path.join(alpha, 'roadmap.toml');
            fs.appendFileSync(planFile, '\n# live edit trigger\n');
          } else if (payload.type === 'plans_changed') {
            clearTimeout(timer);
            req.destroy();
            resolve(payload);
          }
        }
      });
    });
    req.on('error', (err) => {
      if (err.code !== 'ECONNRESET') {
        clearTimeout(timer);
        reject(err);
      }
    });
  });

  assert.equal(sseEvent.type, 'plans_changed');
  assert.ok(sseEvent.revision > initial.revision);
});

test('route grammar, plan-event transcript suppression, and bounded triage prompts', () => {
  const href = plansHref({ repo: 'alpha', item: 'wait-q', lens: 'triage', q: 'json' }, '/');
  const parsed = new URL(href, 'http://localhost:2527');
  assert.equal(isPlansUrl(parsed.pathname, parsed.search), true);
  assert.deepEqual(readPlansRoute(parsed.search), {
    repo: 'alpha',
    item: 'wait-q',
    lens: 'triage',
    area: '',
    state: '',
    q: 'json',
  });

  assert.match(plansHealthHeadline({ level: 'green', waiting: 0, ahead: 2 }, 5), /2 ready to close/);

  const planEvt = {
    event_id: 'plan-abcdef123456',
    type: 'milestone_roadmap_item',
    project: 'alpha',
    summary: '[roadmap:Waiting] alpha/wait-q (core): Decide storage format | locale: roadmap.toml#L25-L29',
    transcript_path: '/Users/test/Documents/dev/alpha/roadmap.toml',
  };
  assert.deepEqual(eventPlanTarget(planEvt), { repo: 'alpha', planId: 'alpha', item: 'wait-q' });
  assert.equal(eventPlanHref(planEvt, '/'), '/plans?repo=alpha&item=wait-q');
  assert.equal(eventTranscriptHref(planEvt, '/search'), null, 'plan-* events never link roadmap.toml into TranscriptViewer');

  const normalEvt = {
    event_id: 'turn-1',
    type: 'assistant_turn',
    transcript_path: '/tmp/session.jsonl',
  };
  assert.equal(eventPlanHref(normalEvt, '/'), null);
  assert.match(eventTranscriptHref(normalEvt, '/search'), /^\/session\//);

  const waitPrompt = buildAnswerWaitingPrompt({
    repo: 'alpha',
    planId: 'alpha',
    itemId: 'wait-q',
    title: 'Decide storage format',
    locale: 'roadmap.toml#L25-L29',
    question: 'Keep legacy JSON fallback?',
    answer: 'Retire JSON after migration.',
  });
  assert.match(waitPrompt, /roadmap\.toml#L25-L29/);
  assert.match(waitPrompt, /read only that line range, never the whole file/);
  assert.match(waitPrompt, /Retire JSON after migration\./);

  assert.match(
    buildCloseAheadPrompt({ repo: 'alpha', planId: 'alpha', itemId: 'ready-close', title: 'Ready', locale: 'roadmap.toml#L40-L50', unstated: ['c2'] }),
    /criteria \[c2\]/,
  );
  assert.match(
    buildMovePhasePrompt({ repo: 'alpha', planId: 'alpha', itemId: 'wait-q', title: 'Decide', locale: 'roadmap.toml#L25-L29', action: 'park', reason: 'Defer to Q3' }),
    /Defer to Q3/,
  );
  assert.match(
    buildStartWorkPrompt({ repo: 'alpha', planId: 'alpha', itemId: 'git-wip', title: 'WIP', locale: 'roadmap.toml#L30-L35' }),
    /Roadmap-Item: alpha\/git-wip/,
  );
  assert.match(buildCliReadCommand({ repo: 'alpha', planId: 'alpha', itemId: 'wait-q', notes: true }), /item alpha\/wait-q --roadmap .* --notes/);
  assert.match(buildRepairPlanPrompt({ repo: 'flint-stub', error: 'Missing schema = 1' }), /validate --roadmap/);
});

test('waiting_on: only the owner counts as the owner, whichever way the plan names them', () => {
  assert.equal(waitingOf(undefined, 'Dana Reyes'), null);
  for (const raw of ['owner', 'Dana', 'dana reyes', { who: 'owner', question: 'q?' }, { question: 'q?' }]) {
    assert.equal(waitingOf(raw, 'Dana Reyes').onOwner, true, JSON.stringify(raw));
  }
  for (const raw of ['Sol', { who: 'Apple' }, { who: 'external' }, 'Dan']) {
    assert.equal(waitingOf(raw, 'Dana Reyes').onOwner, false, JSON.stringify(raw));
  }
  assert.equal(waitingOf('Sol').who, 'Sol', 'a bare name keeps its name');
  assert.equal(waitingOf('Dana', null).onOwner, false, 'no Git name: only `owner` is the owner');
});
