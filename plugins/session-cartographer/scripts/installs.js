#!/usr/bin/env node
// Which copies of Session Cartographer the agents on this machine run, whether
// they are the same build, and one command to bring the others up to this one.
//
// Claude Code, Codex, Antigravity and Cursor each keep their own copy of the plugin,
// and all of them share one recall service. Updating one agent and not the
// others leaves copies out of step. Until 2026-12-10 every copy replaced a
// service that was not exactly its own version, so two copies one release apart
// restarted the shared service at nearly every switch between agents (about 50
// reloads of 5-11 s in two weeks on the machine where it was found, 2026-12-10,
// each a window for a recall to drop to the portable CLI for a minute or more).
// Copies with that day's fix keep a newer service, but an older copy still
// replaces it, and that cannot be changed in a copy already installed. So the
// copies have to say when they are out of step.
//
// How a copy is known: each one records itself (its root, version and a hash
// of its runtime scripts) in installs.json beside the user config when an
// agent starts a session with it (the session-start hook), so a checkout that
// only ran a command or a test is not listed. A copy from before this file
// existed cannot record itself, and those are the copies that most need
// naming, so the places the install doc puts each agent's copy are read too. Records are checked against the disk each time they are
// read, so the notice ends as soon as the lagging copy is updated.
//
// This repository's own source checkout is listed but not counted while no
// agent has started a session with it: it is meant to run ahead of the release
// between packages, and counting it told every session on 2026-12-22 that the
// copies were out of step when every agent's copy was the same build.
//
//   node scripts/installs.js status [--json]   list copies; exit 1 if out of step
//   node scripts/installs.js update [--dry-run] [--allow-dirty]
//                       after reinstalling Codex, asks Codex whether it still
//                       runs the hooks; exit 1 if they need approving again
//
// Run with: node scripts/installs.js status

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readJson, turboConfigPath, writeJsonAtomic } from './turbo-common.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const OWN_ROOT = path.resolve(here, '..');

// A copy not seen for this long is treated as abandoned, not as out of step.
const FORGET_AFTER_MS = 30 * 24 * 3600 * 1000;
// A copy re-records itself at most this often; sessions start many times a day.
const RECORD_EVERY_MS = 6 * 3600 * 1000;
const PLUGIN_ID = 'session-cartographer@session-cartographer';

export function installsPath(env = process.env) {
  return path.join(path.dirname(turboConfigPath(env)), 'installs.json');
}

/**
 * Hash of what a copy runs, plus its version. Two copies with one version
 * number can still differ: a development checkout, or a cache refreshed before
 * a fix landed under the same version. Only file names, contents and the
 * version count, so the same build hashes the same wherever it is copied.
 *
 * Counted: the top-level runtime scripts (cartographer-search.sh is the one
 * shell script every recall goes through; the rest of the shell layer differs
 * between a checkout and its packaged plugin and is left out), and the Explorer
 * server, UI and shared code, which copy-plugin-runtime.sh mirrors whole. The
 * Explorer was left out until 0.11.1, so a copy with a stale train view and an
 * older version label read as "the same build" and update skipped it.
 */
export function buildOf(root) {
  const scriptsDir = path.join(root, 'scripts');
  let names;
  try { names = fs.readdirSync(scriptsDir); } catch { return null; }
  const hash = crypto.createHash('sha256');
  let counted = 0;
  const add = (relative, body) => {
    hash.update(`${relative}\0${body.length}\0`);
    hash.update(body);
    counted += 1;
  };
  for (const name of names.sort()) {
    if (!/\.(js|mjs|cjs|awk)$/.test(name) && name !== 'cartographer-search.sh') continue;
    let body;
    try { body = fs.readFileSync(path.join(scriptsDir, name)); } catch { continue; }
    add(`scripts/${name}`, body);
  }
  // Scripts gate the hash: a directory with none is not a copy at all.
  if (!counted) return null;
  for (const relative of explorerFiles(root)) {
    let body;
    try { body = fs.readFileSync(path.join(root, relative)); } catch { continue; }
    add(relative, body);
  }
  const version = readJson(path.join(root, 'package.json'), {})?.version;
  hash.update(`version\0${typeof version === 'string' ? version : ''}`);
  return hash.digest('hex').slice(0, 12);
}

