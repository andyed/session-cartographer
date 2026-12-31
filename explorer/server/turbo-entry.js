import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { effectiveTurboSettings } from '../../scripts/turbo-common.js';
import { assertLoopbackRequest } from './loopback-guard.js';

const exec = promisify(execFile);
const controllerPath = fileURLToPath(new URL('../../scripts/cartographer-turbo.js', import.meta.url));
const ACTIONS = new Set(['enable', 'start', 'refresh']);
const MEMORY_PATHS = new Set(['/api/memory/health', '/api/memory/activity', '/api/memory/state', '/api/memory/session', '/api/memory/file', '/api/memory/file/open', '/api/memory/recall', '/api/memory/recall/call', '/api/memory/day']);

function reply(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(body));
}

function failure(status, message) {
  return Object.assign(new Error(message), { status });
}

// This runs on the UI host, which remains available while the warm backend is
// stopped. Keep all service/config ownership in the portable controller.
async function runManagedController(command, env) {
  if (!['status', 'enable', 'start', 'stop'].includes(command)) throw new Error('Unsupported Turbo command');
  try {
    const { stdout } = await exec(process.execPath, [controllerPath, command], {
      env, timeout: command === 'status' ? 5000 : 40000, maxBuffer: 65536,
    });
    return JSON.parse(stdout);
  } catch (error) {
    const detail = String(error.stderr || error.message || 'Unknown error').trim().slice(0, 500);
    throw new Error(`Turbo ${command} failed: ${detail}`);
  }
}

async function readResponseJson(response, limit = 8 * 1024 * 1024) {
  if (Number(response.headers.get('content-length')) > limit) throw new Error('Turbo response is too large');
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Turbo returned an empty response');
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error('Turbo response is too large');
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function memoryHealth(url, fetchImpl) {
  try {
    const response = await fetchImpl(new URL('/api/memory/health', url), {
      signal: AbortSignal.timeout(1000), redirect: 'error',
    });
    if (!response.ok) return null;
    const body = await readResponseJson(response, 65536);
    return body?.status === 'ok' && body?.contract_version === 1 ? body : null;
  } catch {
    return null;
  }
}

// UI middleware runs before Vite's own host guard, so every local API mounted
// there must validate its origin before serving private corpus data. The
// host/origin half is the guard every listener shares (loopback-guard.js); a
// mutation also demands an Origin and the explicit action header.
export function validateUiRequest(req, mutation, action = 'start') {
  assertLoopbackRequest(req, { requireOrigin: mutation });
  if (mutation && (
    req.headers['x-cartographer-action'] !== action
    || !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')
  )) throw failure(403, action === 'start' ? 'Turbo start requires an explicit JSON action' : 'This request requires an explicit JSON action');
}

function readAction(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let size = 0;
    let rejected = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 2048) {
        rejected = true;
        reject(failure(413, 'Turbo action is too large'));
      }
      if (!rejected) raw += chunk.toString('utf8');
    });
    req.on('error', reject);
    req.on('end', () => {
      if (rejected) return;
      try {
        const body = JSON.parse(raw);
        if (!body || Array.isArray(body) || Object.keys(body).length !== 1 || !ACTIONS.has(body.action)) throw new Error();
        resolve(body.action);
      } catch {
        reject(failure(400, 'Choose enable, start, or refresh from the current Turbo status'));
      }
    });
  });
}

