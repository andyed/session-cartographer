#!/usr/bin/env node
/**
 * workspace-digest.js — what a session needs to know when it starts in the
 * workspace root rather than in one repo: the products, what they are called,
 * and what happened in each since yesterday, on every machine.
 *
 * Off until <config dir>/workspace.json exists:
 *   { "machine": "BIGFU",
 *     "peers": [{ "name": "cylon", "ssh": "cylon", "dev": "~/Documents/dev",
 *                 "scripts": "session-cartographer/plugins/session-cartographer/scripts",
 *                 "path": "/opt/homebrew/bin" }] }
 *
 *   --hook        print SessionStart JSON from saved summaries, refresh behind it
 *   --render      print the digest text
 *   --refresh     rebuild the saved summaries (local git and logs, peers by ssh)
 *   --scope-note  print the one-line recall scope notice
 *
 * A start never waits on the network. It reads .carto/workspace/<machine>.json
 * and prints how old each one is; a peer that cannot be reached keeps its last
 * summary and is reported as unreachable.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { registryConfigDir, resolveProjectRegistryPath, parseRegistry } from './project-registry.js';

const SELF = fileURLToPath(import.meta.url);
const HERE = path.dirname(SELF);
const REFRESH_AFTER_MS = 5 * 60_000;
const LOCK_STALE_MS = 3 * 60_000;
const COMMAND_TIMEOUT_MS = 45_000;

export function loadConfig(env = process.env) {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(registryConfigDir(env), 'workspace.json'), 'utf8'));
    if (typeof config.machine !== 'string' || !config.machine) return null;
    return { machine: config.machine, peers: Array.isArray(config.peers) ? config.peers : [] };
  } catch { return null; }
}

const devDir = (env = process.env) => env.CARTOGRAPHER_DEV_DIR || path.join(os.homedir(), 'Documents', 'dev');
const storeDir = (env = process.env) => path.join(devDir(env), '.carto', 'workspace');
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };

function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}

export function loadProducts(env = process.env) {
  try {
    const file = resolveProjectRegistryPath(env);
    const products = file && parseRegistry(file).products;
    return Array.isArray(products) ? products : [];
  } catch { return []; }
}

/** Exact member names win over prefixes, and a longer prefix over a shorter one. */
export function productFor(name, products) {
  const key = String(name).toLowerCase();
  const exact = products.find((p) => (p.members || []).some((m) => m.toLowerCase() === key));
  if (exact) return exact;
  let best = null;
  let length = 0;
  for (const product of products) {
    for (const prefix of product.prefixes || []) {
      if (key.startsWith(prefix.toLowerCase()) && prefix.length > length) { best = product; length = prefix.length; }
    }
  }
  return best;
}

// ─── Refresh ───

const run = (command, args, options = {}) => new Promise((resolve, reject) => {
  execFile(command, args, { timeout: COMMAND_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, windowsHide: true, ...options },
    (error, stdout, stderr) => {
      if (error) reject(new Error(String(stderr || error.message).trim().split('\n').pop().slice(0, 200)));
      else resolve(stdout);
    });
});

/** Two day digests (yesterday, today) reduced to ids that can be merged without double counting. */
export function summarize(digests) {
  const projects = new Map();
  for (const digest of digests) {
    for (const p of digest.projects || []) {
      const row = projects.get(p.name)
        || { name: p.name, outside: p.kind === 'non_repo', sessions: [], shas: [], dirty: 0, unpushed: 0 };
      for (const s of p.sessions || []) if (s.id && !row.sessions.includes(s.id)) row.sessions.push(s.id);
      for (const c of [...(p.commits || []), ...(p.git_only_commits || [])]) {
        // A rebased commit was logged under its old hash; its replacement is counted instead.
        if (c.status === 'rewritten' || c.status === 'missing') continue;
        const sha = String(c.sha || c.hash || c.short || '').slice(0, 7);
        if (sha && !row.shas.includes(sha)) row.shas.push(sha);
      }
      if (p.repo) { row.dirty = Number(p.repo.dirty) || 0; row.unpushed = Number(p.repo.unpushed) || 0; }
      projects.set(p.name, row);
    }
  }
  return [...projects.values()];
}

const digestArgs = (day) => ['--day', day, '--json'];

async function localSummary(env) {
  const digests = await Promise.all(['yesterday', 'today'].map(async (day) =>
    JSON.parse(await run(process.execPath, [path.join(HERE, 'session-digest.js'), ...digestArgs(day)], { env }))));
  return summarize(digests);
}

