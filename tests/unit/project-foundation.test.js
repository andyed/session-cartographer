/**
 * tests/unit/project-foundation.test.js
 *
 * Verifies foundational release-state extraction and SessionStart note integration:
 *   - [card]    orient and SessionStart open with shipped version per platform and next release (with evidence/date, or unknown with where to look)
 *   - [sourced] derived from recorded evidence (ledgers, xcconfig, store docs, roadmap phases); missing `released` never reads as unshipped
 *   - [stale]   flags checkouts behind origin/<default> or predating the newest release record
 *   - [replay]  replayed on the 2026-12-18 multi-platform state, states 1.5 is shipped except Apple TV and 1.6 is next
 */
process.env.CARTOGRAPHER_SEMANTIC = '0';

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { collectProjectFoundation } from '../../scripts/project-foundation.js';
import { OFFLINE_INDEX_ENV } from './helpers/offline-index.js';
import { withoutTrialGates } from './helpers/trial-gates.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HOOK = path.join(ROOT, 'plugins', 'session-cartographer', 'hooks', 'surface-focus-on-start.sh');
const SHELL = fs.existsSync('/bin/bash') ? '/bin/bash' : 'bash';
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

function git(cwd, ...args) {
  const r = spawnSync('git', [
    '-c', 'user.name=t', '-c', 'user.email=t@example.com',
    '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main',
    ...args,
  ], { cwd, encoding: 'utf8', env: GIT_ENV });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function runStartHook(dev, cwd, { sid = 'aaaaaaaa-1111-4111-8111-111111111111', env = {} } = {}) {
  const payload = {
    hook_event_name: 'SessionStart',
    source: 'startup',
    session_id: sid,
    cwd,
    transcript_path: `/home/t/.claude/projects/x/${sid}.jsonl`,
  };
  const childEnv = {
    ...withoutTrialGates(process.env),
    ...OFFLINE_INDEX_ENV,
    CARTOGRAPHER_DEV_DIR: dev,
    CARTOGRAPHER_FOCUS_ON_START: '1',
    CARTOGRAPHER_SEMANTIC: '0',
    ...env,
  };
  for (const k of ['CLAUDE_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CODEX_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID',
    'CARTOGRAPHER_SESSION_ID', 'CARTOGRAPHER_ROOT', 'CARTOGRAPHER_MILESTONES', 'CARTOGRAPHER_PROVIDER']) {
    if (!(k in env)) delete childEnv[k];
  }
  const r = spawnSync(SHELL, [HOOK], { input: JSON.stringify(payload), encoding: 'utf8', env: childEnv });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : '';
}

test('2026-12-18 replay: missing roadmap released field still reports 1.5 shipped on iOS/Mac (not Apple TV) and 1.6 next', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-foundation-1218-'));
  try {
    const dev = path.join(base, 'dev');
    const repo = path.join(dev, 'surfer');
    const remote = path.join(base, 'surfer-origin.git');
    fs.mkdirSync(path.join(repo, 'apps/capacitor/ios'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'docs/store'), { recursive: true });
    git(base, 'init', '-q', '--bare', remote);
    git(repo, 'init', '-q');
    git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/main');

    // Exact 2026-12-18 shape: current_phase stuck at app-1-3, app-1-5 has NO released field,
    // tvos-1-0 is still an unsubmitted Prepare for Submission draft, while xcconfig and both
    // iOS/Mac store listings record 1.5.
    fs.writeFileSync(path.join(repo, 'roadmap.toml'), [
      'schema = 1',
      '[roadmap]',
      'id = "surfer"',
      'title = "Surfer"',
      '[[line]]',
      'id = "apps"',
      'title = "iOS and Mac apps"',
      'platforms = ["ios", "mac"]',
      'current_phase = "app-1-3"',
      '[[line]]',
      'id = "apple-tv"',
      'title = "Apple TV app"',
      'platforms = ["tvos"]',
      'current_phase = "tvos-1-0"',
      '[[phase]]',
      'id = "app-1-2"',
      'line = "apps"',
      'title = "1.2"',
      'released = { ios = 2026-12-02 }',
      '[[phase]]',
      'id = "app-1-3"',
      'line = "apps"',
      'title = "1.3"',
      '[[phase]]',
      'id = "app-1-4"',
      'line = "apps"',
      'title = "1.4"',
      '[[phase]]',
      'id = "app-1-5"',
      'line = "apps"',
      'title = "1.5"',
      'goal = "Playable foam."',
      '[[phase]]',
      'id = "app-1-6"',
      'line = "apps"',
      'title = "1.6"',
      'goal = "Mac Game Center."',
      '[[phase]]',
      'id = "tvos-1-0"',
      'line = "apple-tv"',
      'title = "tvOS 1.3 (initial Apple TV release)"',
      'note = "Saved tvOS 1.3 Prepare for Submission draft. Clicking Add for Review, App Review approval, and manual release remain open."',
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(repo, 'apps/capacitor/ios/app-identity.xcconfig'), 'MARKETING_VERSION = 1.5\nCURRENT_PROJECT_VERSION = 93\n');
    fs.writeFileSync(path.join(repo, 'docs/store/LISTING_IOS.md'), '# Listing\n\n## What\'s New (version 1.5)\n');
    fs.writeFileSync(path.join(repo, 'docs/store/LISTING_MAC.md'), '# Listing\n\n## What\'s New (version 1.5)\n');

    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'chore: 1.5 snapshot');
    git(repo, 'remote', 'add', 'origin', remote);
    git(repo, 'push', '-q', '-u', 'origin', 'main');

    const res = collectProjectFoundation({ cwd: repo, project: 'surfer', devDir: dev });
    assert.equal(res.found, true);
    assert.equal(res.shipped.ios.version, '1.5');
    assert.equal(res.shipped.mac.version, '1.5');
    assert.equal(res.shipped.tvos, undefined, 'Apple TV has not shipped 1.5');
    assert.match(res.card, /tvos not yet shipped \(1\.3 draft/);
    assert.match(res.card, /Next: apps 1\.6 \[roadmap\.toml#app-1-6\]/);

    // SessionStart note opens immediately with the release card right under [carto start note]
    const note = runStartHook(dev, repo, { env: { CARTOGRAPHER_IGNORE_SPOOL: '1' } });
    const noteLines = note.split('\n');
    assert.equal(noteLines[0], '[carto start note · surfer]');
    assert.match(noteLines[1], /^Releases: ios 1\.5; mac 1\.5; tvos not yet shipped \(1\.3 draft\) · Next: apps 1\.6 \(roadmap\.toml\)/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('tracked .roadmaip/releases.jsonl supplies dated platform evidence and flags stale checkouts behind remote or release', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-foundation-stale-'));
  try {
    const dev = path.join(base, 'dev');
    const repo = path.join(dev, 'widget');
    const remote = path.join(base, 'widget-origin.git');
    fs.mkdirSync(path.join(repo, '.roadmaip'), { recursive: true });
    git(base, 'init', '-q', '--bare', remote);
    git(repo, 'init', '-q');
    git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/main');

    fs.writeFileSync(path.join(repo, 'roadmap.toml'), [
      'schema = 1',
      '[roadmap]',
      'id = "widget"',
      'title = "Widget"',
      '[[line]]',
      'id = "apps"',
      'title = "Apps"',
      'platforms = ["ios", "mac"]',
      'current_phase = "v1-1"',
      '[[channel]]',
      'id = "store-ios"',
      'line = "apps"',
      'platforms = ["ios"]',
      'title = "App Store iOS"',
      'on_sale = true',
      '[[phase]]',
      'id = "v1-0"',
      'line = "apps"',
      'title = "1.0"',
      '[[phase]]',
      'id = "v1-1"',
      'line = "apps"',
      'title = "1.1"',
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(repo, '.roadmaip/releases.jsonl'), [
      JSON.stringify({ channel: 'store-ios', version: '1.0', build: '12', at: '2026-12-01T10:00:00Z' }),
    ].join('\n') + '\n');

    git(repo, 'add', '.');
    const rCommit = spawnSync('git', [
      '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false',
      'commit', '-q', '--date=2026-12-01T10:00:00Z', '-m', 'chore: v1.0',
    ], { cwd: repo, encoding: 'utf8', env: { ...GIT_ENV, GIT_COMMITTER_DATE: '2026-12-01T10:00:00Z' } });
    assert.equal(rCommit.status, 0, rCommit.stderr);
    const oldSha = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'remote', 'add', 'origin', remote);
    git(repo, 'push', '-q', '-u', 'origin', 'main');

    // Advance origin/main by 2 commits with a newer 2026-12-20 release, then test an old worktree at oldSha.
    fs.appendFileSync(path.join(repo, '.roadmaip/releases.jsonl'), JSON.stringify({ channel: 'store-ios', version: '1.0.1', build: '15', at: '2026-12-20T12:00:00Z' }) + '\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'chore: release 1.0.1');
    fs.writeFileSync(path.join(repo, 'extra.txt'), 'two\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'feat: extra');
    git(repo, 'push', '-q', 'origin', 'main');

    const wt = path.join(base, 'old-wt');
    git(repo, 'worktree', 'add', '-q', '--detach', wt, oldSha);
    // Simulate a newer release recorded in the shared spool while the worktree sits on oldSha.
    fs.writeFileSync(path.join(repo, '.git/release-log.jsonl'), JSON.stringify({ channel: 'store-ios', version: '1.0', build: '12', at: '2026-12-25T15:00:00Z' }) + '\n');

    const res = collectProjectFoundation({ cwd: wt, project: 'widget', devDir: dev });
    assert.equal(res.found, true);
    assert.match(res.card, /ios 1\.0 \(12\) \[\.roadmaip\/releases\.jsonl, 2026-12-01\]/);
    assert.match(res.card, /mac unknown \(check \.roadmaip\/releases\.jsonl or roadmap\.toml\)/);
    assert.match(res.card, /Next: 1\.1 \[roadmap\.toml#v1-1\]/);
    assert.equal(res.behindRemote, 2);
    assert.equal(res.predatesRelease, true);
    assert.match(res.stale, /HEAD is 2 commits behind origin\/main/);
    assert.match(res.stale, /predates latest release record \(2026-12-25\)/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a repository with no release evidence reports unknown with where to look', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-foundation-empty-'));
  try {
    git(base, 'init', '-q');
    fs.writeFileSync(path.join(base, 'index.js'), '1;\n');
    git(base, 'add', '.');
    git(base, 'commit', '-q', '-m', 'init');
    const res = collectProjectFoundation({ cwd: base, project: 'bare' });
    assert.equal(res.found, false);
    assert.match(res.card, /unknown \(no release ledger, tags or roadmap phases found — check package\.json, roadmap\.toml or git tags\)/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

/** A committed repo holding `files`, plus an optional local deploy spool. */
function fixtureRepo(base, files, spool) {
  git(base, 'init', '-q');
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(base, rel)), { recursive: true });
    fs.writeFileSync(path.join(base, rel), text);
  }
  git(base, 'add', '.');
  git(base, 'commit', '-q', '-m', 'init');
  if (spool) fs.writeFileSync(path.join(base, '.git/release-log.jsonl'), spool.map(r => JSON.stringify(r)).join('\n') + '\n');
}

const TWO_LINE_PLAN = [
  '[roadmap]', 'id = "surfer"',
  '[[line]]', 'id = "apps"', 'title = "Apps"', 'platforms = ["ios", "mac"]', 'current_phase = "app-1-3"',
  '[[line]]', 'id = "apple-tv"', 'title = "TV"', 'platforms = ["tvos"]', 'current_phase = "tvos-1-0"',
  ...['1.3', '1.5', '1.6', '1.7', '1.8'].flatMap(v => ['[[phase]]', `id = "app-${v.replace('.', '-')}"`, 'line = "apps"', `title = "${v}"`]),
  '[[phase]]', 'id = "tvos-1-0"', 'line = "apple-tv"', 'title = "tvOS 1.3 (initial Apple TV release)"', '',
].join('\n');

const STORE_ROWS = [
  { target: 'appstore', at: '2026-12-17T10:37:15Z', label: 'tvOS 1.3 (11)' },
  { target: 'appstore', at: '2026-12-18T00:43:28Z', label: '1.5 · iOS (92), Mac (61)' },
];

test('mavericks 2026-12-29: a build in testing outranks the plan, and a listing draft never overrides the store log', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-foundation-1229-'));
  try {
    fixtureRepo(base, {
      'roadmap.toml': TWO_LINE_PLAN,
      'apps/capacitor/ios/app-identity.xcconfig': 'MARKETING_VERSION = 1.6\n',
      'docs/store/LISTING_TVOS.md': '# Surfer for Apple TV, version 1.6\n\n## What\'s New (version 1.6)\n',
    }, [
      ...STORE_ROWS,
      { target: 'testflight', at: '2026-12-26T23:13:57Z', label: 'iOS 1.7 (111)' },
      { target: 'testflight', at: '2026-12-26T23:17:48Z', label: 'macOS 1.7 (80)' },
      { target: 'testflight', at: '2026-12-27T23:16:43Z', label: 'tvOS 1.7 (33)', platform: 'tvos' },
    ]);
    const res = collectProjectFoundation({ cwd: base, project: 'surfer' });
    assert.equal(res.shipped.tvos.version, '1.3', 'only 1.3 has a store record');
    assert.match(res.card, /tvos 1\.3 \(11\) \[.*listing says 1\.6, no release record.*testflight 1\.7 \(33\)\]/);
    assert.match(res.card, /Next: apps 1\.7 \[testflight, .*; the plan says 1\.6, roadmap\.toml#app-1-6\], apple-tv 1\.7 \[testflight/);

    // The full card is too long for the start note, which must still reach Next.
    const note = runStartHook(path.dirname(base), base);
    const line = note.split('\n')[1];
    assert.ok(res.card.length > 240, 'the case that used to be cut');
    assert.match(line, /tvos 1\.3 \(2026-12-17; listing says 1\.6, no release record; testflight 1\.7\)/);
    assert.match(line, /Next: apps 1\.7 \(testflight; the plan says 1\.6\), apple-tv 1\.7 \(testflight\)\.$/);
    assert.ok(note.length <= 800, `note is ${note.length} chars`);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('the plan and testing agreeing on the next version prints no conflict', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-foundation-agree-'));
  try {
    fixtureRepo(base, { 'roadmap.toml': TWO_LINE_PLAN }, [
      ...STORE_ROWS,
      { target: 'testflight', at: '2026-12-20T00:00:00Z', label: 'iOS 1.6 (100)' },
    ]);
    const res = collectProjectFoundation({ cwd: base, project: 'surfer' });
    assert.match(res.card, /Next: 1\.6 \[roadmap\.toml#app-1-6\]\./);
    assert.doesNotMatch(res.card, /the plan says/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('session-cartographer 2026-12-29: a newer release tag outranks the last phase the plan ended', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-foundation-tag-'));
  try {
    fixtureRepo(base, {
      'package.json': '{"version":"0.11.3"}',
      'roadmap.toml': '[roadmap]\nid = "tool"\ncurrent_phase = "v0-11-2"\n[[phase]]\nid = "v0-11-2"\ntitle = "0.11.2"\nended = 2026-12-20\n',
    });
    git(base, 'tag', 'v0.11.3');
    git(base, 'tag', 'v0.12.0-rc.1');
    const res = collectProjectFoundation({ cwd: base, project: 'tool' });
    assert.equal(res.shipped.release.version, '0.11.3');
    assert.match(res.card, /release 0\.11\.3 \[git tag v0\.11\.3 \+ package\.json, /);
    // A replay from before the tag existed must not see it.
    const past = collectProjectFoundation({ cwd: base, project: 'tool', asOf: '2026-12-21T00:00:00Z' });
    assert.equal(past.shipped.release.version, '0.11.2');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a platform list too long for the start note is cut before Next, not through it', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-foundation-long-'));
  try {
    const platforms = Array.from({ length: 14 }, (_, i) => `platform-number-${i}`);
    fixtureRepo(base, {
      'roadmap.toml': ['[roadmap]', 'id = "wide"', '[[line]]', 'id = "all"', `platforms = [${platforms.map(p => `"${p}"`).join(', ')}]`,
        'current_phase = "v2"', '[[phase]]', 'id = "v2"', 'line = "all"', 'title = "2.0"', ''].join('\n'),
    });
    const line = runStartHook(path.dirname(base), base).split('\n')[1];
    assert.match(line, /^Releases: .*… · Next: 2\.0 \(roadmap\.toml\)\.$/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('pre-release private repo with milestone phases does not treat private 0.0.1 scaffold as shipped and reports current phase', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-foundation-prerelease-'));
  try {
    fixtureRepo(base, {
      'package.json': JSON.stringify({ name: 'glacier-proto', version: '0.0.1', private: true }),
      'roadmap.toml': [
        'schema = 1',
        '[roadmap]',
        'id = "glacier-proto"',
        'title = "Glacier Proto"',
        'current_phase = "research"',
        '[[phase]]',
        'id = "research"',
        'title = "Research"',
        '[[phase]]',
        'id = "prototype"',
        'title = "Prototype"',
        '',
      ].join('\n'),
    });
    const res = collectProjectFoundation({ cwd: base, project: 'glacier-proto' });
    assert.equal(res.found, true);
    assert.deepEqual(res.shipped, {});
    assert.match(res.card, /^Releases: none yet \(no tags or ended phases in roadmap\.toml\) · Next: Research \[roadmap\.toml#research\]\.$/);
    const line = runStartHook(path.dirname(base), base).split('\n')[1];
    assert.equal(line, 'Releases: none yet · Next: Research (roadmap.toml).');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('multi-line repo attributes v* git tag to the unique version-matching release line and keeps mac-store distinct from mac', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-foundation-multiline-tag-'));
  try {
    fixtureRepo(base, {
      'package.json': JSON.stringify({ name: 'visualizer', version: '0.12.4' }),
      'roadmap.toml': [
        'schema = 1',
        '[roadmap]',
        'id = "visualizer"',
        'title = "Visualizer"',
        '[[line]]',
        'id = "apple"',
        'platforms = ["ios", "ipados", "mac-store"]',
        'current_phase = "apple-1-21"',
        '[[line]]',
        'id = "desktop"',
        'platforms = ["mac", "windows"]',
        'current_phase = "desktop-next"',
        '[[phase]]',
        'id = "apple-1-20"',
        'line = "apple"',
        'title = "1.20"',
        'released = { ios = 2026-11-11, ipados = 2026-11-11 }',
        '[[phase]]',
        'id = "apple-1-21"',
        'line = "apple"',
        'title = "1.21"',
        '[[phase]]',
        'id = "desktop-0-12-3"',
        'line = "desktop"',
        'title = "0.12.3"',
        'released = { mac = 2026-11-14, windows = 2026-11-14 }',
        '[[phase]]',
        'id = "desktop-next"',
        'line = "desktop"',
        'title = "Next"',
        '',
      ].join('\n'),
    });
    git(base, 'tag', 'v0.12.5');
    const res = collectProjectFoundation({ cwd: base, project: 'visualizer' });
    assert.equal(res.shipped.ios.version, '1.20');
    assert.equal(res.shipped['mac-store'], undefined, 'mac-store has no release record and is not conflated with direct-download mac');
    assert.equal(res.shipped.mac.version, '0.12.5');
    assert.equal(res.shipped.windows.version, '0.12.5');
    assert.match(res.card, /mac-store unknown/);
    assert.match(res.card, /mac 0\.12\.5 \[git tag v0\.12\.5,/);
    assert.match(res.card, /Next: apple 1\.21 \[roadmap\.toml#apple-1-21\], desktop Next \[roadmap\.toml#desktop-next\]\./);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
