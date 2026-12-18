import assert from 'node:assert/strict';
import test from 'node:test';

import type { GraphBindings } from '../src/graph/binding.js';
import {
  parseComposition,
  type CompositionDefinition,
  type ForagerNode,
} from '../src/runtime/index.js';
import { ForagerExecutionError } from '../src/session/forager.js';
import {
  instantiateForagers,
  SessionBindingUnavailableError,
} from '../src/session/instantiate-foragers.js';
import {
  SessionRegistry,
  type CreateSessionOptions,
} from '../src/session/session-registry.js';
import { Workspace } from '../src/session/workspace.js';
import type { Project } from '../src/project/kernel.js';
import { FakeAdapter } from './support/fake-adapter.js';
import {
  makeHarness,
  makeProject,
  foragerNode,
  makeDefinition,
  foragerOf,
  text,
} from './support/instantiate-foragers-fixtures.js';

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

function lazyDefinition(): CompositionDefinition {
  return parseComposition({
    schemaVersion: 1,
    id: 'lazy-test',
    nodes: { only: foragerNode('run {{message}}') },
    edges: [],
  });
}

test('lazy_once load creates no session and an empty prompt creates nothing', async (t) => {
  const { adapter, workspace, registry, project } = makeHarness();
  t.after(() => workspace.stop());
  const definition = parseComposition({
    schemaVersion: 1,
    id: 'lazy-empty',
    nodes: { only: foragerNode('{{message}}') },
    edges: [],
  });
  const promoted: string[] = [];
  const instantiated = await instantiateForagers({
    definition,
    bindings: { only: { kind: 'fresh', mode: 'lazy_once' } },
    registry,
    project,
    onFreshOncePromoted: (_nodeId, sessionId) => {
      promoted.push(sessionId);
    },
  });
  t.after(() => instantiated.dispose());

  assert.equal(registry.list().length, 0);
  assert.equal(adapter.displayNames.length, 0);
  assert.deepEqual([...instantiated.sessions.keys()], []);
  assert.deepEqual([...instantiated.executors.keys()], ['only']);
  await assert.rejects(
    instantiated.routing.execute(foragerOf(definition, 'only'), text('   ')),
    (error: unknown) => error instanceof ForagerExecutionError && /empty/.test(error.message),
  );
  assert.equal(registry.list().length, 0);
  assert.deepEqual(promoted, []);
});

test('lazy_once creates on first execute, promotes after native completion and reuses the session', async (t) => {
  const { adapter, workspace, registry, project } = makeHarness();
  t.after(() => workspace.stop());
  const definition = lazyDefinition();
  const promoted: Array<[string, string]> = [];
  const instantiated = await instantiateForagers({
    definition,
    bindings: {
      only: {
        kind: 'fresh',
        mode: 'lazy_once',
        model: 'fresh-model',
        reasoning: 'high',
      },
    },
    registry,
    project,
    onFreshOncePromoted: (nodeId, sessionId) => {
      promoted.push([nodeId, sessionId]);
    },
  });
  t.after(() => instantiated.dispose());

  const first = await instantiated.routing.execute(foragerOf(definition, 'only'), text('one'));
  assert.deepEqual(first, { message: 'ok' });
  const record = registry.list()[0];
  assert.ok(record !== undefined);
  assert.equal(record.model, 'fresh-model');
  assert.equal(record.reasoning, 'high');
  assert.equal(instantiated.sessions.get('only')?.sessionId, record.sessionId);
  assert.deepEqual(promoted, [['only', record.sessionId]]);

  const second = await instantiated.routing.execute(foragerOf(definition, 'only'), text('two'));
  assert.deepEqual(second, { message: 'ok' });
  assert.equal(adapter.displayNames.length, 1);
  assert.deepEqual(adapter.prompts, ['run one', 'run two']);
  assert.deepEqual(promoted, [['only', record.sessionId]]);
});

