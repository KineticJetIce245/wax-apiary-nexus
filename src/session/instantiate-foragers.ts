import {
  validateBindings,
  type BindingIssue,
  type ForagerBinding,
  type GraphBindings,
} from '../graph/binding.js';
import type { Project } from '../project/kernel.js';
import type { CompositionDefinition, NodeId } from '../runtime/index.js';
import { RoutingForagerExecutor } from './routing-executor.js';
import { SessionRegistry, type SessionRecord } from './session-registry.js';
import { SessionBindingUnavailableError } from './session-errors.js';
import type { Conversation, Workspace } from './workspace.js';
import { WorkspaceForagerExecutor, type ForagerExecutor } from './forager.js';
import { LazyForagerExecutor, type LazyForagerExecutorOptions } from './lazy-forager.js';
import { sessionTarget } from './session-target.js';

export { SessionBindingUnavailableError } from './session-errors.js';

interface InstantiationTarget {
  readonly workspace: Workspace;
  readonly conversation?: Conversation;
  readonly freshConversation?: () => Promise<Conversation>;
  readonly lazy?: Omit<LazyForagerExecutorOptions, 'workspace'>;
}

export interface InstantiateForagersOptions {
  readonly definition: CompositionDefinition;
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
   * Called after the first successful activation of a `lazy_once` forager with
   * the session id lazily created for it. The host uses this to promote the
   * forager to an ordinary explicit binding; a rejection fails that activation
   * and is retried on the next successful activation.
   */
  readonly onFreshOncePromoted?: (
    nodeId: NodeId,
    sessionId: string,
  ) => void | Promise<void>;
}

export interface InstantiatedForagers {
  readonly executors: ReadonlyMap<NodeId, ForagerExecutor>;
  readonly sessions: ReadonlyMap<NodeId, SessionRecord>;
  readonly routing: RoutingForagerExecutor;
  /**
   * Snapshot of sessions created during this call's load, in creation order.
   * Reused sessions are not included. Sessions created later by activation or
   * lazy_once executors are recorded in `sessions` but are not reflected in
   * this snapshot.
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
 * Resolves a graph's bindings into one `WorkspaceForagerExecutor` per forager.
 *
 * Validation runs first and creates or attaches nothing. Fresh sessions are
 * then created in definition node order. A session binding is lazily attached
 * (`ensureAttached`) before it is used, which is how a hydrated session from a
 * previous daemon process is resumed.
 *
 * A `lazy_once` binding creates no session at load. Its first activation
 * creates one session with the fresh metadata and retains it while the graph
 * stays loaded; after the first successful completion the host's promotion
 * callback is awaited. A `fresh_always` binding (and an absent mode) creates a
 * new session on every load; `activation` creates one per activation. If
 * anything fails after load-time creation starts, only sessions this call
 * created are closed (best effort, in reverse order); a reused session is
 * never closed here.
 */
export async function instantiateForagers(
  options: InstantiateForagersOptions,
): Promise<InstantiatedForagers> {
  const { definition, bindings, registry, project, onFreshOncePromoted } = options;

  // A session record's harness is authoritative, so there is no whole-graph
  // harness context. Fresh bindings may name a harness; it must be routable.
  const validation = validateBindings(definition, bindings, registry, {
    projectDirectory: project.directory,
    harnesses: registry.harnesses(),
  });
  if (!validation.ok) {
    throw new BindingValidationError(validation.issues);
  }

  const createdSessionIds: string[] = [];
  const targets = new Map<NodeId, InstantiationTarget>();
  const sessions = new Map<NodeId, SessionRecord>();
  const executors = new Map<NodeId, ForagerExecutor>();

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
        targets.set(
          node.id,
          await sessionTarget({
            nodeId: node.id,
            binding,
            registry,
            sessions,
            workspaceFor: (nodeId, harness) =>
              requireBindingWorkspace(registry, nodeId, harness),
          }),
        );
        continue;
      }

      const harness = resolveFreshHarness(node.id, binding, options, registry);
      const workspace = requireBindingWorkspace(registry, node.id, harness);
      const mode = binding.mode ?? 'always';
      if (mode === 'activation') {
        targets.set(
          node.id,
          activationTarget({
            nodeId: node.id,
            binding,
            harness,
            workspace,
            registry,
            project,
            sessions,
            createdSessionIds,
          }),
        );
        continue;
      }
      if (mode === 'lazy_once') {
        targets.set(
          node.id,
          lazyOnceTarget({
            nodeId: node.id,
            binding,
            harness,
            workspace,
            registry,
            project,
            sessions,
            createdSessionIds,
            ...(onFreshOncePromoted === undefined
              ? {}
              : { onPromoted: onFreshOncePromoted }),
          }),
        );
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
      executors.set(nodeId, executorFor(target));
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

/** True when any child executor still awaits a native terminal event. */
function hasPendingExecutions(
  executors: ReadonlyMap<NodeId, ForagerExecutor>,
): boolean {
  for (const executor of executors.values()) {
    if (executor.hasPendingExecution()) {
      return true;
    }
  }
  return false;
}

interface ActivationTargetOptions {
  readonly nodeId: NodeId;
  readonly binding: Extract<ForagerBinding, { kind: 'fresh' }>;
  readonly harness: string;
  readonly workspace: Workspace;
  readonly registry: SessionRegistry;
  readonly project: Project;
  readonly sessions: Map<NodeId, SessionRecord>;
  readonly createdSessionIds: string[];
}

interface LazyOnceTargetOptions extends ActivationTargetOptions {
  readonly onPromoted?: (nodeId: NodeId, sessionId: string) => void | Promise<void>;
}

/**
 * Lazy `fresh_once` target: no session exists at load. The first activation
 * creates one and the target retains it for later activations while loaded.
 */
function lazyOnceTarget(options: LazyOnceTargetOptions): InstantiationTarget {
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

function activationTarget(options: ActivationTargetOptions): InstantiationTarget {
  return {
    workspace: options.workspace,
    freshConversation: async () => {
      const created = await options.registry.create(options.project, {
        ...freshMetadata(options.binding),
        harness: options.harness,
      });
      options.createdSessionIds.push(created.sessionId);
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
    },
  };
}

function executorFor(target: InstantiationTarget): ForagerExecutor {
  if (target.lazy !== undefined) {
    return new LazyForagerExecutor({ workspace: target.workspace, ...target.lazy });
  }
  return new WorkspaceForagerExecutor({
    workspace: target.workspace,
    ...(target.conversation === undefined ? {} : { conversation: target.conversation }),
    ...(target.freshConversation === undefined
      ? {}
      : { freshConversation: target.freshConversation }),
  });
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
