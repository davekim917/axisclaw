import { TIMEZONE } from '../../config.js';
import { formatLocalTime } from '../../timezone.js';
import { QUESTION_MAX, UNSHOWABLE, decidedBy, listOf } from './card.js';
import { maskRenderResponse, requestRef, showEnvValue } from './render-mask.js';
import type { ExportState, RenderCallResult, RenderRunResult } from './render-execute.js';
import { callsOf, jobIdOf, type RenderClassification, type RenderRequest } from './render-request.js';
import type { RenderTarget } from './targets.js';

const RESPONSE_FOR_AGENT_MAX = 4000;

function where(target: RenderTarget, resource: string): string {
  return `**${target.resources[resource].label}** (\`${resource}\`)`;
}

function plainSentence(target: RenderTarget, c: RenderClassification, key: Buffer): string {
  const r = c.resource as string;
  const body = c.request?.body as Record<string, unknown> | null;
  switch (c.op) {
    case 'env-set': {
      const value = String((body as { value?: unknown } | null)?.value ?? '');
      const hidden = showEnvValue(target.resources[r], c.key as string, value, key) !== value;
      return `Sets env var \`${c.key}\` on ${where(target, r)}. The old value is not kept; undoing this means setting it again.${hidden ? ' The card masks all or part of the new value: approving means trusting what you cannot see.' : ''}`;
    }
    case 'env-delete':
      return `Deletes env var \`${c.key}\` from ${where(target, r)}. Its value is gone once this runs.`;
    case 'job':
      return `Runs a one-off job on ${where(target, r)}, with that service's full environment, secrets included. Its output lands in job logs the agents' own key can read, so a command that prints the environment hands them every secret.`;
    case 'restart':
      return `Restarts ${where(target, r)} with the commit and env var values its running instance has: env vars changed since its last deploy stay unapplied, which takes a deploy. Work in flight on its instances can be cut off.`;
    case 'deploy': {
      const what =
        typeof body?.buildId === 'string'
          ? `the existing build \`${body.buildId}\``
          : body?.deployMode === 'deploy_only'
            ? 'its last successful build again, without rebuilding,'
            : typeof body?.commitId === 'string'
              ? `commit \`${body.commitId}\``
              : typeof body?.imageUrl === 'string'
                ? `image \`${body.imageUrl}\``
                : 'the latest commit on its connected branch (or its configured image)';
      const cache = body?.clearCache === 'clear' ? ', clearing the build cache first' : '';
      return `Deploys ${what} to ${where(target, r)}${cache}, replacing what runs now; undoing it means deploying the earlier version again.`;
    }
    case 'auto-deploy':
      return `Turns auto-deploy ${body?.autoDeploy === 'yes' ? 'on' : 'off'} for ${where(target, r)}.`;
    case 'domain-add':
      return `Adds custom domain \`${String(body?.name)}\` to ${where(target, r)}.`;
    case 'domain-verify':
      return `Asks Render to verify custom domain \`${c.key}\` on ${where(target, r)}.`;
    case 'routes':
      return `Replaces the redirect and rewrite routes of ${where(target, r)} with the body below.`;
    case 'export':
      return `Makes a logical backup of ${where(target, r)}. It changes nothing in the database.`;
    default:
      throw new Error('the request has no operation to describe');
  }
}

/** The request as the card shows it: env values masked unless the resource lists the key as plaintext. */
function shownRequest(target: RenderTarget, c: RenderClassification, maskKey: Buffer): RenderRequest {
  const request = c.request as RenderRequest;
  if (c.op !== 'env-set') return request;
  const value = (request.body as { value: string }).value;
  const resource = target.resources[c.resource as string];
  return { ...request, body: { value: showEnvValue(resource, c.key as string, value, maskKey) } };
}

function requestBlock(target: RenderTarget, c: RenderClassification, maskKey: Buffer): string {
  const shown = shownRequest(target, c, maskKey);
  const bodyText = shown.body === null ? '' : `\n${JSON.stringify(shown.body, null, 2)}`;
  return `${shown.method} ${shown.path}${bodyText}`;
}

function shownBlock(target: RenderTarget, c: RenderClassification, maskKey: Buffer): string {
  const block = requestBlock(target, c, maskKey);
  if (UNSHOWABLE.test(block)) {
    throw new Error('the request holds text a card cannot show as written (``` or an invisible character); remove it');
  }
  return block;
}

