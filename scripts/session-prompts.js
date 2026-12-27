#!/usr/bin/env node
/**
 * session-prompts.js — the messages the user typed in one session, in order.
 *
 *   node scripts/session-prompts.js                      this session (from the env)
 *   node scripts/session-prompts.js --session <id>
 *   node scripts/session-prompts.js --transcript <path>
 *   node scripts/session-prompts.js --json
 *
 * /wrapup reads this to account for each piece of the user's feedback: where it
 * landed (a roadmap item's asked or notes, a memory file, a repo doc, a commit)
 * or that it landed nowhere. Recollection drops feedback in long, parallel
 * sessions (2026-11-20: icon feedback lost in a burst, a board default shipped as
 * the icon), so the list comes from the transcript, not from memory.
 *
 * Read from a Claude transcript: plain user entries (a slash command becomes
 * "/name args"), and messages sent mid-turn, which Claude Code stores as
 * queued_command attachments marked human. From a Codex rollout: user_message
 * events. From Antigravity, explicit USER_INPUT prompts without host metadata.
 * From a Cursor JSONL: `role: "user"` rows that carry `<user_query>`.
 * Tool results, meta entries, harness notices and Codex's injected
 * context are left out.
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readTranscriptText } from './transcript-file.js';
import { antigravityPromptLine } from './recall-origin.js';
import { firstResolved } from './sentinels.js';
import { stripCursorUserEnvelope } from './cursor-source.js';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

// Text a harness writes into a user entry; never something the user typed.
const HARNESS = /^\s*(<local-command-|<task-notification|<system-reminder|<environment_context|<user_instructions|<turn_aborted|\[Request interrupted|Caveat: The messages below|# AGENTS\.md|# Context from my IDE)/;

function tag(text, name) {
  const m = text.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
  return m ? m[1].trim() : null;
}

/** A user entry's own text, or null when it carries none. */
function claudeText(content) {
  let text;
  if (typeof content === 'string') text = content;
  else if (Array.isArray(content)) {
    if (content.some((b) => b?.type === 'tool_result')) return null;
    text = content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n');
  } else return null;
  const command = tag(text, 'command-name');
  if (command) {
    const args = tag(text, 'command-args');
    return args ? `${command} ${args}` : command;
  }
  return text;
}

/** Cursor stores the typed prompt inside `<user_query>`; other user rows are harness. */
function cursorText(content) {
  let text;
  if (typeof content === 'string') text = content;
  else if (Array.isArray(content)) {
    text = content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n');
  } else return null;
  if (!text.includes('<user_query>')) return null;
  return stripCursorUserEnvelope(text);
}

export function extractPrompts(raw) {
  const prompts = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    let text = null; let midTurn = false;
    let at = row.timestamp || row.attachment?.timestamp || null;
    if (row.type === 'USER_INPUT') {
      const prompt = antigravityPromptLine(line);
      if (!prompt) continue;
      at = new Date(prompt.at).toISOString();
      text = prompt.text;
    } else if (row.type === 'user' && !row.isMeta && !row.isSidechain && row.message) {
      text = claudeText(row.message.content);
    } else if (row.type === 'attachment' && row.attachment?.type === 'queued_command'
      && row.attachment.origin?.kind === 'human' && typeof row.attachment.prompt === 'string') {
      text = row.attachment.prompt; midTurn = true;
    } else if (row.type === 'event_msg' && row.payload?.type === 'user_message' && typeof row.payload.message === 'string') {
      text = row.payload.message;
    } else if (row.role === 'user' && row.message) {
      text = cursorText(row.message.content);
    }
    if (!text || !text.trim() || HARNESS.test(text)) continue;
    prompts.push({ at, midTurn, text: text.trim() });
  }
  return prompts;
}

function resolveTranscript(session) {
  return execFileSync('bash', [path.join(SCRIPT_DIR, 'resolve-transcript.sh'), session], { encoding: 'utf8' }).trim().split('\n')[0];
}

function clip(text, max) {
  const flat = text.replace(/\s+/g, ' ');
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function main(argv) {
  let session = firstResolved([
    process.env.CARTOGRAPHER_SESSION_ID, process.env.CLAUDE_SESSION_ID, process.env.CLAUDE_CODE_SESSION_ID,
    process.env.CODEX_SESSION_ID, process.env.ANTIGRAVITY_CONVERSATION_ID, process.env.CURSOR_CONVERSATION_ID,
  ], '');
  let transcript = ''; let json = false; let width = 240;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--session') session = argv[++i] || '';
    else if (a === '--transcript') transcript = argv[++i] || '';
    else if (a === '--json') json = true;
    else if (a === '--width') width = Number(argv[++i]);
    else if (a === '-h' || a === '--help') { console.log('usage: session-prompts.js [--session <id> | --transcript <path>] [--json] [--width <n>]'); return 0; }
    else { console.error(`unknown argument: ${a}`); return 2; }
  }
  if (!Number.isFinite(width) || width < 20) { console.error('--width must be a number of at least 20'); return 2; }
  if (!transcript) {
    if (!session) { console.error('no session: pass --session <id> or --transcript <path>'); return 2; }
    try { transcript = resolveTranscript(session); } catch { transcript = ''; }
    if (!transcript) { console.error(`no transcript found for session ${session}`); return 1; }
  }
  const prompts = extractPrompts(readTranscriptText(transcript));
  if (json) { console.log(JSON.stringify({ transcript, prompts }, null, 2)); return 0; }
  // Zero prompts from a transcript that exists is a parse failure until shown otherwise.
  if (!prompts.length) { console.error(`no user messages found in ${transcript}; the transcript format may have changed`); return 1; }
  prompts.forEach((p, i) => {
    const time = p.at ? new Date(p.at).toTimeString().slice(0, 5) : '--:--';
    console.log(`${String(i + 1).padStart(3)}  ${time}${p.midTurn ? ' mid' : '    '}  ${clip(p.text, width)}`);
  });
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
