import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';

import { getUndeliveredMessages } from '../db/messages-out.js';
import { getCredentialRefusals } from '../modules/mailbox/session-state.js';
import { initTestSessionDb } from '../modules/mailbox/testing.js';
import { activeCredentialRing } from '../providers/claude-credential-ring.js';
import { ClaudeProvider } from '../providers/claude.js';
import { allowSubprocess } from '../test-hermeticity.js';
import { claudeCyclePlan, runClaudeCycle } from './claude-cycle.js';
import { requestNextAccount, type NextAccountRequest } from './claude-account-client.js';
import { startClaudeAccountService } from './claude-account-service.js';

allowSubprocess(['claude-fake']);

const RING = { CLAUDE_CODE_OAUTH_TOKEN: 'dead', CLAUDE_CODE_OAUTH_TOKEN_2: 'healthy', PATH: process.env.PATH };
const ZERO = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
const REVOKED_TEXT = 'Failed to authenticate: OAuth token revoked.';
const refused = { type: 'result', is_error: true, api_error_status: 401, result: REVOKED_TEXT, usage: ZERO };
const limitedMidRun = {
  type: 'result',
  is_error: true,
  api_error_status: 429,
  result: "You've hit your session limit",
  usage: { ...ZERO, input_tokens: 900, output_tokens: 300 },
};
const HOUR_MS = 60 * 60_000;
/** On the second: the API gives a reset in whole seconds. */
const RESET_MS = Math.ceil((Date.now() + 3 * HOUR_MS) / 1000) * 1000;
const limited = [
  {
    type: 'rate_limit_event',
    rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: RESET_MS / 1000 },
  },
  { ...refused, api_error_status: 429, result: "You've hit your 5-hour limit" },
];
/** The same limit, met by a run that had already worked. */
const limitedAfterWork = [limited[0], { ...limitedMidRun, result: "You've hit your 5-hour limit" }];
const fingerprint = (token: string) => createHash('sha256').update(token).digest('hex');
const success = { type: 'result', is_error: false, result: 'done', usage: { ...ZERO, input_tokens: 9 } };

const dirs: string[] = [];
beforeEach(() => {
  initTestSessionDb();
});
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A CLI that records each call, prints a stream line, then answers by which token it was handed. */
function fakeCli(badResult: unknown = refused, paddingBytes = 0, badExit = 1) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-cycle-'));
  dirs.push(dir);
  const calls = path.join(dir, 'calls');
  const cli = path.join(dir, 'claude-fake');
  fs.writeFileSync(
    cli,
    `#!${process.execPath}
import fs from 'node:fs';
const stdin = Buffer.from(await Bun.stdin.bytes()).toString('base64');
const token = process.env.ANTHROPIC_API_KEY ?? process.env.CLAUDE_CODE_OAUTH_TOKEN;
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ token, argv: process.argv.slice(2), stdin, credentials: Object.keys(process.env).filter((name) => /^(ANTHROPIC_API_KEY|CLAUDE_CODE_OAUTH_TOKEN)/.test(name)), nonessential: process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC ?? null }) + '\\n');
const good = token === 'healthy';
for (const part of ['signed in with ' + token.slice(0, 3), token.slice(3) + '\\nand no newline']) {
  await Bun.write(Bun.stderr, part);
  await Bun.sleep(20);
}
if (process.argv.some((arg) => arg.includes('stream-json'))) console.log(JSON.stringify({ type: 'system', subtype: 'init', from: token }));
if (${paddingBytes}) await Bun.write(Bun.stdout, 'x'.repeat(${paddingBytes}) + '\\n');
for (const record of [good ? ${JSON.stringify(success)} : ${JSON.stringify(badResult)}].flat()) console.log(JSON.stringify(record));
process.exit(good ? 0 : ${badExit});
`,
    { mode: 0o700 },
  );
  return {
    executable: cli,
    started: () => fs.existsSync(calls),
    calls: () =>
      fs
        .readFileSync(calls, 'utf8')
        .trim()
        .split('\n')
        .map(
          (line) =>
            JSON.parse(line) as {
              token: string;
              argv: string[];
              stdin: string;
              credentials: string[];
              nonessential: string | null;
            },
        ),
  };
}

