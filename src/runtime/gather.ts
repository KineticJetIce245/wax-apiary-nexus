/**
 * Gather: one receptor plus per-type queues, with two strategies (ARCH §4.13).
 *
 * Matching scans ordinary types in declaration order; the first hit wins, and
 * the reserved `default` type catches any unmatched input as the whole Value.
 * Ordinary entries project declared reads, filling missing paths from the
 * type's static `fallback`; a missing path without a fallback is a typed drop.
 *
 * `assemble` keeps an ordered FIFO list of incomplete packets (`groups`). Each
 * incoming entry joins the oldest packet (matching the key when `groupBy` is
 * configured, any packet otherwise) whose slot for its type still has room.
 * If no packet has room, a new packet is appended with empty queues for every
 * declared type; when `groups.length` is already at `assembleQueueMax`, the
 * incoming input is a typed drop and existing packets are unchanged. Multiple
 * open packets may share one key. A packet emits as soon as every ordinary
 * type reaches its count (default is optional, and partial defaults are
 * emitted as accumulated), or, for a default-only config, when the default
 * slot reaches its count. Completing removes just that packet; other packets
 * stay open and a completed key can be used again. No tombstones are kept.
 *
 * `batch` checks `batch.signal` first. A matching input is consumed as the flush
 * signal and one package is built from everything accumulated; otherwise the
 * input joins its type queue.
 *
 * Both strategies are field state: incomplete packets and batch queues persist
 * with the field and a restored state continues waiting. A typed error drops
 * only the incoming input; the state it did not enter is untouched.
 */

import type { EngineContext } from './engine-context.js';
import { evaluateGroupKey, matchesRule } from './definition-rules.js';
import { emitAlong } from './emit.js';
import { GatherInputError } from './errors.js';
import {
  createGatherState,
  createTypeQueues,
  gatherTypeCount,
  gatherTypeNames,
  isGatherGroupComplete,
} from './gather-state.js';
import { stateOf } from './queue.js';
import { cloneJson, getPath, setReadPath } from './value-paths.js';
import type {
  AssembleGatherConfig,
  BatchGatherConfig,
  GatherGroup,
  GatherNode,
  GatherState,
  GatherTypeConfig,
  JsonValue,
  NodeState,
  Pheromone,
  Value,
} from './types.js';

/** Runs one gather activation: queue the input, or emit a completed package. */
export function runGather(
  ctx: EngineContext,
  node: GatherNode,
  pheromone: Pheromone,
): string {
  const nodeState = stateOf(ctx.queue, node.id);
  const existing = nodeState.gather;
  if (existing !== undefined && existing.strategy !== node.config.strategy) {
    throw new GatherInputError(
      `gather '${node.id}' state strategy '${existing.strategy}' does not match its config`,
    );
  }
  const gather =
    existing ?? createGatherState(node.config.strategy, gatherTypeNames(node.config.types));
  nodeState.gather = gather;
  return node.config.strategy === 'batch'
    ? runBatch(ctx, node, node.config, nodeState, gather, pheromone.value)
    : runAssemble(ctx, node, node.config, nodeState, gather, pheromone.value);
}

function runAssemble(
  ctx: EngineContext,
  node: GatherNode,
  config: AssembleGatherConfig,
  nodeState: NodeState,
  gather: GatherState,
  value: Value,
): string {
  const label = `gather '${node.id}'`;
  const key =
    config.groupBy === undefined ? undefined : evaluateGroupKey(config.groupBy, value, label);
  const { name: typeName, type } = matchType(config.types, value, label);
  const entry = projectEntry(value, type, `${label} type '${typeName}'`);
  const group =
    findPacketWithRoom(gather.groups, typeName, key, gatherTypeCount(type)) ??
    openPacket(gather, config, key, typeName, label);
  requireTypeQueue(group, typeName, `${label} type '${typeName}'`).push(entry);
  if (!isGatherGroupComplete(group.entries, config.types)) {
    return 'queued';
  }
  gather.groups = gather.groups.filter((entry) => entry !== group);
  deliverPackage(ctx, node, nodeState, buildPackage(config.types, group.entries));
  return 'assembled';
}

function runBatch(
  ctx: EngineContext,
  node: GatherNode,
  config: BatchGatherConfig,
  nodeState: NodeState,
  gather: GatherState,
  value: Value,
): string {
  const label = `gather '${node.id}'`;
  if (matchesRule(config.batch.signal, value, `${label} batch signal`)) {
    const typeNames = gatherTypeNames(config.types);
    const packageValue = buildPackage(config.types, batchQueues(gather, typeNames));
    gather.batch = createTypeQueues(typeNames);
    deliverPackage(ctx, node, nodeState, packageValue);
    return 'flushed';
  }
  const { name: typeName, type } = matchType(config.types, value, label);
  const entry = projectEntry(value, type, `${label} type '${typeName}'`);
  const queues = batchQueues(gather, gatherTypeNames(config.types));
  const queue = queues[typeName];
  if (queue === undefined) {
    throw new GatherInputError(`${label} has no queue for type '${typeName}'`);
  }
  if (queue.length >= config.typeQueueMax) {
    throw new GatherInputError(
      `${label} type '${typeName}' queue is full (limit ${String(config.typeQueueMax)})`,
    );
  }
  queue.push(entry);
  return 'accumulated';
}

