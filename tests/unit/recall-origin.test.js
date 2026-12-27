process.env.CARTOGRAPHER_SEMANTIC = '0';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {
  antigravityPromptLine,
  classifyRecallCall,
  codexPromptLine,
  claudePromptLine,
  hookLogPrompts,
  promptKind,
  scanSessionPrompts,
} from '../../scripts/recall-origin.js';
import { createRecallOriginSource } from '../../explorer/server/recall-origin.js';
import { createInternalsHandler } from '../../explorer/server/internals-route.js';

test('promptKind tells /remember, recall cues and other prompts apart', () => {
  assert.equal(promptKind('<command-message>remember</command-message>\n<command-name>/remember</command-name>\n<command-args>blur fix</command-args>'), 'remember');
  assert.equal(promptKind('<command-name>/session-cartographer:remember</command-name>'), 'remember');
  assert.equal(promptKind('/remember the shader decision'), 'remember');
  assert.equal(promptKind('$remember shader decision'), 'remember');
  assert.equal(promptKind("didn't we already fix the blur shader seam?"), 'cue');
  assert.equal(promptKind('deploy staging'), 'prompt');
  // Another slash command is the user's prompt, not a request to recall.
  assert.equal(promptKind('<command-name>/wrapup</command-name>'), 'prompt');
  // Tool envelopes and compaction summaries are not prompts at all.
  assert.equal(promptKind('<task-notification>agent done</task-notification>'), null);
  assert.equal(promptKind('This session is being continued from a previous conversation that ran out of context.'), null);
  assert.equal(promptKind('   '), null);
});

test('Claude lines: typed user rows only, never tool results or meta rows', () => {
  const row = (extra) => JSON.stringify({ type: 'user', timestamp: '2026-11-20T10:00:00Z', message: { role: 'user', content: 'deploy staging' }, ...extra });
  assert.deepEqual(claudePromptLine(row({})), { at: Date.parse('2026-11-20T10:00:00Z'), text: 'deploy staging' });
  assert.equal(claudePromptLine(row({ isMeta: true })), null);
  assert.equal(claudePromptLine(row({ isSidechain: true })), null);
  const toolResult = JSON.stringify({ type: 'user', timestamp: '2026-11-20T10:00:00Z', message: { content: [{ type: 'tool_result', content: 'call_id call-1' }] } });
  assert.equal(claudePromptLine(toolResult), null);
  assert.equal(claudePromptLine(JSON.stringify({ type: 'assistant', timestamp: '2026-11-20T10:00:00Z', message: { content: 'x' } })), null);
});

test('Codex lines: both rollout shapes, without the AGENTS.md preamble', () => {
  const legacy = JSON.stringify({ timestamp: '2026-11-20T10:00:00Z', type: 'event_msg', payload: { type: 'user_message', message: '$remember blur' } });
  assert.equal(codexPromptLine(legacy).text, '$remember blur');
  const desktop = JSON.stringify({ timestamp: '2026-11-20T10:00:00Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [
    { type: 'input_text', text: '# AGENTS.md instructions for /repo\n\nrules' },
    { type: 'input_text', text: '<environment_context><cwd>/repo</cwd></environment_context>' },
  ] } });
  // A thread's opening preamble carries no prompt, so it must not reset the turn.
  assert.equal(codexPromptLine(desktop), null);
  const typed = JSON.stringify({ timestamp: '2026-11-20T10:01:00Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'lets go' }] } });
  assert.equal(codexPromptLine(typed).text, 'lets go');
  const assistant = JSON.stringify({ timestamp: '2026-11-20T10:01:00Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] } });
  assert.equal(codexPromptLine(assistant), null);
});

test('Antigravity lines: typed USER_INPUT rows, prompt only, without harness metadata', () => {
  const row = (extra) => JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-01T10:00:00Z', ...extra });
  assert.deepEqual(
    antigravityPromptLine(row({ content: '<USER_REQUEST>\ndid we fix this?\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ncursor at a.js\n</ADDITIONAL_METADATA>' })),
    { at: Date.parse('2026-12-01T10:00:00Z'), text: 'did we fix this?' },
  );
  assert.equal(antigravityPromptLine(row({ source: 'SYSTEM', content: '<USER_REQUEST>x</USER_REQUEST>' })), null);
  assert.equal(antigravityPromptLine(JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'USER_INPUT' })), null);
  assert.equal(antigravityPromptLine(row({ content: '<ADDITIONAL_METADATA>only</ADDITIONAL_METADATA>' })), null);
});

