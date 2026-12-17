import assert from 'node:assert/strict';
import test from 'node:test';

import {
  assertUserValue,
  parseComposition,
  readAttachments,
  type UserNode,
  type Value,
} from '../src/runtime/index.js';

function userNode(modality: 'message' | 'image' | 'file'): UserNode {
  const definition = parseComposition({
    schemaVersion: 1,
    id: 'm20b3-user',
    nodes: { ask: { kind: 'user', config: { modality, prompt: 'Answer?' } } },
    edges: [],
  });
  const node = definition.nodes.get('ask');
  if (node === undefined || node.kind !== 'user') {
    throw new Error('expected a user node');
  }
  return node;
}

test('readAttachments normalizes every slot and coerces present mediaType', () => {
  const value: Value = {
    attachments: [
      { path: '/tmp/a.png', mediaType: 7 },
      { path: '   ', mediaType: null },
      { path: 12, mediaType: false },
      { path: '/tmp/b.txt' },
      { path: '' },
      'not-an-object',
      null,
      ['nested'],
      9,
    ],
  };

  assert.deepEqual(readAttachments(value), [
    { path: '/tmp/a.png', mediaType: '7' },
    { path: null, mediaType: 'null' },
    { path: null, mediaType: 'false' },
    { path: '/tmp/b.txt' },
    { path: null },
    { path: null },
    { path: null },
    { path: null },
    { path: null },
  ]);
});

test('readAttachments treats a non-array attachments field as no attachments', () => {
  assert.deepEqual(readAttachments({ attachments: 'not-a-list' }), []);
  assert.deepEqual(readAttachments({ attachments: null }), []);
  assert.deepEqual(readAttachments({ message: 'plain' }), []);
});

test('image and file modalities validate only that the attachment list is non-empty', () => {
  for (const modality of ['image', 'file'] as const) {
    const node = userNode(modality);
    assert.throws(
      () => assertUserValue(node, { attachments: [] }),
      /expects at least 1 attachment/,
    );
    assert.throws(
      () => assertUserValue(node, {}),
      /attachments must be an array/,
    );
    assert.doesNotThrow(() => assertUserValue(node, { attachments: [null] }));
    assert.doesNotThrow(() =>
      assertUserValue(node, {
        attachments: [
          { path: '/tmp/report.pdf' },
          { path: '/tmp/photo.png', mediaType: 'image/png' },
          { kind: 'file' },
        ],
      }),
    );
  }
});

test('message keeps its optional attachment list shape bounds', () => {
  const node = userNode('message');
  assert.doesNotThrow(() => assertUserValue(node, { message: 'hi' }));
  assert.doesNotThrow(() => assertUserValue(node, { message: 'hi', attachments: [] }));
  assert.doesNotThrow(() => assertUserValue(node, { message: 'hi', attachments: [null] }));
  assert.throws(
    () => assertUserValue(node, { message: 'hi', attachments: null }),
    /attachments must be an array/,
  );
  assert.throws(
    () =>
      assertUserValue(node, {
        message: 'hi',
        attachments: 'not-a-list' as unknown as Value['attachments'],
      }),
    /attachments must be an array/,
  );
});
