// Copies of the plugin on different agents that are out of step are named,
// and one command brings the others up to this copy.
//
// Found 2026-12-10: Antigravity's copy was 0.10.2 beside 0.10.3 for Claude
// Code and Codex, and Codex's 0.10.3 cache predated a fix that the Claude copy
// of 0.10.3 already had. Nothing reported either; the symptom was a recall
// service that reloaded at nearly every switch between agents.
//
// Hermetic: every case builds its copies under a temp directory and points
// CARTOGRAPHER_CONFIG there, so the user's installs.json is never read or
// written. The session-id chain is cleared per CLAUDE.md.
//
// Run with: node --test tests/unit/installs.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildOf, compareVersions, conventionalInstalls, describeInstall, installSkew, installsPath, kindOf,
  codexHookTrust, isSourceCheckout, planUpdate, readInstalls, recordInstall, runUpdate, skewNotice, trustNotice,
} from '../../scripts/installs.js';
import { OFFLINE_INDEX_ENV } from './helpers/offline-index.js';

for (const name of [
  'CARTOGRAPHER_SESSION_ID', 'CLAUDE_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDECODE',
  'CODEX_SESSION_ID', 'CODEX_THREAD_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_AGENT',
  'CURSOR_CONVERSATION_ID', 'CARTOGRAPHER_PROVIDER',
]) delete process.env[name];

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'scripts', 'installs.js');
const CONTROL = path.join(ROOT, 'scripts', 'cartographer-turbo.js');
const HOOK = path.join(ROOT, 'plugins', 'session-cartographer', 'hooks', 'surface-turbo-on-start.sh');

function workspace() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-installs-'));
  // CARTOGRAPHER_AGENT_HOME keeps the agents' real install locations out of every case.
  const env = {
    ...process.env,
    ...OFFLINE_INDEX_ENV,
    CARTOGRAPHER_CONFIG: path.join(home, 'config', 'config.json'),
    CARTOGRAPHER_AGENT_HOME: home,
  };
  return {
    home,
    env,
    // A copy as an agent holds it: a version, runtime scripts and a hook manifest.
    copy(relative, version, body = 'export const build = 1;\n') {
      const root = path.join(home, relative);
      fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
      fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version }));
      fs.writeFileSync(path.join(root, 'scripts', 'cartographer-turbo.js'), body);
      fs.writeFileSync(path.join(root, 'scripts', 'notes.txt'), `not runtime ${relative}\n`);
      fs.writeFileSync(path.join(root, 'hooks.json'), '{}');
      return root;
    },
    cleanup: () => fs.rmSync(home, { recursive: true, force: true }),
  };
}

const GEMINI = '.gemini/config/plugins/session-cartographer';
const CODEX = '.codex/plugins/cache/session-cartographer/session-cartographer/0.10.3';
const CLAUDE = '.claude/plugins/cache/session-cartographer/session-cartographer/0.10.3';

test('a build is its runtime scripts, wherever they are copied', () => {
  const ws = workspace();
  try {
    const a = ws.copy('a', '0.10.3');
    const b = ws.copy('elsewhere/b', '0.10.3');
    const c = ws.copy('c', '0.10.3', 'export const build = 2;\n');
    assert.match(buildOf(a), /^[0-9a-f]{12}$/);
    assert.equal(buildOf(a), buildOf(b), 'the same scripts hash the same in another directory');
    assert.notEqual(buildOf(a), buildOf(c), 'a changed script is a different build');
    assert.equal(buildOf(path.join(ws.home, 'missing')), null);
    assert.equal(describeInstall(path.join(ws.home, 'missing')), null);
  } finally { ws.cleanup(); }
});

