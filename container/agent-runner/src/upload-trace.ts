import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import type { MessageInRow } from './db/messages-in.js';
import { categorizeMessage, isAddressedChat } from './formatter.js';
import { findTranscriptPaths } from './providers/claude.js';

/**
 * `/upload-trace` command: upload this session's Claude Code transcript to the user's
 * own private `{hf_user}/nanoclaw-traces` dataset, browsable in the HF Agent
 * Trace Viewer. The transcript the Claude provider keeps under
 * `~/.claude/projects/<dir>/<sessionId>.jsonl` is already in the format the
 * viewer auto-detects, so this just pushes this session's own file. Other
 * sessions of the group keep theirs in the same folders.
 *
 * Auth is the OneCLI gateway's job: curl goes out through the injected
 * HTTPS_PROXY, which adds the user's HF token. We never see the raw token, and
 * a refused `whoami`, or a gateway body with a link in it, is our "not signed in" signal.
 */

/**
 * Narrow check for /upload-trace — the runner handles this command directly
 * (no LLM turn). Admin-gated by the host router before it reaches the container.
 */
export function isUploadTraceCommand(msg: MessageInRow): boolean {
  return isAddressedChat(msg) && categorizeMessage(msg).command === '/upload-trace';
}

type CurlResult = { ok: boolean; out: string };
type CurlImpl = (args: string[], input?: string) => CurlResult;

function realCurl(args: string[], input?: string): CurlResult {
  const r = spawnSync('curl', args, { input, encoding: 'utf-8' });
  return { ok: r.status === 0, out: (r.stdout ?? '') + (r.stderr ?? '') };
}

let curlOverride: CurlImpl | null = null;

/** All HTTP goes through here. In a container the OneCLI proxy injects the user's HF token, so a test reaching `realCurl` makes a credentialed call. */
function curl(args: string[], input?: string): CurlResult {
  return (curlOverride ?? realCurl)(args, input);
}

/** Test-only curl seam (Bun's `mock.module` cannot be undone across files); no argument restores the real one. */
export function _setCurlForTesting(impl?: CurlImpl): void {
  curlOverride = impl ?? null;
}

/** The link fields of the gateway's error JSON; none for Hugging Face's own error, or without a gateway. */
function gatewayRefusal(body: string): { secret_url?: unknown; manage_url?: unknown; connect_url?: unknown } {
  try {
    return (JSON.parse(body) as Record<string, unknown> | null) ?? {};
  } catch {
    return {};
  }
}

/**
 * Only a `connect_url` may reach a person: the other two open the gateway's dashboard on the host, and keys are set up
 * through the intake the agent runs (`container/skills/onecli-gateway/SKILL.md`).
 */
function whoamiFailedMessage(status: string, body: string): string {
  const { secret_url, manage_url, connect_url } = gatewayRefusal(body);
  const again = 'Then run /upload-trace again.';
  if (typeof connect_url === 'string')
    return `Can't upload — Hugging Face is not connected for this agent. To connect it, open this link:\n${connect_url}\n${again}`;
  if (manage_url)
    return `Can't upload — a Hugging Face key is stored, but this agent is not allowed to use it. Ask me to request access. ${again}`;
  if (secret_url)
    return `Can't upload — no Hugging Face key is stored for this agent. Ask me to set one up; it needs write access. ${again}`;
  if (status === '401' || status === '403')
    return `Can't upload — Hugging Face refused this agent's sign-in (HTTP ${status}), so its key is missing or no longer valid. Ask me to set one up; it needs write access. ${again}`;
  // curl prints 000 when it never got an answer, and nothing at all when it could not start.
  const what = /^[1-9]/.test(status) ? `Hugging Face answered HTTP ${status}` : 'Hugging Face could not be reached';
  return `Can't upload right now — ${what} when asked who is signed in. Nothing was uploaded. Try /upload-trace again in a few minutes.`;
}

/** Null when a link leads to it, or it is not a regular file or unreadable: what cannot be shown to be this session's is not sent. */
function readTranscript(file: string): string | null {
  const project = path.dirname(file);
  let fd: number | undefined;
  try {
    const own = path.join(fs.realpathSync(path.dirname(project)), path.basename(project), path.basename(file));
    if (fs.realpathSync(file) !== own) return null;
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    return fs.fstatSync(fd).isFile() ? fs.readFileSync(fd).toString('base64') : null;
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuses the upload; the caller tells the person
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** `sessionId`: Claude's id for this conversation, if it has one. Returns a user-facing status line. Never throws. */
export function uploadTrace(sessionId: string | undefined): string {
  const files = sessionId && /^[\w-]+$/.test(sessionId) ? findTranscriptPaths(sessionId) : [];
  if (files.length !== 1) return 'No transcript to upload for this session yet.';
  const [file] = files;
  const content = readTranscript(file);
  if (content === null) return "Can't upload — this session's transcript could not be read. Nothing was sent.";

  // whoami, capturing the body + HTTP status (no -f, so the gateway's error
  // JSON survives a 401).
  const who = curl(['-s', '-w', '\n%{http_code}', 'https://huggingface.co/api/whoami-v2']);
  const nl = who.out.lastIndexOf('\n');
  const body = nl === -1 ? '' : who.out.slice(0, nl);
  const status = nl === -1 ? who.out.trim() : who.out.slice(nl + 1).trim();

  if (status !== '200') {
    return whoamiFailedMessage(status, body);
  }
  let user: string | undefined;
  try {
    user = JSON.parse(body)?.name;
  } catch {
    /* fall through */
  }
  if (!user) return 'Could not resolve your Hugging Face username.';

  const repo = `${user}/nanoclaw-traces`;
  // Idempotent create — ignore failure (already exists / no-op). The
  // Content-Type header is required: without it curl sends form-encoding and
  // the Hub rejects the body with 400 (expected string at "name").
  curl([
    '-sf',
    '-X',
    'POST',
    'https://huggingface.co/api/repos/create',
    '-H',
    'Content-Type: application/json',
    '-d',
    JSON.stringify({ type: 'dataset', name: 'nanoclaw-traces', private: true }),
  ]);

  const repoPath = `sessions/${path.basename(file)}`;
  const ndjson =
    JSON.stringify({ key: 'header', value: { summary: 'add session trace' } }) +
    '\n' +
    JSON.stringify({
      key: 'file',
      value: { path: repoPath, encoding: 'base64', content },
    }) +
    '\n';

  const commit = curl(
    [
      '-sf',
      '-X',
      'POST',
      `https://huggingface.co/api/datasets/${repo}/commit/main`,
      '-H',
      'Content-Type: application/x-ndjson',
      '--data-binary',
      '@-',
    ],
    ndjson,
  );
  if (!commit.ok) {
    return 'Upload to Hugging Face failed (the transcript may be too large for an inline commit).';
  }
  return `Uploaded → https://huggingface.co/datasets/${repo}/blob/main/${repoPath}`;
}