const EXPLORER_DIRS = ['explorer/server', 'explorer/src', 'explorer/shared'];
const EXPLORER_CODE = /\.(js|jsx|mjs|cjs|ts|tsx|css|json|html)$/;

/** The mirrored Explorer source files, as sorted slash-separated relative paths. */
function explorerFiles(root) {
  const out = [];
  const walk = (relative) => {
    let entries;
    try { entries = fs.readdirSync(path.join(root, relative), { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      // Dependencies, build output and dotfiles are not part of what ships.
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist') continue;
      const child = `${relative}/${entry.name}`;
      if (entry.isDirectory()) walk(child);
      // Code only: notes an agent's memory tool drops into a copy (CLAUDE.md) are not the build.
      else if (entry.isFile() && EXPLORER_CODE.test(entry.name)) out.push(child);
    }
  };
  for (const dir of EXPLORER_DIRS) walk(dir);
  return out.sort();
}

const slashed = (value) => String(value).replace(/\\/g, '/');

/** How a copy is updated, from where it sits. `directory` is anything else. */
export function kindOf(root) {
  const where = slashed(root);
  if (/\/\.gemini\/(config\/)?plugins\//.test(where)) return 'antigravity';
  if (/\/\.codex\/plugins\/cache\//.test(where)) return 'codex';
  if (/\/\.claude\/plugins\/cache\//.test(where)) return 'claude';
  if (/\/\.cursor\/plugins\//.test(where)) return 'cursor';
  return 'directory';
}

const AGENT_NAMES = { antigravity: 'Antigravity', codex: 'Codex', claude: 'Claude Code', cursor: 'Cursor' };

// The agent whose session is running this process, when its environment says.
function agentFromEnv(env = process.env) {
  if (env.CARTOGRAPHER_PROVIDER && AGENT_NAMES[env.CARTOGRAPHER_PROVIDER]) return env.CARTOGRAPHER_PROVIDER;
  if (env.ANTIGRAVITY_CONVERSATION_ID || env.ANTIGRAVITY_AGENT) return 'antigravity';
  if (env.CURSOR_CONVERSATION_ID) return 'cursor';
  if (env.CODEX_THREAD_ID || env.CODEX_SESSION_ID) return 'codex';
  if (env.CLAUDE_CODE_SESSION_ID || env.CLAUDE_SESSION_ID || env.CLAUDECODE) return 'claude';
  return null;
}

export function describeInstall(root) {
  const version = readJson(path.join(root, 'package.json'), {})?.version;
  const build = buildOf(root);
  if (typeof version !== 'string' || !build) return null;
  return { root, version, build, kind: kindOf(root) };
}

const agentHome = (env = process.env) => env.CARTOGRAPHER_AGENT_HOME || os.homedir();

/**
 * Copies where docs/RELEASE_INSTALL.md puts them, for the ones too old to
 * record themselves. Antigravity and Cursor each read one fixed directory. Codex keeps a
 * cache per version; the highest is the one it loads. Claude Code runs a
 * directory marketplace in place and anything else from its cache, so its
 * marketplace record decides which of the two is the copy in use.
 */
export function conventionalInstalls(env = process.env) {
  const home = agentHome(env);
  const found = [];
  const add = (root, agent) => { if (root && fs.existsSync(path.join(root, 'package.json'))) found.push({ root, agent }); };

  add(path.join(home, '.gemini', 'config', 'plugins', 'session-cartographer'), 'antigravity');
  // Cursor was missing until 2026-12-22, so its copy sat at 0.11.0 beside 0.11.2 unreported.
  add(path.join(home, '.cursor', 'plugins', 'local', 'session-cartographer'), 'cursor');

  const codexCache = path.join(home, '.codex', 'plugins', 'cache', 'session-cartographer', 'session-cartographer');
  let versions = [];
  try { versions = fs.readdirSync(codexCache); } catch {}
  const newest = versions.filter((name) => versionKey(name)).sort(compareVersions).pop();
  if (newest) add(path.join(codexCache, newest), 'codex');

  const claude = path.join(home, '.claude', 'plugins');
  const marketplace = readJson(path.join(claude, 'known_marketplaces.json'), {})?.['session-cartographer']?.source;
  if (marketplace?.source === 'directory' && typeof marketplace.path === 'string') {
    add(path.join(marketplace.path, 'plugins', 'session-cartographer'), 'claude');
  } else {
    const installed = readJson(path.join(claude, 'installed_plugins.json'), {})?.plugins?.[PLUGIN_ID];
    add(Array.isArray(installed) ? installed[0]?.installPath : null, 'claude');
  }
  return found;
}

function readRegistry(env = process.env) {
  const data = readJson(installsPath(env), null);
  return data && typeof data.installs === 'object' && data.installs ? data.installs : {};
}

/**
 * Note that an agent started a session with this copy. Called through the
 * session-start hook; must never throw: a failed write only delays the notice.
 */
export function recordInstall(env = process.env, root = OWN_ROOT, now = Date.now()) {
  try {
    const own = describeInstall(root);
    if (!own) return;
    const installs = readRegistry(env);
    const previous = installs[root];
    const agent = AGENT_NAMES[own.kind] ? own.kind : agentFromEnv(env);
    const agents = [...new Set([...(previous?.agents ?? []), ...(agent ? [agent] : [])])].sort();
    const unchanged = previous
      && previous.version === own.version
      && previous.build === own.build
      && agents.length === (previous.agents ?? []).length
      && now - Date.parse(previous.last_seen) < RECORD_EVERY_MS;
    if (unchanged) return;
    installs[root] = { version: own.version, build: own.build, agents, last_seen: new Date(now).toISOString() };
    fs.mkdirSync(path.dirname(installsPath(env)), { recursive: true });
    writeJsonAtomic(installsPath(env), { version: 1, installs });
  } catch {}
}

/**
 * A git checkout of this repository: its root (where scripts/installs.js also
 * runs) or the plugin packaged inside it (<checkout>/plugins/session-cartographer).
 * Worktrees carry a .git file, not a directory, so either counts.
 */
export function isSourceCheckout(root) {
  if (slashed(root).endsWith('/plugins/session-cartographer')) {
    return fs.existsSync(path.join(root, '..', '..', '.git'));
  }
  return fs.existsSync(path.join(root, '.git'))
    && fs.existsSync(path.join(root, 'plugins', 'session-cartographer', 'package.json'));
}

/**
 * Recorded copies as they are on disk now. A copy that was removed, or not
 * seen for a month, is left out; version and build are read again, so an
 * updated copy reads as updated without having run since.
 */
export function readInstalls(env = process.env, { ownRoot = OWN_ROOT, now = Date.now() } = {}) {
  const installs = readRegistry(env);
  const conventional = new Map(conventionalInstalls(env).map(({ root, agent }) => [root, agent]));
  const roots = new Set([...Object.keys(installs), ...conventional.keys(), ownRoot]);
  const out = [];
  for (const root of roots) {
    const recorded = installs[root];
    // A copy at an agent's install location is in use for as long as it is there.
    if (root !== ownRoot && !conventional.has(root)) {
      if (!recorded || now - Date.parse(recorded.last_seen) > FORGET_AFTER_MS) continue;
    }
    const live = describeInstall(root);
    if (!live) continue;
    const agents = new Set(recorded?.agents ?? []);
    if (conventional.has(root)) agents.add(conventional.get(root));
    const own = root === ownRoot;
    out.push({
      ...live,
      agents: [...agents].sort(),
      last_seen: recorded?.last_seen ?? null,
      own,
      // A checkout no agent runs is development work, not a copy in use. The
      // copy installs.js runs from always counts, so `update` still refuses to
      // put an older checkout over newer copies.
      checkout: !own && !agents.size && isSourceCheckout(root),
    });
  }
  return out.sort((a, b) => Number(b.own) - Number(a.own) || a.root.localeCompare(b.root));
}

function versionKey(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(version));
  return match ? match.slice(1).map(Number) : null;
}

/** Negative when a is older than b; 0 when equal or when either does not parse. */
export function compareVersions(a, b) {
  const left = versionKey(a);
  const right = versionKey(b);
  if (!left || !right) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return 0;
}

export function labelOf(install) {
  const names = install.agents.map((agent) => AGENT_NAMES[agent]).filter(Boolean);
  if (names.length) return names.join(' and ');
  return AGENT_NAMES[install.kind] ?? install.root;
}

/**
 * How the copies differ, from this copy's side: `behind` are older releases
 * than the newest, `differ` share the newest version number but not its
 * scripts. Null when every copy is the same build.
 */
export function installSkew(all) {
  const installs = all.filter((install) => !install.checkout);
  if (installs.length < 2) return null;
  if (new Set(installs.map((install) => install.build)).size === 1) return null;
  const newest = installs.reduce((top, install) => (compareVersions(install.version, top.version) > 0 ? install : top));
  const own = installs.find((install) => install.own) ?? null;
  const behind = installs.filter((install) => compareVersions(install.version, newest.version) < 0);
  const atNewest = installs.filter((install) => compareVersions(install.version, newest.version) === 0);
  // Same number, different scripts: neither can be called newer, so the build
  // most copies share is the reference and the others are named. A tie goes to
  // this copy, the one whose scripts the reader can vouch for.
  const counts = new Map();
  for (const install of atNewest) counts.set(install.build, (counts.get(install.build) ?? 0) + 1);
  const ownAtNewest = own && atNewest.includes(own) ? own : null;
  let common = ownAtNewest?.build ?? atNewest[0].build;
  for (const [build, count] of counts) {
    if (count > counts.get(common)) common = build;
  }
  const differ = atNewest.filter((install) => install.build !== common);
  const reference = ownAtNewest;
  // Where to run `update` from: this copy when it is at the newest version,
  // so that a lagging copy is never used to overwrite a newer one.
  const updateFrom = reference ?? newest;
  return { newest: newest.version, behind, differ, own, updateFrom };
}

/** One sentence for a person, or null when the copies agree. */
export function skewNotice(skew) {
  if (!skew) return null;
  const parts = [];
  for (const install of skew.behind) {
    parts.push(`${install.own ? 'this copy' : `${labelOf(install)}'s copy`} is ${install.version}`);
  }
  for (const install of skew.differ) {
    parts.push(`${install.own ? 'this copy' : `${labelOf(install)}'s copy`} is a different build of ${install.version}`);
  }
  if (!parts.length) return null;
  return `Session Cartographer copies are out of step (newest is ${skew.newest}): ${parts.join('; ')}. `
    + 'Mixed copies restart the shared recall service when you switch agents. '
    + `Update them together: node "${path.join(skew.updateFrom.root, 'scripts', 'installs.js')}" update`;
}

/** The directory an agent copies as its plugin: this root, or the one packaged inside a checkout. */
export function pluginRootOf(root) {
  if (fs.existsSync(path.join(root, 'hooks.json')) || fs.existsSync(path.join(root, '.codex-plugin'))) return root;
  const nested = path.join(root, 'plugins', 'session-cartographer');
  return fs.existsSync(path.join(nested, 'hooks.json')) ? nested : null;
}

function gitDirty(root) {
  try {
    const out = execFileSync('git', ['-C', root, 'status', '--porcelain'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return out.trim() !== '';
  } catch {
    return false; // not a git work tree: a release archive, nothing to be dirty
  }
}

function findBin(name, extra = []) {
  const override = process.env[`CARTOGRAPHER_${name.toUpperCase()}_BIN`];
  if (override) return override;
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const candidate = path.join(dir, name);
    if (dir && fs.existsSync(candidate)) return candidate;
  }
  return extra.find((candidate) => fs.existsSync(candidate)) ?? null;
}

/**
 * What `update` would do for each copy that is not this build. Antigravity
 * reads a plain directory, so it is copied (after a backup beside it). Codex
 * and Claude Code own their caches, so their own CLI reinstalls from the
 * marketplace each has configured. Any other directory is a checkout or an
 * extracted archive that only its owner should move.
 */
export function planUpdate(installs, { ownRoot = OWN_ROOT } = {}) {
  const own = installs.find((install) => install.own);
  const source = pluginRootOf(ownRoot);
  const steps = [];
  for (const install of installs) {
    if (install.own || install.checkout || !own || install.build === own.build) continue;
    const step = { install, label: labelOf(install) };
    if (install.kind === 'antigravity' || install.kind === 'cursor') {
      steps.push({ ...step, action: 'copy', source });
    } else if (install.kind === 'codex') {
      const bin = findBin('codex', [
        '/Applications/ChatGPT.app/Contents/Resources/codex',
        '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
      ]);
      steps.push({ ...step, action: 'cli', bin, args: ['plugin', 'add', PLUGIN_ID] });
    } else if (install.kind === 'claude') {
      steps.push({ ...step, action: 'cli', bin: findBin('claude'), args: ['plugin', 'update', PLUGIN_ID] });
    } else {
      steps.push({ ...step, action: 'manual' });
    }
  }
  return steps;
}

function backupOf(root, now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, '').slice(0, 15);
  const target = path.join(path.dirname(path.dirname(root)), `${path.basename(root)}-backup-${stamp}`);
  fs.cpSync(root, target, { recursive: true });
  return target;
}

export function runUpdate(steps, { dryRun = false } = {}) {
  const lines = [];
  let failed = false;
  let codexBin = null; // set once Codex has reinstalled, so its hook approval can be checked
  for (const step of steps) {
    const { install, label } = step;
    const from = `${install.version} (${install.build})`;
    if (step.action === 'manual') {
      lines.push(`${label}: ${install.root} is a checkout or an extracted archive at ${from}. Move it to the release you want yourself.`);
      continue;
    }
    if (step.action === 'copy') {
      if (!step.source) { lines.push(`${label}: no packaged plugin found beside this copy to install from.`); failed = true; continue; }
      if (dryRun) { lines.push(`${label}: would back up ${install.root} and copy ${step.source} over it.`); continue; }
      const backup = backupOf(install.root);
      fs.cpSync(step.source, install.root, { recursive: true, force: true });
      const restart = install.kind === 'cursor' ? 'Restart Cursor.' : 'Start a new Antigravity chat.';
      lines.push(`${label}: updated from ${from}. Previous copy kept at ${backup}. ${restart}`);
      continue;
    }
    const command = `${path.basename(step.bin ?? label.toLowerCase())} ${step.args.join(' ')}`;
    if (!step.bin) { lines.push(`${label}: its command line tool was not found. Run: ${command}`); failed = true; continue; }
    if (dryRun) { lines.push(`${label}: would run ${command} (reinstalls from the marketplace ${label} has configured).`); continue; }
    const result = spawnSync(step.bin, step.args, { encoding: 'utf8' });
    if (result.status !== 0) {
      lines.push(`${label}: ${command} failed: ${(result.stderr || result.stdout || '').trim().split('\n').pop()}`);
      failed = true;
      continue;
    }
    lines.push(`${label}: ran ${command}. Restart ${label}.`);
    if (install.kind === 'codex') codexBin = step.bin;
  }
  return { lines, failed, codexBin };
}

/**
 * Whether Codex still runs this plugin's hooks, asked of Codex itself.
 *
 * Codex runs a plugin hook only while the hash it stores for the user's
 * approval matches the installed plugin, and that hash covers more than
 * hooks/codex-hooks.json: on 2026-12-19 a reinstall that left that file
 * byte-identical still turned all 16 hooks from "trusted" to "modified".
 * A modified hook is skipped without a word, so Codex logs no events and
 * receives no notes (that went unseen from 2026-12-08 to 2026-12-18). The
 * approval belongs to the user, so this only reports it.
 *
 * `codex app-server` speaks JSON-RPC on stdio and exits at end of input before
 * it answers hooks/list, so the exchange is asynchronous and bounded.
 */
export function codexHookTrust(bin, { cwd = os.homedir(), timeoutMs = 20000 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let child;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child?.kill(); } catch {}
      resolve(value);
    };
    const timer = setTimeout(() => finish({ error: `no answer in ${Math.round(timeoutMs / 1000)} s` }), timeoutMs);
    try {
      child = spawn(bin, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'] });
    } catch (error) {
      finish({ error: error.message });
      return;
    }
    child.on('error', (error) => finish({ error: error.message }));
    child.on('close', (code) => finish({ error: `codex app-server exited (${code}) before answering` }));
    const send = (message) => { try { child.stdin.write(`${JSON.stringify(message)}\n`); } catch {} };
    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id === 1) {
          send({ method: 'initialized' });
          send({ id: 2, method: 'hooks/list', params: { cwds: [cwd] } });
        } else if (message.id === 2) {
          if (message.error) { finish({ error: message.error.message || 'hooks/list failed' }); return; }
          const hooks = (message.result?.data ?? []).flatMap((entry) => entry.hooks ?? [])
            .filter((hook) => String(hook.key ?? '').startsWith(`${PLUGIN_ID}:`));
          finish({
            total: hooks.length,
            untrusted: hooks.filter((hook) => hook.trustStatus !== 'trusted')
              .map((hook) => ({ key: hook.key, status: hook.trustStatus ?? 'unknown' })),
          });
          return;
        }
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'cartographer-installs', version: '1' } } });
  });
}

