import type { GraphBindings } from '../graph/binding.js';
import {
  DEFAULT_MIN_INTERVAL_MS,
  DEFAULT_QUEUE_MAX,
} from '../runtime/definition-constants.js';
import {
  parseComposition,
  type CompositionDefinition,
  type EdgeDefinition,
  type GatherConfig,
  type GatherTypeConfig,
  type NodeDefinition,
  type SpreadConfig,
} from '../runtime/index.js';
import { branchLabels } from './flow-validation.js';
import { parseLiveHive } from './validation.js';
import type {
  Bee,
  BeeKind,
  Beeline,
  BeelineWhen,
  LiveHive,
  SessionMode,
} from './types.js';

/** A LiveHive that cannot be expressed as the existing composition schema. */
export class LiveHiveCodecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LiveHiveCodecError';
  }
}

/**
 * Map a LiveHive to the runtime's CompositionDefinition. Beelines become
 * normal edges; condition beelines carry `true`/`false` and counter beelines
 * carry `continue`/`done` as the edge `when`. A spread has no edges: its BeeId
 * targets live in `config.targets`.
 */
export function toCompositionDefinition(live: LiveHive): CompositionDefinition {
  const parsed = parseLiveHive(live);
  const nodes: Record<string, Record<string, unknown>> = {};
  const defaults = runtimeDefaults(parsed.runtime);

  for (const [beeId, bee] of Object.entries(parsed.bees)) {
    nodes[beeId] = nodeRecord(bee);
  }

  return parseComposition({
    schemaVersion: 1,
    id: parsed.liveId,
    nodes,
    edges: edgeRecords(parsed),
    ...(defaults === undefined ? {} : { defaults }),
    triggers: (parsed.schedules ?? []).map((schedule) => ({
      id: schedule.scheduleId,
      target: schedule.targetBee,
      schedule: schedule.at !== undefined
        ? { kind: 'at', at: schedule.at }
        : { kind: 'every', everyMs: schedule.everyMs as number },
    })),
  });
}

function runtimeDefaults(
  runtime: LiveHive['runtime'],
): Record<string, unknown> | undefined {
  if (runtime === undefined) {
    return undefined;
  }
  return {
    ...(runtime.minIntervalMs === undefined
      ? {}
      : { minIntervalMs: runtime.minIntervalMs }),
    ...(runtime.queueMax === undefined ? {} : { queueMax: runtime.queueMax }),
  };
}

function nodeRecord(bee: Bee): Record<string, unknown> {
  const record: Record<string, unknown> = {
    kind: bee.kind,
    config: bee.config,
  };
  if (bee.minIntervalMs !== undefined) {
    record['minIntervalMs'] = bee.minIntervalMs;
  }
  if (bee.reads !== undefined) {
    record['reads'] = bee.reads;
  }
  if (bee.writes !== undefined) {
    record['writes'] = bee.writes;
  }
  if (bee.fallback !== undefined) {
    record['fallback'] = bee.fallback;
  }
  if (bee.filter !== undefined) {
    record['filter'] = bee.filter;
  }
  return record;
}

function edgeRecords(live: LiveHive): Array<Record<string, unknown>> {
  const edges: Array<Record<string, unknown>> = [];
  for (const [beelineId, line] of Object.entries(live.beelines)) {
    const source = live.bees[line.fromBee];
    if (source === undefined) {
      throw new LiveHiveCodecError(`beeline '${beelineId}' has an unknown source bee`);
    }
    if (source.kind === 'spread') {
      throw new LiveHiveCodecError(
        `spread bee '${line.fromBee}' targets config.targets, not beeline '${beelineId}'`,
      );
    }
    const edge: Record<string, unknown> = {
      id: beelineId,
      from: line.fromBee,
      to: line.toBee,
    };
    if (source.kind === 'condition' || source.kind === 'counter') {
      const labels = branchLabels(source.kind);
      if (line.when !== labels[0] && line.when !== labels[1]) {
        throw new LiveHiveCodecError(
          `${source.kind} beeline '${beelineId}' must have when '${labels[0]}' or '${labels[1]}'`,
        );
      }
      edge['when'] = line.when;
    } else if (line.when !== undefined) {
      throw new LiveHiveCodecError(
        `beeline '${beelineId}' carries an outcome from a non-condition/counter bee`,
      );
    }
    edges.push(edge);
  }
  return edges;
}

