// Recall can leave out one producer's records (CARTOGRAPHER_EXCLUDE_PROVIDERS,
// or recall.exclude_providers in the user config). Like a time window, the
// exclusion has to act before any ladder truncates, or the excluded rows still
// spend the slots the kept rows needed. It must also leave IDF alone, so a kept
// row scores exactly what it scored before.
//
// The fixture makes the Hermes rows outrank everything: 600 of them repeat the
// query term, five Claude rows mention it once. Truncating at 500 first would
// keep no Claude row at all.
process.env.CARTOGRAPHER_SEMANTIC = '0';

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { OFFLINE_INDEX_ENV } from './helpers/offline-index.js';
import {
  excludedProvidersFromEnv, isExcludedProvider, parseExcludedProviders,
} from '../../scripts/provider-exclusion.js';
import { buildIndex } from '../../explorer/server/bm25.js';
import { hybridSearch } from '../../explorer/server/search.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const AWK = path.join(ROOT, 'scripts', 'bm25-search.awk');
const SEARCH = path.join(ROOT, 'scripts', 'cartographer-search.sh');
const runAsync = promisify(execFile);
const IDENTITY_VARS = ['CARTOGRAPHER_SESSION_ID', 'CLAUDE_SESSION_ID', 'CLAUDE_CODE_SESSION_ID',
  'CODEX_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_AGENT', 'CARTOGRAPHER_PROVIDER',
  'CODEX_THREAD_ID', 'CODEX_HOME', 'HERMES_SESSION_ID', 'CARTOGRAPHER_EXCLUDE_PROVIDERS'];
const NOW = Date.now();
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');

function corpus() {
  const events = [];
  for (let i = 0; i < 600; i++) {
    events.push({ event_id: `hermes-molt-${i}`, provider: 'hermes', timestamp: iso(NOW - 3600e3 - i * 1000),
      project: 'p', summary: 'widget widget widget widget widget' });
  }
  for (let i = 0; i < 5; i++) {
    events.push({ event_id: `evt-claude-${i}`, provider: 'claude', timestamp: iso(NOW - 3600e3 - i * 60e3),
      project: 'p', summary: 'widget mentioned here' });
  }
  for (let i = 0; i < 1500; i++) {
    events.push({ event_id: `noise-${i}`, timestamp: iso(NOW - 60 * 86400e3 - i * 1000),
      project: 'p', summary: 'unrelated glacier lantern meadow compass' });
  }
  return events;
}

let dir;
test.before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carto-exclude-'));
  fs.writeFileSync(path.join(dir, 'changelog.jsonl'), corpus().map((e) => JSON.stringify(e)).join('\n') + '\n');
  for (const name of ['session-milestones.jsonl', 'research-log.jsonl', 'tool-use-log.jsonl', 'prompt-history.jsonl']) {
    fs.writeFileSync(path.join(dir, name), '');
  }
});
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('the rule: provider when present, else the event_id prefix', () => {
  const ex = parseExcludedProviders(' Hermes, ,bad name ,codex');
  assert.deepEqual([...ex].sort(), ['codex', 'hermes']);
  assert.equal(isExcludedProvider({ event_id: 'evt-1', provider: 'HERMES' }, ex), true);
  assert.equal(isExcludedProvider({ event_id: 'hermes-molt-1', provider: 'claude' }, ex), false,
    'a stated provider wins over the id');
  assert.equal(isExcludedProvider({ event_id: 'hermes-molt-1' }, ex), true);
  assert.equal(isExcludedProvider({ event_id: 'turn-hermes-abc-3' }, ex), true);
  assert.equal(isExcludedProvider({ event_id: 'hermesy-1' }, ex), false);
  assert.equal(isExcludedProvider({ event_id: 'turn-b7495c05-1' }, ex), false);
  assert.equal(isExcludedProvider({ event_id: 'hermes-1', provider: 'hermes' }, new Set()), false);
});

