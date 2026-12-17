import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CompositionValidationError,
  parseComposition,
  type GatherConfig,
} from '../src/runtime/index.js';

const TYPE_T = {
  match: { path: 'role', equals: 't' },
  count: 1,
  reads: ['message'],
};

/** A batch type declares no count, so batch configs must use this shape. */
const BATCH_TYPE_T = {
  match: { path: 'role', equals: 't' },
  reads: ['message'],
};

/** Parse a gather composition and return every validation issue. */
function issuesOf(
  config: Record<string, unknown>,
  edges: readonly Record<string, unknown>[] = [],
): string[] {
  try {
    parseComposition({
      schemaVersion: 1,
      id: 'gather-definition',
      nodes: {
        gather: { kind: 'gather', config },
        next: { kind: 'forager', config: { connection: 'fake', prompt: 'next' } },
        other: { kind: 'forager', config: { connection: 'fake', prompt: 'other' } },
      },
      edges,
    });
  } catch (error) {
    assert.ok(error instanceof CompositionValidationError);
    return [...error.issues];
  }
  assert.fail('expected the composition to be rejected');
}

/** Parse a gather composition and return its normalized runtime config. */
function configOf(config: Record<string, unknown>): GatherConfig {
  const parsed = parseComposition({
    schemaVersion: 1,
    id: 'gather-definition',
    nodes: { gather: { kind: 'gather', config } },
    edges: [],
  });
  const node = parsed.nodes.get('gather');
  assert.ok(node !== undefined && node.kind === 'gather');
  return node.config;
}

test('a gather without types is rejected instead of assembling an empty package', () => {
  const issues = issuesOf({ types: {} });
  assert.ok(issues.some((issue) => issue.includes('expected at least one type')));
});

test('an assemble type count must be a positive integer', () => {
  const zero = issuesOf({ types: { t: { ...TYPE_T, count: 0 } } });
  const fractional = issuesOf({ types: { t: { ...TYPE_T, count: 1.5 } } });

  assert.ok(zero.some((issue) => issue.includes('count: expected a positive integer')));
  assert.ok(fractional.some((issue) => issue.includes('count: expected a positive integer')));
});

test('a gather strategy is assemble or batch, never a pool', () => {
  const issues = issuesOf({ strategy: 'pool', types: { t: TYPE_T } });
  assert.ok(issues.some((issue) => issue.includes("expected 'assemble' or 'batch'")));
});

test('a batch gather requires a batch signal rule', () => {
  const missing = issuesOf({ strategy: 'batch', types: { t: BATCH_TYPE_T } });
  const notAnObject = issuesOf({ strategy: 'batch', batch: true, types: { t: BATCH_TYPE_T } });

  assert.ok(missing.some((issue) => issue.includes('batch: expected { signal: <rule> }')));
  assert.ok(notAnObject.some((issue) => issue.includes('batch: expected { signal: <rule> }')));
});

test('a gather has at most one outgoing edge and no when on it', () => {
  const base = { types: { t: TYPE_T } };
  const twoEdges = issuesOf(base, [
    { id: 'e1', from: 'gather', to: 'next' },
    { id: 'e2', from: 'gather', to: 'other' },
  ]);
  const labelled = issuesOf(base, [{ id: 'e1', from: 'gather', to: 'next', when: 'true' }]);

  assert.ok(twoEdges.some((issue) => issue.includes('at most one outgoing edge')));
  assert.ok(labelled.some((issue) => issue.includes("'when' is only allowed")));
});

test('assemble ordinary types parse reads as [], default assembleQueueMax 256 and optional fallback', () => {
  const config = configOf({
    types: {
      left: { match: { path: 'side', equals: 'left' }, count: 1 },
      right: {
        match: { path: 'side', equals: 'right' },
        count: 2,
        reads: ['message'],
        fallback: { message: 'none', 'meta.score': null },
      },
    },
  });
  assert.deepEqual(config, {
    strategy: 'assemble',
    assembleQueueMax: 256,
    types: {
      left: { kind: 'ordinary', match: { path: 'side', equals: 'left' }, count: 1, reads: [] },
      right: {
        kind: 'ordinary',
        match: { path: 'side', equals: 'right' },
        count: 2,
        reads: ['message'],
        fallback: { message: 'none', 'meta.score': null },
      },
    },
  });
  assert.equal(Object.hasOwn(config, 'typeQueueMax'), false);
});

