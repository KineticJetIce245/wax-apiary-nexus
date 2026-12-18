import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { DispatchService } from '../src/live-hive/dispatch-service.js';
import { LiveHiveHost } from '../src/daemon/graph-host.js';
import type { LiveHiveStatus, LoadGraphOptions } from '../src/daemon/graph-host.js';
import type { SchedulerTimers } from '../src/daemon/scheduler.js';
import type { Project } from '../src/project/kernel.js';
import {
  parseComposition,
  type CompositionDefinition,
  type TriggerDefinition,
} from '../src/runtime/index.js';
import { SessionRegistry } from '../src/session/session-registry.js';
import { Workspace } from '../src/session/workspace.js';
import { FakeAdapter } from './support/fake-adapter.js';
import {
  allFresh,
  fastDefinition,
  forager,
  makeEnv,
  text,
  waitUntil,
} from './support/graph-host-fixtures.js';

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

function scheduledDefinition(
  id: string,
  triggers: readonly TriggerDefinition[],
): CompositionDefinition {
  const parsed = parseComposition({
    schemaVersion: 1,
    id,
    nodes: {
      only: {
        kind: 'forager',
        config: { connection: 'fake', prompt: 'tick {{message}}' },
      },
    },
    edges: [],
    triggers,
  });
  const nodes = new Map(parsed.nodes);
  for (const [nodeId, node] of nodes) {
    nodes.set(nodeId, { ...node, minIntervalMs: 0 });
  }
  return { ...parsed, nodes };
}

function atTrigger(id: string, atMs: number): TriggerDefinition {
  return {
    id,
    target: 'only',
    schedule: { kind: 'at', at: new Date(atMs).toISOString() },
  };
}

function everyTrigger(id: string, everyMs: number): TriggerDefinition {
  return { id, target: 'only', schedule: { kind: 'every', everyMs } };
}

