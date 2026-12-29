import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LOG_FILE_NAMES } from '../explorer/server/jsonl.js';

export function turboConfigPath(env = process.env) {
  if (env.CARTOGRAPHER_CONFIG) return path.resolve(env.CARTOGRAPHER_CONFIG);
  const configRoot = env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(configRoot, 'session-cartographer', 'config.json');
}

export function turboDevDir(env = process.env) {
  return path.resolve(env.CARTOGRAPHER_DEV_DIR || path.join(os.homedir(), 'Documents', 'dev'));
}

export function turboStateDir(env = process.env) {
  return path.resolve(
    env.CARTOGRAPHER_TURBO_STATE_DIR || path.join(turboDevDir(env), '.carto', 'turbo'),
  );
}

export function turboPaths(env = process.env) {
  const state = turboStateDir(env);
  return {
    state,
    requests: path.join(state, 'requests'),
    pid: path.join(state, 'server.json'),
    ready: path.join(state, 'ready.json'),
    log: path.join(state, 'server.log'),
    // Held by the one controller that is spawning a server; see ensureRunning.
    startLock: path.join(state, 'start.lock'),
  };
}

/**
 * Whether a running server of `serverVersion` can answer a controller of
 * `ownVersion`. The recall contract version is the compatibility gate and is
 * checked separately; this only decides who replaces whom. A newer server is
 * kept, so an agent whose plugin lags a release does not kill the service the
 * other agents share. Until 2026-12-10 the test was equality, and Antigravity
 * on 0.10.2 beside Claude and Codex on 0.10.3 restarted the service at nearly
 * every switch between agents (about 50 cold loads of 5-11 s in two weeks,
 * each one a window for a caller to drop to the portable CLI). An older server
 * is still replaced, which is how a release reaches a long-running service.
 * Versions that do not parse as dotted integers fall back to equality.
 */
export function runtimeServes(serverVersion, ownVersion) {
  if (serverVersion === ownVersion) return true;
  const parse = (value) => {
    const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(value ?? ''));
    return match ? match.slice(1).map(Number) : null;
  };
  const server = parse(serverVersion);
  const own = parse(ownVersion);
  if (!server || !own) return false;
  for (let i = 0; i < 3; i += 1) {
    if (server[i] !== own[i]) return server[i] > own[i];
  }
  return true;
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(file, value, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode });
  fs.renameSync(temporary, file);
  try { fs.chmodSync(file, mode); } catch {}
}

export function validateTurboUrl(raw) {
  let parsed;
  try {
    parsed = new URL(raw || 'http://127.0.0.1:2526');
  } catch {
    throw new Error(`invalid Turbo URL: ${raw}`);
  }
  const loopback = new Set(['127.0.0.1', 'localhost', '[::1]']);
  if (parsed.protocol !== 'http:' || !loopback.has(parsed.hostname)) {
    throw new Error('Turbo URL must be an http:// loopback address');
  }
  if (parsed.username || parsed.password || (parsed.pathname !== '/' && parsed.pathname !== '')) {
    throw new Error('Turbo URL must contain only a loopback origin');
  }
  return parsed.origin;
}

// How long a recall waits for the warm service before running the portable
// CLI. It has to cover the service's slow tail, not its median: missing the
// budget costs a 9-85 s portable search, so a budget below the tail never makes
// a call faster. The semantic stage runs 165 ms at p50 and 988 ms at p95, and
// reached 2.7 s at most over 338 served calls (2026-09-01 to 09-26), when the
// old 1.5 s budget turned each of those into a fallback.
export const TURBO_TIMEOUT_DEFAULT_MS = 4000;

// How much longer a recall waits once the service has the request and is only
// slow. After the budget above, the alternative is the portable CLI, and under
// the load that makes the service slow it is far slower: the three timeouts
// between 2026-12-10 and 12-29 cost 76, 116 and 102 s, while every one of 1,472
// answered recalls finished inside 3.7 s. Kept short of open-ended because
// the MCP server ends a search at 120 s, portable time included.
// `turbo.slow_answer_ms` sets it; 0 restores the old hand-over at the budget.
export const TURBO_SLOW_ANSWER_DEFAULT_MS = 12000;

