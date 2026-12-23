import { describe, expect, it } from 'vitest';

import { findOrCreateAgentGroup, stampGroupProvider } from './bootstrap-agent-group.js';

describe('findOrCreateAgentGroup', () => {
  it('refuses a folder the host cannot run before it touches the database', async () => {
    await expect(
      findOrCreateAgentGroup('_ping-test', 'Terminal Agent', new Date().toISOString(), 'codex'),
    ).rejects.toThrow('Invalid group folder "_ping-test"');
  });
});

describe('stampGroupProvider', () => {
  it('refuses to create a group on retired OpenCode 1.x before it writes either config store', async () => {
    const ag = {
      id: 'ag-sample',
      name: 'Sample',
      folder: 'sample-bootstrap',
      agent_provider: null,
      created_at: new Date().toISOString(),
    };
    await expect(stampGroupProvider(ag, true, 'OpenCode')).rejects.toThrow(
      "Provider 'opencode' (OpenCode 1.x) was removed; use 'opencode2'",
    );
  });
});
