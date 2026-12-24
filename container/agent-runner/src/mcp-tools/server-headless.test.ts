import { describe, expect, it } from 'bun:test';
import path from 'node:path';

import { allowSubprocess } from '../test-hermeticity.js';

/** The tools a server started with `env` offers, as the CLI that starts it sees them. */
async function offered(env: Record<string, string>): Promise<string[]> {
  allowSubprocess([path.basename(process.execPath)]);
  const script = `
    const { registerTools, startMcpServer } = await import(${JSON.stringify(path.join(import.meta.dir, 'server.ts'))});
    registerTools([{ tool: { name: 'speak', inputSchema: { type: 'object' } }, handler: async () => ({ content: [] }) }]);
    await startMcpServer();
  `;
  const child = Bun.spawn([process.execPath, '-e', script], {
    env: { PATH: process.env.PATH, ...env },
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'ignore',
  });
  const clientInfo = { name: 'test', version: '1' };
  for (const request of [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/list' },
  ]) {
    void child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...request })}\n`);
  }
  void child.stdin.flush();
  let received = '';
  const decoder = new TextDecoder();
  for await (const chunk of child.stdout) {
    received += decoder.decode(chunk, { stream: true });
    if (received.split('\n').length > 2) break;
  }
  child.kill();
  const list = JSON.parse(received.split('\n')[1]) as { result: { tools: { name: string }[] } };
  return list.result.tools.map(({ name }) => name);
}

describe("the tools that act in an agent's thread", () => {
  it("are there for the runner's own session and for no headless run", async () => {
    expect(await offered({})).toEqual(['speak']);
    expect(await offered({ NANOCLAW_HEADLESS_DEPTH: '1' })).toEqual([]);
  });
});
