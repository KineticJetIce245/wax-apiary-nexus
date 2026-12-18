import assert from 'node:assert/strict';
import test from 'node:test';

import type { LiveHive } from '../src/live-hive/types.js';
import {
  LiveHiveValidationError,
  parseLiveHive,
} from '../src/live-hive/validation.js';
import {
  conditionLiveHive,
  simpleLiveHive,
  spreadLiveHive,
} from './support/live-hive-fixtures.js';

function counterLiveHive(): LiveHive {
  return {
    schemaVersion: 1,
    liveId: 'counter-demo',
    bees: {
      start: {
        kind: 'forager',
        config: { connection: 'codex', prompt: 'start' },
        outgoing: ['to-count'],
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
    bindings: { start: 's1' },
  };
}

function issuesOf(input: unknown): string[] {
  try {
    parseLiveHive(input);
  } catch (error) {
    assert.ok(error instanceof LiveHiveValidationError);
    return [...error.issues];
  }
  assert.fail('expected the live object to be rejected');
}

function withBeeConfig(
  live: LiveHive,
  beeId: string,
  config: Readonly<Record<string, unknown>>,
): LiveHive {
  const bee = live.bees[beeId];
  assert.ok(bee !== undefined);
  return { ...live, bees: { ...live.bees, [beeId]: { ...bee, config } } };
}

test('accepts public counter, per-Bee pacing, runtime defaults and lenient top-level fields', () => {
  const base = counterLiveHive();
  const count = base.bees['count'];
  assert.ok(count !== undefined);
  const live: LiveHive = {
    ...base,
    bees: { ...base.bees, count: { ...count, minIntervalMs: 1 } },
    runtime: { minIntervalMs: 1, queueMax: 2 },
  };
  const parsed = parseLiveHive({ ...live, unknownTopLevel: 'ignored' });

  assert.equal(parsed.bees['count']?.kind, 'counter');
  assert.deepEqual(parsed.bees['count']?.config, { max: 2 });
  assert.equal(parsed.bees['count']?.minIntervalMs, 1);
  assert.deepEqual(parsed.runtime, { minIntervalMs: 1, queueMax: 2 });
  assert.equal(
    Object.hasOwn(parsed as unknown as Record<string, unknown>, 'unknownTopLevel'),
    false,
  );

  const partial = parseLiveHive({ ...base, runtime: { minIntervalMs: 999 } });
  assert.deepEqual(partial.runtime, { minIntervalMs: 999 });
  const emptyRuntime = parseLiveHive({ ...base, runtime: {} });
  assert.deepEqual(emptyRuntime.runtime, {});
});

test('rejects invalid counter configs with the runtime counter parser', () => {
  const base = counterLiveHive();
  const cases: readonly [Record<string, unknown>, RegExp][] = [
    [{ max: 2, extra: true }, /unknown field 'extra'/],
    [{ max: 0, step: 1 }, /max: expected a positive integer/],
    [{ step: 1 }, /max: expected a positive integer/],
    [{ max: 2, step: 0 }, /step: expected a positive integer/],
    [{ max: 2, step: 1.5 }, /step: expected a positive integer/],
  ];
  for (const [config, pattern] of cases) {
    assert.match(
      issuesOf(withBeeConfig(base, 'count', config)).join('\n'),
      pattern,
    );
  }
});

test('validates per-Bee pacing and runtime defaults as positive integers with strict runtime fields', () => {
  const base = simpleLiveHive();
  for (const value of [0, -1, 1.5, '5']) {
    const draft = base.bees['draft'];
    assert.ok(draft !== undefined);
    const live: LiveHive = {
      ...base,
      bees: { ...base.bees, draft: { ...draft, minIntervalMs: value as never } },
    };
    assert.match(
      issuesOf(live).join('\n'),
      /live\.bees\.draft\.minIntervalMs: expected a positive integer/,
    );
  }

  const runtimeCases: readonly [unknown, RegExp][] = [
    [{ minIntervalMs: 0 }, /live\.runtime\.minIntervalMs: expected a positive integer/],
    [{ minIntervalMs: -1 }, /live\.runtime\.minIntervalMs: expected a positive integer/],
    [{ minIntervalMs: 1.5 }, /live\.runtime\.minIntervalMs: expected a positive integer/],
    [{ minIntervalMs: '5' }, /live\.runtime\.minIntervalMs: expected a positive integer/],
    [{ queueMax: 0 }, /live\.runtime\.queueMax: expected a positive integer/],
    [{ queueMax: 2.5 }, /live\.runtime\.queueMax: expected a positive integer/],
    [{ queueTtlMs: 1000 }, /live\.runtime: unknown field 'queueTtlMs'/],
    [[], /live\.runtime: expected an object/],
    [null, /live\.runtime: expected an object/],
  ];
  for (const [runtime, pattern] of runtimeCases) {
    const live = { ...base, runtime } as unknown as LiveHive;
    assert.match(issuesOf(live).join('\n'), pattern);
  }
});

test('counter requires exactly one continue and one done outgoing beeline', () => {
  const base = counterLiveHive();
  const count = base.bees['count'];
  assert.ok(count !== undefined);

  const missingDone: LiveHive = {
    ...base,
    bees: { ...base.bees, count: { ...count, outgoing: ['again'] } },
    beelines: {
      'to-count': base.beelines['to-count']!,
      again: base.beelines['again']!,
    },
  };
  const missingIssue = issuesOf(missingDone).join('\n');
  assert.match(missingIssue, /expected exactly one 'done' outgoing beeline, found 0/);
  assert.match(missingIssue, /a counter bee has exactly two outgoing beelines/);

  const wrongLabel: LiveHive = {
    ...base,
    beelines: {
      ...base.beelines,
      again: { fromBee: 'count', toBee: 'finish', when: 'true' },
    },
  };
  const labelIssue = issuesOf(wrongLabel).join('\n');
  assert.match(labelIssue, /expected exactly one 'continue' outgoing beeline, found 0/);
  assert.match(labelIssue, /expected 'continue' or 'done' for a counter beeline/);

  const extra: LiveHive = {
    ...base,
    bees: { ...base.bees, count: { ...count, outgoing: ['again', 'done', 'extra'] } },
    beelines: {
      ...base.beelines,
      extra: { fromBee: 'count', toBee: 'finish', when: 'continue' },
    },
  };
  assert.match(issuesOf(extra).join('\n'), /a counter bee has exactly two outgoing beelines/);
});

test('condition still requires only true/false outcomes', () => {
  const base = conditionLiveHive();
  const broken: LiveHive = {
    ...base,
    beelines: {
      ...base.beelines,
      yes: { fromBee: 'condition', toBee: 'done', when: 'continue' },
      no: { fromBee: 'condition', toBee: 'done', when: 'done' },
    },
  };
  const issues = issuesOf(broken).join('\n');
  assert.match(issues, /expected exactly one 'true' outgoing beeline, found 0/);
  assert.match(issues, /expected exactly one 'false' outgoing beeline, found 0/);
  assert.match(issues, /expected 'true' or 'false' for a condition beeline/);
});

test('non-control bees reject when labels and keep the single-outgoing limit', () => {
  const base = simpleLiveHive();
  const labelled: LiveHive = {
    ...base,
    beelines: {
      ...base.beelines,
      l1: { fromBee: 'draft', toBee: 'review', when: 'continue' },
    },
  };
  assert.match(
    issuesOf(labelled).join('\n'),
    /only a condition or counter beeline may carry an outcome/,
  );

  const twoOutgoing: LiveHive = {
    ...base,
    bees: {
      ...base.bees,
      draft: { ...base.bees['draft']!, outgoing: ['l1', 'extra'] },
    },
    beelines: {
      ...base.beelines,
      extra: { fromBee: 'draft', toBee: 'done' },
    },
  };
  assert.match(
    issuesOf(twoOutgoing).join('\n'),
    /a forager bee has at most one outgoing beeline/,
  );
});

test('outgoing and beeline agreement is still enforced and spread stays edge-free', () => {
  const base = counterLiveHive();
  const count = base.bees['count'];
  assert.ok(count !== undefined);
  const missing: LiveHive = {
    ...base,
    bees: { ...base.bees, count: { ...count, outgoing: ['again'] } },
  };
  assert.match(issuesOf(missing).join('\n'), /outgoing: missing beeline 'done'/);

  const unknown: LiveHive = {
    ...base,
    bees: { ...base.bees, count: { ...count, outgoing: ['again', 'done', 'ghost'] } },
  };
  assert.match(issuesOf(unknown).join('\n'), /outgoing: unknown beeline 'ghost'/);

  const spread = spreadLiveHive();
  const smuggled: LiveHive = {
    ...spread,
    beelines: {
      ...spread.beelines,
      extra: { fromBee: 'spread', toBee: 'left' },
    },
  };
  assert.match(
    issuesOf(smuggled).join('\n'),
    /a spread target lives in config\.targets, not a beeline/,
  );
});
