/**
 * Live path `provider-claude`: the real ClaudeProvider drives the real Claude Agent SDK, which spawns the Claude Code
 * CLI it bundles, against a local fake of the Anthropic Messages API. Nothing between the provider and the socket is
 * mocked, so a bump of either package that changes what reaches the API, or how a streamed reply becomes a turn,
 * fails here.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';

import { getUndeliveredMessages } from '../db/messages-out.js';
import { getInboundDb } from '../mailbox/sqlite/connection.js';
import { getAgentMailbox } from '../mailbox/index.js';
import { MEMORY_SESSION_HOOK } from '../memory/session-hook.js';
import { closeSessionDb, initTestSessionDb } from '../modules/mailbox/testing.js';
import { compactionRestore } from '../compaction-context.js';
import { CUT_TURN_TASK, runPollLoop } from '../poll-loop.js';
import { pinnedGuardHooksDir } from '../../scripts/guard-pin.js';
import { resetGuardCorePathsForTest, setGuardCoreDirForTest } from '../guard-core.js';
import { allowNetwork, allowSubprocess, allowWritesTo } from '../test-hermeticity.js';
import { ClaudeProvider, IMAGE_CLAUDE_CODE_EXECUTABLE, _setClaudeCodeExecutableForTesting } from './claude.js';
import { activeCredentialRing } from './claude-credential-ring.js';
import { messagesSideReply, messagesStreamBody, type StubReply } from './messages-api-stub.js';
import { claudeCyclePlan, runClaudeCycle } from '../cli/claude-cycle.js';
import { requestNextAccount } from '../cli/account-client.js';
import { startAccountService } from '../cli/account-service.js';
import { getCredentialRefusals, getMemoryContextEpoch, toldInstructionsStore } from '../modules/mailbox/session-state.js';
import { countSubagentsFor, formatSubagentRoster, resetTurnStatus } from '../turn-status.js';
import type { ToldInstructions, ToldInstructionsStore } from '../runtime-context.js';
import type { CompactionContextPart, ProviderEvent } from './types.js';
import { DEFAULT_OPUS_MODEL, DEFAULT_SONNET_MODEL } from '../../../../src/flag-parser.ts';

const SDK = '@anthropic-ai/claude-agent-sdk';
// bun's mock.module lasts for the rest of the process, so in a run that also loads a test mocking the SDK
// (`bun test src/providers`) this file would drive the mock, not the CLI. Compared by source, since the unmocked
// copy is a second instance of the same module.
const sdkMocked =
  String((await import(SDK)).query) !==
  String((await import(`${Bun.resolveSync(SDK, import.meta.dir)}?unmocked`)).query);
const SDK_MOCKED_REASON = `${SDK} is mocked in this process by another test file; run \`bun run test:live-path\``;
// `test:live-path` runs only live-path files, so a mock there is a defect, never a reason to skip.
if (sdkMocked && process.env.LIVE_PATH_STRICT === '1')
  throw new Error(`provider-claude live path: ${SDK_MOCKED_REASON}`);
if (sdkMocked) console.warn(`provider-claude live path skipped: ${SDK_MOCKED_REASON}`);

type MessagesRequest = {
  model?: string;
  stream?: boolean;
  thinking?: { type?: string };
  output_config?: { effort?: string };
  system?: Array<{ type: string; text: string }> | string;
  tools?: Array<{ name: string }>;
  messages?: Array<{ role: string; content: unknown }>;
};

/** The streamed main-loop requests, in order; side requests (titles, classifiers) are answered but not recorded. */
const turns: MessagesRequest[] = [];
const REVOKED_TOKEN = 'revoked-live-path-token';
const LIMITED_TOKEN = 'limited-live-path-token';
interface Refusal {
  status: number;
  message: string;
  headers?: Record<string, string>;
}
/** `spent`: served from extra usage, as the API does for an account that just reached its limit. */
type Scripted = StubReply & { spent?: true };
let script: Array<Scripted | Refusal> = [];
/** What the API answers on LIMITED_TOKEN. */
let refuseLimited: Refusal | undefined;
/** The credential of each request, repeats left out. */
let askedAs: string[] = [];

const atLimit = (limit: string): Refusal => ({
  status: 429,
  message: "This request would exceed your account's rate limit.",
  headers: {
    'anthropic-ratelimit-unified-status': 'rejected',
    'anthropic-ratelimit-unified-representative-claim': limit,
    'anthropic-ratelimit-unified-reset': String(Math.floor(Date.now() / 1000) + 3600),
  },
});

/** What the API answers for an account whose plan has ended. */
const PLAN_ENDED: Refusal = {
  status: 403,
  message: 'OAuth authentication is currently not allowed for this organization.',
};
/** The API's documented `billing_error`; the message is invented. */
const PAYMENT_DUE: Refusal = { status: 402, message: "Your organization's payment is past due." };

function refusal({ status, message, headers }: Refusal): Response {
  const type = { 402: 'billing_error', 403: 'permission_error', 429: 'rate_limit_error' }[status] ?? 'invalid_request_error';
  return Response.json({ type: 'error', error: { type, message } }, { status, headers });
}

