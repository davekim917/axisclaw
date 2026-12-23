import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getInboundDb } from './mailbox/sqlite/connection.js';
import { closeSessionDb, initTestSessionDb } from './modules/mailbox/testing.js';
import { getUndeliveredMessages } from './db/messages-out.js';
import { getPendingMessages } from './db/messages-in.js';
import type { MessageInRow } from './db/messages-in.js';
import { MockProvider } from './providers/mock.js';
import { runPollLoop } from './poll-loop.js';
import { setContinuation } from './db/session-state.js';
import { _setCurlForTesting, isUploadTraceCommand, uploadTrace } from './upload-trace.js';

// uploadTrace() shells out to curl against huggingface.co, and inside an agent
// container the OneCLI proxy makes that call credentialed (#1086). Answer every
// call with the gateway's "not signed in" 401 instead, and record the URLs.
const curlCalls: string[][] = [];
const refuseSignIn = (args: string[]) => {
  curlCalls.push(args);
  return { ok: true, out: '{"error":"unauthorized"}\n401' };
};
beforeAll(() => _setCurlForTesting(refuseSignIn));
afterAll(() => _setCurlForTesting());

beforeEach(() => {
  initTestSessionDb();
});

afterEach(() => {
  closeSessionDb();
});

describe('isUploadTraceCommand', () => {
  const make = (text: unknown) => ({ kind: 'chat', trigger: 1, content: JSON.stringify({ text }) }) as MessageInRow;

  it('matches /upload-trace (case-insensitive, with args)', () => {
    expect(isUploadTraceCommand(make('/upload-trace'))).toBe(true);
    expect(isUploadTraceCommand(make('/UPLOAD-TRACE'))).toBe(true);
    expect(isUploadTraceCommand(make('  /upload-trace now '))).toBe(true);
  });

  it('does not match other text or commands', () => {
    expect(isUploadTraceCommand(make('hello'))).toBe(false);
    expect(isUploadTraceCommand(make('/upload'))).toBe(false);
    expect(isUploadTraceCommand(make('/upload-trace-extra'))).toBe(false);
    expect(isUploadTraceCommand(make('/clear'))).toBe(false);
    expect(isUploadTraceCommand({ kind: 'chat', trigger: 1, content: 'not json' } as MessageInRow)).toBe(false);
  });
});

