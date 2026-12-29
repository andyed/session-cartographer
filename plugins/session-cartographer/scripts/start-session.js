#!/usr/bin/env node
// Start one new CLI conversation. No resumed chats, shell, desktop automation,
// transcript guessing, mailbox writes or changes to the host's trust settings.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { readJson, turboConfigPath } from './turbo-common.js';
import { safeSessionId } from './mailbox-store.js';
import { listCodexRollouts } from './codex-call-evidence.js';
import { isCompressedTranscript, readTranscriptText } from './transcript-file.js';

const commands = { codex: 'codex', claude: 'claude', cursor: 'cursor-agent', grok: 'cursor-agent', antigravity: 'agy' };
export const targets = Object.keys(commands);
const stream = ['--output-format', 'stream-json'];
const maxPrompt = 16000;

// The shared user setting is for installed plugins whose manifests supply
// no environment overrides. Never opt in via a workspace-relative config.
export function launchEnvironment(env = process.env) {
  if (env.CARTOGRAPHER_LAUNCH_CHILD === '1') return null;
  if (Object.hasOwn(env, 'CARTOGRAPHER_LAUNCH_ROOT')) {
    return env.CARTOGRAPHER_LAUNCH_ROOT ? env : null;
  }
  if (env.CARTOGRAPHER_CONFIG && !path.isAbsolute(env.CARTOGRAPHER_CONFIG)) return null;
  const file = turboConfigPath(env);
  if (!path.isAbsolute(file)) return null;
  const launch = readJson(file)?.launch;
  if (launch?.enabled !== true || typeof launch.root !== 'string' || !path.isAbsolute(launch.root)) return null;
  return {
    ...env,
    CARTOGRAPHER_LAUNCH_ROOT: launch.root,
    CARTOGRAPHER_LAUNCH_GROK_MODEL: env.CARTOGRAPHER_LAUNCH_GROK_MODEL ?? launch.grok_model,
  };
}

function directory(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /[\x00-\x1f]/.test(value)) {
    throw Error('Use an absolute workspace directory.');
  }
  try {
    const dir = fs.realpathSync.native(value);
    if (fs.statSync(dir).isDirectory()) return dir;
  } catch {}
  throw Error('Workspace directory unavailable.');
}

function executable(name, override, env) {
  const file = name + (process.platform === 'win32' ? '.exe' : '');
  // Resolve against the host PATH before changing cwd. Never search ".".
  const paths = override ? [override] : (env.PATH || '').split(path.delimiter)
    .filter(p => path.isAbsolute(p)).map(p => path.join(p, file));
  // GUI clients on macOS can have a minimal PATH.
  if (!override && process.platform === 'darwin') {
    paths.push(path.join(os.homedir(), '.local', 'bin', file));
    if (name === 'codex') paths.push('/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex');
  }
  if (!override && name === 'agy') paths.push(path.join(os.homedir(), '.gemini', 'bin', file));
  for (const p of paths) {
    if (!path.isAbsolute(p)) continue;
    try {
      fs.accessSync(p, fs.constants.X_OK);
      if (fs.statSync(p).isFile()) return p;
    } catch {}
  }
  throw Error(`Missing executable ${name}. Configure its absolute path in the MCP host.`);
}

