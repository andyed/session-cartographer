// Callers that reach `ensure` during a cold start share that start, and a
// controller keeps a server newer than itself.
//
// Measured 2026-12-10 over the 30 days of search-calls.jsonl before it: 13
// recalls fell back to the portable CLI (median 94 s). Six of them began
// 0.2-1.0 s before a server start and had a sibling recall, sent in the same
// message, that the new server answered in under a second. The sibling's
// `ensure` had spawned the server; this one found a live pid with no ready
// file, failed the managed-process check, and sent its recall to a port that
// was not listening yet.
//
// Over the same weeks server.log shows about 50 restarts, nearly all at a
// switch between agents: Antigravity's plugin was 0.10.2 beside 0.10.3 for
// Claude and Codex, and each controller replaced any server whose version was
// not exactly its own.
//
// Hermetic: isolated state and corpus dirs and a free port per case. The
// session-id chain is cleared per CLAUDE.md. No search runs.
//
// Run with: node --test tests/unit/turbo-concurrent-start.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runtimeServes } from '../../scripts/turbo-common.js';
import { OFFLINE_INDEX_ENV } from './helpers/offline-index.js';

for (const name of [
  'CARTOGRAPHER_SESSION_ID',
  'CLAUDE_SESSION_ID',
  'CLAUDE_CODE_SESSION_ID',
  'CODEX_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_AGENT',
]) delete process.env[name];

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CONTROL = path.join(ROOT, 'scripts', 'cartographer-turbo.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitFor(predicate, ms, label) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(25);
  }
  assert.fail(`timed out after ${ms}ms waiting for ${label}`);
}

