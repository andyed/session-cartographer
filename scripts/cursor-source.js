#!/usr/bin/env node
// cursor-source.js — read Cursor agent transcripts into Cartographer turns.
//
// Cursor writes one JSONL file per composer:
//   ~/.cursor/projects/<slug>/agent-transcripts/<composer-id>/<composer-id>.jsonl
// Grok Build writes the same layout under:
//   ~/.grok/agent-host-daemon/projects/<slug>/agent-transcripts/<composer-id>/<composer-id>.jsonl
// Measured 2026-12-21: this Grok session 1e8f0086 lived only under the Grok
// root. Provider stays cursor; the store is a second transcript root.
// Rows are {role, message:{content:[{type,text|name}]}} plus turn_ended status
// rows. Tool inputs and results stay out of the turn: a result can be a file
// body or another agent's recall output.
//
// The same composer also lives in Cursor's SQLite store. A bubble is one chat
// record there. On 2026-12-19 the JSONL held the assistant replies; the plain
// bubbles held the user prompts, nested `/s:` rows held assistant text, and
// nested `/t:` rows held tool calls. JSONL stays the turn body when the file
// exists. SQLite supplies the model, real timestamps, and composers that have
// no JSONL file (`cursor-sqlite:<composerId>`).
//
// Project comes from composerHeaders → workspace.json when that read-only
// lookup works. The path slug is not a project name: repo names contain
// hyphens, so Users-andyed-Documents-dev-session-cartographer is ambiguous.
//
// Usage:
//   cursor-source.js --turns <transcript|cursor-sqlite:id> [--project NAME]
//   cursor-source.js --project-of <transcript|cursor-sqlite:id>
//   cursor-source.js --show <composer-id>
//   cursor-source.js --entries <composer-id>
//   cursor-source.js --list
//   cursor-source.js --sqlite-only
//   cursor-source.js --meta <composer-id>

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_TURN_BODY_MAX = 50000;
const SQLITE_PREFIX = 'cursor-sqlite:';

function homeOf(env = process.env) {
  return env.HOME || env.USERPROFILE || os.homedir();
}

export function cursorTranscriptRoot(env = process.env, home = homeOf(env)) {
  return env.CARTOGRAPHER_CURSOR_TRANSCRIPTS_DIR || path.join(home, '.cursor', 'projects');
}

export function grokTranscriptRoot(env = process.env, home = homeOf(env)) {
  return env.CARTOGRAPHER_GROK_TRANSCRIPTS_DIR || path.join(home, '.grok', 'agent-host-daemon', 'projects');
}

/** Explicit roots replace defaults as a set. Never mix a fixture with a live store. */
export function cursorTranscriptRoots(env = process.env, home = homeOf(env)) {
  const explicit = [env.CARTOGRAPHER_CURSOR_TRANSCRIPTS_DIR, env.CARTOGRAPHER_GROK_TRANSCRIPTS_DIR].filter(Boolean);
  return explicit.length ? [...new Set(explicit)] : [cursorTranscriptRoot(env, home), grokTranscriptRoot(env, home)];
}

export function cursorStateDb(env = process.env, home = homeOf(env)) {
  if (env.CARTOGRAPHER_CURSOR_STATE_DB) return env.CARTOGRAPHER_CURSOR_STATE_DB;
  if (env.CARTOGRAPHER_CURSOR_TRANSCRIPTS_DIR || env.CARTOGRAPHER_GROK_TRANSCRIPTS_DIR) return '';
  if (process.platform === 'win32') return path.join(home, 'AppData', 'Roaming', 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  }
  return path.join(home, '.config', 'Cursor', 'User', 'globalStorage', 'state.vscdb');
}

export function sqliteLocator(sessionId) {
  return `${SQLITE_PREFIX}${sessionId}`;
}

export function parseSqliteLocator(value) {
  if (typeof value !== 'string' || !value.startsWith(SQLITE_PREFIX)) return '';
  const id = value.slice(SQLITE_PREFIX.length);
  return isComposerId(id) ? id : '';
}

function isComposerId(value) {
  return typeof value === 'string' && /^[0-9a-fA-F-]{8,}$/.test(value);
}

function listCursorTranscriptsIn(root) {
  const found = [];
  let projects;
  try { projects = fs.readdirSync(root, { withFileTypes: true }); } catch { return found; }
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    const transcripts = path.join(root, project.name, 'agent-transcripts');
    let sessions;
    try { sessions = fs.readdirSync(transcripts, { withFileTypes: true }); } catch { continue; }
    for (const session of sessions) {
      if (!session.isDirectory()) continue;
      const file = path.join(transcripts, session.name, `${session.name}.jsonl`);
      if (fs.existsSync(file)) found.push(file);
    }
  }
  return found;
}

