import type { ForagerBinding, FreshMode, GraphBindings } from '../graph/binding.js';
import {
  LiveHiveHostLoadError,
  type LiveHiveHost,
  type LiveHiveStatus,
} from '../daemon/graph-host.js';
import type { Project } from '../project/kernel.js';
import type { Value } from '../runtime/index.js';
import { assertValue } from '../runtime/index.js';
import type { SessionRegistry } from '../session/session-registry.js';
import type { HoneyStore } from '../storage/honey.js';
import { DispatchService } from './dispatch-service.js';
import {
  deactivateGeneration,
  installGeneration,
  promotionCallback,
  type LoadGeneration,
} from './live-load-generation.js';
import type { Bee, HiveTemplate, LiveHive, SessionParams } from './types.js';
import { LiveHiveReadService } from './live-hive-read.js';
import { LiveHiveRepository } from './live-hive-repository.js';
import { toCompositionDefinition } from './live-hive-codec.js';
import { LiveHiveServiceError } from './live-hive-service-errors.js';

export {
  LiveHiveNotFoundError,
  LiveHiveServiceError,
} from './live-hive-service-errors.js';

export interface LiveHiveServiceOptions {
  readonly liveHiveHost: LiveHiveHost;
  readonly registry: SessionRegistry;
  readonly livesRoot: string;
  readonly templateStore?: import('./hive-template.js').HiveTemplateStore;
  readonly defaultProject?: Project;
  readonly dispatchService?: DispatchService;
  readonly defaultHarness?: string;
  /**
   * Durable snapshot lookup. Delivery lazy-load restores this snapshot when it
   * exists and otherwise starts an empty field. It must match the host's
   * lookup: the service reads only existence, while the host restores/flushes.
   */
  readonly honeyForGraph?: (liveId: string) => HoneyStore;
}

export interface LiveHiveOperationResult {
  readonly liveId: string;
  readonly status: LiveHiveStatus;
}

export type {
  LiveHiveInspectResult,
  LiveHiveOutputResult,
  LiveHiveSummary,
} from './live-hive-read.js';

/** Per-bee session defaults for template instantiation. */
export type LiveHiveOverrides = Readonly<Record<string, SessionParams>>;

/**
 * The LiveHive operation layer over LiveHiveHost. Topology and explicit session bindings
 * live in live.json; LiveHiveHost owns the runtime and Honey lifecycle.
 */
export class LiveHiveService {
  private readonly repository: LiveHiveRepository;
  private readonly generations = new Map<string, LoadGeneration>();
  private readonly defaultProject: Project | undefined;
  readonly dispatchService: DispatchService;
  private readonly defaultHarness: string | undefined;
  readonly read: LiveHiveReadService;

  constructor(private readonly options: LiveHiveServiceOptions) {
    if (typeof options !== 'object' || options === null) {
      throw new TypeError('LiveHiveService options are required');
    }
    this.repository = new LiveHiveRepository(options.livesRoot, options.templateStore);
    this.defaultProject = options.defaultProject;
    this.defaultHarness = options.defaultHarness;
    this.read = new LiveHiveReadService(options.liveHiveHost, this.repository);
    this.dispatchService =
      options.dispatchService ??
      new DispatchService({
        registry: options.registry,
        liveHiveHost: options.liveHiveHost,
        ...(options.defaultProject === undefined
          ? {}
          : { defaultProject: options.defaultProject }),
      });
  }

  /** Create a new LiveHive from an inline object, then load it. */
  async new(live: LiveHive, project?: Project): Promise<LiveHiveOperationResult> {
    const parsed = parseAddressableLive(this.repository, this.options.liveHiveHost, live);
    this.repository.saveLive(parsed);
    this.repository.cacheSet(parsed);
    try {
      return { liveId: parsed.liveId, status: await this.start(parsed, project) };
    } catch (error) {
      this.repository.cacheDelete(parsed.liveId);
      throw error;
    }
  }

