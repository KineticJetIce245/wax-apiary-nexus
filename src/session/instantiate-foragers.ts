import {
  validateBindings,
  type BindingIssue,
  type ForagerBinding,
  type GraphBindings,
} from '../graph/binding.js';
import type { GraphBindingStore } from '../graph/binding-store.js';
import type { Project } from '../project/kernel.js';
import type { CompositionDefinition, NodeId } from '../runtime/index.js';
import { RoutingForagerExecutor } from './routing-executor.js';
import {
  SessionNotFoundError,
  SessionRegistry,
  type SessionRecord,
} from './session-registry.js';
import type { Conversation, Workspace } from './workspace.js';
import { WorkspaceForagerExecutor } from './forager.js';

export interface InstantiateForagersOptions {
  readonly definition: CompositionDefinition;
  /**
   * Graph id used as the resolved-binding key. Defaults to
   * `definition.id`; LiveHiveHost passes it explicitly.
   */
  readonly graphId?: string;
  readonly bindings: GraphBindings;
  readonly registry: SessionRegistry;
  /**
   * Harness for fresh bindings that do not name one. When omitted, a
   * single-workspace registry supplies its only harness; a multi-workspace
   * registry requires the binding or this option to be explicit.
   */
  readonly defaultHarness?: string;
  readonly project: Project;
  /**
   * Required when any `fresh_once` binding is present. Its absence is rejected
   * before a session is created instead of silently degrading to `always`.
   */
  readonly bindingStore?: GraphBindingStore;
}

export interface InstantiatedForagers {
  readonly executors: ReadonlyMap<NodeId, WorkspaceForagerExecutor>;
  readonly sessions: ReadonlyMap<NodeId, SessionRecord>;
  readonly routing: RoutingForagerExecutor;
  /**
   * Sessions created by this call, in creation order. A reused `fresh_once`
   * session is not included, so a caller can distinguish "created" from
   * "attached" without guessing from bindings.
   */
  readonly createdSessionIds: readonly string[];
  /** True while any child executor still awaits a native terminal event. */
  hasPendingExecutions(): boolean;
  dispose(): void;
}

/** The binding layer rejected the graph; no session was created. */
export class BindingValidationError extends Error {
  constructor(readonly issues: readonly BindingIssue[]) {
    const summary = issues
      .map((issue) => `${issue.code}${issue.nodeId === undefined ? '' : `:${issue.nodeId}`}`)
      .join(', ');
    super(`Bindings are invalid (${String(issues.length)} issue(s)): ${summary}`);
    this.name = 'BindingValidationError';
  }
}

/**
 * A validated session binding was gone or unusable by the time it was used. A
 * reused `fresh_once` session may also be busy; `busy` is reported here rather
 * than silently replacing or sharing the session.
 */
export class SessionBindingUnavailableError extends Error {
  constructor(
    readonly nodeId: NodeId,
    readonly sessionId: string,
    readonly reason: 'unknown-session' | 'attach-failed' | 'missing-conversation' | 'busy',
  ) {
    const detail =
      reason === 'unknown-session'
        ? 'the session no longer exists'
        : reason === 'attach-failed'
          ? 'the session could not be reattached to its native conversation'
          : reason === 'missing-conversation'
            ? 'the session has no conversation in the workspace'
            : 'the session is busy';
    super(`Forager '${nodeId}' cannot bind session '${sessionId}': ${detail}`);
    this.name = 'SessionBindingUnavailableError';
  }
}

/**
 * Resolves a graph's bindings into one `WorkspaceForagerExecutor` per forager.
 *
 * Validation runs first and creates or attaches nothing. Fresh sessions are
 * then created in definition node order. A session binding is lazily attached
 * (`ensureAttached`) before it is used, which is how a hydrated session from a
 * previous daemon process is resumed.
 *
 * A `fresh_once` binding reuses the `(graphId, nodeId) -> sessionId` mapping in
 * the binding store; without a store it fails before creating anything. A
 * `fresh_always` binding (and an absent mode) always creates a new session and
 * never writes the store. If anything fails after creation starts, only
 * sessions this call created are closed and only mappings this call created
 * are removed (best effort, in reverse order); a reused session is never
 * closed and its mapping is never deleted here.
 */
