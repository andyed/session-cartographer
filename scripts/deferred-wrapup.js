#!/usr/bin/env node
// Read a closed conversation in a fresh thread. Selection is deterministic.
// The calling agent authors the note. Evidence is private, untrusted data.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { commitParts, git } from './digest-parts.js';
import { firstResolved, isResolved } from './sentinels.js';
import { codexPromptLine } from './recall-origin.js';
import { extractPrompts } from './session-prompts.js';
import { isNonPromptNoise } from './classify-prompt-intent.js';
import { claudeRoot, providerFor } from './context-cost.js';
import { antigravityTranscriptRoots, listCodexRollouts } from './codex-call-evidence.js';
import { transcriptStream } from './transcript-file.js';
import { isWrapup, windowEndOf } from './wrapup-window.js';

const standalone = /^(?:please +)?(?:\/|\$|\[\$)?(?:session-cartographer:)?wrap[- ]?up(?:\]\(.*?\))?[.! ]*$/i;
const validId = id => typeof id === 'string' && isResolved(id) && /^[\w-]{1,128}$/.test(id);
const iso = ms => new Date(ms).toISOString();

function locate(id, env) {
  const home = os.homedir();
  const root = claudeRoot(env, home);
  const files = antigravityTranscriptRoots(env, home).map(dir =>
    path.join(dir, id, '.system_generated', 'logs', 'transcript.jsonl'));
  if (fs.existsSync(root)) {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory()) files.push(path.join(root, entry.name, id + '.jsonl'));
    }
  }
  for (const row of listCodexRollouts({ env, home })) {
    if (row.session_id === id) files.push(row.file);
  }
  const matches = [...new Set(files)].filter(file => fs.existsSync(file) && fs.lstatSync(file).isFile()
    && !(file.endsWith('.zst') && files.includes(file.slice(0, -4))));
  if (matches.length !== 1) throw Error('Expected one source transcript, found ' + matches.length);
  const file = matches[0];
  const provider = providerFor(file, id, env, home);
  if (!provider) throw Error('Untrusted transcript path');
  return { file, provider };
}

async function* rows(file, needle) {
  const lines = readline.createInterface({ input: transcriptStream(file), crlfDelay: Infinity });
  let n = 0;
  for await (const line of lines) {
    n++;
    if ((needle && !line.includes(needle)) || !line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { throw Error('Malformed JSON in ' + path.basename(file) + ':' + n); }
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw Error('Invalid record at line ' + n);
    yield { n, row };
  }
}

function message(row, provider) {
  if (row.isCompactSummary || row.isSidechain || row.isMeta) return;
  if (provider === 'codex' && row.type === 'response_item' && row.payload?.role === 'user') {
    return codexPromptLine(JSON.stringify(row))?.text.replace(/^# Files mentioned by the user:[\s\S]*?## My request:\s*/i, '');
  }
  if (['user', 'attachment', 'USER_INPUT'].includes(row.type) || row.payload?.type === 'user_message') {
    return extractPrompts(JSON.stringify(row))[0]?.text;
  }
}

function response(row, provider) {
  if (provider === 'antigravity' && row.type === 'PLANNER_RESPONSE') return row.content;
  const msg = provider === 'codex' && row.type === 'response_item' && row.payload?.role === 'assistant'
    && row.payload.type === 'message' && row.payload.phase !== 'commentary' ? row.payload
    : provider === 'claude' && row.type === 'assistant' && !row.isSidechain ? row.message : null;
  if (Array.isArray(msg?.content)) {
    return msg.content.filter(b => ['text', 'output_text'].includes(b.type)).map(b => b.text).join(' ');
  }
}

function clean(text) {
  return text.replace(/<oai-mem-citation>[\s\S]*?<\/oai-mem-citation>/gi, '')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*/gi, '[redacted]')
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{12,}/gi, '[redacted]')
    .replace(/\b(?:bearer\s+|(?:password|token|api[_-]?key|secret)\s*[:=]\s*)\S+/gi, '[redacted]')
    .replace(/\s+/g, ' ').trim();
}

