#!/usr/bin/env node
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RECALL_CONTRACT_VERSION } from '../explorer/server/recall-contract.js';
import { watchLag, watchSample } from '../explorer/server/jsonl.js';
import { installSkew, readInstalls, recordInstall, skewNotice } from './installs.js';
import {
  effectiveTurboSettings,
  processIsAlive,
  readJson,
  readTurboConfig,
  runtimeServes,
  turboPaths,
  turboReadyTimeoutMs,
  turboStartAbandonMs,
  updateTurboConfig,
  validateTurboUrl,
  writeJsonAtomic,
  machineTurboPlan,
} from './turbo-common.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverScript = path.join(here, 'turbo-server.js');
const runtimeVersion = readJson(path.join(here, '..', 'package.json'), {}).version || 'unknown';

function usage() {
  console.error('Usage: cartographer-turbo.js enable|disable|start|stop|status|resolve [--url URL] [--timeout MS] [--no-start]');
}

function option(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : '';
}

function managedServerRecord(env = process.env) {
  const paths = turboPaths(env);
  const record = readJson(paths.pid, null);
  const ready = readJson(paths.ready, null);
  const alive = Boolean(record && processIsAlive(Number(record.pid)));
  const compatible = Boolean(
    alive
    && ready
    && Number(ready.pid) === Number(record.pid)
    && ready.contract_version === 1
    && runtimeServes(ready.runtime_version, runtimeVersion)
    && typeof record.instance_token === 'string'
    && ready.instance_token === record.instance_token
  );
  return { paths, record, ready, alive, compatible };
}

/**
 * A server another controller spawned that has not published ready.json yet.
 * Only the pid record exists at this point, so the instance-token handshake
 * that `processLooksManaged` needs cannot be made; what can be checked is that
 * the record is a Turbo server of a version this controller would keep, that
 * its pid is alive, and that it has not been loading long enough to give up on.
 */
function startInFlight(current, env = process.env) {
  const { record, ready, alive } = current;
  if (!alive || !record) return false;
  if (ready && Number(ready.pid) === Number(record.pid)) return false;
  if (typeof record.instance_token !== 'string' || record.instance_token.length < 32) return false;
  if (typeof record.server_script !== 'string'
      || path.basename(record.server_script) !== path.basename(serverScript)) return false;
  if (!runtimeServes(record.runtime_version, runtimeVersion)) return false;
  const startedAt = Date.parse(record.started_at);
  return Number.isFinite(startedAt) && Date.now() - startedAt < turboStartAbandonMs(env);
}

/**
 * Wait for a start already in flight instead of failing beside it. Two recalls
 * sent in one message reach `ensure` within milliseconds of each other after
 * an idle exit: the first spawns the server, and the second used to find a
 * live pid with no ready file, fail the managed-process check, and send its
 * recall to a port nothing was listening on yet. That recall then ran on the
 * portable CLI (six of the thirteen fallbacks in the 30 days to 2026-12-10,
 * 22-96 s each) while the first was answered in under a second.
 */
async function joinStartInFlight(current, settings, env = process.env) {
  const deadlineMs = turboReadyTimeoutMs(settings, env);
  if (!startInFlight(current, env)) return null;
  const pid = Number(current.record.pid);
  // Each caller spends its own budget: the start it joins may already be older
  // than one, because the caller that spawned it has stopped waiting.
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    const now = managedServerRecord(env);
    if (now.compatible) return { started: false, pid: Number(now.record.pid), ready: now.ready, joined: true };
    if (!now.record || Number(now.record.pid) !== pid || !now.alive) return null;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  // Still loading. Spawning beside it is impossible and killing it throws the
  // load away, so say what is happening and leave it.
  throw new Error(stillLoading(pid, deadlineMs));
}

function stillLoading(pid, waitedMs) {
  return `Turbo service is still loading: pid ${pid} was not ready after ${waitedMs} ms and was left to finish `
    + `(load average ${os.loadavg()[0].toFixed(1)} on ${os.availableParallelism()} CPUs)`;
}

/**
 * One controller spawns at a time. Without this, two controllers that both
 * found no server each spawned one; the second pid record overwrote the first,
 * and both children could exit on the lease check ("another ready record
 * exists"), which reached the caller as a failed start. The lock is a file
 * created exclusively; a holder that died, or one older than any start can
 * take, is cleared.
 */
