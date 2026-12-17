import assert from 'node:assert/strict';
import test from 'node:test';

import { createMemoryLog, type CompositionDefinition } from '../src/runtime/index.js';
import {
  failureMessages,
  gatherDefinition,
  recorder,
  runtimeOf,
} from './support/m19-runtime.js';

const SIGNAL = { path: 'secrete', equals: true };

function setup(definition: CompositionDefinition) {
  const log = createMemoryLog();
  const rec = recorder();
  const runtime = runtimeOf(definition, rec.executor, { onLog: log.sink });
  return { runtime, rec, log };
}

function batchDefinition(
  id: string,
  types: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): CompositionDefinition {
  return gatherDefinition(id, {
    strategy: 'batch',
    batch: { signal: SIGNAL },
    types,
    ...extra,
  });
}

test('assemble ordinary types fill missing reads from fallback while present paths win, including null', async () => {
  const definition = gatherDefinition('gather-fallback-assemble', {
    types: {
      t: {
        match: { path: 'role', equals: 't' },
        count: 2,
        reads: ['message', 'meta.score'],
        fallback: { message: 'fallback-message', 'meta.score': null },
      },
    },
  });
  const { runtime, log } = setup(definition);

  await runtime.admit('gather', { role: 't' });
  await runtime.admit('gather', { role: 't', message: 'real', meta: { score: 0 } });
  await runtime.settle();

  assert.deepEqual(runtime.snapshot().nodes['gather']?.lastOutput, {
    t: [
      { message: 'fallback-message', meta: { score: null } },
      { message: 'real', meta: { score: 0 } },
    ],
  });
  assert.deepEqual(failureMessages(log.entries, 'gather'), []);
  assert.equal(runtime.snapshot().rest, true);
});

test('a single read fallback yields a scalar and an empty reads list still yields {}', async () => {
  const scalar = setup(
    gatherDefinition('gather-fallback-scalar', {
      types: {
        s: {
          match: { path: 'role', equals: 's' },
          count: 1,
          reads: ['value'],
          fallback: { value: null },
        },
      },
    }),
  );
  await scalar.runtime.admit('gather', { role: 's' });
  await scalar.runtime.settle();
  assert.deepEqual(scalar.runtime.snapshot().nodes['gather']?.lastOutput, { s: [null] });
  assert.deepEqual(failureMessages(scalar.log.entries, 'gather'), []);

  const empty = setup(
    gatherDefinition('gather-fallback-empty-reads', {
      types: {
        e: {
          match: { path: 'role', equals: 'e' },
          count: 1,
          reads: [],
          fallback: { message: 'unused' },
        },
      },
    }),
  );
  await empty.runtime.admit('gather', { role: 'e' });
  await empty.runtime.settle();
  assert.deepEqual(empty.runtime.snapshot().nodes['gather']?.lastOutput, { e: [{}] });
  assert.deepEqual(failureMessages(empty.log.entries, 'gather'), []);
});

test('a missing read path with no matching fallback key remains a typed drop', async () => {
  const { runtime, log } = setup(
    gatherDefinition('gather-fallback-other-key', {
      types: {
        t: {
          match: { path: 'role', equals: 't' },
          count: 1,
          reads: ['message'],
          fallback: { other: 'not-the-read' },
        },
      },
    }),
  );

  await runtime.admit('gather', { role: 't' });
  await runtime.settle();
  assert.deepEqual(failureMessages(log.entries, 'gather'), ['gather-input']);
  assert.equal(runtime.snapshot().nodes['gather']?.lastOutput, undefined);
  assert.equal(runtime.snapshot().rest, true);
});

test('assemble default-only is a packetizer of whole Values until the default count is reached', async () => {
  const definition = gatherDefinition('gather-default-only-assemble', {
    types: { default: { count: 2 } },
  });
  const { runtime, log } = setup(definition);
  const first = { message: 'one', nested: { values: [1, 2] } };
  const second = { anything: true, count: 0 };

  await runtime.admit('gather', first);
  await runtime.settle();
  assert.equal(runtime.snapshot().nodes['gather']?.lastOutput, undefined);
  assert.equal(runtime.snapshot().rest, false);

  await runtime.admit('gather', second);
  await runtime.settle();
  assert.deepEqual(runtime.snapshot().nodes['gather']?.lastOutput, {
    default: [first, second],
  });
  assert.deepEqual(Object.keys(runtime.snapshot().nodes['gather']?.lastOutput ?? {}), ['default']);
  assert.deepEqual(failureMessages(log.entries, 'gather'), []);
  assert.equal(runtime.snapshot().rest, true);
});