/**
 * Reverse importer for the composition shape. Node/edge ids are preserved and
 * an explicit session binding becomes `bindings`. Spread targets stay in the
 * spread config; no beeline is fabricated for them. A counter node imports as
 * a `counter` bee with its `continue`/`done` beelines.
 */
export function fromCompositionDefinition(
  definition: CompositionDefinition,
  bindings?: GraphBindings,
  liveId = definition.id,
): LiveHive {
  const bees: Record<string, Bee> = {};
  const beelines: Record<string, Beeline> = {};
  const sessionBindings: Record<string, string> = {};
  const targets: ImportTargets = { beelines, sessionBindings };

  for (const [nodeId, node] of definition.nodes) {
    assertNoSpreadEdges(nodeId, node, definition.edges);
    bees[nodeId] = importNode(nodeId, node, definition, bindings?.[nodeId], targets);
  }

  const runtime = importRuntimeDefaults(definition.defaults);
  return parseLiveHive({
    schemaVersion: 1,
    liveId,
    bees,
    beelines,
    bindings: sessionBindings,
    ...(runtime === undefined ? {} : { runtime }),
    ...(definition.triggers.length === 0
      ? {}
      : {
          schedules: definition.triggers.map((trigger) => ({
            scheduleId: trigger.id,
            targetBee: trigger.target,
            ...(trigger.schedule.kind === 'at'
              ? { at: trigger.schedule.at }
              : { everyMs: trigger.schedule.everyMs }),
          })),
        }),
  });
}

interface ImportTargets {
  readonly beelines: Record<string, Beeline>;
  readonly sessionBindings: Record<string, string>;
}

function importRuntimeDefaults(
  defaults: CompositionDefinition['defaults'],
): LiveHive['runtime'] {
  const runtime: { minIntervalMs?: number; queueMax?: number } = {};
  if (defaults.minIntervalMs !== DEFAULT_MIN_INTERVAL_MS) {
    runtime.minIntervalMs = defaults.minIntervalMs;
  }
  if (defaults.queueMax !== DEFAULT_QUEUE_MAX) {
    runtime.queueMax = defaults.queueMax;
  }
  return Object.keys(runtime).length === 0 ? undefined : runtime;
}

function assertNoSpreadEdges(
  nodeId: string,
  node: NodeDefinition,
  edges: readonly EdgeDefinition[],
): void {
  if (node.kind === 'spread' && edges.some((edge) => edge.from === nodeId)) {
    throw new LiveHiveCodecError(`spread node '${nodeId}' must not have outgoing edges`);
  }
}

function importNode(
  nodeId: string,
  node: NodeDefinition,
  definition: CompositionDefinition,
  binding: GraphBindings[string] | undefined,
  targets: ImportTargets,
): Bee {
  const config = importConfig(node);
  const outgoing = node.kind === 'spread'
    ? []
    : importEdges(nodeId, node.kind, definition.edges, targets.beelines);
  const sessionMode = importBinding(
    nodeId,
    binding,
    config,
    targets.sessionBindings,
  );
  return {
    kind: node.kind,
    config,
    outgoing,
    ...(node.minIntervalMs === definition.defaults.minIntervalMs
      ? {}
      : { minIntervalMs: node.minIntervalMs }),
    ...(node.reads.length === 0 ? {} : { reads: node.reads }),
    ...(node.writes.length === 0 ? {} : { writes: node.writes }),
    ...(node.fallback === undefined ? {} : { fallback: node.fallback }),
    ...(node.filter === undefined ? {} : { filter: node.filter }),
    ...(sessionMode === undefined ? {} : { sessionMode }),
  };
}

function importConfig(
  node: NodeDefinition,
): Record<string, unknown> {
  if (node.kind === 'spread') {
    return importSpreadConfig(node.config);
  }
  if (node.kind === 'gather') {
    return importGatherConfig(node.config);
  }
  return structuredClone(node.config) as unknown as Record<string, unknown>;
}

