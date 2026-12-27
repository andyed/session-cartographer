import test from 'node:test';
import assert from 'node:assert/strict';
import { collectDurableHistory } from '../../scripts/codex-durable-collector.js';

const thread = id => ({ id, kind: 'codex', hostId: 'durable', title: 'private title' });
const tool = (id, extras = {}) => ({ type: 'mcpToolCall', id, server: 'plugin-session-cartographer-cartographer',
  tool: 'recall', arguments: { query: 'build' }, status: 'completed', ...extras });
const page = (id, items, nextCursor = null, nextItemCursor = null) => ({
  thread: thread(id), page: { nextCursor, hasMore: !!nextCursor },
  turns: [{ id: 'turn', startedAt: 10, completedAt: 11, items, nextItemCursor }],
});
const listThreads = async ({ archived }) => ({ threads: archived ? [] : [thread('a')], nextCursor: null });

test('walks both lists, turn pages and item pages, retaining only Cartographer evidence', async () => {
  const list = [];
  const reads = [];
  const first = tool('one', { result: { content: [{ text: 'recall build · call_id call-abc\nprivate text' }] } });
  const snapshot = await collectDurableHistory({
    listThreads: async args => {
      list.push(args);
      if (args.archived) return { threads: [thread('b')], nextCursor: null };
      return { threads: [thread('a')], nextCursor: args.cursor ? null : 'older' };
    },
    readThread: async args => {
      reads.push(args);
      if (args.threadId === 'b') return page('b', [{ type: 'agentMessage', text: 'private message' }]);
      if (args.itemCursor) return { threadId: 'a', turnId: 'turn', items: [first,
        tool('two',{ tool: 'get', arguments: { event_ids: ['e'], call_id: 'call-abc' }, result: { text: 'private fetched body' } })],
        nextItemCursor: null };
      if (args.cursor) return page('a', [tool('three',{ arguments: undefined, argumentsPreview: 'private preview' })]);
      return page('a', [first, tool('four',{ server: 'fake-cartographer' }), tool('five',{ tool: 'tell' }),
        { type: 'commandExecution', command: 'private command' }], 'turns', 'items');
    },
  });
  assert.equal(snapshot.complete, true);
  assert.deepEqual(snapshot.errors, []);
  assert.equal(list.length, 3);
  assert.ok(list.every(v => v.mode === 'history' && v.hostId === 'durable' && v.source === 'codex' && v.limit === 50));
  assert.deepEqual(list.map(v => v.archived), [false,false,true]);
  assert.equal(reads.length, 4);
  assert.ok(reads.every(v => v.hostId === 'durable' && v.includeTurns && v.includeOutputs
    && v.turnLimit === 10 && v.itemLimit === 100 && v.maxOutputCharsPerItem === 1200));
  assert.equal(snapshot.coverage.duplicateThreads, 1);
  assert.equal(snapshot.coverage.duplicateItems, 1);
  assert.equal(snapshot.coverage.argumentsUnavailable, 1);
  const items = snapshot.threads[0].turns[0].items;
  assert.deepEqual(items.map(x => x.id), ['one','two','three']);
  assert.equal(items[0].result.content[0].text, 'recall build · call_id call-abc');
  assert.equal(items[2].arguments, null);
  assert.deepEqual(snapshot.threads[1].turns, []);
  assert.doesNotMatch(JSON.stringify(snapshot), /private/);
});

test('retries smaller pages, bounds concurrent reads and masks terminal errors', async () => {
  let active = 0, peak = 0;
  const result = await collectDurableHistory({
    concurrency: 2,
    listThreads: async ({ archived }) => ({ threads: archived ? [] : ['a','b','c'].map(thread) }),
    readThread: async ({threadId,turnLimit}) => {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      if (turnLimit > 5 || threadId === 'c') throw new Error('private host failure');
      return page(threadId, []);
    },
  });
  assert.equal(peak, 2);
  assert.equal(result.coverage.read, 2);
  assert.ok(result.coverage.retries >= 3);
  assert.equal(result.complete, false);
  assert.ok(result.errors.some(e => e.code === 'thread_read_failed'));
  assert.doesNotMatch(JSON.stringify(result), /private/);
});

test('foreign pages, malformed partials, conflicting claims and pagination loops fail closed', async () => {
  for (const readThread of [
    async () => page('wrong', [tool('one')]),
    async () => ({ ...page('a', []), hostId: 'local' }),
    async () => ({ ...page('a', []), page: { hasMore: true } }),
    async () => page('a', [], 'same'),
    async () => page('a', [tool('one'),tool('one',{tool:'orient'})]),
    async ({itemCursor}) => itemCursor ? { threadId: 'a', turnId: 'other', items: [tool('x')] } : page('a', [], null, 'more'),
    async ({itemCursor}) => itemCursor ? { threadId: 'a', turnId: 'turn', items: [], nextItemCursor: 'more' } : page('a', [], null, 'more'),
  ]) {
    const result = await collectDurableHistory({listThreads, readThread});
    assert.equal(result.complete, false);
    assert.ok(result.coverage.requests <= 4);
  }
  const repeated = await collectDurableHistory({
    listThreads: async () => ({threads:[], nextCursor:'forever'}), readThread: async () => page('a',[]),
  });
  assert.equal(repeated.complete,false);
  assert.equal(repeated.coverage.requests,4);
});

test('error results and unrelated nested arguments cannot produce successful evidence', async () => {
  const snapshot = await collectDurableHistory({ listThreads, readThread: async () => page('a', [
    tool('one',{ result:{isError:true,content:[{text:'recall · call_id call-error'}]} }),
    tool('two',{ arguments: { messages: [{ text:'private' }] }, result: {content:[{text:'recall · call_id call-missing'}]} }),
    tool('three',{result:{is_error:true}}),
  ]) });
  const [first,second,third] = snapshot.threads[0].turns[0].items;
  assert.equal(first.status,'failed');
  assert.equal(first.result,undefined);
  assert.equal(second.arguments,null);
  assert.equal(second.result,undefined);
  assert.equal(third.status,'failed');
  assert.doesNotMatch(JSON.stringify(snapshot), /private|call-error/);
});

test('a single oversized turn falls back to small item pages without outputs', async () => {
  const snapshot = await collectDurableHistory({ listThreads, readThread: async args => {
    if (args.includeOutputs) throw new Error('oversized');
    if (args.itemCursor) return { threadId: 'a', turnId: 'turn', items: [tool('two')] };
    assert.equal(args.turnLimit, 1);
    assert.equal(args.itemLimit, 8);
    return page('a', [tool('one')], null, 'more');
  } });
  assert.equal(snapshot.complete, true);
  assert.equal(snapshot.coverage.reducedOutputPages, 2);
  assert.equal(snapshot.coverage.headers, 0);
  assert.equal(snapshot.coverage.calls, 2);
});
