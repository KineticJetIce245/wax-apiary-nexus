import type {
  ConditionConfig,
  CounterConfig,
  ForagerConfig,
  UserConfig,
  WorkerConfig,
} from './types.js';
import { DEFAULT_WORKER_TIMEOUT_MS, MAX_WORKER_OUTPUT_BYTES } from './worker.js';
import { parseRule } from './definition-rules.js';
import {
  isNonEmptyString,
  isPositiveInteger,
  pushUnknownFields,
  pushUnknownPlaceholders,
} from './definition-primitives.js';

export function parseForagerConfig(
  config: Record<string, unknown>,
  path: string,
  issues: string[],
  declaredPlaceholders: readonly string[],
): ForagerConfig | null {
  pushUnknownFields(config, ['connection', 'prompt'], path, issues);

  let valid = true;
  if (!isNonEmptyString(config['connection'])) {
    issues.push(`${path}.connection: expected a non-empty string`);
    valid = false;
  }
  if (!isNonEmptyString(config['prompt'])) {
    issues.push(`${path}.prompt: expected a non-empty string`);
    valid = false;
  } else {
    pushUnknownPlaceholders(
      config['prompt'],
      `${path}.prompt`,
      declaredPlaceholders,
      issues,
    );
  }

  if (!valid) {
    return null;
  }
  return {
    connection: config['connection'] as string,
    prompt: config['prompt'] as string,
  };
}

export function parseWorkerConfig(
  config: Record<string, unknown>,
  path: string,
  issues: string[],
): WorkerConfig | null {
  pushUnknownFields(
    config,
    ['command', 'args', 'cwd', 'timeoutMs', 'outputLimitBytes'],
    path,
    issues,
  );
  const command = parseWorkerCommand(config['command'], `${path}.command`, issues);
  const args = parseWorkerArgs(config['args'], `${path}.args`, issues);
  const cwd = parseWorkerCwd(config['cwd'], `${path}.cwd`, issues);
  const timeoutMs = parseWorkerPositiveInteger(
    config['timeoutMs'],
    DEFAULT_WORKER_TIMEOUT_MS,
    `${path}.timeoutMs`,
    issues,
  );
  const outputLimitBytes = parseWorkerPositiveInteger(
    config['outputLimitBytes'],
    MAX_WORKER_OUTPUT_BYTES,
    `${path}.outputLimitBytes`,
    issues,
  );
  if (
    command === null ||
    args === null ||
    cwd === null ||
    timeoutMs === null ||
    outputLimitBytes === null
  ) {
    return null;
  }
  return { command, args, cwd, timeoutMs, outputLimitBytes };
}

function parseWorkerCommand(
  raw: unknown,
  path: string,
  issues: string[],
): string | null {
  if (!isNonEmptyString(raw)) {
    issues.push(`${path}: expected a non-empty string`);
    return null;
  }
  if (raw.includes('\0')) {
    issues.push(`${path}: must not contain a NUL character`);
    return null;
  }
  return raw;
}

function parseWorkerArgs(
  raw: unknown,
  path: string,
  issues: string[],
): string[] | null {
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw)) {
    issues.push(`${path}: expected an array of strings`);
    return null;
  }
  const args: string[] = [];
  let valid = true;
  for (const [index, arg] of raw.entries()) {
    if (typeof arg !== 'string') {
      issues.push(`${path}[${index}]: expected a string`);
      valid = false;
    } else if (arg.includes('\0')) {
      issues.push(`${path}[${index}]: must not contain a NUL character`);
      valid = false;
    } else {
      args.push(arg);
    }
  }
  return valid ? args : null;
}

function parseWorkerCwd(
  raw: unknown,
  path: string,
  issues: string[],
): string | null {
  if (raw === undefined) {
    return '.';
  }
  if (!isNonEmptyString(raw)) {
    issues.push(`${path}: expected a non-empty string`);
    return null;
  }
  if (raw.includes('\0')) {
    issues.push(`${path}: must not contain a NUL character`);
    return null;
  }
  return raw;
}

function parseWorkerPositiveInteger(
  raw: unknown,
  fallback: number,
  path: string,
  issues: string[],
): number | null {
  if (raw === undefined) {
    return fallback;
  }
  if (!isPositiveInteger(raw)) {
    issues.push(`${path}: expected a positive integer`);
    return null;
  }
  return raw;
}

export function parseConditionConfig(
  config: Record<string, unknown>,
  path: string,
  issues: string[],
): ConditionConfig | null {
  pushUnknownFields(config, ['when'], path, issues);
  const when = parseRule(config['when'], `${path}.when`, issues);
  return when === null ? null : { when };
}

export function parseUserConfig(
  config: Record<string, unknown>,
  path: string,
  issues: string[],
): UserConfig | null {
  pushUnknownFields(config, ['modality', 'prompt', 'choices'], path, issues);

  const modality = config['modality'];
  if (
    modality !== 'text' &&
    modality !== 'choice' &&
    modality !== 'yes-no' &&
    modality !== 'message' &&
    modality !== 'image' &&
    modality !== 'file'
  ) {
    issues.push(
      `${path}.modality: expected 'text', 'choice', 'yes-no', 'message', 'image' or 'file'`,
    );
    return null;
  }
  if (!isNonEmptyString(config['prompt'])) {
    issues.push(`${path}.prompt: expected a non-empty string`);
    return null;
  }

  const rawChoices = config['choices'];
  if (modality === 'choice') {
    if (!Array.isArray(rawChoices) || rawChoices.length === 0) {
      issues.push(`${path}.choices: choice mode needs a non-empty array of labels`);
      return null;
    }
    const choices: string[] = [];
    for (const choice of rawChoices) {
      if (!isNonEmptyString(choice)) {
        issues.push(`${path}.choices: every label must be a non-empty string`);
        return null;
      }
      if (choices.includes(choice)) {
        issues.push(`${path}.choices: duplicate label '${choice}'`);
        return null;
      }
      choices.push(choice);
    }
    return { modality, prompt: config['prompt'] as string, choices };
  }

  if (rawChoices !== undefined) {
    issues.push(`${path}.choices: only allowed in choice mode`);
    return null;
  }
  return { modality, prompt: config['prompt'] as string };
}

export function parseCounterConfig(
  config: Record<string, unknown>,
  path: string,
  issues: string[],
): CounterConfig | null {
  pushUnknownFields(config, ['max', 'step'], path, issues);

  let valid = true;
  if (!isPositiveInteger(config['max'])) {
    issues.push(`${path}.max: expected a positive integer`);
    valid = false;
  }

  const step = config['step'] ?? 1;
  if (!isPositiveInteger(step)) {
    issues.push(`${path}.step: expected a positive integer`);
    valid = false;
  }

  if (!valid) {
    return null;
  }
  return { max: config['max'] as number, step: step as number };
}
