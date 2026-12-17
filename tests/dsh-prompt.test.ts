import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { buildDshPrompt } from '../src/adapters/dsh-acp/content.js';

function manifestLine(path: string | null, mediaType?: string): string {
  return JSON.stringify({
    path,
    ...(mediaType === undefined ? {} : { mediaType }),
  });
}

test('emits an ACP image block only when image prompts are enabled and readable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'uw-dsh-prompt-'));
  const image = join(dir, 'a.png');
  const bytes = Buffer.from('png-bytes');
  writeFileSync(image, bytes);

  const enabled = buildDshPrompt('look', [{ path: image, mediaType: 'image/png' }], true);
  assert.deepEqual(enabled, [
    { type: 'text', text: 'look' },
    {
      type: 'image',
      data: bytes.toString('base64'),
      mimeType: 'image/png',
    },
  ]);

  const disabled = buildDshPrompt('look', [{ path: image, mediaType: 'image/png' }], false);
  assert.deepEqual(disabled, [
    { type: 'text', text: 'look' },
    {
      type: 'text',
      text: `Attachment references:\n${manifestLine(image, 'image/png')}`,
    },
  ]);
});

test('inlines adapter-decided images above 25 MiB with no WAX cap', () => {
  const dir = mkdtempSync(join(tmpdir(), 'uw-dsh-large-'));
  const image = join(dir, 'large.png');
  const size = 25 * 1024 * 1024 + 1;
  writeFileSync(image, Buffer.alloc(size, 1));

  const prompt = buildDshPrompt('large', [{ path: image }], true);
  assert.equal(prompt.length, 2);
  assert.equal(prompt[1]?.['type'], 'image');
  assert.equal(prompt[1]?.['mimeType'], 'image/png');
  assert.equal((prompt[1]?.['data'] as string).length, Math.ceil(size / 3) * 4);
});

test('emits a reference manifest for unreadable, null-path, and non-image hints', () => {
  const dir = mkdtempSync(join(tmpdir(), 'uw-dsh-manifest-'));
  const missing = join(dir, 'does-not-exist.png');
  const textPath = join(dir, 'notes.txt');
  const dataPath = join(dir, 'data.bin');
  writeFileSync(textPath, 'notes');
  writeFileSync(dataPath, 'data');

  const prompt = buildDshPrompt(
    'fallback',
    [
      { path: missing, mediaType: 'image/png' },
      { path: null, mediaType: 'image/png' },
      { path: null },
      { path: textPath, mediaType: 'text/plain' },
      { path: dataPath },
    ],
    true,
  );

  assert.deepEqual(prompt, [
    { type: 'text', text: 'fallback' },
    {
      type: 'text',
      text:
        'Attachment references:\n' +
        [
          manifestLine(missing, 'image/png'),
          manifestLine(null, 'image/png'),
          manifestLine(null),
          manifestLine(textPath, 'text/plain'),
          manifestLine(dataPath),
        ].join('\n'),
    },
  ]);
});