  /**
   * Load from the canonical live path, an explicit path, or an inline object.
   * An inline object is written to the canonical path first so the daemon has
   * one durable copy.
   */
  async load(
    liveId: string,
    source?: string | LiveHive,
    project?: Project,
  ): Promise<LiveHiveOperationResult> {
    const id = addressableId(this.repository, this.options.liveHiveHost, liveId);
    let live: LiveHive;
    if (typeof source === 'object' && source !== null) {
      live = this.repository.parseLive(source);
      if (live.liveId !== id) {
        throw new LiveHiveServiceError('invalid', 'liveId does not match the live object');
      }
      this.repository.saveLive(live);
    } else {
      const path = source === undefined
        ? this.repository.pathFor(id)
        : this.repository.resolvePath(source);
      live = this.repository.readLive(path, id);
    }
    this.repository.cacheSet(live);
    try {
      return { liveId: id, status: await this.start(live, project) };
    } catch (error) {
      this.repository.cacheDelete(id);
      throw error;
    }
  }

  /** Materialize a template with per-bee default overrides, then load it. */
  async instantiate(
    templateId: string,
    liveId: string,
    overrides: LiveHiveOverrides = {},
    project?: Project,
  ): Promise<LiveHiveOperationResult> {
    const id = addressableId(this.repository, this.options.liveHiveHost, liveId);
    const template = this.repository.loadTemplate(templateId);
    const defaults = gatherDefaults(template, overrides);
    const live: LiveHive = {
      schemaVersion: 1,
      liveId: id,
      bees: template.hive.bees,
      beelines: template.hive.beelines,
      bindings: {},
      ...(template.schedules === undefined ? {} : { schedules: template.schedules }),
    };
    this.repository.saveLive(live);
    this.repository.cacheSet(live);
    try {
      return { liveId: id, status: await this.start(live, project, defaults) };
    } catch (error) {
      this.repository.cacheDelete(id);
      throw error;
    }
  }

  /**
   * Deliver one Pheromone to a bee. The call only hands the input to the field
   * and resolves; execution continues in the background. An unloaded LiveHive
   * whose `live.json` exists is loaded first, from honey when present or an
   * empty field otherwise. A session shared with other LiveHives is serialized
   * by the harness adapter, not by this method.
   */
  async trigger(liveId: string, beeId: string, input: string | Value): Promise<void> {
    addressableId(this.repository, this.options.liveHiveHost, liveId);
    await ensureLoaded(
      this.options.liveHiveHost,
      this.repository,
      this.options.honeyForGraph,
      liveId,
      (id, restoreHoney) => (restoreHoney ? this.load(id) : this.loadWithoutSnapshot(id)),
    );
    await this.options.liveHiveHost.trigger(liveId, beeId, packageInput(input));
  }

  async answer(
    liveId: string,
    beeId: string,
    input: string | Value,
    token?: string,
  ): Promise<void> {
    addressableId(this.repository, this.options.liveHiveHost, liveId);
    await ensureLoaded(
      this.options.liveHiveHost,
      this.repository,
      this.options.honeyForGraph,
      liveId,
      (id, restoreHoney) => (restoreHoney ? this.load(id) : this.loadWithoutSnapshot(id)),
    );
    await this.options.liveHiveHost.answer(liveId, beeId, packageInput(input), token);
  }

  /** Flush Honey/scheduler and write live.json without releasing the graph. */
  async save(liveId: string): Promise<LiveHiveStatus> {
    const id = addressableId(this.repository, this.options.liveHiveHost, liveId);
    const status = await this.options.liveHiveHost.save(id);
    syncBindings(this.repository, id);
    return status;
  }

  /** LiveHiveHost unload (which flushes Honey), then write live.json. */
  async unload(liveId: string): Promise<boolean> {
    const id = addressableId(this.repository, this.options.liveHiveHost, liveId);
    const unloaded = await this.options.liveHiveHost.unload(id);
    if (!unloaded) {
      return false;
    }
    syncBindings(this.repository, id);
    return true;
  }

  /** Save a template; no live hive or session is created. */
  compose(template: HiveTemplate): HiveTemplate {
    return this.repository.saveTemplate(template);
  }

  listTemplates(): readonly HiveTemplate[] {
    return this.repository.listTemplates();
  }

