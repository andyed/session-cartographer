import express from 'express';
import { readAllEvents, watchFiles, LOG_FILES, logHealth, isHighSignal, CORPUS_ROOT, mergeDuplicateEvent } from './jsonl.js';
import { buildIndex, addToIndex } from './bm25.js';
import { hybridSearch, computeFacets, parseTimeArg } from './search.js';
import { executeRecall, recallHealth, recallIndexGeneration } from './recall.js';
import { RecallContractError } from './recall-contract.js';
import { executeFacts } from './facts.js';
import { createMemoryHandler } from './memory.js';
import { createCallEvidenceSource } from './call-evidence.js';
import { createTranscriptEnricher } from './memory-transcript.js';
import { artifactHeaders, canonicalSessionArtifacts, createSessionArtifactCache, documentHeaders } from './session-artifacts.js';
import { createImageWall, IMAGE_WALL_DAYS, IMAGE_WALL_SCOPES } from './image-wall.js';
import { createGuardedInspector } from './guarded-open.js';
import { createThumbnailer, snapThumbWidth } from './image-thumbs.js';
import { pipeline } from 'node:stream/promises';
import {
  FACTS_CONTRACT_VERSION,
  FACTS_VERBS,
  FactsContractError,
} from './facts-contract.js';
import { antigravitySessionIndex, codexSessionIndex, cursorSessionIndex, isAllowedTranscriptPath, isSqliteLocator, normalizeTranscriptEntries, readTranscriptEntries, resolveTranscriptPath, transcriptRoots } from './transcripts.js';
import { COMPRESSED_UNREADABLE, canReadZstd, isCompressedTranscript } from '../../scripts/transcript-file.js';
import { summarizeSessions } from './sessions.js';
import { sessionFlowmap } from './flowmap.js';
import { MAX_FOCUS_DURATION_MS } from '../shared/focus.js';

const DAY_MS = 24 * 60 * 60 * 1000;
import { createInternalsHandler } from './internals-route.js';
import { createRecallOriginSource } from './recall-origin.js';
import { guardLoopback } from './loopback-guard.js';
import { ensurePayloadIndexes, missingPayloadIndexes, PAYLOAD_INDEXES } from '../../scripts/qdrant-collection.js';
import { qdrantFetch } from '../../scripts/qdrant-auth.js';
import { accessSync, closeSync, constants, createReadStream, existsSync, realpathSync, statSync } from 'fs';
import { resolve } from 'path';
import { homedir } from 'os';

function indexEventsById(list) {
  const map = new Map();
  for (const event of list) {
    if (event.event_id && !map.has(event.event_id)) map.set(event.event_id, event);
  }
  return map;
}

/** Create the Explorer API without binding a port or owning process signals.
 * Loading the corpus and starting watchers happen only when this is called.
 */
