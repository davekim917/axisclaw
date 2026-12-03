import fs from 'fs';
import path from 'path';

import { describe, expect, it } from 'vitest';

/**
 * The runner expands plugin MCP servers for the providers it configures; the host expands them for agy, whose MCP config
 * it writes. The copies differ only in where each tree's McpServerConfig type lives.
 */
describe('plugin-mcp host/container parity', () => {
  it('keeps container/agent-runner/src/plugin-mcp.ts identical apart from its type import', () => {
    const root = path.resolve(import.meta.dirname, '..');
    const host = fs.readFileSync(path.join(root, 'src', 'plugin-mcp.ts'), 'utf8');
    const container = fs.readFileSync(path.join(root, 'container', 'agent-runner', 'src', 'plugin-mcp.ts'), 'utf8');
    expect(container.replace("from './providers/types.js'", "from './container-config.js'")).toBe(host);
  });
});
