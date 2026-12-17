import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  LiveHiveHost,
  LiveHiveHostLoadError,
} from '../src/daemon/graph-host.js';
import type { GraphBindings } from '../src/graph/binding.js';
import type { Project } from '../src/project/kernel.js';
import { parseComposition } from '../src/runtime/index.js';
import { SessionRegistry } from '../src/session/session-registry.js';
import { Workspace } from '../src/session/workspace.js';
import { HoneyStore } from '../src/storage/honey.js';
import { FakeAdapter } from './support/fake-adapter.js';
import {
  RecordingAdapter,
  fastDefinition,
  forager,
  makeEnv as makeFixtureEnv,
  text,
  triggerRun,
  waitUntil,
} from './support/graph-host-fixtures.js';

const PROMPT_SECRET = 'M9E-PROMPT-SECRET';

function makeEnv(): {
  readonly host: LiveHiveHost;
  readonly registry: SessionRegistry;
  readonly workspace: Workspace;
  readonly project: Project;
  readonly adapter: FakeAdapter;
} {
  const adapter = new FakeAdapter({ output: 'ok' });
  const workspace = new Workspace(adapter);
  const registry = new SessionRegistry({
    workspaces: new Map([['fake', workspace]]),
  });
  const project: Project = {
    id: 'project-session-busy',
    directory: mkdtempSync(join(tmpdir(), 'wax-m9e-session-busy-')),
  };
  const host = new LiveHiveHost({ registry });
  return { host, registry, workspace, project, adapter };
}

function definition(id: string): ReturnType<typeof parseComposition> {
  return parseComposition({
    schemaVersion: 1,
    id,
    nodes: {
      only: {
        kind: 'forager',
        config: { connection: 'fake', prompt: `${PROMPT_SECRET} {{message}}` },
      },
    },
    edges: [],
  });
}

function bindings(sessionId: string): GraphBindings {
  return { only: { kind: 'session', sessionId } };
}

test('two loaded graphs may share one explicit session; release is refcounted', async (t) => {
  const env = makeEnv();
  t.after(async () => {
    await env.host.dispose();
    await env.workspace.stop();
  });
  const session = await env.registry.create(env.project);

  // Both loads are accepted now: execution ordering is the queue's job.
  const first = await env.host.loadGraph({
    definition: definition('first'),
    bindings: bindings(session.sessionId),
    project: env.project,
  });
  const second = await env.host.loadGraph({
    definition: definition('second'),
    bindings: bindings(session.sessionId),
    project: env.project,
  });
  assert.equal(first.graphId, 'first');
  assert.equal(second.graphId, 'second');
  assert.deepEqual([...env.host.loadedSessionIds()], [session.sessionId]);
  assert.equal(env.registry.list().length, 1);

  // Unloading one sharer removes only its reference.
  assert.equal(await env.host.unload('first'), true);
  assert.equal(env.host.statusOf('first'), undefined);
  assert.ok(env.host.statusOf('second') !== undefined);
  assert.deepEqual([...env.host.loadedSessionIds()], [session.sessionId]);

  // The survivor still executes on the shared session.
  const result = await triggerRun(env.host, 'second', 'only', { message: 'hi' });
  assert.equal(result.graphId, 'second');

  assert.equal(await env.host.unload('second'), true);
  assert.deepEqual([...env.host.loadedSessionIds()], []);
});

test('concurrent loads of different graph ids both attach the same session', async (t) => {
  const env = makeEnv();
  t.after(async () => {
    await env.host.dispose();
    await env.workspace.stop();
  });
  const session = await env.registry.create(env.project);

  const results = await Promise.allSettled([
    env.host.loadGraph({
      definition: definition('first'),
      bindings: bindings(session.sessionId),
      project: env.project,
    }),
    env.host.loadGraph({
      definition: definition('second'),
      bindings: bindings(session.sessionId),
      project: env.project,
    }),
  ]);
  assert.deepEqual(
    results.map((result) => result.status),
    ['fulfilled', 'fulfilled'],
  );
  assert.ok(env.host.statusOf('first') !== undefined);
  assert.ok(env.host.statusOf('second') !== undefined);
  assert.deepEqual([...env.host.loadedSessionIds()], [session.sessionId]);
});

test('loading the same graph id twice is still refused', async (t) => {
  const env = makeEnv();
  t.after(async () => {
    await env.host.dispose();
    await env.workspace.stop();
  });
  const session = await env.registry.create(env.project);
  const options = {
    definition: definition('once'),
    bindings: bindings(session.sessionId),
    project: env.project,
  };

  await env.host.loadGraph(options);
  await assert.rejects(
    env.host.loadGraph(options),
    (error: unknown) => {
      assert.ok(error instanceof LiveHiveHostLoadError);
      assert.equal(error.graphId, 'once');
      return true;
    },
  );

  // The concurrent form is refused too: exactly one load may register.
  await env.host.unload('once');
  const settled = await Promise.allSettled([env.host.loadGraph(options), env.host.loadGraph(options)]);
  assert.equal(settled.filter((result) => result.status === 'fulfilled').length, 1);
  const rejected = settled.find((result) => result.status === 'rejected');
  assert.ok(rejected !== undefined && rejected.status === 'rejected');
  assert.ok(rejected.reason instanceof LiveHiveHostLoadError);
  assert.ok(env.host.statusOf('once') !== undefined);
});

