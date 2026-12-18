import assert from 'node:assert/strict';
import test from 'node:test';

import {
  fromCompositionDefinition,
  toCompositionDefinition,
} from '../src/live-hive/live-hive-codec.js';
import type { LiveHive } from '../src/live-hive/types.js';
import { parseLiveHive } from '../src/live-hive/validation.js';
import { simpleLiveHive } from './support/live-hive-fixtures.js';

interface PacingOptions {
  readonly runtime?: LiveHive['runtime'];
  readonly startMinIntervalMs?: number;
}

function pacedCounterLive(options: PacingOptions = {}): LiveHive {
  return {
    schemaVersion: 1,
    liveId: 'paced-counter',
    ...(options.runtime === undefined ? {} : { runtime: options.runtime }),
    bees: {
      start: {
        kind: 'forager',
        config: { connection: 'codex', prompt: 'start' },
        outgoing: ['to-count'],
        ...(options.startMinIntervalMs === undefined
          ? {}
          : { minIntervalMs: options.startMinIntervalMs }),
      },
      count: {
        kind: 'counter',
        config: { max: 2 },
        outgoing: ['again', 'done'],
      },
      finish: {
        kind: 'forager',
        config: { connection: 'codex', prompt: 'finish' },
        outgoing: [],
      },
    },
    beelines: {
      'to-count': { fromBee: 'start', toBee: 'count' },
      again: { fromBee: 'count', toBee: 'finish', when: 'continue' },
      done: { fromBee: 'count', toBee: 'finish', when: 'done' },
    },
    bindings: {},
  };
}

test('maps counter config/edges, per-Bee pacing and runtime defaults both directions', () => {
  const source = pacedCounterLive({
    runtime: { minIntervalMs: 250, queueMax: 64 },
    startMinIntervalMs: 25,
  });
  const composition = toCompositionDefinition(source);

  assert.equal(composition.defaults.minIntervalMs, 250);
  assert.equal(composition.defaults.queueMax, 64);
  assert.equal(composition.defaults.queueTtlMs, 604_800_000);
  assert.equal(composition.nodes.get('start')?.minIntervalMs, 25);
  assert.equal(composition.nodes.get('count')?.minIntervalMs, 250);
  assert.equal(composition.nodes.get('finish')?.minIntervalMs, 250);
  const count = composition.nodes.get('count');
  assert.ok(count !== undefined && count.kind === 'counter');
  assert.deepEqual(count.config, { max: 2, step: 1 });
  assert.deepEqual(composition.edges, [
    { id: 'to-count', from: 'start', to: 'count' },
    { id: 'again', from: 'count', to: 'finish', when: 'continue' },
    { id: 'done', from: 'count', to: 'finish', when: 'done' },
  ]);
  assert.match(composition.graphRevision, /^[0-9a-f]{12}$/);

  const imported = fromCompositionDefinition(composition);
  assert.equal(imported.liveId, source.liveId);
  assert.deepEqual(imported.runtime, { minIntervalMs: 250, queueMax: 64 });
  assert.equal(imported.bees['start']?.minIntervalMs, 25);
  assert.equal(imported.bees['count']?.minIntervalMs, undefined);
  assert.equal(imported.bees['finish']?.minIntervalMs, undefined);
  assert.equal(imported.bees['count']?.kind, 'counter');
  assert.deepEqual(imported.bees['count']?.config, { max: 2, step: 1 });
  assert.deepEqual(imported.bees['count']?.outgoing, ['again', 'done']);
  assert.deepEqual(imported.beelines['again'], {
    fromBee: 'count',
    toBee: 'finish',
    when: 'continue',
  });
  assert.deepEqual(imported.beelines['done'], {
    fromBee: 'count',
    toBee: 'finish',
    when: 'done',
  });
  const wire = JSON.parse(JSON.stringify(imported)) as unknown;
  assert.deepEqual(parseLiveHive(wire), imported);
  assert.equal(
    toCompositionDefinition(imported).graphRevision,
    composition.graphRevision,
  );
});

test('round-trips default and partial runtime defaults without pinning inherited pacing', () => {
  const defaultComposition = toCompositionDefinition(simpleLiveHive());
  assert.equal(defaultComposition.defaults.minIntervalMs, 500);
  assert.equal(defaultComposition.defaults.queueMax, 1024);
  assert.equal(defaultComposition.nodes.get('draft')?.minIntervalMs, 500);
  const defaultImported = fromCompositionDefinition(defaultComposition);
  assert.equal(defaultImported.runtime, undefined);
  assert.equal(defaultImported.bees['draft']?.minIntervalMs, undefined);
  assert.equal(defaultImported.bees['done']?.minIntervalMs, undefined);
  assert.deepEqual(
    parseLiveHive(JSON.parse(JSON.stringify(defaultImported))),
    defaultImported,
  );
  assert.equal(
    toCompositionDefinition(defaultImported).graphRevision,
    defaultComposition.graphRevision,
  );

  const partialComposition = toCompositionDefinition(
    pacedCounterLive({ runtime: { queueMax: 7 } }),
  );
  assert.equal(partialComposition.defaults.minIntervalMs, 500);
  assert.equal(partialComposition.defaults.queueMax, 7);
  const partialImported = fromCompositionDefinition(partialComposition);
  assert.deepEqual(partialImported.runtime, { queueMax: 7 });
  assert.equal(
    toCompositionDefinition(partialImported).graphRevision,
    partialComposition.graphRevision,
  );
});

test('graphRevision is deterministic and tracks runtime defaults and per-Bee pacing', () => {
  const options: PacingOptions = {
    runtime: { minIntervalMs: 250, queueMax: 64 },
    startMinIntervalMs: 25,
  };
  const first = toCompositionDefinition(pacedCounterLive(options));
  assert.equal(
    toCompositionDefinition(pacedCounterLive(options)).graphRevision,
    first.graphRevision,
  );
  const changedMin = toCompositionDefinition(
    pacedCounterLive({
      runtime: { minIntervalMs: 251, queueMax: 64 },
      startMinIntervalMs: 25,
    }),
  );
  const changedQueue = toCompositionDefinition(
    pacedCounterLive({
      runtime: { minIntervalMs: 250, queueMax: 65 },
      startMinIntervalMs: 25,
    }),
  );
  const changedBee = toCompositionDefinition(
    pacedCounterLive({
      runtime: { minIntervalMs: 250, queueMax: 64 },
      startMinIntervalMs: 26,
    }),
  );
  assert.notEqual(changedMin.graphRevision, first.graphRevision);
  assert.notEqual(changedQueue.graphRevision, first.graphRevision);
  assert.notEqual(changedBee.graphRevision, first.graphRevision);

  const base = pacedCounterLive(options);
  const count = base.bees['count'];
  assert.ok(count !== undefined);
  const changedCounter = toCompositionDefinition({
    ...base,
    bees: { ...base.bees, count: { ...count, config: { max: 3 } } },
  });
  assert.notEqual(changedCounter.graphRevision, first.graphRevision);
});
