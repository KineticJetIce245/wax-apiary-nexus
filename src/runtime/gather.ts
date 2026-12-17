/**
 * Gather: one receptor plus per-type queues, with two strategies (ARCH §4.13).
 *
 * Matching scans ordinary types in declaration order; the first hit wins, and
 * the reserved `default` type catches any unmatched input as the whole Value.
 * Ordinary entries project declared reads, filling missing paths from the
 * type's static `fallback`; a missing path without a fallback is a typed drop.
 *
 * `assemble` waits until every declared ordinary type reaches its count (or,
 * for a default-only config, the default slot reaches its count), then emits
 * one package `{ type: [entries] }` immediately. The pre-M20 group model
 * remains here: a keyed group rejects a further entry for a full type, and a
 * FIFO input joins the oldest group that still needs that type. M20b2 replaces
 * this model with bounded FIFO packets.
 *
 * `batch` checks `batch.signal` first. A matching input is consumed as the flush
 * signal and one package is built from everything accumulated; otherwise the
 * input joins its type queue.
 *
 * Both strategies are field state: open groups/queues persist with the field and
 * a restored state continues waiting. A typed error drops only the incoming
 * input; the queues it did not enter are untouched.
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
  pruneGatherTombstones,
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
  pruneGatherTombstones(gather, ctx.now());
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
  if (key !== undefined && gather.tombstones.some((tombstone) => tombstone.key === key)) {
    throw new GatherInputError(`${label} group is closed`);
  }
  const { name: typeName, type } = matchType(config.types, value, label);
  const entry = projectEntry(value, type, `${label} type '${typeName}'`);
  // M20b2 replaces this pre-packet per-type check with the assembleQueueMax
  // packet-queue bound; typeQueueMax no longer exists on assemble configs.
  assertTypeQueueRoom(gather, config.assembleQueueMax, typeName, label);
  const group = placeInGroup(
    gather,
    config.types,
    typeName,
    gatherTypeCount(type),
    key,
    label,
  );
  requireTypeQueue(group, typeName, `${label} type '${typeName}'`).push(entry);
  if (!isGatherGroupComplete(group.entries, config.types)) {
    return 'queued';
  }
  closeGroup(gather, group, ctx.now(), ctx.iso());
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

/**
 * Temporary pre-M20b2 check: entries already held for one type across every
 * open group are compared against `assembleQueueMax`. M20b2 replaces it with
 * the packet-queue bound counting incomplete packets/groups.
 */
function assertTypeQueueRoom(
  gather: GatherState,
  queueMax: number,
  typeName: string,
  label: string,
): void {
  let held = 0;
  for (const group of gather.groups) {
    held += typeQueueLength(group, typeName);
  }
  if (held >= queueMax) {
    throw new GatherInputError(
      `${label} type '${typeName}' queue is full (limit ${String(queueMax)})`,
    );
  }
}

/**
 * Picks the group for one input with an exact per-type capacity: a keyed group
 * by key (a full type in it is a typed drop), otherwise the oldest FIFO group
 * that still needs the type, otherwise a new group. `count` is never exceeded,
 * so a completed package holds exactly `count` entries per type.
 */
function placeInGroup(
  gather: GatherState,
  types: Readonly<Record<string, GatherTypeConfig>>,
  typeName: string,
  count: number,
  key: string | undefined,
  label: string,
): GatherGroup {
  if (key !== undefined) {
    const existing = gather.groups.find((group) => group.key === key);
    if (existing === undefined) {
      return createAndPushGroup(gather, key, types);
    }
    if (typeQueueLength(existing, typeName) >= count) {
      throw new GatherInputError(
        `${label} keyed group has no room for type '${typeName}'`,
      );
    }
    return existing;
  }
  const candidate = gather.groups.find(
    (group) => typeQueueLength(group, typeName) < count,
  );
  return candidate ?? createAndPushGroup(gather, undefined, types);
}

function typeQueueLength(group: GatherGroup, typeName: string): number {
  return group.entries[typeName]?.length ?? 0;
}

function createAndPushGroup(
  gather: GatherState,
  key: string | undefined,
  types: Readonly<Record<string, GatherTypeConfig>>,
): GatherGroup {
  const group: GatherGroup = { entries: createTypeQueues(gatherTypeNames(types)) };
  if (key !== undefined) {
    group.key = key;
  }
  gather.groups.push(group);
  return group;
}

function requireTypeQueue(group: GatherGroup, typeName: string, label: string): JsonValue[] {
  const queue = group.entries[typeName];
  if (queue === undefined) {
    throw new GatherInputError(`${label} has no queue for type '${typeName}'`);
  }
  return queue;
}

/** Closes one group: it leaves the open list, and a key becomes a tombstone. */
function closeGroup(
  gather: GatherState,
  group: GatherGroup,
  now: number,
  closedAt: string,
): void {
  gather.groups = gather.groups.filter((entry) => entry !== group);
  if (group.key !== undefined) {
    gather.tombstones.push({ key: group.key, closedAt });
  }
  pruneGatherTombstones(gather, now);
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