/** `env` is the runner's; the calling shell's is `shellEnv`. */
async function run(
  argv: string[],
  executable: string,
  env: NodeJS.ProcessEnv = RING,
  stdin = Buffer.from('prompt'),
  shellEnv = env,
) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  stdout.on('data', (chunk: Buffer) => out.push(chunk));
  stderr.on('data', (chunk: Buffer) => err.push(chunk));
  const plan = claudeCyclePlan(argv);
  if (!plan) throw new Error('not a cycling call');
  const runner = await startClaudeAccountService(activeCredentialRing(env));
  const code = await runClaudeCycle(plan, {
    nextAccount: (request) => requestNextAccount(runner.socketPath, request),
    env: shellEnv,
    executable,
    stdin: Readable.from([stdin]),
    stdout,
    stderr,
  }).finally(() => runner.stop());
  return { code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') };
}

describe('claude -p across the ring', () => {
  it('prints one result in text mode and replays stdin byte for byte', async () => {
    const { executable, calls } = fakeCli();
    const prompt = Buffer.concat([Buffer.from('review\n日本語\n'), Buffer.from([0, 255])]);

    const result = await run(['-p', 'hi'], executable, RING, prompt);

    expect(result).toMatchObject({ code: 0, stdout: 'done\n' });
    expect(calls().map((c) => c.token)).toEqual(['dead', 'healthy']);
    expect(calls().map((c) => c.stdin)).toEqual(Array(2).fill(prompt.toString('base64')));
    expect(calls().map((c) => c.nonessential)).toEqual(['1', '1']);
  });

  it('runs an explicit text call as stream-json so a refusal can be read', async () => {
    const { executable, calls } = fakeCli();

    const result = await run(['-p', 'hi', '--output-format', 'text'], executable);

    expect(result).toMatchObject({ code: 0, stdout: 'done\n' });
    expect(calls()[0].argv.filter((arg) => /^(text|json|stream-json)$/.test(arg))).toEqual(['stream-json']);
  });

  it('keeps a refused attempt out of json output', async () => {
    const { executable } = fakeCli();

    const { stdout } = await run(['-p', 'hi', '--output-format', 'json'], executable);

    expect(JSON.parse(stdout)).toEqual(success);
  });

  it('keeps a refused attempt out of stream-json output', async () => {
    const { executable } = fakeCli();

    const { stdout } = await run(['-p', 'hi', '--output-format=stream-json'], executable);

    expect(stdout).toContain('"from":"healthy"');
    expect(stdout).not.toContain('"from":"dead"');
    expect(stdout.trim().split('\n')).toHaveLength(2);
  });

  it('names the slots it moved between and never a token', async () => {
    const { executable } = fakeCli();

    const { stderr } = await run(['-p', 'hi'], executable);

    expect(stderr).toContain('CLAUDE_CODE_OAUTH_TOKEN_2');
    expect(stderr).toContain('signed in with [redacted]\nand no newline');
    expect(stderr).not.toContain('healthy');
    expect(stderr).not.toContain('dead');
  });

  it('takes the token out of the sentence that goes to the host', async () => {
    const { executable } = fakeCli({ ...refused, api_error_status: 402, result: 'No payment method for dead.' });

    await run(['-p', 'hi'], executable);

    const [report] = getUndeliveredMessages().map((row) => JSON.parse(row.content) as { refusal: string });
    expect(report.refusal).toBe('No payment method for [redacted].');
  });

  it('stops holding a run that has clearly started, and does not retry it', async () => {
    const { executable, calls } = fakeCli(refused, 2 * 1024 * 1024);

    const { code, stdout } = await run(['-p', 'hi', '--output-format', 'stream-json'], executable);

    expect(code).toBe(1);
    expect(stdout.length).toBeGreaterThan(2 * 1024 * 1024);
    expect(calls()).toHaveLength(1);
  });

  it('never replays a run that reached inference', async () => {
    const { executable, calls } = fakeCli(limitedMidRun);

    const result = await run(['-p', 'hi'], executable);

    expect(result).toMatchObject({ code: 1, stdout: "You've hit your session limit\n" });
    expect(calls()).toHaveLength(1);
  });

  it('ends with the last refusal when every slot is refused', async () => {
    const { executable, calls } = fakeCli();
    const env = { ...RING, CLAUDE_CODE_OAUTH_TOKEN_2: 'also-dead', CLAUDE_CODE_OAUTH_TOKEN_3: 'dead-too' };

    const result = await run(['-p', 'hi'], executable, env);

    expect(result).toMatchObject({ code: 1, stdout: `${REVOKED_TEXT}\n` });
    expect(calls().map((c) => c.token)).toEqual(['dead', 'also-dead', 'dead-too']);
  });
});

