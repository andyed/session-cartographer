// Grok Build's public JSONL omits results. Its per-composer SQLite store
// retains native tool calls and results as separate messages. This reader
// emits only IDs, never tool text. A fork may inherit both messages, so
// foldCallEvidence must see every matching store and retain conflicts.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { FETCHED_SOURCE, USED_SOURCE } from './recall-join.js';

export const CURSOR_CALL_DERIVATION = 'cursor_agent_store';
const COMPOSER = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const SERVER = /^(?:plugin[-_]session[-_]cartographer[-_])?(?:session[-_])?cartographer$/i;
const CALL = /^call-[a-zA-Z0-9-]{1,155}$/;
const EVENT = /^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,199}$/;

function rootFor(env, home) {
  if (env.CARTOGRAPHER_GROK_SESSIONS_DIR) return path.resolve(env.CARTOGRAPHER_GROK_SESSIONS_DIR);
  const root = env.CARTOGRAPHER_GROK_TRANSCRIPTS_DIR;
  if (root) return path.basename(root) === 'projects' ? path.resolve(root, '..', 'sessions') : null;
  if (env.CARTOGRAPHER_CURSOR_TRANSCRIPTS_DIR || env.CARTOGRAPHER_CURSOR_STATE_DB) return null;
  return path.resolve(home, '.grok', 'agent-host-daemon', 'sessions');
}

function regular(file) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (st && !st.isFile()) throw new Error('not a regular file');
  return st;
}

function snapshot(file) {
  const db = regular(file);
  if (!db) throw new Error('missing');
  const wal = regular(file + '-wal');
  const meta = regular(path.join(path.dirname(file), 'meta.json'));
  const stats = [db, wal, meta].filter(Boolean);
  return {
    size: db.size + (wal?.size || 0),
    mtimeMs: Math.max(db.mtimeMs, wal?.mtimeMs || 0),
    ctimeMs: Math.max(...stats.map(s => s.ctimeMs)),
    ino: [db, wal, meta].map(s => s ? [s.ino, s.size, s.mtimeMs, s.ctimeMs].join(':') : '-').join('/'),
    wal, meta,
  };
}

export function listCursorEvidenceTranscripts({ env = process.env, home = env.HOME || os.homedir(), since = null } = {}) {
  const root = rootFor(env, home);
  if (!root) return [];
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const files = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !COMPOSER.test(entry.name)) continue;
    const file = path.join(root, entry.name, 'session.sqlite');
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
    const { size, mtimeMs, ctimeMs, ino } = snapshot(file);
    if (since !== null && mtimeMs < since) continue;
    files.push({ file, session_id: entry.name, derivation: CURSOR_CALL_DERIVATION, size, mtimeMs, ctimeMs, ino });
  }
  return files;
}

// Multiple distinct records sharing a native call ID are ambiguous, even
// if one of them would have yielded a Cartographer hit.
function remember(map, id, value) {
  if (!map.has(id)) map.set(id, value);
  else if (map.get(id) !== value) map.set(id, null);
}

