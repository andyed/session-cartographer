import { literalToolInputs } from '../shared/literal-tool-inputs.js';
export { literalToolInputs } from '../shared/literal-tool-inputs.js';
import fs from 'node:fs';
import path from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { serialize } from 'node:v8';
import { transcriptRoots, isAllowedTranscriptPath } from './transcripts.js';
import { AGY_RESULT_TYPES, isCursorEntry, stripCursorUserEnvelope, stripAntigravityUserEnvelope, unwrapAntigravityArgs } from './transcript-evidence.js';
import { epochMsFromTimestamp } from './event-time.js';
import { COMPRESSED_UNREADABLE, canReadZstd, isCompressedTranscript, readTranscriptBuffer } from '../../scripts/transcript-file.js';

const AGY_EDIT_TOOLS = new Set(['edit_file', 'write_file', 'replace_file_content', 'multi_replace_file_content', 'write_to_file']);

function antigravityConversationId(filePath) {
  const normalized = String(filePath || '').replace(/\\/g, '/');
  const match = /\/([^/]+)\/\.system_generated\/logs\/transcript\.jsonl$/.exec(normalized);
  return match ? match[1] : null;
}

const FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite', 'total'];
const MAX_PASS_BYTES = 64 * 1024 * 1024;
const MAX_LINE_BYTES = 8 * 1024 * 1024;
const TRANSCRIPT_CACHE_BYTES = 64 * 1024 * 1024;
const number = (value) => Number.isFinite(value) && value >= 0 ? value : null;
const same = (a, b) => a && b && FIELDS.every((key) => a[key] === b[key]);

export function missingTokens(reason = 'No token usage is recorded for this session.') {
  return { status: 'missing', output: null, input: null, cacheRead: null, cacheWrite: null, total: null, samples: 0, source: null, scope: 'window', reason, capturedUntil: null };
}

function usage(raw, provider) {
  if (!raw || number(raw.input_tokens) === null || number(raw.output_tokens) === null) return null;
  const cacheRead = number(
    provider === 'claude' ? raw.cache_read_input_tokens
      : provider === 'antigravity' ? raw.cache_read_tokens
      : raw.cached_input_tokens,
  ) ?? 0;
  const cacheWrite = number(
    provider === 'claude' ? raw.cache_creation_input_tokens
      : provider === 'antigravity' ? 0
      : raw.cache_write_input_tokens,
  ) ?? 0;
  // Anthropic input_tokens excludes the two cache buckets. Codex includes
  // them. Antigravity input_tokens also excludes cache_read_tokens (verified
  // on real traces: step 10 had input_tokens=19871, cache_read_tokens=17641;
  // step 18 had input_tokens=15895, cache_read_tokens=37513; step 27 had
  // input_tokens=6029, cache_read_tokens=53409, proving input_tokens is
  // uncached input and total input is input_tokens + cache_read_tokens).
  // Normalize once: input always means all input, total=input+output.
  const input = raw.input_tokens + (provider === 'claude' || provider === 'antigravity' ? cacheRead + cacheWrite : 0);
  return { input, output: raw.output_tokens, cacheRead, cacheWrite, total: input + raw.output_tokens };
}

function messageText(content) {
  return typeof content === 'string' ? content : Array.isArray(content)
    ? content.filter((item) => ['text', 'input_text'].includes(item.type)).map((item) => item.text || '').join(' ') : '';
}

