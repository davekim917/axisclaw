import * as fs from 'fs';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { ChannelDeliveryAdapter } from '../../delivery.js';
import { log } from '../../log.js';

const env = vi.hoisted(() => ({ dir: '' }));
const sdk = vi.hoisted(() => ({
  clients: [] as { approvalClient: { poll: (...a: unknown[]) => Promise<unknown> } }[],
  answer: (): Promise<unknown> => Promise.resolve({ requests: [], timeoutSeconds: 180 }),
}));

vi.mock('@onecli-sh/sdk', () => ({
  OneCLI: class {
    approvalClient = { poll: (..._args: unknown[]) => sdk.answer() };
    constructor() {
      sdk.clients.push(this);
    }
    configureManualApproval(): { stop: () => void } {
      return { stop: () => {} };
    }
  },
}));

const notify = vi.hoisted(() => ({
  notifyOwner: vi.fn(async (_opts: { title: string; body: string; dmOnly?: boolean }) => ({
    code: 0 as const,
    message: 'delivered',
  })),
}));
vi.mock('../../notify-owner.js', () => notify);

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual<typeof import('../../config.js')>('../../config.js');
  const fsm = await vi.importActual<typeof import('fs')>('fs');
  const osm = await vi.importActual<typeof import('os')>('os');
  const pathm = await vi.importActual<typeof import('path')>('path');
  env.dir = fsm.mkdtempSync(pathm.join(osm.tmpdir(), 'nanoclaw-gate-marker-'));
  return {
    ...actual,
    DATA_DIR: env.dir,
    ONECLI_URL: 'https://onecli.test',
    ONECLI_API_KEY: 'test-key',
    ONECLI_GATEWAY_URL: 'http://gw.test:10255',
  };
});

beforeAll(async () => {
  await (await import('../../db/index.js')).initMigratedTestDb();
});

afterAll(() => fs.rmSync(env.dir, { recursive: true, force: true }));

