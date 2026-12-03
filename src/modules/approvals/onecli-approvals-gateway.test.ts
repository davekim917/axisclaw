import * as fs from 'fs';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { ChannelDeliveryAdapter } from '../../delivery.js';

const env = vi.hoisted(() => {
  delete process.env.ONECLI_GATEWAY_URL;
  return { dir: '' };
});

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual<typeof import('../../config.js')>('../../config.js');
  const fsm = await vi.importActual<typeof import('fs')>('fs');
  const osm = await vi.importActual<typeof import('os')>('os');
  const pathm = await vi.importActual<typeof import('path')>('path');
  env.dir = fsm.mkdtempSync(pathm.join(osm.tmpdir(), 'nanoclaw-approval-gateway-'));
  return {
    ...actual,
    DATA_DIR: env.dir,
    ONECLI_URL: 'http://127.0.0.1:10998',
    ONECLI_API_KEY: 'test-key',
    ONECLI_GATEWAY_URL: 'http://x:secret@127.0.0.1:10999/?k=v',
  };
});

const polled: string[] = [];
const pollUrls: string[] = [];

/** The api names a public address whose approvals path is the web app; the configured gateway answers the poll. */
async function fakeTransport(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (url.host === '127.0.0.1:10998' && url.pathname === '/v1/gateway-url') {
    return Response.json({ url: 'https://onecli.example.test' });
  }
  if (url.pathname === '/v1/approvals/pending') {
    polled.push(url.host);
    pollUrls.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.host === 'onecli.example.test') {
      return new Response('<!DOCTYPE html><html></html>', { headers: { 'content-type': 'text/html' } });
    }
    if (url.host === '127.0.0.1:10999' && polled.filter((h) => h === url.host).length === 1) {
      return Response.json({ requests: [], timeoutSeconds: 180 });
    }
    // Later polls hold like the gateway's long poll, until stop() aborts them.
    return new Promise((_, reject) =>
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))),
    );
  }
  return new Response('not found', { status: 404 });
}

beforeAll(async () => {
  await (await import('../../db/index.js')).initMigratedTestDb();
  vi.stubGlobal('fetch', vi.fn(fakeTransport));
});

afterAll(() => {
  vi.unstubAllGlobals();
  fs.rmSync(env.dir, { recursive: true, force: true });
});

describe('the approval poller gateway address', () => {
  it('polls the configured gateway, without its userinfo or query, not the address the api names', async () => {
    const approvals = await import('./onecli-approvals.js');
    const { GATE_MARKER } = await import('../approved-run/render-job-gate.js');
    const { APPROVED_RUN_DIR } = await import('../approved-run/targets.js');
    approvals.startOneCLIApprovalHandler({ deliver: vi.fn() } as unknown as ChannelDeliveryAdapter);
    try {
      await vi.waitFor(() => expect(fs.existsSync(path.join(APPROVED_RUN_DIR, GATE_MARKER))).toBe(true), {
        timeout: 3000,
      });
      expect(pollUrls[0]).toBe('http://127.0.0.1:10999/v1/approvals/pending');
      expect(polled).not.toContain('onecli.example.test');
    } finally {
      approvals.stopOneCLIApprovalHandler();
    }
  });
});
