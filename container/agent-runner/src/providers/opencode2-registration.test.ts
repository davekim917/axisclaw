import { expect, it } from 'bun:test';

import './index.js';
import { createProvider } from './factory.js';
import { listProviderNames, listSelectableProviderNames, retiredProviderReplacement } from './provider-registry.js';

it('offers OpenCode 2 for group selection in place of OpenCode 1, and refuses to start it without its managed bindings', () => {
  expect(listSelectableProviderNames()).toContain('opencode2');
  expect(listSelectableProviderNames()).not.toContain('opencode');
  expect(listProviderNames()).toContain('opencode');
  expect(retiredProviderReplacement('opencode')).toBe('opencode2');
  const incomplete = { model: 'sample/model', openCode2: {} };
  expect(() => createProvider('opencode2', incomplete)).toThrow('managed lease and prompt reservation');
  expect(() => createProvider('opencode2', { providerConfig: { openCode2: {} } })).toThrow(
    'managed lease and prompt reservation',
  );
});
