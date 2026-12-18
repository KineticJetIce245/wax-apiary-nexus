import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';

import type { Project } from '../src/project/kernel.js';
import { SessionRegistry } from '../src/session/session-registry.js';
import { Workspace } from '../src/session/workspace.js';
import {
  makeEnv,
  makeEnvWithAdapter,
  startServer,
  type RunningServer,
  type TestEnv,
} from './support/control-server-fixtures.js';
import {
  liveLoadFrom,
  liveTrigger,
  postJson,
  waitForRest,
} from './support/control-server-http.js';
import { FakeAdapter } from './support/fake-adapter.js';

/**
 * Holds every submitted execution in `running` until the caller releases or
 * cancels it. A dispatch/trigger that must collide with a busy conversation
 * needs an adapter that never settles on its own.
 */
class HoldingAdapter extends FakeAdapter {
  readonly executionIds: string[] = [];

  override async submit(_nativeId: string, executionId: string, text: string): Promise<void> {
    this.prompts.push(text);
    this.executionIds.push(executionId);
  }

  override async cancel(_nativeId: string): Promise<void> {
    const executionId = this.executionIds.at(-1);
    if (executionId !== undefined) {
      this.emit({ type: 'execution/cancelled', executionId });
    }
  }

  /** Settle one held execution without cancelling the whole conversation. */
  release(executionId: string): void {
    this.emit({ type: 'execution/completed', executionId, stopReason: 'end_turn' });
  }
}

async function waitForPrompt(
  adapter: FakeAdapter,
  prompt: string,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!adapter.prompts.includes(prompt)) {
    assert.ok(Date.now() < deadline, `prompt never ran: ${prompt}`);
    await delay(5);
  }
}

async function startEnv(t: TestContext, env: TestEnv): Promise<RunningServer> {
  const running = await startServer(env, { liveProject: env.project });
  t.after(async () => {
    await running.server.stop();
    await env.workspace.stop();
  });
  return running;
}

test('dispatch on a busy conversation hands off 202 without a second prompt', async (t) => {
  const env = makeEnvWithAdapter(new HoldingAdapter());
  const running = await startEnv(t, env);
  const session = await env.registry.create(env.project, { harness: 'codex' });

  // A running execution holds the conversation; the adapter never settles it.
  await env.workspace.submit(session.sessionId, 'holds the conversation');

  const response = await postJson(running.info.url, running.token, '/dispatch', {
    input: 'next',
    sessionId: session.sessionId,
  });

  assert.equal(response.status, 202, response.text);
  assert.deepEqual(response.body, { ok: true });
  // Busy is an admission-time failure inside the detached activation; the
  // second prompt must never reach the adapter or overlap the held execution.
  await delay(20);
  assert.deepEqual(env.adapter.prompts, ['holds the conversation']);
});

test('dispatch for an unknown session maps to 404 not-found', async (t) => {
  const env = makeEnv();
  const running = await startEnv(t, env);

  const response = await postJson(running.info.url, running.token, '/dispatch', {
    input: 'x',
    sessionId: 'missing-session',
  });

  assert.equal(response.status, 404, response.text);
  assert.equal(response.body?.['code'], 'not-found');
  assert.equal(response.body?.['error'], 'dispatch session is not registered');
});

test('conflicting dispatch session parameters map to 409 conflict', async (t) => {
  const env = makeEnv();
  const running = await startEnv(t, env);
  const session = await env.registry.create(env.project, {
    harness: 'codex',
    model: 'session-model',
  });

  const response = await postJson(running.info.url, running.token, '/dispatch', {
    input: 'x',
    sessionId: session.sessionId,
    sessionParams: { model: 'other-model' },
  });

  assert.equal(response.status, 409, response.text);
  assert.equal(response.body?.['code'], 'conflict');
  assert.equal(
    response.body?.['error'],
    'dispatch session parameters conflict with the session',
  );
});

test('an accepted dispatch never returns execution state or output', async (t) => {
  const env = makeEnvWithAdapter(new HoldingAdapter());
  const running = await startEnv(t, env);

  const response = await postJson(running.info.url, running.token, '/dispatch', {
    input: 'slow',
    sessionParams: { harness: 'codex' },
  });

  assert.equal(response.status, 202, response.text);
  assert.deepEqual(response.body, { ok: true });
  assert.equal(response.text.includes('output'), false);
  assert.equal(response.text.includes('timeout'), false);
});

test('dispatch missing session choice and blank input map to 400 bad-request', async (t) => {
  const env = makeEnv();
  const running = await startEnv(t, env);
  const url = running.info.url;
  const token = running.token;

  const missingSession = await postJson(url, token, '/dispatch', { input: 'x' });
  assert.equal(missingSession.status, 400, missingSession.text);
  assert.equal(missingSession.body?.['code'], 'bad-request');
  assert.equal(missingSession.body?.['error'], "forager 'bee' has no session binding");

  for (const input of ['', '   ', ' \t\n ']) {
    const blank = await postJson(url, token, '/dispatch', {
      input,
      sessionParams: { harness: 'codex' },
    });
    assert.equal(blank.status, 400, blank.text);
    assert.equal(blank.body?.['code'], 'bad-request');
  }
  assert.deepEqual(env.adapter.prompts, []);
  assert.equal(env.registry.list().length, 0);
});