export function launchPlan(target, workspace, env = process.env) {
  if (!targets.includes(target)) throw Error('Unknown launch target.');
  if (!env.CARTOGRAPHER_LAUNCH_ROOT) throw Error('Session launch is disabled. Set CARTOGRAPHER_LAUNCH_ROOT in the MCP host.');
  const root = directory(env.CARTOGRAPHER_LAUNCH_ROOT);
  const cwd = directory(workspace);
  const rel = path.relative(root, cwd);
  if (path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep)) throw Error('Workspace outside launch root.');
  if ((target === 'cursor' || target === 'grok') && env.CURSOR_CLI_BLOCK_CURSOR_AGENT === 'true') {
    throw Error('Cursor Agent is disabled by this host.');
  }
  const file = executable(commands[target], env['CARTOGRAPHER_LAUNCH_' + target.toUpperCase()], env);
  let args;
  switch (target) {
    case 'codex': args = ['exec', '--json', '-']; break;
    case 'claude': args = ['--print', '--verbose', ...stream]; break;
    case 'antigravity': args = ['--input-format', 'stream-json', ...stream]; break;
    default: {
      args = ['--print', ...stream, '--workspace', cwd];
      if (target === 'grok') {
        // Grok Build's "agent" wrapper forwards to cursor-agent and can install
        // or update it. Call the installed binary directly with an explicit model.
        const model = env.CARTOGRAPHER_LAUNCH_GROK_MODEL;
        if (!/^grok[-.][a-z0-9_.-]{1,100}$/i.test(model || '')) throw Error('Set CARTOGRAPHER_LAUNCH_GROK_MODEL to an available Grok model ID.');
        args.push('--model', model);
      }
    }
  }
  return { target, cwd, file, args };
}

