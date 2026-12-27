#!/usr/bin/env node
/**
 * codex-call-evidence.js — which Codex, Grok or Antigravity session made a recall
 * call the telemetry could not attribute.
 *
 * A client may omit identity on a shared MCP stream. Then the logs
 * retain no_session and an explicit mark keeps only requested_call_id.
 *
 * Each provider's transcript is exact evidence of who made the call:
 *   - Codex writes one `event_msg` / `item_completed` row whose `item.type` is
 *     `McpToolCall`, carrying the arguments the agent sent and the text the
 *     server answered.
 *   - Antigravity writes `PLANNER_RESPONSE` steps with `tool_calls` (including
 *     `call_mcp_tool` naming `ServerName`, `ToolName` and `Arguments`) paired
 *     in order with `GENERIC` tool-result steps carrying the MCP output text.
 *
 *   - Grok stores assistant calls and tool results in session.sqlite.
 *     cursor-call-evidence.js pairs those using the native tool ID.
 *
 * Two facts are read from those MCP tool calls, and nothing else:
 *
 *   minted  A `recall` or `orient` result's header line prints a call id the
 *           arguments do not contain. The server made that id for this call,
 *           so the call belongs to this transcript's session. (get and
 *           mark_used echo the call_id they were handed; an echo is not a mint,
 *           and non-MCP tool outputs such as file reads or shell greps never
 *           mint.)
 *   named   get or mark_used was called with {call_id, event_ids}. That
 *           session fetched or marked exactly those results of that call.
 *
 * A call id that merely appears in a transcript proves nothing: agents quote
 * ids, subagents inherit them, and sessions read each other's logs. Only the
 * MCP tool-call shapes above count.
 *
 * Read-only unless --backfill is requested, which saves a private derived cache. scripts/recall-join.js owns
 * what the evidence means for a call (buildRecallIndex's callEvidence).
 *
 * Codex rollouts older than about a week are zstd-compressed in place
 * (rollout-….jsonl.zst, in both the sessions tree and archived_sessions), so
 * both spellings are read. Node without zlib zstd (before 22.15) reports those
 * files as unreadable instead of skipping them silently.
 *
 * Usage (a read-only report over the live logs):
 *   node scripts/codex-call-evidence.js                 # last 30 days
 *   node scripts/codex-call-evidence.js --days 7
 *   node scripts/codex-call-evidence.js --days all
 *   node scripts/codex-call-evidence.js --session <id>  # list that session's calls
 *   node scripts/codex-call-evidence.js --backfill --json
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { CURSOR_CALL_DERIVATION, listCursorEvidenceTranscripts, scanCursorEvidence } from './cursor-call-evidence.js';
import { readCodexBindings } from './codex-bindings.js';
import { evidenceCachePath, readEvidenceCache, saveEvidenceCache } from './call-evidence-cache.js';
import { isResolved } from './sentinels.js';
import { canReadZstd, isCompressedTranscript, transcriptStream } from './transcript-file.js';
import { FETCHED_SOURCE, USED_SOURCE, buildRecallIndex, namedKey, parseJsonl } from './recall-join.js';

export const CALL_DERIVATION = 'codex_rollout';
export const ANTIGRAVITY_CALL_DERIVATION = 'antigravity_transcript';

// rollout-<local timestamp>-<session uuid>.jsonl, optionally .zst. The id is
// the tail of the basename, the same relationship codexSessionIndex() reads.
const ROLLOUT_NAME = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-(.+?)\.jsonl(\.zst)?$/;
const ANTIGRAVITY_TRANSCRIPT_PATH = /(?:^|\/)([^/]+)\/\.system_generated\/logs\/transcript(?:_full)?\.jsonl$/;
const HEADER_CALL_ID = /· call_id (call-[A-Za-z0-9-]+)/g;
// The access-ledger source each tool writes (cartographer-search.sh --get / --touch).
const NAMING_TOOLS = { get: FETCHED_SOURCE, mark_used: USED_SOURCE };
// Only search tools mint a fresh call_id in cartographer-mcp.js (servedSearch).
const MINTING_TOOLS = new Set(['recall', 'orient']);
const AGY_RESULT_TYPES = new Set(['GENERIC', 'RUN_COMMAND', 'VIEW_FILE', 'LIST_DIRECTORY', 'GREP_SEARCH', 'CODE_ACTION', 'ERROR_MESSAGE']);
const AGY_STEP_META_LINE = /^(?:(?:Created At|Completed At|Duration):\s|\s*$)/;
const AGY_DIRECT_MCP_TOOL = /^(?:mcp__?)?(?:[\w-]*cartographer[\w-]*)(?:__|:|_)(recall|orient|get|mark_used)$/i;

// Decompression lives in transcript-file.js, shared with every other reader
// of a rollout; the name stays exported here for this module's callers.
export { canReadZstd };

function expandHome(p, home = os.homedir()) {
  if (typeof p !== 'string' || !p) return '';
  if (p === '~') return home;
  if (p.startsWith('~/')) return path.join(home, p.slice(2));
  return p;
}

/** Both Codex stores, under the same variables resolve-transcript.sh reads. */
export function codexRolloutRoots(env = process.env, home = os.homedir()) {
  return [
    path.resolve(env.CARTOGRAPHER_CODEX_TRANSCRIPTS_DIR || path.join(home, '.codex', 'sessions')),
    path.resolve(env.CARTOGRAPHER_CODEX_ARCHIVED_DIR || path.join(home, '.codex', 'archived_sessions')),
  ];
}

