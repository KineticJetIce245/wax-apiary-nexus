import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  SchedulerState,
  SchedulerTimers,
} from '../src/daemon/scheduler.js';
import { SchedulerService } from '../src/daemon/scheduler-service.js';
import {
  parseComposition,
  type CompositionDefinition,
  type TriggerDefinition,
} from '../src/runtime/index.js';

const START = Date.parse('2026-11-15T12:00:00.000Z');

interface ScheduledTimer {
  readonly due: number;
  readonly handler: () => void;
}

class ManualTimers implements SchedulerTimers {
  time: number;
  private nextId = 1;
  private readonly timers = new Map<number, ScheduledTimer>();

  constructor(start: number) {
    this.time = start;
  }

  readonly now = (): number => this.time;

  readonly setTimeout = (handler: () => void, delayMs: number): unknown => {
    const id = this.nextId;
    this.nextId += 1;
    this.timers.set(id, { due: this.time + Math.max(0, delayMs), handler });
    return id;
  };

  readonly clearTimeout = (handle: unknown): void => {
    this.timers.delete(handle as number);
  };

  advance(ms: number): void {
    const target = this.time + ms;
    for (;;) {
      let nextId: number | undefined;
      let nextDue = Number.POSITIVE_INFINITY;
      for (const [id, timer] of this.timers) {
        if (timer.due <= target && timer.due < nextDue) {
          nextId = id;
          nextDue = timer.due;
        }
      }
      if (nextId === undefined) {
        break;
      }
      const timer = this.timers.get(nextId);
      if (timer === undefined) {
        break;
      }
      this.timers.delete(nextId);
      this.time = Math.max(this.time, timer.due);
      timer.handler();
    }
    this.time = target;
  }
}

function definition(triggers: readonly TriggerDefinition[]): CompositionDefinition {
  return parseComposition({
    schemaVersion: 1,
    id: 'scheduled',
    nodes: {
      only: { kind: 'forager', config: { connection: 'fake', prompt: 'go' } },
    },
    edges: [],
    triggers,
  });
}

function at(id: string, atMs: number): TriggerDefinition {
  return {
    id,
    target: 'only',
    schedule: { kind: 'at', at: new Date(atMs).toISOString() },
  };
}

function every(id: string, everyMs: number): TriggerDefinition {
  return { id, target: 'only', schedule: { kind: 'every', everyMs } };
}

async function tick(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

test('hasFuture is false without a scheduler, with empty triggers, and after stop', () => {
  const timers = new ManualTimers(START);
  const service = new SchedulerService({ now: timers.now, timers });
  assert.equal(service.hasFuture('missing'), false);
  service.start('empty', definition([]), { persist: () => undefined }, async () => undefined);
  assert.equal(service.hasFuture('empty'), false);
  service.start(
    'stopped',
    definition([at('once', START + 1_000)]),
    { persist: () => undefined },
    async () => undefined,
  );
  assert.equal(service.hasFuture('stopped'), true);
  service.stop('stopped');
  assert.equal(service.hasFuture('stopped'), false);
});

test('an at trigger is future only until it fires', async () => {
  const timers = new ManualTimers(START);
  const fired: string[] = [];
  const service = new SchedulerService({ now: timers.now, timers });
  service.start(
    'live',
    definition([at('once', START + 1_000)]),
    { persist: () => undefined },
    async (trigger) => {
      fired.push(trigger.id);
    },
  );
  assert.equal(service.hasFuture('live'), true);
  timers.advance(999);
  await tick();
  assert.equal(service.hasFuture('live'), true);
  assert.deepEqual(fired, []);

  timers.advance(1);
  await tick();
  assert.equal(service.hasFuture('live'), false);
  assert.deepEqual(fired, ['once']);
});

test('a persisted fired at trigger is never future; a past unfired at fires on start', async () => {
  const timers = new ManualTimers(START);
  const state: SchedulerState = {
    schemaVersion: 1,
    triggers: {
      once: {
        kind: 'at',
        at: new Date(START - 1_000).toISOString(),
        fired: true,
      },
    },
  };
  const service = new SchedulerService({ now: timers.now, timers });
  service.start(
    'fired',
    definition([at('once', START - 1_000)]),
    { state, persist: () => undefined },
    async () => undefined,
  );
  assert.equal(service.hasFuture('fired'), false);

  service.start(
    'due',
    definition([at('once', START - 1_000)]),
    { persist: () => undefined },
    async () => undefined,
  );
  await tick();
  assert.equal(service.hasFuture('due'), false);
});

test('every triggers always keep a future occurrence until stopped', async () => {
  const timers = new ManualTimers(START);
  const fired: string[] = [];
  const service = new SchedulerService({ now: timers.now, timers });
  service.start(
    'live',
    definition([every('tick', 1_000)]),
    { persist: () => undefined },
    async (trigger) => {
      fired.push(trigger.id);
    },
  );
  assert.equal(service.hasFuture('live'), true);
  timers.advance(1_000);
  await tick();
  assert.equal(service.hasFuture('live'), true);
  timers.advance(1_000);
  await tick();
  assert.equal(service.hasFuture('live'), true);
  assert.deepEqual(fired, ['tick', 'tick']);
  service.stop('live');
  assert.equal(service.hasFuture('live'), false);
});

test('an every trigger keeps the graph future after the last at trigger fires', async () => {
  const timers = new ManualTimers(START);
  const service = new SchedulerService({ now: timers.now, timers });
  service.start(
    'mixed',
    definition([at('once', START + 1_000), every('tick', 5_000)]),
    { persist: () => undefined },
    async () => undefined,
  );
  timers.advance(1_000);
  await tick();
  assert.equal(service.hasFuture('mixed'), true);
});
