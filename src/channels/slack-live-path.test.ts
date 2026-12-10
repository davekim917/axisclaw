/**
 * Slack inbound over the real transport stack: the host's Slack wiring (slack.ts), the real `@chat-adapter/slack`,
 * its `@slack/socket-mode` client and `@slack/web-api`, and the real Chat SDK bridge. Only the network is fake: a
 * local server answers the Web API and speaks the Socket Mode WebSocket protocol, reached through `SLACK_API_URL`.
 * Every other Slack test replaces the adapter or feeds the bridge ready-made messages, so none would notice a
 * dependency bump that changes how an event becomes an inbound message.
 */
import http from 'http';
import type { AddressInfo } from 'net';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';

import type { ChannelSetup, InboundMessage } from './adapter.js';
import { serveAttachments } from '../test-attachment-transport.js';

const BOT_TOKEN = 'xoxb-live-path-test';
/** A second app, one Slack declared an agent: its token carries `assistant:write`. */
const AGENT_BOT_TOKEN = 'xoxb-live-path-agent';
const AGENT_BOT_USER = 'U0OTHER';
/** Declared apps whose fake answers differ: one in Socket Mode for stop presses, one whose threads Slack refuses. */
const STOPPER_BOT_TOKEN = 'xoxb-live-path-stopper';
const STOPPER_APP_TOKEN = 'xapp-live-path-stopper';
const LOCAL_BOT_TOKEN = 'xoxb-live-path-local';
/** Thread roots the fake answers specially in `agents.sessions.*`. */
const OLD_THREAD_TS = '1790000200.000100';
const LIMITED_THREAD_TS = '1790000201.000100';
const REFUSED_APP_THREAD_TS = '1790000202.000100';
const IDLE_LIMITED_THREAD_TS = '1790000203.000100';
const CHANNEL_GONE_THREAD_TS = '1790000205.000100';
const NO_PERMISSION_THREAD_TS = '1790000206.000100';
const INVALID_NAME_THREAD_TS = '1790000207.000100';
const INVALID_NAME_OLD_THREAD_TS = '1790000208.000100';
const APP_TOKEN = 'xapp-live-path-test';
const TEAM = 'T0TEAMTEST';
const BOT_USER = 'U0BOT';
const HUMAN = 'U0HUMAN';
const CHANNEL = 'C0CHANNELTEST';
const DM = 'D0DIRECT';
/** The bot's profile name, which differs from its install-time `auth.test` username as a renamed bot's does. */
const BOT_DISPLAY_NAME = 'Example Agent';

vi.mock('../env.js', async (importOriginal) => {
  const values: Record<string, string> = { SLACK_BOT_TOKEN: BOT_TOKEN, SLACK_APP_TOKEN: APP_TOKEN };
  return {
    ...(await importOriginal<typeof import('../env.js')>()),
    readEnvFileMatching: (pattern: RegExp) =>
      Object.fromEntries(Object.entries(values).filter(([key]) => pattern.test(key))),
    readEnvFile: () => values,
  };
});

const mockRequestStop = vi.hoisted(() =>
  vi.fn(async (_press: { sessionId: string }) => ({ status: 'requested' as const, messageId: 'stop-1' })),
);
vi.mock('../stop-work.js', () => ({ requestStop: mockRequestStop }));

vi.mock('../webhook-server.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../webhook-server.js')>()),
  registerWebhookAdapter: vi.fn(),
}));

const human = {
  id: HUMAN,
  team_id: TEAM,
  name: 'example.user',
  real_name: 'Example User',
  is_bot: false,
  profile: {
    display_name: 'Example User',
    real_name: 'Example User',
    is_custom_image: true,
    image_72: 'https://avatars.example/example-user-72.png',
  },
};
const noPhoto = {
  id: 'U0NOPHOTOUSER',
  team_id: TEAM,
  name: 'no.photo',
  is_bot: false,
  profile: { real_name: 'No Photo', is_custom_image: false, image_72: 'https://avatars.example/default-72.png' },
};

const REFUSED_BLOCKS = 'Blocks this fake Slack refuses';

function agentSession(method: string, body: Record<string, unknown>): Record<string, unknown> {
  if (body.thread_ts === CHANNEL_GONE_THREAD_TS) return { ok: false, error: 'channel_not_found' };
  if (body.thread_ts === NO_PERMISSION_THREAD_TS) return { ok: false, error: 'no_permission' };
  if (body.thread_ts === OLD_THREAD_TS && method === 'agents.sessions.rename') {
    return { ok: false, error: 'session_not_found' };
  }
  if (body.thread_ts === REFUSED_APP_THREAD_TS) return { ok: false, error: 'feature_disabled' };
  if (body.thread_ts === INVALID_NAME_THREAD_TS && method === 'agents.sessions.rename') {
    return { ok: false, error: 'invalid_name' };
  }
  if (body.thread_ts === INVALID_NAME_OLD_THREAD_TS) {
    return { ok: false, error: method === 'agents.sessions.rename' ? 'session_not_found' : 'invalid_name' };
  }
  if (method === 'agents.sessions.rename') return { ok: true, title: `${String(body.title)} (as Slack stored it)` };
  return { ok: true, status: body.status, ...(body.title ? { title: body.title } : {}) };
}

function webApi(
  method: string,
  body: Record<string, unknown>,
  port: number,
  auth: string | undefined,
): Record<string, unknown> {
  switch (method) {
    case 'auth.test':
      return auth === `Bearer ${AGENT_BOT_TOKEN}`
        ? { ok: true, user_id: AGENT_BOT_USER, user: 'example-session-agent', team_id: TEAM, bot_id: 'B0AGENT' }
        : { ok: true, user_id: BOT_USER, user: 'example-agent', team_id: TEAM, team: 'Example', bot_id: 'B0BOT' };
    case 'assistant.threads.setStatus':
      return { ok: true };
    case 'agents.sessions.setStatus':
    case 'agents.sessions.rename':
      sessionCalls.push({ method, auth, ...body });
      return agentSession(method, body);
    case 'apps.connections.open':
      return {
        ok: true,
        url: `ws://127.0.0.1:${port}/link?app=${encodeURIComponent((auth ?? '').replace('Bearer ', ''))}`,
      };
    case 'users.info':
      return body.user === BOT_USER
        ? {
            ok: true,
            user: {
              id: BOT_USER,
              team_id: TEAM,
              name: 'example-agent',
              is_bot: true,
              profile: { display_name: BOT_DISPLAY_NAME, real_name: BOT_DISPLAY_NAME },
            },
          }
        : { ok: true, user: human };
    case 'users.list':
      return { ok: true, members: [human, noPhoto], response_metadata: { next_cursor: '' } };
    case 'conversations.info':
      return {
        ok: true,
        channel: body.channel === DM ? { id: DM, is_im: true, user: HUMAN } : { id: CHANNEL, name: 'general' },
      };
    case 'chat.postMessage':
      posted.push(body);
      if (String(body.blocks ?? '').includes(REFUSED_BLOCKS))
        return {
          ok: false,
          error: 'invalid_blocks',
          errors: ['must be a valid url [json-pointer:/blocks/0/accessory/url]'],
          response_metadata: { messages: ['[ERROR] must be a valid url [json-pointer:/blocks/0/accessory/url]'] },
        };
      return { ok: true, channel: body.channel, ts: '1790000099.000100', message: { ts: '1790000099.000100' } };
    case 'bots.info':
      return { ok: true, bot: { id: 'B0BOT', user_id: BOT_USER, name: 'example-agent' } };
    case 'conversations.replies':
      return { ok: true, messages: threadRows.get(String(body.ts)) ?? [], response_metadata: { next_cursor: '' } };
    case 'conversations.history': {
      const row = channelRows.get(String(body.latest));
      return { ok: true, messages: row ? [row] : [], has_more: false };
    }
    default:
      unfaked.add(method);
      return { ok: false, error: 'not_faked' };
  }
}