export function listCursorTranscripts(root, env = process.env) {
  if (root) return listCursorTranscriptsIn(root);
  const best = new Map();
  for (const dir of cursorTranscriptRoots(env)) {
    for (const file of listCursorTranscriptsIn(dir)) {
      const id = path.basename(file, '.jsonl');
      const prev = best.get(id);
      if (!prev || transcriptMtime(file) >= transcriptMtime(prev)) best.set(id, file);
    }
  }
  return [...best.values()];
}

function transcriptMtime(file) {
  try { return fs.statSync(file).mtimeMs; } catch { return 0; }
}

export function findCursorTranscript(sessionId, root, env = process.env) {
  if (!sessionId || sessionId.includes('/') || sessionId.includes('\\')) return '';
  const files = root ? listCursorTranscriptsIn(root) : cursorTranscriptRoots(env).flatMap(listCursorTranscriptsIn);
  let best = '';
  let bestMtime = -1;
  for (const file of files) {
    if (path.basename(file, '.jsonl') !== sessionId) continue;
    const mtime = transcriptMtime(file);
    if (mtime >= bestMtime) {
      best = file;
      bestMtime = mtime;
    }
  }
  return best;
}

export function stripCursorUserEnvelope(text) {
  if (typeof text !== 'string') return '';
  const match = text.match(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/);
  if (match) return match[1].trim();
  return text
    .replace(/<timestamp>[\s\S]*?<\/timestamp>/g, '')
    .replace(/<message_address>[\s\S]*?<\/message_address>/g, '')
    .replace(/<\/?user_query>/g, '')
    .trim();
}

function flatten(text) {
  return String(text || '')
    .replace(/[\r\n\t]/g, ' ')
    .replace(/[\u0000-\u001f]/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
}

function textOf(content, { user = false } = {}) {
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      const text = user ? stripCursorUserEnvelope(block.text) : block.text.trim();
      if (text) parts.push(text);
    } else if (block.type === 'tool_use' && typeof block.name === 'string' && block.name) {
      // Name only. The input can hold a command, a path, or a secret.
      parts.push(`tool: ${block.name}`);
    }
  }
  return parts.join(' ');
}

function clip(text, max) {
  if (!Number.isFinite(max) || max <= 0 || text.length <= max) return text;
  return text.slice(0, max);
}

function turnBodyMax() {
  const envMax = process.env.TURN_BODY_MAX;
  return envMax ? Number(envMax) : DEFAULT_TURN_BODY_MAX;
}

function decodeValue(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
  return String(value);
}

function parseJson(value) {
  try { return JSON.parse(decodeValue(value)); } catch { return null; }
}

function openCursorDb(env = process.env, dbPath = cursorStateDb(env)) {
  if (!fs.existsSync(dbPath)) return null;
  const original = process.emitWarning;
  process.emitWarning = function patched(warning, ...rest) {
    const text = typeof warning === 'string' ? warning : warning?.message;
    if (/SQLite/i.test(String(text))) return;
    return original.call(process, warning, ...rest);
  };
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 3000');
    db.exec('PRAGMA query_only = 1');
    return db;
  } catch {
    return null;
  } finally {
    process.emitWarning = original;
  }
}

// Grok Build's session sidecar is a metadata source only. Bind the id, version
// and root before reading anything. Never walk agentKv blobs or a title.
function grokSession(sessionId, env) {
  if (!isComposerId(sessionId)) return null;
  const projects = grokTranscriptRoot(env);
  if (!cursorTranscriptRoots(env).includes(projects)) return null;
  const daemon = path.dirname(projects);
  if (path.basename(projects) !== 'projects') return null;
  try {
    const file = path.join(daemon, 'sessions', sessionId, 'meta.json');
    if (fs.statSync(file).size > 65536) return null;
    const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (meta.schemaVersion !== 1 || meta.sessionId !== sessionId) return null;
    const paths = meta.workspacePaths;
    const folder = Array.isArray(paths) && paths.length === 1 && typeof paths[0] === 'string'
      && path.isAbsolute(paths[0]) && !/[\x00-\x1f]/.test(paths[0]) ? paths[0] : '';
    return { daemon, folder, updated: Number(meta.updatedAtMs) || 0 };
  } catch { return null; }
}

