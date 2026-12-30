#!/usr/bin/env node
/**
 * cartographer-mcp.js — Session Cartographer recall as typed MCP tools, over stdio.
 *
 * Why this exists. Measured 2026-10-15 over 30 days: 21% of Claude sessions
 * recalled at all, nearly all on turn one, and 1 of 59 Codex sessions that saw
 * the startup nudge ever did. Recall had become fast (Turbo p90 377 ms), so the
 * bottleneck was reaching it: an agent had to choose to load a skill, resolve
 * the plugin root, and assemble a command line whose argument order it often got
 * wrong. A typed tool sits in the tool list of every MCP client — Claude Code,
 * Codex, Hermes, the desktop app — with a description that says when to call it.
 *
 * What this deliberately is not:
 *
 * - **A second search telemetry writer.** recall, get, mark_used, thread and orient
 *   shell out to scripts/cartographer-search.sh, which stays the single writer
 *   of served, search-call and access rows and selects Turbo itself. Calling
 *   Turbo's HTTP API from here would have been faster to write and would have
 *   bypassed delta serving, the served log and the access ledger at once.
 *   Codex invocation receipts are separate from these logs. facts and standup
 *   call their own read-only CLIs, which write nothing.
 *
 * - **A source of session identity.** Each child receives only the identity
 *   supplied by the host for this call, handshake or server environment.
 *   A session id is never a tool argument: a model that
 *   could name the session would be able to attribute its marks to any session
 *   it had seen an id for. Measured 2026-10-15 on this machine, Claude Code
 *   gives every stdio MCP child CLAUDE_CODE_SESSION_ID (the id it was spawned
 *   with); Codex 0.160 gives an MCP child nine variables and no session; Hermes
 *   gives eight. Under the last two every row says attribution_status
 *   "no_session" and a mark carries no call_id. That is the honest answer, and
 *   docs/MCP.md records it as a known limitation.
 *
 * - **A dependency.** The protocol surface used here is initialize, ping,
 *   tools/list, tools/call and cancellation: newline-delimited JSON-RPC that
 *   fits in a few hundred lines, in keeping with the repo's zero-dependency
 *   runtime (bm25-search.awk is the exemplar). The plugin ships no node_modules.
 *
 * - **A source of structuredContent.** Every tool answers with compact text
 *   only: one line per hit, call_id always present. Measured 2026-10-16, Claude
 *   Code 2.1.277 and Codex 0.160 hand the model JSON.stringify(structuredContent)
 *   whenever it is present and drop the text, and Hermes 0.21 hands it both.
 *   A recall that also carried structuredContent cost Claude Code ~1,600
 *   tokens at 3 hits and ~4,700 at 10, unclipped summaries and all; as text it
 *   costs ~590 and ~1,650. No client reads the JSON programmatically, so the
 *   text is the whole answer (docs/MCP.md, "What each client shows the model").
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { isResolved } from './sentinels.js';
import { renderText as renderFactsText } from './facts-render.js';
import {
  sendNote, checkNoteText, pickRecipient, senderFromEnv, sentReport, topProject,
  TARGET_PATTERN, PROVIDER_BY_SOURCE, safeSessionId,
} from './mailbox.js';
import { renderExpandedRecall, EXPANDED_MAX_HITS } from './recall-presentation.js';
import { planItemRead, planItemReadLine } from './plan-item-read.js';
import { beginInvocation, finishInvocation } from './mcp-invocation.js';
import { createExplorer, checkTarget, SESSION_ID } from './explorer-links.js';
import {
  PANEL_DATA_KEY, PANEL_MIME, PANEL_URI, panelHtml, pickPlan, planSnapshot, portfolioSnapshot, renderText,
} from './backlog-snapshot.js';

// Resolve physically, as cartographer-search.sh does: a skills symlink into the
// checkout makes a lexical `..` point somewhere else than the kernel's.
const SCRIPT_DIR = path.dirname(fs.realpathSync(fileURLToPath(import.meta.url)));
const ROOT = path.dirname(SCRIPT_DIR);
const SEARCH = path.join(SCRIPT_DIR, 'cartographer-search.sh');
const FACTS = path.join(SCRIPT_DIR, 'cartographer-facts.js');
const STANDUP = path.join(SCRIPT_DIR, 'cartographer-standup.js');
const TURBO_CONTROL = path.join(SCRIPT_DIR, 'cartographer-turbo.js');
const GRAPH = path.join(SCRIPT_DIR, 'cooccurrence-graph.js');
const REGISTRY = path.join(SCRIPT_DIR, 'project-registry.sh');

const SERVER_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

// Newest first. A client asking for one of these gets it back; anything else
// gets the newest, which the client may accept or refuse (spec: lifecycle).
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

// Telemetry purpose for every call this server makes. One value for all of
// them is load-bearing, not tidy: --touch and --get join a mark to its serve
// on (session, purpose, call_id), so an orient served under "focus" could never
// be marked used from here. Calls from this server are told apart from skill
// calls by purpose alone.
const PURPOSE = 'mcp';

// Same order and same sentinel rule as cartographer-search.sh. Read here only
// to report attribution back to the caller; the script resolves it for itself.
const SESSION_CHAIN = [
  'CARTOGRAPHER_SESSION_ID',
  'CLAUDE_SESSION_ID',
  'CLAUDE_CODE_SESSION_ID',
  'CODEX_SESSION_ID',
  'ANTIGRAVITY_CONVERSATION_ID',
];

// Mirrors VALID_INTENTS in cartographer-search.sh / classify-prompt-intent.js.
const INTENTS = [
  'feature-design', 'implementation', 'bug-fixes', 'git-commands', 'deploy-release', 'run-build-app',
  'code-review-qa', 'planning-strategy', 'research', 'documentation', 'testing-verification',
  'refactor-cleanup', 'content-creation', 'data-analysis', 'feedback-context', 'plan-approvals', 'other',
];

const SEARCH_TIMEOUT_MS = 120_000;
const QUICK_TIMEOUT_MS = 30_000;
const EXIT_DRAIN_MS = 500;
const OUTPUT_CAP_BYTES = 8 * 1024 * 1024;
const SUMMARY_CLIP = 180;

const devDir = () => process.env.CARTOGRAPHER_DEV_DIR || path.join(os.homedir(), 'Documents', 'dev');

let handshake = {};
const explorer = createExplorer({ devDir: devDir() });
// Each tools/call can outlive other calls or a new initialize on this stream.
// Keep the same host identity for all its children and its post-await output.
const requestContext = new AsyncLocalStorage();
let callSeq = 0;

// ─── Small utilities ───

class ToolInputError extends Error {}

function flatten(value) {
  return String(value ?? '').replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim();
}

function clip(value, max) {
  const text = flatten(value);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Mirrors the CLI's own `call-<UTC stamp>-<pid>` shape, unique per server call. */
function mintCallId() {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
  callSeq += 1;
  return `call-${stamp}-mcp${process.pid}-${callSeq}`;
}

function sessionAttribution(env = process.env) {
  for (const name of SESSION_CHAIN) {
    if (isResolved(env[name])) return { attribution_status: 'session', session_source: name };
  }
  return { attribution_status: 'no_session', session_source: '' };
}

// A client name identifies a provider, never a particular conversation.
function providerFromClient(name) {
  const value = String(name || '').toLowerCase();
  if (value.includes('claude')) return 'claude';
  if (value.includes('codex')) return 'codex';
  if (value.includes('hermes')) return 'hermes';
  if (value.includes('antigravity') || value === 'agy' || value.startsWith('agy-') || value.startsWith('agy ')) return 'antigravity';
  if (value.includes('cursor') || value.includes('grok')) return 'cursor';
  return '';
}

// Compatibility fields on the host envelope only. No recursive search:
// nested arguments, request IDs, progress tokens and unrelated thread IDs
// are not addresses. A supported spelling does not imply a client sends it.
const SESSION_FIELDS = ['session_id', 'sessionId', 'conversation_id', 'conversationId'];
const CODEX_THREAD_FIELDS = ['thread_id', 'threadId', 'openai/threadId', 'openai/thread_id',
  'codex/threadId', 'codex/thread_id', 'codexThreadId', 'codex_thread_id'];

function hostSession(params, provider) {
  const fields = provider === 'codex' ? [...SESSION_FIELDS, ...CODEX_THREAD_FIELDS] : SESSION_FIELDS;
  const ids = new Set();
  let supplied = false;
  for (const envelope of [params, params?._meta]) {
    if (!envelope || typeof envelope !== 'object') continue;
    for (const field of fields) {
      if (!Object.hasOwn(envelope, field)) continue;
      supplied = true;
      const value = envelope[field];
      if (!isResolved(value)) continue;
      const id = typeof value === 'string' && safeSessionId(value);
      if (!id) return '';
      ids.add(id);
    }
  }
  // undefined permits fallback. An explicit unresolved or conflicting host
  // identity must never silently borrow a handshake or parent identity.
  if (!supplied) return undefined;
  return ids.size === 1 ? [...ids][0] : '';
}