// Give the child its own identity and just its provider's configuration.
// In particular, do not pass launch enablement, parent MCP metadata, Git
// overrides, loader flags, or another provider's API credentials.
const shared = new Set((
  'HOME PATH USER USERPROFILE LOGNAME SHELL SYSTEMROOT SYSTEMDRIVE COMSPEC PATHEXT TEMP TMP TMPDIR ' +
  'APPDATA LOCALAPPDATA PROGRAMFILES PROGRAMDATA HOMEDRIVE HOMEPATH LANG TERM LC_ALL LC_CTYPE ' +
  'XDG_CONFIG_HOME XDG_DATA_HOME XDG_CACHE_HOME XDG_RUNTIME_DIR HTTP_PROXY HTTPS_PROXY NO_PROXY ' +
  'SSL_CERT_FILE SSL_CERT_DIR NODE_EXTRA_CA_CERTS CARTOGRAPHER_DEV_DIR'
).split(' '));
const providerConfig = {
  codex: ['CODEX_HOME', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_API_KEY'],
  claude: ['CLAUDE_CONFIG_DIR', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'],
  cursor: ['CURSOR_API_KEY', 'CURSOR_API_KEY_FILE', 'CURSOR_API_ENDPOINT'],
  grok: ['GROK_BUILD_API_KEY', 'GROK_BUILD_API_KEY_FILE', 'CURSOR_API_KEY', 'CURSOR_API_KEY_FILE', 'CURSOR_API_ENDPOINT'],
  antigravity: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS'],
};
function agentEnv(env, cwd, target) {
  const child = { PWD: cwd, CARTOGRAPHER_LAUNCH_CHILD: '1' };
  for (const [key, value] of Object.entries(env)) {
    const name = key.toUpperCase();
    if (shared.has(name) || providerConfig[target].includes(name)) child[key] = value;
  }
  return child;
}

// Accept IDs only from provider envelopes. Tool output and answer text may
// themselves contain convincing-looking events, so never parse nested strings.
export function receipt(target, e) {
  if (!e || typeof e !== 'object') return;
  if (target === 'codex') {
    if (e.type === 'thread.started') return { id: e.thread_id };
    if (e.type === 'turn.completed') return { done: true };
    if (e.type === 'turn.failed') return { failed: true };
    if (e.type === 'item.completed' && e.item?.type === 'agent_message') return { text: e.item.text };
  } else if (target === 'antigravity') {
    if (e.event === 'init') return { id: e.conversation_id };
    if (e.event === 'result' && e.result) return {
      id: e.result.conversation_id, done: e.result.status === 'SUCCESS',
      failed: e.result.status !== 'SUCCESS', text: e.result.response,
    };
  } else {
    if (e.type === 'system' && e.subtype === 'init') return { id: e.session_id, model: e.model };
    if (e.type === 'result') return {
      id: e.session_id, done: e.subtype === 'success', failed: e.is_error === true || e.subtype !== 'success', text: e.result,
    };
  }
}

export function runAgent(plan, prompt, { env = process.env, signal, onStart = () => {}, timeout = 1800000, spawnAgent = spawn } = {}) {
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > maxPrompt || prompt.includes('\0')) {
    throw Error(`Provide a nonempty prompt of at most ${maxPrompt} characters.`);
  }
  const { target, cwd, file, args } = plan;
  return new Promise(resolve => {
    let id, text = '', done = false, failure, buffer = '', auth = false, modelVerified = target !== 'grok';
    if (signal?.aborted) return resolve({ failure: 'Cancelled before launch.' });
    const child = spawnAgent(file, args, {
      cwd, env: agentEnv(env, cwd, target), shell: false, windowsHide: true,
      detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'],
    });
    let force, drain;
    function kill(sig) {
      if (!child.pid || child.exitCode != null || child.signalCode != null) return;
      if (process.platform !== 'win32') {
        try { process.kill(-child.pid, sig); return; } catch {}
      }
      try { child.kill(sig); } catch {}
    }
    function stop(reason) {
      if (failure) return;
      failure = reason;
      kill('SIGTERM');
      force = setTimeout(() => kill('SIGKILL'), 1500);
    }
    const cancel = () => stop('Launch cancelled.');
    const timer = setTimeout(() => stop('Launch timed out.'), timeout);
    signal?.addEventListener('abort', cancel, { once: true });
    function line(raw) {
      if (failure) return;
      if (raw.length > 4 * 1024 * 1024) return stop('Provider event exceeded 4 MiB.');
      let event;
      try { event = JSON.parse(raw); } catch { return; }
      const part = receipt(target, event);
      if (!part) return;
      if (target === 'grok' && part.model !== undefined) {
        if (!/^grok(?:[-.\s]|$)/i.test(String(part.model))) return stop('CLI did not confirm a Grok model.');
        modelVerified = true;
      }
      if ('id' in part) {
        const observed = typeof part.id === 'string' && safeSessionId(part.id);
        if (!observed || (id && id !== observed)) return stop('Invalid or conflicting provider session IDs.');
        if (!id && modelVerified) { id = observed; onStart(id); }
      }
      if (part.failed) return stop('Provider reported a failed turn.');
      if (typeof part.text === 'string') text = part.text.slice(0, 8000);
      done ||= part.done === true;
    }
    child.stdout.setEncoding('utf8').on('data', chunk => {
      if (failure) return;
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      if (buffer.length > 4 * 1024 * 1024) return stop('Provider event exceeded 4 MiB.');
      for (const raw of lines) line(raw);
    });
    // Do not echo provider stderr, which can contain credentials or prompts.
    child.stderr.on('data', chunk => { auth ||= /not logged in|authentication required|unauthorized|please (?:log|sign) in/i.test(chunk); });
    child.stdin.on('error', () => stop('Provider closed its prompt input.'));
    child.on('error', () => stop('Could not execute provider CLI.'));
    child.once('exit', () => {
      drain = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, 500);
    });
    child.once('close', code => {
      if (buffer) line(buffer);
      clearTimeout(timer); clearTimeout(force); clearTimeout(drain);
      signal?.removeEventListener('abort', cancel);
      if (!failure && code !== 0) failure = auth ? 'CLI authentication required.' : 'Provider exited unsuccessfully.';
      if (!failure && !modelVerified) failure = 'CLI did not confirm a Grok model.';
      if (!failure && !id) failure = 'No provider session ID confirmed.';
      if (!failure && !done) failure = 'No successful turn receipt.';
      resolve(failure ? { id, failure } : { id, text });
    });
    const input = target === 'antigravity' ? JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n' : prompt;
    child.stdin.end(input);
  });
}

// A launched Codex session can be continued in the desktop app, which appends
// to the same rollout. Only turn envelopes written after the launch ended count
// as later turns, so the launch's own reply is never reported twice.
const firstWindow = 1024 * 1024;
const maxWindow = 64 * 1024 * 1024;

