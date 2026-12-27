// A local receipt for a single Codex tools/call. A server UUID distinguishes
// invocations even when the host sends no token. It cannot identify a rollout.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { appendJsonl } from './jsonl-lock.js';

const TOOLS = new Set(['recall', 'orient', 'get', 'mark_used']);
const TOKEN_FIELDS = ['', 'openai/', 'codex/'].flatMap(prefix =>
  ['tool_call_id', 'toolCallId', 'call_id', 'callId'].map(key => prefix + key));

export function isHostToolCallId(value) {
  return typeof value === 'string'
    && /^(?:exec-[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}|call_[a-zA-Z0-9_-]{12,128})$/.test(value);
}

function hostToken(params) {
  let token;
  for (const envelope of [params, params._meta]) {
    if (!envelope || typeof envelope !== 'object') continue;
    for (const key of TOKEN_FIELDS) {
      if (!Object.hasOwn(envelope, key)) continue;
      const value = envelope[key];
      if (!isHostToolCallId(value) || (token && token !== value)) return undefined;
      token = value;
    }
  }
  return token;
}

export function beginInvocation(provider, params, session, sessionSource) {
  if (provider !== 'codex' || !TOOLS.has(params?.name)) return;
  try {
    const row = {
      version: 1, timestamp: new Date().toISOString(), provider, tool: params.name,
      invocation_id: randomUUID(), tool_call_id: hostToken(params),
    };
    if (session) {
      row.session_id = session;
      row.session_source = sessionSource;
    }
    return row;
  } catch {
    // An unavailable randomness source must not break recall.
  }
}

export function finishInvocation(row, status, searchLog) {
  try {
    // Follow the actual search log, including isolated fixture destinations.
    // Don't redirect a disabled sink or write into the search log itself.
    const search = path.resolve(searchLog);
    const file = path.join(path.dirname(search), 'mcp-invocations.jsonl');
    const sink = fs.lstatSync(search, { throwIfNoEntry: false });
    if (file === search || (sink && !sink.isFile())) return;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const existing = fs.lstatSync(file, { throwIfNoEntry: false });
    if (existing && (!existing.isFile() || existing.nlink !== 1)) return;
    // appendJsonl opens a path with default permissions. Establish a private
    // file before writing the first byte, including on shared fixture roots.
    const { O_WRONLY, O_CREAT, O_APPEND, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
    const fd = fs.openSync(file, O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW | O_NONBLOCK, 0o600);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1) return;
      if (process.platform !== 'win32' && (stat.mode & 0o077)) fs.fchmodSync(fd, 0o600);
    } finally {
      fs.closeSync(fd);
    }
    appendJsonl(file, JSON.stringify({ ...row, status }));
  } catch {
    // The receipt is optional. Never leak a request or spoil its tool response.
  }
}