export async function instantiateForagers(
  options: InstantiateForagersOptions,
): Promise<InstantiatedForagers> {
  const { definition, bindings, registry, project, bindingStore } = options;
  const graphId = options.graphId ?? definition.id;

  // A session record's harness is authoritative, so there is no whole-graph
  // harness context. Fresh bindings may name a harness; it must be routable.
  const validation = validateBindings(definition, bindings, registry, {
    projectDirectory: project.directory,
    harnesses: registry.harnesses(),
  });
  if (!validation.ok) {
    throw new BindingValidationError(validation.issues);
  }

  // A `fresh_once` binding cannot be resolved without a store. Reject it here,
  // before the creation loop, instead of falling back to `fresh_always`.
  assertOnceBindingsSupported(definition, bindings, bindingStore);

  const createdSessionIds: string[] = [];
  /** Node ids whose `fresh_once` mapping this call created. */
  const createdOnceNodes: NodeId[] = [];
  const targets = new Map<
    NodeId,
    {
      workspace: Workspace;
      conversation?: Conversation;
      freshConversation?: () => Promise<Conversation>;
    }
  >();
  const sessions = new Map<NodeId, SessionRecord>();
  const executors = new Map<NodeId, WorkspaceForagerExecutor>();

  try {
    for (const node of definition.nodes.values()) {
      if (node.kind !== 'forager') {
        continue;
      }
      const binding = bindings[node.id];
      if (binding === undefined) {
        // Validation above guarantees a binding for every forager; keep this
        // defensive so a future caller cannot silently skip a node.
        throw new Error(`Forager '${node.id}' has no binding after validation`);
      }

      if (binding.kind === 'session') {
        let record: SessionRecord;
        try {
          // Lazily reattach a hydrated record. An already attached session is
          // returned without a second native resume.
          record = await registry.ensureAttached(binding.sessionId);
        } catch (error) {
          if (error instanceof SessionNotFoundError) {
            throw new SessionBindingUnavailableError(
              node.id,
              binding.sessionId,
              'unknown-session',
            );
          }
          // A typed attach failure is expected; a raw resume failure from a
          // custom registry is still an attach failure for the binding layer.
          throw new SessionBindingUnavailableError(node.id, binding.sessionId, 'attach-failed');
        }
        const nodeWorkspace = requireBindingWorkspace(registry, node.id, record.harness);
        const conversation = nodeWorkspace.getConversation(record.sessionId);
        if (conversation === undefined) {
          throw new SessionBindingUnavailableError(
            node.id,
            binding.sessionId,
            'missing-conversation',
          );
        }
        targets.set(node.id, { workspace: nodeWorkspace, conversation });
        sessions.set(node.id, record);
        continue;
      }

      const harness = resolveFreshHarness(node.id, binding, options, registry);
      const workspace = requireBindingWorkspace(registry, node.id, harness);
      const mode = binding.mode ?? 'always';
      if (mode === 'activation') {
        const freshConversation = async (): Promise<Conversation> => {
          const created = await registry.create(project, {
            ...freshMetadata(binding),
            harness,
          });
          createdSessionIds.push(created.sessionId);
          const conversation = workspace.getConversation(created.sessionId);
          if (conversation === undefined) {
            throw new SessionBindingUnavailableError(
              node.id,
              created.sessionId,
              'missing-conversation',
            );
          }
          // The latest activation session is the one a late result/reload must
          // resume; it is not persisted as a stable binding.
          sessions.set(node.id, created);
          return conversation;
        };
        targets.set(node.id, { workspace, freshConversation });
        continue;
      }
      if (mode === 'once') {
        // The precheck above guarantees a store for every fresh_once binding.
        if (bindingStore === undefined) {
          throw new Error(`Forager '${node.id}' fresh_once binding lost its store`);
        }

        let resolved = bindingStore.get(graphId, node.id);
        if (
          resolved !== undefined &&
          (resolved.harness !== harness ||
            resolved.projectDirectory !== project.directory)
        ) {
          // The mapping names a session from another harness/project directory.
          // It is not usable here, so replace it rather than attaching a session
          // that belongs to a different directory with the same basename.
          bindingStore.remove(graphId, node.id);
          resolved = undefined;
        }

        let reused:
          | { record: SessionRecord; workspace: Workspace; conversation: Conversation }
          | undefined;
        if (resolved !== undefined) {
          const resolvedSessionId = resolved.sessionId;
          if (isBusyWithoutQueue(registry, resolvedSessionId)) {
            throw new SessionBindingUnavailableError(node.id, resolvedSessionId, 'busy');
          }
          try {
            const record = await registry.ensureAttached(resolvedSessionId);
            const recordWorkspace = requireBindingWorkspace(registry, node.id, record.harness);
            const conversation = recordWorkspace.getConversation(record.sessionId);
            if (conversation === undefined) {
              throw new SessionBindingUnavailableError(
                node.id,
                record.sessionId,
                'missing-conversation',
              );
            }
            reused = { record, workspace: recordWorkspace, conversation };
          } catch (error) {
            if (error instanceof SessionNotFoundError) {
              // The session vanished since the mapping was written. Delete the
              // stale mapping and create a new session below.
              bindingStore.remove(graphId, node.id);
            } else if (error instanceof SessionBindingUnavailableError) {
              // Attach succeeded but the workspace conversation is missing;
              // keep the mapping retryable.
              throw error;
            } else {
              // A failed attach must not auto-retry or auto-replace: keep the
              // mapping so the caller can retry the same session.
              throw new SessionBindingUnavailableError(
                node.id,
                resolvedSessionId,
                'attach-failed',
              );
            }
          }
        }

        if (reused !== undefined) {
          targets.set(node.id, {
            workspace: reused.workspace,
            conversation: reused.conversation,
          });
          sessions.set(node.id, reused.record);
          continue;
        }

        const created = await registry.create(project, {
          ...freshMetadata(binding),
          harness,
        });
        createdSessionIds.push(created.sessionId);
        createdOnceNodes.push(node.id);
        const conversation = workspace.getConversation(created.sessionId);
        if (conversation === undefined) {
          throw new SessionBindingUnavailableError(
            node.id,
            created.sessionId,
            'missing-conversation',
          );
        }
        // Persist only after the conversation exists. If this throws, the catch
        // block closes the created session and no record survives.
        bindingStore.set({
          graphId,
          nodeId: node.id,
          sessionId: created.sessionId,
          harness,
          projectId: project.id,
          projectDirectory: project.directory,
          updatedAt: new Date().toISOString(),
        });
        targets.set(node.id, { workspace, conversation });
        sessions.set(node.id, created);
        continue;
      }

      // `fresh_always` (and an absent mode): a new session every load, with no
      // resolved mapping written.
      const created = await registry.create(project, {
        ...freshMetadata(binding),
        harness,
      });
      createdSessionIds.push(created.sessionId);
      const conversation = workspace.getConversation(created.sessionId);
      if (conversation === undefined) {
        throw new SessionBindingUnavailableError(
          node.id,
          created.sessionId,
          'missing-conversation',
        );
      }
      targets.set(node.id, { workspace, conversation });
      sessions.set(node.id, created);
    }

    for (const [nodeId, target] of targets) {
      executors.set(
        nodeId,
        new WorkspaceForagerExecutor({
          workspace: target.workspace,
          ...(target.conversation === undefined ? {} : { conversation: target.conversation }),
          ...(target.freshConversation === undefined
            ? {}
            : { freshConversation: target.freshConversation }),
        }),
      );
    }

    const routing = new RoutingForagerExecutor({ executors });
    let disposed = false;
    return {
      executors,
      sessions,
      routing,
      createdSessionIds: [...createdSessionIds],
      hasPendingExecutions: () => hasPendingExecutions(executors),
      dispose(): void {
        if (disposed) {
          return;
        }
        disposed = true;
        // Routing disposes each child executor that exposes dispose().
        routing.dispose();
      },
    };
  } catch (error) {
    for (const executor of executors.values()) {
      executor.dispose();
    }

    // Remove only mappings created by this call. A reused once mapping must be
    // left untouched so a later retry can still attach the existing session.
    if (bindingStore !== undefined) {
      for (let index = createdOnceNodes.length - 1; index >= 0; index -= 1) {
        const nodeId = createdOnceNodes[index];
        if (nodeId === undefined) {
          continue;
        }
        try {
          bindingStore.remove(graphId, nodeId);
        } catch {
          // The original failure is the one callers can act on.
        }
      }
    }

    // Best effort, in reverse creation order: one failed close must not hide
    // the original failure or prevent the remaining cleanups.
    for (let index = createdSessionIds.length - 1; index >= 0; index -= 1) {
      const sessionId = createdSessionIds[index];
      if (sessionId === undefined) {
        continue;
      }
      try {
        await registry.close(sessionId);
      } catch {
        // The original error is the one callers can act on.
      }
    }
    throw error;
  }
}

