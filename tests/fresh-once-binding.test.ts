import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { promoteFreshOnceBinding } from '../src/live-hive/fresh-once-binding.js';
import { LiveHiveRepository } from '../src/live-hive/live-hive-repository.js';
import { LiveHiveServiceError } from '../src/live-hive/live-hive-service-errors.js';
import type { LiveHive } from '../src/live-hive/types.js';

function makeLive(overrides: Partial<LiveHive> = {}): LiveHive {
  return {
    schemaVersion: 1,
    liveId: 'promote-live',
    bees: {
      only: {
        kind: 'forager',
        config: { connection: 'fake', prompt: 'run' },
        outgoing: [],
        sessionMode: 'fresh_once',
      },
      ordinary: {
        kind: 'forager',
        config: { connection: 'fake', prompt: 'ordinary' },
        outgoing: [],
      },
      always: {
        kind: 'forager',
        config: { connection: 'fake', prompt: 'always' },
        outgoing: [],
        sessionMode: 'always_fresh',
      },
      ask: { kind: 'user', config: { modality: 'text', prompt: 'ask' }, outgoing: [] },
    },
    beelines: {},
    bindings: {},
    ...overrides,
  };
}

function setup(live: LiveHive = makeLive()): {
  readonly repository: LiveHiveRepository;
  readonly livePath: string;
} {
  const root = mkdtempSync(join(tmpdir(), 'wax-fresh-once-binding-'));
  const repository = new LiveHiveRepository(root);
  repository.saveLive(live);
  return { repository, livePath: join(root, live.liveId, 'live.json') };
}

function expectServiceError(
  fn: () => void,
  kind: LiveHiveServiceError['kind'],
  pattern?: RegExp,
): void {
  assert.throws(fn, (error: unknown) =>
    error instanceof LiveHiveServiceError &&
    error.kind === kind &&
    (pattern === undefined || pattern.test(error.message)),
  );
}

test('promoteFreshOnceBinding rejects unknown live, unknown bee and non-forager', () => {
  const { repository } = setup();
  expectServiceError(
    () => promoteFreshOnceBinding(repository, 'missing', 'only', 'session-1'),
    'not-found',
    /missing/,
  );
  expectServiceError(
    () => promoteFreshOnceBinding(repository, 'promote-live', 'ghost', 'session-1'),
    'invalid',
    /ghost/,
  );
  expectServiceError(
    () => promoteFreshOnceBinding(repository, 'promote-live', 'ask', 'session-1'),
    'invalid',
    /ask/,
  );
});

test('promoteFreshOnceBinding rejects non-fresh_once bees and conflicting bindings unchanged', () => {
  const first = setup();
  const before = readFileSync(first.livePath, 'utf8');
  expectServiceError(
    () => promoteFreshOnceBinding(first.repository, 'promote-live', 'ordinary', 'session-1'),
    'conflict',
    /not a fresh_once/,
  );
  expectServiceError(
    () => promoteFreshOnceBinding(first.repository, 'promote-live', 'always', 'session-1'),
    'conflict',
    /not a fresh_once/,
  );
  assert.equal(readFileSync(first.livePath, 'utf8'), before);

  const second = setup(makeLive({ bindings: { only: 'old-session' } }));
  const beforeConflict = readFileSync(second.livePath, 'utf8');
  expectServiceError(
    () => promoteFreshOnceBinding(second.repository, 'promote-live', 'only', 'new-session'),
    'conflict',
    /already bound/,
  );
  assert.equal(readFileSync(second.livePath, 'utf8'), beforeConflict);
});

test('promoteFreshOnceBinding writes once, updates cache and is idempotent', () => {
  const { repository, livePath } = setup();
  let saves = 0;
  const originalSave = repository.saveLive.bind(repository);
  repository.saveLive = (live) => {
    saves += 1;
    originalSave(live);
  };
  promoteFreshOnceBinding(repository, 'promote-live', 'only', 'session-one');
  assert.equal(saves, 1);
  assert.deepEqual(repository.cacheGet('promote-live')?.bindings, { only: 'session-one' });
  const after = readFileSync(livePath, 'utf8');
  assert.deepEqual(JSON.parse(after).bindings, { only: 'session-one' });

  promoteFreshOnceBinding(repository, 'promote-live', 'only', 'session-one');
  assert.equal(saves, 1);
  assert.equal(readFileSync(livePath, 'utf8'), after);
  expectServiceError(
    () => promoteFreshOnceBinding(repository, 'promote-live', 'only', 'session-two'),
    'conflict',
    /already bound/,
  );
  assert.equal(saves, 1);
});