function freePort() {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function isolated({ startupDelayMs = 0 } = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-turbo-join-'));
  const corpusDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-turbo-join-corpus-'));
  const port = await freePort();
  const env = {
    ...process.env,
    ...OFFLINE_INDEX_ENV,
    CARTOGRAPHER_DEV_DIR: corpusDir,
    CARTOGRAPHER_TURBO_STATE_DIR: stateDir,
    CARTOGRAPHER_TURBO_URL: `http://127.0.0.1:${port}`,
    CARTOGRAPHER_TURBO: '1',
    CARTOGRAPHER_TURBO_IDLE_MINUTES: '0',
  };
  // Stands in for the 5-11 s corpus load on a real machine.
  if (startupDelayMs) env.CARTOGRAPHER_TURBO_TEST_STARTUP_DELAY_MS = String(startupDelayMs);
  delete env.CARTOGRAPHER_TURBO_READY_TIMEOUT_MS;
  const pidFile = path.join(stateDir, 'server.json');
  return {
    env,
    pidFile,
    readyFile: path.join(stateDir, 'ready.json'),
    logFile: path.join(stateDir, 'server.log'),
    lockFile: path.join(stateDir, 'start.lock'),
    cleanup: () => {
      const pid = Number(readJson(pidFile)?.pid);
      if (pid && alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch {} }
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(corpusDir, { recursive: true, force: true });
    },
  };
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function readLog(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

function runStart(env, command = 'start') {
  const began = Date.now();
  return new Promise((resolve) => {
    execFile(process.execPath, [CONTROL, command], { env }, (error, stdout, stderr) => {
      let result = null;
      try { result = JSON.parse(stdout); } catch {}
      resolve({ error, result, stderr, elapsed: Date.now() - began });
    });
  });
}

const loads = (file) => readLog(file).split('\n').filter((line) => /\] .* pid \d+ loading corpus/.test(line));

test('runtimeServes keeps the same or a newer server and replaces an older one', () => {
  assert.equal(runtimeServes('0.10.3', '0.10.3'), true);
  assert.equal(runtimeServes('0.10.3', '0.10.2'), true, 'a newer server answers an older controller');
  assert.equal(runtimeServes('0.11.0', '0.10.9'), true);
  assert.equal(runtimeServes('1.0.0', '0.99.99'), true);
  assert.equal(runtimeServes('0.10.2', '0.10.3'), false, 'an older server is replaced');
  assert.equal(runtimeServes('0.9.12', '0.10.0'), false, 'fields compare as numbers, not strings');
  assert.equal(runtimeServes('unknown', 'unknown'), true);
  assert.equal(runtimeServes('unknown', '0.10.3'), false, 'an unparsable version only matches itself');
  assert.equal(runtimeServes(undefined, '0.10.3'), false);
  assert.equal(runtimeServes('0.10.3-beta', '0.10.3'), false);
});

test('controllers that start at the same moment share one server', async () => {
  const ws = await isolated({ startupDelayMs: 1500 });
  try {
    const results = await Promise.all([runStart(ws.env), runStart(ws.env), runStart(ws.env)]);
    for (const [index, run] of results.entries()) {
      assert.equal(run.error, null, `start ${index} must succeed:\n${run.stderr}`);
    }
    const pids = new Set(results.map((run) => Number(run.result.pid)));
    assert.equal(pids.size, 1, `every controller must report the same server, got ${[...pids].join(', ')}`);
    assert.equal(results.filter((run) => run.result.started).length, 1, 'exactly one controller spawns');
    assert.equal(loads(ws.logFile).length, 1, `one server must have loaded:\n${readLog(ws.logFile)}`);
    const [pid] = pids;
    assert.equal(Number(readJson(ws.readyFile)?.pid), pid, 'ready.json names the shared server');
    assert.ok(alive(pid), 'the shared server is running');
    assert.equal(fs.existsSync(ws.lockFile), false, 'the start lock is released');
  } finally {
    ws.cleanup();
  }
});

test('a controller that arrives mid-start waits for that start', async () => {
  const ws = await isolated({ startupDelayMs: 2000 });
  try {
    const first = runStart(ws.env);
    await waitFor(() => readJson(ws.pidFile)?.pid, 5000, 'server.json');
    const pid = Number(readJson(ws.pidFile).pid);
    assert.equal(fs.existsSync(ws.readyFile), false, 'the server must still be short of ready');

    // The case from the logs: a live pid, no ready file. This exited 1 with
    // "is alive but is not the managed Turbo server".
    const second = await runStart(ws.env);
    assert.equal(second.error, null, `the second start must succeed:\n${second.stderr}`);
    assert.equal(Number(second.result.pid), pid, 'it reports the server the first controller spawned');
    assert.equal(second.result.started, false);
    assert.equal(second.result.joined, true);
    assert.ok(second.result.ready, 'it returns only once the server is ready');

    const firstResult = await first;
    assert.equal(firstResult.error, null);
    assert.equal(loads(ws.logFile).length, 1, 'no second server was spawned');
  } finally {
    ws.cleanup();
  }
});

test('a start lock left by a dead controller does not block the next start', async () => {
  const ws = await isolated();
  try {
    fs.mkdirSync(path.dirname(ws.lockFile), { recursive: true });
    // No process has this pid: above the macOS and Linux pid ceilings.
    fs.writeFileSync(ws.lockFile, JSON.stringify({ pid: 2 ** 30, at: Date.now() }));
    const run = await runStart(ws.env);
    assert.equal(run.error, null, `start must clear the stale lock:\n${run.stderr}`);
    assert.equal(run.result.started, true);
    assert.equal(fs.existsSync(ws.lockFile), false);
  } finally {
    ws.cleanup();
  }
});

test('a controller keeps a newer server and replaces an older one', async () => {
  const ws = await isolated();
  try {
    const first = await runStart(ws.env);
    assert.equal(first.error, null, first.stderr);
    const pid = Number(first.result.pid);

    // What a lagging plugin sees: the shared server reports a later release.
    const rewrite = (version) => {
      for (const file of [ws.readyFile, ws.pidFile]) {
        const record = readJson(file);
        record.runtime_version = version;
        fs.writeFileSync(file, JSON.stringify(record));
      }
    };
    rewrite('999.0.0');
    const kept = await runStart(ws.env);
    assert.equal(kept.error, null, kept.stderr);
    assert.equal(kept.result.started, false, 'a newer server must not be restarted');
    assert.equal(Number(kept.result.pid), pid);
    assert.ok(alive(pid));
    assert.equal(loads(ws.logFile).length, 1);

    // What a new release sees: the running server predates it.
    rewrite('0.0.1');
    const replaced = await runStart(ws.env);
    assert.equal(replaced.error, null, replaced.stderr);
    assert.equal(replaced.result.started, true, 'an older server is replaced');
    assert.notEqual(Number(replaced.result.pid), pid);
    await waitFor(() => !alive(pid), 4000, 'the old server to exit');
    assert.match(readLog(ws.logFile), new RegExp(`\\[turbo-control\\] \\S+ replacing pid ${pid} \\(runtime 0\\.0\\.1\\) with runtime `));
  } finally {
    ws.cleanup();
  }
});

// `ensure` runs ahead of a recall. It used to kill a server still loading at the
// ready deadline, so under load every recall waited the whole budget, threw the
// load away and left the next one to start again.
test('ensure leaves a slow start loading, and the next recall joins it', async () => {
  const ws = await isolated({ startupDelayMs: 4000 });
  ws.env.CARTOGRAPHER_TURBO_READY_TIMEOUT_MS = '1000';
  try {
    const first = await runStart(ws.env, 'ensure');
    assert.ok(first.error, 'the first caller stops waiting at its budget');
    assert.match(first.stderr.split('\n')[0], /still loading: pid \d+ .* left to finish .*load average/);
    const pid = Number(readJson(ws.pidFile)?.pid);
    assert.ok(pid && alive(pid), 'the server must still be loading, and still be recorded');
    assert.equal(fs.existsSync(ws.readyFile), false, 'the fixture must be short of ready here');

    // Older than the ready deadline, which is where a joiner used to give up
    // and report "is alive but is not the managed Turbo server".
    await sleep(500);
    ws.env.CARTOGRAPHER_TURBO_READY_TIMEOUT_MS = '15000';
    const second = await runStart(ws.env, 'ensure');
    assert.equal(second.error, null, second.stderr);
    assert.equal(Number(second.result.pid), pid);
    assert.equal(second.result.joined, true);
    assert.equal(loads(ws.logFile).length, 1, `the corpus must have been loaded once:\n${readLog(ws.logFile)}`);
  } finally {
    ws.cleanup();
  }
});

test('a start that never becomes ready is replaced once it is past the limit', async () => {
  const ws = await isolated({ startupDelayMs: 60000 });
  ws.env.CARTOGRAPHER_TURBO_READY_TIMEOUT_MS = '700';
  ws.env.CARTOGRAPHER_TURBO_START_ABANDON_MS = '1500';
  try {
    assert.ok((await runStart(ws.env, 'ensure')).error);
    const stuck = Number(readJson(ws.pidFile).pid);
    assert.ok(alive(stuck));
    await sleep(1500);

    delete ws.env.CARTOGRAPHER_TURBO_TEST_STARTUP_DELAY_MS;
    ws.env.CARTOGRAPHER_TURBO_READY_TIMEOUT_MS = '15000';
    const next = await runStart(ws.env, 'ensure');
    assert.equal(next.error, null, next.stderr);
    assert.equal(next.result.started, true);
    assert.notEqual(Number(next.result.pid), stuck);
    assert.equal(alive(stuck), false, 'the stuck server must not be left running unrecorded');
    assert.match(readLog(ws.logFile), new RegExp(`pid ${stuck} had not become ready`));
  } finally {
    ws.cleanup();
  }
});

test('stop ends a server that ensure left loading', async () => {
  const ws = await isolated({ startupDelayMs: 60000 });
  ws.env.CARTOGRAPHER_TURBO_READY_TIMEOUT_MS = '700';
  try {
    assert.ok((await runStart(ws.env, 'ensure')).error);
    const pid = Number(readJson(ws.pidFile).pid);
    const stopped = await runStart(ws.env, 'stop');
    assert.equal(stopped.error, null, stopped.stderr);
    assert.equal(stopped.result.was_loading, true);
    assert.equal(alive(pid), false);
    assert.equal(fs.existsSync(ws.pidFile), false);
  } finally {
    ws.cleanup();
  }
});

test('a recorded pid that is not a Turbo server is never signalled', async () => {
  const ws = await isolated();
  const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    // Pid reuse: the record outlived its server and names someone else.
    fs.writeFileSync(ws.pidFile, JSON.stringify({
      pid: bystander.pid, server_script: path.join(ROOT, 'scripts', 'turbo-server.js'),
      started_at: '2026-01-01T00:00:00Z', runtime_version: '0.0.1', instance_token: 'a'.repeat(48),
    }));
    for (const command of ['ensure', 'stop']) {
      const run = await runStart(ws.env, command);
      assert.ok(run.error, `${command} must refuse`);
      assert.ok(alive(bystander.pid), `${command} signalled a process it does not own`);
    }
  } finally {
    bystander.kill('SIGKILL');
    ws.cleanup();
  }
});