let server: http.Server;
let sockets: WebSocketServer;
let socket: WebSocket | null = null;
let sendEnvelope: (id: string, event: Record<string, unknown>, to?: WebSocket | null) => Promise<void>;
const acks = new Map<string, () => void>();
const apiCalls: Array<{ method: string; auth: string | undefined }> = [];
const unfaked = new Set<string>();
const sessionCalls: Array<Record<string, unknown>> = [];
const posted: Array<Record<string, unknown>> = [];
/** What the fake answers `conversations.replies` with, by thread root ts, and `conversations.history`, by `latest`. */
const threadRows = new Map<string, Array<Record<string, unknown>>>();
const channelRows = new Map<string, Record<string, unknown>>();
const inbound: Array<{ platformId: string; threadId: string | null; message: InboundMessage }> = [];
const waiters: Array<() => void> = [];
let registry: typeof import('./channel-registry.js');
let savedApiUrl: string | undefined;
/** Holds the bot's own `users.info` answer, so the host's profile lookup is still in flight after setup. */
let releaseBotProfile: () => void = () => {};
const botProfileHeld = new Promise<void>((resolve) => (releaseBotProfile = resolve));
/** Held requests by `<method> <thread_ts>`: the next such request waits until the test releases it. */
const holds = new Map<string, Promise<void>>();
function hold(method: string, threadTs: string): () => void {
  let release = (): void => {};
  holds.set(`${method} ${threadTs}`, new Promise<void>((resolve) => (release = resolve)));
  return release;
}
/** Every status write for a thread, legacy typing included, in the order the fake answered it. */
const statusWrites: Array<{ thread_ts: unknown; write: unknown }> = [];
/** Socket Mode connections of apps other than the default one, by app token. */
const appSockets = new Map<string, WebSocket>();

function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      if (!raw) return resolve({});
      if ((req.headers['content-type'] ?? '').includes('json')) return resolve(JSON.parse(raw));
      resolve(Object.fromEntries(new URLSearchParams(raw)));
    });
  });
}

function nextInbound(count: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`expected ${count} inbound message(s), got ${inbound.length}`)),
      5_000,
    );
    const check = (): void => {
      if (inbound.length >= count) {
        clearTimeout(timer);
        resolve();
      } else {
        waiters.push(check);
      }
    };
    check();
  });
}

let eventSeq = 0;
function message(event: Record<string, unknown>): Record<string, unknown> {
  eventSeq += 1;
  return {
    token: 'unused',
    team_id: TEAM,
    api_app_id: 'A0APP',
    type: 'event_callback',
    event_id: `Ev0LIVE${eventSeq}`,
    event_time: 1_790_000_000 + eventSeq,
    authorizations: [{ team_id: TEAM, user_id: BOT_USER, is_bot: true }],
    event: { team: TEAM, event_ts: event.ts, ...richText(event.text), ...event },
  };
}

/** Slack sends the text a second time as rich_text blocks: code spans as code-styled text, mentions as user elements. */
function richText(text: unknown): Record<string, unknown> {
  if (typeof text !== 'string') return {};
  const elements = text
    .split(/(`[^`]*`)/)
    .filter(Boolean)
    .flatMap((part) => {
      if (part.startsWith('`')) return [{ type: 'text', text: part.slice(1, -1), style: { code: true } }];
      return part
        .split(/(<@[A-Z0-9]+>)/)
        .filter(Boolean)
        .map((piece) => {
          const mention = /^<@([A-Z0-9]+)>$/.exec(piece);
          return mention ? { type: 'user', user_id: mention[1] } : { type: 'text', text: piece };
        });
    });
  return { blocks: [{ type: 'rich_text', block_id: 'b0', elements: [{ type: 'rich_text_section', elements }] }] };
}

