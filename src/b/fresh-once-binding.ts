import type { LiveHiveRepository } from './live-hive-repository.js';
import { LiveHiveServiceError } from './live-hive-service-errors.js';

/**
 * Promote one lazily created `fresh_once` session to an ordinary explicit
 * binding by writing `bindings[beeId] = sessionId` into live.json and updating
 * the service cache. An existing different binding is never overwritten.
 */
export function promoteFreshOnceBinding(
  repository: LiveHiveRepository,
  liveId: string,
  beeId: string,
  sessionId: string,
): void {
  const live = repository.cacheGet(liveId) ?? repository.tryReadLive(liveId);
  if (live === undefined) {
    throw new LiveHiveServiceError('not-found', `live hive is not loaded: ${liveId}`);
  }
  const bee = live.bees[beeId];
  if (bee === undefined || bee.kind !== 'forager') {
    throw new LiveHiveServiceError(
      'invalid',
      `unknown forager '${beeId}' in live hive '${liveId}'`,
    );
  }
  const existing = live.bindings[beeId];
  if (existing === sessionId) {
    return;
  }
  if (existing !== undefined) {
    throw new LiveHiveServiceError(
      'conflict',
      `forager '${beeId}' is already bound to another session`,
    );
  }
  if (bee.sessionMode !== 'fresh_once') {
    throw new LiveHiveServiceError(
      'conflict',
      `forager '${beeId}' is not a fresh_once forager`,
    );
  }
  const next = repository.parseLive({
    ...live,
    bindings: { ...live.bindings, [beeId]: sessionId },
  });
  repository.saveLive(next);
  repository.cacheSet(next);
}
