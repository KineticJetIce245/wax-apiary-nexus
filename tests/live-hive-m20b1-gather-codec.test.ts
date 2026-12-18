import assert from 'node:assert/strict';
import test from 'node:test';

import {
  fromCompositionDefinition,
  toCompositionDefinition,
} from '../src/live-hive/live-hive-codec.js';
import type { LiveHive } from '../src/live-hive/types.js';
import { LiveHiveValidationError, parseLiveHive } from '../src/live-hive/validation.js';
import { spreadLiveHive } from './support/live-hive-fixtures.js';

const SIGNAL = { path: 'secrete', equals: true };

function withGatherConfig(config: Readonly<Record<string, unknown>>): LiveHive {
  const live = spreadLiveHive();
  return {
    ...live,
    bees: {
      ...live.bees,
      gather: { ...live.bees['gather']!, config },
    },
  };
}

function validationError(live: LiveHive): string {
  try {
    parseLiveHive(live);
  } catch (error) {
    assert.ok(error instanceof LiveHiveValidationError);
    return error.issues.join('\n');
  }
  assert.fail('expected the live object to be rejected');
}

test('default-only gather configs round-trip as { count } for assemble and {} for batch', () => {
  const assemble = toCompositionDefinition(
    withGatherConfig({ types: { default: { count: 2 } } }),
  );
  const assembleNode = assemble.nodes.get('gather');
  assert.ok(assembleNode !== undefined && assembleNode.kind === 'gather');
  assert.deepEqual(assembleNode.config, {
    strategy: 'assemble',
    assembleQueueMax: 256,
    types: { default: { kind: 'default', count: 2 } },
  });
  const importedAssemble = fromCompositionDefinition(assemble);
  assert.deepEqual(importedAssemble.bees['gather']?.config, {
    strategy: 'assemble',
    assembleQueueMax: 256,
    types: { default: { count: 2 } },
  });
  assert.equal(
    toCompositionDefinition(importedAssemble).graphRevision,
    assemble.graphRevision,
  );

  const batch = toCompositionDefinition(
    withGatherConfig({
      strategy: 'batch',
      batch: { signal: SIGNAL },
      types: { default: {} },
    }),
  );
  const batchNode = batch.nodes.get('gather');
  assert.ok(batchNode !== undefined && batchNode.kind === 'gather');
  assert.deepEqual(batchNode.config, {
    strategy: 'batch',
    batch: { signal: SIGNAL },
    typeQueueMax: 256,
    types: { default: { kind: 'default' } },
  });
  const importedBatch = fromCompositionDefinition(batch);
  assert.deepEqual(importedBatch.bees['gather']?.config, {
    strategy: 'batch',
    batch: { signal: SIGNAL },
    typeQueueMax: 256,
    types: { default: {} },
  });
  assert.equal(toCompositionDefinition(importedBatch).graphRevision, batch.graphRevision);
});

test('assemble codec emits assembleQueueMax and only defined fallbacks, preserving declaration order', () => {
  const config = {
    assembleQueueMax: 5,
    types: {
      default: { count: 1 },
      left: { match: { path: 'side', equals: 'left' }, count: 1, reads: [] },
      right: {
        match: { path: 'side', equals: 'right' },
        count: 2,
        reads: ['message', 'meta.score'],
        fallback: { message: 'none', 'meta.score': null },
      },
    },
  };
  const composition = toCompositionDefinition(withGatherConfig(config));
  const gather = composition.nodes.get('gather');
  assert.ok(gather !== undefined && gather.kind === 'gather');
  assert.deepEqual(gather.config, {
    strategy: 'assemble',
    assembleQueueMax: 5,
    types: {
      default: { kind: 'default', count: 1 },
      left: { kind: 'ordinary', match: { path: 'side', equals: 'left' }, count: 1, reads: [] },
      right: {
        kind: 'ordinary',
        match: { path: 'side', equals: 'right' },
        count: 2,
        reads: ['message', 'meta.score'],
        fallback: { message: 'none', 'meta.score': null },
      },
    },
  });

  const imported = fromCompositionDefinition(composition);
  const importedConfig = imported.bees['gather']?.config;
  assert.deepEqual(importedConfig, { strategy: 'assemble', ...config });
  assert.deepEqual(Object.keys(importedConfig?.['types'] as Record<string, unknown>), [
    'default',
    'left',
    'right',
  ]);
  assert.equal(Object.hasOwn(importedConfig ?? {}, 'typeQueueMax'), false);
  assert.equal(
    Object.hasOwn((importedConfig?.['types'] as Record<string, unknown>)['left'] ?? {}, 'fallback'),
    false,
  );
  assert.equal(toCompositionDefinition(imported).graphRevision, composition.graphRevision);
});

