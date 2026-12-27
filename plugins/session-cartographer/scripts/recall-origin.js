/**
 * recall-origin.js — who started a recall call: the user, the agent, or a hook.
 *
 * Why this exists. Telemetry records that a call happened, its purpose and its
 * provider, but not why. Since 2026-11-14 nearly every Claude recall arrives as
 * an MCP `recall` call (purpose "mcp"), whether the user typed /remember or the
 * agent decided to look something up, so purpose no longer separates the two.
 *
 * The transcript does. A call belongs to the turn opened by the user's latest
 * prompt before it, and that prompt says whether the user asked:
 *
 *   asked    the prompt invoked /remember ($remember in Codex), or carried a
 *            recall cue ("didn't we fix this?", recallCue() in
 *            classify-prompt-intent.js).
 *   agent    the prompt asked for something else; the agent chose to recall.
 *   hook     purpose prompt-cue or focus: a hook searched on its own.
 *   unknown  no prompt evidence: the call has no session, the session's
 *            transcript is missing or unreadable, or no prompt precedes the call.
 *
 * Sources per provider:
 *   claude       ~/.claude/projects/<dir>/<session>.jsonl, user rows.
 *   codex        rollouts, event_msg/user_message rows. MCP calls under Codex
 *                are logged without a session, so the session comes from the
 *                rollout that minted the call id (codex-call-evidence.js; an
 *                id merely quoted in a rollout proves nothing).
 *   antigravity  brain transcripts (.system_generated/logs/transcript.jsonl),
 *                USER_INPUT rows with the prompt inside <USER_REQUEST>. MCP
 *                calls under Antigravity are logged without a session too; the
 *                transcript that minted the call id names it, as for Codex.
 *                A session with no transcript falls back to the prompt hook's
 *                trial log (recall-on-prompt-trial.jsonl): one row per prompt
 *                with why it did or did not fire, but no prompt text. A row
 *                with a cue is "asked"; a slash command is counted as asked
 *                but reported separately (basis slash_command), because the
 *                log does not say which command it was.
 *
 * Read-only: nothing here writes a log.
 */
import readline from 'node:readline';
import { isNonPromptNoise, normalizeLiteralPrompt, recallCue } from './classify-prompt-intent.js';
import { rolloutLineEvidence } from './codex-call-evidence.js';
import { isResolved } from './sentinels.js';
import { canReadZstd, isCompressedTranscript, transcriptStream } from './transcript-file.js';

export const ORIGINS = ['asked', 'agent', 'hook', 'unknown'];
export const HOOK_PURPOSES = new Set(['prompt-cue', 'focus']);

// A prompt starting with /remember, $remember or the plugin-qualified name.
const REMEMBER_LEAD = /^[$/](?:session-cartographer:)?remember\b/u;
// Claude expands a typed slash command into these wrapper tags.
const CLAUDE_REMEMBER_COMMAND = /<command-name>\/?(?:session-cartographer:)?remember<\/command-name>/u;
const CLAUDE_COMMAND = /^<command-(?:name|message)>/u;

/**
 * What one user-turn text is, or null when it is not a human prompt at all
 * (tool envelopes, notifications, compaction summaries, skill preambles).
 *   'remember'  the user invoked /remember
 *   'cue'       the prompt carries a recall cue
 *   'prompt'    any other human prompt, other slash commands included
 */
export function promptKind(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  if (CLAUDE_REMEMBER_COMMAND.test(raw)) return 'remember';
  if (CLAUDE_COMMAND.test(raw)) return 'prompt';
  const literal = normalizeLiteralPrompt(raw);
  if (!literal) return null;
  if (REMEMBER_LEAD.test(literal)) return 'remember';
  if (literal.startsWith('<') || isNonPromptNoise(literal)) return null;
  return recallCue(raw) ? 'cue' : 'prompt';
}

/** A Claude transcript line → { at, text } for a user-typed row, else null. */
export function claudePromptLine(line) {
  // Cheap gates before the parse: most lines are assistant or tool traffic.
  if (!line.includes('"type":"user"') || line.includes('"tool_result"')) return null;
  let row;
  try { row = JSON.parse(line); } catch { return null; }
  if (row?.type !== 'user' || row.isMeta || row.isSidechain) return null;
  const content = row.message?.content;
  const text = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.filter((block) => block?.type === 'text').map((block) => block.text).join('\n')
      : '';
  const at = Date.parse(row.timestamp);
  return Number.isFinite(at) && text ? { at, text } : null;
}

