// `/api/plans`, `/api/plans/doc`, `/api/plans/stream`: live roadmap desk for the
// Explorer UI host (2527), served beside `/api/trains` and `/api/internals` so it
// works whether `:2526` runs the full Explorer API or headless Turbo.
//
// Strictly read-only (`GET`/`HEAD` only, loopback Host/Origin/Sec-Fetch-Site guard).
// All disk and git reads run inside `plans-worker.js` under a stall watchdog.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateUiRequest } from './turbo-entry.js';
import { createPlansReader } from './plans.js';

const WATCH_REFRESH_MS = 60_000;
const DEBOUNCE_MS = 200;
const HEARTBEAT_MS = 25_000;
const REPO_KEY = /^[\w.-]+(?:\/[\w.-]+)?$/;

function defaultRoot(env) {
  return env.CARTOGRAPHER_DEV_DIR || path.join(os.homedir(), 'Documents', 'dev');
}

export function createPlansHandler({
  root,
  env = process.env,
  reader = null,
  watch = true,
} = {}) {
  const corpusRoot = path.resolve(root || defaultRoot(env));
  const ownReader = !reader;
  const plansReader = reader || createPlansReader();

  let closed = false;
  let revision = 1;
  const sseClients = new Set();
  const watchers = new Map(); // fileOrDir -> FSWatcher
  let debounceTimer = null;
  let pendingChanges = new Map(); // repo -> kind
  let watchRefreshTimer = null;

  function broadcast(payload) {
    const frame = `data: ${JSON.stringify(payload)}\n\n`;
    for (const client of sseClients) {
      try { client.res.write(frame); } catch {}
    }
  }

  function scheduleInvalidation(repo, kind) {
    if (closed) return;
    pendingChanges.set(repo || '*', kind);
    if (debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (closed || !pendingChanges.size) return;
      revision += 1;
      const changes = [...pendingChanges.entries()].map(([r, k]) => ({ repo: r, kind: k }));
      pendingChanges = new Map();
      broadcast({ type: 'plans_changed', revision, at: new Date().toISOString(), changes });
    }, DEBOUNCE_MS);
    debounceTimer.unref?.();
  }

  async function syncWatchers() {
    if (closed || !watch || !sseClients.size) return;
    let entries = [];
    try {
      entries = await plansReader.request({ action: 'discover', root: corpusRoot });
    } catch {
      return;
    }
    const desired = new Map();
    for (const e of entries) {
      desired.set(e.dirPath, {
        repo: e.repo,
        kind: 'plan-file',
        filter: (name) => !name || /^roadmap(?:\.archive)?\.(?:toml|json)$/i.test(String(name)),
      });
      const gitLogsDir = path.join(e.dirPath, '.git', 'logs');
      if (fs.existsSync(gitLogsDir)) {
        desired.set(gitLogsDir, {
          repo: e.repo,
          kind: 'git-ref',
          filter: (name) => !name || String(name) === 'HEAD',
        });
      }
      const trainDir = path.join(e.dirPath, '.git', 'release-train');
      if (fs.existsSync(trainDir)) {
        desired.set(trainDir, {
          repo: e.repo,
          kind: 'train',
          filter: () => true,
        });
      }
    }

    for (const [watchedPath, w] of watchers) {
      if (!desired.has(watchedPath)) {
        try { w.close(); } catch {}
        watchers.delete(watchedPath);
      }
    }

    for (const [targetPath, meta] of desired) {
      if (watchers.has(targetPath)) continue;
      try {
        const w = fs.watch(targetPath, { persistent: false }, (_eventType, filename) => {
          if (!meta.filter || meta.filter(filename)) {
            scheduleInvalidation(meta.repo, meta.kind);
          }
        });
        w.on('error', () => {
          try { w.close(); } catch {}
          watchers.delete(targetPath);
        });
        watchers.set(targetPath, w);
      } catch {}
    }
  }

  function clearWatchers() {
    for (const w of watchers.values()) {
      try { w.close(); } catch {}
    }
    watchers.clear();
    if (watchRefreshTimer) {
      clearInterval(watchRefreshTimer);
      watchRefreshTimer = null;
    }
  }

  async function ensureWatchLoop() {
    if (!watch || closed) return;
    await syncWatchers();
    if (!watchRefreshTimer && !closed && sseClients.size > 0) {
      watchRefreshTimer = setInterval(() => { void syncWatchers(); }, WATCH_REFRESH_MS);
      watchRefreshTimer.unref?.();
    }
  }

  const handler = async (req, res, next) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (!['/api/plans', '/api/plans/doc', '/api/plans/stream'].includes(url.pathname)) {
      return next();
    }
    const reply = (status, body) => {
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify(body));
    };

    try {
      validateUiRequest(req, false);
    } catch (error) {
      return reply(error.status || 403, { error: error.message });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return reply(405, { error: 'Method not allowed' });
    }

    if (url.pathname === '/api/plans/stream') {
      const hb = setInterval(() => {
        try { res.write(': keepalive\n\n'); } catch {}
      }, HEARTBEAT_MS);
      hb.unref?.();
      const client = { res, hb };
      sseClients.add(client);
      req.on('close', () => {
        clearInterval(hb);
        sseClients.delete(client);
        if (!sseClients.size) clearWatchers();
      });
      await ensureWatchLoop();
      if (res.writableEnded || closed) return;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
      });
      res.write(`data: ${JSON.stringify({ type: 'ready', revision, at: new Date().toISOString() })}\n\n`);
      return;
    }

    if (url.pathname === '/api/plans/doc') {
      const repo = url.searchParams.get('repo') || '';
      const item = url.searchParams.get('item') || '';
      const slot = url.searchParams.get('slot') || '';
      if (!REPO_KEY.test(repo) || repo.includes('..') || !item || !slot) {
        return reply(400, { error: 'repo, item and slot are required' });
      }
      try {
        const doc = await plansReader.request({ action: 'doc', root: corpusRoot, repo, item, slot });
        return reply(200, doc);
      } catch (error) {
        return reply(error.status || 500, { error: error.message || 'Document read failed' });
      }
    }

    // `/api/plans` index or `?repo=<repoKey>` single plan
    const wanted = url.searchParams.get('repo') || '';
    if (wanted && (!REPO_KEY.test(wanted) || wanted.includes('..'))) {
      return reply(400, { error: `Invalid repo key '${wanted}'` });
    }
    try {
      const snapshot = await plansReader.request({
        action: 'snapshot',
        root: corpusRoot,
        repo: wanted || null,
      });
      if (wanted && !snapshot) {
        return reply(404, { error: `No roadmap found for '${wanted}'` });
      }
      return reply(200, { revision, ...snapshot });
    } catch (error) {
      return reply(error.status || 500, { error: error.message || 'Plans read failed' });
    }
  };

  handler.close = () => {
    if (closed) return;
    closed = true;
    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
    clearWatchers();
    for (const client of sseClients) {
      clearInterval(client.hb);
      try { client.res.end(); } catch {}
    }
    sseClients.clear();
    if (ownReader) plansReader.close();
  };

  // Test/hook invalidation helper
  handler.invalidate = (repo = '*', kind = 'manual') => scheduleInvalidation(repo, kind);

  return handler;
}

export function plansUiPlugin(options) {
  const handlers = new Set();
  const install = (server) => {
    const handler = createPlansHandler(options);
    handlers.add(handler);
    server.middlewares.use(handler);
    server.httpServer?.once('close', () => {
      handlers.delete(handler);
      handler.close();
    });
  };
  return {
    name: 'cartographer-plans',
    configureServer(server) { install(server); },
    configurePreviewServer(server) { install(server); },
    closeBundle() {
      for (const h of handlers) h.close();
      handlers.clear();
    },
  };
}
