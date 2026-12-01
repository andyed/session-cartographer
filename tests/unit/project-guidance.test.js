import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { projectGuidance, isProjectCodePrompt } from '../../scripts/project-guidance.js';

const PROMPT = 'Give me a small JavaScript snippet to sample readBandEnergy() once a second for 30 seconds and show the collected values.';
function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-guidance-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'project');
  fs.mkdirSync(root);
  execFileSync('git', ['init', '-q', root]);
  const write = (name, text) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  return { base, root: fs.realpathSync(root), write };
}

test('a code request receives current exact late normative lines, with provenance', t => {
  const { root, write } = fixture(t);
  const lines = ['# Project', '## Overview', ...Array.from({ length: 170 }, (_, i) => `Background ${i}: audio sampling architecture.`), '## Coding Preferences', '### Anti-Patterns to Avoid', '- Never use rawPrint(); use projectDiagnostics.record() for samples.', '- Preserve the existing sample clock.'];
  const file = write('CLAUDE.md', lines.join('\n'));
  const result = projectGuidance({ cwd: root, prompt: PROMPT });
  assert.equal(result.reason, 'project_instructions');
  assert.match(result.context, /175: - Never use rawPrint\(\); use projectDiagnostics.record\(\) for samples\./);
  assert.equal(result.sources[0].path, fs.realpathSync(file));
  assert.ok(result.sources[0].ranges.some(range => range.start <= 175 && range.end >= 175));
  assert.match(result.context, /selected, not complete instructions/);
  assert.ok(result.context.length <= 6000);
  write('CLAUDE.md', '# Rules\nNever use stalePolicy(); use currentPolicy().');
  const fresh = projectGuidance({ cwd: root, prompt: PROMPT });
  assert.match(fresh.context, /currentPolicy/);
  assert.doesNotMatch(fresh.context, /rawPrint/);
});

test('arithmetic, identical-label controls, recall, and quoted logs remain quiet', () => {
  for (const prompt of ['What is 17 * 23?', 'Write a script for our product launch video', 'Create a class schedule for the summer camp', 'Are these labels identical: code / code?', 'Make these labels identical: A / B', 'What did we decide about the JavaScript parser?', 'Find the snippet we wrote last time', 'Show me code we wrote last time', 'Give me the JavaScript snippet from the previous session', 'Show me the previous implementation', 'Show me test results', '> Give me a JavaScript snippet', '```log\nGive me a JavaScript snippet\n```', 'User: Give me a JavaScript snippet', '"Give me a JavaScript snippet"', 'Here is the log:\nGive me a JavaScript snippet']) {
    assert.equal(isProjectCodePrompt(prompt), false, prompt);
    assert.deepEqual(projectGuidance({ cwd: '/not/a/path', prompt }), { context: '', sources: [], reason: 'not_code_request' });
  }
  for (const prompt of [PROMPT, 'Please implement the parser', 'Can you add tests for the handler?', 'Fix the bug in app.ts']) assert.equal(isProjectCodePrompt(prompt), true, prompt);
});

test('root-to-cwd hierarchy uses canonical overrides and additional CLAUDE guidance', t => {
  const { root, write } = fixture(t);
  write('AGENTS.md', '# Rules\nNever use ROOT_OLD.');
  write('AGENTS.override.md', '# Rules\nAlways use ROOT_OVERRIDE.');
  write('CLAUDE.md', '# Coding Preferences\nAlways use ROOT_CONVENTION.');
  write('src/AGENTS.md', '# Rules\nAlways use LOCAL_RULE.');
  write('src/deeper/AGENTS.md', '# Rules\nNever load DEEPER_UNVISITED.');
  const result = projectGuidance({ cwd: path.join(root, 'src'), prompt: PROMPT });
  assert.deepEqual(result.sources.map(s => path.relative(root, s.path)), ['AGENTS.override.md', 'CLAUDE.md', path.join('src', 'AGENTS.md')]);
  assert.match(result.context, /ROOT_OVERRIDE/);
  assert.match(result.context, /ROOT_CONVENTION/);
  assert.match(result.context, /LOCAL_RULE/);
  assert.doesNotMatch(result.context, /ROOT_OLD|DEEPER_UNVISITED/);
  assert.ok(result.context.indexOf('ROOT_OVERRIDE') < result.context.indexOf('LOCAL_RULE'));
  write('AGENTS.override.md', ' \n');
  assert.match(projectGuidance({ cwd: root, prompt: PROMPT }).context, /ROOT_OLD/);
});

