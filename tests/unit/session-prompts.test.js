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
import { extractPrompts } from '../../scripts/session-prompts.js';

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
];

test('keeps what the user typed, in order, and nothing the harness wrote', () => {
  const got = extractPrompts(rows.map((r) => JSON.stringify(r)).join('\n') + '\nnot json\n');
  assert.deepEqual(got.map((p) => p.text), [
    '/remember el nino surfer timeline',
    'Fold into release-owner',
    'backlog 3',
    'that icon is wrong, use the wave',
    'codex: ship it',
  ]);
  assert.deepEqual(got.map((p) => p.midTurn), [false, false, true, false, false]);
  assert.equal(got[2].at, '2026-12-17T12:04:00Z');
});
