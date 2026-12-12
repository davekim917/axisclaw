import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { _resetConfig, _setConfigForTest } from './config.js';
import { getInboundDb } from './mailbox/sqlite/connection.js';
import { closeSessionDb, initTestSessionDb } from './modules/mailbox/testing.js';
import { getContinuation, setContinuation } from './db/session-state.js';
import { MEMORY_SESSION_HOOK } from './memory/session-hook.js';
import { getUndeliveredMessages } from './db/messages-out.js';
import { _setSdkQueryForTesting, ClaudeProvider } from './providers/claude.js';
import { OpenCodeProvider, type OpenCodeRuntimeDeps, type OpenCodeRuntimeHandle } from './providers/opencode.js';
import type { AgentProvider, AgentQuery, QueryInput } from './providers/types.js';
import { ProviderEventError, runPollLoop } from './poll-loop.js';

const CRASH = 'Claude Code process exited with code 134. stderr: Claude configuration file not found';

beforeEach(() => {
  initTestSessionDb();
  _setConfigForTest({ provider: 'claude', providerFallback: { provider: 'codex' } });
  getInboundDb()
    .prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES ('discord-test', 'Discord Test', 'channel', 'discord', 'chan-1', NULL)`,
    )
    .run();
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, thread_id, content)
       VALUES ('m1', 'chat', ?, 'pending', 'chan-1', 'discord', 'thread-1', ?)`,
    )
    .run(new Date().toISOString(), JSON.stringify({ sender: 'Operator', text: 'go' }));
});

afterEach(() => {
  _resetConfig();
  closeSessionDb();
});

class CrashingProvider implements AgentProvider {
  readonly supportsNativeSlashCommands = false;
  readonly prompts: string[] = [];

  constructor(private readonly crashes: number) {}

  registerMemorySessionHook(): void {}
  isSessionInvalid(): boolean {
    return false;
  }
  isLocalProcessCrash(err: unknown): boolean {
    return err instanceof Error && err.message === CRASH;
  }

  query(input: QueryInput): AgentQuery {
    this.prompts.push(input.prompt);
    const crash = this.prompts.length <= this.crashes;
    const events = {
      async *[Symbol.asyncIterator]() {
        if (crash) throw new Error(CRASH);
        yield { type: 'init', continuation: 'mock-session-1' } as const;
        yield { type: 'result', text: '<message to="discord-test">answered</message>' } as const;
      },
    };
    return { resolvedModel: 'mock', push() {}, end() {}, events, abort() {} } as AgentQuery;
  }
}

function outRows(): Array<{ kind: string; content: string }> {
  return getUndeliveredMessages().map((m) => ({ kind: m.kind, content: m.content }));
}

function actions(): Array<string | undefined> {
  return outRows()
    .filter((r) => r.kind === 'system')
    .map((r) => (JSON.parse(r.content) as { action?: string }).action);
}

