/**
 * Where the host keeps the files it writes for a session's inbound messages: channel attachments, inbox extraction
 * and agent-to-agent forwards. The session directory is mounted read-write into the agent container, so a host write
 * by path there can be redirected by a link the agent planted; this root sits outside every agent-writable tree and is
 * mounted read-only at `/workspace/.inbound`, so no path check is needed when writing here.
 *
 * Not under `v2-sessions/<agentGroupId>/`, where walkers enumerate session directories.
 */
import fs from 'fs';
import path from 'path';

import { assertSinglePathEntry } from './fs-safety.js';
import { log } from './log.js';
import type { VolumeMount } from './providers/provider-container-registry.js';

export const SESSION_INBOUND_DIRNAME = 'v2-session-inbound';
const SESSION_INBOUND_CONTAINER_PATH = '/workspace/.inbound';

/** `localPath` is relative to `/workspace`, which is where the runner resolves it. */
const LOCAL_PATH_ROOT = path.posix.relative('/workspace', SESSION_INBOUND_CONTAINER_PATH);

/** From a session DIRECTORY, because the reclaim walks an injected sessions root. */
export function sessionInboundRootFor(sessionPath: string): string {
  const groupDir = path.dirname(sessionPath);
  const sessionsRoot = path.dirname(groupDir);
  return path.join(
    path.dirname(sessionsRoot),
    SESSION_INBOUND_DIRNAME,
    path.basename(groupDir),
    path.basename(sessionPath),
  );
}

export type InboundFileSource = { bytes: Buffer } | { copyFrom: string };

export interface PlacedInboundFile {
  hostPath: string;
  localPath: string;
}

function sameContent(existing: string, source: InboundFileSource): boolean {
  const expected = 'bytes' in source ? source.bytes : fs.readFileSync(source.copyFrom);
  return fs.lstatSync(existing).isFile() && fs.readFileSync(existing).equals(expected);
}

/**
 * Exclusive create; an existing file is reused only when its bytes are identical, which is how a write the host
 * crashed after replays. Null when a different file already holds the name. Other errors propagate, including a
 * `messageId` or `filename` that is not a single path entry, which throws before anything is created.
 */
export function placeInboundFile(
  sessionPath: string,
  messageId: string,
  filename: string,
  source: InboundFileSource,
): PlacedInboundFile | null {
  assertSinglePathEntry(messageId);
  assertSinglePathEntry(filename);
  const dir = path.join(sessionInboundRootFor(sessionPath), messageId);
  const hostPath = path.join(dir, filename);
  fs.mkdirSync(dir, { recursive: true });
  try {
    if ('bytes' in source) fs.writeFileSync(hostPath, source.bytes, { flag: 'wx' });
    else fs.copyFileSync(source.copyFrom, hostPath, fs.constants.COPYFILE_EXCL);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    if (!sameContent(hostPath, source)) {
      log.warn('Inbound file name already holds different bytes, refusing to overwrite', { messageId, filename });
      return null;
    }
    log.debug('Reusing identical inbound file from an interrupted write', { messageId, filename });
  }
  return { hostPath, localPath: path.posix.join(LOCAL_PATH_ROOT, messageId, filename) };
}

/** Created before the mount: Docker would otherwise create a missing source as root. */
export function sessionInboundMount(sessionPath: string): VolumeMount {
  const root = sessionInboundRootFor(sessionPath);
  fs.mkdirSync(root, { recursive: true });
  return {
    hostPath: fs.realpathSync(root),
    containerPath: SESSION_INBOUND_CONTAINER_PATH,
    readonly: true,
    hostProtectedReadonly: true,
  };
}

export function carriesSessionInboundMount(mounts: readonly VolumeMount[]): boolean {
  return mounts.some((m) => m.containerPath === SESSION_INBOUND_CONTAINER_PATH && m.readonly);
}

export function removeSessionInboundRoot(sessionPath: string): void {
  fs.rmSync(sessionInboundRootFor(sessionPath), { recursive: true, force: true });
}

/** The host path a localPath from `placeInboundFile` names, for a writer that must take its files back. */
export function inboundHostPathFor(sessionPath: string, localPath: string): string {
  return path.join(sessionInboundRootFor(sessionPath), path.posix.relative(LOCAL_PATH_ROOT, localPath));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * For a container that started without the mount: it runs the runner snapshot it was spawned with, so the notice
 * rides in `text`, the one field every runner renders. Null when the message carries no host-owned file.
 */
export function withRestartNotice(content: string): { content: string; paths: string[] } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: content that is not JSON carries no attachments
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.attachments)) return null;
  const paths = parsed.attachments
    .map((a: unknown) => (isRecord(a) ? a.localPath : undefined))
    .filter((p): p is string => typeof p === 'string' && p.startsWith(`${LOCAL_PATH_ROOT}/`))
    .map((p) => path.posix.join('/workspace', p));
  if (paths.length === 0) return null;
  const notice = paths
    .map(
      (p) =>
        `[${p} arrives after this session restarts: this container started before attachments moved there, so it cannot read the file yet.]`,
    )
    .join('\n');
  const text = typeof parsed.text === 'string' && parsed.text ? `${parsed.text}\n\n${notice}` : notice;
  return { content: JSON.stringify({ ...parsed, text }), paths };
}
