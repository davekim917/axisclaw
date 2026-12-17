import { expect, it, mock } from 'bun:test';

import { selectOpenCode2Model } from './opencode2-model.js';

const signal = new AbortController().signal;

function client(variants: string[], providerID = 'sample', baseURL?: string) {
  const model = { providerID, id: 'plain', variants: variants.map((id) => ({ id })), settings: { baseURL } };
  return { model: { list: mock(async () => ({ data: [model] })) } };
}

it.each([
  ['a model without variants, which runs its default and records no effort', [], 'high'],
  ['no effort, which leaves the model default', ['low', 'high'], undefined],
])('selects no variant for %s', async (_, variants, effort) => {
  expect(await selectOpenCode2Model(client(variants), '/sample', 'sample/plain', effort, {}, signal)).toEqual({
    model: { providerID: 'sample', id: 'plain' },
    effort: null,
  });
});

it.each([
  ['the host itself', 'api.anthropic.com', 'https://api.anthropic.com/v1'],
  ['a parent domain', 'localhost,googleapis.com', 'https://generativelanguage.googleapis.com/v1beta'],
])('refuses a model whose endpoint NO_PROXY names through %s, which would skip the gateway', async (_, list, url) => {
  const refusal = await selectOpenCode2Model(
    client(['high'], 'sample', url),
    '/sample',
    'sample/plain',
    'high',
    { NO_PROXY: list },
    signal,
  ).catch((error: Error) => error.message);
  expect(refusal).toContain('NO_PROXY sends ' + new URL(url).hostname + ' past the OneCLI gateway');
});

it('records the effort SubQ is sent for a retained xhigh, not the one its rules would give xhigh', async () => {
  expect(await selectOpenCode2Model(client(['high'], 'subq'), '/sample', 'subq/plain', 'xhigh', {}, signal)).toEqual({
    model: { providerID: 'subq', id: 'plain', variant: 'high' },
    effort: 'high',
  });
});
