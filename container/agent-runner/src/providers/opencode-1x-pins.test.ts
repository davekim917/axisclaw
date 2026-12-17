import { expect, it } from 'bun:test';

import pins from './__test-fixtures__/opencode/1x-pins.json' with { type: 'json' };
import { captureOpenCodeConfigs } from './__test-fixtures__/opencode/config-pins.js';

it('builds the OPENCODE_CONFIG_CONTENT main built, byte for byte, for each pinned model', () => {
  expect(captureOpenCodeConfigs(pins.aliases)).toEqual(pins.configs);
});
