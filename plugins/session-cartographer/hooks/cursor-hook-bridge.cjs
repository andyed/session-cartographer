/* Cursor live-hook bridge: translates Cursor stdin to Cartographer
 * Claude/Codex field names, runs the target shell hook under run-hook.cjs's
 * bounded timeout/slot/circuit-breaker discipline, and ALWAYS writes valid
 * Cursor response JSON on stdout so a hook fault never blocks the agent. */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { resolveBash, acquireSlot, launchHook, HOOKS } = require('./run-hook.cjs');

const COOLDOWN_MS = 30000;
const DEDUP_TTL_MS = 10_000;
const DEDUP_MAX_FILES = 200;
const DEDUP_KEEP_FILES = 100;

function isResolved(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.toLowerCase() !== 'unknown';
}

function firstString(...values) {
  for (const v of values) {
    if (typeof v === 'string' && v.length > 0) return v;
  }
  return '';
}

function firstResolved(...values) {
  for (const v of values) {
    if (isResolved(v)) return v.trim();
  }
  return '';
}

function inferEventFromHook(hookName) {
  switch (hookName) {
    case 'log-tool-use.sh':
    case 'log-research.sh':
      return 'postToolUse';
    case 'surface-recall-on-prompt.sh':
      return 'beforeSubmitPrompt';
    case 'deliver-notes-on-prompt.sh':
      return 'postToolUse';
    case 'log-session-milestones.sh':
      return 'stop';
    case 'warn-missing-jq-on-start.sh':
    case 'start-transcript-catch-up.sh':
    case 'surface-turbo-on-start.sh':
    case 'surface-focus-on-start.sh':
      return 'sessionStart';
    default:
      return '';
  }
}

function rawEventName(payload) {
  if (!payload || typeof payload !== 'object') return '';
  return firstString(payload.hook_event_name, payload.hookEventName);
}

function resolveSessionId(payload, env = process.env) {
  const p = (payload && typeof payload === 'object') ? payload : {};
  return firstResolved(p.session_id, p.conversation_id, env.CARTOGRAPHER_SESSION_ID, env.CURSOR_CONVERSATION_ID);
}

function defaultResponse(eventName, sessionId) {
  const ev = eventName || '';
  if (ev === 'sessionStart' || ev === 'SessionStart') {
    if (isResolved(sessionId)) {
      return {
        env: {
          CARTOGRAPHER_SESSION_ID: sessionId.trim(),
          CARTOGRAPHER_PROVIDER: 'cursor',
        },
      };
    }
  }
  return {};
}

function mapToolName(rawName) {
  switch (rawName) {
    case 'Shell':
      return 'Bash';
    case 'StrReplace':
    case 'EditNotebook':
      return 'Edit';
    case 'Delete':
      return 'Write';
    default:
      return rawName;
  }
}

function looksLikeMcp(name) {
  return typeof name === 'string' && (name.startsWith('MCP:') || name.startsWith('mcp__'));
}

function mapResearchTool(rawName, toolInput) {
  const name = String(rawName || '');
  if (/cartographer|recall|orient|standup/i.test(name)) return { tool_name: rawName, tool_input: toolInput };
  if (/search/i.test(name)) {
    return {
      tool_name: 'WebSearch',
      tool_input: { query: firstString(toolInput.query, toolInput.q, toolInput.search_query) },
    };
  }
  if (/fetch|open/i.test(name)) {
    return {
      tool_name: 'WebFetch',
      tool_input: { url: firstString(toolInput.url, toolInput.uri, toolInput.href) },
    };
  }
  return { tool_name: rawName, tool_input: toolInput };
}

function mapEventName(raw) {
  switch (raw) {
    case 'sessionStart':
      return 'SessionStart';
    case 'sessionEnd':
      return 'SessionEnd';
    case 'beforeSubmitPrompt':
      return 'UserPromptSubmit';
    case 'stop':
      return 'Stop';
    case 'preCompact':
      return 'PreCompact';
    case 'afterFileEdit':
    case 'postToolUse':
    case 'afterShellExecution':
      return 'PostToolUse';
    case 'postToolUseFailure':
      return 'PostToolUseFailure';
    case 'subagentStop':
      return 'SubagentStop';
    default:
      return raw;
  }
}

