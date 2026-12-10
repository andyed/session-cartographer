/**
 * tests/unit/recall-precision-denoise.test.js
 *
 * Precision de-noising gate for live `/remember` and MCP `recall`, across both
 * search engines (`explorer/server/search.js` + `bm25.js` and
 * `scripts/cartographer-search.sh` + `bm25-search.awk`).
 *
 * Follows the failure-first fixture contract in docs/TESTING.md: each test
 * first proves the synthetic corpus reproduces the pollution when de-noising is
 * disabled (`CARTOGRAPHER_DENOISE=0` / `ranking: { denoise: false }`) in BOTH
 * engines, and only then asserts that the shipped ranking eliminates the
 * pollution while preserving intentional lookups and project-scoped recalls.
 *
 * Three live ranking polluters are gated:
 *   1. Self-referential Cartographer invocations (`tool_bash` commands running
 *      `cartographer-search.sh`, `session-digest.js`, `hit-rate-report.js`,
 *      etc.) and echoed recall stdout / MCP envelopes — including the second-
 *      order defect where ≥ 10 prior self-search rows inflate `full` past
 *      `CARTOGRAPHER_DECAY_LOOKUP_MAX` and disable archival lookup exemption.
 *   2. Unattended Hermes daily digests (`milestone_hermes_molt`,
 *      `milestone_hermes_ledger`, `hermes_artifact`) carrying 0.7–0.8 salience,
 *      long multi-topic descriptions, and daily timestamps in the small
 *      milestones ladder, outranking project work on unscoped partial matches.
 *   3. Routine `Plan updated: step N of M` / `Plan shown (N steps)` progress
 *      turns arriving at the 0.5 default salience (empty ticks dropped;
 *      content-bearing progress rows capped at 0.10 salience).
 *
 * Run with: node --test tests/unit/recall-precision-denoise.test.js
 */
process.env.CARTOGRAPHER_SEMANTIC = '0';
// The in-process engine reads the user's config for recall.exclude_providers
// (scripts/provider-exclusion.js). A live config that excludes Hermes would
// remove the very rows this file measures, so point it at a missing file and
// clear the variable.
process.env.CARTOGRAPHER_CONFIG = '/nonexistent/session-cartographer-test/config.json';
delete process.env.CARTOGRAPHER_EXCLUDE_PROVIDERS;

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OFFLINE_INDEX_ENV } from './helpers/offline-index.js';
import { measurementEnv } from '../../scripts/age-curve.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'scripts', 'cartographer-search.sh');
const AWK = path.join(ROOT, 'scripts', 'bm25-search.awk');
const DAY_MS = 86400e3;

const LOG_FILES = {
  changelog: 'changelog.jsonl',
  research: 'research-log.jsonl',
  milestones: 'session-milestones.jsonl',
  'tool-use': 'tool-use-log.jsonl',
  prompts: 'prompt-history.jsonl',
};

const iso = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');

let dir;
let index;
let hybridSearch;
let scoreBM25;

