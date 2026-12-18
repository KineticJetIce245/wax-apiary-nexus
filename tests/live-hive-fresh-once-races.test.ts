import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';

import type { LiveHive } from '../src/live-hive/types.js';
import {
  ControlledAdapter,
  delay,
  freshOnceLive,
  livePath,
  readLive,
  repositoryOf,
  setupFreshOnce as setup,
  waitUntil,
} from './support/fresh-once-harness.js';

test('unload during in-flight lazy activation keeps late result and never promotes stale', async (t) => {
  const adapter = new ControlledAdapter();
  const harness = setup(t, adapter, { honey: true });
  const liveId = 'lazy-late-unload';
  await harness.service.new(freshOnceLive(liveId));
  await harness.service.trigger(liveId, 'only', 'first');
  await waitUntil(() => adapter.held.length === 1, 'held lazy activation');
  const session = harness.registry.list()[0];
  assert.ok(session !== undefined);
  assert.equal(await harness.service.unload(liveId), true);
  assert.equal(harness.host.statusOf(liveId), undefined);
  assert.deepEqual(readLive(harness, liveId).bindings, {});

  adapter.release(0);
  await waitUntil(
    () =>
      harness.host.statusOf(liveId)?.rest === true &&
      harness.host.outputsOf(liveId).get('only') !== undefined,
    'late result reload',
  );
  assert.deepEqual(harness.host.outputsOf(liveId).get('only'), { message: 'dispatched' });
  assert.equal(harness.host.bindingsOf(liveId).get('only'), session.sessionId);
  assert.equal(adapter.displayNames.length, 1);
  assert.equal(harness.registry.list().length, 1);
  assert.deepEqual(readLive(harness, liveId).bindings, {});
});

test('old generation completion cannot overwrite a newer reloaded binding', async (t) => {
  const adapter = new ControlledAdapter();
  const harness = setup(t, adapter);
  const liveId = 'lazy-race-reload';
  await harness.service.new(freshOnceLive(liveId));
  await harness.service.trigger(liveId, 'only', 'gen1');
  await waitUntil(() => adapter.held.length === 1, 'gen1 held');
  const first = harness.registry.list()[0];
  assert.ok(first !== undefined);
  assert.equal(await harness.service.unload(liveId), true);
  await harness.service.load(liveId);
  assert.deepEqual(readLive(harness, liveId).bindings, {});

  await harness.service.trigger(liveId, 'only', 'gen2');
  await waitUntil(() => adapter.held.length === 2, 'gen2 held');
  const second = harness.registry.list().find((record) => record.sessionId !== first.sessionId);
  assert.ok(second !== undefined);
  adapter.release(1);
  await waitUntil(
    () => readLive(harness, liveId).bindings['only'] === second.sessionId,
    'gen2 promoted',
  );
  assert.equal(harness.host.bindingsOf(liveId).get('only'), second.sessionId);
  adapter.release(0);
  await delay();
  assert.deepEqual(readLive(harness, liveId).bindings, { only: second.sessionId });
  assert.equal(harness.host.bindingsOf(liveId).get('only'), second.sessionId);
});

test('old generation completion cannot overwrite a migrated live binding', async (t) => {
  const adapter = new ControlledAdapter();
  const harness = setup(t, adapter);
  const liveId = 'lazy-race-migrate';
  await harness.service.new(freshOnceLive(liveId));
  await harness.service.trigger(liveId, 'only', 'gen1');
  await waitUntil(() => adapter.held.length === 1, 'gen1 held');
  const first = harness.registry.list()[0];
  assert.ok(first !== undefined);
  const base = freshOnceLive(liveId);
  const bee = base.bees['only'];
  assert.ok(bee !== undefined);
  const migrated: LiveHive = {
    ...base,
    bees: {
      only: { ...bee, config: { connection: 'fake', prompt: 'migrated {{message}}' } },
    },
  };
  await harness.service.migrate(liveId, migrated);
  assert.deepEqual(readLive(harness, liveId).bindings, {});

  await harness.service.trigger(liveId, 'only', 'gen2');
  await waitUntil(() => adapter.held.length === 2, 'gen2 held');
  const second = harness.registry.list().find((record) => record.sessionId !== first.sessionId);
  assert.ok(second !== undefined);
  adapter.release(1);
  await waitUntil(
    () => readLive(harness, liveId).bindings['only'] === second.sessionId,
    'gen2 promoted',
  );
  adapter.release(0);
  await delay();
  assert.deepEqual(readLive(harness, liveId).bindings, { only: second.sessionId });
  assert.equal(readLive(harness, liveId).bees['only']?.config['prompt'], 'migrated {{message}}');
});

