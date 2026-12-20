import { describe, expect, it } from 'vitest';

import { guardImportFindings, isGuardImportTarget } from '../lib/guard-imports.js';

const FILE = 'container/agent-runner/src/scheduling/task-script.ts';
const lines = (text: string) => guardImportFindings(FILE, text).map((f) => [f.line, f.message.split(':')[0]]);

describe('guard imports in runner source', () => {
  it('refuses the loader import a pre-task script used, with its catch-all falling back to a regex list', () => {
    const before = [
      "import { importGuardCore } from '../guard-core-paths.js';",
      'async function loadBashEvaluator() {',
      '  try {',
      "    const { module: core } = await importGuardCore('destructive');",
      '    return core.evaluateBashCommand;',
      '  } catch {',
      '    return null;',
      '  }',
      '}',
      'const FALLBACK_BLOCK = [/\\brm\\s+-rf/];',
    ].join('\n');
    expect(lines(before)).toEqual([
      [1, "imports the retired guard loader '../guard-core-paths.js'"],
      [1, "names the retired guard loader's importGuardCore"],
      [4, "names the retired guard loader's importGuardCore"],
    ]);
  });

  it('refuses a computed import of the core path inside a bare catch', () => {
    const before = [
      "import { guardCorePaths } from '../guard-core-paths.js';",
      'const corePath = guardCorePaths().destructive;',
      'try {',
      '  const core = await import(corePath);',
      '} catch {}',
    ].join('\n');
    expect(lines(before)).toEqual([
      [1, "imports the retired guard loader '../guard-core-paths.js'"],
      [1, "names the retired guard loader's guardCorePaths"],
      [2, "names the retired guard loader's guardCorePaths"],
      [4, 'a computed import() can load a guard core around the refusal'],
    ]);
  });

  it('refuses a path into the plugin and anything from guard-core.ts but its two calls', () => {
    const text = [
      "const core = await import('/workspace/plugins/bootstrap/plugins/workflow-agents/hooks/guards/guard-core.mjs');",
      "import { callGuard, setGuardCorePathsForTest } from '../guard-core.js';",
      "import * as guards from '../guard-core.js';",
      "const loader = await import('../guard-core.js');",
    ].join('\n');
    expect(lines(text)).toEqual([
      [1, "imports the bootstrap plugin directly ('/workspace/plugins/bootstrap/plugins/workflow-agents/hooks/guards/guard-core.mjs')"],
      [2, 'imports setGuardCorePathsForTest from guard-core.ts'],
      [3, 'imports guard-core.ts whole'],
      [4, 'imports guard-core.ts dynamically, which reaches all of it'],
    ]);
  });

  it('refuses the same imports when a Bun query or hash suffix, or a require, names the module', () => {
    const text = [
      "import { setGuardCorePathsForTest } from '../guard-core.js?x';",
      "const loader = await import('../guard-core.ts?raw');",
      "const viaRequire = require('../guard-core.js#a');",
      "const viaMeta = import.meta.require('./../guard-core');",
      "import { callGuard } from '../guard-core.js?x';",
    ].join('\n');
    expect(lines(text)).toEqual([
      [1, 'imports setGuardCorePathsForTest from guard-core.ts'],
      [2, 'imports guard-core.ts dynamically, which reaches all of it'],
      [3, 'imports guard-core.ts dynamically, which reaches all of it'],
      [4, 'imports guard-core.ts dynamically, which reaches all of it'],
    ]);
  });

  it('allows the primitive and its types, and literal imports of anything else', () => {
    const text = [
      "import { callGuard, readGuard, type GuardFailure } from '../guard-core.js';",
      "import type { EmailGateVerdict } from '../guard-core.js';",
      "const { writeMessageOut } = await import('../db/messages-out.js');",
    ].join('\n');
    expect(lines(text)).toEqual([]);
  });

  it('judges runner source only, never the primitive itself, a test or a fixture', () => {
    expect(
      [
        'container/agent-runner/src/providers/claude.ts',
        'container/agent-runner/src/guard-core.ts',
        'container/agent-runner/src/providers/claude.guards.test.ts',
        'container/agent-runner/src/codex-hooks/__test-fixtures__/throwing/block-destructive-core.ts',
        'src/plugin-updater.ts',
      ].map(isGuardImportTarget),
    ).toEqual([true, false, false, false, false]);
  });
});