// Codex opens a thread with its instruction files as a user message.
const CODEX_PREAMBLE = /^#\s*AGENTS\.md instructions for /iu;

/**
 * A Codex rollout line → { at, text } for a user message, else null.
 * Two shapes: older rollouts write event_msg/user_message; the desktop app's
 * rollouts (measured 2026-11-26) write only response_item/message with role
 * "user" and input_text blocks. A rollout carrying both repeats each prompt,
 * which changes nothing here: only the latest prompt before a call matters.
 */
export function codexPromptLine(line) {
  const legacy = line.includes('"user_message"');
  if (!legacy && !(line.includes('"response_item"') && line.includes('"role":"user"'))) return null;
  let row;
  try { row = JSON.parse(line); } catch { return null; }
  const at = Date.parse(row?.timestamp);
  if (!Number.isFinite(at)) return null;
  let text = '';
  if (row.type === 'event_msg' && row.payload?.type === 'user_message') {
    text = String(row.payload.message ?? '');
  } else if (row.type === 'response_item' && row.payload?.type === 'message' && row.payload.role === 'user') {
    const blocks = Array.isArray(row.payload.content) ? row.payload.content : [];
    text = blocks
      .filter((block) => block?.type === 'input_text' || block?.type === 'text')
      .map((block) => String(block.text ?? '').trim())
      .filter((part) => part && !CODEX_PREAMBLE.test(part) && !part.startsWith('<'))
      .join('\n');
  }
  return text ? { at, text } : null;
}

/**
 * An Antigravity transcript line → { at, text } for a typed prompt, else null.
 * The prompt sits inside <USER_REQUEST>, beside harness <ADDITIONAL_METADATA>
 * and <USER_SETTINGS_CHANGE> blocks (as stripAntigravityUserEnvelope in
 * explorer/server/transcript-evidence.js reads it). Every USER_INPUT row in
 * 124 transcripts on 2026-12-09 had source USER_EXPLICIT; any other source is
 * not a person typing.
 */
export function antigravityPromptLine(line) {
  if (!line.includes('"USER_INPUT"')) return null;
  let row;
  try { row = JSON.parse(line); } catch { return null; }
  if (row?.type !== 'USER_INPUT') return null;
  if (row.source !== undefined && row.source !== 'USER_EXPLICIT') return null;
  const at = Date.parse(row.created_at ?? row.timestamp);
  if (!Number.isFinite(at) || typeof row.content !== 'string') return null;
  const stripped = row.content
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gu, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gu, '');
  const request = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/u.exec(stripped)?.[1]
    ?? stripped.replace(/<\/?USER_REQUEST>/gu, '');
  const text = request.trim();
  return text ? { at, text } : null;
}

/**
 * One pass over a transcript: its prompts in order and, for a Codex rollout,
 * the call ids it minted. Unreadable files are reported, never skipped.
 */
export async function scanSessionPrompts(file, provider) {
  const result = { file, provider, readable: true, reason: null, prompts: [], minted: [] };
  if (isCompressedTranscript(file) && !canReadZstd) return { ...result, readable: false, reason: 'zstd' };
  const parse = provider === 'codex' ? codexPromptLine
    : provider === 'antigravity' ? antigravityPromptLine
      : claudePromptLine;
  try {
    const lines = readline.createInterface({ input: transcriptStream(file), crlfDelay: Infinity });
    for await (const line of lines) {
      const prompt = parse(line);
      if (prompt) {
        const kind = promptKind(prompt.text);
        if (kind) result.prompts.push({ at: prompt.at, kind });
        continue;
      }
      if (provider === 'codex') {
        const evidence = rolloutLineEvidence(line);
        if (evidence?.minted) result.minted.push(evidence.minted);
      }
    }
  } catch (error) {
    return { ...result, readable: false, reason: error?.code || 'read', prompts: [], minted: [] };
  }
  return result;
}

/** Prompt-hook trial rows → Map(session → prompts), for providers with no transcript. */
export function hookLogPrompts(rows) {
  const bySession = new Map();
  for (const row of rows) {
    if (!isResolved(row?.session_id)) continue;
    const at = Date.parse(row.timestamp);
    if (!Number.isFinite(at)) continue;
    const kind = row.cue ? 'cue'
      : row.reason === 'slash_command' ? 'slash_command'
        : row.reason === 'first_prompt' || row.reason === 'empty' || row.reason === 'tooling' ? 'unread'
          : 'prompt';
    if (!bySession.has(row.session_id)) bySession.set(row.session_id, []);
    bySession.get(row.session_id).push({ at, kind });
  }
  for (const prompts of bySession.values()) prompts.sort((a, b) => a.at - b.at);
  return bySession;
}