function requestedModel(sessionId, env, meta) {
  if (!meta) return '';
  const db = openCursorDb(env, path.join(meta.daemon, 'data.sqlite'));
  if (!db) return '';
  try {
    // Observed daemon metadata: field 1 is a short length-delimited label.
    // Only accept that layout. A session preference is not turn-level usage.
    const row = db.prepare('SELECT value FROM cursorDiskKV WHERE key = ? AND length(value) <= 4096')
      .get('agentHostDaemon:requestedModel:' + sessionId);
    const bytes = row?.value;
    if (!(bytes instanceof Uint8Array) || bytes[0] !== 10 || !bytes[1] || bytes[1] >= 128 || bytes.length < 2 + bytes[1]) return '';
    const label = Buffer.from(bytes.subarray(2, 2 + bytes[1])).toString('utf8');
    return /^[a-z0-9][a-z0-9._:/-]*$/i.test(label) ? label : '';
  } catch { return ''; } finally { db.close(); }
}

function withDb(env, fn) {
  const db = openCursorDb(env);
  if (!db) return null;
  try { return fn(db); } finally { db.close(); }
}

function headerRow(db, sessionId) {
  if (!isComposerId(sessionId)) return null;
  try {
    return db.prepare(`
      SELECT composerId, workspaceId, createdAt, lastUpdatedAt, isArchived, isSubagent, subagentTypeName
      FROM composerHeaders WHERE composerId = ? LIMIT 1
    `).get(sessionId) || null;
  } catch {
    return null;
  }
}

function composerData(db, sessionId) {
  try {
    const row = db.prepare('SELECT value FROM cursorDiskKV WHERE key = ? LIMIT 1').get(`composerData:${sessionId}`);
    return row ? parseJson(row.value) : null;
  } catch {
    return null;
  }
}

function bubbleRows(db, sessionId) {
  try {
    return db.prepare('SELECT key, value FROM cursorDiskKV WHERE key LIKE ?').all(`bubbleId:${sessionId}:%`);
  } catch {
    return [];
  }
}

function isoFromBubble(value) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (Number.isFinite(value)) return new Date(value).toISOString().replace(/\.\d{3}Z$/, 'Z');
  return '';
}

function tokenPair(tokenCount) {
  if (!tokenCount || typeof tokenCount !== 'object') return null;
  const input = tokenCount.inputTokens;
  const output = tokenCount.outputTokens;
  if (!Number.isFinite(input) || !Number.isFinite(output)) return null;
  if (input === 0 && output === 0) return null;
  return { inputTokens: input, outputTokens: output };
}

export function readComposerMeta(sessionId, env = process.env) {
  const grok = grokSession(sessionId, env);
  const cursor = withDb(env, (db) => {
    const header = headerRow(db, sessionId);
    const data = composerData(db, sessionId) || {};
    const bubbles = bubbleRows(db, sessionId);
    let plain = 0;
    for (const row of bubbles) {
      const rest = String(row.key).slice(`bubbleId:${sessionId}:`.length);
      if (!rest.includes('/')) plain += 1;
    }
    return {
      composerId: sessionId,
      workspaceId: header?.workspaceId || '',
      lastUpdatedAt: Number(header?.lastUpdatedAt) || 0,
      isSubagent: Boolean(header?.isSubagent),
      subagentTypeName: header?.subagentTypeName || '',
      model: data?.modelConfig?.modelName || '',
      usageData: data?.usageData && typeof data.usageData === 'object' ? data.usageData : {},
      bubbleCount: plain,
    };
  });
  if (!cursor && !grok) return null;
  return {
    composerId: sessionId, bubbleCount: 0, isSubagent: false, ...cursor,
    lastUpdatedAt: Math.max(cursor?.lastUpdatedAt || 0, grok?.updated || 0),
    requestedModel: requestedModel(sessionId, env, grok),
    jsonl: findCursorTranscript(sessionId, undefined, env),
  };
}

export function listSqliteOnlyComposers(env = process.env) {
  return withDb(env, (db) => {
    let headers = [];
    try { headers = db.prepare('SELECT composerId, isSubagent FROM composerHeaders').all(); } catch { return []; }
    const jsonl = new Set(listCursorTranscripts(undefined, env).map((file) => path.basename(file, '.jsonl')));
    const out = [];
    for (const header of headers) {
      const id = header.composerId;
      if (!isComposerId(id) || header.isSubagent) continue;
      if (jsonl.has(id)) continue;
      const bubbles = bubbleRows(db, id);
      if (!bubbles.length) continue;
      out.push(sqliteLocator(id));
    }
    return out;
  }) || [];
}

