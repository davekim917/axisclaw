import { describe, expect, it } from 'bun:test';

import { didNothing, headlessRefusal } from './claude-review-classification.js';

const quota = {
  type: 'result',
  subtype: 'success',
  is_error: true,
  api_error_status: 429,
  result: "You've hit your session limit · resets 2:40pm (America/New_York)",
  usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
  modelUsage: {},
};

describe('why an account refused a headless run', () => {
  it('does not replay successful or unsafe failures', () => {
    expect(headlessRefusal(JSON.stringify(quota))).not.toBeNull();
    expect(didNothing(quota)).toBe(true);
    for (const bad of [
      { ...quota, is_error: false },
      { ...quota, result: 'API Error: Server is temporarily limiting requests (not your usage limit)' },
    ])
      expect(headlessRefusal(JSON.stringify(bad))).toBeNull();
    expect(headlessRefusal('bad json')).toBeNull();
  });
  it.each([
    { usage: { ...quota.usage, input_tokens: 1 } },
    { usage: { ...quota.usage, cache_read_input_tokens: 1 } },
    { modelUsage: { model: { outputTokens: 1 } } },
    { usage: undefined },
  ])('does not replay a run that may have worked, whose account is still spent: %j', (worked) => {
    const result = { ...quota, ...worked };
    expect(didNothing(result)).toBe(false);
    expect(headlessRefusal(JSON.stringify(result))).not.toBeNull();
    // Without the API's status the sentence may be the agent's own.
    expect(headlessRefusal(JSON.stringify({ ...result, api_error_status: undefined }))).toBeNull();
  });
  it.each([
    ['the code of an ended plan', { api_error_status: 403, api_error_code: 'oauth_not_allowed_for_organization' }],
    [
      'the sentence of an ended plan',
      {
        api_error_status: 403,
        result: "Claude Code can't use your Claude subscription, usually because your plan has ended",
      },
    ],
    ['a payment problem, the 402 the API documents', { api_error_status: 402 }],
    ['an empty credit balance', { api_error_status: 400, result: 'Credit balance is too low' }],
    ['an account with no usage allocation', { api_error: 'usage_limit_reached' }],
    ['a revoked token the API answers with a 403', { api_error_status: 403, api_error: 'token_revoked' }],
  ])('moves on from an account refused with %s', (_name, fields) => {
    const refused = { ...quota, result: 'A sentence nobody has seen yet', ...fields };
    expect(headlessRefusal(JSON.stringify(refused))).not.toBeNull();
    expect(headlessRefusal(JSON.stringify({ ...refused, is_error: false }))).toBeNull();
  });
  it('moves on from an account the CLI names only on the message before the result', () => {
    const result = { ...quota, api_error_status: 403, result: 'A sentence nobody has seen yet' };
    const lines = (error?: string) =>
      [{ type: 'assistant', error }, result].map((record) => JSON.stringify(record)).join('\n');
    expect(headlessRefusal(lines('account_on_hold'))).toMatchObject({ classification: 'account_refused' });
    expect(headlessRefusal(lines('server_error'))).toBeNull();
  });
  it('does not replay a 403 that may be about the request or the network', () => {
    const forbidden = { ...quota, api_error_status: 403, api_error: 'request_forbidden', result: 'API Error: 403 No.' };
    expect(headlessRefusal(JSON.stringify(forbidden))).toBeNull();
  });
});
