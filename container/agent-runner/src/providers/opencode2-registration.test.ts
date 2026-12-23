import { expect, it } from 'bun:test';

import './index.js';
import { createProvider } from './factory.js';
import { listProviderNames, listSelectableProviderNames } from './provider-registry.js';

it('offers OpenCode 2 for group selection, registers no OpenCode 1, and refuses to start without its managed bindings', () => {
  expect(listSelectableProviderNames()).toContain('opencode2');
  expect(listProviderNames()).not.toContain('opencode');
  const incomplete = { model: 'sample/model', openCode2: {} };
  expect(() => createProvider('opencode2', incomplete)).toThrow('managed lease and prompt reservation');
  expect(() => createProvider('opencode2', { providerConfig: { openCode2: {} } })).toThrow(
    'managed lease and prompt reservation',
  );
});
