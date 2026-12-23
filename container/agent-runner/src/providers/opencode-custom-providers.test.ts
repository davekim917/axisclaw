import { describe, expect, it } from 'bun:test';

import { constrainRegistryParams } from './opencode-custom-providers.js';

describe('registry params on the final request', () => {
  const PASSTHROUGH = { model: 'subq-savant-1.4', temperature: 0.5, reasoning: { effort: 'none' }, logprobs: true };

  it.each([
    ['none', undefined],
    ['medium', 'high'],
    ['HIGH', 'high'],
    ['xhigh', 'max'],
    [42, undefined],
  ])('turns a merged reasoningEffort %p into %p and sends no other option', (effort, sent) => {
    const options = { ...PASSTHROUGH, reasoningEffort: effort };
    constrainRegistryParams('subq', options);
    expect<Record<string, unknown>>(options).toEqual(sent ? { reasoningEffort: sent } : {});
  });

  it('leaves params alone for every provider without request rules, registry or not', () => {
    for (const providerID of ['opencode-go', 'bedrock-runtime']) {
      const options = { ...PASSTHROUGH, reasoningEffort: 'medium' };
      constrainRegistryParams(providerID, options);
      expect(options).toEqual({ ...PASSTHROUGH, reasoningEffort: 'medium' });
    }
  });
});
