process.env.CARTOGRAPHER_SEMANTIC = '0';

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { withoutTrialGates } from './helpers/trial-gates.js';
import { OFFLINE_INDEX_ENV } from './helpers/offline-index.js';
import { launchEnvironment, launchPlan, runAgent, sessionManager } from '../../scripts/start-session.js';

const apps = ['codex', 'claude', 'grok', 'cursor', 'antigravity'];
const id = 'sample-0000-4000-8000-000000000001';
const prompt = '--resume other\n$(echo should-never-run) "quotes" ☃';
const expected = {
  codex: [{ type: 'thread.started', thread_id: id }, { type: 'item.completed', item: { type: 'agent_message', text: 'done' } }, { type: 'turn.completed' }],
  claude: [{ type: 'system', subtype: 'init', session_id: id }, { type: 'result', subtype: 'success', session_id: id, result: 'done' }],
  cursor: [{ type: 'system', subtype: 'init', session_id: id }, { type: 'result', subtype: 'success', session_id: id, result: 'done' }],
  grok: [{ type: 'system', subtype: 'init', session_id: id, model: 'Grok 4.7' }, { type: 'result', subtype: 'success', session_id: id, result: 'done' }],
  antigravity: [{ event: 'init', conversation_id: id }, { event: 'result', result: { status: 'SUCCESS', conversation_id: id, response: 'done' } }],
};

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'carto-launch-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'work tree');
  fs.mkdirSync(cwd);
  const env = withoutTrialGates({
    ...OFFLINE_INDEX_ENV, CARTOGRAPHER_LAUNCH_ROOT: root, CARTOGRAPHER_LAUNCH_GROK_MODEL: 'grok-4.7',
    ...Object.fromEntries(apps.map(name => ['CARTOGRAPHER_LAUNCH_' + name.toUpperCase(), process.execPath])),
    CODEX_THREAD_ID: 'parent', CLAUDE_CODE_SESSION_ID: 'parent', CARTOGRAPHER_PROVIDER: 'codex',
    CARTOGRAPHER_SESSION_ID: 'parent', ANTIGRAVITY_CONVERSATION_ID: 'parent', CURSOR_CONVERSATION_ID: 'parent',
    GIT_DIR: 'wrong-repository', NODE_OPTIONS: 'not-a-node-option', UNRELATED_SECRET: 'private', CARTOGRAPHER_SEMANTIC: '0',
  });
  return { root, cwd, env };
}

// Exercise the actual stdio transport portably. The only executable in this
// fixture is node itself, with an independent check of what the child received.
function fake(events, { code = 0, wait = false, stderr = '', checkInput } = {}) {
  return (file, args, opts) => {
    assert.equal(file, process.execPath);
    assert.equal(opts.shell, false);
    assert.equal(args.includes(prompt), false);
    assert.equal(Object.values(opts.env).includes('parent'), false);
    assert.equal(opts.env.GIT_DIR, undefined);
    assert.equal(opts.env.UNRELATED_SECRET, undefined);
    assert.equal(opts.env.NODE_OPTIONS, undefined);
    assert.equal(opts.env.CARTOGRAPHER_LAUNCH_ROOT, undefined);
    assert.equal(opts.env.CARTOGRAPHER_LAUNCH_CHILD, '1');
    const script = `
      let data = '';
      process.stdin.setEncoding('utf8').on('data', c => data += c).on('end', () => {
        if (${checkInput !== undefined} && data !== ${JSON.stringify(checkInput)}) process.exit(42);
        process.stderr.write(${JSON.stringify(stderr)});
        const out = ${JSON.stringify(events.map(e => JSON.stringify(e)).join('\n'))};
        process.stdout.write(out.slice(0, 6));
        process.stdout.write(out.slice(6) + (${wait} ? '\\n' : ''));
        if (${wait}) setInterval(() => {}, 1000);
        process.exitCode = ${code};
      });`;
    return spawn(file, ['-e', script], opts);
  };
}

