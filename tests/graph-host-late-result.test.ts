import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { LiveHiveHost } from '../src/daemon/graph-host.js';
import { HoneyStore } from '../src/storage/honey.js';
import {
  allFresh,
  fastDefinition,
  makeEnv,
  waitUntil,
} from './support/graph-host-fixtures.js';

const forager = { kind: 'forager', config: { connection: 'fake', prompt: '{{message}}' } };

async function pendingOutcomeSurvivesReloadFailure(): Promise<void> {
  const env = makeEnv();
  const graphId = 'late-retry';
  const honey = HoneyStore.forComposition(mkdtempSync(join(tmpdir(), 'wax-late-')), 'apiary', graphId);
  const host = new LiveHiveHost({ registry: env.registry, honeyForGraph: () => honey });
  const definition = fastDefinition(graphId, { a: forager, b: forager });
  let failNextLoad = false;
  const load = honey.load.bind(honey);
  honey.load = () => {
    if (failNextLoad) {
      failNextLoad = false;
      throw new Error('injected reload failure');
    }
    return load();
  };

  try {
    env.adapter.holdSubmissions = true;
    await host.loadGraph({ definition, bindings: allFresh(definition), project: env.project });
    await host.trigger(graphId, 'a', { message: 'a' });
    await host.trigger(graphId, 'b', { message: 'b' });
    await env.adapter.waitForSubmit(2);
    await host.unload(graphId);
    failNextLoad = true;

    env.adapter.releaseHeld(1);
    env.adapter.releaseHeld(1);
    await waitUntil(() => host.statusOf(graphId)?.rest === true, 'retried late results', 5_000);
    assert.deepEqual([...host.outputsOf(graphId).keys()].sort(), ['a', 'b']);
  } finally {
    await host.dispose();
    await env.workspace.stop();
  }
}

test('a transient reload failure retries pending late outcomes', async () => {
  await pendingOutcomeSurvivesReloadFailure();
});

for (const queue of [false, true]) {
  test(`late results from two active Bees survive unload (queue=${String(queue)})`, async () => {
    const env = makeEnv();
    const graphId = 'late-two';
    const honey = HoneyStore.forComposition(
      mkdtempSync(join(tmpdir(), 'wax-late-')),
      'apiary',
      graphId,
    );
    const host = new LiveHiveHost({
      registry: env.registry,
      honeyForGraph: () => honey,
    });
    const definition = fastDefinition(graphId, { a: forager, b: forager });

    try {
      // The fake adapter has no FIFO for the first pass; the second pass proves
      // the same path also works when the adapter would admit a queued prompt.
      (env.adapter.capabilities as { queue?: boolean }).queue = queue;
      env.adapter.holdSubmissions = true;
      await host.loadGraph({ definition, bindings: allFresh(definition), project: env.project });
      await host.trigger(graphId, 'a', { message: 'a' });
      await host.trigger(graphId, 'b', { message: 'b' });
      await env.adapter.waitForSubmit(2);

      assert.equal(await host.unload(graphId), true);
      assert.equal(host.statusOf(graphId), undefined);

      env.adapter.releaseHeld(1);
      await waitUntil(() => host.statusOf(graphId) !== undefined, 'first late result reload', 5_000);
      await waitUntil(
        () => host.outputsOf(graphId).has('a'),
        'first late result applies',
        5_000,
      );

      env.adapter.releaseHeld(1);
      await waitUntil(() => host.statusOf(graphId)?.rest === true, 'both late results rest', 5_000);

      const outputs = host.outputsOf(graphId);
      assert.deepEqual([...outputs.keys()].sort(), ['a', 'b']);
      assert.match(JSON.stringify(outputs.get('a')), /reply\(native-\d\):a/);
      assert.match(JSON.stringify(outputs.get('b')), /reply\(native-\d\):b/);
    } finally {
      await host.dispose();
      await env.workspace.stop();
    }
  });
}

test('late result after unload reloads lazy fresh_once bindings and continues', async (t) => {
  const env = makeEnv();
  const graphId = 'late-lazy-once';
  const honey = HoneyStore.forComposition(mkdtempSync(join(tmpdir(), 'wax-late-lazy-')), 'apiary', graphId);
  const host = new LiveHiveHost({ registry: env.registry, honeyForGraph: () => honey });
  const first = { kind: 'forager', config: { connection: 'fake', prompt: 'first {{message}}' } };
  const second = { kind: 'forager', config: { connection: 'fake', prompt: 'second {{message}}' } };
  const definition = fastDefinition(graphId, { first, second }, [
    { id: 'e1', from: 'first', to: 'second' },
  ]);
  try {
    env.adapter.holdSubmissions = true;
    await host.loadGraph({
      definition,
      bindings: {
        first: { kind: 'fresh', mode: 'lazy_once' },
        second: { kind: 'fresh', mode: 'lazy_once' },
      },
      project: env.project,
    });
    assert.deepEqual(env.adapter.createdNativeIds, []);
    await host.trigger(graphId, 'first', { message: 'one' });
    await env.adapter.waitForSubmit(1);
    assert.equal(await host.unload(graphId), true);
    assert.equal(host.statusOf(graphId), undefined);
    assert.deepEqual(env.adapter.createdNativeIds, ['native-1']);

    env.adapter.holdSubmissions = false;
    env.adapter.releaseHeld(1);
    await waitUntil(
      () =>
        host.statusOf(graphId)?.rest === true &&
        host.outputsOf(graphId).has('first') &&
        host.outputsOf(graphId).has('second'),
      'late lazy reload and continuation',
      5_000,
    );
    assert.deepEqual(env.adapter.createdNativeIds, ['native-1', 'native-2']);
    assert.deepEqual(env.adapter.promptsByNative.get('native-1'), ['first one']);
    const outputs = host.outputsOf(graphId);
    assert.deepEqual(outputs.get('first'), { message: 'reply(native-1):first one' });
    assert.match(
      JSON.stringify(outputs.get('second')),
      /reply\(native-2\):second reply\(native-1\):first one/,
    );
  } finally {
    await host.dispose();
    await env.workspace.stop();
  }
});