describe('the account the runner names', () => {
  it('follows the numbers of the slots, each account once, and hands every attempt the same call', async () => {
    const { executable, calls } = fakeCli();
    const env = {
      PATH: process.env.PATH,
      CLAUDE_CODE_OAUTH_TOKEN: 'first',
      CLAUDE_CODE_OAUTH_TOKEN_10: 'last',
      CLAUDE_CODE_OAUTH_TOKEN_2: 'second',
      CLAUDE_CODE_OAUTH_TOKEN_3: 'first',
    };
    const review = ['-p', '--model', 'opus', '--tools', '', '--json-schema', '{"type":"object"}'];

    await run([...review, '--output-format', 'json'], executable, env);

    expect(calls().map((c) => c.token)).toEqual(['first', 'second', 'last']);
    const asGiven = review.filter((arg) => arg !== '-p');
    for (const { argv } of calls()) expect(argv.slice(-asGiven.length)).toEqual(asGiven);
  });

  it('keeps to API keys where one is set, and lets none of them rest', async () => {
    const { executable, calls } = fakeCli();
    const env = { ...RING, ANTHROPIC_API_KEY: 'limited', ANTHROPIC_API_KEY_2: 'healthy' };

    await run(['-p', 'hi'], executable, env);

    expect(calls().map((c) => [c.token, c.credentials])).toEqual([
      ['limited', ['ANTHROPIC_API_KEY']],
      ['healthy', ['ANTHROPIC_API_KEY']],
    ]);
    expect(getCredentialRefusals('claude')).toEqual({});
  });

  it('is never "none" when the runner cannot answer', async () => {
    const answer = (socketPath: string, request: NextAccountRequest) =>
      requestNextAccount(socketPath, request).then(JSON.stringify, String);
    const service = await startClaudeAccountService(activeCredentialRing(RING));
    try {
      await requestNextAccount(service.socketPath, { tried: [] });
      const tried = [fingerprint('dead')];
      for (const malformed of [
        { tried: 'dead' },
        { tried, refusal: ['quota'] },
        { tried, refusal: {} },
        { tried, refusal: { classification: 'tired' } },
        { tried: [fingerprint('healthy')], refusal: { classification: 'quota' } },
      ]) {
        const request = malformed as unknown as NextAccountRequest;
        expect(await answer(service.socketPath, request)).toContain('did not name an account');
      }
      expect(getCredentialRefusals('claude')).toEqual({});
      expect(getUndeliveredMessages()).toEqual([]);
    } finally {
      await service.stop();
    }
    expect(await answer(service.socketPath, { tried: [] })).toContain('did not name an account');
  });
});