function writePrecisionFixture(targetDir, nowMs = Date.now()) {
  const rows = Object.fromEntries(Object.keys(LOG_FILES).map((k) => [k, []]));
  const push = (log, row) => rows[log].push(row);

  // ─── Scenario 1: Self-referential recall noise + lookup-exemption poisoning ───
  // An 85-day-old research record uniquely holds all three tokens:
  // "quasarmesh", "latticedrift", "handshakegate".
  push('research', {
    event_id: 'evt-archival-quasar-target',
    timestamp: iso(nowMs - 85 * DAY_MS),
    type: 'fetch',
    provider: 'claude',
    project: 'quasar-core',
    salience: 0.5,
    summary: 'Fetched: https://quasar.example/spec — quasarmesh latticedrift handshakegate protocol notes',
  });

  // Recent partial matches (1 token each) that outrank an 85-day decayed target
  // whenever lookup exemption is poisoned.
  const quasarTerms = ['quasarmesh', 'latticedrift', 'handshakegate'];
  quasarTerms.forEach((term, tIdx) => {
    for (let i = 0; i < 4; i++) {
      const eid = `evt-quasar-partial-${tIdx}-${i}`;
      const row = {
        event_id: eid,
        timestamp: iso(nowMs - (0.3 + i * 0.4) * DAY_MS),
        type: 'git_commit',
        provider: 'claude',
        project: 'quasar-core',
        salience: 0.7,
        summary: `[feature] Commit a00${tIdx}${i}: touch ${term} module wiring`,
      };
      push('changelog', row);
      push('tool-use', row);
    }
  });

  // 11 recent self-referential tool_bash commands executing Cartographer's own
  // retrieval/reporting scripts with all three query words. Without hygiene,
  // they inflate `full` from 1 to 12 (> lookupMax=10), disabling lookup
  // exemption on the 85-day target while vaulting themselves into the top 10.
  const selfCommands = [
    'Ran: CARTOGRAPHER_PURPOSE=remember bash ~/Documents/dev/session-cartographer/scripts/cartographer-search.sh "quasarmesh latticedrift handshakegate" --limit 10',
    'Ran: bash /Users/andyed/Documents/dev/session-cartographer/scripts/cartographer-search.sh "quasarmesh latticedrift handshakegate" --no-turbo',
    'Ran: ROOT=$HOME/Documents/dev/session-cartographer; [ -f "$ROOT/scripts/session-digest.js" ] && node "$ROOT/scripts/session-digest.js" # quasarmesh latticedrift handshakegate',
    'Ran: node scripts/hit-rate-report.js --purpose remember # quasarmesh latticedrift handshakegate',
    'Ran: node scripts/abandonment-report.js --days 30 # quasarmesh latticedrift handshakegate',
    'Ran: node scripts/cartographer-facts.js --verb census # quasarmesh latticedrift handshakegate',
    'Ran: bash scripts/cartographer-pulse.sh --projects quasar-core # quasarmesh latticedrift handshakegate',
    'Ran: node scripts/age-curve.js --engines api # quasarmesh latticedrift handshakegate',
    'Ran: node scripts/eval-search.js --arms bm25 # quasarmesh latticedrift handshakegate',
    'Ran: node "$ROOT/scripts/cartographer-standup.js" # quasarmesh latticedrift handshakegate',
    'Ran: ./scripts/cartographer-feed.sh quasar # quasarmesh latticedrift handshakegate',
  ];
  selfCommands.forEach((summary, i) => {
    const row = {
      event_id: `evt-self-bash-${String(i + 1).padStart(2, '0')}`,
      timestamp: iso(nowMs - (0.1 + i * 0.1) * DAY_MS),
      type: 'tool_bash',
      tool: 'Bash',
      provider: 'claude',
      project: 'session-cartographer',
      salience: 0.2,
      summary,
    };
    push('changelog', row);
    push('tool-use', row);
  });

  // Also plant a 2-hit self-search case ("nebulaforge vaultsync") where
  // full = 2 (<= lookupMax=10), proving the first-order defect: without
  // hygiene, a self-search tool_bash row earns lookup lift x3 and vaults into
  // the top 2 ahead of real partial matches!
  push('research', {
    event_id: 'evt-nebula-real-partial-1',
    timestamp: iso(nowMs - 2 * DAY_MS),
    type: 'search',
    provider: 'claude',
    project: 'quasar-core',
    salience: 0.5,
    summary: 'Search: nebulaforge architecture overview',
  });
  push('changelog', {
    event_id: 'evt-nebula-real-partial-2',
    timestamp: iso(nowMs - 3 * DAY_MS),
    type: 'git_commit',
    provider: 'claude',
    project: 'quasar-core',
    salience: 0.7,
    summary: '[feature] Commit 77bb11: add vaultsync retry backoff',
  });
  for (let i = 0; i < 2; i++) {
    const row = {
      event_id: `evt-nebula-self-bash-${i + 1}`,
      timestamp: iso(nowMs - (0.2 + i * 0.2) * DAY_MS),
      type: 'tool_bash',
      tool: 'Bash',
      provider: 'claude',
      project: 'session-cartographer',
      salience: 0.2,
      summary: `Ran: CARTOGRAPHER_PURPOSE=remember bash scripts/cartographer-search.sh "nebulaforge vaultsync" --limit ${10 + i}`,
    };
    push('changelog', row);
    push('tool-use', row);
  }

  // Legitimate developer code-inspection bash command naming cartographer-search.sh
  // as an argument to grep (NOT executing it). Must remain searchable!
  const inspectRow = {
    event_id: 'evt-legit-grep-inspect',
    timestamp: iso(nowMs - 1.2 * DAY_MS),
    type: 'tool_bash',
    tool: 'Bash',
    provider: 'claude',
    project: 'session-cartographer',
    salience: 0.2,
    summary: 'Ran: grep -n "inspectorbeacon" scripts/cartographer-search.sh explorer/server/search.js',
  };
  push('changelog', inspectRow);
  push('tool-use', inspectRow);

  // Echoed recall stdout / MCP recall envelope / skill-launch turns.
  const echoSummaries = [
    '=== Searching for: "quasarmesh latticedrift" === (hybrid: keyword + semantic) --- Facets (24 results) --- projects: quasar-core(24)',
    'recall "quasarmesh latticedrift" — 10 results · call_id call-20261209T120000-mcp1-1 · turbo 180 ms · semantic available',
    '=== evt-archival-quasar-target === {"event_id":"evt-archival-quasar-target","summary":"quasarmesh latticedrift"}',
    'Launching skill: session-cartographer:remember quasarmesh latticedrift',
  ];
  echoSummaries.forEach((summary, i) => {
    push('prompts', {
      event_id: `turn-echo-noise-${i + 1}`,
      timestamp: iso(nowMs - 0.05 * DAY_MS),
      type: 'transcript',
      provider: 'claude',
      project: 'quasar-core',
      salience: 0.5,
      summary,
    });
  });

  // ─── Scenario 2: Hermes ambient molt/ledger spam vs real project work ───
  // Query: "velvetharpoon recruiter panel marceline" (4 tokens, partial browse:
  // no record contains all 4 tokens).
  push('research', {
    event_id: 'evt-real-harpoon-search',
    timestamp: iso(nowMs - 14 * DAY_MS),
    type: 'search',
    provider: 'antigravity',
    project: 'career-notes',
    salience: 0.5,
    summary: 'Search: "Marceline" velvetharpoon engineering panel notes',
  });
  push('milestones', {
    event_id: 'evt-real-harpoon-wrapup',
    timestamp: iso(nowMs - 28 * DAY_MS),
    milestone: 'session_wrapup',
    provider: 'claude',
    project: 'career-notes',
    salience: 0.5,
    summary: 'Prepared velvetharpoon recruiter prep packet and architecture talking points.',
  });
  push('changelog', {
    event_id: 'evt-real-harpoon-edit',
    timestamp: iso(nowMs - 9 * DAY_MS),
    type: 'tool_file_edit',
    provider: 'claude',
    project: 'career-notes',
    salience: 0.4,
    summary: 'Modified: notes/velvetharpoon-marceline.md',
  });
  // An authored interactive session_wrapup where provider happens to be "hermes"
  // on a real project (NOT an unattended molt/ledger) — must NOT be demoted!
  push('milestones', {
    event_id: 'evt-hermes-authored-wrapup',
    timestamp: iso(nowMs - 10 * DAY_MS),
    milestone: 'session_wrapup',
    provider: 'hermes',
    project: 'career-notes',
    salience: 0.8,
    summary: 'Interactive session wrapup on velvetharpoon panel prep.',
  });

  // Seven recent unattended Hermes molts & ledgers in session-milestones.jsonl
  // at salience 0.8 / 0.7 sharing ONLY the single word "recruiter" inside a
  // long multi-paragraph digest description.
  for (let i = 0; i < 5; i++) {
    push('milestones', {
      event_id: `hermes-molt-2026-12-0${i + 3}-aa00bb0${i}`,
      timestamp: iso(nowMs - (0.4 + i * 0.8) * DAY_MS),
      milestone: 'hermes_molt',
      provider: 'hermes',
      project: 'frakbot',
      salience: 0.8,
      summary: `Molt — 2026-12-0${i + 3} · Cloud capex and bond yields shift enterprise hiring`,
      description: `Daily consolidation ${i}: macro cloud debt analysis, silicon supply, and a tangential recruiter quote in paragraph nine. `
        + (i === 0 ? 'Also evaluates shellbenchprism agentreliabilitysuite benchmarks in detail.' : 'Routine market commentary.'),
    });
  }
  for (let i = 0; i < 2; i++) {
    push('milestones', {
      event_id: `hermes-ledger-events-2026-12-0${i + 5}-macro-0${i}`,
      timestamp: iso(nowMs - (0.5 + i * 0.9) * DAY_MS),
      milestone: 'hermes_ledger',
      provider: 'hermes',
      project: 'frakbot',
      salience: 0.7,
      summary: `Event: Enterprise forecast revision ${i + 1}`,
      description: `Ledger record ${i}: bond issuance commentary mentioning one recruiter survey.`,
    });
  }
  // Pad project=frakbot in milestones with non-matching lifecycle rows so
  // per-project BM25 IDF stays positive under `--project frakbot` (docs/TESTING.md: df < N/2).
  for (let i = 0; i < 16; i++) {
    push('milestones', {
      event_id: `hermes-cron-filler-${String(i).padStart(2, '0')}`,
      timestamp: iso(nowMs - (5 + i) * DAY_MS),
      milestone: 'hermes_cron_run',
      provider: 'hermes',
      project: 'frakbot',
      salience: 0.25,
      summary: `Hermes cron routine health check ${i}: steady telemetry snapshot`,
    });
  }

  // ─── Scenario 3: Plan updated: step N of M / Plan shown progress spam ───
  // Query: "cobaltshader pipeline stages" (partial browse).
  push('changelog', {
    event_id: 'evt-real-cobalt-commit',
    timestamp: iso(nowMs - 12 * DAY_MS),
    type: 'git_commit',
    provider: 'codex',
    project: 'cobalt-renderer',
    salience: 0.7,
    summary: '[feature] Commit 9911aa2: feat(shader): add cobaltshader multi-pass pipeline',
  });
  push('prompts', {
    event_id: 'turn-real-cobalt-discussion',
    timestamp: iso(nowMs - 11 * DAY_MS),
    type: 'transcript',
    provider: 'claude',
    project: 'cobalt-renderer',
    salience: 0.5,
    summary: 'User asked to split cobaltshader stages into prepass and composite.',
  });
  push('tool-use', {
    event_id: 'evt-real-cobalt-edit',
    timestamp: iso(nowMs - 10 * DAY_MS),
    type: 'tool_file_edit',
    provider: 'claude',
    project: 'cobalt-renderer',
    salience: 0.4,
    summary: 'Modified: src/cobaltshader/stages.ts',
  });

  // Purely empty plan-progress ticks (only the repeated banner + project tag;
  // query token rides in `cwd` / `project` metadata as in Qdrant payloads).
  for (let i = 0; i < 3; i++) {
    push('prompts', {
      event_id: `turn-plan-empty-${i + 1}`,
      timestamp: iso(nowMs - (0.1 + i * 0.1) * DAY_MS),
      type: 'transcript',
      provider: 'claude',
      project: 'cobalt-renderer',
      salience: 0.5,
      summary: `Plan updated: step ${i + 1} of 3 is in progress. Plan updated: step ${i + 1} of 3 is in progress. | project: cobaltshader-stages`,
    });
  }
  // Non-empty routine plan-progress rows (banner + routine shell/edit snippet at salience 0.5).
  for (let i = 0; i < 4; i++) {
    push('prompts', {
      event_id: `turn-plan-step-${i + 1}`,
      timestamp: iso(nowMs - (0.15 + i * 0.1) * DAY_MS),
      type: 'transcript',
      provider: 'claude',
      project: 'cobalt-renderer',
      salience: 0.5,
      summary: i < 3
        ? `Plan updated: step ${i + 1} of 4 is in progress. Plan updated: step ${i + 1} of 4 is in progress. ls src/cobaltshader/ pipeline stages check ${i}`
        : 'Plan shown (4 steps). Plan shown (4 steps). ls src/cobaltshader/ pipeline stages overview',
    });
  }

  // Pad every log with 80 unrelated filler rows so BM25 IDF stays positive for
  // every fixture token (docs/TESTING.md: df < N/2 in every log).
  const fillerWords = [' orchard ', ' lantern ', ' glacier ', ' foundry ', ' harbor ', ' compass ', ' meadow ', ' anvil '];
  for (const log of Object.keys(LOG_FILES)) {
    for (let i = 0; i < 80; i++) {
      const w1 = fillerWords[i % fillerWords.length];
      const w2 = fillerWords[(i + 3) % fillerWords.length];
      push(log, {
        event_id: `evt-filler-${log}-${String(i).padStart(3, '0')}`,
        timestamp: iso(nowMs - (2 + (i % 60)) * DAY_MS),
        type: log === 'tool-use' ? 'tool_bash' : 'note',
        provider: 'claude',
        project: 'filler-proj',
        salience: 0.4,
        summary: `Routine filler entry ${i}${w1}${w2}baseline check`,
      });
    }
  }

  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(path.join(targetDir, 'project-registry.json'), JSON.stringify({ aliases: {} }));
  for (const [key, filename] of Object.entries(LOG_FILES)) {
    fs.writeFileSync(
      path.join(targetDir, filename),
      `${rows[key].map((r) => JSON.stringify(r)).join('\n')}\n`,
    );
  }
}

