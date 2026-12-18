import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { HiveTemplateStore } from '../src/live-hive/hive-template.js';
import { LiveHiveService, LiveHiveServiceError } from '../src/live-hive/live-hive-service.js';
import type { LiveHive } from '../src/live-hive/types.js';
import { runLiveCli } from '../src/cli/live-cli.js';
import { runAnswerCli, runTriggerCli } from '../src/cli/trigger-cli.js';
import type { ControlServer } from '../src/control/server.js';
import { LiveHiveHost } from '../src/daemon/graph-host.js';
import { simpleTemplate } from './support/live-hive-fixtures.js';
import {
  makeEnvWithAdapter as makeControlEnvWithAdapter,
  startServer,
} from './support/control-server-fixtures.js';
import { getJson, postJson } from './support/control-server-http.js';
import { FakeAdapter } from './support/fake-adapter.js';
import {
  allFresh,
  fastDefinition,
  makeEnv as makeHostEnv,
  text,
  waitUntil,
} from './support/graph-host-fixtures.js';

function liveWithId(liveId: string): LiveHive {
  return {
    schemaVersion: 1,
    liveId,
    bees: {
      only: {
        kind: 'forager',
        config: { connection: 'codex', prompt: 'run {{message}}' },
        outgoing: [],
      },
    },
    beelines: {},
    bindings: {},
  };
}

async function expectServiceNotFound(promise: Promise<unknown>): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof LiveHiveServiceError);
    assert.equal(error.kind, 'not-found');
    return true;
  });
}

function expectServiceNotFoundSync(operation: () => unknown): void {
  assert.throws(operation, (error: unknown) => {
    assert.ok(error instanceof LiveHiveServiceError);
    assert.equal(error.kind, 'not-found');
    return true;
  });
}

async function assertServiceRejections(
  service: LiveHiveService,
  id: string,
  templateId: string,
): Promise<void> {
  const hive = liveWithId(id);
  await expectServiceNotFound(service.trigger(id, 'only', 'x'));
  await expectServiceNotFound(service.answer(id, 'only', 'x'));
  await expectServiceNotFound(service.save(id));
  await expectServiceNotFound(service.unload(id));
  await expectServiceNotFound(service.migrate(id, hive));
  await expectServiceNotFound(service.load(id));
  await expectServiceNotFound(service.load(id, hive));
  await expectServiceNotFound(service.new(hive));
  await expectServiceNotFound(service.instantiate(templateId, id));
  expectServiceNotFoundSync(() => service.read.inspect(id));
  expectServiceNotFoundSync(() => service.read.output(id));
  assert.deepEqual(service.read.list(), []);
}

test('ephemeral graphs are unaddressable from every public service and read surface', async (t) => {
  const env = makeHostEnv();
  env.adapter.holdSubmissions = true;
  const root = mkdtempSync(join(tmpdir(), 'wax-ephemeral-address-'));
  const livesRoot = join(root, 'lives');
  const host = new LiveHiveHost({ registry: env.registry, now: () => 1_000 });
  const service = new LiveHiveService({
    liveHiveHost: host,
    registry: env.registry,
    livesRoot,
    templateStore: new HiveTemplateStore(join(root, 'templates')),
    defaultProject: env.project,
  });
  t.after(async () => {
    env.adapter.releaseHeld();
    await host.dispose();
    await env.workspace.stop();
  });
  const id = 'dispatch-known';
  const definition = fastDefinition(id, {
    only: { kind: 'forager', config: { connection: 'fake', prompt: '{{message}}' } },
  });
  await host.loadGraph({
    definition,
    bindings: allFresh(definition),
    project: env.project,
    idleTtlMs: 0,
    ephemeral: true,
  });
  await host.trigger(id, 'only', text('hold'));
  await waitUntil(() => env.adapter.allPrompts.length === 1, 'the ephemeral prompt to start');
  assert.equal(host.statusOf(id)?.ephemeral, true);
  assert.equal(host.statusOf('not-loaded'), undefined);
  assert.equal(host.status().length, 0);
  const template = service.compose(simpleTemplate());

  await assertServiceRejections(service, id, template.templateId);

  // None of the rejected public operations touched the graph, sessions or disk.
  assert.equal(host.statusOf(id) !== undefined, true);
  assert.equal(host.statusOf(id)?.ephemeral, true);
  assert.equal(existsSync(join(livesRoot, id, 'live.json')), false);
  assert.deepEqual(env.adapter.allPrompts, ['hold']);

  env.adapter.releaseHeld();
  await waitUntil(() => host.statusOf(id) === undefined, 'the ephemeral graph to release');
  assert.equal(host.statusOf(id), undefined);
});

class HoldingAdapter extends FakeAdapter {
  executionId: string | undefined;

  override async submit(_nativeId: string, executionId: string, prompt: string): Promise<void> {
    this.prompts.push(prompt);
    this.executionId = executionId;
  }

  release(): void {
    const executionId = this.executionId;
    this.executionId = undefined;
    if (executionId !== undefined) {
      this.emit({ type: 'execution/completed', executionId, stopReason: 'end_turn' });
    }
  }
}

interface ServerGraphEntry {
  readonly id: string;
  readonly value: { readonly ephemeral: boolean };
}

interface ServerHostAccess {
  readonly context: {
    readonly graphs: {
      list(): readonly ServerGraphEntry[];
      peek(id: string): ServerGraphEntry | undefined;
    };
  };
}

function serverHost(server: ControlServer): ServerHostAccess {
  const host = (server as unknown as { liveHiveHost?: ServerHostAccess }).liveHiveHost;
  assert.ok(host !== undefined);
  return host;
}