/** What the user has to do, if anything, for Codex to run the hooks again. */
export function trustNotice(trust) {
  const restart = 'then quit the Codex app completely (Cmd-Q for ChatGPT) and reopen it: threads already open keep skipping the hooks until then';
  if (!trust || trust.error) {
    return `Codex: could not ask Codex whether it still runs the cartographer hooks (${trust?.error ?? 'no answer'}). `
      + `A reinstall usually needs them approved again: check under /hooks in Codex, ${restart}.`;
  }
  if (trust.total === 0) {
    return 'Codex: Codex lists no cartographer hooks for this machine, so it logs no events and delivers no notes. Check that the plugin is enabled in Codex.';
  }
  if (!trust.untrusted.length) return `Codex: all ${trust.total} cartographer hooks are approved.`;
  const statuses = [...new Set(trust.untrusted.map((hook) => hook.status))].join(', ');
  return `Codex: ${trust.untrusted.length} of ${trust.total} cartographer hooks are no longer approved (${statuses}), `
    + 'and Codex skips them without saying so: no events are logged and no notes are delivered. '
    + `Approve them under /hooks in Codex, ${restart}.`;
}

function statusLines(installs, skew) {
  const lines = installs.map((install) => {
    const who = install.own ? `this copy${install.agents.length ? ` (${labelOf(install)})` : ''}`
      : install.checkout ? 'source checkout that no agent runs, not counted' : labelOf(install);
    return `${install.version}  ${install.build}  ${who}  ${install.root}`;
  });
  lines.push('');
  const counted = installs.filter((install) => !install.checkout);
  lines.push(skewNotice(skew) ?? (counted.length > 1
    ? 'Every recorded copy is the same build.'
    : 'Only this copy was found. Other agents appear here once the plugin is installed for them.'));
  return lines;
}

