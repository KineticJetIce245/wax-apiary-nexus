import type { LateActivationOutcome, NodeId } from '../../runtime/index.js';
import type { LiveHiveId } from '../../graph/registry.js';
import type { LiveHiveHostContext } from './context.js';
import { messageOf } from './context.js';

const DEFAULT_RETRY_DELAYS_MS = [100, 250, 1_000] as const;

export interface LateResultQueueOptions {
  readonly graphId: LiveHiveId;
  readonly context: LiveHiveHostContext;
  readonly reload: () => Promise<void>;
  readonly apply: (nodeId: NodeId, outcome: LateActivationOutcome) => Promise<void> | void;
  readonly release: () => void;
  readonly retryDelaysMs?: readonly number[];
}

/**
 * Ordered owner of late outcomes for one released graph. Outcomes stay queued
 * until the reloaded graph accepts them; a failed reload or apply is retried
 * with bounded backoff instead of dropping the first outcome. Release runs only
 * after the queue is empty and the caller's pending-executor guard passes.
 */
export class LateResultQueue {
  private readonly pending = new Map<NodeId, LateActivationOutcome>();
  private readonly retryDelays: readonly number[];
  private flushing = false;
  private retryTimer: NodeJS.Timeout | undefined;
  private retryAttempt = 0;
  private disposed = false;

  constructor(private readonly options: LateResultQueueOptions) {
    this.retryDelays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  }

  enqueue(nodeId: NodeId, outcome: LateActivationOutcome): void {
    if (this.disposed) {
      return;
    }
    if (this.options.context.disposed) {
      // Host disposal cannot route an outcome, but it still owns the detached
      // executor release. Drop the queue and let releaseOld perform cleanup.
      this.pending.clear();
      this.options.release();
      return;
    }
    this.pending.set(nodeId, outcome);
    void this.flush();
  }

  dispose(): void {
    this.disposed = true;
    this.clearRetry();
    this.pending.clear();
  }

  private async flush(): Promise<void> {
    if (this.disposed || this.flushing || this.pending.size === 0) {
      return;
    }
    this.flushing = true;
    try {
      while (this.pending.size > 0) {
        if (this.options.context.disposed || !(await this.ensureLoaded())) {
          return;
        }
        if (!(await this.applyNext())) {
          return;
        }
      }
      this.retryAttempt = 0;
      this.clearRetry();
    } finally {
      this.flushing = false;
      if (this.pending.size === 0) {
        this.clearRetry();
        this.options.release();
      }
    }
  }

  private async ensureLoaded(): Promise<boolean> {
    if (this.options.context.graphs.peek(this.options.graphId) !== undefined) {
      return true;
    }
    try {
      await this.options.reload();
      return true;
    } catch (error) {
      this.report('late-result-reload', error);
      this.scheduleRetry();
      return false;
    }
  }

  private async applyNext(): Promise<boolean> {
    const next = this.pending.entries().next().value as
      | [NodeId, LateActivationOutcome]
      | undefined;
    if (next === undefined) {
      return true;
    }
    try {
      await this.options.apply(next[0], next[1]);
      this.pending.delete(next[0]);
      return true;
    } catch (error) {
      this.report('late-result-apply', error);
      this.scheduleRetry();
      return false;
    }
  }

  private scheduleRetry(): void {
    if (this.disposed || this.retryTimer !== undefined) {
      return;
    }
    const delay = this.retryDelays[this.retryAttempt];
    if (delay === undefined) {
      return;
    }
    this.retryAttempt += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.flush();
    }, delay);
    this.retryTimer.unref?.();
  }

  private clearRetry(): void {
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
  }

  private report(label: string, error: unknown): void {
    this.options.context.reportCleanupFailure({
      type: 'graph.cleanup-failed',
      graphId: this.options.graphId,
      phase: 'routing',
      error: `${label}: ${messageOf(error)}`,
    });
  }
}