async function runUntil(provider: AgentProvider, predicate: () => boolean, providerName = 'claude'): Promise<void> {
  const controller = new AbortController();
  const loop = Promise.race([
    runPollLoop({ provider, providerName, cwd: '/tmp', signal: controller.signal }),
    new Promise((resolve) => setTimeout(resolve, 10_000)),
  ]);
  const deadline = Date.now() + 8000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out; rows were ${JSON.stringify(outRows())}`);
    await new Promise((r) => setTimeout(r, 25));
  }
  controller.abort();
  await loop.catch(() => {});
}

describe('a crashed provider process does not spend the provider', () => {
  it('replays the batch once on a fresh process with retry provenance and answers', async () => {
    const provider = new CrashingProvider(1);
    await runUntil(provider, () => outRows().some((r) => r.content.includes('answered')));

    expect(provider.prompts).toHaveLength(2);
    expect(provider.prompts[1]).toContain('<runner-retry-provenance>');
    expect(actions()).not.toContain('provider_unavailable');
  });

  it('surfaces a crash that survives the replay as an error, never as a provider outage', async () => {
    const provider = new CrashingProvider(2);
    await runUntil(provider, () =>
      outRows().some((r) => r.kind === 'chat' && r.content.includes('exited with code 134')),
    );

    expect(provider.prompts).toHaveLength(2);
    expect(actions()).not.toContain('provider_unavailable');
  }, 15_000);
});

type OpenCodeEvent = { type: string; properties: Record<string, unknown> };

function recoveringOpenCodeRuntime(failure: 'drop' | 'empty') {
  const prompts: Array<{ id: string; text: string }> = [];
  let servers = 0;
  const deps: OpenCodeRuntimeDeps = {
    async getRuntime() {
      servers += 1;
      const first = servers === 1;
      const sessionID = first && failure === 'empty' ? 'ses-stale' : 'ses-1';
      async function* stream(): AsyncGenerator<OpenCodeEvent, void, void> {
        yield { type: 'message.updated', properties: { info: { id: 'm1', role: 'assistant', sessionID } } };
        if (first) {
          if (failure === 'empty') yield { type: 'session.idle', properties: { sessionID } };
          return;
        }
        yield {
          type: 'message.part.updated',
          properties: {
            part: {
              id: 'p1',
              type: 'text',
              messageID: 'm1',
              sessionID,
              text: '<message to="discord-test">answered</message>',
            },
          },
        };
        yield { type: 'session.idle', properties: { sessionID } };
        await new Promise(() => {});
      }
      const runtime: OpenCodeRuntimeHandle = {
        client: {
          session: {
            async create() {
              return { data: { id: 'ses-1' } };
            },
            async promptAsync({ path, body }) {
              const part = body.parts.find((p) => p.type === 'text');
              prompts.push({ id: path.id, text: part?.text ?? '' });
              return {};
            },
          },
          async postSessionIdPermissionsPermissionId() {
            return {};
          },
        },
        stream: stream(),
        questionClient: {
          question: {
            async reply() {
              return { data: true };
            },
            async list() {
              return { data: [] };
            },
          },
        },
      };
      return runtime;
    },
  };
  class SingleTurnProvider extends OpenCodeProvider {
    override query(input: QueryInput) {
      const query = super.query(input);
      query.end();
      return query;
    }
  }
  const provider = new SingleTurnProvider({}, deps);
  provider.registerMemorySessionHook(MEMORY_SESSION_HOOK);
  return { provider, prompts, servers: () => servers };
}

describe('OpenCode poll-loop recovery', () => {
  it('retries an empty resume on a fresh session with completed history and persists the new continuation', async () => {
    _setConfigForTest({ provider: 'opencode' });
    setContinuation('opencode', 'ses-stale');
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, thread_id, content)
         VALUES ('m0', 'chat', ?, 'completed', 'chan-1', 'discord', 'thread-1', ?)`,
      )
      .run(new Date(Date.now() - 1000).toISOString(), JSON.stringify({ text: 'prior sketch' }));
    const { provider, prompts } = recoveringOpenCodeRuntime('empty');
    await runUntil(provider, () => outRows().some((r) => r.content.includes('answered')), 'opencode');

    expect(prompts.map((p) => p.id)).toEqual(['ses-stale', 'ses-1']);
    expect(prompts[0].text).not.toContain('prior sketch');
    expect(prompts[1].text).toMatch(
      /<session-recap reason="stale-session-recovered">[\s\S]*user: prior sketch[\s\S]*<\/session-recap>/,
    );
    expect(prompts[1].text.match(/>go<\/message>/g)).toHaveLength(1);
    expect(getContinuation('opencode')).toBe('ses-1');
    expect(actions()).not.toContain('provider_unavailable');
  }, 15_000);

  it('replays the same batch on a fresh server instead of completing it with an error', async () => {
    _setConfigForTest({ provider: 'opencode' });
    const { provider, prompts, servers } = recoveringOpenCodeRuntime('drop');
    await runUntil(provider, () => outRows().some((r) => r.content.includes('answered')), 'opencode');

    expect(servers()).toBe(2);
    expect(prompts).toHaveLength(2);
    for (const prompt of prompts) expect(prompt.text.match(/>go<\/message>/g)).toHaveLength(1);
    expect(outRows().some((r) => r.kind === 'chat' && r.content.includes('stream ended'))).toBe(false);
    expect(actions()).not.toContain('provider_unavailable');
  }, 15_000);
});