function nestedKind(rest) {
  const slash = rest.indexOf('/');
  if (slash < 0) return { parent: rest, kind: '', suffix: '' };
  return { parent: rest.slice(0, slash), kind: rest.slice(slash + 1, slash + 2), suffix: rest.slice(slash + 1) };
}

export function conversationFromBubbles(sessionId, env = process.env) {
  return withDb(env, (db) => {
    const rows = bubbleRows(db, sessionId);
    const plain = [];
    const nested = new Map();
    for (const row of rows) {
      const rest = String(row.key).slice(`bubbleId:${sessionId}:`.length);
      const parsed = parseJson(row.value);
      if (!parsed) continue;
      const { parent, kind } = nestedKind(rest);
      if (!kind) {
        plain.push(parsed);
        continue;
      }
      if (!nested.has(parent)) nested.set(parent, []);
      nested.get(parent).push({ kind, bubble: parsed });
    }
    plain.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    const turns = [];
    let current = null;
    const flush = () => {
      if (!current) return;
      if (current.user || current.assistant.length || current.tools.length) turns.push(current);
      current = null;
    };
    for (const bubble of plain) {
      const type = bubble.type;
      const text = typeof bubble.text === 'string' ? bubble.text.trim() : '';
      if (type === 1) {
        flush();
        current = {
          user: stripCursorUserEnvelope(text) || text,
          assistant: [],
          tools: [],
          createdAt: isoFromBubble(bubble.createdAt),
          tokens: tokenPair(bubble.tokenCount),
        };
        const kids = nested.get(bubble.bubbleId) || [];
        for (const kid of kids) {
          if (kid.kind === 's' && typeof kid.bubble.text === 'string' && kid.bubble.text.trim()) {
            current.assistant.push(kid.bubble.text.trim());
          }
          if (kid.kind === 't') {
            const name = kid.bubble.toolFormerData?.name;
            if (typeof name === 'string' && name) current.tools.push(name);
          }
          const tokens = tokenPair(kid.bubble.tokenCount);
          if (tokens) current.tokens = tokens;
        }
      } else if (type === 2 && current) {
        if (text) current.assistant.push(text);
        const tokens = tokenPair(bubble.tokenCount);
        if (tokens) current.tokens = tokens;
      }
    }
    flush();
    return turns;
  }) || [];
}

export function entriesFromBubbles(sessionId, env = process.env) {
  const entries = [];
  for (const turn of conversationFromBubbles(sessionId, env)) {
    if (turn.user) {
      entries.push({
        role: 'user',
        timestamp: turn.createdAt,
        message: { content: [{ type: 'text', text: turn.user }] },
      });
    }
    const content = [];
    for (const text of turn.assistant) content.push({ type: 'text', text });
    for (const name of turn.tools) content.push({ type: 'tool_use', name });
    if (content.length) {
      entries.push({
        role: 'assistant',
        timestamp: turn.createdAt,
        message: { content },
      });
    }
  }
  return entries;
}

function promptKey(text) {
  return flatten(stripCursorUserEnvelope(text || ''));
}

function enrichTurns(turns, sessionId, env = process.env) {
  const meta = readComposerMeta(sessionId, env);
  const bubbles = conversationFromBubbles(sessionId, env);
  // Walk bubbles in order. A first-prompt map would attach a later duplicate
  // JSONL turn to the earlier bubble. Extra JSONL rows (skill envelopes,
  // retries) do not consume a bubble; a miss keeps the file mtime.
  let bubbleIdx = 0;
  return turns.map((turn) => {
    const next = { ...turn };
    if (meta?.model) next.model = meta.model;
    if (meta?.requestedModel) next.requested_model = meta.requestedModel;
    const user = promptKey(turn.summary.split(' tool: ')[0] || '');
    const summary = flatten(turn.summary);
    const bubble = bubbles[bubbleIdx];
    const prompt = bubble ? promptKey(bubble.user) : '';
    if (prompt && (user.startsWith(prompt) || summary.startsWith(prompt))) {
      bubbleIdx += 1;
      if (bubble.createdAt) {
        next.timestamp = bubble.createdAt;
        next.timestamp_source = 'bubble';
      }
      if (bubble.tokens) {
        next.input_tokens = bubble.tokens.inputTokens;
        next.output_tokens = bubble.tokens.outputTokens;
      }
    }
    return next;
  });
}

