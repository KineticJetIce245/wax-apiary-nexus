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