test('batch codec emits only typeQueueMax and preserves default {}, fallback and count-free ordinary types', () => {
  const config = {
    strategy: 'batch',
    batch: { signal: SIGNAL },
    typeQueueMax: 4,
    types: {
      right: {
        match: { path: 'side', equals: 'right' },
        reads: ['message'],
        fallback: { message: null },
      },
      default: {},
      left: { match: { path: 'side', equals: 'left' }, reads: [] },
    },
  };
  const composition = toCompositionDefinition(withGatherConfig(config));
  const gather = composition.nodes.get('gather');
  assert.ok(gather !== undefined && gather.kind === 'gather');
  assert.deepEqual(gather.config, {
    strategy: 'batch',
    batch: { signal: SIGNAL },
    typeQueueMax: 4,
    types: {
      right: {
        kind: 'ordinary',
        match: { path: 'side', equals: 'right' },
        reads: ['message'],
        fallback: { message: null },
      },
      default: { kind: 'default' },
      left: { kind: 'ordinary', match: { path: 'side', equals: 'left' }, reads: [] },
    },
  });
  assert.equal(Object.hasOwn(gather.config, 'assembleQueueMax'), false);

  const imported = fromCompositionDefinition(composition);
  const importedConfig = imported.bees['gather']?.config;
  assert.deepEqual(importedConfig, config);
  assert.equal(Object.hasOwn(importedConfig ?? {}, 'assembleQueueMax'), false);
  assert.equal(
    Object.hasOwn((importedConfig?.['types'] as Record<string, unknown>)['left'] ?? {}, 'fallback'),
    false,
  );
  assert.equal(
    toCompositionDefinition(imported).graphRevision,
    composition.graphRevision,
  );
});

test('live.json validation rejects invalid default type shapes', () => {
  const cases: [string, Readonly<Record<string, unknown>>, RegExp][] = [
    [
      'default with match',
      { types: { default: { count: 1, match: { path: 'side', exists: true } } } },
      /default\.match: not allowed on the reserved 'default' type/,
    ],
    [
      'default with fallback',
      { types: { default: { count: 1, fallback: { message: 'x' } } } },
      /default\.fallback: not allowed on the reserved 'default' type/,
    ],
    [
      'batch default with count',
      { strategy: 'batch', batch: { signal: SIGNAL }, types: { default: { count: 1 } } },
      /default\.count: not allowed with strategy 'batch'/,
    ],
    [
      'batch default unknown field',
      { strategy: 'batch', batch: { signal: SIGNAL }, types: { default: { extra: true } } },
      /unknown field 'extra'/,
    ],
    [
      'assemble without count',
      { types: { default: {} } },
      /count: expected a positive integer/,
    ],
  ];
  for (const [label, config, pattern] of cases) {
    assert.match(validationError(withGatherConfig(config)), pattern, label);
  }
});

test('live.json validation rejects invalid ordinary gather type shapes', () => {
  const cases: [string, Readonly<Record<string, unknown>>, RegExp][] = [
    [
      'ordinary without match',
      { types: { left: { count: 1, reads: [] } } },
      /match: expected a rule object/,
    ],
    [
      'ordinary without assemble count',
      { types: { left: { match: { path: 'side', exists: true }, reads: [] } } },
      /count: expected a positive integer/,
    ],
    [
      'batch ordinary with count',
      {
        strategy: 'batch',
        batch: { signal: SIGNAL },
        types: { left: { match: { path: 'side', exists: true }, count: 1, reads: [] } },
      },
      /count: not allowed with strategy 'batch'/,
    ],
  ];
  for (const [label, config, pattern] of cases) {
    assert.match(validationError(withGatherConfig(config)), pattern, label);
  }
});

test('live.json validation rejects invalid queue-bound keys and values', () => {
  const cases: [string, Readonly<Record<string, unknown>>, RegExp][] = [
    [
      'assemble typeQueueMax',
      { typeQueueMax: 2, types: { default: { count: 1 } } },
      /typeQueueMax: not allowed with strategy 'assemble'/,
    ],
    [
      'batch assembleQueueMax',
      {
        strategy: 'batch',
        batch: { signal: SIGNAL },
        assembleQueueMax: 2,
        types: { default: {} },
      },
      /assembleQueueMax: not allowed with strategy 'batch'/,
    ],
    [
      'assemble assembleQueueMax zero',
      { assembleQueueMax: 0, types: { default: { count: 1 } } },
      /assembleQueueMax: expected a positive integer/,
    ],
    [
      'batch typeQueueMax zero',
      { strategy: 'batch', batch: { signal: SIGNAL }, typeQueueMax: 0, types: { default: {} } },
      /typeQueueMax: expected a positive integer/,
    ],
  ];
  for (const [label, config, pattern] of cases) {
    assert.match(validationError(withGatherConfig(config)), pattern, label);
  }
});

test('live.json validation rejects invalid gather fallback shapes', () => {
  const cases: [string, Readonly<Record<string, unknown>>, RegExp][] = [
    [
      'fallback not an object',
      {
        types: {
          left: {
            match: { path: 'side', exists: true },
            count: 1,
            fallback: ['message'],
          },
        },
      },
      /expected an object mapping dot paths to static values/,
    ],
    [
      'fallback invalid path',
      {
        types: {
          left: {
            match: { path: 'side', exists: true },
            count: 1,
            fallback: { 'bad..path': 1 },
          },
        },
      },
      /invalid dot path/,
    ],
    [
      'fallback non-JSON value',
      {
        types: {
          left: {
            match: { path: 'side', exists: true },
            count: 1,
            fallback: { message: undefined },
          },
        },
      },
      /undefined is not JSON-safe/,
    ],
  ];
  for (const [label, config, pattern] of cases) {
    assert.match(validationError(withGatherConfig(config)), pattern, label);
  }
});
