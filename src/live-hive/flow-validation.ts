import type { Bee, BeeKind, Beeline, BeelineWhen } from './types.js';

type BranchKind = Extract<BeeKind, 'condition' | 'counter'>;

/** The two outcome labels a branched control bee must provide. */
export function branchLabels(
  kind: BranchKind,
): readonly [BeelineWhen, BeelineWhen] {
  return kind === 'condition' ? ['true', 'false'] : ['continue', 'done'];
}

/**
 * Semantic graph checks for a LiveHive document: outgoing/beeline agreement, the
 * condition true/false pair, the counter continue/done pair, the spread target
 * list and per-kind edge limits. Spread/gather/counter config *shape* is
 * validated separately in `validation.ts`.
 */
export function validateGraphFlow(
  bees: Readonly<Record<string, Bee>>,
  beelines: Readonly<Record<string, Beeline>>,
  path: string,
  issues: string[],
): void {
  for (const [beeId, bee] of Object.entries(bees)) {
    validateOutgoing(beeId, bee, beelines, path, issues);
    validateBeeFlow(beeId, bee, beelines, path, issues);
    if (bee.kind === 'spread') {
      validateSpreadTargets(beeId, bee, bees, path, issues);
    }
  }
  for (const [beelineId, line] of Object.entries(beelines)) {
    validateEndpoints(beelineId, line, bees, path, issues);
    validateBeelineOutcome(beelineId, line, bees[line.fromBee], path, issues);
  }
}

/** `outgoing` and the beeline map are two views of the same edge set. */
function validateOutgoing(
  beeId: string,
  bee: Bee,
  beelines: Readonly<Record<string, Beeline>>,
  path: string,
  issues: string[],
): void {
  for (const beelineId of bee.outgoing) {
    const line = beelines[beelineId];
    if (line === undefined) {
      issues.push(`${path}.bees.${beeId}.outgoing: unknown beeline '${beelineId}'`);
    } else if (line.fromBee !== beeId) {
      issues.push(`${path}.bees.${beeId}.outgoing: beeline '${beelineId}' starts elsewhere`);
    }
  }
  for (const [beelineId, line] of Object.entries(beelines)) {
    if (line.fromBee === beeId && !bee.outgoing.includes(beelineId)) {
      issues.push(`${path}.bees.${beeId}.outgoing: missing beeline '${beelineId}'`);
    }
  }
}

function validateEndpoints(
  beelineId: string,
  line: Beeline,
  bees: Readonly<Record<string, Bee>>,
  path: string,
  issues: string[],
): void {
  if (!Object.hasOwn(bees, line.fromBee)) {
    issues.push(`${path}.beelines.${beelineId}.fromBee: unknown bee '${line.fromBee}'`);
  }
  if (!Object.hasOwn(bees, line.toBee)) {
    issues.push(`${path}.beelines.${beelineId}.toBee: unknown bee '${line.toBee}'`);
  }
}

/**
 * A spread has no beelines; condition and counter have exactly one beeline per
 * branch label; others have at most one outgoing beeline.
 */
function validateBeeFlow(
  beeId: string,
  bee: Bee,
  beelines: Readonly<Record<string, Beeline>>,
  path: string,
  issues: string[],
): void {
  const outgoing = bee.outgoing.flatMap((beelineId) => {
    const line = beelines[beelineId];
    return line === undefined ? [] : [{ beelineId, line }];
  });
  if (bee.kind === 'spread') {
    if (outgoing.length > 0) {
      issues.push(
        `${path}.bees.${beeId}: a spread uses config.targets and has no outgoing beeline`,
      );
    }
    return;
  }
  if (bee.kind === 'condition' || bee.kind === 'counter') {
    validateBranchedBee(beeId, bee.kind, outgoing, path, issues);
    return;
  }
  if (outgoing.length > 1) {
    issues.push(
      `${path}.bees.${beeId}: a ${bee.kind} bee has at most one outgoing beeline`,
    );
  }
}

function validateBranchedBee(
  beeId: string,
  kind: BranchKind,
  outgoing: readonly { beelineId: string; line: Beeline }[],
  path: string,
  issues: string[],
): void {
  const labels = branchLabels(kind);
  for (const label of labels) {
    const count = outgoing.filter(({ line }) => line.when === label).length;
    if (count !== 1) {
      issues.push(
        `${path}.bees.${beeId}: expected exactly one '${label}' outgoing beeline, found ${String(count)}`,
      );
    }
  }
  if (outgoing.length !== labels.length) {
    issues.push(
      `${path}.bees.${beeId}: a ${kind} bee has exactly two outgoing beelines`,
    );
  }
}

/** Only condition/counter beelines carry an outcome, and only their labels. */
function validateBeelineOutcome(
  beelineId: string,
  line: Beeline,
  source: Bee | undefined,
  path: string,
  issues: string[],
): void {
  if (source === undefined) {
    return;
  }
  if (source.kind === 'spread') {
    issues.push(
      `${path}.beelines.${beelineId}: a spread target lives in config.targets, not a beeline`,
    );
    return;
  }
  if (source.kind === 'condition' || source.kind === 'counter') {
    const labels = branchLabels(source.kind);
    if (line.when !== labels[0] && line.when !== labels[1]) {
      issues.push(
        `${path}.beelines.${beelineId}.when: expected '${labels[0]}' or '${labels[1]}' for a ${source.kind} beeline`,
      );
    }
    return;
  }
  if (line.when !== undefined) {
    issues.push(
      `${path}.beelines.${beelineId}.when: only a condition or counter beeline may carry an outcome`,
    );
  }
}

/** Spread targets are BeeIds and must exist; the config shape is already parsed. */
function validateSpreadTargets(
  beeId: string,
  bee: Bee,
  bees: Readonly<Record<string, Bee>>,
  path: string,
  issues: string[],
): void {
  const targets = bee.config['targets'];
  const targetIds = Array.isArray(targets)
    ? targets
    : isRecord(targets)
      ? Object.keys(targets)
      : [];
  for (const target of targetIds) {
    if (typeof target === 'string' && !Object.hasOwn(bees, target)) {
      issues.push(
        `${path}.bees.${beeId}.config.targets: unknown bee '${target}'`,
      );
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