function readPairs(db, scan) {
  const calls = new Map();
  const results = new Map();
  const requests = new Map(), replies = new Map();
  // Never decode opaque binary blobs, transcript excerpts or shell output
  // as nested messages. Native message blobs are top-level JSON objects.
  const rows = db.prepare(`
    SELECT key, value FROM cursorDiskKV
    WHERE key GLOB 'agentKv:blob:*'
      AND CAST(substr(value,1,1) AS TEXT) = '{'
      AND instr(value, 'CallDynamicTool') > 0
  `);
  for (const row of rows.iterate()) {
    let message;
    try { message = JSON.parse(Buffer.from(row.value).toString('utf8')); } catch { continue; }
    if (!Array.isArray(message?.content)) continue;
    for (const block of message.content) {
      const id = block?.toolCallId;
      if (block?.toolName !== 'CallDynamicTool' || typeof id !== 'string' || !id.trim()) continue;
      if (message.role === 'assistant' && block.type === 'tool-call') {
        remember(calls, id, JSON.stringify(block.args) || null);
        remember(requests, id, row.key);
      } else if (message.role === 'tool' && block.type === 'tool-result') {
        const native = message.providerOptions?.cursor?.highLevelToolCallResult;
        const success = message.id === id && native?.isError === false && !block.isError
          && typeof block.result === 'string' && block.result === block.experimental_content?.[0]?.text;
        remember(replies, id, row.key);
        remember(results, id, success ? block.result.split('\n', 1)[0] : null);
      }
    }
  }
  for (const [id, serialized] of calls) {
    const header = results.get(id);
    if (!serialized || !header) continue;
    const call = JSON.parse(serialized);
    const tool = call?.toolName;
    const args = call?.arguments;
    if (!SERVER.test(call?.namespace) || !args || typeof args !== 'object' || Array.isArray(args)
        || !header.startsWith(tool + ' ')) continue;
    if (tool === 'recall' || tool === 'orient') {
      const matches = [...header.matchAll(/· call_id (call-[A-Za-z0-9-]+)(?=\s|$)/g)];
      if (matches.length === 1 && CALL.test(matches[0][1]) && !serialized.includes(matches[0][1])) {
        const callId = matches[0][1];
        scan.minted.push(callId);
        // A fork copies the native tool ID, arguments and response header.
        // Compare their identity without retaining the query or response.
        const fingerprint = requests.get(id) && replies.get(id)
          ? createHash('sha256').update(JSON.stringify([id, requests.get(id), replies.get(id), serialized, header])).digest('hex')
          : null;
        scan.origins.push({ callId, fingerprint, createdAtMs: scan.createdAtMs });
      }
    } else if ((tool === 'get' || tool === 'mark_used') && typeof args.call_id === 'string'
        && CALL.test(args.call_id) && Array.isArray(args.event_ids)) {
      for (const event of args.event_ids) {
        if (typeof event === 'string' && EVENT.test(event)) {
          scan.named.push([args.call_id, event, tool === 'get' ? FETCHED_SOURCE : USED_SOURCE]);
        }
      }
    }
  }
}

export function scanCursorEvidence(file) {
  const sessionId = path.basename(path.dirname(file));
  const scan = { file, session_id: sessionId, derivation: CURSOR_CALL_DERIVATION, readable: true,
    reason: null, minted: [], named: [], origins: [], foreign_rows: 0 };
  const refuse = reason => ({ ...scan, readable: false, reason, minted: [], named: [], origins: [] });
  if (path.basename(file) !== 'session.sqlite' || !COMPOSER.test(sessionId)) return refuse('path');
  let db;
  try {
    const before = snapshot(file);
    let metadata;
    if (before.meta) {
      if (before.meta.size > 65536) return refuse('metadata');
      metadata = JSON.parse(fs.readFileSync(path.join(path.dirname(file), 'meta.json'), 'utf8'));
      if (metadata.sessionId !== sessionId) return refuse('session_mismatch');
    }
    // Ordinary read-only SQLite opens can create sidecars. A cold store
    // needs immutable mode. Never use that flag when a live WAL has pages.
    const live = before.wal?.size > 0;
    if (live && !regular(file + '-shm')) return refuse('wal_without_shm');
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
    const uri = pathToFileURL(file).href + (live ? '?mode=ro' : '?mode=ro&immutable=1');
    db = new DatabaseSync(uri, { readOnly: true });
    db.exec('PRAGMA query_only = ON');
    if (metadata && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ItemTable'").get()) {
      const row = db.prepare("SELECT value FROM ItemTable WHERE key='agentHost:sessionManifest'").get();
      if (row) {
        const manifest = JSON.parse(Buffer.from(row.value).toString('utf8'));
        if (manifest.sessionId !== sessionId) return refuse('session_mismatch');
        if (['host-native', 'migrated-from-renderer-cas'].includes(manifest.origin)
          && Number.isSafeInteger(manifest.createdAtMs)
          && manifest.createdAtMs > 0 && manifest.createdAtMs === metadata.createdAtMs) {
          scan.createdAtMs = manifest.createdAtMs;
        }
      }
    }
    readPairs(db, scan);
    if (snapshot(file).ino !== before.ino) return refuse('changed');
    return scan;
  } catch (error) {
    return refuse(error.code || 'read');
  } finally { db?.close(); }
}