test('the variable wins over the config, and set-but-empty turns the config off', () => {
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ recall: { exclude_providers: ['hermes'] } }));
  assert.deepEqual([...excludedProvidersFromEnv({ CARTOGRAPHER_CONFIG: config })], ['hermes']);
  assert.deepEqual([...excludedProvidersFromEnv({ CARTOGRAPHER_CONFIG: config, CARTOGRAPHER_EXCLUDE_PROVIDERS: '' })], []);
  assert.deepEqual([...excludedProvidersFromEnv({ CARTOGRAPHER_CONFIG: config, CARTOGRAPHER_EXCLUDE_PROVIDERS: 'codex' })], ['codex']);
  assert.deepEqual([...excludedProvidersFromEnv({ CARTOGRAPHER_CONFIG: path.join(dir, 'missing.json') })], []);
});

function runAwk(exclude) {
  const file = path.join(dir, 'changelog.jsonl');
  const out = execFileSync('awk', ['-f', AWK, '-v', 'query=widget', '-v', 'src=changelog', '-v', 'proj_filter=p',
    '-v', 'max_results=500', '-v', `exclude_providers=${exclude}`, file, file],
  { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } });
  return out.split('\n').filter(Boolean).map((line) => line.split('\t'));
}

test('awk: excluded rows leave before max_results, and kept scores do not move', () => {
  const kept = runAwk('');
  assert.equal(kept.length, 500, 'the fixture must hit max_results');
  assert.equal(kept.filter((r) => r[2].startsWith('evt-claude-')).length, 0,
    'unexcluded, the Hermes rows must crowd out every Claude row, or this test means nothing');

  const excluded = runAwk('hermes');
  assert.deepEqual(excluded.map((r) => r[2]).sort(), [0, 1, 2, 3, 4].map((i) => `evt-claude-${i}`));
  // IDF comes from pass 1, which the exclusion does not touch: the full corpus
  // run scores a Claude row exactly as the excluded run does.
  const full = execFileSync('awk', ['-f', AWK, '-v', 'query=widget', '-v', 'src=changelog', '-v', 'proj_filter=p',
    '-v', 'max_results=5000', path.join(dir, 'changelog.jsonl'), path.join(dir, 'changelog.jsonl')],
  { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } })
    .split('\n').filter(Boolean).map((line) => line.split('\t'));
  for (const row of excluded) {
    const same = full.find((r) => r[2] === row[2]);
    assert.ok(same, row[2]);
    assert.deepEqual(row.slice(3), same.slice(3), `${row[2]} must score identically`);
  }
});

test('API: hybridSearch excludes before the slice, and reads the setting when not given one', async () => {
  const index = buildIndex(corpus());
  const kept = await hybridSearch(index, 'widget', { ranking: { excludeProviders: [] } });
  assert.ok(kept.items.some((e) => e.provider === 'hermes'));
  const excluded = await hybridSearch(index, 'widget', { ranking: { excludeProviders: ['hermes'] } });
  assert.equal(excluded.items.filter((e) => e.provider === 'hermes').length, 0);
  assert.deepEqual(excluded.items.map((e) => e.event_id).sort(), [0, 1, 2, 3, 4].map((i) => `evt-claude-${i}`));

  const saved = process.env.CARTOGRAPHER_EXCLUDE_PROVIDERS;
  process.env.CARTOGRAPHER_EXCLUDE_PROVIDERS = 'hermes';
  try {
    const fromEnv = await hybridSearch(index, 'widget');
    assert.equal(fromEnv.items.filter((e) => e.provider === 'hermes').length, 0);
  } finally {
    if (saved === undefined) delete process.env.CARTOGRAPHER_EXCLUDE_PROVIDERS;
    else process.env.CARTOGRAPHER_EXCLUDE_PROVIDERS = saved;
  }
});