// A call can be logged a moment before the transcript row that opened its turn
// is stamped (two clocks, two writers). Two seconds covers it without reaching
// into a previous turn: a person does not submit a prompt and receive a tool
// call inside that.
const PROMPT_SKEW_MS = 2000;

/**
 * Origin of one call given its session's prompts (ordered by time).
 * Returns { origin, basis }; basis names the evidence for the counts' caveats.
 */
export function classifyRecallCall({ purpose, at }, prompts) {
  if (HOOK_PURPOSES.has(String(purpose || '').toLowerCase())) return { origin: 'hook', basis: 'purpose' };
  if (!prompts) return { origin: 'unknown', basis: 'no_transcript' };
  if (!Number.isFinite(at)) return { origin: 'unknown', basis: 'no_timestamp' };
  let last = null;
  for (const prompt of prompts) {
    if (prompt.at > at + PROMPT_SKEW_MS) break;
    last = prompt;
  }
  if (!last) return { origin: 'unknown', basis: 'no_prior_prompt' };
  switch (last.kind) {
    case 'remember': return { origin: 'asked', basis: 'remember' };
    case 'cue': return { origin: 'asked', basis: 'cue' };
    case 'slash_command': return { origin: 'asked', basis: 'slash_command' };
    case 'unread': return { origin: 'unknown', basis: 'prompt_unread' };
    default: return { origin: 'agent', basis: 'prompt' };
  }
}

export function callTime(call) {
  const at = Date.parse(call?.request_started_at || call?.timestamp);
  return Number.isFinite(at) ? at : null;
}

const PROVIDERS = ['claude', 'codex', 'antigravity', 'cursor'];
export function providerBucket(value) {
  const key = String(value ?? '').trim().toLowerCase();
  return PROVIDERS.includes(key) ? key : 'other';
}

const zero = () => Object.fromEntries(ORIGINS.map((origin) => [origin, 0]));

/**
 * Calls → per-day, per-provider origin counts.
 *
 * sessionFor(call) → session id or null (recorded, or minted for Codex MCP).
 * promptsFor(provider, session) → ordered prompts, or null when none exist.
 * Days are UTC, as the rest of Internals.
 */
export function foldRecallOrigins({ calls, sessionFor, promptsFor, sinceMs, nowMs }) {
  const days = new Map();
  const totals = {};
  const basis = {};
  const startDay = Date.parse(`${new Date(sinceMs).toISOString().slice(0, 10)}T00:00:00Z`);
  const lastDay = Date.parse(`${new Date(nowMs).toISOString().slice(0, 10)}T00:00:00Z`);
  for (let ms = startDay; ms <= lastDay; ms += 86400000) days.set(new Date(ms).toISOString().slice(0, 10), {});

  for (const call of calls) {
    const at = callTime(call);
    if (at === null || at < sinceMs || at > nowMs) continue;
    const provider = providerBucket(call.provider);
    const session = sessionFor(call);
    const prompts = session ? promptsFor(provider, session) : null;
    const { origin, basis: why } = session || HOOK_PURPOSES.has(String(call.purpose || '').toLowerCase())
      ? classifyRecallCall({ purpose: call.purpose, at }, prompts)
      : { origin: 'unknown', basis: 'no_session' };
    const day = new Date(at).toISOString().slice(0, 10);
    const bucket = days.get(day);
    if (!bucket) continue;
    bucket[provider] ||= zero();
    bucket[provider][origin]++;
    totals[provider] ||= zero();
    totals[provider][origin]++;
    basis[provider] ||= {};
    basis[provider][why] = (basis[provider][why] || 0) + 1;
  }
  const order = (a, b) => {
    const ia = PROVIDERS.indexOf(a); const ib = PROVIDERS.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  };
  const providers = Object.keys(totals).sort(order);
  return {
    providers,
    daily: [...days.entries()].map(([date, byProvider]) => ({
      date,
      providers: Object.fromEntries(providers.map((p) => [p, byProvider[p] || zero()])),
    })),
    totals,
    basis,
  };
}
