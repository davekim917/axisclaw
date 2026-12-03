import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../log.js', () => ({
  log: { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined },
  setLogScrubber: () => undefined,
  isSurvivableIoError: () => false,
}));
const dms = vi.hoisted(() => [] as Array<{ title: string; dmOnly?: boolean }>);
vi.mock('../../notify-owner.js', () => ({
  notifyOwner: async (opts: { title: string; dmOnly?: boolean }) => {
    dms.push({ title: opts.title, dmOnly: opts.dmOnly });
    return { code: 0, message: 'delivered' };
  },
}));

import { TIMEZONE } from '../../config.js';
import type { McpOAuthIntegration } from '../../db/mcp-oauth-integrations.js';
import { formatLocalStamp } from '../../timezone.js';
import {
  _resetIntegrationPagesForTesting,
  PAGE_SEND_BUDGET_MS,
  pageIntegrations,
  type OwnerMessage,
} from './alerts.js';
import { REFRESH_MARGIN_MS, UNKNOWN_EXPIRY_REFRESH_INTERVAL_MS } from './service.js';

const NOW = Date.parse('2026-09-17T12:00:00.000Z');
const MIN = 60_000;

function row(over: Partial<McpOAuthIntegration> = {}): McpOAuthIntegration {
  const name = over.name ?? 'alpha-docs';
  return {
    name,
    agent_group_id: 'ag-test',
    mcp_url: `https://${name}.example.test/mcp`,
    resource: null,
    grant_type: 'authorization_code',
    authorization_endpoint: `https://auth.${name}.example.test/authorize`,
    token_endpoint: `https://auth.${name}.example.test/token`,
    registration_endpoint: null,
    issuer: null,
    scopes: null,
    redirect_uri: 'http://127.0.0.1:8765/callback',
    bearer_secret_name: `${name}-bearer`,
    bearer_secret_id: `id-${name}`,
    host_pattern: `${name}.example.test`,
    path_pattern: null,
    status: 'active',
    status_detail: null,
    expires_at: new Date(NOW + 60 * MIN).toISOString(),
    last_refresh_at: new Date(NOW - 50 * MIN).toISOString(),
    created_at: new Date(NOW - 100 * MIN).toISOString(),
    updated_at: new Date(NOW - 50 * MIN).toISOString(),
    ...over,
  };
}

let sent: OwnerMessage[] = [];
const deliver = async (message: OwnerMessage): Promise<boolean> => {
  sent.push(message);
  return true;
};
const titles = (): string[] => sent.map((p) => p.title);

beforeEach(() => {
  _resetIntegrationPagesForTesting();
  sent = [];
  dms.length = 0;
});