function translateInput(cursorPayload, env = process.env) {
  const cur = (cursorPayload && typeof cursorPayload === 'object') ? cursorPayload : {};
  const workspace0 = Array.isArray(cur.workspace_roots) && typeof cur.workspace_roots[0] === 'string'
    ? cur.workspace_roots[0]
    : (Array.isArray(cur.workspaceRoots) && typeof cur.workspaceRoots[0] === 'string'
      ? cur.workspaceRoots[0]
      : '');
  const rawEvent = rawEventName(cur);
  const sessionId = resolveSessionId(cur, env);
  const toolInput = (cur.tool_input && typeof cur.tool_input === 'object') ? cur.tool_input : {};
  const rawToolName = firstString(cur.tool_name, cur.toolName);

  const out = {
    session_id: sessionId,
    transcript_path: firstString(cur.transcript_path, cur.transcriptPath, env.CURSOR_TRANSCRIPT_PATH),
    cwd: firstString(cur.cwd, workspace0),
    model: firstString(cur.model, cur.model_name, cur.modelName),
    prompt: firstString(cur.prompt, cur.prompt_text),
    generation_id: firstString(cur.generation_id, cur.generationId),
    tool_use_id: firstString(cur.tool_use_id, cur.toolUseId),
  };

  if (rawEvent === 'afterFileEdit') {
    out.hook_event_name = 'PostToolUse';
    out.tool_name = 'Write';
    out.tool_input = { file_path: firstString(cur.file_path, cur.filePath, toolInput.file_path) };
  } else if (rawEvent === 'afterShellExecution') {
    out.hook_event_name = 'PostToolUse';
    out.tool_name = 'Bash';
    out.tool_input = { command: firstString(cur.command, toolInput.command) };
  } else {
    out.hook_event_name = mapEventName(rawEvent);
    let mappedName = mapToolName(rawToolName);
    let mappedInput = { ...toolInput };
    if (!mappedInput.file_path) {
      const filePath = firstString(cur.file_path, cur.filePath);
      if (filePath) mappedInput.file_path = filePath;
    }
    if (!mappedInput.command) {
      const command = firstString(cur.command);
      if (command) mappedInput.command = command;
    }
    if (looksLikeMcp(rawToolName)) {
      const research = mapResearchTool(rawToolName, mappedInput);
      mappedName = research.tool_name;
      mappedInput = research.tool_input;
    }
    if (mappedName) out.tool_name = mappedName;
    if (Object.keys(mappedInput).length) out.tool_input = mappedInput;
  }

  if (rawEvent === 'subagentStop') {
    out.agent_type = firstString(cur.agent_type, cur.subagent_type, cur.subagentType, 'unknown');
    const parent = firstResolved(cur.parent_conversation_id, cur.parentConversationId);
    if (parent) out.parent_conversation_id = parent;
  }

  if (rawEvent === 'preCompact') {
    out.trigger = firstString(cur.trigger, 'unknown');
  }
  if (rawEvent === 'sessionEnd') {
    out.reason = firstString(cur.reason, 'unknown');
  }

  return out;
}

function extractAdditionalContext(hookStdout) {
  if (typeof hookStdout !== 'string') return '';
  const trimmed = hookStdout.trim();
  if (!trimmed) return '';

  let parsed = null;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const candidate = JSON.parse(lines[i]);
        if (candidate && typeof candidate === 'object') {
          parsed = candidate;
          break;
        }
      } catch {}
    }
  }

  if (!parsed || typeof parsed !== 'object') return '';
  const ctx = (parsed.hookSpecificOutput && typeof parsed.hookSpecificOutput === 'object'
    ? parsed.hookSpecificOutput.additionalContext
    : undefined) ?? parsed.systemMessage ?? parsed.additional_context ?? '';
  return typeof ctx === 'string' ? ctx.trim() : '';
}

function translateOutput(eventName, hookStdout, sessionId) {
  const additionalContext = extractAdditionalContext(hookStdout);
  const ev = eventName || '';
  if (ev === 'sessionStart' || ev === 'SessionStart') {
    const out = defaultResponse('sessionStart', sessionId);
    if (additionalContext) out.additional_context = additionalContext;
    return out;
  }
  if ((ev === 'beforeSubmitPrompt' || ev === 'UserPromptSubmit') && additionalContext) {
    return { additional_context: additionalContext };
  }
  // Live 2026-12-21 on this Grok Build client: postToolUse additional_context
  // is shown to the model. beforeSubmitPrompt output is continue/user_message
  // only, so notes must not be claimed on that event.
  if ((ev === 'postToolUse' || ev === 'PostToolUse') && additionalContext) {
    return { additional_context: additionalContext };
  }
  return {};
}

function defaultStateDir(env = process.env) {
  if (env.CARTOGRAPHER_HOOK_STATE_DIR) return env.CARTOGRAPHER_HOOK_STATE_DIR;
  const user = os.userInfo().username.replace(/[^a-z0-9_-]/gi, '_');
  return path.join(os.tmpdir(), 'cartographer-hook-launcher-' + user);
}