test('a failed first activation does not promote and retries on the retained session', async (t) => {
  const { adapter, workspace, registry, project } = makeHarness(
    new FirstSubmitFailsAdapter({ output: 'ok' }),
  );
  t.after(() => workspace.stop());
  const definition = lazyDefinition();
  const promoted: Array<[string, string]> = [];
  const instantiated = await instantiateForagers({
    definition,
    bindings: { only: { kind: 'fresh', mode: 'lazy_once' } } satisfies GraphBindings,
    registry,
    project,
    onFreshOncePromoted: (nodeId, sessionId) => {
      promoted.push([nodeId, sessionId]);
    },
  });
  t.after(() => instantiated.dispose());

  await assert.rejects(
    instantiated.routing.execute(foragerOf(definition, 'only'), text('one')),
    (error: unknown) => error instanceof ForagerExecutionError && error.state === 'failed',
  );
  const created = registry.list()[0];
  assert.ok(created !== undefined);
  assert.deepEqual(promoted, []);
  assert.equal(adapter.displayNames.length, 1);
  assert.equal(instantiated.sessions.get('only')?.sessionId, created.sessionId);

  await instantiated.routing.execute(foragerOf(definition, 'only'), text('two'));
  assert.equal(registry.list().length, 1);
  assert.equal(adapter.displayNames.length, 1);
  assert.deepEqual(adapter.prompts, ['run one', 'run two']);
  assert.deepEqual(promoted, [['only', created.sessionId]]);

  await instantiated.routing.execute(foragerOf(definition, 'only'), text('three'));
  assert.equal(adapter.displayNames.length, 1);
  assert.equal(promoted.length, 1);
});

test('a promotion failure fails the activation and is retried on the next success', async (t) => {
  const { adapter, workspace, registry, project } = makeHarness();
  t.after(() => workspace.stop());
  const definition = lazyDefinition();
  const promoted: string[] = [];
  let calls = 0;
  const instantiated = await instantiateForagers({
    definition,
    bindings: { only: { kind: 'fresh', mode: 'lazy_once' } },
    registry,
    project,
    onFreshOncePromoted: (_nodeId, sessionId) => {
      calls += 1;
      if (calls === 1) {
        throw new Error('promotion write failed');
      }
      promoted.push(sessionId);
    },
  });
  t.after(() => instantiated.dispose());

  await assert.rejects(
    instantiated.routing.execute(foragerOf(definition, 'only'), text('one')),
    (error: unknown) =>
      error instanceof ForagerExecutionError &&
      /session binding promotion failed: promotion write failed/.test(error.message),
  );
  const record = registry.list()[0];
  assert.ok(record !== undefined);
  assert.deepEqual(promoted, []);
  assert.equal(instantiated.executors.get('only')?.lastOutput, undefined);

  await instantiated.routing.execute(foragerOf(definition, 'only'), text('two'));
  await instantiated.routing.execute(foragerOf(definition, 'only'), text('three'));
  assert.equal(calls, 2);
  assert.deepEqual(promoted, [record.sessionId]);
  assert.equal(adapter.displayNames.length, 1);
  assert.equal(adapter.prompts.length, 3);
  assert.deepEqual(instantiated.executors.get('only')?.lastOutput, { message: 'ok' });
});