/** The CLI build the SDK bundles; the image runs its own install of the same release. */
function bundledClaude(): string {
  return path.join(
    path.dirname(require.resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`)),
    'claude',
  );
}
/** Refuses every request whose last prompt holds this text: the CLI sends a refused one again before it gives up. */
let refusedPrompt: string | undefined;
let onNextTurn: (() => void) | undefined;
/** Answers the subagent started with this prompt, whatever the script says, after `onAsked`. */
let heldSubagent: { prompt: string; onAsked: () => void; reply: StubReply } | undefined;
/** Answer a request that sends thinking back as the API does when the block's prefix changed. */
let rejectThinking = false;
/** Answer every main-loop request as an API at capacity does. */
let overloaded = false;
/** Models whose requests the safety classifier refuses. */
let refusing: string[] = [];
let server: ReturnType<typeof Bun.serve>;
let home = '';

beforeAll(() => {
  allowNetwork();
  allowSubprocess(['claude']);
  initTestSessionDb();
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method !== 'POST' || url.pathname !== '/v1/messages') return Response.json({}, { status: 404 });
      if (req.headers.get('authorization') === `Bearer ${REVOKED_TOKEN}`) {
        return Response.json(
          {
            type: 'error',
            error: { type: 'authentication_error', message: 'OAuth access token has been revoked.' },
            request_id: 'req_live_path',
          },
          { status: 401 },
        );
      }
      const credential = req.headers.get('authorization')?.replace('Bearer ', '') ?? 'none';
      if (askedAs.at(-1) !== credential) askedAs.push(credential);
      if (refuseLimited && credential === LIMITED_TOKEN) return refusal(refuseLimited);
      const body = (await req.json()) as MessagesRequest;
      const model = body.model ?? 'unknown';
      if (!body.stream) {
        return Response.json(messagesSideReply(model));
      }
      turns.push(body);
      if (rejectThinking && thinkingBlocks(body) > 0) {
        return Response.json(
          {
            type: 'error',
            error: {
              type: 'invalid_request_error',
              message: 'messages.1.content.0: The block is bound to a different conversation.',
            },
            request_id: 'req_live_path',
          },
          { status: 400 },
        );
      }
      if (overloaded) {
        return Response.json(
          { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' }, request_id: 'req_live_path' },
          { status: 529 },
        );
      }
      if (refusing.includes(model)) {
        const reply = messagesStreamBody(model, { refusal: 'cyber' });
        return new Response(reply, { headers: { 'content-type': 'text/event-stream' } });
      }
      if (heldSubagent && JSON.stringify(body.messages?.[0]).includes(heldSubagent.prompt)) {
        heldSubagent.onAsked();
        return new Response(messagesStreamBody(model, heldSubagent.reply), { headers: { 'content-type': 'text/event-stream' } });
      }
      onNextTurn?.();
      onNextTurn = undefined;
      const refused = refusedPrompt !== undefined && JSON.stringify(body.messages?.at(-1)).includes(refusedPrompt);
      const reply = refused ? { status: 400, message: 'Refused.' } : (script.shift() ?? { text: 'unscripted' });
      if ('status' in reply) return refusal(reply);
      const headers = {
        'content-type': 'text/event-stream',
        ...(reply.spent
          ? { ...atLimit('five_hour').headers, 'anthropic-ratelimit-unified-overage-status': 'allowed' }
          : {}),
      };
      return new Response(messagesStreamBody(model, reply), { headers });
    },
  });
  _setClaudeCodeExecutableForTesting(undefined);
});

afterAll(() => {
  server.stop(true);
  closeSessionDb();
  _setClaudeCodeExecutableForTesting(IMAGE_CLAUDE_CODE_EXECUTABLE);
});

afterEach(() => {
  turns.length = 0;
  script = [];
  refusedPrompt = undefined;
  refuseLimited = undefined;
  askedAs = [];
  rejectThinking = false;
  overloaded = false;
  refusing = [];
  heldSubagent = undefined;
  if (home) fs.rmSync(home, { recursive: true, force: true });
  home = '';
});

function liveProvider(auth: Record<string, string>): ClaudeProvider {
  home ||= fs.mkdtempSync(path.join(os.tmpdir(), 'claude-live-path-'));
  allowWritesTo(home);
  fs.mkdirSync(path.join(home, 'work'), { recursive: true });
  const p = new ClaudeProvider({
    env: {
      PATH: process.env.PATH,
      HOME: home,
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      ...auth,
    },
  });
  p.registerMemorySessionHook(MEMORY_SESSION_HOOK);
  return p;
}

async function runTurn(
  input: Omit<Parameters<ClaudeProvider['query']>[0], 'cwd'>,
  provider = liveProvider({ ANTHROPIC_API_KEY: 'sk-ant-live-path-fake' }),
): Promise<Extract<ProviderEvent, { type: 'result' }>> {
  const q = provider.query({ ...input, cwd: path.join(home, 'work') });
  try {
    for await (const event of q.events) {
      if (event.type === 'result') return event;
    }
    throw new Error('the query ended without a result');
  } finally {
    q.end();
    q.abort();
  }
}

function thinkingBlocks(req: MessagesRequest): number {
  return (req.messages ?? [])
    .flatMap((m) => (Array.isArray(m.content) ? (m.content as Array<{ type?: string }>) : []))
    .filter((b) => b.type === 'thinking').length;
}

function systemText(req: MessagesRequest): string {
  return typeof req.system === 'string' ? req.system : (req.system ?? []).map((b) => b.text).join('\n');
}

/** Sends each prompt from a new provider, as a respawned container would, resuming the session the first one started. */
function resumingSession(
  told: ToldInstructionsStore = new Map<string, ToldInstructions>(),
  auth: Record<string, string> = { ANTHROPIC_API_KEY: 'sk-ant-live-path-fake' },
) {
  let session: string | undefined;
  return async (
    prompt: string,
    model: string,
    instructions: string,
    { liveEffort, pushed, results = 1 }: { liveEffort?: string; pushed?: string; results?: number } = {},
  ) => {
    const provider = liveProvider(auth);
    provider.registerToldInstructions(told);
    const q = provider.query({
      prompt,
      model,
      cwd: path.join(home, 'work'),
      continuation: session,
      systemContext: { instructions },
    });
    if (pushed) onNextTurn = () => q.push(pushed);
    try {
      for await (const event of q.events) {
        if (event.type === 'init') session ??= event.continuation;
        // The poll loop leaves the query here too.
        if (event.type === 'error' && !event.retryable) throw new Error(event.message);
        if (event.type !== 'result' || --results > 0) continue;
        if (liveEffort) await q.applySettings!({ effort: liveEffort });
        return event;
      }
      throw new Error('the query ended without a result');
    } finally {
      q.end();
      q.abort();
    }
  };
}

describe.skipIf(sdkMocked)('provider-claude live path', () => {
  it('runs the Claude Code release the image pins', () => {
    // The image runs its own install of that pin (/pnpm/claude); this test can only run the SDK's bundled build.
    const pin = /^ARG CLAUDE_CODE_VERSION=(\S+)$/m.exec(
      fs.readFileSync(path.join(import.meta.dir, '../../../Dockerfile'), 'utf8'),
    )?.[1];
    const version = Bun.spawnSync([bundledClaude(), '--version']);
    expect(pin).toBeDefined();
    expect(version.stdout.toString().trim().split(' ')[0]).toBe(pin!);
  });

  it.each(['5m', '1h'])(
    'applies the spawn cache TTL %s over a saved user pin',
    async (ttl) => {
      const provider = liveProvider({
        ANTHROPIC_API_KEY: 'sk-ant-live-path-fake',
        CLAUDE_CODE_PROMPT_CACHE_TTL: ttl,
        CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: ttl,
      });
      const dir = path.join(home, '.claude');
      fs.mkdirSync(dir, { recursive: true });
      const settings = path.join(dir, 'settings.json');
      const pin = ttl === '5m' ? '1h' : '5m';
      const saved = { CLAUDE_CODE_PROMPT_CACHE_TTL: pin, CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: '1h' };
      fs.writeFileSync(settings, JSON.stringify({ env: saved }));
      script = [{ text: 'ok' }];
      await runTurn({ prompt: 'ping', model: DEFAULT_SONNET_MODEL }, provider);
      expect(turns).toHaveLength(1);
      function expectTtl(request: MessagesRequest, expected: string) {
        const controls: Array<{ ttl?: string }> = [];
        JSON.stringify(request, (key, value) => {
          if (key === 'cache_control') controls.push(value);
          return value;
        });
        expect(controls.length).toBeGreaterThan(0);
        expect([...new Set(controls.map((c) => c.ttl ?? '5m'))]).toEqual([expected]);
      }
      expectTtl(turns[0], ttl);
      script = [{ text: 'ok' }];
      await runTurn({ prompt: 'ping again', model: DEFAULT_SONNET_MODEL });
      expectTtl(turns[1], pin);
      expect(JSON.parse(fs.readFileSync(settings, 'utf8')).env).toEqual(saved);
    },
    60_000,
  );

  it('sends the resolved model, effort and adaptive thinking, and returns the streamed reply as the turn', async () => {
    script = [{ text: 'pong from the fake' }];
    const result = await runTurn({
      prompt: 'ping',
      model: DEFAULT_SONNET_MODEL,
      effort: 'low',
      systemContext: { instructions: 'LIVE-PATH-INSTRUCTIONS-MARKER' },
    });

    expect(result.isError ?? false).toBe(false);
    expect(result.text).toContain('pong from the fake');
    expect(turns).toHaveLength(1);
    expect(turns[0].model).toBe(DEFAULT_SONNET_MODEL);
    expect(turns[0].output_config?.effort).toBe('low');
    expect(turns[0].thinking?.type).toBe('adaptive');
    expect(systemText(turns[0])).toContain('LIVE-PATH-INSTRUCTIONS-MARKER');
    expect(JSON.stringify(turns[0].messages)).toContain('ping');
  }, 60_000);

  it('runs a tool the model calls and sends its output back in the next request', async () => {
    script = [
      {
        toolUse: {
          id: 'toolu_live_1',
          name: 'Bash',
          input: { command: 'echo live-path-tool-output', description: 'echo' },
        },
      },
      { text: 'tool done' },
    ];
    const result = await runTurn({ prompt: 'run the echo', model: DEFAULT_SONNET_MODEL });

    expect(result.text).toContain('tool done');
    expect(turns).toHaveLength(2);
    expect(turns[0].tools?.map((t) => t.name)).toContain('Bash');
    const followUp = JSON.stringify(turns[1].messages);
    expect(followUp).toContain('toolu_live_1');
    expect(followUp).toContain('live-path-tool-output');
  }, 60_000);

  it.each([
    ['claude-opus-5-5[1m]', DEFAULT_OPUS_MODEL],
    ['claude-sonnet-5-5', DEFAULT_SONNET_MODEL],
  ])(
    'resumes a session started on %s on %s, and recovers when the API refuses its thinking',
    async (from, to) => {
      const send = resumingSession();
      const resumable = (prompt: string, model: string) => send(prompt, model, 'RESUME-INSTRUCTIONS-MARKER');
      script = [
        { text: 'OLD-MODEL-REPLY', thinking: 'old thought' },
        { text: 'NEW-MODEL-REPLY', thinking: 'new thought' },
      ];
      await resumable('first question', from);
      const switched = await resumable('second question', to);

      expect(switched.isError ?? false).toBe(false);
      expect(switched.text).toContain('NEW-MODEL-REPLY');
      expect(turns.map((t) => t.model)).toEqual([from, to].map((m) => m.replace('[1m]', '')));
      expect(turns[1].thinking?.type).toBe('adaptive');
      expect(JSON.stringify(turns[1].messages)).toContain('OLD-MODEL-REPLY');
      // Thinking is signed against the system prompt before it, so a resume must send the one the session started with.
      expect(systemText(turns[1])).toBe(systemText(turns[0]));

      rejectThinking = true;
      script = [{ text: 'RECOVERED-REPLY' }];
      const recovered = await resumable('third question', to);
      expect(recovered.isError ?? false).toBe(false);
      expect(recovered.text).toContain('RECOVERED-REPLY');
      expect(turns.slice(2).map(thinkingBlocks)).toEqual([1, 0]);
      expect(JSON.stringify(turns[3].messages)).toContain('NEW-MODEL-REPLY');
    },
    90_000,
  );

  it('tells a resumed session once what changed in its instructions, ahead of its next prompt', async () => {
    const send = resumingSession(toldInstructionsStore('claude'));
    const [A, B] = [DEFAULT_SONNET_MODEL, 'claude-sonnet-5-5'];
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-live-path-'));
    allowWritesTo(home);
    const commands = path.join(home, 'work', '.claude', 'commands');
    fs.mkdirSync(commands, { recursive: true });
    fs.writeFileSync(path.join(commands, 'probe.md'), 'PROBE-COMMAND-BODY');

    await send('start', A, 'RULES-ONE');
    await send('nothing changed', A, 'RULES-ONE');
    await send('rules changed', A, 'RULES-TWO');
    await send('nothing changed again', A, 'RULES-TWO');
    await send('model changed', B, 'RULES-TWO');
    await send('/probe', B, 'RULES-THREE');
    await send('after the command', B, 'RULES-THREE');
    // A session from before this was recorded: the first resume after the deploy that added it.
    closeSessionDb();
    initTestSessionDb();
    await send('first resume after a deploy', B, 'RULES-THREE');
    await send('second resume after a deploy', B, 'RULES-THREE');

    const prompts = turns.map((t) => {
      const content = t.messages?.findLast((m) => m.role === 'user')?.content;
      return typeof content === 'string' ? content : JSON.stringify(content);
    });
    expect(prompts.map((p) => /(Instructions|Active Runtime) update/.exec(p)?.[0] ?? null)).toEqual([
      null,
      null,
      'Instructions update',
      null,
      'Active Runtime update',
      null,
      'Instructions update',
      'Instructions update',
      null,
    ]);
    expect(prompts[2]).toMatch(/<system>Instructions update.*RULES-TWO.*<\/system>.*rules changed/s);
    expect(prompts[4]).toContain(B);
    expect(prompts[4]).not.toContain('RULES-TWO');
    expect(prompts[5]).toContain('PROBE-COMMAND-BODY');
    expect(prompts[6]).toContain('RULES-THREE');
    for (const turn of turns) expect(systemText(turn)).toBe(systemText(turns[0]));
  }, 120_000);

  describe('counts a change as told only once the model has answered the prompt that carried it', () => {
    const UPDATE = 'Instructions update';
    const TOOL: StubReply = {
      toolUse: { id: 'toolu_told', name: 'Bash', input: { command: 'echo told', description: 'echo' } },
    };
    const updates = (value: unknown) => JSON.stringify(value).split(UPDATE).length - 1;
    /** What the last request holds as the prompt with this text; a refused prompt stays in the history beside it. */
    const prompt = (text: string) =>
      turns
        .at(-1)!
        .messages!.flatMap((m) => (typeof m.content === 'string' ? [m.content] : (m.content as Array<{ text?: string }>).map((b) => b.text)))
        .findLast((t) => t?.includes(text));

    it('states it again after a refused request, then never again', async () => {
      const send = resumingSession(toldInstructionsStore('claude'));
      await send('start', DEFAULT_SONNET_MODEL, 'RULES-ONE');
      refusedPrompt = 'REFUSED-PROMPT';
      expect((await send('REFUSED-PROMPT', DEFAULT_SONNET_MODEL, 'RULES-TWO')).isError).toBe(true);
      refusedPrompt = undefined;
      await send('SECOND-PROMPT', DEFAULT_SONNET_MODEL, 'RULES-TWO');
      expect(prompt('SECOND-PROMPT')).toMatch(/Instructions update.*RULES-TWO.*SECOND-PROMPT/s);
      await send('THIRD-PROMPT', DEFAULT_SONNET_MODEL, 'RULES-TWO');
      expect(updates(prompt('THIRD-PROMPT'))).toBe(0);
    }, 90_000);

    it('states it once when the turn that read it then ran out of quota', async () => {
      const send = resumingSession(toldInstructionsStore('claude'), { CLAUDE_CODE_OAUTH_TOKEN: 'quota-live-path-token' });
      await send('start', DEFAULT_SONNET_MODEL, 'RULES-ONE');
      script = [
        TOOL,
        atLimit('five_hour'),
      ];
      const failure = await send('work', DEFAULT_SONNET_MODEL, 'RULES-TWO').then(
        () => 'none',
        (err: Error) => err.message,
      );
      expect(failure).toContain('Rate limit [five_hour]');
      await send('go on', DEFAULT_SONNET_MODEL, 'RULES-TWO');
      expect(updates(turns.at(-1)!.messages)).toBe(1);
    }, 90_000);

    it.each([
      ['queued behind a turn the model did answer, then refused', 'PUSHED-PROMPT', [{ text: 'ok' }], 2, 1],
      ['folded into a running turn that then succeeded', undefined, [TOOL, { text: 'ok' }], 1, 0],
    ])('with the prompt that carries it %s', async (_name, refused, replies, results, statedAgain) => {
      const send = resumingSession(toldInstructionsStore('claude'));
      home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-live-path-'));
      allowWritesTo(home);
      const commands = path.join(home, 'work', '.claude', 'commands');
      fs.mkdirSync(commands, { recursive: true });
      fs.writeFileSync(path.join(commands, 'probe.md'), 'PROBE-COMMAND-BODY');
      await send('start', DEFAULT_SONNET_MODEL, 'RULES-ONE');
      script = [...replies];
      refusedPrompt = refused;
      // The command goes first and bare, so the pushed prompt is the carrier.
      await send('/probe', DEFAULT_SONNET_MODEL, 'RULES-TWO', { pushed: 'PUSHED-PROMPT', results });
      expect(updates(prompt('PUSHED-PROMPT'))).toBe(1);
      refusedPrompt = undefined;
      await send('NEXT-PROMPT', DEFAULT_SONNET_MODEL, 'RULES-TWO');
      expect(updates(prompt('NEXT-PROMPT'))).toBe(statedAgain);
    }, 90_000);
  });

  it('states the runtime again on the first resume after a live effort change, once', async () => {
    const send = resumingSession(toldInstructionsStore('claude'));
    const RUNTIME = 'Active Runtime update';
    const updates = () => JSON.stringify(turns.at(-1)!.messages).split(RUNTIME).length - 1;
    await send('first question', DEFAULT_SONNET_MODEL, 'RULES-ONE', { liveEffort: 'low' });
    await send('second question', DEFAULT_SONNET_MODEL, 'RULES-ONE');
    expect(updates()).toBe(1);
    await send('third question', DEFAULT_SONNET_MODEL, 'RULES-ONE');
    expect(updates()).toBe(1);
    expect(JSON.stringify(turns.at(-1)!.messages)).not.toContain('RULES-ONE');
  }, 90_000);

  it('leaves an update out once a compaction has put the current instructions in the system prompt', async () => {
    const send = resumingSession(toldInstructionsStore('claude'));
    const model = DEFAULT_SONNET_MODEL;
    // The CLI skips a conversation it finds too short to summarize.
    for (const n of [1, 2, 3]) await send(`question ${n} ${'word '.repeat(1000)}`, model, 'RULES-ONE');
    script = [{ text: '<summary>SUMMARY-MARKER</summary>' }];
    await send('/compact', model, 'RULES-TWO');
    await send('after the compaction', model, 'RULES-TWO');

    const last = turns.at(-1)!;
    const messages = JSON.stringify(last.messages);
    expect(messages).toContain('SUMMARY-MARKER');
    expect(messages).toContain('after the compaction');
    expect(messages).not.toContain('RULES-TWO');
    expect(systemText(last)).toContain('RULES-TWO');
    expect(systemText(last)).not.toContain('RULES-ONE');
  }, 90_000);

  it('turns the real CLI rendering of a revoked OAuth token into a rotation', async () => {
    script = [{ text: 'served by the next slot' }];
    const provider = liveProvider({
      CLAUDE_CODE_OAUTH_TOKEN: REVOKED_TOKEN,
      CLAUDE_CODE_OAUTH_TOKEN_2: 'healthy-live-path-token',
    });
    provider.resetRotationCycle();

    const failure = await runTurn({ prompt: 'ping', model: DEFAULT_SONNET_MODEL }, provider).catch((err) => err);
    expect(provider.isRetryable(failure)).toBe(true);
    expect((failure as Error).message).toContain('OAuth token revoked');

    expect(provider.rotateApiKey(failure)).toMatchObject({ rotated: true, slot: 'CLAUDE_CODE_OAUTH_TOKEN_2' });
    const result = await runTurn({ prompt: 'ping', model: DEFAULT_SONNET_MODEL }, provider);
    expect(result.text).toContain('served by the next slot');
    expect(Object.keys(getCredentialRefusals('claude'))).toEqual([
      createHash('sha256').update(REVOKED_TOKEN).digest('hex'),
    ]);
  }, 60_000);

  it.each([
    ['an ended plan', PLAN_ENDED, "can't use your Claude subscription"],
    ['a payment past due', PAYMENT_DUE, PAYMENT_DUE.message],
  ])('turns the real CLI rendering of %s into a rotation that names the reason', async (_name, answer, reason) => {
    refuseLimited = answer;
    script = [{ text: 'served by the next account' }];
    const provider = liveProvider({
      CLAUDE_CODE_OAUTH_TOKEN: LIMITED_TOKEN,
      CLAUDE_CODE_OAUTH_TOKEN_2: 'healthy-live-path-token',
    });

    const failure = await runTurn({ prompt: 'ping', model: DEFAULT_SONNET_MODEL }, provider).catch((err) => err);
    expect(provider.isRetryable(failure)).toBe(true);
    expect(provider.spentCredential(failure)).toMatchObject({
      slot: 'CLAUDE_CODE_OAUTH_TOKEN',
      resetAt: null,
      refusal: expect.stringContaining(reason),
    });

    provider.rotateApiKey(failure);
    const result = await runTurn({ prompt: 'ping', model: DEFAULT_SONNET_MODEL }, provider);
    expect(result.text).toContain('served by the next account');
  }, 60_000);

  it('turns the real CLI rendering of a 529 into a wait-and-retry, not an answer', async () => {
    overloaded = true;
    const provider = liveProvider({ ANTHROPIC_API_KEY: 'sk-ant-live-path-fake', CLAUDE_CODE_MAX_RETRIES: '1' });
    const failure = await runTurn({ prompt: 'ping', model: DEFAULT_SONNET_MODEL }, provider).catch((err) => err);
    expect(failure).toBeInstanceOf(Error);
    expect(provider.isTransientOverload(failure)).toBe(true);
  }, 60_000);

  it('posts an answer that opens with the wording of a 529', async () => {
    const text = 'API Error: 529 Overloaded means the API is at capacity.';
    script = [{ text }];
    const result = await runTurn({ prompt: 'what does this error mean?', model: DEFAULT_SONNET_MODEL });
    expect(result.isError ?? false).toBe(false);
    expect(result.text).toBe(text);
  }, 60_000);

  it.each([
    { refuses: ['claude-opus-5-6'], refused: undefined, text: 'answered by the fallback' },
    { refuses: ['claude-opus-5-6', 'claude-opus-4-8'], refused: true, text: 'safeguards flagged' },
  ])('reports the model a safety refusal moves the session to when $refuses refuse', async ({ refuses, refused, text }) => {
    refusing = refuses;
    script = [{ text: 'answered by the fallback' }];
    const q = liveProvider({ ANTHROPIC_API_KEY: 'sk-ant-live-path-fake' }).query({
      prompt: 'ping',
      model: DEFAULT_OPUS_MODEL,
      cwd: path.join(home, 'work'),
    });
    const moves: ProviderEvent[] = [];
    let result: Extract<ProviderEvent, { type: 'result' }> | undefined;
    try {
      for await (const event of q.events) {
        if (event.type === 'model_fallback') moves.push(event);
        if (event.type === 'result') {
          result = event;
          break;
        }
      }
    } finally {
      q.end();
      q.abort();
    }
    expect(moves).toEqual([{ type: 'model_fallback', from: 'claude-opus-5-6', to: 'claude-opus-4-8' }]);
    expect(result?.text).toContain(text);
    expect(result?.refused).toBe(refused);
  }, 60_000);

  it.each([
    ['at the five_hour limit', DEFAULT_SONNET_MODEL, atLimit('five_hour')],
    ['at the seven_day limit', DEFAULT_SONNET_MODEL, atLimit('seven_day')],
    ['at the seven_day_opus limit', DEFAULT_OPUS_MODEL, atLimit('seven_day_opus')],
    ['at the seven_day_sonnet limit', DEFAULT_SONNET_MODEL, atLimit('seven_day_sonnet')],
    ['when a payment is past due', DEFAULT_SONNET_MODEL, PAYMENT_DUE],
  ])(
    'moves a headless run to the next account %s',
    async (_when, model, answer) => {
      initTestSessionDb();
      home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-live-path-'));
      refuseLimited = answer;
      script = [{ text: 'REVIEWED-BY-THE-NEXT-ACCOUNT' }];
      const env = {
        PATH: process.env.PATH,
        HOME: home,
        CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`,
        CLAUDE_CODE_OAUTH_TOKEN: LIMITED_TOKEN,
        CLAUDE_CODE_OAUTH_TOKEN_2: 'healthy-live-path-token',
      };
      const service = await startAccountService(activeCredentialRing(env));
      try {
        const stdout = new PassThrough();
        await runClaudeCycle(claudeCyclePlan(['-p', '--model', model, '--output-format', 'json'])!, {
          nextAccount: (request) => requestNextAccount(service.socketPath, request),
          executable: bundledClaude(),
          env,
          stdin: Readable.from([Buffer.from('review this')]),
          stdout,
        });
        expect(JSON.parse(String(stdout.read())).result).toBe('REVIEWED-BY-THE-NEXT-ACCOUNT');
        expect(askedAs).toEqual([LIMITED_TOKEN, 'healthy-live-path-token']);
      } finally {
        await service.stop();
      }
    },
    60_000,
  );

  it("reports a session the CLI doesn't have as invalid, by what it wrote to stderr", async () => {
    const provider = liveProvider({ ANTHROPIC_API_KEY: 'sk-ant-live-path-fake' });
    const q = provider.query({
      prompt: 'ping',
      model: DEFAULT_SONNET_MODEL,
      cwd: path.join(home, 'work'),
      continuation: '00000000-0000-4000-8000-000000000000',
    });
    const failure = await (async () => {
      for await (const event of q.events) void event;
    })().catch((err) => err);
    expect(provider.isSessionInvalid(failure)).toBe(true);
  }, 60_000);

  describe('an account that reaches its limit while the agent works', () => {
    const answer = (text: string): Scripted => ({ text: `<message to="chat-test">${text}</message>` });
    const bash = (input: Record<string, unknown>): Scripted => ({
      toolUse: { id: `toolu_${crypto.randomUUID().slice(0, 8)}`, name: 'Bash', input },
    });
    const cutCall = {
      toolUse: { id: 'toolu_cut_call', name: 'Bash', input: { command: 'echo hi' } },
      spent: true as const,
    };
    beforeEach(() => setGuardCoreDirForTest(path.join(pinnedGuardHooksDir(), 'guards')));
    afterEach(() => resetGuardCorePathsForTest());
    const rows = (kind: string) =>
      getUndeliveredMessages()
        .filter((m) => m.kind === kind)
        .map((m) => JSON.parse(m.content) as Record<string, unknown>);

    it.each([
      {
        turn: 'a second message started',
        messages: ['one', 'MESSAGE-2'],
        replies: [answer('answer 1'), cutCall],
        goesOnWith: 'MESSAGE-2',
        sends: ['answer 1', 'answer 2'],
      },
      {
        turn: 'a second message started, which already has a first reply,',
        messages: ['one', 'MESSAGE-2'],
        replies: [answer('answer 1'), { ...cutCall, says: '<message to="chat-test">working on it</message>' }],
        goesOnWith: '',
        sends: ['answer 1', 'working on it', 'answer 2'],
      },
      {
        turn: 'a finished background command started',
        messages: ['one'],
        replies: [bash({ command: 'sleep 2', run_in_background: true }), answer('answer 1'), cutCall],
        goesOnWith: '',
        sends: ['answer 1', 'answer 2'],
      },
    ])(
      'finishes the turn $turn on the next account, and never says that a person stopped it',
      async ({ messages, replies, goesOnWith, sends }) => {
        closeSessionDb();
        initTestSessionDb();
        getInboundDb()
          .prepare(
            `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
             VALUES ('chat-test', 'Chat Test', 'channel', 'discord', 'chan-1', NULL)`,
          )
          .run();
        script = [...replies, answer('answer 2')];
        const provider = liveProvider({
          CLAUDE_CODE_OAUTH_TOKEN: LIMITED_TOKEN,
          CLAUDE_CODE_OAUTH_TOKEN_2: 'healthy-live-path-token',
        });
        // A hook that is still running when the limit is reported, as a plugin's guard often is.
        fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
        fs.writeFileSync(
          path.join(home, '.claude', 'settings.json'),
          JSON.stringify({
            hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'sleep 0.3' }] }] },
          }),
        );
        const controller = new AbortController();
        const loop = runPollLoop({
          provider,
          providerName: 'claude',
          cwd: path.join(home, 'work'),
          signal: controller.signal,
          worktreeBaseline: null,
        });
        const chats = () => rows('chat').map((content) => content.text);
        const until = async (holds: () => boolean) => {
          const deadline = Date.now() + 30_000;
          while (!holds()) {
            if (Date.now() > deadline) throw new Error(`stuck: ${JSON.stringify([chats(), askedAs, turns.length])}`);
            await Bun.sleep(25);
          }
        };
        try {
          for (const [i, text] of messages.entries()) {
            getInboundDb()
              .prepare(
                `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, content)
                 VALUES (?, 'chat', ?, 'pending', 'chan-1', 'discord', ?)`,
              )
              .run(`m${i}`, new Date().toISOString(), JSON.stringify({ sender: 'Operator', text }));
            await until(() => chats().includes(`answer ${i + 1}`));
          }
          await until(() => chats().includes('answer 2'));
        } finally {
          controller.abort();
          await loop;
        }

        expect(turns.filter((turn) => JSON.stringify(turn.messages).includes("user doesn't want"))).toEqual([]);
        expect(askedAs).toEqual([LIMITED_TOKEN, 'healthy-live-path-token']);
        expect(turns).toHaveLength(replies.length + 1);
        const resumedWith = JSON.stringify(turns.at(-1)!.messages!.findLast((m) => m.role === 'user'));
        expect(resumedWith).toContain(CUT_TURN_TASK);
        expect(resumedWith).toContain(goesOnWith);
        expect(chats()).toEqual(sends);
        expect(rows('system').filter((content) => content.action === 'calls_cancelled')).toEqual([
          expect.objectContaining({
            calls: [expect.stringContaining('Bash')],
            reason: 'account limit',
          }),
        ]);
      },
      90_000,
    );
  });

  it('spawns the CLI in a form the claude launcher leaves to the provider', async () => {
    const dir = (home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-live-path-')));
    const recorded = path.join(dir, 'argv');
    const probe = path.join(dir, 'argv-probe');
    fs.writeFileSync(probe, `#!/bin/sh\nprintf '%s\\n' "$@" > '${recorded}'\nexit 1\n`, { mode: 0o700 });
    allowSubprocess(['argv-probe']);
    _setClaudeCodeExecutableForTesting(probe);
    try {
      await runTurn({ prompt: 'ping' }, liveProvider({ ANTHROPIC_API_KEY: 'sk-ant-live-path-fake' })).catch(() => {});
    } finally {
      _setClaudeCodeExecutableForTesting(undefined);
    }

    const argv = fs.readFileSync(recorded, 'utf8').trim().split('\n');
    expect(argv).toContain('--input-format');
    expect(claudeCyclePlan(argv)).toBeNull();
  }, 60_000);
  it.each([
    [true, 'runs it in the foreground, over a saved setting that allows background tasks'],
    [false, 'launches it in the background'],
  ])('with foregroundOnly %p, an Agent call that names no run_in_background %s', async (foregroundOnly) => {
    resetTurnStatus();
    const provider = liveProvider({ ANTHROPIC_API_KEY: 'sk-ant-live-path-fake', CLAUDE_CODE_FORK_SUBAGENT: '0' });
    const dir = path.join(home, '.claude');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '0' } }));
    script = [
      {
        toolUse: {
          id: 'toolu_fg_agent',
          name: 'Agent',
          input: { description: 'probe', prompt: 'FOREGROUND-SUBAGENT-MARKER', subagent_type: 'general-purpose' },
        },
      },
      { text: 'CHILD-REPLY-MARKER' },
      { text: 'parent done' },
    ];
    const result = await runTurn({ prompt: 'delegate', model: DEFAULT_SONNET_MODEL, foregroundOnly }, provider);

    expect(formatSubagentRoster()).toStartWith('1 subagent: ');
    const agentTool = turns[0].tools?.find((t) => t.name === 'Agent');
    expect(agentTool).toBeDefined();
    expect(JSON.stringify(agentTool).includes('run_in_background')).toBe(!foregroundOnly);
    const sent = turns.map((t) => JSON.stringify(t.messages));
    if (foregroundOnly) {
      expect(turns).toHaveLength(3);
      expect(sent[1]).toContain('FOREGROUND-SUBAGENT-MARKER');
      expect(sent[2]).toContain('CHILD-REPLY-MARKER');
      expect(result.text).toContain('parent done');
    } else {
      expect(sent.some((s) => s.includes('Async agent launched'))).toBe(true);
    }
  }, 90_000);

  it('counts a subagent for a message folded into the turn before it ended with text alone', async () => {
    resetTurnStatus();
    script = [
      {
        toolUse: {
          id: 'toolu_held_agent',
          name: 'Agent',
          input: { description: 'count', prompt: 'HELD-SUBAGENT-MARKER', subagent_type: 'general-purpose' },
        },
      },
      { text: 'here is its answer' },
      { text: 'third answered' },
    ];
    const provider = liveProvider({ ANTHROPIC_API_KEY: 'sk-ant-live-path-fake', CLAUDE_CODE_FORK_SUBAGENT: '0' });
    const cwd = path.join(home, 'work');
    const q = provider.query({ prompt: 'first', model: DEFAULT_SONNET_MODEL, cwd, foregroundOnly: true });
    const atPush: Array<string | null> = [];
    heldSubagent = {
      prompt: 'HELD-SUBAGENT-MARKER',
      onAsked: () => {
        atPush.push(formatSubagentRoster());
        countSubagentsFor(['second']);
        atPush.push(formatSubagentRoster());
        q.push('second');
      },
      reply: { text: 'the beds are counted' },
    };
    const results: Array<[string | null, string | null]> = [];
    try {
      for await (const event of q.events) {
        if (event.type !== 'result') continue;
        results.push([event.text, formatSubagentRoster()]);
        if (results.length === 2) break;
        countSubagentsFor(['third']);
        q.push('third');
      }
    } finally {
      q.end();
      q.abort();
    }

    expect(atPush).toEqual(['1 subagent: general-purpose', null]);
    expect(JSON.stringify(turns.at(-2)?.messages)).toContain('second');
    expect(results).toEqual([
      ['here is its answer', '1 subagent: general-purpose'],
      ['third answered', null],
    ]);
  }, 90_000);

  describe('a foreground subagent and the usage limit', () => {
    const delegate = {
      toolUse: {
        id: 'toolu_limit_agent',
        name: 'Agent',
        input: { description: 'count', prompt: 'Count the beds.', subagent_type: 'general-purpose' },
      },
    };
    const works = {
      says: 'The first bed has twelve plants.',
      toolUse: { id: 'toolu_limit_bash', name: 'Bash', input: { command: 'echo beds', description: 'count' } },
    };
    const run = () => {
      const provider = liveProvider({ CLAUDE_CODE_OAUTH_TOKEN: 'slot-live-path-token', CLAUDE_CODE_FORK_SUBAGENT: '0' });
      return runTurn({ prompt: 'delegate', model: DEFAULT_SONNET_MODEL, foregroundOnly: true }, provider);
    };

    it.each<[string, StubReply[]]>([
      ['at once', []],
      ['after part of its work', [works]],
    ])('ends the turn for another account when the limit stops it %s', async (_when, before) => {
      script = [delegate, ...before, atLimit('five_hour'), { text: 'parent went on' }];

      const end = await run().then(
        () => 'finished',
        (err: Error) => err.message,
      );
      expect(end).toMatch(/^subscription_quota_exhausted: .*hit your 5-hour limit/);
    }, 90_000);

    it('ends the turn for another account when an ended plan stops it', async () => {
      script = [delegate, PLAN_ENDED, { text: 'parent went on' }];

      const end = await run().catch((err: unknown) => err);
      expect(end).toMatchObject({ classification: 'account_refused' });
    }, 90_000);

    it('takes a finished report that quotes the limit as a report', async () => {
      script = [
        delegate,
        { text: "Yesterday's run stopped with: You've hit your session limit · resets 3pm." },
        { text: 'parent done' },
      ];

      expect((await run()).text).toContain('parent done');
      expect(JSON.stringify(turns.at(-1)?.messages)).toContain("You've hit your session limit");
    }, 90_000);
  });

  describe('compaction', () => {
    /** Over the threshold of every window up to 1M, so an ambient CLAUDE_CODE_AUTO_COMPACT_WINDOW changes nothing. */
    const NEAR_FULL = 990_000;
    /** The CLI skips a conversation it finds too short to summarize. */
    const LONG = 'word '.repeat(3000);
    const RESTORED = [
      'Context was just compacted',
      'The greenhouse ledger lives in garden.md.',
      'mcp__greenhouse__*',
      'you have 2 destinations',
      'Run the backfill',
    ];
    const ENV = {
      NANOCLAW_TASK_LIST: '1',
      NANOCLAW_CLAUDE_MODEL: DEFAULT_OPUS_MODEL,
      NANOCLAW_OUTCOME_REPORTING: undefined,
      NANOCLAW_EFFORT_OVERRIDE: undefined,
      NANOCLAW_CONVERSATIONS_DIR: undefined,
    };
    const saved = Object.fromEntries(Object.keys(ENV).map((key) => [key, process.env[key]]));
    const setEnv = (values: Record<string, string | undefined>) => {
      for (const [key, value] of Object.entries(values)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    };
    const echo = (inputTokens?: number): StubReply => ({
      toolUse: { id: `toolu_${Math.random().toString(36).slice(2)}`, name: 'Bash', input: { command: 'echo hi' } },
      inputTokens,
    });
    const answer = (text: string, inputTokens?: number): StubReply => ({
      text: `<message to="chat-test">${text}</message>`,
      inputTokens,
    });
    const SUMMARY: StubReply = { text: '<summary>SUMMARY-MARKER, asked for in MESSAGE-1</summary>' };
    const NO_REPLY: StubReply = { text: '<internal>no reply</internal>' };
    const count = (req: MessagesRequest, text: string) => JSON.stringify(req.messages).split(text).length - 1;

    beforeEach(() => {
      closeSessionDb();
      initTestSessionDb();
      setEnv(ENV);
      getInboundDb()
        .prepare(
          `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
           VALUES ('chat-test', 'Chat Test', 'channel', 'discord', 'chan-1', NULL),
                  ('other-test', 'Other Test', 'channel', 'discord', 'chan-2', NULL)`,
        )
        .run();
      getAgentMailbox().operations.setState(
        'task_list',
        JSON.stringify({
          version: 1,
          generation: 1,
          revision: 1,
          title: 'Backfilling the orders table',
          items: [{ text: 'Run the backfill', status: 'in_progress' }],
          channelType: 'discord',
          platformId: 'chan-1',
          threadId: null,
          finished: false,
        }),
      );
    });

    afterEach(() => {
      setEnv(saved);
    });

    const chatTexts = (): string[] =>
      getUndeliveredMessages()
        .filter((m) => m.kind === 'chat')
        .map((m) => (JSON.parse(m.content) as { text: string }).text);

    /** A provider whose restore, once the poll loop registers it, reads a memory index and a service list from `home`. */
    function restoringProvider(extra: CompactionContextPart[] = []): ClaudeProvider {
      const provider = liveProvider({ ANTHROPIC_API_KEY: 'sk-ant-live-path-fake', CLAUDE_CODE_FORK_SUBAGENT: '0' });
      const paths = { index: path.join(home, 'index.md'), capabilities: path.join(home, 'capabilities.json') };
      fs.writeFileSync(paths.index, '# Index\nThe greenhouse ledger lives in garden.md.\n');
      const services = [{ name: 'Greenhouse', mcpNamespace: 'mcp__greenhouse__*', summary: 'Read the greenhouse ledger' }];
      fs.writeFileSync(paths.capabilities, JSON.stringify({ session: { agentGroupId: 'agent-a', services } }));
      const register = provider.registerCompactionContext.bind(provider);
      provider.registerCompactionContext = () => register([...extra, ...compactionRestore('claude', paths).parts]);
      return provider;
    }

    /** Sends each message once the one before it is done: a slash command is, once its summary and NO_REPLY are served. */
    async function converse(messages: string[], provider = restoringProvider()): Promise<string[]> {
      const controller = new AbortController();
      process.env.NANOCLAW_CONVERSATIONS_DIR = path.join(home, 'conversations');
      const loop = runPollLoop({
        provider,
        providerName: 'claude',
        cwd: path.join(home, 'work'),
        signal: controller.signal,
        worktreeBaseline: null,
      });
      try {
        let answered = 0;
        for (const [i, text] of messages.entries()) {
          const requests = turns.length;
          getInboundDb()
            .prepare(
              `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, content)
               VALUES (?, 'chat', ?, 'pending', 'chan-1', 'discord', ?)`,
            )
            .run(`m${i}`, new Date().toISOString(), JSON.stringify({ sender: 'Operator', text }));
          if (!text.startsWith('/')) answered++;
          const reached = () =>
            text.startsWith('/') ? turns.length > requests + 1 : chatTexts().includes(`answer ${answered}`);
          const deadline = Date.now() + 25_000;
          while (!reached()) {
            if (Date.now() > deadline) throw new Error(`${text.slice(0, 20)}: ${JSON.stringify(chatTexts())}`);
            await Bun.sleep(25);
          }
        }
        return chatTexts();
      } finally {
        controller.abort();
        await loop;
      }
    }

    it.each([
      {
        name: 'in the middle of a turn',
        replies: [echo(), echo(), echo(), echo(NEAR_FULL), SUMMARY, answer('answer 1'), answer('answer 2')],
        summaryAt: 4,
      },
      {
        name: 'between two turns',
        replies: [echo(), echo(), echo(), answer('answer 1', NEAR_FULL), SUMMARY, answer('answer 2')],
        summaryAt: 4,
      },
      {
        // It ends in an empty result, so the runner asks once whether the person is owed a reply.
        name: 'on a manual /compact',
        replies: [echo(), echo(), echo(), answer('answer 1'), SUMMARY, NO_REPLY, answer('answer 2')],
        summaryAt: 4,
        command: ['/compact'],
      },
    ])(
      'puts memory, capabilities and the task list back once when the context compacts $name, and starts no reply',
      async ({ replies, summaryAt, command = [] }) => {
        script = [...replies, answer('answer 3')];
        const answers = script.map((reply) => ('text' in reply ? /answer (\d)/.exec(reply.text)?.[1] : undefined));
        expect(await converse([`MESSAGE-1 ${LONG}`, ...command, 'MESSAGE-2', 'MESSAGE-3'])).toEqual([
          'answer 1',
          'answer 2',
          'answer 3',
        ]);

        // Each answer was asked for by its message: a restore that ran as a turn of its own would take the next one.
        expect(turns).toHaveLength(answers.length);
        for (const [i, n] of answers.entries())
          if (n) expect([n, count(turns[i], `MESSAGE-${n}`) > 0]).toEqual([n, true]);
        const [first, ...later] = turns.slice(summaryAt + 1);
        expect(count(first, 'SUMMARY-MARKER')).toBe(1);
        for (const text of RESTORED) {
          for (const req of [first, ...later]) expect([text, count(req, text)]).toEqual([text, 1]);
        }
        expect(getMemoryContextEpoch('claude')).toBe(1);
      },
      90_000,
    );

    it('puts the rest back, and still answers, when one step of the restore fails', async () => {
      const failing = () => {
        throw new Error('the store cannot be read');
      };
      script = [echo(), echo(), echo(), echo(NEAR_FULL), SUMMARY, answer('answer 1')];
      expect(await converse([`MESSAGE-1 ${LONG}`], restoringProvider([failing]))).toEqual(['answer 1']);
      for (const text of RESTORED) expect([text, count(turns.at(-1)!, text)]).toEqual([text, 1]);
    }, 90_000);

    it('leaves the main context alone when a subagent compacts', async () => {
      script = [
        {
          toolUse: {
            id: 'toolu_compacting_agent',
            name: 'Agent',
            input: {
              description: 'probe',
              prompt: `dig ${LONG}`,
              subagent_type: 'general-purpose',
              run_in_background: false,
            },
          },
        },
        echo(),
        echo(),
        echo(),
        echo(NEAR_FULL),
        SUMMARY,
        { text: 'CHILD-REPLY' },
        answer('answer 1'),
      ];
      expect(await converse(['delegate'])).toEqual(['answer 1']);

      expect(turns.filter((t) => count(t, 'SUMMARY-MARKER') > 0)).toHaveLength(1);
      expect(turns.filter((t) => count(t, 'Context was just compacted') > 0)).toEqual([]);
      expect(getMemoryContextEpoch('claude')).toBe(0);
    }, 90_000);
  });

  // The spawn env sets CLAUDE_CODE_SUBAGENT_MODEL as a fleet default; it is only safe while the CLI ranks it below a
  // model the Agent call names and below an agent definition's `model`, `inherit` included.
  describe('subagent model precedence', () => {
    const MAIN = 'claude-fable-5-2[1m]';
    const SUBAGENT_DEFAULT = DEFAULT_OPUS_MODEL;
    const cases: Array<{ name: string; agentInput: Record<string, unknown>; env: boolean; want: string }> = [
      {
        name: 'an unnamed model takes the env default',
        agentInput: { subagent_type: 'general-purpose' },
        env: true,
        want: DEFAULT_OPUS_MODEL.replace('[1m]', ''),
      },
      {
        name: 'without the env an unnamed model inherits the main model',
        agentInput: { subagent_type: 'general-purpose' },
        env: false,
        want: 'claude-fable-5-2',
      },
      {
        name: 'a definition model beats the env default',
        agentInput: { subagent_type: 'probe-haiku' },
        env: true,
        want: 'claude-haiku-5-5',
      },
      {
        name: 'a definition `inherit` beats the env default',
        agentInput: { subagent_type: 'probe-inherit' },
        env: true,
        want: 'claude-fable-5-2',
      },
      {
        name: 'a model named on the Agent call beats the env default',
        agentInput: { subagent_type: 'general-purpose', model: 'sonnet' },
        env: true,
        want: DEFAULT_SONNET_MODEL,
      },
    ];
    for (const c of cases) {
      it(
        c.name,
        async () => {
          home ||= fs.mkdtempSync(path.join(os.tmpdir(), 'claude-live-path-'));
          allowWritesTo(home);
          const agents = path.join(home, 'work', '.claude', 'agents');
          fs.mkdirSync(agents, { recursive: true });
          for (const m of ['haiku', 'inherit']) {
            fs.writeFileSync(
              path.join(agents, `probe-${m}.md`),
              `---\nname: probe-${m}\ndescription: probe\nmodel: ${m}\n---\nSUBAGENT-PROBE-MARKER\n`,
            );
          }
          script = [
            {
              toolUse: {
                id: 'toolu_agent_1',
                name: 'Agent',
                // Subagents run in the background by default from 2.1.353; a foreground run keeps the replies in order.
                input: {
                  description: 'probe',
                  prompt: 'SUBAGENT-TASK-MARKER',
                  run_in_background: false,
                  ...c.agentInput,
                },
              },
            },
            { text: 'sub done' },
            { text: 'main done' },
          ];
          const provider = liveProvider({
            ANTHROPIC_API_KEY: 'sk-ant-live-path-fake',
            ANTHROPIC_DEFAULT_OPUS_MODEL: SUBAGENT_DEFAULT,
            ANTHROPIC_DEFAULT_SONNET_MODEL: DEFAULT_SONNET_MODEL,
            ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-5-5',
            ANTHROPIC_DEFAULT_FABLE_MODEL: MAIN,
            CLAUDE_CODE_FORK_SUBAGENT: '0',
            ...(c.env ? { CLAUDE_CODE_SUBAGENT_MODEL: SUBAGENT_DEFAULT } : {}),
          });
          const result = await runTurn({ prompt: 'delegate', model: MAIN }, provider);

          expect(result.text).toContain('main done');
          const sub = turns.filter(
            (t) =>
              JSON.stringify(t.messages).includes('SUBAGENT-TASK-MARKER') &&
              !JSON.stringify(t.messages).includes('toolu_agent_1'),
          );
          expect(sub).toHaveLength(1);
          expect(sub[0].model).toBe(c.want);
          expect(turns[0].model).toBe('claude-fable-5-2');
        },
        90_000,
      );
    }
  });
});