test('host TTL sweep invalidates promotion from an in-flight lazy activation', async (t) => {
  const adapter = new ControlledAdapter();
  let now = 1_000;
  const harness = setup(t, adapter, { idleTtlMs: 100, now: () => now });
  const liveId = 'lazy-sweep-race';
  await harness.service.new(freshOnceLive(liveId));
  await harness.service.trigger(liveId, 'only', 'first');
  await waitUntil(() => adapter.held.length === 1, 'held lazy activation');
  const session = harness.registry.list()[0];
  assert.ok(session !== undefined);
  now += 100;
  const report = await harness.host.sweep();
  assert.deepEqual(report.unloaded, [liveId]);
  assert.equal(harness.host.statusOf(liveId), undefined);
  adapter.release(0);
  await delay();
  assert.deepEqual(readLive(harness, liveId).bindings, {});
  assert.deepEqual(repositoryOf(harness).cacheGet(liveId)?.bindings, {});
});

test('host dispose invalidates promotion from an in-flight lazy activation', async (t) => {
  const adapter = new ControlledAdapter();
  const harness = setup(t, adapter);
  const liveId = 'lazy-dispose-race';
  await harness.service.new(freshOnceLive(liveId));
  await harness.service.trigger(liveId, 'only', 'first');
  await waitUntil(() => adapter.held.length === 1, 'held lazy activation');
  await harness.host.dispose();
  adapter.release(0);
  await delay();
  assert.deepEqual(readLive(harness, liveId).bindings, {});
  assert.deepEqual(repositoryOf(harness).cacheGet(liveId)?.bindings, {});
});

test('host-internal late reload arms promotion for a never-triggered lazy bee', async (t) => {
  const adapter = new ControlledAdapter();
  const harness = setup(t, adapter, { honey: true });
  const liveId = 'lazy-late-second';
  const base = freshOnceLive(liveId);
  const bee = base.bees['only'];
  assert.ok(bee !== undefined);
  const live: LiveHive = {
    ...base,
    bees: {
      first: { ...bee, config: { connection: 'fake', prompt: 'first {{message}}' } },
      second: { ...bee, config: { connection: 'fake', prompt: 'second {{message}}' } },
    },
  };
  await harness.service.new(live);
  await harness.service.trigger(liveId, 'first', 'one');
  await waitUntil(() => adapter.held.length === 1, 'first held');
  const firstSession = harness.registry.list()[0];
  assert.ok(firstSession !== undefined);
  assert.equal(await harness.service.unload(liveId), true);
  adapter.release(0);
  await waitUntil(
    () =>
      harness.host.statusOf(liveId)?.rest === true &&
      harness.host.outputsOf(liveId).get('first') !== undefined,
    'late reload first',
  );
  assert.deepEqual(readLive(harness, liveId).bindings, {});
  await harness.service.trigger(liveId, 'second', 'one');
  await waitUntil(() => adapter.held.length === 1, 'second held');
  const secondSession = harness.registry
    .list()
    .find((record) => record.sessionId !== firstSession.sessionId);
  assert.ok(secondSession !== undefined);
  adapter.release(0);
  await waitUntil(
    () => readLive(harness, liveId).bindings['second'] === secondSession.sessionId,
    'second promoted',
  );
  await harness.service.save(liveId);
  assert.equal(await harness.service.unload(liveId), true);
  await harness.service.load(liveId);
  const createdBefore = adapter.displayNames.length;
  await harness.service.trigger(liveId, 'second', 'two');
  await waitUntil(() => adapter.held.length === 1, 'reloaded second held');
  adapter.release(0);
  await waitUntil(() => harness.host.statusOf(liveId)?.rest === true, 'reloaded second rest');
  assert.equal(adapter.displayNames.length, createdBefore);
  assert.equal(readLive(harness, liveId).bindings['second'], secondSession.sessionId);
});

test('refused unload leaves live.json bytes and repository cache untouched', async (t) => {
  const harness = setup(t);
  const liveId = 'lazy-refused-unload';
  await harness.service.new(freshOnceLive(liveId));
  const rawBefore = readFileSync(livePath(harness, liveId), 'utf8');
  writeFileSync(livePath(harness, liveId), `${rawBefore} `, 'utf8');
  const mutated = readFileSync(livePath(harness, liveId), 'utf8');
  const cacheBefore = repositoryOf(harness).cacheGet(liveId)?.bindings;
  const graphs = (harness.host as unknown as {
    context: { graphs: { pin(id: string): void; unpin(id: string): void } };
  }).context.graphs;
  graphs.pin(liveId);
  assert.equal(await harness.service.unload(liveId), false);
  assert.equal(readFileSync(livePath(harness, liveId), 'utf8'), mutated);
  assert.deepEqual(repositoryOf(harness).cacheGet(liveId)?.bindings, cacheBefore ?? {});
  graphs.unpin(liveId);
});
