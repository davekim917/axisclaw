import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseMarkdown, type Nodes } from 'chat';
import { z } from 'zod';
import type { OutboundFile } from './channels/adapter.js';
import { DATA_DIR } from './config.js';
import { log } from './log.js';
import type { VolumeMount } from './providers/provider-container-registry.js';

const HTML_EXT = /\.html?$/i;
const POSSIBLE_HTML_TARGET = /\.html?|%[\da-f]{2}|&#/i;
const WORKSPACE_PATH = /(?:^|[\s<])((?:\/workspace\/|(?:\.\/)?artifacts[/\\]|file:\/\/)[^\s<>"'`]+)/gi;
const MAX_LINK_SCAN_LENGTH = 64 * 1024;
const DIRECT_HTML_LINK = 'A direct HTML file link cannot be checked against the bytes the recipient will open.';
export const HTML_ARTIFACT_FOUNDATION_PATH = '/app/html-artifact-foundation.css';
const ARTIFACT_ADVICE = `Copy ${HTML_ARTIFACT_FOUNDATION_PATH} verbatim into the start of the first plain <style> in <head>, then add your page styles. If the mount is missing, it will appear at the session's next start.`;
const asset = (name: string) => fileURLToPath(new URL(`../assets/html-artifact/${name}`, import.meta.url));
const runChecker = promisify(execFile);
const registryPath = path.join(DATA_DIR, 'html-artifact-designs.json');
let nextRegistryAlert = 0;

const foundationEntry = z.object({
  marker: z.string().min(1).max(120),
  stylesheet: z.string().regex(/^[a-z0-9][a-z0-9._-]*\.css$/i),
  fallback: z
    .string()
    .regex(/^\/workspace\/(?:workgroup|plugins)\/(?:[\w.-]+\/)*[\w.-]+\.(?:css|html?)$/i)
    .refine((filename) => filename === path.posix.normalize(filename))
    .optional(),
});
const foundationRegistry = z.strictObject({
  default: foundationEntry.optional(),
  workgroups: z.record(z.string(), foundationEntry).optional(),
});

async function readFoundationRegistry(filename: string, optional = false): Promise<z.infer<typeof foundationRegistry>> {
  let stat;
  try {
    stat = await fs.lstat(filename);
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error('The HTML foundation registry could not be read.', { cause: error });
  }
  if (!stat.isFile()) throw new Error('The HTML foundation registry must be a regular file.');
  try {
    return foundationRegistry.parse(JSON.parse(await fs.readFile(filename, 'utf8')));
  } catch (error) {
    throw new Error('The HTML foundation registry is unreadable or invalid.', { cause: error });
  }
}

async function resolveFoundation(
  workgroupId: string | null,
): Promise<{ filename: string; marker: string; css: Buffer; fallback?: string }> {
  const override = await readFoundationRegistry(registryPath, true);
  const workgroups = override.workgroups ?? {};
  const workgroup = workgroupId && Object.hasOwn(workgroups, workgroupId) ? workgroups[workgroupId] : undefined;
  const custom = workgroup ?? override.default;
  const selected = custom ?? (await readFoundationRegistry(asset('design-registry.json'))).default;
  if (!selected) throw new Error('The bundled HTML foundation registry must define a default.');

  const filename = custom
    ? path.join(DATA_DIR, 'html-artifact-designs', selected.stylesheet)
    : asset(selected.stylesheet);
  let css: Buffer;
  try {
    if (custom && !(await fs.lstat(path.dirname(filename))).isDirectory())
      throw new Error('Expected the host foundation directory.');
    const stat = await fs.lstat(filename);
    if (!stat.isFile()) throw new Error('Expected a regular stylesheet file.');
    css = await fs.readFile(filename);
  } catch (error) {
    throw new Error('The approved HTML foundation stylesheet is missing or unreadable.', { cause: error });
  }
  const openingComment = css
    .toString('utf8')
    .trimStart()
    .match(/^\/\*[\s\S]*?\*\//)?.[0];
  if (!openingComment?.includes(selected.marker))
    throw new Error('The approved HTML foundation stylesheet is missing its registered version marker.');
  return { filename, marker: selected.marker, css, fallback: selected.fallback };
}

async function artifactAdvice(workgroupId: string | null): Promise<string> {
  const foundation = await resolveFoundation(workgroupId).catch(() => undefined);
  if (!foundation?.fallback) return ARTIFACT_ADVICE;
  const source = HTML_EXT.test(foundation.fallback)
    ? `the first plain <style> from ${foundation.fallback}`
    : foundation.fallback;
  return `${ARTIFACT_ADVICE} While it is missing, use ${source} as your foundation.`;
}

export async function htmlArtifactFoundationMount(workgroupId: string | null): Promise<VolumeMount | null> {
  try {
    const { filename } = await resolveFoundation(workgroupId);
    return {
      hostPath: filename,
      containerPath: HTML_ARTIFACT_FOUNDATION_PATH,
      readonly: true,
      hostProtectedReadonly: true,
    };
  } catch (error) {
    alertRegistryFailure(error instanceof Error ? error.message : String(error), workgroupId);
    return null;
  }
}

function alertRegistryFailure(reason: string, workgroupId: string | null): void {
  log.error('HTML artifact design registry unavailable', { reason, workgroupId });
  if (Date.now() < nextRegistryAlert) return;
  nextRegistryAlert = Date.now() + 10 * 60_000;
  void import('./operator-alert.js')
    .then(({ notifyOperators }) =>
      notifyOperators(
        `HTML artifact delivery is blocked. ${reason} Repair data/html-artifact-designs.json or its approved stylesheet.`,
        { source: 'html-artifact' },
      ),
    )
    .catch((err: unknown) => log.error('Could not alert operators about the HTML artifact registry', { err }));
}

const checkedFilename = (name: string) => HTML_EXT.test(name) || /\.zip$/i.test(name);

function isHtmlLink(target: string): boolean {
  const pathname = target.split(/[?#|]/, 1)[0];
  try {
    return HTML_EXT.test(decodeURIComponent(pathname));
  } catch {
    return HTML_EXT.test(pathname);
  }
}

function htmlLinkIssue(value: string): string | null {
  if (!POSSIBLE_HTML_TARGET.test(value)) return null;
  if (value.length > MAX_LINK_SCAN_LENGTH) return 'The message is too long to check its HTML links. Shorten it.';
  const nodes: Nodes[] = [parseMarkdown(value)];
  const refs = new Set<string>();
  const htmlDefinitions = new Set<string>();
  while (nodes.length > 0) {
    const node = nodes.pop()!;
    if ((node.type === 'link' || node.type === 'image') && isHtmlLink(node.url)) return DIRECT_HTML_LINK;
    if (node.type === 'linkReference' || node.type === 'imageReference') refs.add(node.identifier);
    if (node.type === 'definition' && isHtmlLink(node.url)) htmlDefinitions.add(node.identifier);
    if (node.type === 'text' || node.type === 'inlineCode') {
      for (const match of node.value.matchAll(WORKSPACE_PATH)) {
        if (isHtmlLink(match[1].replace(/[.,;:!?)]+$/, '')))
          return 'A workspace HTML path cannot be opened by the recipient.';
      }
    }
    if (node.type === 'html') {
      for (const match of node.value.matchAll(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
        if (isHtmlLink(match[1] ?? match[2] ?? match[3])) return DIRECT_HTML_LINK;
      }
    }
    if ('children' in node) for (const child of node.children) nodes.push(child);
  }
  for (const ref of refs) {
    if (htmlDefinitions.has(ref)) return DIRECT_HTML_LINK;
  }
  return null;
}

async function validateFile(file: OutboundFile, workgroupId: string | null): Promise<string | null> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nanoclaw-html-'));
  try {
    const filename = path.join(dir, 'attachment');
    await fs.writeFile(filename, file.data, { mode: 0o600 });
    const foundation = await resolveFoundation(workgroupId).catch((error: unknown) =>
      error instanceof Error ? error.message : String(error),
    );
    const stylesheet = typeof foundation === 'string' ? '' : path.join(dir, 'approved.css');
    if (typeof foundation !== 'string') await fs.writeFile(stylesheet, foundation.css, { mode: 0o600 });
    try {
      await runChecker(
        'python3',
        [
          '-IB',
          asset('delivery_check.py'),
          filename,
          file.filename,
          stylesheet,
          typeof foundation === 'string' ? foundation : foundation.marker,
        ],
        {
          timeout: 5000,
          maxBuffer: 32 * 1024,
        },
      );
      return null;
    } catch (error) {
      const failure = error as { code?: string | number; stdout?: string; killed?: boolean };
      if (failure.code === 78) {
        const reason = failure.stdout?.trim().slice(0, 800) || 'The registry could not be read.';
        alertRegistryFailure(reason, workgroupId);
        return reason;
      }
      if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
        return 'The host HTML checker produced too many errors.';
      if (failure.killed) return 'The host HTML check exceeded its time limit.';
      if (failure.stdout?.trim()) return failure.stdout.trim().slice(0, 800);
      return `The host HTML checker could not run (${failure.code ?? 'unknown error'}).`;
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch((error: unknown) => {
      log.warn('Could not remove the HTML checker temporary directory', { dir, err: error });
    });
  }
}

/** How every refusal below begins: it says what to fix, and says nothing about the place the file was going to. */
export const HTML_REFUSAL = 'HTML artifact delivery refused';

export async function htmlArtifactRefusal(
  content: Record<string, unknown>,
  files: OutboundFile[] | undefined,
  workgroupId: string | null,
): Promise<string | null> {
  const { files: declared, ...body } = content;
  const values = Object.values(body);
  while (values.length > 0) {
    const value = values.pop();
    if (typeof value === 'string') {
      const issue = htmlLinkIssue(value);
      if (issue)
        return `${HTML_REFUSAL}. ${issue} ${await artifactAdvice(workgroupId)} For chat, attach it with send_file.`;
    } else if (value !== null && typeof value === 'object') {
      for (const child of Object.values(value)) values.push(child);
    }
  }
  const names = Array.isArray(declared)
    ? declared.filter((name): name is string => typeof name === 'string' && checkedFilename(name))
    : [];
  for (const name of names) {
    if (!files?.some(({ filename }) => filename === name)) {
      return `${HTML_REFUSAL} for ${JSON.stringify(name.slice(0, 160))}. The staged file is missing or unreadable. ${await artifactAdvice(workgroupId)} For chat, attach it with send_file.`;
    }
  }
  return htmlAttachmentRefusal(files ?? [], workgroupId);
}

export async function htmlAttachmentRefusal(files: OutboundFile[], workgroupId: string | null): Promise<string | null> {
  for (const file of files) {
    if (!checkedFilename(file.filename)) continue;
    const issue = await validateFile(file, workgroupId);
    if (issue) {
      return `${HTML_REFUSAL} for ${JSON.stringify(file.filename.slice(0, 160))}. ${issue} ${await artifactAdvice(workgroupId)}`;
    }
  }
  return null;
}
