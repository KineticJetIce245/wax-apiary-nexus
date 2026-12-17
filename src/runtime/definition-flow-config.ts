import type {
  AssembleGatherConfig,
  BatchGatherConfig,
  GatherConfig,
  GatherOrdinaryTypeConfig,
  GatherTypeConfig,
  GroupKey,
  JsonValue,
  SpreadConfig,
} from './types.js';
import { isValidPath } from './value-paths.js';
import {
  DEFAULT_ASSEMBLE_QUEUE_MAX,
  DEFAULT_TYPE_QUEUE_MAX,
} from './definition-constants.js';
import { parseStaticFallback } from './definition-io.js';
import {
  isNonEmptyString,
  isPositiveInteger,
  isRecord,
  pushUnknownFields,
} from './definition-primitives.js';
import { parseRule } from './definition-rules.js';
import { assertCodeSyntax } from './code-rule.js';

/**
 * Parses the spread config: clone (list/map) or cleave (path map). Empty
 * target sets, repeated list targets and empty cleave path lists are valid.
 */
export function parseSpreadConfig(
  config: Record<string, unknown>,
  path: string,
  issues: string[],
): SpreadConfig | null {
  pushUnknownFields(config, ['strategy', 'targets'], path, issues);
  const strategy = config['strategy'];
  if (strategy !== 'clone' && strategy !== 'cleave') {
    issues.push(`${path}.strategy: expected 'clone' or 'cleave'`);
    return null;
  }
  return strategy === 'clone'
    ? parseCloneTargets(config['targets'], `${path}.targets`, issues)
    : parseCleaveTargets(config['targets'], `${path}.targets`, issues);
}

function parseCloneTargets(
  raw: unknown,
  path: string,
  issues: string[],
): SpreadConfig | null {
  if (Array.isArray(raw)) {
    const targets = parseTargetList(raw, path, issues);
    return targets === null ? null : { strategy: 'clone', targets };
  }
  if (isRecord(raw)) {
    const targets = parseTargetMap(raw, path, issues);
    return targets === null ? null : { strategy: 'clone', targets };
  }
  issues.push(`${path}: expected a BeeId array or a BeeId map`);
  return null;
}

function parseTargetList(
  raw: readonly unknown[],
  path: string,
  issues: string[],
): string[] | null {
  const targets: string[] = [];
  let valid = true;
  for (const [index, value] of raw.entries()) {
    if (!isNonEmptyString(value)) {
      issues.push(`${path}[${String(index)}]: expected a BeeId`);
      valid = false;
    } else {
      targets.push(value);
    }
  }
  return valid ? targets : null;
}

function parseTargetMap(
  raw: Record<string, unknown>,
  path: string,
  issues: string[],
): Record<string, JsonValue> | null {
  const keys = Object.keys(raw);
  const targets: Record<string, JsonValue> = {};
  let valid = true;
  for (const key of keys) {
    if (key.trim() === '') {
      issues.push(`${path}: target BeeId must be non-empty`);
      valid = false;
      continue;
    }
    targets[key] = raw[key] as JsonValue;
  }
  return valid ? targets : null;
}

function parseCleaveTargets(
  raw: unknown,
  path: string,
  issues: string[],
): SpreadConfig | null {
  if (!isRecord(raw)) {
    issues.push(`${path}: cleave targets must be a BeeId -> dot-path array map`);
    return null;
  }
  const keys = Object.keys(raw);
  const targets: Record<string, readonly string[]> = {};
  let valid = true;
  for (const key of keys) {
    const paths = raw[key];
    if (!Array.isArray(paths)) {
      issues.push(`${path}.${key}: expected a dot-path array`);
      valid = false;
      continue;
    }
    const parsed: string[] = [];
    for (const [index, entry] of paths.entries()) {
      if (!isValidPath(entry, 'read')) {
        issues.push(`${path}.${key}[${String(index)}]: expected a dot path`);
        valid = false;
      } else {
        parsed.push(entry);
      }
    }
    targets[key] = parsed;
  }
  return valid ? { strategy: 'cleave', targets } : null;
}

