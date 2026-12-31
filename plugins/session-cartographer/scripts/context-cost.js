// Shared token semantics for the bounded prompt advisory and the offline report.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isResolved } from './sentinels.js';
import { codexRolloutRoots, rolloutSessionId, antigravityTranscriptRoots,
  antigravityTranscriptSessionId } from './codex-call-evidence.js';

export const LARGE_INPUT = 125_000;
export const TAIL_BYTES = 512 * 1024;
const count = n => Number.isSafeInteger(n) && n >= 0;

// Neither a cumulative counter nor an agent's description of usage is a sample.
export function usageSample(row, provider) {
  let usage, id, cached, fresh, writes = 0, ttl = null;
  if (provider === 'claude' && row?.type === 'assistant' && row.message?.model !== '<synthetic>') {
    usage = row.message?.usage;
    id = row.message?.id;
    cached = usage?.cache_read_input_tokens ?? 0;
    writes = usage?.cache_creation_input_tokens ?? 0;
    if (!count(usage?.input_tokens) || !count(writes)) return null;
    fresh = usage.input_tokens + writes;
    ttl = row.promptCacheRequested === '5m' ? 5 : row.promptCacheRequested === '1h' ? 60 : null;
  } else if (provider === 'codex' && row?.type === 'token_usage_record') {
    usage = row.payload?.usage;
    id = row.payload?.response_id;
    cached = usage?.cached_input_tokens ?? 0;
    if (!count(usage?.input_tokens)) return null;
    fresh = usage.input_tokens - cached;
  } else if (provider === 'antigravity' && row?.type === 'PLANNER_RESPONSE') {
    usage = row;
    id = row.step_index;
    cached = row.cache_read_tokens ?? 0;
    fresh = row.input_tokens ?? 0;
  } else return null;
  const time = Date.parse(row.timestamp ?? row.created_at);
  const output = usage.output_tokens ?? 0;
  if (!Number.isFinite(time) || ![cached, fresh, output, fresh + cached].every(count)) return null;
  return { id, time, input: fresh + cached, fresh, cached, writes, output, ttl };
}

export function claudeRoot(env = process.env, home = os.homedir()) {
  return path.resolve(env.CARTOGRAPHER_CLAUDE_TRANSCRIPTS_DIR || env.CARTOGRAPHER_TRANSCRIPTS_DIR ||
    path.join(home, '.claude', 'projects'));
}

export function providerFor(file, session, env, home) {
  // Check both the configured spelling and the resolved path before reading.
  const inside = root => {
    const relative = path.relative(root, file);
    return relative && !relative.startsWith('..') && !path.isAbsolute(relative) &&
      fs.realpathSync(file) === path.join(fs.realpathSync(root), relative);
  };
  if (path.basename(file) === session + '.jsonl' && inside(claudeRoot(env, home))) return 'claude';
  if (rolloutSessionId(file) === session && codexRolloutRoots(env, home).some(inside)) return 'codex';
  if (antigravityTranscriptSessionId(file) === session && antigravityTranscriptRoots(env, home).some(inside)) return 'antigravity';
  return null;
}

function lastSample(file, provider, session) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    const size = Math.min(stat.size, TAIL_BYTES);
    const data = Buffer.alloc(size);
    if (fs.readSync(fd, data, 0, size, stat.size - size) !== size) return null;
    const lines = data.toString('utf8').split('\n');
    // A partial first line, missing usage or a compaction must not revive older context.
    for (let i = lines.length - 1; i >= (stat.size > size ? 1 : 0); i--) {
      if (!lines[i].trim()) continue;
      const row = JSON.parse(lines[i]);
      if (row.subtype === 'compact_boundary' || row.type === 'compacted' || row.isCompactSummary ||
          row.payload?.type === 'context_compacted') return null;
      if (provider === 'claude' && row.type === 'assistant') {
        if (row.isSidechain || (row.sessionId && row.sessionId !== session)) return null;
        return usageSample(row, provider);
      }
      if (provider === 'codex' && row.type === 'token_usage_record') {
        if (row.payload?.model === 'codex-auto-review' || (row.payload?.thread_id && row.payload.thread_id !== session)) return null;
        return usageSample(row, provider);
      }
      if (provider === 'antigravity' && row.type === 'PLANNER_RESPONSE') return usageSample(row, provider);
    }
    return null;
  } finally { fs.closeSync(fd); }
}

// This is a heuristic about the previous input, never a cache probe or a bill.
// No transcript discovery, decompression, writes, timers or network on the prompt path.
export function contextAdvice({ session_id: session, transcript_path: file, prompt } = {},
  { env = process.env, home = os.homedir(), now = Date.now() } = {}) {
  try {
    if (env.CARTOGRAPHER_CONTEXT_COST === '0' || typeof prompt !== 'string' || !prompt.trim() ||
        /^\s*(?:[</]|This session is being continued from a previous conversation)/.test(prompt) ||
        typeof session !== 'string' || !isResolved(session) || !/^[\w.-]+$/.test(session) ||
        !path.isAbsolute(file) || !file.endsWith('.jsonl')) return '';
    const provider = providerFor(file, session, env, home);
    if (!provider || !fs.lstatSync(file).isFile()) return '';
    const last = lastSample(file, provider, session);
    if (!last || last.input < LARGE_INPUT) return '';
    const minutes = Math.floor((now - last.time) / 60000);
    if (minutes < (last.ttl ?? (provider === 'claude' ? 60 : 5))) return '';
    const age = minutes < 60 ? minutes + ' min' : Math.floor(minutes / 60) + 'h ' + minutes % 60 + 'm';
    return '[Cartographer] Last input ~' + Math.round(last.input / 1000) + 'K tokens, ' + age +
      ' ago. Cache reuse uncertain. Continue here for related work. For a separate task, consider a brief handoff to a fresh thread.';
  } catch { return ''; }
}
