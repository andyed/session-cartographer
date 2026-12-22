/**
 * tests/unit/plan-item-read.test.js
 *
 * A roadmap plan-item hit (plan-…, from roadmap-source.js) records its plan
 * file as transcript_path. Plans run past 1 MB, so every surface that shows
 * such a hit must print the bounded `roadmaip item` read with its line range,
 * and must not offer the plan file as a transcript or deeplink to open.
 *
 * Surfaces driven: the shared helper, MCP recall lines, MCP get lines, expanded
 * recall, the portable awk text output, and the Turbo client's text output.
 * Each also checks that a non-plan hit keeps its transcript, so the routing
 * cannot pass by dropping paths for everything.
 *
 * Run with: node --test tests/unit/plan-item-read.test.js
 */
process.env.CARTOGRAPHER_SEMANTIC = '0';

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { OFFLINE_INDEX_ENV } from './helpers/offline-index.js';
import { planItemRead, planItemReadLine, roadmaipCommand } from '../../scripts/plan-item-read.js';
import { hitLines, recordLines } from '../../scripts/cartographer-mcp.js';
import { renderExpandedRecall } from '../../scripts/recall-presentation.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SEARCH = path.join(ROOT, 'scripts', 'cartographer-search.sh');
const runAsync = promisify(execFile);
const IDENTITY_VARS = ['CARTOGRAPHER_SESSION_ID', 'CLAUDE_SESSION_ID', 'CLAUDE_CODE_SESSION_ID',
  'CODEX_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_AGENT', 'CARTOGRAPHER_PROVIDER', 'CODEX_THREAD_ID', 'CODEX_HOME', 'HERMES_SESSION_ID'];
const CLI = 'node /opt/roadmaip/src/cli.mjs';
const QUERY = 'zzplanviewsqq';

// A plan file outside HOME, so no path is tilde-shortened in the assertions.
const PLAN_FILE = '/srv/plans/widget/roadmap.toml';
const planHit = (overrides = {}) => ({
  event_id: 'plan-0123456789ab',
  timestamp: '2026-12-22T00:00:00Z',
  project: 'widget',
  provider: 'roadmaip',
  summary: `[roadmap:Open] widget/status-views (cli): ${QUERY} status views | locale: roadmap.toml#L120-L164`,
  transcript_path: PLAN_FILE,
  // Built by hand: pathToFileURL adds a drive letter on Windows (BIGFU).
  deeplink: `file://${PLAN_FILE}#L120-L164`,
  ...overrides,
});
const EXPECTED_CMD = `${CLI} item widget/status-views --roadmap ${PLAN_FILE}`;
const EXPECTED_LINE = `read: ${EXPECTED_CMD}  (lines 120-164 of roadmap.toml; never open the plan file whole)`;

function withCli(fn) {
  const prior = process.env.ROADMAIP_CLI;
  process.env.ROADMAIP_CLI = CLI;
  try { return fn(); } finally {
    if (prior === undefined) delete process.env.ROADMAIP_CLI; else process.env.ROADMAIP_CLI = prior;
  }
}

// ─── Helper ──────────────────────────────────────────────────────────────────

test('a plan hit becomes the roadmaip item command with its line range', () => {
  const read = planItemRead(planHit(), { env: { ROADMAIP_CLI: CLI } });
  assert.equal(read.command, EXPECTED_CMD);
  assert.deepEqual([read.plan, read.item, read.start_line, read.end_line], ['widget', 'status-views', 120, 164]);
  assert.equal(planItemReadLine(read), EXPECTED_LINE);
});

test('a full stored record uses its roadmap fields over the summary', () => {
  const read = planItemRead(planHit({
    summary: 'unparseable summary',
    roadmap_id: 'widget', roadmap_item: 'status-views',
    roadmap_locale: { file: PLAN_FILE, start_line: 7, end_line: 9 },
  }), { env: { ROADMAIP_CLI: CLI } });
  assert.equal(read.command, EXPECTED_CMD);
  assert.equal(read.range, 'lines 7-9 of roadmap.toml');
});

test('the plan file falls back to the deeplink when no transcript path was recorded', () => {
  const read = planItemRead(planHit({ transcript_path: null }), { env: { ROADMAIP_CLI: CLI } });
  assert.equal(read.command, EXPECTED_CMD);
});

test('non-plan hits and plan hits missing the item reference are not routed', () => {
  const env = { ROADMAIP_CLI: CLI };
  assert.equal(planItemRead({ ...planHit(), event_id: 'git-abc' }, { env }), null);
  assert.equal(planItemRead(planHit({ summary: 'no roadmap head here' }), { env }), null);
  assert.equal(planItemRead(planHit({ transcript_path: null, deeplink: null }), { env }), null);
  assert.equal(planItemRead(null), null);
});

