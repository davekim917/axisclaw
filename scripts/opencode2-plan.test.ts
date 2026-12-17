import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const PLAN = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'docs',
  'specs',
  'opencode-2-migration',
  'plan.md',
);

// Managed policy replaced the import permission preflight; these are the forms in which the plan used to require it.
const RETIRED_PREFLIGHT = [
  /compares? the effective legacy and target permissions/i,
  /checks? the legacy restrictions/i,
  /preserves? stricter rules/i,
  /unchanged or stricter/i,
  /weakened `deny` or `ask`/i,
];

const RETIRED_IMPORT = [
  /Meet the import requirements/i,
  /Import an offline legacy copy/i,
  /implement an explicit import procedure/i,
  /V1 seeded dir/i,
  /V1 state restored/i,
  /affected continuations invalidated/i,
];

describe('OpenCode 2 migration plan', () => {
  const plan = fs.readFileSync(PLAN, 'utf8');

  it('requires no legacy permission comparison for imported sessions', () => {
    expect(RETIRED_PREFLIGHT.filter((pattern) => pattern.test(plan))).toEqual([]);
  });

  it('records the no-import decision once, requires no import, and points the stop conditions at it', () => {
    expect(plan.match(/\*\*Decision: no history import\.\*\*/g)).toHaveLength(1);
    expect(RETIRED_IMPORT.filter((pattern) => pattern.test(plan))).toEqual([]);
    expect(plan).toContain('[Session migration and rollback](#session-migration-and-rollback)');
  });
});
