import type { ForagerBinding } from '../graph/binding.js';
import type { NodeId } from '../runtime/index.js';
import { SessionNotFoundError, type SessionRecord, type SessionRegistry } from './session-registry.js';
import { SessionBindingUnavailableError } from './session-errors.js';
import type { Conversation, Workspace } from './workspace.js';

export interface SessionTargetOptions {
  readonly nodeId: NodeId;
  readonly binding: Extract<ForagerBinding, { kind: 'session' }>;
  readonly registry: SessionRegistry;
  readonly sessions: Map<NodeId, SessionRecord>;
  readonly workspaceFor: (nodeId: NodeId, harness: string) => Workspace;
}

/**
 * Resolve one explicit session binding into an executor target. This is kept
 * separate from the activation-session path so the instantiation loop stays
 * within its line and complexity budgets.
 */
export async function sessionTarget(
  options: SessionTargetOptions,
): Promise<{ readonly workspace: Workspace; readonly conversation: Conversation }> {
  let record: SessionRecord;
  try {
    record = await options.registry.ensureAttached(options.binding.sessionId);
  } catch (error) {
    if (error instanceof SessionNotFoundError) {
      throw new SessionBindingUnavailableError(
        options.nodeId,
        options.binding.sessionId,
        'unknown-session',
      );
    }
    throw new SessionBindingUnavailableError(
      options.nodeId,
      options.binding.sessionId,
      'attach-failed',
    );
  }
  const workspace = options.workspaceFor(options.nodeId, record.harness);
  const conversation = workspace.getConversation(record.sessionId);
  if (conversation === undefined) {
    throw new SessionBindingUnavailableError(
      options.nodeId,
      options.binding.sessionId,
      'missing-conversation',
    );
  }
  options.sessions.set(options.nodeId, record);
  return { workspace, conversation };
}
