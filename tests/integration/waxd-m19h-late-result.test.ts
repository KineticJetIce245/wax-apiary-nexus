import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { waitForRest } from '../support/control-server-http.js';
import {
  startDshHarness,
  stopDshHarness,
  type DshHarness,
  waitForBusySessions,
} from './m19h-native-support.js';

const dshRoot = process.env.DSH_ROOT;
const builtCli =
  dshRoot === undefined ? undefined : join(dshRoot, 'apps', 'cli', 'lib', 'bin.js');
const hasKey =
  process.env.OPENCODE_API_KEY !== undefined &&
  process.env.OPENCODE_API_KEY.trim() !== '';
const integrationOptions = {
  skip:
    dshRoot === undefined || builtCli === undefined || !existsSync(builtCli) || !hasKey
      ? 'Real late-result test needs DSH_ROOT (built CLI) and OPENCODE_API_KEY'
      : false,
  timeout: 300_000,
};

function live(): Record<string, unknown> {
  const prompt =
    'Use the shell tool to run the command `node -e "setTimeout(() => {}, 12000)"` ' +
    'in the current directory. Do not answer before the command finishes. ' +
    'Then reply with the word finished.';
  return {
    schemaVersion: 1,
    liveId: 'm19h-late-two',
    bees: {
      a: { kind: 'forager', config: { connection: 'dsh', prompt }, outgoing: [] },
      b: { kind: 'forager', config: { connection: 'dsh', prompt }, outgoing: [] },
    },
    beelines: {},
    bindings: {},
  };
}

async function driveTwoLateResults(harness: DshHarness): Promise<void> {
  const loaded = await harness.request('POST', '/lives', {
    live: live(),
    project: harness.project,
  });
  assert.equal(loaded.status, 200, JSON.stringify(loaded.body));
  assert.equal((await harness.request('GET', '/sessions')).body['sessions'].length, 2);
  for (const beeId of ['a', 'b']) {
    const woke = await harness.request('POST', '/lives/trigger', {
      liveId: 'm19h-late-two',
      beeId,
      input: beeId,
    });
    assert.equal(woke.status, 202, JSON.stringify(woke.body));
  }
  await waitForBusySessions(harness.request, 2);
  const released = await harness.request('POST', '/lives/unload', {
    liveId: 'm19h-late-two',
  });
  assert.equal(released.status, 200, JSON.stringify(released.body));
  const settled = await waitForRest(
    harness.info.url,
    harness.token,
    'm19h-late-two',
    180_000,
  );
  const outputs = settled.body?.['outputs'] as Record<string, any>[] | undefined;
  assert.deepEqual(
    outputs?.map((entry) => entry['nodeId']).sort(),
    ['a', 'b'],
    'both late results must be restored after unload',
  );
  for (const entry of outputs ?? []) {
    assert.equal(JSON.stringify(entry['value']).includes('finished'), true);
  }
}

test(
  'real DSH two active Bees complete out of order after unload',
  integrationOptions,
  async (t) => {
    const harness = await startDshHarness(
      'project-m19h-late-two',
      'wax-m19h-late-two-project-',
      'wax-m19h-late-two-state-',
    );
    try {
      await driveTwoLateResults(harness);
      t.diagnostic('observed: both native late results restored after unload');
    } finally {
      await stopDshHarness(harness);
    }
  },
);
