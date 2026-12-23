import * as fs from 'fs';
import { pathToFileURL } from 'url';

import { resolveOpenCodeModelAlias } from './model-vocabulary.js';
import { OPENCODE_INPUT_MODALITIES } from './opencode-custom-providers.js';
import type { PromptAttachment } from './types.js';

function log(msg: string): void {
  console.error(`[opencode2-provider] ${msg}`);
}

/** Fallback for adapters that report no `mimeType`; audio/video mirror the host's `TYPE_TO_EXT`. */
const ATTACHMENT_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.heic': 'image/heic',
  '.pdf': 'application/pdf',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
};

/**
 * The declarations describe exactly one model, NANOCLAW_OPENCODE2_DECLARED_MODEL. Compared as full slugs:
 * `openrouter/shared` and `nvidia/shared` are different models.
 */
export function declarationsApplyToModel(effectiveModel: string | undefined, env: NodeJS.ProcessEnv): boolean {
  const declared = resolveOpenCodeModelAlias(env.NANOCLAW_OPENCODE2_DECLARED_MODEL, env)?.trim().toLowerCase();
  if (!declared) return false;
  const effective = resolveOpenCodeModelAlias(effectiveModel, env)?.trim().toLowerCase();
  return !effective || effective === declared;
}

export function declaredInputModalities(env: NodeJS.ProcessEnv): string[] {
  return (env.NANOCLAW_OPENCODE2_MODEL_INPUT_MODALITIES ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry, i, all) => entry && all.indexOf(entry) === i)
    .filter((entry) => {
      if (OPENCODE_INPUT_MODALITIES.includes(entry)) return true;
      log(`Ignoring unknown OPENCODE_MODEL_INPUT_MODALITIES entry: ${entry}`);
      return false;
    })
    .filter((entry) => entry !== 'text');
}

/** Audio and video only when declared for the model that runs. */
export function forwardableAttachmentMime(
  mime: string,
  effectiveModel: string | undefined,
  env: NodeJS.ProcessEnv,
): boolean {
  if (mime.startsWith('image/') || mime === 'application/pdf') return true;
  const kind = mime.startsWith('audio/') ? 'audio' : mime.startsWith('video/') ? 'video' : undefined;
  return (
    kind !== undefined && declarationsApplyToModel(effectiveModel, env) && declaredInputModalities(env).includes(kind)
  );
}

/** Structurally typed, so the `typeof` guards stop a raw channel object from throwing mid-query. */
function attachmentMime(att: PromptAttachment): string | undefined {
  if (typeof att.mime === 'string' && att.mime) return att.mime;
  const name = (typeof att.path === 'string' ? att.path : '') || (typeof att.filename === 'string' ? att.filename : '');
  const dot = name.lastIndexOf('.');
  return dot < 0 ? undefined : ATTACHMENT_MIME_BY_EXT[name.slice(dot).toLowerCase()];
}

/**
 * `file://` URLs, not data: URIs: the OpenCode server shares this filesystem and base64-encodes them itself. A model
 * OpenCode does not know declares no input modalities and drops every non-text part unless
 * OPENCODE_MODEL_INPUT_MODALITIES is set. Skipped media is still described in the prompt text.
 */
export function buildAttachmentFileParts(
  attachments: PromptAttachment[] | undefined,
  opts: { effectiveModel?: string; env: NodeJS.ProcessEnv; exists?: (path: string) => boolean },
): { mime: string; filename: string | undefined; url: string }[] {
  const exists = opts.exists ?? fs.existsSync;
  const parts: { mime: string; filename: string | undefined; url: string }[] = [];
  for (const att of attachments ?? []) {
    const mime = attachmentMime(att);
    if (!mime) continue;
    if (!forwardableAttachmentMime(mime, opts.effectiveModel, opts.env)) continue;
    if (typeof att.path !== 'string' || !att.path || !exists(att.path)) {
      const label =
        (typeof att.filename === 'string' && att.filename) ||
        (typeof att.path === 'string' && att.path) ||
        (typeof att.url === 'string' && att.url) ||
        'unnamed';
      log(`Attachment has no readable local file, not sent as media: ${label}`);
      continue;
    }
    parts.push({
      mime,
      filename: typeof att.filename === 'string' ? att.filename : undefined,
      url: pathToFileURL(att.path).href,
    });
  }
  return parts;
}