test('a rejected load releases only the reservation it added', async (t) => {
  const env = makeEnv();
  t.after(async () => {
    await env.host.dispose();
    await env.workspace.stop();
  });
  const session = await env.registry.create(env.project);
  const wrongProject: Project = {
    id: env.project.id,
    directory: mkdtempSync(join(tmpdir(), 'wax-m9e-wrong-project-')),
  };

  await env.host.loadGraph({
    definition: definition('holder'),
    bindings: bindings(session.sessionId),
    project: env.project,
  });
  // This load fails in binding validation, after the reservation was taken.
  await assert.rejects(
    env.host.loadGraph({
      definition: definition('failed'),
      bindings: bindings(session.sessionId),
      project: wrongProject,
    }),
  );
  assert.equal(env.host.statusOf('failed'), undefined);
  // The holder's reference must survive the failed load's rollback.
  assert.deepEqual([...env.host.loadedSessionIds()], [session.sessionId]);

  assert.equal(await env.host.unload('holder'), true);
  assert.deepEqual([...env.host.loadedSessionIds()], []);

  // The session is reusable after the failed load and the holder are gone.
  await env.host.loadGraph({
    definition: definition('valid'),
    bindings: bindings(session.sessionId),
    project: env.project,
  });
  assert.ok(env.host.statusOf('valid') !== undefined);
  assert.equal(await env.host.unload('valid'), true);
});

test('loading a graph whose explicit session is busy succeeds', async (t) => {
  const fixture = makeFixtureEnv(new RecordingAdapter());
  fixture.adapter.holdSubmissions = true;
  const host = new LiveHiveHost({ registry: fixture.registry });
  t.after(async () => {
    fixture.adapter.releaseHeld();
    await host.dispose();
    await fixture.workspace.stop();
  });
  const session = await fixture.registry.create(fixture.project);
  await fixture.workspace.submit(session.sessionId, 'hold');
  await fixture.adapter.waitForSubmit(1);
  assert.equal(fixture.registry.isBusy(session.sessionId), true);

  const loaded = await host.loadGraph({
    definition: fastDefinition('busy-load', { only: forager('run {{message}}') }),
    bindings: bindings(session.sessionId),
    project: fixture.project,
  });
  assert.equal(loaded.graphId, 'busy-load');
  assert.equal(loaded.rest, true);
  assert.deepEqual([...host.loadedSessionIds()], [session.sessionId]);
  assert.deepEqual(fixture.adapter.allPrompts, ['hold']);
  assert.equal(await host.unload('busy-load'), true);
});

test('restoring a Honey snapshot with a busy explicit session succeeds', async (t) => {
  const fixture = makeFixtureEnv(new RecordingAdapter());
  const root = mkdtempSync(join(tmpdir(), 'wax-busy-restore-'));
  const honey = HoneyStore.forComposition(root, 'apiary', 'busy-restore');
  const host = new LiveHiveHost({ registry: fixture.registry, honeyForGraph: () => honey });
  t.after(async () => {
    fixture.adapter.releaseHeld();
    await host.dispose();
    await fixture.workspace.stop();
  });
  const session = await fixture.registry.create(fixture.project);
  const definition = fastDefinition('busy-restore', { only: forager('run {{message}}') });
  const graphBindings = bindings(session.sessionId);
  await host.loadGraph({ definition, bindings: graphBindings, project: fixture.project });
  await triggerRun(host, 'busy-restore', 'only', text('seed'));
  assert.equal(await host.unload('busy-restore'), true);
  assert.ok(honey.load() !== undefined);

  fixture.adapter.holdSubmissions = true;
  await fixture.workspace.submit(session.sessionId, 'hold');
  await fixture.adapter.waitForSubmit(2);
  assert.equal(fixture.registry.isBusy(session.sessionId), true);

  const restored = await host.loadGraph({
    definition,
    bindings: graphBindings,
    project: fixture.project,
  });
  assert.equal(restored.rest, true);
  assert.deepEqual(restored.recovery, { resumedHovers: [] });
  assert.deepEqual(fixture.adapter.allPrompts, ['run seed', 'hold']);
  assert.equal(await host.unload('busy-restore'), true);
});

test('a busy shared session does not run the second trigger and keeps the first', async (t) => {
  const fixture = makeFixtureEnv(new RecordingAdapter());
  fixture.adapter.holdSubmissions = true;
  const host = new LiveHiveHost({ registry: fixture.registry });
  t.after(async () => {
    await host.dispose();
    await fixture.workspace.stop();
  });
  const session = await fixture.registry.create(fixture.project);
  const load = (id: string): Promise<unknown> =>
    host.loadGraph({
      definition: fastDefinition(id, { only: forager(`run ${id} {{message}}`) }),
      bindings: bindings(session.sessionId),
      project: fixture.project,
    });
  await load('first');
  await load('second');

  await host.trigger('first', 'only', { message: 'one' });
  await fixture.adapter.waitForSubmit(1);

  // The adapter does not advertise `queue`, so the Workspace refuses the
  // overlap. Delivery still succeeds (the control plane does not own execution
  // state); the refused execution never runs and the field stays observable.
  await host.trigger('second', 'only', { message: 'two' });
  await waitUntil(
    () => host.statusOf('second')?.rest === true,
    'the refused second delivery to settle',
  );
  assert.equal(fixture.adapter.allPrompts.length, 1);

  fixture.adapter.holdSubmissions = false;
  fixture.adapter.releaseHeld();
  await waitUntil(
    () => host.statusOf('first')?.rest === true,
    'the held first execution to settle',
  );
  // The second delivery never reached the native adapter: its execution was
  // refused while the shared session was busy.
  assert.equal(fixture.adapter.allPrompts.length, 1);
});