test('assemble ordinary types plus default emits in declaration order without waiting for the default slot', async () => {
  const definition = gatherDefinition('gather-mixed-default', {
    types: {
      default: { count: 2 },
      a: { match: { path: 'role', equals: 'a' }, count: 1, reads: ['message'] },
      b: { match: { path: 'role', equals: 'b' }, count: 1, reads: ['message'] },
    },
  });
  const { runtime, log } = setup(definition);
  const unmatched = { tag: 'u', nested: { n: 1 }, message: 'keep-whole' };

  await runtime.admit('gather', unmatched);
  await runtime.admit('gather', { role: 'a', message: 'a' });
  await runtime.settle();
  assert.equal(runtime.snapshot().nodes['gather']?.lastOutput, undefined);

  await runtime.admit('gather', { role: 'b', message: 'b' });
  await runtime.settle();
  const output = runtime.snapshot().nodes['gather']?.lastOutput;
  assert.deepEqual(output, {
    default: [unmatched],
    a: ['a'],
    b: ['b'],
  });
  assert.deepEqual(Object.keys(output ?? {}), ['default', 'a', 'b']);
  assert.deepEqual(failureMessages(log.entries, 'gather'), []);

  const ordinaryOnly = setup(
    gatherDefinition('gather-optional-default', {
      types: {
        a: { match: { path: 'role', equals: 'a' }, count: 1, reads: ['message'] },
        default: { count: 1 },
      },
    }),
  );
  await ordinaryOnly.runtime.admit('gather', { role: 'a', message: 'a' });
  await ordinaryOnly.runtime.settle();
  assert.deepEqual(ordinaryOnly.runtime.snapshot().nodes['gather']?.lastOutput, {
    a: ['a'],
    default: [],
  });
  assert.deepEqual(failureMessages(ordinaryOnly.log.entries, 'gather'), []);
});

test('batch default-only packages every non-signal input as a whole Value', async () => {
  const { runtime, log } = setup(batchDefinition('batch-default-only', { default: {} }));
  const first = { message: 'one', extra: { x: 1 } };
  const second = { message: 'two' };

  await runtime.admit('gather', first);
  await runtime.admit('gather', second);
  await runtime.settle();
  assert.equal(runtime.snapshot().rest, false);
  assert.equal(failureMessages(log.entries, 'gather').length, 0);

  await runtime.admit('gather', { secrete: true, message: 'signal-body' });
  await runtime.settle();
  assert.deepEqual(runtime.snapshot().nodes['gather']?.lastOutput, {
    default: [first, second],
  });
  assert.equal(runtime.snapshot().rest, true);

  await runtime.admit('gather', { secrete: true });
  await runtime.settle();
  assert.deepEqual(runtime.snapshot().nodes['gather']?.lastOutput, { default: [] });
});

test('batch ordinary types and default keep declaration order, first-hit matching and fallback projection', async () => {
  const definition = batchDefinition('batch-mixed-default', {
    default: {},
    b: {
      match: { path: 'role', equals: 'b' },
      reads: ['message', 'meta.score'],
      fallback: { message: 'b-default', 'meta.score': null },
    },
    a: { match: { path: 'role', exists: true }, reads: ['message'] },
  });
  const { runtime, log } = setup(definition);

  await runtime.admit('gather', { role: 'b' });
  await runtime.admit('gather', { role: 'a', message: 'hi' });
  await runtime.admit('gather', { message: 'loose', extra: [1, 2] });
  await runtime.settle();
  await runtime.admit('gather', { secrete: true });
  await runtime.settle();

  const output = runtime.snapshot().nodes['gather']?.lastOutput;
  assert.deepEqual(output, {
    default: [{ message: 'loose', extra: [1, 2] }],
    b: [{ message: 'b-default', meta: { score: null } }],
    a: ['hi'],
  });
  assert.deepEqual(Object.keys(output ?? {}), ['default', 'b', 'a']);
  assert.deepEqual(failureMessages(log.entries, 'gather'), []);
});

test('batch projects ordinary entries with fallback', async () => {
  const { runtime, log } = setup(
    batchDefinition('batch-fallback', {
      t: {
        match: { path: 'role', equals: 't' },
        reads: ['message', 'meta.score'],
        fallback: { message: 'fallback', 'meta.score': null },
      },
    }),
  );

  await runtime.admit('gather', { role: 't' });
  await runtime.admit('gather', { role: 't', message: 'real', meta: { score: 3 } });
  await runtime.settle();
  await runtime.admit('gather', { secrete: true });
  await runtime.settle();
  assert.deepEqual(runtime.snapshot().nodes['gather']?.lastOutput, {
    t: [
      { message: 'fallback', meta: { score: null } },
      { message: 'real', meta: { score: 3 } },
    ],
  });
  assert.deepEqual(failureMessages(log.entries, 'gather'), []);
});