export function createExplorerApp() {
  const app = express();
  // One inspector, so a folder macOS keeps closed is learned once for every
  // route that opens corpus-named files (guarded-open.js).
  const inspector = createGuardedInspector();
  const artifactCache = createSessionArtifactCache({ inspector });
  const imageWall = createImageWall({ inspector });
  const thumbnailer = createThumbnailer();
  // First, so a rebound or cross-site request is refused before its body is
  // parsed. The headless Turbo server binds this same port and runs the same
  // guard (loopback-guard.js); the UI host checks again before mounting this app.
  app.use(guardLoopback);
  app.use(express.json({ limit: '1mb' }));

  let events;
  let index;
  // The live-append path needs the same identity check readAllEvents applies at
  // load. Each log has its own watcher, so an event written to both changelog
  // and a domain log is delivered once per file.
  let byEventId;

  // ─── SSE clients ───
  const sseClients = new Set();
  const heartbeats = new Set();
  let closed = false;

  // ─── Watch for new events ───
  // A rewrite of history cannot be repaired by appending: every already-indexed
  // record keeps its stale value. Reload from disk instead.
  // Counts every change to the stored corpus, merges included: the Memory desk
  // reuses a snapshot only while this and the array's shape are unchanged.
  let corpusGeneration = 0;
  function reloadCorpus(source) {
    if (closed) return;
    corpusGeneration += 1;
    events = readAllEvents();
    index = buildIndex(events);
    byEventId = indexEventsById(events);
    console.log(`Reloaded corpus after in-place rewrite of ${source}: ${events.length} events`);
  }

  // Armed before the load (see watchFiles): a watcher armed after it started
  // past every event appended while the corpus loaded.
  const stopWatching = watchFiles((newEvents) => {
    if (closed) return;
    corpusGeneration += 1;

    // A second copy is the same event arriving from another log, or a row the
    // load read and the watcher delivered as well, not news: fold its fields
    // in and drop it. Appending it again would leave the feed rendering one
    // event twice and stream it twice to live clients.
    const fresh = [];
    for (const event of newEvents) {
      const id = event.event_id;
      if (id && byEventId.has(id)) {
        mergeDuplicateEvent(byEventId.get(id), event, event._source);
        continue;
      }
      if (id) byEventId.set(id, event);
      fresh.push(event);
    }
    if (fresh.length === 0) return;

    for (const event of fresh) {
      events.unshift(event); // newest first
      addToIndex(index, event);
    }

    // Push high-signal events to SSE clients
    const highSignal = fresh.filter(isHighSignal);
    for (const res of sseClients) {
      for (const event of highSignal) {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      }
    }
  }, reloadCorpus);

  // ─── Load events + build BM25 index ───
  console.log('Loading events...');
  events = readAllEvents();
  index = buildIndex(events);
  byEventId = indexEventsById(events);
  console.log(`Loaded ${events.length} events, ${index.docs.size} docs in BM25 corpus (avgdl: ${index.avgdl.toFixed(1)} tokens).`);

  // ─── Endpoints ───

  const transcriptEnricher = createTranscriptEnricher();
  // One rollout reader for both consumers: the Memory Desk's Recall view and
  // Internals' recall origins both need which Codex session minted a call.
  const callEvidence = createCallEvidenceSource();
  const handleMemory = createMemoryHandler({ getEvents: () => events, getRevision: () => corpusGeneration, transcriptEnricher, callEvidence });
  app.use(async (req, res, next) => {
    if (!await handleMemory(req, res)) next();
  });

  let indexBootstrap = null;
  // `status` covers the keyword corpus this process serves: "degraded" when a
  // log that exists failed its last read, so the events it holds are missing
  // from every answer (`load_errors` names it). Torn rows are counted in
  // `logs` without changing it: they are history a repair script restores, not
  // a log that is down. Qdrant and the embedder are optional and report their
  // own fields.
  app.get('/api/health', async (_req, res) => {
    const files = {};
    for (const [source, path] of Object.entries(LOG_FILES)) {
      try {
        statSync(path);
        files[source] = true;
      } catch {
        files[source] = false;
      }
    }
    const { load_errors: loadErrors, logs } = logHealth();

    let qdrant = false;
    let qdrantRefused = false;
    let payloadIndexes = null;
    try {
      const qdrantUrl = process.env.CARTOGRAPHER_QDRANT_URL || 'http://localhost:6333';
      const collection = process.env.CARTOGRAPHER_COLLECTION || 'session-cartographer';
      // Probes get a deadline: a wedged service would otherwise hold the
      // health answer open with no limit (both answer in ~65 ms at load 68).
      const r = await qdrantFetch(`${qdrantUrl}/collections/${collection}`, { signal: AbortSignal.timeout(2000) });
      qdrant = r.ok;
      // A keyed Qdrant refusing a missing or wrong key is up, not down; say
      // which, or `qdrant: false` sends the user looking for a dead process.
      qdrantRefused = r.status === 401 || r.status === 403;
      if (r.ok) {
        // This is the existence check an upgraded install reaches before any
        // reindex, so it is where a collection that predates the payload
        // indexes gets them (scripts/qdrant-collection.js has the numbers).
        // One build at a time: a poll that lands during the ~1 s build joins
        // it rather than issuing a second PUT.
        const missing = missingPayloadIndexes(await r.json());
        if (missing.length === 0) {
          payloadIndexes = { present: PAYLOAD_INDEXES.map((ix) => ix.field), created: [], failed: [] };
        } else {
          indexBootstrap ??= ensurePayloadIndexes({ qdrantUrl, collection, log: (line) => console.log(line) })
            .finally(() => { indexBootstrap = null; });
          const { present, created, failed } = await indexBootstrap;
          payloadIndexes = { present, created, failed };
        }
      }
    } catch (error) {
      if (qdrant) console.error('[health] payload index bootstrap failed:', error.message);
    }

    let embed = false;
    try {
      const r = await fetch(
        (process.env.CARTOGRAPHER_EMBED_URL || 'http://localhost:8890/v1/embeddings').replace('/v1/embeddings', '/health'),
        { signal: AbortSignal.timeout(2000) },
      );
      embed = r.ok;
    } catch {}

    res.json({
      status: Object.keys(loadErrors).length ? 'degraded' : 'ok',
      events: events.length, files, load_errors: loadErrors, logs, qdrant, payload_indexes: payloadIndexes, embed,
      ...(qdrantRefused ? { qdrant_error: 'unauthorized' } : {}),
    });
  });

  app.get('/api/recall/health', (_req, res) => {
    res.json(recallHealth({ events, index, watch: stopWatching.positions() }));
  });

  app.post('/api/recall', async (req, res) => {
    try {
      res.json(await executeRecall({ events, index }, req.body));
    } catch (error) {
      const status = error instanceof RecallContractError ? error.status : 500;
      if (status === 500) console.error('[recall]', error.message);
      res.status(status).json({ error: error.message || 'recall failed' });
    }
  });

  // Advertised separately from /api/recall/health so a client can discover which
  // verbs this service answers instead of probing them. A verb added later must
  // not look like a malformed request to an older client.
  app.get('/api/facts/health', (_req, res) => {
    res.json({
      status: 'ok',
      contract_version: FACTS_CONTRACT_VERSION,
      backend: 'explorer',
      corpus_root: CORPUS_ROOT,
      verbs: FACTS_VERBS,
      events: events.length,
      index_generation: recallIndexGeneration(events, index),
    });
  });

  // The Explorer and the headless turbo service must answer the same question the
  // same way: they bind the same port by design, so whichever one is running is
  // the one a client reaches, and a facts endpoint present in only one of them
  // would make a scheduled job's answer depend on which process happens to be up.
  app.post('/api/facts', (req, res) => {
    try {
      res.json(executeFacts({ events, index }, req.body, {
        // Passed as a thunk so the generation is sampled at answer time. The
        // watcher mutates `events` in place, so a value captured at request entry
        // could describe a corpus the answer was not computed over.
        indexGeneration: () => recallIndexGeneration(events, index),
      }));
    } catch (error) {
      const status = error instanceof FactsContractError ? error.status : 500;
      if (status === 500) console.error('[facts]', error.message);
      res.status(status).json({ error: error.message || 'facts failed' });
    }
  });

  app.use(createInternalsHandler({
    getOrigins: () => createRecallOriginSource({ callEvidence }),
    getExplorerCounts: () => ({
      capturedEvents: events.length,
      keywordIndexedDocs: index.docs.size,
      semanticIndexedDocs: null,
      semanticCoverageAvailable: false,
    }),
  }));

  app.get('/api/events', (req, res) => {
    const limit = Math.min(parseInt(req.query.limit || '50', 10), 500);
    const offset = parseInt(req.query.offset || '0', 10);
    const project = req.query.project || '';
    const showAll = req.query.all === 'true';

    let filtered = events;
    if (!showAll) {
      filtered = filtered.filter(isHighSignal);
    }
    if (project) {
      filtered = filtered.filter(e =>
        (e.project || '').toLowerCase().includes(project.toLowerCase())
      );
    }

    res.json({
      events: filtered.slice(offset, offset + limit),
      total: filtered.length,
    });
  });

  app.get('/api/autocomplete', (req, res) => {
    const prefix = (req.query.prefix || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (prefix.length < 2) return res.json({ suggestions: [] });

    const limit = Math.min(parseInt(req.query.limit || '8', 10), 20);
    const matches = [];

    for (const [term, df] of index.df) {
      if (term.startsWith(prefix) && term.length > prefix.length) {
        matches.push({ term, df });
      }
    }

    // Sort by document frequency (most common first), then alphabetically
    matches.sort((a, b) => b.df - a.df || a.term.localeCompare(b.term));

    res.json({ suggestions: matches.slice(0, limit).map(m => m.term) });
  });

  // Co-occurring terms: find docs containing the keyword, count other terms
  app.get('/api/coterms', (req, res) => {
    const keyword = (req.query.term || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!keyword || !index.df.has(keyword)) return res.json({ terms: [] });

    const limit = Math.min(parseInt(req.query.limit || '6', 10), 20);
    const docCount = index.docs.size;
    const stopThreshold = docCount * 0.05; // terms in >5% of docs are stopwords
    const STOP = new Set(['the','and','for','this','that','with','from','was','are','not','but','has','had','have','will','been','can','its','all','also','into','our','your','com','www','http','https']);
    const coCount = new Map();

    for (const doc of index.docs.values()) {
      if (!doc.tf.has(keyword)) continue;
      for (const [term, count] of doc.tf) {
        if (term !== keyword && term.length > 2) {
          coCount.set(term, (coCount.get(term) || 0) + count);
        }
      }
    }

    // Score by co-occurrence frequency weighted down by global commonness
    // Filter stopwords (>15% of docs) and very rare terms (df=1)
    const scored = [...coCount.entries()]
      .filter(([term]) => {
        if (STOP.has(term)) return false;
        const df = index.df.get(term) || 0;
        return df > 1 && df < stopThreshold;
      })
      .map(([term, co]) => {
        const df = index.df.get(term) || 1;
        const score = co / Math.log2(df + 1);
        return { term, score, co };
      });
    scored.sort((a, b) => b.score - a.score);

    res.json({ terms: scored.slice(0, limit).map(s => s.term) });
  });

  app.get('/api/search', async (req, res) => {
    const query = req.query.q || '';
    const project = req.query.project || '';
    const since = req.query.since || '';
    const before = req.query.before || '';

    // Parse temporal filters — return 400 on unparseable input so callers get
    // a clear error rather than silently broad results.
    let sinceMs = null;
    let beforeMs = null;
    if (since) {
      sinceMs = parseTimeArg(since);
      if (sinceMs === null) {
        return res.status(400).json({ error: `Cannot parse 'since' value '${since}'. Try '7d', 'today', 'this week', or '2026-04-20'.` });
      }
    }
    if (before) {
      beforeMs = parseTimeArg(before);
      if (beforeMs === null) {
        return res.status(400).json({ error: `Cannot parse 'before' value '${before}'. Try '7d', 'today', 'this week', or '2026-04-20'.` });
      }
    }

    // No query and no project filter — return empty
    if (!query.trim() && !project) {
      return res.json({ results: [], meta: { query: '', keyword_count: 0, semantic_count: 0, fused_count: 0, duration_ms: 0, total_matches: 0 } });
    }

    const start = Date.now();
    let results;

    if (!query.trim() && project) {
      // Project-only filter: return recent events for that project (no BM25 needed)
      let filtered = events
        .filter(e => (e.project || '').toLowerCase().includes(project.toLowerCase()))
        .filter(isHighSignal);

      // Apply temporal filter on the project-browse path too
      if (sinceMs !== null || beforeMs !== null) {
        filtered = filtered.filter(e => {
          const ts = e.timestamp ? new Date(e.timestamp).getTime() : 0;
          if (!ts || isNaN(ts)) return false;
          if (sinceMs !== null && ts < sinceMs) return false;
          if (beforeMs !== null && ts > beforeMs) return false;
          return true;
        });
      }

      const allItems = filtered.slice(0, 500).map(e => ({ ...e, _score: 0, _sources: 'browse' }));
      results = { items: allItems, keywordCount: 0, semanticCount: 0, fusedCount: filtered.length, facets: computeFacets(allItems) };
    } else {
      results = await hybridSearch(index, query, { project, sinceMs, beforeMs });
    }

    const duration = Date.now() - start;

    res.json({
      results: results.items,
      facets: results.facets || null,
      meta: {
        query,
        keyword_count: results.keywordCount,
        semantic_count: results.semanticCount,
        fused_count: results.fusedCount,
        total_matches: results.keywordCount || results.fusedCount,
        duration_ms: duration,
      },
    });
  });

  app.get('/api/projects', (_req, res) => {
    const projects = new Set();
    for (const event of events) {
      if (event.project) projects.add(event.project);
    }
    res.json({ projects: [...projects].sort() });
  });

  // ─── Transcript roots (shared by the session fold and the viewer) ───
  const TRANSCRIPT_ROOTS = transcriptRoots();
  const CODEX_ARCHIVE_ROOT = TRANSCRIPT_ROOTS[2];

  // Derive a transcript path that actually exists, per provider.
  //
  // The pre-Codex version of this guessed ~/.claude/projects/<encoded>/<sid>
  // for every session missing a recorded path — a shape Codex can never match,
  // and the reason a quarter of the window showed "transcript not found" for
  // transcripts sitting on disk. List views use the bulk index (one directory
  // walk for the whole window, ~17ms for 1.4k files here); the per-transcript
  // ladder with its find lives in /api/transcript, where the user has asked
  // for one specific session.
  function deriveSessionTranscript({ session_id, provider, project, recorded_path }) {
    if (recorded_path && existsSync(recorded_path)) return recorded_path;

    const tryCursor = provider !== 'claude' && provider !== 'codex' && provider !== 'antigravity';
    const tryAntigravity = provider !== 'claude' && provider !== 'codex' && provider !== 'cursor';
    const tryCodex = provider !== 'claude' && provider !== 'antigravity' && provider !== 'cursor';
    const tryClaude = provider !== 'codex' && provider !== 'antigravity' && provider !== 'cursor';

    if (tryCursor && session_id) {
      const hit = cursorSessionIndex().get(session_id);
      if (hit) return hit;
      const sqlite = resolveTranscriptPath(`cursor-sqlite:${session_id}`);
      if (sqlite) return sqlite;
    }

    if (tryAntigravity && session_id) {
      const hit = antigravitySessionIndex().get(session_id);
      if (hit) return hit;
      if (provider === 'antigravity' && isSqliteLocator(recorded_path)) return recorded_path;
    }

    if (tryCodex) {
      const hit = codexSessionIndex().get(session_id);
      if (hit) return hit;
      // A stale recorded path still names its own file; the archive is flat.
      // Either may have been compressed since (rollout-….jsonl.zst).
      if (recorded_path) {
        const base = recorded_path.slice(recorded_path.lastIndexOf('/') + 1);
        const archived = resolve(CODEX_ARCHIVE_ROOT, base);
        for (const candidate of [archived, `${recorded_path}.zst`, `${archived}.zst`]) {
          if (existsSync(candidate)) return candidate;
        }
      }
    }

    if (tryClaude && session_id) {
      const encoded = (project || '').replace(/\//g, '-') || '-';
      const candidate = resolve(homedir(), '.claude', 'projects', encoded, `${session_id}.jsonl`);
      try { statSync(candidate); return candidate; } catch { /* no such transcript */ }
    }

    return '';
  }

  app.get('/api/sessions', (req, res) => {
    const days = Math.min(parseInt(req.query.days || '7', 10), 90);
    res.json(summarizeSessions(events, {
      days,
      isHighSignal,
      deriveTranscript: deriveSessionTranscript,
    }));
  });

  app.get('/api/stream', (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    });
    res.flushHeaders();

    // Heartbeat every 30s to keep connection alive
    const heartbeat = setInterval(() => {
      res.write(':\n\n');
    }, 30000);

    heartbeats.add(heartbeat);
    sseClients.add(res);

    req.on('close', () => {
      sseClients.delete(res);
      clearInterval(heartbeat);
      heartbeats.delete(heartbeat);
    });
  });

  // Resolve a caller's `path` (or bare `session_id`) to a file that exists,
  // then authorize it. Resolution and authorization are deliberately separate:
  // the resolver hunts across both providers' stores, including the Codex
  // archive, and its answer still has to fall inside TRANSCRIPT_ROOTS.
  //
  // The resolver returns a rollout Codex has compressed as its .jsonl.zst path.
  // A route whose reader cannot decompress passes readsCompressed: false and
  // answers TRANSCRIPT_COMPRESSED; handing that reader the path would parse
  // zstd bytes as one bad JSONL line and report an empty transcript.
  function locateTranscript(req, { readsCompressed = true } = {}) {
    const raw = req.query.path || req.query.session_id || '';
    if (!raw) return { error: 'path or session_id required', code: 'TRANSCRIPT_PATH_REQUIRED', status: 400 };

    const expanded = req.query.path ? String(raw).replace(/^~/, homedir()) : String(raw);
    const found = resolveTranscriptPath(isSqliteLocator(expanded) ? expanded : (req.query.path ? resolve(expanded) : expanded));
    if (!found) {
      return { error: 'transcript not found in any transcript root', code: 'TRANSCRIPT_NOT_FOUND', status: 404 };
    }

    if (isSqliteLocator(found)) {
      return { path: found, recorded: expanded };
    }

    const resolved = resolve(found);
    if (!isAllowedTranscriptPath(resolved, TRANSCRIPT_ROOTS)) {
      return { error: 'path outside transcript roots', code: 'TRANSCRIPT_FORBIDDEN', status: 403 };
    }
    try {
      accessSync(resolved, constants.R_OK);
    } catch {
      return { error: 'transcript exists but is not readable', code: 'TRANSCRIPT_UNREADABLE', status: 503 };
    }
    if (isCompressedTranscript(resolved) && !(readsCompressed && canReadZstd)) {
      const error = readsCompressed ? COMPRESSED_UNREADABLE : 'Transcript is zstd-compressed, and this view reads only uncompressed transcripts.';
      // 503, not 422: the client words a 422 as "no readable messages", and
      // this transcript has them. 503 is its "found but could not read".
      return { error, code: 'TRANSCRIPT_COMPRESSED', status: 503 };
    }
    return { path: resolved, recorded: expanded };
  }

  function locateArtifactTranscript(req) {
    const located = locateTranscript(req);
    if (located.error) return located;
    try {
      if (isSqliteLocator(located.path)) return { status: 422, code: 'TRANSCRIPT_SQLITE', error: 'Artifacts require a transcript file.' };
      if (!isAllowedTranscriptPath(realpathSync(located.path), TRANSCRIPT_ROOTS)) return { error: 'transcript resolves outside allowed roots', code: 'TRANSCRIPT_FORBIDDEN', status: 403 };
    } catch { return { error: 'transcript is unavailable', code: 'TRANSCRIPT_UNREADABLE', status: 404 }; }
    return located;
  }

  app.get('/api/session/artifacts', async (req, res) => {
    const located = locateArtifactTranscript(req);
    if (located.error) {
      if (located.status === 404 && req.query.session_id) {
        // A stale allowed transcript does not erase canonical commit evidence.
        // A caller-supplied outside path never gains access through this fallback.
        if (req.query.path && !isAllowedTranscriptPath(resolve(String(req.query.path).replace(/^~/, homedir())), TRANSCRIPT_ROOTS)) return res.status(403).json({ error: 'path outside transcript roots', code: 'TRANSCRIPT_FORBIDDEN' });
        const fallback = canonicalSessionArtifacts(events, String(req.query.session_id));
        if (fallback) return res.set('Cache-Control', 'no-store').json(fallback);
      }
      return res.status(located.status).json({ error: located.error, code: located.code });
    }
    res.set('Cache-Control', 'no-store');
    try { res.json({ path: located.path, ...(await artifactCache.list(located.path, { events })) }); }
    catch (error) { res.status(error.status || 500).json({ error: error.message, code: 'ARTIFACTS_UNAVAILABLE' }); }
  });

  app.get('/api/session/artifact', async (req, res) => {
    const located = locateArtifactTranscript(req);
    if (located.error) return res.status(located.status).json({ error: located.error, code: located.code });
    let opened, stream;
    try {
      opened = await artifactCache.open(located.path, String(req.query.id || ''));
      res.writeHead(200, artifactHeaders(opened));
      if (req.method === 'HEAD') { closeSync(opened.fd); opened = null; res.end(); return; }
      stream = createReadStream(opened.artifact.path, { fd: opened.fd, autoClose: true, start: 0, end: opened.stat.size - 1 });
      await pipeline(stream, res);
    } catch (error) {
      if (opened && !stream) closeSync(opened.fd);
      if (res.headersSent) res.destroy(error);
      else res.status(error.status || 500).json({ error: error.message, code: 'ARTIFACT_UNAVAILABLE' });
    }
  });

  app.get('/api/session/document', async (req, res) => {
    const located = locateArtifactTranscript(req);
    if (located.error) return res.status(located.status).json({ error: located.error, code: located.code });
    let opened, stream;
    try {
      opened = await artifactCache.openDocument(located.path, String(req.query.id || ''));
      res.writeHead(200, documentHeaders(opened));
      if (req.method === 'HEAD' || !opened.stat.size) { closeSync(opened.fd); opened = null; res.end(); return; }
      stream = createReadStream(opened.document.path, { fd: opened.fd, autoClose: true, start: 0, end: opened.stat.size - 1 });
      await pipeline(stream, res);
    } catch (error) {
      if (opened && !stream) closeSync(opened.fd);
      if (res.headersSent) res.destroy(error);
      else res.status(error.status || 500).json({ error: error.message, code: 'DOCUMENT_UNAVAILABLE' });
    }
  });

  // The image wall: every image the window's sessions wrote (or, with
  // scope=named, named), as a Wunderkammer collection. Paths are authorized
  // here, exactly as /api/session/artifacts authorizes one transcript.
  const imageTranscripts = sessions => {
    const transcripts = [];
    for (const session of sessions) {
      if (!session.transcript_path) continue;
      try {
        const canonical = realpathSync(session.transcript_path);
        if (isAllowedTranscriptPath(canonical, TRANSCRIPT_ROOTS)) transcripts.push({ path: canonical, session });
      } catch { /* gone since the event was written */ }
    }
    return transcripts;
  };
  const imageFileUrl = (path, id, w) => `/api/images/file?${new URLSearchParams({ path, id, ...(w ? { w: String(w) } : {}) })}`;

  app.get('/api/images/collection', async (req, res) => {
    const days = IMAGE_WALL_DAYS.includes(Number(req.query.days)) ? Number(req.query.days) : 7;
    const scope = IMAGE_WALL_SCOPES.includes(req.query.scope) ? req.query.scope : 'changed';
    const { sessions } = summarizeSessions(events, { days, isHighSignal, deriveTranscript: deriveSessionTranscript, minEvents: 1 });
    const transcripts = imageTranscripts(sessions);
    // The loopback guard has already refused any other Host.
    const origin = `${req.protocol}://${req.get('host')}`;
    const fileUrl = imageFileUrl;
    const transcriptUrl = (path, link) => `${origin}/session/${encodeURIComponent(path)}?${new URLSearchParams({ reader: 'conversation', uuid: link.messageId, ...(link.blockId ? { block: link.blockId } : {}) })}`;
    res.set('Cache-Control', 'no-store');
    try {
      const result = await imageWall.collection({ transcripts, days, scope, fileUrl, transcriptUrl });
      if (req.query.document !== '1') return res.json(result);
      if (!result.collection) return res.status(404).json({ error: 'No images in this window.', code: 'IMAGES_EMPTY', stats: result.stats });
      res.json(result.collection);
    } catch (error) { res.status(500).json({ error: error.message, code: 'IMAGES_UNAVAILABLE' }); }
  });

  // The images sessions wrote inside a focus window, for the Timeline's event
  // feed. `through` defaults to now, so a live window is not cut at the
  // client's last snapshot. Sessions are those whose events overlap the
  // window; the image's own mtime does the exact bounding.
  app.get('/api/images/window', async (req, res) => {
    const instant = value => (/^\d+$/.test(String(value)) ? Number(value) : Date.parse(String(value)));
    const from = instant(req.query.from);
    const through = req.query.through == null || req.query.through === '' ? Date.now() : instant(req.query.through);
    if (!Number.isFinite(from) || !Number.isFinite(through) || through <= from) {
      return res.status(400).json({ error: 'from and through must be instants with from before through.', code: 'IMAGES_WINDOW_INVALID' });
    }
    if (through - from > MAX_FOCUS_DURATION_MS) return res.status(400).json({ error: 'An image window is at most 90 days.', code: 'IMAGES_WINDOW_INVALID' });
    // summarizeSessions keeps sessions ending at or after now - days; with
    // now = through that is exactly "ended at or after from".
    const { sessions } = summarizeSessions(events, { days: (through - from) / DAY_MS, now: through, isHighSignal, deriveTranscript: deriveSessionTranscript, minEvents: 1 });
    const overlapping = sessions.filter(session => !(Date.parse(session.start) > through));
    res.set('Cache-Control', 'no-store');
    try {
      res.json(await imageWall.windowImages({ transcripts: imageTranscripts(overlapping), from, through, fileUrl: imageFileUrl }));
    } catch (error) { res.status(500).json({ error: error.message, code: 'IMAGES_UNAVAILABLE' }); }
  });

  app.get('/api/images/file', async (req, res) => {
    const located = locateArtifactTranscript(req);
    if (located.error) return res.status(located.status).json({ error: located.error, code: located.code });
    let opened, stream;
    try {
      opened = await imageWall.open(realpathSync(located.path), String(req.query.id || ''));
      const width = snapThumbWidth(req.query.w);
      let thumb = null;
      if (width) {
        try { thumb = await thumbnailer.thumbnail(opened, width); }
        catch (error) { if (error.status === 409) throw error; thumb = null; }
      }
      if (thumb) {
        closeSync(opened.fd); opened = null;
        if (req.headers['if-none-match'] === thumb.etag) return res.status(304).end();
        const size = statSync(thumb.file).size;
        res.writeHead(200, { ...artifactHeaders({ artifact: { name: req.query.id + (thumb.mime === 'image/png' ? '.png' : '.jpg') }, stat: { size }, mime: thumb.mime }), 'Cache-Control': 'private, no-cache', ETag: thumb.etag });
        if (req.method === 'HEAD') return res.end();
        return await pipeline(createReadStream(thumb.file), res);
      }
      res.writeHead(200, artifactHeaders(opened));
      if (req.method === 'HEAD') { closeSync(opened.fd); opened = null; res.end(); return; }
      stream = createReadStream(opened.artifact.path, { fd: opened.fd, autoClose: true, start: 0, end: opened.stat.size - 1 });
      await pipeline(stream, res);
    } catch (error) {
      if (opened && !stream) closeSync(opened.fd);
      if (res.headersSent) res.destroy(error);
      else res.status(error.status || 500).json({ error: error.message, code: 'IMAGE_UNAVAILABLE' });
    }
  });

  app.get('/api/transcript', (req, res) => {
    const located = locateTranscript(req);
    if (located.error) return res.status(located.status).json({ error: located.error, code: located.code });

    let entries;
    try {
      entries = readTranscriptEntries(located.path);
    } catch (error) {
      // On disk but not decodable (a truncated zstd frame): never "not found".
      return res.status(503).json({ error: error.message, code: error.code === 'TRANSCRIPT_COMPRESSED' ? error.code : 'TRANSCRIPT_UNREADABLE' });
    }
    if (entries.length === 0) {
      return res.status(404).json({ error: 'transcript not found or empty', code: 'TRANSCRIPT_EMPTY' });
    }

    const { provider, identity, messages, evidence } = normalizeTranscriptEntries(entries);
    if (messages.length === 0) {
      return res.status(422).json({ error: 'transcript contains no readable conversation messages', code: 'TRANSCRIPT_NO_MESSAGES' });
    }

    res.json({
      path: located.path,
      // Say when the file was not where the caller looked: a Codex session that
      // archived mid-window is recoverable, and the UI should not present it as
      // the same thing as a transcript that is simply gone.
      path_status: located.path === located.recorded ? 'recorded' : 'resolved',
      provider,
      identity,
      messages,
      evidence,
      total: messages.length,
    });
  });

  // ─── Flow map: one session's actions, by station ────────────────────────────
  //
  // Takes the same `path` or `session_id` as /api/transcript and goes through the
  // same locator, so it can read nothing a transcript request could not. Each
  // action carries one clipped line about its call with credentials masked
  // (flowmap-detail.js), never a result or a file's contents.

  app.get('/api/flowmap', (req, res) => {
    const located = locateTranscript(req);
    if (located.error) return res.status(located.status).json({ error: located.error, code: located.code });
    try {
      if (isSqliteLocator(located.path)) return res.status(422).json({ code: 'TRANSCRIPT_SQLITE', error: 'Flow maps require a transcript file.' });
      const map = sessionFlowmap(located.path);
      if (map.actions.length === 0) {
        return res.status(404).json({ error: 'transcript holds no actions to map', code: 'FLOWMAP_EMPTY' });
      }
      res.json({ path: located.path, ...map });
    } catch (error) {
      res.status(500).json({ error: error.message, code: 'FLOWMAP_FAILED' });
    }
  });

  // ─── Transcript analysis (devtools-enriched metadata) ───────────────────────
  //
  // Returns token attribution, compaction events, and session summary for the
  // Transcript Viewer enrichment UI. Degrades gracefully on any parse failure —
  // the client treats a null summary as "no devtools data available."
  //
  // The three devtools-adapted modules are dynamically imported so a parse error
  // in those modules won't take down the whole API server.

  app.get('/api/transcript/analysis', async (req, res) => {
    // The devtools parser opens the file itself and reads Claude transcripts,
    // which are never compressed.
    const located = locateTranscript(req, { readsCompressed: false });
    if (located.error) return res.status(located.status).json({ error: located.error, code: located.code });
    const resolved = located.path;
    if (isSqliteLocator(resolved)) return res.status(422).json({ code: 'TRANSCRIPT_SQLITE', error: 'Analysis requires a transcript file.' });

    try {
      const { parseJsonlFile, deduplicateByRequestId } = await import('../../src/lib/devtools-adapted/session-parser.js');
      const { computeTokenAttribution, estimateTokens } = await import('../../src/lib/devtools-adapted/token-attribution.js');
      const { detectCompactionPhases, checkMessagesOngoing } = await import('../../src/lib/devtools-adapted/compaction-detector.js');

      const messages = await parseJsonlFile(resolved);
      if (messages.length === 0) {
        return res.status(404).json({ error: 'transcript not found or empty', code: 'TRANSCRIPT_EMPTY' });
      }

      const attribution = computeTokenAttribution(messages);
      const { compactionCount, contextConsumption } = detectCompactionPhases(messages);

      // Walk messages to collect compaction event UUIDs with pre/post token counts.
      // The compaction summary is a user entry with isCompactSummary=true; the
      // preceding assistant message holds the pre-compaction token count.
      const compactionEvents = [];
      let lastAssistantInputTokens = 0;
      let awaitingPost = false;

      for (const msg of messages) {
        if (msg.isSidechain) continue;

        if (msg.type === 'assistant' && msg.model !== '<synthetic>') {
          const inputTokens =
            (msg.usage?.input_tokens ?? 0) +
            (msg.usage?.cache_read_input_tokens ?? 0) +
            (msg.usage?.cache_creation_input_tokens ?? 0);
          if (inputTokens > 0) {
            if (awaitingPost && compactionEvents.length > 0) {
              compactionEvents[compactionEvents.length - 1].postTokens = inputTokens;
              awaitingPost = false;
            }
            lastAssistantInputTokens = inputTokens;
          }
        }

        if (msg.isCompactSummary && msg.uuid) {
          compactionEvents.push({ uuid: msg.uuid, preTokens: lastAssistantInputTokens, postTokens: 0 });
          awaitingPost = true;
        }
      }

      // Per-message dominant category for sidebar filter.
      // Heuristic: assistant → thinkingText; user meta (tool results) → toolOutputs;
      // user with heavy system injections → claudeMd; otherwise → userMessages.
      const perMessageCategory = {};
      for (const msg of messages) {
        if (msg.isSidechain || !msg.uuid) continue;
        let cat = null;

        if (msg.type === 'assistant') {
          cat = 'thinkingText';
        } else if (msg.type === 'user') {
          if (msg.isMeta) {
            cat = 'toolOutputs';
          } else if (!msg.isCompactSummary) {
            const text = typeof msg.content === 'string'
              ? msg.content
              : Array.isArray(msg.content)
                ? msg.content.filter(b => b.type === 'text').map(b => b.text ?? '').join('')
                : '';
            const totalTok = estimateTokens(text);
            // Sum tokens inside <system-reminder>…</system-reminder> blocks
            const injectionTok = (text.match(/<system-reminder>[\s\S]*?<\/system-reminder>/g) || [])
              .reduce((sum, s) => sum + estimateTokens(s), 0);
            cat = injectionTok > totalTok * 0.5 ? 'claudeMd' : 'userMessages';
          }
        }

        if (cat) perMessageCategory[msg.uuid] = cat;
      }

      // Session-level summary metrics
      const mainMessages = messages.filter(m => !m.isSidechain);
      const totalTurns = mainMessages.filter(m => m.type === 'user' || m.type === 'assistant').length;
      const toolCallCount = mainMessages.reduce((acc, msg) => {
        if (msg.type === 'assistant' && Array.isArray(msg.content)) {
          return acc + msg.content.filter(b => b.type === 'tool_use').length;
        }
        return acc;
      }, 0);

      // Timestamps are Date objects from session-parser
      const timestamps = mainMessages
        .map(m => m.timestamp)
        .filter(Boolean)
        .sort((a, b) => a - b);
      const duration = timestamps.length >= 2
        ? timestamps[timestamps.length - 1] - timestamps[0]
        : 0;

      const totalAttr = Object.values(attribution).reduce((a, b) => a + b, 0);
      const dominantCategory = totalAttr > 0
        ? Object.entries(attribution).sort((a, b) => b[1] - a[1])[0][0]
        : null;

      // Live session detection
      const isOngoing = checkMessagesOngoing(messages);

      // Cache hit ratio timeline — one entry per deduplicated assistant turn
      const dedupedAssistant = deduplicateByRequestId(
        messages.filter(m => !m.isSidechain && m.type === 'assistant')
      );
      const cacheTimeline = dedupedAssistant
        .filter(m => m.usage && (m.usage.input_tokens ?? 0) > 0)
        .map((m, i) => {
          const input = m.usage.input_tokens ?? 0;
          const cacheRead = m.usage.cache_read_input_tokens ?? 0;
          const cacheCreate = m.usage.cache_creation_input_tokens ?? 0;
          const total = input + cacheRead + cacheCreate;
          return { turn: i, ratio: total > 0 ? cacheRead / total : 0, inputTokens: input, cacheRead };
        });

      res.json({
        summary: {
          totalTurns,
          totalTokens: contextConsumption,
          dominantCategory,
          compactionCount,
          duration,
          toolCallCount,
        },
        attribution,
        compactionEvents,
        perMessageCategory,
        isOngoing,
        cacheTimeline,
      });
    } catch (err) {
      // Parse failure or missing devtools modules — return empty enrichment so
      // the Transcript Viewer falls back to its basic (unenriched) mode.
      console.error('[transcript/analysis]', err.message);
      res.json({
        summary: null,
        attribution: null,
        compactionEvents: [],
        perMessageCategory: {},
        unavailable: { code: 'TRANSCRIPT_ANALYSIS_UNAVAILABLE', message: 'Session analysis could not be generated.' },
      });
    }
  });

  function close() {
    if (closed) return;
    closed = true;
    stopWatching();
    for (const heartbeat of heartbeats) clearInterval(heartbeat);
    heartbeats.clear();
    for (const res of sseClients) res.end();
    sseClients.clear();
    transcriptEnricher.close();
    artifactCache.clear();
    imageWall.clear();
  }

  return { app, close };
}
