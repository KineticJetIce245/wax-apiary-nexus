import { promoteFreshOnceBinding } from './fresh-once-binding.js';
import type { LiveHiveRepository } from './live-hive-repository.js';

/** One LiveHiveService load's promotion token; stale tokens are no-ops. */
export interface LoadGeneration {
  active: boolean;
}

export function promotionCallback(
  repository: LiveHiveRepository,
  liveId: string,
  token: LoadGeneration,
): (nodeId: string, sessionId: string) => void {
  return (nodeId, sessionId) => {
    if (token.active) {
      promoteFreshOnceBinding(repository, liveId, nodeId, sessionId);
    }
  };
}

export function installGeneration(
  generations: Map<string, LoadGeneration>,
  liveId: string,
  token: LoadGeneration,
): void {
  const previous = generations.get(liveId);
  if (previous !== undefined) {
    previous.active = false;
  }
  generations.set(liveId, token);
}

/** Deactivate and remove the current service generation, returning it. */
export function deactivateGeneration(
  generations: Map<string, LoadGeneration>,
  liveId: string,
): LoadGeneration | undefined {
  const token = generations.get(liveId);
  if (token !== undefined) {
    token.active = false;
    generations.delete(liveId);
  }
  return token;
}
