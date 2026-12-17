import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { LiveHiveService } from '../src/b/live-hive-service.js';
import type { LiveHive } from '../src/b/types.js';
import { LiveHiveHost } from '../src/daemon/graph-host.js';
import type { Project } from '../src/project/kernel.js';
import { BindingValidationError } from '../src/session/instantiate-foragers.js';
import { SessionRegistry } from '../src/session/session-registry.js';
import { Workspace } from '../src/session/workspace.js';
import { FakeAdapter } from './support/fake-adapter.js';

interface Harness {
  readonly adapter: FakeAdapter;
  readonly workspace: Workspace;
  readonly registry: SessionRegistry;
  readonly project: Project;
  readonly root: string;
  readonly host: LiveHiveHost;
  readonly service: LiveHiveService;
}

function setup(t: TestContext, adapter: FakeAdapter = new FakeAdapter({ output: 'dispatched' })): Harness {
  const workspace = new Workspace(adapter);
  const registry = new SessionRegistry({ workspaces: new Map([['fake', workspace]]) });
  const project: Project = {
    id: 'fresh-once-project',
    directory: mkdtempSync(join(tmpdir(), 'wax-fresh-once-project-')),
  };
  const root = mkdtempSync(join(tmpdir(), 'wax-fresh-once-state-'));
  const host = new LiveHiveHost({ registry });
  const service = new LiveHiveService({
    liveHiveHost: host,
    registry,
    livesRoot: join(root, 'lives'),
    defaultProject: project,
  });
  t.after(async () => {
    await host.dispose();
    await workspace.stop();
  });
  return { adapter, workspace, registry, project, root, host, service };
}

function freshOnceLive(liveId: string): LiveHive {
  return {
    schemaVersion: 1,
    liveId,
    bees: {
      only: {
        kind: 'forager',
        config: { connection: 'fake', prompt: 'run {{message}}' },
        outgoing: [],
        sessionMode: 'fresh_once',
      },
    },
    beelines: {},
    bindings: {},
  };
}

function livePath(harness: Harness, liveId: string): string {
  return join(harness.root, 'lives', liveId, 'live.json');
}

function readLive(harness: Harness, liveId: string): LiveHive {
  return JSON.parse(readFileSync(livePath(harness, liveId), 'utf8')) as LiveHive;
}

