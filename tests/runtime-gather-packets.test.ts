import assert from 'node:assert/strict';
import test from 'node:test';

import { createMemoryLog, type CompositionDefinition } from '../src/runtime/index.js';
import {
  failureMessages,
  gatherDefinition,
  recorder,
  runtimeOf,
} from './support/m19-runtime.js';

function setup(definition: CompositionDefinition) {
  const log = createMemoryLog();
  const rec = recorder();
  const runtime = runtimeOf(definition, rec.executor, { onLog: log.sink });
  return { runtime, rec, log };
}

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

test('a full keyed slot opens another packet for the same key and completes FIFO', async () => {
  const { runtime, log } = setup(
    gatherDefinition(
      'gather-same-key-packets',
      { groupBy: 'topic', types: { a: TYPE_A, b: TYPE_B } },
      { sink: true },
    ),
  );

  await runtime.admit('gather', { role: 'a', topic: 'k', message: 'a1' });
  await runtime.admit('gather', { role: 'a', topic: 'k', message: 'a2' });
  await runtime.settle();

  let gather = runtime.snapshot().nodes['gather']?.gather;
  assert.equal(runtime.snapshot().nodes['gather']?.lastOutput, undefined);
  assert.equal(runtime.snapshot().rest, false);
  assert.deepEqual(gather?.groups, [
    { key: 'k', entries: { a: ['a1'], b: [] } },
    { key: 'k', entries: { a: ['a2'], b: [] } },
  ]);

  await runtime.admit('gather', { role: 'b', topic: 'k', message: 'b1' });
  await runtime.settle();
  assert.deepEqual(runtime.snapshot().nodes['gather']?.lastOutput, {
    a: ['a1'],
    b: ['b1'],
  });
  gather = runtime.snapshot().nodes['gather']?.gather;
  assert.deepEqual(gather?.groups, [{ key: 'k', entries: { a: ['a2'], b: [] } }]);
  assert.equal(runtime.snapshot().rest, false);

  await runtime.admit('gather', { role: 'b', topic: 'k', message: 'b2' });
  await runtime.settle();
  assert.deepEqual(runtime.snapshot().nodes['gather']?.lastOutput, {
    a: ['a2'],
    b: ['b2'],
  });
  assert.equal(runtime.snapshot().nodes['gather']?.gather?.groups.length, 0);
  assert.equal(runtime.snapshot().rest, true);
  assert.deepEqual(failureMessages(log.entries, 'gather'), []);
});

test('assembleQueueMax rejects only inputs that need a new packet', async () => {
  const { runtime, log } = setup(
    gatherDefinition('gather-packet-bound', {
      groupBy: 'topic',
      assembleQueueMax: 2,
      types: {
        a: { match: { path: 'role', equals: 'a' }, count: 2, reads: ['message'] },
        b: TYPE_B,
      },
    }),
  );
  await runtime.admit('gather', { role: 'a', topic: 'k1', message: 'a1' });
  await runtime.admit('gather', { role: 'a', topic: 'k1', message: 'a2' });
  await runtime.admit('gather', { role: 'a', topic: 'k1', message: 'a3' });
  // a4 fills packet 1's remaining a slot even though the bound is reached.
  await runtime.admit('gather', { role: 'a', topic: 'k1', message: 'a4' });
  await runtime.settle();
  assert.equal(runtime.snapshot().nodes['gather']?.gather?.groups.length, 2);
  assert.equal(failureMessages(log.entries, 'gather').length, 0);
  // A fifth a needs a third packet, which is over the bound: typed drop.
  await runtime.admit('gather', { role: 'a', topic: 'k1', message: 'a5' });
  await runtime.settle();
  assert.deepEqual(failureMessages(log.entries, 'gather'), ['gather-input']);
  assert.deepEqual(runtime.snapshot().nodes['gather']?.gather?.groups, [
    { key: 'k1', entries: { a: ['a1', 'a2'], b: [] } },
    { key: 'k1', entries: { a: ['a3', 'a4'], b: [] } },
  ]);
  assert.equal(runtime.snapshot().rest, false);
  // b lands in the oldest packet with room; packet count does not increase.
  await runtime.admit('gather', { role: 'b', topic: 'k1', message: 'b1' });
  await runtime.settle();
  assert.deepEqual(runtime.snapshot().nodes['gather']?.lastOutput, {
    a: ['a1', 'a2'],
    b: ['b1'],
  });
  assert.equal(runtime.snapshot().nodes['gather']?.gather?.groups.length, 1);
  assert.equal(failureMessages(log.entries, 'gather').length, 1);
  // The remaining packet completes with its existing a entries.
  await runtime.admit('gather', { role: 'b', topic: 'k1', message: 'b2' });
  await runtime.settle();
  assert.deepEqual(runtime.snapshot().nodes['gather']?.lastOutput, {
    a: ['a3', 'a4'],
    b: ['b2'],
  });
  assert.equal(runtime.snapshot().nodes['gather']?.gather?.groups.length, 0);
  assert.equal(failureMessages(log.entries, 'gather').length, 1);
  assert.equal(runtime.snapshot().rest, true);
});