test('a call belongs to the latest prompt before it', () => {
  const t0 = Date.parse('2026-11-20T10:00:00Z');
  const prompts = [
    { at: t0, kind: 'remember' },
    { at: t0 + 60_000, kind: 'prompt' },
    { at: t0 + 120_000, kind: 'cue' },
  ];
  assert.deepEqual(classifyRecallCall({ purpose: 'mcp', at: t0 + 5_000 }, prompts), { origin: 'asked', basis: 'remember' });
  // The next turn asked for something else: the agent chose this recall.
  assert.deepEqual(classifyRecallCall({ purpose: 'mcp', at: t0 + 90_000 }, prompts), { origin: 'agent', basis: 'prompt' });
  assert.deepEqual(classifyRecallCall({ purpose: 'remember', at: t0 + 130_000 }, prompts), { origin: 'asked', basis: 'cue' });
  // A call logged a moment before its prompt's stamp still belongs to that prompt.
  assert.deepEqual(classifyRecallCall({ purpose: 'mcp', at: t0 + 119_000 }, prompts), { origin: 'asked', basis: 'cue' });
  assert.deepEqual(classifyRecallCall({ purpose: 'mcp', at: t0 - 60_000 }, prompts), { origin: 'unknown', basis: 'no_prior_prompt' });
  assert.deepEqual(classifyRecallCall({ purpose: 'mcp', at: t0 }, null), { origin: 'unknown', basis: 'no_transcript' });
  // Hooks are hooks whatever the user typed.
  assert.deepEqual(classifyRecallCall({ purpose: 'prompt-cue', at: t0 + 5_000 }, prompts), { origin: 'hook', basis: 'purpose' });
  assert.deepEqual(classifyRecallCall({ purpose: 'focus', at: t0 + 5_000 }, null), { origin: 'hook', basis: 'purpose' });
});

test('hook-log prompts keep cue and slash-command rows apart from unread first prompts', () => {
  const prompts = hookLogPrompts([
    { session_id: 's', timestamp: '2026-11-20T10:00:03Z', reason: 'no_cue', cue: null },
    { session_id: 's', timestamp: '2026-11-20T10:00:01Z', reason: 'first_prompt', cue: null },
    { session_id: 's', timestamp: '2026-11-20T10:00:02Z', reason: 'slash_command', cue: null },
    { session_id: 's', timestamp: '2026-11-20T10:00:04Z', reason: 'injected', cue: 'did-we' },
    { session_id: '', timestamp: '2026-11-20T10:00:05Z', reason: 'no_cue' },
    { session_id: 'unknown', timestamp: '2026-11-20T10:00:05Z', reason: 'no_cue' },
  ]);
  assert.deepEqual([...prompts.keys()], ['s']);
  assert.deepEqual(prompts.get('s').map((p) => p.kind), ['unread', 'slash_command', 'prompt', 'cue']);
});

function writeJsonl(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
}