describe('pageIntegrations', () => {
  it.each([
    ['a login grant', {}, ['docs/mcp-oauth-integrations.md', '"Provider notes"']],
    [
      'a client-credentials grant',
      { grant_type: 'client_credentials' as const },
      ['ncl secrets intake --client-credentials alpha-docs', '"Client-credentials integrations"'],
    ],
  ])('pages once while %s needs a login, pointing at how to fix it', async (_kind, over, fix) => {
    const dead = row({ ...over, status: 'needs_login', status_detail: 'revoked' });
    for (let tick = 0; tick < 3; tick++) await pageIntegrations([dead], NOW + tick * MIN, deliver);

    expect(titles()).toEqual(['OAuth integration alpha-docs: needs a new login']);
    for (const part of fix) expect(sent[0].body).toContain(part);
    expect(sent[0].body).not.toContain('ncl integrations login');
  });

  it("sends to the owner's DM alone", async () => {
    await pageIntegrations([row({ status: 'needs_login' })], NOW);
    expect(dms).toEqual([{ title: 'OAuth integration alpha-docs: needs a new login', dmOnly: true }]);
  });

  it('pages the expiry of a row that already paged needs_login, when its token actually runs out', async () => {
    const dead = row({ status: 'needs_login', expires_at: new Date(NOW + 5 * MIN).toISOString() });
    await pageIntegrations([dead], NOW, deliver);
    await pageIntegrations([dead], NOW + 6 * MIN, deliver);

    expect(titles()).toEqual([
      'OAuth integration alpha-docs: needs a new login',
      'OAuth integration alpha-docs: token expired',
    ]);
    expect(sent[1].body).toContain(formatLocalStamp(new Date(NOW + 5 * MIN), TIMEZONE));
  });

  it('pages a row that sits inside its refresh margin without renewing on exactly the third tick, and once', async () => {
    const due = row({ expires_at: new Date(NOW + REFRESH_MARGIN_MS - MIN).toISOString() });
    await pageIntegrations([due], NOW, deliver);
    await pageIntegrations([due], NOW + 1_000, deliver);
    expect(sent).toEqual([]);
    await pageIntegrations([due], NOW + 2_000, deliver);
    expect(titles()).toEqual(['OAuth integration alpha-docs: refresh overdue']);
    for (let tick = 3; tick < 6; tick++) await pageIntegrations([due], NOW + tick * 1_000, deliver);
    expect(sent).toHaveLength(1);
  });

  it('pages the expiry of a row whose re-login was started and never finished', async () => {
    const started = row({ status: 'pending', expires_at: new Date(NOW - MIN).toISOString() });
    await pageIntegrations([started], NOW, deliver);
    expect(titles()).toEqual(['OAuth integration alpha-docs: token expired']);
  });

  it('pages again when a credential replacement clears the timestamps of a row that already paged stuck in error', async () => {
    const old = row({
      grant_type: 'client_credentials',
      status: 'error',
      expires_at: new Date(NOW + 30 * MIN).toISOString(),
      last_refresh_at: new Date(NOW - 30 * MIN).toISOString(),
    });
    for (let tick = 0; tick < 3; tick++) await pageIntegrations([old], NOW + tick * MIN, deliver);
    expect(titles()).toEqual(['OAuth integration alpha-docs: stuck in error']);

    const replaced = { ...old, expires_at: null, last_refresh_at: null };
    await pageIntegrations([replaced], NOW + 3 * MIN, deliver);
    await pageIntegrations([replaced], NOW + 4 * MIN, deliver);
    expect(sent).toHaveLength(1);
    await pageIntegrations([replaced], NOW + 5 * MIN, deliver);
    expect(titles()).toEqual([
      'OAuth integration alpha-docs: stuck in error',
      'OAuth integration alpha-docs: stuck in error',
    ]);
    expect(sent[1].body).toContain(formatLocalStamp(new Date(NOW + 3 * MIN), TIMEZONE));
    for (let tick = 6; tick < 9; tick++) await pageIntegrations([replaced], NOW + tick * MIN, deliver);
    expect(sent).toHaveLength(2);
  });

  it('pages a row with no stated expiry whose refreshes keep failing, past twice its refresh interval', async () => {
    const at = (ago: number) =>
      row({ status: 'error', expires_at: null, last_refresh_at: new Date(NOW - ago).toISOString() });
    await pageIntegrations([at(2 * UNKNOWN_EXPIRY_REFRESH_INTERVAL_MS - MIN)], NOW, deliver);
    expect(sent).toEqual([]);
    await pageIntegrations([at(2 * UNKNOWN_EXPIRY_REFRESH_INTERVAL_MS + MIN)], NOW, deliver);
    expect(titles()).toEqual(['OAuth integration alpha-docs: refresh keeps failing']);
  });

  it('sends every open page in one DM, and records a slow DM that lands after the budget instead of sending it again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      let land: (ok: boolean) => void = () => undefined;
      const slow = async (message: OwnerMessage): Promise<boolean> => {
        sent.push(message);
        return new Promise<boolean>((resolve) => (land = resolve));
      };
      const rows = [row({ status: 'needs_login' }), row({ name: 'beta-files', status: 'needs_login' })];
      let done = false;
      void pageIntegrations(rows, NOW, slow).then(() => (done = true));
      await vi.advanceTimersByTimeAsync(PAGE_SEND_BUDGET_MS - 1);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toBe(true);
      expect(titles()).toEqual(['2 OAuth integration problems']);
      expect(sent[0].body).toContain('OAuth integration alpha-docs: needs a new login');
      expect(sent[0].body).toContain('OAuth integration beta-files: needs a new login');

      await pageIntegrations(rows, NOW + MIN, slow);
      expect(sent).toHaveLength(1);
      land(true);
      await vi.advanceTimersByTimeAsync(0);
      for (let tick = 2; tick < 5; tick++) await pageIntegrations(rows, NOW + tick * MIN, slow);
      expect(sent).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fits a DM within a platform message limit and sends the pages left over on the next tick', async () => {
    const rows = Array.from({ length: 8 }, (_, i) => row({ name: `svc-${i}`, status: 'needs_login' }));
    await pageIntegrations(rows, NOW, deliver);
    expect(sent).toHaveLength(1);
    expect(sent[0].title.length + sent[0].body.length).toBeLessThanOrEqual(1800);
    for (let tick = 1; tick < 8; tick++) await pageIntegrations(rows, NOW + tick * MIN, deliver);
    const paged = sent.flatMap((m) =>
      [...`${m.title}\n${m.body}`.matchAll(/OAuth integration (svc-\d):/g)].map((x) => x[1]),
    );
    expect(paged.sort()).toEqual(rows.map((r) => r.name));
  });

  it('pages a row that stays in error on exactly the third tick, whatever its timestamps, and again for a new run', async () => {
    const stuck = row({ grant_type: 'client_credentials', status: 'error', expires_at: null, last_refresh_at: null });
    await pageIntegrations([stuck], NOW, deliver);
    await pageIntegrations([stuck], NOW + MIN, deliver);
    expect(sent).toEqual([]);
    await pageIntegrations([stuck], NOW + 2 * MIN, deliver);
    expect(titles()).toEqual(['OAuth integration alpha-docs: stuck in error']);
    expect(sent[0].body).toContain(formatLocalStamp(new Date(NOW), TIMEZONE));
    expect(sent[0].body).toContain('ncl secrets intake --client-credentials alpha-docs');
    for (let tick = 3; tick < 6; tick++) await pageIntegrations([stuck], NOW + tick * MIN, deliver);
    expect(sent).toHaveLength(1);

    await pageIntegrations([row()], NOW + 6 * MIN, deliver);
    for (let tick = 7; tick < 10; tick++) await pageIntegrations([stuck], NOW + tick * MIN, deliver);
    expect(titles()).toEqual([
      'OAuth integration alpha-docs: stuck in error',
      'OAuth integration alpha-docs: stuck in error',
    ]);
  });

  it('does not page a row that renews inside its margin each time it comes due', async () => {
    for (let tick = 0; tick < 6; tick++) {
      const t = NOW + tick * MIN;
      const fresh = tick % 2 === 0;
      await pageIntegrations(
        [
          row({
            expires_at: new Date(t + (fresh ? 60 : 5) * MIN).toISOString(),
            last_refresh_at: new Date(t - (fresh ? 0 : 55) * MIN).toISOString(),
          }),
        ],
        t,
        deliver,
      );
    }
    expect(sent).toEqual([]);
  });

  it('sends every page of a DM that was not delivered again on the next tick, until it is', async () => {
    const answers = [false, false, true];
    const flaky = async (message: OwnerMessage): Promise<boolean> => {
      sent.push(message);
      return answers.shift() ?? true;
    };
    const rows = [row({ status: 'needs_login' }), row({ name: 'beta-files', status: 'needs_login' })];
    for (let tick = 0; tick < 5; tick++) await pageIntegrations(rows, NOW + tick * MIN, flaky);
    expect(titles()).toEqual(Array(3).fill('2 OAuth integration problems'));
  });

  it('pages a new episode of the same state', async () => {
    const first = row({ status: 'needs_login', updated_at: new Date(NOW).toISOString() });
    await pageIntegrations([first], NOW, deliver);
    await pageIntegrations([row()], NOW + MIN, deliver);
    await pageIntegrations([{ ...first, updated_at: new Date(NOW + 2 * MIN).toISOString() }], NOW + 2 * MIN, deliver);

    expect(titles()).toEqual([
      'OAuth integration alpha-docs: needs a new login',
      'OAuth integration alpha-docs: needs a new login',
    ]);
  });

  it('never puts what a token endpoint said into a page', async () => {
    await pageIntegrations(
      [
        row({ status: 'needs_login', status_detail: 'token endpoint rejected the grant: rt-SENTINEL' }),
        row({
          name: 'beta-files',
          status: 'error',
          status_detail: 'rt-SENTINEL',
          expires_at: new Date(NOW - MIN).toISOString(),
        }),
      ],
      NOW,
      deliver,
    );
    expect(titles()).toEqual(['2 OAuth integration problems']);
    expect(JSON.stringify(sent)).not.toContain('SENTINEL');
  });
});
