// `/api/trains`: release-train state for the UI host (2527), served beside
// Internals so it needs neither the warm API nor Turbo. Contract and ownership:
// docs/RELEASE_TRAINS.md.
import path from 'node:path';
import os from 'node:os';
import { validateUiRequest } from './turbo-entry.js';
import { discoverTrainRepos, readTrainState, TRAIN_CONTRACT } from './release-trains.js';

const DISCOVERY_TTL_MS = 60_000;

function defaultRoot(env) {
  return env.CARTOGRAPHER_DEV_DIR || path.join(os.homedir(), 'Documents', 'dev');
}

export function createTrainsHandler({ root, env = process.env, readState = readTrainState, discover = discoverTrainRepos } = {}) {
  const corpusRoot = root || defaultRoot(env);
  let discovered = null;
  let discoveredAt = 0;
  const repos = () => {
    if (!discovered || Date.now() - discoveredAt > DISCOVERY_TTL_MS) {
      discovered = discover(corpusRoot);
      discoveredAt = Date.now();
    }
    return discovered;
  };

  return async (req, res, next) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname !== '/api/trains') return next();
    const reply = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    // Same Host/Origin/Sec-Fetch-Site guard as every UI-host route: the state
    // names local paths and session ids, so a rebound page must not read it.
    try { validateUiRequest(req, false); } catch (error) { return reply(error.status || 403, { error: error.message }); }
    if (req.method !== 'GET' && req.method !== 'HEAD') return reply(405, { error: 'Method not allowed' });
    const known = repos();
    const wanted = url.searchParams.get('repo');
    try {
      if (!wanted) {
        // The index: every repo with a train, and a one-line state for each.
        const trains = await Promise.all(known.map(async ({ repo, path: repoPath }) => {
          let s;
          try { s = await readState(repoPath); } catch (error) { console.error('[trains]', repo, error.message); }
          if (!s) return { repo, state: 'unavailable', health: { level: 'amber', code: 'unavailable' } };
          return {
            repo,
            state: s?.train?.active ? s.train.state : 'idle',
            queued: s?.queue.length ?? 0,
            held: s?.held.length ?? 0,
            staging: s?.staging?.commit ?? null,
            health: s?.health ?? null,
          };
        }));
        return reply(200, { contract: TRAIN_CONTRACT, root: corpusRoot, trains });
      }
      const match = known.find((r) => r.repo === wanted);
      if (!match) return reply(404, { error: `no release train found for '${wanted}'`, known: known.map((r) => r.repo) });
      const state = await readState(match.path);
      if (!state) return reply(404, { error: `${wanted} has no .git/release-train directory` });
      return reply(200, state);
    } catch (error) {
      console.error('[trains]', error.message);
      return reply(500, { error: 'release train read failed' });
    }
  };
}

export function trainsUiPlugin(options) {
  const install = (server) => server.middlewares.use(createTrainsHandler(options));
  // Registered before Vite's /api proxy, like Internals.
  return {
    name: 'cartographer-trains',
    configureServer(server) { install(server); },
    configurePreviewServer(server) { install(server); },
  };
}
