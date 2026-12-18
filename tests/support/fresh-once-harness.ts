import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

import { LiveHiveService } from '../../src/live-hive/live-hive-service.js';
import type { LiveHive } from '../../src/live-hive/types.js';
import { LiveHiveHost } from '../../src/daemon/graph-host.js';
import type { Project } from '../../src/project/kernel.js';
import { SessionRegistry } from '../../src/session/session-registry.js';
import { Workspace } from '../../src/session/workspace.js';
import { HoneyStore } from '../../src/storage/honey.js';
import { FakeAdapter } from './fake-adapter.js';

export interface Harness {
  readonly adapter: FakeAdapter;
  readonly workspace: Workspace;
  readonly registry: SessionRegistry;
  readonly project: Project;
  readonly root: string;
  readonly host: LiveHiveHost;
  readonly service: LiveHiveService;
}

export interface RepositoryAccess {
  saveLive(live: LiveHive): void;
  cacheGet(liveId: string): LiveHive | undefined;
}

export interface HarnessOptions {
  readonly honey?: boolean;
  readonly idleTtlMs?: number;
  readonly now?: () => number;
}

export function setupFreshOnce(
  t: TestContext,
  adapter: FakeAdapter = new FakeAdapter({ output: 'dispatched' }),
  options: HarnessOptions = {},
): Harness {
  const workspace = new Workspace(adapter);
  const registry = new SessionRegistry({ workspaces: new Map([['fake', workspace]]) });
  const project: Project = {
    id: 'fresh-once-project',
    directory: mkdtempSync(join(tmpdir(), 'wax-fresh-once-project-')),
  };
  const root = mkdtempSync(join(tmpdir(), 'wax-fresh-once-state-'));
  const honeyForGraph = options.honey === true
    ? (graphId: string): HoneyStore => HoneyStore.forComposition(root, 'apiary', graphId)
    : undefined;
  const host = new LiveHiveHost({
    registry,
    ...(honeyForGraph === undefined ? {} : { honeyForGraph }),
    ...(options.idleTtlMs === undefined ? {} : { defaultIdleTtlMs: options.idleTtlMs }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const service = new LiveHiveService({
    liveHiveHost: host,
    registry,
    livesRoot: join(root, 'lives'),
    defaultProject: project,
    ...(honeyForGraph === undefined ? {} : { honeyForGraph }),
  });
  t.after(async () => {
    await host.dispose();
    await workspace.stop();
  });
  return { adapter, workspace, registry, project, root, host, service };
}

export function repositoryOf(harness: Harness): RepositoryAccess {
  return (harness.service as unknown as { repository: RepositoryAccess }).repository;
}

export function freshOnceLive(liveId: string): LiveHive {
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

export function livePath(harness: Harness, liveId: string): string {
  return join(harness.root, 'lives', liveId, 'live.json');
}

export function readLive(harness: Harness, liveId: string): LiveHive {
  return JSON.parse(readFileSync(livePath(harness, liveId), 'utf8')) as LiveHive;
}

export async function triggerNow(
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

export async function waitUntil(
  predicate: () => boolean,
  label: string,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export async function delay(ms = 30): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

interface HeldSubmission {
  readonly nativeId: string;
  readonly executionId: string;
  readonly prompt: string;
}

/** Holds every submit until the test releases it explicitly. */
export class ControlledAdapter extends FakeAdapter {
  readonly held: HeldSubmission[] = [];

  override async submit(nativeId: string, executionId: string, prompt: string): Promise<void> {
    this.prompts.push(prompt);
    this.held.push({ nativeId, executionId, prompt });
  }

  release(index: number): void {
    const [item] = this.held.splice(index, 1);
    if (item === undefined) {
      throw new Error(`no held submission at index ${String(index)}`);
    }
    this.emit({
      type: 'execution/output',
      executionId: item.executionId,
      channel: 'assistant',
      text: 'dispatched',
    });
    this.emit({
      type: 'execution/completed',
      executionId: item.executionId,
      stopReason: 'end_turn',
    });
  }
}
