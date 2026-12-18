import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { LiveHive } from '../src/live-hive/types.js';
import type { Project } from '../src/project/kernel.js';
import { BindingValidationError } from '../src/session/instantiate-foragers.js';
import { FakeAdapter } from './support/fake-adapter.js';
import {
  freshOnceLive,
  livePath,
  readLive,
  repositoryOf,
  setupFreshOnce as setup,
  triggerNow,
} from './support/fresh-once-harness.js';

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

test('fresh_once first native completion writes live.json and later activations reuse the session', async (t) => {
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

test('promotion persistence failure fails activation, leaves live.json/cache unchanged and retries', async (t) => {
  const harness = setup(t);
  const liveId = 'lazy-save-failure';
  await harness.service.new(freshOnceLive(liveId));
  const repository = repositoryOf(harness);
  const originalSave = repository.saveLive.bind(repository);
  const before = readFileSync(livePath(harness, liveId), 'utf8');
  let fail = true;
  repository.saveLive = (live) => {
    if (fail) {
      fail = false;
      throw new Error('promotion save failed');
    }
    originalSave(live);
  };
  await triggerNow(harness, liveId, 'only', 'first');
  assert.equal(harness.adapter.displayNames.length, 1);
  assert.equal(readFileSync(livePath(harness, liveId), 'utf8'), before);
  assert.deepEqual(repository.cacheGet(liveId)?.bindings, {});
  assert.equal(harness.host.outputsOf(liveId).get('only'), undefined);

  await triggerNow(harness, liveId, 'only', 'second');
  const record = harness.registry.list()[0];
  assert.ok(record !== undefined);
  assert.equal(harness.adapter.displayNames.length, 1);
  assert.deepEqual(harness.adapter.prompts, ['run first', 'run second']);
  assert.deepEqual(readLive(harness, liveId).bindings, { only: record.sessionId });
  assert.deepEqual(harness.host.outputsOf(liveId).get('only'), { message: 'dispatched' });
});

test('promotion at native completion is not undone by later runtime write-back failure', async (t) => {
  const harness = setup(t);
  const liveId = 'lazy-writeback-failure';
  const base = freshOnceLive(liveId);
  const bee = base.bees['only'];
  assert.ok(bee !== undefined);
  const live: LiveHive = {
    ...base,
    bees: { only: { ...bee, writes: ['requiredField'] } },
  };
  await harness.service.new(live);
  await triggerNow(harness, liveId, 'only', 'first');
  const record = harness.registry.list()[0];
  assert.ok(record !== undefined);
  assert.deepEqual(readLive(harness, liveId).bindings, { only: record.sessionId });
  assert.equal(harness.host.outputsOf(liveId).get('only'), undefined);
});

test('multiple lazy foragers promote independently and survive reload', async (t) => {
  const harness = setup(t);
  const liveId = 'lazy-multi';
  const base = freshOnceLive(liveId);
  const bee = base.bees['only'];
  assert.ok(bee !== undefined);
  const live: LiveHive = {
    ...base,
    bees: {
      one: { ...bee, config: { connection: 'fake', prompt: 'one {{message}}' } },
      two: { ...bee, config: { connection: 'fake', prompt: 'two {{message}}' } },
    },
  };
  await harness.service.new(live);
  assert.equal(harness.registry.list().length, 0);
  await triggerNow(harness, liveId, 'one', 'a');
  const one = harness.registry.list()[0];
  assert.ok(one !== undefined);
  assert.deepEqual(readLive(harness, liveId).bindings, { one: one.sessionId });
  await triggerNow(harness, liveId, 'two', 'a');
  const two = harness.registry.list()[1];
  assert.ok(two !== undefined);
  assert.deepEqual(readLive(harness, liveId).bindings, {
    one: one.sessionId,
    two: two.sessionId,
  });

  assert.equal(await harness.service.unload(liveId), true);
  await harness.service.load(liveId);
  assert.equal(harness.adapter.displayNames.length, 2);
  await triggerNow(harness, liveId, 'one', 'b');
  await triggerNow(harness, liveId, 'two', 'b');
  assert.equal(harness.adapter.displayNames.length, 2);
  assert.deepEqual(harness.adapter.prompts, ['one a', 'two a', 'one b', 'two b']);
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
