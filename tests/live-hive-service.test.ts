import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';

import {
  LiveHiveHost,
} from '../src/daemon/graph-host.js';
import { HiveTemplateStore } from '../src/live-hive/hive-template.js';
import { LiveHiveStore } from '../src/live-hive/live-hive.js';
import { LiveHiveService, LiveHiveServiceError } from '../src/live-hive/live-hive-service.js';
import type { LiveHive } from '../src/live-hive/types.js';
import type { Project } from '../src/project/kernel.js';
import { SessionRegistry } from '../src/session/session-registry.js';
import { Workspace } from '../src/session/workspace.js';
import { HoneyStore } from '../src/storage/honey.js';
import { FakeAdapter } from './support/fake-adapter.js';
import { simpleLiveHive, simpleTemplate } from './support/live-hive-fixtures.js';

/**
 * Trigger a fixture live and wait for its field to settle. Delivery returns no
 * run identity; the LiveHive's own status is the execution state.
 */
async function triggerNow(
  host: LiveHiveHost,
  service: LiveHiveService,
  liveId: string,
  beeId: string,
  input: string,
): Promise<void> {
  await service.trigger(liveId, beeId, input);
  const deadline = Date.now() + 2_000;
  while (host.statusOf(liveId)?.rest !== true) {
    if (Date.now() >= deadline) {
      throw new Error(`live '${liveId}' did not reach Rest`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

interface Harness {
  readonly adapter: FakeAdapter;
  readonly workspace: Workspace;
  readonly registry: SessionRegistry;
  readonly project: Project;
  readonly root: string;
  readonly host: LiveHiveHost;
  readonly templates: HiveTemplateStore;
  readonly service: LiveHiveService;
}

function setup(t: TestContext): Harness {
  const adapter = new FakeAdapter({ output: 'dispatched' });
  const workspace = new Workspace(adapter);
  const registry = new SessionRegistry({ workspaces: new Map([['fake', workspace]]) });
  const project: Project = {
    id: 'service-project',
    directory: mkdtempSync(join(tmpdir(), 'wax-service-project-')),
  };
  const root = mkdtempSync(join(tmpdir(), 'wax-service-state-'));
  const host = new LiveHiveHost({
    registry,
    honeyForGraph: (graphId) => HoneyStore.forComposition(root, 'apiary', graphId),
  });
  const templates = new HiveTemplateStore(join(root, 'templates'));
  const service = new LiveHiveService({
    liveHiveHost: host,
    registry,
    livesRoot: join(root, 'lives'),
    templateStore: templates,
    defaultProject: project,
    honeyForGraph: (id) => HoneyStore.forComposition(root, 'apiary', id),
  });
  t.after(async () => {
    await host.dispose();
    await workspace.stop();
  });
  return {
    adapter,
    workspace,
    registry,
    project,
    root,
    host,
    templates,
    service,
  };
}

async function boundLive(harness: Harness): Promise<LiveHive> {
  const base = simpleLiveHive();
  const draft = await harness.registry.create(harness.project, {
    harness: 'fake',
    model: 'draft-model',
  });
  const review = await harness.registry.create(harness.project, {
    harness: 'fake',
    reasoning: 'review-reasoning',
  });
  const done = await harness.registry.create(harness.project, { harness: 'fake' });
  return {
    ...base,
    bindings: {
      draft: draft.sessionId,
      review: review.sessionId,
      done: done.sessionId,
    },
  };
}

test('LiveHiveService new/trigger/save/unload/load round-trips one live', async (t) => {
  const harness = setup(t);
  const live = await boundLive(harness);
  const created = await harness.service.new(live);
  assert.equal(created.liveId, 'demo');
  assert.equal(created.status.graphId, 'demo');
  const livePath = join(harness.root, 'lives', 'demo', 'live.json');
  assert.equal(existsSync(livePath), true);
  assert.deepEqual(JSON.parse(readFileSync(livePath, 'utf8')), live);
  assert.equal(harness.host.statusOf('demo')?.rest, true);
  assert.equal(harness.service.read.list().find((entry) => entry.liveId === 'demo')?.state, 'loaded');

  await triggerNow(harness.host, harness.service, 'demo', 'draft', 'hello');
  assert.equal(harness.host.statusOf('demo')?.rest, true);
  const output = harness.service.read.output('demo');
  assert.equal(output.liveId, 'demo');
  assert.deepEqual(
    output.outputs.find((entry) => entry.nodeId === 'draft')?.value,
    { message: 'dispatched' },
  );

  const saved = await harness.service.save('demo');
  assert.equal(saved.graphId, 'demo');
  assert.equal(harness.host.statusOf('demo')?.rest, true);
  assert.ok(harness.host.outputsOf('demo').size > 0);

  const inspected = harness.service.read.inspect('demo');
  assert.equal(inspected.liveId, 'demo');
  assert.equal(inspected.status?.graphId, 'demo');
  assert.ok(inspected.outputs.length > 0);

  assert.equal(await harness.service.unload('demo'), true);
  assert.equal(harness.host.statusOf('demo'), undefined);
  assert.equal(existsSync(livePath), true);
  const unloadedInspect = harness.service.read.inspect('demo');
  assert.equal(unloadedInspect.status, undefined);
  assert.deepEqual(unloadedInspect.outputs, []);
  assert.equal(harness.service.read.list().find((entry) => entry.liveId === 'demo')?.state, 'unloaded');
  // The field released its memory-only outputs on unload.
  assert.throws(() => harness.service.read.output('demo'), /not loaded/);
  const loaded = await harness.service.load('demo');
  assert.equal(loaded.status.graphId, 'demo');
  assert.equal(harness.host.statusOf('demo')?.rest, true);
  assert.deepEqual(JSON.parse(readFileSync(livePath, 'utf8')), live);
  assert.deepEqual(harness.service.read.output('demo').outputs, []);
});

test('LiveHiveService compose/instantiate uses template defaults and creates fresh_once lazily', async (t) => {
  const harness = setup(t);
  const template = {
    ...simpleTemplate(),
    schedules: [{ scheduleId: 'tick', targetBee: 'draft', everyMs: 60_000 }],
  };
  assert.deepEqual(harness.service.compose(template), template);
  assert.deepEqual(harness.service.listTemplates().map((entry) => entry.templateId), ['starter']);

  const instantiated = await harness.service.instantiate(
    'starter',
    'instantiated',
    {
      draft: { harness: 'fake', model: 'override-model' },
      review: { harness: 'fake' },
      done: { harness: 'fake' },
    },
  );
  assert.equal(instantiated.status.graphId, 'instantiated');
  assert.equal(existsSync(join(harness.root, 'lives', 'instantiated', 'live.json')), true);
  assert.deepEqual(
    JSON.parse(
      readFileSync(join(harness.root, 'lives', 'instantiated', 'live.json'), 'utf8'),
    )['schedules'],
    template.schedules,
  );
  // Only the two ordinary fresh bees create a session at load; fresh_once is lazy.
  assert.equal(harness.registry.list().length, 2);
  assert.equal(
    harness.registry.list().some((record) => record.model === 'override-model'),
    false,
  );
  assert.equal(harness.host.statusOf('instantiated')?.rest, true);
  await triggerNow(harness.host, harness.service, 'instantiated', 'draft', 'x');
  assert.equal(harness.host.statusOf('instantiated')?.rest, true);
  assert.equal(harness.registry.list().length, 3);
  const draft = harness.registry.list().find((record) => record.model === 'override-model');
  assert.ok(draft !== undefined);
  const persisted = JSON.parse(
    readFileSync(join(harness.root, 'lives', 'instantiated', 'live.json'), 'utf8'),
  ) as LiveHive;
  assert.deepEqual(persisted.bindings, { draft: draft.sessionId });
});

test('LiveHiveService migrate replaces structure explicitly without LiveHive-copy semantics', async (t) => {
  const harness = setup(t);
  const live = await boundLive(harness);
  await harness.service.new(live);
  const next: LiveHive = {
    ...live,
    bees: {
      ...live.bees,
      draft: {
        ...live.bees['draft']!,
        config: { connection: 'fake', prompt: 'changed {{message}}' },
      },
    },
  };
  const migrated = await harness.service.migrate('demo', next);
  assert.equal(migrated.status.graphId, 'demo');
  assert.equal(harness.host.statusOf('demo')?.rest, true);
  assert.deepEqual(
    JSON.parse(readFileSync(join(harness.root, 'lives', 'demo', 'live.json'), 'utf8')),
    next,
  );
});

test('LiveHiveService list includes disk-only lives and skips non-live dirs', async (t) => {
  const harness = setup(t);
  const disk = { ...simpleLiveHive(), liveId: 'disk-only' };
  const path = join(harness.root, 'lives', 'disk-only', 'live.json');
  mkdirSync(join(harness.root, 'lives', 'garbage'), { recursive: true });
  new LiveHiveStore(path).save(disk);

  const entries = harness.service.read.list();
  assert.deepEqual(entries.map((entry) => entry.liveId), ['disk-only']);
  assert.equal(entries[0]?.state, 'unloaded');
  assert.equal(entries[0]?.status, undefined);
});

test('LiveHiveService rejects invalid, unknown and unsafe live inputs', async (t) => {
  const harness = setup(t);
  await assert.rejects(
    harness.service.new({ ...simpleLiveHive(), schemaVersion: 2 } as unknown as LiveHive),
    LiveHiveServiceError,
  );
  await assert.rejects(harness.service.load('missing'), /not loaded/);
  await assert.rejects(harness.service.load('../escape'), LiveHiveServiceError);
  await assert.rejects(harness.service.trigger('demo', 'draft', 'x'), /Graph is not loaded/);
  await assert.rejects(
    harness.service.new({ ...simpleLiveHive(), liveId: '../escape' } as LiveHive),
    LiveHiveServiceError,
  );
});

test('always_fresh creates a new session per activation and persists no binding', async (t) => {
  const harness = setup(t);
  const liveId = 'always-fresh';
  const live: LiveHive = {
    schemaVersion: 1,
    liveId,
    bees: {
      only: {
        kind: 'forager',
        config: { connection: 'fake', prompt: 'run {{message}}' },
        outgoing: [],
        sessionMode: 'always_fresh',
      },
    },
    beelines: {},
    bindings: {},
  };
  await harness.service.new(live);
  await triggerNow(harness.host, harness.service, liveId, 'only', 'first');
  await triggerNow(harness.host, harness.service, liveId, 'only', 'second');

  assert.equal(harness.adapter.displayNames.length, 2);
  assert.equal(harness.adapter.prompts.length, 2);
  const persisted = JSON.parse(
    readFileSync(join(harness.root, 'lives', liveId, 'live.json'), 'utf8'),
  ) as LiveHive;
  assert.deepEqual(persisted.bindings, {});
});

test('trigger lazy-loads an unloaded live when live.json and Honey exist', async (t) => {
  const harness = setup(t);
  const live = await boundLive(harness);
  await harness.service.new(live);
  await triggerNow(harness.host, harness.service, 'demo', 'draft', 'hello');
  assert.equal(await harness.service.unload('demo'), true);
  assert.equal(harness.host.statusOf('demo'), undefined);
  assert.equal(existsSync(join(harness.root, 'lives', 'demo', 'live.json')), true);

  // No explicit load: the delivery loads the same field and then hands off.
  await harness.service.trigger('demo', 'draft', 'again');
  assert.notEqual(harness.host.statusOf('demo'), undefined);
  const deadline = Date.now() + 2_000;
  while (harness.host.statusOf('demo')?.rest !== true) {
    if (Date.now() >= deadline) {
      throw new Error('the lazy-loaded delivery did not reach Rest');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await triggerNow(harness.host, harness.service, 'demo', 'draft', 'third');
  assert.equal(harness.host.statusOf('demo')?.rest, true);
});

test('answer lazy-loads an unloaded live and its persisted user hover', async (t) => {
  const harness = setup(t);
  const live: LiveHive = {
    schemaVersion: 1,
    liveId: 'ask-live',
    bees: {
      ask: {
        kind: 'user',
        config: { modality: 'text', prompt: 'Name?' },
        outgoing: [],
      },
    },
    beelines: {},
    bindings: {},
  };
  await harness.service.new(live);
  await harness.service.trigger('ask-live', 'ask', 'waiting');
  const deadline = Date.now() + 2_000;
  while (harness.host.statusOf('ask-live')?.hovered !== true) {
    if (Date.now() >= deadline) {
      throw new Error('the user hover did not open');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(await harness.service.unload('ask-live'), true);
  assert.equal(harness.host.statusOf('ask-live'), undefined);

  await harness.service.answer('ask-live', 'ask', 'Ada');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(harness.host.statusOf('ask-live')?.rest, true);
  assert.deepEqual(
    harness.host.outputsOf('ask-live').get('ask'),
    { message: 'Ada' },
  );
});

test('trigger lazy-loads a live.json-only hive from an empty field without Honey', async (t) => {
  const harness = setup(t);
  const live = await boundLive(harness);
  const id = 'disk-trigger';
  const livePath = join(harness.root, 'lives', id, 'live.json');
  new LiveHiveStore(livePath).save({ ...live, liveId: id });
  const honey = HoneyStore.forComposition(harness.root, 'apiary', id);
  assert.equal(existsSync(livePath), true);
  assert.equal(honey.exists(), false);
  assert.equal(harness.host.statusOf(id), undefined);

  await triggerNow(harness.host, harness.service, id, 'draft', 'first');
  assert.notEqual(harness.host.statusOf(id), undefined);
  assert.equal(harness.host.statusOf(id)?.rest, true);
  assert.deepEqual(harness.host.outputsOf(id).get('done'), { message: 'dispatched' });
});

test('answer lazy-loads a live.json-only hive before rejecting a missing hover', async (t) => {
  const harness = setup(t);
  const id = 'disk-answer';
  const live: LiveHive = {
    schemaVersion: 1,
    liveId: id,
    bees: {
      ask: {
        kind: 'user',
        config: { modality: 'text', prompt: 'Name?' },
        outgoing: [],
      },
    },
    beelines: {},
    bindings: {},
  };
  new LiveHiveStore(join(harness.root, 'lives', id, 'live.json')).save(live);
  const honey = HoneyStore.forComposition(harness.root, 'apiary', id);
  assert.equal(honey.exists(), false);
  assert.equal(harness.host.statusOf(id), undefined);

  await assert.rejects(harness.service.answer(id, 'ask', 'Ada'), /no-hover/);
  assert.notEqual(harness.host.statusOf(id), undefined);
  assert.equal(harness.host.statusOf(id)?.rest, true);
});

test('delivery without live.json remains not loaded for trigger and answer', async (t) => {
  const harness = setup(t);
  assert.equal(existsSync(join(harness.root, 'lives', 'ghost', 'live.json')), false);
  await assert.rejects(harness.service.trigger('ghost', 'draft', 'x'), /Graph is not loaded/);
  await assert.rejects(harness.service.answer('ghost', 'ask', 'x'), /Graph is not loaded/);
  assert.equal(harness.host.statusOf('ghost'), undefined);
});

test('lazy-load still fails closed for an existing incompatible Honey snapshot', async (t) => {
  const harness = setup(t);
  const id = 'bad-honey';
  const live: LiveHive = {
    schemaVersion: 1,
    liveId: id,
    bees: {
      only: {
        kind: 'forager',
        config: { connection: 'fake', prompt: 'run {{message}}' },
        outgoing: [],
        sessionMode: 'always_fresh',
      },
    },
    beelines: {},
    bindings: {},
  };
  new LiveHiveStore(join(harness.root, 'lives', id, 'live.json')).save(live);
  const honey = HoneyStore.forComposition(harness.root, 'apiary', id);
  mkdirSync(dirname(honey.paths.field), { recursive: true });
  writeFileSync(honey.paths.field, '{"schemaVersion":1}', 'utf8');
  assert.equal(honey.exists(), true);

  await assert.rejects(harness.service.trigger(id, 'only', 'x'), /Failed to load Honey/);
  assert.equal(harness.host.statusOf(id), undefined);
});

test('post-registration failure in the no-Honey lazy path propagates', async (t) => {
  const harness = setup(t);
  const live = await boundLive(harness);
  const id = 'sync-fail';
  new LiveHiveStore(join(harness.root, 'lives', id, 'live.json')).save({ ...live, liveId: id });
  const repository = (
    harness.service as unknown as {
      repository: { saveLive(live: LiveHive): void };
    }
  ).repository;
  repository.saveLive = () => {
    throw new Error('sync bindings failed');
  };

  await assert.rejects(harness.service.trigger(id, 'draft', 'first'), /sync bindings failed/);
  assert.notEqual(harness.host.statusOf(id), undefined);
});
