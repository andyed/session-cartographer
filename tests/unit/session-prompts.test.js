/**
 * tests/unit/session-prompts.test.js
 *
 * /wrapup accounts for the user's feedback from this list, so a message missing
 * from it is feedback nobody checks. Each row below is a shape that either must
 * appear (a plain prompt, a slash command's arguments, a mid-turn message, a
 * Codex prompt) or must not (a tool result, a meta entry, a harness notice, a
 * sidechain, an agent-originated queued command, Codex's injected context).
 *
 * Run with: node --test tests/unit/session-prompts.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { OFFLINE_INDEX_ENV } from './helpers/offline-index.js';

Object.assign(process.env, { ...OFFLINE_INDEX_ENV, CARTOGRAPHER_SEMANTIC: '0' });
const { extractPrompts } = await import('../../scripts/session-prompts.js');

const rows = [
  { type: 'user', timestamp: '2026-12-17T12:00:00Z', message: { content: '<command-message>remember</command-message>\n<command-name>/remember</command-name>\n<command-args>el nino surfer timeline</command-args>' } },
  { type: 'user', timestamp: '2026-12-17T12:01:00Z', message: { content: [{ type: 'tool_result', content: 'ok' }] } },
  { type: 'user', isMeta: true, timestamp: '2026-12-17T12:02:00Z', message: { content: [{ type: 'text', text: 'skill body' }] } },
  { type: 'user', timestamp: '2026-12-17T12:03:00Z', message: { content: 'Fold into release-owner' } },
  { type: 'attachment', attachment: { type: 'queued_command', prompt: 'backlog 3', origin: { kind: 'human' }, timestamp: '2026-12-17T12:04:00Z' } },
  { type: 'attachment', attachment: { type: 'queued_command', prompt: 'agent relay', origin: { kind: 'agent' }, timestamp: '2026-12-17T12:05:00Z' } },
  { type: 'user', isSidechain: true, timestamp: '2026-12-17T12:06:00Z', message: { content: 'subagent brief' } },
  { type: 'user', timestamp: '2026-12-17T12:07:00Z', message: { content: '[Request interrupted by user]' } },
  { type: 'user', timestamp: '2026-12-17T12:08:00Z', message: { content: [{ type: 'text', text: 'that icon is wrong, use the wave' }] } },
  { type: 'event_msg', timestamp: '2026-12-17T12:09:00Z', payload: { type: 'user_message', message: 'codex: ship it' } },
  { type: 'event_msg', timestamp: '2026-12-17T12:10:00Z', payload: { type: 'user_message', message: '<environment_context>cwd</environment_context>' } },
  { role: 'user', message: { content: [{ type: 'text', text: '<timestamp>Sunday</timestamp>\n<user_query>\ncursor: ship wrapup\n</user_query>' }] } },
  { role: 'assistant', message: { content: [{ type: 'text', text: 'working on it' }] } },
  { role: 'user', message: { content: [{ type: 'text', text: '<available_subagent_types>\nnot a user prompt\n</available_subagent_types>' }] } },
];

test('keeps what the user typed, in order, and nothing the harness wrote', () => {
  const got = extractPrompts(rows.map((r) => JSON.stringify(r)).join('\n') + '\nnot json\n');
  assert.deepEqual(got.map((p) => p.text), [
    '/remember el nino surfer timeline',
    'Fold into release-owner',
    'backlog 3',
    'that icon is wrong, use the wave',
    'codex: ship it',
    'cursor: ship wrapup',
  ]);
  assert.deepEqual(got.map((p) => p.midTurn), [false, false, true, false, false, false]);
  assert.equal(got[2].at, '2026-12-17T12:04:00Z');
});

test('Antigravity wrapup keeps explicit prompts and the host timestamp, without metadata or delegated work', () => {
  const input = { type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-11-25T13:01:02Z' };
  const raw = [
    { ...input, content: '<USER_REQUEST>Review this first</USER_REQUEST><ADDITIONAL_METADATA>system</ADDITIONAL_METADATA>' },
    { ...input, source: 'SYSTEM', content: 'subagent work' },
    { ...input, content: '<USER_SETTINGS_CHANGE>settings</USER_SETTINGS_CHANGE>' },
    { ...input, type: 'PLANNER_RESPONSE', content: 'answer' },
  ].map(row => JSON.stringify(row)).join('\n');
  assert.deepEqual(extractPrompts(raw), [{ at: '2026-11-25T13:01:02.000Z', midTurn: false, text: 'Review this first' }]);
});
