import type { LiveHiveId } from '../../graph/registry.js';
import type { LateActivationOutcome, NodeId } from '../../runtime/index.js';
import type { LiveHiveHostContext } from './context.js';

/**
 * Applies one queued late outcome to the currently loaded graph. It throws when
 * the graph disappeared or the restored active rejected the outcome so the
 * queue can retry instead of silently dropping it.
 */
export async function applyLateResultToLoaded(
  context: LiveHiveHostContext,
  graphId: LiveHiveId,
  nodeId: NodeId,
  outcome: LateActivationOutcome,
): Promise<void> {
  await context.lock.run(graphId, async () => {
    const live = context.graphs.peek(graphId)?.value;
    if (live === undefined) {
      throw new Error(`graph '${graphId}' is not loaded`);
    }
    live.runtime.applyRestoredResult(nodeId, outcome);
  });
}
