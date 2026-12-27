/**
 * Who started each recall call, for the Internals page: the user, the agent,
 * or a hook, per provider and day. scripts/recall-origin.js owns what counts
 * as each; this module finds the transcripts, reads them on worker threads and
 * remembers each scan per file version.
 *
 * A request waits a bounded time. When the transcripts it needs are not all
 * read by then it answers "scanning" with no counts, and the read carries on
 * for the next request. Partial counts are not served: an unread transcript
 * would show up as calls missing from one origin, not as a gap.
 *
 * Codex and Antigravity MCP calls are logged without a session. Their session
 * comes from the shared call-evidence source (a call id minted in exactly one
 * rollout or Antigravity transcript); a call whose id was minted in none or
 * several stays "unknown".
 *
 * Read-only: nothing here writes a log.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { listAntigravityTranscripts, listCodexRollouts } from '../../scripts/codex-call-evidence.js';
import { deriveCallSessions, parseJsonl } from '../../scripts/recall-join.js';
import { callTime, foldRecallOrigins, hookLogPrompts, providerBucket } from '../../scripts/recall-origin.js';
import { isResolved } from '../../scripts/sentinels.js';
import { createCallEvidenceSource } from './call-evidence.js';
import { INTERNALS_WINDOWS } from './internals-aggregate.js';

export const RECALL_ORIGIN_BUDGET_MS = 4000;
const LIST_TTL_MS = 30000;
const DAY_MS = 86400000;
// Evidence that names a call is written at or after it, so rollouts last
// written before the window opened cannot hold it. An hour covers clock skew.
const EVIDENCE_SLACK_MS = 60 * 60 * 1000;

export function recallOriginPaths(env = process.env) {
  const devDir = env.CARTOGRAPHER_DEV_DIR || path.join(os.homedir(), 'Documents', 'dev');
  return {
    searchCalls: env.CARTOGRAPHER_SEARCH_CALL_LOG || path.join(devDir, '.carto', 'search-calls.jsonl'),
    promptTrial: env.CARTOGRAPHER_RECALL_ON_PROMPT_LOG || path.join(devDir, 'recall-on-prompt-trial.jsonl'),
    claudeProjects: env.CARTOGRAPHER_CLAUDE_PROJECTS_DIR || path.join(os.homedir(), '.claude', 'projects'),
  };
}

function runWorker(files) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./recall-origin-worker.js', import.meta.url), { workerData: { files } });
    let settled = false;
    worker.once('message', (message) => { settled = true; resolve(message); });
    worker.once('error', (error) => { settled = true; reject(error); });
    worker.once('exit', (code) => { if (!settled) reject(new Error(`Recall origin worker exited with code ${code}`)); });
  });
}

/** Split by bytes across a few workers: the machine is usually busy. */
export async function scanPromptsInWorkers(entries, { workers = Math.max(1, Math.min(3, os.availableParallelism() - 1)) } = {}) {
  if (!entries.length) return [];
  const shards = Array.from({ length: Math.min(workers, entries.length) }, () => ({ files: [], bytes: 0 }));
  for (const entry of [...entries].sort((a, b) => b.size - a.size)) {
    const shard = shards.reduce((a, b) => (b.bytes < a.bytes ? b : a));
    shard.files.push({ file: entry.file, provider: entry.provider });
    shard.bytes += entry.size;
  }
  return (await Promise.all(shards.map((shard) => runWorker(shard.files)))).flat();
}

/** One readdir per project directory: Claude names a transcript <session>.jsonl. */
export function listClaudeTranscripts(root) {
  const out = new Map();
  let dirs = [];
  try { dirs = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    const full = path.join(root, dir.name);
    let names = [];
    try { names = fs.readdirSync(full); } catch { continue; }
    for (const name of names) if (name.endsWith('.jsonl')) out.set(name.slice(0, -6), path.join(full, name));
  }
  return out;
}