describe('in-turn retries deduplicate prompts already persisted in the transcript', () => {
  it('reloads the init continuation on a first-turn Claude overload and deduplicates via real ClaudeProvider.transcriptHasPrompt', async () => {
    const tmpConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-claude-retry-dedupe-'));
    const origConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = tmpConfigDir;
    const sessionId = 'claude-first-turn-sess';
    const transcriptDir = path.join(tmpConfigDir, 'projects', '-tmp');
    fs.mkdirSync(transcriptDir, { recursive: true });
    const transcriptFile = path.join(transcriptDir, `${sessionId}.jsonl`);
    const seenPrompts: string[] = [];
    const seenResumes: Array<string | undefined> = [];

    const fakeSdkQuery: NonNullable<Parameters<typeof _setSdkQueryForTesting>[0]> = (params) => {
      const attempt = seenPrompts.length + 1;
      seenResumes.push(params.options?.resume);
      const firstPrompt = new Promise<string>((resolve) => {
        if (typeof params.prompt === 'string') {
          resolve(params.prompt);
          return;
        }
        void (async () => {
          for await (const msg of params.prompt as AsyncIterable<SDKUserMessage>) {
            const content = msg.message.content;
            resolve(typeof content === 'string' ? content : JSON.stringify(content));
            break;
          }
        })();
      });
      return {
        async *[Symbol.asyncIterator]() {
          const text = await firstPrompt;
          seenPrompts.push(text);
          if (attempt === 1) {
            fs.writeFileSync(
              transcriptFile,
              JSON.stringify({
                uuid: 'u-1',
                parentUuid: null,
                type: 'user',
                timestamp: new Date(Date.now() + 1000).toISOString(),
                message: { role: 'user', content: text },
              }) + '\n',
            );
            yield { type: 'system', subtype: 'init', session_id: sessionId };
            yield {
              type: 'result',
              subtype: 'error_during_execution',
              is_error: true,
              result: 'API Error: Server is temporarily limiting requests',
            };
            return;
          }
          yield { type: 'system', subtype: 'init', session_id: sessionId };
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            result: '<message to="discord-test">recovered</message>',
          };
        },
        interrupt: async () => {},
      } as unknown as Query;
    };

    _setSdkQueryForTesting(fakeSdkQuery);
    try {
      const provider = new ClaudeProvider({ env: { CLAUDE_CODE_OAUTH_TOKEN: 'test-token' } });
      provider.registerMemorySessionHook({ command: 'noop', matcher: undefined } as never);
      await runUntil(provider, () => outRows().some((r) => r.content.includes('recovered')), 'claude');

      expect(seenResumes).toEqual([undefined, sessionId]);
      expect(seenPrompts).toHaveLength(2);
      expect(seenPrompts[0]).toContain('>go</message>');
      expect(seenPrompts[1]).toContain('<runner-retry-provenance>');
      expect(seenPrompts[1]).toContain('already recorded above in this conversation; it is not repeated here.');
      expect(seenPrompts[1]).not.toContain('>go</message>');
    } finally {
      _setSdkQueryForTesting();
      if (origConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = origConfigDir;
      fs.rmSync(tmpConfigDir, { recursive: true, force: true });
    }
  }, 15_000);

  it('retries a Codex idle_timeout in place with the original prompt when the provider cannot prove persistence', async () => {
    _setConfigForTest({ provider: 'codex' });
    const prompts: string[] = [];
    const provider: AgentProvider = {
      supportsNativeSlashCommands: false,
      registerMemorySessionHook() {},
      isSessionInvalid() {
        return false;
      },
      query(input: QueryInput): AgentQuery {
        prompts.push(input.prompt);
        const fail = prompts.length === 1;
        const events = {
          async *[Symbol.asyncIterator]() {
            yield { type: 'init', continuation: 'codex-thread-1' } as const;
            if (fail) {
              throw new ProviderEventError({
                type: 'error',
                message: 'Codex turn idle for 60000ms (no notifications)',
                retryable: true,
                classification: 'idle_timeout',
              });
            }
            yield { type: 'result', text: '<message to="discord-test">recovered</message>' } as const;
          },
        };
        return { resolvedModel: 'gpt-test', push() {}, end() {}, events, abort() {} } as AgentQuery;
      },
    };

    await runUntil(provider, () => outRows().some((r) => r.content.includes('recovered')), 'codex');

    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toBe(prompts[0]);
  }, 15_000);

  it.each([false, true])(
    'preserves raw native slash command dispatch on Claude overload retry when transcriptHasPrompt is %s',
    async (transcriptHasPromptValue) => {
      getInboundDb().run('DELETE FROM messages_in');
      getInboundDb()
        .prepare(
          `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, thread_id, content)
           VALUES ('cmd-1', 'chat', ?, 'pending', 'chan-1', 'discord', 'thread-1', ?)`,
        )
        .run(new Date().toISOString(), JSON.stringify({ sender: 'Operator', text: '/compact focus on recent diff' }));

      const prompts: string[] = [];
      const provider: AgentProvider = {
        supportsNativeSlashCommands: true,
        registerMemorySessionHook() {},
        isSessionInvalid() {
          return false;
        },
        isTransientOverload(err: unknown) {
          return err instanceof Error && err.message.includes('temporarily limiting');
        },
        transcriptHasPrompt() {
          return transcriptHasPromptValue;
        },
        query(input: QueryInput): AgentQuery {
          prompts.push(input.prompt);
          const fail = prompts.length === 1;
          const events = {
            async *[Symbol.asyncIterator]() {
              yield { type: 'init', continuation: 'claude-slash-sess' } as const;
              if (fail) throw new Error('API Error: Server is temporarily limiting requests');
              yield { type: 'result', text: '<message to="discord-test">compacted</message>' } as const;
            },
          };
          return { resolvedModel: 'claude-test', push() {}, end() {}, events, abort() {} } as AgentQuery;
        },
      };

      await runUntil(provider, () => outRows().some((r) => r.content.includes('compacted')), 'claude');

      expect(prompts).toHaveLength(2);
      expect(prompts[0]).toStartWith('/compact focus on recent diff');
      expect(prompts[1]).toBe(prompts[0]);
      expect(prompts[1]).not.toContain('<runner-retry-provenance>');
    },
    15_000,
  );
});
