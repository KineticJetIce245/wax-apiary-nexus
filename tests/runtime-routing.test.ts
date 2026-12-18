import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { HarnessEvent } from '../src/adapters/harness.js';
import { toHttpError } from '../src/control/http-errors.js';
import { validateBindings, type GraphBindings } from '../src/graph/binding.js';
import type { Project } from '../src/project/kernel.js';
import type { AttachmentHint } from '../src/shared/content.js';
import {
  parseComposition,
  PheromoneRuntime,
  type PheromoneFieldSnapshot,
  type Value,
} from '../src/runtime/index.js';
import {
  instantiateForagers,
  type InstantiatedForagers,
} from '../src/session/instantiate-foragers.js';
import { SessionBusyError } from '../src/session/session-errors.js';
import { SessionRegistry, type SessionRecord } from '../src/session/session-registry.js';
import { Workspace } from '../src/session/workspace.js';
import { FakeAdapter } from './support/fake-adapter.js';
import { QueuedAdapter } from './support/queued-adapter.js';

const FIXED_NOW = '2026-11-06T22:00:00.000Z';
const START = Date.parse('2026-11-06T22:00:00.000Z');

function makeProject(): Project {
  return {
    id: `project-${String(Date.now())}-${String(Math.random())}`,
    directory: mkdtempSync(join(tmpdir(), 'wax-m3b-runtime-')),
  };
}

function text(value: string): Value {
  return { message: value };
}

function foragerNode(prompt: string): Record<string, unknown> {
  return { kind: 'forager', config: { connection: 'codex', prompt } };
}

function routingDefinition(): ReturnType<typeof parseComposition> {
  return parseComposition({
    schemaVersion: 1,
    id: 'runtime-routing',
    nodes: {
      start: foragerNode('start {{message}}'),
      spread: {
        kind: 'spread',
        config: { strategy: 'clone', targets: ['branch-a', 'branch-b'] },
      },
      'branch-a': foragerNode('branch-a {{message}}'),
      'branch-b': foragerNode('branch-b {{message}}'),
    },
    edges: [{ id: 'e1', from: 'start', to: 'spread' }],
  });
}

/**
 * FakeAdapter emits one fixed output for every conversation. This variant
 * labels its output with the native id and records prompts per conversation,
 * so the test can prove which session actually received a node's prompt.
 */
class EchoAdapter extends FakeAdapter {
  readonly promptsByNative = new Map<string, string[]>();
  private readonly echoListeners = new Set<(event: HarnessEvent) => void>();

  override async submit(
    nativeId: string,
    executionId: string,
    promptText: string,
    attachments: readonly AttachmentHint[] = [],
  ): Promise<void> {
    this.prompts.push(promptText);
    this.submittedAttachments.push([...attachments]);
    const prompts = this.promptsByNative.get(nativeId) ?? [];
    prompts.push(promptText);
    this.promptsByNative.set(nativeId, prompts);

    setTimeout(() => {
      this.emitEcho({ type: 'execution/started', executionId });
      this.emitEcho({
        type: 'execution/output',
        executionId,
        channel: 'assistant',
        text: `reply(${nativeId}):${promptText}`,
      });
      this.emitEcho({ type: 'execution/completed', executionId, stopReason: 'end_turn' });
    }, 0);
  }

  override onEvent(handler: (event: HarnessEvent) => void): () => void {
    this.echoListeners.add(handler);
    return () => {
      this.echoListeners.delete(handler);
    };
  }

  private emitEcho(event: HarnessEvent): void {
    for (const listener of this.echoListeners) {
      listener(event);
    }
  }
}

function promptsFor(adapter: EchoAdapter, record: SessionRecord): readonly string[] {
  const prompts = adapter.promptsByNative.get(record.nativeId);
  assert.ok(prompts !== undefined, `no prompt reached session '${record.sessionId}'`);
  return prompts;
}