function logPaths(targetDir) {
  return Object.fromEntries(
    Object.entries(LOG_FILES).map(([k, name]) => [k, path.join(targetDir, name)]),
  );
}

function cliEnv(overrides = {}) {
  return measurementEnv(dir, {
    ...OFFLINE_INDEX_ENV,
    CARTOGRAPHER_PROJECT_REGISTRY: path.join(dir, 'project-registry.json'),
    ...overrides,
  });
}

function runCliJsonl(query, extraArgs = [], envOverrides = {}) {
  let stdout = '';
  try {
    stdout = execFileSync(
      'bash',
      [CLI, query, '--limit', '20', '--format', 'jsonl', '--all', '--no-turbo', ...extraArgs],
      { encoding: 'utf8', env: cliEnv(envOverrides) },
    );
  } catch (err) {
    if (err.status !== 1) throw err;
    stdout = String(err.stdout || '');
  }
  return stdout
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line));
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-precision-denoise-'));
  writePrecisionFixture(dir);
  process.env.CARTOGRAPHER_ACCESS_LEDGER = path.join(dir, 'empty-ledger.jsonl');
  for (const key of [
    'CARTOGRAPHER_DECAY_LAMBDA',
    'CARTOGRAPHER_DECAY_LOOKUP_MAX',
    'CARTOGRAPHER_DECAY_LOOKUP_LIFT',
    'CARTOGRAPHER_DENOISE',
  ]) {
    delete process.env[key];
  }
  const { readAllEvents } = await import('../../explorer/server/jsonl.js');
  const bm25 = await import('../../explorer/server/bm25.js');
  ({ hybridSearch } = await import('../../explorer/server/search.js'));
  scoreBM25 = bm25.scoreBM25;
  index = bm25.buildIndex(readAllEvents(logPaths(dir)));
});