async function conversation(file, provider, id) {
  const turns = [];
  for await (const { row, n } of rows(file)) {
    if ((row.type === 'session_meta' && row.payload?.id && row.payload.id !== id)
      || (provider === 'claude' && row.sessionId && row.sessionId !== id && !row.isSidechain)) {
      throw Error('Source session mismatch');
    }
    const prompt = message(row, provider);
    if (prompt && isNonPromptNoise(prompt.trim().toLowerCase())) continue;
    const raw = prompt || response(row, provider);
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const at = Date.parse(row.timestamp ?? row.created_at ?? row.attachment?.timestamp);
    if (!Number.isFinite(at)) throw Error('Undated message at line ' + n);
    const text = clean(raw);
    const last = turns.at(-1);
    // Codex may log the same prompt as both a message and an event.
    if (prompt && last?.user && last.text === text && Math.abs(at - last.at) < 5000) continue;
    turns.push({ n, at, user: Boolean(prompt), text });
  }
  return turns;
}

function clip(text, length) {
  if (text.length <= length) return text;
  const tail = Math.floor(length / 3);
  return text.slice(0, length - tail - 3) + ' … ' + text.slice(-tail);
}

// A correction and the reply that acted on it can be far from the last turn.
// Match user language separately so a quoted assistant claim never becomes a
// decision by the user. Scores only control selection, never verification.
const correction = /\b(?:no|not|never|wrong|instead|don['’]?t|stop|keep|only|prefer|actually|rather|remove|drop|undo|revert|shorten|compress|cut|replace|change|fix|hold (?:on|up)|avoid|without|too (?:short|long|slow|fast|big|small))\b/i;
const outcome = /\b(?:merged|pushed|deployed|released|shipped|landed|published|verified|confirmed|passed|failed|blocked|fixed|resolved|corrected|completed|finished|staged|rolled back|found it|now live|(?:is|are|both) live)\b/i;
const receipt = /\b(?=[a-f0-9]*\d)[a-f0-9]{7,40}\b/i;
const handoff = /\b(?:staging|production|remaining|unresolved|still open|pending|waiting (?:on|for)|no (?:\w+ )?remote|local repo|local branch|not yet|unverified|untested)\b/i;

function signals(text) {
  return 4 * outcome.test(text) + 3 * receipt.test(text) + 2 * handoff.test(text)
    + 3 * /\b(?:built|is done|complete|reverted|removed|corrected|checked live|on main)\b/i.test(text);
}

function priority(turns) {
  let request;
  const ranked = [];
  for (const [i, t] of turns.entries()) {
    if (t.user) { request = t; continue; }
    const end = !turns[i + 1] || turns[i + 1].user;
    const intro = t.text.slice(0, 180);
    // Prefer the last answer to each request over interim progress, including
    // short receipts. A specific recovery can supersede a long failed search.
    const recovery = /\b(?:found it|resolved|figured it out|now works|fixed it|my mistake|i was wrong|turns out)\b/i.test(intro);
    const interim = /\b(?:batch|batches|still running|in progress|i['’]ll check)\b/i.test(intro);
    const score = signals(t.text) - (interim ? 4 : 0) + (/\bis done\b/i.test(intro) ? 5 : 0) + (outcome.test(intro) ? 3 : 0)
      + (recovery ? 10 : 0) + (i >= turns.length - 2 ? 12 : 0)
      + (end ? 3 : 0) + (end && correction.test(request?.text || '') ? 12 : 0)
      + (t.text.length >= 400 ? 1 : 0);
    ranked.push({ t, score: i === turns.length - 1 ? Infinity : score });
  }
  return ranked.sort((a, b) => b.score - a.score || b.t.n - a.t.n);
}

// Preserve whole statements from the middle of long messages. Mark every
// omission so a clipped passage cannot read like one continuous statement.
function focus(t, limit) {
  if (t.text.length <= limit) return t.text;
  const parts = t.text.split(/(?<=[.!?])\s+|\s+(?=- \*\*)/);
  if (parts.length < 3) return clip(t.text, limit);
  const choices = parts.map((s, i) => ({ i, s, score: (i === 0 ? 14 : 0)
    + (t.user ? Number(correction.test(s)) * 10 : signals(s)) + (i === parts.length - 1 ? 1 : 0) }));
  let remaining = limit - 2;
  const chosen = [];
  for (const part of choices.sort((a, b) => b.score - a.score || a.i - b.i)) {
    if (part.s.length + 3 > remaining) {
      if (!chosen.length) {
        const intro = clip(part.s, Math.floor(limit / 3));
        chosen.push({ ...part, s: intro });
        remaining -= intro.length + 3;
      }
      continue;
    }
    chosen.push(part);
    remaining -= part.s.length + 3;
  }
  chosen.sort((a, b) => a.i - b.i);
  return chosen.map(({ s, i }, k) => (k === 0 ? '' : chosen[k - 1].i === i - 1 ? ' ' : ' … ') + s).join('')
    + (chosen.at(-1).i < parts.length - 1 ? ' …' : '');
}

// Allocate a fixed character budget, recycling unused space from short turns.
function allocate(items, budget) {
  const result = [];
  let weight = items.reduce((n, item) => n + item.weight, 0);
  for (const { t, weight: w } of items.sort((a, b) => a.t.text.length / a.weight - b.t.text.length / b.weight)) {
    const text = focus(t, Math.floor(budget * w / weight));
    result.push({ line: t.n, role: t.user ? 'user' : 'assistant', text, clipped: text !== t.text });
    budget -= text.length;
    weight -= w;
  }
  return result;
}

function excerpts(turns) {
  const users = turns.filter(t => t.user);
  // Remove local session links before scoring so UUIDs never look like commit receipts.
  const replies = priority(turns.map(t => t.user ? t :
    { ...t, text: t.text.replace(/\]\(#local_[\w-]+\)/g, ']') }));
  const requests = users.map((t, i) => ({ t, weight: correction.test(t.text) ? 2 : 1,
    score: i === 0 || i === users.length - 1 ? 3 : correction.test(t.text) ? 2 : 1 }))
    .sort((a, b) => b.score - a.score || b.t.n - a.t.n).slice(0, 32);
  const samples = replies.slice(0, 16).map(({ t, score }) => ({
    t, weight: (t.text.match(/\b[0-9a-f]{7,40}\b/g) || []).length >= 2 ? 3 : score >= 16 ? 2 : 1,
  }));
  const messages = [...allocate(requests, 5760), ...allocate(samples, 10400)].sort((a, b) => a.line - b.line);
  return { messages, omitted: { prompts: users.length - requests.length, responses: replies.length - samples.length } };
}

async function sessionRows(file, id) {
  const out = [];
  for (const source of [file, file + '.spool']) {
    if (!fs.existsSync(source)) continue;
    for await (const { row } of rows(source, id)) {
      if (firstResolved([row.session_id, row.session]) === id) out.push(row);
    }
  }
  return out;
}

export async function prepare({ session, replay, repo }, env = process.env, onBoundary) {
  if (replay && repo) throw Error('Replay cannot use live state');
  if (Boolean(session) === Boolean(replay) || !validId(session || replay)) throw Error('Supply one explicit id');
  const dev = env.CARTOGRAPHER_DEV_DIR || path.join(os.homedir(), 'Documents/dev');
  const milestones = env.CARTOGRAPHER_MILESTONES || path.join(dev, 'session-milestones.jsonl');
  const changelog = env.CARTOGRAPHER_CHANGELOG || path.join(dev, 'changelog.jsonl');
  let target;
  if (replay) {
    for await (const { row } of rows(milestones, replay)) {
      if (row.event_id !== replay || !isWrapup(row)) continue;
      // A spool drain can deliver the same event twice. Conflicting
      // source coordinates are still ambiguous and must never be guessed.
      if (target && (target.session !== row.session_id || target.at !== Date.parse(row.timestamp))) {
        throw Error('Ambiguous replay event');
      }
      target = { session: row.session_id, at: Date.parse(row.timestamp) };
    }
    if (!validId(target?.session) || !Number.isFinite(target.at)) throw Error('Missing replay source');
    session = target.session;
  }
  const { file, provider } = locate(session, env);
  const before = fs.statSync(file);
  let turns = await conversation(file, provider, session);
  const after = fs.statSync(file);
  if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino) {
    throw Error('Transcript changed during preview');
  }
  let until = Infinity;
  if (replay) {
    const boundaries = turns.filter(t => t.user && standalone.test(t.text)
      && t.at <= target.at && target.at - t.at < 1800000);
    if (boundaries.length !== 1) throw Error('Expected one standalone wrapup prompt, found ' + boundaries.length);
    if (turns.some(t => t.user && t.n > boundaries[0].n && t.at <= target.at)) {
      throw Error('Additional prompt before wrapup was recorded');
    }
    until = boundaries[0].at;
    // Metering stays outside the blinded packet. Never include the answer,
    // reference metadata or later messages in evidence sent to the drafter.
    onBoundary?.({ line: boundaries[0].n, at: until, write: target.at,
      next: turns.find(t => t.user && t.n > boundaries[0].n)?.n ?? Infinity });
    turns = turns.filter(t => t.n < boundaries[0].n && t.at < until);
  }
  const events = [...await sessionRows(milestones, session), ...await sessionRows(changelog, session)];
  const previous = events.filter(e => isWrapup(e) && e.event_id !== replay && Date.parse(e.timestamp) < until);
  const since = previous.reduce((latest, e) => Math.max(latest, windowEndOf(e).ms), 0);
  turns = turns.filter(t => t.at > since);
  const first = turns.findIndex(t => t.user && !standalone.test(t.text));
  if (first < 0) throw Error('No uncovered user request');
  turns = turns.slice(first);
  if (turns.some(t => t.user && standalone.test(t.text))) throw Error('Unresolved wrapup boundary');
  if (!turns.some(t => !t.user)) throw Error('No response evidence');
  const end = turns.reduce((latest, t) => Math.max(latest, t.at), 0);
  const work = events.filter(e => Date.parse(e.timestamp) > since && Date.parse(e.timestamp) <= end && !isWrapup(e));
  const byHash = new Map();
  for (const e of work) {
    if (e.type !== 'git_commit') continue;
    const parsed = commitParts(e.summary);
    const hash = parsed?.sha || e.commit_hash;
    if (!/^[0-9a-f]{6,64}$/i.test(hash)) continue;
    byHash.set(hash, { hash, project: e.project, at: Date.parse(e.timestamp),
      subject: clip(clean(parsed?.subject || String(e.summary || '').split(' | files:')[0]), 180) });
  }
  const commits = [...byHash.values()].sort((a, b) => a.at - b.at);
  const picked = commits.length <= 16 ? commits : [commits[0], ...commits.slice(-15)];
  const { messages, omitted } = excerpts(turns);
  omitted.commits = commits.length - picked.length;
  const projects = [...new Set(work.map(e => e.project).filter(p => typeof p === 'string' && isResolved(p)))];
  if (projects.length > 20) omitted.projects = projects.length - 20;
  const packet = {
    mode: replay ? 'replay' : 'preview', session_id: session, provider, transcript_path: file,
    window: { start: iso(since || turns[0].at), end: iso(end) }, projects: projects.slice(0, 20), omitted, messages,
    commits: picked.map(({ hash, project, subject }) => ({ hash, project, subject })),
  };
  const hash = createHash('sha256');
  if (!replay) {
    packet.source_truncated = turns.some(t => /<truncated [0-9]+ bytes>/i.test(t.text));
    if (repo) packet.checkout = currentState(repo, packet);
    // Include excluded rows in stale-preview detection without sending their contents.
    hash.update(JSON.stringify([after.ino, after.size, after.mtimeMs]));
    for (const turn of turns) hash.update(JSON.stringify(turn));
  }
  return { ...packet, fingerprint: hash.update(JSON.stringify(packet)).digest('hex') };
}

// A delayed handoff needs a separate check of today's state. Only inspect
// a repo explicitly selected by the caller, never a path from a transcript.
function currentState(repo, packet) {
  const common = git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const project = path.basename(path.dirname(common));
  const branch = git(repo, ['branch', '--show-current']) || null;
  const head = git(repo, ['rev-parse', 'HEAD']);
  const ids = new Set(packet.commits.filter(c => c.project === project).map(c => c.hash));
  for (const m of packet.messages.slice().reverse()) {
    for (const match of m.text.matchAll(/\b[0-9a-f]{7,40}\b/g)) {
      if (ids.size < 14 && /[a-f]/.test(match[0])) ids.add(match[0]);
    }
  }
  const commits = [];
  for (const id of ids) {
    let hash;
    try { hash = git(repo, ['rev-parse', '--verify', id + '^{commit}']); } catch { continue; }
    if (commits.some(c => c.hash === hash)) continue;
    const refs = git(repo, ['for-each-ref', '--contains', hash, '--format=%(refname:short)',
      'refs/heads', 'refs/remotes']).split('\n').filter(Boolean);
    const priority = new Set([branch, 'main', 'master', 'origin/main', 'origin/master']);
    refs.sort((a, b) => Number(priority.has(b)) - Number(priority.has(a)));
    const ancestor = spawnSync('git', ['-C', repo, 'merge-base', '--is-ancestor', hash, head]);
    if (ancestor.status !== 0 && ancestor.status !== 1) throw Error('Cannot check commit ancestry');
    commits.push({ hash, in_head: ancestor.status === 0, refs: refs.slice(0, 6), more_refs: Math.max(0, refs.length - 6) });
  }
  return { project, branch, head, commits, linked: packet.projects.includes(project) || commits.length > 0 };
}

const listFields = ['decisions', 'unresolved', 'gotchas', 'open_questions', 'roadmap_items', 'prs'];
export function reviewedEvent(packet, draft) {
  if (packet.mode !== 'preview' || !packet.checkout?.linked || !packet.fingerprint
    || draft?.fingerprint !== packet.fingerprint) throw Error('Missing, unrelated or stale preview');
  if (packet.messages.at(-1)?.role !== 'assistant') throw Error('Session ends with an unanswered prompt');
  if (!Array.isArray(draft.lines) || !draft.lines.length || draft.lines.length > packet.messages.length ||
    !draft.lines.every(n => packet.messages.some(m => m.line === n))) throw Error('Cite visible source lines');
  const single = (s, max) => typeof s === 'string' && s.trim() && s.length <= max && clean(s) === s
    && !s.includes('[redacted]');
  if (!single(draft.description, 2400) || !single(draft.state_check, 600)
    || (draft.key_insight && !single(draft.key_insight, 400))) throw Error('Review description and state_check');
  const lists = {};
  for (const key of listFields) {
    const items = draft[key] ?? [];
    if (!Array.isArray(items) || items.length > 12 || !items.every(s => single(s, 400))) throw Error('Invalid ' + key);
    lists[key] = items;
  }
  // Only the reviewed synthesis crosses into memory. Source text and current
  // checkout metadata never become a claim about the historical branch.
  return {
    event_id: 'evt-' + BigInt('0x' + packet.fingerprint).toString(36).padStart(12, '0').slice(-12), timestamp: new Date().toISOString(),
    milestone: 'session_wrapup', event: 'Wrapup', provider: packet.provider,
    session_id: packet.session_id, transcript_path: packet.transcript_path,
    project: packet.checkout.project, window: packet.window, summary: draft.description,
    description: draft.description, ...lists, key_insight: draft.key_insight || '',
    deferred: { fingerprint: packet.fingerprint, lines: draft.lines, reviewed_head: packet.checkout.head,
      state_check: draft.state_check, omitted: packet.omitted },
  };
}

async function main(args) {
  const [mode, id, option, repo, action] = args;
  if (!(args.length === 2 && ['--session', '--replay'].includes(mode))
    && !(mode === '--session' && option === '--repo' && repo &&
      (args.length === 4 || (args.length === 5 && action === '--save-reviewed')))) {
    throw Error('Usage: deferred-wrapup.js --session ID [--repo PATH [--save-reviewed]] | --replay EVENT_ID');
  }
  // Read the reviewed input before re-checking the source, even with a slow pipe.
  let draft;
  if (action) {
    try { draft = JSON.parse(fs.readFileSync(0, 'utf8')); }
    catch { throw Error('Expected one reviewed JSON object on stdin'); }
  }
  const packet = await prepare(mode === '--session' ? { session: id, repo } : { replay: id });
  if (!action) return console.log(JSON.stringify(packet, null, 2));
  const event = reviewedEvent(packet, draft);
  const writer = path.join(path.dirname(fileURLToPath(import.meta.url)), 'record-wrapup.sh');
  const result = spawnSync('bash', [writer], { input: JSON.stringify(event), stdio: ['pipe', 'inherit', 'inherit'] });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