function corpus(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recall-origin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = Date.parse('2026-11-20T12:00:00Z');
  const iso = (minutes) => new Date(now - minutes * 60_000).toISOString();
  const claudeSession = 'c1aude00-0000-4000-8000-000000000001';
  const codexSession = '01a00000-0000-7000-8000-000000000002';
  const agySession = 'a9900000-0000-4000-8000-000000000003';
  const agyTranscriptSession = 'a9900000-0000-4000-8000-000000000004';

  writeJsonl(path.join(dir, 'claude', '-repo', `${claudeSession}.jsonl`), [
    { type: 'user', timestamp: iso(50), message: { content: '<command-message>remember</command-message>\n<command-name>/remember</command-name>' } },
    { type: 'user', timestamp: iso(48), message: { content: [{ type: 'tool_result', content: 'recall … · call_id call-c1' }] } },
    { type: 'user', timestamp: iso(30), message: { content: 'deploy staging' } },
  ]);
  const rollout = path.join(dir, 'codex', '2026', '11', '20', `rollout-2026-11-20T10-00-00-${codexSession}.jsonl`);
  writeJsonl(rollout, [
    { timestamp: iso(55), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for /repo' }] } },
    { timestamp: iso(54), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'pull the search console numbers' }] } },
  ]);

  // Antigravity brain transcript: the prompt sits inside <USER_REQUEST>.
  const agyTranscript = path.join(dir, 'brain', agyTranscriptSession, '.system_generated', 'logs', 'transcript.jsonl');
  writeJsonl(agyTranscript, [
    { step_index: '0', source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: iso(40), content: '<USER_REQUEST>\n/remember turbo latency\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nopen file: a.js\n</ADDITIONAL_METADATA>' },
    { step_index: '5', source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: iso(15), content: '<USER_REQUEST>\nfix the android build\n</USER_REQUEST>' },
  ]);

  writeJsonl(path.join(dir, 'search-calls.jsonl'), [
    // Claude: one asked (/remember turn), one agent (deploy turn), one hook.
    { timestamp: iso(49), call_id: 'call-c1', purpose: 'mcp', provider: 'claude', session_id: claudeSession },
    { timestamp: iso(29), call_id: 'call-c2', purpose: 'mcp', provider: 'claude', session_id: claudeSession },
    { timestamp: iso(28), call_id: 'call-c3', purpose: 'prompt-cue', provider: 'claude', session_id: claudeSession },
    // Codex MCP: no session on the record. One minted in exactly one rollout,
    // one minted in two (ambiguous), one minted nowhere.
    { timestamp: iso(53), call_id: 'call-x1', purpose: 'mcp', provider: 'codex', session_id: '' },
    { timestamp: iso(52), call_id: 'call-x2', purpose: 'mcp', provider: 'codex', session_id: '' },
    { timestamp: iso(51), call_id: 'call-x3', purpose: 'mcp', provider: 'codex', session_id: '' },
    // Antigravity: prompts known only from the hook log.
    { timestamp: iso(20), call_id: 'call-a1', purpose: 'mcp', provider: 'antigravity', session_id: agySession },
    { timestamp: iso(10), call_id: 'call-a2', purpose: 'mcp', provider: 'antigravity', session_id: agySession },
    // Antigravity MCP: no session on the record; its transcript minted the id.
    { timestamp: iso(39), call_id: 'call-g1', purpose: 'mcp', provider: 'antigravity', session_id: '' },
    { timestamp: iso(14), call_id: 'call-g2', purpose: 'mcp', provider: 'antigravity', session_id: '' },
    // A native Grok tool result proves the session even without prompt evidence.
    { timestamp: iso(12), call_id: 'call-grok', purpose: 'mcp', provider: 'cursor', session_id: '' },
    // Another caller, and one call outside the 7-day window.
    { timestamp: iso(5), call_id: 'call-f1', purpose: 'feed', provider: 'feed', session_id: '' },
    { timestamp: new Date(now - 9 * 86400000).toISOString(), call_id: 'call-old', purpose: 'mcp', provider: 'claude', session_id: claudeSession },
  ]);
  writeJsonl(path.join(dir, 'trial.jsonl'), [
    { timestamp: iso(21), session_id: agySession, provider: 'antigravity', reason: 'slash_command', cue: null },
    { timestamp: iso(11), session_id: agySession, provider: 'antigravity', reason: 'no_cue', cue: null },
  ]);

  const minted = new Map([
    ['call-x1', new Set([codexSession])],
    ['call-grok', new Set(['grok-session'])],
    ['call-x2', new Set([codexSession, '01a00000-0000-7000-8000-000000000009'])],
    ['call-g1', new Set([agyTranscriptSession])],
    ['call-g2', new Set([agyTranscriptSession])],
  ]);
  const evidenceCalls = [];
  const callEvidence = { async since(since) { evidenceCalls.push(since); return { status: 'complete', evidence: { minted }, rollouts: 1, pending: 0 }; } };
  return {
    now,
    evidenceCalls,
    options: {
      paths: { searchCalls: path.join(dir, 'search-calls.jsonl'), promptTrial: path.join(dir, 'trial.jsonl'), claudeProjects: path.join(dir, 'claude') },
      callEvidence,
      listRollouts: () => [{ file: rollout, session_id: codexSession }],
      listAntigravity: () => [{ file: agyTranscript, session_id: agyTranscriptSession }],
      // Inline scan: same reader the workers run, without spawning threads.
      scan: async (entries) => Promise.all(entries.map((entry) => scanSessionPrompts(entry.file, entry.provider))),
      now: () => now,
    },
  };
}