describe('a runner that does not answer', () => {
  const account = { name: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'dead', envName: 'CLAUDE_CODE_OAUTH_TOKEN' };
  /** Answers each lookup with the next of `replies`, and leaves the caller waiting where there is none. */
  async function withRunner<T>(replies: unknown[], use: (socketPath: string, asked: () => number) => Promise<T>) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-cycle-'));
    dirs.push(dir);
    let asked = 0;
    const server = net.createServer((socket) => {
      socket.once('data', () => {
        const reply = replies[asked++];
        if (reply !== undefined) socket.end(JSON.stringify(reply));
      });
    });
    const socketPath = path.join(dir, 'stub.sock');
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      return await use(socketPath, () => asked);
    } finally {
      server.close();
    }
  }
  const cycle = (socketPath: string, executable: string, waitMs?: number) =>
    runClaudeCycle(claudeCyclePlan(['-p', 'hi'])!, {
      nextAccount: (request, stop) => requestNextAccount(socketPath, request, stop, waitMs),
      env: { PATH: process.env.PATH },
      executable,
      stdin: Readable.from([Buffer.from('prompt')]),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });

  it.each([
    ['nothing in it', {}],
    ['half an account', { account: { name: account.name, value: account.value } }],
    ['another kind of login', { account: { ...account, envName: 'OPENAI_API_KEY' } }],
    ['a token that is no text', { account: { ...account, value: true } }],
    ['a name that is no text', { account: { ...account, name: 7 } }],
  ])('starts no CLI on an answer with %s', async (_name, reply) => {
    const { executable, started } = fakeCli();
    await withRunner([reply], (socketPath) =>
      expect(cycle(socketPath, executable)).rejects.toThrow('did not name an account'),
    );
    expect(started()).toBe(false);
  });

  it('gives up after a while, on the first lookup and on the next', async () => {
    for (const replies of [[], [{ account }]]) {
      const { executable, started } = fakeCli();
      await withRunner(replies, (socketPath) =>
        expect(cycle(socketPath, executable, 200)).rejects.toThrow('did not name an account'),
      );
      expect(started()).toBe(replies.length > 0);
    }
  });

  it.each([
    ['SIGTERM', 143, 'its first account', [], refused],
    ['SIGINT', 130, 'the next account', [{ account }], refused],
    ['SIGTERM', 143, 'its report about a run that worked', [{ account }], limitedAfterWork],
    ['SIGINT', 130, 'its report about a run that worked', [{ account }], limitedAfterWork],
  ] as const)('ends at a %s with %i while it waits for %s', async (signal, code, _what, replies, result) => {
    const { executable, calls, started } = fakeCli(result);
    await withRunner([...replies], async (socketPath, asked) => {
      const run = cycle(socketPath, executable);
      while (asked() <= replies.length) await Bun.sleep(5);
      process.emit(signal);
      expect(await run).toBe(code);
    });
    expect(started() ? calls().length : 0).toBe(replies.length);
  });
});

describe('a run that fails for another reason', () => {
  it('keeps its output and exit code, on one account', async () => {
    const { executable, calls } = fakeCli({ note: 'bad configuration' });

    const result = await run(['-p', 'hi', '--output-format', 'stream-json'], executable);

    expect(result.code).toBe(1);
    expect(result.stdout).toContain('bad configuration');
    expect(calls()).toHaveLength(1);
  });

  it('is a failure to the shell too when the CLI exits 0', async () => {
    const { executable } = fakeCli({ ...limitedMidRun }, 0, 0);
    expect((await run(['-p', 'hi'], executable)).code).toBe(1);
  });

  it('reports a CLI that does not start', async () => {
    expect((await run(['-p', 'hi'], '/nonexistent/claude-fake')).code).toBe(127);
  });
});

