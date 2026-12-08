import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';

import { _setCentralDbForTest } from './central-db.js';
import { canonicalModelId, deniedModelFor } from './denied-models.js';
import vectors from './model-denial-vectors.json';

describe('model-denial vectors shared with the host', () => {
  beforeEach(() => {
    process.env.NANOCLAW_MODEL_DENY_ALIASES = JSON.stringify(vectors.aliases);
    const central = new Database(':memory:');
    central.exec('CREATE TABLE denied_models (provider TEXT, slug TEXT, reason TEXT);');
    // Only the rows the host projects: one naming no concrete model never reaches a container.
    for (const row of vectors.denied.filter((r) => r.valid)) {
      central.prepare('INSERT INTO denied_models VALUES (?, ?, NULL)').run(row.provider, row.slug);
    }
    _setCentralDbForTest(central);
  });
  afterEach(() => {
    delete process.env.NANOCLAW_MODEL_DENY_ALIASES;
    _setCentralDbForTest(null);
  });

  for (const { provider, input, canonical, denied } of vectors.cases) {
    it(`${provider} ${input} canonicalizes to ${canonical} and is denied: ${denied}`, () => {
      expect(canonicalModelId(provider, input)).toBe(canonical);
      expect(deniedModelFor(provider, input) !== undefined).toBe(denied);
    });
  }
});

describe('chained aliases resolve one hop, as on the host', () => {
  for (const { input, canonical } of vectors.chained.cases) {
    it(`${vectors.chained.provider} ${input} canonicalizes to ${canonical}`, () => {
      const env = { NANOCLAW_MODEL_DENY_ALIASES: JSON.stringify({ [vectors.chained.provider]: vectors.chained.aliases }) };
      expect(canonicalModelId(vectors.chained.provider, input, env)).toBe(canonical);
    });
  }
});
