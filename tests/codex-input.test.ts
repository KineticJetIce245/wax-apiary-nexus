import assert from 'node:assert/strict';
import test from 'node:test';

import { buildCodexInput } from '../src/adapters/codex/input.js';

test('builds main text, native localImage inputs, and a manifest for remaining hints', () => {
  const input = buildCodexInput('review this', [
    { path: 'C:/tmp/a.png', mediaType: 'image/png' },
    { path: 'C:/tmp/photo.jpeg' },
    { path: 'C:/tmp/blob', mediaType: 'image/webp' },
    { path: 'C:/tmp/a.txt', mediaType: 'text/plain' },
    { path: null, mediaType: 'image/png' },
  ]);
  assert.deepEqual(input, [
    { type: 'text', text: 'review this' },
    { type: 'localImage', path: 'C:/tmp/a.png' },
    { type: 'localImage', path: 'C:/tmp/photo.jpeg' },
    { type: 'localImage', path: 'C:/tmp/blob' },
    {
      type: 'text',
      text:
        'Attachment references:\n' +
        '{"path":"C:/tmp/a.txt","mediaType":"text/plain"}\n' +
        '{"path":null,"mediaType":"image/png"}',
    },
  ]);
});

test('keeps a single main text item when there are no attachments', () => {
  assert.deepEqual(buildCodexInput('hello'), [{ type: 'text', text: 'hello' }]);
  assert.deepEqual(buildCodexInput('hello', []), [{ type: 'text', text: 'hello' }]);
});

test('uses the manifest when an explicit non-image mediaType wins over the extension', () => {
  assert.deepEqual(
    buildCodexInput('hello', [
      { path: 'C:/tmp/picture.png', mediaType: 'application/octet-stream' },
    ]),
    [
      { type: 'text', text: 'hello' },
      {
        type: 'text',
        text:
          'Attachment references:\n' +
          '{"path":"C:/tmp/picture.png","mediaType":"application/octet-stream"}',
      },
    ],
  );
});