async function main(argv) {
  const [command = 'status', ...flags] = argv;
  const has = (flag) => flags.includes(flag);
  if (command === 'status') {
    const installs = readInstalls();
    const skew = installSkew(installs);
    if (has('--json')) console.log(JSON.stringify({ installs, skew: Boolean(skew), notice: skewNotice(skew) }, null, 2));
    else console.log(statusLines(installs, skew).join('\n'));
    process.exitCode = skew ? 1 : 0;
    return;
  }
  if (command === 'update') {
    if (!has('--dry-run') && !has('--allow-dirty') && gitDirty(OWN_ROOT)) {
      // An install copies the tree as it is on disk, uncommitted work included.
      console.error(`${OWN_ROOT} has uncommitted changes. Commit them or run from a clean copy; --allow-dirty installs them as they are.`);
      process.exitCode = 2;
      return;
    }
    const installs = readInstalls();
    const skew = installSkew(installs);
    if (skew && skew.behind.some((install) => install.own)) {
      // Updating from here would put an older release over newer copies.
      console.error(`This copy is ${skew.own.version} and the newest is ${skew.newest}. Run the update from the newest copy:\n`
        + `  node "${path.join(skew.updateFrom.root, 'scripts', 'installs.js')}" update`);
      process.exitCode = 2;
      return;
    }
    const steps = planUpdate(installs);
    if (!steps.length) { console.log('Every recorded copy is already this build.'); return; }
    const { lines, failed, codexBin } = runUpdate(steps, { dryRun: has('--dry-run') });
    let untrusted = false;
    if (codexBin) {
      // Every reinstall so far has cost the user's approval of the hooks.
      const trust = await codexHookTrust(codexBin);
      untrusted = Boolean(trust.error || !trust.total || trust.untrusted.length);
      lines.push(trustNotice(trust));
    }
    console.log(lines.join('\n'));
    if (!has('--dry-run')) {
      const after = installSkew(readInstalls());
      console.log(after ? `\nStill out of step. ${skewNotice(after)}` : '\nEvery recorded copy is now the same build.');
      process.exitCode = failed || after || untrusted ? 1 : 0;
    }
    return;
  }
  console.error('Usage: installs.js status [--json] | update [--dry-run] [--allow-dirty]');
  process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  await main(process.argv.slice(2));
}
