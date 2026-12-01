import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCatalog, routeDocs, run } from '../scripts/doc-routing.mjs';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('Cartographer task routes reach their owning source', () => {
  const catalog = buildCatalog(root);
  assert.deepEqual(catalog.errors, []);
  for (const [query, expected] of [
    ['JSONL rewrite locks', 'docs/agent/INGESTION.md'],
    ['sessionless MCP attribution', 'docs/MCP_CALL_ATTRIBUTION.md'],
    ['facts census delta', 'docs/FACTS.md'],
    ['compressed Codex rollouts', 'docs/COMPRESSED_ROLLOUTS.md'],
    ['release marketplace packaging', 'docs/RELEASING.md'],
    ['RRF decay windows', 'docs/agent/RETRIEVAL.md'],
    ['guarded corpus files', 'docs/agent/EXPLORER.md'],
    ['testing fixture isolation', 'docs/agent/TESTING.md'],
    ['worktree lifecycle', 'docs/WORKTRUNK_PILOT.md'],
    ['summary read_when routes', 'docs/CONTEXT_ROUTING.md'],
  ]) {
    assert.equal(routeDocs(catalog.records, query, 1)[0]?.path, expected, query);
  }
  const response = JSON.parse(run(['MCP attribution', '--json'], root).output);
  for (const doc of response.documents) assert.ok(fs.statSync(path.join(root, doc.path)).isFile());
});

test('both providers receive visible safety and evidence invariants', () => {
  const guide = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
  assert.equal(fs.readFileSync(path.join(root, 'CLAUDE.md'), 'utf8'), guide);
  for (const invariant of ['127.0.0.1', 'Host/Origin/Sec-Fetch-Site', 'qdrant-auth', 'cartographer_append',
    'snapshotJsonl', 'replaceJsonl', 'sentinels.js', 'cartographer_project()', 'CLAUDE_CODE_SESSION_ID',
    'append-only', 'unique rollout', 'never text occurrence', 'withoutTrialGates',
    'before truncation', 'unconditional startup recall', 'No MCP browser testing', 'Science Agent']) {
    assert.ok(guide.includes(invariant), `visible invariant: ${invariant}`);
  }
  for (const link of guide.matchAll(/\]\((docs\/[^)#]+)(?:#[^)]*)?\)/g)) assert.ok(fs.existsSync(path.join(root, link[1])), link[1]);
});

test('moved detail retains critical failure evidence and all reference targets', () => {
  const receipt = JSON.parse(fs.readFileSync(path.join(root, 'docs/agent/ROUTING_MIGRATION.json')));
  assert.equal(receipt.sources.length, 2);
  assert.equal(receipt.targets.length, 8);
  const refs = receipt.targets.map((file) => fs.readFileSync(path.join(root, file), 'utf8')).join('\n');
  for (const evidence of ['one `write(2)`', 'A fact carries the `event_id`s', 'Codex also compresses rollouts',
    'The image wall is Wunderkammer', 'The noise trim runs on relevance', 'A window is bound at the source',
    'SessionStart note reads `unresolved[]`', 'The spool is never moved', 'No MCP-based browser testing']) assert.ok(refs.includes(evidence), evidence);
});
