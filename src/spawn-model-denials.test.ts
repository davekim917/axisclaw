import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DeniedModel } from './db/denied-models.js';
import { DEFAULT_OPUS_MODEL } from './flag-parser.js';
import { log } from './log.js';
import { dropDeniedChannelModel, dropDeniedConfigModels, withoutDeniedHostModelEnv } from './spawn-model-denials.js';

const deny = (provider: string, slug: string, reason: string | null = null): DeniedModel => ({
  provider,
  slug,
  reason,
  created_at: '2026-01-01T00:00:00.000Z',
});

describe('spawn-time deny screening', () => {
  let errors: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    errors = vi.spyOn(log, 'error').mockImplementation(() => {});
  });
  afterEach(() => errors.mockRestore());

  const layers = () => (errors.mock.calls as Array<[string, { layer: string }]>).map(([, meta]) => meta.layer);

  it('clears every denied config layer so the next one runs, and logs each drop', () => {
    const config = {
      model: 'opus47',
      defaultModel: 'claude-sonnet-5',
      providerConfig: { model: 'claude-opus-4-7[1m]', effort: 'high' },
    };

    dropDeniedConfigModels('claude', config, [deny('claude', 'claude-opus-4-7', 'retired')], { sessionId: 'sess-1' });

    expect(config.model).toBeUndefined();
    expect(config.defaultModel).toBe('claude-sonnet-5');
    expect(config.providerConfig).toEqual({ effort: 'high' });
    expect(layers()).toEqual(['container.json model', 'container.json providerConfig.model']);
  });

  it('drops a denied wiring default and keeps an allowed one', () => {
    const rows = [deny('claude', 'claude-opus-4-7')];

    expect(dropDeniedChannelModel('claude', 'claude-opus-4-7[1m]', rows, {})).toBeNull();
    expect(dropDeniedChannelModel('claude', 'sonnet', rows, {})).toBe('sonnet');
    expect(layers()).toEqual(['channel wiring default_model']);
  });

  it("withholds a denied install-wide CODEX_MODEL from the Codex contribution's env", () => {
    const rows = [deny('codex', 'gpt-5.6-sol')];
    const hostEnv = { CODEX_MODEL: 'gpt-5.6-sol', OPENAI_BASE_URL: 'https://example.invalid' };

    expect(withoutDeniedHostModelEnv('codex', hostEnv, rows, {})).toEqual({
      OPENAI_BASE_URL: 'https://example.invalid',
    });
    expect(withoutDeniedHostModelEnv('claude', hostEnv, rows, {})).toBe(hostEnv);
    expect(layers()).toEqual(['host env CODEX_MODEL']);
  });

  it('still runs a provider default that is itself denied, and says so', () => {
    dropDeniedConfigModels('claude', {}, [deny('claude', DEFAULT_OPUS_MODEL)], {});

    expect(layers()).toEqual(['claude default']);
    expect(errors.mock.calls[0][1]).toMatchObject({ outcome: 'runs anyway when no layer pins a model' });
  });
});
