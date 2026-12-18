import type { ForagerBinding, GraphBindings } from '../../graph/binding.js';
import type { LiveHiveId } from '../../graph/registry.js';
import type { InstantiatedForagers } from '../../session/instantiate-foragers.js';
import type {
  LateActivationOutcome,
  NodeId,
} from '../../runtime/index.js';
import type { LiveHiveHostContext } from './context.js';
import { messageOf } from './context.js';
import { applyLateResultToLoaded } from './late-result.js';
import { LateResultQueue } from './late-result-queue.js';
import type { SessionOwnership } from './session-ownership.js';
import type { LiveGraph, LoadGraphOptions } from './types.js';

/** Loads the field again from Honey; supplied by the lifecycle loader. */
export type ReloadField = (options: LoadGraphOptions) => Promise<void>;

/**
 * Configures the host-side late-result path for one loaded graph. The reload
 * computes current explicit session bindings at reload time (including
 * lazily created sessions) and preserves original fresh bindings for nodes
 * without a session, so loading the field again never loses the session.
 * Without a durable snapshot the retained executor is still released and the
 * result is dropped.
 */
export function lateResultHook(
  context: LiveHiveHostContext,
  options: LoadGraphOptions,
  instantiated: InstantiatedForagers,
  honey: LiveGraph['honey'],
  reloadField: ReloadField,
): (nodeId: NodeId, outcome: LateActivationOutcome) => void {
  const graphId = options.definition.id;
  let released = false;
  const releaseOld = (): boolean => {
    // Another activation may still be running on this released graph. Its late
    // result must be routed through the reloaded graph before the executor is
    // disposed; disposal would unsubscribe that result.
    if (released || instantiated.hasPendingExecutions()) {
      return false;
    }
    released = true;
    try {
      instantiated.dispose();
    } catch {
      // The late result is already applied; a failed unsubscribe is cleanup.
    }
    return true;
  };
  if (honey === undefined) {
    return () => releaseOld();
  }
  let queue: LateResultQueue | undefined;
  queue = new LateResultQueue({
    graphId,
    context,
    reload: () => reloadField(reloadOptionsFor(options, instantiated)),
    apply: (nodeId, outcome) => applyLateResultToLoaded(context, graphId, nodeId, outcome),
    release: () => {
      if (releaseOld()) {
        queue?.dispose();
      }
    },
  });
  return (nodeId, outcome) => queue?.enqueue(nodeId, outcome);
}

/** Build reload options with bindings from the current session state. */
function reloadOptionsFor(
  options: LoadGraphOptions,
  instantiated: InstantiatedForagers,
): LoadGraphOptions {
  const bindings: Record<NodeId, ForagerBinding> = { ...options.bindings };
  for (const [nodeId, record] of instantiated.sessions) {
    bindings[nodeId] = { kind: 'session', sessionId: record.sessionId };
  }
  return {
    definition: options.definition,
    bindings,
    project: options.project,
    ...(options.idleTtlMs === undefined ? {} : { idleTtlMs: options.idleTtlMs }),
    restoreHoney: true,
    ...(options.onFreshOncePromoted === undefined ? {} : { onFreshOncePromoted: options.onFreshOncePromoted }),
  };
}

/**
 * Registry unload hook: a failed flush propagates and keeps the graph loaded;
 * a successful one stops scheduling and releases routing only.
 */
export async function flushAndRelease(
  context: LiveHiveHostContext,
  ownership: SessionOwnership,
  graphId: LiveHiveId,
  live: LiveGraph,
): Promise<void> {
  if (live.honey !== undefined) {
    try {
      await live.honey.save(live.runtime.exportField());
    } catch (error) {
      context.reportCleanupFailure({
        type: 'graph.cleanup-failed',
        graphId,
        phase: 'routing',
        error: messageOf(error),
      });
      throw error;
    }
  }
  live.promotionGate.active = false;
  // The flush succeeded (or there was none); no further scheduled occurrence
  // may target a graph that is about to disappear, and its explicit-session
  // reservations become available to another graph. The snapshot is immediate:
  // a running activation is detached and its late result loads the field again
  // and completes the restored active. `maxWaitMs` does not apply here.
  const keepRouting = live.instantiated.hasPendingExecutions();
  live.runtime.detach();
  context.schedulers.stop(graphId);
  ownership.release(graphId);
  if (!keepRouting) {
    await releaseGraphResources(context, graphId, live.instantiated, 'retain');
  }
}

/**
 * Cleanup hook used by explicit unload, TTL sweep, dispose and load rollback.
 * It never rejects: GraphRegistry must be able to forget the graph even if a
 * close fails.
 *
 * `retain`: a normal unload/sweep/dispose. Only routing is disposed. No session
 * is closed; explicit bindings live in `live.json`, not in the host.
 * `rollback`: a load that never became visible. Every session this load created
 * is closed. A reused session is never closed here.
 */
export async function releaseGraphResources(
  context: LiveHiveHostContext,
  graphId: LiveHiveId,
  instantiated: InstantiatedForagers,
  mode: 'retain' | 'rollback',
): Promise<void> {
  const sessionIds = mode === 'rollback' ? [...instantiated.createdSessionIds] : [];
  disposeRouting(context, graphId, instantiated);
  await closeSessions(context, graphId, sessionIds);
}

function disposeRouting(
  context: LiveHiveHostContext,
  graphId: LiveHiveId,
  instantiated: InstantiatedForagers,
): void {
  try {
    instantiated.dispose();
  } catch (error) {
    context.reportCleanupFailure({
      type: 'graph.cleanup-failed',
      graphId,
      phase: 'routing',
      error: messageOf(error),
    });
  }
}

async function closeSessions(
  context: LiveHiveHostContext,
  graphId: LiveHiveId,
  sessionIds: readonly string[],
): Promise<void> {
  for (const sessionId of sessionIds) {
    try {
      await context.registry.close(sessionId);
    } catch (error) {
      context.reportCleanupFailure({
        type: 'graph.cleanup-failed',
        graphId,
        phase: 'session',
        sessionId,
        error: messageOf(error),
      });
    }
  }
}