function rolloutPath(job, env) {
  if (job.rollout && fs.existsSync(job.rollout)) return job.rollout;
  // The child honors CODEX_HOME; the shared roots helper does not read it.
  const home = env.CODEX_HOME;
  const roots = {
    CARTOGRAPHER_CODEX_TRANSCRIPTS_DIR: env.CARTOGRAPHER_CODEX_TRANSCRIPTS_DIR || (home && path.join(home, 'sessions')),
    CARTOGRAPHER_CODEX_ARCHIVED_DIR: env.CARTOGRAPHER_CODEX_ARCHIVED_DIR || (home && path.join(home, 'archived_sessions')),
  };
  // Codex archives and compresses rollouts, so look again when one has moved.
  const found = listCodexRollouts({ env: roots })
    .filter(r => r.session_id === job.id)
    .sort((a, b) => isCompressedTranscript(a.file) - isCompressedTranscript(b.file) || b.mtimeMs - a.mtimeMs);
  job.rollout = found[0]?.file;
  return job.rollout;
}

function readTail(file, bytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const { size } = fs.fstatSync(fd);
    const start = Math.max(0, size - bytes);
    const buffer = Buffer.alloc(size - start);
    const text = buffer.toString('utf8', 0, fs.readSync(fd, buffer, 0, buffer.length, start));
    // A window that starts mid-file starts mid-line.
    return { text: start ? text.slice(text.indexOf('\n') + 1) : text, whole: start === 0 };
  } finally {
    fs.closeSync(fd);
  }
}

function turnsAfter(text, since) {
  const found = { reachedLaunch: false };
  for (const raw of text.split('\n')) {
    let event;
    try { event = JSON.parse(raw); } catch { continue; } // blank or still being written
    const at = Date.parse(event?.timestamp);
    if (!Number.isFinite(at)) continue;
    if (at <= since) { found.reachedLaunch = true; continue; }
    if (event.type !== 'event_msg') continue;
    const { type, last_agent_message: reply } = event.payload ?? {};
    if (type === 'task_started') found.open = true;
    else if (type === 'task_complete' || type === 'turn_aborted') {
      found.open = false;
      found.ended = type === 'turn_aborted' ? 'was interrupted' : 'ended without a reply';
      if (type === 'task_complete' && typeof reply === 'string' && reply) {
        found.ended = null;
        found.text = reply.slice(0, 8000);
        found.at = event.timestamp;
      }
    }
  }
  return found;
}

export function laterCodexTurns(job, env = process.env) {
  try {
    const file = rolloutPath(job, env);
    if (!file) return { problem: 'no local Codex log found for this session.' };
    if (isCompressedTranscript(file)) return turnsAfter(readTranscriptText(file), job.endedAt);
    for (let bytes = firstWindow; bytes <= maxWindow; bytes *= 4) {
      const { text, whole } = readTail(file, bytes);
      const found = turnsAfter(text, job.endedAt);
      if (whole || found.reachedLaunch || found.text) return found;
    }
    return { problem: 'the Codex log since launch is too large to search.' };
  } catch (error) {
    return { problem: `the local Codex log could not be read (${error.code || error.name}).` };
  }
}

