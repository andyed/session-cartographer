import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {
  STALE_STAGING_MS, candidateStartMs, computeHealth, discoverTrainRepos, fullGateDetail, groupHeld, liveGate, normalizeFullGate,
  parseScenarioRow, productionFromLog, readTrainState, typicalDuration, unitSummary, withChecksFromLog,
} from '../../explorer/server/release-trains.js';
import { createTrainsHandler } from '../../explorer/server/trains-route.js';
import {
  elapsedVerdict, formatDuration, fullGateFailure, fullGateHeadline, healthDetail, healthHeadline, heldGroupLabel, isTrainsUrl,
  readTrainsRepo, trainStateLabel, trainsHref, worstHealth,
} from '../../explorer/src/components/release-trains-route.js';

const write = (file, body) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body)); };

/** A repo laid out as mavericks' scripts/train.sh leaves it, mid-gate. */
function fixture(t, { withChecks = true } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'carto-trains-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'surf');
  const T = path.join(repo, '.git', 'release-train');
  const R = path.join(repo, '.git', 'gate-receipts');
  const tmp = path.join(root, 'tmp');
  write(path.join(T, 'current.json'), { branch: 'release/train-20261220-120000', state: 'gating', startedAt: '2026-12-20T12:00:00Z', reason: '', endedAt: '', commit: 'c'.repeat(40), members: 'fix/a' });
  write(path.join(T, 'riding', 'fix__a.json'), { branch: 'fix/a', head: 'a'.repeat(40), note: 'rides', session: 'sess-a', at: '2026-12-20T11:59:00Z' });
  const late = { branch: 'feat/late', head: 'b'.repeat(40), note: 'queued second', session: 'sess-b', at: '2026-12-20T12:10:00Z' };
  if (withChecks) Object.assign(late, { check: 'fail', checkReason: '2 unit tests fail on it merged with staging', checkLog: '/x/checks/feat__late.log', checkedAt: '2026-12-20T12:20:00Z' });
  write(path.join(T, 'queue', 'feat__late.json'), late);
  const early = { branch: 'feat/early', head: 'd'.repeat(40), at: '2026-12-20T12:05:00Z' };
  // A pid that cannot be alive: a running check whose process is gone.
  if (withChecks) Object.assign(early, { check: 'running', checkPid: 2147483646 });
  write(path.join(T, 'queue', 'feat__early.json'), early);
  write(path.join(T, 'held', 'retune__b.json'), { branch: 'retune/b', head: 'e'.repeat(40), reason: 'train X failed its gate', heldAt: '2026-12-20T05:00:00Z', at: '2026-12-20T04:00:00Z' });
  write(path.join(T, 'history.jsonl'), [
    { candidate: 'release/train-20261219-100000', commit: '1'.repeat(40), state: 'staged', at: '2026-12-19T10:40:00Z', members: 'feat/x' },
    { candidate: 'release/train-20261219-110000', commit: '2'.repeat(40), state: 'failed', at: '2026-12-19T11:50:00Z', members: 'feat/y feat/z' },
    { candidate: 'release/train-20261219-120000', commit: '3'.repeat(40), state: 'staged', at: '2026-12-19T12:50:00Z', members: 'feat/y' },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');
  write(path.join(T, 'train.log'), [
    'staged 11111111 -> https://example.test/surf/  (check build.json)',
    '== release/train-20261219-120000: base origin/main',
    'staged 33333333 -> https://example.test/surf/  (check build.json)',
    '== release/train-20261220-120000: base origin/main ab, staging serves 33333333',
    '  boarded fix/a (aaaaaaaa)',
    'unit bigfu (limit 2100s), playtest 3 lanes (limit 1500s), group mav-cccccccc-4242-Zq9X',
  ].join('\n') + '\n');
  write(path.join(T, 'conductor'), `${process.pid} 2026-12-20T12:00:00Z\n`);
  write(path.join(R, `tree3.json`), { tree: 'tree3', commit: '3'.repeat(40), unit: { pass: 100, fail: 0, seconds: 9 }, playtest: { checks: 50, seconds: 60, retried: ['camera'], scenarios: { safety: {}, camera: {} } } });
  write(path.join(R, 'failed-22222222', 'scenarios.tsv'), 'safety\t1\t0\tbigfu\ncamera\t2\t1\tbigfu\ndolphin\t0\tskip\tnone\n');
  write(path.join(R, 'failed-22222222', 'unit.log'), 'ℹ pass 98\nℹ fail 2\n');
  const gate = path.join(tmp, 'mav-gate.Zq9X');
  write(path.join(gate, 'plan'), 'bigfu\n3\nbigfu\nsafety\ncamera\ndolphin\nreplay\n');
  write(path.join(gate, 'sc-safety.tsv'), 'safety\t1\t0\tbigfu\n');
  write(path.join(gate, 'sc-camera.tsv'), 'camera\t2\t0\tbigfu\n');
  write(path.join(gate, 'claimed-0-003-dolphin'), '');
  write(path.join(gate, 'unit.log'), 'running\n');
  return { root, repo, T, tmp };
}

test('reads a mid-gate train: staging, riders, live gate, queue order, held', async (t) => {
  const { repo, T, tmp } = fixture(t);
  const before = fs.readdirSync(T, { recursive: true }).sort();
  const s = await readTrainState(repo, { now: Date.parse('2026-12-20T12:30:00Z'), tempRoots: [tmp] });
  assert.equal(s.contract, 'carto.release-train/1');
  assert.equal(s.repo, 'surf');
  // Staging is the last staged train, not the last one in history.
  assert.equal(s.staging.commit, '3'.repeat(40));
  assert.equal(s.staging.url, 'https://example.test/surf/');
  assert.equal(s.conductor.alive, true);
  assert.equal(s.train.state, 'gating');
  assert.equal(s.train.active, true);
  assert.deepEqual(s.train.members, ['fix/a']);
  assert.equal(s.train.elapsedMs, 30 * 60 * 1000);
  // Only the current train's section of the log.
  assert.equal(s.train.log[0].startsWith('== release/train-20261220-120000'), true);
  const g = s.train.gate;
  assert.equal(g.found, true);
  assert.deepEqual(g.scenarios.map((x) => x.state), ['passed', 'passed-retry', 'running', 'pending']);
  assert.deepEqual({ ...g.counts }, { total: 4, passed: 2, failed: 0, skipped: 0, running: 1, pending: 1, retried: 1 });
  assert.equal(g.unit.state, 'running');
  // Boarding order is readied order.
  assert.deepEqual(s.queue.map((e) => e.branch), ['feat/early', 'feat/late']);
  assert.equal(s.riding[0].session, 'sess-a');
  assert.equal(s.held[0].reason, 'train X failed its gate');
  // Read-only: the train's directory is byte-for-byte what it was.
  assert.deepEqual(fs.readdirSync(T, { recursive: true }).sort(), before);
});

test('pre-boarding check fields pass through; a dead running check is flagged', async (t) => {
  const { repo, tmp } = fixture(t);
  const s = await readTrainState(repo, { tempRoots: [tmp] });
  const [early, late] = s.queue;
  assert.equal(late.check, 'fail');
  assert.match(late.checkReason, /2 unit tests fail/);
  assert.equal(late.checkedAt, '2026-12-20T12:20:00Z');
  assert.equal(early.check, 'running');
  assert.equal(early.checkAlive, false);
});

test('works without the check fields (trains before chore/train-fail-fast)', async (t) => {
  const { repo, tmp } = fixture(t, { withChecks: false });
  const s = await readTrainState(repo, { tempRoots: [tmp] });
  for (const e of s.queue) {
    assert.equal(e.check, null);
    assert.equal(e.checkAlive, null);
  }
});

test('history carries durations, members and its gate evidence', async (t) => {
  const { repo, tmp } = fixture(t);
  const s = await readTrainState(repo, { tempRoots: [tmp] });
  assert.deepEqual(s.history.map((r) => r.state), ['staged', 'failed', 'staged']);
  const [staged, failed] = s.history;
  assert.equal(staged.durationMs, 50 * 60 * 1000);
  assert.equal(staged.evidence.kind, 'receipt');
  assert.equal(staged.evidence.unit.pass, 100);
  assert.deepEqual(staged.evidence.playtest.retried, ['camera']);
  assert.deepEqual(failed.members, ['feat/y', 'feat/z']);
  assert.equal(failed.evidence.kind, 'failure');
  assert.deepEqual(failed.evidence.failedScenarios, ['camera']);
  assert.equal(failed.evidence.skippedScenarios, 1);
  assert.equal(failed.evidence.unit.fail, 2);
  assert.deepEqual({ n: s.typical.n, min: s.typical.minMs, max: s.typical.maxMs }, { n: 2, min: 40 * 60000, max: 50 * 60000 });
  assert.deepEqual({ ...s.stats }, { trains: 3, staged: 2, failed: 1, stopped: 0, blocked: 0 });
});

test('a gate dir that is not on this machine reports found: false', () => {
  assert.deepEqual(liveGate(['group mav-ab12-1-Nope'], { roots: [os.tmpdir()] }), { found: false, localFallbacks: [] });
  assert.equal(liveGate(['no group line']), null);
});

test('small parsers, remote unit timeouts, and finished failed unit logs', () => {
  assert.equal(candidateStartMs('release/train-20261220-120859'), Date.parse('2026-12-20T12:08:59Z'));
  assert.equal(candidateStartMs('main'), null);
  assert.equal(parseScenarioRow('x\t0\tskip\tnone').state, 'skipped');
  assert.equal(parseScenarioRow('x\t1\t130\tbigfu').state, 'failed');
  assert.deepEqual(unitSummary('ℹ pass 5\nℹ fail 0\n'), { state: 'passed', pass: 5, fail: 0 });
  assert.deepEqual(unitSummary(null), { state: 'absent' });
  assert.deepEqual(unitSummary('✔ one\n[bigfu] timed out after 2100s\n[bigfu] exit=124 wall=2103s\n'), { state: 'failed', pass: null, fail: null, reason: 'timed out (2100s)' });
  assert.deepEqual(unitSummary('[bigfu] lost the connection to BIGFU\n'), { state: 'failed', pass: null, fail: null, reason: 'BIGFU unreachable' });
  assert.deepEqual(unitSummary('partial output\n[bigfu] exit=255\n'), { state: 'failed', pass: null, fail: null, reason: 'exit 255' });
  assert.deepEqual(unitSummary('partial output with no footer\n', { finished: true }), { state: 'failed', pass: null, fail: null, reason: 'did not finish' });
  assert.equal(typicalDuration([{ state: 'failed', durationMs: 1 }]), null);
});

test('stall diagnostics: riding checkAlive is suppressed, local fallbacks and aborted trains surface', async (t) => {
  const { repo, T, tmp } = fixture(t);
  // A branch that boarded while its pre-boarding check was marked running must not report checkAlive: false while riding.
  write(path.join(T, 'riding', 'fix__a.json'), { branch: 'fix/a', head: 'a'.repeat(40), note: 'rides', session: 'sess-a', at: '2026-12-20T11:59:00Z', check: 'running', checkPid: 2147483646 });
  // A prior train crashed on a removed starting worktree before writing history.jsonl, and the active gate fell back locally on dolphin.
  write(path.join(T, 'train.log'), [
    '== release/train-20261219-120000: base origin/main',
    'staged 33333333 -> https://example.test/surf/',
    '== release/train-20261220-113000: base origin/main, staging serves 33333333',
    '  boarded fix/orphan (deadbeef)',
    '  gating cafe1234: fix/orphan',
    'shell-init: error retrieving current directory: getcwd: cannot access parent directories: No such file or directory',
    '== release/train-20261220-120000: base origin/main ab, staging serves 33333333',
    '  boarded fix/a (aaaaaaaa)',
    'unit bigfu (limit 2100s), playtest 3 lanes (limit 1500s), group mav-cccccccc-4242-Zq9X',
    '  dolphin: BIGFU did not run it ([bigfu] error: no free slot for mavericks after 900s); running it here',
  ].join('\n') + '\n');
  const s = await readTrainState(repo, { now: Date.parse('2026-12-20T12:30:00Z'), tempRoots: [tmp] });
  assert.equal(s.riding[0].check, 'running');
  assert.equal(s.riding[0].checkAlive, null);
  assert.deepEqual(s.train.gate.localFallbacks, ['dolphin']);
  assert.equal(s.train.gate.scenarios.find((x) => x.name === 'dolphin').fallback, true);
  const aborted = s.history.find((r) => r.candidate === 'release/train-20261220-113000');
  assert.ok(aborted);
  assert.equal(aborted.state, 'stopped');
  assert.equal(aborted.commit, 'cafe1234');
  assert.deepEqual(aborted.members, ['fix/orphan']);
  assert.deepEqual(aborted.evidence, { kind: 'aborted', reason: 'starting worktree removed' });
  assert.equal(s.stats.stopped, 1);
});

test('roadmapLocales resolves Roadmap-Item trailers across roadmap.toml and roadmap.archive.toml', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'carto-train-roadmap-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'surf');
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['-C', repo, 'init', '-q']);
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.test']);
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Tester']);
  write(path.join(repo, 'roadmap.toml'), [
    'schema = 1',
    '[roadmap]',
    'id = "surf"',
    'title = "Surf"',
    '',
    '[item.reef-curl]',
    'title = "Reef parametric curl"',
    'kind = "feature"',
    '',
  ].join('\n'));
  write(path.join(repo, 'roadmap.archive.toml'), [
    'schema = 1',
    '',
    '[item.archived-fix]',
    'title = "Archived fix"',
    'kind = "fix"',
    'closed = { resolution = "done", at = 2026-12-01, by = "agent", reason = "shipped" }',
    '',
  ].join('\n'));
  execFileSync('git', ['-C', repo, 'add', '.']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'base']);
  const baseSha = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  write(path.join(repo, 'wave.js'), 'export const curl = 1;\n');
  execFileSync('git', ['-C', repo, 'add', 'wave.js']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'feat: curl\n\nRoadmap-Item: surf/reef-curl\nRoadmap-Item: surf/archived-fix']);
  const headSha = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

  const T = path.join(repo, '.git', 'release-train');
  write(path.join(T, 'history.jsonl'), `${JSON.stringify({ candidate: 'release/train-20261220-100000', commit: baseSha, state: 'staged', at: '2026-12-20T10:30:00Z', members: 'feat/base' })}\n`);
  write(path.join(T, 'queue', 'feat__curl.json'), { branch: 'feat/curl', head: headSha, at: '2026-12-20T11:00:00Z' });

  const s = await readTrainState(repo);
  assert.deepEqual(s.queue[0].roadmapItems, ['surf/reef-curl', 'surf/archived-fix']);
  assert.equal(s.queue[0].roadmapLocales['surf/reef-curl'].locale, 'roadmap.toml#L6-L8');
  assert.match(s.queue[0].roadmapLocales['surf/reef-curl'].deeplink, /^file:\/\/.*\/roadmap\.toml#L6-L8$/);
  assert.equal(s.queue[0].roadmapLocales['surf/archived-fix'].locale, 'roadmap.archive.toml#L3-L6');
});