test('missing-conversation lazy creation is discarded and the next execution retries', async (t) => {
  const { adapter, workspace, registry, project } = makeHarness();
  t.after(() => workspace.stop());
  const originalCreate = registry.create.bind(registry);
  const createdIds: string[] = [];
  let sabotage = true;
  registry.create = async (targetProject: Project, options?: CreateSessionOptions) => {
    const record = await originalCreate(targetProject, options);
    createdIds.push(record.sessionId);
    if (sabotage) {
      sabotage = false;
      await workspace.closeConversation(record.sessionId);
    }
    return record;
  };
  const definition = lazyDefinition();
  const promoted: Array<[string, string]> = [];
  const instantiated = await instantiateForagers({
    definition,
    bindings: { only: { kind: 'fresh', mode: 'lazy_once' } },
    registry,
    project,
    onFreshOncePromoted: (nodeId, sessionId) => {
      promoted.push([nodeId, sessionId]);
    },
  });
  t.after(() => instantiated.dispose());

  await assert.rejects(
    instantiated.routing.execute(foragerOf(definition, 'only'), text('one')),
    (error: unknown) =>
      error instanceof SessionBindingUnavailableError &&
      error.reason === 'missing-conversation',
  );
  assert.equal(registry.list().length, 0);
  assert.equal(workspace.getConversation(createdIds[0] ?? ''), undefined);
  assert.deepEqual(promoted, []);

  await instantiated.routing.execute(foragerOf(definition, 'only'), text('two'));
  const record = registry.list()[0];
  assert.ok(record !== undefined);
  assert.notEqual(record.sessionId, createdIds[0]);
  assert.equal(adapter.displayNames.length, 2);
  assert.deepEqual(promoted, [['only', record.sessionId]]);
});

test('concurrent direct executions share one lazily created session', async (t) => {
  const { adapter, workspace, registry, project } = makeHarness();
  t.after(() => workspace.stop());
  const definition = lazyDefinition();
  const instantiated = await instantiateForagers({
    definition,
    bindings: { only: { kind: 'fresh', mode: 'lazy_once' } },
    registry,
    project,
  });
  t.after(() => instantiated.dispose());
  const node = foragerOf(definition, 'only');

  const results = await Promise.allSettled([
    instantiated.routing.execute(node, text('one')),
    instantiated.routing.execute(node, text('two')),
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter((result) => result.status === 'rejected').length, 1);
  assert.equal(registry.list().length, 1);
  assert.equal(adapter.displayNames.length, 1);
  assert.equal(adapter.prompts.length, 1);
});

test('ordinary fresh stays per load, activation per activation and explicit reuse is unchanged', async (t) => {
  const adapter = new FakeAdapter({ output: 'ok' });
  const workspace = new Workspace(adapter);
  t.after(() => workspace.stop());
  const project = makeProject();
  const registry = new SessionRegistry({
    workspaces: new Map([['dsh-acp', workspace]]),
    now: () => '2026-11-06T22:00:00.000Z',
  });
  const existing = await registry.create(project);
  const definition = makeDefinition({
    explicit: foragerNode('explicit {{message}}'),
    ordinary: foragerNode('ordinary {{message}}'),
    activation: foragerNode('activation {{message}}'),
  });
  const bindings: GraphBindings = {
    explicit: { kind: 'session', sessionId: existing.sessionId },
    ordinary: { kind: 'fresh' },
    activation: { kind: 'fresh', mode: 'activation' },
  };
  const first = await instantiateForagers({ definition, bindings, registry, project });
  const activationNode: ForagerNode = foragerOf(definition, 'activation');
  const ordinarySession = first.sessions.get('ordinary');
  assert.ok(ordinarySession !== undefined);
  assert.equal(first.sessions.get('explicit')?.sessionId, existing.sessionId);
  assert.equal(first.sessions.get('activation'), undefined);
  assert.equal(registry.list().length, 2);

  await first.routing.execute(activationNode, text('a'));
  const activationSession = first.sessions.get('activation');
  assert.ok(activationSession !== undefined);
  assert.notEqual(activationSession.sessionId, ordinarySession.sessionId);
  await first.routing.execute(activationNode, text('b'));
  assert.notEqual(first.sessions.get('activation')?.sessionId, activationSession.sessionId);
  await first.routing.execute(foragerOf(definition, 'explicit'), text('e'));
  first.dispose();
  assert.equal(adapter.displayNames.length, 4);
  assert.equal(registry.list().length, 4);

  const second = await instantiateForagers({ definition, bindings, registry, project });
  t.after(() => second.dispose());
  assert.equal(adapter.displayNames.length, 5);
  assert.notEqual(second.sessions.get('ordinary')?.sessionId, ordinarySession.sessionId);
  assert.equal(second.sessions.get('explicit')?.sessionId, existing.sessionId);
});
