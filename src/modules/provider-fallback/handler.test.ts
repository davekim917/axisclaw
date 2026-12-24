import fs from 'fs';
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';

const killed: Array<{ sessionId: string; reason: string }> = [];
vi.mock('../../container-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../container-runner.js')>()),
  isAdoptedContainer: vi.fn(() => false),
  killContainer: vi.fn((sessionId: string, reason: string) => {
    killed.push({ sessionId, reason });
  }),
  wakeContainer: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../notify-owner.js', () => ({ notifyOwner: vi.fn(async () => ({ code: 0 })) }));

// The Claude handler reads the install's .env, whose values win over process.env; a checkout with one must not
// change what these tests see.
vi.mock('../../env.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../env.js')>()),
  readEnvFileMatching: () => ({}),
}));

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual('../../config.js');
  return {
    ...actual,
    DATA_DIR: TEST_DIR,
    GROUPS_DIR: `${TEST_DIR}/groups`,
  };
});

const { TEST_DIR } = vi.hoisted(() => ({ TEST_DIR: uniqueTmpRoot('test-provider-fallback') }));

import { getDeliveryAction } from '../../delivery.js';
import './index.js';
import { closeDb, createAgentGroup, initMigratedTestDb } from '../../db/index.js';
import { createSession } from '../../db/sessions.js';
import { isAdoptedContainer, killContainer, wakeContainer } from '../../container-runner.js';
import { outboundDbPath } from '../../mailbox/sqlite/paths.js';
import { withMailboxSession } from '../../session-manager.js';
import { openOutboundDbWritable } from '../mailbox/openers.js';
import { getProviderHealth, isProviderUnavailable, markProviderUnavailable } from '../../db/provider-health.js';
import { log } from '../../log.js';
import type { Session } from '../../types.js';
import { notifyOwner } from '../../notify-owner.js';
import { SYSTEM_ERROR_PARK_MAX_MS, handleProviderUnavailable, measuredResetAt } from './handler.js';
import { handleProviderRetryPrimary } from './retry-primary.js';
import { handleProviderTurnCompleted } from './turn-completed.js';
import { handleCodexAccountExhausted, handleCodexLoginRefused } from './codex-account.js';
import {
  codexAccountRing,
  isCodexAccountExhausted,
  issueCodexLoginIds,
  workgroupCodexAccount,
} from '../../codex-accounts.js';
import { handleClaudeAccountExhausted } from './claude-account.js';
import { claudeTokenFingerprint, isClaudeAccountSpent } from '../../claude-accounts.js';

const GID = 'ag-pf';
const FOLDER = 'pf-group';
const QUOTA_MESSAGE =
  "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Aug 8th, 2126 12:42 AM.";

const session = { id: 'sess-pf', agent_group_id: GID } as unknown as Session;

function writeConfig(config: Record<string, unknown>): void {
  const dir = `${TEST_DIR}/groups/${FOLDER}`;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(`${dir}/container.json`, JSON.stringify(config));
}

