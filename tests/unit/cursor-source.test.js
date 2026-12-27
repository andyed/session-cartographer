process.env.CARTOGRAPHER_SEMANTIC = '0';

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OFFLINE_INDEX_ENV } from './helpers/offline-index.js';

for (const name of ['CARTOGRAPHER_SESSION_ID', 'CLAUDE_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CODEX_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_AGENT']) {
  delete process.env[name];
}
// Keep JSONL fixtures off the live Cursor store. SQLite cases override this.
process.env.CARTOGRAPHER_CURSOR_STATE_DB = join(tmpdir(), 'carto-cursor-missing-state.vscdb');

const { turnsFromTranscript, turnsFromSqlite, stripCursorUserEnvelope, sqliteLocator, cursorTranscriptRoots, findCursorTranscript } = await import('../../scripts/cursor-source.js');
const { cursorSessionIndex, isAllowedTranscriptPath, normalizeTranscriptEntries, resolveTranscriptPath, transcriptRoots } = await import('../../explorer/server/transcripts.js');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SOURCE = join(ROOT, 'scripts', 'cursor-source.js');
const RESOLVER = join(ROOT, 'scripts', 'resolve-transcript.sh');
const RETRO = join(ROOT, 'scripts', 'retro-index.sh');
// Fixture-only id: a live composer id would let a missed env override resolve
// the real transcript and hide a broken Cursor root.
const SESSION = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function fixtureTranscript() {
  const root = mkdtempSync(join(tmpdir(), 'carto-cursor-'));
  const dir = join(root, 'Users-andyed-Documents-dev', 'agent-transcripts', SESSION);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${SESSION}.jsonl`);
  const rows = [
    {
      role: 'user',
      message: {
        content: [{
          type: 'text',
          text: '<timestamp>Saturday</timestamp>\n<message_address>t0u</message_address>\n<user_query>\nindex cursor history\n</user_query>',
        }],
      },
    },
    {
      role: 'assistant',
      message: {
        content: [
          { type: 'text', text: 'Reading the adapter contract.' },
          { type: 'tool_use', name: 'Read', input: { path: '/secret/token.txt', command: 'cat /secret/token.txt' } },
        ],
      },
    },
    { type: 'turn_ended', status: 'success' },
    {
      role: 'user',
      message: { content: [{ type: 'text', text: '<user_query>and the second turn</user_query>' }] },
    },
    {
      role: 'assistant',
      message: { content: [{ type: 'text', text: 'Indexed as cursor.' }] },
    },
  ];
  writeFileSync(file, `${rows.map(JSON.stringify).join('\n')}\n`);
  return { root, file };
}

describe('Cursor transcript adapter', () => {
  test('emits turn-cursor documents and keeps tool inputs out of the summary', () => {
    const { file } = fixtureTranscript();
    const turns = turnsFromTranscript(file, { project: 'session-cartographer' });
    assert.equal(turns.length, 2);
    assert.equal(turns[0].provider, 'cursor');
    assert.equal(turns[0].event_id, `turn-cursor-${SESSION}-1`);
    assert.equal(turns[0].session, SESSION);
    assert.match(turns[0].summary, /index cursor history/);
    assert.match(turns[0].summary, /tool: Read/);
    assert.doesNotMatch(turns[0].summary, /secret\/token/);
    assert.doesNotMatch(turns[0].summary, /user_query/);
    assert.match(turns[1].summary, /and the second turn/);
    assert.equal(turns[0].transcript_path, file);
  });

  test('CLI --turns matches the library output', () => {
    const { file } = fixtureTranscript();
    const output = execFileSync('node', [SOURCE, '--turns', file, '--project', 'session-cartographer'], { encoding: 'utf8' });
    const turns = output.trim().split('\n').map(JSON.parse);
    assert.equal(turns[0].event_id, `turn-cursor-${SESSION}-1`);
    assert.equal(turns[0].project, 'session-cartographer');
  });

  test('strips the Cursor user envelope', () => {
    assert.equal(stripCursorUserEnvelope('<timestamp>now</timestamp>\n<user_query>\nhello\n</user_query>'), 'hello');
  });
});

describe('Cursor transcript resolution', () => {
  test('resolve-transcript.sh finds a Grok Build composer id when the Cursor root misses', () => {
    const home = mkdtempSync(join(tmpdir(), 'carto-grok-home-'));
    const id = SESSION;
    const dir = join(home, '.grok', 'agent-host-daemon', 'projects', 'Users-andyed-Documents-dev', 'agent-transcripts', id);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${id}.jsonl`);
    writeFileSync(file, `${JSON.stringify({ role: 'user', message: { content: [{ type: 'text', text: '<user_query>grok history</user_query>' }] } })}\n`);
    const hit = execFileSync('bash', [RESOLVER, id], {
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: home,
        CARTOGRAPHER_CURSOR_TRANSCRIPTS_DIR: '',
        CARTOGRAPHER_GROK_TRANSCRIPTS_DIR: join(home, '.grok', 'agent-host-daemon', 'projects'),
        CARTOGRAPHER_CLAUDE_TRANSCRIPTS_DIR: join(home, 'no-claude'),
        CARTOGRAPHER_CODEX_TRANSCRIPTS_DIR: join(home, 'no-codex'),
        CARTOGRAPHER_CODEX_ARCHIVED_DIR: join(home, 'no-archive'),
        CARTOGRAPHER_ANTIGRAVITY_TRANSCRIPTS_DIR: join(home, 'no-agy'),
      },
    }).trim();
    assert.equal(resolve(hit), resolve(file));
  });

  test('resolve-transcript.sh finds a composer id under the Cursor root', () => {
    const { root, file } = fixtureTranscript();
    const hit = execFileSync('bash', [RESOLVER, SESSION], {
      encoding: 'utf8',
      env: {
        ...process.env,
        CARTOGRAPHER_CURSOR_TRANSCRIPTS_DIR: root,
        CARTOGRAPHER_CLAUDE_TRANSCRIPTS_DIR: join(root, 'no-claude'),
        CARTOGRAPHER_CODEX_TRANSCRIPTS_DIR: join(root, 'no-codex'),
        CARTOGRAPHER_CODEX_ARCHIVED_DIR: join(root, 'no-archive'),
        CARTOGRAPHER_ANTIGRAVITY_TRANSCRIPTS_DIR: join(root, 'no-agy'),
      },
    }).trim();
    // Git Bash find prints mixed separators on Windows; the file is the same.
    assert.equal(resolve(hit), resolve(file));
  });

  test('Explorer allows the Cursor root and indexes composer ids', () => {
    const { root, file } = fixtureTranscript();
    const roots = transcriptRoots({ CARTOGRAPHER_CURSOR_TRANSCRIPTS_DIR: root }, '/home/tester');
    assert.equal(isAllowedTranscriptPath(file, roots), true);
    assert.equal(isAllowedTranscriptPath(join(root, '..', 'outside.jsonl'), roots), false);
    const index = cursorSessionIndex({
      env: { CARTOGRAPHER_CURSOR_TRANSCRIPTS_DIR: root },
      home: '/home/tester',
      force: true,
    });
    assert.equal(index.get(SESSION), file);
  });

  test('default roots include Grok Build transcripts and find the composer there', () => {
    const home = mkdtempSync(join(tmpdir(), 'carto-grok-src-'));
    const dir = join(home, '.grok', 'agent-host-daemon', 'projects', 'Users-andyed-Documents-dev', 'agent-transcripts', SESSION);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${SESSION}.jsonl`);
    writeFileSync(file, `${JSON.stringify({ role: 'user', message: { content: [{ type: 'text', text: '<user_query>grok root</user_query>' }] } })}\n`);
    const roots = cursorTranscriptRoots({}, home);
    assert.ok(roots.includes(join(home, '.cursor', 'projects')));
    assert.ok(roots.includes(join(home, '.grok', 'agent-host-daemon', 'projects')));
    assert.equal(findCursorTranscript(SESSION, undefined, { HOME: home }), file);
    const explorerRoots = transcriptRoots({}, home);
    assert.equal(isAllowedTranscriptPath(file, explorerRoots), true);
    const index = cursorSessionIndex({ env: {}, home, force: true });
    assert.equal(index.get(SESSION), file);
  });

  test('Explorer renders Cursor role/message rows and drops the user envelope', () => {
    const normalized = normalizeTranscriptEntries([
      { role: 'user', message: { content: [{ type: 'text', text: '<user_query>open this session</user_query>' }] } },
      { role: 'assistant', message: { content: [{ type: 'text', text: 'Opened.' }, { type: 'tool_use', name: 'Read', input: { path: '/tmp/x' } }] } },
      { type: 'turn_ended', status: 'success' },
    ]);
    assert.equal(normalized.provider, 'cursor');
    assert.deepEqual(normalized.messages.map(message => message.role), ['user', 'assistant']);
    assert.equal(normalized.messages[0].content, 'open this session');
    assert.match(normalized.messages[1].content, /Opened/);
  });
});

describe('retro-index.sh --provider cursor', () => {
  test('indexes Cursor turns, checkpoints on success, skips unchanged, and leaves a failed session uncheckpointed', () => {
    const { root, file } = fixtureTranscript();
    const dev = mkdtempSync(join(tmpdir(), 'carto-cursor-dev-'));
    mkdirSync(join(dev, '.carto'), { recursive: true });
    const stubDir = mkdtempSync(join(tmpdir(), 'carto-cursor-indexer-'));
    const captured = join(stubDir, 'indexed.jsonl');
    const stub = join(stubDir, 'stub-indexer.sh');
    writeFileSync(stub, `#!/usr/bin/env bash\ncat >> ${JSON.stringify(captured)}\nprintf '\\n' >> ${JSON.stringify(captured)}\nexit 0\n`, { mode: 0o755 });
    const failStub = join(stubDir, 'fail-indexer.sh');
    writeFileSync(failStub, '#!/usr/bin/env bash\nexit 1\n', { mode: 0o755 });

    const env = {
      ...process.env,
      ...OFFLINE_INDEX_ENV,
      CARTOGRAPHER_SEMANTIC: '0',
      CARTOGRAPHER_TURBO: '0',
      CARTOGRAPHER_DEV_DIR: dev,
      CARTOGRAPHER_CURSOR_TRANSCRIPTS_DIR: root,
      CARTOGRAPHER_CURSOR_STATE_DB: join(root, 'missing-state.vscdb'),
      CARTOGRAPHER_CLAUDE_TRANSCRIPTS_DIR: join(root, 'no-claude'),
      CARTOGRAPHER_CODEX_TRANSCRIPTS_DIR: join(root, 'no-codex'),
      CARTOGRAPHER_CODEX_ARCHIVED_DIR: join(root, 'no-archive'),
      CARTOGRAPHER_ANTIGRAVITY_TRANSCRIPTS_DIR: join(root, 'no-agy'),
    };
    for (const name of ['CARTOGRAPHER_SESSION_ID', 'CLAUDE_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CODEX_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_AGENT']) {
      delete env[name];
    }

    const progressFile = join(dev, '.carto', 'retro-index-progress');
    const failed = spawnSync('bash', [RETRO, '--provider', 'cursor'], {
      encoding: 'utf8',
      env: { ...env, CARTOGRAPHER_INDEXER: failStub },
    });
    assert.notEqual(failed.status, 0);
    assert.equal(existsSync(progressFile) ? readFileSync(progressFile, 'utf8').trim() : '', '');

    const ok = spawnSync('bash', [RETRO, '--provider', 'cursor'], {
      encoding: 'utf8',
      env: { ...env, CARTOGRAPHER_INDEXER: stub },
    });
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    const docs = readFileSync(captured, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
    assert.equal(docs.length, 2);
    assert.equal(docs[0].event_id, `turn-cursor-${SESSION}-1`);
    assert.equal(docs[0].provider, 'cursor');
    assert.equal(docs[0].project, 'unknown');
    assert.match(docs[0].summary, /index cursor history/);
    assert.doesNotMatch(docs[0].summary, /secret\/token/);
    const progress = readFileSync(progressFile, 'utf8').trim().split('\n');
    assert.equal(progress.length, 1);
    assert.match(progress[0], new RegExp(`^cursor ${SESSION} \\d+ 0 0 unknown v2:\\d+$`));

    const skip = spawnSync('bash', [RETRO, '--provider', 'cursor'], {
      encoding: 'utf8',
      env: { ...env, CARTOGRAPHER_INDEXER: stub },
    });
    assert.equal(skip.status, 0, skip.stdout + skip.stderr);
    assert.match(skip.stdout, /Skipping \(already indexed\):/);
    assert.equal(readFileSync(captured, 'utf8').trim().split('\n').filter(Boolean).length, 2);
    assert.equal(file.endsWith(`${SESSION}.jsonl`), true);
  });
});