  /**
   * Explicit structural replacement: unload, write the new live, load again.
   * There is no LiveHive copy command and no revision/CAS.
   */
  async migrate(
    liveId: string,
    nextHive: LiveHive,
    project?: Project,
  ): Promise<LiveHiveOperationResult> {
    const id = addressableId(this.repository, this.options.liveHiveHost, liveId);
    const next = this.repository.parseLive(nextHive);
    if (next.liveId !== id) {
      throw new LiveHiveServiceError('invalid', 'liveId does not match the migrated hive');
    }
    const previous = this.repository.cacheGet(id) ?? this.repository.tryReadLive(id);
    const previousRevision = previous === undefined
      ? undefined
      : toCompositionDefinition(previous).graphRevision;
    const unloaded = await this.options.liveHiveHost.unload(id);
    if (!unloaded) {
      throw new LiveHiveServiceError('conflict', 'live hive is not unloadable');
    }
    deactivateGeneration(this.generations, id);
    try {
      this.repository.saveLive(next);
      this.repository.cacheSet(next);
      const restoreHoney = previousRevision === toCompositionDefinition(next).graphRevision;
      return { liveId: id, status: await this.start(next, project, undefined, restoreHoney) };
    } catch (error) {
      if (previous !== undefined) {
        this.repository.saveLive(previous);
        this.repository.cacheSet(previous);
      }
      throw error;
    }
  }

  private async start(
    live: LiveHive,
    project?: Project,
    defaults?: LiveHiveOverrides,
    restoreHoney?: boolean,
  ): Promise<LiveHiveStatus> {
    const resolvedProject = resolveProject(
      live,
      project,
      this.defaultProject,
      this.options.registry,
    );
    const definition = toCompositionDefinition(live);
    const previous = deactivateGeneration(this.generations, live.liveId);
    const token: LoadGeneration = { active: true };
    let status: LiveHiveStatus;
    try {
      status = await this.options.liveHiveHost.loadGraph({
        definition,
        bindings: bindingsFor(live, defaults),
        project: resolvedProject,
        ...(this.defaultHarness === undefined ? {} : { defaultHarness: this.defaultHarness }),
        ...(restoreHoney === undefined ? {} : { restoreHoney }),
        onFreshOncePromoted: promotionCallback(this.repository, live.liveId, token),
      });
    } catch (error) {
      if (previous !== undefined && this.options.liveHiveHost.statusOf(live.liveId) !== undefined) {
        previous.active = true;
        this.generations.set(live.liveId, previous);
      }
      throw error;
    }
    installGeneration(this.generations, live.liveId, token);
    syncBindings(this.repository, live.liveId);
    return status;
  }
  private async loadWithoutSnapshot(liveId: string): Promise<LiveHiveStatus> {
    const live = this.repository.readLive(this.repository.pathFor(liveId), liveId);
    this.repository.cacheSet(live);
    try {
      return await this.start(live, undefined, undefined, false);
    } catch (error) {
      this.repository.cacheDelete(liveId);
      throw error;
    }
  }
}

/** Delivery lazy-load for trigger/answer: `live.json` is sufficient. */
async function ensureLoaded(
  host: LiveHiveHost,
  repository: LiveHiveRepository,
  honeyForGraph: ((liveId: string) => HoneyStore) | undefined,
  liveId: string,
  load: (id: string, restoreHoney: boolean) => Promise<unknown>,
): Promise<void> {
  if (host.statusOf(liveId) !== undefined) {
    return;
  }
  if (repository.tryReadLive(liveId) === undefined) {
    return;
  }
  const restoreHoney = honeyForGraph?.(liveId).exists() === true;
  try {
    await load(liveId, restoreHoney);
  } catch (error) {
    // Only another delivery winning the load is suppressed. A failure after
    // this load registered the graph (for example syncBindings) must surface.
    const wonConcurrently =
      error instanceof LiveHiveHostLoadError &&
      error.message === `Graph is already loaded: ${liveId}` &&
      host.statusOf(liveId) !== undefined;
    if (!wonConcurrently) {
      throw error;
    }
  }
}

/**
 * Keep explicit/promoted bindings in live.json and drop entries for removed
 * foragers. Fresh sessions created at load or lazily are never inferred here:
 * only the explicit binding (or first-success promotion) writes live.json.
 */
function syncBindings(repository: LiveHiveRepository, liveId: string): void {
  const live = repository.cacheGet(liveId) ?? repository.tryReadLive(liveId);
  if (live === undefined) {
    return;
  }
  const bindings: Record<string, string> = {};
  for (const [beeId, bee] of Object.entries(live.bees)) {
    if (bee.kind !== 'forager' || bee.sessionMode === 'always_fresh') {
      continue;
    }
    const sessionId = live.bindings[beeId];
    if (sessionId !== undefined) {
      bindings[beeId] = sessionId;
    }
  }
  const next = repository.parseLive({ ...live, bindings });
  repository.saveLive(next);
  repository.cacheSet(next);
}

