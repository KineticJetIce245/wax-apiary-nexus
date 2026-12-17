import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import {
  FieldRestoreError,
  HoneyIncompatibleError,
  PheromoneRuntime,
  createMemoryLog,
  type CompositionDefinition,
  type PersistedField,
} from '../src/runtime/index.js';
import { HoneyStore } from '../src/storage/honey.js';
import {
  failureMessages,
  fastDefinition,
  recorder,
  runtimeOf,
} from './support/m19-runtime.js';

const NOW = Date.parse('2026-11-26T12:00:00.000Z');

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), 'wax-m19-gather-'));
}

function writeField(store: HoneyStore, value: unknown): void {
  mkdirSync(dirname(store.paths.field), { recursive: true });
  writeFileSync(store.paths.field, JSON.stringify(value));
}

function assembleDefinition(id = 'gather-persist'): CompositionDefinition {
  return fastDefinition(id, {
    gather: {
      kind: 'gather',
      config: {
        strategy: 'assemble',
        groupBy: 'topic',
        types: {
          a: { match: { path: 'role', equals: 'a' }, count: 1, reads: ['message'] },
          b: { match: { path: 'role', equals: 'b' }, count: 1, reads: ['message'] },
        },
      },
    },
  });
}

function batchDefinition(id = 'gather-batch-persist'): CompositionDefinition {
  return fastDefinition(id, {
    gather: {
      kind: 'gather',
      config: {
        strategy: 'batch',
        batch: { signal: { path: 'secrete', equals: true } },
        types: {
          t: { match: { path: 'role', equals: 't' }, reads: ['message'] },
        },
      },
    },
  });
}

function fieldOf(definition: CompositionDefinition, node: Record<string, unknown>): PersistedField {
  return {
    schemaVersion: 2,
    compositionId: definition.id,
    graphRevision: definition.graphRevision,
    rest: false,
    nodes: { gather: node },
  };
}

function hasOwnKeyDeep(value: unknown, key: string): boolean {
  if (Array.isArray(value)) {
    return value.some((item) => hasOwnKeyDeep(item, key));
  }
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  return Object.entries(value).some(
    ([name, child]) => name === key || hasOwnKeyDeep(child, key),
  );
}

function legacyTombstoneField(definition: CompositionDefinition): Record<string, unknown> {
  const legacyTombstones = [
    { key: 'closed', closedAt: new Date(NOW).toISOString() },
    { arbitrary: ['shape', 1, null] },
    'not-an-object',
  ];
  return {
    schemaVersion: 2,
    compositionId: definition.id,
    graphRevision: definition.graphRevision,
    rest: false,
    nodes: {
      gather: {
        gather: {
          strategy: 'assemble',
          groups: [{ key: 'open', entries: { a: ['a-open'], b: [] } }],
          tombstones: legacyTombstones,
        },
      },
    },
  };
}

function expectRestoreError(
  definition: CompositionDefinition,
  field: PersistedField,
  error: RegExp,
  label = 'restore',
): void {
  assert.throws(
    () =>
      PheromoneRuntime.restore(definition, field, {
        executeForager: recorder().executor,
        now: () => NOW,
      }),
    (thrown: unknown) => {
      assert.ok(thrown instanceof FieldRestoreError, label);
      assert.match(thrown.message, error, label);
      return true;
    },
  );
}

function expectMalformedGather(id: string, gather: unknown, error: RegExp): void {
  const store = HoneyStore.forComposition(tempRoot(), 'apiary', id);
  writeField(store, {
    schemaVersion: 2,
    compositionId: id,
    graphRevision: 'rev',
    rest: false,
    nodes: { gather: { gather } },
  });
  assert.throws(
    () => store.load(),
    (thrown: unknown) => {
      assert.ok(thrown instanceof HoneyIncompatibleError, id);
      assert.match(thrown.message, error, id);
      return true;
    },
  );
}

/** Completes one keyed packet on 'closed' and leaves one open packet on 'open'. */
async function packetState(definition: CompositionDefinition) {
  const log = createMemoryLog();
  const runtime = runtimeOf(definition, recorder().executor, { now: () => NOW, onLog: log.sink });
  await runtime.admit('gather', { role: 'a', topic: 'closed', message: 'a-closed' });
  await runtime.admit('gather', { role: 'b', topic: 'closed', message: 'b-closed' });
  await runtime.settle();
  await runtime.admit('gather', { role: 'a', topic: 'open', message: 'a-open' });
  await runtime.settle();
  return { runtime, log };
}