function writeSqliteFixture({ composers }) {
  const dir = mkdtempSync(join(tmpdir(), 'carto-cursor-sqlite-'));
  const dbPath = join(dir, 'state.vscdb');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE composerHeaders (
      composerId TEXT PRIMARY KEY, workspaceId TEXT, createdAt INTEGER,
      lastUpdatedAt INTEGER, isArchived INTEGER, isSubagent INTEGER, subagentTypeName TEXT
    );
    CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT);
  `);
  const insertHeader = db.prepare('INSERT INTO composerHeaders VALUES (?, ?, ?, ?, ?, ?, ?)');
  const insertKv = db.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)');
  for (const composer of composers) {
    insertHeader.run(composer.id, composer.workspaceId || 'abc123', 1, composer.lastUpdatedAt || 100, 0, composer.isSubagent ? 1 : 0, composer.subagentTypeName || '');
    insertKv.run(`composerData:${composer.id}`, JSON.stringify({
      modelConfig: { modelName: composer.model || 'grok-4.7' },
      usageData: composer.usageData || {},
    }));
    for (const bubble of composer.bubbles || []) {
      insertKv.run(`bubbleId:${composer.id}:${bubble.id}`, JSON.stringify(bubble.body));
    }
  }
  db.close();
  return { dir, dbPath };
}

describe('Cursor SQLite bubbles', () => {
  test('reconstructs turns from user bubbles and nested assistant text, and keeps tool inputs out', () => {
    const id = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
    const userBubble = '11111111-2222-4333-8444-555555555555';
    const { dbPath } = writeSqliteFixture({
      composers: [{
        id,
        bubbles: [
          { id: userBubble, body: { bubbleId: userBubble, type: 1, text: 'index the sqlite composer', createdAt: '2026-12-19T18:00:00.000Z', tokenCount: { inputTokens: 0, outputTokens: 0 } } },
          { id: `${userBubble}/s:0`, body: { type: 2, text: 'Reading the bubble store.', createdAt: '2026-12-19T18:00:01.000Z' } },
          { id: `${userBubble}/t:call-1`, body: { type: 2, text: '', toolFormerData: { name: 'Read', rawArgs: { path: '/secret/token.txt' }, result: 'SECRET' } } },
        ],
      }],
    });
    const turns = turnsFromSqlite(id, { project: 'session-cartographer', env: { ...process.env, CARTOGRAPHER_CURSOR_STATE_DB: dbPath } });
    assert.equal(turns.length, 1);
    assert.equal(turns[0].event_id, `turn-cursor-${id}-1`);
    assert.equal(turns[0].provider, 'cursor');
    assert.equal(turns[0].model, 'grok-4.7');
    assert.equal(turns[0].timestamp, '2026-12-19T18:00:00.000Z');
    assert.equal(turns[0].transcript_path, sqliteLocator(id));
    assert.match(turns[0].summary, /index the sqlite composer/);
    assert.match(turns[0].summary, /Reading the bubble store/);
    assert.match(turns[0].summary, /tool: Read/);
    assert.doesNotMatch(turns[0].summary, /secret\/token|SECRET/);
    assert.equal(turns[0].input_tokens, undefined);
  });

  test('JSONL turns keep the file body and take the bubble timestamp and model', () => {
    const { file } = fixtureTranscript();
    const userBubble = '11111111-2222-4333-8444-555555555555';
    const { dbPath } = writeSqliteFixture({
      composers: [{
        id: SESSION,
        bubbles: [
          { id: userBubble, body: { bubbleId: userBubble, type: 1, text: 'index cursor history', createdAt: '2026-12-19T17:00:00.000Z', tokenCount: { inputTokens: 11, outputTokens: 7 } } },
        ],
      }],
    });
    const turns = turnsFromTranscript(file, { project: 'session-cartographer', env: { ...process.env, CARTOGRAPHER_CURSOR_STATE_DB: dbPath } });
    assert.equal(turns[0].timestamp, '2026-12-19T17:00:00.000Z');
    assert.equal(turns[0].model, 'grok-4.7');
    assert.equal(turns[0].input_tokens, 11);
    assert.equal(turns[0].output_tokens, 7);
    assert.match(turns[0].summary, /Reading the adapter contract/);
    assert.doesNotMatch(turns[0].summary, /11|7 tokens/);
  });

  test('duplicate JSONL prompts consume bubbles in order and leave unmatched envelopes on the file mtime', () => {
    const root = mkdtempSync(join(tmpdir(), 'carto-cursor-dup-'));
    const dir = join(root, 'Users-andyed-Documents-dev', 'agent-transcripts', SESSION);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${SESSION}.jsonl`);
    const rows = [
      { role: 'user', message: { content: [{ type: 'text', text: '<user_query>same prompt</user_query>' }] } },
      { role: 'assistant', message: { content: [{ type: 'text', text: 'First reply.' }] } },
      { role: 'user', message: { content: [{ type: 'text', text: '<user_query>same prompt</user_query>' }] } },
      { role: 'assistant', message: { content: [{ type: 'text', text: 'Retry reply.' }] } },
      { role: 'user', message: { content: [{ type: 'text', text: '<available_subagent_types>envelope</available_subagent_types>' }] } },
      { role: 'assistant', message: { content: [{ type: 'text', text: 'After the envelope.' }] } },
      { role: 'user', message: { content: [{ type: 'text', text: '<user_query>later prompt</user_query>' }] } },
      { role: 'assistant', message: { content: [{ type: 'text', text: 'Later reply.' }] } },
    ];
    writeFileSync(file, `${rows.map(JSON.stringify).join('\n')}\n`);
    const firstBubble = '11111111-2222-4333-8444-555555555555';
    const laterBubble = '22222222-3333-4444-8555-666666666666';
    const { dbPath } = writeSqliteFixture({
      composers: [{
        id: SESSION,
        bubbles: [
          { id: firstBubble, body: { bubbleId: firstBubble, type: 1, text: 'same prompt', createdAt: '2026-12-19T18:00:00.000Z' } },
          { id: laterBubble, body: { bubbleId: laterBubble, type: 1, text: 'later prompt', createdAt: '2026-12-19T19:00:00.000Z' } },
        ],
      }],
    });
    const turns = turnsFromTranscript(file, { project: 'session-cartographer', env: { ...process.env, CARTOGRAPHER_CURSOR_STATE_DB: dbPath } });
    assert.equal(turns.length, 4);
    assert.equal(turns[0].timestamp, '2026-12-19T18:00:00.000Z');
    assert.notEqual(turns[1].timestamp, '2026-12-19T18:00:00.000Z');
    assert.notEqual(turns[2].timestamp, '2026-12-19T19:00:00.000Z');
    assert.equal(turns[3].timestamp, '2026-12-19T19:00:00.000Z');
    assert.match(turns[1].summary, /Retry reply/);
    assert.match(turns[3].summary, /later prompt/);
  });

  test('resolve-transcript.sh returns a sqlite locator when the composer has bubbles and no JSONL', () => {
    const id = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
    const userBubble = '11111111-2222-4333-8444-555555555555';
    const { dir, dbPath } = writeSqliteFixture({
      composers: [{
        id,
        bubbles: [
          { id: userBubble, body: { bubbleId: userBubble, type: 1, text: 'sqlite only', createdAt: '2026-12-19T18:00:00.000Z' } },
        ],
      }],
    });
    const hit = execFileSync('bash', [RESOLVER, id], {
      encoding: 'utf8',
      env: {
        ...process.env,
        CARTOGRAPHER_CURSOR_STATE_DB: dbPath,
        CARTOGRAPHER_CURSOR_TRANSCRIPTS_DIR: join(dir, 'no-cursor'),
        CARTOGRAPHER_CLAUDE_TRANSCRIPTS_DIR: join(dir, 'no-claude'),
        CARTOGRAPHER_CODEX_TRANSCRIPTS_DIR: join(dir, 'no-codex'),
        CARTOGRAPHER_CODEX_ARCHIVED_DIR: join(dir, 'no-archive'),
        CARTOGRAPHER_ANTIGRAVITY_TRANSCRIPTS_DIR: join(dir, 'no-agy'),
      },
    }).trim();
    assert.equal(hit, sqliteLocator(id));
    const previousDb = process.env.CARTOGRAPHER_CURSOR_STATE_DB;
    const previousRoot = process.env.CARTOGRAPHER_CURSOR_TRANSCRIPTS_DIR;
    process.env.CARTOGRAPHER_CURSOR_STATE_DB = dbPath;
    process.env.CARTOGRAPHER_CURSOR_TRANSCRIPTS_DIR = join(dir, 'no-cursor');
    process.env.CARTOGRAPHER_CLAUDE_TRANSCRIPTS_DIR = join(dir, 'no-claude');
    process.env.CARTOGRAPHER_CODEX_TRANSCRIPTS_DIR = join(dir, 'no-codex');
    process.env.CARTOGRAPHER_CODEX_ARCHIVED_DIR = join(dir, 'no-archive');
    process.env.CARTOGRAPHER_ANTIGRAVITY_TRANSCRIPTS_DIR = join(dir, 'no-agy');
    try {
      assert.equal(resolveTranscriptPath(id, { cache: new Map() }), sqliteLocator(id));
      assert.equal(resolveTranscriptPath(sqliteLocator(id), { cache: new Map() }), sqliteLocator(id));
    } finally {
      process.env.CARTOGRAPHER_CURSOR_STATE_DB = previousDb;
      if (previousRoot === undefined) delete process.env.CARTOGRAPHER_CURSOR_TRANSCRIPTS_DIR;
      else process.env.CARTOGRAPHER_CURSOR_TRANSCRIPTS_DIR = previousRoot;
    }
    const entries = JSON.parse(`[${execFileSync('node', [SOURCE, '--entries', id], {
      encoding: 'utf8',
      env: { ...process.env, CARTOGRAPHER_CURSOR_STATE_DB: dbPath },
    }).trim().split('\n').join(',')}]`);
    const normalized = normalizeTranscriptEntries(entries);
    assert.equal(normalized.provider, 'cursor');
    assert.equal(normalized.messages[0].content, 'sqlite only');
  });
});