export function meaningfulPrompt(value) {
  const result = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  if (result.length < 8 || result.startsWith('<') || result.startsWith('# AGENTS.md') || /^(This session is being continued|Base directory for this skill|You are |\[Request interrupted)/.test(result)) return '';
  return result.slice(0, 600);
}


function patchPaths(patch) {
  return typeof patch === 'string' ? [...patch.matchAll(/^\*\*\* (?:Add File|Update File|Move to): (.+)$/gm)].map((match) => match[1].trim()) : [];
}

function fresh(expected, filePath = '') {
  return { expected, filePath, offset: 0, size: 0, mtime: 0, inode: null, boundary: null, provider: null, identity: false, cwd: null, customTitle: '', prompts: [], counters: [], previous: null, messages: new Map(), tools: new Map(), pendingTools: [], malformed: false, limited: false, incomplete: false };
}

function rememberTool(state, { name, input, callId, t, cwd }) {
  const suffix = name?.split('__').at(-1)?.split('.').at(-1);
  if (suffix === 'exec' && typeof input === 'string') {
    literalToolInputs(input).forEach((call, index) => rememberTool(state, { ...call, callId: `${callId}:${index}`, t, cwd }));
    return;
  }
  const agyPath = AGY_EDIT_TOOLS.has(suffix) ? (input?.Path || input?.TargetFile || input?.file_path) : null;
  const paths = suffix === 'apply_patch' ? patchPaths(input)
    : ['Edit', 'Write', 'MultiEdit'].includes(suffix) && typeof input?.file_path === 'string' ? [input.file_path]
    : typeof agyPath === 'string' && agyPath.trim() ? [agyPath] : [];
  const workdir = input?.Cwd || input?.workdir || input?.cwd || cwd;
  const agyCmd = suffix === 'run_command' ? (input?.CommandLine || input?.command || input?.cmd) : null;
  const command = suffix === 'exec_command' && typeof input?.cmd === 'string' && path.isAbsolute(workdir || '')
    ? input.cmd.replace(/\s+/g, ' ').trim().slice(0, 180)
    : typeof agyCmd === 'string' && agyCmd.trim()
      ? agyCmd.replace(/\s+/g, ' ').trim().slice(0, 180)
      : null;
  if (paths.length || command) {
    state.tools.set(callId, { t, callId, cwd: workdir, paths, command });
  }
}

function consume(state, row) {
  const t = epochMsFromTimestamp(row.timestamp ?? row.created_at);
  const p = row.payload || {};
  if (row.type === 'session_meta') {
    state.provider = 'codex';
    state.identity = (p.id || p.session_id) === state.expected;
    state.cwd = p.cwd || null;
    return;
  }
  if (!state.provider && row.step_index !== undefined && (row.type === 'USER_INPUT' || row.type === 'PLANNER_RESPONSE')) {
    state.provider = 'antigravity';
    // Antigravity JSONL lines do not repeat the conversation id; the path
    // `<brain>/<conversation-id>/.system_generated/logs/transcript.jsonl` binds identity.
    const pathId = antigravityConversationId(state.filePath);
    state.identity = pathId ? pathId === state.expected : (!state.filePath || state.filePath.includes(state.expected));
  }
  if (!state.provider && isCursorEntry(row)) {
    // These rows have no session_id. Require the complete composer path.
    const parent = path.dirname(state.filePath);
    state.provider = 'cursor';
    state.identity = path.basename(state.filePath) === state.expected + '.jsonl'
      && path.basename(parent) === state.expected && path.basename(path.dirname(parent)) === 'agent-transcripts';
  }
  if (row.sessionId === state.expected && !state.provider) { state.provider = 'claude'; state.identity = true; }
  if (!state.identity || (state.provider === 'claude' && row.sessionId && row.sessionId !== state.expected)) return;
  if (row.type === 'turn_context' && p.cwd) state.cwd = p.cwd;
  if (row.type === 'custom-title' && meaningfulPrompt(row.customTitle)) state.customTitle = meaningfulPrompt(row.customTitle);
  const user = state.provider === 'codex'
    ? (row.type === 'response_item' && p.type === 'message' && p.role === 'user' ? messageText(p.content) : row.type === 'event_msg' && p.type === 'user_message' ? p.message : '')
    : state.provider === 'antigravity'
      ? (row.type === 'USER_INPUT' ? stripAntigravityUserEnvelope(row.content) : '')
      : state.provider === 'cursor'
        ? (row.role === 'user' ? stripCursorUserEnvelope(messageText(row.message?.content)) : '')
        : row.type === 'user' ? messageText(row.message?.content) : '';
  const prompt = meaningfulPrompt(user);
  if (prompt && state.prompts.length < 30 && !state.prompts.some((entry) => entry.text === prompt)) state.prompts.push({ t, text: prompt });
  if (state.provider === 'cursor') return; // No observed usage or tool outcomes in role/message rows.
  if (state.provider === 'codex') {
    if (row.type === 'event_msg' && p.type === 'token_count' && Number.isFinite(t)) {
      const total = usage(p.info?.total_token_usage, 'codex');
      const last = usage(p.info?.last_token_usage, 'codex');
      if (total && !same(total, state.previous?.usage)) {
        let delta;
        let partial = false;
        if (!state.previous) { delta = last || total; partial = !same(last, total); }
        else {
          delta = Object.fromEntries(FIELDS.map((key) => [key, total[key] - state.previous.usage[key]]));
          if (FIELDS.some((key) => delta[key] < 0)) { delta = last; partial = true; }
        }
        if (delta) state.counters.push({ t, ...delta, partial, previousAt: state.previous?.t ?? null });
        state.previous = { t, usage: total };
      }
    }
    if (row.type === 'response_item' && ['function_call', 'custom_tool_call'].includes(p.type)) {
      let input = p.input;
      if (p.arguments) { try { input = JSON.parse(p.arguments); } catch { return; } }
      rememberTool(state, { name: p.name, input, callId: p.call_id || p.id, t, cwd: state.cwd });
    }
    if (row.type === 'response_item' && ['function_call_output', 'custom_tool_call_output'].includes(p.type)) {
      const failed = p.is_error === true || (typeof p.output === 'string' && /^(Error:|Failed to find expected lines|apply_patch verification failed)/.test(p.output));
      for (const [id, tool] of state.tools) if (id === p.call_id || id.startsWith(`${p.call_id}:`)) { tool.end = t; tool.failed = failed; }
    }
  } else if (state.provider === 'antigravity') {
    if (row.type === 'USER_INPUT') {
      state.pendingTools = [];
    } else if (row.type === 'PLANNER_RESPONSE') {
      state.pendingTools = [];
      const id = `step-${row.step_index}`;
      if (Number.isFinite(t)) {
        const record = usage(row, 'antigravity');
        if (record) state.messages.set(id, { t, usage: record });
      }
      if (Array.isArray(row.tool_calls)) {
        row.tool_calls.forEach((tc, i) => {
          const callId = `${id}-call-${i}`;
          state.pendingTools.push(callId);
          const input = unwrapAntigravityArgs(tc?.args ?? tc?.input ?? {});
          rememberTool(state, { name: tc?.name, input, callId, t, cwd: state.cwd });
        });
      }
    } else if (AGY_RESULT_TYPES.has(row.type)) {
      const callId = state.pendingTools.shift();
      if (callId) {
        const tool = state.tools.get(callId);
        if (tool) {
          tool.end = Number.isFinite(t) ? t : tool.t;
          tool.failed = row.status === 'ERROR' || row.type === 'ERROR_MESSAGE' || Boolean(row.error)
            || (typeof row.content === 'string' && /^Command exited with code (?!0\b)-?\d+\.?\s*$/m.test(row.content));
        }
      }
    }
  } else if (row.type === 'assistant') {
    const msg = row.message || {};
    const id = msg.id || row.uuid;
    if (id && Number.isFinite(t)) {
      const record = usage(msg.usage, 'claude');
      const prior = state.messages.get(id);
      if (record) {
        const combined = prior?.usage ? Object.fromEntries(FIELDS.map((key) => [key, Math.max(record[key], prior.usage[key])])) : record;
        state.messages.set(id, { t: Math.max(t, prior?.t || 0), usage: combined });
      } else if (!prior && msg.model !== '<synthetic>') state.messages.set(id, { t, usage: null });
    }
    if (Array.isArray(msg.content)) for (const block of msg.content) if (block.type === 'tool_use') rememberTool(state, { name: block.name, input: block.input, callId: block.id, t, cwd: row.cwd || state.cwd });
  } else if (row.type === 'user' && Array.isArray(row.message?.content)) {
    for (const block of row.message.content) if (block.type === 'tool_result') {
      const tool = state.tools.get(block.tool_use_id);
      if (tool) { tool.end = t; tool.failed = block.is_error === true; }
    }
  }
}

function windowResult(state, start, end, transcriptPath) {
  if (!state.identity) return { valid: false, reason: 'Transcript metadata does not match this session.' };
  const inWindow = (item) => Number.isFinite(item.t) && item.t >= start && item.t <= end;
  const raw = state.provider === 'codex' ? state.counters : [...state.messages.values()].filter((entry) => entry.usage).map((entry) => ({ t: entry.t, ...entry.usage }));
  const series = raw.filter(inWindow).sort((a, b) => a.t - b.t);
  const missing = state.provider === 'claude' && [...state.messages.values()].some((entry) => inWindow(entry) && !entry.usage);
  const partial = state.malformed || state.limited || state.incomplete || missing || series.some((item) => item.partial);
  let tokens = missingTokens('No token usage samples are recorded in this time window.');
  tokens.source = state.provider;
  if (series.length) {
    const totals = Object.fromEntries(FIELDS.map((key) => [key, series.reduce((sum, item) => sum + item[key], 0)]));
    tokens = { ...tokens, ...totals, status: partial ? 'partial' : 'available', samples: series.length, capturedUntil: series.at(-1).t, reason: partial ? 'Some transcript usage is unavailable or its cumulative baseline is incomplete; shown tokens are observed usage.' : null };
  } else if (state.limited) tokens.reason = 'Transcript parsing is catching up; token coverage is not yet available.';
  return { valid: true, provider: state.provider, path: transcriptPath, title: state.customTitle || state.prompts.find((item) => !item.text.startsWith('/'))?.text || state.prompts[0]?.text || '', tokens, tokenSeries: series.map(({ t, input, output, cacheRead, cacheWrite, total }) => ({ t, input, output, cacheRead, cacheWrite, total })), tools: [...state.tools.values()].filter((tool) => inWindow(tool) && !tool.failed && tool.end).map(({ command, ...tool }) => ({ ...tool, commandPrefix: command?.replace(/\s+/g, ' ').trim().slice(0, 180) || null })) };
}

const parsed = new Map();
let parsedBytes = 0;
let transcriptBytesRead = 0;
let cacheHits = 0;
const cacheBudget = workerData?.cacheBytes ?? TRANSCRIPT_CACHE_BYTES;
function parseFile({ filePath, expected, start, end }) {
  const stat = fs.statSync(filePath);
  // Codex zstd-compresses a rollout about a week after its session. zstd has
  // no byte offsets to resume from, so a compressed rollout is inflated whole
  // and state.offset counts decompressed bytes. Codex compresses only a
  // rollout it has stopped writing, so the file itself (inode, size, mtime) is
  // the identity and there is no appended tail to follow.
  const compressed = isCompressedTranscript(filePath);
  if (compressed && !canReadZstd) return { valid: false, reason: COMPRESSED_UNREADABLE };
  const key = `${filePath}\0${expected}`;
  const cached = parsed.get(key);
  const bytesBefore = transcriptBytesRead;
  let state = cached?.state;
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    let reset = !state || state.inode !== stat.ino || (compressed
      ? stat.size !== state.size || stat.mtimeMs !== state.mtime
      : stat.size < state.offset || (stat.size === state.size && stat.mtimeMs !== state.mtime));
    if (!compressed && !reset && state.offset && state.boundary) {
      const check = Buffer.alloc(state.boundary.length);
      fs.readSync(fd, check, 0, check.length, state.offset - check.length);
      reset = !check.equals(state.boundary);
    }
    if (compressed && !reset && !state.limited) {
      // Parsed to its end already; nothing to inflate.
      cacheHits++;
      parsed.delete(key);
      parsed.set(key, cached);
      return windowResult(state, start, end, filePath);
    }
    const inflated = compressed ? readTranscriptBuffer(fd, { compressed: true, file: filePath }) : null;
    const size = inflated ? inflated.length : stat.size;
    const readAt = (buffer, position) => (inflated
      ? inflated.copy(buffer, 0, position, position + buffer.length)
      : fs.readSync(fd, buffer, 0, buffer.length, position));
    if (!reset && state.offset === size) cacheHits++;
    if (reset) state = fresh(expected, filePath);
    const until = Math.min(size, state.offset + MAX_PASS_BYTES);
    let cursor = state.offset;
    let carry = Buffer.alloc(0);
    let oversized = false;
    while (cursor < until) {
      const buffer = Buffer.alloc(Math.min(256 * 1024, until - cursor));
      const length = readAt(buffer, cursor);
      if (!length) break;
      transcriptBytesRead += length;
      cursor += length;
      const data = Buffer.concat([carry, buffer.subarray(0, length)]);
      let at = 0;
      let newline;
      while ((newline = data.indexOf(10, at)) >= 0) {
        const line = data.subarray(at, newline);
        if (!oversized && line.length <= MAX_LINE_BYTES) {
          try { consume(state, JSON.parse(line.toString('utf8'))); } catch { if (line.length) state.malformed = true; }
        } else state.malformed = true;
        oversized = false;
        at = newline + 1;
      }
      carry = data.subarray(at);
      state.offset = cursor - carry.length;
      if (carry.length > MAX_LINE_BYTES) { oversized = true; carry = Buffer.alloc(0); state.malformed = true; state.offset = cursor; }
    }
    state.inode = stat.ino;
    state.size = stat.size;
    state.mtime = stat.mtimeMs;
    state.limited = cursor < size;
    state.incomplete = carry.length > 0;
    state.boundary = Buffer.alloc(compressed ? 0 : Math.min(64, state.offset));
    if (state.boundary.length) fs.readSync(fd, state.boundary, 0, state.boundary.length, state.offset - state.boundary.length);
    // Keep normalized facts across wide windows, bounded by encoded bytes
    // instead of 64 sessions. Window edges are still evaluated on every read;
    // file stat/identity/boundary checks above remain authoritative.
    const bytes = cached && !reset && bytesBefore === transcriptBytesRead
      ? cached.bytes : serialize(state).byteLength;
    if (cached) parsedBytes -= cached.bytes;
    parsed.delete(key);
    if (bytes <= cacheBudget) {
      parsed.set(key, { state, bytes });
      parsedBytes += bytes;
    }
    while (parsedBytes > cacheBudget && parsed.size) {
      const oldest = parsed.keys().next().value;
      parsedBytes -= parsed.get(oldest).bytes;
      parsed.delete(oldest);
    }
    return windowResult(state, start, end, filePath);
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

if (!isMainThread && workerData?.kind === 'memory-transcript') {
  parentPort.on('message', ({ id, request }) => {
    try {
      const result = parseFile(request);
      parentPort.postMessage({ id, result, cacheStats: { entries: parsed.size, bytes: parsedBytes, budget: cacheBudget, hits: cacheHits, transcriptBytesRead } });
    }
    catch (error) {
      // A compressed transcript that will not decode says so; it is not "missing".
      const reason = error?.code === 'TRANSCRIPT_COMPRESSED' ? error.message : 'Transcript is not currently readable.';
      parentPort.postMessage({ id, result: { valid: false, reason } });
    }
  });
}

/** Parse incrementally off the warm service's event loop; no subprocesses. */
export function createTranscriptEnricher({ roots = transcriptRoots(), cacheBytes = TRANSCRIPT_CACHE_BYTES } = {}) {
  if (!Number.isSafeInteger(cacheBytes) || cacheBytes < 0) throw new RangeError('Transcript cache bytes must be a nonnegative safe integer.');
  let worker;
  let nextId = 0;
  const pending = new Map();
  const pathCache = new Map();
  let fileIndex;
  let indexedAt = 0;
  let cacheStats = { entries: 0, bytes: 0, budget: cacheBytes, hits: 0, transcriptBytesRead: 0 };
  async function allowed(candidate) {
    try {
      if (typeof candidate !== 'string' || !/\.jsonl(?:\.zst)?$/.test(candidate)) return null;
      const canonical = await fs.promises.realpath(candidate);
      const realRoots = (await Promise.all(roots.map((root) => fs.promises.realpath(root).catch(() => null)))).filter(Boolean);
      if (!isAllowedTranscriptPath(canonical, realRoots)) return null;
      return (await fs.promises.stat(canonical)).isFile() ? canonical : null;
    } catch { return null; }
  }
  async function indexFiles() {
    if (fileIndex && Date.now() - indexedAt < 60000) return fileIndex;
    fileIndex = (async () => {
      const files = new Map();
      const stack = [...roots];
      let inspected = 0;
      while (stack.length && inspected < 100000) {
        const dir = stack.pop();
        let entries;
        try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { continue; }
        for (const entry of entries) {
          inspected++;
          if (entry.isDirectory()) stack.push(path.join(dir, entry.name));
          else if (entry.isFile() && /\.jsonl(?:\.zst)?$/.test(entry.name)) {
            // Session discovery previously scanned every filename once per
            // session. Index the same filename identities once per refresh.
            // A rollout Codex has compressed is rollout-….jsonl.zst; a plain
            // file for the same session is tried first.
            const plain = entry.name.endsWith('.jsonl');
            const fullPath = path.join(dir, entry.name);
            const agyId = entry.name === 'transcript.jsonl' ? antigravityConversationId(fullPath) : null;
            if (agyId) {
              if (!files.has(agyId)) files.set(agyId, []);
              files.get(agyId).unshift(fullPath);
            }
            for (const [id] of entry.name.matchAll(/[\da-f]{8}-[\da-f-]{27}/ig)) {
              if (!files.has(id)) files.set(id, []);
              if (plain) files.get(id).unshift(fullPath);
              else files.get(id).push(fullPath);
            }
          }
        }
      }
      return files;
    })();
    indexedAt = Date.now();
    return fileIndex;
  }
  async function resolveSession(session) {
    // A recorded .jsonl path may have been compressed where it sits since.
    const candidates = [...(session.transcriptPaths || []), session.transcript, pathCache.get(session.id)].filter(Boolean)
      .flatMap((candidate) => (typeof candidate === 'string' && candidate.endsWith('.jsonl') ? [candidate, `${candidate}.zst`] : [candidate]));
    // A shared event may carry a subagent transcript. Its filename is not a
    // match, even if the parent session id was copied onto the event.
    // Antigravity stores each conversation at `<brain>/<id>/.system_generated/logs/transcript.jsonl`.
    for (const candidate of candidates) if (path.basename(candidate).includes(session.id) || antigravityConversationId(candidate) === session.id) {
      const valid = await allowed(candidate);
      if (valid) { pathCache.set(session.id, valid); return valid; }
    }
    if (typeof session.id === 'string' && session.id && !/[/\\]/.test(session.id) && session.id !== '.' && session.id !== '..') {
      for (const root of roots) {
        const direct = path.join(root, session.id, '.system_generated', 'logs', 'transcript.jsonl');
        const valid = await allowed(direct);
        if (valid) { pathCache.set(session.id, valid); return valid; }
      }
    }
    if (!/^[\da-f]{8}-[\da-f-]{27}$/i.test(session.id)) return null;
    for (const candidate of (await indexFiles()).get(session.id) || []) {
      const valid = await allowed(candidate);
      if (valid) { pathCache.set(session.id, valid); return valid; }
    }
    return null;
  }
  function parse(request) {
    if (!worker) {
      // Node's test runner and packaged hosts add process-only exec flags that
      // Worker rejects. The parser needs no inherited CLI switches.
      worker = new Worker(new URL(import.meta.url), { workerData: { kind: 'memory-transcript', cacheBytes }, execArgv: [] });
      worker.on('message', ({ id, result, cacheStats: stats }) => {
        if (stats) cacheStats = stats;
        pending.get(id)?.(result);
        pending.delete(id);
        if (!pending.size) worker.unref();
      });
      worker.on('error', () => {
        for (const resolve of pending.values()) resolve({ valid: false, reason: 'Transcript analysis is unavailable.' });
        pending.clear();
        worker = null;
      });
    }
    worker.ref();
    const id = ++nextId;
    return new Promise((resolve) => { pending.set(id, resolve); worker.postMessage({ id, request }); });
  }
  return {
    async read(session, { start, end }) {
      const filePath = await resolveSession(session);
      if (!filePath) return { valid: false, reason: 'No matching readable transcript was found for this session.' };
      return parse({ filePath, expected: session.id, start, end });
    },
    cacheStats() { return { ...cacheStats }; },
    close() { worker?.terminate(); worker = null; },
  };
}