test('field.json v2 roundtrips an open assemble packet and writes no tombstones', async () => {
  const definition = assembleDefinition();
  const { runtime } = await packetState(definition);
  const saved = runtime.exportField();
  const savedGather = saved.nodes['gather']?.gather;
  assert.equal(savedGather?.strategy, 'assemble');
  assert.equal(savedGather?.groups.length, 1);
  assert.deepEqual(savedGather?.groups[0], {
    key: 'open',
    entries: { a: ['a-open'], b: [] },
  });
  assert.equal(Object.hasOwn(savedGather ?? {}, 'tombstones'), false);
  assert.equal(JSON.stringify(saved).includes('tombstones'), false);
  assert.equal(JSON.stringify(saved).includes('lastOutput'), false);

  const store = HoneyStore.forComposition(tempRoot(), 'apiary', 'gather-persist');
  store.save(saved);
  const loaded = store.load();
  assert.ok(loaded !== undefined);
  assert.deepEqual(loaded, saved);

  const log = createMemoryLog();
  const restored = PheromoneRuntime.restore(definition, loaded, {
    executeForager: recorder().executor,
    now: () => NOW,
    onLog: log.sink,
  });
  const snapshot = restored.runtime.snapshot();
  assert.equal(snapshot.rest, false);
  assert.deepEqual(snapshot.nodes['gather']?.gather, savedGather);

  // The restored open packet continues waiting for its missing type.
  await restored.runtime.admit('gather', { role: 'b', topic: 'open', message: 'b-open' });
  await restored.runtime.settle();
  assert.deepEqual(restored.runtime.snapshot().nodes['gather']?.lastOutput, {
    a: ['a-open'],
    b: ['b-open'],
  });
  assert.equal(restored.runtime.snapshot().rest, true);

  // The previously completed key has no tombstone and may open new work.
  await restored.runtime.admit('gather', { role: 'a', topic: 'closed', message: 'late-a' });
  await restored.runtime.admit('gather', { role: 'b', topic: 'closed', message: 'late-b' });
  await restored.runtime.settle();
  assert.deepEqual(restored.runtime.snapshot().nodes['gather']?.lastOutput, {
    a: ['late-a'],
    b: ['late-b'],
  });
  assert.deepEqual(failureMessages(log.entries, 'gather'), []);
});

test('restore resumes accumulated batch queues and a later signal flushes them', async () => {
  const definition = batchDefinition();
  const runtime = runtimeOf(definition, recorder().executor, { now: () => NOW });
  await runtime.admit('gather', { role: 't', message: 'one' });
  await runtime.admit('gather', { role: 't', message: 'two' });
  await runtime.settle();
  const saved = runtime.exportField();
  assert.deepEqual(saved.nodes['gather']?.gather?.batch, { t: ['one', 'two'] });
  assert.equal(saved.rest, false);
  assert.equal(JSON.stringify(saved).includes('tombstones'), false);

  const store = HoneyStore.forComposition(tempRoot(), 'apiary', 'gather-batch-persist');
  store.save(saved);
  const loaded = store.load();
  assert.ok(loaded !== undefined);

  const restored = PheromoneRuntime.restore(definition, loaded, {
    executeForager: recorder().executor,
    now: () => NOW,
  });
  assert.equal(restored.runtime.snapshot().rest, false);
  assert.deepEqual(restored.runtime.snapshot().nodes['gather']?.gather?.batch, {
    t: ['one', 'two'],
  });

  await restored.runtime.admit('gather', { secrete: true });
  await restored.runtime.settle();
  assert.deepEqual(restored.runtime.snapshot().nodes['gather']?.lastOutput, {
    t: ['one', 'two'],
  });
  assert.equal(restored.runtime.snapshot().rest, true);
  assert.equal(restored.runtime.exportField().nodes['gather']?.gather, undefined);
});