function statEntry(file, provider) {
  try {
    const stat = fs.statSync(file);
    return { file, provider, size: stat.size, identity: `${stat.ino}:${stat.size}:${stat.mtimeMs}` };
  } catch {
    return null;
  }
}

export function createRecallOriginSource({
  paths = recallOriginPaths(),
  callEvidence = createCallEvidenceSource(),
  scan = scanPromptsInWorkers,
  listRollouts = listCodexRollouts,
  listAntigravity = listAntigravityTranscripts,
  budgetMs = RECALL_ORIGIN_BUDGET_MS,
  now = Date.now,
} = {}) {
  const scans = new Map(); // file → { identity, scan }
  let running = null;
  let claudeIndex = null;
  let codexIndex = null;
  let antigravityIndex = null;
  let logs = null;

  function readLogs() {
    const identity = [paths.searchCalls, paths.promptTrial].map((file) => statEntry(file, '')?.identity || 'missing').join('|');
    if (logs?.identity === identity) return logs;
    const calls = parseJsonl(paths.searchCalls);
    const trial = parseJsonl(paths.promptTrial);
    logs = { identity, calls: calls.rows, hookPrompts: hookLogPrompts(trial.rows), malformed: calls.malformedRows + trial.malformedRows };
    return logs;
  }

  function claudeTranscripts() {
    if (!claudeIndex || now() - claudeIndex.at > LIST_TTL_MS) claudeIndex = { at: now(), files: listClaudeTranscripts(paths.claudeProjects) };
    return claudeIndex.files;
  }

  function codexRollouts(since) {
    if (!codexIndex || now() - codexIndex.at > LIST_TTL_MS || codexIndex.since > since) {
      const files = new Map();
      for (const rollout of listRollouts({ since })) if (isResolved(rollout.session_id)) files.set(rollout.session_id, rollout.file);
      codexIndex = { at: now(), since, files };
    }
    return codexIndex.files;
  }

  function antigravityTranscripts(since) {
    if (!antigravityIndex || now() - antigravityIndex.at > LIST_TTL_MS || antigravityIndex.since > since) {
      const files = new Map();
      for (const transcript of listAntigravity({ since })) if (isResolved(transcript.session_id)) files.set(transcript.session_id, transcript.file);
      antigravityIndex = { at: now(), since, files };
    }
    return antigravityIndex.files;
  }

  const unread = (entries) => entries.filter((entry) => scans.get(entry.file)?.identity !== entry.identity);

  async function read(entries) {
    let results = [];
    try {
      results = await scan(entries);
    } catch {
      // A worker that died read nothing; its files are recorded as unreadable
      // so the next request reports them instead of scanning forever.
    }
    const byFile = new Map(results.map((result) => [result.file, result]));
    for (const entry of entries) {
      scans.set(entry.file, {
        identity: entry.identity,
        scan: byFile.get(entry.file) || { file: entry.file, provider: entry.provider, readable: false, reason: 'scan', prompts: [], minted: [] },
      });
    }
  }

  async function settle(entries) {
    const deadline = now() + budgetMs;
    for (;;) {
      const pending = unread(entries);
      if (!pending.length) return true;
      if (!running) running = read(pending).finally(() => { running = null; });
      const left = deadline - now();
      if (left <= 0) return false;
      let timer;
      const done = await Promise.race([
        running.then(() => true),
        new Promise((resolve) => { timer = setTimeout(() => resolve(false), left); }),
      ]);
      clearTimeout(timer);
      if (!done) return false;
    }
  }

  return {
    async snapshot(window = '30d') {
      const days = INTERNALS_WINDOWS[window];
      if (days === undefined) throw new Error(`Unsupported window: ${window}`);
      const nowMs = now();
      const { calls: allCalls, hookPrompts, malformed } = readLogs();
      const firstCall = Math.min(...allCalls.map(callTime).filter((at) => at !== null));
      const sinceMs = days === null ? (Number.isFinite(firstCall) ? firstCall : nowMs) : nowMs - days * DAY_MS;
      const calls = allCalls.filter((call) => {
        const at = callTime(call);
        return at !== null && at >= sinceMs && at <= nowMs;
      });

      // Codex and Antigravity MCP calls carry no session; the transcript that
      // minted the id does.
      const sessionless = calls.filter((call) => !isResolved(call.session_id)
        && (['codex', 'antigravity', 'cursor'].includes(providerBucket(call.provider)) || (!isResolved(call.provider) && call.purpose === 'mcp')));
      const owners = new Map(sessionless.filter(c => c.call_id).map(c => [c.call_id, { call_id: c.call_id, provider: c.provider }]));
      let evidenceStatus = 'not_needed';
      if (sessionless.length) {
        const evidence = await callEvidence.since(sinceMs - EVIDENCE_SLACK_MS);
        evidenceStatus = evidence.status;
        if (evidence.status === 'incomplete') return { status: 'incomplete', unreadable: evidence.unreadable };
        if (evidence.status !== 'complete') {
          return { status: 'scanning', stage: 'codex_call_evidence', pending: evidence.pending, total: evidence.rollouts };
        }
        deriveCallSessions(owners, evidence.evidence, calls);
      }
      const sessionFor = (call) => {
        if (isResolved(call.session_id)) return String(call.session_id);
        return owners.get(call.call_id)?.derived_session_id || null;
      };

      // Transcripts for the sessions these calls belong to.
      const claude = claudeTranscripts();
      const codex = codexRollouts(sinceMs - EVIDENCE_SLACK_MS);
      const antigravity = antigravityTranscripts(sinceMs - EVIDENCE_SLACK_MS);
      const fileFor = (provider, session) => (provider === 'claude' ? claude.get(session)
        : provider === 'codex' ? codex.get(session)
          : provider === 'antigravity' ? antigravity.get(session) : null);
      const wanted = new Map();
      for (const call of calls) {
        const session = sessionFor(call);
        if (!session) continue;
        const provider = providerBucket(call.provider);
        const file = fileFor(provider, session);
        if (file && !wanted.has(file)) {
          const entry = statEntry(file, provider);
          if (entry) wanted.set(file, entry);
        }
      }
      const entries = [...wanted.values()];
      if (!(await settle(entries))) {
        return { status: 'scanning', stage: 'transcripts', pending: unread(entries).length, total: entries.length };
      }

      const transcriptPrompts = new Map();
      let unreadable = 0;
      for (const entry of entries) {
        const { scan: result } = scans.get(entry.file);
        if (!result.readable) { unreadable++; continue; }
        transcriptPrompts.set(entry.file, result.prompts);
      }
      // An Antigravity session without a readable transcript falls back to
      // the prompt hook's log, as every Antigravity session did before
      // transcripts were read.
      const promptsFor = (provider, session) => {
        if (provider === 'claude' || provider === 'codex') {
          const file = fileFor(provider, session);
          return file ? transcriptPrompts.get(file) || null : null;
        }
        const file = provider === 'antigravity' ? fileFor(provider, session) : null;
        return (file && transcriptPrompts.get(file)) || hookPrompts.get(session) || null;
      };

      const identified = calls.map(call => {
        const derived = owners.get(call.call_id)?.derived_provider;
        return derived ? { ...call, provider: derived } : call;
      });
      const fold = foldRecallOrigins({ calls: identified, sessionFor, promptsFor, sinceMs, nowMs });
      return {
        status: 'complete',
        window,
        generatedAt: new Date(nowMs).toISOString(),
        ...fold,
        coverage: {
          calls: calls.length,
          transcripts: entries.length,
          unreadableTranscripts: unreadable,
          codexEvidence: evidenceStatus,
          malformedLogRows: malformed,
        },
      };
    },
  };
}
