/**
 * Helpers for the gather state owned by one gather bee.
 *
 * Assemble keeps an ordered FIFO list of incomplete packets (`groups`): each
 * packet carries one queue per declared type and an optional group key.
 * Multiple open packets may share a key. Batch keeps one accumulated queue per
 * declared type. Completed packets leave the list and leave no tombstone.
 */

import type {
  GatherState,
  GatherStateSnapshot,
  GatherTypeConfig,
  JsonValue,
} from './types.js';

/** The empty state for one strategy; a batch state starts with its queues. */
export function createGatherState(
  strategy: 'assemble' | 'batch',
  typeNames: readonly string[],
): GatherState {
  if (strategy === 'batch') {
    return { strategy, groups: [], batch: createTypeQueues(typeNames) };
  }
  return { strategy, groups: [] };
}

/** Creates one empty queue per declared type, in declaration order. */
export function createTypeQueues(typeNames: readonly string[]): Record<string, JsonValue[]> {
  const queues: Record<string, JsonValue[]> = {};
  for (const name of typeNames) {
    queues[name] = [];
  }
  return queues;
}

/** The declared type names, in config order. */
export function gatherTypeNames(types: Readonly<Record<string, GatherTypeConfig>>): string[] {
  return Object.keys(types);
}

/**
 * Assemble slot capacity of a declared type. The parser always sets `count`
 * for assemble types; batch types omit it and never need a per-group capacity.
 */
export function gatherTypeCount(type: GatherTypeConfig): number {
  return type.count ?? 1;
}

/**
 * True when an assemble packet has reached its completion condition: all
 * ordinary types at their counts, or the `default` slot at its count when
 * `default` is the only declared type. An optional `default` slot does not
 * hold back a packet that has all ordinary types.
 */
export function isGatherGroupComplete(
  entries: Readonly<Record<string, readonly JsonValue[]>>,
  types: Readonly<Record<string, GatherTypeConfig>>,
): boolean {
  const declared = Object.entries(types);
  const ordinary = declared.filter(([, type]) => type.kind === 'ordinary');
  const required = ordinary.length > 0 ? ordinary : declared;
  return required.every(
    ([name, type]) => (entries[name]?.length ?? 0) >= gatherTypeCount(type),
  );
}

/** True when the state carries nothing that must survive a snapshot. */
export function isEmptyGatherState(state: GatherState): boolean {
  return state.groups.length === 0 && !hasQueuedEntries(state.batch);
}

/** True when at least one batch queue holds an entry. */
export function hasQueuedEntries(
  queues: Readonly<Record<string, readonly JsonValue[]>> | undefined,
): boolean {
  if (queues === undefined) {
    return false;
  }
  return Object.values(queues).some((queue) => queue.length > 0);
}

/** Rest is blocked by an incomplete assemble packet or a non-empty batch queue. */
export function gatherBlocksRest(state: GatherState | undefined): boolean {
  if (state === undefined) {
    return false;
  }
  return state.groups.length > 0 || hasQueuedEntries(state.batch);
}

/**
 * Gather records for inspect: incomplete assemble packets (multiple open
 * packets for the same key count separately); a batch accumulator counts as
 * one record while it holds input.
 */
export function gatherRecordCount(state: GatherStateSnapshot | undefined): number {
  if (state === undefined) {
    return 0;
  }
  if (state.strategy === 'batch') {
    return hasQueuedEntries(state.batch) ? 1 : 0;
  }
  return state.groups.length;
}

/** Deep copy for the read-only snapshot and for `field.json`. */
export function cloneGatherState(state: GatherState): GatherStateSnapshot {
  return structuredClone(state) as GatherStateSnapshot;
}