function sessionOf(instantiated: InstantiatedForagers, nodeId: string): SessionRecord {
  const record = instantiated.sessions.get(nodeId);
  assert.ok(record !== undefined, `no session bound to node '${nodeId}'`);
  return record;
}

function waitForExecutionSettled(workspace: Workspace, executionId: string): Promise<void> {
  const execution = workspace.getExecution(executionId);
  if (execution !== undefined && execution.state !== 'running') {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const unsubscribe = workspace.onEvent((event) => {
      if (event.type === 'execution/state' && event.executionId === executionId) {
        unsubscribe();
        resolve();
      }
    });
  });
}

/**
 * Settles until Rest. Advancing the injected clock past `minIntervalMs` lets a
 * paced node run on the next per-Bee wake without a real sleep.
 */
async function settleUntilRest(
  runtime: PheromoneRuntime,
  advanceClock: () => void,
  attempts = 10,
): Promise<PheromoneFieldSnapshot> {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    await runtime.settle();
    const snapshot = runtime.snapshot();
    if (snapshot.rest) {
      return snapshot;
    }
    advanceClock();
  }
  throw new Error(`field did not reach Rest after ${String(attempts)} settle passes`);
}

test('spread routes each branch to its own session and the field reaches Rest', async (t) => {
  const adapter = new EchoAdapter();
  const workspace = new Workspace(adapter);
  t.after(() => workspace.stop());
  const project = makeProject();
  const registry = new SessionRegistry({ workspaces: new Map([['fake-harness', workspace]]), now: () => FIXED_NOW });
  const sessionA = await registry.create(project, { displayName: 'branch-a-session' });
  const sessionB = await registry.create(project, { displayName: 'branch-b-session' });
  const definition = routingDefinition();
  const bindings: GraphBindings = {
    start: { kind: 'fresh' },
    'branch-a': { kind: 'session', sessionId: sessionA.sessionId },
    'branch-b': { kind: 'session', sessionId: sessionB.sessionId },
  };
  const instantiated = await instantiateForagers({
    definition,
    bindings,
    registry,
    project,
  });
  t.after(() => instantiated.dispose());

  const records = {
    start: sessionOf(instantiated, 'start'),
    branchA: sessionOf(instantiated, 'branch-a'),
    branchB: sessionOf(instantiated, 'branch-b'),
  };
  assert.equal(records.branchA.sessionId, sessionA.sessionId);
  assert.equal(records.branchB.sessionId, sessionB.sessionId);
  assert.equal(
    new Set(Object.values(records).map((record) => record.sessionId)).size,
    3,
    'all three foragers use distinct sessions',
  );

  let clock = START;
  const runtime = new PheromoneRuntime(definition, {
    executeForager: instantiated.routing,
    projectDirectory: project.directory,
    now: () => clock,
  });
  runtime.admit('start', text('seed'));
  const snapshot = await settleUntilRest(runtime, () => {
    clock += 1000;
  });

  assert.equal(snapshot.rest, true);
  assert.equal(adapter.prompts.length, 3);

  assert.deepEqual(promptsFor(adapter, records.start), ['start seed']);
  const branchAPrompts = promptsFor(adapter, records.branchA);
  const branchBPrompts = promptsFor(adapter, records.branchB);
  assert.equal(branchAPrompts.length, 1);
  assert.equal(branchBPrompts.length, 1);
  assert.match(branchAPrompts[0] ?? '', /^branch-a /);
  assert.match(branchBPrompts[0] ?? '', /^branch-b /);
  // Each branch executor saw the start node's output, produced by its own
  // session, and never the sibling branch's prompt.
  assert.ok(branchAPrompts[0]?.includes(`reply(${records.start.nativeId}):start seed`));
  assert.ok(branchBPrompts[0]?.includes(`reply(${records.start.nativeId}):start seed`));
  assert.equal(branchAPrompts[0]?.includes('branch-b '), false);
  assert.equal(branchBPrompts[0]?.includes('branch-a '), false);

  // The two copies are the two terminal field outputs; neither was merged into
  // the other branch's value.
  assert.equal(snapshot.nodes['spread']?.lastOutput, undefined);
  assert.equal(snapshot.nodes['spread']?.receptor.length, 0);
});

