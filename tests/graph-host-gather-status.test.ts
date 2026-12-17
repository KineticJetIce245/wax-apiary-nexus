import assert from 'node:assert/strict';
import test from 'node:test';

import { LiveHiveHost } from '../src/daemon/graph-host.js';
import {
  FakeClock,
  allFresh,
  fastDefinition,
  makeEnv,
  nodeStatus,
  waitUntil,
} from './support/graph-host-fixtures.js';

function gatherCount(host: LiveHiveHost, graphId: string): number | undefined {
  return host
    .statusOf(graphId)
    ?.nodes.find((node) => node.nodeId === 'gather')
    ?.gathers;
}

function createHost() {
  const env = makeEnv();
  const clock = new FakeClock(1_000);
  const host = new LiveHiveHost({ registry: env.registry, now: clock.now });
  return { env, host };
}

test('inspect gathers counts every incomplete assemble packet and tracks Rest', async (t) => {
  const { env, host } = createHost();
  t.after(async () => {
    await host.dispose();
    await env.workspace.stop();
  });
  const definition = fastDefinition('gather-counts', {
    gather: {
      kind: 'gather',
      config: {
        strategy: 'assemble',
        assembleQueueMax: 4,
        types: {
          a: { match: { path: 'role', equals: 'a' }, count: 1, reads: ['message'] },
          b: { match: { path: 'role', equals: 'b' }, count: 1, reads: ['message'] },
        },
      },
    },
  });
  await host.loadGraph({ definition, bindings: allFresh(definition), project: env.project });
  const trigger = (value: Record<string, string>) =>
    host.trigger('gather-counts', 'gather', value);

  await trigger({ role: 'a', message: 'a1' });
  await waitUntil(() => gatherCount(host, 'gather-counts') === 1, 'the first packet to open');
  assert.equal(host.statusOf('gather-counts')?.rest, false);
  await trigger({ role: 'a', message: 'a2' });
  await waitUntil(() => gatherCount(host, 'gather-counts') === 2, 'the second packet to open');
  let status = host.statusOf('gather-counts');
  assert.ok(status !== undefined);
  assert.equal(status.rest, false);
  assert.equal(nodeStatus(status, 'gather').gathers, 2);
  await trigger({ role: 'b', message: 'b1' });
  await waitUntil(
    () => gatherCount(host, 'gather-counts') === 1 && host.outputsOf('gather-counts').has('gather'),
    'the first packet to emit',
  );
  assert.deepEqual(host.outputsOf('gather-counts').get('gather'), { a: ['a1'], b: ['b1'] });
  await trigger({ role: 'b', message: 'b2' });
  await waitUntil(
    () => gatherCount(host, 'gather-counts') === 0 && host.statusOf('gather-counts')?.rest === true,
    'the second packet to emit and rest',
  );
  assert.deepEqual(host.outputsOf('gather-counts').get('gather'), { a: ['a2'], b: ['b2'] });
});

test('inspect gathers counts a non-empty batch queue as one and resets on flush', async (t) => {
  const { env, host } = createHost();
  t.after(async () => {
    await host.dispose();
    await env.workspace.stop();
  });
  const definition = fastDefinition('batch-counts', {
    gather: {
      kind: 'gather',
      config: {
        strategy: 'batch',
        batch: { signal: { path: 'secrete', equals: true } },
        types: {
          t: { match: { path: 'role', equals: 't' }, reads: ['message'] },
        },
      },
    },
  });
  await host.loadGraph({ definition, bindings: allFresh(definition), project: env.project });
  await host.trigger('batch-counts', 'gather', { role: 't', message: 'one' });
  await waitUntil(() => gatherCount(host, 'batch-counts') === 1, 'the batch queue to fill');
  assert.equal(host.statusOf('batch-counts')?.rest, false);
  await host.trigger('batch-counts', 'gather', { secrete: true });
  await waitUntil(
    () => gatherCount(host, 'batch-counts') === 0 && host.statusOf('batch-counts')?.rest === true,
    'the batch flush to rest',
  );
  assert.deepEqual(host.outputsOf('batch-counts').get('gather'), { t: ['one'] });
});