after(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

test('self-recall pollution: fixture reproduces self-hits and lookup poisoning when denoise is off, and restores archival rank 1 when on, in both engines', async () => {
  // Part A: 2 prior self-search rows ("nebulaforge vaultsync") get lookupLift x3
  // and vault to rank 1-2 when denoise is off; both disappear when denoise is on.
  const directQuery = 'nebulaforge vaultsync';
  const apiDirectOff = await hybridSearch(index, directQuery, { ranking: { denoise: false } });
  const cliDirectOff = runCliJsonl(directQuery, [], { CARTOGRAPHER_DENOISE: '0' });
  for (const [engine, top3] of [
    ['api', apiDirectOff.items.slice(0, 3).map((it) => it.event_id)],
    ['cli', cliDirectOff.slice(0, 3).map((r) => r.event_id)],
  ]) {
    assert.ok(
      top3.some((id) => id.startsWith('evt-nebula-self-bash-')),
      `${engine}: with denoise off, self-search tool_bash rows vault into top 3 via lookup lift (got ${top3.join(', ')})`,
    );
  }
  const apiDirectOn = await hybridSearch(index, directQuery);
  const cliDirectOn = runCliJsonl(directQuery);
  for (const [engine, ids] of [
    ['api', apiDirectOn.items.map((it) => it.event_id)],
    ['cli', cliDirectOn.map((r) => r.event_id)],
  ]) {
    assert.deepEqual(
      ids.filter((id) => id.startsWith('evt-nebula-self-bash-')),
      [],
      `${engine}: self-search tool_bash rows are excluded`,
    );
    assert.ok(ids.includes('evt-nebula-real-partial-1') && ids.includes('evt-nebula-real-partial-2'));
  }

  // Part B: 11 prior self-search rows ("quasarmesh latticedrift handshakegate")
  // inflate `full` from 1 to 12 (> lookupMax=10), poisoning lookupExemption and
  // burying the 85-day archival target past rank 10 when denoise is off.
  const query = 'quasarmesh latticedrift handshakegate';
  const bmOff = scoreBM25(index, query, { denoise: false });
  assert.equal(
    bmOff.items.filter((it) => it.full).length,
    12,
    'without hygiene, 11 self-search bash rows + 1 real target = 12 full matches (> lookupMax=10)',
  );

  const apiOff = await hybridSearch(index, query, { ranking: { denoise: false } });
  const cliOff = runCliJsonl(query, [], { CARTOGRAPHER_DENOISE: '0' });

  for (const [engine, top10] of [
    ['api', apiOff.items.slice(0, 10).map((it) => it.event_id)],
    ['cli', cliOff.slice(0, 10).map((r) => r.event_id)],
  ]) {
    assert.ok(
      !top10.includes('evt-archival-quasar-target'),
      `${engine}: with denoise off, poisoned lookup exemption must bury the 85d target past top 10 (got ${top10.join(', ')})`,
    );
  }

  // 2. Gate the shipped ranking (denoise ON) in both engines.
  const bmOn = scoreBM25(index, query);
  assert.deepEqual(
    bmOn.items.filter((it) => it.full).map((it) => it.id),
    ['evt-archival-quasar-target'],
    'with hygiene on, only the real archival target counts as a full match',
  );

  // Verify JS scoreBM25 and bm25-search.awk agree on surviving full-coverage records.
  const awkFull = new Set();
  for (const [src, file] of Object.entries(logPaths(dir))) {
    const out = execFileSync(
      'awk',
      ['-f', AWK, '-v', `query=${query}`, '-v', `src=${src}`, '-v', 'max_results=500', file, file],
      { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } },
    );
    for (const line of out.split('\n').filter(Boolean)) {
      const cols = line.split('\t');
      if (cols[9] === '1') awkFull.add(cols[2]);
    }
  }
  assert.deepEqual([...awkFull], ['evt-archival-quasar-target'], 'awk and JS agree on surviving full matches');

  const apiOn = await hybridSearch(index, query);
  const cliOn = runCliJsonl(query);

  for (const [engine, ids] of [
    ['api', apiOn.items.map((it) => it.event_id)],
    ['cli', cliOn.map((r) => r.event_id)],
  ]) {
    assert.equal(ids[0], 'evt-archival-quasar-target', `${engine}: archival target is restored to rank 1`);
    assert.deepEqual(
      ids.filter((id) => id.startsWith('evt-self-bash-') || id.startsWith('turn-echo-noise-')),
      [],
      `${engine}: zero self-recall bash rows or echoed recall stdout rows survive`,
    );
  }
});