async function peerSummary(peer) {
  // One connection. Each digest is a single JSON document; the marker splits them.
  const script = [
    peer.path ? `export PATH=${peer.path}:$PATH` : ':',
    `cd ${peer.dev}`,
    `node ${peer.scripts}/session-digest.js --day yesterday --json`,
    'echo "@@DAY@@"',
    `node ${peer.scripts}/session-digest.js --day today --json`,
  ].join(' && ');
  const out = await run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', peer.ssh, script]);
  return summarize(out.split('@@DAY@@').map((part) => JSON.parse(part)));
}

/** Roadmap area titles from the default branch, so a stale checkout still answers. */
async function roadmapAreas(products, env) {
  const areas = {};
  await Promise.all(products.map(async (product) => {
    const repo = [product.repo, ...(product.members || [])].map((name) => path.join(devDir(env), name))
      .find((dir) => fs.existsSync(path.join(dir, 'roadmap.toml')));
    if (!repo) return;
    let text = '';
    for (const ref of ['origin/HEAD', 'origin/main', 'origin/master', 'HEAD']) {
      try { text = await run('git', ['-C', repo, 'show', `${ref}:roadmap.toml`]); break; } catch { /* next ref */ }
    }
    const titles = text.split(/\r?\n(?=\[)/).filter((block) => /^\[\[area\]\]/.test(block))
      .map((block) => (block.match(/^(?:title|name)\s*=\s*"([^"]+)"/m) || [])[1]).filter(Boolean);
    areas[product.id] = { folder: path.basename(repo), titles };
  }));
  return areas;
}

export async function refresh(env = process.env, now = Date.now()) {
  const config = loadConfig(env);
  if (!config) return;
  const dir = storeDir(env);
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, 'refresh.lock');
  try { if (now - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) fs.rmSync(lock, { force: true }); } catch { /* no lock */ }
  try { fs.writeFileSync(lock, String(process.pid), { flag: 'wx' }); } catch { return; }
  const save = async (name, work) => {
    const file = path.join(dir, `${name}.json`);
    const previous = readJson(file) || {};
    try {
      writeJson(file, { ...await work(), fetched_at: new Date().toISOString() });
    } catch (error) {
      writeJson(file, { ...previous, failed_at: new Date().toISOString(), error: error.message });
    }
  };
  try {
    await Promise.all([
      save(config.machine, async () => {
        const [projects, areas] = await Promise.all([localSummary(env), roadmapAreas(loadProducts(env), env)]);
        return { projects, areas };
      }),
      ...config.peers.map((peer) => save(peer.name, async () => ({ projects: await peerSummary(peer) }))),
    ]);
  } finally { fs.rmSync(lock, { force: true }); }
}

// ─── Render ───

function age(iso, now) {
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  if (minutes < 60) return `${minutes} min old`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h old`;
  return `${Math.round(minutes / 1440)} days old`;
}

export function scopeNote(config, lead = 'this searched') {
  if (!config || !config.peers.length) return '';
  return config.peers.map((peer) => `Scope: ${lead} ${config.machine}'s history only. ${peer.name}'s is separate,`
    + ` so a miss here does not mean it never happened. Search ${peer.name}: ssh ${peer.ssh} '${peer.path ? `PATH=${peer.path}:$PATH ` : ''}`
    + `CARTOGRAPHER_PURPOSE=remember bash ${peer.dev}/${peer.scripts}/cartographer-search.sh "<terms>" --limit 10'`).join('\n');
}

// Names the logs produce that are not projects: session UUIDs and the managed worktree folder.
const NOT_A_PROJECT = /^(worktrees|[0-9a-f]{8}-[0-9a-f]{4}-.*)$/i;

const label = (p) => `${p.name}${p.aka && p.aka.length ? ` (aka ${p.aka.join(', ')})` : ''}`;

