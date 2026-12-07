import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

import { installDefaultModels } from './default-models.js';

const runnerProviders = path.resolve(import.meta.dirname, '../../container/agent-runner/src/providers');

function runnerConstant(file: string, name: string): string | undefined {
  return fs.readFileSync(path.join(runnerProviders, file), 'utf8').match(new RegExp(`const ${name} = '([^']+)'`))?.[1];
}

describe('installDefaultModels', () => {
  it('names the model the agy adapter boots when nothing pins one', () => {
    expect(installDefaultModels('agy').default).toBe(runnerConstant('agy.ts', 'DEFAULT_AGY_MODEL'));
  });
});