test('the Explorer code and the version are part of the build; notes dropped into a copy are not', () => {
  const ws = workspace();
  try {
    const explorer = (root, body) => {
      fs.mkdirSync(path.join(root, 'explorer', 'server'), { recursive: true });
      fs.mkdirSync(path.join(root, 'explorer', 'src', 'components'), { recursive: true });
      fs.writeFileSync(path.join(root, 'explorer', 'server', 'release-trains.js'), body);
      fs.writeFileSync(path.join(root, 'explorer', 'src', 'components', 'ReleaseTrains.jsx'), 'export default 1;\n');
      return root;
    };
    const a = explorer(ws.copy('a', '0.11.1'), 'export const trains = 1;\n');
    const b = explorer(ws.copy('b', '0.11.1'), 'export const trains = 1;\n');
    const staleUi = explorer(ws.copy('stale-ui', '0.11.1'), 'export const trains = 0;\n');
    const oldLabel = explorer(ws.copy('old-label', '0.11.0'), 'export const trains = 1;\n');
    assert.equal(buildOf(a), buildOf(b));
    assert.notEqual(buildOf(a), buildOf(staleUi), 'a changed Explorer file is a different build');
    assert.notEqual(buildOf(a), buildOf(oldLabel), 'the same files under another version are a different build');

    // What the 2026-12-20 Antigravity copy had: a memory tool's CLAUDE.md beside the components,
    // and a node_modules the Explorer installed. Neither ships, so neither splits the build.
    fs.writeFileSync(path.join(b, 'explorer', 'src', 'components', 'CLAUDE.md'), '# notes\n');
    fs.mkdirSync(path.join(b, 'explorer', 'server', 'node_modules', 'x'), { recursive: true });
    fs.writeFileSync(path.join(b, 'explorer', 'server', 'node_modules', 'x', 'index.js'), 'module.exports = 2;\n');
    assert.equal(buildOf(a), buildOf(b));
  } finally { ws.cleanup(); }
});

test('update replaces an Antigravity copy whose scripts match but whose Explorer and version lag', () => {
  const ws = workspace();
  try {
    const own = ws.copy('release', '0.11.1');
    const gemini = ws.copy(GEMINI, '0.11.0');
    fs.mkdirSync(path.join(own, 'explorer', 'server'), { recursive: true });
    fs.writeFileSync(path.join(own, 'explorer', 'server', 'release-trains.js'), 'export const trains = 2;\n');
    for (const root of [own, gemini]) recordInstall(ws.env, root);
    const installs = readInstalls(ws.env, { ownRoot: own });
    const skew = installSkew(installs);
    assert.ok(skew, 'the lagging copy is out of step');
    assert.deepEqual(skew.behind.map((install) => install.root), [gemini]);
    const steps = planUpdate(installs, { ownRoot: own });
    assert.equal(steps.length, 1);
    assert.equal(steps[0].install.root, gemini);
    assert.equal(steps[0].action, 'copy');
  } finally { ws.cleanup(); }
});

test('where a copy sits says how it is updated', () => {
  assert.equal(kindOf('/Users/me/.gemini/config/plugins/session-cartographer'), 'antigravity');
  assert.equal(kindOf('/Users/me/.codex/plugins/cache/session-cartographer/session-cartographer/0.10.3'), 'codex');
  assert.equal(kindOf('/Users/me/.claude/plugins/cache/session-cartographer/session-cartographer/0.10.3'), 'claude');
  assert.equal(kindOf('C:\\Users\\me\\.codex\\plugins\\cache\\session-cartographer\\x\\0.10.3'), 'codex');
  assert.equal(kindOf('/Users/me/dev/session-cartographer'), 'directory');
  assert.ok(compareVersions('0.9.12', '0.10.0') < 0, 'fields compare as numbers');
  assert.equal(compareVersions('0.10.3', '0.10.3'), 0);
  assert.equal(compareVersions('unknown', '0.10.3'), 0);
});