// A stand-in for the embedder and Qdrant: the semantic answer is 4 Hermes
// points ahead of 2 kept ones, one Hermes point identified only by its id.
function fakeServices() {
  const searches = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url.startsWith('/v1/embeddings')) return res.end(JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3] }] }));
      if (req.url.endsWith('/points/search')) {
        searches.push(JSON.parse(body));
        const point = (event_id, provider) => ({ score: 0.9, payload: {
          event_id, provider, timestamp: iso(NOW - 3600e3), project: 'p', summary: `semantic ${event_id}`, salience: 0.5 } });
        return res.end(JSON.stringify({ result: [
          point('turn-hermes-s1-1', 'hermes'), point('hermes-molt-s', 'hermes'), point('turn-hermes-s1-2', 'hermes'),
          point('turn-hermes-s1-3', undefined), point('turn-claude-sem-1', 'claude'), point('turn-codex-sem-2', 'codex'),
        ] }));
      }
      return res.end(JSON.stringify({ result: { status: 'green', points_count: 6 } }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, searches, url: `http://127.0.0.1:${server.address().port}` })));
}

async function cli(extraEnv) {
  const base = { ...process.env };
  for (const key of IDENTITY_VARS) delete base[key];
  const { stdout } = await runAsync('bash', [SEARCH, 'widget', '--limit', '20', '--format', 'jsonl'], {
    maxBuffer: 32 * 1024 * 1024,
    env: {
      ...base, ...OFFLINE_INDEX_ENV,
      CARTOGRAPHER_DEV_DIR: dir,
      CARTOGRAPHER_SERVED_LOG: '/dev/null',
      CARTOGRAPHER_SEARCH_CALL_LOG: '/dev/null',
      CARTOGRAPHER_ACCESS_LEDGER: path.join(dir, 'access-ledger.jsonl'),
      CARTOGRAPHER_TRANSCRIPTS_DIR: path.join(dir, 'none'),
      CARTOGRAPHER_CODEX_TRANSCRIPTS_DIR: path.join(dir, 'none'),
      CARTOGRAPHER_CODEX_ARCHIVED_DIR: path.join(dir, 'none'),
      CARTOGRAPHER_ANTIGRAVITY_TRANSCRIPTS_DIR: path.join(dir, 'none'),
      CARTOGRAPHER_CONFIG: path.join(dir, 'no-config.json'),
      CARTOGRAPHER_TURBO: '0',
      CARTOGRAPHER_SEMANTIC: '0',
      TMPDIR_BASE: dir,
      ...extraEnv,
    },
  });
  return stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((row) => row.event_id);
}

test('CLI: the config setting reaches both legs, and the semantic leg over-fetches', async () => {
  const fake = await fakeServices();
  try {
    const config = path.join(dir, 'exclude-config.json');
    fs.writeFileSync(config, JSON.stringify({ recall: { exclude_providers: ['Hermes'] } }));
    const services = { CARTOGRAPHER_SEMANTIC: '1', CARTOGRAPHER_QDRANT_URL: fake.url,
      CARTOGRAPHER_EMBED_URL: `${fake.url}/v1/embeddings` };

    const kept = await cli(services);
    assert.ok(kept.some((r) => r.event_id.startsWith('hermes-') || r.event_id.startsWith('turn-hermes-')),
      'without the setting Hermes rows lead the answer');
    assert.ok(kept.some((r) => r.event_id.startsWith('turn-')), 'the fake semantic leg must contribute');
    assert.equal(fake.searches.at(-1).limit, 500);
    assert.equal(fake.searches.at(-1).filter?.must_not, undefined);

    const excluded = await cli({ ...services, CARTOGRAPHER_CONFIG: config });
    const ids = excluded.map((r) => r.event_id);
    assert.equal(ids.filter((id) => id.startsWith('hermes-') || id.startsWith('turn-hermes-')).length, 0, ids.join(' '));
    for (const id of ['evt-claude-0', 'turn-claude-sem-1', 'turn-codex-sem-2']) assert.ok(ids.includes(id), id);
    assert.equal(fake.searches.at(-1).limit, 1000, 'the semantic leg asks for twice the depth');
    assert.equal(fake.searches.at(-1).filter?.must_not, undefined, 'no must_not clause reaches Qdrant');

    const overridden = await cli({ ...services, CARTOGRAPHER_CONFIG: config, CARTOGRAPHER_EXCLUDE_PROVIDERS: '' });
    assert.ok(overridden.some((r) => r.event_id.startsWith('hermes-')), 'an empty variable turns the config off');
  } finally {
    fake.server.close();
  }
});