// The Grok envelope includes an explicit UTC offset but no seconds. Refuse
// ambiguous times instead of interpreting them in this machine's timezone.
function envelopeTime(content) {
  const text = Array.isArray(content) && content[0]?.text;
  if (typeof text !== 'string') return '';
  const marker = text.indexOf('<user_query>');
  if (marker < 0) return '';
  const prefix = text.slice(0, marker);
  const stamp = prefix.match(/<timestamp>\s*[A-Za-z]+, ([A-Za-z]{3}) (\d{1,2}), (\d{4}), (\d{1,2}):(\d{2}) (AM|PM) \(UTC([+-])(\d{1,2})(?::(\d{2}))?\)\s*<\/timestamp>/);
  if (!stamp) return '';
  const [, mon, day, year, hour, minute, half, sign, zone, offsetMin = '0'] = stamp;
  const month = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ').indexOf(mon);
  if (month < 0 || +hour < 1 || +hour > 12 || +minute > 59 || +zone > 14 || +offsetMin > 59) return '';
  const wall = Date.UTC(+year, month, +day, +hour % 12 + (half === 'PM' ? 12 : 0), +minute);
  if (new Date(wall).getUTCDate() !== +day) return '';
  const offset = (sign === '-' ? -1 : 1) * (+zone * 60 + +offsetMin);
  return new Date(wall - offset * 60000).toISOString();
}

export function turnsFromTranscript(file, { session, project, transcriptPath, env = process.env, strict = false } = {}) {
  const sid = session || path.basename(file, '.jsonl');
  const tpath = transcriptPath || file;
  const proj = project || 'unknown';
  const max = turnBodyMax();
  const mtime = fs.statSync(file).mtime.toISOString().replace(/\.\d{3}Z$/, 'Z');
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const turns = [];
  let current = null;

  const flush = () => {
    if (!current) return;
    const summary = clip(flatten(current.parts.join(' ')), max);
    if (!summary) { current = null; return; }
    const idx = turns.length + 1;
    turns.push({
      event_id: `turn-cursor-${sid}-${idx}`,
      timestamp: current.timestamp || mtime,
      timestamp_source: current.timestamp ? 'envelope' : 'file_mtime',
      project: proj,
      type: 'transcript',
      provider: 'cursor',
      summary,
      transcript_path: tpath,
      session: sid,
      turn_idx: idx,
    });
    current = null;
  };

  for (const line of lines) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch {
      if (strict) throw new Error('Malformed Cursor transcript row');
      continue;
    }
    if (row?.type === 'turn_ended') continue;
    const role = row?.role;
    const body = textOf(row?.message?.content, { user: role === 'user' });
    if (!body) continue;
    if (role === 'user') {
      flush();
      current = { parts: [body], timestamp: envelopeTime(row.message.content) };
    } else if (role === 'assistant') {
      if (!current) current = { parts: [] };
      current.parts.push(body);
    }
  }
  flush();
  return enrichTurns(turns, sid, env);
}

export function turnsFromSqlite(sessionId, { project, env = process.env } = {}) {
  const proj = project || projectOfSession(sessionId, env);
  const max = turnBodyMax();
  const meta = readComposerMeta(sessionId, env);
  const locator = sqliteLocator(sessionId);
  return conversationFromBubbles(sessionId, env).map((turn, i) => {
    const parts = [turn.user, ...turn.assistant, ...turn.tools.map((name) => `tool: ${name}`)].filter(Boolean);
    const summary = clip(flatten(parts.join(' ')), max);
    const doc = {
      event_id: `turn-cursor-${sessionId}-${i + 1}`,
      timestamp: turn.createdAt || new Date(meta?.lastUpdatedAt || 0).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      timestamp_source: turn.createdAt ? 'bubble' : 'composer',
      project: proj,
      type: 'transcript',
      provider: 'cursor',
      summary,
      transcript_path: locator,
      session: sessionId,
      turn_idx: i + 1,
    };
    if (meta?.model) doc.model = meta.model;
    if (turn.tokens) {
      doc.input_tokens = turn.tokens.inputTokens;
      doc.output_tokens = turn.tokens.outputTokens;
    }
    return doc;
  }).filter((doc) => doc.summary);
}

