import { readFileSync } from 'node:fs';
import { extname } from 'node:path';

import type { AttachmentHint } from '../../shared/content.js';

const IMAGE_TYPE_BY_EXTENSION: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

function inlineImageMimeType(attachment: AttachmentHint): string | undefined {
  if (attachment.mediaType !== undefined) {
    return attachment.mediaType.toLowerCase().startsWith('image/')
      ? attachment.mediaType
      : undefined;
  }
  if (attachment.path === null) {
    return undefined;
  }
  return IMAGE_TYPE_BY_EXTENSION[extname(attachment.path).toLowerCase()];
}

function readablePath(attachment: AttachmentHint): attachment is AttachmentHint & { readonly path: string } {
  return attachment.path !== null && attachment.path.trim() !== '';
}

function manifestText(attachments: readonly AttachmentHint[]): string {
  const lines = attachments.map((attachment) =>
    JSON.stringify({
      path: attachment.path,
      ...(attachment.mediaType === undefined ? {} : { mediaType: attachment.mediaType }),
    }),
  );
  return `Attachment references:\n${lines.join('\n')}`;
}

/**
 * Build ACP `session/prompt` content. This adapter inlines adapter-decided
 * images when the initialize response advertised promptCapabilities.image and
 * the file is readable, with no WAX byte cap. Every non-inlined hint (disabled
 * capability, non-image, null path or read failure) is passed in a separate
 * adapter-owned text reference block after the main text item.
 */
export function buildDshPrompt(
  text: string,
  attachments: readonly AttachmentHint[] = [],
  imageEnabled = false,
): Array<Record<string, unknown>> {
  const prompt: Array<Record<string, unknown>> = [{ type: 'text', text }];
  const referenced: AttachmentHint[] = [];
  for (const attachment of attachments) {
    const mimeType = inlineImageMimeType(attachment);
    if (imageEnabled && mimeType !== undefined && readablePath(attachment)) {
      try {
        prompt.push({
          type: 'image',
          data: readFileSync(attachment.path).toString('base64'),
          mimeType,
        });
        continue;
      } catch {
        // The reference block below still carries this local path.
      }
    }
    referenced.push(attachment);
  }
  if (referenced.length > 0) {
    prompt.push({ type: 'text', text: manifestText(referenced) });
  }
  return prompt;
}