test('legacy v2 field.json tombstones load shape-tolerantly, are ignored and not re-exported', async () => {
  const definition = assembleDefinition('gather-legacy-tombstones');
  const store = HoneyStore.forComposition(tempRoot(), 'apiary', 'gather-legacy-tombstones');
  writeField(store, legacyTombstoneField(definition));
  const loaded = store.load();
  assert.ok(loaded !== undefined);
  assert.equal(hasOwnKeyDeep(loaded, 'tombstones'), false);

  const log = createMemoryLog();
  const restored = PheromoneRuntime.restore(definition, loaded, {
    executeForager: recorder().executor,
    now: () => NOW,
    onLog: log.sink,
  });
  const exportedOpen = restored.runtime.exportField();
  assert.equal(exportedOpen.nodes['gather']?.gather?.groups.length, 1);
  assert.equal(hasOwnKeyDeep(exportedOpen, 'tombstones'), false);
  await restored.runtime.admit('gather', { role: 'b', topic: 'open', message: 'b-open' });
  await restored.runtime.settle();
  assert.deepEqual(restored.runtime.snapshot().nodes['gather']?.lastOutput, {
    a: ['a-open'],
    b: ['b-open'],
  });
  // Legacy tombstones do not close 'closed': the key may open new work.
  await restored.runtime.admit('gather', { role: 'a', topic: 'closed', message: 'a-closed' });
  await restored.runtime.admit('gather', { role: 'b', topic: 'closed', message: 'b-closed' });
  await restored.runtime.settle();
  assert.deepEqual(restored.runtime.snapshot().nodes['gather']?.lastOutput, {
    a: ['a-closed'],
    b: ['b-closed'],
  });
  assert.deepEqual(failureMessages(log.entries, 'gather'), []);
  const exported = restored.runtime.exportField();
  assert.equal(exported.nodes['gather']?.gather, undefined);
  assert.equal(hasOwnKeyDeep(exported, 'tombstones'), false);
});

test('the retired tombstones field contents are ignored whatever their JSON shape', () => {
  const definition = assembleDefinition();
  const oddStore = HoneyStore.forComposition(tempRoot(), 'apiary', 'gather-legacy-odd');
  writeField(oddStore, {
    schemaVersion: 2,
    compositionId: 'gather-legacy-odd',
    graphRevision: definition.graphRevision,
    rest: false,
    nodes: {
      gather: {
        gather: { strategy: 'assemble', groups: [], tombstones: { legacy: true } },
      },
    },
  });
  const odd = oddStore.load();
  assert.ok(odd !== undefined);
  assert.equal(Object.hasOwn(odd.nodes['gather']?.gather ?? {}, 'tombstones'), false);
});

test('restore ignores legacy tombstones on batch state too', () => {
  const definition = batchDefinition('gather-legacy-batch');
  const store = HoneyStore.forComposition(tempRoot(), 'apiary', 'gather-legacy-batch');
  writeField(store, {
    schemaVersion: 2,
    compositionId: definition.id,
    graphRevision: definition.graphRevision,
    rest: false,
    nodes: {
      gather: {
        gather: {
          strategy: 'batch',
          groups: [],
          tombstones: [],
          batch: { t: ['one'] },
        },
      },
    },
  });
  const loaded = store.load();
  assert.ok(loaded !== undefined);
  const gather = loaded.nodes['gather']?.gather;
  assert.equal(Object.hasOwn(gather ?? {}, 'tombstones'), false);
  assert.deepEqual(gather?.batch, { t: ['one'] });
});

test('restore fails closed when the saved gather state contradicts its config', () => {
  const definition = assembleDefinition('gather-contradiction');
  const cases: readonly { readonly label: string; readonly state: unknown; readonly error: RegExp }[] = [
    {
      label: 'unknown type',
      state: { strategy: 'assemble', groups: [{ entries: { x: ['v'] } }] },
      error: /expected one queue per declared type/,
    },
    {
      label: 'strategy mismatch',
      state: { strategy: 'batch', groups: [], batch: { a: [], b: [] } },
      error: /does not match its config/,
    },
    {
      label: 'complete group',
      state: {
        strategy: 'assemble',
        groups: [{ key: 'k', entries: { a: ['x'], b: ['y'] } }],
      },
      error: /never persisted/,
    },
    {
      label: 'missing group key',
      state: { strategy: 'assemble', groups: [{ entries: { a: [], b: [] } }] },
      error: /without a key/,
    },
    {
      label: 'type beyond count',
      state: {
        strategy: 'assemble',
        groups: [{ key: 'k', entries: { a: ['x', 'y'], b: [] } }],
      },
      error: /2 entries exceed count 1/,
    },
  ];
  for (const entry of cases) {
    const field = fieldOf(definition, { gather: entry.state });
    expectRestoreError(definition, field, entry.error, entry.label);
  }
});

