import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {
  candidateStartMs, discoverTrainRepos, liveGate, parseScenarioRow, readTrainState, typicalDuration, unitSummary,
} from '../../explorer/server/release-trains.js';
import { createTrainsHandler } from '../../explorer/server/trains-route.js';
import {
  elapsedVerdict, formatDuration, isTrainsUrl, readTrainsRepo, trainsHref,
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
  assert.deepEqual({ ...s.stats }, { trains: 3, staged: 2, failed: 1, stopped: 0 });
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
