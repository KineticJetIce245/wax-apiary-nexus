import type { ForagerBinding } from '../graph/binding.js';
import type { Project } from '../project/kernel.js';
import type { NodeId } from '../runtime/index.js';
import type { LazyForagerExecutorOptions } from './lazy-forager.js';
import { SessionBindingUnavailableError } from './session-errors.js';
import type { SessionRecord, SessionRegistry } from './session-registry.js';
import type { Conversation, Workspace } from './workspace.js';

export interface LazyOnceTargetOptions {
  readonly nodeId: NodeId;
  readonly binding: Extract<ForagerBinding, { kind: 'fresh' }>;
  readonly harness: string;
  readonly workspace: Workspace;
  readonly registry: SessionRegistry;
  readonly project: Project;
  readonly sessions: Map<NodeId, SessionRecord>;
  readonly createdSessionIds: string[];
  readonly onPromoted?: (nodeId: NodeId, sessionId: string) => void | Promise<void>;
}

export interface LazyInstantiationTarget {
  readonly workspace: Workspace;
  readonly lazy: Omit<LazyForagerExecutorOptions, 'workspace'>;
}

export function freshMetadata(binding: Extract<ForagerBinding, { kind: 'fresh' }>): {
  readonly model?: string;
  readonly reasoning?: string;
} {
  return {
    ...(binding.model === undefined ? {} : { model: binding.model }),
    ...(binding.reasoning === undefined ? {} : { reasoning: binding.reasoning }),
  };
}

/**
 * Lazy `fresh_once` target: no session exists at load. The first activation
 * creates one and the target retains it for later activations while loaded.
 */
export function lazyInstantiationTarget(
  options: LazyOnceTargetOptions,
): LazyInstantiationTarget {
  let conversation: Conversation | undefined;
  const onPromoted = options.onPromoted;
  return {
    workspace: options.workspace,
    lazy: {
      createConversation: async () => {
        if (conversation !== undefined) {
          return conversation;
        }
        conversation = await createLazyConversation(options);
        return conversation;
      },
      ...(onPromoted === undefined
        ? {}
        : {
            onFirstCompleted: async (active: Conversation) => {
              await onPromoted(options.nodeId, active.id);
            },
          }),
    },
  };
}

/** Create one lazy session; discard it best-effort if no conversation exists. */
async function createLazyConversation(options: LazyOnceTargetOptions): Promise<Conversation> {
  const created = await options.registry.create(options.project, {
    ...freshMetadata(options.binding),
    harness: options.harness,
  });
  options.createdSessionIds.push(created.sessionId);
  try {
    const conversation = options.workspace.getConversation(created.sessionId);
    if (conversation === undefined) {
      throw new SessionBindingUnavailableError(
        options.nodeId,
        created.sessionId,
        'missing-conversation',
      );
    }
    options.sessions.set(options.nodeId, created);
    return conversation;
  } catch (error) {
    await discardCreatedSession(options, created.sessionId);
    throw error;
  }
}

async function discardCreatedSession(
  options: LazyOnceTargetOptions,
  sessionId: string,
): Promise<void> {
  try {
    await options.registry.close(sessionId);
  } catch {
    return;
  }
  const index = options.createdSessionIds.indexOf(sessionId);
  if (index !== -1) {
    options.createdSessionIds.splice(index, 1);
  }
}