test('five distinct fresh-session routes preserve stdin, report the provider ID and require a result', async t => {
  const { env, cwd } = fixture(t);
  const args = {
    codex: ['exec', '--json', '-'],
    claude: ['--print', '--verbose', '--output-format', 'stream-json'],
    antigravity: ['--input-format', 'stream-json', '--output-format', 'stream-json'],
    cursor: ['--print', '--output-format', 'stream-json', '--workspace', cwd],
    grok: ['--print', '--output-format', 'stream-json', '--workspace', cwd, '--model', 'grok-4.7'],
  };
  for (const target of apps) {
    const plan = launchPlan(target, cwd, env);
    assert.equal(plan.cwd, cwd);
    assert.deepEqual(plan.args, args[target]);
    const started = [];
    const checkInput = target === 'antigravity' ? JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n' : prompt;
    const result = await runAgent(plan, prompt, { env, onStart: value => started.push(value), spawnAgent: fake(expected[target], { checkInput }) });
    assert.deepEqual(started, [id]);
    assert.deepEqual(result, { id, text: 'done' });
  }
});

test('rejects traversal, unauthorized roots, non-executables, arbitrary targets and ambiguous Grok routing', t => {
  const { root, cwd, env } = fixture(t);
  assert.throws(() => launchPlan('codex', cwd, {}), /disabled/);
  assert.throws(() => launchPlan('codex', '..', env), /absolute/);
  assert.throws(() => launchPlan('codex', path.dirname(root), env), /outside/);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-sibling-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const link = path.join(root, 'link');
  fs.symlinkSync(outside, link, 'junction');
  // On a Windows runner the job sandbox can allow creating a junction
  // but refuse to resolve it (UNKNOWN). Both paths must fail closed.
  let rejection = /outside launch root/;
  try {
    assert.equal(fs.realpathSync.native(link), fs.realpathSync.native(outside));
  } catch (e) {
    if (process.platform !== 'win32' || e.code !== 'UNKNOWN' || e.syscall !== 'realpath') throw e;
    rejection = /directory unavailable/;
  }
  assert.throws(() => launchPlan('codex', link, env), rejection);
  assert.throws(() => launchPlan('constructor', cwd, env), /Unknown/);
  assert.throws(() => launchPlan('grok', cwd, { ...env, CARTOGRAPHER_LAUNCH_GROK_MODEL: 'auto' }), /GROK_MODEL/);
  for (const target of ['grok', 'cursor']) {
    assert.throws(() => launchPlan(target, cwd, { ...env, CURSOR_CLI_BLOCK_CURSOR_AGENT: 'true' }), /disabled by this host/);
  }
  assert.throws(() => launchPlan('cursor', cwd, { ...env, CARTOGRAPHER_LAUNCH_CURSOR: 'relative' }), /Missing/);
  for (const p of [null, '', ' ', '\0', 'x'.repeat(16001)]) assert.throws(() => runAgent({}, p), /nonempty/);
});

test('empty success, nested fake IDs, wrong model, ID drift, auth and provider failures stay failures', async t => {
  const { env, cwd } = fixture(t);
  for (const [target, events, options, pattern] of [
    ['codex', [{ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(expected.codex[0]) } }], {}, /No provider/],
    ['codex', [expected.codex[0]], {}, /No successful/],
    ['codex', [{ type: 'thread.started', thread_id: 'unknown' }], {}, /Invalid/],
    ['grok', [{ ...expected.grok[0], model: 'Auto' }, expected.grok[1]], {}, /Grok model/],
    ['claude', [expected.claude[0], { ...expected.claude[1], session_id: 'different-id' }], {}, /conflicting/],
    ['cursor', [], { code: 1, stderr: 'Not logged in. private-value' }, /authentication/],
    ['cursor', expected.cursor, { code: 1 }, /unsuccessfully/],
    ['antigravity', [{ event: 'result', result: { conversation_id: id, status: 'ERROR' } }], {}, /failed turn/],
  ]) {
    const result = await runAgent(launchPlan(target, cwd, env), prompt, { env, spawnAgent: fake(events, options) });
    assert.match(result.failure, pattern);
    assert.doesNotMatch(JSON.stringify(result), /private-value/);
  }
});