/**
 * Antigravity brain directories holding conversation transcripts, matching
 * defaultAntigravityRoots() in antigravity-source.js without loading node:sqlite
 * in worker threads. When CARTOGRAPHER_ANTIGRAVITY_TRANSCRIPTS_DIR is set, only
 * explicitly configured roots are returned so tests stay isolated from $HOME.
 */
export function antigravityTranscriptRoots(env = process.env, home = os.homedir()) {
  const roots = [];
  const push = (raw) => {
    if (!raw || typeof raw !== 'string') return;
    for (const part of raw.split(path.delimiter)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const resolved = path.resolve(expandHome(trimmed, home));
      if (!roots.includes(resolved)) roots.push(resolved);
    }
  };
  if (env.CARTOGRAPHER_ANTIGRAVITY_TRANSCRIPTS_DIR) {
    push(env.CARTOGRAPHER_ANTIGRAVITY_TRANSCRIPTS_DIR);
    if (env.CARTOGRAPHER_ANTIGRAVITY_IDE_TRANSCRIPTS_DIR) push(env.CARTOGRAPHER_ANTIGRAVITY_IDE_TRANSCRIPTS_DIR);
    if (env.CARTOGRAPHER_ANTIGRAVITY_CLI_TRANSCRIPTS_DIR) push(env.CARTOGRAPHER_ANTIGRAVITY_CLI_TRANSCRIPTS_DIR);
    return roots;
  }
  push(path.join(home, '.gemini', 'antigravity', 'brain'));
  push(env.CARTOGRAPHER_ANTIGRAVITY_IDE_TRANSCRIPTS_DIR || path.join(home, '.gemini', 'antigravity-ide', 'brain'));
  push(env.CARTOGRAPHER_ANTIGRAVITY_CLI_TRANSCRIPTS_DIR || path.join(home, '.gemini', 'antigravity-cli', 'brain'));
  return roots;
}

function walkRollouts(dir, out, depth = 0) {
  if (depth > 6) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkRollouts(full, out, depth + 1);
    else if (ROLLOUT_NAME.test(entry.name)) out.push(full);
  }
  return out;
}

/** The session a rollout file belongs to, from its name; null for any other file. */
export function rolloutSessionId(file) {
  const id = ROLLOUT_NAME.exec(path.basename(file))?.[1];
  return isResolved(id) ? id : null;
}

/** The conversation an Antigravity transcript belongs to, from its path; null otherwise. */
export function antigravityTranscriptSessionId(file) {
  const normalized = String(file || '').replaceAll('\\', '/');
  const id = ANTIGRAVITY_TRANSCRIPT_PATH.exec(normalized)?.[1];
  return isResolved(id) && id !== '.' && id !== '..' ? id : null;
}

