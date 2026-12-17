import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createKernel } from '../src/project/kernel.js';
import {
  createMemoryLog,
  parseComposition,
  PheromoneRuntime,
  renderPrompt,
  type ForagerNode,
} from '../src/runtime/index.js';
import {
  ForagerExecutionError,
  WorkspaceForagerExecutor,
} from '../src/session/forager.js';
import { Workspace } from '../src/session/workspace.js';
import { failureMessages, fastDefinition, recorder, runtimeOf } from './support/m19-runtime.js';
import { FakeAdapter } from './support/fake-adapter.js';

const START = Date.parse('2026-12-17T00:00:00.000Z');

function foragerNode(prompt: string, extra: Record<string, unknown> = {}): ForagerNode {
  const definition = parseComposition({
    schemaVersion: 1,
    id: 'm20b3-prompt',
    nodes: {
      start: { kind: 'forager', config: { connection: 'codex', prompt }, ...extra },
    },
    edges: [],
  });
  const node = definition.nodes.get('start');
  if (node === undefined || node.kind !== 'forager') {
    throw new Error('expected a forager node');
  }
  return node;
}

function assertEmptyPromptFailure(error: unknown): true {
  assert.ok(error instanceof ForagerExecutionError);
  assert.equal(error.nodeId, 'start');
  assert.equal(error.state, 'failed');
  assert.match(error.message, /rendered prompt is empty/);
  assert.doesNotMatch(error.message, /\{\{|missing|photo\.webp/);
  return true;
}

test('renderPrompt projects present values and renders absent paths empty', () => {
  assert.equal(
    renderPrompt('{{message}}|{{meta.null}}|{{meta.n}}|{{meta.flag}}|{{meta.obj}}|{{meta.arr}}|{{meta.absent}}', {
      message: 'hi',
      meta: { null: null, n: 42, flag: false, obj: { a: 1 }, arr: [1, 'two'] },
    }),
    'hi|null|42|false|{"a":1}|[1,"two"]|',
  );
});

test('forager default reads are empty and fallback keys render in placeholders', async (t) => {
  const adapter = new FakeAdapter({ output: 'OK' });
  await adapter.start();
  const workspace = new Workspace(adapter);
  const project = createKernel().registerProject(mkdtempSync(join(tmpdir(), 'wax-m20b3-')));
  const conversation = await workspace.createConversation(project);
  const executor = new WorkspaceForagerExecutor({ workspace, conversation });
  t.after(async () => {
    executor.dispose();
    await workspace.stop();
  });

  const definition = fastDefinition('fallback-prompt', {
    start: {
      kind: 'forager',
      config: {
        connection: 'codex',
        prompt: 'topic={{meta.topic}} missing=[{{absent}}]',
      },
      fallback: { 'meta.topic': 'static-topic' },
    },
  });
  const start = definition.nodes.get('start');
  assert.ok(start !== undefined && start.kind === 'forager');
  assert.deepEqual(start.reads, []);

  const runtime = new PheromoneRuntime(definition, {
    executeForager: executor,
    now: () => START,
  });
  await runtime.admit('start', { message: 'hello' });
  await runtime.settle();

  assert.deepEqual(adapter.prompts, ['topic=static-topic missing=[]']);
  assert.deepEqual(runtime.snapshot().nodes['start']?.lastOutput, { message: 'OK' });
});

test('declared reads remain mandatory when no fallback exists', async () => {
  const log = createMemoryLog();
  const run = recorder();
  const definition = fastDefinition('required-read', {
    start: {
      kind: 'forager',
      config: { connection: 'fake', prompt: 'static' },
      reads: ['required'],
    },
  });
  const runtime = runtimeOf(definition, run.executor, {
    onLog: log.sink,
    now: () => START,
  });

  await runtime.admit('start', { message: 'hello' });
  await runtime.settle();

  assert.equal(run.calls.length, 0);
  assert.ok(failureMessages(log.entries, 'start').some((message) => message.includes('required')));
  assert.equal(runtime.snapshot().rest, true);
});

test('empty rendered prompts fail before freshConversation and Workspace submit', async (t) => {
  const adapter = new FakeAdapter({ output: 'NEVER' });
  await adapter.start();
  const workspace = new Workspace(adapter);
  const project = createKernel().registerProject(mkdtempSync(join(tmpdir(), 'wax-m20b3-')));
  let created = 0;
  let submits = 0;
  const submit = workspace.submit.bind(workspace);
  workspace.submit = async (...args: Parameters<Workspace['submit']>) => {
    submits += 1;
    return submit(...args);
  };
  const executor = new WorkspaceForagerExecutor({
    workspace,
    freshConversation: async () => {
      created += 1;
      return workspace.createConversation(project);
    },
  });
  t.after(async () => {
    executor.dispose();
    await workspace.stop();
  });

  const missingMessage = foragerNode('{{message}}');
  assert.deepEqual(missingMessage.reads, []);
  await assert.rejects(executor.execute(missingMessage, {}), assertEmptyPromptFailure);
  await assert.rejects(
    executor.execute(foragerNode('  {{missing}}\n'), {
      message: 'x',
      attachments: [{ path: '/tmp/photo.webp' }],
    }),
    assertEmptyPromptFailure,
  );
  assert.equal(created, 0);
  assert.equal(submits, 0);
  assert.deepEqual(adapter.prompts, []);
});

test('runtime records an empty rendered prompt as node failure and drop', async (t) => {
  const adapter = new FakeAdapter({ output: 'NEVER' });
  await adapter.start();
  const workspace = new Workspace(adapter);
  const project = createKernel().registerProject(mkdtempSync(join(tmpdir(), 'wax-m20b3-')));
  let created = 0;
  const executor = new WorkspaceForagerExecutor({
    workspace,
    freshConversation: async () => {
      created += 1;
      return workspace.createConversation(project);
    },
  });
  t.after(async () => {
    executor.dispose();
    await workspace.stop();
  });

  const log = createMemoryLog();
  const runtime = new PheromoneRuntime(
    fastDefinition('empty-prompt', {
      start: { kind: 'forager', config: { connection: 'codex', prompt: '{{message}}' } },
    }),
    { executeForager: executor, now: () => START, onLog: log.sink },
  );
  await runtime.admit('start', {});
  await runtime.settle();

  assert.ok(
    failureMessages(log.entries, 'start').some((message) =>
      message.includes('rendered prompt is empty'),
    ),
  );
  assert.equal(created, 0);
  assert.deepEqual(adapter.prompts, []);
  assert.equal(runtime.snapshot().nodes['start']?.active, undefined);
  assert.equal(runtime.snapshot().rest, true);
});
