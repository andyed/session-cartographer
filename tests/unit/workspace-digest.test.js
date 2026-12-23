import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { productFor, refresh, render, scopeNote, summarize } from '../../plugins/session-cartographer/scripts/workspace-digest.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PLUGIN = path.join(ROOT, 'plugins/session-cartographer');
const PRODUCTS = [
  { id: 'surf', name: 'Surf Game', aka: ['ENS'], repo: 'waves', what: 'a surf game', members: ['waves', 'model-runs'], prefixes: ['waves-'] },
  { id: 'tool', name: 'Tool', repo: 'waves-tool', what: 'a tool', members: ['waves-tool'] },
];
const CONFIG = { machine: 'BOX', peers: [{ name: 'mac', ssh: 'mac', dev: '~/dev', scripts: 'carto/scripts' }] };
const row = (name, sessions, shas, extra = {}) => ({ name, sessions, shas, dirty: 0, unpushed: 0, ...extra });

test('exact members beat prefixes, and names ignore case', () => {
  assert.equal(productFor('waves-tool', PRODUCTS).id, 'tool');
  assert.equal(productFor('Waves-fix-lip', PRODUCTS).id, 'surf');
  assert.equal(productFor('model-runs', PRODUCTS).id, 'surf');
  assert.equal(productFor('other', PRODUCTS), null);
});

test('a session or commit on both days is counted once', () => {
  const day = { projects: [{ name: 'waves', kind: 'repo', sessions: [{ id: 'a' }], commits: [{ sha: 'abcdef0123', status: 'landed' }, { sha: '9999999', status: 'rewritten' }], git_only_commits: [{ sha: 'abcdef0999' }] }] };
  const [p] = summarize([day, day]);
  assert.deepEqual(p.sessions, ['a']);
  assert.deepEqual(p.shas, ['abcdef0']);
});

test('machines merge by product, commits seen by both count once', () => {
  const now = Date.parse('2026-01-02T12:00:00Z');
  const text = render({ config: CONFIG, products: PRODUCTS, now, summaries: {
    BOX: { fetched_at: '2026-01-02T11:58:00Z', projects: [row('waves', ['a'], ['1111111', '2222222']), row('model-runs', ['b'], []), { ...row('outside', ['x'], []), outside: true }],
      areas: { surf: { titles: ['Wave look'] } } },
    mac: { fetched_at: '2026-01-02T09:00:00Z', failed_at: '2026-01-02T11:58:00Z', error: 'timed out',
      projects: [row('waves', ['c', 'd'], ['2222222', '3333333']), row('mystery', ['e'], []), row('01a29c56-05f7-7273-94aa-ec78afcc2901', ['f'], [])] },
  } });
  assert.match(text, /Surf Game \(aka ENS\), repo waves: 3 commits · sessions: BOX 2, mac 2 · also in model-runs/);
  assert.match(text, /roadmap areas: Wave look/);
  assert.match(text, /mac: 3 h old, UNREACHABLE at last try \(timed out\)/);
  assert.match(text, /Sessions not tied to a repo: BOX 1/);
  assert.match(text, /Not in the product map: mystery$/m);
});

test('the scope notice names both machines and is empty without peers', () => {
  assert.match(scopeNote(CONFIG), /BOX's history only[\s\S]*ssh mac/);
  assert.equal(scopeNote({ machine: 'BOX', peers: [] }), '');
  assert.equal(scopeNote(null), '');
});

function sandbox(config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-workspace-'));
  const dev = path.join(dir, 'dev');
  const conf = path.join(dir, 'conf');
  fs.mkdirSync(path.join(dev, '.carto', 'workspace'), { recursive: true });
  fs.mkdirSync(conf);
  for (const log of ['changelog', 'research-log', 'session-milestones', 'tool-use-log']) fs.writeFileSync(path.join(dev, `${log}.jsonl`), '');
  if (config) fs.writeFileSync(path.join(conf, 'workspace.json'), JSON.stringify(config));
  fs.writeFileSync(path.join(conf, 'project-registry.json'), JSON.stringify({ aliases: {}, products: PRODUCTS }));
  const env = { ...process.env, CARTOGRAPHER_DEV_DIR: dev, CARTOGRAPHER_CONFIG: path.join(conf, 'config.json'), CARTOGRAPHER_FOCUS_ON_START: '0' };
  return { dir, dev, env, store: path.join(dev, '.carto', 'workspace') };
}

test('an unreachable peer keeps its last summary and is marked', async () => {
  const box = sandbox({ machine: 'BOX', peers: [{ ...CONFIG.peers[0], ssh: 'nobody.invalid' }] });
  try {
    fs.writeFileSync(path.join(box.store, 'mac.json'), JSON.stringify({ fetched_at: '2026-01-01T00:00:00Z', projects: [row('waves', ['z'], [])] }));
    await refresh(box.env);
    const mac = JSON.parse(fs.readFileSync(path.join(box.store, 'mac.json'), 'utf8'));
    assert.equal(mac.fetched_at, '2026-01-01T00:00:00Z');
    assert.equal(mac.projects.length, 1);
    assert.ok(mac.failed_at && mac.error);
    assert.ok(JSON.parse(fs.readFileSync(path.join(box.store, 'BOX.json'), 'utf8')).fetched_at);
    assert.equal(fs.existsSync(path.join(box.store, 'refresh.lock')), false);
  } finally { fs.rmSync(box.dir, { recursive: true, force: true }); }
});

const bash = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash';
const start = (box, source = 'startup') => spawnSync(bash, [path.join(PLUGIN, 'hooks/surface-focus-on-start.sh').replace(/\\/g, '/')],
  { input: JSON.stringify({ source, cwd: box.dev, session_id: 's' }), env: box.env, encoding: 'utf8' });

test('the start hook speaks in the workspace root only when configured, and not after compaction', () => {
  const on = sandbox({ machine: 'BOX', peers: [] });
  const off = sandbox(null);
  try {
    // A current summary, so the hook has nothing to refresh behind the test.
    fs.writeFileSync(path.join(on.store, 'BOX.json'), JSON.stringify({ fetched_at: new Date().toISOString(), projects: [row('waves', ['a'], [])] }));
    const out = JSON.parse(start(on).stdout);
    assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart');
    assert.match(out.hookSpecificOutput.additionalContext, /Surf Game \(aka ENS\)/);
    assert.equal(start(on, 'compact').stdout, '');
    assert.equal(start(off).stdout, '');
  } finally { for (const b of [on, off]) fs.rmSync(b.dir, { recursive: true, force: true }); }
});

test('root scripts match their plugin mirrors', () => {
  for (const name of ['workspace-digest.js', 'cartographer-mcp.js', 'cartographer-search.sh']) {
    assert.ok(fs.readFileSync(path.join(ROOT, 'scripts', name)).equals(fs.readFileSync(path.join(PLUGIN, 'scripts', name))), name);
  }
});