function writer(): { readonly lines: string[]; readonly write: (line: string) => void } {
  const lines: string[] = [];
  return { lines, write: (line) => lines.push(line) };
}

interface HttpResultView {
  readonly status: number;
  readonly body: Record<string, any> | undefined;
  readonly text: string;
}

function assertHttpNotFound(result: HttpResultView, label: string): void {
  assert.equal(result.status, 404, `${label}: ${result.text}`);
  assert.equal(result.body?.['code'], 'not-found', `${label}: ${result.text}`);
}

async function assertHttpRejections(url: string, token: string, id: string): Promise<void> {
  const listed = await getJson(url, token, '/lives');
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body?.['lives'], []);
  const encoded = encodeURIComponent(id);
  assertHttpNotFound(await getJson(url, token, `/lives/${encoded}/inspect`), 'inspect');
  assertHttpNotFound(await getJson(url, token, `/lives/${encoded}/output`), 'output');
  assertHttpNotFound(
    await postJson(url, token, '/lives/trigger', { liveId: id, beeId: 'bee', input: 'x' }),
    'trigger',
  );
  assertHttpNotFound(
    await postJson(url, token, '/lives/answer', { liveId: id, beeId: 'bee', input: 'x' }),
    'answer',
  );
  assertHttpNotFound(await postJson(url, token, '/lives/save', { liveId: id }), 'save');
  assertHttpNotFound(await postJson(url, token, '/lives/unload', { liveId: id }), 'unload');
  const hive = liveWithId(id);
  assertHttpNotFound(
    await postJson(url, token, '/lives/migrate', { liveId: id, hive }),
    'migrate',
  );
  assertHttpNotFound(
    await postJson(url, token, '/lives/load', { liveId: id, live: hive }),
    'load',
  );
  assertHttpNotFound(await postJson(url, token, '/lives', { live: hive }), 'new');
  const composed = await postJson(url, token, '/templates', { template: simpleTemplate() });
  assert.equal(composed.status, 200, composed.text);
  assertHttpNotFound(
    await postJson(url, token, '/lives/instantiate', { templateId: 'starter', liveId: id }),
    'instantiate',
  );
}

async function expectCliFailure(
  label: string,
  run: (deps: { stdout: (line: string) => void; stderr: (line: string) => void }) => Promise<number>,
): Promise<void> {
  const out = writer();
  const err = writer();
  const code = await run({ stdout: out.write, stderr: err.write });
  assert.equal(code, 1, `${label}: expected exit 1`);
  assert.match(err.lines.join('\n'), /code=not-found/, label);
}

async function assertCliRejections(id: string, daemonDir: string): Promise<void> {
  await expectCliFailure('live inspect', (deps) =>
    runLiveCli(['live', 'inspect', id, '--daemon-dir', daemonDir], deps),
  );
  await expectCliFailure('live save', (deps) =>
    runLiveCli(['live', 'save', id, '--daemon-dir', daemonDir], deps),
  );
  await expectCliFailure('live unload', (deps) =>
    runLiveCli(['live', 'unload', id, '--daemon-dir', daemonDir], deps),
  );
  await expectCliFailure('wax trigger', (deps) =>
    runTriggerCli(['trigger', id, 'bee', '--input', 'x', '--daemon-dir', daemonDir], deps),
  );
  await expectCliFailure('wax answer', (deps) =>
    runAnswerCli(['answer', id, 'bee', '--input', 'x', '--daemon-dir', daemonDir], deps),
  );
  const listOut = writer();
  assert.equal(
    await runLiveCli(
      ['live', 'list', '--daemon-dir', daemonDir, '--json'],
      { stdout: listOut.write, stderr: writer().write },
    ),
    0,
  );
  assert.deepEqual(
    (JSON.parse(listOut.lines[0] ?? '{}') as Record<string, unknown>)['lives'],
    [],
  );
}

test('a known ephemeral id is unaddressable over HTTP and CLI and creates no files', async (t) => {
  const adapter = new HoldingAdapter();
  const env = makeControlEnvWithAdapter(adapter);
  const running = await startServer(env, { liveProject: env.project });
  t.after(async () => {
    adapter.release();
    await running.server.stop();
    await env.workspace.stop();
  });
  const url = running.info.url;
  const token = running.token;
  const dispatched = await postJson(url, token, '/dispatch', {
    input: 'hold',
    sessionParams: { harness: 'codex' },
  });
  assert.equal(dispatched.status, 202, dispatched.text);
  assert.deepEqual(dispatched.body, { ok: true });
  await waitUntil(() => adapter.executionId !== undefined, 'the dispatch execution to start');
  const ephemeral = serverHost(running.server)
    .context.graphs.list()
    .filter((entry) => entry.value.ephemeral);
  assert.equal(ephemeral.length, 1);
  const id = ephemeral[0]?.id;
  assert.ok(id !== undefined);
  assert.match(id, /^dispatch-/);

  await assertHttpRejections(url, token, id);

  assert.equal(existsSync(join(env.stateRoot, 'lives', id)), false);
  assert.equal(serverHost(running.server).context.graphs.peek(id)?.value.ephemeral, true);
  const remaining = serverHost(running.server)
    .context.graphs.list()
    .filter((entry) => entry.value.ephemeral);
  assert.equal(remaining.length, 1);
  await assertCliRejections(id, env.daemonDir);

  adapter.release();
  await waitUntil(
    () => serverHost(running.server).context.graphs.peek(id) === undefined,
    'the accepted ephemeral dispatch graph to release',
  );
});