/** Rejecting a `fresh_once` binding without a store happens before creation. */
function assertOnceBindingsSupported(
  definition: CompositionDefinition,
  bindings: GraphBindings,
  bindingStore: GraphBindingStore | undefined,
): void {
  if (bindingStore !== undefined) {
    return;
  }
  const issues: BindingIssue[] = [];
  for (const node of definition.nodes.values()) {
    if (node.kind !== 'forager') {
      continue;
    }
    const binding = bindings[node.id];
    if (binding?.kind === 'fresh' && (binding.mode ?? 'always') === 'once') {
      issues.push({
        code: 'invalid-binding',
        message: `forager '${node.id}' fresh_once binding requires a graph binding store`,
        nodeId: node.id,
      });
    }
  }
  if (issues.length > 0) {
    throw new BindingValidationError(issues);
  }
}

/** True when any child executor still awaits a native terminal event. */
function hasPendingExecutions(
  executors: ReadonlyMap<NodeId, WorkspaceForagerExecutor>,
): boolean {
  for (const executor of executors.values()) {
    if (executor.hasPendingExecution()) {
      return true;
    }
  }
  return false;
}

/** Reusing a busy session is only safe when its adapter owns a prompt FIFO. */
function isBusyWithoutQueue(registry: SessionRegistry, sessionId: string): boolean {
  return registry.isBusy(sessionId) && !registry.canQueue(sessionId);
}

