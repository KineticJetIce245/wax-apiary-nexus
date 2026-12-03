import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { waitForRest } from '../support/control-server-http.js';
import {
  startDshHarness,
  stopDshHarness,
  type DshHarness,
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
      ? 'Real always_fresh test needs DSH_ROOT (built CLI) and OPENCODE_API_KEY'
      : false,
  timeout: 300_000,
};

function live(): Record<string, unknown> {
  return {
    schemaVersion: 1,
    liveId: 'm19h-always-fresh',
    bees: {
      only: {
        kind: 'forager',
        config: {
          connection: 'dsh',
          prompt:
            'Pick a random integer from 100 through 999. ' +
            'Do not use tools. Reply with only the integer.',
        },
        outgoing: [],
        sessionMode: 'always_fresh',
      },
    },
    beelines: {},
    bindings: {},
  };
}

async function runActivation(harness: DshHarness, input: string): Promise<string> {
  const woke = await harness.request('POST', '/lives/trigger', {
    liveId: 'm19h-always-fresh',
    beeId: 'only',
    input,
  });
  assert.equal(woke.status, 202, JSON.stringify(woke.body));
  const settled = await waitForRest(
    harness.info.url,
    harness.token,
    'm19h-always-fresh',
    180_000,
  );
  const entry = (settled.body?.['outputs'] as Record<string, any>[] | undefined)?.find(
    (item) => item['nodeId'] === 'only',
  );
  const value = entry?.['value'] as Record<string, unknown> | undefined;
  const output = typeof value?.['message'] === 'string' ? value['message'].trim() : '';
  assert.match(output, /^\d{3}$/);
  return output;
}

test(
  'real DSH always_fresh creates a native session for every activation',
  integrationOptions,
  async (t) => {
    const harness = await startDshHarness(
      'project-m19h-always-fresh',
      'wax-m19h-always-fresh-project-',
      'wax-m19h-always-fresh-state-',
    );
    try {
      const loaded = await harness.request('POST', '/lives', {
        live: live(),
        project: harness.project,
      });
      assert.equal(loaded.status, 200, JSON.stringify(loaded.body));
      assert.equal((await harness.request('GET', '/sessions')).body['sessions'].length, 0);

      const outputs = [await runActivation(harness, 'first'), await runActivation(harness, 'second')];
      const sessions = (await harness.request('GET', '/sessions')).body['sessions'] as unknown[];
      assert.equal(sessions.length, 2, 'every activation must create a native session');
      t.diagnostic(`observed outputs=${outputs.join(',')}; native sessions=${String(sessions.length)}`);
    } finally {
      await stopDshHarness(harness);
    }
  },
);