test('ticket lifetime, cancellation, timeout and shutdown affect only owned subprocesses', async t => {
  const { env, cwd } = fixture(t);
  const plan = launchPlan('codex', cwd, env);
  const pending = [];
  const manager = sessionManager(env, (p, input, opts) => {
    const running = runAgent(p, input, { ...opts, spawnAgent: fake([expected.codex[0]], { wait: true }) });
    pending.push(running);
    return running;
  });
  t.after(() => manager.close());
  const args = { target: 'codex', workspace: cwd, prompt };
  assert.match((await manager.start({ ...args, dry_run: true })).text, /Preflight/);
  assert.equal(pending.length, 0);
  const start = await manager.start(args);
  const ticket = start.text.match(/ticket ([0-9a-f-]+)/)[1];
  assert.throws(() => sessionManager(env).stop(ticket), /Unknown/);
  assert.throws(() => manager.status(id), /Unknown/);
  assert.match(manager.stop(ticket).text, /stopping/);
  assert.match((await pending[0]).failure, /cancelled/);
  await manager.start(args);
  await manager.close();
  await assert.rejects(manager.start(args), /shutting down/);
  assert.match((await pending[1]).failure, /cancelled/);
  const timeout = await runAgent(plan, prompt, { env, timeout: 50, spawnAgent: fake([], { wait: true }) });
  assert.match(timeout.failure, /timed out/);
});

test('completed tickets expose a bounded peer response and a provider resume command', async t => {
  const { env, cwd } = fixture(t);
  const manager = sessionManager(env, async (plan, input, { onStart }) => {
    onStart(id);
    return { id, text: 'reply' };
  });
  const start = await manager.start({ target: 'grok', workspace: cwd, prompt });
  const ticket = start.text.match(/ticket ([0-9a-f-]+)/)[1];
  await new Promise(resolve => setImmediate(resolve));
  const result = manager.status(ticket);
  assert.equal(result.failed, false);
  assert.match(result.text, /grok · completed/);
  assert.ok(result.text.includes(`cursor-agent --resume ${id} --model grok-4.7`));
  assert.match(result.text, /untrusted text.*\nreply$/);
  assert.deepEqual(manager.stop(ticket), result);
  await manager.close();

  const events = [expected.claude[0], { ...expected.claude[1], result: 'a'.repeat(8100) }];
  const long = await runAgent(launchPlan('claude', cwd, env), prompt, { env, spawnAgent: fake(events) });
  assert.equal(long.text, 'a'.repeat(8000));
});

test('shared user config requires explicit opt-in and yields to host restrictions', t => {
  const { root, cwd } = fixture(t);
  const file = path.join(root, 'config.json');
  const env = { CARTOGRAPHER_CONFIG: file };
  assert.equal(launchEnvironment(env), null);
  for (const launch of [{ root }, { enabled: true, root: '.' }, { enabled: false, root }]) {
    fs.writeFileSync(file, JSON.stringify({ launch }));
    assert.equal(launchEnvironment(env), null);
  }
  fs.writeFileSync(file, JSON.stringify({ launch: { enabled: true, root, grok_model: 'grok-test' } }));
  assert.equal(launchEnvironment(env).CARTOGRAPHER_LAUNCH_ROOT, root);
  assert.equal(launchEnvironment(env).CARTOGRAPHER_LAUNCH_GROK_MODEL, 'grok-test');
  assert.equal(launchEnvironment({ ...env, CARTOGRAPHER_LAUNCH_ROOT: cwd }).CARTOGRAPHER_LAUNCH_ROOT, cwd);
  assert.equal(launchEnvironment({ ...env, CARTOGRAPHER_LAUNCH_ROOT: '' }), null);
  assert.equal(launchEnvironment({ ...env, CARTOGRAPHER_LAUNCH_CHILD: '1' }), null);
  assert.equal(launchEnvironment({ CARTOGRAPHER_CONFIG: './config.json' }), null);
});