export function readTurboConfig(env = process.env) {
  const file = turboConfigPath(env);
  const config = readJson(file, {});
  const turbo = config && typeof config.turbo === 'object' ? config.turbo : {};
  const timeout = Number(turbo.timeout_ms ?? TURBO_TIMEOUT_DEFAULT_MS);
  const slowAnswer = Number(turbo.slow_answer_ms ?? TURBO_SLOW_ANSWER_DEFAULT_MS);
  return {
    file,
    config,
    enabled: turbo.enabled === true,
    autoStart: turbo.auto_start !== false,
    url: validateTurboUrl(turbo.url || 'http://127.0.0.1:2526'),
    timeoutMs: Number.isFinite(timeout) && timeout >= 100 && timeout <= 30000 ? timeout : TURBO_TIMEOUT_DEFAULT_MS,
    slowAnswerMs: Number.isFinite(slowAnswer) && slowAnswer >= 0 && slowAnswer <= 30000
      ? slowAnswer : TURBO_SLOW_ANSWER_DEFAULT_MS,
    // null means "not chosen": the machine's memory plan picks at spawn time.
    idleMinutes: Number.isFinite(Number(turbo.idle_minutes)) && Number(turbo.idle_minutes) >= 0
      && turbo.idle_minutes !== null && turbo.idle_minutes !== ''
      ? Number(turbo.idle_minutes) : null,
  };
}

export function effectiveTurboSettings(env = process.env) {
  const configured = readTurboConfig(env);
  const envTimeout = Number(env.CARTOGRAPHER_TURBO_TIMEOUT_MS || configured.timeoutMs);
  // A budget set for one call is a hard limit: that caller chose how long to wait.
  const slowAnswerMs = env.CARTOGRAPHER_TURBO_TIMEOUT_MS ? 0 : configured.slowAnswerMs;
  return {
    ...configured,
    slowAnswerMs,
    url: validateTurboUrl(env.CARTOGRAPHER_TURBO_URL || configured.url),
    timeoutMs: Number.isFinite(envTimeout) && envTimeout >= 100 && envTimeout <= 30000
      ? envTimeout
      : configured.timeoutMs,
  };
}

/**
 * How long `start` waits for a spawned server's ready.json before killing it.
 *
 * The default was 5 s, set when spawn-to-ready measured 2,059 ms at 158k
 * events (2026-09-26). The corpus load grows with the corpus: 4,214–4,607 ms
 * at 270–291k events (2026-11-05..14), and on 2026-11-14 a restart at load
 * average 18 on 16 CPUs was killed at 5,000 ms before the child wrote
 * ready.json, as its `[turbo-control]` line in server.log says; the retry
 * loaded 293,591 events in 4,904 ms. A kill is the worst outcome here, not a
 * safe one: `ensure` runs ahead of a recall, so that recall waits the whole
 * budget, falls back to the portable CLI anyway, and leaves no server, and the
 * next recall pays it all again. 20 s is four times the measured load and
 * stays under the 30 s the MCP server gives `ensure` (QUICK_TIMEOUT_MS), so a
 * slow start is waited for rather than killed by either side.
 * `CARTOGRAPHER_TURBO_READY_TIMEOUT_MS` sets the budget outright.
 */
export const TURBO_READY_TIMEOUT_DEFAULT_MS = 20000;
export function turboReadyTimeoutMs(settings, env = process.env) {
  const raw = env.CARTOGRAPHER_TURBO_READY_TIMEOUT_MS;
  const explicit = Number(raw);
  if (raw && Number.isFinite(explicit) && explicit >= 500 && explicit <= 120000) return explicit;
  return Math.max(TURBO_READY_TIMEOUT_DEFAULT_MS, Number(settings?.timeoutMs) || 0);
}

/**
 * How long a spawned server may keep loading after a recall stops waiting.
 *
 * `ensure` runs ahead of every recall. It used to kill a child still loading at
 * the ready deadline, so under load each recall paid 20 s, killed a server that
 * was nearly up, and left the next recall to start over: on 2026-12-01, six
 * starts were killed in 95 minutes. A load has taken 60 s on this corpus
 * (2026-12-27). Now the caller stops waiting and the child goes on; later
 * callers join it. A child still not ready after this long is reaped by the
 * next controller. An operator's `start` or `enable` still reaps at its own
 * deadline, because the operator is there to retry.
 */
export const TURBO_START_ABANDON_DEFAULT_MS = 180000;
export function turboStartAbandonMs(env = process.env) {
  const raw = env.CARTOGRAPHER_TURBO_START_ABANDON_MS;
  const explicit = Number(raw);
  return raw && Number.isFinite(explicit) && explicit >= 500 && explicit <= 600000
    ? explicit : TURBO_START_ABANDON_DEFAULT_MS;
}