export function renderCardQuestion(
  target: RenderTarget,
  c: RenderClassification,
  sha: string,
  approverNames: string[],
  maskKey: Buffer,
): string {
  const foot = `_Only ${listOf(approverNames, false, ' or ')} can answer. Silence runs nothing._`;
  const ref = `request \`${requestRef(sha, maskKey)}\``;
  let parts: string[];
  if (c.calls) {
    const calls = c.calls;
    const sentences = [...new Set(calls.map((call) => plainSentence(target, call, maskKey)))];
    const blocks = calls.map((call, i) => `${i + 1}. ${shownBlock(target, call, maskKey)}`);
    const meta = `${ref} · ${calls.length} calls · on approval: the host sends them once each, in this order, as the target's Admin key, without waiting for a job or deploy one starts to finish; it stops at the first call Render refuses or does not answer, which is reported as unknown and never resent`;
    parts = [...sentences, meta, '```\n' + blocks.join('\n\n') + '\n```', foot];
  } else {
    const meta = `${ref} · on approval: the host sends this one request once, as the target's Admin key; a lost answer is reported as unknown and never resent`;
    parts = [plainSentence(target, c, maskKey), meta, '```\n' + shownBlock(target, c, maskKey) + '\n```', foot];
  }
  const question = parts.join('\n\n');
  // An owner-only card can reach a Discord DM whatever the thread's platform, so every Render card fits Discord.
  if (question.length > QUESTION_MAX) {
    throw new Error(
      c.calls
        ? 'the calls are too long to show in full on one card; send fewer calls per request'
        : 'the request is too long to show in full on one card',
    );
  }
  return question;
}

/** What became of an export. Render keeps one for seven days, and only its dashboard hands out the download. */
function exportOutcome(body: unknown): string {
  const e = body as ExportState | null;
  if (!e) return 'export started, but Render had not listed it after an hour; look in the Render dashboard';
  const made = `export \`${e.id}\` of ${formatLocalTime(e.createdAt, TIMEZONE)}`;
  return e.state === 'finished'
    ? `${made} is finished; Render keeps it for seven days, and a person downloads it in the Render dashboard`
    : `${made} started and was not finished after an hour; look in the Render dashboard`;
}

const refusal = (r: { status: number }): string => `Render refused it (HTTP ${r.status}); nothing changed`;

/** An empty object says nothing, but an empty list of routes says that all of them went. */
const saysSomething = (body: unknown): boolean => !!body && (Array.isArray(body) || Object.keys(body).length > 0);

const callResults = (result: RenderRunResult): RenderCallResult[] =>
  result.kind === 'batch' ? result.results : result.kind === 'refused' ? [] : [result];

/** The bodies that took effect, or may have, masked as on a card. A call without one is whole in its own line. */
function sentBodies(target: RenderTarget, c: RenderClassification, result: RenderRunResult, maskKey: Buffer): string {
  const results = callResults(result);
  const blocks = callsOf(c).flatMap((call, i) =>
    (results[i]?.kind === 'ok' || results[i]?.kind === 'unknown') && saysSomething(call.request?.body)
      ? [requestBlock(target, call, maskKey)]
      : [],
  );
  const text = blocks.join('\n\n').replace(new RegExp(UNSHOWABLE.source, 'g'), ' ');
  return text ? `\nSent:\n\`\`\`\n${text}\n\`\`\`` : '';
}

/** Each setting a run changed, or may have, with what it held right before. */
function replaced(c: RenderClassification, result: RenderRunResult) {
  const results = callResults(result);
  return callsOf(c).flatMap((call, i) => {
    const r = results[i];
    return r && 'was' in r && r.was !== undefined ? [{ call, was: r.was }] : [];
  });
}

/** What each changed setting held, so anyone can set it back; the old routes are long and go to the agent alone. */
function beforeLines(c: RenderClassification, result: RenderRunResult): string {
  return replaced(c, result)
    .map(({ call, was }) => {
      const name = `\`${call.key ?? call.op}\``;
      if (call.op === 'routes') return '\nThe old routes are in the message to the agent.';
      return was === null ? `\n${name} was not set before.` : `\n${name} was \`${was}\`.`;
    })
    .join('');
}

/** For the agent only: the routes a call replaced, as Render takes them back. */
export function oldRoutes(c: RenderClassification, result: RenderRunResult): string {
  return replaced(c, result)
    .filter(({ call }) => call.op === 'routes')
    .map(({ call, was }) => `\n\nRoutes of ${call.resource} before: ${was}`)
    .join('');
}