test('the roadmaip command prefers ROADMAIP_CLI, then the corpus checkout, then PATH', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-roadmaip-cmd-'));
  try {
    assert.equal(roadmaipCommand({ env: { ROADMAIP_CLI: 'rm-cli' }, devDir: dir }), 'rm-cli');
    assert.equal(roadmaipCommand({ env: {}, devDir: dir }), 'roadmaip');
    fs.mkdirSync(path.join(dir, 'roadmaip', 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'roadmaip', 'src', 'cli.mjs'), '');
    const cmd = roadmaipCommand({ env: {}, devDir: dir });
    assert.ok(cmd.startsWith('node ') && cmd.endsWith(path.join('roadmaip', 'src', 'cli.mjs')), cmd);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── MCP recall, get and expanded recall ─────────────────────────────────────

test('MCP recall lines print the read, not the plan file locale', () => withCli(() => {
  const lines = hitLines({ ...planHit(), rank: 1, event_type: 'milestone_roadmap_item', source: 'milestones' });
  assert.equal(lines.length, 2, lines.join('\n'));
  assert.equal(lines[1], `    ${EXPECTED_LINE}`);
  assert.ok(!lines.join('\n').includes('locale: file://'), lines.join('\n'));

  // A non-plan hit with a file locale keeps it.
  const other = hitLines({ rank: 2, event_id: 'research-1', summary: 's', deeplink: 'file:///tmp/notes.md#L1-L2' });
  assert.equal(other[1], '    locale: file:///tmp/notes.md#L1-L2');
}));

test('MCP get shows the read and keeps the plan file out of the record', () => withCli(() => {
  const record = {
    ...planHit(), roadmap_id: 'widget', roadmap_item: 'status-views',
    roadmap_locale: { file: PLAN_FILE, rel_file: 'roadmap.toml', start_line: 120, end_line: 164, deeplink: planHit().deeplink },
  };
  const text = recordLines(record).join('\n');
  assert.ok(text.includes(`  ${EXPECTED_LINE}`), text);
  // The summary itself names `locale: roadmap.toml#…`; only output lines count.
  assert.ok(!/^\s+(transcript|locale): /m.test(text), text);
  assert.ok(!text.includes('file://'), text);
  const shown = JSON.parse(text.split('  record: ')[1]);
  assert.equal(shown.roadmap_item, 'status-views');
  assert.equal(shown.transcript_path, undefined);

  // A session record still gets its transcript line.
  const turn = recordLines({ event_id: 'evt-1', provider: 'claude', transcript_path: '/tmp/s.jsonl' }).join('\n');
  assert.ok(turn.includes('  transcript: /tmp/s.jsonl'), turn);
}));

test('expanded recall prints the read for a plan hit', () => withCli(() => {
  const text = renderExpandedRecall({
    header: 'recall', sourceLine: 'sources', query: 'status views', callId: 'call-x',
    hits: [{ ...planHit(), rank: 1 }, { rank: 2, event_id: 'turn-s-1', summary: 'turn', transcript_path: '/tmp/t.jsonl' }],
  });
  assert.ok(text.includes(`    ${EXPECTED_LINE}`), text);
  assert.ok(!text.includes(`transcript: ${PLAN_FILE}`), text);
  assert.ok(text.includes('    transcript: /tmp/t.jsonl'), text);
}));

// ─── CLI text output: portable awk and Turbo ─────────────────────────────────

function makeCorpus() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-plan-read-'));
  const ts = new Date(Date.now() - 3600e3).toISOString().replace(/\.\d+Z$/, 'Z');
  const plan = { ...planHit(), timestamp: ts, type: 'milestone_roadmap_item', milestone: 'roadmap_item', salience: 0.9 };
  const session = {
    event_id: 'evt-planneighbour', timestamp: ts, type: 'session_summary', project: 'widget', salience: 0.5,
    summary: `${QUERY} discussed in a session`, transcript_path: '/tmp/neighbour-session.jsonl',
  };
  const filler = Array.from({ length: 9 }, (_, i) => JSON.stringify({
    event_id: `evt-fill${i}`, timestamp: ts, type: 'tool_bash', project: 'widget', summary: `unrelated filler ${i}`,
  }));
  fs.writeFileSync(path.join(dir, 'session-milestones.jsonl'), `${[JSON.stringify(plan), JSON.stringify(session), ...filler].join('\n')}\n`);
  for (const name of ['changelog.jsonl', 'research-log.jsonl', 'tool-use-log.jsonl']) fs.writeFileSync(path.join(dir, name), '');
  return dir;
}

function env(dir, overrides = {}) {
  const base = { ...process.env };
  for (const key of IDENTITY_VARS) delete base[key];
  delete base.ROADMAIP_CLI;
  return {
    ...base,
    ...OFFLINE_INDEX_ENV,
    CARTOGRAPHER_DEV_DIR: dir,
    CARTOGRAPHER_SERVED_LOG: path.join(dir, 'served-log.jsonl'),
    CARTOGRAPHER_SEARCH_CALL_LOG: path.join(dir, 'search-calls.jsonl'),
    CARTOGRAPHER_ACCESS_LEDGER: path.join(dir, 'access-ledger.jsonl'),
    CARTOGRAPHER_TRANSCRIPTS_DIR: path.join(dir, 'none'),
    CARTOGRAPHER_CODEX_TRANSCRIPTS_DIR: path.join(dir, 'none'),
    CARTOGRAPHER_CODEX_ARCHIVED_DIR: path.join(dir, 'none'),
    CARTOGRAPHER_CONFIG: path.join(dir, 'no-config.json'),
    CARTOGRAPHER_SEMANTIC: '0',
    CARTOGRAPHER_TURBO: '0',
    TMPDIR_BASE: dir,
    ...overrides,
  };
}

/** The text block of one result, from its header line to the blank line after it. */
function block(stdout, eventId) {
  const start = stdout.indexOf(`] ${eventId}`);
  assert.ok(start >= 0, `no result ${eventId} in:\n${stdout}`);
  const end = stdout.indexOf('\n\n', start);
  return stdout.slice(start, end < 0 ? undefined : end);
}

test('portable text output prints the read for a plan hit and keeps a session hit\'s transcript', () => {
  const dir = makeCorpus();
  try {
    const res = spawnSync('bash', [SEARCH, QUERY, '--limit', '5', '--call-id', 'call-plan-portable'], {
      encoding: 'utf8', env: env(dir, { ROADMAIP_CLI: CLI }),
    });
    assert.equal(res.status, 0, res.stderr);
    const plan = block(res.stdout, 'plan-0123456789ab');
    assert.ok(plan.includes(`  ${EXPECTED_LINE}`), plan);
    assert.ok(!/  (transcript|deeplink): /.test(plan), plan);
    assert.ok(block(res.stdout, 'evt-planneighbour').includes('  transcript: /tmp/neighbour-session.jsonl'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('portable text output finds the roadmaip checkout under the corpus root', () => {
  const dir = makeCorpus();
  try {
    fs.mkdirSync(path.join(dir, 'roadmaip', 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'roadmaip', 'src', 'cli.mjs'), '');
    const res = spawnSync('bash', [SEARCH, QUERY, '--limit', '5', '--call-id', 'call-plan-checkout'], {
      encoding: 'utf8', env: env(dir),
    });
    assert.equal(res.status, 0, res.stderr);
    const plan = block(res.stdout, 'plan-0123456789ab');
    const shownDir = dir.startsWith(`${os.homedir()}/`) ? `~${dir.slice(os.homedir().length)}` : dir;
    assert.ok(plan.includes(`read: node ${shownDir}/roadmaip/src/cli.mjs item widget/status-views --roadmap ${PLAN_FILE}`), plan);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function fakeTurbo(results) {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        contract_version: 1, backend: 'explorer', call_id: body.call_id, semantic_status: 'disabled',
        index_generation: 'fixture', stages_ms: { total: 1 }, results,
      }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

test('Turbo text output prints the read for a plan hit and keeps a session hit\'s transcript', async () => {
  const dir = makeCorpus();
  const turbo = await fakeTurbo([
    { ...planHit(), _sources: 'milestones', _score: 0.02 },
    { event_id: 'evt-turbo-session', timestamp: '2026-12-22T00:00:00Z', project: 'widget', summary: 'session',
      transcript_path: '/tmp/turbo-session.jsonl', _sources: 'milestones', _score: 0.01 },
  ]);
  try {
    const config = path.join(dir, 'turbo-config.json');
    fs.writeFileSync(config, JSON.stringify({ turbo: { enabled: true, auto_start: false, url: turbo.url } }));
    const { stdout } = await runAsync('bash', [SEARCH, QUERY, '--limit', '5', '--call-id', 'call-plan-turbo'], {
      env: env(dir, {
        ROADMAIP_CLI: CLI, CARTOGRAPHER_CONFIG: config, CARTOGRAPHER_TURBO: '1', CARTOGRAPHER_TURBO_URL: turbo.url,
        CARTOGRAPHER_TURBO_STATE_DIR: path.join(dir, 'turbo-state'),
      }),
    });
    // Composition: this must be the Turbo writer's output, or it proves nothing about it.
    assert.match(stdout, /\(turbo: warm Explorer/);
    const plan = block(stdout, 'plan-0123456789ab');
    assert.ok(plan.includes(`  ${EXPECTED_LINE}`), plan);
    assert.ok(!/  (transcript|deeplink): /.test(plan), plan);
    assert.ok(block(stdout, 'evt-turbo-session').includes('  transcript: /tmp/turbo-session.jsonl'));
  } finally {
    turbo.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