function pruneDedupDir(dir, now = Date.now()) {
  try {
    const names = fs.readdirSync(dir);
    const entries = [];
    for (const name of names) {
      const full = path.join(dir, name);
      try {
        const stat = fs.statSync(full);
        if (now - stat.mtimeMs > DEDUP_TTL_MS) {
          fs.unlinkSync(full);
        } else {
          entries.push({ full, mtimeMs: stat.mtimeMs });
        }
      } catch {}
    }
    if (entries.length > DEDUP_MAX_FILES) {
      entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
      const drop = entries.length - DEDUP_KEEP_FILES;
      for (let i = 0; i < drop; i++) {
        try { fs.unlinkSync(entries[i].full); } catch {}
      }
    }
  } catch {}
}

function dedupKey(translated) {
  const id = firstString(translated.tool_use_id);
  if (id) return 'id:' + id;
  const name = translated.tool_name;
  if (name === 'Write' || name === 'Edit') {
    const filePath = firstString(translated.tool_input && translated.tool_input.file_path);
    if (!filePath) return '';
    let mtime = '';
    try { mtime = String(fs.statSync(filePath).mtimeMs); } catch {}
    return 'path:' + filePath + ':' + mtime;
  }
  if (name === 'Bash') {
    const command = firstString(translated.tool_input && translated.tool_input.command);
    if (!command) return '';
    return 'bash:' + command + ':' + firstString(translated.generation_id);
  }
  return '';
}

function alreadyLogged(translated, stateDir) {
  if (!isResolved(translated.session_id)) return { skip: false, commit() {} };
  const keys = [];
  const id = firstString(translated.tool_use_id);
  if (id) keys.push('id:' + id);
  const pathOrBash = dedupKey({ ...translated, tool_use_id: '' });
  if (pathOrBash) keys.push(pathOrBash);
  if (!keys.length) return { skip: false, commit() {} };
  const dir = path.join(stateDir, 'cursor-dedup');
  const files = keys.map((key) => path.join(dir, crypto.createHash('sha256')
    .update(JSON.stringify([translated.session_id, key])).digest('hex').slice(0, 32)));
  for (const file of files) {
    try {
      // Date.now() only measures whole milliseconds. A fresh marker's
      // fractional mtime can otherwise look like a future timestamp.
      const written = Math.floor(fs.statSync(file).mtimeMs);
      const age = Date.now() - written;
      if (age >= 0 && age < DEDUP_TTL_MS) return { skip: true, commit() {} };
    } catch {} // An unseen tool id can still have a matching afterShellExecution.
  }
  return {
    skip: false,
    commit() {
      try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        // The digest and mtime suffice. The key can contain a full command.
        for (const file of files) fs.writeFileSync(file, '', { mode: 0o600 });
        pruneDedupDir(dir);
      } catch {}
    },
  };
}

function readStdin(stream = process.stdin) {
  return new Promise(resolve => {
    if (!stream || stream.isTTY) {
      resolve('');
      return;
    }
    let data = '';
    let settled = false;
    const done = () => {
      if (!settled) {
        settled = true;
        resolve(data);
      }
    };
    stream.setEncoding('utf8');
    stream.on('data', chunk => { data += chunk; });
    stream.once('end', done);
    stream.once('error', done);
  });
}

async function runTranslatedHook(scriptPath, translatedPayload, {
  timeoutMs = 10000,
  env = process.env,
  bash,
  spawnImpl = spawn,
} = {}) {
  const inputJson = JSON.stringify(translatedPayload) + '\n';
  let stdout = '';
  let resolveStdoutDone;
  const stdoutDone = new Promise(resolve => { resolveStdoutDone = resolve; });

  const result = await launchHook(scriptPath, {
    bash: bash || resolveBash(process.platform, env),
    timeoutMs,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    spawnImpl: (exe, spawnArgs, spawnOpts) => {
      const child = spawnImpl(exe, spawnArgs, spawnOpts);
      if (child.stdout) {
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.stdout.once('end', () => resolveStdoutDone());
        child.stdout.once('close', () => resolveStdoutDone());
      } else {
        resolveStdoutDone();
      }
      if (child.stderr) {
        child.stderr.resume();
      }
      if (child.stdin) {
        child.stdin.on('error', () => {});
        child.stdin.end(inputJson);
      }
      return child;
    },
  });

  if (!result.fault) {
    let drainTimer;
    await Promise.race([
      stdoutDone,
      new Promise(resolve => {
        drainTimer = setTimeout(resolve, 100);
        if (typeof drainTimer.unref === 'function') drainTimer.unref();
      }),
    ]);
    clearTimeout(drainTimer);
  }

  return { ...result, stdout };
}