function restorePacketsDefinition(): CompositionDefinition {
  return fastDefinition('gather-restore-packets', {
    gather: {
      kind: 'gather',
      config: {
        strategy: 'assemble',
        groupBy: 'topic',
        assembleQueueMax: 2,
        types: {
          a: { match: { path: 'role', equals: 'a' }, count: 1, reads: ['message'] },
          b: { match: { path: 'role', equals: 'b' }, count: 1, reads: ['message'] },
        },
      },
    },
  });
}

test('restore bounds open assemble packets by assembleQueueMax', () => {
  const definition = restorePacketsDefinition();
  const over = fieldOf(definition, {
    gather: {
      strategy: 'assemble',
      groups: [
        { key: 'k1', entries: { a: ['x'], b: [] } },
        { key: 'k2', entries: { a: ['y'], b: [] } },
        { key: 'k3', entries: { a: ['z'], b: [] } },
      ],
    },
  });
  expectRestoreError(definition, over, /3 incomplete packets, over assembleQueueMax 2/);
});

test('restore accepts duplicate packet keys within the bound and completes FIFO', async () => {
  const definition = restorePacketsDefinition();
  const duplicate = fieldOf(definition, {
    gather: {
      strategy: 'assemble',
      groups: [
        { key: 'k1', entries: { a: ['x'], b: [] } },
        { key: 'k1', entries: { a: ['y'], b: [] } },
      ],
    },
  });
  const restored = PheromoneRuntime.restore(definition, duplicate, {
    executeForager: recorder().executor,
    now: () => NOW,
  });
  let snapshot = restored.runtime.snapshot();
  assert.equal(snapshot.rest, false);
  assert.deepEqual(
    snapshot.nodes['gather']?.gather?.groups.map((group) => group.key),
    ['k1', 'k1'],
  );

  await restored.runtime.admit('gather', { role: 'b', topic: 'k1', message: 'b1' });
  await restored.runtime.settle();
  assert.deepEqual(restored.runtime.snapshot().nodes['gather']?.lastOutput, {
    a: ['x'],
    b: ['b1'],
  });
  snapshot = restored.runtime.snapshot();
  assert.equal(snapshot.rest, false);
  assert.deepEqual(snapshot.nodes['gather']?.gather?.groups, [
    { key: 'k1', entries: { a: ['y'], b: [] } },
  ]);

  await restored.runtime.admit('gather', { role: 'b', topic: 'k1', message: 'b2' });
  await restored.runtime.settle();
  assert.deepEqual(restored.runtime.snapshot().nodes['gather']?.lastOutput, {
    a: ['y'],
    b: ['b2'],
  });
  assert.equal(restored.runtime.snapshot().rest, true);
});

test('restore accepts multiple unkeyed packets and rejects keys without groupBy', () => {
  const unkeyed = fastDefinition('gather-restore-unkeyed', {
    gather: {
      kind: 'gather',
      config: {
        strategy: 'assemble',
        assembleQueueMax: 3,
        types: {
          a: { match: { path: 'role', equals: 'a' }, count: 1, reads: ['message'] },
          b: { match: { path: 'role', equals: 'b' }, count: 1, reads: ['message'] },
        },
      },
    },
  });
  const multiple = fieldOf(unkeyed, {
    gather: {
      strategy: 'assemble',
      groups: [
        { entries: { a: ['x'], b: [] } },
        { entries: { a: ['y'], b: [] } },
      ],
    },
  });
  const restored = PheromoneRuntime.restore(unkeyed, multiple, {
    executeForager: recorder().executor,
    now: () => NOW,
  });
  const snapshot = restored.runtime.snapshot();
  assert.equal(snapshot.rest, false);
  assert.equal(snapshot.nodes['gather']?.gather?.groups.length, 2);
  assert.equal(snapshot.nodes['gather']?.gather?.groups[0]?.key, undefined);

  const keyed = fieldOf(unkeyed, {
    gather: {
      strategy: 'assemble',
      groups: [{ key: 'k', entries: { a: ['x'], b: [] } }],
    },
  });
  expectRestoreError(unkeyed, keyed, /keyed groups but its config has no groupBy/);
});