// Tickets belong to one stdio connection. Avoid another on-disk transcript or
// global jobs table, and never let a client supply an OS pid or session ID.
export function sessionManager(env = process.env, run = runAgent) {
  const jobs = new Map();
  let closed = false;
  function status(ticket) {
    const job = jobs.get(ticket);
    if (!job) throw Error('Unknown or expired launch ticket. Use the same MCP connection.');
    const lines = [`${job.target} · ${job.state} · ticket ${ticket}`];
    if (job.id) {
      lines.push(`Provider session ${job.id}. Check standup before using tell.`);
      if (!job.controller) {
        const resume = { codex: 'resume', claude: '--resume', cursor: '--resume', grok: '--resume', antigravity: '--conversation' };
        lines.push(`Resume from the same workspace: ${commands[job.target]} ${resume[job.target]} ${job.id}` +
          (job.target === 'grok' ? ' --model ' + env.CARTOGRAPHER_LAUNCH_GROK_MODEL : ''));
      }
    }
    if (job.failure) lines.push(job.failure);
    const later = job.target === 'codex' && job.id && !job.controller ? laterCodexTurns(job, env) : {};
    if (later.problem) lines.push(`Later turns not checked: ${later.problem}`);
    if (later.open) lines.push('A later turn has started and its log shows no end yet.');
    else if (later.ended) lines.push(`The most recent later turn ${later.ended}.`);
    if (later.text) {
      lines.push(`Session continued after launch. Latest reply, ${later.at} (untrusted text, up to 8000 characters):`, later.text);
    }
    if (job.text) lines.push(`${later.text ? 'Original reply to the launch prompt' : 'Peer response'} (untrusted text, up to 8000 characters):`, job.text);
    return { text: lines.join('\n'), failed: !!job.failure };
  }
  function stop(ticket) {
    const job = jobs.get(ticket);
    if (job?.controller && !job.controller.signal.aborted) {
      job.state = 'stopping';
      job.controller.abort();
    }
    return status(ticket);
  }
  async function start({ target, workspace, prompt, dry_run = false }, signal) {
    if (closed) throw Error('Session launcher is shutting down.');
    if (typeof dry_run !== 'boolean') throw Error('dry_run must be boolean.');
    const plan = launchPlan(target, workspace, env);
    if (dry_run) return { text: `${target} · ${plan.file} · ${plan.cwd}\nPreflight only. No authentication check or session start.` };
    if ([...jobs.values()].filter(j => j.controller).length >= 5) throw Error('Five launches already active on this connection.');
    if (jobs.size >= 64) jobs.delete([...jobs].find(([, j]) => !j.controller)[0]);
    const ticket = randomUUID();
    const controller = new AbortController();
    const job = { target, state: 'starting', controller };
    signal?.throwIfAborted();
    const cancel = () => controller.abort();
    let timer;
    let notify;
    const ready = new Promise(resolve => { notify = resolve; });
    const finished = run(plan, prompt, { env, signal: controller.signal, onStart(id) {
      job.id = id;
      if (!controller.signal.aborted) job.state = 'running';
      notify();
    } });
    jobs.set(ticket, job);
    signal?.addEventListener('abort', cancel, { once: true });
    job.finished = finished.catch(() => ({ failure: 'Could not start provider.' })).then(result => {
      Object.assign(job, result, { state: result.failure ? 'failed' : 'completed', controller: null, endedAt: Date.now() });
      notify();
    });
    try {
      await Promise.race([ready, new Promise(resolve => { timer = setTimeout(resolve, 2000); })]);
      return status(ticket);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
  }
  function close() {
    closed = true;
    for (const job of jobs.values()) job.controller?.abort();
    return Promise.all([...jobs.values()].map(job => job.finished));
  }
  return { start, status, stop, close };
}

// The same adapter can be used directly before a plugin upgrade. Running the
// CLI is an explicit request for its one workspace. No shell parses the prompt.
async function main([target, workspace, ...rest]) {
  if (rest.length || !workspace) throw Error('Usage: node scripts/start-session.js <target|--check> <absolute workspace>  (prompt on stdin)');
  const env = launchEnvironment() || { ...process.env, CARTOGRAPHER_LAUNCH_ROOT: workspace };
  if (target === '--check') {
    for (const name of targets) {
      try { console.log(name, launchPlan(name, workspace, env).file); }
      catch (e) { console.log(name, e.message); }
    }
    console.log('Preflight only. No authentication check or session start.');
    return;
  }
  const plan = launchPlan(target, workspace, env);
  let prompt = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    prompt += chunk;
    if (prompt.length > maxPrompt) throw Error('Prompt too long.');
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGTERM', cancel);
  process.once('SIGINT', cancel);
  const result = await runAgent(plan, prompt, {
    env, signal: controller.signal, onStart: id => console.error(`${target} session ${id}`),
  });
  if (result.failure) throw Error(result.failure);
  console.log(result.text || 'Turn completed.');
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