test('cwd target ignores sibling names, ancestor workspace instructions and prompt paths', t => {
  const { base, root, write } = fixture(t);
  fs.writeFileSync(path.join(base, 'AGENTS.md'), '# Rules\nNever load WORKSPACE_OUTSIDE_ROOT.');
  fs.mkdirSync(path.join(base, 'sibling'));
  fs.writeFileSync(path.join(base, 'sibling', 'CLAUDE.md'), '# Rules\nNever load SIBLING_SECRET.');
  write('AGENTS.md', '# Rules\nAlways use THIS_REPO.');
  const result = projectGuidance({ cwd: root, prompt: `${PROMPT} In sibling, inspect ../sibling/CLAUDE.md.` });
  assert.match(result.context, /THIS_REPO/);
  assert.doesNotMatch(result.context, /SIBLING_SECRET|WORKSPACE_OUTSIDE_ROOT/);
  assert.equal(projectGuidance({ cwd: base, prompt: PROMPT }).reason, 'no_git_root');
});

test('symlinked sources cannot escape the repo and nested git roots scope independently', t => {
  const { base, root, write } = fixture(t);
  const outside = path.join(base, 'outside.md');
  fs.writeFileSync(outside, '# Rules\nNever reveal OUTSIDE_MARKER.');
  try { fs.symlinkSync(outside, path.join(root, 'CLAUDE.md')); }
  catch (error) { if (error.code === 'EPERM') { t.skip('symlinks require Windows privileges'); return; } throw error; }
  assert.equal(projectGuidance({ cwd: root, prompt: PROMPT }).reason, 'no_project_instructions');
  write('AGENTS.md', '# Rules\nAlways use PARENT_REPO.');
  write('nested/AGENTS.md', '# Rules\nAlways use NESTED_REPO.');
  execFileSync('git', ['init', '-q', path.join(root, 'nested')]);
  const nested = projectGuidance({ cwd: path.join(root, 'nested'), prompt: PROMPT });
  assert.match(nested.context, /NESTED_REPO/);
  assert.doesNotMatch(nested.context, /PARENT_REPO|OUTSIDE_MARKER/);
});

test('bounded output is deterministic, exact by source line and explicit about read caps', t => {
  const { root, write } = fixture(t);
  const text = '# Critical Rules\nNever use the deprecated diagnostics API.\n\n' + 'Background padding for architecture.\n'.repeat(3000) + 'DO_NOT_READ_AFTER_CAP';
  write('AGENTS.md', text);
  const opts = { cwd: root, prompt: PROMPT, maxChars: 900 };
  const result = projectGuidance(opts);
  assert.deepEqual(result, projectGuidance(opts));
  assert.ok(result.context.length <= 900);
  assert.match(result.context, /deprecated diagnostics API/);
  assert.match(result.context, /source read capped/);
  assert.doesNotMatch(result.context, /DO_NOT_READ_AFTER_CAP/);
  assert.equal(result.sources[0].readTruncated, true);
  const lines = text.split('\n');
  for (const { start, end } of result.sources[0].ranges) {
    for (let i = start; i <= end; i++) assert.ok(result.context.includes(`${i}: ${lines[i - 1]}`));
  }
  assert.equal(projectGuidance({ ...opts, maxChars: 100 }).context, '');
});

test('packaged helper is identical to source helper', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  assert.equal(fs.readFileSync(path.join(root, 'scripts/project-guidance.js'), 'utf8'), fs.readFileSync(path.join(root, 'plugins/session-cartographer/scripts/project-guidance.js'), 'utf8'));
});