describe('one memory of the accounts, for the runner and for headless runs', () => {
  it('leaves an account that hit its limit alone until the reset, and tells the host', async () => {
    const { executable, calls } = fakeCli(limited);

    await run(['-p', 'hi'], executable);
    await run(['-p', 'hi'], executable);

    expect(calls().map((c) => c.token)).toEqual(['dead', 'healthy', 'healthy']);
    const resetAt = new Date(RESET_MS).toISOString();
    expect(getCredentialRefusals('claude')).toEqual({ [fingerprint('dead')]: resetAt });
    const reports = getUndeliveredMessages().map((row) => JSON.parse(row.content) as unknown);
    expect(reports).toEqual([
      {
        action: 'claude_account_exhausted',
        slot: 'CLAUDE_CODE_OAUTH_TOKEN',
        fingerprint: fingerprint('dead'),
        resetAt,
      },
    ]);
  });

  it.each([
    ['held to its end', ['-p', 'hi'], 0],
    ['long passed on', ['-p', 'hi', '--output-format', 'stream-json'], 2 * 1024 * 1024],
  ])(
    'reports the account a working run spent, whose output was %s, and does not repeat the run',
    async (_name, argv, padding) => {
      const { executable, calls } = fakeCli(limitedAfterWork, padding);

      expect((await run(argv, executable)).code).toBe(1);

      expect(calls().map((c) => c.token)).toEqual(['dead']);
      expect(getUndeliveredMessages().map((row) => JSON.parse(row.content) as unknown)).toMatchObject([
        {
          action: 'claude_account_exhausted',
          fingerprint: fingerprint('dead'),
          resetAt: new Date(RESET_MS).toISOString(),
        },
      ]);
      await run(['-p', 'hi'], executable);
      expect(calls().map((c) => c.token)).toEqual(['dead', 'healthy']);
    },
  );

  it("moves the session past an account that a headless run spent while the session's own still served", async () => {
    const env = { CLAUDE_CODE_OAUTH_TOKEN: 'a', CLAUDE_CODE_OAUTH_TOKEN_2: 'b', CLAUDE_CODE_OAUTH_TOKEN_3: 'c' };
    const session = new ClaudeProvider({ env });
    const service = await startClaudeAccountService(activeCredentialRing(env));
    const saved = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    try {
      const tried = [fingerprint('a')];
      expect((await requestNextAccount(service.socketPath, { tried }))?.value).toBe('b');
      tried.push(fingerprint('b'));
      await requestNextAccount(service.socketPath, { tried, refusal: { classification: 'rate_limit' } });

      const refuse = () => session.rotateApiKey(new Error('upstream refused the turn')).slot;
      expect([refuse(), refuse(), refuse()]).toEqual([
        'CLAUDE_CODE_OAUTH_TOKEN_3',
        'CLAUDE_CODE_OAUTH_TOKEN_2',
        undefined,
      ]);
    } finally {
      await service.stop();
      if (saved === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      else process.env.CLAUDE_CODE_OAUTH_TOKEN = saved;
    }
  });

  it('starts a headless run past the account that refused the session itself', async () => {
    const { executable, calls } = fakeCli();
    const session = new ClaudeProvider({ env: RING });
    const saved = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    try {
      session.resetRotationCycle();
      session.rotateApiKey(new Error('upstream refused the turn'));
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      else process.env.CLAUDE_CODE_OAUTH_TOKEN = saved;
    }

    await run(['-p', 'hi'], executable);

    expect(calls().map((c) => c.token)).toEqual(['healthy']);
  });

  it('signs in from the shell of a Claude session, which has no primary token, and passes on one token only', async () => {
    const { executable, calls } = fakeCli();
    const shell = { PATH: process.env.PATH, CLAUDE_CODE_OAUTH_TOKEN_2: 'healthy' };

    const result = await run(['-p', 'hi'], executable, RING, undefined, shell);

    expect(result).toMatchObject({ code: 0, stdout: 'done\n' });
    expect(calls().map((c) => c.token)).toEqual(['dead', 'healthy']);
    expect(calls().map((c) => c.credentials)).toEqual(Array(2).fill(['CLAUDE_CODE_OAUTH_TOKEN']));
  });

  it('leaves the CLI its own login where the runner has no account', async () => {
    const { executable, calls } = fakeCli();
    const env = { PATH: process.env.PATH, ANTHROPIC_API_KEY: 'placeholder' };

    await run(['-p', 'hi'], executable, env);

    expect(calls().map((c) => c.credentials)).toEqual([['ANTHROPIC_API_KEY']]);
  });
});

describe('which calls cycle', () => {
  it.each([
    ['a print call', ['-p', 'hi'], true],
    ['--print', ['--print', 'hi'], true],
    ['an interactive or tooling call', ['--version'], false],
    ['the stream protocol', ['--print', '--input-format', 'stream-json'], false],
    ['the stream protocol in one word', ['--print', '--input-format=stream-json'], false],
    ['a prompt that names the stream protocol', ['-p', 'Explain --input-format stream-json here'], true],
    ['text input by name', ['-p', '--input-format', 'text', 'hi'], true],
    ['a format it cannot read', ['-p', '--output-format', 'xml'], false],
  ])('%s', (_name, argv, eligible) => {
    expect(claudeCyclePlan(argv) !== null).toBe(eligible);
  });
});