test('assemble accepts a default-only type and ordinary types alongside default in declaration order', () => {
  const pure = configOf({ types: { default: { count: 2 } } });
  assert.deepEqual(pure, {
    strategy: 'assemble',
    assembleQueueMax: 256,
    types: { default: { kind: 'default', count: 2 } },
  });

  const mixed = configOf({
    assembleQueueMax: 7,
    types: {
      default: { count: 1 },
      left: { match: { path: 'side', equals: 'left' }, count: 1, reads: ['message'] },
    },
  });
  assert.ok(mixed.strategy === 'assemble');
  assert.equal(mixed.assembleQueueMax, 7);
  assert.deepEqual(Object.keys(mixed.types), ['default', 'left']);
  assert.deepEqual(mixed.types['default'], { kind: 'default', count: 1 });
});

test('batch parses default {} and ordinary types without count, plus fallback and typeQueueMax', () => {
  const signal = { path: 'secrete', equals: true };
  const config = configOf({
    strategy: 'batch',
    batch: { signal },
    typeQueueMax: 9,
    types: {
      default: {},
      right: {
        match: { path: 'side', equals: 'right' },
        reads: ['message'],
        fallback: { message: 'none' },
      },
    },
  });
  assert.deepEqual(config, {
    strategy: 'batch',
    batch: { signal },
    typeQueueMax: 9,
    types: {
      default: { kind: 'default' },
      right: {
        kind: 'ordinary',
        match: { path: 'side', equals: 'right' },
        reads: ['message'],
        fallback: { message: 'none' },
      },
    },
  });
  assert.equal(Object.hasOwn(config.types['right'] ?? {}, 'count'), false);
  assert.equal(Object.hasOwn(config, 'assembleQueueMax'), false);

  const defaultOnly = configOf({
    strategy: 'batch',
    batch: { signal },
    types: { default: {} },
  });
  assert.deepEqual(defaultOnly, {
    strategy: 'batch',
    batch: { signal },
    typeQueueMax: 256,
    types: { default: { kind: 'default' } },
  });
});

test('invalid default type shapes are rejected', () => {
  const signal = { path: 'go', exists: true };
  const cases: [string, Record<string, unknown>, string][] = [
    ['missing count', { types: { default: {} } }, 'default.count: expected a positive integer'],
    ['zero count', { types: { default: { count: 0 } } }, 'count: expected a positive integer'],
    ['fractional count', { types: { default: { count: 1.5 } } }, 'count: expected a positive integer'],
    [
      'match',
      { types: { default: { count: 1, match: signal } } },
      "default.match: not allowed on the reserved 'default' type",
    ],
    [
      'reads',
      { types: { default: { count: 1, reads: ['message'] } } },
      "default.reads: not allowed on the reserved 'default' type",
    ],
    [
      'fallback',
      { types: { default: { count: 1, fallback: { message: 'x' } } } },
      "default.fallback: not allowed on the reserved 'default' type",
    ],
    ['unknown field', { types: { default: { count: 1, extra: true } } }, "unknown field 'extra'"],
    [
      'batch count',
      { strategy: 'batch', batch: { signal }, types: { default: { count: 1 } } },
      "default.count: not allowed with strategy 'batch'",
    ],
    [
      'batch reads',
      { strategy: 'batch', batch: { signal }, types: { default: { reads: [] } } },
      "default.reads: not allowed on the reserved 'default' type",
    ],
    [
      'batch fallback',
      { strategy: 'batch', batch: { signal }, types: { default: { fallback: {} } } },
      "default.fallback: not allowed on the reserved 'default' type",
    ],
    [
      'batch match',
      { strategy: 'batch', batch: { signal }, types: { default: { match: signal } } },
      "default.match: not allowed on the reserved 'default' type",
    ],
  ];
  for (const [label, config, pattern] of cases) {
    const issues = issuesOf(config);
    assert.ok(issues.some((issue) => issue.includes(pattern)), `${label}: ${issues.join('; ')}`);
  }
});