describe('provider_unavailable handler', () => {
  beforeEach(async () => {
    killed.length = 0;
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    await initMigratedTestDb();
    await createAgentGroup({
      id: GID,
      name: FOLDER,
      folder: FOLDER,
      agent_provider: null,
      created_at: new Date().toISOString(),
    });
  });
  afterEach(async () => {
    await closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('records the outage window and respawns the reporting session', async () => {
    writeConfig({ provider: 'codex', providerFallback: { provider: 'claude' } });
    await handleProviderUnavailable(
      { action: 'provider_unavailable', provider: 'codex', message: QUOTA_MESSAGE },
      session,
    );
    expect(await isProviderUnavailable(GID, 'codex')).toBe(true);
    // The stated reset parsed, but it is only an upper bound: the retry lands
    // on the backoff schedule so an early account restore is discovered
    // quickly instead of waiting out the quoted date.
    const row = await getProviderHealth(GID, 'codex');
    const windowMs = Date.parse(row!.unavailable_until as string) - Date.now();
    expect(windowMs).toBeGreaterThan(14 * 60_000);
    expect(windowMs).toBeLessThanOrEqual(15 * 60_000);
    expect(killed).toHaveLength(1);
    expect(killed[0].sessionId).toBe('sess-pf');
  });

  it('does nothing when the group declares no fallback — the outage stays loud', async () => {
    writeConfig({ provider: 'codex' });
    await handleProviderUnavailable({ provider: 'codex', message: QUOTA_MESSAGE }, session);
    expect(await isProviderUnavailable(GID, 'codex')).toBe(false);
    expect(killed).toHaveLength(0);
  });

  it('replays a stale ineligible fallback on the primary without a cooldown or a host post', async () => {
    writeConfig({ provider: 'codex', providerFallback: { provider: 'OpenCode2' } });
    const now = new Date().toISOString();
    const active: Session = {
      ...session,
      messaging_group_id: null,
      thread_id: null,
      agent_provider: null,
      status: 'active',
      container_status: 'running',
      last_active: now,
      created_at: now,
    };
    await createSession(active);
    await withMailboxSession(GID, active.id, (mailbox) =>
      mailbox.insertMessage({
        id: 'question',
        kind: 'chat',
        timestamp: now,
        channelType: 'cli',
        platformId: 'cli:sample',
        threadId: 'term-sample',
        content: '{"text":"hello"}',
        processAfter: null,
        recurrence: null,
      }),
    );
    const out = openOutboundDbWritable(outboundDbPath(GID, active.id));
    try {
      out
        .prepare("INSERT INTO processing_ack (message_id, status, status_changed) VALUES ('question', 'processing', ?)")
        .run(now);
    } finally {
      out.close();
    }
    vi.mocked(isAdoptedContainer).mockReturnValueOnce(true);
    await handleProviderUnavailable(
      { provider: 'codex', fallbackProvider: 'opencode2', message: 'Quota exhausted' },
      active,
    );
    expect(await getProviderHealth(GID, 'codex')).toBeUndefined();
    expect(killed).toHaveLength(1);
    const [id, , onExit, intent] = vi.mocked(killContainer).mock.calls.at(-1)!;
    expect([id, intent]).toEqual([active.id, 'respawn_after_stop']);
    await onExit!();
    await withMailboxSession(GID, active.id, (mailbox) => {
      expect(mailbox.listOutboundMessageIds()).toEqual([]);
      expect(mailbox.getMessageForRetry('question', 'pending')).toBeDefined();
    });
    expect(wakeContainer).toHaveBeenCalledWith(
      expect.objectContaining({ id: active.id }),
      undefined,
      expect.anything(),
    );
  });

  it('does not respawn when the fallback is exhausted too — no bounce loop', async () => {
    writeConfig({ provider: 'codex', providerFallback: { provider: 'claude' } });
    // The fallback died first (this container was already running on it).
    await markProviderUnavailable(GID, 'claude', 'quota', {});
    await handleProviderUnavailable({ provider: 'codex', message: QUOTA_MESSAGE }, session);
    expect(await isProviderUnavailable(GID, 'codex')).toBe(true);
    expect(killed).toHaveLength(0);
  });

  it('ignores a report with no provider', async () => {
    writeConfig({ provider: 'codex', providerFallback: { provider: 'claude' } });
    await handleProviderUnavailable({ message: QUOTA_MESSAGE }, session);
    expect(await getProviderHealth(GID, 'codex')).toBeUndefined();
    expect(killed).toHaveLength(0);
  });

  it('falls back to backoff when the provider states no reset time', async () => {
    writeConfig({ provider: 'codex', providerFallback: { provider: 'claude' } });
    await handleProviderUnavailable({ provider: 'codex', message: 'usage limit reached' }, session);
    const row = await getProviderHealth(GID, 'codex');
    expect(row?.consecutive_failures).toBe(1);
    expect(await isProviderUnavailable(GID, 'codex')).toBe(true);
  });

  // Read → park (plan item 0.7): the container's pre-turn Codex rate-limit
  // park arrives as a quota report carrying the window's own reset.
  it('parks until a MEASURED resetAt exactly, and names the reading in last_error_message', async () => {
    writeConfig({ provider: 'codex', providerFallback: { provider: 'claude' } });
    const resetAt = new Date(Date.now() + 3 * 24 * 60 * 60_000).toISOString();
    const message = `Codex rate limit reached (workspace_owner_usage_limit_reached) [seven_day] 100% used (resets ${resetAt})`;
    await handleProviderUnavailable(
      { action: 'provider_unavailable', provider: 'codex', classification: 'quota', message, resetAt },
      session,
    );
    const row = await getProviderHealth(GID, 'codex');
    expect(row?.unavailable_until).toBe(resetAt);
    expect(row?.last_error_class).toBe('quota');
    expect(row?.last_error_message).toBe(message);
    expect(killed).toHaveLength(1);
  });

  it('ignores a past or malformed resetAt and falls back to prose parsing / backoff', async () => {
    writeConfig({ provider: 'codex', providerFallback: { provider: 'claude' } });
    await handleProviderUnavailable(
      {
        provider: 'codex',
        classification: 'quota',
        message: 'usage limit reached',
        resetAt: '2001-01-01T00:00:00.000Z',
      },
      session,
    );
    const first = await getProviderHealth(GID, 'codex');
    expect(Date.parse(first!.unavailable_until as string) - Date.now()).toBeLessThanOrEqual(15 * 60_000);
    await handleProviderUnavailable(
      { provider: 'codex', classification: 'quota', message: 'usage limit reached', resetAt: 'soon-ish' },
      session,
    );
    const second = await getProviderHealth(GID, 'codex');
    expect(Date.parse(second!.unavailable_until as string) - Date.now()).toBeLessThanOrEqual(30 * 60_000);
  });

  it('does not honour a measured resetAt on a non-quota report', async () => {
    writeConfig({ provider: 'codex', providerFallback: { provider: 'claude' } });
    const resetAt = new Date(Date.now() + 3 * 24 * 60 * 60_000).toISOString();
    await handleProviderUnavailable(
      { provider: 'codex', classification: 'unavailable', message: 'stream disconnected', resetAt },
      session,
    );
    const row = await getProviderHealth(GID, 'codex');
    expect(Date.parse(row!.unavailable_until as string) - Date.now()).toBeLessThanOrEqual(15 * 60_000);
  });

  it('bounds the coarse Codex systemError park at 60 minutes however long the streak', async () => {
    writeConfig({ provider: 'codex', providerFallback: { provider: 'claude' } });
    // Six prior unrecovered failures would put plain backoff at its 6h cap.
    for (let i = 0; i < 5; i++) await markProviderUnavailable(GID, 'codex', 'unavailable', {});
    await handleProviderUnavailable(
      {
        provider: 'codex',
        classification: 'unavailable',
        reason: 'system_error',
        message: 'codex_system_error: thread entered systemError state',
      },
      session,
    );
    const row = await getProviderHealth(GID, 'codex');
    expect(row?.consecutive_failures).toBe(6);
    const windowMs = Date.parse(row!.unavailable_until as string) - Date.now();
    expect(windowMs).toBeGreaterThan(SYSTEM_ERROR_PARK_MAX_MS - 60_000);
    expect(windowMs).toBeLessThanOrEqual(SYSTEM_ERROR_PARK_MAX_MS);
  });
});

describe('measuredResetAt', () => {
  const now = Date.parse('2026-09-14T12:00:00.000Z');
  it('accepts only a parseable future instant, normalized to ISO', () => {
    expect(measuredResetAt('2026-09-17T00:00:00Z', now)).toBe('2026-09-17T00:00:00.000Z');
    expect(measuredResetAt('2026-09-14T12:00:00.000Z', now)).toBeNull();
    expect(measuredResetAt('2026-09-01T00:00:00.000Z', now)).toBeNull();
    expect(measuredResetAt('not a date', now)).toBeNull();
    expect(measuredResetAt(1789603200, now)).toBeNull();
    expect(measuredResetAt(undefined, now)).toBeNull();
    expect(measuredResetAt('', now)).toBeNull();
  });
});

describe('provider_retry_primary handler', () => {
  beforeEach(async () => {
    killed.length = 0;
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    await initMigratedTestDb();
    await createAgentGroup({
      id: GID,
      name: FOLDER,
      folder: FOLDER,
      agent_provider: null,
      created_at: new Date().toISOString(),
    });
  });
  afterEach(async () => {
    await closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('clears the window and respawns, so the next spawn lands on the primary', async () => {
    writeConfig({ provider: 'claude', providerFallback: { provider: 'codex' } });
    await markProviderUnavailable(GID, 'claude', 'quota');
    expect(await isProviderUnavailable(GID, 'claude')).toBe(true);

    await handleProviderRetryPrimary({ action: 'provider_retry_primary', requestedModel: 'opus' }, session);

    expect(await isProviderUnavailable(GID, 'claude')).toBe(false);
    expect(killed).toHaveLength(1);
    expect(killed[0].sessionId).toBe('sess-pf');
  });

  it('resets the failure streak too, so an operator-cleared outage reopens at 15m', async () => {
    writeConfig({ provider: 'claude', providerFallback: { provider: 'codex' } });
    // Three failures would put the NEXT window at 60m on the backoff ladder.
    await markProviderUnavailable(GID, 'claude', 'quota');
    await markProviderUnavailable(GID, 'claude', 'quota');
    await markProviderUnavailable(GID, 'claude', 'quota');
    expect((await getProviderHealth(GID, 'claude'))!.consecutive_failures).toBe(3);

    await handleProviderRetryPrimary({ action: 'provider_retry_primary' }, session);

    // The operator asserted the account works. If they are wrong, the next
    // failing turn opens a fresh 15m window rather than resuming the ladder.
    expect((await getProviderHealth(GID, 'claude'))!.consecutive_failures).toBe(0);
    const reopened = await markProviderUnavailable(GID, 'claude', 'quota');
    const windowMs = Date.parse(reopened) - Date.now();
    expect(windowMs).toBeLessThanOrEqual(15 * 60_000);
  });

  it('does nothing when the session is already on its primary', async () => {
    // No outage recorded: `resolveSpawnProvider` reports no fallback, so there
    // is nothing to clear and no reason to burn a container restart. A stale
    // request from a container respawned between the write and this read
    // lands exactly here.
    writeConfig({ provider: 'claude', providerFallback: { provider: 'codex' } });

    await handleProviderRetryPrimary({ action: 'provider_retry_primary' }, session);

    expect(killed).toHaveLength(0);
  });

  it('does nothing when the group declares no fallback', async () => {
    writeConfig({ provider: 'claude' });
    await markProviderUnavailable(GID, 'claude', 'quota');

    await handleProviderRetryPrimary({ action: 'provider_retry_primary' }, session);

    // Without a declared fallback the session was never routed away, so the
    // window is the operator's own visible signal — not ours to clear.
    expect(await isProviderUnavailable(GID, 'claude')).toBe(true);
    expect(killed).toHaveLength(0);
  });
});

describe('provider_turn_completed handler', () => {
  beforeEach(async () => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    await initMigratedTestDb();
    await createAgentGroup({
      id: GID,
      name: FOLDER,
      folder: FOLDER,
      agent_provider: null,
      created_at: new Date().toISOString(),
    });
  });
  afterEach(async () => {
    await closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('ends the failure streak once the provider answers a turn', async () => {
    await markProviderUnavailable(GID, 'codex', 'unavailable');
    await markProviderUnavailable(GID, 'codex', 'unavailable');

    await handleProviderTurnCompleted(
      { action: 'provider_turn_completed', provider: 'Codex', completedAt: new Date(Date.now() + 1_000).toISOString() },
      session,
    );

    const row = await getProviderHealth(GID, 'codex');
    expect(row?.consecutive_failures).toBe(0);
    expect(row?.unavailable_until).toBeNull();
  });

  it('keeps a failure recorded after the answered turn', async () => {
    const answeredAt = new Date(Date.now() - 60_000).toISOString();
    await markProviderUnavailable(GID, 'codex', 'unavailable');

    await handleProviderTurnCompleted(
      { action: 'provider_turn_completed', provider: 'codex', completedAt: answeredAt },
      session,
    );

    expect((await getProviderHealth(GID, 'codex'))?.consecutive_failures).toBe(1);
    expect(await isProviderUnavailable(GID, 'codex')).toBe(true);
  });

  it('ignores a report without a provider or a parseable completion time', async () => {
    await markProviderUnavailable(GID, 'codex', 'unavailable');

    await handleProviderTurnCompleted(
      { action: 'provider_turn_completed', completedAt: new Date().toISOString() },
      session,
    );
    await handleProviderTurnCompleted(
      { action: 'provider_turn_completed', provider: 'codex', completedAt: 'soon' },
      session,
    );

    expect((await getProviderHealth(GID, 'codex'))?.consecutive_failures).toBe(1);
  });
});

describe('codex_account_exhausted handler', () => {
  const HOME = `${TEST_DIR}/home`;
  const originalHome = process.env.HOME;
  let ids: Record<string, string>;

  beforeEach(async () => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    process.env.HOME = HOME;
    await initMigratedTestDb();
    await createAgentGroup({
      id: GID,
      name: FOLDER,
      folder: FOLDER,
      agent_provider: null,
      created_at: new Date().toISOString(),
    });
    const now = new Date().toISOString();
    for (const id of [session.id, 'sess-other']) {
      await createSession({
        id,
        agent_group_id: GID,
        messaging_group_id: null,
        thread_id: id,
        agent_provider: 'codex',
        status: 'active',
        container_status: 'running',
        last_active: now,
        created_at: now,
      });
    }
    ids = await issueCodexLoginIds(session.id, codexAccountRing(HOME));
    writeConfig({ provider: 'codex' });
  });
  afterEach(async () => {
    process.env.HOME = originalHome;
    await closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('marks the login whose id the report quotes', async () => {
    await handleCodexAccountExhausted(
      { home: '/home/node/.codex-fallback-1', loginId: ids['/home/node/.codex-fallback-1'] },
      session,
    );
    expect(isCodexAccountExhausted(`${HOME}/.codex-containers-secondary`)).toBe(true);
    expect(isCodexAccountExhausted(`${HOME}/.codex-containers-primary`)).toBe(false);
  });

  it('alerts once for a refused sign-in and rejects ids from another session or generation', async () => {
    const account = workgroupCodexAccount('example-retail', HOME)!;
    fs.mkdirSync(account.hostHome, { recursive: true });
    vi.mocked(notifyOwner).mockClear();
    const id = (await issueCodexLoginIds(session.id, [account]))['/home/node/.codex'];
    const content = { loginId: id, home: '/invented/untrusted-path', message: 'invented-untrusted-message' };
    await handleCodexLoginRefused(content, { ...session, id: 'another-session' });
    expect(notifyOwner).not.toHaveBeenCalled();
    await Promise.all([handleCodexLoginRefused(content, session), handleCodexLoginRefused(content, session)]);
    expect(notifyOwner).toHaveBeenCalledTimes(1);
    expect(notifyOwner).toHaveBeenCalledWith({
      title: `Codex container login refused: ${account.hostHome}`,
      body: expect.stringContaining('workgroup:example-retail'),
    });
    expect(JSON.stringify(vi.mocked(notifyOwner).mock.calls)).not.toContain('invented-untrusted');
    fs.writeFileSync(`${account.hostHome}/.login-generation`, 'current-sign-in');
    await handleCodexLoginRefused(content, session);
    expect(notifyOwner).toHaveBeenCalledTimes(1);
    const current = (await issueCodexLoginIds(session.id, [account]))['/home/node/.codex'];
    vi.mocked(notifyOwner).mockResolvedValueOnce({ code: 1, message: 'invented transport failure' });
    await expect(handleCodexLoginRefused({ loginId: current }, session)).rejects.toThrow('Could not notify the owner');
    await handleCodexLoginRefused({ loginId: current }, session);
    expect(notifyOwner).toHaveBeenCalledTimes(3);
  });

  it('holds the mark until the reset the container reported', async () => {
    const reset = Date.now() + 6 * 60 * 60_000;
    await handleCodexAccountExhausted(
      {
        home: '/home/node/.codex-fallback-1',
        loginId: ids['/home/node/.codex-fallback-1'],
        resetAt: new Date(reset).toISOString(),
      },
      session,
    );
    expect(isCodexAccountExhausted(`${HOME}/.codex-containers-secondary`, reset - 1)).toBe(true);
    expect(isCodexAccountExhausted(`${HOME}/.codex-containers-secondary`, reset)).toBe(false);
  });

  it('ignores a report with no login id, one issued to another session, or one made up', async () => {
    // A container from before login ids reports its old fallback slot: that is not the new login.
    await handleCodexAccountExhausted({ home: '/home/node/.codex-fallback-1' }, session);
    const other = await issueCodexLoginIds('sess-other', codexAccountRing(HOME).slice(1));
    await handleCodexAccountExhausted(
      { home: '/home/node/.codex-fallback-1', loginId: other['/home/node/.codex-fallback-1'] },
      session,
    );
    await handleCodexAccountExhausted({ home: '/home/node/.codex-fallback-1', loginId: 'made-up' }, session);
    await handleCodexAccountExhausted({}, session);
    expect(isCodexAccountExhausted(`${HOME}/.codex-containers-primary`)).toBe(false);
    expect(isCodexAccountExhausted(`${HOME}/.codex-containers-secondary`)).toBe(false);
  });
});

describe('claude_account_exhausted handler', () => {
  const saved = {
    primary: process.env.CLAUDE_CODE_OAUTH_TOKEN,
    second: process.env.CLAUDE_CODE_OAUTH_TOKEN_2,
  };

  beforeEach(async () => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'invented-claude-primary';
    process.env.CLAUDE_CODE_OAUTH_TOKEN_2 = 'invented-claude-second';
    await initMigratedTestDb();
    await createAgentGroup({
      id: GID,
      name: FOLDER,
      folder: FOLDER,
      agent_provider: null,
      created_at: new Date().toISOString(),
    });
    writeConfig({});
  });
  afterEach(async () => {
    for (const [name, value] of [
      ['CLAUDE_CODE_OAUTH_TOKEN', saved.primary],
      ['CLAUDE_CODE_OAUTH_TOKEN_2', saved.second],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('marks the reported token until the reported reset', async () => {
    const reset = new Date(Date.now() + 2 * 60 * 60_000).toISOString();
    await handleClaudeAccountExhausted(
      {
        slot: 'CLAUDE_CODE_OAUTH_TOKEN_2',
        fingerprint: claudeTokenFingerprint('invented-claude-second'),
        resetAt: reset,
      },
      session,
    );
    expect(isClaudeAccountSpent('invented-claude-second')).toBe(true);
    expect(isClaudeAccountSpent('invented-claude-second', Date.parse(reset))).toBe(false);
    expect(isClaudeAccountSpent('invented-claude-primary')).toBe(false);
  });

  it("logs which slot was turned away and the CLI's sentence, never a token in it", async () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const token = ['sk', 'ant', 'invented'.repeat(4)].join('-');
    try {
      await handleClaudeAccountExhausted(
        {
          slot: 'CLAUDE_CODE_OAUTH_TOKEN_2',
          fingerprint: claudeTokenFingerprint('invented-claude-second'),
          resetAt: null,
          refusal: `API Error: 402 Payment is past due. ${token} ${'x'.repeat(600)}`,
        },
        session,
      );
      expect(warn).toHaveBeenCalledTimes(1);
      const [message, data] = warn.mock.calls[0];
      expect(message).toContain('Claude account turned away');
      expect(data).toMatchObject({
        slot: 'CLAUDE_CODE_OAUTH_TOKEN_2',
        refusal: expect.stringMatching(/^API Error: 402 Payment is past due\. \[REDACTED\] x+$/),
      });
      expect(String(data?.refusal)).toHaveLength(500);
    } finally {
      warn.mockRestore();
    }
  });

  it('ignores a token this group no longer forwards, even under a slot name it still uses', async () => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'invented-claude-primary-b';
    process.env.CLAUDE_CODE_OAUTH_TOKEN_2 = 'invented-claude-second-b';
    await handleClaudeAccountExhausted(
      {
        slot: 'CLAUDE_CODE_OAUTH_TOKEN_2',
        fingerprint: claudeTokenFingerprint('invented-claude-replaced'),
        resetAt: null,
      },
      session,
    );
    await handleClaudeAccountExhausted({ slot: 'CLAUDE_CODE_OAUTH_TOKEN_2', resetAt: null }, session);
    await handleClaudeAccountExhausted({}, session);
    expect(isClaudeAccountSpent('invented-claude-replaced')).toBe(false);
    expect(isClaudeAccountSpent('invented-claude-primary-b')).toBe(false);
    expect(isClaudeAccountSpent('invented-claude-second-b')).toBe(false);
  });
});

describe('calls_cancelled action', () => {
  it.each([
    ['account limit', 'account limit'],
    ['a made-up text from a provider', 'other'],
  ])('logs which calls a provider failure cut off, and "%s" as "%s"', async (reported, reason) => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    await getDeliveryAction('calls_cancelled')!(
      { calls: ['Bash after 0s'], background: false, reason: reported },
      session,
    );
    expect(warn.mock.calls).toEqual([
      [
        'Agent calls cancelled, not by a person',
        { sessionId: 'sess-pf', calls: ['Bash after 0s'], background: false, reason },
      ],
    ]);
    warn.mockRestore();
  });
});