function acquireStartLock(paths, deadlineMs) {
  fs.mkdirSync(paths.state, { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(paths.startLock, 'wx', 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      fs.closeSync(fd);
      return {
        release() {
          const holder = readJson(paths.startLock, null);
          if (holder && Number(holder.pid) === process.pid) {
            try { fs.unlinkSync(paths.startLock); } catch {}
          }
        },
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const holder = readJson(paths.startLock, null);
      // stopManaged (3 s) and reapSpawn (2 s) can both precede the release.
      const stale = !holder
        ? startLockAgeMs(paths) > 1000
        : !processIsAlive(Number(holder.pid)) || Date.now() - Number(holder.at) > deadlineMs + 10000;
      if (!stale) return null;
      try { fs.unlinkSync(paths.startLock); } catch {}
    }
  }
  return null;
}

// A lock file with no readable holder is either mid-write or left by a crash;
// its age tells the two apart.
function startLockAgeMs(paths) {
  try { return Date.now() - fs.statSync(paths.startLock).mtimeMs; } catch { return Infinity; }
}

async function waitForStarter(paths, env = process.env) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const now = managedServerRecord(env);
    if (now.compatible || startInFlight(now, env)) return;
    if (!fs.existsSync(paths.startLock)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function waitForReady(pid, timeoutMs, env = process.env) {
  const paths = turboPaths(env);
  const deadline = Date.now() + timeoutMs;
  let lastReady = null;
  while (Date.now() < deadline) {
    const ready = readJson(paths.ready, null);
    if (ready
        && Number(ready.pid) === pid
        && ready.contract_version === 1
        && ready.runtime_version === runtimeVersion) {
      // Older servers published "starting" before listen() settled. Wait for
      // their final transport status when possible. The spool was already usable
      // with that earlier record, so keep it as the deadline fallback.
      if (ready.http !== 'starting') return ready;
      lastReady = ready;
    }
    if (!processIsAlive(pid)) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (lastReady) return lastReady;
  return null;
}

// The full Explorer (explorer/server/index.js) is a strict superset of
// turbo-server.js: it serves /api/recall and /api/recall/health as well as every
// UI endpoint, and both bind the same port. Spawning Turbo while an Explorer is
// up cannot succeed, and spawning it FIRST is worse — Turbo wins the port and
// the Explorer web UI then 404s on every data call while looking like it loaded.
// Probe the contract before spawning anything and reuse whatever already serves it.
//
// A 200 is not the contract. This probe read only `res.ok`, so ANY process
// listening on the configured port that answered 200 was accepted as a live
// Cartographer service and reported as `reused: 'external'` — no server
// started, and every subsequent recall aimed at a stranger. It is not
// hypothetical: an unrelated node process held a probed port during
// development and answered, and the result read as a successful Turbo call.
// `validateRecallResponse` would eventually reject the query on `backend`, but
// only after the spawn decision had already been made on a false premise, and
// the resulting error describes a bad response rather than the wrong process.
// Identify the service before trusting it.
async function recallContractAlreadyServed(url) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 400);
    const res = await fetch(new URL('/api/recall/health', url), { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return false;
    const body = await res.json();
    // A Cartographer service says so, and says which contract it speaks. An
    // incompatible version is also "not ours" for reuse purposes: reusing a
    // service whose contract we cannot parse is the same failure with an extra
    // step.
    return body?.backend === 'explorer'
      && body?.contract_version === RECALL_CONTRACT_VERSION;
  } catch {
    return false;
  }
}

/**
 * Minutes of inactivity before the service exits; 0 never. An explicit setting
 * wins; otherwise the machine's memory plan decides (30 under 16 GB of RAM).
 * Computed only when spawning: counting rows reads every log, and ensureRunning
 * runs on every search.
 */
function effectiveIdleMinutes(settings, env = process.env) {
  if (env.CARTOGRAPHER_TURBO_IDLE_MINUTES !== undefined && env.CARTOGRAPHER_TURBO_IDLE_MINUTES !== '') {
    const forced = Number(env.CARTOGRAPHER_TURBO_IDLE_MINUTES);
    if (Number.isFinite(forced) && forced >= 0) return forced;
  }
  if (settings.idleMinutes !== null) return settings.idleMinutes;
  return machineTurboPlan(env).default_idle_minutes;
}

async function ensureRunning(env = process.env, { leaveLoading = false } = {}) {
  const settings = effectiveTurboSettings(env);
  const deadlineMs = turboReadyTimeoutMs(settings, env);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const current = managedServerRecord(env);
    if (current.compatible) return { started: false, pid: current.record.pid, ready: current.ready };
    const joined = await joinStartInFlight(current, settings, env);
    if (joined) return joined;

    const lock = acquireStartLock(current.paths, deadlineMs);
    if (!lock) {
      // Another controller is between deciding to spawn and recording its
      // child. Wait for the record, then join that start on the next pass.
      await waitForStarter(current.paths, env);
      continue;
    }
    try {
      return await startServer(settings, env, { leaveLoading });
    } finally {
      lock.release();
    }
  }
  throw new Error('Turbo service start is contended: another controller holds the start lock and published no server');
}

async function startServer(settings, env = process.env, { leaveLoading = false } = {}) {
  // Read again under the lock: the server may have come up while waiting.
  let current = managedServerRecord(env);
  if (current.compatible) return { started: false, pid: current.record.pid, ready: current.ready };

  if (!current.alive && await recallContractAlreadyServed(settings.url)) {
    return { started: false, pid: null, ready: null, reused: 'external' };
  }

  if (current.alive && isUnreadyTurboServer(current)) {
    // Past the abandon limit, or an older release; startInFlight joins the rest.
    appendControlLog(current.paths.log,
      `pid ${current.record.pid} had not become ready (runtime ${current.record.runtime_version}, started ${current.record.started_at}); replacing it`);
    await terminate(Number(current.record.pid), current.paths);
    current = managedServerRecord(env);
  }

  if (current.alive) {
    if (!processLooksManaged(current.record, env)) {
      throw new Error(`pid ${current.record.pid} is alive but is not the managed Turbo server`);
    }
    // Nothing recorded why a server was replaced, so two weeks of restarts at
    // every agent switch read in server.log as unexplained cold loads.
    appendControlLog(current.paths.log,
      `replacing pid ${current.record.pid} (runtime ${current.ready?.runtime_version ?? 'unknown'}) `
      + `with runtime ${runtimeVersion}`);
    await stopManaged(env);
    current = managedServerRecord(env);
  }

  fs.mkdirSync(current.paths.requests, { recursive: true, mode: 0o700 });
  for (const stale of [current.paths.pid, current.paths.ready]) {
    try { fs.unlinkSync(stale); } catch {}
  }

  const logFd = fs.openSync(current.paths.log, 'a', 0o600);
  const instanceToken = crypto.randomBytes(24).toString('hex');
  const child = spawn(process.execPath, [serverScript], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: {
      ...env,
      CARTOGRAPHER_TURBO_URL: settings.url,
      CARTOGRAPHER_TURBO_STATE_DIR: current.paths.state,
      CARTOGRAPHER_TURBO_INSTANCE_TOKEN: instanceToken,
      CARTOGRAPHER_TURBO_IDLE_MINUTES: String(effectiveIdleMinutes(settings, env)),
    },
  });
  child.unref();
  fs.closeSync(logFd);
  const spawnedAt = Date.now();
  // Captured so a child that died on its own (a crash, jetsam, an operator's
  // kill) is not reported as one this controller killed at the deadline.
  let childExit = null;
  child.on('exit', (code, signal) => { childExit ??= { code, signal }; });

  writeJsonAtomic(current.paths.pid, {
    pid: child.pid,
    server_script: serverScript,
    started_at: new Date().toISOString(),
    url: settings.url,
    runtime_version: runtimeVersion,
    instance_token: instanceToken,
  });

  const deadlineMs = turboReadyTimeoutMs(settings, env);
  const ready = await waitForReady(child.pid, deadlineMs, env);
  if (!ready) {
    // Read before reaping: afterwards the child is dead either way.
    const diedFirst = childExit ?? (processIsAlive(child.pid) ? null : { code: null, signal: null });
    const elapsed = Date.now() - spawnedAt;
    if (!diedFirst && leaveLoading) {
      // The record written above still names the child and its token, so the
      // next controller joins it. The 2026-09-08 orphans cannot come back this
      // way: a server whose state dir or record is gone exits at publish.
      const message = stillLoading(child.pid, deadlineMs);
      appendControlLog(current.paths.log, message);
      throw new Error(message);
    }
    // Reap before reporting. This is the one moment ownership is certain — the
    // child object is ours — and the one moment `stop` cannot help: its
    // handshake needs the ready file the child has not written yet. Walking
    // away here is how three servers ran unrecorded for five days (2026-09-08):
    // the caller's cleanup ran `stop` (refused), removed the state dir, and the
    // child finished loading, recreated the dir, and bound the port. SIGKILL
    // after a grace period, because a child that is blocked or stopped has
    // SIGTERM queued behind it and would otherwise survive again.
    await terminate(child.pid, current.paths);
    const what = diedFirst
      ? `pid ${child.pid} exited (${describeExit(diedFirst)}) after ${elapsed} ms, before writing ready.json`
      : `pid ${child.pid} was still starting at the ${deadlineMs} ms deadline and was killed`;
    // Load was the first suspect on 2026-09-26, and it is the cheapest fact to
    // have on hand the next time this fires.
    const context = `load average ${os.loadavg()[0].toFixed(1)} on ${os.availableParallelism()} CPUs`;
    appendControlLog(current.paths.log, `${what} (${context})`);
    throw new Error(`Turbo service did not become ready: ${what} (${context}); see ${current.paths.log}`);
  }
  return { started: true, pid: child.pid, ready };
}

// Reading the copies must not fail a controller command that only reports them.
function installNotice() {
  try { return skewNotice(installSkew(readInstalls())); } catch { return null; }
}

function installReport() {
  try {
    const installs = readInstalls();
    const skew = installSkew(installs);
    return {
      in_step: !skew,
      notice: skewNotice(skew),
      copies: installs.map(({ root, version, build, agents, own }) => ({ root, version, build, agents, own })),
    };
  } catch {
    return null;
  }
}

function describeExit({ code, signal }) {
  if (signal) return `signal ${signal}`;
  if (code !== null && code !== undefined) return `code ${code}`;
  return 'status unknown';
}

// The server's first line used to come after its corpus load, so a child killed
// mid-load left server.log exactly as the previous start had left it while the
// error pointed there (2026-09-26, load average 72 on 16 CPUs). It now logs
// before loading, but a child can still die during module import and write
// nothing. Only the controller knows what became of the spawn, so it records
// that in the log. A failure to write must not replace the error being reported.
function appendControlLog(file, message) {
  try {
    fs.appendFileSync(file, `[turbo-control] ${new Date().toISOString()} ${message}\n`, { mode: 0o600 });
  } catch {}
}

/**
 * A recorded server that is alive and has not published ready.json. The token
 * handshake is impossible at this point, and pids are reused, so the process
 * table has to confirm that this pid is running a Turbo server before anything
 * signals it. A `ps` that cannot answer (a sandbox) is a no.
 */
function isUnreadyTurboServer({ record, ready, alive }) {
  if (!alive || !record) return false;
  if (ready && Number(ready.pid) === Number(record.pid)) return false;
  if (typeof record.instance_token !== 'string' || record.instance_token.length < 32) return false;
  if (typeof record.server_script !== 'string'
      || path.basename(record.server_script) !== path.basename(serverScript)) return false;
  try {
    const command = execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(Number(record.pid))], {
      encoding: 'utf8', timeout: 5000,
    });
    return command.includes(record.server_script);
  } catch {
    return false;
  }
}