test('discovery finds main checkouts with a train and skips worktrees', (t) => {
  const { root } = fixture(t);
  fs.mkdirSync(path.join(root, 'plain', '.git'), { recursive: true });
  write(path.join(root, 'wt', '.git'), 'gitdir: /elsewhere\n');
  assert.deepEqual(discoverTrainRepos(root).map((r) => r.repo), ['surf']);
});

test('route: index, one repo, unknown repo, method', async (t) => {
  const { root } = fixture(t);
  const handler = createTrainsHandler({ root });
  const server = http.createServer((req, res) => handler(req, res, () => { res.writeHead(404); res.end(); }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const index = await (await fetch(`${base}/api/trains`)).json();
  assert.deepEqual(index.trains.map((x) => [x.repo, x.queued, x.held]), [['surf', 2, 1]]);
  const one = await fetch(`${base}/api/trains?repo=surf`);
  assert.equal(one.status, 200);
  assert.equal((await one.json()).repo, 'surf');
  const missing = await fetch(`${base}/api/trains?repo=nope`);
  assert.equal(missing.status, 404);
  assert.deepEqual((await missing.json()).known, ['surf']);
  assert.equal((await fetch(`${base}/api/trains`, { method: 'POST' })).status, 405);
  assert.equal((await fetch(`${base}/api/other`)).status, 404);
  // A rebound page or cross-site read is refused.
  assert.equal((await fetch(`${base}/api/trains`, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await fetch(`${base}/api/trains`, { headers: { Origin: 'https://evil.example' } })).status, 403);
});

test('address grammar: canonical /trains?repo= and the ?trains= alias', () => {
  assert.equal(isTrainsUrl('/trains', ''), true);
  assert.equal(isTrainsUrl('/', '?trains=mavericks'), true);
  assert.equal(isTrainsUrl('/memory', '?session=x'), false);
  assert.equal(isTrainsUrl('/', '?trains=../etc'), false);
  assert.equal(readTrainsRepo('?repo=mavericks'), 'mavericks');
  assert.equal(readTrainsRepo('?trains=mavericks'), 'mavericks');
  assert.equal(readTrainsRepo('?repo=a/b'), '');
  assert.equal(trainsHref('mavericks', '/'), '/trains?repo=mavericks');
  assert.equal(formatDuration(2309939), '38m 30s');
  assert.equal(formatDuration(NaN), '—');
  const typical = { p25Ms: 10, p75Ms: 20, maxMs: 30 };
  assert.equal(elapsedVerdict(15, typical), 'in the usual window');
  assert.equal(elapsedVerdict(25, typical), 'running long');
  assert.equal(elapsedVerdict(31, typical), 'slower than any staged train');
});

// ---- health: is the train doing its job? ------------------------------------

const NOW = Date.parse('2026-12-21T13:00:00Z');
const row = (state, extra = {}) => ({ state, candidate: `release/train-${state}`, evidence: null, ...extra });
const entry = (branch, extra = {}) => ({ branch, at: '2026-12-21T12:00:00Z', ...extra });
const health = (over = {}) => computeHealth({
  now: NOW, staging: { stagedAt: '2026-12-21T12:30:00Z' }, train: null, conductor: null,
  queue: [], riding: [], held: [], history: [row('staged')], ...over,
});

test('health: each level has its own cause, and the worst cause wins', () => {
  assert.deepEqual([health().level, health().code], ['green', 'idle']);
  const moving = health({ train: { active: true }, conductor: { alive: true }, riding: [entry('a')] });
  assert.deepEqual([moving.level, moving.code], ['green', 'moving']);

  // Amber: it moves, but something needs a person.
  assert.equal(health({ history: [row('failed'), row('staged')] }).code, 'last-missed');
  assert.equal(health({ held: [entry('h')] }).code, 'held');
  assert.equal(health({ train: { active: true }, conductor: { alive: true }, riding: [entry('a')], queue: [entry('a', { alsoRiding: true })] }).code, 'duplicates');
  for (const h of [health({ history: [row('failed'), row('staged')] }), health({ held: [entry('h')] })]) assert.equal(h.level, 'amber');

  // Red: nothing is getting through.
  const failing = health({ history: [row('blocked'), row('failed'), row('staged')] });
  assert.deepEqual([failing.level, failing.code, failing.misses], ['red', 'failing', 2]);
  const stuck = health({ queue: [entry('q')], conductor: { alive: false } });
  assert.deepEqual([stuck.level, stuck.code], ['red', 'stuck']);
  const staleAt = new Date(NOW - STALE_STAGING_MS - 60_000).toISOString();
  const stale = health({ staging: { stagedAt: staleAt }, held: [entry('h')] });
  assert.deepEqual([stale.level, stale.code], ['red', 'stale']);
  // Old staging with nothing waiting is not a fault: there was nothing to ship.
  assert.equal(health({ staging: { stagedAt: staleAt } }).level, 'green');
  // Stale outranks failing; stuck outranks both.
  assert.equal(health({ staging: { stagedAt: staleAt }, held: [entry('h')], history: [row('failed'), row('failed')] }).code, 'stale');
  assert.equal(health({ staging: { stagedAt: staleAt }, queue: [entry('q')], history: [row('failed'), row('failed')] }).code, 'stuck');
});

test('health wording: the headline names the cause and empty counts are left out', () => {
  const stale = health({
    staging: { stagedAt: new Date(NOW - 5 * 3600_000 - 6 * 60_000).toISOString() },
    train: { active: true }, conductor: { alive: true },
    queue: [entry('a'), entry('b')], riding: [entry('c')], held: [entry('h')],
    history: [row('failed', { evidence: { failedScenarios: ['touch-detach'] } }), row('blocked'), row('staged')],
  });
  assert.equal(healthHeadline(stale), 'Nothing has reached staging for 5h 06m');
  assert.equal(healthDetail(stale), 'Last 2 trains: failed (touch-detach), blocked · 1 held · 2 queued · 1 riding');
  assert.equal(healthHeadline(health()), 'Nothing waiting; the last train staged');
  assert.equal(healthDetail(health()), '');
  assert.equal(healthHeadline(health({ queue: [entry('q')], conductor: { alive: false } })), '1 branch queued and no train is running');
  assert.equal(healthHeadline(health({ history: [row('failed'), row('failed'), row('failed')] })), 'The last 3 trains did not stage');
  // Several trains: the header shows the worst.
  const worst = worstHealth([{ repo: 'a', health: health() }, { repo: 'b', health: health({ held: [entry('h')] }) }, { repo: 'c', health: null }]);
  assert.equal(worst.repo, 'b');
  assert.equal(worstHealth([]), null);
});

test('held branches group by cause, and every held branch lands in exactly one group', () => {
  const failed = (cand, sha, tail) => `train ${cand} (${sha}) failed its gate${tail}. Bisect: scripts/gate.sh --scenario <name> <commit> along 'git log'; fix, push, ready again`;
  const held = [
    { branch: 'a', heldAt: '2026-12-21T13:31:36Z', reason: failed('release/train-20261221-123933', '5dc5277e', ' in: touch-detach ') },
    { branch: 'b', heldAt: '2026-12-21T13:31:30Z', reason: failed('release/train-20261221-123933', '5dc5277e', ' in: touch-detach ') },
    { branch: 'c', heldAt: '2026-12-21T02:11:53Z', reason: failed('release/train-20261221-015628', '5341b85e', '') },
    { branch: 'd', heldAt: '2026-12-21T12:39:38Z', reason: 'conflicts with the train in: scripts/gate.sh src/a.js. Merge origin/main and 7b91d76b into it, push, ready again' },
    { branch: 'e', heldAt: '2026-12-21T14:00:00Z', reason: failed('release/train-20261221-135000', 'abcdef12', ' in: unit tests pip  with this branch alone') },
    { branch: 'f', heldAt: '2026-12-21T09:00:00Z', reason: 'train release/train-20261221-080000 (1234abcd): the gate could not finish twice (exit 5, no failing test). Logs /x; ready again once the gate runs' },
    { branch: 'g', heldAt: '2026-12-20T09:00:00Z', reason: 'something the train has not said before' },
  ];
  const groups = groupHeld(held);
  assert.equal(groups.reduce((n, g) => n + g.entries.length, 0), held.length);
  assert.deepEqual(groups.map((g) => [g.kind, g.entries.map((e) => e.branch).join(',')]), [
    ['gate-alone', 'e'], ['gate-failed', 'a,b'], ['conflict', 'd'], ['gate-could-not-run', 'f'], ['gate-failed', 'c'], ['other', 'g'],
  ]);
  assert.deepEqual(groups[1].failed, ['touch-detach']);
  assert.equal(groups[1].startedAt, '2026-12-21T12:39:33.000Z');
  assert.deepEqual(groups[2].entries[0].conflictFiles, ['scripts/gate.sh', 'src/a.js']);
  assert.deepEqual(groups[0].failed, ['unit', 'tests', 'pip']);
  assert.match(heldGroupLabel(groups[1]), /train, which failed its gate on touch-detach$/);
  assert.equal(heldGroupLabel(groups[2]), 'Conflicts with the train; needs a merge');
  assert.equal(heldGroupLabel(groups[0]), 'Failed the gate riding alone on unit, tests, pip');
  assert.equal(heldGroupLabel(groups[5]), 'something the train has not said before');
  assert.deepEqual(groupHeld([]), []);
});

test('production comes from the release log: the last prod row and the staging deploys after it', () => {
  const log = [
    { target: 'staging', commit: 'a'.repeat(40), at: '2026-12-19T01:00:00Z' },
    { target: 'prod', commit: 'b'.repeat(40), at: '2026-12-19T02:00:00Z' },
    { target: 'staging', commit: 'c'.repeat(40), at: '2026-12-19T03:00:00Z' },
    { target: 'prod', commit: 'd'.repeat(40), site: 'x', at: '2026-12-20T09:20:02Z' },
    { target: 'testflight', commit: 'e'.repeat(40), at: '2026-12-20T10:00:00Z' },
    { target: 'staging', commit: 'f'.repeat(40), at: '2026-12-20T11:00:00Z' },
    { target: 'staging', commit: '1'.repeat(40), at: '2026-12-20T12:00:00Z' },
  ].map((r) => JSON.stringify(r)).join('\n') + '\nnot json\n';
  assert.deepEqual(productionFromLog(log), { commit: 'd'.repeat(40), at: '2026-12-20T09:20:02Z', stagingDeploysSince: 2 });
  assert.equal(productionFromLog(''), null);
  assert.equal(productionFromLog(JSON.stringify({ target: 'staging', commit: 'a' })), null);
});

test('live gate progress is found from the gate lock when train.log has no section for it', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'carto-trains-gate-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'mav-gate.Ab12Cd');
  write(path.join(dir, 'plan'), 'bigfu\n3\nbigfu\nski\npip\nreplay\n');
  write(path.join(dir, 'sc-ski.tsv'), 'ski\t1\t0\tbigfu\n');
  write(path.join(dir, 'claimed-0-002-pip'), 'pip\n');
  write(path.join(dir, 'unit.log'), 'ℹ pass 12\nℹ fail 0\n');
  // No log section at all: a conductor started in a terminal.
  assert.equal(liveGate([], { roots: [root] }), null);
  const gate = liveGate([], { roots: [root], group: 'mav-2f843268-57903-Ab12Cd' });
  assert.equal(gate.found, true);
  assert.deepEqual(gate.counts, { total: 3, passed: 1, failed: 0, skipped: 0, running: 1, pending: 1, retried: 0 });
  assert.equal(gate.unit.state, 'passed');
  // A group that names no directory here is reported, not invented.
  assert.deepEqual(liveGate([], { roots: [root], group: 'mav-2f843268-57903-Zz99Zz' }), { found: false, localFallbacks: [] });
  assert.equal(liveGate([], { roots: [root], group: 'not a group' }), null);
});

test('state carries the verdict, production, held groups, the split fields and queued-twice marks', async (t) => {
  const { repo, tmp } = fixture(t);
  const T = path.join(repo, '.git', 'release-train');
  write(path.join(T, 'queue', 'fix__a.json'), { branch: 'fix/a', head: 'a'.repeat(40), at: '2026-12-20T12:12:00Z', batch: 'release/train-20261220-110000-a', batchReason: 'split after a red gate', waiting: 'waits for main and staging to merge', gateTries: 1 });
  write(path.join(repo, '.git', 'release-log.jsonl'), `${JSON.stringify({ target: 'prod', commit: '9'.repeat(40), at: '2026-12-18T00:00:00Z' })}\n${JSON.stringify({ target: 'staging', commit: '3'.repeat(40), at: '2026-12-19T12:50:00Z' })}\n`);
  const before = fs.readdirSync(T).sort().join(',');
  const s = await readTrainState(repo, { now: Date.parse('2026-12-20T12:30:00Z'), tempRoots: [tmp] });
  assert.equal(s.health.level, 'red');
  assert.equal(s.health.code, 'stale');
  assert.deepEqual(s.production, { commit: '9'.repeat(40), at: '2026-12-18T00:00:00Z', stagingDeploysSince: 1 });
  assert.equal(s.heldGroups.reduce((n, g) => n + g.entries.length, 0), s.held.length);
  const twice = s.queue.find((e) => e.branch === 'fix/a');
  assert.deepEqual([twice.alsoRiding, twice.batch, twice.waiting, twice.gateTries], [true, 'release/train-20261220-110000-a', 'waits for main and staging to merge', 1]);
  assert.equal(s.queue.filter((e) => e.alsoRiding).length, 1);
  assert.equal(s.health.duplicates, 1);
  assert.equal(s.oldestWaiting.branch, 'retune/b');
  assert.deepEqual([s.recent.ended, s.recent.staged], [1, 1]);
  // Still read-only: the train's folder holds what it held.
  assert.equal(fs.readdirSync(T).sort().join(','), before);
});

// ---- the train since 2026-12-22: stage first, full gate afterwards -----------

/** Every file under a directory with its bytes, so a read that rewrote one shows. */
function snapshot(dir) {
  const out = {};
  for (const name of fs.readdirSync(dir, { recursive: true }).sort()) {
    const file = path.join(dir, name);
    if (fs.statSync(file).isFile()) out[name] = fs.readFileSync(file, 'utf8');
    else out[name] = null;
  }
  return out;
}

const SHA = { a: 'a1'.repeat(20), b: 'b2'.repeat(20), c: 'c3'.repeat(20), d: 'd4'.repeat(20) };
const DEAD_PID = 2147483646;

/**
 * A repo as mavericks' train leaves it after staging three trains: the first
 * commit's full gate passed, the second was retired because the third covers
 * it, and the third (what staging serves) is `job`.
 */
function stagedFixture(t, job = { state: 'failed', reason: `Full gate for staged ${SHA.c} failed. Full gate exited 1. Check /x/.git/gate-receipts/failed-${SHA.c.slice(0, 8)}. See /x/.git/release-train/full-gate/${SHA.c}.log.`, pid: null }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'carto-trains-staged-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'surf');
  const T = path.join(repo, '.git', 'release-train');
  const R = path.join(repo, '.git', 'gate-receipts');
  const tmp = path.join(root, 'tmp');
  const cand = (n) => `release/train-20261223-1${n}0000`;
  const rider = { branch: 'feat/watch', head: 'e'.repeat(40), note: 'a glyph', session: 'sess-w', at: '2026-12-23T12:00:00Z', with: 'title,i18n' };
  write(path.join(T, 'current.json'), { branch: cand(2), state: 'staged', startedAt: '2026-12-23T12:00:00Z', reason: 'feat/watch. production gate submitted', endedAt: '2026-12-23T12:01:00Z', commit: SHA.c, members: 'feat/watch', conductor: 'f'.repeat(40) });
  write(path.join(T, 'history.jsonl'), [
    { candidate: cand(0), commit: SHA.a, state: 'staged', at: '2026-12-23T10:01:00Z', members: 'perf/x' },
    { candidate: cand(1), commit: SHA.b, state: 'staged', at: '2026-12-23T11:01:00Z', members: 'feat/hop' },
    { candidate: cand(2), commit: SHA.c, state: 'staged', at: '2026-12-23T12:01:00Z', members: 'feat/watch' },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');
  write(path.join(T, 'train.log'), [
    `== ${cand(2)}: base origin/main 7a7f60c7, staging serves ${SHA.b.slice(0, 8)}, conductor ffffffff`,
    '  boarded feat/watch (eeeeeeee)',
    `  staging ${SHA.c.slice(0, 8)}: feat/watch`,
    '  --with checks: unit tests/title.test.js tests/i18n.test.js;',
    '    unit: ℹ pass 18 ℹ fail 0 (exit 0)',
    `staged ${SHA.c.slice(0, 8)} -> https://example.test/surf/  (check build.json)`,
    `train ${cand(2)}: staged (feat/watch. production gate submitted)`,
  ].join('\n') + '\n');
  write(path.join(T, 'done', 'feat__watch.json'), { ...rider, candidate: cand(2), candidateCommit: SHA.c, stagedAt: '2026-12-23T12:01:00Z' });
  write(path.join(T, 'done', 'docs__brand.json'), { branch: 'docs/brand', head: '9'.repeat(40), session: 'sess-d', note: 'brand history', state: 'landed', candidate: 'origin/main', candidateCommit: '9'.repeat(40), landedAt: '2026-12-23T12:30:00Z' });
  const base = { attempt: 1, retry: false, pid: null, conductor: 'f'.repeat(40) };
  write(path.join(T, 'full-gate', `${SHA.a}.json`), { ...base, commit: SHA.a, branch: cand(0), base: '0'.repeat(40), riders: [{ branch: 'perf/x', session: 'sess-x', with: 'waveMesh' }], state: 'passed', reason: '', queuedAt: '2026-12-23T10:01:00+00:00', updatedAt: '2026-12-23T10:55:00+00:00' });
  write(path.join(T, 'full-gate', `${SHA.b}.json`), { ...base, commit: SHA.b, branch: cand(1), base: SHA.a, riders: [{ branch: 'feat/hop', session: 'sess-h', with: 'open-water' }], state: 'superseded', reason: `Covered by the pending full gate for ${SHA.c}`, queuedAt: '2026-12-23T11:01:00+00:00', updatedAt: '2026-12-23T12:01:05+00:00' });
  write(path.join(T, 'full-gate', `${SHA.c}.json`), { ...base, commit: SHA.c, branch: cand(2), base: SHA.b, riders: [rider], reason: '', queuedAt: '2026-12-23T12:01:00+00:00', updatedAt: '2026-12-23T12:58:00+00:00', covered: { [SHA.b]: [{ branch: 'feat/hop', session: 'sess-h', with: 'open-water' }] }, ...job });
  // Beside the jobs, as the worker leaves them: logs, locks and a temp file that is not a job.
  write(path.join(T, 'full-gate', `${SHA.c}.log`), 'gate output\n');
  write(path.join(T, 'full-gate', 'worker.lock'), '');
  write(path.join(T, 'full-gate', 'worker.log'), 'x\n');
  write(path.join(T, 'with-logs', 'with-unit.log'), 'ℹ pass 18\nℹ fail 0\n');
  write(path.join(R, 'treeA.json'), { tree: 'treeA', commit: SHA.a, unit: { pass: 2000, fail: 0, seconds: 300 }, playtest: { checks: 400, seconds: 2000, retried: [], scenarios: { ski: {}, pip: {} } } });
  write(path.join(R, `failed-${SHA.c.slice(0, 8)}`, 'scenarios.tsv'), 'ski\t1\t0\tbigfu\npip\t2\t1\tbigfu\n');
  write(path.join(R, `failed-${SHA.c.slice(0, 8)}`, 'unit.log'), 'ℹ pass 2000\nℹ fail 0\n');
  write(path.join(repo, '.git', 'release-log.jsonl'), `${JSON.stringify({ target: 'prod', commit: SHA.a, at: '2026-12-23T11:00:00Z' })}\n${JSON.stringify({ target: 'staging', commit: SHA.c, at: '2026-12-23T12:01:00Z' })}\n`);
  return { root, repo, T, R, tmp };
}
const AT = Date.parse('2026-12-23T13:00:00Z');

test('full gate: the job for the staged commit says production may not take it, and the read changes nothing', async (t) => {
  const { repo, T, R, tmp } = stagedFixture(t);
  const before = { train: snapshot(T), receipts: snapshot(R) };
  const s = await readTrainState(repo, { now: AT, tempRoots: [tmp] });
  assert.equal(s.contract, 'carto.release-train/1');
  assert.equal(s.staging.commit, SHA.c);
  const job = s.staging.fullGate;
  assert.deepEqual([job.commit, job.state, job.pending, job.alive, job.attempt, job.retry], [SHA.c, 'failed', false, null, 1, false]);
  // The path-only sentences are dropped from the readable detail; the raw reason is kept.
  assert.equal(job.detail, 'Full gate exited 1.');
  assert.match(job.reason, /See \/x\//);
  assert.deepEqual(job.riders, [{ branch: 'feat/watch', session: 'sess-w', with: ['title', 'i18n'] }]);
  assert.deepEqual(job.covers, [{ commit: SHA.b, riders: [{ branch: 'feat/hop', session: 'sess-h', with: ['open-water'] }] }]);
  assert.deepEqual(job.evidence.failedScenarios, ['pip']);
  // Per staged commit, newest first: failed, covered by the later job, passed.
  assert.deepEqual(s.history.map((r) => [r.commit, r.fullGate?.state]), [[SHA.c, 'failed'], [SHA.b, 'superseded'], [SHA.a, 'passed']]);
  // Nothing is pending, so nothing else is listed.
  assert.deepEqual(s.fullGates, []);
  // The train staged and nothing is held, but production is blocked: amber.
  assert.deepEqual([s.health.level, s.health.code, s.health.fullGate], ['amber', 'full-gate-failed', 'failed']);
  assert.deepEqual(s.health.fullGateFailed, ['pip']);
  assert.equal(healthHeadline(s.health), 'The full gate failed on what staging serves; production cannot take it');
  assert.equal(healthDetail(s.health), 'Full gate failed on pip');
  assert.equal(fullGateHeadline(job, AT), `Production may not take ${SHA.c.slice(0, 8)}: the full gate failed 2 min ago`);
  assert.equal(fullGateFailure(job), 'failed: pip');
  // The riders' --with tests, from the train's own log section.
  assert.deepEqual(s.train.withChecks, { units: ['title', 'i18n'], unit: { pass: 18, fail: 0, exit: 0 }, scenarios: [], failed: [], couldNotRun: [], state: 'passed' });
  // Done entries: one staged by a train with its tests, one docs-only landing.
  assert.deepEqual(s.recentlyLanded.map((e) => [e.branch, e.state, e.landedAt, e.stagedAt, e.with.join(',')]), [
    ['docs/brand', 'landed', '2026-12-23T12:30:00Z', null, ''],
    ['feat/watch', null, null, '2026-12-23T12:01:00Z', 'title,i18n'],
  ]);
  assert.equal(s.recentlyLanded[0].candidate, 'origin/main');
  assert.deepEqual({ train: snapshot(T), receipts: snapshot(R) }, before);
});

test('full gate: passed is green, and a failure on a commit production already serves is not a fault', async (t) => {
  const passed = stagedFixture(t, { state: 'passed', reason: '', pid: null });
  const s = await readTrainState(passed.repo, { now: AT, tempRoots: [passed.tmp] });
  assert.deepEqual([s.staging.fullGate.state, s.health.level, s.health.code], ['passed', 'green', 'idle']);
  assert.equal(s.staging.fullGate.evidence, null);
  assert.match(fullGateHeadline(s.staging.fullGate, AT), /Production eligibility is unverified/);
  write(path.join(passed.R, 'treeC.json'), { tree: 'treeC', commit: SHA.c });
  const withReceipt = await readTrainState(passed.repo, { now: AT, tempRoots: [passed.tmp] });
  assert.match(fullGateHeadline(withReceipt.staging.fullGate, AT), /Verify the current tree receipt/);
  assert.doesNotMatch(fullGateHeadline(withReceipt.staging.fullGate, AT), /Production may take/);
  assert.equal(fullGateFailure(s.staging.fullGate), '');

  const served = stagedFixture(t);
  fs.appendFileSync(path.join(served.repo, '.git', 'release-log.jsonl'), `${JSON.stringify({ target: 'prod', commit: SHA.c, at: '2026-12-23T12:50:00Z' })}\n`);
  const p = await readTrainState(served.repo, { now: AT, tempRoots: [served.tmp] });
  assert.deepEqual([p.staging.fullGate.state, p.health.level], ['failed', 'green']);
});

test('full gate: a running job reports live progress; one whose worker is gone is amber', async (t) => {
  const live = stagedFixture(t, { state: 'running', reason: '', pid: process.pid });
  // gate.sh's lock names the commit and the run group whose temp dir holds progress.
  write(path.join(live.R, '.active-gate'), `${process.pid} ${SHA.c.slice(0, 8)} ${new Date().toISOString()} mav-${SHA.c.slice(0, 8)}-77-Fg01\n`);
  const dir = path.join(live.tmp, 'mav-gate.Fg01');
  write(path.join(dir, 'plan'), 'bigfu\n3\nbigfu\nski\npip\n');
  write(path.join(dir, 'sc-ski.tsv'), 'ski\t1\t0\tbigfu\n');
  write(path.join(dir, 'unit.log'), 'ℹ pass 2000\nℹ fail 0\n');
  const before = snapshot(live.T);
  const s = await readTrainState(live.repo, { now: AT, tempRoots: [live.tmp] });
  const job = s.staging.fullGate;
  assert.deepEqual([job.state, job.pending, job.alive], ['running', true, true]);
  assert.deepEqual({ ...job.gate.counts }, { total: 2, passed: 1, failed: 0, skipped: 0, running: 0, pending: 1, retried: 0 });
  assert.equal(job.evidence, null);
  // The pending list is the same job, once.
  assert.deepEqual(s.fullGates.map((j) => j.commit), [SHA.c]);
  // The train itself ended; the gate lock is the full gate's, not the train's.
  assert.equal(s.train.gate, null);
  assert.deepEqual([s.health.level, s.health.code], ['green', 'idle']);
  assert.match(fullGateHeadline(job, AT), /^Production waits for .*: the full gate is running$/);
  assert.deepEqual(snapshot(live.T), before);

  const dead = stagedFixture(t, { state: 'running', reason: '', pid: DEAD_PID });
  const d = await readTrainState(dead.repo, { now: AT, tempRoots: [dead.tmp] });
  assert.deepEqual([d.staging.fullGate.alive, d.staging.fullGate.gate, d.health.level, d.health.code], [false, null, 'amber', 'full-gate-stopped']);
  assert.match(fullGateHeadline(d.staging.fullGate, AT), /stopped without a result$/);

  const queued = stagedFixture(t, { state: 'queued', reason: '', pid: null });
  const q = await readTrainState(queued.repo, { now: AT, tempRoots: [queued.tmp] });
  assert.deepEqual([q.staging.fullGate.pending, q.staging.fullGate.alive, q.health.level], [true, null, 'green']);
});

test('a merging train does not borrow the gate lock of a full gate running for an earlier commit', async (t) => {
  const { repo, T, R, tmp } = stagedFixture(t, { state: 'running', reason: '', pid: process.pid });
  write(path.join(R, '.active-gate'), `${process.pid} ${SHA.c.slice(0, 8)} ${new Date().toISOString()} mav-${SHA.c.slice(0, 8)}-77-Fg02\n`);
  write(path.join(tmp, 'mav-gate.Fg02', 'plan'), 'bigfu\n3\nbigfu\nski\n');
  write(path.join(T, 'conductor'), `${process.pid} 2026-12-23T12:55:00Z\n`);
  // train.sh opens a train with state merging and an empty commit, then staging.
  write(path.join(T, 'current.json'), { branch: 'release/train-20261223-125500', state: 'merging', conductor: 'f'.repeat(40), startedAt: '2026-12-23T12:55:00Z', reason: '', endedAt: '', commit: '' });
  write(path.join(T, 'riding', 'fix__b.json'), { branch: 'fix/b', head: '7'.repeat(40), at: '2026-12-23T12:54:00Z', with: 'title', stageTries: 1 });
  const s = await readTrainState(repo, { now: AT, tempRoots: [tmp] });
  assert.deepEqual([s.train.state, s.train.active, s.train.gate, s.train.withChecks], ['merging', true, null, null]);
  assert.equal(trainStateLabel('merging'), 'Merging');
  assert.equal(trainStateLabel('staging'), 'Building and checking for staging');
  assert.equal(trainStateLabel('waiting for 15:00 PT to push and stage'), 'waiting for 15:00 PT to push and stage');
  assert.deepEqual([s.riding[0].with, s.riding[0].stageTries], [['title'], 1]);
  // The full gate keeps its own progress.
  assert.equal(s.staging.fullGate.gate.found, true);
});

test('a train that writes none of the newer files reads as before, with the new fields empty', async (t) => {
  const { repo, T, tmp } = fixture(t);
  const before = snapshot(T);
  const s = await readTrainState(repo, { now: Date.parse('2026-12-20T12:30:00Z'), tempRoots: [tmp] });
  assert.equal(s.staging.fullGate, null);
  assert.deepEqual(s.fullGates, []);
  assert.equal(s.health.fullGate, null);
  assert.deepEqual(s.health.fullGateFailed, []);
  assert.equal(s.train.withChecks, null);
  // The mid-gate train still finds its own live gate.
  assert.equal(s.train.gate.found, true);
  for (const r of s.history) assert.equal(r.fullGate, null);
  for (const e of [...s.queue, ...s.riding, ...s.held]) assert.deepEqual([e.with, e.stageTries, e.state, e.landedAt], [[], null, null, null]);
  assert.deepEqual(s.recentlyLanded, []);
  assert.deepEqual(snapshot(T), before);
});

test('held reasons the train writes since it stages before the full gate group by cause', () => {
  const alone = (cand, sha) => `train ${cand} (${sha}) failed build, smoke or its --with checks with this branch alone. Check /x/train.log, fix, push and ready again`;
  const held = [
    { branch: 'a', heldAt: '2026-12-23T13:00:00Z', reason: alone('release/train-20261223-125000', '5dc5277e') },
    { branch: 'b', heldAt: '2026-12-23T12:00:00Z', reason: 'train release/train-20261223-115000 (1234abcd): staging checks could not finish twice (exit 75). Check /x/train.log and ready again' },
    { branch: 'c', heldAt: '2026-12-23T11:00:00Z', reason: 'conflicts with the train in: src/a.js. Merge origin/main and 7b91d76b into it, push, ready again' },
    // The sentence the train wrote before 2026-12-22 still groups.
    { branch: 'd', heldAt: '2026-12-21T02:00:00Z', reason: "train release/train-20261221-015628 (5341b85e) failed its gate in: ski . Bisect: scripts/gate.sh --scenario <name> <commit> along 'git log'; fix, push, ready again" },
  ];
  const groups = groupHeld(held);
  assert.equal(groups.reduce((n, g) => n + g.entries.length, 0), held.length);
  assert.deepEqual(groups.map((g) => [g.kind, g.entries[0].branch]), [
    ['staging-checks-failed', 'a'], ['staging-checks-could-not-run', 'b'], ['conflict', 'c'], ['gate-failed', 'd'],
  ]);
  assert.deepEqual([groups[0].candidate, groups[0].commit, groups[0].alone, groups[0].startedAt], ['release/train-20261223-125000', '5dc5277e', true, '2026-12-23T12:50:00.000Z']);
  assert.equal(heldGroupLabel(groups[0]), 'Failed the build, the smoke check or its own tests riding alone');
  assert.equal(heldGroupLabel(groups[1]), 'Staging checks could not finish twice');
});

test('--with log lines, job reasons and job shapes parse; missing ones stay empty', () => {
  assert.equal(withChecksFromLog([]), null);
  assert.equal(withChecksFromLog(['  boarded a (1)', '    unit: ℹ pass 1 ℹ fail 0 (exit 0)']), null);
  const failed = withChecksFromLog([
    '  --with checks: unit tests/title.test.js; scenarios ski camera-chase',
    '    scenario ski: exit 0',
    '    scenario camera-chase: exit 1',
    '    unit: ℹ pass 9 ℹ fail 2 (exit 1)',
    '  --with failed: camera-chase unit (logs: /x/with-logs)',
  ]);
  assert.deepEqual(failed.units, ['title']);
  assert.deepEqual(failed.scenarios, [{ name: 'ski', exit: '0', state: 'passed' }, { name: 'camera-chase', exit: '1', state: 'failed' }]);
  assert.deepEqual([failed.unit.fail, failed.failed, failed.state], [2, ['camera-chase', 'unit'], 'failed']);
  const infra = withChecksFromLog(['  --with checks: scenarios ski', '    scenario ski: exit 75', '  --with could not run: ski (logs: /x)']);
  assert.deepEqual([infra.scenarios[0].state, infra.couldNotRun, infra.state], ['error', ['ski'], 'error']);
  assert.equal(withChecksFromLog(['  --with checks: scenarios ski']).state, 'running');
  assert.equal(withChecksFromLog(['  --with checks: scenarios ski', '    scenario ski: exit 0']).state, 'passed');

  assert.equal(fullGateDetail(''), null);
  assert.equal(fullGateDetail(`Covered by the pending full gate for ${SHA.c}`), `Covered by the pending full gate for ${SHA.c.slice(0, 8)}`);
  assert.equal(normalizeFullGate(null), null);
  // A job file with only a commit: every other field is absent, not an error.
  const bare = normalizeFullGate({ commit: SHA.a });
  assert.deepEqual([bare.state, bare.pending, bare.alive, bare.riders, bare.covers, bare.attempt, bare.detail], [null, false, null, [], [], null, null]);
  assert.equal(fullGateHeadline(null), '');
  assert.match(fullGateHeadline({ commit: SHA.b, state: 'superseded' }), /a later staged commit covers it$/);
  assert.match(fullGateHeadline({ commit: SHA.b, state: 'waiting', alive: true }), /has not started$/);
});

test('a busy day and the last staged commit survive the 40-row display cap', async (t) => {
  const { repo, T, tmp } = fixture(t);
  const results = Array.from({ length: 48 }, (_, i) => ({
    state: i < 7 ? 'staged' : 'failed', commit: '3'.repeat(40),
    at: new Date(AT - (48 - i) * 60_000).toISOString(), candidate: 'run-' + i,
  }));
  write(path.join(T, 'history.jsonl'), ['null', '[]', '{malformed', ...results.map(r => JSON.stringify(r))].join('\n'));
  write(path.join(T, 'train.log'), '');
  const s = await readTrainState(repo, { now: AT, tempRoots: [tmp] });
  assert.deepEqual([s.recent.ended, s.recent.staged], [48, 7]);
  assert.deepEqual([s.history.length, s.stats.staged, s.health.misses], [40, 0, 41]);
  assert.equal(s.staging.commit, '3'.repeat(40));
  assert.equal(s.staging.candidate, 'run-6');
  assert.equal(s.staging.source, 'history');
});

test('dead conductor and a removed PID file both defeat unfinished current.json', async (t) => {
  const { repo, T, tmp } = fixture(t);
  write(path.join(T, 'conductor'), String(DEAD_PID));
  const read = () => readTrainState(repo, { now: AT, tempRoots: [tmp] });
  const dead = await read();
  assert.deepEqual([dead.train.active, dead.train.interrupted, dead.train.gate, dead.health.code], [false, true, null, 'stuck']);
  assert.equal(dead.history[0].state, 'stopped');
  fs.unlinkSync(path.join(T, 'conductor'));
  fs.renameSync(path.join(T, 'riding', 'fix__a.json'), path.join(T, 'queue', 'fix__a.json'));
  const cleaned = await read();
  assert.deepEqual([cleaned.train.active, cleaned.queue.length, cleaned.health.code], [false, 3, 'stuck']);
  assert.equal(health({ history: [] }).code, 'no-history');
});

test('a newer staging deployment cannot inherit the previous commit’s passing job', async (t) => {
  const { repo, T, tmp } = stagedFixture(t, { state: 'passed' });
  fs.appendFileSync(path.join(repo, '.git', 'release-log.jsonl'), JSON.stringify({ target: 'staging', commit: SHA.d, at: '2026-12-23T12:50:00Z' }) + '\n');
  fs.appendFileSync(path.join(T, 'train.log'), `staged ${SHA.d.slice(0, 8)} -> https://example.test/surf/\n`);
  write(path.join(T, 'full-gate', SHA.d + '.json'), { commit: SHA.d, state: 'failed' });
  const s = await readTrainState(repo, { now: AT, tempRoots: [tmp] });
  assert.deepEqual([s.staging.source, s.staging.commit, s.staging.candidate], ['release-log', SHA.d, null]);
  assert.deepEqual([s.staging.fullGate.state, s.staging.disputed, s.health.code], ['failed', true, 'staging-disputed']);
  assert.equal(s.history[0].fullGate.state, 'passed');
});

test('a missing submission and an orphaned older worker are visible', async (t) => {
  const { repo, T, tmp } = stagedFixture(t);
  const read = () => readTrainState(repo, { now: AT, tempRoots: [tmp] });
  fs.unlinkSync(path.join(T, 'full-gate', SHA.c + '.json'));
  assert.equal((await read()).health.code, 'full-gate-missing');
  write(path.join(T, 'full-gate', SHA.c + '.json'), { commit: SHA.c, state: 'queued' });
  write(path.join(T, 'full-gate', SHA.b + '.json'), { commit: SHA.b, state: 'running', pid: DEAD_PID });
  const s = await read();
  assert.equal(s.health.code, 'worker-stopped');
  assert.equal(s.staging.fullGate.state, 'queued');
});

test('retained classifications override scenario exits in both staged and historical gates', async (t) => {
  const { repo, R, tmp } = stagedFixture(t);
  const failure = path.join(R, 'failed-' + SHA.c.slice(0, 8));
  write(path.join(failure, 'scenarios.tsv'), 'a\t2\t1\tbigfu\nb\t2\t0\tbigfu\nc\t2\t1\tbigfu\nd\t2\t1\tbigfu\n');
  write(path.join(failure, 'no-result.txt'), 'a\nb\n');
  write(path.join(failure, 'unstable.txt'), 'a\n');
  write(path.join(failure, 'timed-out.txt'), 'c\n');
  const s = await readTrainState(repo, { now: AT, tempRoots: [tmp] });
  const job = s.staging.fullGate;
  assert.deepEqual(s.health.fullGateFailed, ['d']);
  assert.deepEqual(s.history[0].fullGate.evidence, job.evidence);
  assert.equal(s.history[0].state, 'staged');
  assert.equal(fullGateFailure(job), 'failed: d · timed out: c · inconsistent: a · inconclusive: b');
});

test('unresolved sessions never become links and a new head is a distinct rider', async (t) => {
  const { repo, T, tmp } = fixture(t);
  write(path.join(T, 'queue', 'fix__a.json'), { branch: 'fix/a', head: SHA.d, session: 'unknown' });
  const s = await readTrainState(repo, { now: AT, tempRoots: [tmp] });
  assert.equal(s.queue.find(r => r.head === SHA.d).session, null);
  assert.equal(s.health.duplicates, 0);
  const job = normalizeFullGate({ commit: SHA.a, riders: [{ branch: 'fix/a', session: 'UNKNOWN' }] });
  assert.equal(job.riders[0].session, null);
});

test('one unavailable train does not suppress healthy peers from the index', async () => {
  const handler = createTrainsHandler({
    discover: () => ['broken', 'surf'].map(repo => ({ repo, path: repo })),
    readState: async repo => repo === 'broken' ? null : { queue: [], held: [], health: health() },
  });
  let body;
  await handler({ method: 'GET', url: '/api/trains', headers: { host: '127.0.0.1:2527' } }, {
    writeHead(status) { assert.equal(status, 200); },
    end(raw) { body = JSON.parse(raw); },
  });
  assert.deepEqual(body.trains.map(r => [r.repo, r.health.code]), [['broken', 'unavailable'], ['surf', 'idle']]);
  assert.equal(worstHealth(body.trains).repo, 'broken');
});