test('a busy non-queue prompt rejects at submission with SessionBusyError mapped to 409', async (t) => {
  const adapter = new EchoAdapter();
  const workspace = new Workspace(adapter);
  t.after(() => workspace.stop());
  const project = makeProject();
  const registry = new SessionRegistry({ workspaces: new Map([['fake-harness', workspace]]), now: () => FIXED_NOW });
  const busy = await registry.create(project);
  const execution = await workspace.submit(busy.sessionId, 'hold');
  const settled = waitForExecutionSettled(workspace, execution.id);
  const definition = parseComposition({
    schemaVersion: 1,
    id: 'busy-routing',
    nodes: {
      run: foragerNode('run {{message}}'),
    },
    edges: [],
  });
  const bindings: GraphBindings = {
    run: { kind: 'session', sessionId: busy.sessionId },
  };
  let instantiated: InstantiatedForagers | undefined;

  try {
    const validation = validateBindings(definition, bindings, registry, {
      projectDirectory: project.directory,
    });
    assert.deepEqual(validation, { ok: true, issues: [] });
    instantiated = await instantiateForagers({ definition, bindings, registry, project });
    assert.equal(instantiated.sessions.get('run')?.sessionId, busy.sessionId);
    const node = definition.nodes.get('run');
    assert.ok(node?.kind === 'forager');

    await assert.rejects(instantiated.routing.execute(node, text('wake')), (error: unknown) => {
      assert.ok(error instanceof SessionBusyError);
      assert.equal(error.sessionId, busy.sessionId);
      const http = toHttpError(error);
      assert.equal(http.status, 409);
      assert.equal(http.code, 'session-busy');
      return true;
    });
    assert.deepEqual(adapter.prompts, ['hold']);
  } finally {
    instantiated?.dispose();
    await settled;
  }
  assert.equal(registry.isBusy(busy.sessionId), false);
});

test('a busy queue-capable session is bound and its forager prompt queues FIFO', async (t) => {
  const adapter = new QueuedAdapter();
  const workspace = new Workspace(adapter);
  t.after(() => workspace.stop());
  const project = makeProject();
  const registry = new SessionRegistry({
    workspaces: new Map([['queued-harness', workspace]]),
    now: () => FIXED_NOW,
  });
  const record = await registry.create(project);
  const first = await workspace.submit(record.sessionId, 'hold');
  const definition = parseComposition({
    schemaVersion: 1,
    id: 'busy-queue',
    nodes: { run: foragerNode('run {{message}}') },
    edges: [],
  });
  const bindings: GraphBindings = {
    run: { kind: 'session', sessionId: record.sessionId },
  };
  const instantiated = await instantiateForagers({ definition, bindings, registry, project });
  t.after(() => instantiated.dispose());
  const node = definition.nodes.get('run');
  assert.ok(node?.kind === 'forager');

  const pending = instantiated.routing.execute(node, text('next'));
  const deadline = Date.now() + 1_000;
  while (adapter.waitingExecutionIds(record.nativeId).length === 0) {
    assert.ok(Date.now() < deadline, 'forager prompt was not queued in the adapter');
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.equal(adapter.activeExecutionId(record.nativeId), first.id);
  assert.equal(adapter.waitingExecutionIds(record.nativeId).length, 1);
  assert.deepEqual(adapter.prompts.map((prompt) => prompt.text), ['hold', 'run next']);

  adapter.completeActive(record.nativeId, 'first done');
  adapter.completeActive(record.nativeId, 'second done');
  assert.deepEqual(await pending, { message: 'second done' });
  assert.equal(registry.isBusy(record.sessionId), false);
});