export function updateTurboConfig(changes, env = process.env) {
  const current = readTurboConfig(env);
  const next = {
    ...(current.config && typeof current.config === 'object' ? current.config : {}),
    version: 1,
    turbo: {
      ...(current.config?.turbo && typeof current.config.turbo === 'object'
        ? current.config.turbo
        : {}),
      ...changes,
    },
  };
  writeJsonAtomic(current.file, next);
  return readTurboConfig(env);
}

export function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Sandboxed Codex callers can see the host process but cannot signal it;
    // kill(pid, 0) reports EPERM in that case, which is positive existence
    // evidence rather than a dead process.
    if (error?.code === 'EPERM') return true;
    return false;
  }
}

// ─── Memory plan ─────────────────────────────────────────────────────────────
// Turbo holds the whole corpus resident, so whether it should run by default is
// a question about this machine's RAM. The estimate is per log ROW, because
// rows are what can be counted cheaply before Turbo runs; Turbo loads fewer
// events than rows (duplicates and id-less rows drop out). Measured 2026-09-23:
// a headless service held 674 MB RSS for 263,393 rows (149.8k loaded events),
// about 2.6 KB per row. That single point includes fixed startup overhead, so
// it overstates a large corpus and understates a tiny one.
export const TURBO_BYTES_PER_LOG_ROW = 2600;
// Machines with at least this much RAM get Turbo by default from /carto.
export const TURBO_AUTO_MIN_RAM_BYTES = 16 * 1024 ** 3;
// Even on those, a corpus whose estimate exceeds this share of RAM asks first.
export const TURBO_AUTO_MAX_RAM_SHARE = 0.08;
// Below the RAM floor, a service nobody configured otherwise exits when idle.
export const TURBO_SMALL_MACHINE_IDLE_MINUTES = 30;

/** Count rows without parsing them: one JSONL row per line, in the files Turbo loads. */
export function countCorpusRows(env = process.env) {
  const dev = turboDevDir(env);
  let rows = 0;
  for (const name of Object.values(LOG_FILE_NAMES)) {
    let fd;
    try { fd = fs.openSync(path.join(dev, name), 'r'); } catch { continue; }
    try {
      const buffer = Buffer.allocUnsafe(1 << 20);
      let bytes;
      // indexOf is native memchr. The byte loop it replaced cost 955 of the
      // 1,121 ms CPU in `status` on a 450 MB corpus, and the Memory tab runs
      // `status` before each of its polls (2.2-5 s wall at load 20+).
      while ((bytes = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
        const chunk = buffer.subarray(0, bytes);
        for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, i + 1)) rows += 1;
      }
    } finally {
      fs.closeSync(fd);
    }
  }
  return rows;
}

/** Physical RAM; CARTOGRAPHER_TURBO_TOTAL_MEM_BYTES overrides it for tests. */
export function totalMemoryBytes(env = process.env) {
  const override = Number(env.CARTOGRAPHER_TURBO_TOTAL_MEM_BYTES);
  return Number.isFinite(override) && override > 0 ? override : os.totalmem();
}

/**
 * Decide whether Turbo should run by default on this machine.
 * `recommend` is true only with 16 GB+ RAM and an estimate within 8% of it.
 */
export function turboMemoryPlan({ totalMemBytes, logRows }) {
  const estimateBytes = Math.max(0, logRows) * TURBO_BYTES_PER_LOG_ROW;
  const share = totalMemBytes > 0 ? estimateBytes / totalMemBytes : 1;
  const largeMachine = totalMemBytes >= TURBO_AUTO_MIN_RAM_BYTES;
  const recommend = largeMachine && share <= TURBO_AUTO_MAX_RAM_SHARE;
  return {
    log_rows: logRows,
    estimate_mb: Math.round(estimateBytes / 1048576),
    total_ram_gb: Math.round((totalMemBytes / 1024 ** 3) * 10) / 10,
    share_of_ram: Math.round(share * 1000) / 1000,
    recommend,
    reason: !largeMachine ? 'under_16gb_ram' : recommend ? 'fits' : 'corpus_over_8pct_of_ram',
    default_idle_minutes: largeMachine ? 0 : TURBO_SMALL_MACHINE_IDLE_MINUTES,
  };
}

export function machineTurboPlan(env = process.env) {
  return turboMemoryPlan({ totalMemBytes: totalMemoryBytes(env), logRows: countCorpusRows(env) });
}
