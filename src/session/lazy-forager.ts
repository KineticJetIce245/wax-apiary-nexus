import {
  renderPrompt,
  type ExecutionContext,
  type ForagerNode,
  type Value,
} from '../runtime/index.js';
import {
  ForagerExecutionError,
  WorkspaceForagerExecutor,
  type ForagerExecutor,
} from './forager.js';
import type { Conversation, Workspace } from './workspace.js';

export interface LazyForagerExecutorOptions {
  readonly workspace: Workspace;
  /** Creates the single native conversation on the first checked activation. */
  readonly createConversation: () => Promise<Conversation>;
  /**
   * Called once after the first successful native completion, before runtime
   * reply validation/write-back. A rejection fails that activation.
   */
  readonly onFirstCompleted?: (conversation: Conversation) => Promise<void> | void;
}

/**
 * Session-layer lazy target for an unbound `fresh_once` forager. It creates no
 * conversation until the first non-empty activation and then retains the
 * inner executor (and its conversation) for later activations while loaded.
 */
export class LazyForagerExecutor implements ForagerExecutor {
  private inner: WorkspaceForagerExecutor | undefined;
  private executorPromise: Promise<WorkspaceForagerExecutor> | undefined;
  private conversation: Conversation | undefined;
  private promotionPending: boolean;
  private active = 0;
  private lastProduced: Value | undefined;

  constructor(private readonly options: LazyForagerExecutorOptions) {
    this.promotionPending = options.onFirstCompleted !== undefined;
  }

  get lastOutput(): Value | undefined {
    return this.lastProduced;
  }

  hasPendingExecution(): boolean {
    return this.active > 0 || (this.inner?.hasPendingExecution() ?? false);
  }

  dispose(): void {
    this.inner?.dispose();
  }

  async execute(node: ForagerNode, input: Value, context?: ExecutionContext): Promise<Value> {
    if (renderPrompt(node.config.prompt, input).trim() === '') {
      throw new ForagerExecutionError(node.id, 'failed', 'rendered prompt is empty');
    }
    this.active += 1;
    try {
      const executor = await this.requireExecutor();
      const output = await executor.execute(node, input, context);
      await this.promote(node.id);
      this.lastProduced = output;
      return output;
    } finally {
      this.active -= 1;
    }
  }

  private requireExecutor(): Promise<WorkspaceForagerExecutor> {
    if (this.inner !== undefined) {
      return Promise.resolve(this.inner);
    }
    if (this.executorPromise === undefined) {
      this.executorPromise = this.createExecutor().catch((error: unknown) => {
        this.executorPromise = undefined;
        throw error;
      });
    }
    return this.executorPromise;
  }

  private async createExecutor(): Promise<WorkspaceForagerExecutor> {
    const conversation = await this.options.createConversation();
    this.conversation = conversation;
    const executor = new WorkspaceForagerExecutor({
      workspace: this.options.workspace,
      conversation,
    });
    this.inner = executor;
    return executor;
  }

  private async promote(nodeId: string): Promise<void> {
    if (!this.promotionPending) {
      return;
    }
    const conversation = this.conversation;
    try {
      if (conversation === undefined) {
        throw new Error('lazy conversation is missing');
      }
      await this.options.onFirstCompleted?.(conversation);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new ForagerExecutionError(
        nodeId,
        'failed',
        `session binding promotion failed: ${detail}`,
        { cause: error },
      );
    }
    this.promotionPending = false;
  }
}