/**
 * Every rollout last written at or after `since`. A row naming a call is
 * written at or after the call, and compression keeps the file's mtime, so a
 * rollout untouched since before a call cannot hold evidence about it.
 */
export function listCodexRollouts({ env = process.env, home = os.homedir(), since = null } = {}) {
  const out = [];
  for (const file of codexRolloutRoots(env, home).flatMap((root) => walkRollouts(root, []))) {
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      continue; // archived or compressed between the walk and the stat
    }
    if (since !== null && stat.mtimeMs < since) continue;
    out.push({ file, session_id: rolloutSessionId(file), derivation: CALL_DERIVATION, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino });
  }
  return out;
}

/**
 * Every Antigravity brain transcript last written at or after `since`.
 * Antigravity stores live JSONL logs at `<brain>/<conversation-id>/.system_generated/logs/transcript.jsonl`.
 */
export function listAntigravityTranscripts({ env = process.env, home = os.homedir(), since = null } = {}) {
  const out = [];
  const seen = new Set();
  for (const root of antigravityTranscriptRoots(env, home)) {
    let entries;
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !isResolved(entry.name) || seen.has(entry.name)) continue;
      const file = path.join(root, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
      let stat;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      seen.add(entry.name);
      if (since !== null && stat.mtimeMs < since) continue;
      out.push({ file, session_id: entry.name, derivation: ANTIGRAVITY_CALL_DERIVATION, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino });
    }
  }
  return out;
}

/** Every Codex rollout and Antigravity transcript last written at or after `since`. */
export function listCallEvidenceTranscripts(options = {}) {
  return [...listCodexRollouts(options), ...listAntigravityTranscripts(options), ...listCursorEvidenceTranscripts(options)];
}

/**
 * What one rollout line proves, or null. `threadId` is the thread the row says
 * it belongs to, so a caller can refuse a row copied in from another thread.
 */
export function rolloutLineEvidence(line) {
  if (!line.includes('"McpToolCall"')) return null; // nearly every line; skip the parse
  let row;
  try {
    row = JSON.parse(line);
  } catch {
    return null; // the unfinished last line of a live rollout
  }
  const item = row?.payload?.item;
  if (row?.type !== 'event_msg' || row.payload?.type !== 'item_completed' || item?.type !== 'McpToolCall') return null;

  if (!/^(?:plugin[-_]session[-_]cartographer[-_])?(?:session[-_])?cartographer$/i.test(item.server)
    || (item.status && item.status !== 'completed') || item.result?.isError || item.result?.is_error) return null;
  let args = item.arguments ?? {};
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { return null; }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  const threadId = isResolved(row.payload.thread_id) ? String(row.payload.thread_id) : null;
  const named = [];
  const source = NAMING_TOOLS[item.tool];
  if (source && typeof args.call_id === 'string' && isResolved(args.call_id) && Array.isArray(args.event_ids)) {
    for (const eventId of args.event_ids) {
      if (typeof eventId === 'string' && eventId) named.push([args.call_id.trim(), eventId, source]);
    }
  }

  // An id the agent supplied (a query quoting one, a call_id argument) is in
  // the arguments; an id the server made for this call cannot be.
  const supplied = JSON.stringify(args);
  const first = Array.isArray(item.result?.content) ? item.result.content.find((part) => typeof part?.text === 'string') : null;
  const header = first ? first.text.split('\n', 1)[0] : '';
  const fresh = [...new Set([...header.matchAll(HEADER_CALL_ID)].map((match) => match[1]))].filter((id) => !supplied.includes(id));
  const minted = MINTING_TOOLS.has(item.tool) && header.startsWith(item.tool + ' ') && fresh.length === 1 ? fresh[0] : null;

  return minted || named.length ? { threadId, minted, named } : null;
}

function unwrapAntigravityScalar(value) {
  if (typeof value !== 'string') return value == null ? '' : String(value);
  try {
    const parsed = JSON.parse(value);
    return typeof parsed === 'string' ? parsed : String(parsed);
  } catch {
    return value.length >= 2 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
  }
}

function unwrapAntigravityObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (typeof v === 'string') {
        try { out[k] = JSON.parse(v); } catch { out[k] = unwrapAntigravityScalar(v); }
      } else {
        out[k] = v;
      }
    }
    return { object: out, parsed: true };
  }
  if (typeof value !== 'string') return { object: {}, parsed: value == null };
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? { object: parsed, parsed: true }
      : { object: {}, parsed: true };
  } catch {
    return { object: {}, parsed: false };
  }
}

/**
 * Parse one PLANNER_RESPONSE tool_calls entry into a Cartographer MCP call
 * descriptor `{ tool, args, supplied, argsTruncated }`, or null for any other tool.
 * Non-MCP tools (read_file, run_command, search_web) return null so a shell grep
 * or file read that prints another session's recall header can never mint.
 */
export function antigravityMcpCall(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return null;
  const rawArgs = toolCall.args ?? toolCall.input ?? {};
  if (toolCall.name === 'call_mcp_tool') {
    const server = unwrapAntigravityScalar(rawArgs.ServerName);
    if (!/cartographer/i.test(server)) return null;
    const tool = unwrapAntigravityScalar(rawArgs.ToolName).trim().toLowerCase();
    if (!tool) return null;
    const unwrapped = unwrapAntigravityObject(rawArgs.Arguments);
    return {
      tool,
      args: unwrapped.object,
      supplied: JSON.stringify(rawArgs),
      argsTruncated: !unwrapped.parsed,
    };
  }
  const direct = AGY_DIRECT_MCP_TOOL.exec(String(toolCall.name || ''));
  if (!direct) return null;
  const unwrapped = unwrapAntigravityObject(rawArgs);
  return {
    tool: direct[1].toLowerCase(),
    args: unwrapped.object,
    supplied: JSON.stringify(rawArgs),
    argsTruncated: !unwrapped.parsed,
  };
}