async function terminate(pid, paths) {
  try { process.kill(pid, 'SIGTERM'); } catch {}
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && processIsAlive(pid)) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (processIsAlive(pid)) {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
  for (const stale of [paths.pid, paths.ready]) {
    try { fs.unlinkSync(stale); } catch {}
  }
}

function processLooksManaged(record, env = process.env) {
  if (!record || !processIsAlive(Number(record.pid))) return false;
  const ready = readJson(turboPaths(env).ready, null);
  // Authority comes from the instance-token handshake: a >=32 byte token in the
  // pid file that matches the ready file in a 0700 state dir. Requiring the
  // recorded server_script to equal THIS control script's sibling additionally
  // demanded that both came from the same install directory — so a server
  // started by the installed plugin could not be stopped from the checkout (or
  // vice versa), and the operator was told it "is not the managed Turbo server"
  // when it plainly was. Match on the script's name instead; the token still
  // carries the security property.
  return Boolean(
    typeof record.instance_token === 'string'
    && record.instance_token.length >= 32
    && typeof record.server_script === 'string'
    && path.basename(record.server_script) === path.basename(serverScript)
    && ready
    && Number(ready.pid) === Number(record.pid)
    && ready.instance_token === record.instance_token,
  );
}

async function stopManaged(env = process.env) {
  const current = managedServerRecord(env);
  const { paths, record } = current;
  if (!record || !processIsAlive(Number(record.pid))) {
    for (const stale of [paths.pid, paths.ready]) {
      try { fs.unlinkSync(stale); } catch {}
    }
    return { stopped: false, reason: 'not_running' };
  }
  if (isUnreadyTurboServer(current)) {
    // Left loading by `ensure`; `stop` and `disable` must still be able to end it.
    await terminate(Number(record.pid), paths);
    return { stopped: true, pid: record.pid, was_loading: true };
  }
  if (!processLooksManaged(record, env)) {
    const from = record.server_script ? ` (recorded server_script: ${record.server_script})` : '';
    throw new Error(
      `refusing to stop pid ${record.pid}: its instance-token handshake does not match `
      + `this state dir${from}. If it is a Turbo server from another install, stop it there, `
      + `or kill the pid directly.`,
    );
  }
  process.kill(Number(record.pid), 'SIGTERM');
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && processIsAlive(Number(record.pid))) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  for (const stale of [paths.pid, paths.ready]) {
    try { fs.unlinkSync(stale); } catch {}
  }
  return { stopped: true, pid: record.pid };
}