async function triggerNow(
  harness: Harness,
  liveId: string,
  beeId: string,
  input: string,
): Promise<void> {
  await harness.service.trigger(liveId, beeId, input);
  const deadline = Date.now() + 2_000;
  while (harness.host.statusOf(liveId)?.rest !== true) {
    if (Date.now() >= deadline) {
      throw new Error(`live '${liveId}' did not reach Rest`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

class FirstSubmitFailsAdapter extends FakeAdapter {
  private attempts = 0;

  override async submit(nativeId: string, executionId: string, prompt: string): Promise<void> {
    this.attempts += 1;
    if (this.attempts === 1) {
      this.prompts.push(prompt);
      setTimeout(() => {
        this.emit({ type: 'execution/failed', executionId, error: 'first failure' });
      }, 0);
      return;
    }
    await super.submit(nativeId, executionId, prompt);
  }
}

test('fresh_once load creates no session or binding and leaves legacy graph-bindings.json untouched', async (t) => {
  const harness = setup(t);
  const legacyDir = join(harness.root, 'waxd');
  mkdirSync(legacyDir, { recursive: true });
  const legacyPath = join(legacyDir, 'graph-bindings.json');
  const sentinel = '{\n  "schemaVersion": 1,\n  "legacy": "keep-me"\n}\n';
  writeFileSync(legacyPath, sentinel, 'utf8');
  const liveId = 'lazy-load';
  await harness.service.new(freshOnceLive(liveId));

  assert.equal(harness.registry.list().length, 0);
  assert.equal(harness.adapter.displayNames.length, 0);
  assert.deepEqual(harness.host.bindingsOf(liveId).size, 0);
  assert.deepEqual(readLive(harness, liveId).bindings, {});
  assert.equal(readFileSync(legacyPath, 'utf8'), sentinel);

  await harness.service.save(liveId);
  await harness.service.unload(liveId);
  assert.deepEqual(readLive(harness, liveId).bindings, {});
  assert.equal(readFileSync(legacyPath, 'utf8'), sentinel);
});

test('fresh_once first success writes live.json and later activations reuse the session', async (t) => {
  const harness = setup(t);
  const liveId = 'lazy-promote';
  await harness.service.new(freshOnceLive(liveId));
  assert.equal(harness.registry.list().length, 0);

  await triggerNow(harness, liveId, 'only', 'first');
  const record = harness.registry.list()[0];
  assert.ok(record !== undefined);
  assert.equal(harness.adapter.displayNames.length, 1);
  assert.deepEqual(harness.adapter.prompts, ['run first']);
  assert.deepEqual(readLive(harness, liveId).bindings, { only: record.sessionId });

  await harness.service.save(liveId);
  assert.deepEqual(readLive(harness, liveId).bindings, { only: record.sessionId });
  await triggerNow(harness, liveId, 'only', 'second');
  assert.equal(harness.adapter.displayNames.length, 1);
  assert.deepEqual(harness.adapter.prompts, ['run first', 'run second']);
  assert.deepEqual(readLive(harness, liveId).bindings, { only: record.sessionId });
  assert.equal(existsSync(join(harness.root, 'waxd', 'graph-bindings.json')), false);
});

test('fresh_once promoted binding survives unload and reload without a new session', async (t) => {
  const harness = setup(t);
  const liveId = 'lazy-reload';
  await harness.service.new(freshOnceLive(liveId));
  await triggerNow(harness, liveId, 'only', 'first');
  const record = harness.registry.list()[0];
  assert.ok(record !== undefined);

  assert.equal(await harness.service.unload(liveId), true);
  await harness.service.load(liveId);
  assert.equal(harness.adapter.displayNames.length, 1);
  assert.equal(harness.registry.list().length, 1);
  await triggerNow(harness, liveId, 'only', 'second');
  assert.equal(harness.adapter.displayNames.length, 1);
  assert.deepEqual(harness.adapter.prompts, ['run first', 'run second']);
  assert.deepEqual(readLive(harness, liveId).bindings, { only: record.sessionId });
});

test('fresh_once project mismatch on reload is an ordinary wrong-project error, not replacement', async (t) => {
  const harness = setup(t);
  const liveId = 'lazy-mismatch';
  const live: LiveHive = {
    schemaVersion: 1,
    liveId,
    bees: {
      only: {
        kind: 'forager',
        config: { connection: 'fake', prompt: 'run {{message}}' },
        outgoing: [],
        sessionMode: 'fresh_once',
      },
      other: {
        kind: 'forager',
        config: { connection: 'fake', prompt: 'other {{message}}' },
        outgoing: [],
      },
    },
    beelines: {},
    bindings: {},
  };
  await harness.service.new(live);
  await triggerNow(harness, liveId, 'only', 'first');
  const promoted = readLive(harness, liveId).bindings['only'];
  assert.ok(promoted !== undefined);
  const before = harness.adapter.displayNames.length;
  assert.equal(await harness.service.unload(liveId), true);

  const otherProject: Project = {
    id: 'other-project',
    directory: mkdtempSync(join(tmpdir(), 'wax-fresh-once-other-')),
  };
  await assert.rejects(
    harness.service.load(liveId, undefined, otherProject),
    (error: unknown) =>
      error instanceof BindingValidationError &&
      error.issues.some((issue) => issue.code === 'wrong-project' && issue.nodeId === 'only'),
  );
  assert.equal(harness.adapter.displayNames.length, before);
  assert.deepEqual(readLive(harness, liveId).bindings['only'], promoted);
});

test('failed first trigger does not promote; retry reuses the session and save keeps no binding', async (t) => {
  const harness = setup(t, new FirstSubmitFailsAdapter({ output: 'dispatched' }));
  const liveId = 'lazy-retry';
  await harness.service.new(freshOnceLive(liveId));
  await triggerNow(harness, liveId, 'only', 'first');
  const created = harness.registry.list()[0];
  assert.ok(created !== undefined);
  assert.equal(harness.adapter.displayNames.length, 1);
  assert.deepEqual(readLive(harness, liveId).bindings, {});
  await harness.service.save(liveId);
  assert.deepEqual(readLive(harness, liveId).bindings, {});

  await triggerNow(harness, liveId, 'only', 'second');
  assert.equal(harness.adapter.displayNames.length, 1);
  assert.deepEqual(harness.adapter.prompts, ['run first', 'run second']);
  assert.deepEqual(readLive(harness, liveId).bindings, { only: created.sessionId });
});

test('reload before first success creates a fresh session and leaves the old one unbound', async (t) => {
  const harness = setup(t, new FirstSubmitFailsAdapter({ output: 'dispatched' }));
  const liveId = 'lazy-reload-failure';
  await harness.service.new(freshOnceLive(liveId));
  await triggerNow(harness, liveId, 'only', 'first');
  const old = harness.registry.list()[0];
  assert.ok(old !== undefined);
  assert.deepEqual(readLive(harness, liveId).bindings, {});

  assert.equal(await harness.service.unload(liveId), true);
  await harness.service.load(liveId);
  assert.equal(harness.adapter.displayNames.length, 1);
  await triggerNow(harness, liveId, 'only', 'second');
  assert.equal(harness.adapter.displayNames.length, 2);
  const records = harness.registry.list();
  assert.equal(records.length, 2);
  const current = records.find((record) => record.sessionId !== old.sessionId);
  assert.ok(current !== undefined);
  assert.deepEqual(readLive(harness, liveId).bindings, { only: current.sessionId });
});

test('ordinary fresh stays per load, always_fresh per activation and explicit reuse is unchanged', async (t) => {
  const harness = setup(t);
  const liveId = 'other-modes';
  const bound = await harness.registry.create(harness.project, { harness: 'fake' });
  const live: LiveHive = {
    schemaVersion: 1,
    liveId,
    bees: {
      ordinary: {
        kind: 'forager',
        config: { connection: 'fake', prompt: 'ordinary {{message}}' },
        outgoing: [],
      },
      always: {
        kind: 'forager',
        config: { connection: 'fake', prompt: 'always {{message}}' },
        outgoing: [],
        sessionMode: 'always_fresh',
      },
      bound: {
        kind: 'forager',
        config: { connection: 'fake', prompt: 'bound {{message}}' },
        outgoing: [],
      },
    },
    beelines: {},
    bindings: { bound: bound.sessionId },
  };
  await harness.service.new(live);
  assert.equal(harness.registry.list().length, 2);
  assert.deepEqual(readLive(harness, liveId).bindings, { bound: bound.sessionId });
  await triggerNow(harness, liveId, 'ordinary', 'one');
  assert.equal(harness.adapter.displayNames.length, 2);
  await triggerNow(harness, liveId, 'always', 'a');
  await triggerNow(harness, liveId, 'always', 'b');
  await triggerNow(harness, liveId, 'bound', 'x');
  assert.equal(harness.adapter.displayNames.length, 4);

  assert.equal(await harness.service.unload(liveId), true);
  await harness.service.load(liveId);
  assert.equal(harness.adapter.displayNames.length, 5);
  await triggerNow(harness, liveId, 'ordinary', 'two');
  assert.equal(harness.adapter.displayNames.length, 5);
  assert.deepEqual(readLive(harness, liveId).bindings, { bound: bound.sessionId });
});