test('copies in step produce no notice; an older copy is named with its version', () => {
  const ws = workspace();
  try {
    const own = ws.copy(CLAUDE, '0.10.3');
    const codex = ws.copy(CODEX, '0.10.3');
    recordInstall(ws.env, own);
    recordInstall(ws.env, codex);
    let installs = readInstalls(ws.env, { ownRoot: own });
    assert.equal(installs.length, 2);
    assert.equal(installs[0].own, true, 'this copy is listed first');
    assert.equal(installSkew(installs), null);
    assert.equal(skewNotice(installSkew(installs)), null);

    const gemini = ws.copy(GEMINI, '0.10.2', 'export const build = 0;\n');
    recordInstall(ws.env, gemini);
    installs = readInstalls(ws.env, { ownRoot: own });
    const skew = installSkew(installs);
    assert.deepEqual(skew.behind.map((install) => install.root), [gemini]);
    assert.deepEqual(skew.differ, []);
    const notice = skewNotice(skew);
    assert.match(notice, /Antigravity's copy is 0\.10\.2/);
    assert.match(notice, /newest is 0\.10\.3/);
    assert.ok(notice.includes(`node "${path.join(own, 'scripts', 'installs.js')}" update`),
      'the command runs from this copy, which is at the newest version');
    assert.doesNotMatch(notice, /Codex/, 'a copy in step is not named');
  } finally { ws.cleanup(); }
});

test('the same version with different scripts is reported as a different build', () => {
  const ws = workspace();
  try {
    const own = ws.copy(CLAUDE, '0.10.3', 'export const build = "fixed";\n');
    const codex = ws.copy(CODEX, '0.10.3');
    recordInstall(ws.env, own);
    recordInstall(ws.env, codex);
    const skew = installSkew(readInstalls(ws.env, { ownRoot: own }));
    assert.deepEqual(skew.behind, []);
    assert.deepEqual(skew.differ.map((install) => install.root), [codex]);
    assert.match(skewNotice(skew), /Codex's copy is a different build of 0\.10\.3/);
  } finally { ws.cleanup(); }
});

test('when this copy is the old one the notice says so', () => {
  const ws = workspace();
  try {
    const own = ws.copy(GEMINI, '0.10.2', 'export const build = 0;\n');
    const claude = ws.copy(CLAUDE, '0.10.3');
    recordInstall(ws.env, own);
    recordInstall(ws.env, claude);
    const notice = skewNotice(installSkew(readInstalls(ws.env, { ownRoot: own })));
    assert.match(notice, /this copy is 0\.10\.2/);
    assert.ok(notice.includes(`node "${path.join(claude, 'scripts', 'installs.js')}" update`),
      'an old copy points at the newest one, never at itself');
  } finally { ws.cleanup(); }
});

test('the notice ends when the lagging copy is updated or removed, and old records are forgotten', () => {
  const ws = workspace();
  try {
    const own = ws.copy(CLAUDE, '0.10.3');
    const gemini = ws.copy(GEMINI, '0.10.2', 'export const build = 0;\n');
    recordInstall(ws.env, own);
    recordInstall(ws.env, gemini);
    assert.ok(installSkew(readInstalls(ws.env, { ownRoot: own })));

    // Updated on disk, without having run since: the record is read against the disk.
    ws.copy(GEMINI, '0.10.3');
    assert.equal(installSkew(readInstalls(ws.env, { ownRoot: own })), null);

    fs.rmSync(gemini, { recursive: true });
    assert.equal(readInstalls(ws.env, { ownRoot: own }).length, 1, 'a removed copy is dropped');

    // A recorded copy outside any agent's install location, such as a mirror
    // that was moved away from, stops counting after a month unseen.
    const mirror = ws.copy('dev/old-mirror', '0.10.2', 'export const build = 0;\n');
    recordInstall(ws.env, mirror);
    assert.ok(installSkew(readInstalls(ws.env, { ownRoot: own })));
    const monthLater = Date.now() + 31 * 24 * 3600 * 1000;
    assert.equal(installSkew(readInstalls(ws.env, { ownRoot: own, now: monthLater })), null,
      'a copy not seen for a month is not counted');
  } finally { ws.cleanup(); }
});

test('a directory copy takes its agent from the session that ran it', () => {
  const ws = workspace();
  try {
    const mirror = ws.copy('dev/mirror', '0.10.3');
    recordInstall({ ...ws.env, CLAUDE_CODE_SESSION_ID: 'abc' }, mirror);
    recordInstall({ ...ws.env, CODEX_THREAD_ID: 'def' }, mirror);
    const [install] = readInstalls(ws.env, { ownRoot: mirror });
    assert.deepEqual(install.agents, ['claude', 'codex']);
    assert.equal(install.kind, 'directory');
    assert.equal(Object.keys(JSON.parse(fs.readFileSync(installsPath(ws.env), 'utf8')).installs).length, 1);
  } finally { ws.cleanup(); }
});

test('only the session-start hook records a copy', () => {
  const ws = workspace();
  try {
    const run = (args) => execFileSync(process.execPath, [CONTROL, ...args], { env: ws.env, encoding: 'utf8' });
    const plain = JSON.parse(run(['resolve', '--json']));
    assert.equal(plain.install_notice, null);
    assert.equal(fs.existsSync(installsPath(ws.env)), false, 'a bare resolve, as tests and scripts run it, records nothing');
    run(['resolve', '--json', '--record-install']);
    const recorded = JSON.parse(fs.readFileSync(installsPath(ws.env), 'utf8')).installs;
    assert.deepEqual(Object.keys(recorded), [ROOT]);
    assert.match(fs.readFileSync(HOOK, 'utf8'), /resolve --json --record-install/, 'the hook is the caller that records');

    // With an older copy on record, the same call carries the sentence the hook shows.
    const gemini = ws.copy(GEMINI, '0.0.1', 'export const build = 0;\n');
    recordInstall(ws.env, gemini);
    assert.match(JSON.parse(run(['resolve', '--json'])).install_notice, /Antigravity's copy is 0\.0\.1/);
  } finally { ws.cleanup(); }
});

test('update copies over an Antigravity copy, keeps a backup, and leaves a checkout alone', () => {
  const ws = workspace();
  try {
    const source = ws.copy('release', '9.9.9', 'export const build = "new";\n');
    const gemini = ws.copy(GEMINI, '0.10.2', 'export const build = "old";\n');
    const checkout = ws.copy('dev/checkout', '0.10.1', 'export const build = "wip";\n');
    recordInstall(ws.env, gemini);
    recordInstall(ws.env, checkout);
    const plan = () => planUpdate(readInstalls(ws.env, { ownRoot: source }), { ownRoot: source });
    const versionAt = (root) => JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;

    const dry = runUpdate(plan(), { dryRun: true });
    assert.match(dry.lines.join('\n'), /Antigravity: would back up/);
    assert.equal(versionAt(gemini), '0.10.2', 'a dry run changes nothing');

    const run = runUpdate(plan());
    const said = run.lines.join('\n');
    assert.match(said, /Antigravity: updated from 0\.10\.2/);
    assert.equal(versionAt(gemini), '9.9.9');
    assert.equal(buildOf(gemini), buildOf(source), 'the copy is now the source build');
    const config = path.join(ws.home, '.gemini', 'config');
    const backups = fs.readdirSync(config).filter((name) => name.startsWith('session-cartographer-backup-'));
    assert.equal(backups.length, 1, 'the previous copy is kept outside the plugins directory');
    assert.equal(versionAt(path.join(config, backups[0])), '0.10.2');
    assert.match(said, /checkout or an extracted archive/);
    assert.equal(versionAt(checkout), '0.10.1', 'a checkout is not touched');
    assert.equal(run.failed, false);

    const left = installSkew(readInstalls(ws.env, { ownRoot: source }));
    assert.deepEqual(left.behind.map((install) => install.root), [checkout], 'only the checkout is still behind');
  } finally { ws.cleanup(); }
});

test('status exits 1 and names the copy while copies are out of step', () => {
  const ws = workspace();
  try {
    const clean = spawnSync(process.execPath, [CLI, 'status'], { env: ws.env, encoding: 'utf8' });
    assert.equal(clean.status, 0, clean.stderr);
    assert.match(clean.stdout, /Only this copy was found/);
    recordInstall(ws.env, ws.copy(GEMINI, '0.0.1', 'export const build = 0;\n'));
    const skewed = spawnSync(process.execPath, [CLI, 'status', '--json'], { env: ws.env, encoding: 'utf8' });
    assert.equal(skewed.status, 1);
    const report = JSON.parse(skewed.stdout);
    assert.equal(report.skew, true);
    assert.match(report.notice, /Antigravity's copy is 0\.0\.1/);
    assert.equal(fs.existsSync(path.join(path.dirname(installsPath(ws.env)), 'installs.json')), true);
    assert.equal(Object.keys(JSON.parse(fs.readFileSync(installsPath(ws.env), 'utf8')).installs).includes(ROOT), false,
      'asking for status does not record the copy that asked');
  } finally { ws.cleanup(); }
});

test('Codex and Claude Code copies are refreshed through their own command', () => {
  const ws = workspace();
  try {
    const own = ws.copy('release', '0.10.4', 'export const build = "new";\n');
    const codex = ws.copy(CODEX, '0.10.3');
    const claude = ws.copy(CLAUDE, '0.10.3');
    for (const root of [own, codex, claude]) recordInstall(ws.env, root);
    const saved = { ...process.env };
    process.env.CARTOGRAPHER_CODEX_BIN = '/opt/fake/codex';
    process.env.CARTOGRAPHER_CLAUDE_BIN = '/opt/fake/claude';
    try {
      const steps = planUpdate(readInstalls(ws.env, { ownRoot: own }), { ownRoot: own });
      const byKind = Object.fromEntries(steps.map((step) => [step.install.kind, step]));
      assert.deepEqual(byKind.codex.args, ['plugin', 'add', 'session-cartographer@session-cartographer']);
      assert.equal(byKind.codex.bin, '/opt/fake/codex');
      assert.deepEqual(byKind.claude.args, ['plugin', 'update', 'session-cartographer@session-cartographer']);
      assert.equal(steps.length, 2, 'this copy is never a step');
    } finally {
      process.env = saved;
    }
  } finally { ws.cleanup(); }
});

test('update refuses to run from a copy older than the newest', () => {
  const ws = workspace();
  try {
    const newer = ws.copy(CLAUDE, '999.0.0', 'export const build = "newer";\n');
    recordInstall(ws.env, newer);
    const run = spawnSync(process.execPath, [CLI, 'update', '--allow-dirty'], { env: ws.env, encoding: 'utf8' });
    assert.equal(run.status, 2);
    assert.match(run.stderr, /newest is 999\.0\.0/);
    assert.ok(run.stderr.includes(path.join(newer, 'scripts', 'installs.js')), 'it names the copy to run from');
    assert.equal(JSON.parse(fs.readFileSync(path.join(newer, 'package.json'), 'utf8')).version, '999.0.0', 'nothing was overwritten');
  } finally { ws.cleanup(); }
});

test('copies too old to record themselves are found where each agent keeps its plugin', () => {
  const ws = workspace();
  try {
    const own = ws.copy('release', '0.10.4', 'export const build = "new";\n');
    // None of these ever ran this code, so installs.json does not exist.
    const gemini = ws.copy(GEMINI, '0.10.2', 'export const build = 0;\n');
    ws.copy('.codex/plugins/cache/session-cartographer/session-cartographer/0.9.12', '0.9.12', 'export const build = -1;\n');
    const codex = ws.copy('.codex/plugins/cache/session-cartographer/session-cartographer/0.10.3', '0.10.3');
    const claudeCache = ws.copy(CLAUDE, '0.10.3');
    fs.writeFileSync(path.join(ws.home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({
      plugins: { 'session-cartographer@session-cartographer': [{ installPath: claudeCache }] },
    }));
    assert.equal(fs.existsSync(installsPath(ws.env)), false);

    assert.deepEqual(
      conventionalInstalls(ws.env).map(({ root, agent }) => [agent, root]).sort(),
      [['antigravity', gemini], ['claude', claudeCache], ['codex', codex]],
      'Codex contributes its highest cached version only',
    );
    const notice = skewNotice(installSkew(readInstalls(ws.env, { ownRoot: own })));
    assert.match(notice, /Antigravity's copy is 0\.10\.2/);
    assert.match(notice, /Codex's copy is 0\.10\.3/);
    assert.match(notice, /Claude Code's copy is 0\.10\.3/);

    // A directory marketplace runs in place: the cache beside it is not the copy in use.
    const mirror = path.join(ws.home, 'dev', 'mirror');
    ws.copy('dev/mirror/plugins/session-cartographer', '0.10.4', 'export const build = "new";\n');
    fs.writeFileSync(path.join(ws.home, '.claude', 'plugins', 'known_marketplaces.json'), JSON.stringify({
      'session-cartographer': { source: { source: 'directory', path: mirror } },
    }));
    const after = readInstalls(ws.env, { ownRoot: own });
    assert.equal(after.some((install) => install.root === claudeCache), false, 'the unused cache is not listed');
    const inPlace = after.find((install) => install.root === path.join(mirror, 'plugins', 'session-cartographer'));
    assert.deepEqual(inPlace.agents, ['claude']);
    assert.doesNotMatch(skewNotice(installSkew(after)), /Claude Code/);
  } finally { ws.cleanup(); }
});

test('when this copy is the odd one out at one version, it is the one named', () => {
  const ws = workspace();
  try {
    const own = ws.copy('dev/worktree', '0.10.3', 'export const build = "wip";\n');
    for (const relative of [GEMINI, CODEX, CLAUDE]) ws.copy(relative, '0.10.3');
    fs.writeFileSync(path.join(ws.home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({
      plugins: { 'session-cartographer@session-cartographer': [{ installPath: path.join(ws.home, CLAUDE) }] },
    }));
    const skew = installSkew(readInstalls(ws.env, { ownRoot: own }));
    assert.deepEqual(skew.differ.map((install) => install.root), [own]);
    const notice = skewNotice(skew);
    assert.match(notice, /this copy is a different build of 0\.10\.3/);
    assert.doesNotMatch(notice, /Codex|Antigravity|Claude Code/, 'copies that agree with each other are not named');
  } finally { ws.cleanup(); }
});

// A stand-in for the codex binary. `app-server` answers initialize and
// hooks/list over stdio the way Codex 0.177 does; FAKE_TRUST lists the
// trustStatus of each cartographer hook, and one hook of another plugin is
// always unapproved so the check must ignore it. FAKE_APP_SERVER=exit quits
// before answering, =hang never answers. `plugin add` copies FAKE_SOURCE's
// runtime scripts over FAKE_TARGET, as a reinstall would.
function fakeCodex(dir) {
  const bin = path.join(dir, 'codex');
  fs.writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const [command] = process.argv.slice(2);
if (command === 'plugin') {
  // A real reinstall replaces the whole plugin, its version included.
  fs.cpSync(path.join(process.env.FAKE_SOURCE, 'scripts'), path.join(process.env.FAKE_TARGET, 'scripts'), { recursive: true, force: true });
  fs.copyFileSync(path.join(process.env.FAKE_SOURCE, 'package.json'), path.join(process.env.FAKE_TARGET, 'package.json'));
  for (const dir of ['explorer/server', 'explorer/src', 'explorer/shared']) {
    fs.cpSync(path.join(process.env.FAKE_SOURCE, dir), path.join(process.env.FAKE_TARGET, dir), {
      recursive: true, force: true, filter: (from) => !from.includes('node_modules'),
    });
  }
  process.exit(0);
}
if (process.env.FAKE_APP_SERVER === 'exit') process.exit(3);
if (process.env.FAKE_APP_SERVER === 'hang') setInterval(() => {}, 1000);
const statuses = (process.env.FAKE_TRUST || 'trusted').split(',');
const reply = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
let buf = '';
process.stdin.on('data', (d) => {
  if (process.env.FAKE_APP_SERVER === 'hang') return;
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    if (m.id === 1) reply({ id: 1, result: { userAgent: 'fake' } });
    if (m.id === 2) reply({ id: 2, result: { data: [{ cwd: m.params.cwds[0], hooks: [
      ...statuses.map((trustStatus, n) => ({ key: 'session-cartographer@session-cartographer:hooks/codex-hooks.json:stop:' + n + ':0', trustStatus })),
      { key: 'other@other:hooks/hooks.json:stop:0:0', trustStatus: 'untrusted' },
    ] }] } });
  }
});
`);
  fs.chmodSync(bin, 0o755);
  return bin;
}

test('Codex is asked whether it still runs the cartographer hooks, and other plugins are ignored', async () => {
  const ws = workspace();
  const saved = { ...process.env };
  try {
    const bin = fakeCodex(ws.home);
    process.env.FAKE_TRUST = 'trusted,modified,trusted';
    const trust = await codexHookTrust(bin, { cwd: ws.home, timeoutMs: 10000 });
    assert.deepEqual(trust, {
      total: 3,
      untrusted: [{ key: 'session-cartographer@session-cartographer:hooks/codex-hooks.json:stop:1:0', status: 'modified' }],
    });
    const notice = trustNotice(trust);
    assert.match(notice, /1 of 3 cartographer hooks are no longer approved \(modified\)/);
    assert.match(notice, /no notes are delivered/);
    assert.match(notice, /under \/hooks in Codex/);
    assert.match(notice, /quit the Codex app completely/, 'open threads need a restart to pick up the approval');

    process.env.FAKE_TRUST = 'trusted,trusted';
    assert.equal(trustNotice(await codexHookTrust(bin, { cwd: ws.home, timeoutMs: 10000 })),
      'Codex: all 2 cartographer hooks are approved.');

    process.env.FAKE_APP_SERVER = 'exit';
    const exited = await codexHookTrust(bin, { cwd: ws.home, timeoutMs: 10000 });
    assert.match(exited.error, /exited \(3\) before answering/);
    assert.match(trustNotice(exited), /could not ask Codex.*check under \/hooks/);

    process.env.FAKE_APP_SERVER = 'hang';
    const started = Date.now();
    const hung = await codexHookTrust(bin, { cwd: ws.home, timeoutMs: 300 });
    assert.match(hung.error, /no answer/);
    assert.ok(Date.now() - started < 5000, 'a silent Codex does not hold the update open');

    const missing = await codexHookTrust(path.join(ws.home, 'no-such-codex'), { timeoutMs: 5000 });
    assert.ok(missing.error, 'a missing binary is reported, not thrown');
  } finally {
    process.env = saved;
    ws.cleanup();
  }
});

test('update reports Codex hooks that need approving after the reinstall, and exits 1 for them', () => {
  const ws = workspace();
  try {
    const bin = fakeCodex(ws.home);
    const run = (trust) => {
      const codex = ws.copy(CODEX, '0.10.3', `export const build = "old-${trust}";\n`);
      recordInstall(ws.env, codex);
      const env = { ...ws.env, CARTOGRAPHER_CODEX_BIN: bin, FAKE_SOURCE: ROOT, FAKE_TARGET: codex, FAKE_TRUST: trust };
      return spawnSync(process.execPath, [CLI, 'update', '--allow-dirty'], { env, encoding: 'utf8', timeout: 60000 });
    };

    const stale = run('modified,modified');
    assert.match(stale.stdout, /Codex: ran codex plugin add session-cartographer@session-cartographer/);
    assert.match(stale.stdout, /2 of 2 cartographer hooks are no longer approved/);
    assert.match(stale.stdout, /now the same build/, 'the copies themselves agree, so the exit code is the hooks');
    assert.equal(stale.status, 1);

    const fine = run('trusted,trusted');
    assert.match(fine.stdout, /Codex: all 2 cartographer hooks are approved\./);
    assert.equal(fine.status, 0, fine.stdout + fine.stderr);
  } finally { ws.cleanup(); }
});

const CURSOR = '.cursor/plugins/local/session-cartographer';

// Found 2026-12-22: Cursor's copy was 0.11.0 beside 0.11.2 everywhere else, and
// status listed it nowhere because installs.js did not know where Cursor keeps it.
test("Cursor's copy is found, named, and updated by copying like Antigravity's", () => {
  const ws = workspace();
  try {
    const source = ws.copy('release', '0.11.2', 'export const build = "new";\n');
    const cursor = ws.copy(CURSOR, '0.11.0', 'export const build = "old";\n');
    assert.equal(kindOf(cursor), 'cursor');
    assert.deepEqual(conventionalInstalls(ws.env).map(({ root, agent }) => [agent, root]), [['cursor', cursor]]);
    assert.match(skewNotice(installSkew(readInstalls(ws.env, { ownRoot: source }))), /Cursor's copy is 0\.11\.0/);

    const said = runUpdate(planUpdate(readInstalls(ws.env, { ownRoot: source }), { ownRoot: source })).lines.join('\n');
    assert.match(said, /Cursor: updated from 0\.11\.0 .*Restart Cursor\./);
    assert.equal(buildOf(cursor), buildOf(source));
    const backups = fs.readdirSync(path.join(ws.home, '.cursor', 'plugins')).filter((name) => name.startsWith('session-cartographer-backup-'));
    assert.equal(backups.length, 1, 'the previous copy is kept outside plugins/local');
    assert.equal(installSkew(readInstalls(ws.env, { ownRoot: source })), null);
  } finally { ws.cleanup(); }
});

test("a session the Cursor hook bridge starts records its copy as Cursor's", () => {
  const ws = workspace();
  try {
    const mirror = ws.copy('dev/mirror', '0.11.2');
    recordInstall({ ...ws.env, CARTOGRAPHER_PROVIDER: 'cursor' }, mirror);
    recordInstall({ ...ws.env, CURSOR_CONVERSATION_ID: 'c1' }, mirror);
    const [install] = readInstalls(ws.env, { ownRoot: mirror });
    assert.deepEqual(install.agents, ['cursor']);
  } finally { ws.cleanup(); }
});

// Found 2026-12-22: the repository checkout, one commit ahead of the 0.11.2
// release, made every session say the copies were out of step.
test('a source checkout no agent runs is listed but not counted, unless it is this copy', () => {
  const ws = workspace();
  try {
    const repo = path.join(ws.home, 'dev', 'session-cartographer');
    const plugin = ws.copy('dev/session-cartographer/plugins/session-cartographer', '0.11.2', 'export const build = "wip";\n');
    fs.writeFileSync(path.join(repo, '.git'), 'gitdir: elsewhere\n'); // a worktree's .git is a file
    const gemini = ws.copy(GEMINI, '0.11.2', 'export const build = "release";\n');
    const cursor = ws.copy(CURSOR, '0.11.2', 'export const build = "release";\n');
    recordInstall(ws.env, plugin); // recorded by a session no agent could be named for
    assert.equal(isSourceCheckout(plugin), true);
    assert.equal(isSourceCheckout(gemini), false);

    const fromAgent = readInstalls(ws.env, { ownRoot: gemini });
    assert.equal(fromAgent.find((install) => install.root === plugin).checkout, true);
    assert.equal(installSkew(fromAgent), null, 'the agents agree');
    assert.deepEqual(planUpdate(fromAgent, { ownRoot: gemini }), [], 'update leaves it out');
    // Run from the checkout itself, it counts: the update guard compares against it,
    // and update installs it over the agents' copies on purpose.
    const fromCheckout = readInstalls(ws.env, { ownRoot: plugin });
    assert.match(skewNotice(installSkew(fromCheckout)), /this copy is a different build/);
    assert.deepEqual(planUpdate(fromCheckout, { ownRoot: plugin }).map((step) => step.install.root).sort(), [cursor, gemini].sort());

    // Once an agent runs it, it is a copy in use and counts again.
    recordInstall({ ...ws.env, CLAUDE_CODE_SESSION_ID: 'abc' }, plugin);
    const counted = readInstalls(ws.env, { ownRoot: gemini });
    assert.equal(counted.find((install) => install.root === plugin).checkout, false);
    assert.match(skewNotice(installSkew(counted)), /Claude Code's copy is a different build/);
  } finally { ws.cleanup(); }
});
