import { assertJsonValue } from './json-value.js';
import type { Attachment, UserNode, Value } from './types.js';

/** A Value is a plain JSON object; arrays and `null` are not root values. */
export function assertValue(value: unknown, label = 'value'): asserts value is Value {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${label} must be a JSON object`);
  }
  assertJsonValue(value, label);
}

/**
 * Reads the `attachments` convention from a Value as normalized hints. Every
 * array slot is retained: a usable string path stays, every other path becomes
 * null, a present mediaType is stringified, and a non-object entry becomes
 * `{ path: null }`. A non-array attachments field is treated as no attachments.
 */
export function readAttachments(value: Value): Attachment[] {
  const raw = value['attachments'];
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.map((entry) => normalizeAttachmentHint(entry));
}

function normalizeAttachmentHint(entry: unknown): Attachment {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    return { path: null };
  }
  const record = entry as Record<string, unknown>;
  const rawPath = record['path'];
  const path = typeof rawPath === 'string' && rawPath.trim() !== '' ? rawPath : null;
  const rawMediaType = record['mediaType'];
  return rawMediaType === undefined
    ? { path }
    : { path, mediaType: String(rawMediaType) };
}

export function assertUserValue(node: UserNode, value: Value): void {
  switch (node.config.modality) {
    case 'text':
      requireStringMessage(node, value);
      return;
    case 'yes-no':
      requireBoolean(node, value);
      return;
    case 'message':
      requireStringMessage(node, value);
      assertAttachmentList(node.id, value['attachments'], 0, Number.POSITIVE_INFINITY);
      return;
    case 'image':
      requireAttachment(node, value);
      return;
    case 'file':
      requireAttachment(node, value);
      return;
    case 'choice':
      requireChoice(node, value);
      return;
  }
}

function requireBoolean(node: UserNode, value: Value): void {
  if (typeof value['boolean'] !== 'boolean') {
    throw new TypeError(`user node '${node.id}' expects a boolean field 'boolean'`);
  }
}

function requireAttachment(
  node: UserNode,
  value: Value,
): void {
  const raw = value['attachments'];
  if (!Array.isArray(raw)) {
    throw new TypeError(`user node '${node.id}' attachments must be an array`);
  }
  if (readAttachments(value).length === 0) {
    throw new TypeError(`user node '${node.id}' expects at least 1 attachment`);
  }
}

function requireChoice(node: UserNode, value: Value): void {
  const choice = value['choice'];
  if (typeof choice !== 'string') {
    throw new TypeError(`user node '${node.id}' expects a string field 'choice'`);
  }
  const choices = node.config.choices ?? [];
  if (!choices.includes(choice)) {
    throw new TypeError(
      `user node '${node.id}' does not offer choice '${choice}' (${choices.join(', ')})`,
    );
  }
}

function requireStringMessage(node: UserNode, value: Value): void {
  if (typeof value['message'] !== 'string') {
    throw new TypeError(`user node '${node.id}' expects a string field 'message'`);
  }
}

/**
 * Validates that `attachments` is an array within the count bounds (an absent
 * field is an empty list) and returns normalized widened hints
 * `{ path: string | null; mediaType?: string }`. Malformed entries are
 * accepted and normalized: non-objects become `{ path: null }`, a non-empty
 * string path stays, every other path becomes `null`, and a present
 * `mediaType` is stringified. The runtime never reads the filesystem; path
 * existence belongs to the CLI.
 */
function assertAttachmentList(
  nodeId: string,
  raw: Value['attachments'] | undefined,
  min: number,
  max: number,
): Attachment[] {
  const list = raw === undefined ? [] : raw;
  if (!Array.isArray(list)) {
    throw new TypeError(`user node '${nodeId}' attachments must be an array`);
  }
  if (list.length < min || list.length > max) {
    const expected = min === max ? String(min) : `${String(min)}..${String(max)}`;
    throw new TypeError(
      `user node '${nodeId}' expects ${expected} attachment(s), got ${String(list.length)}`,
    );
  }
  return list.map((entry) => normalizeAttachmentHint(entry));
}
