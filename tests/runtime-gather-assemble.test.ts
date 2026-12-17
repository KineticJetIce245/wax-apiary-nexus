import assert from 'node:assert/strict';
import test from 'node:test';

import { createMemoryLog, type CompositionDefinition, type RuntimeOptions } from '../src/runtime/index.js';
import {
  failureMessages,
  fastDefinition,
  gatherDefinition,
  recorder,
  runtimeOf,
} from './support/m19-runtime.js';

const TYPE_A = {
  match: { path: 'role', equals: 'a' },
  count: 1,
  reads: ['message'],
};
const TYPE_B = {
  match: { path: 'role', equals: 'b' },
  count: 1,
  reads: ['message'],
};

function setup(definition: CompositionDefinition, options: Partial<RuntimeOptions> = {}) {
  const log = createMemoryLog();
  const rec = recorder();
  const runtime = runtimeOf(definition, rec.executor, { onLog: log.sink, ...options });
  return { runtime, rec, log };
}

test('gather failure logs omit the group key and input body', async () => {
  const secret = 'AUDIT-SYNTHETIC-BODY-74291';
  const definition = gatherDefinition('gather-log-redaction', {
    strategy: 'assemble',
    groupBy: 'message',
    assembleQueueMax: 1,
    types: {
      x: { match: { path: 'tag', equals: 'x' }, count: 1, reads: ['tag'] },
      y: { match: { path: 'tag', equals: 'y' }, count: 1, reads: ['tag'] },
    },
  });
  const { runtime, log } = setup(definition);

  // The first input opens packet k with its x slot full but y still missing.
  await runtime.admit('gather', { message: secret, tag: 'x' });
  await runtime.settle();
  // A second x for the same key needs a new packet at the bound: typed drop.
  await runtime.admit('gather', { message: secret, tag: 'x' });
  await runtime.settle();

  assert.ok(failureMessages(log.entries, 'gather').length > 0);
  assert.equal(JSON.stringify(log.entries).includes(secret), false);
  assert.deepEqual(failureMessages(log.entries, 'gather'), ['gather-input']);
});

test('one type with count 2 emits one package and writes lastOutput', async () => {
  const definition = gatherDefinition('gather-single', {
    types: {
      t: { match: { path: 'role', equals: 't' }, count: 2, reads: ['message'] },
    },
  });
  const { runtime, log } = setup(definition);

  await runtime.admit('gather', { role: 't', message: 'one' });
  await runtime.settle();
  assert.equal(runtime.snapshot().nodes['gather']?.lastOutput, undefined);
  assert.equal(runtime.snapshot().rest, false);

  await runtime.admit('gather', { role: 't', message: 'two' });
  await runtime.settle();
  assert.deepEqual(runtime.snapshot().nodes['gather']?.lastOutput, { t: ['one', 'two'] });
  assert.equal(runtime.snapshot().rest, true);
  assert.deepEqual(failureMessages(log.entries, 'gather'), []);
});

test('one read field yields scalars and several read fields yield nested objects', async () => {
  const definition = gatherDefinition('gather-entry-shape', {
    types: {
      plain: {
        match: { path: 'kind', equals: 'plain' },
        count: 1,
        reads: ['message'],
      },
      nested: {
        match: { path: 'kind', equals: 'nested' },
        count: 1,
        reads: ['message', 'meta.score'],
      },
    },
  });
  const { runtime } = setup(definition);

  await runtime.admit('gather', { kind: 'plain', message: 'hello' });
  await runtime.admit('gather', {
    kind: 'nested',
    message: 'world',
    meta: { score: 7 },
  });
  await runtime.settle();
  assert.deepEqual(runtime.snapshot().nodes['gather']?.lastOutput, {
    plain: ['hello'],
    nested: [{ message: 'world', meta: { score: 7 } }],
  });
});