beforeAll(async () => {
  const { initMigratedTestDb } = await import('../db/index.js');
  await initMigratedTestDb();

  const answer = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const method = (req.url ?? '').replace(/^\/api\//, '').split('?')[0]!;
    const body = await readBody(req);
    apiCalls.push({ method, auth: req.headers.authorization });
    if (method === 'users.info' && body.user === BOT_USER) await botProfileHeld;
    const holdKey = `${method} ${String(body.thread_ts)}`;
    const gate = holds.get(holdKey);
    if (gate) {
      holds.delete(holdKey);
      await gate;
    }
    if (method === 'assistant.threads.setStatus') statusWrites.push({ thread_ts: body.thread_ts, write: 'legacy' });
    if (method === 'agents.sessions.setStatus') statusWrites.push({ thread_ts: body.thread_ts, write: body.status });
    const idleLimited =
      method === 'agents.sessions.setStatus' &&
      body.thread_ts === IDLE_LIMITED_THREAD_TS &&
      body.status === 'active' &&
      !sessionCalls.some((call) => call.thread_ts === IDLE_LIMITED_THREAD_TS && call.status === 'active');
    if (idleLimited) {
      sessionCalls.push({ method, auth: req.headers.authorization, ...body });
      res.statusCode = 429;
      res.setHeader('retry-after', '1');
      res.end();
      return;
    }
    if (method.startsWith('agents.sessions.') && body.thread_ts === LIMITED_THREAD_TS) {
      sessionCalls.push({ method, ...body });
      res.statusCode = 429;
      res.setHeader('retry-after', '7');
      res.end();
      return;
    }
    if (method === 'auth.test') {
      const agent = [AGENT_BOT_TOKEN, STOPPER_BOT_TOKEN, LOCAL_BOT_TOKEN]
        .map((token) => `Bearer ${token}`)
        .includes(req.headers.authorization ?? '');
      res.setHeader('x-oauth-scopes', agent ? 'chat:write,assistant:write' : 'chat:write,channels:history');
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(webApi(method, body, (server.address() as AddressInfo).port, req.headers.authorization)));
  };
  server = http.createServer((req, res) => void answer(req, res));
  sockets = new WebSocketServer({ server, path: '/link' });
  sockets.on('connection', (ws, req) => {
    const app = new URL(req.url ?? '', 'http://fake').searchParams.get('app');
    if (app && app !== APP_TOKEN) appSockets.set(app, ws);
    else socket = ws;
    ws.on('message', (data) => {
      const { envelope_id: id } = JSON.parse(data.toString()) as { envelope_id: string };
      acks.get(id)?.();
    });
    ws.send(JSON.stringify({ type: 'hello', num_connections: 1, connection_info: { app_id: 'A0APP' } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  savedApiUrl = process.env.SLACK_API_URL;
  process.env.SLACK_API_URL = `http://127.0.0.1:${port}/api/`;

  sendEnvelope = (id, payload, to = socket) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`envelope ${id} was never acknowledged`)), 5_000);
      acks.set(id, () => {
        clearTimeout(timer);
        resolve();
      });
      to!.send(JSON.stringify({ envelope_id: id, type: 'events_api', accepts_response_payload: false, payload }));
    });

  // A restarted host finds the bot's profile already in the SDK's persisted user cache, so the SDK renders a mention
  // of the bot by its profile name at once, while the host's own profile lookup has yet to answer.
  const { SqliteStateAdapter } = await import('../state-sqlite.js');
  await new SqliteStateAdapter().set(
    `slack:user:${BOT_USER}`,
    { displayName: BOT_DISPLAY_NAME, realName: BOT_DISPLAY_NAME, isBot: true },
    60 * 60 * 1000,
  );

  await import('./slack.js');
  registry = await import('./channel-registry.js');
  const setup: ChannelSetup = {
    onInbound: async (platformId, threadId, msg) => {
      inbound.push({ platformId, threadId, message: msg });
      for (const wake of waiters.splice(0)) wake();
    },
    onInboundEvent: async () => {},
    onMetadata: async () => {},
    onAction: () => {},
  };
  await registry.initChannelAdapters(() => setup);
  const deadline = Date.now() + 5_000;
  while (!socket && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  if (!socket) throw new Error('the Socket Mode client never connected to the fake Slack');
}, 30_000);

afterAll(async () => {
  releaseBotProfile();
  await registry?.teardownChannelAdapters();
  if (savedApiUrl === undefined) delete process.env.SLACK_API_URL;
  else process.env.SLACK_API_URL = savedApiUrl;
  sockets?.close();
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  const { closeDb } = await import('../db/index.js');
  await closeDb();
});

describe('Slack inbound through the real adapter and Socket Mode client', () => {
  it('keeps each workspace member’s own picture from users.list, and none for one on Slack’s default', async () => {
    const { getKnownSlackHumans } = await import('./slack-mentions.js');
    await vi.waitFor(() => expect(getKnownSlackHumans().get(TEAM)).toHaveLength(2));
    expect(
      getKnownSlackHumans()
        .get(TEAM)!
        .map(({ userId, imageUrl }) => [userId, imageUrl]),
    ).toEqual([
      [HUMAN, 'https://avatars.example/example-user-72.png'],
      ['U0NOPHOTOUSER', undefined],
    ]);
  });

  it('connects with the app token and calls the Web API with the bot token', () => {
    expect(apiCalls).toContainEqual({ method: 'apps.connections.open', auth: `Bearer ${APP_TOKEN}` });
    expect(apiCalls).toContainEqual({ method: 'auth.test', auth: `Bearer ${BOT_TOKEN}` });
  });

  it('acknowledges a channel message and delivers it unmentioned, as the root of its own thread', async () => {
    inbound.length = 0;
    await sendEnvelope(
      'env-channel',
      message({
        type: 'message',
        channel: CHANNEL,
        channel_type: 'channel',
        user: HUMAN,
        text: 'hello from the live path',
        ts: '1790000001.000100',
      }),
    );
    await nextInbound(1);

    expect(inbound[0]).toMatchObject({
      platformId: `slack:${CHANNEL}`,
      threadId: `slack:${CHANNEL}:1790000001.000100`,
    });
    expect(inbound[0]!.message).toMatchObject({ kind: 'chat-sdk', isMention: false, isDM: false });
    expect(inbound[0]!.message.content).toMatchObject({
      text: 'hello from the live path',
      author: expect.objectContaining({ userId: HUMAN }),
    });
  });

  it('marks an app_mention as a mention while the bot’s own profile lookup is still in flight after a restart', async () => {
    const { getKnownSlackBots } = await import('./slack-mentions.js');
    expect(getKnownSlackBots().get('slack')).toMatchObject({ userId: BOT_USER, username: 'example-agent' });
    expect(getKnownSlackBots().get('slack')?.displayName).toBeUndefined();

    inbound.length = 0;
    await sendEnvelope(
      'env-mention-at-boot',
      message({
        type: 'app_mention',
        channel: CHANNEL,
        user: HUMAN,
        text: `<@${BOT_USER}> are you up?`,
        ts: '1790000003.000100',
      }),
    );
    await nextInbound(1);

    expect(inbound[0]!.message.content).toMatchObject({ text: `@${BOT_DISPLAY_NAME} are you up?` });
    expect(inbound[0]!.message).toMatchObject({ isMention: true, isDM: false });
    releaseBotProfile();
  });

  it('marks an app_mention as a mention and threads the reply under it', async () => {
    inbound.length = 0;
    await sendEnvelope(
      'env-mention',
      message({
        type: 'app_mention',
        channel: CHANNEL,
        user: HUMAN,
        text: `<@${BOT_USER}> status please`,
        ts: '1790000002.000100',
      }),
    );
    await nextInbound(1);

    expect(inbound[0]).toMatchObject({
      platformId: `slack:${CHANNEL}`,
      threadId: `slack:${CHANNEL}:1790000002.000100`,
    });
    expect(inbound[0]!.message).toMatchObject({ isMention: true, isDM: false });
  });

  it('delivers a channel mention once, though Slack sends it as both a message and an app_mention', async () => {
    inbound.length = 0;
    const event = { channel: CHANNEL, user: HUMAN, text: `<@${BOT_USER}> one delivery`, ts: '1790000006.000100' };
    await sendEnvelope('env-pair-message', message({ type: 'message', channel_type: 'channel', ...event }));
    await sendEnvelope('env-pair-mention', message({ type: 'app_mention', ...event }));
    await nextInbound(1);
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(inbound).toHaveLength(1);
    expect(inbound[0]!.message).toMatchObject({ isMention: true });
  });

  it('demotes a channel mention that appears only inside code', async () => {
    inbound.length = 0;
    await sendEnvelope(
      'env-code-mention',
      message({
        type: 'app_mention',
        channel: CHANNEL,
        user: HUMAN,
        text: `the syntax is \`<@${BOT_USER}>\``,
        ts: '1790000005.000100',
      }),
    );
    await nextInbound(1);

    expect(inbound[0]!.message).toMatchObject({ isMention: false, isDM: false });
  });

  it('says why it demotes a mention the platform confirmed but the bot is named only inside code', async () => {
    const { log } = await import('../log.js');
    const info = vi.spyOn(log, 'info');
    inbound.length = 0;
    // Plain mrkdwn with no rich_text blocks: the SDK classifies the text, where an unclosed fence is not code, and
    // reports a mention, while the body the agent reads keeps the mention inside a code block.
    await sendEnvelope(
      'env-fenced-mention',
      message({
        type: 'app_mention',
        channel: CHANNEL,
        user: HUMAN,
        text: `usage:\n\`\`\`\n<@${BOT_USER}> ship 42`,
        ts: '1790000013.000100',
        blocks: undefined,
      }),
    );
    await nextInbound(1);

    expect(inbound[0]!.message).toMatchObject({ isMention: false });
    expect(info.mock.calls.filter(([line]) => line.startsWith('Platform mention demoted'))).toEqual([
      [
        'Platform mention demoted: no mention of the bot outside code',
        expect.objectContaining({
          channelType: 'slack',
          threadId: `slack:${CHANNEL}:1790000013.000100`,
          messageId: '1790000013.000100',
          checkedNames: expect.arrayContaining([`<@${BOT_USER}>`, 'example-agent', BOT_DISPLAY_NAME]),
        }),
      ],
    ]);
    info.mockRestore();
  });

  it('keeps a list from Slack’s composer as a list, nested item included', async () => {
    inbound.length = 0;
    const item = (text: string) => ({ type: 'rich_text_section', elements: [{ type: 'text', text }] });
    await sendEnvelope(
      'env-list',
      message({
        type: 'message',
        channel: CHANNEL,
        channel_type: 'channel',
        user: HUMAN,
        text: 'steps:\n• build\n• ship\n    ◦ tag it',
        ts: '1790000010.000100',
        blocks: [
          {
            type: 'rich_text',
            block_id: 'b0',
            elements: [
              { type: 'rich_text_section', elements: [{ type: 'text', text: 'steps:\n' }] },
              { type: 'rich_text_list', style: 'bullet', indent: 0, elements: [item('build'), item('ship')] },
              { type: 'rich_text_list', style: 'bullet', indent: 1, elements: [item('tag it')] },
            ],
          },
        ],
      }),
    );
    await nextInbound(1);

    expect(inbound[0]!.message.content).toMatchObject({ text: 'steps:\n\n- build\n- ship\n  - tag it' });
  });

  it('reads an integration’s Block Kit message from its blocks, not its notification text', async () => {
    inbound.length = 0;
    await sendEnvelope(
      'env-blocks',
      message({
        type: 'message',
        channel: CHANNEL,
        channel_type: 'channel',
        user: HUMAN,
        text: 'Deploy report',
        ts: '1790000011.000100',
        blocks: [
          { type: 'header', text: { type: 'plain_text', text: 'Deploy report' } },
          { type: 'section', text: { type: 'mrkdwn', text: 'web shipped 3 changes' } },
        ],
      }),
    );
    await nextInbound(1);

    expect(inbound[0]!.message.content).toMatchObject({ text: 'Deploy report\n\nweb shipped 3 changes' });
  });

  it('delivers a composer list past the markdown parse budget with its punctuation as typed', async () => {
    inbound.length = 0;
    const typed = `${'select sample_data.x from schema.table where x = 1; '.repeat(240)}R&D, typed &#95; &lt; &amp; <@U0OTHER>`;
    await sendEnvelope(
      'env-long-list',
      message({
        type: 'message',
        channel: CHANNEL,
        channel_type: 'channel',
        user: HUMAN,
        text: `• ${typed.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')} and code \`&amp;#95;\``,
        ts: '1790000012.000100',
        blocks: [
          {
            type: 'rich_text',
            block_id: 'b0',
            elements: [
              {
                type: 'rich_text_list',
                style: 'bullet',
                indent: 0,
                elements: [
                  {
                    type: 'rich_text_section',
                    elements: [
                      { type: 'text', text: typed },
                      { type: 'text', text: ' and code ' },
                      { type: 'text', text: '&#95;', style: { code: true } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }),
    );
    await nextInbound(1);

    expect(inbound[0]!.message.content).toMatchObject({ text: `- ${typed} and code \`&#95;\`` });
    // The adapter's unparsed fallback, the path the decoding serves: the whole body in one text node.
    expect((inbound[0]!.message.content as { formatted: unknown }).formatted).toEqual({
      type: 'root',
      children: [{ type: 'paragraph', children: [{ type: 'text', value: `- ${typed} and code \`&#95;\`` }] }],
    });
  });

  it('keeps a thread reply in its thread', async () => {
    inbound.length = 0;
    await sendEnvelope(
      'env-thread',
      message({
        type: 'message',
        channel: CHANNEL,
        channel_type: 'channel',
        user: HUMAN,
        text: 'a reply in the thread',
        ts: '1790000003.000200',
        thread_ts: '1790000001.000100',
      }),
    );
    await nextInbound(1);

    expect(inbound[0]).toMatchObject({
      platformId: `slack:${CHANNEL}`,
      threadId: `slack:${CHANNEL}:1790000001.000100`,
    });
    expect(inbound[0]!.message.content).toMatchObject({ text: 'a reply in the thread' });
  });

  it("drops the host's post in a person's name, and delivers that person's own reply after it", async () => {
    inbound.length = 0;
    const { hostRelayBlocks } = await import('./slack-host-relay.js');
    await sendEnvelope(
      'env-host-relay',
      message({
        type: 'message',
        channel: CHANNEL,
        channel_type: 'channel',
        user: HUMAN,
        text: '[relayed] check in — Relay',
        ts: '1790000004.000200',
        thread_ts: '1790000001.000100',
        blocks: hostRelayBlocks('[relayed] check in — Relay', 'n1'),
      }),
    );
    await sendEnvelope(
      'env-after-relay',
      message({
        type: 'message',
        channel: CHANNEL,
        channel_type: 'channel',
        user: HUMAN,
        text: 'and ship it',
        ts: '1790000004.000300',
        thread_ts: '1790000001.000100',
      }),
    );
    await nextInbound(1);
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(inbound.map((m) => (m.message.content as { text?: string }).text)).toEqual(['and ship it']);
  });

  /** A post the host made in a person's name, as Slack stores it: their user id, the posting app's bot id, the mark. */
  async function hostRelayRow(ts: string, text: string, threadTs?: string): Promise<Record<string, unknown>> {
    const { hostRelayBlocks } = await import('./slack-host-relay.js');
    return {
      type: 'message',
      user: HUMAN,
      bot_id: 'B0OWNERAPP',
      app_id: 'A0OWNERAPP',
      text,
      ts,
      ...(threadTs ? { thread_ts: threadTs } : {}),
      blocks: hostRelayBlocks(text, ts),
    };
  }

  it("leaves the host's post in a person's name out of thread history, and keeps that person's own", async () => {
    const root = '1790000300.000100';
    threadRows.set(root, [
      { type: 'message', user: HUMAN, text: 'history root', ts: root, thread_ts: root, reply_count: 2 },
      await hostRelayRow('1790000300.000200', '[relayed] hush — Relay', root),
      { type: 'message', user: HUMAN, text: 'history reply', ts: '1790000300.000300', thread_ts: root },
    ]);
    const adapter = registry.getChannelAdapterExact('slack')!;

    const history = await adapter.fetchThreadHistory!(`slack:${CHANNEL}:${root}`);

    expect(history.map((m) => m.text)).toEqual(['history root', 'history reply']);
  });

  it("leaves the host's post in a person's name out of recovery, and recovers that person's own", async () => {
    inbound.length = 0;
    const base = Math.floor(Date.now() / 1000) - 600;
    const root = `${base}.000100`;
    threadRows.set(root, [
      { type: 'message', user: HUMAN, text: 'recovery root', ts: root, thread_ts: root, reply_count: 2 },
      await hostRelayRow(`${base + 60}.000200`, '[relayed] hold — Relay', root),
      { type: 'message', user: HUMAN, text: 'recovery reply', ts: `${base + 120}.000300`, thread_ts: root },
    ]);
    const adapter = registry.getChannelAdapterExact('slack')!;

    await adapter.recoverMissedMessages!({
      since: new Date((base + 30) * 1000).toISOString(),
      reason: 'host-startup',
      targets: [{ platformId: `slack:${CHANNEL}`, threadId: `slack:${CHANNEL}:${root}` }],
    });

    const texts = inbound.map((m) => (m.message.content as { text?: string }).text);
    expect(texts).toContain('recovery reply');
    expect(texts.filter((t) => t?.includes('[relayed]'))).toEqual([]);
  });

  it("quotes no host post in a person's name from a message link, and still quotes that person's own", async () => {
    inbound.length = 0;
    channelRows.set('1790000500.000200', await hostRelayRow('1790000500.000200', '[relayed] quiet — Relay'));
    channelRows.set('1790000500.000300', {
      type: 'message',
      user: HUMAN,
      text: 'the plain words',
      ts: '1790000500.000300',
    });
    const linking = (ts: string, url: string) =>
      message({
        type: 'message',
        channel: CHANNEL,
        channel_type: 'channel',
        user: HUMAN,
        text: `see <${url}>`,
        ts,
        blocks: [
          {
            type: 'rich_text',
            block_id: `q${ts}`,
            elements: [
              {
                type: 'rich_text_section',
                elements: [
                  { type: 'text', text: 'see ' },
                  { type: 'link', url },
                ],
              },
            ],
          },
        ],
      });
    await sendEnvelope(
      'env-quote-relay',
      linking('1790000500.000900', `https://example.slack.com/archives/${CHANNEL}/p1790000500000200`),
    );
    await sendEnvelope(
      'env-quote-plain',
      linking('1790000500.000901', `https://example.slack.com/archives/${CHANNEL}/p1790000500000300`),
    );
    await nextInbound(2);

    const replyTo = (i: number) => (inbound[i]!.message.content as { replyTo?: { text?: string } }).replyTo;
    expect(replyTo(0)).toBeUndefined();
    expect(replyTo(1)).toMatchObject({ text: 'the plain words' });
  });

  describe('forwarded messages', () => {
    const permalink = (ts: string) =>
      `https://example.slack.com/archives/${DM}/p${ts.replace('.', '')}?thread_ts=${ts}&cid=${DM}`;
    const ownBlocks = (text: string) => [
      {
        type: 'rich_text',
        block_id: 'Ab1Cd',
        elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text }] }],
      },
    ];
    /** The key shape Slack sends for a forwarded DM: the original's blocks ride in `blocks`, with no `message_blocks`. */
    const forwardedDm = (ts: string, text: string, extra: Record<string, unknown> = {}) => ({
      fallback: `[earlier] No Photo: ${text}`,
      blocks: ownBlocks(text),
      author_id: 'U0NOPHOTOUSER',
      author_subname: 'No Photo',
      ts,
      channel_id: DM,
      channel_team: TEAM,
      text,
      author_name: 'No Photo',
      author_link: 'https://example.slack.com/team/U0NOPHOTOUSER',
      author_icon: 'https://avatars.example/default-72.png',
      mrkdwn_in: ['text'],
      private_channel_prompt: true,
      color: 'D0D0D0',
      from_url: permalink(ts),
      is_share: true,
      is_msg_unfurl: true,
      id: 1,
      footer: 'Direct message',
      ...extra,
    });
    const forwarding = (ts: string, attachments: Array<Record<string, unknown>>, text = `<@${BOT_USER}>`) =>
      message({ type: 'app_mention', channel: CHANNEL, user: HUMAN, text, ts, attachments });
    const content = (i: number) =>
      inbound[i]!.message.content as { replyTo?: unknown; links?: Array<Record<string, unknown>> };

    it('keeps a forwarded DM as an attributed share, and never fetches it', async () => {
      inbound.length = 0;
      const ts = '1790000600.000100';
      channelRows.set(ts, { type: 'message', user: HUMAN, text: 'is the report final?', ts });
      await sendEnvelope('env-forward-dm', forwarding('1790000600.000900', [forwardedDm(ts, 'is the report final?')]));
      await nextInbound(1);
      expect(content(0).replyTo).toBeUndefined();
      expect(content(0).links).toEqual([
        {
          url: permalink(ts),
          description: 'is the report final?',
          forwarded: {
            author: 'No Photo',
            authorId: 'U0NOPHOTOUSER',
            postedAt: new Date(Number(ts) * 1000).toISOString(),
          },
        },
      ]);
    });

    it("removes a forwarded host post in a person's name, whether its mark rides in blocks or message_blocks", async () => {
      inbound.length = 0;
      const { hostRelayBlocks } = await import('./slack-host-relay.js');
      const relayText = '[relayed] ship it — Relay';
      const marked = hostRelayBlocks(relayText, 'n1');
      await sendEnvelope(
        'env-forward-relay-blocks',
        forwarding('1790000600.000901', [forwardedDm('1790000600.000200', relayText, { blocks: marked })]),
      );
      await sendEnvelope(
        'env-forward-relay-wrapped',
        forwarding('1790000600.000902', [
          forwardedDm('1790000600.000300', relayText, {
            blocks: undefined,
            message_blocks: [{ team: TEAM, channel: DM, ts: '1790000600.000300', message: { blocks: marked } }],
          }),
        ]),
      );
      await nextInbound(2);
      for (const i of [0, 1]) {
        expect(content(i).links).toBeUndefined();
        expect(JSON.stringify(content(i))).not.toContain('[relayed]');
      }
    });

    it('removes a share that carries no blocks, or only an empty wrapper', async () => {
      inbound.length = 0;
      await sendEnvelope(
        'env-forward-no-blocks',
        forwarding('1790000600.000903', [forwardedDm('1790000600.000400', 'origin unknown', { blocks: undefined })]),
      );
      await sendEnvelope(
        'env-forward-empty-wrapper',
        forwarding('1790000600.000904', [
          forwardedDm('1790000600.000500', 'origin unknown', {
            blocks: [],
            message_blocks: [{ team: TEAM, channel: DM, ts: '1790000600.000500', message: { blocks: [] } }],
          }),
        ]),
      );
      await nextInbound(2);
      for (const i of [0, 1]) {
        expect(content(i).links).toBeUndefined();
        expect(JSON.stringify(content(i))).not.toContain('origin unknown');
      }
    });

    it('keeps a share whose unmarked original blocks ride only in message_blocks', async () => {
      inbound.length = 0;
      const ts = '1790000600.000600';
      await sendEnvelope(
        'env-forward-wrapped-clear',
        forwarding('1790000600.000906', [
          forwardedDm(ts, 'wrapped words', {
            blocks: undefined,
            message_blocks: [{ team: TEAM, channel: DM, ts, message: { blocks: ownBlocks('wrapped words') } }],
          }),
        ]),
      );
      await nextInbound(1);
      expect(content(0).links).toMatchObject([{ url: permalink(ts), description: 'wrapped words', forwarded: {} }]);
    });

    it("puts no table from a removed share into the sender's text", async () => {
      inbound.length = 0;
      const { hostRelayBlocks } = await import('./slack-host-relay.js');
      const ts = '1790000600.000700';
      const table = {
        type: 'table',
        rows: [
          [
            {
              type: 'rich_text',
              elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'relay cell' }] }],
            },
          ],
        ],
      };
      await sendEnvelope(
        'env-forward-relay-table',
        forwarding('1790000600.000907', [
          forwardedDm(ts, '[relayed] numbers — Relay', {
            blocks: [table],
            message_blocks: [
              { team: TEAM, channel: DM, ts, message: { blocks: hostRelayBlocks('[relayed] numbers — Relay', 'n3') } },
            ],
          }),
        ]),
      );
      await nextInbound(1);
      expect(JSON.stringify(content(0))).not.toContain('relay cell');
      expect(content(0).links).toBeUndefined();
    });

    it('keeps no preview a later unfurl gave a message permalink, since nothing in it can be judged', async () => {
      inbound.length = 0;
      const sourceTs = '1790000600.000800';
      const ts = '1790000600.000908';
      const web = 'https://example.com/plain-page';
      const shared = permalink(sourceTs);
      await sendEnvelope(
        'env-late-unfurl',
        message({
          type: 'message',
          subtype: 'message_changed',
          channel: CHANNEL,
          hidden: true,
          message: {
            type: 'message',
            user: HUMAN,
            ts,
            text: `<@${BOT_USER}> <${shared}> <${web}>`,
            attachments: [{ from_url: shared, text: '[relayed] late words — Relay', is_msg_unfurl: true }],
          },
          previous_message: { type: 'message', user: HUMAN, ts, text: `<@${BOT_USER}> <${shared}> <${web}>` },
        }),
      );
      await sendEnvelope('env-late-unfurl-message', forwarding(ts, [], `<@${BOT_USER}> <${shared}> <${web}>`));
      await nextInbound(1);
      const last = inbound[inbound.length - 1]!.message.content as { links?: Array<Record<string, unknown>> };
      expect(JSON.stringify(last)).not.toContain('late words');
      expect(last.links?.find((l) => l.url === shared)).toEqual({ url: shared });
    });

    it('matches only real Slack permalinks, and keeps one link per shared message', async () => {
      inbound.length = 0;
      const ts = '1790000600.000900';
      const removedTs = '1790000600.001000';
      const lookalike = `https://example.org?next=example.slack.com/archives/${DM}/p${removedTs.replace('.', '')}`;
      const withSlash = `https://example.slack.com/archives/${DM}/p${ts.replace('.', '')}/`;
      channelRows.set(removedTs, { type: 'message', user: HUMAN, text: 'readable original', ts: removedTs });
      await sendEnvelope(
        'env-forward-matching',
        forwarding(
          '1790000600.000909',
          [
            forwardedDm(ts, 'once only'),
            forwardedDm(removedTs, 'origin unknown', { blocks: undefined }),
            { from_url: lookalike, original_url: lookalike, title: 'Lookalike page', text: 'not a share' },
          ],
          `<@${BOT_USER}> <${withSlash}> <${lookalike}>`,
        ),
      );
      await nextInbound(1);
      const links = content(0).links ?? [];
      expect(links.filter((l) => l.forwarded)).toEqual([expect.objectContaining({ description: 'once only' })]);
      expect(content(0).replyTo).toBeUndefined();
      expect(links.find((l) => l.url === lookalike)).toMatchObject({
        title: 'Lookalike page',
        description: 'not a share',
      });
      expect(JSON.stringify(content(0))).not.toContain('origin unknown');
    });

    it("takes a share's text from its own attachment, not from a cached later unfurl", async () => {
      inbound.length = 0;
      const sourceTs = '1790000601.000100';
      const ts = '1790000601.000900';
      const web = 'https://example.com/awaiting-metadata';
      const text = `<@${BOT_USER}> <${web}>`;
      await sendEnvelope(
        'env-cached-unfurl',
        message({
          type: 'message',
          subtype: 'message_changed',
          channel: CHANNEL,
          hidden: true,
          message: {
            type: 'message',
            user: HUMAN,
            ts,
            text,
            attachments: [{ from_url: permalink(sourceTs), text: 'cached other words' }],
          },
          previous_message: { type: 'message', user: HUMAN, ts, text },
        }),
      );
      await sendEnvelope('env-cached-unfurl-message', forwarding(ts, [forwardedDm(sourceTs, 'own words')], text));
      await nextInbound(1);
      const last = inbound[inbound.length - 1]!.message.content as { links?: Array<Record<string, unknown>> };
      expect(JSON.stringify(last)).not.toContain('cached other words');
      expect(last.links?.find((l) => l.forwarded)).toMatchObject({ description: 'own words' });
    });

    it('takes text and attribution from the one copy whose time is the permalink message, or none', async () => {
      inbound.length = 0;
      const ts = '1790000601.000200';
      const strayCopy = forwardedDm(ts, 'wrong copy', {
        ts: '1790000601.009999',
        author_name: 'Other Person',
        author_id: 'U0OTHERPERSON',
      });
      await sendEnvelope('env-two-copies', forwarding('1790000601.000901', [strayCopy, forwardedDm(ts, 'right copy')]));
      await sendEnvelope('env-stray-only', forwarding('1790000601.000902', [strayCopy]));
      await nextInbound(2);
      expect(content(0).links).toEqual([
        {
          url: permalink(ts),
          description: 'right copy',
          forwarded: {
            author: 'No Photo',
            authorId: 'U0NOPHOTOUSER',
            postedAt: new Date(Number(ts) * 1000).toISOString(),
          },
        },
      ]);
      expect(content(1).links).toBeUndefined();
      expect(JSON.stringify(content(1))).not.toContain('wrong copy');
    });

    it("takes a share from the first matching copy that has text, with that copy's attribution, or none", async () => {
      inbound.length = 0;
      const ts = '1790000601.000500';
      const emptyCopy = forwardedDm(ts, 'unused', {
        text: undefined,
        fallback: undefined,
        author_name: 'Empty Copy',
        author_id: AGENT_BOT_USER,
      });
      await sendEnvelope(
        'env-empty-then-described',
        forwarding('1790000601.000905', [emptyCopy, forwardedDm(ts, 'described copy')]),
      );
      await sendEnvelope(
        'env-empty-only',
        forwarding('1790000601.000906', [emptyCopy], `<@${BOT_USER}> <${permalink(ts)}>`),
      );
      await nextInbound(2);
      expect(content(0).links).toEqual([
        {
          url: permalink(ts),
          description: 'described copy',
          forwarded: {
            author: 'No Photo',
            authorId: 'U0NOPHOTOUSER',
            postedAt: new Date(Number(ts) * 1000).toISOString(),
          },
        },
      ]);
      expect(content(1).links).toBeUndefined();
    });

    it('screens a share that names its message only in original_url, and never fetches it', async () => {
      inbound.length = 0;
      const ts = '1790000601.000300';
      channelRows.set(ts, { type: 'message', user: HUMAN, text: 'readable original', ts });
      await sendEnvelope(
        'env-original-url-share',
        forwarding('1790000601.000903', [
          forwardedDm(ts, 'shared by original_url', { from_url: undefined, original_url: permalink(ts) }),
        ]),
      );
      await nextInbound(1);
      expect(content(0).replyTo).toBeUndefined();
      expect(content(0).links).toMatchObject([{ description: 'shared by original_url', forwarded: {} }]);
    });

    it('still quotes a plain http Slack permalink the sender pasted', async () => {
      inbound.length = 0;
      const ts = '1790000601.000400';
      channelRows.set(ts, { type: 'message', user: HUMAN, text: 'quoted over http', ts });
      const url = `http://example.slack.com/archives/${CHANNEL}/p${ts.replace('.', '')}`;
      await sendEnvelope('env-http-permalink', forwarding('1790000601.000904', [], `<@${BOT_USER}> see <${url}>`));
      await nextInbound(1);
      expect(content(0).replyTo).toMatchObject({ text: 'quoted over http' });
    });

    it('leaves an ordinary link preview as it was', async () => {
      inbound.length = 0;
      const url = 'https://example.com/report?month=feb';
      await sendEnvelope(
        'env-web-unfurl',
        forwarding(
          '1790000600.000905',
          [
            {
              from_url: url,
              original_url: url,
              title: 'February report',
              text: 'Totals by region',
              service_name: 'Example',
            },
          ],
          `<@${BOT_USER}> see <${url}>`,
        ),
      );
      await nextInbound(1);
      expect(content(0).links).toEqual([
        { url, title: 'February report', description: 'Totals by region', siteName: 'Example' },
      ]);
    });
  });

  it('delivers a direct message as a DM addressed to the bot', async () => {
    inbound.length = 0;
    await sendEnvelope(
      'env-dm',
      message({
        type: 'message',
        channel: DM,
        channel_type: 'im',
        user: HUMAN,
        text: 'a private question',
        ts: '1790000004.000100',
      }),
    );
    await nextInbound(1);

    expect(inbound[0]).toMatchObject({ platformId: `slack:${DM}`, threadId: `slack:${DM}:1790000004.000100` });
    expect(inbound[0]!.message).toMatchObject({ isMention: true, isDM: true });
    expect(inbound[0]!.message.content).toMatchObject({ text: 'a private question' });
  });

  it('downloads a shared file above the adapter default with the bot token, and refuses one above the host limit', async () => {
    const { INBOUND_ATTACHMENT_MAX_BYTES } = await import('../config.js');
    const MiB = 1024 * 1024;
    const big = 'https://files.slack.com/files-pri/T0TEAMTEST-F0BIG/originals.zip';
    const huge = 'https://files.slack.com/files-pri/T0TEAMTEST-F0HUGE/footage.zip';
    const requests = serveAttachments(
      new Map([
        [big, 30 * MiB],
        [huge, INBOUND_ATTACHMENT_MAX_BYTES + 1],
      ]),
    );
    const file = (id: string, name: string, size: number, url: string) => ({
      id,
      name,
      mimetype: 'application/zip',
      filetype: 'zip',
      size,
      url_private: url,
      url_private_download: url,
    });
    inbound.length = 0;
    await sendEnvelope(
      'env-files',
      message({
        type: 'message',
        subtype: 'file_share',
        channel: CHANNEL,
        channel_type: 'channel',
        user: HUMAN,
        text: 'the archives',
        ts: '1790000007.000100',
        files: [file('F0HUGE', 'footage.zip', 101 * MiB, huge), file('F0BIG', 'originals.zip', 30 * MiB, big)],
      }),
    );
    await nextInbound(1);

    const attachments = (inbound[0]!.message.content as { attachments: Array<{ name: string; data?: string }> })
      .attachments;
    expect(attachments.map((a) => a.name)).toEqual(['footage.zip', 'originals.zip']);
    expect(attachments[0]!.data).toBeUndefined();
    expect(Buffer.from(attachments[1]!.data ?? '', 'base64').length).toBe(30 * MiB);
    expect(requests).toEqual([{ url: big, authorization: `Bearer ${BOT_TOKEN}` }]);
  });

  it.each([
    ['declared truthfully, without requesting the file that would not fit', 'honest', 2],
    ['understated, by checking the bytes that arrived', 'understated', 3],
  ])("stops a message's files at the per-message budget when their sizes are %s", async (_label, sizes, fetched) => {
    const { INBOUND_ATTACHMENTS_PER_MESSAGE_MAX_BYTES } = await import('../config.js');
    const MiB = 1024 * 1024;
    const each = Math.floor(INBOUND_ATTACHMENTS_PER_MESSAGE_MAX_BYTES / 2.5);
    const urls = ['F0ONE', 'F0TWO', 'F0THREE'].map(
      (id) => `https://files.slack.com/files-pri/T0TEAMTEST-${id}/part.bin`,
    );
    const requests = serveAttachments(new Map(urls.map((url) => [url, each])));
    inbound.length = 0;
    await sendEnvelope(
      `env-budget-${sizes}`,
      message({
        type: 'message',
        subtype: 'file_share',
        channel: CHANNEL,
        channel_type: 'channel',
        user: HUMAN,
        text: 'three parts',
        ts: sizes === 'honest' ? '1790000008.000100' : '1790000009.000100',
        files: urls.map((url, i) => ({
          id: `F0PART${i}`,
          name: `part${i}.bin`,
          mimetype: 'application/octet-stream',
          size: sizes === 'honest' ? each : 1024,
          url_private: url,
        })),
      }),
    );
    await nextInbound(1);

    const attachments = (inbound[0]!.message.content as { attachments: Array<{ data?: string }> }).attachments;
    expect(attachments.map((a) => Buffer.from(a.data ?? '', 'base64').length)).toEqual([each, each, 0]);
    expect(requests.map((request) => request.url)).toEqual(urls.slice(0, fetched));
    expect(each).toBeGreaterThan(25 * MiB);
  });

  it('posts an agent reply into its thread through chat.postMessage', async () => {
    const adapter = registry.getChannelAdapterExact('slack')!;
    const id = await adapter.deliver(`slack:${CHANNEL}`, `slack:${CHANNEL}:1790000001.000100`, {
      kind: 'chat',
      content: { text: 'a reply from the agent' },
    });

    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ channel: CHANNEL, thread_ts: '1790000001.000100' });
    expect(JSON.stringify(posted[0])).toContain('a reply from the agent');
    expect(id).toBe('1790000099.000100');
  });

  it('posts an agent card in its thread as the Block Kit it was checked against, rich pieces included', async () => {
    const adapter = registry.getChannelAdapterExact('slack')!;
    posted.length = 0;
    const id = await adapter.deliver(`slack:${CHANNEL}`, `slack:${CHANNEL}:1790000001.000100`, {
      kind: 'chat-sdk',
      content: {
        type: 'card',
        fallbackText: 'Deploys: ledger-api 9',
        spec: {
          root: 'card',
          elements: {
            card: { type: 'Card', props: {}, children: ['title', 'rows', 'links'] },
            title: {
              type: 'Text',
              props: { content: 'Deploys', button: { label: 'Open', url: 'https://example.com/deploys' } },
              children: [],
            },
            rows: {
              type: 'Table',
              props: {
                headers: ['Service', 'Deploys'],
                rows: [
                  [
                    { text: 'ledger-api', url: 'https://example.com/ledger' },
                    { text: '9', value: 9 },
                  ],
                ],
              },
              children: [],
            },
            links: { type: 'Actions', props: {}, children: ['all'] },
            all: {
              type: 'LinkButton',
              props: { label: 'All services', url: 'https://example.com/all', style: 'primary' },
              children: [],
            },
          },
        },
      },
    });

    expect(id).toBe('1790000099.000100');
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ channel: CHANNEL, thread_ts: '1790000001.000100' });
    const blocks = JSON.parse(posted[0]!.blocks as string) as Array<Record<string, unknown>>;
    expect(blocks.map((block) => block.type)).toEqual(['section', 'data_table', 'actions']);
    expect(blocks[0]!.accessory).toMatchObject({ type: 'button', url: 'https://example.com/deploys' });
    expect((blocks[1]!.rows as unknown[][])[1]).toEqual([
      {
        type: 'rich_text',
        elements: [
          {
            type: 'rich_text_section',
            elements: [{ type: 'link', url: 'https://example.com/ledger', text: 'ledger-api' }],
          },
        ],
      },
      { type: 'raw_number', value: 9, text: '9' },
    ]);
    expect((blocks[2]!.elements as unknown[])[0]).toMatchObject({ url: 'https://example.com/all', style: 'primary' });
  });

  it('hands the agent Slack’s reason when Slack refuses a card’s blocks', async () => {
    const adapter = registry.getChannelAdapterExact('slack')!;
    const refused = adapter.deliver(`slack:${CHANNEL}`, `slack:${CHANNEL}:1790000001.000100`, {
      kind: 'chat-sdk',
      content: {
        type: 'card',
        fallbackText: 'Report',
        spec: {
          root: 'card',
          elements: {
            card: { type: 'Card', props: {}, children: ['note'] },
            note: {
              type: 'Text',
              props: { content: REFUSED_BLOCKS, button: { label: 'Open', url: 'https://example.com/report' } },
              children: [],
            },
          },
        },
      },
    });

    await expect(refused).rejects.toThrow(
      'Slack rejected blocks (invalid_blocks): ["must be a valid url [json-pointer:/blocks/0/accessory/url]"',
    );
  });

  describe('agent sessions', () => {
    const thread = (ts: string) => `slack:${CHANNEL}:${ts}`;
    const callsFor = (token: string) => sessionCalls.filter((call) => call.auth === `Bearer ${token}`);
    const agentCalls = () => callsFor(AGENT_BOT_TOKEN);
    const statuses = (ts: string) =>
      sessionCalls
        .filter((call) => call.thread_ts === ts && call.method === 'agents.sessions.setStatus')
        .map((c) => c.status);
    const app = async (
      channelType: string,
      botToken: string,
      options: { appToken?: string; agentSessions?: boolean } = { agentSessions: true },
    ) => {
      const { registerSlackWorkspace } = await import('./slack.js');
      registerSlackWorkspace({ channelType, botToken, signingSecret: 'unused', ...options });
      await registry.startChannelAdapter(channelType);
      return registry.getChannelAdapterExact(channelType)!;
    };
    const agentApp = () => app('slack-agent', AGENT_BOT_TOKEN);
    const stopEvent = (ts: string) => ({
      ...message({ type: 'agent_session_stopped', channel: CHANNEL, ts: `${ts}9` }),
      event: {
        type: 'agent_session_stopped',
        channel: CHANNEL,
        thread_ts: ts,
        user: HUMAN,
        streaming_message_ts: [],
        event_ts: `${ts}9`,
      },
    });

    it('opens a session in a declared app’s thread when work starts, once, and leaves it active when work ends', async () => {
      const adapter = await agentApp();
      sessionCalls.length = 0;

      await adapter.setTyping!(`slack:${CHANNEL}`, thread('1790000100.000100'));
      await adapter.setTyping!(`slack:${CHANNEL}`, thread('1790000100.000100'));
      await adapter.clearTyping!(`slack:${CHANNEL}`, thread('1790000100.000100'));

      expect(agentCalls()).toEqual([
        expect.objectContaining({
          method: 'agents.sessions.setStatus',
          channel_id: CHANNEL,
          thread_ts: '1790000100.000100',
          status: 'processing',
        }),
        expect.objectContaining({
          method: 'agents.sessions.setStatus',
          thread_ts: '1790000100.000100',
          status: 'active',
        }),
      ]);
    });

    it('keeps the stop button while another session still works in the same thread', async () => {
      const adapter = await agentApp();
      sessionCalls.length = 0;
      const shared = '1790000110.000100';

      await adapter.setTyping!(`slack:${CHANNEL}`, thread(shared), undefined, 'session-a');
      await adapter.setTyping!(`slack:${CHANNEL}`, thread(shared), undefined, 'session-b');
      await adapter.clearTyping!(`slack:${CHANNEL}`, thread(shared), 'session-a');
      expect(statuses(shared)).toEqual(['processing']);

      await adapter.clearTyping!(`slack:${CHANNEL}`, thread(shared), 'session-b');
      expect(statuses(shared)).toEqual(['processing', 'active']);
    });

    it('retries an idle write Slack rate-limits, so the loader does not stay', async () => {
      const adapter = await agentApp();
      sessionCalls.length = 0;

      await adapter.setTyping!(`slack:${CHANNEL}`, thread(IDLE_LIMITED_THREAD_TS));
      await adapter.clearTyping!(`slack:${CHANNEL}`, thread(IDLE_LIMITED_THREAD_TS));

      await vi.waitFor(() => expect(statuses(IDLE_LIMITED_THREAD_TS)).toEqual(['processing', 'active', 'active']), {
        timeout: 4_000,
      });
    });

    const writes = (ts: string) => statusWrites.filter((w) => w.thread_ts === ts).map((w) => w.write);

    it('never lets an older legacy typing call land after the idle write', async () => {
      const adapter = await agentApp();
      const ts = '1790000130.000100';
      const release = hold('assistant.threads.setStatus', ts);

      const first = adapter.setTyping!(`slack:${CHANNEL}`, thread(ts), 'is thinking…', 'session-a');
      await vi.waitFor(() => expect(writes(ts)).toEqual(['processing']));
      const second = adapter.setTyping!(`slack:${CHANNEL}`, thread(ts), 'is thinking…', 'session-a');
      const idle = adapter.clearTyping!(`slack:${CHANNEL}`, thread(ts), 'session-a');
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(writes(ts)).toEqual(['processing']);

      release();
      await Promise.all([first, second, idle]);
      expect(writes(ts)).toEqual(['processing', 'legacy', 'active']);
    });

    it('never lets an older processing write land after the idle write', async () => {
      const adapter = await agentApp();
      const ts = '1790000131.000100';
      const release = hold('agents.sessions.setStatus', ts);

      const typing = adapter.setTyping!(`slack:${CHANNEL}`, thread(ts), undefined, 'session-a');
      const idle = adapter.clearTyping!(`slack:${CHANNEL}`, thread(ts), 'session-a');
      await new Promise((resolve) => setTimeout(resolve, 200));
      release();
      await Promise.all([typing, idle]);

      expect(writes(ts).at(-1)).toBe('active');
    });

    it('never lets a late idle write take the stop button from the next turn', async () => {
      const adapter = await agentApp();
      const ts = '1790000132.000100';
      const release = hold('assistant.threads.setStatus', ts);

      const turnOne = adapter.setTyping!(`slack:${CHANNEL}`, thread(ts), 'is thinking…', 'session-a');
      await vi.waitFor(() => expect(writes(ts)).toEqual(['processing']));
      const idle = adapter.clearTyping!(`slack:${CHANNEL}`, thread(ts), 'session-a');
      const turnTwo = adapter.setTyping!(`slack:${CHANNEL}`, thread(ts), 'is thinking…', 'session-a');
      release();
      await Promise.all([turnOne, idle, turnTwo]);

      expect(writes(ts)).not.toContain('active');
      expect(writes(ts).at(-1)).not.toBe('active');
      await adapter.clearTyping!(`slack:${CHANNEL}`, thread(ts), 'session-a');
      expect(writes(ts).at(-1)).toBe('active');
    });

    it('moves on past a status write that never settles; one Slack applies late still lands last', async () => {
      const { _setSlackSessionWriteTimeoutForTesting } = await import('./slack-agent-sessions.js');
      _setSlackSessionWriteTimeoutForTesting(200);
      const adapter = await agentApp();
      const ts = '1790000133.000100';
      const release = hold('assistant.threads.setStatus', ts);
      try {
        await adapter.setTyping!(`slack:${CHANNEL}`, thread(ts), 'is thinking…', 'session-a');
        await adapter.clearTyping!(`slack:${CHANNEL}`, thread(ts), 'session-a');
        await adapter.setTyping!(`slack:${CHANNEL}`, thread(ts), 'is thinking…', 'session-a');
        await adapter.clearTyping!(`slack:${CHANNEL}`, thread(ts), 'session-a');
        expect(writes(ts)).toEqual(['processing', 'active', 'processing', 'legacy', 'active']);
      } finally {
        release();
        _setSlackSessionWriteTimeoutForTesting(15_000);
      }

      // The timed-out request is only abandoned, not cancelled: when Slack finally applies it, it lands after the
      // newer idle write, and the thread shows a stale loader until its next write (a known limit).
      await vi.waitFor(() =>
        expect(writes(ts)).toEqual(['processing', 'active', 'processing', 'legacy', 'active', 'legacy']),
      );
    });

    it('renames a declared app’s session and returns the title Slack stored', async () => {
      const adapter = await agentApp();
      sessionCalls.length = 0;

      await expect(adapter.renameThread!(thread('1790000100.000100'), 'Quarterly plan')).resolves.toBe(
        'Quarterly plan (as Slack stored it)',
      );
      expect(agentCalls()).toEqual([
        expect.objectContaining({
          method: 'agents.sessions.rename',
          channel_id: CHANNEL,
          thread_ts: '1790000100.000100',
          title: 'Quarterly plan',
        }),
      ]);
    });

    it('names a thread from before sessions by opening its session with the title, in one more call', async () => {
      const adapter = await agentApp();
      sessionCalls.length = 0;

      await expect(adapter.renameThread!(thread(OLD_THREAD_TS), 'Old thread')).resolves.toBe('Old thread');
      expect(agentCalls().map(({ method, status, title }) => [method, status, title])).toEqual([
        ['agents.sessions.rename', undefined, 'Old thread'],
        ['agents.sessions.setStatus', 'active', 'Old thread'],
      ]);
    });

    it('reports Slack refusing the name as a refused name, in one call, and sends names without #', async () => {
      const adapter = await agentApp();
      const { ChannelNameRefusedError } = await import('./adapter.js');
      sessionCalls.length = 0;

      await expect(adapter.renameThread!(thread(INVALID_NAME_THREAD_TS), 'Any name')).rejects.toBeInstanceOf(
        ChannelNameRefusedError,
      );
      expect(sessionCalls).toHaveLength(1);
      expect(adapter.threadNameFor!('Fix example #1234 renaming sample widgets in the demo screen', false)).toBe(
        'Fix example 1234 renaming sample widgets in the demo screen',
      );
      expect(adapter.threadNameFor!('Fix example #1235 removing the sample-widget sync', true)).toBe(
        'Fix example removing the sample-widget sync',
      );
    });

    it('reports a name refused while opening a session for a thread from before sessions as a refused name', async () => {
      const adapter = await agentApp();
      const { ChannelNameRefusedError } = await import('./adapter.js');
      sessionCalls.length = 0;

      await expect(adapter.renameThread!(thread(INVALID_NAME_OLD_THREAD_TS), 'Any name')).rejects.toBeInstanceOf(
        ChannelNameRefusedError,
      );
      expect(agentCalls().map(({ method }) => method)).toEqual(['agents.sessions.rename', 'agents.sessions.setStatus']);
    });

    it('hands a rate limit’s wait to the caller instead of sleeping through it', async () => {
      const adapter = await agentApp();
      const { ChannelRateLimitedError } = await import('./adapter.js');
      sessionCalls.length = 0;

      const rename = adapter.renameThread!(thread(LIMITED_THREAD_TS), 'Busy thread');
      await expect(rename).rejects.toBeInstanceOf(ChannelRateLimitedError);
      await expect(rename).rejects.toMatchObject({ retryAfterMs: 7000 });
      expect(sessionCalls).toHaveLength(1);
    });

    it('leaves an app without assistant:write exactly as it was: no session calls, no thread names', async () => {
      const adapter = registry.getChannelAdapterExact('slack')!;
      sessionCalls.length = 0;

      await adapter.setTyping!(`slack:${CHANNEL}`, thread('1790000101.000100'));

      expect(adapter.renameThread).toBeUndefined();
      expect(adapter.clearTyping).toBeUndefined();
      expect(sessionCalls).toEqual([]);
    });

    it('leaves an app holding assistant:write that the operator has not opted in untouched', async () => {
      const adapter = await app('slack-not-opted-in', AGENT_BOT_TOKEN, {});
      sessionCalls.length = 0;

      await adapter.setTyping!(`slack:${CHANNEL}`, thread('1790000107.000100'));

      expect(adapter.renameThread).toBeUndefined();
      expect(adapter.clearTyping).toBeUndefined();
      expect(sessionCalls).toEqual([]);
    });

    it('refuses only the thread when Slack’s refusal can be about one conversation, first call or not', async () => {
      const adapter = await app('slack-local', LOCAL_BOT_TOKEN);
      sessionCalls.length = 0;

      await adapter.setTyping!(`slack:${CHANNEL}`, thread(CHANNEL_GONE_THREAD_TS));
      await adapter.setTyping!(`slack:${CHANNEL}`, thread('1790000120.000100'));
      await adapter.setTyping!(`slack:${CHANNEL}`, thread(NO_PERMISSION_THREAD_TS));
      await adapter.setTyping!(`slack:${CHANNEL}`, thread('1790000121.000100'));
      // A refused thread is not asked again; a working one still is.
      await adapter.clearTyping!(`slack:${CHANNEL}`, thread(CHANNEL_GONE_THREAD_TS));
      await adapter.setTyping!(`slack:${CHANNEL}`, thread(CHANNEL_GONE_THREAD_TS));

      expect(adapter.renameThread).toBeDefined();
      expect(callsFor(LOCAL_BOT_TOKEN).map(({ thread_ts, status }) => [thread_ts, status])).toEqual([
        [CHANNEL_GONE_THREAD_TS, 'processing'],
        ['1790000120.000100', 'processing'],
        [NO_PERMISSION_THREAD_TS, 'processing'],
        ['1790000121.000100', 'processing'],
      ]);
    });

    it('hands a declared app’s stop press, as the presser, to the session working in the thread and nothing else', async () => {
      const adapter = await app('slack-stopper', STOPPER_BOT_TOKEN, {
        appToken: STOPPER_APP_TOKEN,
        agentSessions: true,
      });
      await vi.waitFor(() => expect(appSockets.get(STOPPER_APP_TOKEN)).toBeDefined());
      const ts = '1790000104.000100';
      await adapter.setTyping!(`slack:${CHANNEL}`, thread(ts), undefined, 'session-working');
      inbound.length = 0;
      sessionCalls.length = 0;
      mockRequestStop.mockClear();

      await sendEnvelope('env-stop', stopEvent(ts), appSockets.get(STOPPER_APP_TOKEN));
      await vi.waitFor(() => expect(mockRequestStop).toHaveBeenCalled());

      // One target, the working session: the router never sees the press, so no other wiring in the room is stopped
      // and a wiring that engages on a keyword cannot miss it.
      expect(mockRequestStop.mock.calls).toEqual([
        [
          {
            sessionId: 'session-working',
            userId: `slack-stopper:${HUMAN}`,
            threadId: thread(ts),
            pressId: expect.any(String),
          },
        ],
      ]);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(inbound).toEqual([]);
      expect(sessionCalls).toEqual([]);
    });

    it('still stops the other working session when stopping one throws', async () => {
      const adapter = await app('slack-stopper', STOPPER_BOT_TOKEN, {
        appToken: STOPPER_APP_TOKEN,
        agentSessions: true,
      });
      await vi.waitFor(() => expect(appSockets.get(STOPPER_APP_TOKEN)).toBeDefined());
      const ts = '1790000110.000100';
      await adapter.setTyping!(`slack:${CHANNEL}`, thread(ts), undefined, 'session-one');
      await adapter.setTyping!(`slack:${CHANNEL}`, thread(ts), undefined, 'session-two');
      mockRequestStop.mockClear();
      mockRequestStop.mockRejectedValueOnce(new Error('inbound.db is locked'));

      await sendEnvelope('env-stop-two', stopEvent(ts), appSockets.get(STOPPER_APP_TOKEN));
      await vi.waitFor(() => expect(mockRequestStop).toHaveBeenCalledTimes(2));

      expect(mockRequestStop.mock.calls.map(([press]) => press.sessionId)).toEqual(['session-one', 'session-two']);
    });

    it('stops nothing when no session of this app is working in the pressed thread', async () => {
      mockRequestStop.mockClear();
      inbound.length = 0;

      await sendEnvelope('env-stop-idle', stopEvent('1790000109.000100'), appSockets.get(STOPPER_APP_TOKEN));
      await new Promise((resolve) => setTimeout(resolve, 300));

      expect(mockRequestStop).not.toHaveBeenCalled();
      expect(inbound).toEqual([]);
    });

    it('ignores a stop press to an app that has not opted in', async () => {
      inbound.length = 0;
      sessionCalls.length = 0;

      await sendEnvelope('env-stop-not-opted-in', stopEvent('1790000108.000100'));
      await new Promise((resolve) => setTimeout(resolve, 300));

      expect(mockRequestStop).not.toHaveBeenCalled();
      expect(inbound).toEqual([]);
      expect(sessionCalls).toEqual([]);
    });

    it('turns sessions off on an app-wide refusal, still ending the work already shown', async () => {
      const adapter = await agentApp();
      expect(adapter.renameThread).toBeDefined();
      sessionCalls.length = 0;

      await adapter.setTyping!(`slack:${CHANNEL}`, thread('1790000102.000100'));
      await adapter.setTyping!(`slack:${CHANNEL}`, thread(REFUSED_APP_THREAD_TS));
      await adapter.setTyping!(`slack:${CHANNEL}`, thread('1790000103.000100'));
      expect(adapter.renameThread).toBeUndefined();

      await adapter.clearTyping!(`slack:${CHANNEL}`, thread('1790000102.000100'));
      expect(agentCalls().map(({ thread_ts, status }) => [thread_ts, status])).toEqual([
        ['1790000102.000100', 'processing'],
        [REFUSED_APP_THREAD_TS, 'processing'],
        ['1790000102.000100', 'active'],
      ]);
    });
  });

  it('answers every Web API call the host made, so no step ran on a faked failure', () => {
    expect([...unfaked]).toEqual([]);
  });
});
