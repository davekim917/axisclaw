import fs from 'fs';
import path from 'path';

import { describe, expect, it } from 'vitest';

/**
 * The runner renders the built-in MCP server's env for Codex in the container; the host renders it for agy into a
 * read-only config. Both must forward the same keys, so both run the same bytes.
 */
describe('nanoclaw-mcp-env host/container parity', () => {
  it('keeps container/agent-runner/src/nanoclaw-mcp-env.ts byte-identical', () => {
    const root = path.resolve(import.meta.dirname, '..');
    const host = fs.readFileSync(path.join(root, 'src', 'nanoclaw-mcp-env.ts'), 'utf8');
    const container = fs.readFileSync(
      path.join(root, 'container', 'agent-runner', 'src', 'nanoclaw-mcp-env.ts'),
      'utf8',
    );
    expect(container).toBe(host);
  });
});
