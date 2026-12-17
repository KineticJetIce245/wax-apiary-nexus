/**
 * Restore of the gather state persisted in `field.json` v2.
 *
 * `honey.ts` validates the JSON shape and fails closed on unknown fields. This
 * module cross-checks the saved state against the live gather config: strategy,
 * declared type names, per-type slot caps, packet/queue bounds, group-key rules
 * and the invariant that a completed packet is emitted immediately and never
 * persisted. Multiple packets (including duplicate keys when grouped) are
 * valid; legacy `tombstones` fields are ignored and never restored. A mismatch
 * fails closed; nothing is replayed.
 */

import { gatherTypeCount, isGatherGroupComplete } from './gather-state.js';
import { FieldRestoreError } from './errors.js';
import type {
  AssembleGatherConfig,
  BatchGatherConfig,
  GatherGroup,
  GatherState,
  GatherStateSnapshot,
  GatherTypeConfig,
  JsonValue,
  NodeDefinition,
  NodeState,
} from './types.js';

/** Applies one persisted gather state to its node state, or fails closed. */
export function restoreGatherState(
  node: NodeDefinition,
  saved: GatherStateSnapshot,
  state: NodeState,
): void {
  if (node.kind !== 'gather') {
    fail(`persisted field has gather state for non-gather node '${node.id}'`);
  }
  if (!Array.isArray(saved.groups)) {
    fail(`persisted gather '${node.id}' has a malformed group list`);
  }
  if (saved.strategy !== node.config.strategy) {
    fail(
      `persisted gather '${node.id}' strategy '${saved.strategy}' ` +
        `does not match its config '${node.config.strategy}'`,
    );
  }
  state.gather =
    node.config.strategy === 'assemble'
      ? restoreAssemble(node.id, node.config, saved)
      : restoreBatch(node.id, node.config, saved);
}

function restoreAssemble(
  beeId: string,
  config: AssembleGatherConfig,
  saved: GatherStateSnapshot,
): GatherState {
  assertPacketCount(beeId, config, saved.groups.length);
  const groups = saved.groups.map((group, index) =>
    restoreGroup(beeId, config, group, index),
  );
  assertGroupKeys(beeId, config, groups);
  return { strategy: 'assemble', groups };
}

function restoreBatch(
  beeId: string,
  config: BatchGatherConfig,
  saved: GatherStateSnapshot,
): GatherState {
  if (saved.groups.length > 0) {
    fail(`persisted gather '${beeId}' is a batch accumulator but has groups`);
  }
  const queues = saved.batch;
  if (queues === undefined) {
    fail(`persisted gather '${beeId}' has no batch queues`);
  }
  const restored = restoreQueues(beeId, config.types, queues, 'batch');
  assertBatchQueueBounds(beeId, config, restored);
  return {
    strategy: 'batch',
    groups: [],
    batch: restored,
  };
}

function restoreGroup(
  beeId: string,
  config: AssembleGatherConfig,
  saved: GatherStateSnapshot['groups'][number],
  index: number,
): GatherGroup {
  const path = `persisted gather '${beeId}'.groups[${String(index)}]`;
  const entries = restoreQueues(beeId, config.types, saved.entries, path);
  assertGroupTypeCounts(beeId, config, entries, path);
  const group: GatherGroup = { entries };
  if (saved.key !== undefined) {
    if (typeof saved.key !== 'string' || saved.key.trim() === '') {
      fail(`${path}.key: expected a non-empty group key`);
    }
    group.key = saved.key;
  }
  if (isGatherGroupComplete(entries, config.types)) {
    fail(
      `${path}: every type already reached its count; a completed group is ` +
        'emitted immediately and is never persisted',
    );
  }
  return group;
}

function restoreQueues(
  beeId: string,
  types: Readonly<Record<string, GatherTypeConfig>>,
  saved: Readonly<Record<string, readonly JsonValue[]>>,
  path: string,
): Record<string, JsonValue[]> {
  const names = Object.keys(types);
  const savedNames = Object.keys(saved);
  if (savedNames.length !== names.length || names.some((name) => !Object.hasOwn(saved, name))) {
    fail(
      `persisted gather '${beeId}' (${path}): expected one queue per declared type ` +
        `(${names.join(', ')})`,
    );
  }
  const queues: Record<string, JsonValue[]> = {};
  for (const name of names) {
    const queue = saved[name];
    if (!Array.isArray(queue)) {
      fail(`persisted gather '${beeId}' (${path}.${name}): expected an entry array`);
    }
    queues[name] = structuredClone([...queue]);
  }
  return queues;
}

/**
 * An assemble group holds at most `count` entries per type; paying more means
 * the persisted field cannot come from this gather and fails closed.
 */
function assertGroupTypeCounts(
  beeId: string,
  config: AssembleGatherConfig,
  entries: Readonly<Record<string, readonly JsonValue[]>>,
  path: string,
): void {
  for (const [name, type] of Object.entries(config.types)) {
    const length = entries[name]?.length ?? 0;
    const count = gatherTypeCount(type);
    if (length > count) {
      fail(
        `persisted gather '${beeId}' (${path}.${name}): ` +
          `${String(length)} entries exceed count ${String(count)}`,
      );
    }
  }
}

/** Batch has no groups and no count: its queues keep the typeQueueMax bound. */
function assertBatchQueueBounds(
  beeId: string,
  config: BatchGatherConfig,
  queues: Readonly<Record<string, readonly JsonValue[]>>,
): void {
  for (const [name, queue] of Object.entries(queues)) {
    if (queue.length > config.typeQueueMax) {
      fail(
        `persisted gather '${beeId}' (batch.${name}): ${String(queue.length)} entries ` +
          `exceed typeQueueMax ${String(config.typeQueueMax)}`,
      );
    }
  }
}

/** Open packets are bounded by `assembleQueueMax`, counting every packet. */
function assertPacketCount(
  beeId: string,
  config: AssembleGatherConfig,
  count: number,
): void {
  if (count > config.assembleQueueMax) {
    fail(
      `persisted gather '${beeId}' has ${String(count)} incomplete packets, ` +
        `over assembleQueueMax ${String(config.assembleQueueMax)}`,
    );
  }
}

function assertGroupKeys(
  beeId: string,
  config: AssembleGatherConfig,
  groups: readonly GatherGroup[],
): void {
  if (config.groupBy === undefined) {
    if (groups.some((group) => group.key !== undefined)) {
      fail(`persisted gather '${beeId}' has keyed groups but its config has no groupBy`);
    }
    return;
  }
  // Duplicate keys are valid: multiple open packets may share one key.
  for (const group of groups) {
    if (group.key === undefined) {
      fail(`persisted gather '${beeId}' has a group without a key; the config groups by key`);
    }
  }
}

function fail(message: string): never {
  throw new FieldRestoreError(message);
}