test('self-recall hygiene preserves code-inspection commands and explicit script-name queries, in both engines', async () => {
  // 1. `grep -n "inspectorbeacon" scripts/cartographer-search.sh` is inspecting source, not running recall.
  const apiInspect = await hybridSearch(index, 'inspectorbeacon');
  const cliInspect = runCliJsonl('inspectorbeacon');
  assert.equal(apiInspect.items[0]?.event_id, 'evt-legit-grep-inspect');
  assert.equal(cliInspect[0]?.event_id, 'evt-legit-grep-inspect');

  // 2. Explicitly querying for a Cartographer script name (`hit-rate-report.js`) returns its invocations.
  const apiExplicit = await hybridSearch(index, 'hit-rate-report.js quasarmesh');
  const cliExplicit = runCliJsonl('hit-rate-report.js quasarmesh');
  assert.ok(
    apiExplicit.items.some((it) => it.event_id === 'evt-self-bash-04'),
    'api: explicit script-name query keeps matching tool_bash invocation',
  );
  assert.ok(
    cliExplicit.some((r) => r.event_id === 'evt-self-bash-04'),
    'cli: explicit script-name query keeps matching tool_bash invocation',
  );
});

test('echoed recall stdout turns are filtered in both engines, including Qdrant semantic payloads', async () => {
  const query = 'quasarmesh latticedrift';
  const apiOff = await hybridSearch(index, query, { ranking: { denoise: false } });
  const cliOff = runCliJsonl(query, [], { CARTOGRAPHER_DENOISE: '0' });
  assert.ok(
    apiOff.items.some((it) => it.event_id.startsWith('turn-echo-noise-')),
    'api fixture must surface echoed recall turns when denoise is off',
  );
  assert.ok(
    cliOff.some((r) => r.event_id.startsWith('turn-echo-noise-')),
    'cli fixture must surface echoed recall turns when denoise is off',
  );

  const apiOn = await hybridSearch(index, query);
  const cliOn = runCliJsonl(query);
  assert.deepEqual(apiOn.items.filter((it) => it.event_id.startsWith('turn-echo-noise-')), []);
  assert.deepEqual(cliOn.filter((r) => r.event_id.startsWith('turn-echo-noise-')), []);

  // Also verify semantic-leg hygiene when Qdrant returns echoed MCP recall / self-bash payloads
  // (where Qdrant payloads carry `source`, not `type`).
  const mockServer = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/health' || req.url.startsWith('/collections/session-cartographer')) {
        if (req.method === 'GET') {
          res.end(JSON.stringify({ status: 'ok', result: { status: 'green', payload_schema: {} } }));
          return;
        }
        res.end(JSON.stringify({
          result: [
            {
              id: 101,
              score: 0.94,
              payload: {
                event_id: 'turn-qdrant-mcp-echo',
                source: 'transcript',
                timestamp: iso(Date.now() - 60_000),
                project: 'quasar-core',
                salience: 0.5,
                summary: 'recall "quasarmesh latticedrift" — 10 results · call_id call-123 · turbo 110 ms',
              },
            },
            {
              id: 102,
              score: 0.93,
              payload: {
                event_id: 'evt-qdrant-self-bash',
                source: 'tool_bash',
                timestamp: iso(Date.now() - 60_000),
                project: 'quasar-core',
                salience: 0.2,
                summary: 'Ran: bash scripts/cartographer-search.sh "quasarmesh latticedrift"',
              },
            },
            {
              id: 103,
              score: 0.88,
              payload: {
                event_id: 'turn-qdrant-real-turn',
                source: 'transcript',
                timestamp: iso(Date.now() - 120_000),
                project: 'quasar-core',
                salience: 0.5,
                summary: 'Real conversation turn discussing quasarmesh handshake framing.',
              },
            },
          ],
        }));
        return;
      }
      if (req.url === '/v1/embeddings') {
        res.end(JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3, 0.4] }] }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });

  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const { port } = mockServer.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const semEnv = cliEnv({
      CARTOGRAPHER_SEMANTIC: '1',
      CARTOGRAPHER_QDRANT_URL: baseUrl,
      CARTOGRAPHER_EMBED_URL: `${baseUrl}/v1/embeddings`,
    });
    const out = await new Promise((resolve, reject) => {
      execFile(
        'bash',
        [CLI, query, '--limit', '20', '--format', 'jsonl', '--all', '--no-turbo'],
        { encoding: 'utf8', env: semEnv },
        (err, stdout) => (err && err.code !== 1 ? reject(err) : resolve(String(stdout || ''))),
      );
    });
    const cliRows = out.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
    const cliIds = cliRows.map((r) => r.event_id);
    assert.ok(cliIds.includes('turn-qdrant-real-turn'), 'cli semantic leg keeps genuine conversation turn');
    assert.ok(!cliIds.includes('turn-qdrant-mcp-echo'), 'cli semantic leg drops MCP recall echo turn');
    assert.ok(!cliIds.includes('evt-qdrant-self-bash'), 'cli semantic leg drops Qdrant self-bash row');
  } finally {
    await new Promise((resolve) => mockServer.close(resolve));
  }
});