/** Parses the gather config: assemble (default) or batch sentinel flush. */
export function parseGatherConfig(
  config: Record<string, unknown>,
  path: string,
  issues: string[],
): GatherConfig | null {
  const allowed = ['strategy', 'types', 'groupBy', 'batch', 'typeQueueMax', 'assembleQueueMax'];
  pushUnknownFields(config, allowed, path, issues);
  const strategy = config['strategy'] ?? 'assemble';
  if (strategy !== 'assemble' && strategy !== 'batch') {
    issues.push(`${path}.strategy: expected 'assemble' or 'batch'`);
    return null;
  }
  const types = parseTypes(config['types'], `${path}.types`, strategy, issues);
  if (types === null) return null;
  return strategy === 'batch'
    ? parseBatch(config, path, types, issues)
    : parseAssemble(config, path, types, issues);
}

function parseAssemble(
  config: Record<string, unknown>,
  path: string,
  types: Record<string, GatherTypeConfig>,
  issues: string[],
): AssembleGatherConfig | null {
  if (config['typeQueueMax'] !== undefined) {
    issues.push(`${path}.typeQueueMax: not allowed with strategy 'assemble'`);
    return null;
  }
  if (config['batch'] !== undefined) {
    issues.push(`${path}.batch: only valid with strategy 'batch'`);
    return null;
  }
  const assembleQueueMax = parseQueueMax(
    config['assembleQueueMax'],
    `${path}.assembleQueueMax`,
    DEFAULT_ASSEMBLE_QUEUE_MAX,
    issues,
  );
  if (assembleQueueMax === null) return null;
  const groupBy = parseGroupKey(config['groupBy'], `${path}.groupBy`, issues);
  if (groupBy === null) return null;
  return {
    strategy: 'assemble', types, assembleQueueMax,
    ...(groupBy === undefined ? {} : { groupBy }),
  };
}

function parseQueueMax(
  raw: unknown,
  path: string,
  fallback: number,
  issues: string[],
): number | null {
  if (raw === undefined) return fallback;
  if (!isPositiveInteger(raw)) {
    issues.push(`${path}: expected a positive integer`);
    return null;
  }
  return raw;
}

function parseTypes(
  raw: unknown,
  path: string,
  strategy: 'assemble' | 'batch',
  issues: string[],
): Record<string, GatherTypeConfig> | null {
  if (!isRecord(raw)) {
    issues.push(`${path}: expected a map name -> type config`);
    return null;
  }
  const names = Object.keys(raw);
  if (names.length === 0) {
    issues.push(`${path}: expected at least one type`);
    return null;
  }
  const types: Record<string, GatherTypeConfig> = {};
  let valid = true;
  for (const name of names) {
    if (name.trim() === '') {
      issues.push(`${path}: type name must be non-empty`);
      valid = false;
      continue;
    }
    const type = parseType(raw[name], name, `${path}.${name}`, strategy, issues);
    if (type === null) {
      valid = false;
    } else {
      types[name] = type;
    }
  }
  return valid ? types : null;
}

function parseType(
  raw: unknown,
  name: string,
  path: string,
  strategy: 'assemble' | 'batch',
  issues: string[],
): GatherTypeConfig | null {
  if (!isRecord(raw)) {
    issues.push(`${path}: expected an object`);
    return null;
  }
  return name === 'default'
    ? parseDefaultType(raw, path, strategy, issues)
    : parseOrdinaryType(raw, path, strategy, issues);
}

function parseOrdinaryType(
  raw: Record<string, unknown>,
  path: string,
  strategy: 'assemble' | 'batch',
  issues: string[],
): GatherTypeConfig | null {
  pushUnknownFields(raw, ['match', 'count', 'reads', 'fallback'], path, issues);
  const match = parseRule(raw['match'], `${path}.match`, issues);
  const reads = parseReads(raw['reads'], `${path}.reads`, issues);
  const fallback = raw['fallback'] === undefined
    ? undefined
    : parseStaticFallback(raw['fallback'], `${path}.fallback`, issues);
  if (match === null || reads === null || fallback === null) {
    return null;
  }
  const type: GatherOrdinaryTypeConfig = {
    kind: 'ordinary', match, reads,
    ...(fallback === undefined ? {} : { fallback }),
  };
  if (strategy === 'batch') {
    if (raw['count'] !== undefined) {
      issues.push(`${path}.count: not allowed with strategy 'batch'`);
      return null;
    }
    return type;
  }
  if (!isPositiveInteger(raw['count'])) {
    issues.push(`${path}.count: expected a positive integer`);
    return null;
  }
  return { ...type, count: raw['count'] };
}