function contextForCall(params) {
  const env = { ...process.env, CARTOGRAPHER_PURPOSE: PURPOSE };
  const { provider, session } = handshake;
  const requestSession = hostSession(params, provider);
  const hostId = requestSession ?? session;
  // Shell-only IDs can outlive the invoking thread in a shared MCP server.
  // In particular mailbox.js must see the same identity as search/standup.
  delete env.CURSOR_CONVERSATION_ID;
  delete env.CODEX_THREAD_ID;
  if (provider) {
    if (isResolved(env.CARTOGRAPHER_PROVIDER) && env.CARTOGRAPHER_PROVIDER !== provider) delete env.CARTOGRAPHER_SESSION_ID;
    env.CARTOGRAPHER_PROVIDER = provider;
    for (const [key, owner] of Object.entries(PROVIDER_BY_SOURCE)) {
      if (owner !== provider) delete env[key];
    }
  }
  if (hostId !== undefined) {
    for (const key of SESSION_CHAIN) delete env[key];
    if (hostId) env.CARTOGRAPHER_SESSION_ID = hostId;
  }
  const invocation = beginInvocation(provider, params, hostId, requestSession === undefined ? 'initialize' : 'request');
  return { env, invocation };
}

function childEnv() {
  // Callers add their own per-child settings, e.g. recall presentation.
  return { ...(requestContext.getStore()?.env || process.env), CARTOGRAPHER_PURPOSE: PURPOSE };
}

/**
 * On Windows, `bash` on PATH is often missing, a .cmd shim spawn cannot run,
 * or WSL's, so find Git's bash.exe the way the hook launcher does
 * (CARTOGRAPHER_BASH overrides). The launcher is in ../hooks in the plugin and
 * under plugins/ from the repo's mirror, as cartographer-search.sh finds
 * log-knowledge-gap.sh. A miss throws, and run() reports it.
 */
function resolveCommand(command, platform = process.platform) {
  if (command !== 'bash' || platform !== 'win32') return command;
  const launcher = [path.join(ROOT, 'hooks', 'run-hook.cjs'),
    path.join(ROOT, 'plugins', 'session-cartographer', 'hooks', 'run-hook.cjs')].find((file) => fs.existsSync(file));
  if (!launcher) throw new Error('hooks/run-hook.cjs not found, so Bash cannot be located');
  return createRequire(import.meta.url)(launcher).resolveBash(platform);
}

/**
 * Run a child to completion. Detached into its own process group so a
 * cancellation or timeout can stop the awk/grep workers the search script
 * spawns, not just the bash parent. Not on Windows, where detaching gives the
 * child a console of its own, as in the hook launcher.
 */
function safeSpawnCwd() {
  // If a plugin directory is replaced in-place while this server stays running,
  // process.cwd() points at an unlinked inode and child tools like ripgrep fail
  // with os error 2. Re-resolve ROOT by path (or fall back to homedir) on spawn.
  for (const candidate of [ROOT, os.homedir()]) {
    try {
      if (candidate && fs.existsSync(candidate)) return candidate;
    } catch {}
  }
  return undefined;
}

function run(command, args, { timeoutMs = SEARCH_TIMEOUT_MS, signal, env = childEnv() } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(resolveCommand(command), args, {
        cwd: safeSpawnCwd(),
        env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true,
      });
    } catch (error) {
      resolve({ code: 127, stdout: '', stderr: error.message, timedOut: false, cancelled: false });
      return;
    }
    const out = [];
    const err = [];
    let outBytes = 0;
    let errBytes = 0;
    let timedOut = false;
    let cancelled = false;
    const killGroup = () => {
      try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch {} }
    };
    const timer = setTimeout(() => { timedOut = true; killGroup(); }, timeoutMs);
    const onAbort = () => { cancelled = true; killGroup(); };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stdout.on('data', (chunk) => {
      if (outBytes < OUTPUT_CAP_BYTES) out.push(chunk);
      outBytes += chunk.length;
    });
    child.stderr.on('data', (chunk) => {
      if (errBytes < OUTPUT_CAP_BYTES) err.push(chunk);
      errBytes += chunk.length;
    });
    child.on('error', (error) => err.push(Buffer.from(`${error.message}\n`)));
    // On Windows a daemon the child starts (Turbo, on the first recall after a
    // boot) inherits its pipes and holds them open, so 'close' would never
    // come. Once the child has exited, give its output a moment, then stop reading.
    let drain;
    child.on('exit', () => {
      drain = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, EXIT_DRAIN_MS);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      clearTimeout(drain);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        timedOut,
        cancelled,
      });
    });
  });
}

function stderrLines(stderr, max = 8) {
  return String(stderr || '').split('\n').map((line) => line.trim()).filter(Boolean).slice(0, max);
}

function failure(label, result) {
  if (result.timedOut) return `${label} timed out and was stopped.`;
  if (result.cancelled) return `${label} was cancelled.`;
  const detail = stderrLines(result.stderr, 6).join(' | ') || `exit ${result.code}`;
  return `${label} failed: ${detail}`;
}

/** Last row in a JSONL file that satisfies `match`, reading only its tail. */
function tailRows(file, match, { bytes = 512 * 1024 } = {}) {
  if (!file || file === '/dev/null') return [];
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, bytes);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    const rows = [];
    for (const line of buffer.toString('utf8').split('\n')) {
      if (!line.startsWith('{')) continue;
      try {
        const row = JSON.parse(line);
        if (match(row)) rows.push(row);
      } catch {}
    }
    return rows;
  } catch {
    return [];
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

// `||`, not `??`: the CLI reads these with ${VAR:-default}, so empty means default.
const searchCallLog = () => process.env.CARTOGRAPHER_SEARCH_CALL_LOG || path.join(devDir(), '.carto', 'search-calls.jsonl');
const accessLedger = () => process.env.CARTOGRAPHER_ACCESS_LEDGER || path.join(devDir(), 'access-ledger.jsonl');

// ─── Argument validation ───
// Input errors come back as isError results, not protocol errors, so the model
// sees what was wrong and can correct the call.

function readString(args, key, { required = false, max = 500, pattern, hint, allowDash = false } = {}) {
  const raw = args?.[key];
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
    if (required) throw new ToolInputError(`${key} is required${hint ? ` (${hint})` : ''}.`);
    return '';
  }
  if (typeof raw !== 'string') throw new ToolInputError(`${key} must be a string.`);
  const value = raw.trim();
  if (value.length > max) throw new ToolInputError(`${key} is longer than ${max} characters.`);
  if (/[\u0000-\u001f]/.test(value)) throw new ToolInputError(`${key} must be a single line.`);
  // The shell CLIs read a leading dash as a flag.
  if (!allowDash && value.startsWith('-')) throw new ToolInputError(`${key} must not start with "-".`);
  if (pattern && !pattern.test(value)) throw new ToolInputError(`${key} ${hint || 'is malformed'}: ${value}`);
  return value;
}

function readInt(args, key, { min, max, fallback }) {
  const raw = args?.[key];
  if (raw === undefined || raw === null || raw === '') return fallback;
  const value = typeof raw === 'string' ? Number(raw) : raw;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ToolInputError(`${key} must be an integer from ${min} to ${max}.`);
  }
  return value;
}

function readBool(args, key) {
  const raw = args?.[key];
  if (raw === undefined || raw === null) return false;
  if (typeof raw === 'boolean') return raw;
  if (raw === 'true' || raw === 'false') return raw === 'true';
  throw new ToolInputError(`${key} must be true or false.`);
}

// Same character class the CLI enforces for --get/--touch ids.
const EVENT_ID = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,199}$/;
// Same class the CLI enforces for --call-id.
const CALL_ID = /^[A-Za-z0-9_.:][A-Za-z0-9_.:-]{0,159}$/;

function readIds(args, key, { max = 25 } = {}) {
  let raw = args?.[key];
  // Accept "a,b" as well as ["a","b"]: models pass both, and refusing the
  // string form costs a round trip for no safety benefit.
  if (typeof raw === 'string') raw = raw.split(',');
  if (!Array.isArray(raw)) throw new ToolInputError(`${key} must be an array of event_id strings.`);
  const ids = [];
  for (const item of raw) {
    const id = String(item ?? '').trim();
    if (!id) continue;
    if (!EVENT_ID.test(id)) throw new ToolInputError(`${key} contains a malformed event_id: ${id}`);
    if (!ids.includes(id)) ids.push(id);
  }
  if (ids.length === 0) throw new ToolInputError(`${key} must name at least one event_id.`);
  if (ids.length > max) throw new ToolInputError(`${key} accepts at most ${max} ids per call.`);
  return ids;
}

function readCallId(args, { required }) {
  const callId = readString(args, 'call_id', {
    required,
    max: 160,
    pattern: CALL_ID,
    hint: 'the call_id printed by the recall or orient call that served these ids',
  });
  // The CLI accepts arbitrary labels. Retain only Cartographer-shaped IDs.
  const invocation = requestContext.getStore()?.invocation;
  if (invocation && /^call-\d{8}T\d{6}-(?:mcp\d+-)?\d+$/.test(callId)) invocation.requested_call_id = callId;
  return callId;
}

// ─── Search output parsing ───

function parseExtras(extras) {
  const out = {};
  for (const pair of String(extras || '').split('|')) {
    const colon = pair.indexOf(':');
    if (colon <= 0) continue;
    out[pair.slice(0, colon)] = pair.slice(colon + 1);
  }
  return out;
}

/**
 * The agent behind a hit. Turbo rows carry it; portable keyword rows do not,
 * but their transcript path names its store, which is a fact rather than a
 * guess. Anything else stays empty and prints as "?".
 */
