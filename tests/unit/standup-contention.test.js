/**
 * tests/unit/standup-contention.test.js
 *
 * `/standup` exists for one line of its output — CONTENTION — and every way it
 * can fail is silent. A parser that finds nothing prints "no shared project or
 * file across these sessions," which is also what a quiet workspace prints, so
 * the tool cannot be trusted unless a fixture proves it trips.
 *
 * The first draft of cartographer-standup.js matched edit summaries with a bare
 * /^Modified:\s+(\S+)/ instead of edit-paths.js. That turned the hook's
 * bash-mediated form — `Modified: a.js,b.js (via bash)` — into one fabricated
 * filename, so a file edited by one session through Bash and another through
 * Edit never collided. Against the live corpus it reported 3 contested files
 * where the shared parser finds 6. It did not error, and the missing half was
 * invisible.
 *
 * The fixture below mixes both edit shapes, a workspace-root session that must
 * NOT register as contention, a `git commit -q` blank subject, and a session
 * with no overlap at all. Each assertion fails against that draft.
 *
 * Run with: node --test tests/unit/standup-contention.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT = path.join(ROOT, 'scripts', 'cartographer-standup.js');

const ALPHA = 'aaaaaaaa-1111-4111-8111-111111111111';
const BETA = 'bbbbbbbb-2222-4222-8222-222222222222';
const SOLO = 'cccccccc-3333-4333-8333-333333333333';
const ROOTED = 'dddddddd-4444-4444-8444-444444444444';
const WT_MAIN = 'eeeeeeee-5555-4555-8555-555555555555';
const WT_TREE = 'ffffffff-6666-4666-8666-666666666666';

function iso(minutesAgo) {
  return new Date(Date.now() - minutesAgo * 60e3).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function build() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'standup-'));
  const repo = path.join(dir, 'widgetworks');
  const other = path.join(dir, 'lonely');
  const worktree = path.join(repo, '.claude', 'worktrees', 'brave-thompson-40e495');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(worktree, 'src'), { recursive: true });
  fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(worktree, 'src/worktree-file.js'), '// fixture\n');

  // The resolver only accepts paths that exist, so the fixture must too.
  for (const f of ['src/shared.js', 'src/also-shared.js', 'src/alpha-only.js',
                   'src/root-shared.js', 'src/worktree-file.js']) {
    fs.writeFileSync(path.join(repo, f), '// fixture\n');
  }
  fs.writeFileSync(path.join(other, 'solo.js'), '// fixture\n');

  const ev = (o) => JSON.stringify({
    event_id: `evt-${Math.random().toString(36).slice(2, 10)}`,
    provider: 'claude', related_ids: [], salience: 0.4, ...o,
  });

  const rows = [
    // ALPHA edits two files in one bash-mediated summary — the shape a naive
    // /^Modified:\s+(\S+)/ collapses into a single fabricated filename.
    ev({ timestamp: iso(90), type: 'tool_file_edit', session_id: ALPHA, project: 'widgetworks', cwd: repo,
         summary: 'Modified: src/shared.js,src/also-shared.js (via bash)' }),
    ev({ timestamp: iso(85), type: 'tool_file_edit', session_id: ALPHA, project: 'widgetworks', cwd: repo,
         summary: `Modified: ${path.join(repo, 'src/alpha-only.js')}` }),
    // git commit -q blanks the subject the hook scrapes; the sha survives.
    ev({ timestamp: iso(80), type: 'git_commit', session_id: ALPHA, project: 'widgetworks', cwd: repo,
         summary: '[other] Commit deadbee1:  | files: src/shared.js' }),

    // BETA reaches the same files through the single-file Edit shape, and via
    // an absolute path, so only absolute-path keying makes them one entry.
    ev({ timestamp: iso(40), type: 'tool_file_edit', session_id: BETA, project: 'widgetworks', cwd: repo,
         summary: `Modified: ${path.join(repo, 'src/shared.js')}` }),
    ev({ timestamp: iso(35), type: 'tool_file_edit', session_id: BETA, project: 'widgetworks', cwd: repo,
         summary: 'Modified: src/also-shared.js' }),

    // No overlap with anyone. Must appear in the roster, never in contention.
    ev({ timestamp: iso(20), type: 'tool_file_edit', session_id: SOLO, project: 'lonely', cwd: other,
         summary: 'Modified: solo.js' }),

    // Two sessions "sharing" the workspace root is the filesystem, not a
    // collision — non-projects.js owns that judgement.
    ev({ timestamp: iso(15), type: 'tool_bash', session_id: ROOTED, project: 'dev', cwd: dir, summary: 'Ran: ls' }),
    ev({ timestamp: iso(10), type: 'tool_bash', session_id: SOLO, project: 'dev', cwd: dir, summary: 'Ran: ls' }),

    // Two sessions on the same file while filed under the workspace root. The
    // file's identity is its path; the project label is scaffolding and must
    // not suppress the collision.
    ev({ timestamp: iso(9), type: 'tool_file_edit', session_id: ROOTED, project: 'dev', cwd: repo,
         summary: 'Modified: src/root-shared.js' }),
    ev({ timestamp: iso(8), type: 'tool_file_edit', session_id: SOLO, project: 'dev', cwd: repo,
         summary: 'Modified: src/root-shared.js' }),

    // Same repo file, one from the main checkout and one from a worktree —
    // two absolute paths, one file. Agent control rooms make this the default.
    ev({ timestamp: iso(7), type: 'tool_file_edit', session_id: WT_MAIN, project: 'widgetworks', cwd: repo,
         summary: 'Modified: src/worktree-file.js' }),
    ev({ timestamp: iso(6), type: 'tool_file_edit', session_id: WT_TREE, project: 'widgetworks', cwd: worktree,
         summary: 'Modified: src/worktree-file.js' }),

    // Sentinels. "unknown" is truthy and equal to itself; grouping on it fuses
    // every unattributed event — across providers — into one phantom session.
    ev({ timestamp: iso(5), type: 'tool_file_edit', session_id: 'unknown', project: 'widgetworks', cwd: repo,
         summary: 'Modified: src/root-shared.js' }),
    ev({ timestamp: iso(4), provider: 'codex', type: 'tool_file_edit', session_id: '', project: 'widgetworks', cwd: repo,
         summary: 'Modified: src/root-shared.js' }),

    // A path the hook emitted that resolves to nothing: a non-path, or a real
    // file since deleted. Must be reported, never silently dropped.
    ev({ timestamp: iso(3), type: 'tool_file_edit', session_id: SOLO, project: 'widgetworks', cwd: repo,
         summary: 'Modified: src/since-deleted.js' }),
  ];

  fs.writeFileSync(path.join(dir, 'changelog.jsonl'), rows.join('\n') + '\n');
  return { dir, repo };
}

function run(dir, args) {
  // Hermetic: the SILENT / UNCLAIMED sections read the Codex and Claude transcript stores and
  // the working tree of the cwd's repo, so point them at empty fixtures, never the machine's.
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'standup-empty-'));
  const res = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf-8',
    cwd: dir,
    env: { ...process.env, CARTOGRAPHER_DEV_DIR: dir, CARTOGRAPHER_SESSION_ID: ALPHA,
           CLAUDE_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: '', CODEX_SESSION_ID: '', ANTIGRAVITY_CONVERSATION_ID: '', ANTIGRAVITY_AGENT: '',
           CARTOGRAPHER_ANTIGRAVITY_TRANSCRIPTS_DIR: path.join(empty, 'agy'),
           CARTOGRAPHER_ANTIGRAVITY_IDE_TRANSCRIPTS_DIR: '', CARTOGRAPHER_ANTIGRAVITY_CLI_TRANSCRIPTS_DIR: '',
           CODEX_HOME: path.join(empty, 'codex'), CLAUDE_CONFIG_DIR: path.join(empty, 'claude') },
  });
  assert.equal(res.status, 0, `exit ${res.status}: ${res.stderr}`);
  return res.stdout;
}

test('bash-mediated multi-file edits collide with single-file edits', () => {
  const { dir } = build();
  const data = JSON.parse(run(dir, ['--since', '6h', '--json']));
  const contested = data.contention.files.map((f) => path.basename(f.path)).sort();

  // The defect this test exists for: a naive parser finds neither of these,
  // because it never split the comma form into two paths.
  for (const name of ['also-shared.js', 'shared.js']) {
    const hit = data.contention.files.find((f) => path.basename(f.path) === name);
    assert.ok(hit, `${name} must be contested`);
    assert.deepEqual([...hit.sessions].sort(), [ALPHA, BETA].sort());
  }
  assert.ok(contested.includes('also-shared.js') && contested.includes('shared.js'));
});

test('a file only one session touched is not contention', () => {
  const { dir } = build();
  const data = JSON.parse(run(dir, ['--since', '6h', '--json']));
  const names = data.contention.files.map((f) => path.basename(f.path));
  assert.ok(!names.includes('alpha-only.js'), 'only ALPHA edited alpha-only.js');
  assert.ok(!names.includes('solo.js'), 'only SOLO edited solo.js');
});

test('the workspace root is not a contested project', () => {
  const { dir } = build();
  const data = JSON.parse(run(dir, ['--since', '6h', '--json']));
  const projects = data.contention.projects.map((p) => p.project);
  assert.deepEqual(projects, ['widgetworks'], 'dev is filesystem scaffolding, not a shared project');
});

test('every session in the window reaches the roster', () => {
  const { dir } = build();
  const data = JSON.parse(run(dir, ['--since', '6h', '--json']));
  assert.deepEqual(data.sessions.map((s) => s.id).sort(), [ALPHA, BETA, SOLO, ROOTED, WT_MAIN, WT_TREE].sort());
  assert.equal(data.sessions.find((s) => s.id === ALPHA).is_self, true);
});

test('--commit attributes a sha to its session even with a blank subject', () => {
  const { dir } = build();
  const out = run(dir, ['--commit', 'deadbee1', '--since', '6h']);
  assert.match(out, /deadbee1/);
  assert.match(out, new RegExp(ALPHA));
  assert.match(out, /src\/shared\.js/);
});

test('--commit applies the requested time window', () => {
  const { dir } = build();
  assert.match(run(dir, ['--commit', 'deadbee1', '--since', '2h']), /deadbee1/);
  const recent = run(dir, ['--commit', 'deadbee1', '--since', '30m']);
  assert.match(recent, /No commit matching/);
  assert.doesNotMatch(recent, /session  aaaaaaaa/);
});

test('a window with one session reports no contention rather than failing open', () => {
  const { dir } = build();
  // Narrow enough that only SOLO's last edit is in frame.
  const out = run(dir, ['--since', '4m']);
  assert.match(out, /CONTENTION — none/);
});

test('a sentinel session id is counted, never grouped as a session', () => {
  const { dir } = build();
  const data = JSON.parse(run(dir, ['--since', '6h', '--json']));
  const ids = data.sessions.map((s) => s.id);
  assert.ok(!ids.includes('unknown'), 'the "unknown" sentinel must not key the roster');
  assert.ok(!ids.includes(''), 'the empty sentinel must not key the roster');
  // Counted, not dropped: a silent discard and a clean corpus look identical.
  assert.equal(data.unattributed_events, 2);
  const out = run(dir, ['--since', '6h']);
  assert.match(out, /2 events carry no resolvable session id/);
});

test('the workspace-root project label does not suppress a file collision', () => {
  const { dir } = build();
  const data = JSON.parse(run(dir, ['--since', '6h', '--json']));
  const hit = data.contention.files.find((f) => path.basename(f.path) === 'root-shared.js');
  assert.ok(hit, 'two sessions edited root-shared.js while filed under "dev"');
  assert.deepEqual([...hit.sessions].sort(), [ROOTED, SOLO].sort());
});

test('--project retains file edits logged under the workspace root', () => {
  const { dir } = build();
  const data = JSON.parse(run(dir, ['--since', '6h', '--project', 'widgetworks', '--json']));
  const hit = data.contention.files.find((f) => path.basename(f.path) === 'root-shared.js');
  assert.ok(hit, 'the scope must include a matching file despite its dev project label');
  assert.deepEqual([...hit.sessions].sort(), [ROOTED, SOLO].sort());
  assert.ok(data.sessions.some((s) => s.id === ROOTED), 'the file owner must remain in the roster');
});

test('a worktree edit collides with the main checkout of the same file', () => {
  const { dir } = build();
  const data = JSON.parse(run(dir, ['--since', '6h', '--json']));
  const hit = data.contention.files.find((f) => f.sessions.includes(WT_TREE));
  assert.ok(hit, 'the worktree and main-checkout edits are one file');
  assert.deepEqual([...hit.sessions].sort(), [WT_MAIN, WT_TREE].sort());
  assert.equal(hit.worktree_split, true);
  assert.equal(hit.paths.length, 2, 'both real paths are preserved for display');
  assert.match(run(dir, ['--since', '6h']), /separate worktrees/);
});

test('a Codex worktree edit collides with its Git main checkout', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'standup-codex-worktree-'));
  const repo = path.join(dir, 'widgetworks');
  const worktree = path.join(dir, '.codex', 'worktrees', '1234', 'widgetworks');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'shared.js'), '// fixture\n');
  const git = (...args) => {
    const res = spawnSync('git', args, { encoding: 'utf-8' });
    assert.equal(res.status, 0, `git ${args.join(' ')}: ${res.stderr}`);
  };
  git('-C', repo, 'init', '-q');
  git('-C', repo, 'add', 'src/shared.js');
  git('-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  fs.mkdirSync(path.dirname(worktree), { recursive: true });
  git('-C', repo, 'worktree', 'add', '--detach', worktree, 'HEAD');
  const rows = [
    { event_id: 'main-edit', timestamp: iso(7), type: 'tool_file_edit', provider: 'codex',
      session_id: WT_MAIN, project: 'widgetworks', cwd: repo, summary: 'Modified: src/shared.js' },
    { event_id: 'worktree-edit', timestamp: iso(6), type: 'tool_file_edit', provider: 'codex',
      session_id: WT_TREE, project: 'widgetworks', cwd: worktree, summary: 'Modified: src/shared.js' },
  ];
  fs.writeFileSync(path.join(dir, 'changelog.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  const data = JSON.parse(run(dir, ['--project', 'widgetworks', '--since', '1h', '--json']));
  assert.equal(data.contention.files.length, 1, 'the two Git checkouts refer to one repo file');
  assert.deepEqual(data.contention.files[0].sessions.sort(), [WT_MAIN, WT_TREE].sort());
  assert.equal(data.contention.files[0].path, fs.realpathSync(path.join(repo, 'src', 'shared.js')));
  assert.equal(data.contention.files[0].worktree_split, true);
});

test('an unverified Codex worktree is reported rather than paired by directory name', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'standup-unmapped-worktree-'));
  const repo = path.join(dir, 'widgetworks');
  const worktree = path.join(dir, '.codex', 'worktrees', '1234', 'widgetworks');
  for (const root of [repo, worktree]) {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'shared.js'), '// fixture\n');
  }
  const rows = [repo, worktree].map((cwd, i) => ({
    event_id: `unmapped-${i}`, timestamp: iso(5 - i), type: 'tool_file_edit', provider: 'codex',
    session_id: i ? WT_TREE : WT_MAIN, project: 'widgetworks', cwd, summary: 'Modified: src/shared.js',
  }));
  fs.writeFileSync(path.join(dir, 'changelog.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  const data = JSON.parse(run(dir, ['--since', '1h', '--json']));
  assert.equal(data.contention.files.length, 0, 'matching directory names do not prove repository identity');
  assert.equal(data.worktrees_unmapped, 1);
  assert.match(run(dir, ['--since', '1h']), /1 Codex worktree could not be mapped/);
});

test('displayed session ids are unique when Codex ids share eight characters', () => {
  const { dir, repo } = build();
  const ids = ['01a0ce54-d281-7aa2-a237-78f50d1b5cfe', '01a0ce54-d477-79c1-8723-f3baedb49b60'];
  // Two rows three minutes apart: a session with one row and no span is a short
  // session and folds out of the roster (standup-fold.test.js), which is not
  // what this test is about.
  fs.appendFileSync(path.join(dir, 'changelog.jsonl'), ids.flatMap((id, i) => [5, 2].map((age) => JSON.stringify({
    event_id: `near-${i}-${age}`, timestamp: iso(age), type: 'tool_bash', provider: 'codex',
    session_id: id, project: 'widgetworks', cwd: repo, summary: 'Ran: true',
  }))).join('\n') + '\n');
  const labels = [...run(dir, ['--since', '6h']).matchAll(/^[●○] (\S+)/gm)].map((match) => match[1]);
  assert.equal(new Set(labels).size, labels.length, 'every displayed peer must have an unambiguous id');
  assert.ok(labels.some((label) => label.startsWith('01a0ce54-d2')));
  assert.ok(labels.some((label) => label.startsWith('01a0ce54-d4')));
});

test('an edit candidate that resolves to nothing is reported, not dropped', () => {
  const { dir } = build();
  const data = JSON.parse(run(dir, ['--since', '6h', '--json']));
  assert.ok(data.edits_unresolved >= 1, 'src/since-deleted.js resolves to no file');
  assert.match(run(dir, ['--since', '6h']), /did not resolve to a file on disk/);
});

test('--project matches a file by repository root, not by any path segment', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'standup-segment-'));
  // A repo with a subdirectory that shares its name with another project, and
  // a repository nested one level down (notes/notes2025 shape).
  const repo = path.join(dir, 'widgetworks');
  const nested = path.join(dir, 'family', 'gizmo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'apps', 'electron'), { recursive: true });
  fs.mkdirSync(path.join(nested, '.git'), { recursive: true });
  const decoy = path.join(repo, 'apps', 'electron', 'main.js');
  const inner = path.join(nested, 'inner.js');
  for (const f of [decoy, inner]) fs.writeFileSync(f, '// fixture\n');
  const rows = [];
  for (const [sid, minutes] of [[ALPHA, 9], [BETA, 8]]) {
    for (const f of [decoy, inner]) {
      rows.push({ event_id: `e-${sid.slice(0, 4)}-${path.basename(f)}`, timestamp: iso(minutes), type: 'tool_file_edit',
        provider: 'claude', session_id: sid, project: 'dev', cwd: dir, summary: `Modified: ${f}` });
    }
  }
  fs.writeFileSync(path.join(dir, 'changelog.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');

  const electron = JSON.parse(run(dir, ['--since', '1h', '--project', 'electron', '--json']));
  assert.deepEqual(electron.contention.files, [], 'apps/electron inside widgetworks is not project "electron"');
  assert.equal(electron.sessions.length, 0);

  const owner = JSON.parse(run(dir, ['--since', '1h', '--project', 'widgetworks', '--json']));
  assert.deepEqual(owner.contention.files.map((f) => path.basename(f.path)), ['main.js']);

  const gizmo = JSON.parse(run(dir, ['--since', '1h', '--project', 'gizmo', '--json']));
  assert.deepEqual(gizmo.contention.files.map((f) => path.basename(f.path)), ['inner.js'], 'the nested repo root names the project');
  const family = JSON.parse(run(dir, ['--since', '1h', '--project', 'family', '--json']));
  assert.deepEqual(family.contention.files, [], 'a folder that holds a repo is not that repo');
});

test('--project scopes contention, not only the roster', () => {
  const { dir } = build();
  const data = JSON.parse(run(dir, ['--since', '6h', '--project', 'lonely', '--json']));
  assert.deepEqual(data.contention.projects.map((p) => p.project), []);
  for (const f of data.contention.files) {
    assert.ok(!f.path.includes('widgetworks'), `widgetworks file leaked into a lonely-scoped run: ${f.path}`);
  }
});

test('a commit with no session says so instead of printing undefined', () => {
  const { dir, repo } = build();
  // What backfill-git-history.sh writes: git history carries no session id.
  fs.appendFileSync(path.join(dir, 'changelog.jsonl'), JSON.stringify({
    event_id: 'git-abc1234', timestamp: iso(30), type: 'git_commit', project: 'widgetworks',
    cwd: repo, summary: '[feature] Commit abc1234: feat: recovered from git | files: src/shared.js',
  }) + '\n');
  const out = run(dir, ['--commit', 'abc1234', '--since', '6h']);
  assert.doesNotMatch(out, /undefined/, 'an absent session must not render as undefined');
  assert.match(out, /backfilled from git history/);
  // Matching undefined against undefined would gather every unattributed
  // commit into one phantom "session" and count them as siblings.
  assert.doesNotMatch(out, /commits from this session/);
});

test('--roster keeps the roster and contention, and says the silence checks did not run', () => {
  // The SessionStart note runs this on every session start. A skipped check
  // must read as null, never as an empty list a reader takes for "all clear".
  const { dir, repo } = build();
  const full = JSON.parse(run(dir, ['--since', '6h', '--json']));
  const roster = JSON.parse(run(dir, ['--since', '6h', '--json', '--roster']));
  assert.ok(Array.isArray(full.unclaimed_changes) && full.silent !== null, 'the full run computes both');
  assert.equal(roster.silent, null);
  assert.equal(roster.unclaimed_changes, null);
  assert.deepEqual(roster.sessions.map((s) => s.id), full.sessions.map((s) => s.id));
  assert.deepEqual(roster.contention, full.contention);
  // recent_files: newest first. BETA touched shared.js, then also-shared.js.
  const beta = roster.sessions.find((s) => s.id === BETA);
  assert.deepEqual(beta.recent_files.map((f) => path.basename(f)), ['also-shared.js', 'shared.js']);
  assert.ok(beta.recent_files.every((f) => f.startsWith(fs.realpathSync(repo))), 'absolute, canonical paths');
});

test('a linked Git worktree under a managed worktrees directory collides with its main checkout', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'standup-linked-worktree-'));
  const repo = path.join(dir, 'widgetworks');
  const worktree = path.join(dir, 'worktrees', 'widgetworks-1.0b');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'main.js'), '// fixture\n');
  const git = (...args) => {
    const res = spawnSync('git', args, { encoding: 'utf-8' });
    assert.equal(res.status, 0, `git ${args.join(' ')}: ${res.stderr}`);
  };
  git('-C', repo, 'init', '-q');
  git('-C', repo, 'add', 'src/main.js');
  git('-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  fs.mkdirSync(path.dirname(worktree), { recursive: true });
  git('-C', repo, 'worktree', 'add', '--detach', worktree, 'HEAD');
  const rows = [
    { event_id: 'linked-main', timestamp: iso(7), type: 'tool_file_edit', provider: 'antigravity',
      session_id: WT_MAIN, project: 'widgetworks', cwd: repo, summary: 'Modified: src/main.js' },
    { event_id: 'linked-tree', timestamp: iso(6), type: 'tool_file_edit', provider: 'claude',
      session_id: WT_TREE, project: 'widgetworks', cwd: worktree, summary: 'Modified: src/main.js' },
  ];
  fs.writeFileSync(path.join(dir, 'changelog.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  const data = JSON.parse(run(dir, ['--project', 'widgetworks', '--since', '1h', '--json']));
  assert.equal(data.contention.files.length, 1, 'linked worktree and main checkout must collapse onto one repo file');
  assert.deepEqual(data.contention.files[0].sessions.sort(), [WT_MAIN, WT_TREE].sort());
  assert.equal(data.contention.files[0].path, fs.realpathSync(path.join(repo, 'src', 'main.js')));
  assert.equal(data.contention.files[0].worktree_split, true);
  assert.equal(data.contention.files[0].paths.length, 2);
});