describe('the approval poller readiness marker', () => {
  it('is written only once a poll is answered, and each answered poll refreshes it', async () => {
    const approvals = await import('./onecli-approvals.js');
    const { GATE_MARKER } = await import('../approved-run/render-job-gate.js');
    const { APPROVED_RUN_DIR } = await import('../approved-run/targets.js');
    const marker = path.join(APPROVED_RUN_DIR, GATE_MARKER);
    approvals.startOneCLIApprovalHandler({ deliver: vi.fn() } as unknown as ChannelDeliveryAdapter);
    const client = sdk.clients.at(-1)!;
    expect(fs.existsSync(marker)).toBe(false);

    sdk.answer = () => Promise.reject(new Error('gateway unreachable'));
    await expect(client.approvalClient.poll('https://gw.test', null)).rejects.toThrow('gateway unreachable');
    expect(fs.existsSync(marker)).toBe(false);

    sdk.answer = () => Promise.resolve({ requests: [], timeoutSeconds: 180 });
    await client.approvalClient.poll('https://gw.test', null);
    const first = JSON.parse(fs.readFileSync(marker, 'utf8')) as { pid: number; polledAt: string };
    expect(first.pid).toBe(process.pid);

    await new Promise((r) => setTimeout(r, 5));
    await client.approvalClient.poll('https://gw.test', null);
    const second = JSON.parse(fs.readFileSync(marker, 'utf8')) as { polledAt: string };
    expect(Date.parse(second.polledAt)).toBeGreaterThan(Date.parse(first.polledAt));
    approvals.stopOneCLIApprovalHandler();
  });

  it('logs a failing poll with its gateway once per window', async () => {
    const approvals = await import('./onecli-approvals.js');
    const { GATE_MARKER } = await import('../approved-run/render-job-gate.js');
    const { APPROVED_RUN_DIR } = await import('../approved-run/targets.js');
    const marker = path.join(APPROVED_RUN_DIR, GATE_MARKER);
    fs.rmSync(marker, { force: true });
    approvals.startOneCLIApprovalHandler({ deliver: vi.fn() } as unknown as ChannelDeliveryAdapter);
    const client = sdk.clients.at(-1)!;
    const error = vi.spyOn(log, 'error').mockImplementation(() => undefined);
    try {
      sdk.answer = () => Promise.reject(new SyntaxError('Unexpected token \'<\', "<!DOCTYPE "... is not valid JSON'));
      await expect(client.approvalClient.poll('http://gw.test:10255', null)).rejects.toThrow(SyntaxError);
      await expect(client.approvalClient.poll('http://gw.test:10255', null)).rejects.toThrow(SyntaxError);
      const failures = error.mock.calls.filter(([msg]) => String(msg).startsWith('OneCLI approval poll failed'));
      expect(failures).toHaveLength(1);
      expect(failures[0][1]).toMatchObject({ gateway: 'gw.test:10255', failure: 'the answer is not JSON' });
      expect(JSON.stringify(failures[0][1])).not.toContain('DOCTYPE');
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      error.mockRestore();
      sdk.answer = () => Promise.resolve({ requests: [], timeoutSeconds: 180 });
      approvals.stopOneCLIApprovalHandler();
    }
  });

  it.each([
    ['no requests list', { ok: true }, null],
    ['only requests the SDK cannot read', { requests: [null, {}], timeoutSeconds: 180 }, null],
    ['a request the SDK cannot read', { requests: [{ id: 'r-1' }, null], timeoutSeconds: 180 }, [{ id: 'r-1' }]],
    ['a request with no id', { requests: [{}, { id: 'r-2' }], timeoutSeconds: 180 }, [{ id: 'r-2' }]],
  ])('an answer with %s writes no marker and hands the SDK only readable requests', async (_name, answer, handed) => {
    const approvals = await import('./onecli-approvals.js');
    const { GATE_MARKER } = await import('../approved-run/render-job-gate.js');
    const { APPROVED_RUN_DIR } = await import('../approved-run/targets.js');
    const marker = path.join(APPROVED_RUN_DIR, GATE_MARKER);
    fs.rmSync(marker, { force: true });
    approvals.startOneCLIApprovalHandler({ deliver: vi.fn() } as unknown as ChannelDeliveryAdapter);
    const client = sdk.clients.at(-1)!;
    try {
      sdk.answer = () => Promise.resolve(answer);
      const polled = client.approvalClient.poll('http://gw.test:10255', null);
      if (handed === null) await expect(polled).rejects.toThrow(/not a list|no id/);
      else expect(await polled).toEqual({ requests: handed, timeoutSeconds: 180 });
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      sdk.answer = () => Promise.resolve({ requests: [], timeoutSeconds: 180 });
      approvals.stopOneCLIApprovalHandler();
    }
  });

  it('pages a second outage even when the first page lands after the poller recovered', async () => {
    vi.useFakeTimers();
    const approvals = await import('./onecli-approvals.js');
    notify.notifyOwner.mockClear();
    let deliverFirst: (r: { code: 0; message: string }) => void = () => {};
    notify.notifyOwner.mockImplementationOnce(() => new Promise((resolve) => (deliverFirst = resolve)));
    try {
      approvals.startOneCLIApprovalHandler({ deliver: vi.fn() } as unknown as ChannelDeliveryAdapter);
      const client = sdk.clients.at(-1)!;
      await vi.advanceTimersByTimeAsync(6 * 60_000);
      expect(notify.notifyOwner).toHaveBeenCalledTimes(1);

      await client.approvalClient.poll('http://gw.test:10255', null);
      deliverFirst({ code: 0, message: 'delivered' });
      await vi.advanceTimersByTimeAsync(6 * 60_000);
      expect(notify.notifyOwner).toHaveBeenCalledTimes(2);
    } finally {
      approvals.stopOneCLIApprovalHandler();
      vi.useRealTimers();
    }
  });

  it('pages the owner once when the poller has had no answer for minutes', async () => {
    vi.useFakeTimers();
    const approvals = await import('./onecli-approvals.js');
    notify.notifyOwner.mockClear();
    try {
      approvals.startOneCLIApprovalHandler({ deliver: vi.fn() } as unknown as ChannelDeliveryAdapter);
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      expect(notify.notifyOwner).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      expect(notify.notifyOwner).toHaveBeenCalledTimes(1);
      expect(notify.notifyOwner.mock.calls[0][0]).toMatchObject({
        dmOnly: true,
        body: expect.stringContaining('gw.test:10255'),
      });
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(notify.notifyOwner).toHaveBeenCalledTimes(1);
    } finally {
      approvals.stopOneCLIApprovalHandler();
      vi.useRealTimers();
    }
  });

  it('wraps a poll method the installed SDK really has', async () => {
    const real = await vi.importActual<typeof import('@onecli-sh/sdk')>('@onecli-sh/sdk');
    const client = new real.OneCLI({ url: 'https://onecli.test', apiKey: 'test-key' });
    const approvals = (client as unknown as { approvalClient: { poll: unknown; resolveGatewayUrl: unknown } })
      .approvalClient;
    expect(typeof approvals.poll).toBe('function');
    expect(typeof approvals.resolveGatewayUrl).toBe('function');
  });
});