function freshMetadata(binding: Extract<ForagerBinding, { kind: 'fresh' }>): {
  readonly model?: string;
  readonly reasoning?: string;
} {  return {
    ...(binding.model === undefined ? {} : { model: binding.model }),
    ...(binding.reasoning === undefined ? {} : { reasoning: binding.reasoning }),
  };
}

function resolveFreshHarness(
  nodeId: NodeId,
  binding: Extract<ForagerBinding, { kind: 'fresh' }>,
  options: InstantiateForagersOptions,
  registry: SessionRegistry,
): string {
  if (binding.harness !== undefined) {
    return binding.harness;
  }
  if (options.defaultHarness !== undefined) {
    return options.defaultHarness;
  }
  const harnesses = registry.harnesses();
  const only = harnesses.length === 1 ? harnesses[0] : undefined;
  if (only === undefined) {
    throw new BindingValidationError([
      {
        code: 'unknown-harness',
        message: `forager '${nodeId}' fresh binding needs an explicit harness`,
        nodeId,
      },
    ]);
  }
  return only;
}

/** Resolve a binding's harness; a missing workspace is a binding error. */
function requireBindingWorkspace(
  registry: SessionRegistry,
  nodeId: NodeId,
  harness: string,
): Workspace {
  try {
    return registry.workspaceFor(harness);
  } catch {
    throw new BindingValidationError([
      {
        code: 'unknown-harness',
        message: `forager '${nodeId}' fresh binding names unknown harness '${harness}'`,
        nodeId,
      },
    ]);
  }
}