function callLine(c: RenderClassification, n: number, r: RenderCallResult | undefined): string {
  const request = c.request as RenderRequest;
  const call = `${n}. \`${request.method} ${request.path}\``;
  if (!r) return `· ${call}: not sent`;
  if (r.kind === 'unsent') return `✗ ${call}: not sent, because ${r.detail}`;
  if (r.kind === 'ok' && c.op === 'export') return `✓ ${call}: ${exportOutcome(r.body)}`;
  if (r.kind === 'ok') {
    const jobId = jobIdOf(c, r.body);
    return `✓ ${call}: ${c.op === 'deploy' ? 'deploy started' : 'done'} (HTTP ${r.status}${jobId ? `, job \`${jobId}\`` : ''})`;
  }
  if (r.kind === 'failed') return `✗ ${call}: ${refusal(r)}`;
  return `? ${call}: outcome unknown (${r.detail})`;
}

function batchReport(head: string, c: RenderClassification, results: RenderCallResult[], total: number): string {
  const calls = callsOf(c);
  const lines = calls.map((call, i) => callLine(call, i + 1, results[i]));
  const done = results.filter((r) => r.kind === 'ok').length;
  const stopped = results.findIndex((r) => r.kind !== 'ok');
  let tail = '';
  if (stopped >= 0) {
    const n = stopped + 1;
    tail =
      results[stopped].kind === 'unknown'
        ? `\nCheck the resource in the Render dashboard before proposing call ${n} again.`
        : '';
    const next = results[stopped].kind === 'unsent' ? n : n + 1;
    if (next <= total)
      tail += `\nNothing after call ${n} was sent; a retry is a new proposal for calls ${next}–${total}.`;
  }
  const summary = done === total ? `all ${total} calls done` : `${done} of ${total} calls done`;
  return `${head}: ${summary}.\n${lines.join('\n')}${tail}`;
}

export function renderRunReport(
  target: RenderTarget,
  runId: string,
  sha: string,
  approvedBy: string | null,
  c: RenderClassification,
  result: RenderRunResult,
  maskKey: Buffer,
): string {
  const after = `${beforeLines(c, result)}${sentBodies(target, c, result, maskKey)}`;
  if (c.calls) {
    const head = `${decidedBy(approvedBy)} ${target.label} run \`${runId}\` (request \`${requestRef(sha, maskKey)}\`), ${c.calls.length} calls`;
    if (result.kind === 'refused') return `${head}: nothing was sent. ${result.detail}`;
    if (result.kind !== 'batch') throw new Error('a batch settled with a single result');
    return `${batchReport(head, c, result.results, result.total)}${after}`;
  }
  if (result.kind === 'batch') throw new Error('a single request settled with a batch result');
  const request = c.request as RenderRequest;
  const head = `${decidedBy(approvedBy)} ${target.label} run \`${runId}\` (request \`${requestRef(sha, maskKey)}\`), \`${request.method} ${request.path}\``;
  switch (result.kind) {
    case 'refused':
      return `${head}: nothing was sent. ${result.detail}`;
    case 'ok':
      if (c.op === 'export') return `${head}: ${exportOutcome(result.body)}.`;
      return c.op === 'deploy'
        ? `${head}: deploy started (HTTP ${result.status}); it builds and goes live, or fails, in Render.${after}`
        : `${head}: done (HTTP ${result.status}).${after}`;
    case 'failed':
      return `${head}: ${refusal(result)}. A retry is a new proposal.`;
    case 'unknown':
      return `${head}: outcome unknown (${result.detail}). Check the resource in the Render dashboard before proposing it again.${after}`;
    case 'unsent':
      return `${head}: nothing was sent, because ${result.detail}. A retry is a new proposal.`;
  }
}

/** What Render answered, for the agent only, with env values masked the same way the card masks them. */
export function renderResponseForAgent(
  target: RenderTarget,
  c: RenderClassification,
  result: RenderRunResult,
  maskKey: Buffer,
): string {
  if (result.kind === 'batch') {
    const calls = callsOf(c);
    const answers = result.results.flatMap((r, i) => {
      if (r.kind !== 'ok' && r.kind !== 'failed') return [];
      const text = JSON.stringify(maskRenderResponse(target, calls[i], r.body, maskKey));
      const jobId = jobIdOf(calls[i], r.body);
      const job = jobId ? `job ${jobId}; ` : '';
      return text ? [`Call ${i + 1}: ${job}${text.slice(0, Math.floor(RESPONSE_FOR_AGENT_MAX / calls.length))}`] : [];
    });
    return answers.length ? `\n\nRender answered:\n${answers.join('\n')}` : '';
  }
  if (result.kind !== 'ok' && result.kind !== 'failed') return '';
  const text = JSON.stringify(maskRenderResponse(target, c, result.body, maskKey));
  return text ? `\n\nRender answered: ${text.slice(0, RESPONSE_FOR_AGENT_MAX)}` : '';
}
