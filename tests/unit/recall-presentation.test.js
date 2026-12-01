import test from 'node:test';
import assert from 'node:assert/strict';
import { queryExcerpt, renderExpandedRecall, EXPANDED_MAX_CHARS } from '../../scripts/recall-presentation.js';

test('an excerpt reaches matching evidence past the compact prefix without synthesizing it', () => {
  const evidence = 'The restore transaction stays pending until approval; restarting does not purchase it again.';
  const text = `Unrelated setup. ${'Background detail. '.repeat(110)}${evidence} ${'Later discussion. '.repeat(100)}`;
  assert.ok(text.indexOf(evidence) > 180, 'the old compact display cannot expose the evidence');
  const excerpt = queryExcerpt(text, 'restore transaction approval', 600);
  assert.ok(excerpt.includes(evidence), excerpt);
  assert.ok(excerpt.length <= 600);
  assert.ok(text.includes(excerpt.replace(/^…|…$/g, '')), 'the excerpt is one contiguous source passage');
  assert.match(excerpt, /^….*…$/);
  assert.equal(queryExcerpt('short\nsource\ttext', 'absent'), 'short source text');
});

test('expanded recall preserves all ids and provenance under a hard total cap, including long paths', () => {
  const hits = Array.from({ length: 10 }, (_, i) => ({
    rank: i + 1, event_id: `turn-${i}-${'x'.repeat(190)}`, timestamp: '2026-10-20T12:00:00Z',
    project: 'project'.repeat(50), provider: 'provider'.repeat(20), event_type: 'milestone'.repeat(50),
    summary: `Record ${i} restore transaction approval ${'source text '.repeat(800)}`,
    transcript_path: `/an-exceptionally-long-path/${'dir/'.repeat(1000)}transcript.jsonl`,
  }));
  const callId = `call-${'c'.repeat(150)}`;
  const text = renderExpandedRecall({ header: `recall · call_id ${callId} · ${'filter '.repeat(90)}`,
    sourceLine: 'sources: keyword 5 · semantic 5 · both 0', hits, query: 'restore transaction', callId });
  assert.ok(text.length <= EXPANDED_MAX_CHARS, text.length);
  assert.equal(text.split('\n').filter((line) => /^\s*\d+\. /.test(line)).length, hits.length);
  for (const hit of hits) assert.ok(text.includes(hit.event_id), hit.event_id);
  assert.match(text, /2026-10-20/);
  assert.match(text, /detail expanded-v1/);
  assert.equal((text.match(/    excerpt: /g) || []).length, 2);
  assert.ok(!text.includes(hits[0].summary), 'whole records cannot accidentally pass through');
  assert.ok(!text.includes(hits[0].transcript_path), 'an oversized optional path cannot overflow the cap');
});

test('short records stay whole, supporting hits stay compact, and available transcript paths are retained', () => {
  const hits = [0, 1, 2].map((i) => ({ rank: i + 1, event_id: `turn-session-${i}`,
    timestamp: '2026-10-20', project: 'widget', provider: 'codex', summary: `specific evidence ${i}`,
    transcript_path: `/tmp/transcript-${i}.jsonl` }));
  const text = renderExpandedRecall({ header: 'recall', sourceLine: 'sources', hits, query: 'evidence', callId: 'call-fixture' });
  for (const hit of hits) {
    assert.ok(text.includes(hit.summary));
    assert.ok(text.includes(hit.transcript_path));
  }
  assert.match(text, /summary: specific evidence 2/);
  assert.match(text, /mark_used.*only for hits you actually used/);
});