export function render({ config, products, summaries, now = Date.now() }) {
  const names = [config.machine, ...config.peers.map((p) => p.name)];
  const groups = new Map();
  const loose = new Set();
  const outside = [];
  for (const machine of names) {
    for (const row of (summaries[machine] && summaries[machine].projects) || []) {
      if (row.outside) { if (row.sessions.length) outside.push(`${machine} ${row.sessions.length}`); continue; }
      const product = productFor(row.name, products);
      if (!product) { if (!NOT_A_PROJECT.test(row.name)) loose.add(row.name); continue; }
      const group = groups.get(product.id) || { product, shas: new Set(), sessions: {}, state: [], side: new Set() };
      row.shas.forEach((sha) => group.shas.add(sha));
      group.sessions[machine] = new Set([...(group.sessions[machine] || []), ...row.sessions]);
      if (row.dirty || row.unpushed) {
        group.state.push(`${machine} ${row.name}: ${[row.dirty && `${row.dirty} uncommitted`, row.unpushed && `${row.unpushed} unpushed`].filter(Boolean).join(', ')}`);
      }
      if (row.name.toLowerCase() !== product.repo.toLowerCase()) group.side.add(row.name);
      groups.set(product.id, group);
    }
  }
  const total = (g) => Object.values(g.sessions).reduce((sum, set) => sum + set.size, 0);
  const active = [...groups.values()].sort((a, b) => b.shas.size - a.shas.size || total(b) - total(a));
  const areas = (summaries[config.machine] && summaries[config.machine].areas) || {};

  const lines = [`[Workspace digest: you are on ${config.machine}]`];
  lines.push(names.map((name) => {
    const s = summaries[name];
    if (!s || !s.fetched_at) return `${name}: no summary yet${s && s.error ? ` (failed: ${s.error})` : ''}`;
    return `${name}: ${age(s.fetched_at, now)}${s.failed_at ? `, UNREACHABLE at last try (${s.error})` : ''}`;
  }).join(' · '));
  for (const peer of config.peers) {
    lines.push(`${peer.name} is a separate machine (ssh ${peer.ssh}): ${peer.dev} paths are there, ${devDir()} paths are here.`
      + ' Say which machine a fact comes from.');
  }
  lines.push('', 'Active since yesterday:');
  if (!active.length) lines.push('- nothing recorded');
  for (const g of active) {
    const sessions = names.filter((n) => g.sessions[n] && g.sessions[n].size).map((n) => `${n} ${g.sessions[n].size}`).join(', ');
    const parts = [`${g.shas.size} commits`, `sessions: ${sessions || 'none'}`];
    if (g.side.size) parts.push(`also in ${[...g.side].slice(0, 4).join(', ')}`);
    lines.push(`- ${label(g.product)}, repo ${g.product.repo}: ${parts.join(' · ')}`);
    if (g.state.length) lines.push(`  ${g.state.slice(0, 3).join('; ')}`);
    const plan = areas[g.product.id];
    if (plan && plan.titles.length) lines.push(`  roadmap areas: ${plan.titles.join(' | ')}`);
  }
  if (outside.length) lines.push(`- Sessions not tied to a repo: ${outside.join(', ')}`);
  if (loose.size) lines.push(`- Not in the product map: ${[...loose].slice(0, 8).join(', ')}`);

  lines.push('', 'What each product is:');
  for (const p of products) lines.push(`- ${label(p)}: ${p.what}${p.repo !== p.name ? ` [${p.repo}]` : ''}`);
  lines.push('', scopeNote(config, 'recall here searches'));
  return lines.join('\n').trimEnd();
}

export function renderSaved(env = process.env, now = Date.now()) {
  const config = loadConfig(env);
  if (!config) return '';
  const summaries = {};
  for (const name of [config.machine, ...config.peers.map((p) => p.name)]) {
    summaries[name] = readJson(path.join(storeDir(env), `${name}.json`));
  }
  return render({ config, products: loadProducts(env), summaries, now });
}

function refreshBehind(env = process.env) {
  const config = loadConfig(env);
  if (!config) return;
  const newest = readJson(path.join(storeDir(env), `${config.machine}.json`));
  if (newest && newest.fetched_at && Date.now() - Date.parse(newest.fetched_at) < REFRESH_AFTER_MS) return;
  spawn(process.execPath, [SELF, '--refresh'], { detached: true, stdio: 'ignore', windowsHide: true, env }).unref();
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const mode = process.argv[2];
  if (mode === '--refresh') await refresh();
  else if (mode === '--render') console.log(renderSaved());
  else if (mode === '--scope-note') { const note = scopeNote(loadConfig()); if (note) console.log(note); }
  else if (mode === '--hook') {
    const text = renderSaved();
    if (text) {
      console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } }));
      refreshBehind();
    }
  } else { console.error('usage: workspace-digest.js --hook | --render | --refresh | --scope-note'); process.exit(2); }
}