async function tick(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

async function loadEphemeralGraph(
  host: LiveHiveHost,
  project: Project,
  id: string,
  triggers: readonly TriggerDefinition[],
): Promise<void> {
  const definition = scheduledDefinition(id, triggers);
  await host.loadGraph({
    definition,
    bindings: allFresh(definition),
    project,
    idleTtlMs: 0,
    ephemeral: true,
  });
}

test('ephemeral graph with a future at trigger survives Rest and is destroyed after it fires', async (t) => {
  const env = makeEnv();
  const timers = new ManualTimers(START);
  const host = new LiveHiveHost({
    registry: env.registry,
    now: timers.now,
    schedulerTimers: timers,
    maxWaitMs: 1_000,
  });
  t.after(async () => {
    await host.dispose();
    await env.workspace.stop();
  });
  const id = 'ephemeral-at';
  await loadEphemeralGraph(host, env.project, id, [atTrigger('due', START + 1_000)]);

  await host.trigger(id, 'only', text('manual'));
  await waitUntil(
    () =>
      env.adapter.allPrompts.length === 1 &&
      host.statusOf(id)?.rest === true,
    'the ephemeral graph to reach its first Rest',
  );
  await tick();
  assert.ok(env.adapter.allPrompts[0]?.includes('manual'));
  assert.notEqual(
    host.statusOf(id),
    undefined,
    'a future at trigger keeps the ephemeral graph loaded while resting',
  );
  assert.equal(host.statusOf(id)?.ephemeral, true);

  timers.advance(1_000);
  await waitUntil(
    () => env.adapter.allPrompts.length === 2,
    'the scheduled at trigger to fire',
  );
  assert.match(env.adapter.allPrompts[1] ?? '', /^tick /);
  await waitUntil(
    () => host.statusOf(id) === undefined,
    'the ephemeral graph to be destroyed after its last at trigger',
  );
  assert.equal(host.statusOf(id), undefined);

  timers.advance(5_000);
  await tick();
  assert.equal(env.adapter.allPrompts.length, 2, 'a destroyed graph does not fire again');
});

test('ephemeral graph with a recurring every trigger stays loaded across Rest', async (t) => {
  const env = makeEnv();
  const timers = new ManualTimers(START);
  const host = new LiveHiveHost({
    registry: env.registry,
    now: timers.now,
    schedulerTimers: timers,
    maxWaitMs: 1_000,
  });
  t.after(async () => {
    await host.dispose();
    await env.workspace.stop();
  });
  const id = 'ephemeral-every';
  await loadEphemeralGraph(host, env.project, id, [everyTrigger('repeat', 1_000)]);

  await host.trigger(id, 'only', text('manual'));
  await waitUntil(
    () =>
      env.adapter.allPrompts.length === 1 &&
      host.statusOf(id)?.rest === true,
    'the ephemeral graph to reach Rest with a manual trigger',
  );
  await tick();
  assert.equal(host.statusOf(id) !== undefined, true);

  for (const expected of [2, 3]) {
    timers.advance(1_000);
    await waitUntil(
      () =>
        env.adapter.allPrompts.length === expected &&
        host.statusOf(id)?.rest === true,
      `the recurring trigger to reach Rest (prompt ${String(expected)})`,
    );
    await tick();
    assert.notEqual(
      host.statusOf(id),
      undefined,
      'a recurring every trigger always has a future occurrence',
    );
    assert.equal(host.statusOf(id)?.ephemeral, true);
  }

  assert.equal(await host.unload(id), true);
  assert.equal(host.statusOf(id), undefined);
  timers.advance(5_000);
  await tick();
  assert.equal(env.adapter.allPrompts.length, 3);
});

test('ephemeral graph without schedules is still released at Rest', async (t) => {
  const env = makeEnv();
  const timers = new ManualTimers(START);
  const host = new LiveHiveHost({
    registry: env.registry,
    now: timers.now,
    schedulerTimers: timers,
    maxWaitMs: 1_000,
  });
  t.after(async () => {
    await host.dispose();
    await env.workspace.stop();
  });
  const definition = fastDefinition('ephemeral-rest', {
    only: forager('plain {{message}}'),
  });
  await host.loadGraph({
    definition,
    bindings: allFresh(definition),
    project: env.project,
    idleTtlMs: 0,
    ephemeral: true,
  });
  await host.trigger('ephemeral-rest', 'only', text('go'));
  await waitUntil(
    () => host.statusOf('ephemeral-rest') === undefined,
    'the unscheduled ephemeral graph to release at Rest',
  );
  assert.equal(host.statusOf('ephemeral-rest'), undefined);
  assert.deepEqual(env.adapter.allPrompts, ['plain go']);
});

class RecordingGraphHost extends LiveHiveHost {
  readonly loadedIds: string[] = [];

  override loadGraph(options: LoadGraphOptions): Promise<LiveHiveStatus> {
    this.loadedIds.push(options.definition.id);
    return super.loadGraph(options);
  }
}

test('internal dispatch graph is accepted and released without schedules', async (t) => {
  const adapter = new FakeAdapter({ output: 'dispatch-output' });
  const workspace = new Workspace(adapter);
  const registry = new SessionRegistry({
    workspaces: new Map([['fake', workspace]]),
  });
  const timers = new ManualTimers(START);
  const host = new RecordingGraphHost({
    registry,
    now: timers.now,
    schedulerTimers: timers,
    maxWaitMs: 1_000,
  });
  t.after(async () => {
    await host.dispose();
    await workspace.stop();
  });
  const project: Project = {
    id: 'dispatch-schedule-project',
    directory: mkdtempSync(join(tmpdir(), 'wax-dispatch-schedule-')),
  };
  const service = new DispatchService({ registry, liveHiveHost: host, defaultProject: project });

  await service.dispatch('hello', { sessionParams: { harness: 'fake' } });
  assert.equal(host.loadedIds.length, 1);
  const id = host.loadedIds[0];
  assert.ok(id !== undefined);
  await waitUntil(
    () => adapter.prompts.length === 1 && host.statusOf(id) === undefined,
    'the internal dispatch graph to accept and release',
  );
  assert.equal(host.statusOf(id), undefined);
});