async function main(args = process.argv.slice(2), opts = {}) {
  const env = opts.env || process.env;
  const stdout = opts.stdout || process.stdout;
  const stderr = opts.stderr || process.stderr;
  const hookDir = opts.hookDir || __dirname;
  const [name = '', budget = '10000'] = args;

  const rawStdin = opts.stdinText !== undefined ? opts.stdinText : await readStdin(opts.stdin || process.stdin);
  let cursorPayload = null;
  if (typeof rawStdin === 'string' && rawStdin.trim()) {
    try {
      const parsed = JSON.parse(rawStdin);
      if (parsed && typeof parsed === 'object') cursorPayload = parsed;
    } catch {}
  }

  const eventName = rawEventName(cursorPayload) || inferEventFromHook(name);
  const sessionId = resolveSessionId(cursorPayload, env);

  const emit = obj => {
    stdout.write(JSON.stringify(obj) + '\n');
  };

  if (env.CARTOGRAPHER_HOOK_ACTIVE === '1') {
    emit(defaultResponse(eventName, sessionId));
    return 0;
  }

  const timeoutMs = Number(budget);
  const allowCustomScript = Boolean(opts.scriptPath);
  if (
    args.length < 1 ||
    args.length > 2 ||
    (!allowCustomScript && !HOOKS.has(name)) ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 100 ||
    timeoutMs > 10000
  ) {
    stderr.write('[cartographer cursor-hook] Invalid hook name or timeout\n');
    emit(defaultResponse(eventName, sessionId));
    return 0;
  }

  if (!cursorPayload) {
    emit(defaultResponse(eventName, sessionId));
    return 0;
  }

  // Claiming a note is delivery. Only postToolUse additional_context is shown
  // to this Grok Build model, so any other event must leave the note waiting.
  if (name === 'deliver-notes-on-prompt.sh') {
    const ev = eventName || '';
    if (ev !== 'postToolUse' && ev !== 'PostToolUse') {
      emit(defaultResponse(eventName, sessionId));
      return 0;
    }
  }

  // Match the shell logger's opt-in before inspecting files or writing markers.
  if (name === 'log-tool-use.sh' && env.CARTOGRAPHER_LOG_TOOL_USE !== 'true') {
    emit(defaultResponse(eventName, sessionId));
    return 0;
  }

  const stateDir = opts.stateDir || defaultStateDir(env);
  const breaker = path.join(stateDir, 'failed-at');

  let release;
  try {
    try {
      if (Date.now() - Number(fs.readFileSync(breaker, 'utf8')) < COOLDOWN_MS) {
        emit(defaultResponse(eventName, sessionId));
        return 0;
      }
    } catch {}

    release = acquireSlot(stateDir);
    if (!release) {
      stderr.write('[cartographer cursor-hook] Concurrent hook limit reached; skipped\n');
      emit(defaultResponse(eventName, sessionId));
      return 0;
    }

    const translated = translateInput(cursorPayload, env);
    const dedup = (name === 'log-tool-use.sh' || name === 'log-research.sh')
      ? alreadyLogged(translated, stateDir)
      : { skip: false, commit() {} };
    if (dedup.skip) {
      emit(defaultResponse(eventName, sessionId));
      return 0;
    }

    const childEnv = {
      ...env,
      CARTOGRAPHER_PROVIDER: 'cursor',
    };
    if (isResolved(translated.session_id)) {
      childEnv.CARTOGRAPHER_SESSION_ID = translated.session_id.trim();
    }

    const scriptPath = opts.scriptPath || path.join(hookDir, name);
    const result = await runTranslatedHook(scriptPath, translated, {
      timeoutMs,
      env: childEnv,
      bash: opts.bash,
      spawnImpl: opts.spawnImpl,
    });

    if (result.fault) {
      try { fs.writeFileSync(breaker, String(Date.now())); } catch {}
      stderr.write('[cartographer cursor-hook] ' + result.fault + '; hooks paused for 30 seconds\n');
      emit(defaultResponse(eventName, sessionId));
      return 0;
    }

    dedup.commit();
    emit(translateOutput(eventName, result.stdout, sessionId || translated.session_id));
    return 0;
  } catch (error) {
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      fs.writeFileSync(breaker, String(Date.now()));
    } catch {}
    stderr.write('[cartographer cursor-hook] ' + error.message + '; no retry\n');
    emit(defaultResponse(eventName, sessionId));
    return 0;
  } finally {
    if (release) release();
  }
}

module.exports = {
  translateInput,
  translateOutput,
  defaultResponse,
  inferEventFromHook,
  extractAdditionalContext,
  resolveSessionId,
  alreadyLogged,
  dedupKey,
  main,
};

if (require.main === module) {
  main().then(code => { process.exitCode = code; });
}