async function fetchRecallHealth(url) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 500);
    const res = await fetch(new URL('/api/recall/health', url), { signal: controller.signal });
    clearTimeout(timer);
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

// A healthy watcher consumes an append within its 100 ms debounce. A second
// look this much later separates a stall from an append still in flight.
const FRESHNESS_GRACE_MS = 1000;

// `index_freshness: 'live'` used to mean only that the numbers came from the
// running process rather than ready.json. On 2026-09-25 a log replaced by
// write-temp-then-rename left the watcher bound to the unlinked inode, and
// status said "live" while Turbo served 2 of 69 hermes milestones. Answering a
// health request proves the process is up, not that its index still grows with
// the logs, so compare what the watcher has consumed with the logs on disk.
async function judgeFreshness(health, url) {
  // A service from before the watcher reported its positions cannot be judged.
  if (!health.watch) return { health, watch: null, freshness: 'unverified' };
  const first = watchSample(health.watch);
  let lag = watchLag(first);
  if (Object.values(lag).some((source) => source.stale)) {
    await new Promise((resolve) => setTimeout(resolve, FRESHNESS_GRACE_MS));
    const again = await fetchRecallHealth(url);
    // One look cannot tell a stall from an append in flight, so without the
    // second there is no verdict to give.
    if (!again?.watch) return { health, watch: null, freshness: 'unverified' };
    health = again;
    lag = watchLag(first, watchSample(again.watch));
  }
  const stale = Object.values(lag).some((source) => source.stale);
  return { health, watch: lag, freshness: stale ? 'stale' : 'live' };
}