test('dispatch fresh without a project maps to 400 bad-request', async (t) => {
  const env = makeEnv();
  const running = await startServer(env, { liveProject: undefined });
  t.after(async () => {
    await running.server.stop();
    await env.workspace.stop();
  });

  const response = await postJson(running.info.url, running.token, '/dispatch', {
    input: 'x',
    sessionParams: { harness: 'codex' },
  });
  assert.equal(response.status, 400, response.text);
  assert.equal(response.body?.['code'], 'bad-request');
  assert.equal(response.body?.['error'], 'dispatch needs a project for a fresh session');
  assert.deepEqual(env.adapter.prompts, []);
});

test('dispatch fresh resolves the only harness without explicit harness', async (t) => {
  const env = makeEnv({ output: 'single-harness' });
  const running = await startEnv(t, env);
  const response = await postJson(running.info.url, running.token, '/dispatch', {
    input: 'single',
    sessionParams: {},
  });
  assert.equal(response.status, 202, response.text);
  assert.deepEqual(response.body, { ok: true });
  await waitForPrompt(env.adapter, 'single');
});

function makeMultiHarnessEnv(): {
  readonly env: TestEnv;
  readonly secondWorkspace: Workspace;
} {
  const codexAdapter = new FakeAdapter();
  const dshAdapter = new FakeAdapter();
  const codexWorkspace = new Workspace(codexAdapter);
  const dshWorkspace = new Workspace(dshAdapter);
  const project: Project = {
    id: 'multi-dispatch-project',
    directory: mkdtempSync(join(tmpdir(), 'wax-multi-dispatch-')),
  };
  const registry = new SessionRegistry({
    workspaces: new Map([['codex', codexWorkspace], ['dsh', dshWorkspace]]),
  });
  const stateRoot = mkdtempSync(join(tmpdir(), 'wax-multi-dispatch-state-'));
  return {
    env: {
      adapter: codexAdapter,
      workspace: codexWorkspace,
      registry,
      project,
      stateRoot,
      daemonDir: join(stateRoot, 'waxd'),
    },
    secondWorkspace: dshWorkspace,
  };
}

test('dispatch fresh in a multi-harness registry requires an explicit harness and reports 400', async (t) => {
  const { env, secondWorkspace } = makeMultiHarnessEnv();
  const running = await startServer(env, { liveProject: env.project });
  t.after(async () => {
    await running.server.stop();
    await env.workspace.stop();
    await secondWorkspace.stop();
  });

  const ambiguous = await postJson(running.info.url, running.token, '/dispatch', {
    input: 'x',
    sessionParams: {},
  });
  assert.equal(ambiguous.status, 400, ambiguous.text);
  assert.equal(ambiguous.body?.['code'], 'bad-request');
  assert.equal(
    ambiguous.body?.['error'],
    "forager 'bee' fresh binding needs an explicit harness",
  );
  assert.deepEqual(env.adapter.prompts, []);
  assert.equal(env.registry.list().length, 0);

  const explicit = await postJson(running.info.url, running.token, '/dispatch', {
    input: 'explicit',
    sessionParams: { harness: 'codex' },
  });
  assert.equal(explicit.status, 202, explicit.text);
  assert.deepEqual(explicit.body, { ok: true });
  await waitForPrompt(env.adapter, 'explicit');
});

function foragerDefinition(id: string): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id,
    nodes: {
      only: {
        kind: 'forager',
        config: { connection: 'codex', prompt: 'wake {{message}}' },
      },
    },
    edges: [],
  };
}

test(
  'a trigger that collides with a running dispatch is accepted but never runs twice',
  { timeout: 10_000 },
  async (t) => {
    const adapter = new HoldingAdapter();
    const env = makeEnvWithAdapter(adapter);
    const running = await startEnv(t, env);
    const session = await env.registry.create(env.project, { harness: 'codex' });

    const loaded = await liveLoadFrom(running.info.url, running.token, {
      definition: foragerDefinition('wake-vs-dispatch'),
      bindings: { only: { kind: 'session', sessionId: session.sessionId } },
      project: env.project,
    });
    assert.equal(loaded.status, 200, loaded.text);

    const dispatch = await postJson(running.info.url, running.token, '/dispatch', {
      input: 'holds the conversation',
      sessionId: session.sessionId,
    });
    assert.equal(dispatch.status, 202, dispatch.text);

    const deadline = Date.now() + 2_000;
    while (!env.workspace.isConversationBusy(session.sessionId)) {
      assert.ok(Date.now() < deadline, 'dispatch never took the conversation');
      await delay(5);
    }

    // Delivery is accepted (202) even though the busy execution will be
    // refused in the background; the control plane owns no execution state.
    const wake = await liveTrigger(running.info.url, running.token, 'wake-vs-dispatch', 'only', 'go');
    assert.equal(wake.status, 202, wake.text);
    await waitForRest(running.info.url, running.token, 'wake-vs-dispatch');
    assert.equal(adapter.prompts.includes('wake go'), false);

    // Release the dispatch; the session is free again and a retrigger runs.
    const executionId = adapter.executionIds[0];
    assert.ok(executionId !== undefined, 'dispatch never reached the adapter');
    adapter.release(executionId);

    const retried = await liveTrigger(running.info.url, running.token, 'wake-vs-dispatch', 'only', 'go2');
    assert.equal(retried.status, 202, retried.text);
    await waitForPrompt(adapter, 'wake go2');
    const retryExecutionId = adapter.executionIds.at(-1);
    assert.ok(retryExecutionId !== undefined);
    adapter.release(retryExecutionId);
    await waitForRest(running.info.url, running.token, 'wake-vs-dispatch');
  },
);