test('ordinary gather types require match and assemble count, and batch rejects count', () => {
  const missingMatch = issuesOf({ types: { t: { count: 1 } } });
  const missingAssembleCount = issuesOf({
    types: { t: { match: { path: 'side', exists: true }, reads: [] } },
  });
  const batchMissingMatch = issuesOf({
    strategy: 'batch',
    batch: { signal: { path: 'go', exists: true } },
    types: { t: { reads: [] } },
  });
  assert.ok(missingMatch.some((issue) => issue.includes('match: expected a rule object')));
  assert.ok(
    missingAssembleCount.some((issue) => issue.includes('count: expected a positive integer')),
  );
  assert.ok(batchMissingMatch.some((issue) => issue.includes('match: expected a rule object')));
});

test('ordinary gather fallback follows Bee fallback path and JSON-value validation', () => {
  const valid = configOf({
    types: {
      t: {
        match: { path: 'role', exists: true },
        count: 1,
        reads: ['items.0'],
        fallback: { 'items.0': null },
      },
    },
  });
  assert.deepEqual(valid.types['t'], {
    kind: 'ordinary',
    match: { path: 'role', exists: true },
    count: 1,
    reads: ['items.0'],
    fallback: { 'items.0': null },
  });

  const notObject = issuesOf({
    types: { t: { match: { path: 'role', exists: true }, count: 1, fallback: [] } },
  });
  const badPath = issuesOf({
    types: {
      t: { match: { path: 'role', exists: true }, count: 1, fallback: { 'bad..path': 1 } },
    },
  });
  const badValue = issuesOf({
    types: {
      t: {
        match: { path: 'role', exists: true },
        count: 1,
        fallback: { message: Number.NaN },
      },
    },
  });
  assert.ok(
    notObject.some((issue) => issue.includes('expected an object mapping dot paths to static values')),
  );
  assert.ok(badPath.some((issue) => issue.includes('fallback.bad..path') && issue.includes('invalid dot path')));
  assert.ok(badValue.some((issue) => issue.includes('non-finite numbers are not JSON-safe')));
});

test('assembleQueueMax is assemble-only, typeQueueMax is batch-only, and both are positive integers', () => {
  const assembleWithTypeQueue = issuesOf({ typeQueueMax: 2, types: { t: TYPE_T } });
  const batchWithAssembleQueue = issuesOf({
    strategy: 'batch',
    batch: { signal: { path: 'go', exists: true } },
    assembleQueueMax: 2,
    types: { t: BATCH_TYPE_T },
  });
  const zeroAssembleQueue = issuesOf({ assembleQueueMax: 0, types: { t: TYPE_T } });
  const fractionalAssembleQueue = issuesOf({ assembleQueueMax: 1.5, types: { t: TYPE_T } });
  const zeroBatchQueue = issuesOf({
    strategy: 'batch',
    batch: { signal: { path: 'go', exists: true } },
    typeQueueMax: 0,
    types: { t: BATCH_TYPE_T },
  });
  assert.ok(
    assembleWithTypeQueue.some((issue) =>
      issue.includes("typeQueueMax: not allowed with strategy 'assemble'"),
    ),
  );
  assert.ok(
    batchWithAssembleQueue.some((issue) =>
      issue.includes("assembleQueueMax: not allowed with strategy 'batch'"),
    ),
  );
  assert.ok(
    zeroAssembleQueue.some((issue) =>
      issue.includes('assembleQueueMax: expected a positive integer'),
    ),
  );
  assert.ok(
    fractionalAssembleQueue.some((issue) =>
      issue.includes('assembleQueueMax: expected a positive integer'),
    ),
  );
  assert.ok(
    zeroBatchQueue.some((issue) => issue.includes('typeQueueMax: expected a positive integer')),
  );
});