test('FIFO packets complete one at a time and the next input starts a new packet', async () => {
  const { runtime, rec, log } = setup(
    gatherDefinition('gather-fifo', { types: { a: TYPE_A, b: TYPE_B } }, { sink: true }),
  );

  await runtime.admit('gather', { role: 'a', message: 'a1' });
  await runtime.settle();
  assert.equal(rec.calls.length, 0);
  assert.equal(runtime.snapshot().rest, false);

  await runtime.admit('gather', { role: 'b', message: 'b1' });
  await runtime.settle();
  assert.deepEqual(rec.calls[0]?.input, { a: ['a1'], b: ['b1'] });
  assert.equal(runtime.snapshot().rest, true);

  await runtime.admit('gather', { role: 'a', message: 'a2' });
  await runtime.settle();
  assert.equal(rec.calls.length, 1);
  assert.equal(runtime.snapshot().rest, false);

  await runtime.admit('gather', { role: 'b', message: 'b2' });
  await runtime.settle();
  assert.deepEqual(rec.calls[1]?.input, { a: ['a2'], b: ['b2'] });
  assert.equal(runtime.snapshot().rest, true);
  assert.deepEqual(failureMessages(log.entries, 'gather'), []);
});

test('zero matcher hits are typed drops and multiple hits pick the first declared type', async () => {
  const noMatch = setup(
    gatherDefinition('gather-no-match', { types: { a: TYPE_A } }),
  );
  await noMatch.runtime.admit('gather', { role: 'x', message: 'x' });
  await noMatch.runtime.settle();
  assert.equal(failureMessages(noMatch.log.entries, 'gather')[0], 'gather-input');
  assert.equal(noMatch.runtime.snapshot().nodes['gather']?.lastOutput, undefined);
  assert.equal(noMatch.runtime.snapshot().rest, true);

  const firstWins = setup(
    gatherDefinition('gather-first-hit', {
      types: {
        b: { match: { path: 'role', exists: true }, count: 1, reads: ['message'] },
        a: { match: { path: 'role', exists: true }, count: 1, reads: ['message'] },
      },
    }),
  );
  await firstWins.runtime.admit('gather', { role: 'a', message: 'x' });
  await firstWins.runtime.settle();
  assert.deepEqual(firstWins.runtime.snapshot().nodes['gather']?.gather?.groups[0]?.entries, {
    b: ['x'],
    a: [],
  });
  assert.deepEqual(failureMessages(firstWins.log.entries, 'gather'), []);
});

test('a full type slot opens a new FIFO packet and later inputs fill it', async () => {
  const definition = gatherDefinition('gather-queue-max', {
    assembleQueueMax: 2,
    types: {
      a: { match: { path: 'role', equals: 'a' }, count: 2, reads: ['message'] },
      b: TYPE_B,
    },
  });
  const { runtime, log } = setup(definition);

  await runtime.admit('gather', { role: 'a', message: 'a1' });
  await runtime.admit('gather', { role: 'a', message: 'a2' });
  await runtime.admit('gather', { role: 'a', message: 'a3' });
  await runtime.settle();
  assert.deepEqual(failureMessages(log.entries, 'gather'), []);
  const queued = runtime.snapshot().nodes['gather']?.gather?.groups ?? [];
  assert.equal(queued.length, 2);
  assert.deepEqual(queued[0]?.entries, { a: ['a1', 'a2'], b: [] });
  assert.deepEqual(queued[1]?.entries, { a: ['a3'], b: [] });

  await runtime.admit('gather', { role: 'b', message: 'b1' });
  await runtime.settle();
  assert.deepEqual(runtime.snapshot().nodes['gather']?.lastOutput, {
    a: ['a1', 'a2'],
    b: ['b1'],
  });
  assert.equal(runtime.snapshot().nodes['gather']?.gather?.groups.length, 1);
  assert.equal(runtime.snapshot().rest, false);

  await runtime.admit('gather', { role: 'b', message: 'b2' });
  await runtime.settle();
  // Packet 2 still needs its second a: no emit, previous lastOutput stays.
  assert.deepEqual(runtime.snapshot().nodes['gather']?.lastOutput, {
    a: ['a1', 'a2'],
    b: ['b1'],
  });
  assert.deepEqual(runtime.snapshot().nodes['gather']?.gather?.groups, [
    { entries: { a: ['a3'], b: ['b2'] } },
  ]);
  assert.equal(runtime.snapshot().rest, false);

  await runtime.admit('gather', { role: 'a', message: 'a4' });
  await runtime.settle();
  assert.deepEqual(runtime.snapshot().nodes['gather']?.lastOutput, {
    a: ['a3', 'a4'],
    b: ['b2'],
  });
  assert.equal(runtime.snapshot().nodes['gather']?.gather?.groups.length, 0);
  assert.equal(runtime.snapshot().rest, true);
});

