import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DshAcpAdapter } from '../../src/adapters/dsh-acp/adapter.js';
import { ControlServer, type ControlServerInfo } from '../../src/control/server.js';
import type { Project } from '../../src/project/kernel.js';
import { SessionRegistry } from '../../src/session/session-registry.js';
import { Workspace } from '../../src/session/workspace.js';

export interface NativeRequest {
  (
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<{ readonly status: number; readonly body: Record<string, any> }>;
}

export interface DshHarness {
  readonly server: ControlServer;
  readonly workspace: Workspace;
  readonly project: Project;
  readonly info: ControlServerInfo;
  readonly token: string;
  readonly request: NativeRequest;
}

export async function startDshHarness(
  projectId: string,
  projectPrefix: string,
  statePrefix: string,
): Promise<DshHarness> {
  const dshRoot = process.env.DSH_ROOT;
  if (dshRoot === undefined) {
    throw new Error('DSH_ROOT is missing');
  }
  const adapter = new DshAcpAdapter({ dshRoot });
  await adapter.start();
  const workspace = new Workspace(adapter);
  const project: Project = {
    id: projectId,
    directory: mkdtempSync(join(tmpdir(), projectPrefix)),
  };
  const stateRoot = mkdtempSync(join(tmpdir(), statePrefix));
  const server = new ControlServer({
    registry: new SessionRegistry({ workspaces: new Map([['dsh', workspace]]) }),
    stateRoot,
    apiary: 'apiary',
    daemonDir: join(stateRoot, 'waxd'),
    liveProject: project,
  });
  const info = await server.start();
  const token = readFileSync(info.tokenPath, 'utf8').trim();
  return { server, workspace, project, info, token, request: makeRequest(info, token) };
}

export function makeRequest(info: ControlServerInfo, token: string): NativeRequest {
  return async (method, path, body) => {
    const response = await fetch(`${info.url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(180_000),
    });
    return {
      status: response.status,
      body: (await response.json()) as Record<string, any>,
    };
  };
}

export async function stopDshHarness(harness: DshHarness): Promise<void> {
  await harness.server.stop().catch(() => undefined);
  await harness.workspace.stop().catch(() => undefined);
}

export async function waitForBusySessions(
  request: NativeRequest,
  count: number,
  timeoutMs = 60_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const sessions = (await request('GET', '/sessions')).body['sessions'] as Array<
      Record<string, unknown>
    >;
    if (sessions.filter((session) => session['busy'] === true).length === count) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for ${String(count)} busy native sessions`);
}
