/**
 * Tests for the refactored webhook-server:
 * - ensureServerStarted() is idempotent
 * - existing /webhook/:adapter routes still work
 * - anything that is not a registered webhook POST is a 404
 */
import http from 'http';
import type { AddressInfo } from 'net';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Reset module state between tests
beforeEach(() => {
  vi.resetModules();
});

afterEach(async () => {
  // Best-effort stop — module may have been reset so server ref is gone
  try {
    const mod = await import('./webhook-server.js');
    await mod.stopWebhookServer();
  } catch {
    // already stopped or module reset
  }
});

async function httpGet(port: number, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    http
      .get({ hostname: '127.0.0.1', port, path }, (res) => {
        let data = '';
        res.on('data', (chunk: Buffer) => {
          data += chunk.toString();
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
        res.on('error', reject);
      })
      .on('error', reject);
  });
}

async function httpPost(port: number, path: string, body: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const opts: http.RequestOptions = {
      hostname: '127.0.0.1',
      port,
      path,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    };
    const req = http.request(opts, (res) => {
      let data = '';
      res.on('data', (chunk: Buffer) => {
        data += chunk.toString();
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function getFreePort(): Promise<number> {
  return new Promise((resolve) => {
    const srv = http.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as AddressInfo;
      srv.close(() => resolve(addr.port));
    });
  });
}

describe('webhook-server', () => {
  it('test_ensureServerStarted_idempotent', async () => {
    const port = await getFreePort();
    process.env.WEBHOOK_PORT = String(port);

    const { ensureServerStarted, stopWebhookServer } = await import('./webhook-server.js');

    ensureServerStarted();
    ensureServerStarted(); // second call must be no-op

    // Server should be up and answering
    const result = await httpGet(port, '/health-check-does-not-exist');
    // A 404 means one server instance is running
    expect(result.status).toBe(404);

    await stopWebhookServer();
    delete process.env.WEBHOOK_PORT;
  });

  it('keeps an idle connection longer than the 90 s the tunnel may reuse it', async () => {
    const port = await getFreePort();
    process.env.WEBHOOK_PORT = String(port);
    const { ensureServerStarted, stopWebhookServer } = await import('./webhook-server.js');
    ensureServerStarted();

    const keepAlive = await new Promise<string>((resolve, reject) => {
      http
        .get({ hostname: '127.0.0.1', port, path: '/' }, (res) => {
          res.resume();
          res.on('end', () => resolve(String(res.headers['keep-alive'])));
        })
        .on('error', reject);
    });
    expect(Number(/timeout=(\d+)/.exec(keepAlive)?.[1])).toBeGreaterThan(90);

    await stopWebhookServer();
    delete process.env.WEBHOOK_PORT;
  });

  it('test_webhook_route_still_works', async () => {
    const port = await getFreePort();
    process.env.WEBHOOK_PORT = String(port);

    const { registerWebhookAdapter, ensureServerStarted, stopWebhookServer } = await import('./webhook-server.js');

    const mockHandlerFn = vi.fn().mockResolvedValue(new Response('webhook-ok', { status: 200 }));
    const mockChat = {
      webhooks: {
        'mock-adapter': mockHandlerFn,
      },
    };

    // registerWebhookAdapter also calls ensureServerStarted internally
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    registerWebhookAdapter(mockChat as any, 'mock-adapter');
    ensureServerStarted();

    const result = await httpPost(port, '/webhook/mock-adapter', '{}');
    expect(result.status).toBe(200);
    expect(mockHandlerFn).toHaveBeenCalledOnce();

    await stopWebhookServer();
    delete process.env.WEBHOOK_PORT;
  });

  it('answers 404 for a GET on a registered webhook path and for an unregistered adapter', async () => {
    const port = await getFreePort();
    process.env.WEBHOOK_PORT = String(port);

    const { registerWebhookAdapter, stopWebhookServer } = await import('./webhook-server.js');
    const mockHandlerFn = vi.fn().mockResolvedValue(new Response('webhook-ok', { status: 200 }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    registerWebhookAdapter({ webhooks: { 'mock-adapter': mockHandlerFn } } as any, 'mock-adapter');

    expect((await httpGet(port, '/webhook/mock-adapter')).status).toBe(404);
    expect((await httpPost(port, '/webhook/other-adapter', '{}')).status).toBe(404);
    expect(mockHandlerFn).not.toHaveBeenCalled();

    await stopWebhookServer();
    delete process.env.WEBHOOK_PORT;
  });
});
