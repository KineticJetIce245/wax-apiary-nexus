import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import {
  createMemoryLog,
  parseComposition,
  PheromoneRuntime,
  resolveWorkerCwd,
  runWorker,
  WorkerCwdError,
  WorkerExecutionError,
  type RuntimeLogSink,
  type WorkerConfig,
} from '../src/runtime/index.js';

const START = Date.parse('2026-05-01T00:00:00.000Z');

function tempDir(): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), 'wax-worker-relaxed-')));
}

interface ActivatedWorker {
  readonly runtime: PheromoneRuntime;
  readonly log: ReturnType<typeof createMemoryLog>;
}

async function activateWorker(
  config: Record<string, unknown>,
  onLog?: RuntimeLogSink,
): Promise<ActivatedWorker> {
  const log = createMemoryLog();
  const definition = parseComposition({
    schemaVersion: 1,
    id: 'worker-relaxed',
    nodes: { work: { kind: 'worker', config } },
    edges: [],
  });
  const runtime = new PheromoneRuntime(definition, {
    executeForager: { async execute(_node, input) { return input; } },
    now: () => START,
    onLog: onLog ?? log.sink,
  });
  await runtime.admit('work', { message: '' });
  await runtime.settle();
  return { runtime, log };
}

function nodeConfig(
  source: string,
  overrides: Partial<WorkerConfig> = {},
): Record<string, unknown> {
  return {
    command: process.execPath,
    args: ['-e', source],
    cwd: '.',
    timeoutMs: 60_000,
    ...overrides,
  };
}

test('worker runs with an absolute cwd outside any project and no projectDirectory option', async () => {
  const cwd = tempDir();
  const { runtime, log } = await activateWorker(
    nodeConfig(
      "require('node:fs').writeFileSync('probe.txt', 'ok'); process.stdout.write(process.cwd())",
      { cwd },
    ),
  );

  assert.deepEqual(runtime.snapshot().nodes['work']?.lastOutput, {
    message: realpathSync.native(cwd),
  });
  assert.equal(existsSync(join(cwd, 'probe.txt')), true);
  assert.equal(runtime.snapshot().rest, true);
  assert.equal(log.entries.some((entry) => entry.event === 'node.failed'), false);
});

test('worker accepts a relative cwd containing .. resolved against the process cwd', async () => {
  const expected = realpathSync.native(resolve('..'));
  const { runtime } = await activateWorker(nodeConfig('process.stdout.write(process.cwd())', {
    cwd: '..',
  }));

  assert.equal(resolveWorkerCwd('..'), expected);
  assert.deepEqual(runtime.snapshot().nodes['work']?.lastOutput, { message: expected });
});

test('worker accepts a cwd reached through a symlink outside any project', async (context) => {
  const target = tempDir();
  const linkParent = tempDir();
  const link = join(linkParent, 'link');
  try {
    symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    context.skip('directory symlinks/junctions are unavailable on this host');
    return;
  }

  const { runtime } = await activateWorker(
    nodeConfig(
      "require('node:fs').writeFileSync('probe.txt', 'ok'); process.stdout.write(process.cwd())",
      { cwd: link },
    ),
  );

  assert.deepEqual(runtime.snapshot().nodes['work']?.lastOutput, {
    message: realpathSync.native(target),
  });
  assert.equal(existsSync(join(target, 'probe.txt')), true);
});

test('resolveWorkerCwd rejects invalid, missing and non-directory paths with typed codes', () => {
  for (const invalid of ['', 'bad\0path']) {
    assert.throws(
      () => resolveWorkerCwd(invalid),
      (error: unknown) => error instanceof WorkerCwdError && error.code === 'invalid',
    );
  }

  const missing = join(tmpdir(), `wax-worker-missing-${String(process.pid)}-${String(Date.now())}`);
  assert.equal(existsSync(missing), false);
  assert.throws(
    () => resolveWorkerCwd(missing),
    (error: unknown) => error instanceof WorkerCwdError && error.code === 'missing',
  );

  const dir = tempDir();
  const file = join(dir, 'not-a-directory.txt');
  writeFileSync(file, 'x');
  assert.throws(
    () => resolveWorkerCwd(file),
    (error: unknown) => error instanceof WorkerCwdError && error.code === 'not-directory',
  );
});

test('outputLimitBytes bounds stdout and stderr with the configured limit', async () => {
  const stdoutRun = await activateWorker(
    nodeConfig('process.stdout.write("123456789")', { outputLimitBytes: 8 }),
  );
  const stdoutFailed = stdoutRun.log.entries.find(
    (entry) => entry.event === 'node.failed' && entry.nodeId === 'work',
  );
  assert.ok(stdoutFailed !== undefined);
  assert.match(stdoutFailed.error ?? '', /exceeded the 8 byte stdout cap/);
  assert.equal(stdoutFailed.stdoutBytes, 9);
  assert.equal(stdoutRun.runtime.snapshot().nodes['work']?.lastOutput, undefined);

  const stderrRun = await activateWorker(
    nodeConfig('process.stderr.write("abcdefghi")', { outputLimitBytes: 8 }),
  );
  const stderrFailed = stderrRun.log.entries.find(
    (entry) => entry.event === 'node.failed' && entry.nodeId === 'work',
  );
  assert.ok(stderrFailed !== undefined);
  assert.match(stderrFailed.error ?? '', /exceeded the 8 byte stderr cap/);
  assert.equal(stderrFailed.stderrBytes, 9);
});

test('output equal to outputLimitBytes succeeds', async () => {
  const { runtime, log } = await activateWorker(
    nodeConfig('process.stdout.write("12345")', { outputLimitBytes: 5 }),
  );

  assert.deepEqual(runtime.snapshot().nodes['work']?.lastOutput, { message: '12345' });
  assert.equal(log.entries.some((entry) => entry.event === 'node.failed'), false);
});

test('runWorker uses the 64 KiB default when outputLimitBytes is omitted', async () => {
  const config: WorkerConfig = {
    command: process.execPath,
    args: ['-e', 'process.stdout.write("x".repeat(70000))'],
    cwd: process.cwd(),
    timeoutMs: 60_000,
  };

  await assert.rejects(
    runWorker(config),
    (error: unknown) =>
      error instanceof WorkerExecutionError &&
      error.code === 'output-cap' &&
      /exceeded the 65536 byte stdout cap/.test(error.message),
  );
});