test('Hermes ambient digests: fixture reproduces unscoped top-10 takeover when denoise is off, demotes partial-match spam when on, and preserves scoped or named queries, in both engines', async () => {
  const query = 'velvetharpoon recruiter panel marceline';

  // 1. Without hygiene, the 7 recent 0.7-0.8 Hermes molt/ledger rows sharing only
  // "recruiter" dominate the top 10 in both engines.
  const apiOff = await hybridSearch(index, query, { ranking: { denoise: false } });
  const cliOff = runCliJsonl(query, [], { CARTOGRAPHER_DENOISE: '0' });

  for (const [engine, top10] of [
    ['api', apiOff.items.slice(0, 10).map((it) => it.event_id)],
    ['cli', cliOff.slice(0, 10).map((r) => r.event_id)],
  ]) {
    const ambientCount = top10.filter((id) => id.startsWith('hermes-molt-') || id.startsWith('hermes-ledger-')).length;
    assert.ok(
      ambientCount >= 6,
      `${engine}: fixture must reproduce Hermes ambient takeover with denoise off (got ${ambientCount}/10: ${top10.join(', ')})`,
    );
  }

  // 2. With hygiene ON, unscoped partial-match Hermes molts/ledgers disappear
  // below real project work, while the authored session_wrapup (`provider: "hermes"`) stays!
  const apiOn = await hybridSearch(index, query);
  const cliOn = runCliJsonl(query);

  for (const [engine, top10] of [
    ['api', apiOn.items.slice(0, 10).map((it) => it.event_id)],
    ['cli', cliOn.slice(0, 10).map((r) => r.event_id)],
  ]) {
    const ambient = top10.filter((id) => id.startsWith('hermes-molt-') || id.startsWith('hermes-ledger-'));
    assert.deepEqual(ambient, [], `${engine}: zero unrequested partial-match Hermes digests in top 10`);
    for (const wanted of [
      'evt-hermes-authored-wrapup',
      'evt-real-harpoon-search',
      'evt-real-harpoon-wrapup',
      'evt-real-harpoon-edit',
    ]) {
      assert.ok(top10.includes(wanted), `${engine}: real project record ${wanted} surfaces in top 10`);
    }
  }

  // 3. Intentional project scope (`--project frakbot`) preserves Hermes molts & ledgers at full rank.
  const apiScoped = await hybridSearch(index, 'recruiter', { project: 'frakbot' });
  const cliScoped = runCliJsonl('recruiter', ['--project', 'frakbot']);
  assert.ok(apiScoped.items[0]?.event_id.startsWith('hermes-molt-'), 'api: --project frakbot ranks Hermes molt #1');
  assert.ok(cliScoped[0]?.event_id.startsWith('hermes-molt-'), 'cli: --project frakbot ranks Hermes molt #1');

  // 4. Intentional query naming `frakbot` or `molt` preserves Hermes molts unscoped.
  const apiNamedFeed = await hybridSearch(index, 'frakbot molt recruiter');
  const cliNamedFeed = runCliJsonl('frakbot molt recruiter');
  assert.ok(apiNamedFeed.items[0]?.event_id.startsWith('hermes-molt-'), 'api: query naming molt keeps Hermes molt #1');
  assert.ok(cliNamedFeed[0]?.event_id.startsWith('hermes-molt-'), 'cli: query naming molt keeps Hermes molt #1');

  // 5. Unscoped multi-token lookup where a Hermes molt holds ALL query tokens (`full = true`)
  // keeps its full salience and lookup lift to Rank #1.
  const apiFullMatch = await hybridSearch(index, 'shellbenchprism agentreliabilitysuite');
  const cliFullMatch = runCliJsonl('shellbenchprism agentreliabilitysuite');
  assert.equal(apiFullMatch.items[0]?.event_id, 'hermes-molt-2026-12-03-aa00bb00');
  assert.equal(cliFullMatch[0]?.event_id, 'hermes-molt-2026-12-03-aa00bb00');
});

