import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createMemoryLog,
  parseComposition,
  PheromoneRuntime,
  type GuardDecision,
  type NodeExecutor,
} from '../src/runtime/index.js';
import { GuardBroker, GuardExpiredError } from '../src/control/guard-broker.js';

const START = Date.parse('2026-03-01T00:00:00.000Z');

function guardComposition(): ReturnType<typeof parseComposition> {
  return parseComposition({
    schemaVersion: 1,
    id: 'guard',
    nodes: {
      start: { kind: 'forager', config: { connection: 'codex', prompt: 'run {{message}}' } },
    },
    edges: [],
  });
}

function guardExecutor(): { executor: NodeExecutor; decisions: GuardDecision[] } {
  const decisions: GuardDecision[] = [];
  return {
    decisions,
    executor: {
      async execute(_node, _input, context) {
        if (context === undefined) {
          throw new Error('missing context');
        }
        const outcome = await context.requestGuard({
          requestId: 'r1',
          executionId: 'e1',
          summary: 'run a command',
          options: ['allow_once', 'reject_once'],
        });
        decisions.push(outcome.decision);
        return { message: `decision:${outcome.decision}` };
      },
    },
  };
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('a guard request parks the node in a guard hover and waits for the decision', async () => {
  const { executor, decisions } = guardExecutor();
  let decideGuard: (decision: GuardDecision) => void = () => undefined;
  const runtime = new PheromoneRuntime(guardComposition(), {
    executeForager: executor,
    now: () => START,
    guardTimeoutMs: 5_000,
    onGuard: () => new Promise<GuardDecision>((resolve) => {
      decideGuard = resolve;
    }),
  });

  runtime.admit('start', { message: 'x' });
  const settling = runtime.settle();
  await wait(20);

  const hover = runtime.snapshot().nodes['start']?.hover;
  assert.ok(hover !== undefined);
  assert.equal(hover.kind, 'guard');
  assert.equal(hover.meta?.['requestId'], 'r1');
  assert.equal(runtime.snapshot().rest, false);

  decideGuard('allow_once');
  await settling;

  assert.deepEqual(decisions, ['allow_once']);
  assert.equal(runtime.snapshot().nodes['start']?.hover, undefined);
  assert.equal(runtime.snapshot().rest, true);
});

test('without a handler the guard is rejected, never allowed', async () => {
  const { executor, decisions } = guardExecutor();
  const runtime = new PheromoneRuntime(guardComposition(), {
    executeForager: executor,
    now: () => START,
  });

  runtime.admit('start', { message: 'x' });
  await runtime.settle();

  assert.deepEqual(decisions, ['reject_once']);
});

test('a guard that times out is cancelled and leaves the field at Rest', async () => {
  const log = createMemoryLog();
  const { executor, decisions } = guardExecutor();
  const runtime = new PheromoneRuntime(guardComposition(), {
    executeForager: executor,
    now: () => START,
    guardTimeoutMs: 25,
    onGuard: () => new Promise(() => undefined),
    onLog: log.sink,
  });

  runtime.admit('start', { message: 'x' });
  await runtime.settle();

  assert.deepEqual(decisions, ['cancelled']);
  assert.ok(log.entries.some((entry) => entry.event === 'guard.timeout'));
  assert.equal(runtime.snapshot().nodes['start']?.hover, undefined);
  // Closing the guard hover was the last live work: the field must report Rest.
  assert.equal(runtime.snapshot().rest, true);
});

test('a guard timeout notifies the broker so a late decision is expired', async () => {
  // The broker fallback timer is far longer than the runtime timeout, so only
  // the runtime's expiry hook can expire this request.
  const broker = new GuardBroker({ timeoutMs: 60_000 });
  const { executor, decisions } = guardExecutor();
  const runtime = new PheromoneRuntime(guardComposition(), {
    executeForager: executor,
    now: () => START,
    guardTimeoutMs: 25,
    onGuard: (request) => broker.request(request),
    onGuardExpired: (requestId) => broker.expire(requestId),
  });

  runtime.admit('start', { message: 'x' });
  await runtime.settle();

  assert.deepEqual(decisions, ['cancelled']);
  assert.deepEqual(broker.list(), []);
  assert.throws(() => broker.decide('r1', 'allow_once'), GuardExpiredError);
});

test('a throwing expiry hook still cancels the guard', async () => {
  const { executor, decisions } = guardExecutor();
  const runtime = new PheromoneRuntime(guardComposition(), {
    executeForager: executor,
    now: () => START,
    guardTimeoutMs: 25,
    onGuard: () => new Promise(() => undefined),
    onGuardExpired: () => {
      throw new Error('notification failed');
    },
  });

  runtime.admit('start', { message: 'x' });
  await runtime.settle();

  assert.deepEqual(decisions, ['cancelled']);
  assert.equal(runtime.snapshot().nodes['start']?.hover, undefined);
});

test('runtime guardTimeoutMs is a bounded positive integer', () => {
  const { executor } = guardExecutor();
  const base = { executeForager: executor, now: () => START };
  assert.doesNotThrow(
    () => new PheromoneRuntime(guardComposition(), { ...base, guardTimeoutMs: 2_147_483_647 }),
  );
  for (const guardTimeoutMs of [
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    2_147_483_648,
  ]) {
    assert.throws(
      () => new PheromoneRuntime(guardComposition(), { ...base, guardTimeoutMs }),
      /guardTimeoutMs must be a positive integer/,
    );
  }
});
