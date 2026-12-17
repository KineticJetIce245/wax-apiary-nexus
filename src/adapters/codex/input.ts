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

function hasPath(attachment: AttachmentHint): attachment is AttachmentHint & { readonly path: string } {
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
 * Build the Codex `turn/start.input` array. This adapter decides native
 * `localImage` delivery from the attachment's mediaType/extension; every other
 * hint is passed in a separate adapter-owned text reference block after the
 * main text item.
 */
export function buildCodexInput(
  text: string,
  attachments: readonly AttachmentHint[] = [],
): Array<Record<string, unknown>> {
  const input: Array<Record<string, unknown>> = [{ type: 'text', text }];
  const referenced: AttachmentHint[] = [];
  for (const attachment of attachments) {
    if (inlineImageMimeType(attachment) !== undefined && hasPath(attachment)) {
      input.push({ type: 'localImage', path: attachment.path });
    } else {
      referenced.push(attachment);
    }
  }
  if (referenced.length > 0) {
    input.push({ type: 'text', text: manifestText(referenced) });
  }
  return input;
}