test('origin source attributes every in-window call exactly once, per provider', async (t) => {
  const { options, evidenceCalls, now } = corpus(t);
  const snap = await createRecallOriginSource(options).snapshot('7d');
  assert.equal(snap.status, 'complete');
  assert.deepEqual(snap.totals.claude, { asked: 1, agent: 1, hook: 1, unknown: 0 });
  // Only the uniquely minted call gets a session; ambiguity is not attribution.
  assert.deepEqual(snap.totals.codex, { asked: 0, agent: 1, hook: 0, unknown: 2 });
  assert.equal(snap.basis.codex.no_session, 2);
  // Two from the hook log (slash command, plain prompt), two sessionless
  // calls placed by the transcript that minted them (/remember, plain prompt).
  assert.deepEqual(snap.totals.antigravity, { asked: 2, agent: 2, hook: 0, unknown: 0 });
  assert.equal(snap.basis.antigravity.remember, 1);
  assert.equal(snap.basis.antigravity.slash_command, 1);
  assert.deepEqual(snap.totals.other, { asked: 0, agent: 0, hook: 0, unknown: 1 });
  assert.equal(snap.totals.cursor.unknown, 1);
  assert.equal(snap.basis.cursor.no_session, undefined);
  assert.deepEqual(snap.providers, ['claude', 'codex', 'antigravity', 'cursor', 'other']);

  // Independent count: every in-window call lands in exactly one cell, and the
  // out-of-window call in none.
  const cells = Object.values(snap.totals).flatMap((origins) => Object.values(origins));
  assert.equal(cells.reduce((sum, n) => sum + n, 0), 12);
  assert.equal(snap.coverage.calls, 12);
  const daily = snap.daily.flatMap((day) => Object.values(day.providers).flatMap((origins) => Object.values(origins)));
  assert.equal(daily.reduce((sum, n) => sum + n, 0), 12);
  assert.equal(snap.daily.at(-1).date, new Date(now).toISOString().slice(0, 10));
  assert.equal(snap.coverage.transcripts, 3);
  assert.ok(evidenceCalls[0] < now - 7 * 86400000, 'evidence is read from before the window opens');
});

test('origin source answers "scanning" rather than partial counts', async (t) => {
  const { options } = corpus(t);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const source = createRecallOriginSource({
    ...options,
    budgetMs: 20,
    now: Date.now,
    scan: async (entries) => { await gate; return options.scan(entries); },
  });
  const first = await source.snapshot('all');
  assert.equal(first.status, 'scanning');
  assert.equal(first.stage, 'transcripts');
  assert.equal(first.totals, undefined);
  release();
  let snap;
  for (let i = 0; i < 20 && snap?.status !== 'complete'; i++) snap = await source.snapshot('all');
  assert.equal(snap.status, 'complete');
  assert.equal(snap.coverage.calls, 13);
});

test('origin source reports unreadable transcripts instead of dropping them', async (t) => {
  const { options } = corpus(t);
  const snap = await createRecallOriginSource({
    ...options,
    scan: async (entries) => entries.map((entry) => ({ file: entry.file, provider: entry.provider, readable: false, reason: 'zstd', prompts: [], minted: [] })),
  }).snapshot('7d');
  assert.equal(snap.coverage.unreadableTranscripts, 3);
  assert.deepEqual(snap.totals.claude, { asked: 0, agent: 0, hook: 1, unknown: 2 });
  assert.equal(snap.basis.claude.no_transcript, 2);
  // An unreadable Antigravity transcript is a gap, not a fallback to nothing:
  // its sessionless calls stay unknown.
  assert.equal(snap.totals.antigravity.unknown, 2);
});

test('/api/internals/origins serves the source and validates the window', async (t) => {
  const seen = [];
  const handler = createInternalsHandler({
    paths: {},
    getSnapshot: async () => { throw new Error('main snapshot must not run for origins'); },
    getOrigins: () => ({ async snapshot(window) { seen.push(window); return { status: 'scanning', stage: 'transcripts', pending: 3, total: 5 }; } }),
  });
  const server = http.createServer((req, res) => handler(req, res, () => { res.writeHead(404); res.end(); }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  const url = (query) => `http://127.0.0.1:${server.address().port}/api/internals/origins${query}`;
  const response = await fetch(url('?window=7d'));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'scanning', stage: 'transcripts', pending: 3, total: 5 });
  assert.deepEqual(seen, ['7d']);
  assert.equal((await fetch(url('?window=90d'))).status, 400);
  assert.equal((await fetch(url(''), { method: 'POST' })).status, 405);
  assert.deepEqual(seen, ['7d']);
});
