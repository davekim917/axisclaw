import { expect, it } from 'bun:test';

import './index.js';
import { createProvider } from './factory.js';
import { listProviderNames, listSelectableProviderNames } from './provider-registry.js';

it('registers OpenCode 2 for isolated use without allowing group selection or falling back to OpenCode 1', () => {
  expect(listProviderNames()).toContain('opencode2');
  expect(listSelectableProviderNames()).not.toContain('opencode2');
  expect(listSelectableProviderNames()).toContain('opencode');
  const incomplete = { model: 'sample/model', openCode2: {} };
  expect(() => createProvider('opencode2', incomplete)).toThrow('managed lease and prompt reservation');
  expect(() => createProvider('opencode2', { providerConfig: { openCode2: {} } })).toThrow(
    'managed lease and prompt reservation',
  );
});