function bindingsFor(live: LiveHive, defaults?: LiveHiveOverrides): GraphBindings {
  const bindings: Record<string, ForagerBinding> = {};
  for (const [beeId, bee] of Object.entries(live.bees)) {
    if (bee.kind !== 'forager') {
      continue;
    }
    const explicitMode = bee.sessionMode;
    const params = defaults?.[beeId] ?? {};
    if (explicitMode === 'always_fresh') {
      bindings[beeId] = freshBinding(bee, params, 'activation');
      continue;
    }
    const sessionId = live.bindings[beeId];
    if (sessionId !== undefined) {
      bindings[beeId] = { kind: 'session', sessionId };
      continue;
    }
    if (explicitMode === 'reuse') {
      throw new LiveHiveServiceError('conflict', `forager '${beeId}' has no session binding`);
    }
    if (explicitMode === 'fresh_once') {
      bindings[beeId] = freshBinding(bee, params, 'lazy_once');
      continue;
    }
    bindings[beeId] = freshBinding(bee, params, 'always');
  }
  return bindings;
}

function freshBinding(
  bee: Bee,
  params: SessionParams,
  mode: FreshMode,
): ForagerBinding {
  const connection = bee.config['connection'];
  const inferred =
    connection === 'codex' || connection === 'dsh' ? connection : undefined;
  const harness = params.harness ?? inferred;
  return {
    kind: 'fresh',
    mode,
    ...(harness === undefined ? {} : { harness }),
    ...(params.model === undefined ? {} : { model: params.model }),
    ...(params.reasoning === undefined ? {} : { reasoning: params.reasoning }),
  };
}

function resolveProject(
  live: LiveHive,
  requested: Project | undefined,
  defaultProject: Project | undefined,
  registry: SessionRegistry,
): Project {
  const foragers = Object.entries(live.bees)
    .filter(([, bee]) => bee.kind === 'forager')
    .map(([beeId]) => beeId);
  const allBound =
    foragers.length > 0 && foragers.every((beeId) => live.bindings[beeId] !== undefined);
  // A fully explicit-session live derives its project from those records; a
  // caller-supplied default is only needed when a fresh session is possible.
  if (allBound) {
    for (const beeId of foragers) {
      const sessionId = live.bindings[beeId];
      const record = sessionId === undefined ? undefined : registry.get(sessionId);
      if (record !== undefined) {
        return { id: record.projectId, directory: record.projectDirectory };
      }
    }
  }
  if (requested !== undefined) {
    return requested;
  }
  if (defaultProject !== undefined) {
    return defaultProject;
  }
  for (const sessionId of Object.values(live.bindings)) {
    const record = registry.get(sessionId);
    if (record !== undefined) {
      return { id: record.projectId, directory: record.projectDirectory };
    }
  }
  throw new LiveHiveServiceError(
    'project',
    'live hive requires a project for fresh sessions',
  );
}

function gatherDefaults(
  template: HiveTemplate,
  overrides: LiveHiveOverrides,
): LiveHiveOverrides {
  if (typeof overrides !== 'object' || overrides === null) {
    throw new LiveHiveServiceError('invalid', 'overrides must be an object');
  }
  const gatherd: Record<string, SessionParams> = {};
  for (const beeId of Object.keys(template.hive.bees)) {
    gatherd[beeId] = { ...(template.defaults[beeId] ?? {}), ...(overrides[beeId] ?? {}) };
  }
  return gatherd;
}

/**
 * Control input is a string packaged as `{ message }`, or a JSON object used
 * as the Value as-is. The runtime validates and clones the object on admission.
 */
function packageInput(input: string | Value): Value {
  if (typeof input === 'string') {
    return { message: input };
  }
  try {
    assertValue(input, 'input');
  } catch (error) {
    throw new LiveHiveServiceError(
      'invalid',
      error instanceof Error ? error.message : 'input must be a JSON object',
    );
  }
  return input;
}

function addressableId(repo: LiveHiveRepository, host: LiveHiveHost, liveId: string): string {
  const id = repo.requireLiveId(liveId);
  if (host.statusOf(id)?.ephemeral === true) throw new LiveHiveServiceError('not-found', `live hive is not loaded: ${id}`);
  return id;
}

function parseAddressableLive(repo: LiveHiveRepository, host: LiveHiveHost, live: LiveHive): LiveHive {
  const parsed = repo.parseLive(live);
  addressableId(repo, host, parsed.liveId);
  return parsed;
}