export function createTurboEntryMiddleware({
  env = process.env,
  runController = runManagedController,
  fetchImpl = fetch,
  probeMemory = (url) => memoryHealth(url, fetchImpl),
  startupProbeMs = 3000,
} = {}) {
  let startup = null;

  async function status() {
    const settings = effectiveTurboSettings(env);
    const [control, memory] = await Promise.all([
      runController('status', env), probeMemory(settings.url),
    ]);
    const service = control.service || {};
    const ready = Boolean(memory);
    return {
      enabled: control.enabled === true,
      running: service.running === true || ready,
      ready,
      action: ready ? null : service.running ? 'refresh' : control.enabled ? 'start' : 'enable',
      url: settings.url,
      service: {
        managed: service.running === true,
        compatible: service.compatible === true,
        http: service.http || null,
        runtime_version: service.ready?.runtime_version || null,
      },
      memory,
    };
  }

  async function launch(action) {
    const before = await status();
    if (before.ready) return before;
    if (action !== before.action) throw failure(409, 'Turbo status changed. Review the current action and try again');
    if (action === 'refresh') await runController('stop', env);
    await runController(action === 'enable' ? 'enable' : 'start', env);
    const deadline = Date.now() + startupProbeMs;
    do {
      const after = await status();
      if (after.ready) return after;
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 150));
    } while (Date.now() < deadline);
    throw failure(503, 'Turbo started, but its working-memory API is unavailable. Check the configured port and update the running Cartographer installation');
  }

  return async function turboEntry(req, res, next) {
    const pathname = req.url?.split('?')[0];
    if (!['/api/turbo/status', '/api/turbo/start'].includes(pathname) && !MEMORY_PATHS.has(pathname)) return next();
    try {
      const mutation = pathname === '/api/turbo/start';
      // Opening a file in an editor is forwarded like a read, but it is a POST
      // with its own action header, checked here and again by the API.
      const opening = pathname === '/api/memory/file/open';
      validateUiRequest(req, mutation || opening, opening ? 'open-file' : 'start');
      if (req.method !== (mutation || opening ? 'POST' : 'GET')) throw failure(405, 'Method not allowed');
      if (pathname === '/api/turbo/status') return reply(res, 200, await status());
      if (mutation) {
        const action = await readAction(req);
        if (!startup) {
          const pending = launch(action);
          startup = { action, pending };
          pending.finally(() => { if (startup?.pending === pending) startup = null; }).catch(() => {});
        } else if (startup.action !== action) {
          throw failure(409, 'Another Turbo action is already running');
        }
        return reply(res, 200, await startup.pending);
      }
      if (req.url.length > 4096) throw failure(400, 'Memory request URL is too long');
      const { url } = effectiveTurboSettings(env);
      const target = new URL(req.url, url);
      const hours = Number(target.searchParams.get('hours') ?? 24);
      const span = Date.parse(target.searchParams.get('through')) - Date.parse(target.searchParams.get('from'));
      const wide = (Number.isInteger(hours) && hours > 24 && hours <= 2160) || (span > 86400000 && span <= 90 * 86400000);
      const download = pathname === '/api/memory/file' && target.searchParams.get('download') === '1';
      // The day digest asks git about every commit in a day; its own budget is 30 s.
      const dayDigest = pathname === '/api/memory/day';
      const controller = new AbortController();
      const abort = () => controller.abort();
      res.once?.('close', abort);
      try {
        const response = await fetchImpl(target, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(wide || download || dayDigest ? 60000 : 10000)]),
          redirect: 'error', headers: { Accept: download ? 'application/octet-stream' : 'application/json', ...(opening ? { 'x-cartographer-action': 'open-file', 'content-type': 'application/json' } : {}) },
          ...(opening ? { method: 'POST', body: '{}' } : {}),
        });
        if (download && response.ok && response.headers.get('content-type') === 'application/octet-stream') {
          const headers = { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "sandbox; default-src 'none'" };
          for (const name of ['content-length', 'content-disposition']) {
            const value = response.headers.get(name);
            if (value) headers[name] = value;
          }
          res.writeHead(response.status, headers);
          await pipeline(Readable.fromWeb(response.body), res);
          return;
        }
        // Even a single busy day carries the complete evidence index. Give
        // successful state snapshots the wide-window budget at every duration.
        const snapshot = pathname === '/api/memory/state' && response.ok;
        return reply(res, response.status, await readResponseJson(response, wide || snapshot ? 64 * 1024 * 1024 : undefined));
      } finally {
        res.removeListener?.('close', abort);
      }
    } catch (error) {
      if (!res.headersSent) reply(res, error.status || 503, { error: String(error.message || 'Turbo is unavailable').slice(0, 700) });
      else res.destroy();
    }
  };
}

export function turboEntryPlugin(options) {
  return {
    name: 'cartographer-turbo-entry',
    configureServer(server) { server.middlewares.use(createTurboEntryMiddleware(options)); },
    configurePreviewServer(server) { server.middlewares.use(createTurboEntryMiddleware(options)); },
  };
}
