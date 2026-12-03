import { describe, expect, it } from 'vitest';

import { hostRelayBlocks, isSlackHostRelay } from './slack-host-relay.js';

describe('the host-relay mark', () => {
  it("splits a long post into sections within Slack's limit, each marked with its own id", () => {
    const text = `${'a'.repeat(2500)}\n\n${'b'.repeat(2500)}\n\n${'c'.repeat(2000)}`;
    const blocks = hostRelayBlocks(text, 'n1') as Array<{ block_id: string; text: { text: string } }>;
    expect(blocks.map((b) => b.block_id)).toEqual([
      'nanoclaw-host-relay-n1-0',
      'nanoclaw-host-relay-n1-1',
      'nanoclaw-host-relay-n1-2',
    ]);
    expect(blocks.every((b) => b.text.text.length <= 3000)).toBe(true);
    expect(blocks.map((b) => b.text.text).join('\n\n')).toBe(text);
  });

  it('is recognized on a marked message and on nothing a person composes', () => {
    expect(isSlackHostRelay({ blocks: hostRelayBlocks('[relayed] go — Relay', 'n2') })).toBe(true);
    expect(isSlackHostRelay({ blocks: [{ type: 'rich_text', block_id: 'Xy1z', elements: [] }] })).toBe(false);
    expect(isSlackHostRelay({ text: '[relayed] go — Relay' })).toBe(false);
    expect(isSlackHostRelay(undefined)).toBe(false);
  });
});