function readConfinedStepHeader(text, stepsDir) {
  if (!stepsDir) return '';
  const match = /file:\/\/(\/[^\s]+)/.exec(text);
  if (!match) return '';
  try {
    const resolved = path.resolve(fileURLToPath(`file://${match[1]}`));
    const prefix = stepsDir.endsWith(path.sep) ? stepsDir : `${stepsDir}${path.sep}`;
    if (!resolved.startsWith(prefix) || !fs.existsSync(resolved)) return '';
    const fd = fs.openSync(resolved, 'r');
    try {
      const buf = Buffer.alloc(4096);
      const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
      return buf.subarray(0, bytes).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

/**
 * What one paired Antigravity MCP call + tool-result step proves, or null.
 * Only `recall` and `orient` may mint, and only when the output header prints a
 * call_id absent from the call's arguments. `get` and `mark_used` never mint;
 * they record `named` `{call_id, event_ids}` pairs when the step succeeded.
 */
export function antigravityResultEvidence(call, row, { stepsDir = null } = {}) {
  if (!call || !row || typeof row !== 'object') return null;
  if (row.status === 'ERROR' || row.type === 'ERROR_MESSAGE' || Boolean(row.error)) return null;

  const named = [];
  const source = NAMING_TOOLS[call.tool];
  if (source && typeof call.args?.call_id === 'string' && isResolved(call.args.call_id) && Array.isArray(call.args.event_ids)) {
    for (const eventId of call.args.event_ids) {
      if (typeof eventId === 'string' && eventId) named.push([call.args.call_id.trim(), eventId, source]);
    }
  }

  let minted = null;
  if (MINTING_TOOLS.has(call.tool)) {
    let text = typeof row.content === 'string' ? row.content : '';
    if (!text.includes('· call_id call-') && stepsDir) {
      const saved = readConfinedStepHeader(text, stepsDir);
      if (saved) text = saved;
    }
    const header = text.split('\n').find((line) => !AGY_STEP_META_LINE.test(line)) || '';
    const fresh = [...new Set([...header.matchAll(HEADER_CALL_ID)].map((match) => match[1]))]
      .filter((id) => !call.supplied.includes(id));
    minted = fresh.length === 1 ? fresh[0] : null;
  }

  return minted || named.length ? { minted, named } : null;
}

function loadFullPlannerStep(transcriptFile, stepIndex) {
  if (stepIndex === undefined || !transcriptFile.endsWith(`${path.sep}transcript.jsonl`)) return null;
  const fullPath = path.join(path.dirname(transcriptFile), 'transcript_full.jsonl');
  if (!fs.existsSync(fullPath)) return null;
  try {
    const needle = `"step_index":${stepIndex}`;
    for (const line of fs.readFileSync(fullPath, 'utf8').split('\n')) {
      if (!line.includes(needle)) continue;
      const parsed = JSON.parse(line);
      if (parsed?.step_index === stepIndex && parsed.type === 'PLANNER_RESPONSE') return parsed;
    }
  } catch { /* fall back to compact row */ }
  return null;
}

/**
 * Read one Antigravity conversation transcript to its end. Pairs each
 * PLANNER_RESPONSE's tool_calls in order with the following tool-result steps,
 * resetting on USER_INPUT, matching explorer/server/transcript-evidence.js.
 */
export async function scanAntigravityTranscript(file) {
  const sessionId = antigravityTranscriptSessionId(file);
  const result = {
    file,
    session_id: sessionId,
    derivation: ANTIGRAVITY_CALL_DERIVATION,
    readable: true,
    reason: null,
    minted: [],
    named: [],
    foreign_rows: 0,
  };
  const stepsDir = path.join(path.dirname(path.dirname(file)), 'steps');
  let pending = [];
  let hasActivePending = false;
  try {
    const lines = readline.createInterface({ input: transcriptStream(file), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line) continue;
      if (!hasActivePending && (!line.includes('"PLANNER_RESPONSE"') || !/cartographer/i.test(line))) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue; // unfinished last line of a live transcript
      }
      if (row?.type === 'USER_INPUT') {
        pending = [];
        hasActivePending = false;
        continue;
      }
      if (row?.type === 'PLANNER_RESPONSE') {
        let sourceRow = row;
        let calls = (Array.isArray(sourceRow.tool_calls) ? sourceRow.tool_calls : []).map(antigravityMcpCall);
        if (calls.some((call) => call?.argsTruncated) && Array.isArray(row.truncated_fields) && row.truncated_fields.includes('tool_calls')) {
          const full = loadFullPlannerStep(file, row.step_index);
          if (full) {
            sourceRow = full;
            calls = (Array.isArray(sourceRow.tool_calls) ? sourceRow.tool_calls : []).map(antigravityMcpCall);
          }
        }
        pending = calls;
        hasActivePending = pending.some(Boolean);
        continue;
      }
      if (AGY_RESULT_TYPES.has(row?.type)) {
        const call = pending.shift() ?? null;
        hasActivePending = pending.some(Boolean);
        if (!call) continue;
        const evidence = antigravityResultEvidence(call, row, { stepsDir });
        if (!evidence) continue;
        if (evidence.minted) result.minted.push(evidence.minted);
        result.named.push(...evidence.named);
      }
    }
  } catch (error) {
    return { ...result, readable: false, reason: error?.code || 'read', minted: [], named: [] };
  }
  return result;
}

/**
 * Read one rollout to its end. Structured-clone safe, so a worker can post it.
 * A row whose thread is not this rollout's own session is counted in
 * `foreign_rows` and proves nothing here: a rollout that carries another
 * thread's history must not claim that thread's calls.
 */
export async function scanRollout(file) {
  const sessionId = rolloutSessionId(file);
  const result = { file, session_id: sessionId, derivation: CALL_DERIVATION, readable: true, reason: null, minted: [], named: [], foreign_rows: 0 };
  if (isCompressedTranscript(file) && !canReadZstd) return { ...result, readable: false, reason: 'zstd' };
  try {
    const lines = readline.createInterface({ input: transcriptStream(file), crlfDelay: Infinity });
    for await (const line of lines) {
      const evidence = rolloutLineEvidence(line);
      if (!evidence) continue;
      if (evidence.threadId !== null && evidence.threadId !== sessionId) {
        result.foreign_rows++;
        continue;
      }
      if (evidence.minted) result.minted.push(evidence.minted);
      result.named.push(...evidence.named);
    }
  } catch (error) {
    return { ...result, readable: false, reason: error?.code || 'read', minted: [], named: [] };
  }
  return result;
}

/** Dispatch a transcript file by path shape to the matching provider scanner. */
export async function scanCallEvidenceTranscript(file) {
  if (path.basename(file) === 'session.sqlite') return scanCursorEvidence(file);
  return antigravityTranscriptSessionId(file) !== null
    ? scanAntigravityTranscript(file)
    : scanRollout(file);
}

/**
 * Many scans → the lookups the join reads. Keyed by session, not by file:
 * a rollout seen at two paths (archived or compressed mid-scan) is one session.
 */
export function foldCallEvidence(scans) {
  const minted = new Map();
  const named = new Map();
  const callDerivations = new Map();
  const cursorOrigins = new Map();
  let rollouts = 0;
  let codexRollouts = 0;
  let antigravityTranscripts = 0;
  let cursorStores = 0;
  const unreadable = [];
  const add = (map, key, value) => {
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(value);
  };
  for (const scan of scans) {
    rollouts++;
    const derivation = scan.derivation || CALL_DERIVATION;
    if (derivation === ANTIGRAVITY_CALL_DERIVATION) antigravityTranscripts++;
    else if (derivation === CURSOR_CALL_DERIVATION) cursorStores++;
    else codexRollouts++;
    if (!scan.readable) {
      unreadable.push({ file: scan.file, reason: scan.reason, derivation });
      continue;
    }
    if (!isResolved(scan.session_id)) continue;
    for (const origin of scan.origins || []) {
      if (!cursorOrigins.has(origin.callId)) cursorOrigins.set(origin.callId, []);
      cursorOrigins.get(origin.callId).push({ ...origin, session: scan.session_id });
    }
    for (const callId of scan.minted) {
      add(minted, callId, scan.session_id);
      add(callDerivations, callId, derivation);
    }
    for (const [callId, eventId, source] of scan.named) add(named, namedKey(callId, eventId, source), scan.session_id);
  }
  const derivations = new Map();
  for (const [callId, set] of callDerivations) {
    if (set.size === 1) derivations.set(callId, [...set][0]);
  }
  return {
    derivation: CALL_DERIVATION,
    derivations,
    callDerivations,
    cursorOrigins,
    minted,
    named,
    rollouts,
    codex_rollouts: codexRollouts,
    antigravity_transcripts: antigravityTranscripts,
    cursor_stores: cursorStores,
    unreadable,
  };
}

// ── CLI: the measurement, reproducible ────────────────────────────────────

async function main(argv) {
  const opt = (name, fallback = null) => {
    const at = argv.indexOf(`--${name}`);
    return at === -1 ? fallback : argv[at + 1];
  };
  const backfill = argv.includes('--backfill');
  const rawDays = opt('days', backfill ? 'all' : '30');
  if (backfill && rawDays !== 'all') throw new Error('--backfill requires an all-time scan');
  const days = rawDays === 'all' ? 'all' : Number(rawDays);
  if (days !== 'all' && (!Number.isFinite(days) || days <= 0)) throw new Error('--days must be a positive number or "all"');
  const session = opt('session');
  const dev = process.env.CARTOGRAPHER_DEV_DIR || path.join(os.homedir(), 'Documents', 'dev');
  const searchLog = process.env.CARTOGRAPHER_SEARCH_CALL_LOG || path.join(dev, '.carto', 'search-calls.jsonl');
  const codexBindings = readCodexBindings(searchLog);
  if (backfill && codexBindings.errors.length) throw new Error('Unreadable Codex companion log. Cache unchanged.');
  const logs = {
    codexBindings,
    servedRows: parseJsonl(process.env.CARTOGRAPHER_SERVED_LOG || path.join(dev, 'served-log.jsonl')).rows,
    accessRows: parseJsonl(process.env.CARTOGRAPHER_ACCESS_LEDGER || path.join(dev, 'access-ledger.jsonl')).rows,
    searchCallRows: parseJsonl(searchLog).rows,
  };
  const from = days === 'all' ? null : Date.now() - days * 24 * 60 * 60 * 1000;
  const files = listCallEvidenceTranscripts({ since: from });
  const cache = readEvidenceCache(files);
  const scans = [];
  for (const { file } of files) scans.push(cache.get(file) ?? await scanCallEvidenceTranscript(file));
  const evidence = foldCallEvidence(scans);
  const recorded = buildRecallIndex(logs);
  const derived = buildRecallIndex({ ...logs, callEvidence: evidence.unreadable.length ? null : evidence });
  if (backfill && evidence.unreadable.length) throw new Error('Incomplete evidence scan. Cache unchanged. Unreadable files: ' + evidence.unreadable.length);

  const inWindow = (call) => from === null || (call.timestamp !== null && call.timestamp >= from);
  const target = [...derived.calls.values()].filter((call) => inWindow(call) && call.purpose === 'mcp' && call.session_id === null);
  const one = target.filter((call) => call.derived_session_id !== null);
  const codexOne = one.filter((call) => call.session_derivation === CALL_DERIVATION);
  const durable = target.filter(c => c.durable_evidence);
  const byKind = kind => durable.filter(c => c.durable_evidence.kind === kind).length;
  const durableStats = {
    complete: codexBindings.history?.complete ?? null, missing_item_pages: codexBindings.history?.missing_item_pages ?? 0,
    as_of: codexBindings.history?.as_of ?? null, threads: codexBindings.history?.threads ?? 0, errors: codexBindings.errors,
    recovered_by_header: one.filter(c => c.session_derivation === 'codex_durable_result').length,
    recovered_by_invocation: one.filter(c => c.session_derivation === 'codex_durable_invocation').length,
    unconfirmed_followups: byKind('followup'), query_candidates: byKind('candidate'), conflicts: byKind('conflict'),
    receipts: codexBindings.receipts.filter(r => inWindow({ timestamp: Date.parse(r.timestamp) })).length,
  };
  const agyOne = one.filter((call) => call.session_derivation === ANTIGRAVITY_CALL_DERIVATION);
  const cursorOne = one.filter((call) => call.session_derivation === CURSOR_CALL_DERIVATION);
  const many = target.filter((call) => call.derivation_conflict > 0);
  const sum = (calls, field) => calls.reduce((total, call) => total + call[field], 0);
  const before = [...recorded.calls.values()].filter((call) => inWindow(call) && call.purpose === 'mcp' && call.session_id === null);
  const codexUnreadable = evidence.unreadable.filter((u) => u.derivation === CALL_DERIVATION).length;
  const agyUnreadable = evidence.unreadable.filter((u) => u.derivation === ANTIGRAVITY_CALL_DERIVATION).length;
  const report = {
    window_days: days,
    codex_durable: durableStats,
    cache_hits: cache.size,
    ...(backfill ? { backfill: saveEvidenceCache(files, scans, derived.calls) } : {}),
    rollouts: {
      scanned: evidence.codex_rollouts,
      unreadable: codexUnreadable,
      compressed: files.filter(({ file }) => file.endsWith('.zst')).length,
    },
    antigravity_transcripts: {
      scanned: evidence.antigravity_transcripts,
      unreadable: agyUnreadable,
    },
    cursor_stores: {
      scanned: evidence.cursor_stores,
      unreadable: evidence.unreadable.filter(u => u.derivation === CURSOR_CALL_DERIVATION).length,
    },
    transcripts_scanned: evidence.rollouts,
    complete: !evidence.unreadable.length && !codexBindings.errors.length,
    by_provider: Object.fromEntries(['codex', 'cursor', 'antigravity'].map(provider => {
      const calls = [...derived.calls.values()].filter(c => inWindow(c) && c.provider === provider && c.purpose === 'mcp');
      const recorded = calls.filter(c => c.session_id).length;
      const recovered = calls.filter(c => c.derived_session_id).length;
      const conflicts = calls.filter(c => c.derivation_conflict).length;
      return [provider, { total: calls.length, recorded, recovered, conflicts, missing: calls.length - recorded - recovered - conflicts }];
    })),
    mcp_calls: [...derived.calls.values()].filter((call) => inWindow(call) && call.purpose === 'mcp').length,
    no_session: target.length,
    minted_in_one_rollout: one.length,
    minted_in_one_codex_rollout: codexOne.length,
    minted_in_one_antigravity_transcript: agyOne.length,
    minted_in_one_cursor_store: cursorOne.length,
    cursor_sessions: new Set(cursorOne.map(c => c.derived_session_id)).size,
    cursor_previously_unlabelled: cursorOne.filter(c => c.derived_provider).length,
    cursor_replays_excluded: cursorOne.filter(c => c.replay_copies).length,
    minted_in_none: target.length - one.length - many.length,
    minted_in_several: many.length,
    sessions: new Set(one.map((call) => call.derived_session_id)).size,
    codex_sessions: new Set(codexOne.map((call) => call.derived_session_id)).size,
    antigravity_sessions: new Set(agyOne.map((call) => call.derived_session_id)).size,
    marks: {
      stray_before: sum(before, 'stray_marks'),
      stray_after: sum(target, 'stray_marks'),
      results_marked_used_per_transcript: sum(one, 'derived_used'),
      results_fetched_per_transcript: sum(one, 'derived_fetched'),
      cursor_results_marked_used_per_store: sum(cursorOne, 'derived_used'),
      cursor_results_fetched_per_store: sum(cursorOne, 'derived_fetched'),
      codex_results_marked_used_per_transcript: sum(codexOne, 'derived_used'),
      codex_results_fetched_per_transcript: sum(codexOne, 'derived_fetched'),
      antigravity_results_marked_used_per_transcript: sum(agyOne, 'derived_used'),
      antigravity_results_fetched_per_transcript: sum(agyOne, 'derived_fetched'),
    },
  };
  if (session) {
    report.session = session;
    report.session_calls = one.filter((call) => call.derived_session_id === session)
      .sort((a, b) => a.timestamp - b.timestamp)
      .map((call) => ({ call_id: call.call_id, derivation: call.session_derivation, at: new Date(call.timestamp).toISOString(), query: call.query, served: call.served, derived_used: call.derived_used, derived_fetched: call.derived_fetched, stray_marks: call.stray_marks }));
  }
  if (argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  if (!report.complete) console.log('Incomplete scan. No transcript attribution applied.');
  if (durableStats.threads || durableStats.receipts || durableStats.errors.length) {
    console.log('Codex durable history:', JSON.stringify(durableStats));
  }
  if (report.backfill) console.log('Backfill saved ' + report.backfill.derived_calls + ' derived calls in ' + evidenceCachePath());
  const windowLabel = days === 'all' ? 'all time' : `last ${days} days`;
  console.log(`mcp recall calls, ${windowLabel}: ${report.mcp_calls}; recorded without a session: ${report.no_session}`);
  console.log(`  minted in exactly one transcript: ${report.minted_in_one_rollout} (${report.sessions} sessions)`
    + ` — Codex rollouts: ${report.minted_in_one_codex_rollout} (${report.codex_sessions} sessions),`
    + ` Antigravity transcripts: ${report.minted_in_one_antigravity_transcript} (${report.antigravity_sessions} sessions), Cursor/Grok stores: ${cursorOne.length} (${report.cursor_sessions} sessions)`);
  console.log(`  minted in none: ${report.minted_in_none}    minted in several: ${report.minted_in_several}`);
  console.log(`transcripts scanned: ${report.rollouts.scanned} Codex rollouts (${report.rollouts.compressed} compressed, ${report.rollouts.unreadable} unreadable)`
    + ` + ${report.antigravity_transcripts.scanned} Antigravity transcripts (${report.antigravity_transcripts.unreadable} unreadable) + ${report.cursor_stores.scanned} Cursor/Grok stores (${report.cursor_stores.unreadable} unreadable)`);
  console.log(`marks on those calls: ${report.marks.stray_before} stray as recorded, ${report.marks.stray_after} stray with transcripts;`
    + ` ${report.marks.results_marked_used_per_transcript} results marked used and ${report.marks.results_fetched_per_transcript} fetched per transcript`);
  for (const call of report.session_calls || []) {
    console.log(`  ${call.call_id}  ${call.at}  [${call.derivation}]  served ${call.served} · used ${call.derived_used} · fetched ${call.derived_fetched} · stray ${call.stray_marks}  ${JSON.stringify(call.query)}`);
  }
  if (session && !report.session_calls.length) console.log(`  no call minted in session ${session}`);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  // Falls off the end instead of calling process.exit, so a piped reader gets every byte.
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