test('groupBy keeps keys separate and emits one package per key', async () => {
  const { runtime, rec, log } = setup(
    gatherDefinition(
      'gather-group-by',
      { groupBy: 'topic', types: { a: TYPE_A, b: TYPE_B } },
      { sink: true },
    ),
  );

  await runtime.admit('gather', { role: 'a', topic: 'k1', message: 'a-k1' });
  await runtime.admit('gather', { role: 'a', topic: 'k2', message: 'a-k2' });
  await runtime.settle();
  assert.equal(rec.calls.length, 0);
  assert.equal(runtime.snapshot().nodes['gather']?.gather?.groups.length, 2);
  assert.equal(runtime.snapshot().rest, false);

  await runtime.admit('gather', { role: 'b', topic: 'k1', message: 'b-k1' });
  await runtime.settle();
  assert.deepEqual(rec.calls[0]?.input, { a: ['a-k1'], b: ['b-k1'] });
  assert.equal(runtime.snapshot().nodes['gather']?.gather?.groups.length, 1);

  await runtime.admit('gather', { role: 'b', topic: 'k2', message: 'b-k2' });
  await runtime.settle();
  assert.deepEqual(rec.calls[1]?.input, { a: ['a-k2'], b: ['b-k2'] });
  const gather = runtime.snapshot().nodes['gather']?.gather;
  assert.equal(gather?.groups.length, 0);
  assert.equal(Object.hasOwn(gather ?? {}, 'tombstones'), false);
  assert.equal(runtime.snapshot().rest, true);
  assert.deepEqual(failureMessages(log.entries, 'gather'), []);
});

test('a code-block group key returns the grouping string', async () => {
  const definition = gatherDefinition('gather-code-key', {
    groupBy: { code: 'return `${String(value.meta.tenant)}:${String(value.meta.topic)}`;' },
    types: {
      t: { match: { path: 'role', equals: 't' }, count: 2, reads: ['message'] },
    },
  });
  const { runtime } = setup(definition);

  await runtime.admit('gather', {
    role: 't',
    meta: { tenant: 'acme', topic: 'review' },
    message: 'one',
  });
  await runtime.admit('gather', {
    role: 't',
    meta: { tenant: 'acme', topic: 'review' },
    message: 'two',
  });
  await runtime.settle();
  assert.deepEqual(runtime.snapshot().nodes['gather']?.lastOutput, { t: ['one', 'two'] });
});

test('a missing or empty group key drops the input without touching the open group', async () => {
  const { runtime, log } = setup(
    gatherDefinition('gather-key-missing', {
      groupBy: 'topic',
      types: { a: TYPE_A, b: TYPE_B },
    }),
  );

  await runtime.admit('gather', { role: 'a', topic: 't', message: 'a' });
  await runtime.settle();
  await runtime.admit('gather', { role: 'b', message: 'no-key' });
  await runtime.settle();
  await runtime.admit('gather', { role: 'b', topic: '   ', message: 'blank-key' });
  await runtime.settle();

  const failures = failureMessages(log.entries, 'gather');
  assert.equal(failures[0], 'rule-execution');
  assert.equal(failures[1], 'rule-execution');
  const gather = runtime.snapshot().nodes['gather']?.gather;
  assert.equal(gather?.groups.length, 1);
  assert.deepEqual(gather?.groups[0]?.entries['a'], ['a']);
  assert.deepEqual(gather?.groups[0]?.entries['b'], []);

  await runtime.admit('gather', { role: 'b', topic: 't', message: 'b' });
  await runtime.settle();
  assert.deepEqual(runtime.snapshot().nodes['gather']?.lastOutput, { a: ['a'], b: ['b'] });
});

test('a missing read path drops the input and leaves the group incomplete', async () => {
  const { runtime, log } = setup(
    gatherDefinition('gather-missing-read', {
      types: { a: TYPE_A, b: TYPE_B },
    }),
  );

  await runtime.admit('gather', { role: 'a', message: 'a' });
  await runtime.settle();
  await runtime.admit('gather', { role: 'b' });
  await runtime.settle();
  assert.equal(failureMessages(log.entries, 'gather')[0], 'gather-input');
  assert.equal(runtime.snapshot().nodes['gather']?.lastOutput, undefined);
  assert.equal(runtime.snapshot().rest, false);

  await runtime.admit('gather', { role: 'b', message: 'b' });
  await runtime.settle();
  assert.deepEqual(runtime.snapshot().nodes['gather']?.lastOutput, { a: ['a'], b: ['b'] });
});