test('routine Plan updated / Plan shown progress spam: empty ticks drop and non-empty progress rows demote behind project work, in both engines', async () => {
  const query = 'cobaltshader pipeline stages';

  // 1. Prove pollution with denoise OFF in both engines.
  const apiOff = await hybridSearch(index, query, { ranking: { denoise: false } });
  const cliOff = runCliJsonl(query, [], { CARTOGRAPHER_DENOISE: '0' });

  for (const [engine, top5] of [
    ['api', apiOff.items.slice(0, 5).map((it) => it.event_id)],
    ['cli', cliOff.slice(0, 5).map((r) => r.event_id)],
  ]) {
    assert.ok(
      top5.some((id) => id.startsWith('turn-plan-')),
      `${engine}: fixture must put Plan updated/shown rows in top 5 when denoise is off (got ${top5.join(', ')})`,
    );
  }

  // 2. With denoise ON: empty plan ticks are completely absent, and all three
  // real project records (commit, discussion turn, file edit) outrank any
  // surviving non-empty plan-step progress rows.
  const apiOn = await hybridSearch(index, query);
  const cliOn = runCliJsonl(query);

  for (const [engine, allIds] of [
    ['api', apiOn.items.map((it) => it.event_id)],
    ['cli', cliOn.map((r) => r.event_id)],
  ]) {
    assert.deepEqual(
      allIds.filter((id) => id.startsWith('turn-plan-empty-')),
      [],
      `${engine}: empty Plan updated ticks must be excluded completely`,
    );
    const realTop3 = allIds.slice(0, 3);
    for (const wanted of ['evt-real-cobalt-commit', 'turn-real-cobalt-discussion', 'evt-real-cobalt-edit']) {
      assert.ok(
        realTop3.includes(wanted),
        `${engine}: real project record ${wanted} must rank in top 3 ahead of any plan-step progress tick (got ${realTop3.join(', ')})`,
      );
    }
  }
});

