// A worktree is created with a declaration (a roadmap item, or scratch with an
// expiry), and the wrapup table and the census read it back.
//
// Composition checks (docs/TESTING.md): a refusal is checked by counting the
// worktrees Git lists before and after, the census against an independent
// `git worktree list`, and the declaration by reading the file Git's own
// --git-path names, not by trusting the command's output.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { adoptWorktree, buildDeclaration, createWorktree, planHasItem } from '../../scripts/worktree-new.js';
import { declarationState, localDate, parseExpiry, readDeclaration, toolManaged, worktreeCensus } from '../../scripts/worktree-declaration.js';
import { buildReport } from '../../scripts/session-worktrees.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = path.join(ROOT, 'scripts', 'worktree-new.js');
const SESSION_VARS = ['CARTOGRAPHER_SESSION_ID', 'CLAUDE_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CODEX_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'CURSOR_CONVERSATION_ID'];
const NOW = new Date(2027, 0, 10, 12, 0, 0); // local noon, so a date never straddles midnight
const DAY = 24 * 60 * 60 * 1000;

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-declared-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'widget');
  const trees = path.join(root, 'worktrees');
  fs.mkdirSync(repo); fs.mkdirSync(trees);
  const git = (cwd, ...args) => execFileSync('git', [
    '-c', `core.hooksPath=${path.join(root, 'no-hooks')}`, '-c', 'commit.gpgsign=false',
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', '-C', cwd, ...args,
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git(root, 'init', '--bare', '-b', 'main', 'origin.git');
  git(repo, 'init', '-b', 'main');
  git(repo, 'remote', 'add', 'origin', path.join(root, 'origin.git'));
  fs.writeFileSync(path.join(repo, 'roadmap.toml'), '[roadmap]\nid = "widget"\n\n[item.fast-start]\ntitle = "Fast start"\n\n[item.fast-start-later]\ntitle = "Later"\n');
  fs.writeFileSync(path.join(repo, 'src.txt'), 'base\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-m', 'base');
  git(repo, 'push', '-u', 'origin', 'main');
  git(repo, 'remote', 'set-head', 'origin', 'main');
  const env = { HOME: root, CARTOGRAPHER_WORKTREES_DIR: trees, CARTOGRAPHER_SESSION_ID: 'fixture-session-0001' };
  const listed = () => git(repo, 'worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).length;
  return { root, repo, trees, git, env, listed };
}

test('an expiry is a real day or a span from today', () => {
  assert.equal(parseExpiry('7d', NOW), localDate(new Date(NOW.getTime() + 7 * DAY)));
  assert.equal(parseExpiry('2027-01-17', NOW), '2027-01-17');
  for (const bad of ['0d', '2027-02-31', '2027-13-01', 'soon', '', '7', null]) {
    assert.equal(parseExpiry(bad, NOW), null, `${bad} is not an expiry`);
  }
});

test('a worktree is refused without a declaration, and nothing is created', (t) => {
  const fx = fixture(t);
  const before = fx.listed();
  const refuse = (options, pattern) => assert.throws(() => createWorktree({ repo: fx.repo, branch: 'feat/x', ...options }, { now: NOW, env: fx.env }), pattern);
  refuse({}, /needs a declaration/);
  refuse({ item: 'fast-start', scratch: true, expires: '7d' }, /not both/);
  refuse({ item: 'no-such-item' }, /not an open item/);
  refuse({ item: 'fast' }, /not an open item/, 'a prefix of an item id is not the item');
  refuse({ scratch: true }, /needs --expires/);
  refuse({ scratch: true, expires: 'soon' }, /not a date/);
  refuse({ scratch: true, expires: '2027-01-09' }, /already past/);
  assert.throws(() => createWorktree({ repo: fx.repo, branch: 'feat/has space', item: 'fast-start' }, { now: NOW, env: fx.env }), /not a valid branch name/);
  assert.equal(fx.listed(), before, 'no refusal left a worktree behind');
  assert.deepEqual(fs.readdirSync(fx.trees), []);
});

test('an item worktree records the item, the plan and the session, outside the working tree', (t) => {
  const fx = fixture(t);
  const made = createWorktree({ repo: fx.repo, branch: 'feat/fast-start', item: 'widget/fast-start', note: 'first\n pass' }, { now: NOW, env: fx.env });
  assert.equal(made.path, path.join(fx.trees, 'widget-feat-fast-start'), 'named <repo>-<branch> under the managed directory');
  assert.equal(fx.listed(), 2);
  assert.equal(fx.git(made.path, 'rev-parse', 'HEAD').trim(), fx.git(fx.repo, 'rev-parse', 'origin/main').trim(), 'cut from the remote default branch');

  const file = path.resolve(made.path, fx.git(made.path, 'rev-parse', '--git-path', 'cartographer-worktree.json').trim());
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(stored.kind, 'item');
  assert.equal(stored.item, 'widget/fast-start');
  assert.equal(stored.plan, path.join(fx.repo, 'roadmap.toml'));
  assert.equal(stored.session, 'fixture-session-0001');
  assert.equal(stored.note, 'first pass', 'a note is flattened to one line');
  assert.equal(fx.git(made.path, 'status', '--porcelain').trim(), '', 'the declaration is not a file in the working tree');
  assert.equal(path.relative(made.path, file).startsWith('..'), true);

  const state = declarationState(made.path, { now: NOW });
  assert.equal(state.status, 'item');
  assert.equal(state.label, 'for widget/fast-start');

  fx.git(fx.repo, 'worktree', 'remove', made.path);
  assert.equal(fs.existsSync(file), false, 'Git removes the declaration with the worktree');
});

test('an item in another plan needs --plan, and a repository with no plan cannot claim one', (t) => {
  const fx = fixture(t);
  const other = path.join(fx.root, 'other-roadmap.toml');
  fs.writeFileSync(other, '[item."dotted.item"]\ntitle = "Elsewhere"\n');
  assert.equal(planHasItem(other, 'dotted.item'), true);
  assert.equal(planHasItem(other, 'dotted-item'), false, 'the id is matched literally, not as a pattern');
  const made = createWorktree({ repo: fx.repo, branch: 'spike', item: 'dotted.item', plan: other }, { now: NOW, env: fx.env });
  assert.equal(readDeclaration(made.path).plan, other);

  fs.rmSync(path.join(fx.repo, 'roadmap.toml'));
  assert.throws(() => buildDeclaration({ item: 'fast-start' }, { repo: fx.repo, now: NOW, env: fx.env }), /No roadmap to find/);
});

test('scratch expires the day after its date, not on it', (t) => {
  const fx = fixture(t);
  const made = createWorktree({ repo: fx.repo, scratch: true, expires: '3d' }, { now: NOW, env: { ...fx.env, CARTOGRAPHER_SESSION_ID: '' } });
  const stored = readDeclaration(made.path);
  assert.equal(stored.expires, '2027-01-13');
  assert.equal(stored.session, null, 'an unresolved session id is recorded as none, never as a guess');
  assert.match(made.branch, /^scratch\/20270110-\d+$/);
  const at = (days) => declarationState(made.path, { now: new Date(NOW.getTime() + days * DAY) });
  assert.equal(at(0).expired, false);
  assert.equal(at(3).expired, false, 'still live on its last day');
  assert.equal(at(4).expired, true);
  assert.match(at(4).label, /scratch until 2027-01-13 \(expired\)/);
});

test('adopt declares a worktree made with raw git, and refuses the main checkout', (t) => {
  const fx = fixture(t);
  const raw = path.join(fx.trees, 'raw');
  fx.git(fx.repo, 'worktree', 'add', '-b', 'raw', raw, 'main');
  assert.equal(declarationState(raw, { now: NOW }).status, 'undeclared');
  const adopted = adoptWorktree({ adopt: raw, item: 'fast-start' }, { now: NOW, env: fx.env });
  assert.equal(adopted.action, 'adopted');
  assert.equal(declarationState(raw, { now: NOW }).status, 'item');
  assert.throws(() => adoptWorktree({ adopt: fx.repo, item: 'fast-start' }, { now: NOW, env: fx.env }), /main checkout/);
});

test('the census sorts declared, scratch, tool-managed and undeclared, counted against git', (t) => {
  const fx = fixture(t);
  createWorktree({ repo: fx.repo, branch: 'feat/a', item: 'fast-start' }, { now: NOW, env: fx.env });
  createWorktree({ repo: fx.repo, branch: 'try', scratch: true, expires: '2027-01-11' }, { now: NOW, env: fx.env });
  const old = createWorktree({ repo: fx.repo, branch: 'stale', scratch: true, expires: '1d' }, { now: new Date(NOW.getTime() - 9 * DAY), env: fx.env });
  const raw = path.join(fx.trees, 'raw'); fx.git(fx.repo, 'worktree', 'add', '-b', 'raw', raw, 'main');
  const app = path.join(fx.repo, '.claude', 'worktrees', 'brave-name'); fx.git(fx.repo, 'worktree', 'add', '--detach', app, 'main');
  const locked = path.join(fx.trees, 'runtime'); fx.git(fx.repo, 'worktree', 'add', '-b', 'runtime', locked, 'main');
  fx.git(fx.repo, 'worktree', 'lock', '--reason', 'live runtime', locked);
  const broken = path.join(fx.trees, 'broken'); fx.git(fx.repo, 'worktree', 'add', '-b', 'broken', broken, 'main');
  fs.writeFileSync(path.resolve(broken, fx.git(broken, 'rev-parse', '--git-path', 'cartographer-worktree.json').trim()), '{"kind":"scratch","expires":"whenever"}');

  const census = worktreeCensus(fx.repo, { now: NOW });
  assert.equal(census.rows.length, fx.listed() - 1, 'every linked worktree, and not the main checkout');
  assert.deepEqual(census.totals, { worktrees: 7, item: 1, scratch: 2, expired: 1, managed: 2, undeclared: 2 });
  assert.deepEqual(census.rows.filter((r) => r.expired).map((r) => r.path), [old.path]);
  assert.deepEqual(census.rows.filter((r) => r.status === 'undeclared').map((r) => r.path).sort(), [broken, raw].sort());
  assert.match(census.rows.find((r) => r.path === broken).label, /unreadable/, 'a malformed declaration is not read as scratch');
  assert.equal(toolManaged(app), 'Claude worktree');
  assert.equal(toolManaged(raw), null);
});

test('the wrapup table shows declarations, and hands an expired scratch worktree to any session', (t) => {
  const fx = fixture(t);
  const mine = createWorktree({ repo: fx.repo, branch: 'feat/a', item: 'widget/fast-start' }, { now: NOW, env: fx.env });
  fs.writeFileSync(path.join(mine.path, 'src.txt'), 'changed\n');
  fx.git(mine.path, 'add', '.'); fx.git(mine.path, 'commit', '-m', 'feat: change, with no trailer');
  const raw = path.join(fx.trees, 'raw'); fx.git(fx.repo, 'worktree', 'add', '-b', 'raw', raw, 'main');
  // Made nine days ago by a session that never wrapped up; this session never enters it.
  const abandoned = createWorktree({ repo: fx.repo, branch: 'stale', scratch: true, expires: '1d' }, { now: new Date(NOW.getTime() - 9 * DAY), env: { ...fx.env, CARTOGRAPHER_SESSION_ID: 'someone-else' } });
  const live = createWorktree({ repo: fx.repo, branch: 'try', scratch: true, expires: '5d' }, { now: NOW, env: { ...fx.env, CARTOGRAPHER_SESSION_ID: 'someone-else' } });

  const at = (cwd, type, summary) => ({ session_id: 'fixture-session-0001', type, cwd, summary });
  const events = [at(mine.path, 'git_commit', '[feat] Commit abc: change'), at(raw, 'tool_file_edit', 'Modified: src.txt')];
  const report = buildReport({ events, session: 'fixture-session-0001', cwds: [], selfCwd: fx.root, now: NOW });
  const row = (p) => report.rows.find((r) => r.path === p);

  assert.equal(row(mine.path).declared.label, 'for widget/fast-start');
  assert.match(row(mine.path).steps.find((s) => s.action === 'RECORD').reason, /name it in widget\/fast-start/, 'the declared item stands in when no commit names one');
  assert.equal(row(raw).declared.status, 'undeclared');
  assert.equal(row(abandoned.path).role, 'expired scratch');
  assert.equal(row(abandoned.path).owned, true);
  assert.deepEqual(row(abandoned.path).steps.map((s) => s.action), ['REMOVE']);
  assert.equal(row(live.path), undefined, "another session's live scratch worktree is not listed");
  assert.equal(report.totals.undeclared, 1);
  assert.equal(report.totals.expired_scratch, 1);
  assert.equal(report.totals.owned, 3);
});

test('the command exits 2 on a refusal and 0 on success, and says which', (t) => {
  const fx = fixture(t);
  const env = { ...process.env, ...fx.env };
  for (const name of SESSION_VARS) if (!(name in fx.env)) delete env[name];
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { env, cwd: fx.root, encoding: 'utf8' });

  const refused = run('--repo', fx.repo, '--branch', 'feat/x');
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /^Refused: A worktree needs a declaration/);
  assert.equal(run('--repo', fx.repo, '--bogus').status, 2);

  const made = run('--repo', fx.repo, '--branch', 'feat/x', '--item', 'fast-start', '--json');
  assert.equal(made.status, 0, made.stderr);
  const result = JSON.parse(made.stdout);
  assert.equal(result.action, 'created');
  assert.equal(readDeclaration(result.path).session, 'fixture-session-0001');
  assert.equal(run('--repo', fx.repo, '--branch', 'feat/x', '--item', 'fast-start').status, 2, 'a second worktree at the same path is refused');
});