test('default creates packets, emits empty and partial arrays, and does not hold ordinary emission', async () => {
  const { runtime, log } = setup(
    gatherDefinition('gather-default-packets', {
      types: {
        a: TYPE_A,
        b: TYPE_B,
        default: { count: 2 },
      },
    }),
  );

  await runtime.admit('gather', { role: 'a', message: 'a-only' });
  await runtime.admit('gather', { role: 'b', message: 'b-only' });
  await runtime.settle();
  assert.deepEqual(runtime.snapshot().nodes['gather']?.lastOutput, {
    a: ['a-only'],
    b: ['b-only'],
    default: [],
  });
  assert.equal(runtime.snapshot().rest, true);

  // A default arrival starts the next packet; a partial default is emitted.
  const unmatched = { tag: 'loose', nested: { keep: true } };
  await runtime.admit('gather', unmatched);
  await runtime.settle();
  assert.deepEqual(runtime.snapshot().nodes['gather']?.lastOutput, {
    a: ['a-only'],
    b: ['b-only'],
    default: [],
  });
  let gather = runtime.snapshot().nodes['gather']?.gather;
  assert.deepEqual(gather?.groups, [
    { entries: { a: [], b: [], default: [unmatched] } },
  ]);
  assert.equal(runtime.snapshot().rest, false);

  await runtime.admit('gather', { role: 'a', message: 'a2' });
  await runtime.admit('gather', { role: 'b', message: 'b2' });
  await runtime.settle();
  const output = runtime.snapshot().nodes['gather']?.lastOutput;
  assert.deepEqual(output, {
    a: ['a2'],
    b: ['b2'],
    default: [unmatched],
  });
  assert.deepEqual(Object.keys(output ?? {}), ['a', 'b', 'default']);
  assert.equal(runtime.snapshot().rest, true);
  assert.deepEqual(failureMessages(log.entries, 'gather'), []);
});

test('a full default slot opens a new packet with ordinary types present', async () => {
  const mixed = setup(
    gatherDefinition('gather-default-overflow', {
      types: {
        default: { count: 1 },
        a: TYPE_A,
        b: TYPE_B,
      },
    }),
  );

  await mixed.runtime.admit('gather', { tag: 'd1' });
  await mixed.runtime.admit('gather', { tag: 'd2' });
  await mixed.runtime.settle();
  assert.deepEqual(mixed.runtime.snapshot().nodes['gather']?.gather?.groups, [
    { entries: { default: [{ tag: 'd1' }], a: [], b: [] } },
    { entries: { default: [{ tag: 'd2' }], a: [], b: [] } },
  ]);
  assert.equal(mixed.runtime.snapshot().rest, false);

  await mixed.runtime.admit('gather', { role: 'a', message: 'a1' });
  await mixed.runtime.admit('gather', { role: 'b', message: 'b1' });
  await mixed.runtime.settle();
  assert.deepEqual(mixed.runtime.snapshot().nodes['gather']?.lastOutput, {
    default: [{ tag: 'd1' }],
    a: ['a1'],
    b: ['b1'],
  });
  assert.equal(mixed.runtime.snapshot().nodes['gather']?.gather?.groups.length, 1);
  assert.equal(mixed.runtime.snapshot().rest, false);

  await mixed.runtime.admit('gather', { role: 'a', message: 'a2' });
  await mixed.runtime.admit('gather', { role: 'b', message: 'b2' });
  await mixed.runtime.settle();
  assert.deepEqual(mixed.runtime.snapshot().nodes['gather']?.lastOutput, {
    default: [{ tag: 'd2' }],
    a: ['a2'],
    b: ['b2'],
  });
  assert.equal(mixed.runtime.snapshot().rest, true);
  assert.deepEqual(failureMessages(mixed.log.entries, 'gather'), []);
});

test('default-only assemble packetizes and reopens after emission', async () => {
  const pure = setup(
    gatherDefinition('gather-default-only-reopen', { types: { default: { count: 2 } } }),
  );
  await pure.runtime.admit('gather', { message: 'one' });
  await pure.runtime.admit('gather', { message: 'two' });
  await pure.runtime.settle();
  assert.deepEqual(pure.runtime.snapshot().nodes['gather']?.lastOutput, {
    default: [{ message: 'one' }, { message: 'two' }],
  });
  assert.equal(pure.runtime.snapshot().rest, true);

  await pure.runtime.admit('gather', { message: 'three' });
  await pure.runtime.settle();
  assert.deepEqual(pure.runtime.snapshot().nodes['gather']?.gather?.groups, [
    { entries: { default: [{ message: 'three' }] } },
  ]);
  assert.equal(pure.runtime.snapshot().rest, false);
});