test('a completed keyed packet leaves no tombstone and the same key may open again', async () => {
  const { runtime, log } = setup(
    gatherDefinition('gather-tombstone', {
      groupBy: 'topic',
      types: { t: { match: { path: 'role', equals: 't' }, count: 1, reads: ['message'] } },
    }),
  );

  await runtime.admit('gather', { role: 't', topic: 'k', message: 'first' });
  await runtime.settle();
  assert.deepEqual(runtime.snapshot().nodes['gather']?.lastOutput, { t: ['first'] });
  let gather = runtime.snapshot().nodes['gather']?.gather;
  assert.equal(gather?.groups.length, 0);
  assert.equal(Object.hasOwn(gather ?? {}, 'tombstones'), false);
  assert.equal(runtime.snapshot().rest, true);

  await runtime.admit('gather', { role: 't', topic: 'k', message: 'late' });
  await runtime.settle();
  assert.deepEqual(failureMessages(log.entries, 'gather'), []);
  gather = runtime.snapshot().nodes['gather']?.gather;
  assert.equal(gather?.groups.length, 0);
  assert.deepEqual(runtime.snapshot().nodes['gather']?.lastOutput, { t: ['late'] });
  assert.equal(runtime.snapshot().rest, true);
});

test('an outgoing edge receives the package as one new Pheromone value', async () => {
  const { runtime, rec } = setup(
    gatherDefinition('gather-outgoing', { types: { a: TYPE_A, b: TYPE_B } }, { sink: true }),
  );

  await runtime.admit('gather', { role: 'a', message: 'a' });
  await runtime.admit('gather', { role: 'b', message: 'b' });
  await runtime.settle();

  assert.equal(rec.calls.length, 1);
  assert.deepEqual(rec.calls[0]?.input, { a: ['a'], b: ['b'] });
  assert.deepEqual(runtime.snapshot().nodes['sink']?.lastOutput, { a: ['a'], b: ['b'] });
});

test('gather ignores ordinary Bee writes and filter settings', async () => {
  const definition = fastDefinition('gather-ignores-io', {
    gather: {
      kind: 'gather',
      reads: ['never-present'],
      writes: ['never-produced'],
      filter: { allow: ['message'], deny: [] },
      config: {
        types: {
          t: { match: { path: 'role', equals: 't' }, count: 1, reads: ['value'] },
        },
      },
    },
  });
  const { runtime, log } = setup(definition);

  await runtime.admit('gather', { role: 't', value: 5 });
  await runtime.settle();
  assert.deepEqual(runtime.snapshot().nodes['gather']?.lastOutput, { t: [5] });
  assert.deepEqual(failureMessages(log.entries, 'gather'), []);
});

test('count is exact: a third FIFO entry starts a new packet', async () => {
  const { runtime, rec } = setup(
    gatherDefinition(
      'gather-count-exact',
      {
        types: {
          a: { match: { path: 'role', equals: 'a' }, count: 2, reads: ['message'] },
          b: { match: { path: 'role', equals: 'b' }, count: 2, reads: ['message'] },
        },
      },
      { sink: true },
    ),
  );

  await runtime.admit('gather', { role: 'a', message: 'a1' });
  await runtime.admit('gather', { role: 'a', message: 'a2' });
  await runtime.admit('gather', { role: 'a', message: 'a3' });
  await runtime.settle();
  assert.equal(rec.calls.length, 0);
  const groups = runtime.snapshot().nodes['gather']?.gather?.groups ?? [];
  assert.equal(groups.length, 2);
  assert.deepEqual(groups[0]?.entries, { a: ['a1', 'a2'], b: [] });
  assert.deepEqual(groups[1]?.entries, { a: ['a3'], b: [] });

  await runtime.admit('gather', { role: 'a', message: 'a4' });
  await runtime.admit('gather', { role: 'b', message: 'b1' });
  await runtime.admit('gather', { role: 'b', message: 'b2' });
  await runtime.settle();
  assert.deepEqual(rec.calls[0]?.input, { a: ['a1', 'a2'], b: ['b1', 'b2'] });
  assert.equal(runtime.snapshot().rest, false);

  await runtime.admit('gather', { role: 'b', message: 'b3' });
  await runtime.admit('gather', { role: 'b', message: 'b4' });
  await runtime.settle();
  assert.deepEqual(rec.calls[1]?.input, { a: ['a3', 'a4'], b: ['b3', 'b4'] });
  assert.equal(runtime.snapshot().rest, true);
});
