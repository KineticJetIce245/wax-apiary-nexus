import assert from 'node:assert/strict';
import test from 'node:test';

import { toCompositionDefinition } from '../src/live-hive/live-hive-codec.js';
import type { Bee, LiveHive } from '../src/live-hive/types.js';
import {
  parseComposition,
  PheromoneRuntime,
  ReceptorFullError,
  type NodeExecutor,
} from '../src/runtime/index.js';

const START = Date.parse('2026-01-01T00:00:00.000Z');

interface SingleLiveOptions {
  readonly minIntervalMs?: number;
  readonly runtime?: LiveHive['runtime'];
}

function singleForagerLive(options: SingleLiveOptions = {}): LiveHive {
  const bee: Bee = {
    kind: 'forager',
    config: { connection: 'codex', prompt: 'handle' },
    reads: [],
    writes: [],
    outgoing: [],
    ...(options.minIntervalMs === undefined
      ? {}
      : { minIntervalMs: options.minIntervalMs }),
  };
  return {
    schemaVersion: 1,
    liveId: 'pacing-live',
    bees: { start: bee },
    beelines: {},
    bindings: {},
    ...(options.runtime === undefined ? {} : { runtime: options.runtime }),
  };
}

interface PacingResult {
  readonly early: number;
  readonly due: number;
}

/** Two admissions: one runs, the second waits `earlyMs` then one more ms. */
async function pacingRun(live: LiveHive, earlyMs: number): Promise<PacingResult> {
  const definition = toCompositionDefinition(live);
  let clock = START;
  const calls: string[] = [];
  const executor: NodeExecutor = {
    async execute(_node, input) {
      calls.push(String(input['message']));
      return input;
    },
  };
  const runtime = new PheromoneRuntime(definition, {
    executeForager: executor,
    now: () => clock,
  });
  await runtime.admit('start', { message: 'a' });
  await runtime.admit('start', { message: 'b' });
  await runtime.settle();
  clock += earlyMs;
  await runtime.settle();
  const early = calls.length;
  clock += 1;
  await runtime.settle();
  return { early, due: calls.length };
}

test('live.json default pacing is 500ms and runtime.minIntervalMs overrides it', async () => {
  assert.deepEqual(await pacingRun(singleForagerLive(), 499), { early: 1, due: 2 });
  assert.deepEqual(
    await pacingRun(singleForagerLive({ runtime: { minIntervalMs: 200 } }), 199),
    { early: 1, due: 2 },
  );
});

test('per-Bee minIntervalMs overrides the runtime pacing default', async () => {
  assert.deepEqual(
    await pacingRun(
      singleForagerLive({ minIntervalMs: 50, runtime: { minIntervalMs: 200 } }),
      49,
    ),
    { early: 1, due: 2 },
  );
  assert.deepEqual(
    await pacingRun(
      singleForagerLive({ minIntervalMs: 600, runtime: { minIntervalMs: 200 } }),
      599,
    ),
    { early: 1, due: 2 },
  );
});

test('live.json runtime.queueMax bounds the runtime receptor and omitted values default to 1024', async () => {
  const definition = toCompositionDefinition(
    singleForagerLive({ runtime: { queueMax: 2 } }),
  );
  assert.equal(definition.defaults.queueMax, 2);
  const runtime = new PheromoneRuntime(definition, {
    executeForager: { async execute(_node, input) { return input; } },
    now: () => START,
  });
  await runtime.admit('start', { message: 'one' });
  await runtime.admit('start', { message: 'two' });
  await assert.rejects(
    runtime.admit('start', { message: 'three' }),
    (error: unknown) => {
      assert.ok(error instanceof ReceptorFullError);
      assert.equal(error.limit, 2);
      assert.equal(error.queueDepth, 2);
      return true;
    },
  );
  assert.equal(runtime.snapshot().nodes['start']?.receptor.length, 2);
  runtime.detach();

  const defaultDefinition = toCompositionDefinition(singleForagerLive());
  assert.equal(defaultDefinition.defaults.queueMax, 1024);
  assert.equal(defaultDefinition.defaults.minIntervalMs, 500);
  const parsed = parseComposition({
    schemaVersion: 1,
    id: 'defaults',
    nodes: {
      start: {
        kind: 'forager',
        config: { connection: 'codex', prompt: 'handle' },
        minIntervalMs: 1,
      },
    },
    edges: [],
  });
  assert.equal(parsed.defaults.minIntervalMs, 500);
  assert.equal(parsed.defaults.queueMax, 1024);
  assert.equal(parsed.defaults.queueTtlMs, 604_800_000);
  assert.equal(parsed.nodes.get('start')?.minIntervalMs, 1);
});