function batchQueues(
  gather: GatherState,
  typeNames: readonly string[],
): Record<string, JsonValue[]> {
  const queues = gather.batch ?? createTypeQueues(typeNames);
  gather.batch = queues;
  return queues;
}

/**
 * Picks the first ordinary type (in declaration order) whose rule matches;
 * unmatched input goes to the reserved `default` type when declared.
 */
function matchType(
  types: Readonly<Record<string, GatherTypeConfig>>,
  value: Value,
  label: string,
): { name: string; type: GatherTypeConfig } {
  for (const [name, type] of Object.entries(types)) {
    if (type.kind !== 'ordinary') {
      continue;
    }
    if (matchesRule(type.match, value, `${label} type '${name}'`)) {
      return { name, type };
    }
  }
  if (Object.hasOwn(types, 'default')) {
    const fallback = types['default'];
    if (fallback !== undefined && fallback.kind === 'default') {
      return { name: 'default', type: fallback };
    }
  }
  throw new GatherInputError(`${label} input matches no declared type`);
}

/**
 * Projects one entry: `default` keeps the whole Value; ordinary types yield the
 * scalar for one read and a nested object for several (or `{}` for none).
 */
function projectEntry(value: Value, type: GatherTypeConfig, label: string): JsonValue {
  if (type.kind === 'default') {
    return cloneJson(value);
  }
  const { reads, fallback } = type;
  if (reads.length === 1) {
    const path = reads[0];
    if (path !== undefined) {
      return readWithFallback(value, path, fallback, label);
    }
  }
  const entry: Value = {};
  for (const path of reads) {
    setReadPath(entry, path, readWithFallback(value, path, fallback, label));
  }
  return entry;
}

function readWithFallback(
  value: Value,
  path: string,
  fallback: Readonly<Record<string, JsonValue>> | undefined,
  label: string,
): JsonValue {
  const found = getPath(value, path);
  if (found.found) {
    return cloneJson(found.value as JsonValue);
  }
  if (fallback !== undefined && Object.hasOwn(fallback, path)) {
    return cloneJson(fallback[path] as JsonValue);
  }
  throw new GatherInputError(`${label} is missing read path '${path}'`);
}

/** Finds the oldest packet matching the key whose slot for the type has room. */
function findPacketWithRoom(
  groups: readonly GatherGroup[],
  typeName: string,
  key: string | undefined,
  capacity: number,
): GatherGroup | undefined {
  return groups.find(
    (group) =>
      (key === undefined || group.key === key) &&
      typeQueueLength(group, typeName) < capacity,
  );
}

/**
 * Appends a new incomplete packet unless the packet-queue bound is reached.
 * The bound check happens before any mutation, so a rejected input leaves
 * every existing packet intact.
 */
function openPacket(
  gather: GatherState,
  config: AssembleGatherConfig,
  key: string | undefined,
  typeName: string,
  label: string,
): GatherGroup {
  if (gather.groups.length >= config.assembleQueueMax) {
    throw new GatherInputError(
      `${label} packet queue is full for type '${typeName}' ` +
        `(limit ${String(config.assembleQueueMax)})`,
    );
  }
  const group: GatherGroup = { entries: createTypeQueues(gatherTypeNames(config.types)) };
  if (key !== undefined) {
    group.key = key;
  }
  gather.groups.push(group);
  return group;
}

function typeQueueLength(group: GatherGroup, typeName: string): number {
  return group.entries[typeName]?.length ?? 0;
}

function requireTypeQueue(group: GatherGroup, typeName: string, label: string): JsonValue[] {
  const queue = group.entries[typeName];
  if (queue === undefined) {
    throw new GatherInputError(`${label} has no queue for type '${typeName}'`);
  }
  return queue;
}

/** One package: every declared type key maps to its accumulated entries. */
function buildPackage(
  types: Readonly<Record<string, GatherTypeConfig>>,
  queues: Readonly<Record<string, readonly JsonValue[]>>,
): Value {
  const packageValue: Value = {};
  for (const name of Object.keys(types)) {
    packageValue[name] = cloneJson([...(queues[name] ?? [])]);
  }
  return packageValue;
}

/** A package is the Bee's output; it then moves along the one outgoing edge. */
function deliverPackage(
  ctx: EngineContext,
  node: GatherNode,
  nodeState: NodeState,
  packageValue: Value,
): void {
  nodeState.lastOutput = cloneJson(packageValue);
  emitAlong(ctx, node, { value: packageValue });
}