function importSpreadConfig(config: SpreadConfig): Record<string, unknown> {
  const spread: Record<string, unknown> = {
    strategy: config.strategy,
    targets: structuredClone(config.targets),
  };
  return spread;
}

/**
 * Gather config imports by shape: `default` is `{ count }` for assemble and
 * `{}` for batch; ordinary types carry no batch `count` and include `fallback`
 * only when defined. Each strategy emits only its own queue bound.
 */
function importGatherConfig(config: GatherConfig): Record<string, unknown> {
  const types: Record<string, unknown> = {};
  for (const [name, type] of Object.entries(config.types)) {
    types[name] = importGatherType(type, config.strategy);
  }
  const gather: Record<string, unknown> = {
    strategy: config.strategy,
    types,
  };
  if (config.strategy === 'assemble') {
    gather['assembleQueueMax'] = config.assembleQueueMax;
    if (config.groupBy !== undefined) {
      gather['groupBy'] = structuredClone(config.groupBy);
    }
  } else {
    gather['typeQueueMax'] = config.typeQueueMax;
    gather['batch'] = structuredClone(config.batch);
  }
  return gather;
}

function importGatherType(
  type: GatherTypeConfig,
  strategy: GatherConfig['strategy'],
): Record<string, unknown> {
  if (type.kind === 'default') {
    return strategy === 'assemble' && type.count !== undefined ? { count: type.count } : {};
  }
  return {
    match: structuredClone(type.match),
    ...(strategy === 'assemble' && type.count !== undefined ? { count: type.count } : {}),
    reads: [...type.reads],
    ...(type.fallback === undefined ? {} : { fallback: structuredClone(type.fallback) }),
  };
}

function importEdges(
  nodeId: string,
  kind: BeeKind,
  edges: readonly EdgeDefinition[],
  beelines: Record<string, Beeline>,
): string[] {
  const outgoing: string[] = [];
  for (const edge of edges) {
    if (edge.from !== nodeId) {
      continue;
    }
    if (Object.hasOwn(beelines, edge.id)) {
      throw new LiveHiveCodecError(`duplicate beeline id '${edge.id}'`);
    }
    if (kind === 'condition' || kind === 'counter') {
      const labels = branchLabels(kind);
      if (edge.when !== labels[0] && edge.when !== labels[1]) {
        throw new LiveHiveCodecError(
          `${kind} edge '${edge.id}' must have when '${labels[0]}' or '${labels[1]}'`,
        );
      }
      beelines[edge.id] = {
        fromBee: nodeId,
        toBee: edge.to,
        when: edge.when as BeelineWhen,
      };
    } else {
      if (edge.when !== undefined) {
        throw new LiveHiveCodecError(
          `edge '${edge.id}' carries an outcome from a non-condition/counter bee`,
        );
      }
      beelines[edge.id] = { fromBee: nodeId, toBee: edge.to };
    }
    outgoing.push(edge.id);
  }
  return outgoing;
}

function importBinding(
  nodeId: string,
  binding: GraphBindings[string] | undefined,
  config: Record<string, unknown>,
  sessionBindings: Record<string, string>,
): SessionMode | undefined {
  if (binding?.kind === 'session') {
    sessionBindings[nodeId] = binding.sessionId;
    return undefined;
  }
  if (binding?.kind !== 'fresh') {
    return undefined;
  }
  if (binding.harness !== undefined) {
    config['connection'] = binding.harness;
  }
  if (binding.mode === 'lazy_once') {
    return 'fresh_once';
  }
  if (binding.mode === 'activation') {
    return 'always_fresh';
  }
  // `always` (and an absent mode) is the historical per-load fresh binding;
  // an absent sessionMode preserves that in the LiveHive model.
  return undefined;
}

export function toGraphBindings(live: LiveHive): GraphBindings {
  const parsed = parseLiveHive(live);
  const bindings: Record<string, { kind: 'session'; sessionId: string }> = {};
  for (const [beeId, sessionId] of Object.entries(parsed.bindings)) {
    if (parsed.bees[beeId]?.kind === 'forager') {
      bindings[beeId] = { kind: 'session', sessionId };
    }
  }
  return bindings;
}