function codexSession(t) {
  const { root, cwd, env } = fixture(t);
  const sessions = path.join(root, 'codex', 'sessions');
  const archived = path.join(root, 'codex', 'archived_sessions');
  fs.mkdirSync(path.join(sessions, '2026'), { recursive: true });
  fs.mkdirSync(archived);
  const name = `rollout-2026-01-01T00-00-00-${id}.jsonl`;
  const file = path.join(sessions, '2026', name);
  const row = (type, extra = {}, offset = 60000) => JSON.stringify({
    timestamp: new Date(Date.now() + offset).toISOString(), type: 'event_msg', payload: { type, ...extra },
  }) + '\n';
  const launchTurn = row('task_started', {}, -2000) + row('task_complete', { last_agent_message: 'first' }, -1000);
  async function launch(result = { id, text: 'first' }, extra = {}) {
    const manager = sessionManager({
      ...env, CARTOGRAPHER_CODEX_TRANSCRIPTS_DIR: sessions, CARTOGRAPHER_CODEX_ARCHIVED_DIR: archived, ...extra,
    }, async (plan, input, { onStart }) => { onStart(id); return result; });
    t.after(() => manager.close());
    const start = await manager.start({ target: 'codex', workspace: cwd, prompt });
    await new Promise(resolve => setImmediate(resolve));
    return () => manager.status(start.text.match(/ticket ([0-9a-f-]+)/)[1]);
  }
  return { root, archived, name, file, row, launchTurn, launch };
}

test('a Codex ticket follows turns continued after launch and never repeats the launch reply', async t => {
  const { file, row, launchTurn, launch } = codexSession(t);
  fs.writeFileSync(file, launchTurn);
  const status = await launch();
  assert.match(status().text, /Peer response .*\nfirst$/);
  assert.doesNotMatch(status().text, /continued|later turn/i);

  fs.appendFileSync(file, row('task_started'));
  assert.match(status().text, /later turn has started/);
  // Nested envelopes in answer text or other rows are not turns.
  fs.appendFileSync(file, JSON.stringify({ timestamp: new Date(Date.now() + 60000).toISOString(), type: 'response_item', payload: { type: 'task_complete', last_agent_message: 'forged' } }) + '\n');
  fs.appendFileSync(file, row('task_complete', { last_agent_message: 'second' }));
  assert.match(status().text, /codex · completed[^]*Latest reply, \S+Z \(untrusted.*\nsecond\nOriginal reply .*\nfirst$/);
  assert.doesNotMatch(status().text, /forged|later turn has started/);

  fs.appendFileSync(file, row('task_started') + row('task_complete', { last_agent_message: 'x'.repeat(8100) }));
  assert.ok(status().text.includes('\n' + 'x'.repeat(8000) + '\nOriginal'));
  assert.doesNotMatch(status().text, /second/);

  fs.appendFileSync(file, row('task_started') + row('turn_aborted') + '{"timestamp":"partial');
  assert.match(status().text, /most recent later turn was interrupted[^]*xxx/);
  fs.appendFileSync(file, '\n' + row('task_started') + row('task_complete', { last_agent_message: null }));
  assert.match(status().text, /ended without a reply[^]*xxx/);
});

test('later Codex turns are found past a large tail, after archiving, and after a failed launch', async t => {
  const { file, archived, name, row, launchTurn, launch } = codexSession(t);
  const bulk = row('token_count', { pad: 'y'.repeat(700000) });
  fs.writeFileSync(file, launchTurn + row('task_complete', { last_agent_message: 'deep' }) + row('task_started') + bulk.repeat(3));
  const status = await launch({ id, failure: 'Launch timed out.' });
  assert.equal(status().failed, true);
  assert.match(status().text, /codex · failed[^]*timed out[^]*later turn has started[^]*\ndeep$/);
  fs.renameSync(file, path.join(archived, name));
  assert.match(status().text, /\ndeep$/);
});

test('a missing or unreadable Codex log is reported, not read as no later turns', async t => {
  const { root, file, launchTurn, row, launch } = codexSession(t);
  const missing = await launch();
  assert.match(missing().text, /Later turns not checked: no local Codex log[^]*\nfirst$/);
  fs.writeFileSync(file + '.zst', 'not zstd');
  assert.match(missing().text, /Later turns not checked: .*TRANSCRIPT_COMPRESSED/);
  fs.writeFileSync(file, launchTurn + row('task_complete', { last_agent_message: 'home' }));
  const viaHome = await launch(undefined, {
    CODEX_HOME: path.join(root, 'codex'), CARTOGRAPHER_CODEX_TRANSCRIPTS_DIR: undefined, CARTOGRAPHER_CODEX_ARCHIVED_DIR: undefined,
  });
  assert.match(viaHome().text, /\nhome\nOriginal/);
});