function workspaceFolder(sessionId, env = process.env) {
  if (!isComposerId(sessionId)) return '';
  const workspaceId = withDb(env, db => headerRow(db, sessionId)?.workspaceId);
  if (!workspaceId || !/^[0-9a-fA-F]+$/.test(workspaceId)) return '';
  const base = path.resolve(path.dirname(cursorStateDb(env)), '..', 'workspaceStorage', workspaceId, 'workspace.json');
  try {
    const folder = JSON.parse(fs.readFileSync(base, 'utf8')).folder;
    if (typeof folder !== 'string' || !folder.startsWith('file://')) return '';
    return fileURLToPath(folder);
  } catch {
    return '';
  }
}

function projectFromFolder(folder) {
  if (!folder) return 'unknown';
  try {
    const name = execFileSync('bash', [path.join(ROOT, 'cartographer-project.sh'), folder], { encoding: 'utf8' }).trim();
    return name || 'unknown';
  } catch {
    return path.basename(folder) || 'unknown';
  }
}

export function projectOfSession(sessionId, env = process.env) {
  return projectFromFolder(workspaceFolder(sessionId, env) || grokSession(sessionId, env)?.folder);
}

export function projectOfTranscript(file, env = process.env) {
  const locator = parseSqliteLocator(file);
  const sessionId = locator || path.basename(file, '.jsonl');
  return projectOfSession(sessionId, env);
}

function showSession(sessionId, env = process.env) {
  const file = findCursorTranscript(sessionId, undefined, env);
  if (file) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (row?.role !== 'user' && row?.role !== 'assistant') continue;
      const body = textOf(row?.message?.content, { user: row.role === 'user' });
      if (!body) continue;
      process.stdout.write(`${row.role}: ${body}\n`);
    }
    return;
  }
  const entries = entriesFromBubbles(sessionId, env);
  if (!entries.length) {
    console.error(`cursor transcript not found: ${sessionId}`);
    process.exit(1);
  }
  for (const row of entries) {
    const body = textOf(row.message.content, { user: row.role === 'user' });
    if (body) process.stdout.write(`${row.role}: ${body}\n`);
  }
}

function emitTurns(target, project, env = process.env, strict = false) {
  const locator = parseSqliteLocator(target);
  const turns = locator
    ? turnsFromSqlite(locator, { project, env })
    : turnsFromTranscript(target, { project, env, strict });
  if (strict && !turns.length) throw new Error('No readable Cursor turns');
  for (const turn of turns) console.log(JSON.stringify(turn));
}

function main(argv) {
  const [flag, value, maybeProjectFlag, maybeProject] = argv;
  if (flag === '--list') {
    const since = value === '--limit-days' && Number(maybeProjectFlag) > 0 ? Date.now() - Number(maybeProjectFlag) * 86400000 : 0;
    const children = withDb(process.env, db => {
      try { return new Set(db.prepare('SELECT composerId FROM composerHeaders WHERE isSubagent = 1').all().map(r => r.composerId)); }
      catch { return new Set(); }
    });
    for (const file of listCursorTranscripts()) {
      if (children?.has(path.basename(file, '.jsonl')) || (since && transcriptMtime(file) < since)) continue;
      console.log((value === '--limit-days' || value === '--files') && process.platform === 'win32' ? file.replaceAll('\\', '/') : file);
    }
    if (value === '--files') return;
    for (const locator of listSqliteOnlyComposers()) console.log(locator);
    return;
  }
  if (flag === '--sqlite-only') {
    for (const locator of listSqliteOnlyComposers()) console.log(locator);
    return;
  }
  if (flag === '--show' && value) {
    showSession(parseSqliteLocator(value) || value);
    return;
  }
  if (flag === '--entries' && value) {
    const id = parseSqliteLocator(value) || value;
    for (const entry of entriesFromBubbles(id)) console.log(JSON.stringify(entry));
    return;
  }
  if (flag === '--meta' && value) {
    const id = parseSqliteLocator(value) || value;
    const meta = readComposerMeta(id);
    if (!meta) {
      console.error(`cursor composer not found: ${id}`);
      process.exit(1);
    }
    console.log(JSON.stringify(meta));
    return;
  }
  if (flag === '--project-of' && value) {
    console.log(projectOfTranscript(value));
    return;
  }
  if (flag === '--turns' && value) {
    const project = maybeProjectFlag === '--project' ? maybeProject : projectOfTranscript(value);
    emitTurns(value, project, process.env, argv.includes('--strict'));
    return;
  }
  console.error('usage: cursor-source.js --turns <transcript|cursor-sqlite:id> [--project NAME] | --project-of <path> | --show <composer-id> | --entries <composer-id> | --meta <composer-id> | --list | --sqlite-only');
  process.exit(2);
}

const invoked = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invoked) main(process.argv.slice(2));