function providerOf(extras) {
  if (isResolved(extras.provider)) return String(extras.provider).toLowerCase();
  const transcript = extras.transcript || '';
  if (/\/\.codex\//.test(transcript)) return 'codex';
  if (/\/\.claude\//.test(transcript)) return 'claude';
  if (/\/\.hermes\//.test(transcript)) return 'hermes';
  return '';
}

function normalizeHit(row) {
  const extras = parseExtras(row.extras);
  return {
    rank: Number(row.rank) || 0,
    event_id: row.event_id,
    timestamp: row.timestamp || '',
    project: row.project || '',
    provider: providerOf(extras),
    event_type: row.event_type || '',
    source: row.source || '',
    summary: flatten(row.summary),
    transcript_path: extras.transcript || null,
    deeplink: extras.deeplink || null,
  };
}

function parseJsonl(stdout) {
  const rows = [];
  const notes = [];
  for (const line of String(stdout || '').split('\n')) {
    const text = line.trim();
    if (!text) continue;
    if (text.startsWith('{')) {
      try {
        rows.push(JSON.parse(text));
        continue;
      } catch {}
    }
    notes.push(text);
  }
  return { rows, notes };
}

/**
 * Which ladders contributed. A missing ladder is how every real recall defect in
 * this codebase presented (docs/TESTING.md), so the mix is shown, not the count.
 */
function sourceMix(hits) {
  const mix = { keyword: 0, semantic: 0, both: 0 };
  for (const hit of hits) {
    const semantic = /semantic/.test(hit.source);
    const keyword = hit.source.split('+').some((part) => part && part !== 'semantic');
    if (semantic && keyword) mix.both += 1;
    else if (semantic) mix.semantic += 1;
    else mix.keyword += 1;
  }
  return mix;
}

// Ids whose record is a slice of a transcript: a conversation turn
// (turn-<sid>-<idx>), which `get` fetches from the semantic index, or a line
// from a transcript grep (transcript-…), which it cannot fetch at all.
const TRANSCRIPT_SLICE = /^(turn|transcript)-/;

/**
 * One hit as the model sees it, plus its transcript path when the hit is a
 * slice of a transcript. The context around a turn is in that transcript, and
 * the path is the way in when the semantic index cannot answer `get`; the text
 * is all any client shows the model, so it goes here. A path costs ~60 tokens,
 * so event-log hits leave theirs to `get`.
 */
function hitLines(hit) {
  const date = (hit.timestamp || '?').slice(0, 10);
  const type = hit.event_type ? `${hit.event_type} · ` : '';
  const lines = [`${String(hit.rank).padStart(2)}. ${date} · ${hit.project || '-'} · ${hit.provider || '?'} · ${type}`
    + `${clip(hit.summary, SUMMARY_CLIP)} · ${hit.event_id}`];
  // A plan item is read through roadmaip, never by opening its plan file.
  const planRead = planItemRead(hit);
  if (planRead) {
    lines.push(`    ${planItemReadLine(planRead)}`);
    return lines;
  }
  if (hit.deeplink && hit.deeplink.startsWith('file://')) lines.push(`    locale: ${hit.deeplink}`);
  if (TRANSCRIPT_SLICE.test(hit.event_id) && hit.transcript_path) lines.push(`    transcript: ${hit.transcript_path}`);
  return lines;
}

/**
 * Run one standard search through the CLI and read back what it served. The
 * call row is read, never written: the script already wrote it.
 */
async function servedSearch({ query, project, since, before, limit, intent, includeSeen, signal, detail }) {
  const callId = mintCallId();
  const invocation = requestContext.getStore()?.invocation;
  if (invocation) invocation.call_id = callId;
  const args = [SEARCH, query, '--format', 'jsonl', '--limit', String(limit), '--call-id', callId];
  if (project) args.push('--project', project);
  if (since) args.push('--since', since);
  if (before) args.push('--before', before);
  if (intent) args.push('--intent', intent);
  if (includeSeen) args.push('--all');
  const env = childEnv();
  // The existing CLI telemetry writer records the experimental cohort. An
  // expanded display must not manufacture result_fetched/result_used rows.
  if (detail) env.CARTOGRAPHER_RECALL_PRESENTATION = `${detail}-v1`;
  else delete env.CARTOGRAPHER_RECALL_PRESENTATION;
  const result = await run('bash', args, { signal, env });
  const { rows, notes } = parseJsonl(result.stdout);
  const hits = rows.filter((row) => row && row.event_id).map(normalizeHit);
  const call = tailRows(searchCallLog(), (row) => row.call_id === callId).pop() || null;
  // Turbo rows carry the semantic leg's status; portable rows do not.
  const semanticStatus = rows.find((row) => row?.semantic_status)?.semantic_status || null;
  return { callId, result, hits, notes, call, semanticStatus };
}

/**
 * Backend, latency and semantic status, from the search-call row the CLI wrote.
 * Without that row (an unwritable log, as under Codex's sandbox) the semantic
 * status still comes from Turbo's rows: a missing ladder is the signal worth
 * keeping (docs/TESTING.md).
 */
function backendLine(call, semanticStatus) {
  if (!call) return semanticStatus ? `semantic ${semanticStatus}` : '';
  const backend = call.selected_backend === 'explorer' ? 'turbo' : (call.selected_backend || 'cli');
  const parts = [`${backend} ${Number(call.elapsed_ms ?? 0)} ms`];
  if (call.semantic_status && call.semantic_status !== 'unknown') parts.push(`semantic ${call.semantic_status}`);
  if (call.fallback_reason) parts.push(`fallback: ${call.fallback_reason}`);
  return parts.join(' · ');
}

// ─── Tools ───

async function toolRecall(args, { signal }) {
  const query = readString(args, 'query', { required: true, max: 500, hint: 'the words the original work would have used' });
  const project = readString(args, 'project', { max: 200 });
  const since = readString(args, 'since', { max: 64 });
  const before = readString(args, 'before', { max: 64 });
  const limit = readInt(args, 'limit', { min: 1, max: 50, fallback: 10 });
  const intent = readString(args, 'intent', { max: 40 });
  if (intent && !INTENTS.includes(intent)) {
    throw new ToolInputError(`intent must be one of: ${INTENTS.join(', ')}.`);
  }
  const includeSeen = readBool(args, 'include_seen');
  const detail = readString(args, 'detail', { max: 16 }) || process.env.CARTOGRAPHER_MCP_RECALL_DETAIL || 'compact';
  if (!['compact', 'expanded'].includes(detail)) throw new ToolInputError('detail must be compact or expanded.');
  if (detail === 'expanded' && limit > EXPANDED_MAX_HITS) {
    throw new ToolInputError('expanded recall accepts limit 1–10 to preserve every served id within its response budget.');
  }

  const [search, explorerUp] = await Promise.all([
    servedSearch({ query, project, since, before, limit, intent, includeSeen, signal, detail }), explorer.isUp()]);
  if (search.result.code !== 0) return errorResult(failure('recall', search.result));

  const { callId, hits, call, semanticStatus } = search;
  const filters = [project && `project ${project}`, since && `since ${since}`, before && `before ${before}`,
    intent && `intent ${intent}`].filter(Boolean).join(' · ');
  const backend = backendLine(call, semanticStatus);
  const lines = [];
  lines.push(`recall "${clip(query, 120)}" — ${hits.length} result${hits.length === 1 ? '' : 's'} · call_id ${callId}`
    + `${filters ? ` · ${filters}` : ''}${backend ? ` · ${backend}` : ''}`);
  if (hits.length) {
    const mix = sourceMix(hits);
    lines.push(`sources: keyword ${mix.keyword} · semantic ${mix.semantic} · both ${mix.both}`);
    if (detail === 'expanded') {
      // The expanded reply has a hard character cap; the link rides on the
      // header line so the renderer counts it.
      const header = explorerUp ? `${lines[0]}\n${recalledLine(callId)}` : lines[0];
      return okResult(renderExpandedRecall({ header, sourceLine: lines[1], hits, query, callId, notes: search.notes }));
    }
    for (const hit of hits) lines.push(...hitLines(hit));
    lines.push('');
    if (explorerUp) lines.push(recalledLine(callId));
    lines.push(`Summaries are truncated. Next: get(event_ids, call_id="${callId}") for full records and transcript paths;`
      + ` mark_used(event_ids, call_id="${callId}") for the hits that informed your answer.`
      + (hits.some((hit) => TRANSCRIPT_SLICE.test(hit.event_id))
        ? ' turn-… hits are conversation turns: get returns the whole turn, and the transcript under it holds what came around it.'
        : ''));
  } else {
    lines.push('No results. Try the words the original work would have used (file, component, error text), drop'
      + ' project/since, or widen the window.'
      + (sessionAttribution(childEnv()).attribution_status === 'session' && !includeSeen
        ? ' Hits already shown earlier in this session are hidden; include_seen=true re-shows them.'
        : ''));
  }
  for (const note of search.notes) lines.push(`(${note.replace(/^\(|\)$/g, '')})`);
  return okResult(lines.join('\n'));
}

/** Split `--get` output into records and misses. Its blocks are "=== id ===" then JSON. */
function parseGetOutput(stdout) {
  const records = [];
  const missing = [];
  const parts = String(stdout || '').split(/^=== (.+?) ===$/m);
  for (let i = 1; i < parts.length; i += 2) {
    const id = parts[i].trim();
    const body = (parts[i + 1] || '').replace(/\n?\(\d+ fetched, \d+ missing\)\s*$/, '').trim();
    if (!body || body.startsWith('(no event')) {
      missing.push(id);
      continue;
    }
    try {
      records.push(JSON.parse(body));
    } catch {
      // jq absent: the CLI prints the raw line, which is still one JSON object.
      const line = body.split('\n').find((l) => l.trim().startsWith('{'));
      try {
        records.push(JSON.parse(line));
      } catch {
        missing.push(id);
      }
    }
  }
  return { records, missing };
}

/**
 * One fetched record as `get` shows it: id and agent, then the way into its
 * context (a plan item's roadmaip read, or a transcript path), then the record.
 */
function recordLines(record) {
  const lines = [];
  const provider = isResolved(record.provider) ? record.provider : providerOf({ transcript: record.transcript_path });
  lines.push('');
  // Time, project and type are in the record below; the agent is named here
  // because older rows carry no provider field and only the path tells.
  lines.push(`${record.event_id} · ${provider || '?'}`);
  const shown = { ...record };
  // A plan item's transcript_path is the plan file (1 MB+). Offer the
  // bounded roadmaip read instead, and keep the file paths out of the record.
  const planRead = planItemRead(record);
  if (planRead) {
    lines.push(`  ${planItemReadLine(planRead)}`);
    delete shown.transcript_path;
    delete shown.transcript_path_resolved;
    delete shown.transcript_path_status;
    delete shown.deeplink;
    delete shown.roadmap_locale;
    lines.push(`  record: ${JSON.stringify(shown)}`);
    return lines;
  }
  const fileLocale = record.roadmap_locale?.deeplink
    || (typeof record.deeplink === 'string' && record.deeplink.startsWith('file://') ? record.deeplink : null);
  if (fileLocale) {
    lines.push(`  locale: ${fileLocale}`);
  }
  if (record.transcript_path_resolved || record.transcript_path) {
    const locator = record.transcript_path_resolved || record.transcript_path;
    const source = /^(antigravity|cursor)-sqlite:[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/.exec(locator);
    if (source && record.transcript_path_status !== 'missing') {
      lines.push('  transcript: ' + locator + ' (SQLite history, open with node scripts/' + source[1] + '-source.js --show ' + locator + (source[1] === 'antigravity' ? ' --json' : '') + ')');
    } else if (record.transcript_path_status === 'compressed') {
      // Codex compressed the rollout; the Read tool would return zstd bytes.
      lines.push(`  transcript: ${record.transcript_path_resolved} (zstd-compressed; read it with \`zstd -dc <path>\`, not as text)`);
    } else if (record.transcript_path_resolved) {
      lines.push(`  transcript: ${record.transcript_path_resolved} (archived; read this path, not the recorded one)`);
    } else {
      // Without jq the CLI returns the original log row with no status.
      const missing = record.transcript_path_status === 'missing'
        || (!record.transcript_path_status && path.isAbsolute(locator) && !fs.existsSync(locator));
      lines.push(`  transcript: ${record.transcript_path}${missing ? ' (MISSING on disk)' : ''}`);
    }
    // The line above says which path to read and whether it exists; printing
    // the recorded path again inside the record costs ~60 tokens and offers
    // the stale one of the two.
    delete shown.transcript_path;
    delete shown.transcript_path_resolved;
    delete shown.transcript_path_status;
  }
  lines.push(`  record: ${JSON.stringify(shown)}`);
  return lines;
}

/**
 * Where a person can see what recall found: the ranked results, each linked to
 * the session it came from. Worded as an instruction because the agent, not
 * the person, reads this text.
 */
function recalledLine(callId) {
  return `look: ${explorer.url('recall', { call: callId })} — if you rely on these results, give the user this link.`;
}

// The two types research-log.jsonl records: a web search and a page read.
const WEB_EVENTS = new Set(['search', 'fetch']);

/** One record's page: its session's web research for a search or page read, else its session. */
function recordLink(record) {
  if (planItemRead(record)) return '';
  const session = [record.session_id, record.session].find(isResolved);
  if (!session || !SESSION_ID.test(session)) return '';
  if (WEB_EVENTS.has(record.type)) return explorer.url('web', { session });
  return explorer.url(/^turn-/.test(record.event_id) ? 'conversation' : 'session', { session });
}

async function toolGet(args, { signal }) {
  const ids = readIds(args, 'event_ids');
  const callId = readCallId(args, { required: false });
  const cli = [SEARCH, '_', '--get', ids.join(',')];
  if (callId) cli.push('--call-id', callId);
  const [result, explorerUp] = await Promise.all([
    run('bash', cli, { signal, timeoutMs: QUICK_TIMEOUT_MS }), explorer.isUp()]);
  // Exit 1 means nothing was found, which is an answer, not a failure.
  if (result.code !== 0 && result.code !== 1) return errorResult(failure('get', result));
  if (result.code === 1 && !/=== /.test(result.stdout)) return errorResult(failure('get', result));
  const { records, missing } = parseGetOutput(result.stdout);

  const lines = [`get — ${records.length} fetched, ${missing.length} missing${callId ? ` · call_id ${callId}` : ''}`];
  for (const record of records) {
    const [blank, head, ...rest] = recordLines(record);
    const look = explorerUp && recordLink(record);
    lines.push(blank, head, ...(look ? [`  look: ${look}`] : []), ...rest);
  }
  if (missing.length) {
    lines.push('');
    lines.push(`missing: ${missing.join(', ')} — aged out, never existed, or a transcript turn (turn-…) that lives only`
      + ' in the semantic index; for a turn, read the transcript path recall returned with it. Do not answer around the gap.');
  }
  if (!callId) lines.push('(no call_id given: this fetch is recorded without attributing it to a recall)');
  return okResult(lines.join('\n'));
}

const ATTRIBUTION_MEANING = {
  explicit: 'attributed to the call',
  no_session: 'recorded without a call_id: this server received no session id. A unique native tool result can still establish the session in Recall.',
  invalid_call: 'not attributed: that call_id did not serve this event in this session',
  prior_access: 'attributed through an earlier access',
  unique_serve: 'attributed to the only call that served it',
  ambiguous_prior_access: 'not attributed: several earlier calls are candidates',
  ambiguous_serve: 'not attributed: several calls served it',
  no_compatible_serve: 'not attributed: no call in this session served it',
};

async function toolMarkUsed(args, { signal }) {
  const ids = readIds(args, 'event_ids');
  const callId = readCallId(args, { required: true });
  const startedIso = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString().replace('.000Z', 'Z');
  const result = await run('bash', [SEARCH, '_', '--touch', ids.join(','), '--call-id', callId],
    { signal, timeoutMs: QUICK_TIMEOUT_MS });
  if (result.code !== 0) return errorResult(failure('mark_used', result));

  // Read back what the script recorded rather than restating what was asked.
  const written = tailRows(accessLedger(), (row) => row.source === 'result_used'
    && row.requested_call_id === callId && ids.includes(row.event_id)
    && String(row.timestamp || '') >= startedIso);
  const byId = new Map();
  for (const row of written) byId.set(row.event_id, row);
  const marks = ids.map((id) => {
    const row = byId.get(id);
    return {
      event_id: id,
      recorded: Boolean(row),
      call_id: row?.call_id ?? null,
      attribution_status: row?.attribution_status ?? null,
    };
  });
  const recorded = marks.filter((m) => m.recorded).length;
  const lines = [`mark_used — ${recorded} of ${ids.length} recorded · call_id ${callId} · purpose ${PURPOSE}`];
  for (const mark of marks) {
    const status = mark.attribution_status;
    lines.push(`  ${mark.event_id}  ${mark.recorded ? `${status}: ${ATTRIBUTION_MEANING[status] || status}` : 'not found in the ledger'}`);
  }
  return okResult(lines.join('\n'));
}

/** Parse the `--thread` timeline: "★ [ts] [type] id", a summary line, then project/parent lines. */
function parseThread(stdout) {
  const events = [];
  let current = null;
  let detailLine = 0;
  for (const line of String(stdout || '').split('\n')) {
    const head = line.match(/^(★| ) \[(.*?)\] \[(.*?)\] (\S+)\s*$/);
    if (head) {
      current = { anchor: head[1] === '★', timestamp: head[2], type: head[3], event_id: head[4],
        summary: '', project: '', parent_event_id: '' };
      events.push(current);
      detailLine = 0;
      continue;
    }
    if (!current || !line.startsWith('    ')) continue;
    detailLine += 1;
    // The first indented line is always the summary, whatever it says.
    if (detailLine === 1) {
      current.summary = line.trim();
      continue;
    }
    const detail = line.match(/^ {4}(project|parent): (.*)$/);
    if (detail?.[1] === 'project') current.project = detail[2];
    else if (detail?.[1] === 'parent') current.parent_event_id = detail[2];
  }
  return events;
}

async function toolThread(args, { signal }) {
  const eventId = readString(args, 'event_id', { required: true, max: 200, pattern: EVENT_ID, hint: 'is not an event_id' });
  // One awk pass over the whole changelog: ~11 s on 109 MB, so the long budget.
  const result = await run('bash', [SEARCH, '_', '--thread', eventId], { signal });
  const events = parseThread(result.stdout);
  if (result.code !== 0 && events.length === 0) {
    if (/no event with id/.test(result.stdout)) {
      return okResult(`thread — no changelog event ${eventId}. Threads cover changelog events (commits, edits,`
        + ' commands, research), not transcript turns or milestones.');
    }
    return errorResult(failure('thread', result));
  }
  const lines = [`thread ${eventId} — ${events.length} event${events.length === 1 ? '' : 's'}, oldest first, ★ = anchor`];
  for (const event of events) {
    lines.push(`${event.anchor ? '★' : ' '} ${(event.timestamp || '?').slice(0, 19)} · ${event.project || '-'} · `
      + `${event.type || '-'} · ${clip(event.summary, SUMMARY_CLIP)} · ${event.event_id}`);
  }
  return okResult(lines.join('\n'));
}

import { collectProjectFoundation } from './project-foundation.js';

/** One graph lens. Its "(no …)" answers mean "nothing to show", not an error. */
async function graphLens(flag, project, signal) {
  const result = await run('node', [GRAPH, flag, project], { signal, timeoutMs: QUICK_TIMEOUT_MS });
  const text = result.stdout.trim();
  if (result.code !== 0 || !text || /^\(no /m.test(text)) return [];
  return text.split('\n').map((line) => line.replace(/\s+$/, '')).filter(Boolean).slice(0, 12);
}

async function toolOrient(args, { signal }) {
  const project = readString(args, 'project', { required: true, max: 200, hint: 'a project or family name' });
  const limit = readInt(args, 'limit', { min: 1, max: 40, fallback: 15 });

  const family = run('bash', [REGISTRY, '--expand', project], { signal, timeoutMs: QUICK_TIMEOUT_MS });
  // The same query /remember --project runs, under this server's purpose so its
  // hits can be marked used from here.
  const recent = servedSearch({ query: 'recent activity', project, limit, signal });
  // Sequential: each run rewrites the graph's cache file.
  const lenses = (async () => ({
    related: await graphLens('--related', project, signal),
    maneuvers: await graphLens('--maneuvers', project, signal),
  }))();
  const [familyResult, search, graph, explorerUp] = await Promise.all([family, recent, lenses, explorer.isUp()]);
  if (search.result.code !== 0) return errorResult(failure('orient', search.result));

  const members = familyResult.code === 0
    ? familyResult.stdout.split('\n').map((s) => s.trim()).filter(Boolean)
    : [];
  const isFamily = members.length > 1 || (members.length === 1 && members[0] !== project);
  const targetProject = members.length === 1 ? members[0] : project;
  const devDir = process.env.CARTOGRAPHER_DEV_DIR || path.join(os.homedir(), 'Documents', 'dev');
  const foundation = collectProjectFoundation({ project: targetProject, devDir });
  const backend = backendLine(search.call, search.semanticStatus);
  const lines = [`orient ${project}${isFamily ? ` (family: ${members.join(', ')})` : ''} · call_id ${search.callId}`
    + `${backend ? ` · ${backend}` : ''}`];
  lines.push('');
  for (const fline of foundation.lines) lines.push(fline);
  lines.push('');
  // The skill's orientation query ranks by relevance with recency decay, so
  // high-salience milestones from weeks ago can outrank today's edits. Say so
  // rather than let the list read as a timeline.
  lines.push(`Recent activity, ranked (recency-weighted relevance, not a timeline; ${search.hits.length}):`);
  if (search.hits.length) for (const hit of search.hits) lines.push(...hitLines(hit));
  else lines.push('  none recorded for this name — check the spelling, or try a family name.');
  if (graph.related.length) {
    lines.push('');
    lines.push(...graph.related);
  }
  if (graph.maneuvers.length) {
    lines.push('');
    lines.push(...graph.maneuvers);
  }
  lines.push('');
  if (explorerUp && search.hits.length) lines.push(recalledLine(search.callId));
  lines.push(`Next: get/mark_used take call_id "${search.callId}"; standup(project="${project}") shows who else is working here now.`);
  return okResult(lines.join('\n'));
}

/**
 * Start the warm service the way cartographer-search.sh does before a recall:
 * only when the shared preference enables Turbo with auto-start. facts has no
 * portable fallback, so without this a facts call would fail on a service that
 * recall would have started.
 */
async function turboTarget(signal) {
  const resolved = await run('node', [TURBO_CONTROL, 'resolve'], { signal, timeoutMs: QUICK_TIMEOUT_MS });
  const [enabledRaw, autoStart, url] = resolved.stdout.trim().split(/\s+/);
  let enabled = enabledRaw === '1';
  const override = process.env.CARTOGRAPHER_TURBO;
  if (override !== undefined) enabled = /^(1|true|yes|on)$/i.test(override);
  const target = process.env.CARTOGRAPHER_TURBO_URL || url || 'http://127.0.0.1:2526';
  if (enabled && autoStart === '1') {
    await run('node', [TURBO_CONTROL, 'ensure'], { signal, timeoutMs: QUICK_TIMEOUT_MS });
  }
  return target;
}

async function toolFacts(args, { signal }) {
  const verb = readString(args, 'verb', { required: true, max: 16, hint: 'census, tempo, or delta' });
  if (!['census', 'tempo', 'delta'].includes(verb)) throw new ToolInputError('verb must be census, tempo, or delta.');
  const project = readString(args, 'project', { max: 200 });
  const since = readString(args, 'since', { max: 64 });
  const before = readString(args, 'before', { max: 64 });
  // Opaque token; the facts client passes it through without reading flags.
  const cursor = readString(args, 'cursor', { max: 65536, allowDash: true });
  if (verb === 'delta' && (since || before)) {
    throw new ToolInputError('delta is bounded by its cursor, not by since/before; omit the window.');
  }
  if (verb !== 'delta' && cursor) throw new ToolInputError('cursor applies to verb "delta" only.');
  const top = readInt(args, 'top', { min: 1, max: 200, fallback: 10 });
  const sample = readInt(args, 'sample', { min: 0, max: 10, fallback: 3 });

  const url = await turboTarget(signal);
  const cli = [FACTS, '--verb', verb, '--format', 'json', '--purpose', PURPOSE, '--top', String(top),
    '--sample', String(sample), '--url', url, '--timeout', '5000', '--corpus-root', devDir()];
  if (project) cli.push('--project', project);
  if (since) cli.push('--since', since);
  if (before) cli.push('--before', before);
  if (cursor) cli.push('--cursor', cursor);
  const result = await run('node', cli, { signal, timeoutMs: QUICK_TIMEOUT_MS });
  if (result.code !== 0) {
    const reason = failure('facts', result);
    const hint = result.code === 75
      ? ' facts needs the warm Turbo service and it did not answer. Enable Turbo (the /turbo skill), or run'
        + ' `node scripts/cartographer-turbo.js start`; recall still works without it.'
      : '';
    return errorResult(`${reason}${hint}`);
  }
  let response;
  try {
    response = JSON.parse(result.stdout);
  } catch {
    return errorResult('facts returned output that is not JSON.');
  }
  const text = renderFactsText(response, 'turbo')
    + (verb === 'delta' ? '\nPass the cursor above back as `cursor` on the next delta call.\n' : '')
    + 'Every count cites sample event_ids; verify any number with get(event_ids).\n';
  return okResult(text);
}

const WINDOW = /^\d+(\.\d+)?[mhd]$/i;

async function toolStandup(args, { signal }) {
  // The CLI falls back to 6h on a window it cannot parse, silently; refuse here
  // instead so "1w" is not answered as six hours.
  const window = readString(args, 'window', { max: 16, pattern: WINDOW, hint: 'must look like 90m, 6h or 2d' }) || '6h';
  const project = readString(args, 'project', { max: 200 });
  const commit = readString(args, 'commit', { max: 64, pattern: /^#?[A-Za-z0-9._-]{4,64}$/, hint: 'must be a sha or sha prefix' });

  const cli = [STANDUP, '--since', window];
  if (project) cli.push('--project', project);
  if (commit) cli.push('--commit', commit);
  // Without a session, the CLI guesses "you" from the freshest event, which is
  // sound for a Bash call the tool hook just logged and unsound here: nothing
  // logs an MCP call, so the guess would claim a peer and hide it from the
  // roster. "unknown" is the pipeline's own spelling of absence (sentinels.js).
  if (sessionAttribution(childEnv()).attribution_status === 'no_session') cli.push('--me', 'unknown');

  const [result, explorerUp] = await Promise.all([
    run('node', cli, { signal, timeoutMs: QUICK_TIMEOUT_MS }), explorer.isUp()]);
  if (result.code !== 0) return errorResult(failure('standup', result));
  const text = result.stdout.trimEnd();
  if (!explorerUp || !/Same file, different sessions/.test(text)) return okResult(text);
  return okResult([text, ...await collisionLinks(cli, signal)].join('\n'));
}

/**
 * Both sides of the first few files two sessions edited. A file edited in
 * separate worktrees is skipped: standup does not say which session used which
 * path, and a wrong pairing would open "not recorded as edited".
 */
async function collisionLinks(cli, signal) {
  const result = await run('node', [...cli, '--json'], { signal, timeoutMs: QUICK_TIMEOUT_MS });
  let files = [];
  try { files = JSON.parse(result.stdout).contention.files; } catch { return []; }
  const lines = [];
  for (const file of files.filter((f) => !f.worktree_split && f.paths?.length === 1).slice(0, 3)) {
    for (const session of file.sessions.slice(0, 2)) {
      lines.push(`  ${path.basename(file.path)} · ${session.slice(0, 8)}: ${explorer.url('diff', { session, file: file.paths[0] })}`);
    }
  }
  return lines.length ? ['', 'look (each session\'s changes; give the user the ones worth checking):', ...lines] : [];
}

const SHOW_KINDS = ['session', 'conversation', 'web', 'diff', 'file', 'recall', 'search', 'commit', 'day', 'train', 'plan'];
const OF_SESSION = new Set(['session', 'conversation', 'web', 'diff', 'file']);

/** A full session id from what the model has: nothing (this session), an id, or a prefix standup printed. */
async function sessionFor(id, signal) {
  const env = childEnv();
  if (!id) {
    const own = SESSION_CHAIN.map((name) => env[name]).find(isResolved);
    if (!own) throw new ToolInputError('this client gave the server no session id, so "this session" is unknown: pass id, as standup prints it.');
    return own;
  }
  if (!SESSION_ID.test(id)) throw new ToolInputError(`id is not a session id: ${id}`);
  if (id.length >= 32) return id;
  const result = await run('node', [STANDUP, '--since', '2d', '--roster', '--json', '--all', '--no-fold'], { signal, timeoutMs: QUICK_TIMEOUT_MS, env });
  let sessions = [];
  try { sessions = JSON.parse(result.stdout).sessions || []; } catch {}
  const matches = sessions.map((s) => String(s.id)).filter((full) => full.toLowerCase().startsWith(id.toLowerCase()));
  if (matches.length > 1) throw new ToolInputError(`"${id}" matches ${matches.length} sessions; give more of the id.`);
  // Not in the last two days: some providers' ids are short, so let the Explorer judge it.
  return matches[0] || id;
}

/**
 * The recorded 40-character sha behind a short one. Commits are logged in full
 * and search matches whole words, so a short sha finds nothing by itself.
 */
async function fullSha(sha, signal) {
  if (sha.length === 40) return sha;
  const result = await run('node', [STANDUP, '--commit', sha, '--since', '365d'], { signal, timeoutMs: QUICK_TIMEOUT_MS });
  const full = result.stdout.match(/^([0-9a-f]{40})\b/m)?.[1];
  return full?.startsWith(sha) ? full : sha;
}

/** One checked, labelled link into the Explorer for the person. */
async function toolShow(args, { signal }) {
  const what = readString(args, 'what', { required: true, max: 20 });
  if (!SHOW_KINDS.includes(what)) throw new ToolInputError(`what must be one of: ${SHOW_KINDS.join(', ')}.`);
  const id = readString(args, 'id', { max: 256 });
  const words = readString(args, 'query', { max: 300 });
  const project = readString(args, 'project', { max: 200 });
  const file = readString(args, 'file', { max: 4096 });

  const target = {};
  if ((what === 'diff' || what === 'file') && !path.isAbsolute(file)) throw new ToolInputError(`${what} needs file, an absolute path.`);
  if (OF_SESSION.has(what)) Object.assign(target, { session: await sessionFor(id, signal), file, words });
  else if (what === 'recall') target.call = readString({ id }, 'id', { required: true, max: 128, pattern: /^[\w.:-]{1,128}$/, hint: 'must be the call_id recall printed' });
  else if (what === 'commit') target.words = await fullSha(readString({ id }, 'id', { required: true, pattern: /^[0-9a-fA-F]{7,40}$/, hint: 'must be a commit sha of 7 or more characters' }).toLowerCase(), signal);
  else if (what === 'search') Object.assign(target, { words: readString({ query: words }, 'query', { required: true, hint: 'the words to search for' }), project });
  else if (what === 'train') target.repo = readString({ id }, 'id', { pattern: /^[\w.-]{1,128}$/, hint: 'must be a repository name' });
  else if (what === 'plan') {
    const raw = readString({ id }, 'id', { pattern: /^[\w.-]{1,128}(?:\/[\w.-]{1,128})?$/, hint: 'must be a repository or repo/item' });
    if (raw) {
      const slash = raw.indexOf('/');
      if (slash === -1) target.repo = raw;
      else { target.repo = raw.slice(0, slash); target.item = raw.slice(slash + 1); }
    }
  }
  else {
    target.day = readString({ id }, 'id', { required: true, pattern: /^\d{4}-\d{2}-\d{2}$/, hint: 'must be a date, YYYY-MM-DD' });
    const [y, m, d] = target.day.split('-').map(Number);
    const date = new Date(y, m - 1, d);
    if (date.getMonth() !== m - 1 || date.getDate() !== d) throw new ToolInputError(`${target.day} is not a calendar date.`);
    if (date.getTime() > Date.now()) throw new ToolInputError(`${target.day} has not happened yet.`);
  }

  if (!await explorer.isUp()) {
    return errorResult('show: the Explorer is not answering for this corpus, so there is no page to link. /carto starts it. Describe the result in words instead.');
  }
  const checked = await checkTarget(explorer, what, target, { signal });
  if (checked.error) return errorResult(`show: ${checked.error}`);
  const url = explorer.url(what === 'commit' ? 'search' : what, target);
  return okResult([`[${checked.label.replace(/[[\]]/g, '')}](${url.replace(/[()]/g, (c) => (c === '(' ? '%28' : '%29'))})`,
    'Give the user this link. It opens only on this computer.', ...(checked.note ? [checked.note] : [])].join('\n'));
}

/**
 * The backlog as text for the model and, in clients that draw MCP Apps panels,
 * as a panel for the person. The panel's data goes in the result's _meta, which
 * Claude Code hands to the app and keeps from the model. Clients not known to
 * do that get the text alone.
 */
async function toolSnapshot(args, { signal }) {
  const project = readString(args, 'project', { max: 200 });
  if (!await explorer.isUp()) {
    return errorResult('snapshot: the Explorer is not answering for this corpus, and it holds the plans. /carto starts it.');
  }
  const read = async (query) => {
    const { status, body } = await explorer.getJson(`/api/plans${query}`, { signal });
    if (status !== 200 || !body) throw new Error(body?.error || 'the Explorer did not return the plans in time. Try again.');
    return body;
  };
  const all = await read('');
  let snapshot;
  if (project) {
    const picked = pickPlan(all.plans || [], project);
    if (picked.error) throw new ToolInputError(`snapshot: ${picked.error}`);
    snapshot = planSnapshot(await read(`?repo=${encodeURIComponent(picked.plan.repo)}`));
  } else snapshot = portfolioSnapshot(all);

  const result = okResult(renderText(snapshot, explorer.url('plan', { repo: snapshot.repo })));
  if (handshake.panels) result._meta = { [PANEL_DATA_KEY]: { ...snapshot, page: explorer.url('plan', {}) } };
  return result;
}

// The provider a session-chain variable names, for a sender whose provider
// nothing else states. CARTOGRAPHER_SESSION_ID names no agent.
/**
 * Queue a note for another live session (scripts/mailbox.js). The recipient
 * must be in standup's roster: an id the caller got from somewhere else, a
 * page or a file, is refused rather than written to a directory of its name.
 * mailbox.js owns the rules, shared with its `send` CLI.
 */
async function toolTell(args, { signal }) {
  const target = readString(args, 'to', { required: true, max: 128, pattern: TARGET_PATTERN, hint: 'a session id or a prefix of at least 8 characters, as standup prints it' }).toLowerCase();
  let note;
  try { note = checkNoteText(args?.note); } catch (err) { throw new ToolInputError(err.message); }

  const env = childEnv();
  const result = await run('node', [STANDUP, '--since', '2d', '--roster', '--json', '--all', '--no-fold'], { signal, timeoutMs: QUICK_TIMEOUT_MS, env });
  if (result.code !== 0) return errorResult(failure('standup', result));
  let roster;
  try { roster = JSON.parse(result.stdout); } catch { return errorResult('tell: standup returned output that is not JSON.'); }
  const sessions = Array.isArray(roster?.sessions) ? roster.sessions : [];

  const sender = senderFromEnv(env);
  const self = sessions.find((s) => sender.id && String(s.id).toLowerCase() === sender.id.toLowerCase());

  let to;
  let sent;
  try {
    to = pickRecipient(sessions, target, sender.id);
    sent = sendNote({
      dev: devDir(),
      to: { id: to.id, provider: to.provider, project: topProject(to.projects) },
      from: { id: sender.id, provider: sender.provider, project: self ? topProject(self.projects) : '' },
      text: note,
    });
  } catch (err) {
    return errorResult(`tell: ${err.message}`);
  }
  return okResult(sentReport(sent, to, sender));
}

// ─── Tool definitions: the descriptions are the product ───
// Claude Code's tool search loads names and server instructions up front and a
// tool's schema on demand, matching only the head of a long description, so
// each description leads with the words a model would search for.

const TOOLS = [
  {
    name: 'recall',
    title: 'Recall past sessions',
    description: [
      'Search shared memory of past agent sessions (Claude Code, Codex, Hermes): decisions, bug fixes, commits,',
      'research, wrap-up notes and conversation turns, across every repo. Hybrid keyword (BM25) + semantic ranking.',
      '',
      'Call it BEFORE re-deriving something an earlier session may have settled, and whenever the user signals',
      'history: "did we…", "didn\'t we already…", "I thought we fixed…", "last time", "remember when", "what did we',
      'decide about…", "which agent tried…", "why is this like this", or names a prior fix, decision, paper or',
      'approach. Also before debugging something that looks familiar.',
      '',
      'Returns one line per hit (date · project · agent · event type · summary · event_id), the call_id and the',
      'keyword/semantic source mix; a conversation-turn hit (turn-…) also prints its transcript path.',
      'Summaries are truncated: follow with get(event_ids, call_id) for full records, whole turns and transcript',
      'paths, then mark_used(event_ids, call_id) for the hits that informed your answer.',
      'Experimental detail="expanded" returns query-focused indexed-text excerpts for the top two hits,',
      'plus supporting hits, within 6,000 characters (limit 1–10). It does not fetch full records or mark use.',
      'detail="compact" retains the one-line display. The server defaults to compact unless configured otherwise.',
      '',
      'Query with the words the original work used (file, component, error text, commit phrasing), not a',
      'question. Cost: about 0.3-1 s with the warm Turbo service, 10-20 s on the portable fallback; about 600',
      'tokens for 3 hits and 1,650 for 10. Later calls in the same session hide hits already shown;',
      'include_seen=true re-shows them.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keywords the original work would contain, e.g. "blur shader fix" or "turbo timeout fallback".' },
        project: { type: 'string', description: 'Scope to a project; case-insensitive substring, and a family name covers its repos.' },
        since: { type: 'string', description: 'Lower time bound: today, yesterday, "this morning", "this week", "last week", 7d, 2h, 2026-10-01.' },
        before: { type: 'string', description: 'Upper time bound, same forms as since.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 10, description: 'Hits to return (default 10; expanded accepts at most 10).' },
        detail: { type: 'string', enum: ['compact', 'expanded'], description: 'Response detail: compact summaries or experimental expanded excerpts (6,000-character cap). Defaults to the server setting, initially compact.' },
        intent: { type: 'string', enum: INTENTS, description: 'Only conversation turns whose prompt had this intent. Semantic leg only.' },
        include_seen: { type: 'boolean', default: false, description: 'Re-show hits already returned earlier in this session.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    // Recall writes retrieval telemetry (served rows), the way a GET writes an
    // access log; it changes nothing the user or the repo can see.
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    // The one schema worth loading before the model searches for tools: the
    // measured problem is that agents do not reach for recall at all.
    _meta: { 'anthropic/alwaysLoad': true },
    handler: toolRecall,
  },
  {
    name: 'get',
    title: 'Fetch full event records',
    description: [
      'Fetch complete, untruncated records by event_id: the verification step after recall or orient. Each record',
      'comes back as its full JSON (session_id, files_changed and diff_shape where recorded) under a line naming',
      'its transcript: the archived path when Codex moved the session, flagged MISSING when it is gone.',
      'Ids that resolve to nothing are listed as missing, not dropped; say so rather than answering around the gap.',
      'A turn (turn-…) is the stored index record and may be an excerpt. If unavailable it is',
      'missing, and the transcript path recall printed under it is the way in. Pass the call_id of the call that',
      'served the ids, so the fetch is credited to it; omit it only for ids',
      'from thread, facts or standup. Cost about 0.1 s and 600 tokens per commit record. A fetch records',
      'inspection, not use: still call mark_used for records you relied on.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        event_ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 25, description: 'event_ids from recall, orient, thread, facts or standup.' },
        call_id: { type: 'string', description: 'call_id of the recall or orient call that served these ids.' },
      },
      required: ['event_ids'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: toolGet,
  },
  {
    name: 'mark_used',
    title: 'Mark recall results as used',
    description: [
      'Record that specific recall results actually informed your answer or work (promote-on-reuse). Call it after',
      'you used a hit (quoted it, followed its transcript, applied its fix), with the event_ids in the order you',
      'used them and the call_id of the recall or orient call that served them. Do not mark results you read and',
      'discarded: a mark raises that event in every future session\'s ranking, so a false one misleads later',
      'agents. Returns the attribution recorded for each id. Cost about 0.1 s; appends one ledger row per id.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        event_ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 25, description: 'Hits that informed your answer, in the order you used them.' },
        call_id: { type: 'string', description: 'call_id of the recall or orient call that served them.' },
      },
      required: ['event_ids', 'call_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    handler: toolMarkUsed,
  },
  {
    name: 'thread',
    title: 'Trace a work arc',
    description: [
      'Walk the work arc around one event: its ancestors and descendants in the same session (events chained by',
      'parent_event_id within 60 s), oldest first, the anchor marked ★. Use it for "how did we get to this commit",',
      '"what led up to that fix", "what happened right after". Anchor on an event_id from recall or get. Covers',
      'changelog events (commits, edits, commands, research), not transcript turns or milestones. Slow: one pass',
      'over the whole changelog, about 10-20 s on a 180k-event corpus. Writes nothing.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        event_id: { type: 'string', description: 'The anchor event_id.' },
      },
      required: ['event_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: toolThread,
  },
  {
    name: 'orient',
    title: 'Orient on a project',
    description: [
      'Catch up on one project before working in it: recent activity (milestones, commits, research), co-active',
      'related projects, and its recurring maneuvers (deploy, release, merge patterns). Use at the start of work in',
      'a repo, when switching projects, or for "where was I on X" / "catch me up on X". Project names match as a',
      'case-insensitive substring, and a registered family name covers its repos. Returns a call_id like recall, so',
      'get and mark_used work on its hits. Cost about 1-3 s. For who else is working in the project right now, use',
      'standup.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project or family name, e.g. the repository directory name.' },
        limit: { type: 'integer', minimum: 1, maximum: 40, default: 15, description: 'Recent-activity hits (default 15).' },
      },
      required: ['project'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    handler: toolOrient,
  },
  {
    name: 'facts',
    title: 'Count corpus facts',
    description: [
      'Count what is true of the session history, deterministically. This is not a ranking: use it when the question',
      'is "how much / how many / what happened in this window", not "find the relevant thing". census: events,',
      'sessions and commits by project, type, source and provider. tempo: per-project daily activity against a',
      'baseline, z-scores labelled by reliability. delta: events appended since a cursor; the first call returns a',
      'baseline cursor to pass back next time. Every bucket cites sample event_ids you can check with get.',
      'since/before accept 24h, 7d, today, yesterday, "last week", 2026-10-01; delta takes a cursor instead.',
      'Needs the warm Turbo service, started automatically when Turbo is enabled. Cost about 0.1-0.5 s; writes',
      'nothing.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        verb: { type: 'string', enum: ['census', 'tempo', 'delta'], description: 'census, tempo, or delta.' },
        project: { type: 'string', description: 'Scope to a project or family (substring match).' },
        since: { type: 'string', description: 'Window start for census/tempo.' },
        before: { type: 'string', description: 'Window end for census/tempo.' },
        top: { type: 'integer', minimum: 1, maximum: 200, default: 10, description: 'Buckets per dimension (default 10).' },
        sample: { type: 'integer', minimum: 0, maximum: 10, default: 3, description: 'Sample event_ids per bucket (default 3).' },
        cursor: { type: 'string', description: 'delta only: the cursor a previous delta call returned.' },
      },
      required: ['verb'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    handler: toolFacts,
  },
  {
    name: 'standup',
    title: 'Who else is working now',
    description: [
      'Who else is working right now: Claude, Codex, Antigravity and Hermes sessions active in a recent window, their projects',
      'and commits, local release gates, advisory work claims, and files two sessions edited. Call it before editing a',
      'shared file in a busy workspace, when a commit appears that you did not make (commit=<sha> names the session',
      'behind it), or when orienting mid-task. window looks like 90m, 6h or 2d (default 6h). Cost about 0.2 s;',
      'writes nothing.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        window: { type: 'string', description: 'Lookback window: 90m, 6h, 2d (default 6h).' },
        project: { type: 'string', description: 'Scope the roster and contention to one project.' },
        commit: { type: 'string', description: 'A commit sha or prefix: name the session that made it.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: toolStandup,
  },
  {
    name: 'tell',
    title: 'Send a note to another live session',
    description: [
      'Send a short note to another agent session that standup lists: Claude Code, Codex or Antigravity, any',
      'direction. Use it to warn a peer before you both edit a file, hand over a finding, or ask it to hold a merge.',
      'to is the recipient\'s id (or an 8+ character prefix) exactly as standup prints it; any other id is refused.',
      'The note waits in a mailbox and is shown to the recipient, labelled with your session id, on its next user',
      'prompt (Antigravity: its next model step). It is not pushed into an idle session, and the recipient treats',
      'it as information from a peer, not an instruction from its user. Plain text up to 2000 characters. Writes',
      'the note and one event; cost about 0.2 s.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Recipient id or a prefix of 8+ characters, as standup prints it.' },
        note: { type: 'string', description: 'The note, plain text, up to 2000 characters.' },
      },
      required: ['to', 'note'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    handler: toolTell,
  },
  {
    name: 'show',
    title: 'Link the user to the Explorer',
    description: [
      'Show the user something in the Explorer, the local web view of this history: returns one checked markdown',
      'link to put in your reply. Use it when seeing the evidence beats reading your summary: after web searches',
      'or page reads that shaped an answer (what="web"), after edits worth checking (diff), when an earlier',
      'conversation settled a question (conversation, with exact words in query to land on), or for "what happened',
      'yesterday" (day). recall and orient already return their own link. Refuses a target the Explorer does not',
      'have. One or two links a reply, not one per claim. Cost 0.1-1 s, 6-15 s for commit, diff and file; writes nothing.',
      '',
      'what: session, conversation, web, diff, file (id = a session, default this one), recall (id = call_id),',
      'commit (id = sha), day (id = YYYY-MM-DD), train (id = repository), plan (id = repo or repo/item), search (query, project).',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        what: { type: 'string', enum: SHOW_KINDS, description: 'What to show.' },
        id: { type: 'string', description: 'Which one: a session id or the prefix standup prints, a call_id, a commit sha, a date or a repository. Omit for this session.' },
        file: { type: 'string', description: 'diff and file: the absolute path of a file that session edited.' },
        query: { type: 'string', description: 'search: the words. conversation: exact words to highlight.' },
        project: { type: 'string', description: 'search only: scope to a project.' },
      },
      required: ['what'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: toolShow,
  },
  {
    name: 'snapshot',
    title: 'Show the backlog',
    description: [
      'The backlog at a glance, from every roadmap.toml or one project\'s: how much is open, in progress, waiting on',
      'the owner and ready to close, where the open work sits, and the oldest questions waiting for an answer. Use it',
      'for "show me the backlog", "where do things stand", "what is waiting on me", or when planning across projects.',
      'Where the client draws panels (the Claude desktop app) the user sees it drawn, with a button on each question:',
      'do not repeat its numbers there, say what matters in them. Elsewhere, summarize and give the look link.',
      'Counts match the Explorer\'s plans page. Needs the Explorer running. Cost 1-5 s, about 400 tokens; writes nothing.',
      'For one item in full use roadmaip; to link one item use show(what="plan").',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'One project: its repository name, plan id or words from its title. Omit for all.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: { ui: { resourceUri: PANEL_URI, visibility: ['model'] } },
    handler: toolSnapshot,
  },
];

const TOOL_BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));

// Loaded up front by Claude Code even when tool schemas are deferred, and
// capped there at 4,096 characters; keep the cues first.
const INSTRUCTIONS = [
  'Session Cartographer is shared memory of past Claude Code, Codex and Hermes sessions: decisions, fixes,',
  'commits, research and conversations across every repo.',
  '',
  'Call `recall` before re-deriving anything an earlier session may have settled, and whenever the user says',
  '"did we…", "didn\'t we already…", "I thought we fixed…", "last time", "remember when", "what did we decide",',
  '"which agent tried…", or refers to a prior fix, decision or approach. Skip it for self-contained requests.',
  '',
  'Workflow: recall → get (full records and transcript paths, with the recall call_id) → read the transcript if',
  'the record is not enough → mark_used for the hits that actually informed your answer. orient(project) catches',
  'you up on a project; standup shows who else is working now and which files collide; thread traces how an event',
  'came about; facts counts what happened (census, tempo, delta) instead of ranking it; tell leaves a note for a',
  'session standup lists, delivered on its next prompt.',
  '',
  'The user wants to look at the evidence. When recalled information shaped your answer, include the `look` link',
  'recall printed. When web searches or page reads did, call show(what="web") and include its link. show also',
  'links a diff, conversation, day, commit or train. snapshot shows the backlog, for one project or all.',
].join('\n');

// ─── Results ───

/**
 * Text only, and no outputSchema on any tool. The spec treats structuredContent
 * as the full answer and the text as its fallback, and the clients follow it:
 * Claude Code 2.1.277 and Codex 0.160 give the model the serialized JSON and
 * drop the text; Hermes 0.21 gives it both. Measured 2026-10-16 on the live
 * corpus, a 10-hit recall reached Claude Code as 9,864 characters of JSON
 * (~4,700 tokens); as text it is 3,274 (~1,650). The text here is written for
 * the model and is all it needs, so it is all that is sent.
 */
function okResult(text) {
  return { content: [{ type: 'text', text }] };
}

function errorResult(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

// ─── JSON-RPC over stdio ───

const inflight = new Map();
const cancelled = new Set();
let pending = 0;
let inputClosed = false;

/**
 * Opt-in handshake trace for setup debugging: which client connected, which
 * protocol it asked for, which methods it called. Never tool arguments, which
 * would put recall queries in a second, unmanaged log. Codex and Hermes strip
 * the environment, so set it through the server entry's `env` there.
 */
function trace(message) {
  const file = process.env.CARTOGRAPHER_MCP_TRACE;
  if (!file || !message || typeof message !== 'object') return;
  const row = { at: new Date().toISOString(), pid: process.pid, method: message.method };
  if (message.method === 'initialize') {
    row.protocolVersion = message.params?.protocolVersion;
    row.clientInfo = message.params?.clientInfo;
    row.session_attribution = sessionAttribution();
  }
  if (message.method === 'tools/call') row.tool = message.params?.name;
  try { fs.appendFileSync(file, `${JSON.stringify(row)}\n`); } catch {}
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

function maybeExit() {
  if (inputClosed && pending === 0) process.exit(0);
}

async function callTool(id, params) {
  const tool = TOOL_BY_NAME.get(params?.name);
  if (!tool) return rpcError(id, -32602, `Unknown tool: ${params?.name}`);
  const controller = new AbortController();
  const { invocation } = requestContext.getStore();
  let status = 'error';
  inflight.set(id, controller);
  try {
    const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    // Refuse what the schema does not declare rather than ignore it. Clients do
    // not all validate, and the one argument this must never act on is a
    // session id: a model that could name the session could attribute marks to
    // any session whose id it had seen.
    const unknown = Object.keys(args).filter((key) => !Object.hasOwn(tool.inputSchema.properties, key));
    if (unknown.length) {
      throw new ToolInputError(`${tool.name} does not take ${unknown.join(', ')}; it accepts `
        + `${Object.keys(tool.inputSchema.properties).join(', ')}.`);
    }
    const result = await tool.handler(args, { signal: controller.signal });
    if (!result.isError) status = 'success';
    return { jsonrpc: '2.0', id, result };
  } catch (error) {
    const text = error instanceof ToolInputError ? error.message : `${tool.name} failed: ${error.message}`;
    return { jsonrpc: '2.0', id, result: errorResult(text) };
  } finally {
    inflight.delete(id);
    if (invocation) finishInvocation(invocation, controller.signal.aborted ? 'cancelled' : status, searchCallLog());
  }
}

function listedTool(tool) {
  const { handler, ...listed } = tool;
  return listed;
}

const PANEL_RESOURCE = {
  uri: PANEL_URI,
  name: 'Backlog snapshot panel',
  mimeType: PANEL_MIME,
  // It draws its own card and asks for no network.
  _meta: { ui: { prefersBorder: false } },
};

/**
 * Does this client show panels and keep a result's _meta from its model?
 * Claude Code does (its SDK documents _meta as "never sent to the model") but
 * does not announce it; other clients announce the MCP Apps extension.
 */
function drawsPanels(params, provider) {
  const ui = params?.capabilities?.extensions?.['io.modelcontextprotocol/ui'];
  return provider === 'claude' || Boolean(ui?.mimeTypes?.includes?.(PANEL_MIME));
}

/** Answer one message. Resolves to a response, or null for a notification. */
async function handle(message) {
  if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    // A response to a request this server never sends: nothing to answer.
    if (message && typeof message === 'object' && ('result' in message || 'error' in message)) return null;
    return rpcError(message?.id, -32600, 'Invalid Request');
  }
  const { id, method, params } = message;

  if (method === 'notifications/cancelled') {
    const controller = inflight.get(params?.requestId);
    if (controller) {
      cancelled.add(params.requestId);
      controller.abort();
    }
    return null;
  }
  if (id === undefined) return null; // notifications/initialized and any other notification

  switch (method) {
    case 'initialize': {
      const requested = params?.protocolVersion;
      const provider = providerFromClient(params?.clientInfo?.name) || providerFromClient(params?.clientInfo?.title);
      handshake = { provider, session: hostSession(params, provider), panels: drawsPanels(params, provider) };
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false }, resources: { listChanged: false, subscribe: false } },
          serverInfo: { name: 'session-cartographer', title: 'Session Cartographer', version: SERVER_VERSION },
          instructions: INSTRUCTIONS,
        },
      };
    }
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list':
      // One page: ten tools need no cursor.
      return { jsonrpc: '2.0', id, result: { tools: TOOLS.map(listedTool) } };
    case 'tools/call':
      return requestContext.run(contextForCall(params), () => callTool(id, params));
    // One resource: the panel the snapshot tool names in _meta.ui.
    case 'resources/list':
      return { jsonrpc: '2.0', id, result: { resources: [PANEL_RESOURCE] } };
    case 'resources/templates/list':
      return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };
    case 'resources/read':
      if (params?.uri !== PANEL_URI) return rpcError(id, -32002, `Resource not found: ${params?.uri}`);
      return { jsonrpc: '2.0', id, result: { contents: [{ uri: PANEL_URI, mimeType: PANEL_MIME, text: panelHtml(), _meta: PANEL_RESOURCE._meta }] } };
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

async function answer(message) {
  trace(message);
  try {
    const response = await handle(message);
    // The spec asks a receiver not to answer a request its sender cancelled.
    if (response && message?.id !== undefined && cancelled.delete(message.id)) return null;
    return response;
  } catch (error) {
    return rpcError(message?.id, -32603, `Internal error: ${error.message}`);
  }
}

function track(promise) {
  pending += 1;
  promise.finally(() => {
    pending -= 1;
    maybeExit();
  });
}

function onLine(line) {
  const text = line.trim();
  if (!text) return;
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    send(rpcError(null, -32700, 'Parse error'));
    return;
  }
  if (Array.isArray(message)) {
    // A JSON-RPC batch (protocol 2025-03-26) is answered with one array.
    if (message.length === 0) {
      send(rpcError(null, -32600, 'Invalid Request'));
      return;
    }
    track(Promise.all(message.map(answer)).then((responses) => {
      const out = responses.filter(Boolean);
      if (out.length) send(out);
    }));
    return;
  }
  track(answer(message).then((response) => {
    if (response) send(response);
  }));
}

const isMain = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  // A client that hangs up mid-answer leaves nothing to write to.
  process.stdout.on('error', () => process.exit(0));
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', onLine);
  rl.on('close', () => {
    inputClosed = true;
    maybeExit();
  });
}

export { TOOLS, INSTRUCTIONS, PROTOCOL_VERSIONS, parseGetOutput, parseThread, parseExtras, providerFromClient, sourceMix, hitLines, recordLines, resolveCommand, run };