test('restore keeps the batch per-type queue bound', () => {
  const definition = fastDefinition('gather-restore-batch-max', {
    gather: {
      kind: 'gather',
      config: {
        strategy: 'batch',
        batch: { signal: { path: 'secrete', equals: true } },
        typeQueueMax: 1,
        types: {
          default: {},
          t: { match: { path: 'role', equals: 't' }, reads: ['message'] },
        },
      },
    },
  });
  const over = fieldOf(definition, {
    gather: {
      strategy: 'batch',
      groups: [],
      batch: { default: [{ message: 'a' }, { message: 'b' }], t: [] },
    },
  });
  expectRestoreError(definition, over, /2 entries exceed typeQueueMax 1/);
});

test('restore fails closed for an active gather and for gather state on another kind', () => {
  const definition = assembleDefinition('gather-contradiction-kind');
  expectRestoreError(
    definition,
    fieldOf(definition, {
      active: { value: { role: 'a', topic: 'open', message: 'x' } },
    }),
    /never replayed/,
    'active gather',
  );

  const forager = fastDefinition('gather-non-gather', {
    start: { kind: 'forager', config: { connection: 'fake', prompt: 'p' } },
  });
  const nonGather: PersistedField = {
    schemaVersion: 2,
    compositionId: forager.id,
    graphRevision: forager.graphRevision,
    rest: false,
    nodes: { start: { gather: { strategy: 'assemble', groups: [] } } },
  };
  expectRestoreError(forager, nonGather, /non-gather node/, 'gather on a forager');
});

test('field.json v2 rejects malformed gather state instead of dropping it', () => {
  expectMalformedGather(
    'gather-bad-extra',
    { strategy: 'assemble', groups: [], extra: true },
    /unknown field 'extra'/,
  );
  expectMalformedGather(
    'gather-bad-strategy',
    { strategy: 'join', groups: [] },
    /expected 'assemble' or 'batch'/,
  );
  expectMalformedGather(
    'gather-bad-entries',
    { strategy: 'assemble', groups: [{ entries: { a: 'nope' } }] },
    /expected an entry array/,
  );
  expectMalformedGather(
    'gather-bad-batch',
    { strategy: 'batch' },
    /expected a type -> entry-array object/,
  );
  expectMalformedGather(
    'gather-bad-truncated',
    { strategy: 'assemble' },
    /expected an array of groups/,
  );
  expectMalformedGather(
    'gather-bad-batch-groups',
    { strategy: 'batch', groups: [{ entries: { t: [] } }], batch: { t: [] } },
    /cannot carry groups/,
  );
});

test('snapshot exposes a frozen, independent gather view without tombstones', async () => {
  const definition = assembleDefinition('gather-snapshot');
  const runtime = runtimeOf(definition, recorder().executor, { now: () => NOW });
  await runtime.admit('gather', { role: 'a', topic: 'open', message: 'a' });
  await runtime.settle();

  const snapshot = runtime.snapshot();
  const gather = snapshot.nodes['gather']?.gather;
  assert.ok(gather !== undefined);
  assert.equal(Object.hasOwn(gather, 'tombstones'), false);
  assert.equal(Object.isFrozen(gather), true);
  assert.equal(Object.isFrozen(gather.groups), true);
  assert.equal(Object.isFrozen(gather.groups[0]?.entries), true);

  await runtime.admit('gather', { role: 'b', topic: 'open', message: 'b' });
  await runtime.settle();
  assert.equal(gather.groups.length, 1);
  assert.equal(snapshot.rest, false);
  assert.equal(runtime.snapshot().nodes['gather']?.gather?.groups.length, 0);
  assert.equal(runtime.snapshot().rest, true);
});
