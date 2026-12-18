import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import type { LiveHive } from '../src/live-hive/types.js';
import { postJson, waitForRest } from './support/control-server-http.js';
import { makeEnv, startServer } from './support/control-server-fixtures.js';

test('fresh_once lifecycle leaves legacy daemon-dir graph-bindings.json untouched', async (t) => {
  const env = makeEnv({ output: 'lazy-http-output' });
  mkdirSync(env.daemonDir, { recursive: true });
  const legacyPath = join(env.daemonDir, 'graph-bindings.json');
  const sentinel = '{ not json: keep legacy bytes }\n';
  writeFileSync(legacyPath, sentinel, 'utf8');
  const running = await startServer(env, { liveProject: env.project });
  t.after(async () => {
    await running.server.stop();
    await env.workspace.stop();
  });
  const live: LiveHive = {
    schemaVersion: 1,
    liveId: 'lazy-http',
    bees: {
      only: {
        kind: 'forager',
        config: { connection: 'codex', prompt: 'run {{message}}' },
        outgoing: [],
        sessionMode: 'fresh_once',
      },
    },
    beelines: {},
    bindings: {},
  };
  const created = await postJson(running.info.url, running.token, '/lives', { live });
  assert.equal(created.status, 200);
  const woke = await postJson(running.info.url, running.token, '/lives/trigger', {
    liveId: 'lazy-http',
    beeId: 'only',
    input: 'hello',
  });
  assert.equal(woke.status, 202);
  const finished = await waitForRest(running.info.url, running.token, 'lazy-http');
  assert.equal(finished.body?.['status']?.['rest'], true);
  const saved = await postJson(running.info.url, running.token, '/lives/save', {
    liveId: 'lazy-http',
  });
  assert.equal(saved.status, 200);
  const unloaded = await postJson(running.info.url, running.token, '/lives/unload', {
    liveId: 'lazy-http',
  });
  assert.equal(unloaded.status, 200);
  assert.equal(readFileSync(legacyPath, 'utf8'), sentinel);
  const persisted = JSON.parse(
    readFileSync(join(env.stateRoot, 'lives', 'lazy-http', 'live.json'), 'utf8'),
  ) as LiveHive;
  assert.equal(typeof persisted.bindings['only'], 'string');
  assert.equal(env.registry.list().length, 1);
});