describe('poll loop — /upload-trace command', () => {
  it('handles the command in the runner, writes a status, skips query', async () => {
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, content)
         VALUES ('m-upload-trace', 'chat', datetime('now'), 'pending', 'chan-1', 'discord', ?)`,
      )
      .run(JSON.stringify({ text: '/upload-trace' }));

    // If the provider were ever queried it would emit this — asserting its
    // absence proves the runner intercepted /upload-trace instead of the LLM.
    const provider = new MockProvider({}, () => '<message to="discord-test">should not run</message>');
    const controller = new AbortController();
    const loopPromise = runPollLoopWithTimeout(provider, controller.signal, 5000);

    // Wait for the ack, not just the status row: writeMessageOut is awaited
    // now (upstream's mailbox contract), so the outbound row lands one tick
    // before markCompleted rather than in the same synchronous block.
    await waitFor(() => getUndeliveredMessages().length > 0 && getPendingMessages().length === 0, 5000);
    controller.abort();

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    // A status line from uploadTrace() — never the provider's reply.
    const text = JSON.parse(out[0].content).text as string;
    expect(text.length).toBeGreaterThan(0);
    expect(text).not.toBe('should not run');
    // Which status depends on whether this HOME holds a transcript; either way
    // the only curl call was the faked whoami, and it stopped at the 401.
    if (curlCalls.length > 0) {
      expect(curlCalls).toHaveLength(1);
      expect(curlCalls[0]).toContain('https://huggingface.co/api/whoami-v2');
      expect(text).toStartWith("Can't upload");
    } else {
      expect(text).toBe('No transcript to upload for this session yet.');
    }

    // Command message was completed (not left pending).
    expect(getPendingMessages()).toHaveLength(0);

    await loopPromise.catch(() => {});
  });
});

describe('/upload-trace: which transcript, and what a failed sign-in check says', () => {
  const saved = { HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  let home: string;

  function transcript(project: string, sessionId: string, modifiedMinutesAgo: number): void {
    const dir = path.join(home, '.claude', 'projects', project);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${sessionId}.jsonl`);
    fs.writeFileSync(file, JSON.stringify({ sessionId }));
    const at = new Date(Date.now() - modifiedMinutesAgo * 60_000);
    fs.utimesSync(file, at, at);
  }

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-trace-'));
    process.env.HOME = home;
    delete process.env.CLAUDE_CONFIG_DIR;
    curlCalls.length = 0;
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
    _setCurlForTesting(refuseSignIn);
  });

  async function runCommand(providerName = 'claude'): Promise<string> {
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, content)
         VALUES ('m-upload', 'chat', '2026-01-05T12:00:00.000Z', 'pending', 'chan-1', 'discord', '{"text":"/upload-trace"}')`,
      )
      .run();
    const controller = new AbortController();
    const loop = runPollLoopWithTimeout(new MockProvider({}, () => ''), controller.signal, 5000, providerName);
    await waitFor(() => getUndeliveredMessages().length > 0 && getPendingMessages().length === 0, 5000);
    controller.abort();
    await loop.catch(() => {});
    return JSON.parse(getUndeliveredMessages()[0].content).text as string;
  }

  it("uploads this session's transcript when another session's is newer", async () => {
    transcript('-workspace-agent', 'own-session', 30);
    transcript('-workspace-worktrees-harbor', 'other-session', 0);
    setContinuation('claude', 'own-session');
    const uploads: string[] = [];
    _setCurlForTesting((_args, input) => {
      if (input !== undefined) uploads.push(input);
      return { ok: true, out: '{"name":"rae"}\n200' };
    });

    expect(await runCommand()).toEndWith('/sessions/own-session.jsonl');

    expect(uploads).toHaveLength(1);
    const { value } = JSON.parse(uploads[0].split('\n')[1]) as { value: { path: string; content: string } };
    expect(value.path).toBe('sessions/own-session.jsonl');
    expect(atob(value.content)).toBe('{"sessionId":"own-session"}');
  });

  it("says so and sends nothing when this session's own transcript is missing", async () => {
    transcript('-workspace-worktrees-harbor', 'other-session', 0);
    setContinuation('claude', 'own-session');

    expect(await runCommand()).toBe('No transcript to upload for this session yet.');
    expect(curlCalls).toEqual([]);
  });

  it('has none for another provider, also when it carries an old Claude id', async () => {
    transcript('-workspace-agent', 'own-session', 0);
    setContinuation('codex', 'own-session');

    expect(await runCommand('codex')).toBe('No transcript to upload for this session yet.');
    expect(curlCalls).toEqual([]);
  });

  const projectFile = (project: string, name: string) => path.join(home, '.claude', 'projects', project, name);
  const NONE = 'No transcript to upload for this session yet.';
  const UNREADABLE = "Can't upload — this session's transcript could not be read. Nothing was sent.";
  it.each([
    [
      'two files carry its name',
      'own-session',
      NONE,
      () => {
        transcript('-workspace-agent', 'own-session', 0);
        transcript('-workspace-worktrees-harbor', 'own-session', 0);
      },
    ],
    [
      'its id is a path',
      '../-workspace-worktrees-harbor/other-session',
      NONE,
      () => {
        transcript('-workspace-worktrees-harbor', 'other-session', 0);
      },
    ],
    [
      'its file is a link to another',
      'own-session',
      UNREADABLE,
      () => {
        transcript('-workspace-worktrees-harbor', 'other-session', 0);
        fs.mkdirSync(projectFile('-workspace-agent', ''), { recursive: true });
        const target = projectFile('-workspace-worktrees-harbor', 'other-session.jsonl');
        fs.symlinkSync(target, projectFile('-workspace-agent', 'own-session.jsonl'));
      },
    ],
    [
      'its project folder is a link',
      'own-session',
      UNREADABLE,
      () => {
        transcript('../elsewhere', 'own-session', 0);
        fs.mkdirSync(projectFile('', ''), { recursive: true });
        fs.symlinkSync(path.join(home, '.claude', 'elsewhere'), projectFile('-workspace-agent', ''));
      },
    ],
    [
      'its file is a folder',
      'own-session',
      UNREADABLE,
      () => {
        fs.mkdirSync(projectFile('-workspace-agent', 'own-session.jsonl'), { recursive: true });
      },
    ],
  ])('sends nothing and finishes the command when %s', async (_what, sessionId, says, arrange) => {
    arrange();
    setContinuation('claude', sessionId);

    expect(await runCommand()).toBe(says);
    expect(curlCalls).toEqual([]);
  });

  it.each([
    ['a 401', '{"error":"unauthorized"}\n401', "refused this agent's sign-in (HTTP 401)"],
    ['a 403', 'forbidden\n403', "refused this agent's sign-in (HTTP 403)"],
    [
      'a key nobody stored',
      '{"secret_url":"https://vault.example/new?host=huggingface.co"}\n401',
      'no Hugging Face key is stored for this agent. Ask me to set one up',
    ],
    [
      'a key this agent may not use',
      '{"manage_url":"https://vault.example/agents/7"}\n403',
      'a Hugging Face key is stored, but this agent is not allowed to use it',
    ],
    ['an app nobody connected', '{"connect_url":"https://connect.example/hf"}\n401', '\nhttps://connect.example/hf\n'],
    ['a 503', 'busy\n503', 'Hugging Face answered HTTP 503'],
    ['a 429', 'slow down\n429', 'Hugging Face answered HTTP 429'],
    ['no connection', '\n000', 'Hugging Face could not be reached'],
    ['no curl', '', 'Hugging Face could not be reached'],
  ])('%s is told as what it is', (_what, out, says) => {
    transcript('-workspace-agent', 'own-session', 0);
    _setCurlForTesting(() => ({ ok: true, out }));

    const text = uploadTrace('own-session');

    expect(text).toContain(says);
    expect(text).not.toContain('vault.example');
    expect(text.includes('Try /upload-trace again in a few minutes')).toBe(!/40[13]$/.test(out));
  });
});

async function runPollLoopWithTimeout(
  provider: MockProvider,
  signal: AbortSignal,
  timeoutMs: number,
  providerName = 'mock',
): Promise<void> {
  return Promise.race([
    // The signal must reach the LOOP, not just the race below — without it the
    // loop survives the test as a zombie poller on the shared connection and
    // steals other files' pending rows (found 2026-08-17: it deterministically
    // starved poll-loop.test.ts's merge-scenario tests 30s each).
    runPollLoop({ provider, providerName, cwd: '/tmp', signal }),
    new Promise<void>((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')));
    }),
    new Promise<void>((_, reject) => setTimeout(() => reject(new Error('timeout')), timeoutMs)),
  ]);
}

async function waitFor(condition: () => boolean, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