/** `default` is reserved: assemble takes exactly `{ count }`, batch exactly `{}`. */
function parseDefaultType(
  raw: Record<string, unknown>,
  path: string,
  strategy: 'assemble' | 'batch',
  issues: string[],
): GatherTypeConfig | null {
  const before = issues.length;
  pushDefaultFieldIssues(raw, path, strategy, issues);
  if (issues.length !== before) {
    return null;
  }
  if (strategy === 'batch') {
    return { kind: 'default' };
  }
  if (!isPositiveInteger(raw['count'])) {
    issues.push(`${path}.count: expected a positive integer`);
    return null;
  }
  return { kind: 'default', count: raw['count'] };
}

function pushDefaultFieldIssues(
  raw: Record<string, unknown>,
  path: string,
  strategy: 'assemble' | 'batch',
  issues: string[],
): void {
  for (const key of Object.keys(raw)) {
    if (key === 'count') {
      if (strategy === 'batch') issues.push(`${path}.count: not allowed with strategy 'batch'`);
      continue;
    }
    if (key === 'match' || key === 'reads' || key === 'fallback') {
      issues.push(`${path}.${key}: not allowed on the reserved 'default' type`);
    } else {
      issues.push(`${path}: unknown field '${key}'`);
    }
  }
}

function parseReads(raw: unknown, path: string, issues: string[]): string[] | null {
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw)) {
    issues.push(`${path}: expected a dot-path array`);
    return null;
  }
  const reads: string[] = [];
  let valid = true;
  for (const [index, entry] of raw.entries()) {
    if (!isValidPath(entry, 'read')) {
      issues.push(`${path}[${String(index)}]: expected a dot path`);
      valid = false;
    } else {
      reads.push(entry);
    }
  }
  return valid ? reads : null;
}

function parseBatch(
  config: Record<string, unknown>,
  path: string,
  types: Record<string, GatherTypeConfig>,
  issues: string[],
): BatchGatherConfig | null {
  if (config['assembleQueueMax'] !== undefined) {
    issues.push(`${path}.assembleQueueMax: not allowed with strategy 'batch'`);
    return null;
  }
  if (config['groupBy'] !== undefined) {
    issues.push(`${path}.groupBy: not allowed with strategy 'batch'`);
    return null;
  }
  const typeQueueMax = parseQueueMax(
    config['typeQueueMax'],
    `${path}.typeQueueMax`,
    DEFAULT_TYPE_QUEUE_MAX,
    issues,
  );
  if (typeQueueMax === null) return null;
  const batch = config['batch'];
  if (!isRecord(batch)) {
    issues.push(`${path}.batch: expected { signal: <rule> }`);
    return null;
  }
  pushUnknownFields(batch, ['signal'], `${path}.batch`, issues);
  const signal = parseRule(batch['signal'], `${path}.batch.signal`, issues);
  if (signal === null) return null;
  return { strategy: 'batch', batch: { signal }, types, typeQueueMax };
}

function parseGroupKey(
  raw: unknown,
  path: string,
  issues: string[],
): GroupKey | undefined | null {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw === 'string') {
    if (!isValidPath(raw, 'read')) {
      issues.push(`${path}: expected a dot path or a code block`);
      return null;
    }
    return raw;
  }
  if (isRecord(raw)) {
    const code = raw['code'];
    if (typeof code !== 'string' || code.trim() === '' || Object.keys(raw).length !== 1) {
      issues.push(`${path}: expected { code: <non-empty string> }`);
      return null;
    }
    const before = issues.length;
    assertCodeSyntax(code, `${path}.code`, issues);
    return issues.length === before ? { code } : null;
  }
  issues.push(`${path}: expected a dot path or a code block`);
  return null;
}