test('--transcript skips the caller active session transcript during normal session recall unless --all or CARTOGRAPHER_DENOISE=0', () => {
  const tDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-active-tx-'));
  try {
    const claudeProj = path.join(tDir, 'claude-projects', 'demo-proj');
    fs.mkdirSync(claudeProj, { recursive: true });
    const activeSid = '11111111-2222-3333-4444-555555555555';
    const priorSid = '99999999-8888-7777-6666-555555555555';

    fs.writeFileSync(
      path.join(claudeProj, `${activeSid}.jsonl`),
      `${JSON.stringify({ type: 'user', timestamp: '2026-12-10T01:00:00Z', content: 'find activeechotoken in history' })}\n`,
    );
    fs.writeFileSync(
      path.join(claudeProj, `${priorSid}.jsonl`),
      `${JSON.stringify({ type: 'assistant', timestamp: '2026-12-01T01:00:00Z', content: 'archived activeechotoken decision' })}\n`,
    );

    const baseEnv = cliEnv({
      CARTOGRAPHER_CLAUDE_TRANSCRIPTS_DIR: path.join(tDir, 'claude-projects'),
      CARTOGRAPHER_TRANSCRIPTS_DIR: path.join(tDir, 'claude-projects'),
      CLAUDE_CODE_SESSION_ID: activeSid,
    });

    // Normal session recall (no --all, denoise=1): skips activeSid, returns priorSid.
    const normalOut = execFileSync(
      'bash',
      [CLI, 'activeechotoken', '--transcript', '--format', 'jsonl', '--no-turbo'],
      { encoding: 'utf8', env: baseEnv },
    );
    const normalRows = normalOut.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
    assert.ok(normalRows.some((r) => r.extras.includes(`session:${priorSid}`)), 'prior session transcript is returned');
    assert.ok(!normalRows.some((r) => r.extras.includes(`session:${activeSid}`)), 'active session transcript is skipped');

    // With --all: both sessions are searchable.
    const allOut = execFileSync(
      'bash',
      [CLI, 'activeechotoken', '--transcript', '--all', '--format', 'jsonl', '--no-turbo'],
      { encoding: 'utf8', env: baseEnv },
    );
    const allRows = allOut.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
    assert.ok(allRows.some((r) => r.extras.includes(`session:${activeSid}`)), '--all includes active session transcript');
  } finally {
    fs.rmSync(tDir, { recursive: true, force: true });
  }
});