const command = process.argv[2];

try {
  if (command === 'resolve') {
    const settings = readTurboConfig();
    // The session-start hook passes --record-install, so a copy is listed once
    // an agent has started a session with it and a checkout that only ran a
    // command or a test is not (installs.js).
    if (process.argv.includes('--record-install')) recordInstall();
    if (process.argv.includes('--json')) {
      console.log(JSON.stringify({ ...settings, install_notice: installNotice() }));
    } else {
      console.log([
        settings.enabled ? '1' : '0',
        settings.autoStart ? '1' : '0',
        settings.url,
        String(settings.timeoutMs),
        settings.file,
        // Appended, not inserted: callers read these fields by position.
        String(settings.slowAnswerMs),
      ].join('\t'));
    }
  } else if (command === 'enable' && process.argv.includes('--if-recommended')) {
    // The /carto path: turn Turbo on only where it is cheap (16 GB+ RAM and an
    // estimate within 8% of it). Elsewhere, report the plan and change nothing.
    const current = readTurboConfig();
    const plan = machineTurboPlan();
    if (current.enabled) {
      console.log(JSON.stringify({ action: 'already_enabled', plan }, null, 2));
    } else if (!plan.recommend) {
      console.log(JSON.stringify({ action: 'ask', plan }, null, 2));
    } else {
      const settings = updateTurboConfig({ enabled: true, auto_start: true });
      const service = process.argv.includes('--no-start') ? null : await ensureRunning();
      console.log(JSON.stringify({ action: 'enabled', config: settings.file, plan, service }, null, 2));
    }
  } else if (command === 'enable') {
    const url = option('--url');
    const idleRaw = option('--idle-minutes');
    const idle = idleRaw === '' ? undefined : Number(idleRaw);
    if (idle !== undefined && (!Number.isFinite(idle) || idle < 0)) {
      throw new Error('--idle-minutes must be 0 (never) or a positive number of minutes');
    }
    const timeoutRaw = option('--timeout');
    const current = readTurboConfig();
    const timeout = timeoutRaw ? Number(timeoutRaw) : current.timeoutMs;
    if (!Number.isFinite(timeout) || timeout < 100 || timeout > 30000) {
      throw new Error('--timeout must be between 100 and 30000 milliseconds');
    }
    const settings = updateTurboConfig({
      enabled: true,
      auto_start: true,
      url: validateTurboUrl(url || current.url),
      timeout_ms: timeout,
      ...(idle === undefined ? {} : { idle_minutes: idle }),
    });
    let service = null;
    if (!process.argv.includes('--no-start')) service = await ensureRunning();
    console.log(JSON.stringify({ enabled: true, config: settings.file, service }, null, 2));
  } else if (command === 'disable') {
    const settings = updateTurboConfig({ enabled: false });
    const service = process.argv.includes('--keep-running') ? null : await stopManaged();
    console.log(JSON.stringify({ enabled: false, config: settings.file, service }, null, 2));
  } else if (command === 'start' || command === 'ensure') {
    // `ensure` runs ahead of a recall, `start` in front of an operator.
    console.log(JSON.stringify(await ensureRunning(process.env, { leaveLoading: command === 'ensure' }), null, 2));
  } else if (command === 'stop') {
    console.log(JSON.stringify(await stopManaged(), null, 2));
  } else if (command === 'status') {
    const settings = effectiveTurboSettings();
    const service = managedServerRecord();
    // `http: "blocked"` on its own reads like a broken service. It is not:
    // recall has two transports and the file spool is complete. Name the
    // transport actually carrying queries so status answers "is recall working"
    // rather than only "did the listener bind".
    const httpState = service.ready?.http ?? null;
    // ready.json is written when the service starts, so its event count is a
    // spawn-time snapshot. The watcher keeps indexing for hours afterwards, and
    // an operator asking `status` whether the index is current was being shown
    // the number from whenever the process happened to boot. Ask the running
    // service when it can answer; fall back to the snapshot when it cannot
    // (a sandbox-blocked listener has no HTTP to ask).
    let live = null;
    let watch = null;
    let freshness = 'startup snapshot';
    if (service.alive && httpState === 'listening') {
      live = await fetchRecallHealth(settings.url);
      if (live) ({ health: live, watch, freshness } = await judgeFreshness(live, settings.url));
    }
    const transport = !service.alive
      ? 'none'
      : httpState === 'listening'
        ? 'http'
        : httpState === 'blocked'
          ? 'file (loopback listen denied by the sandbox)'
          : httpState === 'port_in_use'
            ? 'file (port already served by another instance)'
            : 'file';
    console.log(JSON.stringify({
      enabled: settings.enabled,
      auto_start: settings.autoStart,
      url: settings.url,
      timeout_ms: settings.timeoutMs,
      config: settings.file,
      idle_minutes: effectiveIdleMinutes(settings),
      memory: machineTurboPlan(),
      transport,
      installs: installReport(),
      service: {
        running: service.alive,
        compatible: service.compatible,
        http: httpState,
        events: live?.events ?? service.ready?.events ?? null,
        indexed_docs: live?.indexed_docs ?? service.ready?.indexed_docs ?? null,
        corpus_root: live?.corpus_root ?? null,
        heap_used_mb: live ? Math.round(live.process.heap_used / 1048576) : null,
        index_freshness: freshness,
        // Per log: bytes the watcher consumed against bytes on disk, and
        // whether it is bound to the file now at the path. `stale` marks a
        // log still behind after the grace period.
        watch,
        pid: service.record?.pid ?? null,
        ready: service.ready,
        log: service.paths.log,
      },
    }, null, 2));
  } else {
    usage();
    process.exitCode = 2;
  }
} catch (error) {
  console.error(`cartographer-turbo: ${error.message}`);
  process.exitCode = 1;
}
